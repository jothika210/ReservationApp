// CRUD for customers, tables and booking statuses + reservation reads.
import { all, get, run, tx } from './db.js';
import { clock } from './time.js';

export class HttpError extends Error {
  constructor(status, message, extra = {}) { super(message); this.status = status; this.extra = extra; }
}

const need = (cond, msg) => { if (!cond) throw new HttpError(400, msg); };
const clean = s => (typeof s === 'string' ? s.trim() : s);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const PERSONAS = ['manual', 'confirms', 'cancels', 'reschedules', 'hesitant', 'no_answer'];

export function normPhone(p) {
  if (!p) return null;
  const s = String(p).trim();
  const digits = s.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) throw new HttpError(400, 'Phone number looks invalid');
  return (s.startsWith('+') ? '+' : '') + digits;
}

// ---------------- customers ----------------
export const customers = {
  list: (q) => q
    ? all(`SELECT * FROM customers WHERE name LIKE ? OR email LIKE ? OR phone LIKE ? ORDER BY name`, `%${q}%`, `%${q}%`, `%${q}%`)
    : all('SELECT * FROM customers ORDER BY name'),
  get: id => get('SELECT * FROM customers WHERE id=?', id),
  byEmail: email => email ? get('SELECT * FROM customers WHERE lower(email)=lower(?)', email) : undefined,
  create(b) {
    const name = clean(b.name), email = clean(b.email) || null;
    need(name, 'name is required');
    need(!email || EMAIL_RE.test(email), 'email looks invalid');
    need(!b.sim_persona || PERSONAS.includes(b.sim_persona), `sim_persona must be one of ${PERSONAS.join(', ')}`);
    if (email && customers.byEmail(email)) throw new HttpError(409, 'A customer with this email already exists');
    const now = Date.now();
    const r = run(`INSERT INTO customers(name,email,phone,notes,consent_calls,sim_persona,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)`,
      name, email, normPhone(b.phone), b.notes || '', b.consent_calls ? 1 : 0, b.sim_persona || 'manual', now, now);
    return customers.get(r.lastInsertRowid);
  },
  update(id, b) {
    const cur = customers.get(id);
    if (!cur) throw new HttpError(404, 'Customer not found');
    const m = { ...cur, ...b };
    const email = clean(m.email) || null;
    need(clean(m.name), 'name is required');
    need(!email || EMAIL_RE.test(email), 'email looks invalid');
    need(PERSONAS.includes(m.sim_persona), `sim_persona must be one of ${PERSONAS.join(', ')}`);
    const other = customers.byEmail(email);
    if (other && other.id !== id) throw new HttpError(409, 'Another customer already uses this email');
    run(`UPDATE customers SET name=?,email=?,phone=?,notes=?,consent_calls=?,sim_persona=?,updated_at=? WHERE id=?`,
      clean(m.name), email, normPhone(m.phone), m.notes || '', m.consent_calls ? 1 : 0, m.sim_persona, Date.now(), id);
    return customers.get(id);
  },
  remove(id) {
    if (!customers.get(id)) throw new HttpError(404, 'Customer not found');
    return tx(() => {
      const live = get(`SELECT COUNT(*) n FROM reservations r JOIN booking_statuses s ON s.code=r.status WHERE r.customer_id=? AND s.holds_table=1`, id).n;
      if (live) throw new HttpError(409, `Customer has ${live} active reservation(s) – cancel them first`);
      for (const r of all('SELECT id FROM reservations WHERE customer_id=?', id)) reservations.purge(r.id);
      run('DELETE FROM customers WHERE id=?', id);
      return { deleted: true };
    });
  },
};

// ---------------- tables ----------------
export const tables = {
  list: () => all('SELECT * FROM dining_tables ORDER BY id'),
  get: id => get('SELECT * FROM dining_tables WHERE id=?', id),
  create(b) {
    const name = clean(b.name), capacity = +b.capacity, min = b.min_capacity === undefined ? 1 : +b.min_capacity;
    need(name, 'name is required');
    need(Number.isInteger(capacity) && capacity > 0, 'capacity must be a positive integer');
    need(Number.isInteger(min) && min > 0 && min <= capacity, 'min_capacity must be between 1 and capacity');
    if (get('SELECT 1 x FROM dining_tables WHERE name=?', name)) throw new HttpError(409, 'A table with this name exists');
    const r = run('INSERT INTO dining_tables(name,capacity,min_capacity,area,active) VALUES(?,?,?,?,?)', name, capacity, min, b.area || 'Main room', b.active === false ? 0 : 1);
    return tables.get(r.lastInsertRowid);
  },
  update(id, b) {
    const cur = tables.get(id);
    if (!cur) throw new HttpError(404, 'Table not found');
    const m = { ...cur, ...b };
    const capacity = +m.capacity, min = +m.min_capacity;
    need(clean(m.name), 'name is required');
    need(Number.isInteger(capacity) && capacity > 0, 'capacity must be a positive integer');
    need(Number.isInteger(min) && min > 0 && min <= capacity, 'min_capacity must be between 1 and capacity');
    const dup = get('SELECT id FROM dining_tables WHERE name=? AND id<>?', clean(m.name), id);
    if (dup) throw new HttpError(409, 'A table with this name exists');
    // Don't strand upcoming bookings on a table that shrinks or is deactivated.
    const future = all(`SELECT r.party_size FROM reservations r JOIN booking_statuses s ON s.code=r.status
                        WHERE r.table_id=? AND s.holds_table=1 AND r.ends_at>?`, id, clock.now());
    if ((!m.active || m.active === 0) && future.length) throw new HttpError(409, `Table has ${future.length} upcoming reservation(s)`);
    if (future.some(f => f.party_size > capacity || f.party_size < min)) throw new HttpError(409, 'New capacity conflicts with an upcoming reservation');
    run('UPDATE dining_tables SET name=?,capacity=?,min_capacity=?,area=?,active=? WHERE id=?', clean(m.name), capacity, min, m.area || 'Main room', m.active ? 1 : 0, id);
    return tables.get(id);
  },
  remove(id) {
    if (!tables.get(id)) throw new HttpError(404, 'Table not found');
    const used = get('SELECT COUNT(*) n FROM reservations WHERE table_id=?', id).n;
    if (used) throw new HttpError(409, 'Table has reservation history – deactivate it instead (active=false)');
    run('DELETE FROM dining_tables WHERE id=?', id);
    return { deleted: true };
  },
};

// ---------------- booking statuses ----------------
export const statuses = {
  list: () => all('SELECT * FROM booking_statuses ORDER BY sort, code'),
  get: code => get('SELECT * FROM booking_statuses WHERE code=?', code),
  create(b) {
    const code = clean(b.code)?.toLowerCase();
    need(code && /^[a-z_]+$/.test(code), 'code must be lowercase letters/underscores');
    need(clean(b.label), 'label is required');
    if (statuses.get(code)) throw new HttpError(409, 'Status already exists');
    run('INSERT INTO booking_statuses(code,label,color,holds_table,sort) VALUES(?,?,?,?,?)', code, clean(b.label), b.color || '#888888', b.holds_table === false || b.holds_table === 0 ? 0 : 1, +b.sort || 99);
    return statuses.get(code);
  },
  update(code, b) {
    const cur = statuses.get(code);
    if (!cur) throw new HttpError(404, 'Status not found');
    const m = { ...cur, ...b };
    if (+m.holds_table !== cur.holds_table && get('SELECT 1 x FROM reservations WHERE status=? LIMIT 1', code))
      throw new HttpError(409, 'Cannot change holds_table while reservations use this status');
    run('UPDATE booking_statuses SET label=?,color=?,holds_table=?,sort=? WHERE code=?', clean(m.label), m.color, m.holds_table ? 1 : 0, +m.sort || 0, code);
    return statuses.get(code);
  },
  remove(code) {
    if (!statuses.get(code)) throw new HttpError(404, 'Status not found');
    if (['booked', 'confirmed', 'cancelled'].includes(code)) throw new HttpError(409, 'Core statuses cannot be deleted');
    if (get('SELECT 1 x FROM reservations WHERE status=? LIMIT 1', code)) throw new HttpError(409, 'Status is in use');
    run('DELETE FROM booking_statuses WHERE code=?', code);
    return { deleted: true };
  },
};

// ---------------- reservations (reads + purge; writes live in booking.js) ----------------
const RES_SELECT = `
  SELECT r.*, c.name AS customer_name, c.email AS customer_email, c.phone AS customer_phone,
         t.name AS table_name, t.area AS table_area, t.capacity AS table_capacity,
         s.label AS status_label, s.color AS status_color, s.holds_table AS holds_table
  FROM reservations r
  JOIN customers c ON c.id=r.customer_id
  LEFT JOIN dining_tables t ON t.id=r.table_id
  JOIN booking_statuses s ON s.code=r.status`;

export const reservations = {
  get: id => get(`${RES_SELECT} WHERE r.id=?`, id),
  byCode: code => get(`${RES_SELECT} WHERE r.confirmation_code=?`, String(code || '').toUpperCase()),
  list({ date, status, customer_id, from, upcoming } = {}) {
    const w = [], p = [];
    if (date) { w.push('r.date=?'); p.push(date); }
    if (from) { w.push('r.date>=?'); p.push(from); }
    if (status) { w.push('r.status=?'); p.push(status); }
    if (customer_id) { w.push('r.customer_id=?'); p.push(+customer_id); }
    if (upcoming) { w.push('r.ends_at>?', 's.holds_table=1'); p.push(clock.now()); }
    return all(`${RES_SELECT} ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY r.starts_at, r.id`, ...p);
  },
  events: id => all('SELECT * FROM reservation_events WHERE reservation_id=? ORDER BY id', id),
  purge(id) {
    run('DELETE FROM table_slots WHERE reservation_id=?', id);
    run('DELETE FROM reservation_events WHERE reservation_id=?', id);
    run('DELETE FROM jobs WHERE reservation_id=?', id);
    run('DELETE FROM calls WHERE reservation_id=?', id);
    run('DELETE FROM outbox WHERE reservation_id=?', id);
    run('DELETE FROM reservations WHERE id=?', id);
  },
};

// ---------------- menu ----------------
export const MENU_CATEGORIES = ['Starters', 'Mains', 'Sides', 'Desserts', 'Drinks', 'Kids'];
const csv = v => (Array.isArray(v) ? v : String(v || '').split(',')).map(s => s.trim().toLowerCase()).filter(Boolean).join(',');
const STOP = new Set(['the', 'what', 'you', 'have', 'any', 'your', 'menu', 'show', 'tell', 'about', 'are', 'there', 'with', 'for', 'and', 'can', 'could', 'please', 'give', 'see', 'got', 'whats', 'what\'s', 'does', 'serve', 'dish', 'dishes', 'food', 'options', 'option', 'that', 'this', 'which', 'some', 'from', 'like', 'want', 'would', 'how', 'much', 'price', 'cost', 'cook', 'eat', 'good', 'best', 'popular']);

export const menu = {
  get: id => get('SELECT * FROM menu_items WHERE id=?', id),
  /** filters: category, dietary (vegan|vegetarian|gluten_free|nut_free), signature, query (free text), all (include unavailable) */
  list({ category, dietary, signature, query, all: includeAll } = {}) {
    let items = all(`SELECT * FROM menu_items ${includeAll ? '' : 'WHERE available=1'} ORDER BY sort, id`);
    if (category) items = items.filter(i => i.category.toLowerCase() === String(category).toLowerCase());
    const has = (i, t) => i.tags.split(',').includes(t);
    if (dietary === 'vegan') items = items.filter(i => has(i, 'vegan'));
    else if (dietary === 'vegetarian') items = items.filter(i => has(i, 'vegetarian') || has(i, 'vegan'));
    else if (dietary === 'gluten_free') items = items.filter(i => has(i, 'gluten_free'));
    else if (dietary === 'nut_free') items = items.filter(i => !i.allergens.split(',').includes('nuts'));
    else if (dietary === 'dairy_free') items = items.filter(i => !i.allergens.split(',').includes('dairy'));
    if (signature) items = items.filter(i => has(i, 'signature'));
    if (query) {
      const toks = String(query).toLowerCase().match(/[a-zà-ÿ']{3,}/g)?.filter(w => !STOP.has(w)) || [];
      if (toks.length) {
        const score = i => { const hay = `${i.name} ${i.description} ${i.category}`.toLowerCase(); return toks.filter(w => hay.includes(w.replace(/s$/, ''))).length; };
        items = items.map(i => [score(i), i]).filter(([s]) => s > 0).sort((a, b) => b[0] - a[0]).map(([, i]) => i);
      }
    }
    return items.map(i => ({ ...i, tags: i.tags ? i.tags.split(',') : [], allergens: i.allergens ? i.allergens.split(',') : [] }));
  },
  create(b) {
    const name = clean(b.name), price = Number(b.price);
    need(name, 'name is required');
    need(MENU_CATEGORIES.includes(b.category), `category must be one of ${MENU_CATEGORIES.join(', ')}`);
    need(Number.isFinite(price) && price >= 0, 'price must be a number');
    const r = run('INSERT INTO menu_items(category,name,description,price,tags,allergens,available,sort) VALUES(?,?,?,?,?,?,?,?)',
      b.category, name, b.description || '', price, csv(b.tags), csv(b.allergens), b.available === false || b.available === 0 ? 0 : 1, +b.sort || 999);
    return menu.list({ all: true }).find(i => i.id === r.lastInsertRowid);
  },
  update(id, b) {
    const cur = menu.get(id);
    if (!cur) throw new HttpError(404, 'Menu item not found');
    const m = { ...cur, ...b };
    need(clean(m.name), 'name is required');
    need(MENU_CATEGORIES.includes(m.category), `category must be one of ${MENU_CATEGORIES.join(', ')}`);
    need(Number.isFinite(Number(m.price)) && Number(m.price) >= 0, 'price must be a number');
    run('UPDATE menu_items SET category=?,name=?,description=?,price=?,tags=?,allergens=?,available=?,sort=? WHERE id=?',
      m.category, clean(m.name), m.description || '', Number(m.price), csv(m.tags), csv(m.allergens), m.available ? 1 : 0, +m.sort || 0, id);
    return menu.list({ all: true }).find(i => i.id === id);
  },
  remove(id) {
    if (!menu.get(id)) throw new HttpError(404, 'Menu item not found');
    run('DELETE FROM menu_items WHERE id=?', id);
    return { deleted: true };
  },
};
