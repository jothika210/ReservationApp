// Demo data so the dashboard isn't empty on first run. Skipped if any customer exists.
import { get } from './db.js';
import { customers } from './repo.js';
import { createReservation } from './booking.js';
import { clock, isoDate, addDays } from './time.js';

export function seedIfEmpty() {
  if (get('SELECT 1 x FROM customers LIMIT 1')) return false;
  const today = isoDate(clock.now());
  const demo = [
    ['Aarav Mehta', 'aarav@example.com', '+15550100001', 'confirms', 2, 2, '19:00', 'Anniversary dinner'],
    ['Sofia Marino', 'sofia@example.com', '+15550100002', 'reschedules', 2, 4, '19:30', 'Birthday – a cake would be lovely'],
    ['Liam Chen', 'liam@example.com', '+15550100003', 'cancels', 3, 2, '20:00', ''],
    ['Nora Williams', 'nora@example.com', '+15550100004', 'hesitant', 3, 6, '18:30', 'One vegan guest'],
    ['Omar Haddad', 'omar@example.com', '+15550100005', 'no_answer', 2, 3, '19:00', ''],
    ['Demo Guest (you)', 'demo@example.com', '+15550100006', 'manual', 2, 2, '20:30', 'Window seat if possible'],
  ];
  for (const [name, email, phone, persona, days, party, time, notes] of demo) {
    const c = customers.create({ name, email, phone, consent_calls: true, sim_persona: persona });
    createReservation({ customer_id: c.id, party_size: party, date: addDays(today, days), time, special_requests: notes, source: 'seed' });
  }
  return true;
}
