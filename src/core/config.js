// Local (per-machine) settings. Never committed to the world repo.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const HOME = process.env.GFM_HOME || path.join(os.homedir(), '.gitformc');
const FILE = path.join(HOME, 'config.json');

// Filled in after deploying ../../cloud (npm run deploy prints the URL).
const DEFAULT_CLOUD_URL = 'https://gitforminecraft-rooms.gitforminecraft.workers.dev';
// Where the app is published (download page + update checks).
const APP_REPO = 'adiloravingal/gitforminecraft';
const SITE_URL = 'https://adiloravingal.github.io/gitforminecraft/';

const DEFAULTS = {
  room: null, // { code, name } when using a room on the free cloud
  cloudUrl: '', // override the room server (advanced)
  repoUrl: '',
  token: '', // optional GitHub token; used only via an HTTP header, never written to git config
  playerName: safeUser(),
  addressOverride: '', // leave empty to auto-detect the LAN address
  eulaAccepted: false,
  machineId: '',
};

function safeUser() {
  try { return os.userInfo().username || 'player'; } catch { return 'player'; }
}

function load() {
  let data = {};
  try { data = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch {}
  const cfg = { ...DEFAULTS, ...data };
  if (!cfg.machineId) {
    cfg.machineId = crypto.randomUUID();
    save(cfg);
  }
  return cfg;
}

function save(cfg) {
  fs.mkdirSync(HOME, { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(cfg, null, 2), { mode: 0o600 });
}

function repoDirFor(url) {
  const m = String(url).match(/([^/:]+)\/([^/]+?)(?:\.git)?\/?$/);
  const name = m ? `${m[1]}-${m[2]}` : 'world';
  const hash = crypto.createHash('sha1').update(url).digest('hex').slice(0, 6);
  return path.join(HOME, 'repos', `${name.replace(/[^\w.-]/g, '_')}-${hash}`);
}

module.exports = {
  DEFAULT_CLOUD_URL,
  APP_REPO,
  SITE_URL,
  HOME,
  load,
  save,
  repoDirFor,
  cacheDir: path.join(HOME, 'cache'),
  runtimeDir: path.join(HOME, 'runtime'),
};
