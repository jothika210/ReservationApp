import test from 'node:test';
import assert from 'node:assert/strict';
import { B, config, get, all, run, day, book, reservations, sched, calls, T } from './helpers.js';

const startCallFor = async r => { await sched.triggerFollowUpNow(r.id); return all('SELECT * FROM calls WHERE reservation_id=? ORDER BY id DESC', r.id)[0]; };

test('day-before job is scheduled 24h before the booking', () => {
  const r = book({ date: day(5), time: '19:00' }).reservation;
  const job = get('SELECT * FROM jobs WHERE reservation_id=?', r.id);
  assert.equal(job.run_at, r.starts_at - 24 * 3600000);
});

test('guest confirms → status confirmed', async () => {
  const r = book({ persona: 'confirms' }).reservation;
  const c = await startCallFor(r);
  assert.equal(c.outcome, 'confirmed'); assert.equal(reservations.get(r.id).status, 'confirmed');
  assert.ok(JSON.parse(c.transcript).some(t => t.who === 'agent' && /join us/.test(t.text)));
});

test('guest cancels → cancelled, table released, cancellation email', async () => {
  const r = book({ persona: 'cancels', time: '20:00' }).reservation;
  const c = await startCallFor(r);
  assert.equal(c.outcome, 'cancelled');
  assert.equal(reservations.get(r.id).status, 'cancelled');
  assert.equal(get('SELECT COUNT(*) n FROM table_slots WHERE reservation_id=?', r.id).n, 0);
  assert.equal(get(`SELECT COUNT(*) n FROM outbox WHERE reservation_id=? AND kind='cancelled'`, r.id).n, 1);
});

test('guest reschedules → moved, confirmed, updated email, new follow-up job', async () => {
  const r = book({ persona: 'reschedules', date: day(6) }).reservation;
  const c = await startCallFor(r);
  assert.equal(c.outcome, 'rescheduled');
  const after = reservations.get(r.id);
  assert.equal(after.date, day(7)); assert.equal(after.time, '20:00'); assert.equal(after.status, 'confirmed');
  assert.equal(get(`SELECT COUNT(*) n FROM outbox WHERE reservation_id=? AND kind='modified'`, r.id).n, 1);
});

test('unreachable guest → retried later, then flagged unconfirmed after max attempts', async () => {
  const r = book({ persona: 'no_answer', date: day(6) }).reservation;
  for (let attempt = 1; attempt <= config.followUp.maxAttempts; attempt++) {
    const jobs = all(`SELECT * FROM jobs WHERE reservation_id=? AND status='pending'`, r.id);
    assert.equal(jobs.length, 1, `attempt ${attempt}: exactly one pending job`);
    run('UPDATE jobs SET run_at=0 WHERE id=?', jobs[0].id);
    await sched.tick();
  }
  const cs = all('SELECT * FROM calls WHERE reservation_id=?', r.id);
  assert.equal(cs.length, config.followUp.maxAttempts);
  assert.ok(cs.every(c => c.outcome === 'unreachable'));
  assert.equal(all(`SELECT * FROM jobs WHERE reservation_id=? AND status='pending'`, r.id).length, 0);
  assert.equal(reservations.get(r.id).status, 'unconfirmed');
});

test('hesitant guest → "try again later" retry', async () => {
  const r = book({ persona: 'hesitant', date: day(6), time: '18:00' }).reservation;
  const c = await startCallFor(r);
  assert.equal(c.outcome, 'unclear');
  assert.equal(all(`SELECT * FROM jobs WHERE reservation_id=? AND status='pending' AND attempt>1 AND dedupe_key NOT LIKE '%manual%'`, r.id).length, 1, 'retry scheduled');
  assert.equal(reservations.get(r.id).status, 'booked');
});

test('manual call: full human conversation incl. full slot → alternatives → pick', async () => {
  const date = day(8);
  for (let i = 0; i < 7; i++) book({ date, time: '19:00' });
  const r = book({ persona: 'manual', date: day(6), time: '19:00' }).reservation;
  let c = await startCallFor(r);
  assert.equal(c.status, 'in_progress');
  c = await calls.guestSays(c.id, "Actually can we move it to " + date + " at 7pm?");
  assert.match(c.transcript.at(-1).text, /full.*I could offer/i);
  assert.equal(c.state.phase, 'resched_pick');
  const pick = c.state.offered[0];
  c = await calls.guestSays(c.id, 'the first one please');
  assert.equal(c.outcome, 'rescheduled');
  assert.equal(reservations.get(r.id).time, pick.time);
});

test('call skips quietly if the guest already cancelled in chat before the job ran', async () => {
  const r = book({ persona: 'confirms', date: day(9) }).reservation;
  B.cancelReservation(r.id);
  assert.equal(all(`SELECT * FROM jobs WHERE reservation_id=? AND status='pending'`, r.id).length, 0);
  await sched.triggerFollowUpNow(r.id);
  assert.equal(all('SELECT * FROM calls WHERE reservation_id=?', r.id).length, 0);
});

test('a job claimed by a dead worker is recovered, and a call is never created twice', async () => {
  const r = book({ persona: 'confirms', date: day(9), time: '13:00' }).reservation;
  const job = get('SELECT * FROM jobs WHERE reservation_id=?', r.id);
  run(`UPDATE jobs SET status='running', lease_until=1, run_at=0 WHERE id=?`, job.id); // crashed mid-flight
  await sched.tick();
  assert.equal(get('SELECT status FROM jobs WHERE id=?', job.id).status, 'done');
  await sched.tick();
  assert.equal(all('SELECT * FROM calls WHERE reservation_id=?', r.id).length, 1);
});

test('real calls are blocked without consent + allowlist', async () => {
  config.realCalls = true;
  try {
    const r = book({ persona: 'confirms', date: day(9), time: '14:00' }).reservation;
    const c = await startCallFor(r);
    assert.equal(c.provider, 'simulated');
    assert.ok(all(`SELECT * FROM reservation_events WHERE reservation_id=? AND type='real_call_blocked'`, r.id).length >= 1);
  } finally { config.realCalls = false; }
});

test('time travel: advancing the clock makes the day-before call fire on its own', async () => {
  const r = book({ persona: 'confirms', date: day(4), time: '19:00' }).reservation;
  await sched.tick();
  assert.equal(reservations.get(r.id).status, 'booked');
  sched.setClockOffset(r.starts_at - 24 * 3600000 - T.clock.now() + 60000); // just past the call time
  await sched.tick();
  sched.setClockOffset(0);
  assert.equal(reservations.get(r.id).status, 'confirmed');
});
