import { config } from './config.js';
import './db.js';
import { createServer } from './http.js';
import { startScheduler, tick } from './scheduler.js';
import { seedIfEmpty } from './seed.js';
import { brainName } from './agent/loop.js';
import { verifyEmail } from './notify.js';

if (seedIfEmpty()) console.log('Seeded demo guests and reservations.');

const server = createServer();
server.on('error', e => {
  if (e.code === 'EADDRINUSE') {
    console.error(`\n  Port ${config.port} is already in use – an older copy of this app is probably still running.\n  Stop it (Ctrl+C in its terminal, or close that terminal), or start on another port:\n    PowerShell:  $env:PORT=3001; npm start\n`);
    process.exit(1);
  }
  throw e;
});
server.listen(config.port, () => {
  console.log(`\n  ${config.restaurant.name} reservation agent`);
  console.log(`  → http://localhost:${config.port}`);
  console.log(`  Brain: ${brainName()}   Calls: ${config.realCalls ? 'REAL (allowlist only)' : 'simulated'}\n`);
});

verifyEmail().then(v => console.log(v.mode === 'simulated' ? '  Email: SIMULATED (set SMTP_HOST in .env to send real mail)' : v.ok ? `  Email: SMTP ready via ${v.host}` : `  Email: SMTP CONFIG PROBLEM – ${v.error}`));

// Crash recovery happens inside tick(): expired job/email leases are re-claimed and stale calls closed.
tick().catch(e => console.error('startup tick failed', e));
const timer = startScheduler();

const stop = () => { clearInterval(timer); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 2000).unref(); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
