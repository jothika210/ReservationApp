// Rule-based natural-language understanding used by the offline "local brain" and
// by the voice-call agent. Pure functions – easy to test.
import { isoDate, addDays, pad } from '../time.js';

const NUMW = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };
const NW = Object.keys(NUMW).join('|');
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const toNum = s => (/^\d+$/.test(s) ? +s : NUMW[s.toLowerCase()]);

export function parseParty(t) {
  let m;
  if (/\b(just me|only me|myself|solo|table for one)\b/i.test(t)) return 1;
  if (/\b(a couple|the two of us|both of us|me and my (?:wife|husband|partner|girlfriend|boyfriend)|us two)\b/i.test(t)) return 2;
  const KIN = 'friends?|colleagues?|coworkers?|family|kids?|children|guests?|people|others?|cousins?|relatives?|mates?|buddies';
  if ((m = t.match(new RegExp(`\\b(?:me|myself|i)\\s*(?:and|\\+|&|with)\\s+(?:my\\s+)?(\\d{1,2}|${NW})\\s+(?:other\\s+|more\\s+)?(?:${KIN})\\b`, 'i')))) return toNum(m[1]) + 1;
  if ((m = t.match(new RegExp(`\\b(?:with|and)\\s+(\\d{1,2}|${NW})\\s+(?:other\\s+|more\\s+)?(?:${KIN})\\b`, 'i')))) return toNum(m[1]) + 1;
  if (/\b(?:me|myself|i)\s*(?:and|\+|&|with)\s+(?:my|a|an|one)\s+(?:friend|colleague|wife|husband|partner|girlfriend|boyfriend|mom|mum|dad|brother|sister|son|daughter|date|mate)\b/i.test(t)) return 2;
  if ((m = t.match(new RegExp(`\\bwe(?:'re| are)\\s+(\\d{1,2}|${NW})\\b(?!\\s*(?::|am\\b|pm\\b|o'clock))`, 'i')))) return toNum(m[1]);
  if ((m = t.match(new RegExp(`\\b(?:family|friends|group) of\\s+(\\d{1,2}|${NW})\\b`, 'i')))) return toNum(m[1]);
  if ((m = t.match(new RegExp(`\\b(\\d{1,2}|${NW})\\s*(?:people|persons?|guests?|pax|adults?|diners|of us|ppl|seats?)\\b`, 'i')))) return toNum(m[1]);
  if ((m = t.match(new RegExp(`\\b(?:table|party|group|reservation|booking|seats?)\\s+(?:for|of)\\s+(\\d{1,2}|${NW})\\b(?!\\s*(?::|\\.\\d|am\\b|pm\\b|a\\.m|p\\.m|/|th\\b|st\\b|nd\\b|rd\\b))`, 'i')))) return toNum(m[1]);
  if ((m = t.match(new RegExp(`\\bfor\\s+(\\d{1,2}|${NW})\\b(?!\\s*(?::|\\.\\d|am\\b|pm\\b|a\\.m|p\\.m|/|th\\b|st\\b|nd\\b|rd\\b|\\d|o'clock))`, 'i')))) return toNum(m[1]);
  return undefined;
}

export function parseDate(t, nowMs) {
  const now = new Date(nowMs), today = isoDate(nowMs);
  let m;
  if ((m = t.match(/\b(\d{4})-(\d{2})-(\d{2})\b/))) return m[0];
  if (/\bday after tomorrow\b/i.test(t)) return addDays(today, 2);
  if (/\b(tomorrow|tmrw|tmr)\b/i.test(t)) return addDays(today, 1);
  if (/\b(today|tonight|this evening)\b/i.test(t)) return today;
  const mon = MONTHS.join('|');
  if ((m = t.match(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(${mon})[a-z]*\\b(?:,?\\s+(\\d{4}))?`, 'i'))) ||
      (m = t.match(new RegExp(`\\b(${mon})[a-z]*\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?:,?\\s+(\\d{4}))?`, 'i')))) {
    const [d, mo] = /^\d/.test(m[1]) ? [+m[1], MONTHS.indexOf(m[2].toLowerCase())] : [+m[2], MONTHS.indexOf(m[1].toLowerCase())];
    let y = m[3] ? +m[3] : now.getFullYear();
    let s = `${y}-${pad(mo + 1)}-${pad(d)}`;
    if (!m[3] && s < today) s = `${y + 1}-${pad(mo + 1)}-${pad(d)}`;
    return s;
  }
  if ((m = t.match(/\b(\d{1,2})[\/.](\d{1,2})(?:[\/.](\d{2,4}))?\b/)) && !/\d[:]\d/.test(m[0]) && +m[1] <= 31 && +m[2] <= 12) { // D/M[/Y]
    let y = m[3] ? (+m[3] < 100 ? 2000 + +m[3] : +m[3]) : now.getFullYear();
    let s = `${y}-${pad(+m[2])}-${pad(+m[1])}`;
    if (!m[3] && s < today) s = `${y + 1}-${pad(+m[2])}-${pad(+m[1])}`;
    return s;
  }
  if ((m = t.match(/\b(?:(next|this|on)\s+)?(sun|mon|tue|wed|thu|fri|sat)[a-z]*\b/i)) && /\b(sunday|monday|tuesday|wednesday|thursday|friday|saturday|sun|mon|tue|tues|wed|thu|thur|thurs|fri|sat)\b/i.test(t)) {
    const target = DAYS.indexOf(m[2].toLowerCase());
    let diff = (target - now.getDay() + 7) % 7;
    if (m[1]?.toLowerCase() === 'next' && diff === 0) diff = 7; // "next friday" said on a Friday
    return addDays(today, diff);
  }
  if ((m = t.match(/\b(?:the\s+)?(\d{1,2})(?:st|nd|rd|th)\b/i))) {
    const d = +m[1];
    let y = now.getFullYear(), mo = now.getMonth();
    let s = `${y}-${pad(mo + 1)}-${pad(d)}`;
    if (s < today) { mo++; if (mo > 11) { mo = 0; y++; } s = `${y}-${pad(mo + 1)}-${pad(d)}`; }
    return s;
  }
  return undefined;
}

const NUMD = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };
/** "seven thirty" → "7:30", "half 7" → "7:30", "7 o'clock" → "7:00", "eight pm" → "8 pm". */
const num = w => NUMD[w.toLowerCase()];
export function normTime(t) {
  return t
    .replace(/\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s+(thirty|fifteen|forty[- ]?five)\b/gi,
      (_, w, x) => num(w) + ':' + (/^t/i.test(x) ? '30' : /^fif/i.test(x) ? '15' : '45'))
    .replace(/\bhalf\s+(?:past\s+)?(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|\d{1,2})\b/gi, (_, w) => (num(w) || w) + ':30')
    .replace(/\b(\d{1,2})\s*o'?\s*clock\b/gi, '$1:00')
    .replace(/\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s*(am|pm|a\.m\.|p\.m\.)/gi, (_, w, ap) => num(w) + ' ' + ap)
    .replace(/\b(at|around|about|by)\s+(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\b(?!\s+(?:people|persons?|of us|guests?|friends?))/gi, (_, p, w) => p + ' ' + num(w));
}

export function parseTime(t, { bare = false } = {}) {
  t = normTime(t);
  let m;
  const h12 = (h, min, ap) => { h = +h; if (/p/i.test(ap) && h < 12) h += 12; if (/a/i.test(ap) && h === 12) h = 0; return `${pad(h)}:${pad(min || 0)}`; };
  if ((m = t.match(/\b(\d{1,2})(?:[:.](\d{2}))?\s*(a\.?m\.?|p\.?m\.?)(?![a-z])/i)) && +m[1] >= 1 && +m[1] <= 12) return h12(m[1], m[2], m[3]);
  if ((m = t.match(/\b([01]?\d|2[0-3]):([0-5]\d)\b/))) { const h = +m[1]; return `${pad(h >= 1 && h <= 11 ? h + 12 : h)}:${m[2]}`; } // "7:30" in a restaurant means evening
  if (/\bnoon\b|\bmidday\b/i.test(t)) return '12:00';
  if ((m = t.match(new RegExp(`\\bhalf past (\\d{1,2}|${NW})\\b`, 'i')))) return h12(toNum(m[1]), 30, 'pm');
  if ((m = t.match(new RegExp(`\\bquarter (past|to) (\\d{1,2}|${NW})\\b`, 'i')))) { const h = toNum(m[2]); return m[1] === 'past' ? h12(h, 15, 'pm') : h12(h - 1, 45, 'pm'); }
  if ((m = t.match(/\b(?:at|around|about|@)\s+(\d{1,2})(?:[:.](\d{2}))?\b(?!\s*(?:people|persons?|guests?|pax|of us|ppl|th\b|st\b|nd\b|rd\b|\/|-))/i))) {
    const h = +m[1];
    if (h >= 1 && h <= 12) return h12(h, m[2], h === 12 ? 'pm' : 'pm'); // restaurant: bare hours are evenings
    if (h >= 13 && h <= 23) return `${pad(h)}:${m[2] || '00'}`;
  }
  if (bare && (m = t.trim().match(/^(\d{1,2})(?:[:.](\d{2}))?$/))) { const h = +m[1]; if (h >= 1 && h <= 12) return h12(h, m[2], 'pm'); if (h >= 13 && h <= 23) return `${pad(h)}:${m[2] || '00'}`; }
  return undefined;
}

export const parseEmail = t => t.match(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/)?.[0];
/** An "@" token that isn't a complete address, e.g. "me@gmail" – worth telling the guest. */
export const hasBadEmail = t => /\S+@\S*/.test(t) && !parseEmail(t);

export function parsePhone(t) {
  const s = t.replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, ' ').replace(/\b\d{4}-\d{2}-\d{2}\b/g, ' ').replace(/\bLM-[A-Z0-9]{6}\b/gi, ' ');
  const m = s.match(/(?:\+?\d[\d\s().-]{6,}\d)/);
  if (!m) return undefined;
  const digits = m[0].replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) return undefined;
  return (m[0].trim().startsWith('+') ? '+' : '') + digits;
}

export const parseCode = t => t.match(/\bLM-?[A-Z0-9]{6}\b/i)?.[0].toUpperCase().replace(/^LM-?/, 'LM-');

const NAME_STOP = new Set(['me', 'us', 'my', 'myself', 'them', 'him', 'her', 'our', 'ours', 'you', 'dinner', 'lunch', 'table', 'friends', 'friend', 'wife', 'husband', 'partner', 'family', 'people', 'guests', 'weekend', 'evening', 'morning', 'noon', 'night', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'january', 'february', 'march', 'april', 'june', 'july', 'august', 'september', 'october', 'november', 'december', 'thanks', 'thank', 'please', 'hello', 'hi', 'hey', 'what', 'where', 'when', 'how', 'who', 'why', 'which', 'any', 'some', 'maybe', 'actually', 'change', 'make', 'cancel', 'book', 'reserve', 'next', 'this', 'that', 'there', 'then', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'looking', 'wanting', 'trying', 'hoping', 'calling', 'just', 'so', 'not', 'a', 'an', 'the', 'sure', 'here', 'fine', 'good', 'great', 'ok', 'okay', 'also', 'interested', 'planning', 'afraid', 'sorry', 'at', 'on', 'in', 'for', 'with', 'booking', 'wondering', 'happy', 'available', 'free', 'going', 'coming', 'writing', 'asking', 'thinking', 'new', 'yes', 'no', 'and', 'my', 'email', 'phone', 'number', 'it', 'is', 'to', 'we', 'do', 'can', 'would', 'will', 'tonight', 'tomorrow', 'today']);
const cap = s => s.replace(/\b[a-z]/g, c => c.toUpperCase());

export function parseName(t, { awaiting = false } = {}) {
  const re = /\b(?:my name is|name is|name's|i am|i'm|im|this is|it's|its|name\s*[:\-]|under(?: the name)?|call me|booking (?:is )?(?:for|under)|book (?:it )?(?:for|under)|reservation (?:is )?(?:for|under))\s+([A-Za-z][A-Za-z'\-]+(?:\s+[A-Za-z][A-Za-z'\-]+){0,2})/i;
  const m = t.match(re);
  if (m) {
    const parts = [];
    for (const w of m[1].split(/\s+/)) { if (NAME_STOP.has(w.toLowerCase()) || /^(?:mon|tues?|wed|thu|fri|sat|sun)/i.test(w) && w.length <= 9 && DAYS.some(d => w.toLowerCase().startsWith(d))) break; parts.push(w); }
    if (parts.length) return cap(parts.join(' '));
  }
  if (awaiting) {
    const s = t.replace(/^\s*(?:my\s+)?(?:full\s+)?name\s*(?:is|[:\-])?\s*/i, '').replace(/\S*@\S*/g, '').replace(/[+\d()][\d\s().+-]{5,}/g, '').replace(/[,.;:]/g, ' ').trim();
    const words = s.split(/\s+/).filter(Boolean);
    if (words.length >= 1 && words.length <= 3 && words.every(w => /^[A-Za-z'\-]+$/.test(w) && !NAME_STOP.has(w.toLowerCase()))) return cap(words.join(' '));
  }
  return undefined;
}

export const isYes = t => /^\s*(y|yes|yep|yeah|yup|sure|ok|okay|please do|please|go ahead|confirm(?:ed)?|correct|that works|sounds good|perfect|book it|do it|absolutely|definitely|of course|right|that's right|works for me|great)\b/i.test(t);
export const isNo = t => /^\s*(n|no|nope|nah|don't|do not|not really|negative|never mind|nevermind|stop|wait)\b/i.test(t);

export function parseSpecial(t) {
  const s = t.replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, ' ').replace(/\+?\d[\d\s().-]{6,}\d/g, ' ');
  // Work clause by clause so a name/email/phone in the same message never leaks into the note.
  const KEY = /\b(?:birthday|anniversary|proposal|engagement|vegan|vegetarian|gluten[- ]free|allerg\w*|wheelchair|high chair|baby|stroller|window seat|quiet|outdoor|terrace|celebrat\w*)\b/i;
  const m = s.split(/[,;.!?\n]+/).map(x => x.trim()).find(x => KEY.test(x));
  const out = m?.replace(/^(?:and\s+)?(?:it'?s|its|it is)\s+/i, '').trim();
  return out ? out.slice(0, 120) : undefined;
}

export const intentOf = t => {
  if (/\b(cancel|call off|don'?t need (?:the|my) (?:table|booking|reservation))\b/i.test(t)) return 'cancel';
  if (/\b(change|modify|move|reschedul\w*|amend|update|different (?:time|day|date)|push (?:it|back)|shift|edit)\b/i.test(t)) return 'modify';
  if (/\b(find|look ?up|check (?:my|on)|status|my (?:booking|reservation)|do i have)\b/i.test(t)) return 'lookup';
  if (/\b(book|reserve|reservation|table|booking|dine|dinner|lunch|seat)\b/i.test(t)) return 'book';
  return undefined;
};

export const isInfoQ = t => /\b(hours|opening|timings?|open (?:until|till|at|on|today|tonight|now)|when do you (?:open|close)|are you open|what time do you|menu|address|where are you|location|parking|dress code|phone number|contact)\b/i.test(t);
export const isGreeting = t => /^\s*(hi|hello|hey|good (?:morning|afternoon|evening)|howdy|greetings)\b/i.test(t);

/** Which of the offered alternatives did the guest pick? (index or undefined) */
export function pickOffered(t, offered) {
  if (!offered?.length) return undefined;
  const ord = [/\b(first|1st|option 1|number 1|earliest|earlier)\b/i, /\b(second|2nd|option 2|number 2)\b/i, /\b(third|3rd|option 3|number 3)\b/i, /\b(fourth|4th|option 4|number 4)\b/i];
  for (let i = 0; i < ord.length; i++) if (ord[i].test(t) && offered[i]) return i;
  if (/\b(last|latest|later)\b/i.test(t)) return offered.length - 1;
  const tm = parseTime(t, { bare: true });
  if (tm) { const i = offered.findIndex(o => o.time === tm); if (i >= 0) return i; }
  if (isYes(t) && offered.length === 1) return 0;
  if (/^\s*(yes|yeah|sure|ok|okay|that works|sounds good)\b/i.test(t)) return 0;
  return undefined;
}

/** A question about the restaurant (not booking data). */
export const isQuestion = t => /\?\s*$/.test(t.trim()) || /^\s*(do|does|can|could|is|are|what|where|when|how|which|who|why|will|would)\b/i.test(t);
export function faq(t, R) {
  if (/\b(vegan|vegetarian|gluten|allerg|halal|kosher|dairy|nut|dietary|menu|food|cuisine|dish)/i.test(t))
    return 'Our chef happily cooks vegan, vegetarian, gluten-free and allergy-aware dishes – just tell me and I\'ll add it to your booking so the kitchen is ready.';
  if (/\b(park|valet)/i.test(t)) return 'There is public parking two minutes from the door, and our team can point you to it.';
  if (/\b(dress|attire|casual|smart)/i.test(t)) return 'Smart-casual is perfect – no jackets required.';
  if (/\b(child|kid|baby|high chair|stroller|pram)/i.test(t)) return 'Children are very welcome and we have high chairs – mention it in your notes and we\'ll set one up.';
  if (/\b(price|cost|expensive|budget|how much)/i.test(t)) return 'Starters are around $12–18 and mains $26–42; the tasting menu is $85 per person.';
  if (/\b(address|where are you|location|directions|how do i get)/i.test(t)) return 'We\'re at ' + R.address + '.';
  if (/\b(phone|call you|contact|number)\b/i.test(t) && !/\bmy\b/i.test(t)) return 'You can reach us on ' + R.phone + '.';
  if (/\b(hours|opening|open|close|closing|timings?|timing|what time do you|until when)\b/i.test(t)) return null; // handled by get_restaurant_info
  return null;
}

/** Does the message ask about the menu / dishes / dietary options? Returns tool filters or null. */
export function menuQuery(t) {
  const tt = t.toLowerCase();
  const topic = /\b(menu|dish(?:es)?|serve|serving|food|eat|starters?|appetizers?|entr[ée]es?|mains?|main course|desserts?|sweets?|puddings?|drinks?|cocktails?|beverages?|coffee|tea|sides?|vegan|vegetarian|veggie|gluten|nuts?|dairy|lactose|allerg\w*|specials?|signature|recommend\w*|popular|ingredients?|escargots?|duck|lamb|beef|steak|fish|seafood|scallops?|chicken|risotto|pasta|soup|salad|fondant|brulee|brûlée|tart|champagne|wine|prices?|how much)\b(?!\s+(?:request|occasion|room))/i;
  const ask = /\?|\b(menu|show|see|list|tell me|recommend\w*|what do you|what's|whats|what is|what are|how much|options?|do you (?:have|serve|offer)|any|got|which|available|price)\b/i;
  const short = tt.trim().split(/\s+/).length <= 6 && !/\b(book|reserve|table for|cancel|change|move)\b/.test(tt) && !/\b(i have|i am|i'm|we have|we are)\b/.test(tt);
  if (!topic.test(tt) || !(ask.test(tt) || short)) return null;
  const q = {};
  if (/\b(starters?|appetizers?|entr[ée]es?)\b/.test(tt) && !/\bmain/.test(tt)) q.category = 'Starters';
  else if (/\b(mains?|main course|entr[ée]es?)\b/.test(tt)) q.category = 'Mains';
  else if (/\b(desserts?|sweets?|puddings?)\b/.test(tt)) q.category = 'Desserts';
  else if (/\b(drinks?|cocktails?|beverages?|coffee|tea|wines?|champagne)\b/.test(tt)) q.category = 'Drinks';
  else if (/\bsides?\b/.test(tt)) q.category = 'Sides';
  else if (/\b(kids?|children'?s?)\b/.test(tt)) q.category = 'Kids';
  if (/\bvegan\b/.test(tt)) q.dietary = 'vegan';
  else if (/\b(vegetarian|veggie)\b/.test(tt)) q.dietary = 'vegetarian';
  else if (/\bgluten\b/.test(tt)) q.dietary = 'gluten_free';
  else if (/\bnuts?\b/.test(tt) && /allerg|free|without|no nuts/.test(tt)) q.dietary = 'nut_free';
  else if (/\b(dairy|lactose)\b/.test(tt)) q.dietary = 'dairy_free';
  if (/\b(signature|recommend\w*|popular|best|famous|must[- ]try|specialty)\b/.test(tt)) q.signature = true;
  q.allergens = /allerg|contain|ingredient/.test(tt);
  if (!q.category && !q.dietary && !q.signature && !/\b(menu|serve|food|eat|options?)\b/.test(tt)) q.query = t;
  return q;
}

// ---------------------------------------------------------------- typo tolerance
const VOCAB = ['restaurant', 'restaurants', 'menu', 'menus', 'dessert', 'desserts', 'starters', 'starter', 'appetizers', 'vegetarian', 'vegan', 'gluten', 'allergy', 'allergies', 'allergic', 'dietary', 'parking', 'address', 'location', 'directions', 'cancel', 'cancellation', 'reservation', 'reservations', 'booking', 'tomorrow', 'tonight', 'saturday', 'sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'weekend', 'available', 'availability', 'recommend', 'recommendation', 'signature', 'tasting', 'children', 'birthday', 'anniversary', 'opening', 'timings', 'wheelchair', 'accessible', 'reschedule', 'specials', 'cocktails', 'champagne', 'seafood', 'chicken', 'dinner', 'lunch', 'people', 'guests', 'evening', 'afternoon', 'information', 'describe', 'explain', 'about', 'which', 'what', 'where', 'chef', 'wine', 'drinks', 'prices', 'please', 'table', 'tables'];
const VSET = new Set(VOCAB);
const SLANG = { wat: 'what', wht: 'what', u: 'you', ur: 'your', plz: 'please', pls: 'please', abt: 'about', tmrw: 'tomorrow', tmr: 'tomorrow', tom: 'tomorrow', thx: 'thanks', rest: 'restaurant', resto: 'restaurant', restro: 'restaurant', dishs: 'dishes', hav: 'have', wanna: 'want to', gonna: 'going to' };

function osa(a, b) { // Damerau–Levenshtein (adjacent swaps count as 1)
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
  }
  return d[a.length][b.length];
}
const budget = n => (n <= 4 ? 0 : n <= 7 ? 1 : n <= 9 ? 2 : 3);

/** Fix common typos/slang in key words ("resturennt" → "restaurant", "tomorow" → "tomorrow"). Capitalised words (names) are left alone. */
export function fixTypos(text) {
  return text.replace(/[A-Za-z']+/g, (w, idx) => {
    const lw = w.toLowerCase();
    if (SLANG[lw]) return SLANG[lw];
    if (lw.length < 5 || VSET.has(lw)) return w;
    if (idx > 0 && /^[A-Z]/.test(w)) return w; // probably a name
    let best = null, bd = 99;
    for (const v of VOCAB) {
      if (v[0] !== lw[0] || Math.abs(v.length - lw.length) > 2) continue;
      const d = osa(lw, v);
      if (d <= budget(Math.min(v.length, lw.length)) && d < bd) { best = v; bd = d; }
    }
    return best || w;
  });
}

/** "I need to know about the restaurant and the menus": asking about the restaurant itself. */
export const wantsAbout = t => /\b(restaurant|place|maison|lumi[eè]re|you guys)\b/i.test(t) && /\b(know|about|tell|info|information|details|learn|describe|explain|see|more)\b/i.test(t);
export const wantsMenu = t => /\bmenus?\b|\bdishes\b|\bfood\b/i.test(t);

/** "show me pics of the restro", "what's the ambience like" */
export const wantsPics = t => /\b(pics?|pictures?|photos?|images?|gallery|snaps?|ambi[ae]nce|interiors?|decor|d[eé]cor|inside|vibe|atmosphere|look like|looks like|see the (?:place|restaurant|restro|resto))\b/i.test(t) && !/\b(menu|dish|dishes|food|dessert|drink)/i.test(t);

/** "when will a table be free this week", "which days are available" – browsing the calendar, no date given. */
export const wantsBrowse = t => /\b(when|which (?:days?|dates?|times?)|what (?:days?|dates?|times?)|any (?:tables?|slots?|availability|openings?|days?|dates?)|availab\w*|free|vacan\w*|open slots?)\b/i.test(t) && /\b(tables?|slots?|seats?|availab\w*|free|booking|reserv\w*)\b/i.test(t) && !/\b(menu|dish|dishes|food|drink|parking|chef)\b/i.test(t);
