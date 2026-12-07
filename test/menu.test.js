import test from 'node:test';
import assert from 'node:assert/strict';
import { loop, get, reservations } from './helpers.js';
import { menu } from '../server/repo.js';

const ask = async (q, sid = loop.createSession()) => loop.handleChat(sid, q);

test('menu overview and category questions call get_menu and list real dishes with prices', async () => {
  let o = await ask('show me the menu');
  assert.deepEqual(o.trace.map(t => t.tool), ['get_menu']);
  assert.match(o.reply, /Starters/); assert.match(o.reply, /Desserts/);
  o = await ask('what desserts do you have?');
  assert.match(o.reply, /Crème Brûlée.*\$11/); assert.doesNotMatch(o.reply, /Duck Confit/);
});

test('dietary questions only return matching dishes', async () => {
  const vegan = (await ask('any vegan options?')).reply;
  assert.match(vegan, /Ratatouille/); assert.doesNotMatch(vegan, /Duck Confit|Filet/);
  const gf = (await ask('gluten free dishes please')).reply;
  assert.match(gf, /Gluten-free/i); assert.doesNotMatch(gf, /Coq au Vin/);
  const nuts = (await ask('which dishes are safe? I have a nut allergy, what can I eat?')).reply;
  assert.doesNotMatch(nuts, /Seared Scallops/); assert.match(nuts, /allerg/i);
});

test('price and dish lookups by name', async () => {
  assert.match((await ask('how much is the filet')).reply, /Filet de Boeuf.*\$42/);
  assert.match((await ask('do you have duck?')).reply, /Duck Confit/);
});

test('restaurant facts: chef, dress code, parking, policy, tasting menu, kids, private room', async () => {
  const cases = [['who is the chef', /Élodie/], ['dress code?', /smart-casual/i], ['is there parking', /parking/i], ['what is your cancellation policy', /4 hours/], ['do you have a tasting menu', /\$85/], ['do you cater for kids', /high chairs/i], ['can we hire the private room', /10 guests/]];
  for (const [q, re] of cases) assert.match((await ask(q)).reply, re, q);
});

test('a menu question in the middle of a booking is answered, then the booking carries on', async () => {
  const sid = loop.createSession();
  await ask('book a table for 4 tomorrow at 7pm', sid);
  const o = await ask('do you have vegan options?', sid);
  assert.match(o.reply, /Ratatouille/); assert.match(o.reply, /name|email/i, 'resumes asking for contact details');
  const o2 = await ask('I have a nut allergy, what can I eat?', sid);
  assert.match(o2.reply, /allerg/i);
  await ask('Meera Iyer, meera.menu@example.com, 5551230000', sid);
  await ask('yes', sid);
  const r = reservations.list().find(x => x.customer_email === 'meera.menu@example.com');
  assert.ok(r, 'booking was completed'); assert.match(r.special_requests, /nut allergy/i);
});

test('menu CRUD: edits show up in chat answers immediately', async () => {
  const item = menu.create({ category: 'Desserts', name: 'Pistachio Soufflé', description: 'Warm soufflé', price: 14, tags: 'vegetarian', allergens: 'nuts,egg,dairy' });
  assert.match((await ask('what desserts do you have?')).reply, /Pistachio Soufflé.*\$14/);
  menu.update(item.id, { available: 0 });
  assert.doesNotMatch((await ask('what desserts do you have?')).reply, /Pistachio/);
  menu.remove(item.id);
  assert.equal(get('SELECT COUNT(*) n FROM menu_items WHERE id=?', item.id).n, 0);
  assert.throws(() => menu.create({ category: 'Nope', name: 'x', price: 1 }), /category/);
});
