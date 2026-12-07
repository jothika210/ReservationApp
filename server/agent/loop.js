// The agent loop, written from scratch:
//   persist user turn → ask the brain what to do → run requested tools → feed results
//   back → repeat until the brain answers in text (or the step budget runs out).
// Conversation memory + dialogue state live in SQLite, so any server restart or
// concurrent customer is handled independently.
import crypto from 'node:crypto';
import { all, get, run } from '../db.js';
import { config } from '../config.js';
import { clock } from '../time.js';
import { execTool } from './tools.js';
import { localBrainStep, freshState } from './localBrain.js';
import { claudeBrainStep } from './claudeBrain.js';
import { galleryToken } from '../knowledge.js';
import { geminiBrainStep } from './geminiBrain.js';

import { withLock as lock } from '../lock.js';
const withLock = (id, fn) => lock('chat:' + id, fn); // serialises turns of ONE session; sessions run in parallel

export const brainName = () => (config.llm.apiKey ? `${config.llm.provider === 'gemini' ? 'Gemini' : 'Claude'} (${config.llm.model})` : 'Local rule-based brain');

export function createSession() {
  const id = crypto.randomUUID();
  run('INSERT INTO sessions(id,state,created_at,updated_at) VALUES(?,?,?,?)', id, JSON.stringify(freshState()), Date.now(), Date.now());
  return id;
}
const loadMessages = id => all('SELECT role,content FROM messages WHERE session_id=? ORDER BY id', id).map(m => ({ role: m.role, content: JSON.parse(m.content) }));
const append = (id, role, content) => run('INSERT INTO messages(session_id,role,content,created_at) VALUES(?,?,?,?)', id, role, JSON.stringify(content), Date.now());

export function history(id) {
  if (!get('SELECT 1 x FROM sessions WHERE id=?', id)) return null;
  const out = [];
  let pending = [];
  const msgs = loadMessages(id);
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    for (const b of m.content) {
      if (m.role === 'user' && b.type === 'text') out.push({ role: 'user', text: b.text });
      else if (m.role === 'assistant' && b.type === 'tool_use') pending.push({ id: b.id, name: b.name, input: b.input });
      else if (b.type === 'tool_result') { const t = pending.find(p => p.id === b.tool_use_id); if (t) t.result = JSON.parse(b.content); }
      else if (m.role === 'assistant' && b.type === 'text' && b.text) { out.push({ role: 'assistant', text: b.text, tools: pending }); pending = []; }
    }
  }
  return out;
}

async function pickBrain(args) {
  if (config.llm.apiKey) {
    try { return await (config.llm.provider === 'gemini' ? geminiBrainStep : claudeBrainStep)(args); }
    catch (e) { console.error(`[agent] ${config.llm.provider} failed, falling back to local brain:`, e.message); }
  }
  return localBrainStep(args);
}

export function handleChat(sessionId, userText) {
  return withLock(sessionId, async () => {
    const sess = get('SELECT * FROM sessions WHERE id=?', sessionId);
    if (!sess) { const e = new Error('Unknown session'); e.status = 404; throw e; }
    const state = JSON.parse(sess.state);
    const text = String(userText || '').trim().slice(0, 1000);
    if (!text) { const e = new Error('Message is empty'); e.status = 400; throw e; }

    append(sessionId, 'user', [{ type: 'text', text }]);
    const trace = [];
    let reply = null;
    for (let step = 0; step < config.llm.maxSteps; step++) {
      const messages = loadMessages(sessionId);
      let out;
      try { out = await pickBrain({ state, messages, now: clock.now(), sessionId }); }
      catch (e) { console.error('[agent] brain error', e); out = { text: 'Sorry – I hit a problem on my side. Could you say that again?' }; }

      if (out.toolCalls?.length) {
        const blocks = [];
        if (out.text) blocks.push({ type: 'text', text: out.text });
        for (const c of out.toolCalls) blocks.push({ type: 'tool_use', id: c.id, name: c.name, input: c.input, ...(c.sig ? { sig: c.sig } : {}) });
        append(sessionId, 'assistant', blocks);
        const results = out.toolCalls.map(c => {
          const result = execTool(c.name, c.input, { sessionId });
          trace.push({ tool: c.name, input: c.input, result });
          return { type: 'tool_result', tool_use_id: c.id, content: JSON.stringify(result) };
        });
        append(sessionId, 'user', results);
        continue;
      }
      reply = out.text || 'Sorry, could you rephrase that?';
      if (trace.some(t => t.tool === 'show_photos') && !reply.includes('[[gallery:')) reply += String.fromCharCode(10) + galleryToken(); // the model describes, the chat shows the photos
      append(sessionId, 'assistant', [{ type: 'text', text: reply }]);
      break;
    }
    if (reply === null) { reply = 'Sorry, that took too many steps. Could you tell me again what you need?'; append(sessionId, 'assistant', [{ type: 'text', text: reply }]); }
    run('UPDATE sessions SET state=?, updated_at=? WHERE id=?', JSON.stringify(state), Date.now(), sessionId);
    return { reply, trace, brain: brainName() };
  });
}
