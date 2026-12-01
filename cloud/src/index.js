// GitForMinecraft rooms — free Cloudflare backend.
//
// One Durable Object per room holds:
//   * the world, as content-addressed git objects (stored exactly as the app sends them)
//   * the "latest version" pointer (only moves forward via compare-and-swap)
//   * the hosting lock (only claimable when free, stale, or already yours)
// and pushes live updates to every connected app over a hibernating WebSocket.
//
// Free-plan budget notes: requests get ~10 ms CPU, so the server never hashes or
// decompresses anything — the app verifies all objects itself.
import { DurableObject } from 'cloudflare:workers';
import { WORDS } from './words.js';

const MAX_ROOM_BYTES = 250 * 1024 * 1024; // free plan has 5 GB in total, so keep room for ~20 full rooms
const PART = 1024 * 1024; // object bytes per SQLite row
const KEEP_VERSIONS = 3; // cloud keeps the latest few world versions
const IDLE_DELETE_MS = 90 * 24 * 3600 * 1000; // rooms unused for 90 days are deleted
const CODE_RE = /^[a-z]+-[a-z]+-[a-z]+-\d{2}$/;
const ID_RE = /^[0-9a-f]{40}$/;

const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' } });

function makeCode() {
  const r = crypto.getRandomValues(new Uint32Array(4));
  const w = (i) => WORDS[r[i] % WORDS.length];
  return `${w(0)}-${w(1)}-${w(2)}-${String(r[3] % 100).padStart(2, '0')}`;
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/' || url.pathname === '/v1') return json({ service: 'gitforminecraft-rooms', version: 1 });

    if (url.pathname === '/v1/rooms' && req.method === 'POST') {
      const body = await req.json().catch(() => ({}));
      const name = String(body.name || '').trim().slice(0, 40) || 'Our world';
      for (let i = 0; i < 5; i++) {
        const code = makeCode();
        const stub = env.ROOM.get(env.ROOM.idFromName(code));
        const r = await stub.fetch('https://room/init', { method: 'POST', body: JSON.stringify({ code, name }) });
        if (r.status === 200) return json({ code, name });
      }
      return json({ error: 'Could not create a room, try again' }, 500);
    }

    const m = url.pathname.match(/^\/v1\/rooms\/([^/]+)(\/.*)$/);
    if (!m) return json({ error: 'Not found' }, 404);
    const code = decodeURIComponent(m[1]).toLowerCase();
    if (!CODE_RE.test(code)) return json({ error: 'No room with that code' }, 404);
    const stub = env.ROOM.get(env.ROOM.idFromName(code));
    const inner = new URL(req.url);
    inner.pathname = m[2];
    return stub.fetch(new Request(inner, req));
  },
};

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS objects (id TEXT NOT NULL, part INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (id, part))');
    this.sql.exec('CREATE TABLE IF NOT EXISTS versions (n INTEGER PRIMARY KEY, commit_id TEXT NOT NULL, t INTEGER NOT NULL, objects TEXT NOT NULL)');
    // Keepalive pings are answered without waking the object (free).
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  getMeta(k) {
    const rows = this.sql.exec('SELECT v FROM meta WHERE k = ?', k).toArray();
    return rows.length ? JSON.parse(rows[0].v) : null;
  }

  setMeta(k, v) {
    if (v === null) this.sql.exec('DELETE FROM meta WHERE k = ?', k);
    else this.sql.exec('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, JSON.stringify(v));
  }

  touch() {
    // Writes cost budget, so only record activity about once a day.
    const now = Date.now();
    if (now - (this.getMeta('lastActive') || 0) > 24 * 3600 * 1000) this.setMeta('lastActive', now);
  }

  fresh(lock, now = Date.now()) {
    return !!lock && now - lock.serverHeartbeat < (lock.staleAfterMs || 10 * 60 * 1000);
  }

  state() {
    const now = Date.now();
    const lock = this.getMeta('lock');
    return {
      code: this.getMeta('code'),
      name: this.getMeta('name'),
      pointer: this.getMeta('pointer'),
      lock: lock ? { ...lock, ageMs: now - lock.serverHeartbeat, fresh: this.fresh(lock, now) } : null,
      bytes: this.ctx.storage.sql.databaseSize,
      maxBytes: MAX_ROOM_BYTES,
      serverNow: now,
      online: this.online(),
    };
  }

  // Who has the app open in this room right now (from their live connection).
  online() {
    const seen = new Map();
    for (const ws of this.ctx.getWebSockets('app')) {
      const a = ws.deserializeAttachment();
      if (a && a.machineId) seen.set(a.machineId, { machineId: a.machineId, name: a.name });
    }
    return [...seen.values()];
  }

  broadcast() {
    const msg = JSON.stringify({ type: 'state', state: this.state() });
    for (const ws of this.ctx.getWebSockets('app')) { try { ws.send(msg); } catch {} }
  }

  async fetch(req) {
    const url = new URL(req.url);
    const p = url.pathname;

    if (p === '/init' && req.method === 'POST') {
      if (this.getMeta('code')) return json({ error: 'taken' }, 409);
      const { code, name } = await req.json();
      this.setMeta('code', code);
      this.setMeta('name', name);
      this.setMeta('created', Date.now());
      this.setMeta('lastActive', Date.now());
      await this.ctx.storage.setAlarm(Date.now() + 24 * 3600 * 1000);
      return json({ ok: true });
    }

    if (!this.getMeta('code')) return json({ error: 'No room with that code' }, 404);
    this.touch();

    if (p === '/state' && req.method === 'GET') return json(this.state());

    if (p === '/ws') {
      if (req.headers.get('Upgrade') !== 'websocket') return json({ error: 'Expected WebSocket' }, 426);
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1], ['app']);
      pair[1].send(JSON.stringify({ type: 'state', state: this.state() }));
      return new Response(null, { status: 101, webSocket: pair[0] });
    }

    // Relay for friends whose networks block direct peer-to-peer. Each frame is
    // [36-byte destination id][bytes]; the server swaps in the sender's id and forwards.
    if (p === '/relay') {
      if (req.headers.get('Upgrade') !== 'websocket') return json({ error: 'Expected WebSocket' }, 426);
      const me = (url.searchParams.get('me') || '').slice(0, 36);
      if (!me) return json({ error: 'bad request' }, 400);
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1], [`relay:${me}`]);
      pair[1].serializeAttachment({ relay: me });
      return new Response(null, { status: 101, webSocket: pair[0] });
    }

    if (p === '/objects/missing' && req.method === 'POST') {
      const { ids } = await req.json();
      if (!Array.isArray(ids)) return json({ error: 'bad request' }, 400);
      const missing = this.sql.exec(
        'SELECT value AS id FROM json_each(?) WHERE value NOT IN (SELECT id FROM objects WHERE part = 0)',
        JSON.stringify(ids.filter((i) => ID_RE.test(i))),
      ).toArray().map((r) => r.id);
      return json({ missing });
    }

    // Body: repeated [40 ascii hex id][u32 length][bytes]. Bytes are zlib loose-object data.
    if (p === '/objects/put' && req.method === 'POST') {
      const buf = new Uint8Array(await req.arrayBuffer());
      if (this.ctx.storage.sql.databaseSize + buf.length > MAX_ROOM_BYTES) {
        return json({ error: 'room-full', message: 'This world is too big for the free cloud backup.' }, 413);
      }
      const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      const dec = new TextDecoder();
      let off = 0;
      let stored = 0;
      while (off + 44 <= buf.length) {
        const id = dec.decode(buf.subarray(off, off + 40));
        const len = dv.getUint32(off + 40);
        const data = buf.subarray(off + 44, off + 44 + len);
        off += 44 + len;
        if (!ID_RE.test(id) || data.length !== len) return json({ error: 'bad frame' }, 400);
        const exists = this.sql.exec('SELECT 1 FROM objects WHERE id = ? AND part = 0', id).toArray().length;
        if (exists) continue;
        for (let part = 0, at = 0; at < len || part === 0; part++, at += PART) {
          this.sql.exec('INSERT OR REPLACE INTO objects (id, part, data) VALUES (?, ?, ?)', id, part, data.subarray(at, Math.min(len, at + PART)));
        }
        stored++;
      }
      return json({ stored });
    }

    // Returns frames for as many requested ids as fit in ~6 MB; the app asks again for the rest.
    if (p === '/objects/get' && req.method === 'POST') {
      const { ids } = await req.json();
      const chunks = [];
      let size = 0;
      const enc = new TextEncoder();
      for (const id of (ids || []).slice(0, 500)) {
        if (!ID_RE.test(id)) continue;
        const parts = this.sql.exec('SELECT data FROM objects WHERE id = ? ORDER BY part', id).toArray();
        if (!parts.length) continue;
        const len = parts.reduce((n, r) => n + r.data.byteLength, 0);
        if (size && size + len > 6 * 1024 * 1024) break;
        const head = new Uint8Array(44);
        head.set(enc.encode(id), 0);
        new DataView(head.buffer).setUint32(40, len);
        chunks.push(head);
        for (const r of parts) chunks.push(new Uint8Array(r.data));
        size += 44 + len;
      }
      return new Response(new Blob(chunks), { headers: { 'content-type': 'application/octet-stream' } });
    }

    if (p.startsWith('/versions/') && req.method === 'GET') {
      const commit = p.slice('/versions/'.length);
      const rows = this.sql.exec('SELECT objects FROM versions WHERE commit_id = ? ORDER BY n DESC LIMIT 1', commit).toArray();
      if (!rows.length) return json({ error: 'Unknown version' }, 404);
      return new Response(`{"objects":${rows[0].objects}}`, { headers: { 'content-type': 'application/json' } });
    }

    // Move the "latest world" pointer. Like git's force-with-lease: only if nobody
    // else moved it since `lease`, and only if no one else holds a live lock.
    if (p === '/pointer' && req.method === 'POST') {
      const body = await req.json();
      const { commit, lease = null, objects, lock = null, machineId, by } = body;
      if (!ID_RE.test(commit || '') || !Array.isArray(objects) || !machineId) return json({ error: 'bad request' }, 400);
      const now = Date.now();
      const cur = this.getMeta('pointer');
      const curLock = this.getMeta('lock');
      if ((cur ? cur.commit : null) !== lease) return json({ error: 'stale', state: this.state() }, 409);
      if (curLock && this.fresh(curLock, now) && curLock.machineId !== machineId) return json({ error: 'locked', state: this.state() }, 409);
      const missing = this.sql.exec(
        'SELECT COUNT(*) AS n FROM json_each(?) WHERE value NOT IN (SELECT id FROM objects WHERE part = 0)',
        JSON.stringify(objects),
      ).one().n;
      if (missing) return json({ error: 'missing-objects', missing }, 400);

      const n = (cur ? cur.version : 0) + 1;
      this.sql.exec('INSERT INTO versions (n, commit_id, t, objects) VALUES (?, ?, ?, ?)', n, commit, now, JSON.stringify(objects));
      this.dropOldVersions(n);
      this.setMeta('pointer', { commit, version: n, t: now, by: String(by || '').slice(0, 40) });
      this.setMeta('lock', lock && lock.machineId === machineId ? { ...lock, serverHeartbeat: now } : null);
      this.broadcast();
      return json({ ok: true, version: n });
    }

    // Host heartbeat: refresh the lock without uploading anything.
    if (p === '/lock' && req.method === 'POST') {
      const { machineId, lock } = await req.json();
      const curLock = this.getMeta('lock');
      if (!curLock || curLock.machineId !== machineId) return json({ error: 'not-yours', state: this.state() }, 409);
      this.setMeta('lock', { ...curLock, ...(lock || {}), machineId, serverHeartbeat: Date.now() });
      this.broadcast();
      return json({ ok: true });
    }

    return json({ error: 'Not found' }, 404);
  }

  // Delete versions beyond the newest few, and objects only they used.
  dropOldVersions(newest) {
    const old = this.sql.exec('SELECT n, objects FROM versions WHERE n <= ?', newest - KEEP_VERSIONS).toArray();
    if (!old.length) return;
    const keep = new Set();
    for (const r of this.sql.exec('SELECT objects FROM versions WHERE n > ?', newest - KEEP_VERSIONS)) {
      for (const id of JSON.parse(r.objects)) keep.add(id);
    }
    const drop = new Set();
    for (const r of old) for (const id of JSON.parse(r.objects)) if (!keep.has(id)) drop.add(id);
    if (drop.size) this.sql.exec('DELETE FROM objects WHERE id IN (SELECT value FROM json_each(?))', JSON.stringify([...drop]));
    this.sql.exec('DELETE FROM versions WHERE n <= ?', newest - KEEP_VERSIONS);
  }

  // Daily: delete idle rooms; remove objects uploaded for pushes that never landed.
  async alarm() {
    const last = this.getMeta('lastActive') || 0;
    if (Date.now() - last > IDLE_DELETE_MS) {
      await this.ctx.storage.deleteAll();
      return;
    }
    const keep = new Set();
    for (const r of this.sql.exec('SELECT objects FROM versions')) for (const id of JSON.parse(r.objects)) keep.add(id);
    const pointer = this.getMeta('pointer');
    // Only sweep when idle for a while, so in-flight uploads are never touched.
    if (pointer && Date.now() - pointer.t > 6 * 3600 * 1000) {
      this.sql.exec('DELETE FROM objects WHERE id NOT IN (SELECT value FROM json_each(?))', JSON.stringify([...keep]));
    }
    await this.ctx.storage.setAlarm(Date.now() + 24 * 3600 * 1000);
  }

  webSocketMessage(ws, msg) {
    const a = ws.deserializeAttachment() || {};
    if (a.relay) {
      if (typeof msg === 'string' || msg.byteLength < 36) return;
      const bytes = new Uint8Array(msg);
      const dest = new TextDecoder().decode(bytes.subarray(0, 36)).trim();
      const out = new Uint8Array(bytes.length);
      out.set(new TextEncoder().encode(a.relay.padEnd(36, ' ').slice(0, 36)), 0);
      out.set(bytes.subarray(36), 36);
      for (const target of this.ctx.getWebSockets(`relay:${dest}`)) { try { target.send(out); } catch {} }
      return;
    }
    // App presence: { type: 'hello', machineId, name }
    if (typeof msg !== 'string') return;
    let m;
    try { m = JSON.parse(msg); } catch { return; }
    if (m.type === 'hello' && m.machineId) {
      ws.serializeAttachment({ machineId: String(m.machineId).slice(0, 36), name: String(m.name || '?').slice(0, 32) });
      this.broadcast();
    }
  }

  webSocketClose(ws, code) {
    const a = ws.deserializeAttachment() || {};
    try { ws.close(code); } catch {}
    if (a.machineId) this.broadcast();
  }
  webSocketError() {}
}
