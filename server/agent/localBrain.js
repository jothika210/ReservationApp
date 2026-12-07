// Offline decision-maker. Same contract as the Claude brain: given the conversation it
// returns either text to say or tool calls to run. It keeps a small dialogue state
// (slots, what it is waiting for, what it offered) in the persisted session.
import crypto from 'node:crypto';
import { config } from '../config.js';
import { niceDate, niceTime, niceWhen } from '../time.js';
import * as N from './nlu.js';
import * as K from '../knowledge.js';

const R = config.restaurant;
const SLOT_KEYS = ['date', 'time', 'party_size'];

export const freshState = () => ({ intent: null, slots: {}, mod: {}, contact: {}, id: {}, awaiting: null, offered: [], checked: null, confirming: null, target: null });

const callId = () => 'toolu_' + crypto.randomBytes(6).toString('hex');
const say = text => ({ text });
const tool = (name, input) => ({ toolCalls: [{ id: callId(), name, input }] });

const joinList = a => (a.length <= 1 ? a.join('') : a.slice(0, -1).join(', ') + ' and ' + a[a.length - 1]);
const sameSlots = (c, s) => c && SLOT_KEYS.every(k => c[k] === s[k]);

function altLines(list, baseDate) {
  return list.map((a, i) => `${i + 1}) ${a.date === baseDate ? niceTime(a.time) : niceWhen(a.date, a.time)}`).join('\n');
}

export function localBrainStep(args) {
  const out = step(args);
  const s = args.state;
  if (out.text && s.prefix) { out.text = `${s.prefix}\n\n${out.text}`; s.prefix = ''; } // answer-then-resume
  return out;
}

function step({ state: s, messages, now }) {
  Object.assign(s, { ...freshState(), ...s });
  const last = messages[messages.length - 1];
  const block = last.content[0];
  if (block.type === 'tool_result') {
    // find which call this answers
    const prev = messages[messages.length - 2];
    const use = prev.content.find(b => b.type === 'tool_use' && b.id === block.tool_use_id);
    return onToolResult(s, use.name, use.input, JSON.parse(block.content));
  }
  return onUser(s, block.text, now);
}

// ---------------------------------------------------------------- user turn
function onUser(s, text, now) {
  const t0 = text.trim();
  // typo-tolerant copy for intent/menu/date parsing; names and contact details use the original
  const t = s.awaiting === 'contact' ? t0 : N.fixTypos(t0);
  const p = {
    date: N.parseDate(t, now),
    time: N.parseTime(t, { bare: s.awaiting === 'time' }),
    party_size: N.parseParty(t) ?? (s.awaiting === 'party_size' && /^\d{1,2}$/.test(t) ? +t : undefined),
    email: N.parseEmail(t0), phone: N.parsePhone(t0), code: N.parseCode(t0),
    name: undefined, special: N.isQuestion(t) ? undefined : N.parseSpecial(t),
  };
  // A name is accepted when we asked for contact details, when it arrives together with an
  // email/phone, or when a booking is under way and the guest sends just a capitalised name.
  const looksLikeName = /^[A-Z][a-z]+(?: [A-Z][a-z]+){0,2}$/.test(t0);
  p.name = N.parseName(t0, { awaiting: s.awaiting === 'contact' || !!(p.email || p.phone) || (looksLikeName && s.intent === 'book') });
  const gotData = !!(p.date || p.time || p.party_size || p.email || p.phone || p.code || p.name);
  s.gotData = gotData;
  // Bare "7" while we wait for a party size must not become a time, and vice-versa.
  if (s.awaiting === 'party_size' && p.party_size && p.time && /^\d{1,2}$/.test(t)) p.time = undefined;

  if (/\b(start over|reset|forget it|never ?mind|scrap that)\b/i.test(t)) { Object.assign(s, { ...freshState(), contact: s.contact }); return say('No problem – I\'ve cleared that. How can I help?'); }

  const explicit = N.intentOf(t);

  // ---- "hi, I am Jothika - I need to know about the restaurant": greet by name, then answer the rest
  if (p.name && !s.confirming && s.awaiting !== 'contact' && /\b(i am|i'm|im|my name is|this is|call me)\b/i.test(t0)) {
    const first = p.name.split(' ')[0], at = t0.toLowerCase().indexOf(first.toLowerCase());
    const rest = at < 0 ? '' : t0.slice(at + first.length).replace(/^(?:\s+[A-Z][a-z]+(?=\s*[-,.;:!]|\s*$))?[\s,.\-–;:!]+(?:and\s+)?/, '').trim();
    const fx = N.fixTypos(rest);
    if (rest.length > 3 && (K.answer(fx) || N.menuQuery(fx) || N.wantsAbout(fx) || N.wantsPics(fx))) {
      s.contact.name = p.name;
      s.prefix = `${N.isGreeting(t0) ? 'Hello' : 'Lovely to meet you'}, ${first}!`;
      return onUser(s, rest, now);
    }
  }
  // ---- pending yes/no
  if (s.confirming === 'book') {
    if (N.isYes(t) && !p.date && !p.time && !p.party_size) {
      s.confirming = null;
      const c = s.contact, sl = s.slots;
      return tool('create_reservation', { date: sl.date, time: sl.time, party_size: sl.party_size, name: c.name, email: c.email, phone: c.phone, special_requests: sl.special_requests || '' });
    }
    if (N.isNo(t) && !p.date && !p.time && !p.party_size) { s.confirming = null; s.awaiting = 'change'; return say('No problem. What would you like to change – the date, time, party size or your details?'); }
    s.confirming = null; // they sent corrections: fall through and re-confirm
  } else if (s.confirming === 'cancel') {
    if (N.isYes(t)) { s.confirming = null; return tool('cancel_reservation', { confirmation_code: s.target.confirmation_code, ...idArgs(s), reason: 'Guest request via chat' }); }
    if (N.isNo(t) || explicit === 'book') { Object.assign(s, { intent: null, confirming: null, target: null }); return say('Understood – I\'ve left your reservation exactly as it is. Anything else I can help with?'); }
    s.confirming = null;
  }

  // ---- "when will a table be free this week?" → look at the calendar instead of asking for a date
  if (!p.date && !s.confirming && s.intent !== 'modify' && s.intent !== 'cancel' && N.wantsBrowse(t)) {
    if (!s.intent) s.intent = 'book';
    if (p.party_size) s.slots.party_size = p.party_size;
    return tool('browse_availability', { range: /weekend/i.test(t) ? 'weekend' : /next week/i.test(t) ? 'next_week' : 'week', party_size: s.slots.party_size || 2 });
  }

  // ---- questions about the restaurant (menu, policies, chef, parking…): answer, then resume the booking
  if (!gotData && !s.confirming) {
    if (N.wantsPics(t)) {
      const g = K.gallery();
      if (!s.intent) { s.offerBook = true; return say(`${g} Would you like me to book you a table?`); }
      s.prefix = g; s.asked = null;
      return progress(s);
    }
    // combined: "tell me about the restaurant and the menu" → about text + menu overview
    if (N.wantsAbout(t) && N.wantsMenu(t) && !N.menuQuery(t)) {
      s.prefix = `${R.info.about} We're open daily ${niceTime(R.open)}–${niceTime(R.close)} at ${R.address}.`;
      return tool('get_menu', {});
    }
    let ans = K.answer(t);
    if (N.wantsAbout(t) && ans !== R.info.about) ans = ans ? `${R.info.about}

${ans}` : R.info.about; // "restaurant details and what's special" → both
    if (ans) {
      if (!s.intent) { s.offerBook = true; return say(`${ans} Would you like me to book you a table?`); }
      s.prefix = ans; s.asked = null;
      return progress(s);
    }
    const mq = N.menuQuery(t);
    const note = N.parseSpecial(t);
    if (mq && note && s.intent === 'book') s.slots.special_requests = note; // keep the allergy on the booking too
    if (mq) { s.menuAllergens = !!mq.allergens; const { allergens, ...filters } = mq; return tool('get_menu', filters); }
    if (N.isQuestion(t) || N.isInfoQ(t)) { if (N.isInfoQ(t)) return tool('get_restaurant_info', {}); }
  }
  // ---- "no thanks" in the middle of a booking drops it instead of looping
  const drafting = s.intent === 'book' && (Object.keys(s.slots).length || s.contact.name || s.contact.email);
  if (drafting && !gotData && !s.offered.length && N.isNo(t)) {
    Object.assign(s, { ...freshState(), contact: s.contact });
    return say('No problem – I\'ve dropped that booking request. Just tell me whenever you\'d like to book.');
  }

  // ---- intent routing
  if (explicit === 'cancel' && s.intent === 'book' && !p.code) {
    Object.assign(s, { ...freshState(), contact: s.contact });
    return say('Okay, I\'ve dropped that request. If you meant to cancel an existing booking, send me its reference (e.g. LM-AB12CD) and your email.');
  }
  // "change it to 9pm" while a booking is being drafted is a correction of the draft, not a new request
  const correcting = explicit === 'modify' && s.intent === 'book' && Object.keys(s.slots).length && !p.code && !/\b(booking|reservation)\b/i.test(t);
  if (explicit && !correcting && (explicit !== 'book' || !s.intent)) {
    if (explicit !== s.intent) { s.offered = []; s.checked = null; s.target = null; }
    s.intent = explicit;
  }
  if (p.date) { s.vague = null; s.browseShown = false; }
  else if (/\b(weekend|next week|this week|sometime|some ?day|next month)\b/i.test(t)) s.vague = /weekend/i.test(t) ? 'weekend' : 'week';
  s.vagueTime = !p.time && /\b(evening|dinner|tonight|night|lunch|afternoon|morning)\b/i.test(t) ? (/lunch|afternoon|morning/i.test(t) ? 'lunch' : 'evening') : null;
  if (!s.intent && (p.date || p.time || p.party_size)) s.intent = 'book';

  // ---- merge extracted details
  s.badEmail = !p.email && N.hasBadEmail(t);
  if (p.email) s.contact.email = p.email;
  if (p.phone) s.contact.phone = p.phone;
  if (p.name) s.contact.name = p.name;
  if (p.code) s.id.code = p.code;
  if (p.email) s.id.email = p.email;
  if (p.phone) s.id.phone = p.phone;

  const bucket = s.intent === 'modify' ? s.mod : s.slots;

  // picking one of the alternatives we offered
  if (s.offered.length) {
    const i = N.pickOffered(t, s.offered);
    if (i !== undefined && !(p.date && p.time)) { bucket.date = s.offered[i].date; bucket.time = s.offered[i].time; s.offered = []; p.date = p.time = undefined; s.checked = null; }
    else if (N.isNo(t) && !p.date && !p.time) { s.offered = []; s.awaiting = 'date'; return say('No problem – tell me another date or time that suits you and I\'ll check.'); }
  }
  let changed = false;
  for (const k of SLOT_KEYS) if (p[k] !== undefined && p[k] !== bucket[k]) { bucket[k] = p[k]; changed = true; }
  if (p.special && s.intent === 'book') s.slots.special_requests = p.special;
  if (changed) { s.checked = null; s.offered = []; }
  s.awaiting = null;

  if (N.isInfoQ(t) && !s.intent) return tool('get_restaurant_info', {});
  if (!s.intent) {
    // small talk: introductions, "how are you", "what can you do", "yes" to our offer to book
    if (s.offerBook && N.isYes(t)) { s.offerBook = false; s.intent = 'book'; return progress(s); }
    if (p.name && /\b(i am|i'm|im|my name|this is|name is|call me|it's|its)\b/i.test(t)) {
      s.offerBook = true;
      return say(`${N.isGreeting(t) ? 'Hello' : 'Lovely to meet you'}, ${p.name.split(' ')[0]}! I can book a table, or change or cancel a reservation. Would you like to make a booking?`);
    }
    if (/\b(how are you|how'?s it going|what'?s up)\b/i.test(t)) { s.offerBook = true; return say('I\'m doing very well, thank you for asking! Can I book you a table today?'); }
    if (/\b(who are you|what can you do|what do you do|help|what are you)\b/i.test(t)) { s.offerBook = true; return say(`I'm the virtual host of ${R.name}. I can check availability and book a table, change or cancel a reservation, and answer questions about opening hours, parking or dietary needs. Shall we find you a table?`); }
    if (N.isGreeting(t)) return say(`Hello, and welcome to ${R.name}! I'm the virtual host. I can book you a table, or change or cancel an existing reservation. What can I do for you?`);
    if (/\b(thanks|thank you|cheers|bye|goodbye)\b/i.test(t)) return say('You\'re most welcome – we look forward to seeing you!');
    if (N.isInfoQ(t)) return tool('get_restaurant_info', {});
    s.offerBook = true;
    return say(`I didn't quite catch that, but here's what I can help with:\n• **Book a table** – e.g. "a table for 4 tomorrow at 7pm"\n• **Our menu** – dishes, desserts, vegan / gluten-free options, allergies\n• **The restaurant** – hours, location, parking, dress code, private dining\n• **Policies** – cancellation, kids, payment, accessibility\n• **Change or cancel** a booking – send your reference (e.g. LM-AB12CD)\nWhat would you like to know?`);
  }
  return progress(s);
}

const idArgs = s => ({ ...(s.id.email ? { email: s.id.email } : {}), ...(s.id.phone ? { phone: s.id.phone } : {}) });

// ---------------------------------------------------------------- dialogue policy
function progress(s) {
  if (s.intent === 'book') return progressBook(s);
  // modify / cancel / lookup need the guest's identity first
  const { code, email, phone } = s.id;
  const ok = (code && (email || phone)) || (email && phone);
  if (!ok) {
    s.awaiting = 'identity';
    const verb = { modify: 'change', cancel: 'cancel', lookup: 'find' }[s.intent];
    return say(`Happy to help you ${verb} your reservation. To protect your booking, please send me your reference code (like LM-AB12CD) together with the email or phone number it was booked under.`);
  }
  if (!s.target) return tool('find_reservations', { ...(code ? { confirmation_code: code } : {}), ...idArgs(s) });
  if (s.intent === 'cancel') {
    s.confirming = 'cancel';
    return say(`Just to confirm: cancel **${niceWhen(s.target.date, s.target.time)}** for ${s.target.party_size} (${s.target.confirmation_code})? The table will be released. Reply "yes" to cancel.`);
  }
  if (s.intent === 'modify') {
    const m = s.mod;
    if (!m.date && !m.time && !m.party_size) {
      s.awaiting = 'change';
      return say(`I found your booking for ${s.target.party_size} on ${niceWhen(s.target.date, s.target.time)}. What would you like to change – the date, time or number of guests?`);
    }
    return tool('modify_reservation', {
      confirmation_code: s.target.confirmation_code, ...idArgs(s),
      ...(m.date ? { new_date: m.date } : {}), ...(m.time ? { new_time: m.time } : {}), ...(m.party_size ? { new_party_size: m.party_size } : {}),
    });
  }
  return say(`I found your booking.`);
}

function progressBook(s) {
  const sl = s.slots, c = s.contact;
  const missing = SLOT_KEYS.filter(k => !sl[k]);
  if (missing.length) {
    s.awaiting = missing[0];
    const key = 'slots:' + missing.join(), repeat = s.asked === key && !s.gotData; s.asked = key;
    const label = { party_size: 'how many guests', date: 'which date', time: 'what time' };
    const example = { party_size: ' (for example "4" or "me and 2 friends")', date: ' (for example "tomorrow" or "12 December")', time: ' (for example "7:30pm")' };
    const have = [sl.party_size && `${sl.party_size} guest${sl.party_size > 1 ? 's' : ''}`, sl.date && niceDate(sl.date), sl.time && niceTime(sl.time)].filter(Boolean);
    const lead = repeat && !s.vague && !s.vagueTime ? 'Sorry, I didn\'t quite catch that. ' : have.length ? `Lovely – ${joinList(have)}. ` : 'I\'d be delighted to help you book. ';
    if (missing[0] === 'date' && s.vague && !s.browseShown) { return tool('browse_availability', { range: s.vague === 'weekend' ? 'weekend' : 'week', party_size: sl.party_size || 2 }); }
    if (missing[0] === 'date' && s.vague && s.browseShown) { s.vague = null; return say(`${lead}Any of the days listed above works – which one would you like${missing.includes('time') ? ', and what time' : ''}? Just say, for example, "Tuesday at 7:30pm".`); }
    if (missing[0] === 'date' && s.vague) { const v = s.vague; s.vague = null; return say(`${lead}Which day would you like${v === 'weekend' ? ' – Saturday or Sunday' : ''}? A weekday or a date like "12 December" works.`); }
    if (missing.includes('time') && s.vagueTime && !missing.includes('date')) { const v = s.vagueTime; s.vagueTime = null; return say(`${lead}${v === 'lunch' ? 'We open for lunch from 12:00 PM.' : `Our evening seatings run from 6:00 PM to ${niceTime(R.lastSeating)}.`} What time suits you – for example "7:30pm"?`); }
    return say(`${lead}Could you tell me ${joinList(missing.map(k => label[k]))}${repeat ? example[missing[0]] : ''}?`);
  }
  if (!sameSlots(s.checked, sl)) return tool('check_availability', { date: sl.date, time: sl.time, party_size: sl.party_size });
  if (!s.checked.available) return say(`Sorry, that slot isn't available. Would you like to try another date or time?`);
  const need = ['name', 'email', 'phone'].filter(k => !c[k]);
  if (need.length) {
    s.awaiting = 'contact';
    const key = 'contact:' + need.join(), repeat = s.asked === key && !s.gotData; s.asked = key;
    const lab = { name: 'your name', email: 'a full email address for the confirmation (like name@gmail.com)', phone: 'a phone number (we call the day before to confirm)' };
    const got = ['name', 'email', 'phone'].filter(k => c[k]).map(k => ({ name: c.name, email: c.email, phone: c.phone }[k]));
    const lead = s.badEmail ? 'That email address looks incomplete. '
      : got.length ? `Thanks – I have ${joinList(got)}. `
      : repeat ? 'Sorry, I didn\'t quite catch that. ' : 'Almost there! ';
    s.badEmail = false;
    return say(`${lead}I still need ${joinList(need.map(k => lab[k]))}.`);
  }
  s.confirming = 'book';
  return say(`Here's your booking – please check it:\n\n• **${niceWhen(sl.date, sl.time)}**\n• ${sl.party_size} guest${sl.party_size > 1 ? 's' : ''} (${s.checked.area || 'table'} ${s.checked.table_name ? '· ' + s.checked.table_name : ''})\n• ${c.name} · ${c.email} · ${c.phone}${sl.special_requests ? `\n• Note: ${sl.special_requests}` : ''}\n\nWe'll email your confirmation straight away and call you the day before to confirm. Shall I book it? (yes / no)`);
}

// ---------------------------------------------------------------- tool results
function offer(s, r, bucket, lead) {
  const alts = (r.alternatives || []).slice(0, 4);
  s.offered = alts;
  s.checked = null;
  if (!alts.length) {
    s.awaiting = 'date'; delete bucket.time; delete bucket.date;
    return say(`${lead} I'm afraid I can't find anything close to that. Could you suggest a different date?`);
  }
  s.awaiting = 'time';
  return say(`${lead} The closest openings are:\n${altLines(alts, bucket.date)}\n\nWould one of those work? Just reply with the number or the time.`);
}

function onToolResult(s, name, input, r) {
  const bucket = s.intent === 'modify' ? s.mod : s.slots;
  if (name === 'browse_availability') {
    s.vague = null; s.browseShown = true; s.asked = null;
    const when = { week: 'over the next 7 days', weekend: 'this weekend', next_week: 'next week' }[r.range];
    const lines = r.days.map(d => d.full ? `• **${d.label}** – fully booked` : `• **${d.label}** – ${d.windows.join(', ')}`);
    s.prefix = `Here's when we have a table for ${r.party_size} ${when} (each booking holds the table for ${R.durationMinutes} minutes):\n${lines.join('\n')}`;
    return progress(s);
  }
  if (name === 'get_menu') {
    const text = K.formatMenu(r, { allergens: s.menuAllergens });
    if (s.intent) { s.prefix = text; s.asked = null; return progress(s); }
    s.offerBook = true;
    return say(`${text}\n\nWould you like me to book you a table?`);
  }
  if (name === 'get_restaurant_info' && s.intent) {
    s.prefix = `We're open daily from ${niceTime(r.open)} to ${niceTime(r.close)} (last seating ${niceTime(r.last_seating)}).`; s.asked = null;
    return progress(s);
  }
  if (name === 'get_restaurant_info') return say(`We're open daily from ${niceTime(r.open)} to ${niceTime(r.close)} (last seating ${niceTime(r.last_seating)}) at ${r.address}. You can reach us on ${r.phone}. Shall I book you a table?`);

  if (!r.ok && r.code === 'unavailable' || (name === 'check_availability' && r.ok && !r.available)) {
    if (name === 'check_availability') s.checked = { ...s.slots, available: false };
    return offer(s, r, bucket, `Sorry – we're fully booked at ${niceWhen(input.date || input.new_date || bucket.date, input.time || input.new_time || bucket.time)}.`);
  }
  if (!r.ok) return onError(s, name, input, r, bucket);

  switch (name) {
    case 'check_availability': {
      s.checked = { ...s.slots, available: true, area: r.table.area, table_name: r.table.name };
      const next = progressBook(s);
      return say(`Good news – we have a table for ${r.party_size} on ${niceWhen(r.date, r.time)}. ${next.text}`);
    }
    case 'create_reservation': {
      const x = r.reservation;
      const c = s.contact;
      Object.assign(s, { ...freshState(), contact: c });
      return say(`${r.duplicate ? 'That booking was already made – ' : "You're all set! "}**${x.when}**, ${x.party_size} guest${x.party_size > 1 ? 's' : ''} at ${x.table} (${x.area}). Your reference is **${x.confirmation_code}**.\n\n${r.email_mode === 'simulated' ? `(Demo mode: email delivery isn't set up on this server yet, so the confirmation for ${x.email} was saved but NOT actually sent.) We'll give you a quick call the day before to confirm.` : `I've sent a confirmation email to ${x.email}, and we'll give you a quick call the day before to confirm.`} Anything else I can help with?`);
    }
    case 'find_reservations': {
      const list = r.reservations;
      if (s.intent === 'lookup') { Object.assign(s, { intent: null, target: null, id: {} }); return say(`Here's what I found:\n${list.map(x => `• ${x.when} · ${x.party_size} guests · ${x.confirmation_code} (${x.status})`).join('\n')}`); }
      if (list.length > 1 && !s.id.code) { s.awaiting = 'identity'; return say(`I found ${list.length} upcoming bookings:\n${list.map(x => `• ${x.when} · ${x.party_size} guests · ${x.confirmation_code}`).join('\n')}\nWhich reference would you like to ${s.intent === 'cancel' ? 'cancel' : 'change'}?`); }
      s.target = list[0];
      return progress(s);
    }
    case 'modify_reservation': {
      const x = r.reservation;
      Object.assign(s, { ...freshState(), contact: s.contact });
      return say(r.changed.length
        ? `Done! Your reservation **${x.confirmation_code}** is now **${x.when}** for ${x.party_size} guest${x.party_size > 1 ? 's' : ''} (${x.table}). I've emailed you the updated details, and we'll call the day before to confirm.`
        : `Your reservation already matches that – nothing changed. (${x.when}, ${x.party_size} guests.)`);
    }
    case 'cancel_reservation': {
      const x = r.reservation;
      Object.assign(s, { ...freshState(), contact: s.contact });
      return say(`${r.already_cancelled ? 'That reservation was already cancelled. ' : `Your reservation **${x.confirmation_code}** (${x.when}) is cancelled and the table has been released. I've emailed you a confirmation. `}We'd love to welcome you another time – just ask if you'd like to rebook.`);
    }
  }
  return say('Done.');
}

function onError(s, name, input, r, bucket) {
  const msg = r.error;
  switch (r.code) {
    case 'in_past': case 'bad_date': delete bucket.date; s.awaiting = 'date'; s.checked = null; return say(`${msg} Which date would you like instead?`);
    case 'outside_hours': case 'off_grid': case 'bad_time': delete bucket.time; s.awaiting = 'time'; s.checked = null; return say(`${msg} What time would suit you?`);
    case 'party_too_large': case 'bad_party': delete bucket.party_size; s.awaiting = 'party_size'; s.checked = null; return say(msg);
    case 'not_found': s.awaiting = 'identity'; s.target = null; s.id = {}; return say(`${msg} Could you double-check the reference code and the email or phone number it was booked with?`);
    case 'customer_overlap': s.checked = null; return say(`${msg} Would you like to change that booking instead?`);
    case 'not_modifiable': case 'not_cancellable': Object.assign(s, { ...freshState(), contact: s.contact }); return say(msg);
    default: s.checked = null; return say(`I couldn't complete that: ${msg}. Could you try again or give me different details?`);
  }
}
