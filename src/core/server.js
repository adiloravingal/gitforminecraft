// Local-only HTTP API + static UI. Bound to 127.0.0.1 and protected by a
// random per-session token so other websites can't drive it.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { Host } = require('./host');
const { Git } = require('./git');
const runtime = require('./runtime');

const UI_DIR = path.join(__dirname, '..', '..', 'ui');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };

function openPath(p) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
  spawn(cmd, [p], { detached: true, stdio: 'ignore' }).unref();
}

async function startCore({ port = 0, openFolder = openPath } = {}) {
  await Git.detectSshConfig();
  const host = new Host();
  const token = crypto.randomBytes(16).toString('hex');
  const clients = new Set();

  const broadcast = (event, data) => {
    const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of clients) res.write(msg);
  };
  host.on('state', (s) => broadcast('state', s));
  host.on('log', (l) => broadcast('log', l));

  const body = (req) => new Promise((resolve) => {
    let d = '';
    req.on('data', (c) => (d += c));
    req.on('end', () => { try { resolve(d ? JSON.parse(d) : {}); } catch { resolve({}); } });
  });

  const routes = {
    'GET /api/state': () => host.snapshot(),
    'GET /api/versions': () => runtime.listVersions(),
    'POST /api/settings': (b) => host.updateSettings(b),
    'POST /api/refresh': () => host.refresh(),
    'POST /api/init': (b) => host.initWorld(b),
    'POST /api/start': () => host.startHosting(),
    'POST /api/stop': () => host.stopHosting(),
    'POST /api/sync': () => host.syncNow(),
    'POST /api/publish': () => host.publishChanges(),
    'POST /api/restore': (b) => host.restoreBackup(String(b.id || '')),
    'POST /api/command': (b) => host.command(String(b.cmd || '')),
    'POST /api/restart': () => host.restartServer(),
    'GET /api/server-config': () => host.getServerConfig(),
    'POST /api/server-config': (b) => host.saveServerConfig(b),
    'POST /api/player': (b) => host.playerAction(b),
    'POST /api/room/create': (b) => host.createRoom(b),
    'POST /api/room/join': (b) => host.joinRoom(b),
    'POST /api/room/leave': () => host.leaveRoom(),
    'POST /api/open-folder': (b) => {
      if (!host.repoDir) throw new Error('No repository yet');
      const sub = b.which === 'mods' ? path.join('server', 'mods') : b.which === 'server' ? 'server' : '';
      const p = path.join(host.repoDir, sub);
      fs.mkdirSync(p, { recursive: true });
      openFolder(p);
    },
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) {
      const t = req.headers['x-token'] || url.searchParams.get('t');
      if (t !== token) { res.writeHead(403); return res.end('forbidden'); }
      if (url.pathname === '/api/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
        res.write(`event: state\ndata: ${JSON.stringify(host.snapshot())}\n\n`);
        res.write(`event: history\ndata: ${JSON.stringify(host.logs.slice(-500))}\n\n`);
        clients.add(res);
        req.on('close', () => clients.delete(res));
        return;
      }
      const fn = routes[`${req.method} ${url.pathname}`];
      if (!fn) { res.writeHead(404); return res.end('{}'); }
      try {
        const out = await fn(req.method === 'POST' ? await body(req) : {});
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(out === undefined ? { ok: true } : out));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }
    // Static UI
    const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const file = path.normalize(path.join(UI_DIR, rel));
    if (!file.startsWith(UI_DIR) || !fs.existsSync(file)) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  // Keep SSE connections alive through proxies/sleep.
  setInterval(() => { for (const r of clients) r.write(': ping\n\n'); }, 25000).unref();

  const url = `http://127.0.0.1:${server.address().port}/?t=${token}`;
  host.startBackgroundChecks();
  return { host, server, url };
}

module.exports = { startCore };
