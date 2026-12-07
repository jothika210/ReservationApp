// The booking engine: availability, table assignment and every reservation write.
// Every write runs inside one BEGIN IMMEDIATE transaction, and table occupancy is
// stored as (table, 30-min slot) rows with a PRIMARY KEY – double-booking is
// impossible even if two requests race.
import crypto from 'node:crypto';
import { all, get, run, tx } from './db.js';
import { config } from './config.js';
import { clock, isValidDate, isValidTime, parseLocal, minutesOf, timeFromMinutes, addDays, slotKeys, niceTime, niceDate, isoDate } from './time.js';
import { HttpError, customers, tables, statuses, reservations } from './repo.js';
import { queueEmail } from './notify.js';
import { scheduleFollowUp, cancelJobs, logEvent } from './queue.js';

const R = config.restaurant;
const DUR_MS = R.durationMinutes * 60000;

export class BookingError extends HttpError {
  constructor(code, message, extra = {}) { super(extra.status || 409, message, extra); this.code = code; }
}

export function validateSlot({ date, time, party_size }, { allowPast = false } = {}) {
  if (!isValidDate(date)) throw new BookingError('bad_date', 'Date must be a real calendar date formatted YYYY-MM-DD', { status: 400 });
  if (!isValidTime(time)) throw new BookingError('bad_time', 'Time must be HH:MM (24h)', { status: 400 });
  const party = Number(party_size);
  if (!Number.isInteger(party) || party < 1) throw new BookingError('bad_party', 'Party size must be a whole number of at least 1', { status: 400 });
  if (party > R.maxPartySize) throw new BookingError('party_too_large', `For parties larger than ${R.maxPartySize} please call us on ${R.phone}.`, { status: 422 });
  const m = minutesOf(time);
  if (m % R.slotMinutes) throw new BookingError('off_grid', 'We seat guests on the hour and half hour (e.g. 19:00 or 19:30).', { status: 422 });
  if (m < minutesOf(R.open) || m > minutesOf(R.lastSeating))
    throw new BookingError('outside_hours', `We seat guests between ${niceTime(R.open)} and ${niceTime(R.lastSeating)}.`, { status: 422 });
  const startsAt = parseLocal(date, time);
  if (!allowPast && startsAt <= clock.now()) throw new BookingError('in_past', 'That time has already passed.', { status: 422 });
  return { party, startsAt, endsAt: startsAt + DUR_MS };
}

/** Smallest free table that fits the party (optionally preferring a specific table). */
export function findFreeTable(startsAt, endsAt, party, { exclude = null, prefer = null } = {}) {
  const sql = `SELECT t.* FROM dining_tables t
    WHERE t.active=1 AND t.capacity>=? AND t.capacity<=? AND t.min_capacity<=?
      AND NOT EXISTS (SELECT 1 FROM table_slots s WHERE s.table_id=t.id AND s.slot_ts>=? AND s.slot_ts<? AND (? IS NULL OR s.reservation_id<>?))
    ORDER BY ${prefer ? 'CASE WHEN t.id=? THEN 0 ELSE 1 END,' : ''} t.capacity, t.id LIMIT 1`;
  const p = [party, party + 2, party, startsAt, endsAt, exclude, exclude];
  if (prefer) p.push(prefer);
  return get(sql, ...p);
}

export function alternatives({ date, time, party_size }, exclude = null) {
  const party = Number(party_size), want = minutesOf(time), out = [];
  const cands = [];
  for (let m = minutesOf(R.open); m <= minutesOf(R.lastSeating); m += R.slotMinutes) if (m !== want) cands.push(m);
  cands.sort((a, b) => Math.abs(a - want) - Math.abs(b - want) || a - b);
  for (const m of cands) {
    const t = timeFromMinutes(m), s = parseLocal(date, t);
    if (s <= clock.now()) continue;
    const tb = findFreeTable(s, s + DUR_MS, party, { exclude });
    if (tb) out.push({ date, time: t, area: tb.area });
    if (out.length >= 4) break;
  }
  out.sort((a, b) => a.time.localeCompare(b.time));
  if (out.length < 3) { // nothing (much) that day – try the same time on the following days
    for (let d = 1; d <= 3 && out.length < 5; d++) {
      const nd = addDays(date, d), s = parseLocal(nd, time);
      if (s <= clock.now()) continue;
      const tb = findFreeTable(s, s + DUR_MS, party, { exclude });
      if (tb) out.push({ date: nd, time, area: tb.area });
    }
  }
  return out;
}

export function checkAvailability(q, exclude = null) {
  const v = validateSlot(q);
  const table = findFreeTable(v.startsAt, v.endsAt, v.party, { exclude });
  return table
    ? { available: true, date: q.date, time: q.time, party_size: v.party, table: { id: table.id, name: table.name, area: table.area, capacity: table.capacity } }
    : { available: false, date: q.date, time: q.time, party_size: v.party, alternatives: alternatives(q, exclude) };
}

/** Free-table count for each grid time on a date (drives the UI time picker). */
export function dayGrid(date, party) {
  const out = [];
  for (let m = minutesOf(R.open); m <= minutesOf(R.lastSeating); m += R.slotMinutes) {
    const time = timeFromMinutes(m), s = parseLocal(date, time);
    if (s <= clock.now()) { out.push({ time, free: 0, past: true }); continue; }
    const n = all(`SELECT t.id FROM dining_tables t WHERE t.active=1 AND t.capacity>=? AND t.capacity<=? AND t.min_capacity<=?
      AND NOT EXISTS (SELECT 1 FROM table_slots s WHERE s.table_id=t.id AND s.slot_ts>=? AND s.slot_ts<?)`, party, party + 2, party, s, s + DUR_MS).length;
    out.push({ time, free: n });
  }
  return out;
}

function insertSlots(tableId, resId, startsAt, endsAt) {
  try {
    for (const k of slotKeys(startsAt, endsAt)) run('INSERT INTO table_slots(table_id,slot_ts,reservation_id) VALUES(?,?,?)', tableId, k, resId);
  } catch (e) {
    if (/UNIQUE|constraint/i.test(e.message)) throw new BookingError('conflict', 'That table was just taken by another booking');
    throw e;
  }
}

const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const newCode = () => 'LM-' + Array.from(crypto.randomBytes(6), b => CODE_CHARS[b % CODE_CHARS.length]).join('');

export function createReservation(input) {
  const v = validateSlot(input);
  return tx(() => {
    if (input.idempotency_key) {
      const ex = get('SELECT id FROM reservations WHERE idempotency_key=?', input.idempotency_key);
      if (ex) return { reservation: reservations.get(ex.id), duplicate: true };
    }
    let customer;
    if (input.customer_id) {
      customer = customers.get(+input.customer_id);
      if (!customer) throw new HttpError(404, 'Customer not found');
    } else {
      if (!input.name) throw new BookingError('missing_name', 'Guest name is required', { status: 400 });
      customer = customers.byEmail(input.email);
      if (customer) {
        const patch = {};
        if (input.phone && input.phone !== customer.phone) patch.phone = input.phone;
        if (input.name && customer.name.toLowerCase() !== input.name.toLowerCase() && customer.name.split(' ').length < input.name.split(' ').length) patch.name = input.name;
        if (Object.keys(patch).length) customer = customers.update(customer.id, patch);
      } else customer = customers.create({ name: input.name, email: input.email, phone: input.phone });
    }
    if (input.consent_calls && !customer.consent_calls) customer = customers.update(customer.id, { consent_calls: 1 });

    const overlap = get(`SELECT r.confirmation_code c FROM reservations r JOIN booking_statuses s ON s.code=r.status
      WHERE r.customer_id=? AND s.holds_table=1 AND r.starts_at<? AND r.ends_at>?`, customer.id, v.endsAt, v.startsAt);
    if (overlap) throw new BookingError('customer_overlap', `${customer.name} already has a reservation (${overlap.c}) overlapping that time.`);

    const table = findFreeTable(v.startsAt, v.endsAt, v.party);
    if (!table) throw new BookingError('unavailable', 'No table is free at that time.', { alternatives: alternatives(input) });

    const now = Date.now();
    let code = newCode();
    while (get('SELECT 1 x FROM reservations WHERE confirmation_code=?', code)) code = newCode();
    const status = input.status && statuses.get(input.status) ? input.status : 'booked';
    const id = run(`INSERT INTO reservations(confirmation_code,customer_id,table_id,party_size,date,time,starts_at,ends_at,status,special_requests,source,idempotency_key,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, code, customer.id, table.id, v.party, input.date, input.time, v.startsAt, v.endsAt, status,
      input.special_requests || '', input.source || 'api', input.idempotency_key || null, now, now).lastInsertRowid;
    insertSlots(table.id, id, v.startsAt, v.endsAt);
    logEvent(id, 'created', `Booked ${table.name} via ${input.source || 'api'}`);
    queueEmail('confirmation', id, `confirmation:${id}`);
    const res = reservations.get(id);
    scheduleFollowUp(res);
    return { reservation: res, duplicate: false };
  });
}

export function modifyReservation(id, ch, { source = 'api', confirm = false } = {}) {
  return tx(() => {
    const cur = reservations.get(id);
    if (!cur) throw new HttpError(404, 'Reservation not found');
    if (!cur.holds_table) throw new BookingError('not_modifiable', `This reservation is ${cur.status_label.toLowerCase()} and can't be changed.`);
    const next = { date: ch.date ?? cur.date, time: ch.time ?? cur.time, party_size: ch.party_size ?? cur.party_size };
    const timeChanged = next.date !== cur.date || next.time !== cur.time;
    const partyChanged = +next.party_size !== cur.party_size;
    const wantTable = ch.table_id && +ch.table_id !== cur.table_id ? +ch.table_id : null;
    let table = tables.get(cur.table_id), startsAt = cur.starts_at, endsAt = cur.ends_at, party = cur.party_size;

    if (timeChanged || partyChanged || wantTable) {
      const v = validateSlot(next);
      startsAt = v.startsAt; endsAt = v.endsAt; party = v.party;
      run('DELETE FROM table_slots WHERE reservation_id=?', id); // released; rolled back if we throw below
      if (wantTable) {
        const t = tables.get(wantTable);
        if (!t || !t.active) throw new BookingError('bad_table', 'Table not found or inactive', { status: 400 });
        if (party > t.capacity || party < t.min_capacity) throw new BookingError('bad_table', `${t.name} seats ${t.min_capacity}–${t.capacity}`, { status: 422 });
        if (get('SELECT 1 x FROM table_slots WHERE table_id=? AND slot_ts>=? AND slot_ts<?', t.id, startsAt, endsAt)) throw new BookingError('conflict', `${t.name} is already taken at that time`);
        table = t;
      } else {
        table = findFreeTable(startsAt, endsAt, party, { prefer: cur.table_id });
        if (!table) throw new BookingError('unavailable', 'No table is free at the new time.', { alternatives: alternatives(next, id) });
      }
      insertSlots(table.id, id, startsAt, endsAt);
    }

    let status = cur.status;
    if (ch.status && ch.status !== cur.status) { /* handled below by setStatus */ }
    else if (timeChanged) status = confirm ? 'confirmed' : (cur.status === 'confirmed' || cur.status === 'unconfirmed' ? 'booked' : cur.status);
    const version = cur.version + 1;
    run(`UPDATE reservations SET date=?,time=?,starts_at=?,ends_at=?,party_size=?,table_id=?,special_requests=?,status=?,version=?,updated_at=? WHERE id=?`,
      next.date, next.time, startsAt, endsAt, party, table.id, ch.special_requests ?? cur.special_requests, status, version, Date.now(), id);
    if (ch.customer_id && +ch.customer_id !== cur.customer_id) {
      if (!customers.get(+ch.customer_id)) throw new HttpError(404, 'Customer not found');
      run('UPDATE reservations SET customer_id=? WHERE id=?', +ch.customer_id, id);
    }
    const changed = [];
    if (timeChanged) changed.push(`time ${cur.date} ${cur.time} → ${next.date} ${next.time}`);
    if (partyChanged) changed.push(`party ${cur.party_size} → ${party}`);
    if (table.id !== cur.table_id) changed.push(`table ${cur.table_name} → ${table.name}`);
    if (ch.special_requests !== undefined && ch.special_requests !== cur.special_requests) changed.push('notes updated');
    if (changed.length) logEvent(id, 'modified', `${changed.join('; ')} (${source})`);

    if (ch.status && ch.status !== cur.status) setStatus(id, ch.status, { source });
    if (timeChanged || partyChanged || table.id !== cur.table_id || ch.special_requests !== undefined) {
      if (timeChanged) { cancelJobs(id); }
      const fresh = reservations.get(id);
      if (timeChanged && fresh.holds_table) scheduleFollowUp(fresh);
      if (changed.length) queueEmail('modified', id, `modified:${id}:${version}`);
    }
    return { reservation: reservations.get(id), changed };
  });
}

export function setStatus(id, code, { source = 'api', reason = '' } = {}) {
  return tx(() => {
    const cur = reservations.get(id);
    if (!cur) throw new HttpError(404, 'Reservation not found');
    const st = statuses.get(code);
    if (!st) throw new BookingError('bad_status', `Unknown status "${code}"`, { status: 400 });
    if (cur.status === code) return { reservation: cur, unchanged: true };
    if (st.holds_table && !cur.holds_table) { // re-opening: must win a table again
      const table = findFreeTable(cur.starts_at, cur.ends_at, cur.party_size, { prefer: cur.table_id });
      if (!table) throw new BookingError('unavailable', 'The table is no longer free, so this booking cannot be re-opened.', { alternatives: alternatives(cur, id) });
      insertSlots(table.id, id, cur.starts_at, cur.ends_at);
      run('UPDATE reservations SET table_id=? WHERE id=?', table.id, id);
    } else if (!st.holds_table && cur.holds_table) {
      run('DELETE FROM table_slots WHERE reservation_id=?', id); // release the table
    }
    const version = cur.version + 1;
    run('UPDATE reservations SET status=?, version=?, updated_at=? WHERE id=?', code, version, Date.now(), id);
    logEvent(id, 'status', `${cur.status} → ${code} (${source})${reason ? ': ' + reason : ''}`);
    if (!st.holds_table) cancelJobs(id);
    else if (!cur.holds_table) scheduleFollowUp(reservations.get(id));
    if (code === 'cancelled') queueEmail('cancelled', id, `cancelled:${id}:${version}`);
    return { reservation: reservations.get(id), unchanged: false };
  });
}

export function cancelReservation(id, { source = 'api', reason = '' } = {}) {
  const cur = reservations.get(id);
  if (!cur) throw new HttpError(404, 'Reservation not found');
  if (cur.status === 'cancelled') return { reservation: cur, already: true };
  if (!cur.holds_table) throw new BookingError('not_cancellable', `This reservation is ${cur.status_label.toLowerCase()} and can't be cancelled.`);
  return { ...setStatus(id, 'cancelled', { source, reason }), already: false };
}

export function updateReservation(id, body) {
  const ch = {};
  for (const k of ['date', 'time', 'party_size', 'special_requests', 'table_id', 'status', 'customer_id']) if (body[k] !== undefined) ch[k] = body[k];
  return modifyReservation(id, ch, { source: 'api' });
}

export function deleteReservation(id) {
  return tx(() => {
    if (!reservations.get(id)) throw new HttpError(404, 'Reservation not found');
    reservations.purge(id);
    return { deleted: true };
  });
}

/** Verify a guest owns a reservation: confirmation code + (email or phone), or email+phone. */
export function findForGuest({ confirmation_code, email, phone }) {
  const em = (email || '').trim().toLowerCase();
  const ph = (phone || '').replace(/\D/g, '');
  const matches = r => (em && r.customer_email?.toLowerCase() === em) || (ph.length >= 7 && (r.customer_phone || '').replace(/\D/g, '').endsWith(ph.slice(-9)));
  if (confirmation_code) {
    const r = reservations.byCode(confirmation_code);
    return r && matches(r) ? [r] : [];
  }
  if (em && ph) { // two independent factors on file
    const c = customers.byEmail(em);
    if (!c || (c.phone || '').replace(/\D/g, '').slice(-9) !== ph.slice(-9)) return [];
    return reservations.list({ customer_id: c.id, upcoming: true });
  }
  return [];
}

/** "When is a table free this week?" – free time windows for each day in a range. */
export function browseAvailability({ range = 'week', party_size = 2 } = {}) {
  const party = Math.max(1, Math.min(R.maxPartySize, Math.floor(+party_size || 2)));
  const today = isoDate(clock.now()), dow = d => { const [y, m, dd] = d.split('-').map(Number); return new Date(y, m - 1, dd).getDay(); };
  let dates;
  if (range === 'weekend') dates = Array.from({ length: 7 }, (_, i) => addDays(today, i)).filter(d => [0, 6].includes(dow(d))).slice(0, 2);
  else if (range === 'next_week') { const toMon = (8 - dow(today)) % 7 || 7; dates = Array.from({ length: 7 }, (_, i) => addDays(today, toMon + i)); }
  else dates = Array.from({ length: 7 }, (_, i) => addDays(today, i));
  const days = dates.map(date => {
    const free = dayGrid(date, party).filter(g => g.free > 0).map(g => g.time);
    const windows = []; // contiguous runs of free half-hour starts → "12:00–14:30"
    for (const t of free) {
      const last = windows.at(-1);
      if (last && minutesOf(t) - minutesOf(last.to) === R.slotMinutes) last.to = t; else windows.push({ from: t, to: t });
    }
    return { date, label: niceDate(date), free_times: free, windows: windows.map(w => w.from === w.to ? niceTime(w.from) : `${niceTime(w.from)}–${niceTime(w.to)}`), full: !free.length };
  });
  return { range, party_size: party, days };
}
