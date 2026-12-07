# Maison Lumière – reservation & follow-up agent

A virtual receptionist for an imaginary restaurant. Guests book by chatting; the system emails a
personalised confirmation and phones the guest the day before to confirm.
**No agent framework.** Node ≥ 22.5 (built-in `node:sqlite`, `node:http`, `fetch`); `nodemailer` is the only npm package (real email). Run `npm install` once.

```
npm start          # http://localhost:3000   (seeds demo guests on first run)
npm test           # 32 tests incl. a multi-process double-booking race
```

## Try it (2 minutes)
1. **Concierge** tab – chat: *"table for 4 tomorrow at 7:30pm"*. Watch the **Agent activity** panel show each tool call.
2. Ask for a full slot → it offers alternatives. Try *"change my booking"* / *"cancel my reservation"* with the reference + email.
3. **Settings → Time travel +24h/+36h** – day-before calls fire. Guests have simulated personas
   (confirms / cancels / reschedules / hesitant / no-answer). **Demo Guest (you)** is *manual*:
   open **Calls** and answer as the guest ("Can we move it to 8:30pm?", "sorry, we need to cancel").
4. **Emails** shows every confirmation / update / cancellation as sent; **Floor** shows tables on a timeline.

## How it maps to the brief
| Requirement | Where |
|---|---|
| Restaurant knowledge (menu, chef, policies…) | `server/knowledge.js` (facts + menu formatting), `menu_items` table + `/api/menu` CRUD, `get_menu` tool, **Menu** page; facts live in `server/config.js` → `restaurant.info` |
| CRUD APIs: customers, tables, availability, reservations, booking status | `server/http.js`, `server/repo.js`, `server/booking.js` |
| Tool selection + execution loop + memory, hand-written | `server/agent/loop.js` (loop), `tools.js` (registry/validation), `claudeBrain.js` / `localBrain.js` (decision makers) |
| NL understanding, asks for missing details | Claude (`ANTHROPIC_API_KEY`) or Gemini (`GEMINI_API_KEY`) via tool-use when a key is set; otherwise `localBrain.js` + `nlu.js` (slot filling, dialogue state) |
| Changes, cancellations, unavailable → alternatives | `booking.js` (`alternatives`, `modifyReservation`, `cancelReservation`), identity check `findForGuest` |
| Personalised confirmation email | `server/notify.js` (occasion-aware template, transactional outbox) |
| Day-before call, natural conversation, outcomes | `server/calls.js` (confirm / cancel+release / reschedule / retry later → "unconfirmed" after 3 tries) |
| Scheduling + persistent state | SQLite tables `jobs`, `calls`, `outbox`, `sessions`, `messages`; `server/scheduler.js` |
| Simulated calls; real only for consenting test users | `calls.js` `pickProvider`: real needs `REAL_CALLS=1` + consent + `TEST_PHONE_ALLOWLIST` |

## Reliability design
- **No double-booking:** every write is one `BEGIN IMMEDIATE` transaction, and occupancy is stored as `(table, 30-min slot)` rows with a
  **primary key** – the database itself rejects overlaps (tested with 4 OS processes racing for one slot).
- **No duplicate notifications:** emails are rows in an outbox written *in the booking transaction* with a unique `dedupe_key`
  (`confirmation:<id>`, `cancelled:<id>:<version>` …). Create calls carry a deterministic idempotency key, so retried tool calls can't double-book.
- **Recovery:** emails, jobs and calls use leases. After a crash, expired leases are re-claimed on the next tick; a call is created at most once per job;
  calls stuck ringing/in-progress are closed and retried. Chat memory and dialogue state are in SQLite, so a restart loses nothing.
- **Many customers at once:** one async lock per chat session / call – turns inside a session are ordered, different sessions run in parallel.
- Races between channels are handled: if a guest cancels in chat before the call, the call skips; if they cancel mid-call the agent notices.

## Known limits (honest list)
- **Real telephony is not implemented** – the provider interface and consent/allow-list guard exist, but only the simulated provider runs.
- **Email is simulated until you add SMTP settings** (see `.env.example`: `SMTP_HOST`, `SMTP_USER`, `SMTP_PASS`). With them, confirmations go out for real via nodemailer
  (the only dependency). Delivery is at-least-once (a crash between "sent" and "mark sent" could resend once).
- The **Claude brain path is written against the Messages API but was not run here (no API key)**; the offline brain is what the tests and
  screenshots exercise. If Claude errors, the turn falls back to the offline brain.
- SQLite = single node. For horizontal scale move to Postgres (the transaction/slot-key design carries over) and run the scheduler on one leader.
