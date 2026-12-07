// Minimal HTTP layer (node:http): router, JSON API, static files.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { all, get } from './db.js';
import { config } from './config.js';
import { clock, isoDate } from './time.js';
import { HttpError, customers, tables, statuses, reservations, menu, MENU_CATEGORIES } from './repo.js';
import { createReservation, updateReservation, deleteReservation, cancelReservation, setStatus, checkAvailability, dayGrid } from './booking.js';
import { createSession, handleChat, history, brainName } from './agent/loop.js';
import { listCalls, getCall, guestSays, hangup } from './calls.js';
import { listEmails, getEmail, retryEmail, emailMode, sendTestEmail } from './notify.js';
import { listJobs } from './queue.js';
import { tick, triggerFollowUpNow, setClockOffset } from './scheduler.js';

const PUB = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon', '.json': 'application/json' };

const routes = [];
const route = (method, pattern, handler) => {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:([a-z_]+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '/?$');
  routes.push({ method, re, keys, handler });
};
const int = (v, name = 'id') => { const n = Number(v); if (!Number.isInteger(n)) throw new HttpError(400, `${name} must be an integer`); return n; };
const found = (x, what) => { if (!x) throw new HttpError(404, `${what} not found`); return x; };

// ---- meta
route('GET', '/api/config', () => ({ restaurant: config.restaurant, brain: brainName(), email: emailMode(), realCalls: config.realCalls, clock: { now: clock.now(), offset_ms: clock.getOffset() }, followUp: config.followUp }));
route('GET', '/api/stats', () => {
  const today = isoDate(clock.now());
  const q = (sql, ...p) => get(sql, ...p).n;
  return {
    today,
    reservations_today: q(`SELECT COUNT(*) n FROM reservations r JOIN booking_statuses s ON s.code=r.status WHERE r.date=? AND s.holds_table=1`, today),
    covers_today: get(`SELECT COALESCE(SUM(r.party_size),0) n FROM reservations r JOIN booking_statuses s ON s.code=r.status WHERE r.date=? AND s.holds_table=1`, today).n,
    upcoming: q(`SELECT COUNT(*) n FROM reservations r JOIN booking_statuses s ON s.code=r.status WHERE r.ends_at>? AND s.holds_table=1`, clock.now()),
    confirmed: q(`SELECT COUNT(*) n FROM reservations WHERE status='confirmed' AND ends_at>?`, clock.now()),
    awaiting_confirmation: q(`SELECT COUNT(*) n FROM reservations WHERE status IN ('booked','unconfirmed') AND ends_at>?`, clock.now()),
    calls_pending: q(`SELECT COUNT(*) n FROM jobs WHERE status='pending'`),
    calls_live: q(`SELECT COUNT(*) n FROM calls WHERE status IN ('ringing','in_progress')`),
    emails_sent: q(`SELECT COUNT(*) n FROM outbox WHERE status='sent'`),
    emails_queued: q(`SELECT COUNT(*) n FROM outbox WHERE status IN ('pending','sending')`),
    emails_failed: q(`SELECT COUNT(*) n FROM outbox WHERE status='failed'`),
  };
});
route('POST', '/api/clock', ({ body }) => {
  if (body.reset) setClockOffset(0);
  else if (body.advance_hours !== undefined) setClockOffset(clock.getOffset() + Number(body.advance_hours) * 3600000);
  else throw new HttpError(400, 'Send {advance_hours:n} or {reset:true}');
  return tick().then(t => ({ now: clock.now(), offset_ms: clock.getOffset(), tick: t }));
});
route('POST', '/api/scheduler/tick', () => tick());
route('GET', '/api/jobs', () => listJobs());

// ---- customers
route('GET', '/api/customers', ({ query }) => customers.list(query.q));
route('POST', '/api/customers', ({ body }) => ({ status: 201, body: customers.create(body) }));
route('GET', '/api/customers/:id', ({ params }) => found(customers.get(int(params.id)), 'Customer'));
route('PUT', '/api/customers/:id', ({ params, body }) => customers.update(int(params.id), body));
route('DELETE', '/api/customers/:id', ({ params }) => customers.remove(int(params.id)));

// ---- tables
route('GET', '/api/tables', () => tables.list());
route('POST', '/api/tables', ({ body }) => ({ status: 201, body: tables.create(body) }));
route('GET', '/api/tables/:id', ({ params }) => found(tables.get(int(params.id)), 'Table'));
route('PUT', '/api/tables/:id', ({ params, body }) => tables.update(int(params.id), body));
route('DELETE', '/api/tables/:id', ({ params }) => tables.remove(int(params.id)));

// ---- booking statuses
route('GET', '/api/statuses', () => statuses.list());
route('POST', '/api/statuses', ({ body }) => ({ status: 201, body: statuses.create(body) }));
route('GET', '/api/statuses/:code', ({ params }) => found(statuses.get(params.code), 'Status'));
route('PUT', '/api/statuses/:code', ({ params, body }) => statuses.update(params.code, body));
route('DELETE', '/api/statuses/:code', ({ params }) => statuses.remove(params.code));

// ---- menu
route('GET', '/api/menu', ({ query }) => menu.list({ category: query.category, dietary: query.dietary, query: query.q, signature: query.signature === '1', all: query.all === '1' }));
route('GET', '/api/menu/categories', () => MENU_CATEGORIES);
route('POST', '/api/menu', ({ body }) => ({ status: 201, body: menu.create(body) }));
route('GET', '/api/menu/:id', ({ params }) => found(menu.get(int(params.id)), 'Menu item'));
route('PUT', '/api/menu/:id', ({ params, body }) => menu.update(int(params.id), body));
route('DELETE', '/api/menu/:id', ({ params }) => menu.remove(int(params.id)));
route('GET', '/api/info', () => ({ ...config.restaurant }));

// ---- availability
route('GET', '/api/availability', ({ query }) => checkAvailability({ date: query.date, time: query.time, party_size: query.party_size }));
route('GET', '/api/availability/day', ({ query }) => dayGrid(query.date, int(query.party_size || 2, 'party_size')));

// ---- reservations
route('GET', '/api/reservations', ({ query }) => reservations.list({ date: query.date, status: query.status, customer_id: query.customer_id, from: query.from, upcoming: query.upcoming === '1' }));
route('POST', '/api/reservations', ({ body }) => { const r = createReservation({ ...body, source: body.source || 'api' }); return { status: r.duplicate ? 200 : 201, body: r }; });
route('GET', '/api/reservations/:id', ({ params }) => { const r = found(reservations.get(int(params.id)), 'Reservation'); return { ...r, events: reservations.events(r.id), calls: all('SELECT id,attempt,status,outcome,created_at FROM calls WHERE reservation_id=? ORDER BY id', r.id), emails: all('SELECT id,kind,status,sent_at FROM outbox WHERE reservation_id=? ORDER BY id', r.id) }; });
route('PUT', '/api/reservations/:id', ({ params, body }) => updateReservation(int(params.id), body));
route('DELETE', '/api/reservations/:id', ({ params }) => deleteReservation(int(params.id)));
route('PUT', '/api/reservations/:id/status', ({ params, body }) => setStatus(int(params.id), body.status, { source: 'api' }));
route('POST', '/api/reservations/:id/cancel', ({ params, body }) => cancelReservation(int(params.id), { source: 'api', reason: body.reason || '' }));
route('POST', '/api/reservations/:id/call', async ({ params }) => { const id = int(params.id); found(reservations.get(id), 'Reservation'); await triggerFollowUpNow(id); return { queued: true }; });

// ---- calls & emails
route('GET', '/api/calls', () => listCalls());
route('GET', '/api/calls/:id', ({ params }) => found(getCall(int(params.id)), 'Call'));
route('POST', '/api/calls/:id/say', ({ params, body }) => guestSays(int(params.id), body.text));
route('POST', '/api/calls/:id/hangup', ({ params }) => hangup(int(params.id)));
route('GET', '/api/emails', () => listEmails());
route('GET', '/api/emails/:id', ({ params }) => found(getEmail(int(params.id)), 'Email'));
route('POST', '/api/emails/test', ({ body }) => sendTestEmail(body.to));
route('POST', '/api/emails/:id/retry', async ({ params }) => { const retried = retryEmail(int(params.id)); await tick(); return { retried }; });

// ---- chat
route('POST', '/api/chat/session', () => ({ session_id: createSession() }));
route('GET', '/api/chat/:id/history', ({ params }) => found(history(params.id), 'Session'));
route('POST', '/api/chat', ({ body }) => {
  if (!body.session_id) throw new HttpError(400, 'session_id is required');
  return handleChat(body.session_id, body.message);
});

async function readBody(req) {
  const chunks = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > 1e6) throw new HttpError(413, 'Body too large'); chunks.push(c); }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new HttpError(400, 'Body must be valid JSON'); }
}

function serveStatic(url, res) {
  let p = decodeURIComponent(url.pathname);
  if (p === '/') p = '/index.html';
  const file = path.normalize(path.join(PUB, p));
  if (!file.startsWith(PUB) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('Not found'); }
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
  fs.createReadStream(file).pipe(res);
}

export function createServer() {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(body)); };
    if (!url.pathname.startsWith('/api/')) return serveStatic(url, res);
    try {
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = url.pathname.match(r.re);
        if (!m) continue;
        const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
        const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readBody(req) : {};
        const out = await r.handler({ params, query: Object.fromEntries(url.searchParams), body });
        return out && out.status && out.body !== undefined ? send(out.status, out.body) : send(200, out ?? {});
      }
      send(404, { error: 'Not found' });
    } catch (e) {
      if (e instanceof HttpError || e.status) return send(e.status || 400, { error: e.message, code: e.code, ...(e.extra?.alternatives ? { alternatives: e.extra.alternatives } : {}) });
      console.error('[http] unhandled', e);
      send(500, { error: 'Internal server error' });
    }
  });
}
