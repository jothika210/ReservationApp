import test from 'node:test';
import assert from 'node:assert/strict';
import { B, config, all, get, run, day, guest, book, reservations, notify } from './helpers.js';

test('never double-books: 30 racing requests for one slot fill exactly the fitting tables', async () => {
  const date = day(5);
  const results = await Promise.allSettled(Array.from({ length: 30 }, (_, i) =>
    Promise.resolve().then(() => B.createReservation({ customer_id: guest().id, party_size: 2, date, time: '20:00', source: 'test' }))));
  const ok = results.filter(r => r.status === 'fulfilled');
  const failed = results.filter(r => r.status === 'rejected');
  assert.equal(ok.length, 7, 'tables T1–T7 fit a party of 2 (capacity 2..4)');
  assert.ok(failed.every(f => f.reason.code === 'unavailable' && f.reason.extra.alternatives.length > 0));
  const tablesUsed = ok.map(r => r.value.reservation.table_id);
  assert.equal(new Set(tablesUsed).size, 7, 'each table used once');
  // DB invariant: no (table, slot) held twice
  assert.equal(get('SELECT COUNT(*) n FROM (SELECT table_id,slot_ts FROM table_slots GROUP BY 1,2 HAVING COUNT(*)>1)').n, 0);
});

test('table_slots primary key is a hard backstop against overlap', () => {
  const r = book({ date: day(6), time: '19:00' }).reservation;
  assert.throws(() => run('INSERT INTO table_slots(table_id,slot_ts,reservation_id) VALUES(?,?,?)', r.table_id, r.starts_at, r.id), /UNIQUE|constraint/);
  assert.equal(get('SELECT COUNT(*) n FROM table_slots WHERE table_id=? AND slot_ts=?', r.table_id, r.starts_at).n, 1);
});

test('idempotency key returns the same booking and queues exactly one email', () => {
  const c = guest();
  const a = B.createReservation({ customer_id: c.id, party_size: 2, date: day(4), time: '18:00', idempotency_key: 'k1', source: 'test' });
  const b = B.createReservation({ customer_id: c.id, party_size: 2, date: day(4), time: '18:00', idempotency_key: 'k1', source: 'test' });
  assert.equal(a.reservation.id, b.reservation.id);
  assert.equal(b.duplicate, true);
  assert.equal(get(`SELECT COUNT(*) n FROM outbox WHERE reservation_id=? AND kind='confirmation'`, a.reservation.id).n, 1);
});

test('same guest cannot hold two overlapping tables', () => {
  const c = guest();
  B.createReservation({ customer_id: c.id, party_size: 2, date: day(4), time: '12:00', source: 'test' });
  assert.throws(() => B.createReservation({ customer_id: c.id, party_size: 2, date: day(4), time: '12:30', source: 'test' }), e => e.code === 'customer_overlap');
});

test('validation: hours, grid, party size, past', () => {
  const c = guest().id;
  const bad = (o, code) => assert.throws(() => B.createReservation({ customer_id: c, party_size: 2, date: day(4), time: '19:00', ...o }), e => e.code === code, code);
  bad({ time: '23:00' }, 'outside_hours'); bad({ time: '19:10' }, 'off_grid'); bad({ party_size: 40 }, 'party_too_large');
  bad({ date: day(-1) }, 'in_past'); bad({ date: '2026-02-31' }, 'bad_date'); bad({ party_size: 0 }, 'bad_party');
});

test('cancel releases the table, is idempotent and emails once; table can be rebooked', () => {
  const date = day(7);
  const fill = Array.from({ length: 7 }, () => B.createReservation({ customer_id: guest().id, party_size: 2, date, time: '19:00', source: 'test' }).reservation);
  assert.throws(() => book({ date, time: '19:00' }), e => e.code === 'unavailable');
  B.cancelReservation(fill[0].id); B.cancelReservation(fill[0].id);
  assert.equal(get(`SELECT COUNT(*) n FROM outbox WHERE reservation_id=? AND kind='cancelled'`, fill[0].id).n, 1);
  assert.equal(book({ date, time: '19:00' }).reservation.table_id, fill[0].table_id);
});

test('modify: failed move changes nothing; successful move re-schedules call and emails', () => {
  const date = day(8);
  for (let i = 0; i < 7; i++) B.createReservation({ customer_id: guest().id, party_size: 2, date, time: '20:00', source: 'test' });
  const mine = book({ date, time: '18:00' }).reservation;
  assert.throws(() => B.modifyReservation(mine.id, { time: '20:00' }), e => e.code === 'unavailable');
  const after = reservations.get(mine.id);
  assert.equal(after.time, '18:00'); assert.equal(after.table_id, mine.table_id);
  assert.equal(get('SELECT COUNT(*) n FROM table_slots WHERE reservation_id=?', mine.id).n, 3);
  const out = B.modifyReservation(mine.id, { time: '18:30' });
  assert.equal(out.reservation.time, '18:30');
  assert.equal(get(`SELECT COUNT(*) n FROM jobs WHERE reservation_id=? AND status='pending'`, mine.id).n, 1);
  assert.equal(get(`SELECT COUNT(*) n FROM outbox WHERE reservation_id=? AND kind='modified'`, mine.id).n, 1);
});

test('outbox: failures retry with backoff, crashed workers are recovered, never duplicated', async () => {
  run("UPDATE outbox SET status='sent'"); // drain emails queued by earlier tests
  const r = book({ date: day(9) }).reservation;
  config.emailFailRate = 1;
  await notify.processOutbox();
  let row = get(`SELECT * FROM outbox WHERE reservation_id=? AND kind='confirmation'`, r.id);
  assert.equal(row.status, 'pending'); assert.equal(row.attempts, 1); assert.match(row.last_error, /Simulated/);
  config.emailFailRate = 0;
  run('UPDATE outbox SET next_attempt_at=0 WHERE id=?', row.id);
  await notify.processOutbox();
  row = get('SELECT * FROM outbox WHERE id=?', row.id);
  assert.equal(row.status, 'sent');
  // simulate a worker that died mid-send: status=sending, lease expired
  const r2 = book({ date: day(9), time: '12:00' }).reservation;
  const id2 = get(`SELECT id FROM outbox WHERE reservation_id=?`, r2.id).id;
  run(`UPDATE outbox SET status='sending', lease_until=1 WHERE id=?`, id2);
  await notify.processOutbox();
  assert.equal(get('SELECT status FROM outbox WHERE id=?', id2).status, 'sent');
  assert.equal(get(`SELECT COUNT(*) n FROM outbox WHERE reservation_id=? AND kind='confirmation'`, r2.id).n, 1);
});

test('email is personalised', () => {
  const c = guest({ name: 'Priya Raman' });
  const r = B.createReservation({ customer_id: c.id, party_size: 4, date: day(10), time: '19:30', special_requests: "It's my mum's birthday", source: 'test' }).reservation;
  const m = get(`SELECT * FROM outbox WHERE reservation_id=?`, r.id);
  assert.match(m.body_html, /See you soon, Priya!/); assert.match(m.body_html, /birthday/i); assert.match(m.body_html, new RegExp(r.confirmation_code));
});
