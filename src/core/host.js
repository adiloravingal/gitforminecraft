// The brain: keeps a local clone of the world repo, decides who hosts (via a
// lock file in the repo), runs the server and keeps the world in sync.
//
// Sync model ("snapshots"):
//   * GitHub's main branch always holds ONE parentless commit: the latest world
//     + settings + lock. Every push replaces it (force-with-lease), so the repo
//     never accumulates history and a returning friend downloads at most the
//     current world.
//   * While hosting, every autosave becomes a local snapshot (refs/gfm/live)
//     that friends' apps pull over Wi-Fi (see lanshare.js).
//   * GitHub gets the full world every 10 min when at least one friend already
//     has the latest snapshot, otherwise every autosave. In between, only a
//     tiny lock/heartbeat update is pushed.
//   * Taking over after a crash uses whichever copy is newest: GitHub's or the
//     Wi-Fi copy on this laptop.
//
// Local refs:
//   refs/gfm/base    the snapshot our working tree is based on (for merging local edits)
//   refs/gfm/lease   the GitHub main commit we last incorporated (force-with-lease guard)
//   refs/gfm/live    host: latest local snapshot served over Wi-Fi
//   refs/gfm/lan     friend: latest snapshot pulled over Wi-Fi
//   refs/gfm/backups/<time>  host: last few end-of-session snapshots
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const config = require('./config');
const { Git } = require('./git');
const runtime = require('./runtime');
const { parseProps, writeProps } = require('./props');
const { McServer, LanAnnouncer, lanAddress, portInUse, stopOrphan } = require('./mcserver');
const { LanShare, getLive, ack, lanUrl } = require('./lanshare');
const cloud = require('./cloud');
const { Mesh } = require('./mesh');
const gitbin = require('./gitbin');

const MINUTE = Number(process.env.GFM_MINUTE_MS) || 60000; // tests shrink time
const WORLD_CFG = 'mcsync.json';
const LOCK = '.mcsync/lock.json';
const META = '.mcsync/snapshot.json';
const SERVER_DIR = 'server';
const PROPS_FILE = 'server/server.properties';
const LISTS = { whitelist: 'server/whitelist.json', ops: 'server/ops.json' };
const REF = { base: 'refs/gfm/base', lease: 'refs/gfm/lease', live: 'refs/gfm/live', lan: 'refs/gfm/lan', backups: 'refs/gfm/backups/' };
const KEEP_BACKUPS = 5;

const GITIGNORE = `# Managed by GitForMinecraft — machine-specific / regenerated files
server/libraries/
server/versions/
server/.fabric/
server/logs/
server/crash-reports/
server/debug/
server/eula.txt
server/fabric-server-launcher.properties
server/**/session.lock
server/usercache.json
.DS_Store
Thumbs.db
`;

const WORLD_DEFAULTS = { mcVersion: '', loaderVersion: '', memoryMB: 4096, autosaveMinutes: 2, githubMinutes: 10 };
const DEFAULT_PROPS = { motd: 'Our Minecraft world', 'server-port': '25565', 'level-name': 'world', 'online-mode': 'true', 'spawn-protection': '0' };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function explainGitError(e, url) {
  const m = `${e.stderr || ''} ${e.message}`;
  const ssh = /^git@|^ssh:/.test(url);
  if (/Permission denied \(publickey\)|Host key verification failed/i.test(m)) {
    return 'GitHub refused your SSH key. Add this computer\'s public key at github.com → Settings → SSH and GPG keys (or use the HTTPS URL + a token).';
  }
  if (/Repository not found|not found|403|Authentication failed|could not read Username/i.test(m)) {
    return ssh
      ? 'Repository not found — your GitHub account has no access yet. Ask the owner to add you as a collaborator and accept the invite (check your email or github.com/notifications).'
      : 'GitHub said "not found / no access". Accept the collaborator invite, then either use the SSH URL (git@github.com:owner/repo.git) or paste a token in Settings.';
  }
  if (/protected branch|force.push/i.test(m)) {
    return 'GitHub blocked the update: the main branch is protected. In the repo go to Settings → Branches and allow force pushes on main (or remove the rule).';
  }
  return e.message;
}

class Host extends EventEmitter {
  constructor() {
    super();
    this.cfg = config.load();
    this.mc = new McServer();
    this.announcer = new LanAnnouncer();
    this.logs = [];
    this.queue = Promise.resolve();
    this.sess = null; // hosting session
    this.share = null; // LanShare while hosting
    this.lastGc = Date.now() - 11 * 3600 * 1000; // first cleanup ~1h after launch
    this.state = {
      op: null,
      error: null,
      repoReady: false,
      initialized: false,
      branch: 'main',
      remoteLock: null,
      hosting: false,
      serverReady: false,
      players: [],
      lastSync: null, // host: last snapshot (Wi-Fi)
      githubLastFull: null, // host: last full world upload to GitHub
      lastCheck: null,
      localPortBusy: false,
      world: null,
      repoSizeMB: null,
      share: null, // host: { port, seq, peers: [{ name, seq, t }] }
      lanSync: null, // friend: { ok, host, seq, have, t, error, via: 'wifi' | 'internet' }
      meshPeers: [], // friends' apps connected to us right now: [{ machineId, name, via }]
      roomOnline: [], // everyone with the app open in this room (from the cloud)
      tunnel: null, // friend: { port, via, host } — local port Minecraft connects to
      update: null, // { version, url } when a newer app version is published
      appVersion: require('../../package.json').version,
      siteUrl: config.SITE_URL,
      backups: [],
    };

    this.mc.on('line', (l) => this.log(l, 'mc'));
    this.mc.on('players', () => this.set({ players: [...this.mc.players] }));
    this.mc.on('ready', () => this.set({ serverReady: true }));
    this.mc.on('exit', (code) => {
      this.set({ serverReady: false, players: [] });
      if (this.state.hosting && !this.stopping) {
        this.log(`Server exited unexpectedly (code ${code}). Saving world and releasing the lock…`, 'error');
        this.stopHosting().catch(() => {});
      }
    });
  }

  // ---------------- plumbing ----------------

  log(line, kind = 'app') {
    const entry = { t: Date.now(), line: String(line), kind };
    this.logs.push(entry);
    if (this.logs.length > 2000) this.logs.splice(0, this.logs.length - 2000);
    this.emit('log', entry);
  }

  set(patch) {
    Object.assign(this.state, patch);
    this.emit('state', this.snapshot());
  }

  snapshot() {
    const c = this.cfg;
    return {
      ...this.state,
      lockFresh: this.isAlive(this.state.remoteLock),
      settings: {
        mode: this.roomMode ? 'room' : c.repoUrl ? 'github' : null,
        room: c.room || null,
        cloudUrl: this.cloudUrl,
        repoUrl: c.repoUrl,
        playerName: c.playerName,
        addressOverride: c.addressOverride,
        hasToken: !!c.token,
        eulaAccepted: c.eulaAccepted,
      },
      me: { name: c.playerName, machineId: c.machineId },
      myAddress: this.joinAddress(),
      repoDir: this.repoDir,
      platform: process.platform,
    };
  }

  // Serialize every git/server operation. Ops starting with "_" are
  // background work and don't show a spinner or error banner.
  enqueue(op, fn) {
    const silent = op.startsWith('_');
    const run = async () => {
      if (!silent) this.set({ op, error: null });
      try {
        const out = await fn();
        if (!silent && this.progress && this.progress.op === op) this.endProgress();
        return out;
      } catch (e) {
        if (silent) this.log(e.message, 'git');
        else {
          this.log(e.message, 'error');
          if (this.progress && this.progress.op === op) this.failProgress(e.message);
          else this.set({ error: e.message });
        }
        throw e;
      } finally { if (!silent) this.set({ op: null }); }
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => {});
    return p;
  }

  // Two ways to store the world: a room on the free cloud (default), or a GitHub repo (advanced).
  get cloudName() { return this.roomMode ? 'the cloud' : 'GitHub'; }
  get roomMode() { return !!(this.cfg.room && this.cfg.room.code); }
  get configured() { return this.roomMode || !!this.cfg.repoUrl; }
  get cloudUrl() { return (process.env.GFM_CLOUD_URL || this.cfg.cloudUrl || config.DEFAULT_CLOUD_URL || '').replace(/\/+$/, ''); }
  get repoDir() {
    if (this.roomMode) return path.join(config.HOME, 'rooms', this.cfg.room.code);
    return this.cfg.repoUrl ? config.repoDirFor(this.cfg.repoUrl) : null;
  }

  get remote() {
    if (!this.roomMode) return null;
    const key = `${this.cloudUrl}|${this.cfg.room.code}`;
    if (!this._remote || this._remoteKey !== key) {
      if (this._remote) this._remote.close();
      this._remoteKey = key;
      this._remote = new cloud.CloudRemote({
        server: this.cloudUrl, code: this.cfg.room.code, repoDir: this.repoDir,
        machineId: this.cfg.machineId, name: this.cfg.playerName, log: (l, k) => this.log(l, k),
      });
      // Live updates from the room: someone started/stopped hosting or saved.
      this._remote.on('state', (st) => {
        const online = (st.online || []).filter((o) => o.machineId !== this.cfg.machineId);
        if (JSON.stringify(online) !== JSON.stringify(this.state.roomOnline)) this.set({ roomOnline: online });
        if (this.mesh) this.mesh.setOnline(online.map((o) => o.machineId));
        const origin = this._lastOrigin;
        const changedPtr = st.pointer && st.pointer.commit !== origin;
        if (this.state.hosting) return;
        if (changedPtr) { clearTimeout(this._wsRefresh); this._wsRefresh = setTimeout(() => this.refresh({ silent: true }).catch(() => {}), 300); }
        else this.readRemote().catch(() => {});
      });
    }
    return this._remote;
  }
  get serverDir() { return path.join(this.repoDir, SERVER_DIR); }
  get pidFile() { return path.join(config.HOME, 'server.pid'); }

  get git() {
    gitbin.setPreferSystem(!this.roomMode && !!this.cfg.repoUrl);
    const name = this.cfg.playerName || 'player';
    return new Git({
      cwd: this.repoDir,
      token: this.cfg.token,
      name,
      email: `${name.replace(/[^\w.-]/g, '')}@gitforminecraft.local`,
      onLog: (l) => this.log(l, 'git'),
    });
  }

  file(rel) { return path.join(this.repoDir, rel); }
  readJson(rel) { try { return JSON.parse(fs.readFileSync(this.file(rel), 'utf8')); } catch { return null; } }
  writeJson(rel, obj) {
    fs.mkdirSync(path.dirname(this.file(rel)), { recursive: true });
    fs.writeFileSync(this.file(rel), `${JSON.stringify(obj, null, 2)}\n`);
  }

  worldCfg() { return { ...WORLD_DEFAULTS, ...(this.readJson(WORLD_CFG) || {}) }; }
  localProps() { try { return parseProps(fs.readFileSync(this.file(PROPS_FILE), 'utf8')); } catch { return {}; } }
  serverPort() { return Number(this.localProps()['server-port']) || 25565; }

  joinAddress() {
    if (this.cfg.addressOverride) return this.cfg.addressOverride;
    if (!this.repoDir) return null;
    const port = this.serverPort();
    return port === 25565 ? lanAddress() : `${lanAddress()}:${port}`;
  }

  autosaveMs() { return this.worldCfg().autosaveMinutes * MINUTE; }
  githubMs() { return (this.worldCfg().githubMinutes || 10) * MINUTE; }

  isMine(lock) { return !!lock && lock.machineId === this.cfg.machineId; }
  isFresh(lock) { return !!lock && Date.now() - lock.heartbeat < (lock.staleAfterMs || 10 * MINUTE); }
  // Alive = recent heartbeat on GitHub, or we can see the host over Wi-Fi right now.
  isAlive(lock) {
    if (this.isFresh(lock)) return true;
    const ls = this.state.lanSync;
    return !!lock && !!ls && ls.ok && ls.session === lock.session && Date.now() - ls.t < 45000;
  }

  // ---------------- progress (drives the loading screen) ----------------

  beginProgress(op, title, steps) {
    this.progress = {
      id: crypto.randomUUID(),
      op,
      title,
      steps: steps.filter(Boolean).map(([id, label]) => ({ id, label, status: 'pending', note: '' })),
      active: null,
      pct: null,
      detail: '',
      eta: null,
      error: null,
      startedAt: Date.now(),
    };
    this.emitProgress();
  }

  step(id, detail = '') {
    const p = this.progress;
    if (!p) return;
    for (const s of p.steps) if (s.status === 'active') s.status = 'done';
    const s = p.steps.find((x) => x.id === id);
    if (s) s.status = 'active';
    Object.assign(p, { active: id, pct: null, detail, eta: null, stepStart: Date.now() });
    this.emitProgress();
  }

  stepDone(id, note = '') {
    const p = this.progress;
    const s = p && p.steps.find((x) => x.id === id);
    if (!s) return;
    s.status = 'done';
    s.note = note;
    this.emitProgress();
  }

  // pr: { phase, pct, bytes, total, speed } from git or HTTP downloads, or { pct, detail }.
  stepProgress(pr) {
    const p = this.progress;
    if (!p) return;
    if (pr.pct != null) p.pct = Math.max(0, Math.min(100, pr.pct));
    const mb = (b) => (b >= 1073741824 ? `${(b / 1073741824).toFixed(2)} GB` : `${(b / 1048576).toFixed(1)} MB`);
    const bits = [];
    if (pr.phase) bits.push(pr.phase);
    if (pr.bytes) bits.push(pr.total ? `${mb(pr.bytes)} of ${mb(pr.total)}` : mb(pr.bytes));
    if (pr.speed) bits.push(`${mb(pr.speed)}/s`);
    if (pr.detail) bits.push(pr.detail);
    p.detail = bits.join(' · ');
    let eta = null;
    if (pr.total && pr.speed && pr.bytes) eta = (pr.total - pr.bytes) / pr.speed;
    else if (pr.pct > 3 && pr.pct < 100 && p.stepStart) eta = ((Date.now() - p.stepStart) / 1000) * ((100 - pr.pct) / pr.pct);
    p.eta = eta;
    const now = Date.now();
    if (!this._progT || now - this._progT > 200 || pr.pct === 100) { this._progT = now; this.emitProgress(); }
  }

  failProgress(message) {
    if (!this.progress) return;
    for (const s of this.progress.steps) if (s.status === 'active') s.status = 'failed';
    this.progress.error = message;
    this.emitProgress();
  }

  endProgress() {
    if (!this.progress) return;
    for (const s of this.progress.steps) if (s.status !== 'skipped') s.status = 'done';
    this.progress.done = true;
    this.emitProgress();
    this.progress = null;
  }

  emitProgress() { this.set({ progress: this.progress ? JSON.parse(JSON.stringify(this.progress)) : null }); }

  // ---------------- git helpers ----------------

  async ref(name) {
    const r = await this.git.run(['rev-parse', '--verify', '-q', `${name}^{commit}`], { allowFail: true, quiet: true });
    return r.ok ? r.stdout.trim() : null;
  }
  setRef(name, sha) { return this.git.run(['update-ref', '--no-deref', name, sha], { quiet: true }); }
  delRef(name) { return this.git.run(['update-ref', '-d', name], { allowFail: true, quiet: true }); }
  treeOf(rev) { return this.git.out(['rev-parse', `${rev}^{tree}`]); }
  async showFile(rev, rel) {
    const r = await this.git.run(['show', `${rev}:${rel}`], { allowFail: true, quiet: true });
    return r.ok ? r.stdout : null;
  }
  async metaOf(rev) { try { return JSON.parse(await this.showFile(rev, META)); } catch { return null; } }
  originRef() { return `refs/remotes/origin/${this.state.branch}`; }
  remoteHas(rel) { return this.showFile(this.originRef(), rel); }

  // Stage everything and return the tree id of the working directory.
  async workTree() {
    await this.git.run(['add', '-A'], { quiet: true });
    return this.git.out(['write-tree']);
  }

  // Tree = `rev`'s tree with some files replaced by their current working copy.
  async treeWithFiles(rev, rels) {
    const env = { GIT_INDEX_FILE: path.join(this.repoDir, '.git', 'gfm-index') };
    const g = this.git;
    await g.run(['read-tree', rev], { quiet: true, env });
    for (const rel of rels) {
      if (fs.existsSync(this.file(rel))) {
        const blob = await g.out(['hash-object', '-w', '--', rel]);
        await g.run(['update-index', '--add', '--cacheinfo', `100644,${blob},${rel}`], { quiet: true, env });
      } else {
        await g.run(['update-index', '--force-remove', '--', rel], { quiet: true, env, allowFail: true });
      }
    }
    return g.out(['write-tree'], { env });
  }

  // Replace GitHub's main with a single parentless commit of `tree`.
  // Only succeeds if main is still what we last saw (no one else wrote).
  async pushSnapshot(tree, msg, { progress = false } = {}) {
    const g = this.git;
    const b = this.state.branch;
    const commit = await g.out(['commit-tree', tree, '-m', msg]);
    const lease = (await this.ref(REF.lease)) || '';
    if (this.roomMode) {
      let lock = null;
      try { lock = JSON.parse(await this.showFile(commit, LOCK)); } catch {}
      const res = await this.remote.push(commit, lease, { lock, originRef: this.originRef(), onProgress: progress ? (pr) => this.stepProgress(pr) : null });
      if (res === 'ok') {
        await this.setRef(REF.base, commit);
        await this.setRef(REF.lease, commit);
        await this.setRef(`refs/heads/${b}`, commit);
        this._lastOrigin = commit;
      }
      return res;
    }
    const r = await g.run(['push', '--no-verify', ...(progress ? ['--progress'] : []), `--force-with-lease=refs/heads/${b}:${lease}`, 'origin', `${commit}:refs/heads/${b}`],
      { allowFail: true, quiet: true, onProgress: progress ? (pr) => this.stepProgress(pr) : null });
    if (r.ok) {
      await this.setRef(REF.base, commit);
      await this.setRef(REF.lease, commit);
      await this.setRef(this.originRef(), commit);
      await this.setRef(`refs/heads/${b}`, commit);
      return 'ok';
    }
    if (/stale info|rejected|non-fast-forward|fetch first/i.test(r.stderr)) return 'rejected';
    const msgErr = explainGitError({ stderr: r.stderr, message: r.stderr.trim().split('\n').pop() }, this.cfg.repoUrl);
    this.log(`Upload to GitHub failed (will retry): ${msgErr}`, 'warn');
    return 'failed';
  }

  // ---------------- settings ----------------

  async updateSettings(patch) {
    const allowed = ['repoUrl', 'token', 'playerName', 'addressOverride', 'eulaAccepted', 'room', 'cloudUrl'];
    if (this.state.hosting && (('repoUrl' in patch && patch.repoUrl !== this.cfg.repoUrl) || 'room' in patch)) {
      throw new Error('Stop hosting before switching worlds');
    }
    for (const k of allowed) if (k in patch) this.cfg[k] = typeof patch[k] === 'string' ? patch[k].trim() : patch[k];
    config.save(this.cfg);
    this.set({});
    if ('repoUrl' in patch || 'token' in patch || 'room' in patch || 'cloudUrl' in patch) {
      this.set({ repoReady: false, initialized: false, remoteLock: null, lanSync: null, world: null, backups: [] });
      await this.refresh();
    }
  }

  // ---------------- repo state ----------------

  async ensureClone() {
    if (!this.configured) throw new Error('Create or join a room first');
    const g = this.git;
    if (this.roomMode && !fs.existsSync(path.join(this.repoDir, '.git'))) {
      if (!this.cloudUrl) throw new Error('No room server is set up in this build of the app.');
      fs.mkdirSync(this.repoDir, { recursive: true });
      await g.run(['init', '-q'], { quiet: true });
      await g.run(['symbolic-ref', 'HEAD', 'refs/heads/main'], { quiet: true });
    }
    if (this.roomMode) { this.remote.connect(); await this.ensureMesh(); }
    if (!this.roomMode && !fs.existsSync(path.join(this.repoDir, '.git'))) {
      fs.mkdirSync(path.dirname(this.repoDir), { recursive: true });
      this.log(`Downloading the world from GitHub (first time only)…`);
      const own = !this.progress; // inside "Start" the clone is part of the first step
      if (own) {
        this.beginProgress('clone', 'Downloading your world', [['clone', 'Downloading the world from GitHub']]);
        this.step('clone', 'Connecting to GitHub…');
      }
      try {
        await g.run(['clone', '--progress', '--no-tags', this.cfg.repoUrl, this.repoDir], { cwd: path.dirname(this.repoDir), onProgress: (pr) => this.stepProgress(pr) });
        if (own) this.endProgress();
      } catch (e) {
        fs.rmSync(this.repoDir, { recursive: true, force: true });
        const msg = explainGitError(e, this.cfg.repoUrl);
        if (own) this.failProgress(msg);
        throw new Error(msg);
      }
    }
    if (!this.state.repoReady) {
      // No reflogs (they'd keep every old snapshot alive) and no surprise gc during play.
      for (const [k, v] of [['core.logAllRefUpdates', 'false'], ['gc.auto', '0'], ['fetch.prune', 'true'], ['core.autocrlf', 'false']]) {
        await g.run(['config', k, v], { quiet: true });
      }
      await g.run(['reflog', 'expire', '--expire=now', '--all'], { quiet: true, allowFail: true });
    }
    let branch = 'main';
    if (!this.roomMode) {
      const sym = await g.out(['ls-remote', '--symref', 'origin', 'HEAD'], { allowFail: true });
      const m = sym.match(/ref: refs\/heads\/(\S+)\s+HEAD/);
      if (m) branch = m[1];
    }
    if (!(await g.ok(['rev-parse', '--verify', 'HEAD']))) {
      await g.run(['symbolic-ref', 'HEAD', `refs/heads/${branch}`], { quiet: true });
    }
    this.set({ repoReady: true, branch });
    // Older clones / fresh clones: initialize base + lease.
    if (!(await this.ref(REF.base))) {
      // Only what is actually checked out counts as our base (an empty clone has none).
      const start = await this.ref('HEAD');
      if (start) await this.setRef(REF.base, start);
    }
    if (!(await this.ref(REF.lease))) {
      const o = await this.ref(this.originRef());
      if (o && o === (await this.ref(REF.base))) await this.setRef(REF.lease, o);
    }
  }

  async fetch({ progress = false } = {}) {
    if (this.roomMode) {
      const firstTime = !(await this.ref(this.originRef()));
      const own = firstTime && !this.progress && progress !== false;
      try {
        const st = await this.remote.fetch({ originRef: this.originRef(), onProgress: progress || own ? (pr) => this.stepProgress(pr) : null });
        this._lastOrigin = st.pointer ? st.pointer.commit : null;
      } catch (e) {
        throw new Error(e.message);
      }
      return;
    }
    try {
      await this.git.run(['fetch', '--no-tags', '--prune', ...(progress ? ['--progress'] : []), 'origin'],
        { quiet: true, onProgress: progress ? (pr) => this.stepProgress(pr) : null });
    }
    catch (e) { throw new Error(explainGitError(e, this.cfg.repoUrl)); }
  }

  async readRemote() {
    const hasBranch = !!(await this.ref(this.originRef()));
    let lock = null;
    let world = null;
    if (hasBranch) {
      if (!this.roomMode) { try { lock = JSON.parse(await this.remoteHas(LOCK)); } catch {} }
      try { world = { ...WORLD_DEFAULTS, ...JSON.parse(await this.remoteHas(WORLD_CFG)) }; } catch {}
    }
    if (this.roomMode && this.remote) lock = this.remote.lock;
    if (this.roomMode && this.remote && this.remote.last) {
      this.set({ room: { name: this.remote.last.name, code: this.remote.last.code, bytes: this.remote.last.bytes, maxBytes: this.remote.last.maxBytes, version: this.remote.last.pointer && this.remote.last.pointer.version } });
    }
    this.set({
      remoteLock: lock,
      initialized: !!world,
      world,
      lastCheck: Date.now(),
      localPortBusy: this.state.hosting || this.state.tunnel ? false : await portInUse(this.serverPort()),
    });
    this.updateTunnel().catch(() => {});
    return { lock, world };
  }

  refresh({ silent = false } = {}) {
    if (!this.configured) return Promise.resolve();
    return this.enqueue(silent ? '_checking' : 'checking', async () => {
      await this.ensureClone();
      if (!this.state.hosting) await this.fetch();
      await this.readRemote();
      await this.listBackups();
      this.updateRepoSize();
    });
  }

  updateRepoSize() {
    let bytes = 0;
    const walk = (d) => {
      let es = [];
      try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of es) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p); else try { bytes += fs.statSync(p).size; } catch {}
      }
    };
    walk(path.join(this.repoDir, '.git', 'objects'));
    this.set({ repoSizeMB: Math.round(bytes / 1048576) });
  }

  // Is our Wi-Fi copy a newer autosave of the same session than GitHub's?
  async lanNewerThan(rev) {
    const lan = await this.ref(REF.lan);
    if (!lan) return null;
    const [a, l] = await Promise.all([this.metaOf(rev), this.metaOf(lan)]);
    if (a && l && l.session === a.session && l.seq > a.seq) return { sha: lan, meta: l, githubSeq: a.seq };
    return null;
  }

  // Put lock/snapshot metadata back to the base version so they never cause merge conflicts.
  async resetMeta(base) {
    for (const rel of [LOCK, META]) {
      const content = await this.showFile(base, rel);
      if (content === null) fs.rmSync(this.file(rel), { force: true });
      else { fs.mkdirSync(path.dirname(this.file(rel)), { recursive: true }); fs.writeFileSync(this.file(rel), content); }
    }
  }

  // Bring the working directory up to the newest world (GitHub or Wi-Fi copy)
  // without ever losing local edits: they're merged on top, or saved to a
  // backup branch on GitHub if they conflict (e.g. a crashed host's world).
  async syncLocalToRemote({ useLan = true } = {}) {
    const g = this.git;
    const R = await this.ref(this.originRef());
    if (!R) return;
    const base = (await this.ref(REF.base)) || (await this.ref('HEAD'));
    let target = R;
    if (useLan) {
      const newer = await this.lanNewerThan(R);
      if (newer) {
        target = newer.sha;
        this.log(`Using ${newer.meta.host}'s newer autosave #${newer.meta.seq} from a friend's copy (${this.cloudName} only had #${newer.githubSeq}).`);
      }
    }
    if (base) await this.resetMeta(base);
    const local = await this.workTree();
    const baseTree = base ? await this.treeOf(base) : null;
    const targetTree = await this.treeOf(target);

    if (!base || local === baseTree) {
      if (local !== targetTree) await g.run(['reset', '-q', '--hard', target]);
      else await this.setRef(`refs/heads/${this.state.branch}`, target);
    } else if (baseTree === targetTree) {
      await this.setRef(`refs/heads/${this.state.branch}`, target); // keep local edits staged
    } else {
      this.log('You have local changes that aren\'t uploaded yet — merging them into the latest world…', 'warn');
      const mine = await g.out(['commit-tree', local, '-p', base, '-m', `Local changes from ${this.cfg.playerName}`]);
      await g.run(['reset', '-q', '--hard', target]);
      const cp = await g.run(['cherry-pick', '--no-commit', mine], { allowFail: true, quiet: true });
      if (!cp.ok) {
        await g.run(['cherry-pick', '--abort'], { allowFail: true, quiet: true });
        await g.run(['reset', '-q', '--hard', target]);
        const name = `backup/${this.cfg.playerName.replace(/[^\w.-]/g, '_')}-${new Date().toISOString().replace(/[:.]/g, '-')}`;
        await g.run(['branch', name, mine], { quiet: true });
        const pushed = this.roomMode ? { ok: false } : await g.run(['push', 'origin', `${name}:refs/heads/${name}`], { allowFail: true, quiet: true });
        this.log(`Your un-uploaded local changes conflicted with the newer world, so they were saved to branch "${name}"${pushed.ok ? ' on GitHub' : ' (on this computer)'} instead.`, 'warn');
      }
    }
    await this.setRef(REF.base, target);
    await this.setRef(REF.lease, R);
  }

  ensureRepoFiles() {
    fs.writeFileSync(this.file('.gitignore'), GITIGNORE);
    fs.writeFileSync(this.file('.gitattributes'), '* -text\n');
    fs.mkdirSync(path.join(this.serverDir, 'mods'), { recursive: true });
    const keep = path.join(this.serverDir, 'mods', '.gitkeep');
    if (!fs.existsSync(keep)) fs.writeFileSync(keep, '');
  }

  writeLock() {
    const s = this.sess;
    this.writeJson(LOCK, {
      hostName: this.cfg.playerName,
      machineId: this.cfg.machineId,
      session: s.id,
      address: this.joinAddress(),
      lan: this.share ? { ip: lanAddress(), port: this.share.port, key: s.key } : null,
      mcPort: this.serverPort(),
      startedAt: s.startedAt,
      heartbeat: Date.now(),
      staleAfterMs: this.autosaveMs() * 3 + MINUTE,
      players: [...this.mc.players],
      platform: process.platform,
    });
  }

  writeMeta() {
    const s = this.sess;
    this.writeJson(META, { session: s.id, seq: s.seq, host: this.cfg.playerName, time: Date.now() });
  }

  // Ensure nobody (alive) holds the lock; returns the remote lock.
  async assertNoOtherHost(action) {
    await this.fetch({ progress: !!this.progress });
    const { lock, world } = await this.readRemote();
    if (lock && !this.isMine(lock)) {
      let alive = this.isFresh(lock);
      if (!alive && lock.lan) { try { await getLive(lock.lan, 2500); alive = true; } catch {} }
      if (alive) {
        const hint = typeof action === 'function' ? action(lock) : action;
        throw new Error(`${lock.hostName} is hosting right now${hint ? ` — ${hint}` : ''}`);
      }
    }
    return { lock, world };
  }

  // ---------------- actions ----------------

  async initWorld({ mcVersion, memoryMB, autosaveMinutes, importPath, properties = {} }) {
    return this.enqueue('initializing', async () => {
      this.beginProgress('initializing', 'Creating your world', [
        ['check', 'Checking the repository'],
        importPath ? ['import', 'Importing your world'] : null,
        ['upload', `Uploading to ${this.cloudName}`],
      ]);
      this.step('check');
      await this.ensureClone();
      await this.fetch();
      const { world } = await this.readRemote();
      if (world) throw new Error('This repository already contains a world');
      await this.syncLocalToRemote({ useLan: false });
      const { loader } = await runtime.listVersions();
      this.ensureRepoFiles();
      this.writeJson(WORLD_CFG, {
        mcVersion,
        loaderVersion: loader,
        memoryMB: Number(memoryMB) || 4096,
        autosaveMinutes: Math.max(1, Number(autosaveMinutes) || 2),
        githubMinutes: 10,
      });
      const props = { ...DEFAULT_PROPS, ...properties };
      fs.writeFileSync(this.file(PROPS_FILE), writeProps('', props));
      if (importPath) {
        if (!fs.existsSync(path.join(importPath, 'level.dat'))) throw new Error('That folder has no level.dat — pick a Minecraft world folder');
        this.step('import', 'Copying files…');
        this.log(`Importing world from ${importPath}…`);
        fs.cpSync(importPath, path.join(this.serverDir, props['level-name'] || 'world'), {
          recursive: true,
          filter: (src) => path.basename(src) !== 'session.lock',
        });
      }
      const readme = this.file('README.md');
      if (!fs.existsSync(readme) || fs.statSync(readme).size < 200) {
        fs.writeFileSync(readme, `# ${props.motd}\n\nShared Minecraft ${mcVersion} (Fabric) world, synced by GitForMinecraft.\n\n- \`server/\` — world, configs, \`mods/\`\n- \`mcsync.json\` — shared settings\n- \`.mcsync/lock.json\` — who is hosting right now\n\nThis branch is replaced on every save (no history), so don't commit here by hand.\n`);
      }
      this.step('upload', 'Packing…');
      const r = await this.pushSnapshot(await this.workTree(), `Create world (Minecraft ${mcVersion}, Fabric ${loader})`, { progress: true });
      if (r !== 'ok') throw new Error(this.roomMode ? 'Could not upload to the cloud. Check your internet and try again.' : 'Could not upload to GitHub. Check repo URL and access (SSH key / token).');
      await this.readRemote();
      this.log(`World created and uploaded to ${this.cloudName} ✔`);
    });
  }

  async startHosting() {
    return this.enqueue('starting', async () => {
      if (this.state.hosting) return;
      if (!this.cfg.eulaAccepted) throw new Error('Accept the Minecraft EULA first');
      this.beginProgress('starting', 'Lighting up the server', [
        ['check', 'Checking who\'s hosting'],
        ['world', 'Getting the latest world'],
        ['java', 'Java runtime'],
        ['server', 'Minecraft server files'],
        ['claim', `Claiming the server on ${this.cloudName}`],
        ['boot', 'Booting Minecraft'],
      ]);
      this.step('check', `Asking ${this.cloudName}…`);
      await this.ensureClone();
      const { lock, world } = await this.assertNoOtherHost((l) => `join them at ${l.address}`);
      if (!world) throw new Error('This repository has no world yet — create one first');
      if (lock && !this.isMine(lock)) {
        this.log(`${lock.hostName}'s session stopped responding (last heartbeat ${new Date(lock.heartbeat).toLocaleTimeString()}). Taking over from the newest copy.`, 'warn');
      }

      await stopOrphan(this.pidFile, (l) => this.log(l, 'warn'));
      this.step('world', 'Asking friends for the newest copy…');
      await this.collectNewestFromPeers().catch(() => {});
      this.step('world', 'Merging the newest copy…');
      this.log('Getting the latest world…');
      await this.syncLocalToRemote();
      this.ensureRepoFiles();

      const port = this.serverPort();
      if (this.mesh) this.mesh.closeForward('mc');
      if (this.tunnelAnnouncer) this.tunnelAnnouncer.stop();
      if (this.state.tunnel) this.set({ tunnel: null });
      if (await portInUse(port)) throw new Error(`Port ${port} is already in use on this computer — is another Minecraft server running?`);
      const launch = await this.prepareLaunch();

      this.step('claim', 'Uploading the lock…');
      this.sess = { id: crypto.randomUUID(), key: crypto.randomBytes(16).toString('hex'), seq: 0, startedAt: Date.now(), peers: new Map(), lastFull: 0 };
      await this.startShare();
      this.writeMeta();
      this.writeLock();
      const tree = await this.workTree();
      await this.setRef(REF.live, await this.git.out(['commit-tree', tree, '-m', 'live #0']));
      const r = await this.pushSnapshot(tree, `🔒 ${this.cfg.playerName} started hosting`, { progress: true });
      if (r !== 'ok') {
        this.stopShare();
        this.sess = null;
        await this.fetch().catch(() => {});
        const { lock: l2 } = await this.readRemote();
        throw new Error(r === 'rejected' && l2 && !this.isMine(l2)
          ? `${l2.hostName} started hosting a moment before you — join them instead`
          : `Could not upload the lock to ${this.cloudName} (network/auth). Not starting, so nobody ends up with a split world.`);
      }
      this.sess.lastFull = Date.now();
      await this.delRef(REF.lan);
      this.set({ hosting: true, lastSync: Date.now(), githubLastFull: Date.now(), lanSync: null });
      this.allowTunnels();
      await this.updateTunnel();
      await this.launch(launch);
    });
  }

  async startShare() {
    this.stopShare();
    try {
      this.share = new LanShare({
        repoDir: this.repoDir,
        key: this.sess.key,
        getLive: () => ({ session: this.sess && this.sess.id, seq: this.sess && this.sess.seq, sha: this.liveSha, host: this.cfg.playerName }),
        onAck: (a) => {
          if (!this.sess || !a || !a.machineId) return;
          this.sess.peers.set(a.machineId, { name: String(a.name || '?').slice(0, 32), seq: Number(a.seq) || 0, t: Date.now() });
          this.publishShareState();
        },
      });
      await this.share.start();
      this.log(`Wi-Fi sync ready on port ${this.share.port}`);
      this.allowTunnels();
    } catch (e) {
      this.share = null;
      this.log(`Wi-Fi sync unavailable (${e.message}); friends will use ${this.cloudName}.`, 'warn');
    }
    this.publishShareState();
  }

  stopShare() {
    if (this.share) this.share.stop();
    this.share = null;
    this.set({ share: null });
    this.allowTunnels();
  }

  // ---------------- mesh (room members anywhere) ----------------

  async ensureMesh() {
    if (!this.roomMode) return;
    const key = this.cfg.room.code;
    if (this.mesh && this._meshKey === key) return;
    if (this.mesh) await this.mesh.stop().catch(() => {});
    this._meshKey = key;
    this.mesh = new Mesh({
      code: key, machineId: this.cfg.machineId, name: this.cfg.playerName,
      relayUrl: this.remote.relayUrl(), log: (l, k) => this.log(l, k),
    });
    this.mesh.on2('newest', () => this.newestCopyInfo());
    this.mesh.on('peers', () => { this.set({ meshPeers: this.mesh.list() }); this.updateTunnel().catch(() => {}); });
    // Every app shares its own snapshots (read-only, only through the mesh) so a
    // friend taking over can grab the newest copy from whoever has it.
    this.peerShare = new LanShare({ repoDir: this.repoDir, key: crypto.randomBytes(16).toString('hex'), host: '127.0.0.1', port: 0, refs: [REF.live, REF.lan] });
    await this.peerShare.start().catch(() => { this.peerShare = null; });
    this.allowTunnels();
    await this.mesh.start();
  }

  allowTunnels() {
    if (!this.mesh) return;
    const ports = new Set();
    if (this.peerShare) ports.add(this.peerShare.port);
    if (this.state.hosting || this.sess) {
      ports.add(this.serverPort());
      if (this.share) ports.add(this.share.port);
    }
    this.mesh.allowed = ports;
  }

  async newestCopyInfo() {
    let best = null;
    for (const ref of [REF.live, REF.lan]) {
      const sha = await this.ref(ref);
      const meta = sha && (await this.metaOf(sha));
      if (meta && (!best || (meta.session === best.session && meta.seq > best.seq))) best = { ...meta, ref };
    }
    if (!best || !this.peerShare) return null;
    return { session: best.session, seq: best.seq, host: best.host, ref: best.ref, sharePort: this.peerShare.port, key: this.peerShare.key };
  }

  // Before hosting: ask every online friend whether they hold a newer copy of the
  // current session than GitHub/the cloud (e.g. the host crashed mid-game), and fetch it.
  async collectNewestFromPeers() {
    if (!this.mesh || !this.mesh.peers.size) return;
    const R = await this.ref(this.originRef());
    const rMeta = R && (await this.metaOf(R));
    if (!rMeta) return;
    const mine = await this.ref(REF.lan);
    const myMeta = mine && (await this.metaOf(mine));
    let bestSeq = myMeta && myMeta.session === rMeta.session ? Math.max(myMeta.seq, rMeta.seq) : rMeta.seq;
    let best = null;
    const peers = [...this.mesh.peers.values()];
    const replies = await Promise.all(peers.map((p) => p.request({ type: 'newest' }, 5000).then((r) => ({ p, r }))));
    for (const { p, r } of replies) {
      if (r && r.session === rMeta.session && r.seq > bestSeq) { bestSeq = r.seq; best = { p, r }; }
    }
    if (!best) return;
    this.step('world', `Getting the newest copy from ${best.p.info.name}…`);
    const fwd = await this.mesh.forward(best.p.info.machineId, best.r.sharePort, { key: 'newest' });
    try {
      await this.git.run(['fetch', '--no-tags', '--no-write-fetch-head', `http://127.0.0.1:${fwd.port}/${best.r.key}`, `+${best.r.ref}:${REF.lan}`], { quiet: true });
      this.log(`Got the newest world from ${best.p.info.name}'s copy (autosave #${best.r.seq}).`);
    } catch (e) {
      this.log(`Couldn't copy the newest world from ${best.p.info.name}: ${e.message}`, 'warn');
    } finally {
      fwd.close();
    }
  }

  // Friend side: make the host's game reachable on this computer and announce it
  // in Minecraft's LAN list — unless we can already reach the host on the same Wi-Fi.
  async updateTunnel() {
    const lock = this.state.remoteLock;
    const peer = this.mesh && lock && !this.isMine(lock) && !this.state.hosting && this.isAlive(lock) ? this.mesh.peers.get(lock.machineId) : null;
    const sameWifi = this.state.lanSync && this.state.lanSync.ok && this.state.lanSync.via === 'wifi';
    if (!peer || sameWifi || !lock.mcPort) {
      if (this.state.tunnel) {
        this.mesh && this.mesh.closeForward('mc');
        if (this.tunnelAnnouncer) this.tunnelAnnouncer.stop();
        this.set({ tunnel: null });
      }
      return;
    }
    const existing = this.mesh.forwards.get('mc');
    const reuse = existing && existing.machineId === lock.machineId && existing.remotePort === lock.mcPort;
    const preferPort = reuse ? existing.port : (await portInUse(25565)) ? 0 : 25565;
    const fwd = await this.mesh.forward(lock.machineId, lock.mcPort, { host: '0.0.0.0', preferPort, key: 'mc' });
    if (!this.tunnelAnnouncer) this.tunnelAnnouncer = new LanAnnouncer();
    const t = this.state.tunnel;
    if (!t || t.port !== fwd.port || t.host !== lock.hostName || t.via !== peer.t.kind) {
      const world = (this.cfg.room && this.cfg.room.name) || 'Minecraft';
      this.tunnelAnnouncer.start(`${world} — hosted by ${lock.hostName}`, fwd.port);
      this.set({ tunnel: { port: fwd.port, via: peer.t.kind, host: lock.hostName } });
      this.log(`${lock.hostName}'s server is reachable on this computer at localhost${fwd.port === 25565 ? '' : `:${fwd.port}`} (${peer.t.kind === 'direct' ? 'direct connection' : 'via relay'}).`);
    }
  }

  publishShareState() {
    if (!this.sess) return;
    const peers = [...this.sess.peers.values()].filter((p) => Date.now() - p.t < 10 * MINUTE);
    this.set({ share: { port: this.share && this.share.port, seq: this.sess.seq, peers } });
  }

  async prepareLaunch() {
    const w = this.worldCfg();
    this.step('java', 'Checking…');
    const javaMajor = await runtime.requiredJava(w.mcVersion);
    const java = await runtime.ensureJava(javaMajor, (l) => this.log(l), (pr) => this.stepProgress({ ...pr, phase: pr.phase === 'Downloading' ? `Downloading Java ${javaMajor}` : pr.phase }));
    this.stepDone('java', `Java ${javaMajor}`);
    this.step('server', 'Checking…');
    const jar = await runtime.ensureServerFiles(w.mcVersion, w.loaderVersion, this.serverDir, (pr) => this.stepProgress({ ...pr, phase: pr.phase === 'Downloading' ? `Downloading Minecraft ${w.mcVersion}` : pr.phase }));
    this.stepDone('server', `Minecraft ${w.mcVersion} · Fabric ${w.loaderVersion}`);
    return { java, jar, w };
  }

  async launch({ java, jar, w }) {
    fs.writeFileSync(path.join(this.serverDir, 'eula.txt'), 'eula=true\n');
    this.log(`Starting Minecraft ${w.mcVersion} (Fabric ${w.loaderVersion}) with ${w.memoryMB} MB RAM…`);
    this.step('boot', 'Starting Java…');
    const stages = [
      [/Loading Minecraft .* with Fabric/, 8, 'Loading Fabric'],
      [/Loading (\d+) mods/, 14, (m) => `Loading ${m[1]} mods`],
      [/Starting minecraft server version/, 35, 'Starting the server'],
      [/Preparing level/, 55, 'Loading the world'],
      [/Preparing spawn area: (\d+)%/, null, (m) => `Generating spawn · ${m[1]}%`],
      [/Done \(/, 100, 'Ready'],
    ];
    const onLine = (line) => {
      for (const [re, pct, label] of stages) {
        const m = line.match(re);
        if (!m) continue;
        const p = pct == null ? 55 + Number(m[1]) * 0.44 : pct;
        this.stepProgress({ pct: p, detail: typeof label === 'function' ? label(m) : label });
      }
    };
    this.mc.on('line', onLine);
    this.mc.start({ java, jar, cwd: this.serverDir, memoryMB: w.memoryMB, pidFile: this.pidFile });
    try {
      await this.mc.waitReady(10 * 60000); // on failure the exit handler releases the lock
    } finally {
      this.mc.off('line', onLine);
    }
    const motd = this.localProps().motd || 'Minecraft server';
    this.announcer.start(`${motd} — hosted by ${this.cfg.playerName}`, this.serverPort());
    this.log(`Server is up! Friends join at ${this.joinAddress()} (it also appears under LAN worlds).`);
    this.scheduleAutosave();
  }

  restartServer() {
    return this.enqueue('restarting', async () => {
      if (!this.state.hosting) throw new Error('You are not hosting');
      this.beginProgress('restarting', 'Restarting the server', [
        ['java', 'Java runtime'], ['server', 'Minecraft server files'], ['save', 'Saving & stopping'], ['boot', 'Booting Minecraft'],
      ]);
      const launch = await this.prepareLaunch();
      this.step('save', 'Saving the world…');
      this.stopping = true;
      clearInterval(this.autosaveTimer);
      this.announcer.stop();
      try { if (this.mc.running) { this.log('Restarting server…'); await this.mc.stop(); } } finally { this.stopping = false; }
      await this.checkpoint('restart', { full: true });
      if (!this.state.hosting) return;
      await this.launch(launch);
    });
  }

  scheduleAutosave() {
    clearInterval(this.autosaveTimer);
    this.autosaveTimer = setInterval(() => {
      if (this.state.hosting && !this.state.op) this.syncNow('autosave', { full: false }).catch(() => {});
    }, this.autosaveMs());
  }

  // Flush the world, make a local snapshot (served over Wi-Fi), then update
  // GitHub: the full world if due, otherwise just the heartbeat.
  async checkpoint(reason, { full = true, final = false } = {}) {
    const s = this.sess;
    const running = this.mc.running && this.mc.ready;
    let tree;
    if (running) {
      this.mc.send('save-off');
      const saved = this.mc.waitFor(/Saved the game|Saved the world/i, 120000);
      this.mc.send('save-all flush');
      try { await saved; } catch { this.log('Save took too long; syncing anyway', 'warn'); }
    }
    try {
      s.seq += 1;
      this.writeMeta();
      if (final) fs.rmSync(this.file(LOCK), { force: true });
      else this.writeLock();
      tree = await this.workTree();
    } finally {
      if (running && this.mc.running) this.mc.send('save-on');
    }
    this.liveSha = await this.git.out(['commit-tree', tree, '-m', `live #${s.seq}`]);
    await this.setRef(REF.live, this.liveSha);
    this.set({ lastSync: Date.now() });
    this.publishShareState();

    const now = Date.now();
    const followers = [...s.peers.values()].filter((p) => p.seq >= s.seq - 1 && now - p.t < 3 * this.autosaveMs());
    const due = full || final || !followers.length || now - s.lastFull >= this.githubMs();
    let r;
    if (due) {
      const n = this.mc.players.size;
      r = await this.pushSnapshot(tree, final ? `🔓 ${this.cfg.playerName} stopped hosting` : `💾 ${reason} by ${this.cfg.playerName} (#${s.seq}, ${n} online)`, { progress: !!this.progress });
    } else {
      const base = await this.ref(REF.base);
      r = this.roomMode
        ? await this.remote.heartbeat(this.readJson(LOCK))
        : await this.pushSnapshot(await this.treeWithFiles(base, [LOCK]), `♥ ${this.cfg.playerName} is hosting (#${s.seq})`);
    }
    if (r === 'rejected') r = await this.handleRejectedPush(final);
    if (r === 'ok') {
      if (due) { s.lastFull = Date.now(); this.set({ githubLastFull: s.lastFull }); }
      this.log(due ? `Uploaded world to ${this.cloudName} (${reason})` : `Saved #${s.seq} — Wi-Fi copy on ${followers.map((p) => p.name).join(', ')}, only a heartbeat to ${this.cloudName}`);
    }
    return r;
  }

  async handleRejectedPush(final) {
    await this.fetch();
    const { lock } = await this.readRemote();
    if (lock && !this.isMine(lock) && this.isFresh(lock)) {
      this.log(`${lock.hostName} took over hosting (our heartbeat must have been delayed). Stopping this server to avoid two different worlds.`, 'error');
      this.stopping = true;
      clearInterval(this.autosaveTimer);
      this.announcer.stop();
      await this.mc.stop();
      this.stopping = false;
      this.stopShare();
      this.set({ hosting: false });
      this.sess = null;
      await this.syncLocalToRemote({ useLan: false }); // our world → backup branch
      return 'lost';
    }
    // Someone changed something else (e.g. settings). Merge and retry once.
    await this.syncLocalToRemote({ useLan: false });
    this.writeMeta();
    if (final) fs.rmSync(this.file(LOCK), { force: true }); else this.writeLock();
    return this.pushSnapshot(await this.workTree(), `💾 ${this.cfg.playerName} (merged)`);
  }

  syncNow(reason = 'manual sync', opts = { full: true }) {
    return this.enqueue(reason === 'autosave' ? '_autosave' : 'syncing', async () => {
      if (!this.state.hosting) throw new Error('Only the host can sync the world');
      await this.checkpoint(reason, opts);
    });
  }

  async stopHosting() {
    return this.enqueue('stopping', async () => {
      if (!this.state.hosting) return;
      this.beginProgress('stopping', 'Saving your world', [['save', 'Saving & stopping Minecraft'], ['upload', `Uploading the world to ${this.cloudName}`]]);
      this.step('save', 'Kicking everyone politely and saving…');
      this.stopping = true;
      clearInterval(this.autosaveTimer);
      this.announcer.stop();
      try {
        if (this.mc.running) { this.log('Stopping server…'); await this.mc.stop(); }
      } finally {
        this.stopping = false;
      }
      this.step('upload', 'Uploading…');
      const r = await this.checkpoint('stop', { final: true });
      if (r === 'lost') return;
      // Keep a local backup of the session's final world (cheap: shares git objects).
      await this.setRef(`${REF.backups}${new Date().toISOString().replace(/[:.]/g, '-')}`, this.liveSha);
      await this.pruneBackups();
      this.set({ hosting: false, players: [] });
      if (r === 'ok') {
        this.stopShare();
        this.log(`World uploaded to ${this.cloudName} and hosting released ✔`);
      } else {
        this.log(`Could not reach ${this.cloudName}. Your world is safe on this computer. Friends' apps can still copy it over Wi-Fi while this app stays open; it will also upload next time you press Start or "Push my changes".`, 'warn');
      }
      this.sess = r === 'ok' ? null : this.sess;
      await this.fetch().catch(() => {});
      await this.readRemote().catch(() => {});
    });
  }

  // Upload local edits (e.g. new mods/configs) while nobody is hosting.
  publishChanges() {
    return this.enqueue('publishing', async () => {
      if (this.state.hosting) return this.checkpoint('manual sync', { full: true });
      this.beginProgress('publishing', 'Uploading your changes', [['check', 'Getting the latest world'], ['upload', `Uploading to ${this.cloudName}`]]);
      this.step('check');
      await this.assertNoOtherHost('ask them to stop first, or add the files while you host');
      await this.syncLocalToRemote();
      const local = await this.workTree();
      if (local === (await this.treeOf(REF.lease))) { this.log('Nothing to upload'); return; }
      this.step('upload', 'Packing…');
      const r = await this.pushSnapshot(local, `📦 ${this.cfg.playerName} uploaded local changes`, { progress: true });
      if (r !== 'ok') throw new Error('Upload failed — try again');
      await this.readRemote();
      this.log('Local changes uploaded ✔');
    });
  }

  // ---------------- backups ----------------

  async listBackups() {
    const out = await this.git.out(['for-each-ref', '--format=%(refname)', REF.backups], { allowFail: true });
    const backups = out.split('\n').filter(Boolean).map((r) => {
      const id = r.slice(REF.backups.length);
      const iso = id.replace(/^(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/, '$1:$2:$3.$4Z');
      return { id, t: Date.parse(iso) || 0 };
    }).sort((a, b) => b.t - a.t);
    this.set({ backups });
    return backups;
  }

  async pruneBackups() {
    const list = await this.listBackups();
    for (const b of list.slice(KEEP_BACKUPS)) await this.delRef(REF.backups + b.id);
    await this.listBackups();
  }

  restoreBackup(id) {
    return this.enqueue('restoring', async () => {
      if (this.state.hosting) throw new Error('Stop hosting first');
      if (!/^[\w.-]+$/.test(id) || !(await this.ref(REF.backups + id))) throw new Error('Backup not found');
      this.beginProgress('restoring', 'Restoring a backup', [['check', 'Checking nobody is playing'], ['restore', 'Restoring files'], ['upload', `Uploading to ${this.cloudName}`]]);
      this.step('check');
      await this.assertNoOtherHost('restore when nobody is hosting');
      await this.syncLocalToRemote({ useLan: false });
      this.step('restore');
      await this.git.run(['read-tree', '-u', '--reset', REF.backups + id], { quiet: true });
      fs.rmSync(this.file(LOCK), { force: true });
      this.writeJson(META, { session: `restore-${crypto.randomUUID()}`, seq: 0, host: this.cfg.playerName, time: Date.now() });
      this.step('upload', 'Packing…');
      const r = await this.pushSnapshot(await this.workTree(), `⏪ ${this.cfg.playerName} restored the backup from ${id}`, { progress: true });
      if (r !== 'ok') throw new Error('Upload failed — try again');
      await this.readRemote();
      this.log('Backup restored and uploaded ✔ Everyone gets it next time they start.');
    });
  }

  // ---------------- server settings ----------------

  async getServerConfig() {
    const fromLocal = this.state.hosting || !this.state.repoReady;
    const read = async (rel) => {
      if (fromLocal) { try { return fs.readFileSync(this.file(rel), 'utf8'); } catch { return null; } }
      return this.remoteHas(rel);
    };
    let world = null;
    try { world = { ...WORLD_DEFAULTS, ...JSON.parse(await read(WORLD_CFG)) }; } catch {}
    const lists = {};
    for (const [k, rel] of Object.entries(LISTS)) {
      try { lists[k] = JSON.parse(await read(rel)).map((e) => e.name); } catch { lists[k] = []; }
    }
    const lock = this.state.remoteLock;
    const lockedBy = lock && this.isAlive(lock) && !this.isMine(lock) ? lock.hostName : null;
    return { properties: parseProps(await read(PROPS_FILE)), world, lockedBy, hosting: this.state.hosting, ...lists };
  }

  // Edit while not hosting: sync, change, upload. Edit while hosting: change, then full checkpoint.
  async editAndUpload(opName, msg, mutate) {
    return this.enqueue(opName, async () => {
      if (!this.state.hosting) {
        await this.assertNoOtherHost('ask them to change it, or wait until they stop');
        await this.syncLocalToRemote();
      }
      const result = await mutate();
      if (this.state.hosting) {
        await this.checkpoint('settings changed', { full: true });
        return result;
      }
      const r = await this.pushSnapshot(await this.workTree(), msg);
      if (r !== 'ok') throw new Error(`Could not upload to ${this.cloudName} — try again`);
      await this.readRemote();
      return result;
    });
  }

  saveServerConfig({ properties = {}, world = {} }) {
    return this.editAndUpload('saving settings', `⚙ ${this.cfg.playerName} changed server settings`, async () => {
      const cur = this.worldCfg();
      const next = { ...cur };
      if (world.memoryMB) next.memoryMB = Math.max(1024, Number(world.memoryMB));
      if (world.autosaveMinutes) next.autosaveMinutes = Math.max(1, Number(world.autosaveMinutes));
      if (world.githubMinutes) next.githubMinutes = Math.max(1, Number(world.githubMinutes));
      if (world.mcVersion && world.mcVersion !== cur.mcVersion) {
        this.log(`Minecraft version ${cur.mcVersion} → ${world.mcVersion}. Make sure your mods support it; downgrading can corrupt the world.`, 'warn');
        next.mcVersion = world.mcVersion;
        next.loaderVersion = (await runtime.listVersions()).loader;
      }
      if (world.loaderVersion && world.loaderVersion !== cur.loaderVersion && !(world.mcVersion && world.mcVersion !== cur.mcVersion)) next.loaderVersion = world.loaderVersion;
      this.writeJson(WORLD_CFG, next);
      let text = '';
      try { text = fs.readFileSync(this.file(PROPS_FILE), 'utf8'); } catch {}
      fs.mkdirSync(this.serverDir, { recursive: true });
      fs.writeFileSync(this.file(PROPS_FILE), writeProps(text, properties));
      if (this.state.hosting) {
        if (next.autosaveMinutes !== cur.autosaveMinutes) this.scheduleAutosave();
        this.log('Settings saved. Press "Restart" to apply them.', 'warn');
        return { restartNeeded: true };
      }
      this.log('Server settings uploaded ✔ (used the next time anyone hosts)');
      return { restartNeeded: false };
    });
  }

  // op / deop / whitelist add/remove. Server commands while hosting, otherwise
  // edit the JSON files directly (UUID from Mojang) and upload.
  async playerAction({ action, name }) {
    name = String(name || '').trim();
    if (!/^\w{1,16}$/.test(name)) throw new Error('Enter a valid Minecraft username');
    const cmds = { op: `op ${name}`, deop: `deop ${name}`, 'whitelist-add': `whitelist add ${name}`, 'whitelist-remove': `whitelist remove ${name}`, kick: `kick ${name}`, ban: `ban ${name}`, pardon: `pardon ${name}` };
    if (!cmds[action]) throw new Error('Unknown action');
    if (this.state.hosting) {
      if (!this.mc.ready) throw new Error('Wait for the server to finish starting');
      this.command(cmds[action]);
      if (action.startsWith('whitelist')) this.mc.send('whitelist reload');
      return;
    }
    if (!['op', 'deop', 'whitelist-add', 'whitelist-remove'].includes(action)) throw new Error('Kick/ban only work while you are hosting');
    return this.editAndUpload('saving settings', `👤 ${this.cfg.playerName}: ${action} ${name}`, async () => {
      const rel = action.startsWith('whitelist') ? LISTS.whitelist : LISTS.ops;
      let list = [];
      try { list = JSON.parse(fs.readFileSync(this.file(rel), 'utf8')); } catch {}
      if (action === 'op' || action === 'whitelist-add') {
        if (list.some((e) => e.name.toLowerCase() === name.toLowerCase())) return;
        const r = await fetch(`https://api.mojang.com/users/profiles/minecraft/${encodeURIComponent(name)}`);
        if (r.status === 404 || r.status === 204) throw new Error(`No Minecraft account named "${name}"`);
        if (!r.ok) throw new Error(`Could not look up ${name} (Mojang API ${r.status})`);
        const { id, name: real } = await r.json();
        const uuid = id.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
        list.push(action === 'op' ? { uuid, name: real, level: 4, bypassesPlayerLimit: false } : { uuid, name: real });
      } else {
        list = list.filter((e) => e.name.toLowerCase() !== name.toLowerCase());
      }
      fs.mkdirSync(this.serverDir, { recursive: true });
      fs.writeFileSync(this.file(rel), `${JSON.stringify(list, null, 2)}\n`);
      this.log(`${action.replace('-', ' ')} ${name} ✔`);
    });
  }

  command(cmd) {
    if (!this.mc.running) throw new Error('Server is not running');
    this.log(`> ${cmd}`, 'cmd');
    this.mc.send(cmd);
  }

  // ---------------- background loops ----------------

  // Friend side: follow the host's autosaves over Wi-Fi.
  async lanTick() {
    const lock = this.state.remoteLock;
    if (this.state.hosting || !this.state.repoReady || !lock || this.isMine(lock) || !lock.lan) {
      if (this.state.lanSync) this.set({ lanSync: null });
      return;
    }
    let live;
    let lan = lock.lan;
    let via = 'wifi';
    try {
      if (process.env.GFM_NO_WIFI) throw new Error('test: pretend we are not on the same Wi-Fi');
      live = await getLive(lan, 2000);
    } catch {
      // Not on the same Wi-Fi: go through the room mesh instead.
      const peer = this.mesh && this.mesh.peers.get(lock.machineId);
      if (peer) {
        try {
          const fwd = await this.mesh.forward(lock.machineId, lock.lan.port, { key: 'share' });
          lan = { ...lock.lan, ip: '127.0.0.1', port: fwd.port };
          live = await getLive(lan, 6000);
          via = 'internet';
        } catch {}
      }
      if (!live) {
        this.set({ lanSync: { ok: false, host: lock.hostName, error: `Can't reach ${lock.hostName}'s computer right now — using ${this.cloudName} instead`, t: Date.now() } });
        this.updateTunnel().catch(() => {});
        return;
      }
    }
    const prev = this.state.lanSync || {};
    this.set({ lanSync: { ...prev, ok: true, via, host: lock.hostName, session: live.session, seq: live.seq, t: Date.now(), error: null } });
    this.updateTunnel().catch(() => {});
    const have = await this.ref(REF.lan);
    if (!live.sha || have === live.sha) {
      if (have === live.sha) ack(lan, { name: this.cfg.playerName, machineId: this.cfg.machineId, seq: live.seq });
      return;
    }
    await sleep(Math.random() * 4000); // spread friends out
    try {
      await this.enqueue('_wifi', () => this.git.run(['-c', 'http.lowSpeedLimit=1000', '-c', 'http.lowSpeedTime=20', 'fetch', '--no-tags', '--no-write-fetch-head', lanUrl(lan), `+refs/gfm/live:${REF.lan}`], { quiet: true, nice: true }));
      await ack(lan, { name: this.cfg.playerName, machineId: this.cfg.machineId, seq: live.seq });
      this.set({ lanSync: { ...this.state.lanSync, have: live.seq, haveT: Date.now() } });
    } catch {
      // host busy serving someone else, retry next tick
    }
  }

  // Housekeeping when nobody is playing: drop old Wi-Fi copies, repack.
  async maybeCleanup() {
    if (this.state.hosting || this.isAlive(this.state.remoteLock) || Date.now() - this.lastGc < 12 * 3600 * 1000) return;
    this.lastGc = Date.now();
    await this.enqueue('_cleanup', async () => {
      const R = await this.ref(this.originRef());
      if (R && !(await this.lanNewerThan(R))) await this.delRef(REF.lan);
      if (!this.sess) await this.delRef(REF.live);
      await this.git.run(['gc', '--prune=now', '--quiet'], { quiet: true, nice: true, allowFail: true });
      this.updateRepoSize();
    }).catch(() => {});
  }

  // Is there a newer release of the app? (Windows/Linux also auto-update via electron-updater.)
  async checkUpdate() {
    try {
      const r = await fetch(`https://api.github.com/repos/${config.APP_REPO}/releases/latest`, {
        headers: { 'User-Agent': 'GitForMinecraft', Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(10000),
      });
      if (!r.ok) return;
      const j = await r.json();
      const latest = String(j.tag_name || '').replace(/^v/, '');
      const cmp = (a, b) => { const x = a.split('.').map(Number); const y = b.split('.').map(Number); for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0); } return 0; };
      if (latest && cmp(latest, this.state.appVersion) > 0) this.set({ update: { version: latest, url: config.SITE_URL } });
    } catch {}
  }

  startBackgroundChecks() {
    this.checkUpdate();
    this.updTimer = setInterval(() => this.checkUpdate(), 6 * 3600 * 1000);
    // Never leave a server running if this process goes away.
    process.once('exit', () => this.mc.kill());
    stopOrphan(this.pidFile, (l) => this.log(l, 'warn')).catch(() => {});
    const github = () => {
      if (!this.state.hosting && !this.state.op && this.configured) {
        if (this.roomMode && this._lastBg && Date.now() - this._lastBg < 5 * MINUTE) return; // live updates cover it
        this._lastBg = Date.now();
        this.refresh({ silent: true }).then(() => this.maybeCleanup()).catch(() => {});
      }
    };
    this.bgTimer = setInterval(github, MINUTE / 3);
    this.lanTimer = setInterval(() => { this.lanTick().catch(() => {}); }, MINUTE / 6);
    github();
  }

  // ---------------- rooms ----------------

  async createRoom({ name, playerName }) {
    if (!this.cloudUrl) throw new Error('No room server is set up in this build of the app.');
    const { code } = await cloud.createRoom(this.cloudUrl, name);
    await this.updateSettings({ room: { code, name }, playerName: playerName || this.cfg.playerName, repoUrl: '' });
    return { code };
  }

  async joinRoom({ code, playerName }) {
    if (!this.cloudUrl) throw new Error('No room server is set up in this build of the app.');
    const info = await cloud.roomInfo(this.cloudUrl, code);
    await this.updateSettings({ room: { code: info.code, name: info.name }, playerName: playerName || this.cfg.playerName, repoUrl: '' });
    return { code: info.code, name: info.name };
  }

  async leaveRoom() {
    if (this.state.hosting) throw new Error('Stop hosting first');
    if (this._remote) { this._remote.close(); this._remote = null; }
    await this.stopMesh();
    await this.updateSettings({ room: null, repoUrl: '' });
  }

  async stopMesh() {
    if (this.tunnelAnnouncer) this.tunnelAnnouncer.stop();
    if (this.peerShare) this.peerShare.stop();
    this.peerShare = null;
    if (this.mesh) await this.mesh.stop().catch(() => {});
    this.mesh = null;
    this._meshKey = null;
    this.set({ meshPeers: [], roomOnline: [], tunnel: null });
  }

  async shutdown() {
    clearInterval(this.updTimer);
    if (this._remote) this._remote.close();
    clearInterval(this.bgTimer);
    clearInterval(this.lanTimer);
    if (this.state.hosting) await this.stopHosting();
    this.stopShare();
    await this.stopMesh();
  }
}

module.exports = { Host };
