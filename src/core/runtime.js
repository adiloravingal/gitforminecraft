// Downloads everything a host needs: the right Java runtime (Adoptium) and the
// Fabric server launcher for the world's Minecraft version.
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const { spawn } = require('child_process');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { cacheDir, runtimeDir } = require('./config');

const MOJANG_MANIFEST = 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json';
const FABRIC = 'https://meta.fabricmc.net/v2';
const UA = { 'User-Agent': 'GitForMinecraft/1.0' };

async function getJson(url) {
  const r = await fetch(url, { headers: UA });
  if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
  return r.json();
}

// onProgress({ phase, pct, bytes, total, speed }) at most ~4×/second.
// Retries flaky connections and resumes partial downloads (HTTP Range).
async function download(url, dest, onProgress, attempts = 4) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.part`;
  let lastErr;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      await downloadOnce(url, tmp, onProgress);
      fs.renameSync(tmp, dest);
      return dest;
    } catch (e) {
      lastErr = e;
      if (e.fatal || attempt === attempts) break;
      if (onProgress) onProgress({ phase: 'Connection dropped — retrying', pct: null });
      await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
  }
  throw new Error(`Download failed after ${attempts} tries (${lastErr.message}). Check your internet and try again.`);
}

async function downloadOnce(url, tmp, onProgress) {
  let have = 0;
  try { have = fs.statSync(tmp).size; } catch {}
  const headers = { ...UA, ...(have ? { Range: `bytes=${have}-` } : {}) };
  const r = await fetch(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(30 * 60000) });
  if (r.status === 416) { have = 0; fs.rmSync(tmp, { force: true }); return downloadOnce(url, tmp, onProgress); }
  if (!r.ok) {
    const err = new Error(`HTTP ${r.status}`);
    err.fatal = r.status >= 400 && r.status < 500;
    throw err;
  }
  const resumed = r.status === 206;
  if (!resumed) have = 0;
  const total = (Number(r.headers.get('content-length')) || 0) + have;
  let done = have;
  let lastT = 0;
  const t0 = Date.now();
  const body = Readable.fromWeb(r.body);
  body.on('data', (c) => {
    done += c.length;
    const now = Date.now();
    if (onProgress && (now - lastT > 250 || done === total)) {
      lastT = now;
      const secs = Math.max(0.001, (now - t0) / 1000);
      onProgress({ phase: 'Downloading', pct: total ? Math.floor((done / total) * 100) : null, bytes: done, total, speed: (done - have) / secs });
    }
  });
  await pipeline(body, fs.createWriteStream(tmp, { flags: resumed ? 'a' : 'w' }));
  if (total && fs.statSync(tmp).size !== total) throw new Error('incomplete download');
}

// ---------- Minecraft / Fabric metadata ----------

let manifestCache = null;
async function mojangManifest() {
  if (!manifestCache) manifestCache = await getJson(MOJANG_MANIFEST);
  return manifestCache;
}

async function listVersions() {
  const [games, loaders] = await Promise.all([
    getJson(`${FABRIC}/versions/game`),
    getJson(`${FABRIC}/versions/loader`),
  ]);
  return {
    versions: games.filter((g) => g.stable).map((g) => g.version),
    loader: (loaders.find((l) => l.stable) || loaders[0]).version,
  };
}

const versionInfoCache = new Map();
async function versionInfo(mcVersion) {
  if (versionInfoCache.has(mcVersion)) return versionInfoCache.get(mcVersion);
  const m = await mojangManifest();
  const v = m.versions.find((x) => x.id === mcVersion);
  if (!v) throw new Error(`Unknown Minecraft version ${mcVersion}`);
  const info = await getJson(v.url);
  versionInfoCache.set(mcVersion, info);
  return info;
}

async function requiredJava(mcVersion) {
  const info = await versionInfo(mcVersion);
  return (info.javaVersion && info.javaVersion.majorVersion) || 21;
}

function sha1(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha1');
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')));
  });
}

// Download Mojang's server jar ourselves (with progress) and place it where the
// Fabric launcher looks, so Fabric doesn't silently download it on first boot.
async function ensureServerFiles(mcVersion, loaderVersion, serverDir, onProgress) {
  const info = await versionInfo(mcVersion);
  const srv = info.downloads && info.downloads.server;
  if (srv) {
    const cached = path.join(cacheDir, 'vanilla', `${mcVersion}-server.jar`);
    if (!fs.existsSync(cached) || (await sha1(cached)) !== srv.sha1) {
      await download(srv.url, cached, onProgress);
      if ((await sha1(cached)) !== srv.sha1) { fs.rmSync(cached, { force: true }); throw new Error('Minecraft server download was corrupted — try again'); }
    }
    const target = path.join(serverDir, '.fabric', 'server', `${mcVersion}-server.jar`);
    if (!fs.existsSync(target) || fs.statSync(target).size !== fs.statSync(cached).size) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(cached, target);
    }
  }
  const installers = await getJson(`${FABRIC}/versions/installer`);
  const installer = (installers.find((i) => i.stable) || installers[0]).version;
  const file = path.join(cacheDir, 'fabric', `fabric-server-${mcVersion}-${loaderVersion}-${installer}.jar`);
  if (!fs.existsSync(file)) await download(`${FABRIC}/versions/loader/${mcVersion}/${loaderVersion}/${installer}/server/jar`, file);
  return file;
}

// ---------- Java ----------

function javaMajor(javaBin) {
  return new Promise((resolve) => {
    const p = spawn(javaBin, ['-version'], { windowsHide: true });
    let out = '';
    p.stderr.on('data', (d) => (out += d));
    p.stdout.on('data', (d) => (out += d));
    p.on('error', () => resolve(0));
    p.on('close', () => {
      const m = out.match(/version "(\d+)(?:\.(\d+))?/);
      if (!m) return resolve(0);
      resolve(m[1] === '1' ? Number(m[2]) : Number(m[1]));
    });
  });
}

function findJavaIn(dir) {
  const exe = process.platform === 'win32' ? 'java.exe' : 'java';
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.name === exe && path.basename(d) === 'bin') return p;
    }
  }
  return null;
}

function adoptiumTarget() {
  const osName = { darwin: 'mac', win32: 'windows', linux: 'linux' }[process.platform];
  const arch = { x64: 'x64', arm64: 'aarch64' }[process.arch];
  if (!osName || !arch) throw new Error(`Unsupported platform ${process.platform}/${process.arch}`);
  return { osName, arch };
}

function extract(archive, dest) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(dest, { recursive: true });
    // `tar` ships with macOS, Linux and Windows 10+ (bsdtar, which also reads .zip).
    const p = spawn('tar', ['-xf', archive, '-C', dest], { windowsHide: true });
    let err = '';
    p.stderr.on('data', (d) => (err += d));
    p.on('error', reject);
    p.on('close', (c) => (c === 0 ? resolve() : reject(new Error(`Extract failed: ${err}`))));
  });
}

async function ensureJava(major, log, onProgress) {
  // 1) A runtime we downloaded earlier.
  const dir = path.join(runtimeDir, `java-${major}`);
  const cached = fs.existsSync(dir) && findJavaIn(dir);
  if (cached) return cached;

  // 2) System Java, if it is exactly the right major version (newer majors can break mods).
  const sys = await javaMajor('java');
  if (sys === major) { log(`Using system Java ${sys}`); return 'java'; }

  // 3) Download from Adoptium.
  const { osName, arch } = adoptiumTarget();
  log(`Downloading Java ${major} runtime (one-time)…`);
  const ext = process.platform === 'win32' ? 'zip' : 'tar.gz';
  const archive = path.join(cacheDir, `java-${major}.${ext}`);
  const base = `https://api.adoptium.net/v3/binary/latest/${major}/ga/${osName}/${arch}`;
  try {
    await download(`${base}/jre/hotspot/normal/eclipse`, archive, onProgress);
  } catch {
    await download(`${base}/jdk/hotspot/normal/eclipse`, archive, onProgress);
  }
  if (onProgress) onProgress({ phase: 'Unpacking', pct: null });
  await extract(archive, dir);
  fs.rmSync(archive, { force: true });
  const bin = findJavaIn(dir);
  if (!bin) throw new Error('Downloaded Java but could not find the java binary');
  if (process.platform !== 'win32') fs.chmodSync(bin, 0o755);
  log(`Java ${major} ready`);
  return bin;
}

module.exports = { listVersions, requiredJava, ensureServerFiles, ensureJava };
