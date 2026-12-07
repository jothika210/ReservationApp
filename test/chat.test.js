import test from 'node:test';
import assert from 'node:assert/strict';
import { B, get, all, day, book, guest, reservations, loop, T } from './helpers.js';

const talk = async (sid, ...msgs) => { let out; for (const m of msgs) out = await loop.handleChat(sid, m); return out; };
const lastRes = email => reservations.list().find(r => r.customer_email === email);

test('books through conversation: asks for missing details, checks availability, confirms, emails', async () => {
  const sid = loop.createSession();
  let o = await talk(sid, 'Hi, I would like to book a table');
  assert.match(o.reply, /guests.*date.*time|which date|how many/i);
  o = await talk(sid, 'for 4 people tomorrow');
  assert.match(o.reply, /what time/i);
  o = await talk(sid, '7:30pm');
  assert.deepEqual(o.trace.map(t => t.tool), ['check_availability']);
  assert.match(o.reply, /name|email|phone/i);
  o = await talk(sid, "I'm Meera Iyer, meera.chat@example.com, +91 98765 43210. It's a birthday dinner");
  assert.match(o.reply, /shall i book it/i); assert.match(o.reply, /Meera Iyer/);
  assert.equal(lastRes('meera.chat@example.com'), undefined, 'must not book before the guest says yes');
  o = await talk(sid, 'yes please');
  assert.deepEqual(o.trace.map(t => t.tool), ['create_reservation']);
  const r = lastRes('meera.chat@example.com');
  assert.equal(r.party_size, 4); assert.equal(r.time, '19:30'); assert.equal(r.date, day(1)); assert.match(r.special_requests, /birthday/i);
  assert.match(o.reply, new RegExp(r.confirmation_code));
  const mail = get(`SELECT * FROM outbox WHERE reservation_id=?`, r.id);
  assert.equal(mail.kind, 'confirmation'); assert.match(mail.body_html, /Meera/);
  // repeating "yes" must not double-book
  await talk(sid, 'yes');
  assert.equal(reservations.list().filter(x => x.customer_email === 'meera.chat@example.com').length, 1);
});

test('one-shot request + unavailable slot → alternatives → guest picks one', async () => {
  const date = day(2);
  for (let i = 0; i < 7; i++) B.createReservation({ customer_id: guest().id, party_size: 2, date, time: '19:00', source: 'test' });
  const sid = loop.createSession();
  let o = await talk(sid, 'table for 2 on ' + date + ' at 7pm');
  assert.match(o.reply, /fully booked/i); assert.match(o.reply, /1\)/);
  const offered = o.trace[0].result.alternatives;
  assert.ok(offered.length >= 2 && offered.every(a => a.time !== '19:00'));
  o = await talk(sid, 'the second one');
  assert.equal(o.trace[0].tool, 'check_availability'); assert.equal(o.trace[0].input.time, offered[1].time);
  assert.match(o.reply, /name|email|phone/i);
});

test('modify and cancel need identity, then act; cancel asks for confirmation first', async () => {
  const c = guest({ email: 'ident@example.com', phone: '+15559990001' });
  const r = B.createReservation({ customer_id: c.id, party_size: 2, date: day(4), time: '19:00', source: 'test' }).reservation;
  let sid = loop.createSession();
  let o = await talk(sid, 'I need to change my booking');
  assert.match(o.reply, /reference|code/i);
  o = await talk(sid, `${r.confirmation_code} and my email is wrong@example.com`);
  assert.match(o.reply, /couldn't|no reservation|double-check/i);
  o = await talk(sid, `${r.confirmation_code}, ident@example.com`);
  assert.match(o.reply, /what would you like to change/i);
  o = await talk(sid, 'move it to 8pm and make it 3 people');
  assert.equal(o.trace.at(-1).tool, 'modify_reservation');
  const m = reservations.get(r.id);
  assert.equal(m.time, '20:00'); assert.equal(m.party_size, 3);

  sid = loop.createSession();
  o = await talk(sid, `cancel my reservation ${r.confirmation_code}, email ident@example.com`);
  assert.match(o.reply, /reply "yes" to cancel/i);
  assert.equal(reservations.get(r.id).status, 'booked', 'not cancelled before confirmation');
  o = await talk(sid, 'yes');
  assert.equal(reservations.get(r.id).status, 'cancelled');
  assert.equal(get('SELECT COUNT(*) n FROM table_slots WHERE reservation_id=?', r.id).n, 0);
});

test('50 customers chat at the same time without cross-talk or double-booking', async () => {
  const run = async i => {
    const date = day(11 + (i % 10)); // 5 parties per evening – fits the 7 two-to-four-seat tables
    const sid = loop.createSession();
    const time = '19:00';
    const email = `par${i}@example.com`;
    await talk(sid, `Table for 2 on ${date} at 7pm`);
    await talk(sid, `Name: Parallel Person, ${email}, 555${String(1000000 + i)}`);
    await talk(sid, 'yes');
    return email;
  };
  const emails = await Promise.all(Array.from({ length: 50 }, (_, i) => run(i)));
  const made = reservations.list().filter(r => emails.includes(r.customer_email));
  assert.equal(made.length, 50);
  assert.equal(get('SELECT COUNT(*) n FROM (SELECT table_id,slot_ts FROM table_slots GROUP BY 1,2 HAVING COUNT(*)>1)').n, 0);
  assert.equal(new Set(made.map(r => r.customer_email)).size, 50);
  for (const r of made) assert.match(r.customer_name, /Parallel/);
});

test('conversation memory is persisted and survives a "restart" (history reload)', async () => {
  const sid = loop.createSession();
  await talk(sid, 'book a table for 2 tomorrow');
  const h = loop.history(sid);
  assert.equal(h[0].role, 'user'); assert.match(h.at(-1).text, /what time/i);
  const o = await talk(sid, '8pm'); // state restored from the DB, not from process memory
  assert.equal(o.trace[0].input.party_size, 2);
});

test('typos and combined requests are understood; unknown input gets a helpful capability list', async () => {
  let o = await talk(loop.createSession(), 'i need to know about the resturennt and the menus here');
  assert.deepEqual(o.trace.map(t => t.tool), ['get_menu']);
  assert.match(o.reply, /Maison|restaurant/i); assert.match(o.reply, /taste of our/i);
  o = await talk(loop.createSession(), 'wat desserts do u have');
  assert.deepEqual(o.trace.map(t => t.tool), ['get_menu']);
  o = await talk(loop.createSession(), 'tell me abt the resturant');
  assert.match(o.reply, /book you a table/i);
  o = await talk(loop.createSession(), 'asdf qwerty');
  assert.match(o.reply, /Book a table/); assert.match(o.reply, /Our menu/);
});

test('asking for pictures of the restaurant returns a photo gallery that exists on disk', async () => {
  const fs = await import('node:fs');
  const o = await talk(loop.createSession(), 'pics of the restro');
  assert.match(o.reply, /\[\[gallery:/);
  for (const m of o.reply.matchAll(/(\/img\/[\w-]+\.svg)\|/g)) assert.ok(fs.existsSync('public' + m[1]), m[1]);
  assert.match((await talk(loop.createSession(), 'what is the ambience like?')).reply, /gallery/);
});

test('greeting + name + question in one message: greets by name and answers the question', async () => {
  let o = await talk(loop.createSession(), 'hi , i am jothika - i need to know about the resto details and what special here');
  assert.match(o.reply, /Jothika/); assert.match(o.reply, /special|tasting|chef/i); assert.doesNotMatch(o.reply, /make a booking\?$/);
  o = await talk(loop.createSession(), "Hello I'm Ravi, show me the dessert menu");
  assert.deepEqual(o.trace.map(t => t.tool), ['get_menu']); assert.match(o.reply, /Ravi/);
});

test('"when will a table be free this week" shows the calendar, then continues the booking', async () => {
  const sid = loop.createSession();
  let o = await talk(sid, 'when the table will be free on this week');
  assert.deepEqual(o.trace.map(t => t.tool), ['browse_availability']);
  assert.match(o.reply, /Here's when we have a table/); assert.ok((o.reply.match(/^• /gm) || []).length >= 7);
  assert.match(o.reply, /how many|which date|what time|which day/i);
  o = await talk(sid, 'this week any date is fine for me');
  assert.doesNotMatch(o.reply, /weekday or a date like/);
  o = await talk(loop.createSession(), 'any tables free this weekend for 4?');
  assert.deepEqual(o.trace.map(t => t.tool), ['browse_availability']);
  assert.equal(o.trace[0].result.days.length, 2); assert.equal(o.trace[0].result.party_size, 4);
});
