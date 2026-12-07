// Persistent job queue helpers (day-before follow-up calls).
import { all, get, run } from './db.js';
import { clock } from './time.js';
import { config } from './config.js';

export function logEvent(resId, type, detail = '') {
  run('INSERT INTO reservation_events(reservation_id,type,detail,at) VALUES(?,?,?,?)', resId, type, detail, Date.now());
}

/** Schedule the day-before call. Safe to call repeatedly: dedupe_key makes it idempotent. */
export function scheduleFollowUp(res, attempt = 1, runAtOverride = null) {
  const now = clock.now();
  let runAt = runAtOverride ?? res.starts_at - config.followUp.hoursBefore * 3600000;
  if (runAt <= now) {
    // Booked inside the 24h window: still call if there's time left for it to be useful.
    if (res.starts_at - now > 2 * 3600000) runAt = now + 60000;
    else { logEvent(res.id, 'followup_skipped', 'Too close to reservation time for a follow-up call'); return null; }
  }
  const key = `followup:${res.id}:${res.starts_at}:${attempt}`;
  const r = run(`INSERT OR IGNORE INTO jobs(type,reservation_id,attempt,dedupe_key,run_at,created_at) VALUES('followup_call',?,?,?,?,?)`,
    res.id, attempt, key, runAt, Date.now());
  let revived = 0;
  if (!r.changes) // a cancelled job for the same slot (cancel→reopen, or A→B→A reschedule) is revived
    revived = run(`UPDATE jobs SET status='pending', run_at=?, attempts=0, lease_until=NULL WHERE dedupe_key=? AND status='cancelled'`, runAt, key).changes;
  if (r.changes || revived) logEvent(res.id, 'followup_scheduled', `Attempt ${attempt} at ${new Date(runAt).toLocaleString('en-GB')}`);
  return get('SELECT * FROM jobs WHERE dedupe_key=?', key);
}

export function cancelJobs(resId) {
  return run(`UPDATE jobs SET status='cancelled' WHERE reservation_id=? AND status IN ('pending','running')`, resId).changes;
}

export const listJobs = () => all('SELECT * FROM jobs ORDER BY run_at DESC LIMIT 200');
