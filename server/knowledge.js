// Everything the host can say about the restaurant, in one place. Used by the offline
// brain (topic answers + menu formatting) and by the Claude brain (system prompt).
import { config } from './config.js';
import { niceTime } from './time.js';

const R = config.restaurant, I = R.info;
const money = n => '$' + (Number.isInteger(+n) ? +n : (+n).toFixed(2));

const TOPICS = [
  [/\b(tasting|d[ée]gustation|prix[- ]fixe|set menu|chef'?s menu)\b/i, () => I.tastingMenu],
  [/\b(who(?:'s| is)? (?:the )?(?:chef|owner|cook)|chef\b|head chef|owner)\b/i, () => I.chef],
  [/\b(special of the day|today'?s special|chef'?s special|specials?)\b(?!\s+(?:request|occasion|need))/i, () => I.specials],
  [/\b(wine list|wines?\b.*(list|pair|recommend|selection|bottle)|sommelier|corkage|byo|bring (?:our|my) own)/i, () => I.wine],
  [/\b(dress ?code|attire|what (?:should|to) (?:i|we) wear|casual|smart|jacket)\b/i, () => I.dressCode],
  [/\b(parking|park\b|valet|car park)/i, () => I.parking],
  [/\b(cancel(?:l?ation)? (?:policy|fee|charge)|refund|deposit|no[- ]show|late(?:ness)?|how long (?:will|is|do)|table (?:hold|held)|grace period|policy|policies|guarantee)/i, () => I.cancellation],
  [/^(?!.*\bmenu\b).*\b(kids?|child(?:ren)?|baby|babies|toddler|high ?chair|pram|stroller|family[- ]friendly)\b/i, () => I.kids],
  [/\b(private (?:room|dining|event|party)|function|corporate|business dinner|large group|big group|events?\b|banquet)/i, () => I.privateDining],
  [/\b(wheelchair|accessib\w*|step[- ]free|disabled|disability|mobility|ramp)/i, () => I.accessibility],
  [/\b(pay(?:ment)?|credit card|cards?\b|contactless|cash|tip(?:s|ping)?|service charge|gratuity|split (?:the )?bill)/i, () => I.payment],
  [/\b(dogs?|pets?)\b/i, () => I.pets],
  [/\b(birthday|anniversary|celebrat\w*|cake|surprise|proposal)\b.*\?|\b(do you (?:do|offer|have)) .*(birthday|cake|celebrat)/i, () => I.celebrations],
  [/\b(address|where (?:are|is) (?:you|the restaurant)|location|directions|how (?:do|can) (?:i|we) (?:get|find)|find you)\b/i, () => `We're at ${R.address}. ${I.parking}`],
  [/\b(phone|call you|contact|e-?mail|reach you|get in touch)\b/i, () => `You can reach us on ${R.phone} or at ${R.email}.`],
  [/\b(about (?:the )?(?:restaurant|you|maison)|tell me about|story|history|cuisine|what kind of (?:food|restaurant)|what (?:is|'s) (?:maison|this)|who are you guys|concept|ambiance|atmosphere|vibe)\b/i, () => I.about],
];

/** Answer a general question about the restaurant, or null if it isn't one we know. */
export function answer(text) {
  for (const [re, fn] of TOPICS) if (re.test(text)) return fn();
  return null;
}

const TAGNAME = { vegan: 'vegan', vegetarian: 'vegetarian', gluten_free: 'gluten-free', signature: '★ signature', spicy: 'spicy' };
const tagLine = i => i.tags.filter(t => TAGNAME[t]).map(t => TAGNAME[t]).join(', ');
const itemLine = (i, showAllergens) => {
  const t = tagLine(i);
  const al = showAllergens && i.allergens.length ? ` – contains ${i.allergens.join(', ')}` : '';
  return `• **${i.name}** (${money(i.price)}) – ${i.description}${t ? ` · ${t}` : ''}${al}`;
};

/** Turn a get_menu tool result into a friendly reply. */
export function formatMenu(r, { allergens = false } = {}) {
  const f = r.filters || {};
  if (!r.items.length) {
    return `I couldn't find anything like that on our menu. We serve ${r.categories.map(c => c.name.toLowerCase()).join(', ')}. You can ask for a category, vegan / vegetarian / gluten-free options, nut-free dishes, or our signature dishes.`;
  }
  const filtered = f.category || f.dietary || f.signature || f.query;
  if (!filtered) { // overview
    const lines = r.categories.map(c => `• **${c.name}** – ${c.count} dishes, ${money(c.min)}–${money(c.max)}${c.highlights.length ? ` (e.g. ${c.highlights.join(', ')})` : ''}`);
    return `Here's a taste of our modern French menu:\n${lines.join('\n')}\n\n${I.tastingMenu}\n\nAsk me about any category, vegan or gluten-free options, or allergies and I'll list the dishes.`;
  }
  const lead = f.signature ? `Our signature dishes:` : f.dietary ? `${{ vegan: 'Vegan', vegetarian: 'Vegetarian', gluten_free: 'Gluten-free', nut_free: 'Nut-free', dairy_free: 'Dairy-free' }[f.dietary]} options${f.category ? ` in ${f.category}` : ''}:` : f.category ? (f.category === 'Kids' ? `Our children's menu:` : `Our ${f.category.toLowerCase()}:`) : `Here's what matches:`;
  const MAX = 14, shown = r.items.slice(0, MAX), byCat = {};
  for (const i of shown) (byCat[i.category] ||= []).push(i);
  const body = Object.entries(byCat).map(([c, list]) => `${Object.keys(byCat).length > 1 ? `**${c}**\n` : ''}${list.map(i => itemLine(i, allergens || f.dietary === 'nut_free' || f.dietary === 'dairy_free')).join('\n')}`).join('\n\n');
  const more = r.items.length > MAX ? `\n\n…and ${r.items.length - MAX} more – ask for a specific category.` : '';
  const note = f.dietary === 'nut_free' || allergens ? '\n\nPlease tell us about any allergy when you book – the chef will adapt dishes for you.' : '';
  return `${lead}\n${body}${more}${note}`;
}

/** Plain-text knowledge for an LLM system prompt. */
export function knowledgeText() {
  return [
    `Restaurant: ${R.name} – ${R.tagline}. Address: ${R.address}. Phone: ${R.phone}. Email: ${R.email}.`,
    `Hours: open daily ${niceTime(R.open)}–${niceTime(R.close)}, last seating ${niceTime(R.lastSeating)}.`,
    ...Object.entries(I).map(([k, v]) => `${k}: ${v}`),
  ].join('\n');
}

// ---------------------------------------------------------------- photos of the restaurant
// Files live in public/img. They are drawn illustrations; drop real photos (same names, .jpg) in to replace them.
export const GALLERY = [
  ['dining-room', 'The main dining room'],
  ['terrace', 'The garden terrace'],
  ['bar', 'The champagne bar'],
  ['private-room', 'The private salon'],
  ['chefs-table', 'The chef’s table & open kitchen'],
];
export const galleryToken = () => `[[gallery:${GALLERY.map(([f, t]) => `/img/${f}.svg|${t}`).join(';')}]]`;
export const gallery = () => `Here's a look around ${R.name} – warm candlelight, velvet seating and a view of the open kitchen:\n[[gallery:${GALLERY.map(([f, t]) => `/img/${f}.svg|${t}`).join(';')}]]\n${I.about}`;
