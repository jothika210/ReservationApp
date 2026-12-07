// SQLite persistence (node:sqlite, synchronous, WAL). All state lives here so a
// crash/restart loses nothing: reservations, chat memory, outbox, jobs and calls.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { clock } from './time.js';

if (config.dbPath !== ':memory:') fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });
export const db = new DatabaseSync(config.dbPath);
// busy_timeout FIRST: switching to WAL needs a lock, and processes starting together must wait, not fail.
db.exec('PRAGMA busy_timeout=10000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;');

const norm = p => p.map(v => (v === undefined ? null : typeof v === 'boolean' ? +v : v));
const cache = new Map();
const stmt = sql => { let s = cache.get(sql); if (!s) cache.set(sql, (s = db.prepare(sql))); return s; };
export const all = (sql, ...p) => stmt(sql).all(...norm(p)).map(r => ({ ...r }));
export const get = (sql, ...p) => { const r = stmt(sql).get(...norm(p)); return r ? { ...r } : undefined; };
export const run = (sql, ...p) => stmt(sql).run(...norm(p));

// Nested-safe transaction. BEGIN IMMEDIATE takes the write lock up front so two
// writers (even across processes) can never interleave a check-then-insert.
let depth = 0;
export function tx(fn) {
  if (depth > 0) return fn();
  db.exec('BEGIN IMMEDIATE');
  depth++;
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { try { db.exec('ROLLBACK'); } catch { /* already rolled back */ } throw e; }
  finally { depth--; }
}

db.exec(`
CREATE TABLE IF NOT EXISTS customers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT,
  phone TEXT,
  notes TEXT DEFAULT '',
  consent_calls INTEGER NOT NULL DEFAULT 0,
  sim_persona TEXT NOT NULL DEFAULT 'manual',  -- how the SIMULATED guest behaves on calls
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_customers_email ON customers(lower(email)) WHERE email IS NOT NULL AND email <> '';

CREATE TABLE IF NOT EXISTS dining_tables (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  capacity INTEGER NOT NULL CHECK (capacity > 0),
  min_capacity INTEGER NOT NULL DEFAULT 1 CHECK (min_capacity > 0),
  area TEXT NOT NULL DEFAULT 'Main room',
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS booking_statuses (
  code TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT '#888888',
  holds_table INTEGER NOT NULL DEFAULT 1,   -- does this status keep the table reserved?
  sort INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS reservations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  confirmation_code TEXT NOT NULL UNIQUE,
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  table_id INTEGER REFERENCES dining_tables(id),
  party_size INTEGER NOT NULL CHECK (party_size > 0),
  date TEXT NOT NULL,
  time TEXT NOT NULL,
  starts_at INTEGER NOT NULL,
  ends_at INTEGER NOT NULL,
  status TEXT NOT NULL REFERENCES booking_statuses(code),
  special_requests TEXT DEFAULT '',
  source TEXT NOT NULL DEFAULT 'api',
  idempotency_key TEXT UNIQUE,
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_res_date ON reservations(date);
CREATE INDEX IF NOT EXISTS ix_res_customer ON reservations(customer_id);

-- One row per (table, 30-minute slot) held by a live reservation. The primary key
-- is the hard, database-level guarantee against double-booking a table.
CREATE TABLE IF NOT EXISTS table_slots (
  table_id INTEGER NOT NULL REFERENCES dining_tables(id),
  slot_ts INTEGER NOT NULL,
  reservation_id INTEGER NOT NULL REFERENCES reservations(id) ON DELETE CASCADE,
  PRIMARY KEY (table_id, slot_ts)
);

CREATE TABLE IF NOT EXISTS reservation_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  reservation_id INTEGER NOT NULL,
  type TEXT NOT NULL,
  detail TEXT,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_events_res ON reservation_events(reservation_id);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  state TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_messages_session ON messages(session_id, id);

-- Transactional outbox: the email row is written in the SAME transaction as the
-- booking, so a crash can't lose it; dedupe_key makes duplicates impossible.
CREATE TABLE IF NOT EXISTS outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  reservation_id INTEGER,
  dedupe_key TEXT NOT NULL UNIQUE,
  to_addr TEXT NOT NULL,
  subject TEXT NOT NULL,
  body_html TEXT NOT NULL,
  body_text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',   -- pending | sending | sent | failed
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  lease_until INTEGER,
  sent_at INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  reservation_id INTEGER NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 1,
  dedupe_key TEXT NOT NULL UNIQUE,
  run_at INTEGER NOT NULL,                  -- on the (possibly simulated) restaurant clock
  status TEXT NOT NULL DEFAULT 'pending',   -- pending | running | done | cancelled | failed
  attempts INTEGER NOT NULL DEFAULT 0,      -- execution attempts (crash/failure retries)
  lease_until INTEGER,                      -- real time
  last_error TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_jobs_due ON jobs(status, run_at);

CREATE TABLE IF NOT EXISTS calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  reservation_id INTEGER NOT NULL,
  job_id INTEGER,
  attempt INTEGER NOT NULL DEFAULT 1,
  provider TEXT NOT NULL DEFAULT 'simulated',
  phone TEXT,
  status TEXT NOT NULL DEFAULT 'queued',    -- queued | ringing | in_progress | completed | failed
  outcome TEXT,                             -- confirmed | cancelled | rescheduled | unreachable | unclear
  transcript TEXT NOT NULL DEFAULT '[]',
  state TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  ended_at INTEGER
);
CREATE INDEX IF NOT EXISTS ix_calls_res ON calls(reservation_id);

CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`);

export function getSetting(key, d = null) { const r = get('SELECT value FROM settings WHERE key=?', key); return r ? JSON.parse(r.value) : d; }
export function setSetting(key, v) { run('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, JSON.stringify(v)); }

clock.setOffset(getSetting('clock_offset_ms', 0));

// ---- seed reference data (idempotent) ----
if (!get('SELECT 1 x FROM booking_statuses LIMIT 1')) {
  const st = [
    ['booked', 'Booked', '#f08a1c', 1, 1],
    ['confirmed', 'Confirmed', '#12a875', 1, 2],
    ['unconfirmed', 'Unconfirmed', '#e8473f', 1, 3],
    ['completed', 'Completed', '#5b6df0', 0, 4],
    ['no_show', 'No-show', '#8b5cf6', 0, 5],
    ['cancelled', 'Cancelled', '#9ca3af', 0, 6],
  ];
  for (const s of st) run('INSERT INTO booking_statuses(code,label,color,holds_table,sort) VALUES(?,?,?,?,?)', ...s);
}
if (!get('SELECT 1 x FROM dining_tables LIMIT 1')) {
  const t = [
    ['T1', 2, 1, 'Window'], ['T2', 2, 1, 'Window'], ['T3', 2, 1, 'Bar'], ['T4', 2, 1, 'Bar'],
    ['T5', 4, 2, 'Main room'], ['T6', 4, 2, 'Main room'], ['T7', 4, 2, 'Main room'],
    ['T8', 6, 3, 'Terrace'], ['T9', 6, 3, 'Terrace'], ['T10', 8, 5, 'Main room'], ['T11', 10, 6, 'Private room'],
  ];
  for (const x of t) run('INSERT INTO dining_tables(name,capacity,min_capacity,area) VALUES(?,?,?,?)', ...x);
}

// Refresh the default status colours (only rows still on the old defaults, so edits are never overwritten).
for (const [code, oldC, newC] of [['booked', '#d9a441', '#f08a1c'], ['confirmed', '#3fb68b', '#12a875'], ['unconfirmed', '#e0803e', '#e8473f'], ['completed', '#6b7fd7', '#5b6df0'], ['no_show', '#a05a7a', '#8b5cf6'], ['cancelled', '#d05a5a', '#9ca3af']])
  run('UPDATE booking_statuses SET color=? WHERE code=? AND color=?', newC, code, oldC);

try { db.exec('ALTER TABLE outbox ADD COLUMN provider TEXT'); } catch { /* column already exists */ }

// ---- menu ----
db.exec(`
CREATE TABLE IF NOT EXISTS menu_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  category TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  price REAL NOT NULL CHECK (price >= 0),
  tags TEXT NOT NULL DEFAULT '',        -- comma list: vegan, vegetarian, gluten_free, signature, spicy
  allergens TEXT NOT NULL DEFAULT '',   -- comma list: dairy, gluten, nuts, shellfish, fish, egg, sulphites
  available INTEGER NOT NULL DEFAULT 1,
  sort INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ix_menu_cat ON menu_items(category, sort);
`);
if (!get('SELECT 1 x FROM menu_items LIMIT 1')) {
  const M = [
    // category, name, description, price, tags, allergens
    ['Starters', 'French Onion Soup', 'Slow-cooked onions, beef broth, Gruyère crouton', 14, 'vegetarian', 'dairy,gluten'],
    ['Starters', 'Burgundy Escargots', 'Six snails baked in garlic-parsley butter', 17, 'gluten_free', 'dairy,shellfish'],
    ['Starters', 'Beef Tartare', 'Hand-cut beef, capers, shallots, quail egg yolk, toasted brioche', 19, '', 'egg,gluten'],
    ['Starters', 'Heirloom Tomato Tart', 'Puff pastry, whipped goat cheese, basil oil', 15, 'vegetarian', 'dairy,gluten'],
    ['Starters', 'Seared Scallops', 'Cauliflower purée, brown butter, hazelnut crumb', 22, 'signature,gluten_free', 'shellfish,dairy,nuts'],
    ['Starters', 'Roasted Beet Salad', 'Citrus, walnuts, watercress, sherry vinaigrette', 13, 'vegan,gluten_free', 'nuts,sulphites'],
    ['Mains', 'Duck Confit', 'Crisp duck leg, cherry jus, pommes sarladaises', 34, 'signature,gluten_free', 'sulphites'],
    ['Mains', 'Coq au Vin', 'Chicken braised in red wine with lardons, mushrooms and pearl onions', 31, '', 'sulphites,gluten'],
    ['Mains', 'Pan-Seared Sea Bass', 'Beurre blanc, spring vegetables, chive oil', 36, 'gluten_free', 'fish,dairy'],
    ['Mains', 'Filet de Boeuf', '8 oz tenderloin, béarnaise, pommes purée, glazed carrots', 42, 'gluten_free', 'dairy,egg'],
    ['Mains', 'Rack of Lamb', 'Herb crust, ratatouille, rosemary jus', 40, '', 'gluten,sulphites'],
    ['Mains', 'Wild Mushroom Risotto', 'Arborio rice, porcini, black truffle, parmesan', 27, 'vegetarian,gluten_free', 'dairy'],
    ['Mains', 'Ratatouille Provençale', 'Slow-roasted summer vegetables, basil, olive oil, toasted pine nuts', 24, 'vegan,gluten_free', 'nuts'],
    ['Mains', 'Gnocchi Parisienne', 'Choux-pastry gnocchi, brown butter, sage, aged Comté', 26, 'vegetarian', 'dairy,gluten,egg'],
    ['Mains', 'Bouillabaisse Marseillaise', "Chef's special (Fri & Sat) – saffron fish stew, rouille, croûtons", 38, 'spicy', 'fish,shellfish,gluten'],
    ['Sides', 'Pommes Frites', 'Triple-cooked fries, sea salt, aïoli on the side', 8, 'vegan,gluten_free', ''],
    ['Sides', 'Haricots Verts Amandine', 'Green beans, toasted almonds, lemon', 9, 'vegetarian,gluten_free', 'nuts,dairy'],
    ['Sides', 'Gratin Dauphinois', 'Creamy baked potato, nutmeg, Gruyère', 10, 'vegetarian,gluten_free', 'dairy'],
    ['Desserts', 'Crème Brûlée', 'Madagascan vanilla custard, caramelised sugar crust', 11, 'vegetarian,gluten_free,signature', 'dairy,egg'],
    ['Desserts', 'Dark Chocolate Fondant', 'Warm molten centre, vanilla ice cream (allow 15 minutes)', 13, 'vegetarian,signature', 'dairy,gluten,egg'],
    ['Desserts', 'Tarte Tatin', 'Caramelised apple tart, crème fraîche', 12, 'vegetarian', 'dairy,gluten'],
    ['Desserts', 'Lemon Tart', 'Sweet pastry, lemon curd, toasted meringue', 11, 'vegetarian', 'dairy,gluten,egg'],
    ['Desserts', 'Sorbet Trio', 'Raspberry, mango and lemon verbena', 9, 'vegan,gluten_free', ''],
    ['Desserts', 'Cheese Plate', 'Three French cheeses, quince paste, walnuts, crackers', 16, 'vegetarian', 'dairy,nuts,gluten'],
    ['Drinks', 'French 75', 'Gin, lemon, sugar, topped with Champagne', 15, 'vegan,gluten_free', 'sulphites'],
    ['Drinks', 'Kir Royale', 'Champagne with crème de cassis', 14, 'vegan,gluten_free', 'sulphites'],
    ['Drinks', 'Lillet Spritz', 'Lillet blanc, sparkling water, orange', 13, 'vegan,gluten_free', 'sulphites'],
    ['Drinks', 'Jardin Mocktail', 'Cucumber, elderflower, lime, soda (alcohol-free)', 9, 'vegan,gluten_free', ''],
    ['Drinks', 'Sancerre (glass)', 'Loire Valley Sauvignon Blanc, crisp and mineral', 14, 'vegan,gluten_free', 'sulphites'],
    ['Drinks', 'Bordeaux Rouge (glass)', 'Merlot-led blend, soft and fruity', 13, 'vegan,gluten_free', 'sulphites'],
    ['Drinks', 'Champagne Brut (glass)', 'House Champagne, fine bubbles', 18, 'vegan,gluten_free', 'sulphites'],
    ['Drinks', 'Espresso / Café Crème', 'Freshly ground, served with a madeleine', 4, 'vegetarian', 'dairy,gluten,egg'],
    ['Drinks', 'Herbal Tea', 'Verbena, chamomile or mint', 5, 'vegan,gluten_free', ''],
    ['Kids', "Children's Menu", 'Choose pasta with butter, grilled chicken with fries, or fish and mash, plus a scoop of ice cream (under 12)', 12, '', 'dairy,gluten'],
  ];
  M.forEach((m, i) => run('INSERT INTO menu_items(category,name,description,price,tags,allergens,sort) VALUES(?,?,?,?,?,?,?)', ...m, i));
}
