// Runs the Minecraft (Fabric) server process and announces it on the LAN.
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const dgram = require('dgram');
const net = require('net');
const os = require('os');
const fs = require('fs');
const path = require('path');

function alive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }

// If the app crashed while hosting, the Java server may still be running on
// its own. Shut it down gracefully (Minecraft saves on SIGTERM) before anything else.
async function stopOrphan(pidFile, log) {
  let info;
  try { info = JSON.parse(fs.readFileSync(pidFile, 'utf8')); } catch { return false; }
  fs.rmSync(pidFile, { force: true });
  if (!info.pid || !alive(info.pid)) return false;
  log(`Found a Minecraft server left running from before (pid ${info.pid}). Saving and stopping it…`);
  try { process.kill(info.pid, 'SIGTERM'); } catch {}
  for (let i = 0; i < 120 && alive(info.pid); i++) await new Promise((r) => setTimeout(r, 500));
  if (alive(info.pid)) { try { process.kill(info.pid, 'SIGKILL'); } catch {} }
  return true;
}

class McServer extends EventEmitter {
  constructor() {
    super();
    this.proc = null;
    this.ready = false;
    this.players = new Set();
  }

  get running() { return !!this.proc; }

  start({ java, jar, cwd, memoryMB, pidFile }) {
    if (this.proc) throw new Error('Server already running');
    this.ready = false;
    this.players.clear();
    const args = [`-Xms${Math.min(1024, memoryMB)}M`, `-Xmx${memoryMB}M`, '-jar', jar, 'nogui'];
    this.proc = spawn(java, args, { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.pidFile = pidFile;
    if (pidFile && this.proc.pid) {
      fs.mkdirSync(path.dirname(pidFile), { recursive: true });
      fs.writeFileSync(pidFile, JSON.stringify({ pid: this.proc.pid, cwd }));
    }
    const onData = (buf) => {
      for (const line of buf.toString().split(/\r?\n/)) {
        if (!line.trim()) continue;
        this.emit('line', line);
        this.parse(line);
      }
    };
    this.proc.stdout.on('data', onData);
    this.proc.stderr.on('data', onData);
    this.proc.on('error', (e) => this.emit('line', `Failed to start java: ${e.message}`));
    this.proc.on('exit', (code) => {
      if (this.pidFile) fs.rmSync(this.pidFile, { force: true });
      this.proc = null;
      this.ready = false;
      this.players.clear();
      this.emit('exit', code);
    });
  }

  parse(line) {
    let m;
    if (/\]: Done \(/.test(line)) { this.ready = true; this.emit('ready'); }
    else if ((m = line.match(/\]: (\w{1,16}) joined the game/))) { this.players.add(m[1]); this.emit('players'); }
    else if ((m = line.match(/\]: (\w{1,16}) left the game/))) { this.players.delete(m[1]); this.emit('players'); }
  }

  kill() { try { this.proc && this.proc.kill('SIGKILL'); } catch {} }

  send(cmd) {
    if (!this.proc) throw new Error('Server is not running');
    this.proc.stdin.write(`${cmd}\n`);
  }

  waitFor(regex, timeoutMs) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.off('line', fn); reject(new Error(`Timed out waiting for ${regex}`)); }, timeoutMs);
      const fn = (line) => { if (regex.test(line)) { clearTimeout(t); this.off('line', fn); resolve(line); } };
      this.on('line', fn);
    });
  }

  waitReady(timeoutMs) {
    return new Promise((resolve, reject) => {
      if (this.ready) return resolve();
      const t = setTimeout(() => { cleanup(); reject(new Error('Server took too long to start')); }, timeoutMs);
      const onReady = () => { cleanup(); resolve(); };
      const onExit = (c) => { cleanup(); reject(new Error(`Server exited during startup (code ${c}). See console.`)); };
      const cleanup = () => { clearTimeout(t); this.off('ready', onReady); this.off('exit', onExit); };
      this.on('ready', onReady);
      this.on('exit', onExit);
    });
  }

  async stop(timeoutMs = 90000) {
    if (!this.proc) return;
    const proc = this.proc;
    const exited = new Promise((r) => proc.once('exit', r));
    try { this.send('stop'); } catch {}
    const t = setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} }, timeoutMs);
    await exited;
    clearTimeout(t);
  }
}

// Same packet the vanilla client sends for "Open to LAN", so the server shows
// up automatically under "Local Network" in everyone's Multiplayer screen.
class LanAnnouncer {
  start(motd, port) {
    this.stop();
    try {
      this.sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      this.sock.on('error', () => {});
      const msg = Buffer.from(`[MOTD]${motd}[/MOTD][AD]${port}[/AD]`);
      this.timer = setInterval(() => this.sock.send(msg, 4445, '224.0.2.60', () => {}), 1500);
    } catch {}
  }
  stop() {
    clearInterval(this.timer);
    try { this.sock && this.sock.close(); } catch {}
    this.sock = null;
  }
}

function lanAddress() {
  const candidates = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      // Prefer typical home Wi-Fi/Ethernet ranges; skip VPN/docker-ish interfaces.
      const score = (/^192\.168\./.test(a.address) ? 3 : /^10\./.test(a.address) ? 2 : /^172\.(1[6-9]|2\d|3[01])\./.test(a.address) ? 1 : 0)
        - (/docker|veth|vbox|vmnet|utun|tun|tap|zt|tailscale|br-/i.test(name) ? 5 : 0);
      candidates.push({ address: a.address, score });
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0] ? candidates[0].address : '127.0.0.1';
}

// Busy if we can't bind it, or if something already answers on it (some servers
// listen only on IPv6 "::", which an IPv4 bind test alone would miss).
function portInUse(port) {
  const canBind = new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', (e) => resolve(!(e.code === 'EADDRINUSE' || e.code === 'EACCES')));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, '0.0.0.0');
  });
  const answers = (host) => new Promise((resolve) => {
    const s = net.connect(port, host);
    const done = (v) => { s.destroy(); resolve(v); };
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
    s.setTimeout(800, () => done(false));
  });
  return Promise.all([canBind, answers('127.0.0.1'), answers('::1')]).then(([bind, a4, a6]) => !bind || a4 || a6);
}

module.exports = { McServer, LanAnnouncer, lanAddress, portInUse, stopOrphan };
