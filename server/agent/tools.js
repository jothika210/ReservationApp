// Tool registry for the booking agent. Each tool = JSON schema (what the model sees)
// + a handler that calls the same booking engine the REST API uses.
import crypto from 'node:crypto';
import { config } from '../config.js';
import { clock, niceWhen } from '../time.js';
import { emailMode } from '../notify.js';
import { menu } from '../repo.js';
import { checkAvailability, browseAvailability, createReservation, modifyReservation, cancelReservation, findForGuest } from '../booking.js';

const R = config.restaurant;

export const brief = r => ({
  confirmation_code: r.confirmation_code, reservation_id: r.id, date: r.date, time: r.time, when: niceWhen(r.date, r.time),
  party_size: r.party_size, table: r.table_name, area: r.table_area, status: r.status, special_requests: r.special_requests || '',
  guest_name: r.customer_name, email: r.customer_email,
});
const altText = a => a.map(x => ({ ...x, label: `${niceWhen(x.date, x.time)}` }));
const norm = v => (typeof v === 'string' ? v.trim() : v);

const slotProps = {
  date: { type: 'string', description: 'Date as YYYY-MM-DD' },
  time: { type: 'string', description: '24h HH:MM on the half hour, e.g. 19:30' },
  party_size: { type: 'integer', description: 'Number of guests' },
};

export const TOOLS = [
  {
    name: 'get_restaurant_info',
    description: 'Opening hours, seating times, address, phone and booking policies.',
    input_schema: { type: 'object', properties: {} },
    run: () => ({ ok: true, info: R.info, email: R.email, name: R.name, address: R.address, phone: R.phone, open: R.open, close: R.close, last_seating: R.lastSeating, table_hold_minutes: R.durationMinutes, max_party_size: R.maxPartySize, now: new Date(clock.now()).toString() }),
  },
  {
    name: 'get_menu',
    description: 'Look up the restaurant menu: dishes, descriptions, prices, dietary tags (vegan, vegetarian, gluten_free), allergens and signature dishes. Use for any question about food, drinks, desserts, dietary needs, allergies or prices. With no arguments it returns a category overview.',
    input_schema: { type: 'object', properties: {
      category: { type: 'string', enum: ['Starters', 'Mains', 'Sides', 'Desserts', 'Drinks', 'Kids'] },
      dietary: { type: 'string', enum: ['vegan', 'vegetarian', 'gluten_free', 'nut_free', 'dairy_free'] },
      signature: { type: 'boolean', description: 'Only the signature / most recommended dishes' },
      query: { type: 'string', description: 'Free text such as "duck" or "chocolate"' } } },
    run: a => {
      const { allergens, ...f } = a;
      const items = menu.list(f), everything = menu.list();
      const categories = [...new Set(everything.map(i => i.category))].map(name => {
        const c = everything.filter(i => i.category === name), sig = c.filter(i => i.tags.includes('signature'));
        return { name, count: c.length, min: Math.min(...c.map(i => i.price)), max: Math.max(...c.map(i => i.price)), highlights: (sig.length ? sig : c).slice(0, 2).map(i => i.name) };
      });
      return { ok: true, filters: f, total: items.length, items: items.map(i => ({ category: i.category, name: i.name, description: i.description, price: i.price, tags: i.tags, allergens: i.allergens })), categories };
    },
  },
  {
    name: 'show_photos',
    description: 'Show photos of the restaurant (main dining room, terrace, champagne bar, private salon, chef table) as a picture gallery inside the chat. Call it when the guest asks for pictures, photos, the ambience, how it looks inside, or the decor. The photos are attached to your reply automatically – just add one or two warm sentences describing the atmosphere.',
    input_schema: { type: 'object', properties: {} },
    run: () => ({ ok: true, shown: ['main dining room', 'garden terrace', 'champagne bar', 'private salon', "chef's table & open kitchen"], note: 'Photos will be displayed with your reply.' }),
  },
  {
    name: 'browse_availability',
    description: 'Show which days and time windows have a free table over a range ("when are you free this week / this weekend / next week?"). Use it when the guest has not picked a specific date. Then ask which slot they want.',
    input_schema: { type: 'object', properties: { range: { type: 'string', enum: ['week', 'weekend', 'next_week'], description: 'week = the next 7 days' }, party_size: { type: 'integer', description: 'Number of guests (default 2)' } } },
    run: a => ({ ok: true, ...browseAvailability(a) }),
  },
  {
    name: 'check_availability',
    description: 'Check whether a table is free for a date, time and party size. If not, returns alternative slots. Always call this before promising a table.',
    input_schema: { type: 'object', properties: slotProps, required: ['date', 'time', 'party_size'] },
    run: a => { const r = checkAvailability(a); return { ok: true, ...r, alternatives: r.alternatives && altText(r.alternatives) }; },
  },
  {
    name: 'create_reservation',
    description: 'Book a table. Only call after availability was confirmed AND the guest has given name, email and phone and agreed to book. Sends the confirmation email automatically.',
    input_schema: {
      type: 'object',
      properties: { ...slotProps, name: { type: 'string' }, email: { type: 'string' }, phone: { type: 'string' }, special_requests: { type: 'string', description: 'Occasion, allergies, seating preferences' } },
      required: ['date', 'time', 'party_size', 'name', 'email', 'phone'],
    },
    run: (a, ctx) => {
      // Deterministic idempotency key: a retried/duplicated tool call can never double-book.
      const key = crypto.createHash('sha1').update([ctx.sessionId, norm(a.email)?.toLowerCase(), a.date, a.time, a.party_size].join('|')).digest('hex');
      const r = createReservation({ ...a, name: norm(a.name), email: norm(a.email), phone: norm(a.phone), consent_calls: true, source: 'chat', idempotency_key: key });
      return { ok: true, duplicate: r.duplicate, reservation: brief(r.reservation), email_queued: !!r.reservation.customer_email, email_mode: emailMode().mode };
    },
  },
  {
    name: 'find_reservations',
    description: 'Look up a guest\'s upcoming reservations. Requires identity: confirmation_code plus email or phone, OR email and phone together.',
    input_schema: { type: 'object', properties: { confirmation_code: { type: 'string' }, email: { type: 'string' }, phone: { type: 'string' } } },
    run: a => {
      const list = findForGuest(a);
      return list.length ? { ok: true, reservations: list.map(brief) } : { ok: false, code: 'not_found', error: 'No reservation matches those details.' };
    },
  },
  {
    name: 'modify_reservation',
    description: 'Change the date, time, party size or notes of an existing reservation. Requires identity (confirmation_code + email or phone). If the new slot is full, returns alternatives and changes nothing.',
    input_schema: {
      type: 'object',
      properties: { confirmation_code: { type: 'string' }, email: { type: 'string' }, phone: { type: 'string' }, new_date: { type: 'string' }, new_time: { type: 'string' }, new_party_size: { type: 'integer' }, special_requests: { type: 'string' } },
      required: ['confirmation_code'],
    },
    run: a => {
      const [res] = findForGuest(a);
      if (!res) return { ok: false, code: 'not_found', error: 'No reservation matches those details.' };
      const ch = {};
      if (a.new_date) ch.date = a.new_date;
      if (a.new_time) ch.time = a.new_time;
      if (a.new_party_size) ch.party_size = a.new_party_size;
      if (a.special_requests !== undefined) ch.special_requests = a.special_requests;
      const out = modifyReservation(res.id, ch, { source: 'chat' });
      return { ok: true, changed: out.changed, reservation: brief(out.reservation) };
    },
  },
  {
    name: 'cancel_reservation',
    description: 'Cancel a reservation and release its table. Requires identity (confirmation_code + email or phone). Confirm with the guest first.',
    input_schema: { type: 'object', properties: { confirmation_code: { type: 'string' }, email: { type: 'string' }, phone: { type: 'string' }, reason: { type: 'string' } }, required: ['confirmation_code'] },
    run: a => {
      const [res] = findForGuest(a);
      if (!res) return { ok: false, code: 'not_found', error: 'No reservation matches those details.' };
      const out = cancelReservation(res.id, { source: 'chat', reason: a.reason || '' });
      return { ok: true, already_cancelled: out.already, reservation: brief(out.reservation) };
    },
  },
];

const byName = Object.fromEntries(TOOLS.map(t => [t.name, t]));
export const toolSchemas = TOOLS.map(({ name, description, input_schema }) => ({ name, description, input_schema }));

/** Validate + execute a tool call. Business failures come back as data the model can act on. */
export function execTool(name, args, ctx) {
  const tool = byName[name];
  if (!tool) return { ok: false, error: `Unknown tool "${name}"` };
  const required = tool.input_schema.required || [];
  const missing = required.filter(k => args?.[k] === undefined || args[k] === null || args[k] === '');
  if (missing.length) return { ok: false, code: 'missing_args', error: `Missing required argument(s): ${missing.join(', ')}` };
  try { return tool.run(args || {}, ctx); }
  catch (e) {
    return { ok: false, code: e.code || 'error', error: e.message, ...(e.extra?.alternatives ? { alternatives: altText(e.extra.alternatives) } : {}) };
  }
}
