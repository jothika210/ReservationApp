import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

test('4 OS processes racing for one slot on a shared DB file never double-book', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'race-'));
  const env = { ...process.env, DB_PATH: path.join(dir, 'race.db'), ANTHROPIC_API_KEY: '' };
  const worker = new URL('./race-worker.js', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
  const args = ['--disable-warning=ExperimentalWarning', worker];
  spawnSync(process.execPath, [...args, 'init'], { env }); // create schema once, avoid seed race
  const runs = await Promise.all(Array.from({ length: 4 }, () => new Promise((res, rej) => {
    const p = spawn(process.execPath, args, { env }); let out = '', err = '';
    p.stdout.on('data', d => out += d); p.stderr.on('data', d => err += d);
    p.on('close', code => code === 0 ? res(JSON.parse(out.trim().split('\n').pop())) : rej(new Error(err)));
  })));
  const ok = runs.reduce((a, r) => a + r.ok, 0);
  assert.equal(ok, 7, `exactly the 7 fitting tables are booked, got ${JSON.stringify(runs)}`);
  const db = new DatabaseSync(env.DB_PATH);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM (SELECT table_id,slot_ts FROM table_slots GROUP BY 1,2 HAVING COUNT(*)>1)').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reservations').get().n, 7);
  db.close(); fs.rmSync(dir, { recursive: true, force: true });
});
