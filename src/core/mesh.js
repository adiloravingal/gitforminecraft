// Room mesh: every app in a room connects to every other one, wherever they are.
//
//   * Discovery + NAT hole punching: Hyperswarm (public DHT, free), topic = hash(room code).
//   * Fallback when hole punching fails: a relay through the room's Cloudflare object
//     (see cloud/src/index.js), so nobody is ever stuck.
//   * On top of each link: a tiny multiplexer that tunnels TCP connections, used for
//       - Minecraft: a friend's game connects to their own app → host's server
//       - World sync: git over HTTP to the host's (or any friend's) snapshot server
//     The host only accepts tunnels to ports it explicitly allows.
const net = require('net');
const crypto = require('crypto');
const { EventEmitter } = require('events');

const T = { HELLO: 1, OPEN: 2, OPEN_FAIL: 3, DATA: 4, END: 5, MSG: 6, REPLY: 7 };
const HEADER = 9; // u32 len, u8 type, u32 sid

function frame(type, sid, payload) {
  const body = payload ? (Buffer.isBuffer(payload) ? payload : Buffer.from(JSON.stringify(payload))) : Buffer.alloc(0);
  const head = Buffer.alloc(HEADER);
  head.writeUInt32BE(5 + body.length, 0);
  head.writeUInt8(type, 4);
  head.writeUInt32BE(sid >>> 0, 5);
  return Buffer.concat([head, body]);
}

// One logical link to one friend (over Hyperswarm or the relay).
class Peer extends EventEmitter {
  constructor(mesh, transport) {
    super();
    this.mesh = mesh;
    this.t = transport; // { kind, send(buf) → bool, close(), onDrain(fn) }
    this.buf = Buffer.alloc(0);
    this.streams = new Map(); // sid → socket
    this.nextSid = transport.initiator ? 1 : 2; // odd/even so both sides can open
    this.pending = new Map(); // msg id → resolve
    this.info = null; // { machineId, name }
    this.paused = false;
    this.t.onDrain(() => { this.paused = false; for (const s of this.streams.values()) s.resume(); });
  }

  send(type, sid, payload) {
    const ok = this.t.send(frame(type, sid, payload));
    if (!ok && !this.paused) { this.paused = true; for (const s of this.streams.values()) s.pause(); }
  }

  hello() { this.send(T.HELLO, 0, { machineId: this.mesh.machineId, name: this.mesh.name, v: 1 }); }

  onBytes(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    while (this.buf.length >= 4) {
      const len = this.buf.readUInt32BE(0);
      if (len > 16 * 1024 * 1024) return this.close();
      if (this.buf.length < 4 + len) break;
      const type = this.buf.readUInt8(4);
      const sid = this.buf.readUInt32BE(5);
      const body = this.buf.subarray(HEADER, 4 + len);
      this.buf = this.buf.subarray(4 + len);
      this.handle(type, sid, body);
    }
  }

  handle(type, sid, body) {
    const js = () => { try { return JSON.parse(body.toString()); } catch { return {}; } };
    switch (type) {
      case T.HELLO: {
        const h = js();
        if (!h.machineId || h.machineId === this.mesh.machineId) return this.close();
        const first = !this.info;
        this.info = { machineId: String(h.machineId), name: String(h.name || '?').slice(0, 32) };
        if (first) {
          // Our own hello may have been sent before they were listening (relay): answer once.
          if (!h.reply) this.send(T.HELLO, 0, { machineId: this.mesh.machineId, name: this.mesh.name, v: 1, reply: true });
          clearInterval(this.helloTimer);
          this.mesh.registerPeer(this);
        }
        break;
      }
      case T.OPEN: {
        const { port } = js();
        if (!this.mesh.allowed.has(Number(port))) { this.send(T.OPEN_FAIL, sid, { error: 'not allowed' }); return; }
        const sock = net.connect(Number(port), '127.0.0.1');
        this.attach(sid, sock);
        sock.on('error', () => { if (this.streams.has(sid)) this.send(T.OPEN_FAIL, sid, { error: 'connect failed' }); });
        break;
      }
      case T.OPEN_FAIL:
      case T.END: {
        const s = this.streams.get(sid);
        if (s) { this.streams.delete(sid); s.end(); setTimeout(() => s.destroy(), 2000); }
        break;
      }
      case T.DATA: {
        const s = this.streams.get(sid);
        if (s) s.write(body);
        break;
      }
      case T.MSG: {
        const m = js();
        Promise.resolve(this.mesh.onRequest(this, m.body)).then((reply) => this.send(T.REPLY, sid, { body: reply ?? null }), () => this.send(T.REPLY, sid, { body: null }));
        break;
      }
      case T.REPLY: {
        const r = this.pending.get(sid);
        if (r) { this.pending.delete(sid); r(js().body); }
        break;
      }
      default:
    }
  }

  attach(sid, sock) {
    this.streams.set(sid, sock);
    sock.setNoDelay(true);
    if (this.paused) sock.pause();
    sock.on('data', (d) => this.send(T.DATA, sid, d));
    const done = () => { if (this.streams.delete(sid)) this.send(T.END, sid); };
    sock.on('end', done);
    sock.on('close', done);
    sock.on('error', () => {});
  }

  // Tunnel a local socket to `port` on this friend's computer.
  open(sock, port) {
    const sid = this.nextSid;
    this.nextSid += 2;
    this.attach(sid, sock);
    this.send(T.OPEN, sid, { port });
  }

  request(body, timeoutMs = 8000) {
    const sid = this.nextSid;
    this.nextSid += 2;
    return new Promise((resolve) => {
      this.pending.set(sid, resolve);
      this.send(T.MSG, sid, { body });
      setTimeout(() => { if (this.pending.delete(sid)) resolve(null); }, timeoutMs);
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.helloTimer);
    for (const s of this.streams.values()) s.destroy();
    this.streams.clear();
    for (const r of this.pending.values()) r(null);
    this.pending.clear();
    try { this.t.close(); } catch {}
    this.mesh.unregisterPeer(this);
  }
}

class Mesh extends EventEmitter {
  constructor({ code, machineId, name, relayUrl, log }) {
    super();
    this.code = code;
    this.machineId = machineId;
    this.name = name;
    this.relayUrl = relayUrl; // wss://…/v1/rooms/<code>/relay
    this.log = log || (() => {});
    this.peers = new Map(); // machineId → Peer
    this.allowed = new Set(); // ports friends may tunnel to on this computer
    this.handlers = new Map();
    this.forwards = new Map();
    this.wanted = new Set(); // machineIds we know are online (from room presence) and want to reach
  }

  topic() { return crypto.createHash('sha256').update(`gitforminecraft/room/v1/${this.code}`).digest(); }

  async start() {
    let Hyperswarm;
    try { if (process.env.GFM_NO_P2P) throw new Error('disabled for testing'); Hyperswarm = require('hyperswarm'); } catch (e) { this.log(`Peer-to-peer unavailable (${e.message}); using the relay only.`, 'warn'); }
    if (Hyperswarm) {
      this.swarm = new Hyperswarm();
      this.swarm.on('connection', (conn, info) => this.adopt(conn, info));
      this.swarm.on('error', () => {});
      this.discovery = this.swarm.join(this.topic(), { server: true, client: true });
    }
    this.relayTimer = setInterval(() => this.ensureRelays(), Math.min(15000, Number(process.env.GFM_RELAY_AFTER_MS) || 15000));
  }

  adopt(conn, info) {
    conn.on('error', () => {});
    const peer = new Peer(this, {
      kind: 'direct',
      initiator: !!(info && info.client),
      send: (b) => conn.write(b),
      close: () => conn.destroy(),
      onDrain: (fn) => conn.on('drain', fn),
    });
    conn.on('data', (d) => peer.onBytes(d));
    conn.on('close', () => peer.close());
    peer.hello();
  }

  registerPeer(peer) {
    const id = peer.info.machineId;
    const existing = this.peers.get(id);
    if (existing && existing !== peer) {
      // Prefer a direct link over the relay; otherwise keep the first one.
      if (existing.t.kind === 'relay' && peer.t.kind === 'direct') {
        this.peers.set(id, peer);
        existing.closedQuietly = true;
        existing.close();
      } else if (peer.t.kind === 'relay' || existing.t.kind === peer.t.kind) {
        peer.closedQuietly = true;
        peer.close();
        return;
      }
    } else {
      this.peers.set(id, peer);
    }
    this.log(`Connected to ${peer.info.name} (${peer.t.kind === 'direct' ? 'direct' : 'via relay'})`);
    this.emit('peers');
  }

  unregisterPeer(peer) {
    if (peer.info && this.peers.get(peer.info.machineId) === peer) {
      this.peers.delete(peer.info.machineId);
      if (!peer.closedQuietly) this.log(`Lost connection to ${peer.info.name}`);
      this.emit('peers');
    }
    if (peer.t.kind === 'relay' && this.relayPeers) this.relayPeers.delete(peer.relayId);
  }

  list() {
    return [...this.peers.values()].map((p) => ({ machineId: p.info.machineId, name: p.info.name, via: p.t.kind }));
  }

  // ---------- requests between apps ----------
  on2(type, fn) { this.handlers.set(type, fn); }
  onRequest(peer, body) {
    const fn = body && this.handlers.get(body.type);
    return fn ? fn(peer, body) : null;
  }
  ask(machineId, body, timeoutMs) {
    const p = this.peers.get(machineId);
    return p ? p.request(body, timeoutMs) : Promise.resolve(null);
  }

  // ---------- port forwarding ----------
  // Local TCP listener that tunnels every connection to `remotePort` on a friend's computer.
  async forward(machineId, remotePort, { host = '127.0.0.1', preferPort = 0, key = `${machineId}:${remotePort}` } = {}) {
    const cur = this.forwards.get(key);
    if (cur && cur.machineId === machineId && cur.remotePort === remotePort) return cur;
    if (cur) cur.close();
    const server = net.createServer((sock) => {
      const p = this.peers.get(machineId);
      if (!p) { sock.destroy(); return; }
      p.open(sock, remotePort);
    });
    server.on('error', () => {});
    const listen = (port) => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => { server.off('error', reject); resolve(); });
    });
    try { await listen(preferPort); } catch { await listen(0); }
    const fwd = {
      machineId, remotePort, host, port: server.address().port,
      close: () => { try { server.close(); } catch {} this.forwards.delete(key); },
    };
    this.forwards.set(key, fwd);
    return fwd;
  }

  closeForward(key) { const f = this.forwards.get(key); if (f) f.close(); }

  // ---------- relay fallback ----------
  // `online` = machineIds the room says are online. Anyone we can't reach directly
  // within ~20 s gets a relayed link through the room's cloud object.
  setOnline(list) {
    this.wanted = new Set(list.filter((id) => id !== this.machineId));
    this.firstSeen = this.firstSeen || new Map();
    for (const id of this.wanted) if (!this.firstSeen.has(id)) this.firstSeen.set(id, Date.now());
  }

  ensureRelays() {
    if (!this.relayUrl || typeof WebSocket === 'undefined') return;
    const grace = Number(process.env.GFM_RELAY_AFTER_MS) || 20000;
    const need = [...this.wanted].filter((id) => !this.peers.has(id) && Date.now() - (this.firstSeen.get(id) || 0) > grace);
    if (!need.length) return;
    this.openRelay();
    for (const id of need) this.relayLink(id);
  }

  openRelay() {
    if (this.relayWs && this.relayWs.readyState <= 1) return;
    const ws = new WebSocket(`${this.relayUrl}?me=${encodeURIComponent(this.machineId)}`);
    ws.binaryType = 'arraybuffer';
    this.relayWs = ws;
    this.relayPeers = this.relayPeers || new Map();
    this.relayOut = new Map(); // dest → [buffers] (coalesced every 25 ms)
    ws.onmessage = (ev) => {
      const b = Buffer.from(ev.data);
      if (b.length < 36) return;
      const from = b.subarray(0, 36).toString().trim();
      const peer = this.relayLink(from);
      peer.onBytes(b.subarray(36));
    };
    ws.onclose = () => { for (const p of [...this.relayPeers.values()]) p.close(); this.relayPeers.clear(); this.relayWs = null; };
    ws.onerror = () => {};
  }

  relayLink(id) {
    if (this.relayPeers.has(id)) return this.relayPeers.get(id);
    const dest = Buffer.alloc(36, ' ');
    dest.write(id.slice(0, 36));
    let drainFns = [];
    const peer = new Peer(this, {
      kind: 'relay',
      initiator: this.machineId < id,
      send: (b) => {
        const q = this.relayOut.get(id) || [];
        q.push(b);
        this.relayOut.set(id, q);
        if (!this.relayFlush) this.relayFlush = setTimeout(() => this.flushRelay(), 25);
        const ws = this.relayWs;
        const ok = !ws || ws.bufferedAmount < 512 * 1024;
        if (!ok) setTimeout(() => { drainFns.forEach((f) => f()); }, 100);
        return ok;
      },
      close: () => this.relayPeers.delete(id),
      onDrain: (fn) => drainFns.push(fn),
    });
    peer.relayId = id;
    this.relayPeers.set(id, peer);
    peer.hello();
    // Keep saying hello until they answer (they may not be connected to the relay yet).
    let tries = 0;
    peer.helloTimer = setInterval(() => {
      if (peer.info || peer.closed || ++tries > 30) { clearInterval(peer.helloTimer); return; }
      peer.hello();
    }, 2000);
    return peer;
  }

  flushRelay() {
    this.relayFlush = null;
    const ws = this.relayWs;
    for (const [id, q] of this.relayOut) {
      if (!q.length) continue;
      const dest = Buffer.alloc(36, ' ');
      dest.write(id.slice(0, 36));
      const msg = Buffer.concat([dest, ...q]);
      q.length = 0;
      if (ws && ws.readyState === 1) ws.send(msg);
      else if (ws && ws.readyState === 0) ws.addEventListener('open', () => ws.send(msg), { once: true });
    }
  }

  async stop() {
    clearInterval(this.relayTimer);
    for (const f of [...this.forwards.values()]) f.close();
    for (const p of [...this.peers.values()]) { p.closedQuietly = true; p.close(); }
    try { this.relayWs && this.relayWs.close(); } catch {}
    try { if (this.swarm) await this.swarm.destroy(); } catch {}
  }
}

module.exports = { Mesh };
