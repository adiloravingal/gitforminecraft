// Wi-Fi world sharing. While hosting, the host serves its latest local
// snapshot (refs/gfm/live) over Git's smart-HTTP protocol, read-only, so
// friends' apps can pull each autosave directly instead of via GitHub.
//
// Protections so it never hurts gameplay:
//   - one transfer at a time (others get 503 and retry later)
//   - upload speed cap (token bucket)
//   - git runs at low CPU priority
//   - only serves committed snapshots, never touches the live world files
const http = require('http');
const os = require('os');
const zlib = require('zlib');
const { spawn } = require('child_process');
const { Transform } = require('stream');
const { gitCommand, gitEnv } = require('./gitbin');

const PREFERRED_PORT = 25580;

function pkt(line) {
  const len = Buffer.byteLength(line) + 4;
  return len.toString(16).padStart(4, '0') + line;
}

class Throttle extends Transform {
  constructor(bytesPerSec) {
    super();
    this.rate = bytesPerSec;
    this.allowance = bytesPerSec;
    this.last = Date.now();
  }
  _transform(chunk, _enc, cb) {
    const send = (buf) => {
      const now = Date.now();
      this.allowance = Math.min(this.rate, this.allowance + ((now - this.last) / 1000) * this.rate);
      this.last = now;
      if (this.allowance >= buf.length || this.allowance >= 16384) {
        const n = Math.min(buf.length, Math.max(16384, Math.floor(this.allowance)));
        this.allowance -= n;
        this.push(buf.subarray(0, n));
        if (n < buf.length) setImmediate(() => send(buf.subarray(n)));
        else cb();
      } else {
        setTimeout(() => send(buf), Math.ceil(((16384 - this.allowance) / this.rate) * 1000));
      }
    };
    send(chunk);
  }
}

function lowPriority(child) {
  try { os.setPriority(child.pid, 15); } catch {}
}

class LanShare {
  constructor({ repoDir, key, getLive, onAck, rateBytes = 2 * 1024 * 1024, host = '0.0.0.0', port = PREFERRED_PORT, refs = ['refs/gfm/live'] }) {
    this.bind = host;
    this.wantPort = port;
    this.refs = refs;
    this.repoDir = repoDir;
    this.key = key;
    this.getLive = getLive; // () => { session, seq, sha, host }
    this.onAck = onAck; // ({ name, machineId, seq }) => void
    this.rate = rateBytes;
    this.busy = false;
  }

  async start() {
    this.server = http.createServer((req, res) => this.handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }));
    this.server.keepAliveTimeout = 5000;
    for (const port of [...new Set([this.wantPort, 0])]) {
      try {
        await new Promise((resolve, reject) => {
          this.server.once('error', reject);
          this.server.listen(port, this.bind, () => { this.server.off('error', reject); resolve(); });
        });
        this.port = this.server.address().port;
        return this.port;
      } catch (e) {
        if (port === 0) throw e;
      }
    }
  }

  stop() {
    try { this.server && this.server.close(); } catch {}
    this.server = null;
  }

  gitArgs(extra) {
    // Only expose the live snapshot; hide branches, backups, remotes.
    return ['-c', 'uploadpack.hideRefs=refs/', ...this.refs.flatMap((r) => ['-c', `uploadpack.hideRefs=!${r}`]), ...extra];
  }

  async handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts.shift() !== this.key) { res.writeHead(404); return res.end(); }
    const route = parts.join('/');

    if (route === 'live' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify(this.getLive ? this.getLive() : {}));
    }

    if (route === 'ack' && req.method === 'POST') {
      let body = '';
      for await (const c of req) { body += c; if (body.length > 4096) break; }
      try { if (this.onAck) this.onAck(JSON.parse(body)); } catch {}
      res.writeHead(204);
      return res.end();
    }

    if (route === 'info/refs' && url.searchParams.get('service') === 'git-upload-pack') {
      const p = spawn(gitCommand().bin, this.gitArgs(['upload-pack', '--stateless-rpc', '--advertise-refs', '.']), { cwd: this.repoDir, windowsHide: true, env: gitEnv() });
      lowPriority(p);
      res.writeHead(200, { 'Content-Type': 'application/x-git-upload-pack-advertisement', 'Cache-Control': 'no-cache' });
      res.write(`${pkt('# service=git-upload-pack\n')}0000`);
      p.stdout.pipe(res);
      return;
    }

    if (route === 'git-upload-pack' && req.method === 'POST') {
      if (this.busy) {
        res.writeHead(503, { 'Retry-After': '5' });
        return res.end('busy');
      }
      this.busy = true;
      const done = () => { this.busy = false; };
      const p = spawn(gitCommand().bin, this.gitArgs(['upload-pack', '--stateless-rpc', '.']), { cwd: this.repoDir, windowsHide: true, env: gitEnv() });
      lowPriority(p);
      p.on('close', done);
      p.on('error', done);
      res.on('close', () => { try { p.kill(); } catch {} });
      const input = /gzip/i.test(req.headers['content-encoding'] || '') ? req.pipe(zlib.createGunzip()) : req;
      input.pipe(p.stdin);
      p.stdin.on('error', () => {});
      res.writeHead(200, { 'Content-Type': 'application/x-git-upload-pack-result', 'Cache-Control': 'no-cache' });
      p.stdout.pipe(new Throttle(this.rate)).pipe(res);
      return;
    }

    res.writeHead(404);
    res.end();
  }
}

// ---------- client side (friends' apps) ----------

async function getLive(lan, timeoutMs = 3000) {
  const r = await fetch(`http://${lan.ip}:${lan.port}/${lan.key}/live`, { signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

async function ack(lan, body) {
  try {
    await fetch(`http://${lan.ip}:${lan.port}/${lan.key}/ack`, {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(3000),
    });
  } catch {}
}

const lanUrl = (lan) => `http://${lan.ip}:${lan.port}/${lan.key}`;

module.exports = { LanShare, getLive, ack, lanUrl };
