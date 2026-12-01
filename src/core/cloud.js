// "Room" remote: talks to the free Cloudflare backend (../../cloud) instead of GitHub.
// The world is still a local git repo; this moves git objects to/from the room
// and keeps refs/remotes/origin/<branch> pointing at the room's latest version,
// so the rest of the sync engine works unchanged.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const { gitCommand, gitEnv } = require('./gitbin');

const BATCH_BYTES = 2 * 1024 * 1024; // keep each upload small (free plan: ~10 ms CPU per request)

class CloudError extends Error {}

function normalizeCode(code) {
  return String(code || '').trim().toLowerCase().replace(/[\s_]+/g, '-').replace(/[^a-z0-9-]/g, '');
}

async function createRoom(server, name) {
  const r = await fetch(`${server}/v1/rooms`, { method: 'POST', body: JSON.stringify({ name }), headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(20000) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new CloudError(data.error || `Room server error (${r.status})`);
  return data;
}

async function roomInfo(server, code) {
  const r = await fetch(`${server}/v1/rooms/${encodeURIComponent(normalizeCode(code))}/state`, { signal: AbortSignal.timeout(20000) });
  const data = await r.json().catch(() => ({}));
  if (r.status === 404) throw new CloudError('No room with that code. Check the spelling with your friend.');
  if (!r.ok) throw new CloudError(data.error || `Room server error (${r.status})`);
  return data;
}

// Run git and collect raw stdout (Buffer), optionally feeding stdin.
function gitRaw(cwd, args, input) {
  return new Promise((resolve, reject) => {
    const p = spawn(gitCommand().bin, args, { cwd, windowsHide: true, env: gitEnv() });
    const out = [];
    let err = '';
    p.stdout.on('data', (d) => out.push(d));
    p.stderr.on('data', (d) => (err += d));
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(`git ${args[0]} failed: ${err.trim()}`))));
    if (input != null) p.stdin.end(input); else p.stdin.end();
  });
}

class CloudRemote extends EventEmitter {
  constructor({ server, code, repoDir, machineId, name, log }) {
    super();
    this.server = server.replace(/\/+$/, '');
    this.code = normalizeCode(code);
    this.repoDir = repoDir;
    this.machineId = machineId;
    this.name = name;
    this.log = log || (() => {});
    this.last = null;
    this.lock = null;
  }

  url(p) { return `${this.server}/v1/rooms/${this.code}${p}`; }
  relayUrl() { return this.url('/relay').replace(/^http/, 'ws'); }

  async req(p, { method = 'GET', json, body, timeout = 120000, raw = false } = {}) {
    let lastErr;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const r = await fetch(this.url(p), {
          method,
          body: json !== undefined ? JSON.stringify(json) : body,
          headers: json !== undefined ? { 'content-type': 'application/json' } : body ? { 'content-type': 'application/octet-stream' } : {},
          signal: AbortSignal.timeout(timeout),
        });
        if (raw) return r;
        const data = await r.json().catch(() => ({}));
        if (r.status === 404 && data.error) throw Object.assign(new CloudError(data.error), { status: 404, fatal: true });
        return { status: r.status, ok: r.ok, data };
      } catch (e) {
        lastErr = e;
        if (e.fatal) throw e;
        await new Promise((res) => setTimeout(res, 800 * attempt));
      }
    }
    throw new CloudError(`Can't reach the room server (${lastErr && lastErr.message}). Check your internet.`);
  }

  // Normalize the server's lock to this computer's clock.
  applyState(st) {
    this.last = st;
    const l = st && st.lock;
    this.lock = l ? { ...l, heartbeat: Date.now() - l.ageMs } : null;
    this.emit('state', st);
    return st;
  }

  async state() {
    const r = await this.req('/state', { timeout: 20000 });
    if (!r.ok) throw new CloudError(r.data.error || `Room server error (${r.status})`);
    return this.applyState(r.data);
  }

  // Download the room's latest version into the local object store.
  async fetch({ originRef, onProgress } = {}) {
    const st = await this.state();
    const ptr = st.pointer;
    if (!ptr) {
      await gitRaw(this.repoDir, ['update-ref', '-d', originRef]).catch(() => {});
      return st;
    }
    const have = await this.missingLocally([ptr.commit]);
    if (have.length) {
      const r = await this.req(`/versions/${ptr.commit}`, { timeout: 60000 });
      if (!r.ok) throw new CloudError(r.data.error || 'Could not read the world version list');
      const missing = await this.missingLocally(r.data.objects);
      await this.download(missing, onProgress);
    }
    await gitRaw(this.repoDir, ['update-ref', originRef, ptr.commit]);
    return st;
  }

  async missingLocally(ids) {
    if (!ids.length) return [];
    const out = (await gitRaw(this.repoDir, ['cat-file', '--batch-check'], `${ids.join('\n')}\n`)).toString();
    return out.split('\n').filter((l) => l.endsWith(' missing')).map((l) => l.split(' ')[0]);
  }

  async download(ids, onProgress) {
    let done = 0;
    let bytes = 0;
    const t0 = Date.now();
    let queue = [...ids];
    while (queue.length) {
      const ask = queue.slice(0, 400);
      const r = await this.req('/objects/get', { method: 'POST', json: { ids: ask }, raw: true });
      if (!r.ok) throw new CloudError(`Download failed (${r.status})`);
      const buf = Buffer.from(await r.arrayBuffer());
      const got = new Set();
      let off = 0;
      while (off + 44 <= buf.length) {
        const id = buf.toString('latin1', off, off + 40);
        const len = buf.readUInt32BE(off + 40);
        this.writeLoose(id, buf.subarray(off + 44, off + 44 + len));
        got.add(id);
        off += 44 + len;
        bytes += len;
        done++;
      }
      if (!got.size) throw new CloudError('The room is missing part of the world. Ask the last host to open the app.');
      queue = queue.filter((id) => !got.has(id));
      if (onProgress) {
        const secs = Math.max(0.001, (Date.now() - t0) / 1000);
        onProgress({ phase: 'Downloading', pct: Math.floor((done / ids.length) * 100), bytes, speed: bytes / secs });
      }
    }
  }

  // Objects travel in git's own loose format (zlib of "type size\0content"),
  // verified here because the server never inspects them.
  writeLoose(id, deflated) {
    const raw = zlib.inflateSync(deflated);
    if (crypto.createHash('sha1').update(raw).digest('hex') !== id) throw new CloudError('A downloaded piece of the world was corrupted — try again');
    const dir = path.join(this.repoDir, '.git', 'objects', id.slice(0, 2));
    const file = path.join(dir, id.slice(2));
    if (fs.existsSync(file)) return;
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${file}.tmp${process.pid}`;
    fs.writeFileSync(tmp, deflated);
    fs.renameSync(tmp, file);
  }

  // Every object id reachable from a commit (the commit, all trees and blobs).
  async closure(commit) {
    const out = (await gitRaw(this.repoDir, ['ls-tree', '-r', '-t', '-z', commit])).toString();
    const ids = [commit, (await gitRaw(this.repoDir, ['rev-parse', `${commit}^{tree}`])).toString().trim()];
    for (const entry of out.split('\0')) {
      const m = entry.match(/^\d+ (?:blob|tree) ([0-9a-f]{40})\t/);
      if (m) ids.push(m[1]);
    }
    return [...new Set(ids)];
  }

  async upload(ids, onProgress) {
    let done = 0;
    let sent = 0;
    const t0 = Date.now();
    let frames = [];
    let size = 0;
    const flush = async () => {
      if (!frames.length) return;
      const r = await this.req('/objects/put', { method: 'POST', body: Buffer.concat(frames) });
      if (r.status === 413) throw new CloudError("Your world is bigger than the free cloud backup allows (250 MB). It still syncs between friends' computers.");
      if (!r.ok) throw new CloudError(r.data.error || `Upload failed (${r.status})`);
      sent += size;
      frames = [];
      size = 0;
      if (onProgress) {
        const secs = Math.max(0.001, (Date.now() - t0) / 1000);
        onProgress({ phase: 'Uploading', pct: Math.floor((done / ids.length) * 100), bytes: sent, speed: sent / secs });
      }
    };
    for (let i = 0; i < ids.length; i += 200) {
      const group = ids.slice(i, i + 200);
      const out = await gitRaw(this.repoDir, ['cat-file', '--batch'], `${group.join('\n')}\n`);
      let off = 0;
      while (off < out.length) {
        const nl = out.indexOf(10, off);
        const [id, type, sizeStr] = out.toString('latin1', off, nl).split(' ');
        const len = Number(sizeStr);
        const content = out.subarray(nl + 1, nl + 1 + len);
        off = nl + 1 + len + 1;
        const deflated = zlib.deflateSync(Buffer.concat([Buffer.from(`${type} ${len}\0`), content]), { level: 1 });
        const head = Buffer.alloc(44);
        head.write(id, 0, 'latin1');
        head.writeUInt32BE(deflated.length, 40);
        frames.push(head, deflated);
        size += 44 + deflated.length;
        done++;
        if (size >= BATCH_BYTES) await flush();
      }
    }
    await flush();
  }

  // Upload a snapshot and move the room's pointer to it (compare-and-swap on `lease`).
  // Returns 'ok' | 'rejected' | 'failed'.
  async push(commit, lease, { lock, onProgress, originRef } = {}) {
    try {
      const ids = await this.closure(commit);
      const r1 = await this.req('/objects/missing', { method: 'POST', json: { ids } });
      if (!r1.ok) throw new CloudError(r1.data.error || 'Room server error');
      await this.upload(r1.data.missing, onProgress);
      const r = await this.req('/pointer', { method: 'POST', json: { commit, lease: lease || null, objects: ids, lock: lock || null, machineId: this.machineId, by: this.name } });
      if (r.status === 409) { if (r.data.state) this.applyState(r.data.state); return 'rejected'; }
      if (!r.ok) throw new CloudError(r.data.error || `Room server error (${r.status})`);
      if (originRef) await gitRaw(this.repoDir, ['update-ref', originRef, commit]);
      return 'ok';
    } catch (e) {
      this.log(`Upload to the room failed (will retry): ${e.message}`, 'warn');
      this.lastError = e;
      return 'failed';
    }
  }

  // Refresh the host lock without uploading anything.
  async heartbeat(lock) {
    try {
      const r = await this.req('/lock', { method: 'POST', json: { machineId: this.machineId, lock }, timeout: 20000 });
      if (r.status === 409) { if (r.data.state) this.applyState(r.data.state); return 'rejected'; }
      return r.ok ? 'ok' : 'failed';
    } catch (e) {
      this.log(`Heartbeat failed (will retry): ${e.message}`, 'warn');
      return 'failed';
    }
  }

  // Live updates: the server pushes room state whenever something changes.
  connect() {
    if (this.ws || this.closed) return;
    const wsUrl = this.url('/ws').replace(/^http/, 'ws');
    let ws;
    try { ws = new WebSocket(wsUrl); } catch { return this.retryConnect(); }
    this.ws = ws;
    ws.onopen = () => {
      this.backoff = 1000;
      try { ws.send(JSON.stringify({ type: 'hello', machineId: this.machineId, name: this.name })); } catch {}
      this.ping = setInterval(() => { try { ws.send('ping'); } catch {} }, 45000);
    };
    ws.onmessage = (ev) => {
      if (ev.data === 'pong') return;
      try { const m = JSON.parse(ev.data); if (m.type === 'state') this.applyState(m.state); } catch {}
    };
    ws.onclose = () => { clearInterval(this.ping); this.ws = null; this.retryConnect(); };
    ws.onerror = () => { try { ws.close(); } catch {} };
  }

  retryConnect() {
    if (this.closed) return;
    this.backoff = Math.min(60000, (this.backoff || 1000) * 2);
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.connect(), this.backoff);
  }

  close() {
    this.closed = true;
    clearTimeout(this.reconnectTimer);
    clearInterval(this.ping);
    try { this.ws && this.ws.close(); } catch {}
  }
}

module.exports = { CloudRemote, CloudError, createRoom, roomInfo, normalizeCode };
