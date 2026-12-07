process.env.DB_PATH = ':memory:';
process.env.ANTHROPIC_API_KEY ??= '';
process.env.GEMINI_API_KEY ??= '';   // tests must never call a real LLM with the key from .env
process.env.LLM_PROVIDER ??= '';
export const { db, all, get, run } = await import('../server/db.js');
export const { config } = await import('../server/config.js');
export const T = await import('../server/time.js');
export const B = await import('../server/booking.js');
export const { customers, reservations, tables } = await import('../server/repo.js');
export const notify = await import('../server/notify.js');
export const sched = await import('../server/scheduler.js');
export const calls = await import('../server/calls.js');
export const loop = await import('../server/agent/loop.js');
export const day = n => T.addDays(T.isoDate(T.clock.now()), n);
let n = 0;
export const guest = (over = {}) => customers.create({ name: 'Guest ' + ++n, email: `g${n}-${Math.random().toString(36).slice(2)}@ex.com`, phone: '+1555' + String(2000000 + n), consent_calls: true, ...over });
export const book = (over = {}) => B.createReservation({ customer_id: guest(over.persona ? { sim_persona: over.persona } : {}).id, party_size: 2, date: day(3), time: '19:00', source: 'test', ...over });
