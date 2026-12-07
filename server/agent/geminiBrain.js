// Gemini brain: raw REST calls to the Gemini generateContent API (no SDK, no framework).
// Same contract as claudeBrain: ({messages, now}) -> {text, toolCalls}. Messages are stored in
// Anthropic block format, so they are translated to Gemini "contents" on every call.
import crypto from 'node:crypto';
import { config } from '../config.js';
import { toolSchemas } from './tools.js';
import { system, windowed } from './claudeBrain.js';

const cleanSchema = s => {
  if (Array.isArray(s)) return s.map(cleanSchema);
  if (s && typeof s === 'object') {
    const o = {};
    for (const [k, v] of Object.entries(s)) if (k !== 'additionalProperties' && k !== '$schema') o[k] = cleanSchema(v);
    return o;
  }
  return s;
};
const declarations = toolSchemas.map(t => ({ name: t.name, description: t.description, parameters: cleanSchema(t.input_schema) }));

async function callApi(body) {
  const url = `${process.env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com'}/v1beta/models/${config.llm.model}:generateContent`;
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': config.llm.apiKey },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30000),
      });
      if (res.ok) return await res.json();
      lastErr = new Error(`Gemini API ${res.status}: ${(await res.text()).slice(0, 300)}`);
      if (res.status < 500 && res.status !== 429) throw lastErr;
    } catch (e) { lastErr = e; if (/Gemini API 4\d\d/.test(e.message) && !/ 429/.test(e.message)) throw e; }
    await new Promise(r => setTimeout(r, 600 * 2 ** attempt));
  }
  throw lastErr;
}

/** Anthropic-style blocks -> Gemini contents. */
function toContents(messages) {
  const names = {}; // tool_use id -> function name (Gemini matches responses by name)
  const out = [];
  for (const m of messages) {
    const parts = [];
    for (const b of m.content) {
      if (b.type === 'text' && b.text) parts.push({ text: b.text });
      else if (b.type === 'tool_use') { names[b.id] = b.name; parts.push({ functionCall: { name: b.name, args: b.input || {} }, ...(b.sig ? { thoughtSignature: b.sig } : {}) }); }
      else if (b.type === 'tool_result') {
        let result; try { result = JSON.parse(b.content); } catch { result = b.content; }
        parts.push({ functionResponse: { name: names[b.tool_use_id] || 'tool', response: { result } } });
      }
    }
    if (parts.length) out.push({ role: m.role === 'assistant' ? 'model' : 'user', parts });
  }
  return out;
}

export async function geminiBrainStep({ messages, now }) {
  const data = await callApi({
    systemInstruction: { parts: [{ text: system(now) }] },
    contents: toContents(windowed(messages)),
    tools: [{ functionDeclarations: declarations }],
    generationConfig: { maxOutputTokens: 1024 },
  });
  const cand = data.candidates?.[0];
  if (!cand) throw new Error(`Gemini returned no answer${data.promptFeedback?.blockReason ? ` (${data.promptFeedback.blockReason})` : ''}`);
  const parts = (cand.content?.parts || []).filter(p => !p.thought);
  const text = parts.filter(p => p.text).map(p => p.text).join('\n').trim();
  const toolCalls = parts.filter(p => p.functionCall).map(p => ({ id: 'g_' + crypto.randomUUID().slice(0, 12), name: p.functionCall.name, input: p.functionCall.args || {}, sig: p.thoughtSignature }));
  return { text, toolCalls };
}

export async function classifyWithGemini(prompt, userText) {
  const data = await callApi({
    systemInstruction: { parts: [{ text: prompt }] },
    contents: [{ role: 'user', parts: [{ text: userText }] }],
    generationConfig: { maxOutputTokens: 200 },
  });
  const txt = (data.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('');
  const m = txt.match(/\{[\s\S]*\}/);
  return m ? JSON.parse(m[0]) : null;
}
