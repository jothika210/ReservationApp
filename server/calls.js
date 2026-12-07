// Day-before voice follow-up. A call is a persisted conversation: every guest utterance is
// classified, the decision logic picks an action (confirm / cancel+release / reschedule /
// retry later) and the transcript + state are saved after each turn.
// Telephony is behind a provider interface; development uses a SIMULATED provider.
import { all, get, run } from './db.js';
import { config } from './config.js';
import { clock, niceWhen, niceTime, addDays } from './time.js';
import { customers, reservations } from './repo.js';
import { setStatus, cancelReservation, modifyReservation, checkAvailability, BookingError } from './booking.js';
import { scheduleFollowUp, logEvent } from './queue.js';
import { withLock } from './lock.js';
import * as N from './agent/nlu.js';
import { classifyWithClaude } from './agent/claudeBrain.js';
import { classifyWithGemini } from './agent/geminiBrain.js';

const R = config.restaurant;
const MONTH = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const lockCall = (id, fn) => withLock('call:' + id, fn);

const now = () => Date.now();
const loadCall = id => { const c = get('SELECT * FROM calls WHERE id=?', id); return c && { ...c, transcript: JSON.parse(c.transcript), state: JSON.parse(c.state) }; };
const saveCall = c => run('UPDATE calls SET status=?,outcome=?,transcript=?,state=?,updated_at=?,ended_at=? WHERE id=?',
  c.status, c.outcome ?? null, JSON.stringify(c.transcript), JSON.stringify(c.state), now(), c.ended_at ?? null, c.id);
const say = (c, text) => c.transcript.push({ who: 'agent', text, at: now() });
const hear = (c, text) => c.transcript.push({ who: 'guest', text, at: now() });
const note = (c, text) => c.transcript.push({ who: 'system', text, at: now() });

export function listCalls() {
  return all(`SELECT c.*, r.confirmation_code, r.date, r.time, r.party_size, cu.name AS customer_name, cu.sim_persona
              FROM calls c JOIN reservations r ON r.id=c.reservation_id JOIN customers cu ON cu.id=r.customer_id
              ORDER BY c.id DESC LIMIT 100`).map(c => ({ ...c, transcript: JSON.parse(c.transcript), state: JSON.parse(c.state) }));
}
export const getCall = id => loadCall(id);

// ---------------------------------------------------------------- providers
function pickProvider(res) {
  if (!config.realCalls) return 'simulated';
  const cust = customers.get(res.customer_id);
  const allowed = cust?.consent_calls && cust.phone && config.testPhoneAllowlist.includes(cust.phone);
  if (!allowed) { logEvent(res.id, 'real_call_blocked', 'Guest has no call consent or is not on TEST_PHONE_ALLOWLIST – using simulation'); return 'simulated'; }
  return 'twilio';
}
const providers = {
  // answered? Decided by the guest's simulated persona.
  simulated: async (cust) => ({ answered: cust.sim_persona !== 'no_answer' }),
  twilio: async () => { throw new Error('Real telephony adapter is not implemented – only simulated calls run in this build'); },
};

// ---------------------------------------------------------------- placing a call
/** Idempotent per job: a retried/crashed job re-uses the call it already created. */
export function ensureCallForJob(job) {
  const existing = get('SELECT id FROM calls WHERE job_id=?', job.id);
  if (existing) return existing.id;
  const res = reservations.get(job.reservation_id);
  return run(`INSERT INTO calls(reservation_id,job_id,attempt,provider,phone,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)`,
    res.id, job.id, job.attempt, pickProvider(res), res.customer_phone, JSON.stringify({ phase: 'confirm', unclear: 0, offered: [] }), now(), now()).lastInsertRowid;
}

export function placeCall(callId) {
  return lockCall(callId, async () => {
    let c = loadCall(callId);
    if (c.status !== 'queued' && c.status !== 'ringing') return c; // already underway/finished
    const res = reservations.get(c.reservation_id);
    const cust = customers.get(res.customer_id);
    if (!res.customer_phone) { note(c, 'No phone number on file – call skipped'); return finish(c, 'failed', 'unreachable', null); }
    c.status = 'ringing'; note(c, `Dialling ${res.customer_phone} via ${c.provider} (attempt ${c.attempt})…`); saveCall(c);
    let r;
    try { r = await providers[c.provider](cust); }
    catch (e) { note(c, `Provider error: ${e.message}`); return finish(c, 'failed', 'unreachable', null); }
    if (!r.answered) { note(c, 'No answer'); return finish(c, 'completed', 'unreachable', null); }
    note(c, 'Guest picked up');
    say(c, greeting(res));
    c.status = 'in_progress'; saveCall(c);
    if (cust.sim_persona !== 'manual') c = await autoGuest(c, cust.sim_persona);
    return c;
  });
}

function greeting(res) {
  const first = res.customer_name.split(' ')[0];
  return `Hello, may I speak with ${first}? Hi ${first}, this is the virtual host from ${R.name}. I'm calling about your table for ${res.party_size} on ${niceWhen(res.date, res.time)}. Will you still be able to join us?`;
}

// ---------------------------------------------------------------- understanding the guest
async function classify(text, phase, res) {
  if (config.llm.apiKey) {
    try {
      const j = await (config.llm.provider === 'gemini' ? classifyWithGemini : classifyWithClaude)(
        `You classify a restaurant guest's spoken reply during a reservation confirmation call. Reply with JSON only: {"intent":"confirm|cancel|reschedule|decline|unsure|callback|question|unclear","date":"YYYY-MM-DD or null","time":"HH:MM or null"}. "decline" = guest says no/can't come without saying cancel or move. Today is ${new Date(clock.now()).toDateString()}. Booking is on ${res.date} at ${res.time}. Phase: ${phase}.`, text);
      if (j?.intent) return { intent: j.intent, date: j.date || undefined, time: j.time || undefined };
    } catch (e) { console.error('[call] LLM classify failed, using rules:', e.message); }
  }
  return ruleClassify(text, phase);
}

export function ruleClassify(text, phase) {
  const t = text.trim();
  const date = N.parseDate(t, clock.now());
  const time = N.parseTime(t, { bare: phase === 'resched_ask' || phase === 'resched_pick' });
  if (/\b(cancel|can'?t make it|cannot make it|won'?t (?:be able|make|be)|not (?:coming|going to make|able)|no longer|something (?:came|has come) up|unable to|drop (?:it|the booking))\b/i.test(t)) return { intent: 'cancel', date, time };
  if (/\b(reschedul\w*|move (?:it|us|the)|change (?:it|the)|different (?:time|day|date)|another (?:time|day)|postpone|push (?:it|back)|instead|earlier|later)\b/i.test(t) || ((date || time) && !N.isYes(t) && phase !== 'confirm')) return { intent: 'reschedule', date, time };
  if (/\b(call (?:me )?back|ring (?:me )?back|bad time|in a meeting|driving|busy right now|not a good time)\b/i.test(t)) return { intent: 'callback' };
  if (/\b(not sure|maybe|don'?t know|let me check|i'?ll let you know|might|hmm+|depends|undecided)\b/i.test(t)) return { intent: 'unsure' };
  if ((date || time) && /\b(move|change|instead|reschedul)/i.test(t)) return { intent: 'reschedule', date, time };
  if (N.isNo(t)) return { intent: 'decline' };
  if (N.isYes(t) || /\b(confirm|we'?ll be there|see you|will be there|coming|looking forward|still on|that'?s right|still good|yes)\b/i.test(t)) return { intent: 'confirm' };
  if (/\?|\b(what|where|when|how|address|parking|menu|dress)\b/i.test(t)) return { intent: 'question' };
  return { intent: 'unclear', date, time };
}

// ---------------------------------------------------------------- decision logic
export function guestSays(callId, text) {
  return lockCall(callId, async () => {
    const c = loadCall(callId);
    if (!c) throw new BookingError('not_found', 'Call not found', { status: 404 });
    if (c.status !== 'in_progress') throw new BookingError('call_not_active', 'This call is not in progress', { status: 409 });
    const clean = String(text || '').trim().slice(0, 500);
    if (!clean) throw new BookingError('empty', 'Say something first', { status: 400 });
    hear(c, clean);
    return turn(c, clean);
  });
}

async function turn(c, text) {
  const res = reservations.get(c.reservation_id);
  const st = c.state;
  const when = niceWhen(res.date, res.time);

  if (!res.holds_table) { // changed behind our back (e.g. guest cancelled in chat while we were dialling)
    say(c, `It looks like your reservation was already ${res.status_label.toLowerCase()}, so there's nothing more for me to do. Take care!`);
    return finish(c, 'completed', res.status === 'cancelled' ? 'cancelled' : 'confirmed', null);
  }
  const k = await classify(text, st.phase, res);
  const unclear = (msg, giveUpMsg, limit) => {
    st.unclear++;
    if (st.unclear >= limit) { say(c, giveUpMsg); return finish(c, 'completed', 'unclear', null); }
    say(c, msg); return save(c);
  };

  // --- cancel is honoured in any phase
  if (k.intent === 'cancel') {
    cancelReservation(res.id, { source: 'call', reason: 'Guest cancelled on follow-up call' });
    say(c, `I'm sorry you can't make it. I've cancelled your booking for ${when} and released the table. We'd love to see you another time – just message us to rebook. Goodbye!`);
    return finish(c, 'completed', 'cancelled', null);
  }

  switch (st.phase) {
    case 'confirm':
    case 'decline_ask':
      switch (k.intent) {
        case 'confirm': {
          setStatus(res.id, 'confirmed', { source: 'call', reason: 'Guest confirmed on follow-up call' });
          say(c, `Wonderful – you're confirmed for ${when}, table for ${res.party_size}. We look forward to welcoming you. Goodbye!`);
          return finish(c, 'completed', 'confirmed', null);
        }
        case 'decline':
          st.phase = 'decline_ask';
          say(c, `I'm sorry to hear that. Would you like me to cancel the booking, or move it to another day or time?`);
          return save(c);
        case 'reschedule': return startReschedule(c, res, k);
        case 'callback': say(c, `Of course, no problem at all – I'll try you again a little later. Goodbye!`); return finish(c, 'completed', 'unclear', null);
        case 'unsure': return unclear(`That's fine – I'll hold your table for now. Just so I know, are you planning to join us on ${when}? A quick yes or no is all I need.`, `No problem – I'll keep your table and call again later to check. Goodbye!`, 2);
        case 'question':
          say(c, `${answerQuestion(text)} Now, will you still be joining us on ${when}?`);
          return save(c);
        default: return unclear(`Sorry, I didn't quite catch that. Are you still planning to join us on ${when}?`, `I'm having trouble hearing you – I'll try again later. Goodbye!`, 3);
      }
    case 'resched_ask':
    case 'resched_pick': {
      if (st.phase === 'resched_pick' && st.offered.length) {
        const i = N.pickOffered(text, st.offered);
        if (i !== undefined) return tryReschedule(c, res, { date: st.offered[i].date, time: st.offered[i].time });
      }
      if (k.date || k.time) return tryReschedule(c, res, { date: k.date, time: k.time });
      if (k.intent === 'decline' || k.intent === 'question') { say(c, `${k.intent === 'question' ? answerQuestion(text) + ' ' : ''}What day and time would suit you instead?`); return save(c); }
      return unclear(`Sorry, which day and time would you prefer?`, `I'm having trouble hearing you – I'll leave your booking as it is and try again later. Goodbye!`, 3);
    }
  }
  return save(c);
}

function startReschedule(c, res, k) {
  c.state.phase = 'resched_ask';
  if (k.date || k.time) return tryReschedule(c, res, k);
  say(c, `Of course! What day and time would suit you better?`);
  return save(c);
}

function tryReschedule(c, res, want) {
  const next = { date: want.date || res.date, time: want.time || res.time, party_size: res.party_size };
  if (next.date === res.date && next.time === res.time) { say(c, `That's the time you already have – shall I confirm it for you?`); c.state.phase = 'confirm'; return save(c); }
  let avail;
  try { avail = checkAvailability(next, res.id); }
  catch (e) { // invalid slot (closed hours, past, off-grid…)
    c.state.phase = 'resched_ask'; say(c, `${e.message} What other time would work?`); return save(c);
  }
  if (!avail.available) {
    c.state.offered = avail.alternatives.slice(0, 3);
    c.state.phase = 'resched_pick';
    if (!c.state.offered.length) { say(c, `I'm sorry, we're full around then. Is there another day that might suit you?`); return save(c); }
    const opts = c.state.offered.map(a => a.date === next.date ? niceTime(a.time) : niceWhen(a.date, a.time));
    say(c, `I'm sorry, we're full at ${niceWhen(next.date, next.time)}. I could offer ${opts.slice(0, -1).join(', ')}${opts.length > 1 ? ' or ' : ''}${opts[opts.length - 1]}. Which would you like?`);
    return save(c);
  }
  const out = modifyReservation(res.id, { date: next.date, time: next.time }, { source: 'call', confirm: true });
  say(c, `All done – I've moved your table for ${res.party_size} to ${niceWhen(next.date, next.time)} and you're confirmed. You'll get an updated email shortly. Goodbye!`);
  return finish(c, 'completed', 'rescheduled', out);
}

function answerQuestion(t) {
  if (/address|where|location/i.test(t)) return `We're at ${R.address}.`;
  if (/park/i.test(t)) return `There's public parking two minutes from the door.`;
  if (/hour|open|close|time/i.test(t)) return `We're open daily from ${niceTime(R.open)} to ${niceTime(R.close)}.`;
  return `I'm only the booking assistant, but our team at ${R.phone} will gladly help with that.`;
}

const save = c => { saveCall(c); return c; };

// ---------------------------------------------------------------- ending + retry policy
function finish(c, status, outcome) {
  c.status = status; c.outcome = outcome; c.ended_at = now();
  note(c, `Call ended – outcome: ${outcome}`);
  saveCall(c);
  logEvent(c.reservation_id, 'call_' + outcome, `Follow-up call attempt ${c.attempt}`);
  if (outcome === 'unreachable' || outcome === 'unclear') retryOrGiveUp(c);
  return c;
}

function retryOrGiveUp(c) {
  const res = reservations.get(c.reservation_id);
  if (!res || !res.holds_table || res.status === 'confirmed') return;
  const canRetry = c.attempt < config.followUp.maxAttempts && res.starts_at - clock.now() > 2 * 3600000;
  if (canRetry) {
    scheduleFollowUp(res, c.attempt + 1, clock.now() + config.followUp.retryMinutes * 60000);
    logEvent(res.id, 'call_retry', `Will try again in ${config.followUp.retryMinutes} min (attempt ${c.attempt + 1}/${config.followUp.maxAttempts})`);
  } else {
    if (res.status === 'booked') setStatus(res.id, 'unconfirmed', { source: 'call', reason: 'Guest could not be reached' });
    logEvent(res.id, 'call_gave_up', 'No answer after all attempts – flagged for staff');
  }
}

/** Guest hung up / never decided. */
export function hangup(callId) {
  return lockCall(callId, async () => {
    const c = loadCall(callId);
    if (!c) throw new BookingError('not_found', 'Call not found', { status: 404 });
    if (c.status !== 'in_progress') return c;
    note(c, 'Guest hung up');
    return finish(c, 'completed', 'unclear', null);
  });
}

/** Calls whose process died or whose human never answered: close them so retries can run. */
export function sweepStaleCalls() {
  const timeout = config.followUp.manualCallTimeoutMin * 60000;
  const stale = all(`SELECT id,status FROM calls WHERE (status='in_progress' AND updated_at<?) OR (status='ringing' AND updated_at<?)`, now() - timeout, now() - 120000);
  for (const s of stale) lockCall(s.id, async () => {
    const c = loadCall(s.id);
    if (c.status !== s.status) return;
    note(c, s.status === 'ringing' ? 'Call interrupted before it connected (recovered after restart)' : 'Guest stopped responding – hanging up');
    finish(c, 'completed', s.status === 'ringing' ? 'unreachable' : 'unclear', null);
  });
  return stale.length;
}

// ---------------------------------------------------------------- simulated guests (dev)
async function autoGuest(c, persona) {
  const res = reservations.get(c.reservation_id);
  const d = addDays(res.date, 1), [, mo, dd] = d.split('-').map(Number);
  const script = {
    confirms: ['Yes, absolutely – we\'ll be there, looking forward to it!'],
    cancels: ['Oh, I\'m so sorry – something came up and we can\'t make it. Please cancel it.'],
    reschedules: [`Actually, could we move it to the ${dd} ${MONTH[mo - 1]} at 8pm instead?`],
    hesitant: ['Hmm, I\'m not sure yet, I\'ll have to check with everyone.', 'Maybe… I really don\'t know right now.'],
  }[persona] || ['Yes, we\'ll be there.'];
  for (const line of script) {
    if (c.status !== 'in_progress') break;
    hear(c, line);
    c = await turn(c, line);
  }
  if (c.status === 'in_progress') { note(c, 'Guest hung up'); c = finish(c, 'completed', 'unclear', null); }
  return c;
}
