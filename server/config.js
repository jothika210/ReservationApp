// Central configuration. Everything is overridable by environment variables.
import fs from 'node:fs';

// Tiny .env loader (no dependency).
try {
  for (const line of fs.readFileSync(new URL('../.env', import.meta.url), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch { /* no .env – fine */ }

const num = (v, d) => (v === undefined || v === '' || Number.isNaN(+v) ? d : +v);

export const config = {
  port: num(process.env.PORT, 3000),
  dbPath: process.env.DB_PATH || 'data/restaurant.db',
  restaurant: {
    name: 'Maison Lumière',
    tagline: 'Modern French dining',
    address: '12 Rue des Lumières, Old Town',
    phone: '+1 555 010 2000',
    open: '12:00',
    close: '22:00',
    lastSeating: '20:30',
    slotMinutes: 30,        // booking grid
    durationMinutes: 90,    // how long a table is held
    maxPartySize: 10,
    email: 'hello@maisonlumiere.example',
    // Facts the agent can speak about. Edit freely – both brains read from here.
    info: {
      about: 'Maison Lumière is a modern French restaurant in the heart of Old Town, opened in 2016 by Chef Élodie Marchand. We cook classic Parisian bistro technique with seasonal, locally sourced produce, in a warm candle-lit dining room with a terrace and a private room.',
      chef: 'Chef Élodie Marchand trained in Lyon and Paris before opening Maison Lumière. Her signature dishes are the Duck Confit, the Seared Scallops and the Dark Chocolate Fondant.',
      specials: "This week's chef's special is Bouillabaisse Marseillaise ($38) on Fridays and Saturdays, and a seasonal tasting menu every evening.",
      tastingMenu: 'The Menu Dégustation is five courses for $85 per person ($130 with wine pairing). It must be ordered by the whole table and we recommend mentioning it when you book.',
      dressCode: 'Smart-casual. No jackets or ties required – we just ask for no sportswear.',
      parking: 'There is public parking (Rue Marché car park) two minutes on foot, and valet parking on Friday and Saturday evenings for $12.',
      cancellation: 'You can cancel or change a booking free of charge up to 4 hours before. Tables are held for 15 minutes after the booking time and for 90 minutes in total. Groups of 8+ may be asked for a card guarantee.',
      kids: 'Children are very welcome. We have high chairs and a children\'s menu (smaller portions of pasta, chicken or fish for $12).',
      privateDining: 'Our private room seats up to 10 guests and can be booked for celebrations and business dinners. Mention it when you book or call us on the restaurant phone.',
      accessibility: 'The restaurant and the terrace are step-free and we have an accessible restroom. Tell us about any needs when booking and we will seat you accordingly.',
      payment: 'We accept all major cards and contactless payments. Cash is welcome too. A discretionary 10% service charge is added for parties of 6 or more.',
      pets: 'Well-behaved dogs are welcome on the terrace.',
      wine: 'Our list has about 80 French wines, many by the glass from $13. Champagne from $18 a glass. Our sommelier is happy to pair wines with any dish. Corkage is $25 per bottle.',
      celebrations: 'Birthday or anniversary? Tell us when you book and the kitchen will add a small surprise. Bringing your own cake is fine ($5 cake service).',
      dietary: 'The kitchen cooks vegan, vegetarian, gluten-free and allergy-aware dishes every day. Tell us about any allergy when you book and the chef will adapt the menu for you.',
    },
  },
  llm: {
    // Provider: LLM_PROVIDER=claude|gemini, or whichever key is set (Claude wins if both are).
    provider: process.env.LLM_PROVIDER || (process.env.ANTHROPIC_API_KEY ? 'claude' : process.env.GEMINI_API_KEY ? 'gemini' : ''),
    apiKey: (process.env.LLM_PROVIDER === 'gemini' || (!process.env.ANTHROPIC_API_KEY && process.env.GEMINI_API_KEY)) ? (process.env.GEMINI_API_KEY || '') : (process.env.ANTHROPIC_API_KEY || ''),
    model: (process.env.LLM_PROVIDER === 'gemini' || (!process.env.ANTHROPIC_API_KEY && process.env.GEMINI_API_KEY)) ? (process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite') : (process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5'),
    maxSteps: 8,            // max tool-loop iterations per user turn
  },
  followUp: {
    hoursBefore: num(process.env.FOLLOWUP_HOURS_BEFORE, 24),
    maxAttempts: num(process.env.CALL_MAX_ATTEMPTS, 3),
    retryMinutes: num(process.env.CALL_RETRY_MINUTES, 120),
    manualCallTimeoutMin: num(process.env.CALL_MANUAL_TIMEOUT_MIN, 10),
  },
  // Real voice calls are OFF by default. They require REAL_CALLS=1, a customer who
  // consented, and a phone number on TEST_PHONE_ALLOWLIST.
  realCalls: process.env.REAL_CALLS === '1',
  testPhoneAllowlist: (process.env.TEST_PHONE_ALLOWLIST || '').split(',').map(s => s.trim()).filter(Boolean),
  // Real email: set SMTP_HOST (+ SMTP_USER / SMTP_PASS). Without it, emails are simulated (stored only).
  smtp: (() => {
    const port = num(process.env.SMTP_PORT, 465);
    const user = process.env.SMTP_USER || '';
    return {
      host: process.env.SMTP_HOST || '',
      port,
      secure: process.env.SMTP_SECURE ? process.env.SMTP_SECURE !== '0' && process.env.SMTP_SECURE !== 'false' : port === 465,
      user,
      pass: (process.env.SMTP_PASS || '').replace(/\s+/g, ''), // Gmail app passwords are shown with spaces
      from: process.env.MAIL_FROM || (user ? `"Maison Lumière" <${user}>` : ''),
    };
  })(),
  emailFailRate: num(process.env.EMAIL_FAIL_RATE, 0), // failure injection for testing retries
  tickMs: num(process.env.TICK_MS, 2000),
};
