// Time helpers. The restaurant works in server-local time. `clock` supports a
// persisted offset so the demo can "time travel" to trigger the day-before call.
import { config } from './config.js';

let offsetMs = 0;
export const clock = {
  now: () => Date.now() + offsetMs,
  getOffset: () => offsetMs,
  setOffset: ms => { offsetMs = ms; },
};

export const SLOT_MS = config.restaurant.slotMinutes * 60000;
export const pad = n => String(n).padStart(2, '0');

export const isValidDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s || '') && !Number.isNaN(parseLocal(s, '12:00'));
export const isValidTime = s => /^([01]\d|2[0-3]):[0-5]\d$/.test(s || '');

export function parseLocal(date, time) {
  const [y, m, d] = date.split('-').map(Number);
  const [h, mi] = time.split(':').map(Number);
  const dt = new Date(y, m - 1, d, h, mi, 0, 0);
  if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) return NaN; // e.g. 2026-02-31
  return dt.getTime();
}
export const isoDate = ms => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
export const hm = ms => { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
export const minutesOf = t => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
export const timeFromMinutes = m => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
export const addDays = (date, n) => { const [y, m, d] = date.split('-').map(Number); return isoDate(new Date(y, m - 1, d + n).getTime()); };

export function niceDate(date) {
  const ms = parseLocal(date, '12:00');
  return new Date(ms).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' });
}
export function niceTime(time) {
  const [h, m] = time.split(':').map(Number);
  return `${((h + 11) % 12) + 1}:${pad(m)} ${h >= 12 ? 'PM' : 'AM'}`;
}
export const niceWhen = (date, time) => `${niceDate(date)} at ${niceTime(time)}`;

/** Start timestamps of every grid slot a booking [start,end) occupies. */
export function slotKeys(startMs, endMs) {
  const keys = [];
  for (let t = startMs; t < endMs; t += SLOT_MS) keys.push(t);
  return keys;
}
