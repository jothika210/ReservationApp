import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

// A fake Gemini server: first call -> functionCall(check_availability), second -> final text.
test('gemini brain: tool call round trip against a fake Gemini API', async () => {
  const seen = [];
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', d => b += d); req.on('end', () => {
      const body = JSON.parse(b); seen.push({ key: req.headers['x-goog-api-key'], body });
      const last = body.contents.at(-1).parts[0];
      const parts = last.functionResponse ? [{ text: 'Table is free – shall I book it?' }] : [{ functionCall: { name: 'check_availability', args: { date: '2030-01-01', time: '19:00', party_size: 2 } } }];
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ candidates: [{ content: { role: 'model', parts } }] }));
    });
  });
  await new Promise(r => srv.listen(0, r));
  process.env.GEMINI_BASE_URL = `http://127.0.0.1:${srv.address().port}`;
  process.env.GEMINI_API_KEY = 'test-key'; process.env.ANTHROPIC_API_KEY = '';
  const { B, loop } = await import('./helpers.js');
  const { config } = await import('../server/config.js');
  assert.equal(config.llm.provider, 'gemini');
  const o = await loop.handleChat(loop.createSession(), 'table for 2 on 1 Jan 2030 at 7pm');
  srv.closeAllConnections(); srv.close();
  assert.deepEqual(o.trace.map(t => t.tool), ['check_availability']);
  assert.match(o.reply, /shall I book it/);
  assert.match(o.brain, /Gemini/);
  assert.equal(seen[0].key, 'test-key');
  assert.ok(seen[0].body.tools[0].functionDeclarations.length >= 6);
  assert.ok(!JSON.stringify(seen[0].body.tools).includes('additionalProperties'));
  const fr = seen[1].body.contents.at(-1).parts[0].functionResponse;
  assert.equal(fr.name, 'check_availability'); assert.equal(typeof fr.response, 'object');
});

test('show_photos tool: the reply carries the gallery even though the model only wrote text', async () => {
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', d => b += d); req.on('end', () => {
      const last = JSON.parse(b).contents.at(-1).parts[0];
      const parts = last.functionResponse ? [{ text: 'Candle-lit and cosy – have a look!' }] : [{ functionCall: { name: 'show_photos', args: {} } }];
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ candidates: [{ content: { role: 'model', parts } }] }));
    });
  });
  await new Promise(r => srv.listen(0, r));
  process.env.GEMINI_BASE_URL = `http://127.0.0.1:${srv.address().port}`;
  const { loop } = await import('./helpers.js');
  const o = await loop.handleChat(loop.createSession(), 'pics please');
  srv.closeAllConnections(); srv.close();
  assert.deepEqual(o.trace.map(t => t.tool), ['show_photos']);
  assert.match(o.reply, /Candle-lit/); assert.match(o.reply, /\[\[gallery:.*dining-room\.svg/);
});
