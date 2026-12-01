// Which git to run. The app ships its own git (dugite) so kids never have to
// install anything. GitHub mode prefers the system git when there is one, since
// that is where the user's SSH keys / credential helpers are set up.
const fs = require('fs');
const { spawnSync } = require('child_process');

let embedded; // { bin, env } | null
let systemOk; // boolean
let preferSystem = false;

function loadEmbedded() {
  if (embedded !== undefined) return embedded;
  embedded = null;
  if (process.env.GFM_SYSTEM_GIT) return embedded;
  try {
    const d = require('dugite');
    const { env, gitLocation } = d.setupEnvironment({});
    if (gitLocation && fs.existsSync(gitLocation)) {
      const keys = ['GIT_EXEC_PATH', 'GIT_CONFIG_SYSTEM', 'GIT_TEMPLATE_DIR', 'PREFIX', 'GIT_SSL_CAINFO'];
      const extra = {};
      for (const k of keys) if (env[k]) extra[k] = env[k];
      if (process.platform === 'win32') extra.PATH = env.PATH || env.Path;
      embedded = { bin: gitLocation, env: extra };
    }
  } catch {}
  return embedded;
}

function hasSystemGit() {
  if (systemOk === undefined) {
    try { systemOk = spawnSync('git', ['--version'], { windowsHide: true, timeout: 5000 }).status === 0; } catch { systemOk = false; }
  }
  return systemOk;
}

// Call with true for GitHub repositories, false for rooms.
function setPreferSystem(v) { preferSystem = !!v; }

function gitCommand() {
  const emb = loadEmbedded();
  if ((preferSystem && hasSystemGit()) || !emb) return { bin: 'git', env: {}, embedded: false };
  return { bin: emb.bin, env: emb.env, embedded: true };
}

// Environment for a spawned git: process env + embedded-git paths + extras.
function gitEnv(extra) {
  const { env } = gitCommand();
  return { ...process.env, ...env, ...(extra || {}) };
}

module.exports = { gitCommand, gitEnv, setPreferSystem, hasSystemGit };
