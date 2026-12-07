// Personalised emails + a reliable outbox worker.
import nodemailer from 'nodemailer';
import { all, get, run } from './db.js';
import { config } from './config.js';
import { reservations } from './repo.js';
import { niceDate, niceTime } from './time.js';

const R = config.restaurant;
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function occasionLine(req = '') {
  const t = req.toLowerCase();
  if (/birthday|bday/.test(t)) return 'We heard there is a birthday in the party – we will make it special with a little surprise from the kitchen. 🎂';
  if (/anniversar/.test(t)) return 'Happy anniversary in advance! We will set aside our quietest candle-lit spot for you. 🥂';
  if (/vegan|vegetarian|gluten|allerg|nut|dairy/.test(t)) return 'Our chef has been told about your dietary needs and will look after you personally.';
  if (/proposal|engage/.test(t)) return 'How exciting – our team will be discreet and make sure everything is perfect. 💍';
  return '';
}

const SUBJECTS = {
  confirmation: r => `Your table at ${R.name} is confirmed – ${niceDate(r.date)}`,
  modified: r => `Your reservation at ${R.name} has been updated`,
  cancelled: r => `Your reservation at ${R.name} has been cancelled`,
};

function compose(kind, r) {
  const first = r.customer_name.split(' ')[0];
  const when = `${niceDate(r.date)} at ${niceTime(r.time)}`;
  const note = occasionLine(r.special_requests);
  const headline = { confirmation: `See you soon, ${first}!`, modified: `Your booking has changed, ${first}`, cancelled: `We're sorry to see you go, ${first}` }[kind];
  const lead = {
    confirmation: `Your table is booked. Here are the details:`,
    modified: `We've updated your reservation. Here are the new details:`,
    cancelled: `Your reservation has been cancelled and the table released. We hope to welcome you another time.`,
  }[kind];
  const rows = kind === 'cancelled'
    ? [['Was booked for', when], ['Guests', r.party_size], ['Reference', r.confirmation_code]]
    : [['When', when], ['Guests', r.party_size], ['Table', `${r.table_name} · ${r.table_area}`], ['Reference', r.confirmation_code]]
        .concat(r.special_requests ? [['Notes', r.special_requests]] : []);
  const foot = kind === 'cancelled'
    ? `Changed your mind? Just chat with our assistant to book again.`
    : `We'll give you a short call the day before to confirm. If your plans change, reply to this email or chat with our assistant using reference <b>${esc(r.confirmation_code)}</b>.`;

  const html = `<!doctype html><html><body style="margin:0;background:#f4efe8;font-family:Georgia,serif;color:#2b2420">
<div style="max-width:560px;margin:24px auto;background:#fffdf9;border-radius:14px;overflow:hidden;border:1px solid #eadfd0">
<div style="background:#1f1a17;color:#e9c987;padding:28px 32px;text-align:center">
<div style="font-size:12px;letter-spacing:4px;text-transform:uppercase;opacity:.8">${esc(R.tagline)}</div>
<div style="font-size:28px;margin-top:6px">${esc(R.name)}</div></div>
<div style="padding:30px 32px">
<h2 style="margin:0 0 10px;font-weight:normal;font-size:24px">${esc(headline)}</h2>
<p style="line-height:1.6;margin:0 0 18px">${esc(lead)}</p>
<table style="width:100%;border-collapse:collapse;font-size:15px">${rows.map(([k, v]) =>
    `<tr><td style="padding:9px 0;border-bottom:1px solid #eee3d3;color:#8a7a69;width:35%">${esc(k)}</td><td style="padding:9px 0;border-bottom:1px solid #eee3d3"><b>${esc(v)}</b></td></tr>`).join('')}</table>
${note && kind !== 'cancelled' ? `<p style="background:#faf1dd;border-radius:8px;padding:12px 14px;line-height:1.5">${esc(note)}</p>` : ''}
<p style="line-height:1.6;color:#5b4f44;margin-top:20px">${foot}</p>
<p style="color:#8a7a69;font-size:13px;margin-top:26px">${esc(R.address)} · ${esc(R.phone)}</p>
</div></div></body></html>`;

  const text = [headline, '', lead, '', ...rows.map(([k, v]) => `${k}: ${v}`), note && kind !== 'cancelled' ? `\n${note}` : '', '', foot.replace(/<[^>]+>/g, ''), '', `${R.name} · ${R.address} · ${R.phone}`].join('\n');
  return { subject: SUBJECTS[kind](r), html, text };
}

/** Queue an email (idempotent on dedupeKey). Call inside the booking transaction. */
export function queueEmail(kind, resId, dedupeKey) {
  const r = reservations.get(resId);
  if (!r || !r.customer_email) return null; // nobody to write to
  const m = compose(kind, r);
  const res = run(`INSERT OR IGNORE INTO outbox(kind,reservation_id,dedupe_key,to_addr,subject,body_html,body_text,next_attempt_at,created_at)
                   VALUES(?,?,?,?,?,?,?,?,?)`, kind, resId, dedupeKey, r.customer_email, m.subject, m.html, m.text, Date.now(), Date.now());
  return res.changes ? res.lastInsertRowid : null;
}

// ---- delivery provider: real SMTP when SMTP_HOST is set, otherwise simulated ----
export const emailMode = () => (config.smtp.host ? { mode: 'smtp', host: config.smtp.host, from: config.smtp.from } : { mode: 'simulated' });

let transport;
const getTransport = () => transport ||= nodemailer.createTransport({
  host: config.smtp.host, port: config.smtp.port, secure: config.smtp.secure,
  auth: config.smtp.user ? { user: config.smtp.user, pass: config.smtp.pass } : undefined,
  connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 30000,
});

/** Startup check so a wrong password is reported immediately, not on the first booking. */
export async function verifyEmail() {
  if (!config.smtp.host) return { mode: 'simulated' };
  try { await getTransport().verify(); return { mode: 'smtp', ok: true, host: config.smtp.host }; }
  catch (e) { return { mode: 'smtp', ok: false, error: e.message }; }
}

async function deliver(mail) {
  if (config.emailFailRate > 0 && Math.random() < config.emailFailRate) throw new Error('Simulated SMTP failure (EMAIL_FAIL_RATE)');
  if (!config.smtp.host) return { provider: 'simulated', id: `sim-${mail.id}` };
  const info = await getTransport().sendMail({
    from: config.smtp.from, to: mail.to_addr, subject: mail.subject, text: mail.body_text, html: mail.body_html,
    messageId: `<${mail.dedupe_key.replace(/[^\w.-]/g, '_')}.${mail.id}@lumiere.local>`, // stable id per email row
  });
  if (info.rejected?.length) throw new Error(`Recipient rejected: ${info.rejected.join(', ')}`);
  return { provider: 'smtp', id: info.messageId };
}

const LEASE_MS = 30000;
const MAX_ATTEMPTS = 6;

/** Claim and deliver due emails. Crash-safe: leases expire, so a dead worker's rows are re-claimed. */
export async function processOutbox() {
  const now = Date.now();
  const due = all(`SELECT id FROM outbox WHERE (status='pending' AND next_attempt_at<=?) OR (status='sending' AND lease_until<?) ORDER BY id LIMIT 20`, now, now);
  let sent = 0;
  for (const { id } of due) {
    // Atomic claim: only one worker wins this UPDATE.
    const claim = run(`UPDATE outbox SET status='sending', lease_until=?, attempts=attempts+1
                       WHERE id=? AND ((status='pending' AND next_attempt_at<=?) OR (status='sending' AND lease_until<?))`, now + LEASE_MS, id, now, now);
    if (!claim.changes) continue;
    const mail = get('SELECT * FROM outbox WHERE id=?', id);
    try {
      const r = await deliver(mail);
      run(`UPDATE outbox SET status='sent', provider=?, sent_at=?, last_error=NULL, lease_until=NULL WHERE id=?`, r.provider, Date.now(), id);
      sent++;
    } catch (e) {
      const dead = mail.attempts >= MAX_ATTEMPTS;
      const backoff = Math.min(5 * 60000, 2000 * 2 ** mail.attempts);
      run(`UPDATE outbox SET status=?, last_error=?, next_attempt_at=?, lease_until=NULL WHERE id=?`, dead ? 'failed' : 'pending', String(e.message), Date.now() + backoff, id);
    }
  }
  return sent;
}

export const listEmails = () => all(`SELECT id,kind,reservation_id,to_addr,subject,status,provider,attempts,last_error,sent_at,created_at FROM outbox ORDER BY id DESC LIMIT 100`);
export const getEmail = id => get('SELECT * FROM outbox WHERE id=?', id);
export const retryEmail = id => run(`UPDATE outbox SET status='pending', attempts=0, next_attempt_at=?, last_error=NULL WHERE id=? AND status IN ('failed','sent')`, Date.now(), id).changes;

/** Settings → "Send test email": proves the SMTP credentials really work. */
export async function sendTestEmail(to) {
  const fail = (status, message) => Object.assign(new Error(message), { status });
  if (!config.smtp.host) throw fail(400, 'SMTP is not configured. Add SMTP_HOST, SMTP_USER and SMTP_PASS to the .env file and restart the server.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to || '')) throw fail(400, 'Enter a valid email address');
  try {
    const info = await getTransport().sendMail({
      from: config.smtp.from, to, subject: 'Test email from Maison Lumière',
      text: 'If you can read this, real email delivery works.',
      html: '<p style="font:16px Georgia">If you can read this, <b>real email delivery works</b>. 🎉</p>',
    });
    if (info.rejected?.length) throw new Error('Recipient rejected: ' + info.rejected.join(', '));
    return { ok: true, message: `Sent via ${config.smtp.host}. Check the inbox (and spam folder) of ${to}.` };
  } catch (e) {
    const hint = /Invalid login|Username and Password|535|534/i.test(e.message)
      ? ' → For Gmail use an App Password (not your normal password) and make sure 2-Step Verification is on.'
      : /ENOTFOUND|ECONNREFUSED|ETIMEDOUT|ESOCKET/i.test(e.message) ? ' → Check SMTP_HOST / SMTP_PORT and your internet connection.' : '';
    throw fail(502, 'Sending failed: ' + e.message + hint);
  }
}
