// Background worker: delivers emails, fires due follow-up call jobs, recovers stuck work.
// Everything it acts on is in SQLite, so a crash/restart simply picks up where it left off.
import { all, get, run, setSetting } from './db.js';
import { clock } from './time.js';
import { reservations } from './repo.js';
import { processOutbox } from './notify.js';
import { ensureCallForJob, placeCall, sweepStaleCalls } from './calls.js';
import { logEvent } from './queue.js';
import { config } from './config.js';

const LEASE_MS = 60000;
const MAX_JOB_ATTEMPTS = 5;
let running = false;

async function executeJob(job) {
  const res = reservations.get(job.reservation_id);
  if (!res || !res.holds_table) { logEvent(job.reservation_id, 'followup_skipped', 'Reservation no longer active'); return; }
  if (res.status === 'confirmed') { logEvent(res.id, 'followup_skipped', 'Already confirmed'); return; }
  if (!res.customer_phone) { logEvent(res.id, 'followup_skipped', 'No phone number on file'); return; }
  const callId = ensureCallForJob(job);
  await placeCall(callId);
}

export async function runDueJobs() {
  const now = clock.now(), real = Date.now();
  const due = all(`SELECT id FROM jobs WHERE (status='pending' AND run_at<=?) OR (status='running' AND lease_until<?) ORDER BY run_at LIMIT 20`, now, real);
  let n = 0;
  for (const { id } of due) {
    // Atomic claim – with several workers/processes exactly one wins.
    const claim = run(`UPDATE jobs SET status='running', lease_until=?, attempts=attempts+1
                       WHERE id=? AND ((status='pending' AND run_at<=?) OR (status='running' AND lease_until<?))`, real + LEASE_MS, id, now, real);
    if (!claim.changes) continue;
    const job = get('SELECT * FROM jobs WHERE id=?', id);
    try {
      await executeJob(job);
      run(`UPDATE jobs SET status='done', lease_until=NULL WHERE id=? AND status='running'`, id);
      n++;
    } catch (e) {
      console.error('[scheduler] job', id, 'failed:', e.message);
      const dead = job.attempts >= MAX_JOB_ATTEMPTS;
      run(`UPDATE jobs SET status=?, last_error=?, run_at=?, lease_until=NULL WHERE id=? AND status='running'`, dead ? 'failed' : 'pending', e.message, clock.now() + 30000 * job.attempts, id);
    }
  }
  return n;
}

export async function tick() {
  if (running) return { skipped: true };
  running = true;
  try {
    const emails = await processOutbox();
    const jobs = await runDueJobs();
    const swept = sweepStaleCalls();
    return { emails, jobs, swept };
  } finally { running = false; }
}

export function startScheduler() {
  const t = setInterval(() => tick().catch(e => console.error('[scheduler] tick error', e)), config.tickMs);
  t.unref?.();
  return t;
}

/** "Call now" button – queue a call job immediately (demo / staff action). */
export function triggerFollowUpNow(resId) {
  const res = reservations.get(resId);
  if (!res) return null;
  const attempt = (get('SELECT MAX(attempt) a FROM jobs WHERE reservation_id=?', resId)?.a || 0) + 1;
  run(`INSERT INTO jobs(type,reservation_id,attempt,dedupe_key,run_at,created_at) VALUES('followup_call',?,?,?,?,?)`,
    resId, attempt, `followup:manual:${resId}:${Date.now()}`, clock.now(), Date.now());
  return tick();
}

/** Time travel for demos: jump the restaurant clock forward so day-before calls come due. */
export function setClockOffset(ms) { clock.setOffset(ms); setSetting('clock_offset_ms', ms); }
