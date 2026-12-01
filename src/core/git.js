// Thin wrapper around the system `git` binary.
const { spawn } = require('child_process');
const os = require('os');
const { gitCommand, gitEnv } = require('./gitbin');

class GitError extends Error {
  constructor(args, code, stdout, stderr) {
    super(`git ${args.filter((a) => !a.startsWith('http.')).join(' ')} failed: ${(stderr || stdout).trim().split('\n').slice(-3).join(' | ')}`);
    this.code = code;
    this.stdout = stdout;
    this.stderr = stderr;
  }
  get rejected() {
    return /rejected|non-fast-forward|fetch first|stale info/i.test(this.stderr);
  }
}

const PHASES = {
  'Receiving objects': 'Downloading',
  'Resolving deltas': 'Unpacking',
  'Updating files': 'Writing files',
  'Checking out files': 'Writing files',
  'Counting objects': 'Preparing',
  'Compressing objects': 'Packing',
  'Writing objects': 'Uploading',
};
const UNIT = { B: 1, KiB: 1024, MiB: 1048576, GiB: 1073741824 };

// "Receiving objects:  45% (12/34), 12.34 MiB | 1.20 MiB/s" → { phase, pct, bytes, speed }
function parseProgress(line) {
  const m = line.match(/(?:remote: )?([A-Z][a-z]+ [a-z ]+?):\s+(\d+)%/);
  if (!m || !PHASES[m[1]]) return null;
  const out = { phase: PHASES[m[1]], pct: Number(m[2]) };
  const b = line.match(/,\s*([\d.]+) (B|KiB|MiB|GiB)(?: \| ([\d.]+) (B|KiB|MiB|GiB)\/s)?/);
  if (b) {
    out.bytes = Number(b[1]) * UNIT[b[2]];
    if (b[3]) out.speed = Number(b[3]) * UNIT[b[4]];
  }
  return out;
}

class Git {
  constructor({ cwd, token, name, email, onLog }) {
    this.cwd = cwd;
    this.token = token;
    this.name = name;
    this.email = email;
    this.onLog = onLog || (() => {});
  }

  baseArgs() {
    const a = [
      '-c', 'core.autocrlf=false',
      '-c', 'core.longpaths=true',
      '-c', 'core.quotepath=false',
      '-c', `user.name=${this.name}`,
      '-c', `user.email=${this.email}`,
    ];
    if (this.token) {
      const b64 = Buffer.from(`x-access-token:${this.token}`).toString('base64');
      a.push('-c', `http.https://github.com/.extraheader=AUTHORIZATION: basic ${b64}`);
    }
    return a;
  }

  run(args, { cwd = this.cwd, allowFail = false, quiet = false, env: extraEnv = null, nice = false, onProgress = null } = {}) {
    return new Promise((resolve, reject) => {
      if (!quiet) this.onLog(`$ git ${args.join(' ')}`);
      const env = gitEnv({ GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', ...(extraEnv || {}) });
      // SSH remotes (git@github.com:…): never hang on prompts, and trust GitHub's
      // host key on first use. Respect any ssh command the user configured.
      if (!env.GIT_SSH_COMMAND && !env.GIT_SSH && !Git.userSshCommand) {
        env.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new';
      }
      const p = spawn(gitCommand().bin, [...this.baseArgs(), ...args], {
        cwd,
        env,
        windowsHide: true,
      });
      if (nice) { try { os.setPriority(p.pid, 15); } catch {} }
      let out = '';
      let err = '';
      p.stdout.on('data', (d) => (out += d));
      let partial = '';
      p.stderr.on('data', (d) => {
        err += d;
        if (!onProgress) return;
        // git rewrites progress lines with \r; report each update.
        const parts = (partial + d).split(/[\r\n]/);
        partial = parts.pop();
        for (const line of parts) { const pr = parseProgress(line); if (pr) onProgress(pr); }
      });
      p.on('error', (e) => reject(new Error(`Could not run git (${e.message}). Try reinstalling the app.`)));
      p.on('close', (code) => {
        if (code === 0 || allowFail) resolve({ code, stdout: out, stderr: err, ok: code === 0 });
        else reject(new GitError(args, code, out, err));
      });
    });
  }

  async out(args, opts) {
    return (await this.run(args, { quiet: true, ...opts })).stdout.trim();
  }

  async ok(args) {
    return (await this.run(args, { allowFail: true, quiet: true })).ok;
  }

  // Called once at startup: did the user set core.sshCommand (e.g. Windows OpenSSH agent)?
  static async detectSshConfig() {
    Git.userSshCommand = await new Promise((resolve) => {
      const p = spawn(gitCommand().bin, ['config', '--global', 'core.sshCommand'], { windowsHide: true, env: gitEnv() });
      let out = '';
      p.stdout.on('data', (d) => (out += d));
      p.on('error', () => resolve(''));
      p.on('close', () => resolve(out.trim()));
    });
  }

  static async version() {
    return new Promise((resolve) => {
      const p = spawn(gitCommand().bin, ['--version'], { windowsHide: true, env: gitEnv() });
      let out = '';
      p.stdout.on('data', (d) => (out += d));
      p.on('error', () => resolve(null));
      p.on('close', (c) => resolve(c === 0 ? out.trim() : null));
    });
  }
}

Git.userSshCommand = '';

module.exports = { Git, GitError, parseProgress };
