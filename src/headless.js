#!/usr/bin/env node
// Headless mode: same app, UI in your browser. Good for Linux boxes or if you
// don't want Electron. Usage: node src/headless.js [--port 8765] [--no-open]
const { spawn } = require('child_process');
const { startCore } = require('./core/server');

const args = process.argv.slice(2);
const port = Number(args[args.indexOf('--port') + 1]) || 8765;

(async () => {
  const { host, url } = await startCore({ port });
  console.log(`\n  GitForMinecraft is running → ${url}\n  (Ctrl+C stops the server, syncs the world and exits)\n`);
  if (!args.includes('--no-open')) {
    const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
    const a = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
    try { spawn(cmd, a, { detached: true, stdio: 'ignore' }).on('error', () => {}).unref(); } catch {}
  }
  host.on('log', (l) => { if (l.kind !== 'mc') console.log(`[${l.kind}] ${l.line}`); });

  let closing = false;
  const quit = async () => {
    if (closing) return process.exit(1);
    closing = true;
    console.log('\nShutting down — saving world to GitHub… (press Ctrl+C again to force)');
    try { await host.shutdown(); } catch (e) { console.error(e.message); }
    process.exit(0);
  };
  process.on('SIGINT', quit);
  process.on('SIGTERM', quit);
})().catch((e) => { console.error(e); process.exit(1); });
