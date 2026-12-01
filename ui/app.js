const TOKEN = new URLSearchParams(location.search).get('t');
const $ = (s) => document.querySelector(s);
const $$ = (s) => document.querySelectorAll(s);
let S = null; // latest state from the app core
let page = 'home';
let filter = 'all';
let lastErr = null;
let cfg = null; // server config for Settings
let hiddenProgress = null; // id of a progress the user hid

const MEMORY = [2048, 3072, 4096, 6144, 8192, 10240, 12288, 16384];
const AUTOSAVE = [1, 2, 3, 5, 10];
const GITHUB = [5, 10, 15, 30];
const COLORS = { mine: '#4ade80', friend: '#5eead4', stale: '#fbbf24', charge: '#4ade80' };

// ---------------------------------------------------------------- helpers
async function api(path, body) {
  const r = await fetch(`/api/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Token': TOKEN },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `Request failed (${r.status})`);
  return data;
}
// Errors from operations that have a loading screen are shown there instead of a toast.
const act = (path, body) => api(path, body || {}).catch((e) => { if (!(S && S.progress && S.progress.error)) toast(e.message, 'error'); throw e; });
const quiet = (p) => p.catch(() => {});

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
function ago(t) {
  if (!t) return 'never';
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 10) return 'just now';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min ago`;
}
function eta(sec) {
  if (sec == null || !isFinite(sec)) return '';
  if (sec < 5) return 'a few seconds left';
  if (sec < 60) return `~${Math.round(sec)} s left`;
  if (sec < 3600) return `~${Math.round(sec / 60)} min left`;
  return `~${(sec / 3600).toFixed(1)} h left`;
}
const fillSelect = (el, values, cur, fmt = (v) => v) => {
  const vals = values.map(String).includes(String(cur)) || cur == null ? values : [cur, ...values];
  el.innerHTML = vals.map((v) => `<option value="${esc(v)}" ${String(v) === String(cur) ? 'selected' : ''}>${esc(fmt(v))}</option>`).join('');
};
const gb = (v) => `${Number(v) / 1024} GB`;
const mins = (v) => `${v} min`;
function githubSlug(url) {
  const m = String(url || '').match(/github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?\/?$/);
  if (m) return { owner: m[1], repo: m[2], slug: `${m[1]}/${m[2]}`, github: true };
  const name = String(url || '').replace(/[\\/]+$/, '').split(/[\\/:]/).pop().replace(/\.git$/, '');
  return name ? { repo: name, slug: name, github: false } : null;
}

const worldName = () => (S.settings.room ? S.settings.room.name : (githubSlug(S.settings.repoUrl) || {}).repo) || 'Our world';
const cloudWord = () => (S.settings.mode === 'room' ? 'the cloud' : 'GitHub');
function inviteText() {
  const r = S.settings.room;
  return `Join my Minecraft world "${r.name}"!\n1. Download GitForMinecraft: ${S.siteUrl}\n2. Open it and choose "Join a room"\n3. Room code: ${r.code}`;
}
function copyCode(btn) {
  if (!S.settings.room) return;
  navigator.clipboard.writeText(S.settings.room.code);
  btn.textContent = 'Copied';
  setTimeout(() => (btn.textContent = 'Copy'), 1200);
}

function toast(msg, kind = 'info') {
  if (!msg) return;
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.innerHTML = `<span>${esc(msg)}</span><button aria-label="Dismiss">×</button>`;
  el.querySelector('button').onclick = () => el.remove();
  $('#toasts').appendChild(el);
  if (kind !== 'error') setTimeout(() => el.remove(), 5000);
}

// ---------------------------------------------------------------- art
const sky = new Cosmos.Starfield($('#sky'));
const islands = {};
function island(id) {
  if (!islands[id]) islands[id] = new Cosmos.Island($(`#${id}`), { seed: 7 });
  return islands[id];
}
(function drawLogo() {
  const c = $('#logo');
  const dpr = Math.min(2, devicePixelRatio || 1);
  c.width = 28 * dpr; c.height = 28 * dpr;
  const x = c.getContext('2d');
  x.imageSmoothingEnabled = false;
  const S = 12 * dpr; const ox = 14 * dpr; const oy = 3 * dpr;
  const face = (img, o, u, v, shade) => {
    x.setTransform(u[0] / 16, u[1] / 16, v[0] / 16, v[1] / 16, o[0], o[1]);
    x.drawImage(img, 0, 0);
    if (shade) { x.fillStyle = `rgba(10,8,30,${shade})`; x.fillRect(0, 0, 16, 16); }
  };
  face(Cosmos.TEX.grassTop, [ox, oy], [S, S / 2], [-S, S / 2], 0);
  face(Cosmos.TEX.grassSide, [ox - S, oy + S / 2], [S, S / 2], [0, S], 0.25);
  face(Cosmos.TEX.grassSide, [ox + S, oy + S / 2], [-S, S / 2], [0, S], 0.45);
})();

// ---------------------------------------------------------------- render
const OP_LABEL = {
  checking: 'Checking GitHub', starting: 'Starting', stopping: 'Saving', syncing: 'Uploading', initializing: 'Creating world',
  publishing: 'Uploading', restoring: 'Restoring', restarting: 'Restarting', 'saving settings': 'Saving settings', clone: 'Downloading',
};

function render() {
  if (!S) return;
  if (S.error && S.error !== lastErr && !(S.progress && S.progress.error)) toast(S.error, 'error');
  lastErr = S.error;

  const view = !S.settings.mode ? 'Setup'
    : S.repoReady && !S.initialized && !S.hosting && !(S.progress && S.progress.op === 'initializing') ? 'Init'
      : page === 'config' ? 'Config' : page === 'console' ? 'Console' : 'Home';
  for (const v of ['Setup', 'Init', 'Home', 'Console', 'Config']) $(`#view${v}`).hidden = v !== view;
  $('#nav').hidden = view === 'Setup' || view === 'Init';
  $('#refreshBtn').hidden = view === 'Setup';

  renderStatusChip();
  renderLoader();
  const up = $('#updateChip');
  up.hidden = !S.update;
  if (S.update) { up.textContent = `New version ${S.update.version} · Download`; up.href = S.update.url; }
  if (view === 'Setup') { fillSetup(); island('setupIsland').setState({ mode: 'on', color: COLORS.friend }); }
  if (view === 'Init') initView();
  if (view === 'Home') renderHome();
  if (view === 'Console') $('#cmdInput').disabled = !(S.hosting && S.serverReady);
  if (view === 'Config') renderConfigLive();
}

function situation() {
  const L = S.remoteLock;
  if (!S.repoReady) return 'connecting';
  if (S.hosting) return S.serverReady ? 'hosting' : 'booting';
  if (L && S.lockFresh && L.machineId !== S.me.machineId) return 'friend';
  if (L && L.machineId === S.me.machineId) return 'resume';
  if (L && !S.lockFresh) return 'stale';
  return 'idle';
}

function renderStatusChip() {
  const chip = $('#statusChip');
  if (!S.settings.mode || !S.repoReady || !S.initialized) { chip.hidden = true; return; }
  const sit = situation();
  const L = S.remoteLock;
  const [cls, text] = {
    hosting: ['live', `You're hosting · ${S.players.length} online`],
    booting: ['warn', 'Booting…'],
    friend: ['friend', `${L && L.hostName} is hosting`],
    resume: ['warn', 'Session interrupted'],
    stale: ['warn', `${L && L.hostName} went quiet`],
    idle: ['', 'Nobody online'],
  }[sit] || ['', ''];
  chip.hidden = !text;
  chip.className = `chip status-chip ${cls}`;
  chip.querySelector('span').textContent = text;
}

function heroHtml() {
  const sit = situation();
  const L = S.remoteLock;
  const busy = !!S.op;
  const w = S.world || {};
  const eyebrow = `${esc(worldName())} · Minecraft ${esc(w.mcVersion || '…')}`;
  const address = (a) => (a ? `<div class="address"><span class="lbl">Join</span><span class="val">${esc(a)}</span><button data-copy="${esc(a)}">Copy</button></div>` : '');
  const players = (list) => `<div class="players">${(list || []).length
    ? list.map((p) => `<span class="player"><img src="https://mc-heads.net/avatar/${encodeURIComponent(p)}/28" alt="" onerror="this.replaceWith(Object.assign(document.createElement('span'),{className:'face',textContent:'${esc(p[0] || '?')}'}))">${esc(p)}</span>`).join('')
    : '<span class="none">No players online</span>'}</div>`;
  const eula = S.settings.eulaAccepted ? '' : `<label class="eula"><input type="checkbox" id="eulaBox"> I accept the <a href="https://aka.ms/MinecraftEULA" target="_blank">Minecraft EULA</a></label>`;
  const portWarn = S.localPortBusy ? '<div class="warnbox">Something on this computer is already using the Minecraft port. Close any other server first.</div>' : '';

  switch (sit) {
    case 'connecting':
      return { beam: { mode: 'off' }, html: `<p class="eyebrow">${eyebrow}</p><h1 class="display">Reaching the stars…</h1><p class="lead">Connecting to your world…</p>` };
    case 'hosting':
    case 'booting':
      return {
        beam: { mode: sit === 'hosting' ? 'on' : 'charging', color: COLORS.mine, power: S.progress ? overallPct(S.progress) / 100 : 0.5 },
        html: `<p class="eyebrow">${eyebrow}</p>
          <h1 class="display">${sit === 'hosting' ? 'You\'re hosting.' : 'Booting your server…'}</h1>
          <p class="lead">Autosave every ${esc(w.autosaveMinutes ?? '?')} min · last ${ago(S.lastSync)} · cloud backup ${ago(S.githubLastFull)}. Friends on your Wi-Fi see it under <b>LAN</b>.</p>
          ${address(S.myAddress)}${players(S.players)}
          <div class="hero-actions">
            <button class="btn danger big" id="stopBtn" ${S.op === 'stopping' ? 'disabled' : ''}>Stop &amp; upload</button>
            <button class="btn" id="syncBtn" ${busy || !S.serverReady ? 'disabled' : ''}>Sync now</button>
            <button class="btn" id="restartBtn" ${busy || !S.serverReady ? 'disabled' : ''}>Restart</button>
          </div>
          ${shareLine()}${meshLine()}`,
      };
    case 'friend': {
      const t = S.tunnel;
      const addr = t ? `localhost${t.port === 25565 ? '' : `:${t.port}`}` : L.address;
      const how = t
        ? `${esc(L.hostName)} is somewhere else, so this app brings their server to your computer. Open Minecraft → Multiplayer — it appears under <b>LAN</b>, or add the server <b>${esc(addr)}</b>.`
        : `Open Minecraft → Multiplayer — it shows under <b>LAN</b>, or add the address below.`;
      return {
        beam: { mode: 'on', color: COLORS.friend },
        html: `<p class="eyebrow">${eyebrow}</p>
          <h1 class="display">${esc(L.hostName)} is hosting.</h1>
          <p class="lead">${how}</p>
          ${address(addr)}${players(L.players)}${tunnelLine()}${lanLine()}`,
      };
    }
    case 'resume':
      return {
        beam: { mode: 'charging', color: COLORS.stale, power: 0.15 },
        html: `<p class="eyebrow">${eyebrow}</p><h1 class="display">Pick up where you left off.</h1>
          <p class="lead">The app closed while you were hosting. Start again to continue with the world saved on this computer.</p>
          ${portWarn}${eula}<div class="hero-actions"><button class="btn primary big" id="startBtn" ${busy || !S.settings.eulaAccepted ? 'disabled' : ''}>Resume hosting</button></div>`,
      };
    case 'stale':
      return {
        beam: { mode: 'charging', color: COLORS.stale, power: 0.1 },
        html: `<p class="eyebrow">${eyebrow}</p><h1 class="display">${esc(L.hostName)} went quiet.</h1>
          <p class="lead">No heartbeat since ${new Date(L.heartbeat).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}. You can take over — the app uses the newest copy of the world it can find.</p>
          ${portWarn}${eula}<div class="hero-actions"><button class="btn primary big" id="startBtn" ${busy || !S.settings.eulaAccepted ? 'disabled' : ''}>Take over &amp; host</button></div>`,
      };
    default:
      return {
        beam: { mode: 'off' },
        html: `<p class="eyebrow">${eyebrow}</p><h1 class="display">${(S.roomOnline || []).length ? 'Nobody\'s hosting.' : 'Nobody\'s online.'}</h1>
          <p class="lead">Light the beacon — host the world from this computer and ${S.settings.mode === 'room' ? 'everyone in the room can join, wherever they are' : 'everyone on your Wi-Fi can join'}.</p>
          ${roomLine()}
          ${portWarn}${eula}<div class="hero-actions"><button class="btn primary big" id="startBtn" ${busy || !S.settings.eulaAccepted ? 'disabled' : ''}>Start server</button></div>`,
      };
  }
}

let lastHero = '';
function renderHome() {
  const h = heroHtml();
  if (h.html !== lastHero) {
    lastHero = h.html;
    $('#heroText').innerHTML = h.html;
    $('#startBtn') && ($('#startBtn').onclick = () => quiet(act('start')));
    $('#stopBtn') && ($('#stopBtn').onclick = () => quiet(act('stop')));
    $('#syncBtn') && ($('#syncBtn').onclick = () => quiet(act('sync')));
    $('#restartBtn') && ($('#restartBtn').onclick = () => quiet(act('restart')));
    $('#eulaBox') && ($('#eulaBox').onchange = (e) => e.target.checked && quiet(act('settings', { eulaAccepted: true })));
    $$('#heroText [data-copy]').forEach((b) => (b.onclick = () => {
      navigator.clipboard.writeText(b.dataset.copy);
      b.textContent = 'Copied';
      setTimeout(() => (b.textContent = 'Copy'), 1200);
    }));
  }
  island('homeIsland').setState(h.beam);
  renderTiles();
  renderBackups();
}

function shareLine() {
  const sh = S.share;
  if (!sh) return `<div class="syncline warn">Wi-Fi sync is off — every autosave goes to ${cloudWord()}.</div>`;
  const peers = sh.peers || [];
  if (!peers.length) return `<div class="syncline">Wi-Fi sync ready · no friends' apps connected yet, so ${cloudWord()} gets every autosave.</div>`;
  return `<div class="syncline ok">Wi-Fi copies: ${peers.map((p) => `${esc(p.name)} ${p.seq >= sh.seq ? '✓' : `(${sh.seq - p.seq} behind)`}`).join(' · ')}</div>`;
}
function lanLine() {
  const l = S.lanSync;
  if (!l) return '';
  if (!l.ok) return `<div class="syncline warn">${esc(l.error)}</div>`;
  return `<div class="syncline ok">World copy synced ${l.via === 'internet' ? 'over the internet' : 'over Wi-Fi'} · autosave #${l.have ?? '…'} of ${l.seq}${l.haveT ? ` · ${ago(l.haveT)}` : ''}</div>`;
}
function tunnelLine() {
  const t = S.tunnel;
  if (!t) return '';
  return `<div class="syncline ok">Connected to ${esc(t.host)} ${t.via === 'direct' ? 'directly' : 'through the relay'}</div>`;
}
function meshLine() {
  const m = S.meshPeers || [];
  if (S.settings.mode !== 'room' || !m.length) return '';
  return `<div class="syncline ok">Friends' apps connected: ${m.map((p) => `${esc(p.name)}${p.via === 'relay' ? ' (relay)' : ''}`).join(' · ')}</div>`;
}
function roomLine() {
  const o = S.roomOnline || [];
  if (S.settings.mode !== 'room') return '';
  return o.length
    ? `<div class="syncline ok">In the room now: ${o.map((p) => esc(p.name)).join(' · ')}</div>`
    : '<div class="syncline">Nobody else in the room has the app open right now.</div>';
}

function renderTiles() {
  const w = S.world || {};
  const slug = githubSlug(S.settings.repoUrl);
  const sync = S.hosting
    ? (S.share && S.share.peers && S.share.peers.length ? `${S.share.peers.length} Wi-Fi ${S.share.peers.length === 1 ? 'copy' : 'copies'}` : 'Cloud only')
    : (S.lanSync && S.lanSync.ok ? (S.lanSync.via === 'internet' ? 'Internet' : 'Wi-Fi') : 'Cloud');
  const room = S.settings.room;
  const used = S.room && S.room.bytes ? Math.round((S.room.bytes / S.room.maxBytes) * 100) : null;
  const third = room
    ? `<div class="panel tile"><div class="k">Room code</div><div class="code">${esc(room.code)}<button class="btn tiny" id="tileCopy">Copy</button><button class="btn tiny primary" id="tileInvite">Invite</button></div>
        <div class="s">Share it with friends${used != null ? ` · cloud <b>${used}%</b> full` : ''}</div></div>`
    : `<div class="panel tile"><div class="k">Repository</div><div class="v" title="${esc(S.settings.repoUrl)}">${esc(slug ? slug.repo : '—')}</div>
        <div class="s"><b>${S.repoSizeMB == null ? '—' : `${S.repoSizeMB} MB`}</b> on disk${slug && slug.github ? ` · <a href="https://github.com/${esc(slug.slug)}/settings/access" target="_blank">invite friends</a>` : ''}</div></div>`;
  $('#tiles').innerHTML = `
    <div class="panel tile"><div class="k">World</div><div class="v">${esc(w.mcVersion || '—')}</div>
      <div class="s">Fabric <b>${esc(w.loaderVersion || '—')}</b> · <b>${w.memoryMB ? gb(w.memoryMB) : '—'}</b> RAM · <a href="#" data-goto="config">settings</a></div></div>
    <div class="panel tile"><div class="k">Sync</div><div class="v">${esc(sync)}</div>
      <div class="s">Autosave every <b>${esc(w.autosaveMinutes ?? '?')} min</b> · checked ${ago(S.lastCheck)}</div></div>
    ${third}`;
  $('#tileCopy') && ($('#tileCopy').onclick = (e) => copyCode(e.target));
  $('#tileInvite') && ($('#tileInvite').onclick = () => {
    navigator.clipboard.writeText(inviteText());
    toast('Invite copied! Paste it in your group chat.');
  });
  $$('#tiles [data-goto]').forEach((a) => (a.onclick = (e) => { e.preventDefault(); setPage(a.dataset.goto); }));
  $('#publishBtn').disabled = !!S.op;
}

function renderBackups() {
  const bl = S.backups || [];
  const busy = !!S.op;
  $('#backupList').innerHTML = bl.length
    ? bl.map((b) => `<li><span>${b.t ? new Date(b.t).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : esc(b.id)}</span><button class="btn tiny" data-restore="${esc(b.id)}" ${busy || S.hosting ? 'disabled' : ''}>Restore</button></li>`).join('')
    : '<li class="empty">None yet — one is saved each time you stop hosting.</li>';
  $$('[data-restore]').forEach((b) => (b.onclick = () => {
    if (confirm(`Restore the world to ${b.parentElement.firstChild.textContent}?\n\nThis replaces the current world on GitHub for everyone. To keep the current world too, host and stop once first so it becomes a backup.`)) quiet(act('restore', { id: b.dataset.restore }));
  }));
}

// ---------------------------------------------------------------- loading screen
function overallPct(p) {
  const n = p.steps.length || 1;
  const done = p.steps.filter((s) => s.status === 'done' || s.status === 'skipped').length;
  const active = p.steps.some((s) => s.status === 'active') ? (p.pct != null ? p.pct / 100 : 0.15) : 0;
  return p.done ? 100 : Math.min(100, ((done + active) / n) * 100);
}

let barBuilt = false;
let doneTimer = null;
function renderLoader() {
  const p = S.progress;
  const chip = $('#progressChip');
  if (!p || hiddenProgress === p.id) {
    if (!p) { if (!doneTimer) $('#loader').hidden = true; } else $('#loader').hidden = true;
    chip.hidden = !(p && !p.error && !p.done);
    if (p) chip.textContent = `${OP_LABEL[p.op] || 'Working'} · ${Math.round(overallPct(p))}%`;
    return;
  }
  chip.hidden = true;
  $('#loader').hidden = false;
  if (!barBuilt) { $('#loaderBar').innerHTML = '<i></i>'.repeat(32); barBuilt = true; }
  const pct = overallPct(p);
  const on = Math.round((pct / 100) * 32);
  $$('#loaderBar i').forEach((el, i) => { el.className = i < on ? `on${i === on - 1 && !p.done && !p.error ? ' head' : ''}` : ''; });
  $('#loaderBar').classList.toggle('fail', !!p.error);
  $('#loaderEyebrow').style.color = p.error ? 'var(--redstone)' : '';
  $('#loaderEyebrow').textContent = p.error ? 'Something went wrong' : p.done ? 'Done' : `${Math.round(pct)}%`;
  $('#loaderTitle').textContent = p.title;
  $('#loaderDetail').textContent = p.error ? '' : p.detail || '';
  $('#loaderEta').textContent = p.error || p.done ? '' : eta(p.eta);
  $('#loaderSteps').innerHTML = p.steps.map((s) => `<li class="${s.status}"><span class="ico"></span><span>${esc(s.label)}</span>${s.note ? `<span class="note-txt">${esc(s.note)}</span>` : ''}</li>`).join('');
  $('#loaderError').hidden = !p.error;
  $('#loaderError').textContent = p.error || '';
  $('#loaderHide').textContent = p.error || p.done ? 'Close' : 'Hide';
  island('loaderIsland').setState({ mode: p.error ? 'off' : p.done ? 'on' : 'charging', color: COLORS.charge, power: pct / 100 });
  if (p.done && !doneTimer) {
    doneTimer = setTimeout(() => { doneTimer = null; hiddenProgress = p.id; $('#loader').hidden = true; }, 1100);
  }
}
$('#loaderHide').onclick = () => { if (S.progress) hiddenProgress = S.progress.id; $('#loader').hidden = true; render(); };
$('#loaderConsole').onclick = () => { if (S.progress) hiddenProgress = S.progress.id; $('#loader').hidden = true; setPage('console'); };
$('#progressChip').onclick = () => { hiddenProgress = null; render(); };

// ---------------------------------------------------------------- navigation
function setPage(p) {
  page = p;
  $$('#nav button').forEach((b) => b.classList.toggle('on', b.dataset.page === p));
  if (p === 'config') loadConfig();
  render();
  if (p === 'console') consoleEl.scrollTop = consoleEl.scrollHeight;
}
$$('#nav button').forEach((b) => (b.onclick = () => setPage(b.dataset.page)));

// ---------------------------------------------------------------- console
const consoleEl = $('#console');
function lineEl(l) {
  const d = document.createElement('div');
  const kind = l.kind === 'mc' ? (/\bERROR\b/.test(l.line) ? 'error' : /\bWARN\b/.test(l.line) ? 'warn' : 'mc') : l.kind;
  d.className = `l-${kind}`;
  d.dataset.k = l.kind === 'mc' || l.kind === 'cmd' ? 'mc' : 'app';
  d.innerHTML = `<span class="t">${new Date(l.t).toLocaleTimeString()}</span>${esc(l.line)}`;
  if (filter !== 'all' && d.dataset.k !== filter) d.hidden = true;
  return d;
}
function addLogs(list) {
  const stick = consoleEl.scrollTop + consoleEl.clientHeight >= consoleEl.scrollHeight - 30;
  const frag = document.createDocumentFragment();
  for (const l of list) frag.appendChild(lineEl(l));
  consoleEl.appendChild(frag);
  while (consoleEl.childElementCount > 2000) consoleEl.firstChild.remove();
  if (stick) consoleEl.scrollTop = consoleEl.scrollHeight;
}
$('#logFilter').onclick = (e) => {
  const f = e.target.dataset.f;
  if (!f) return;
  filter = f;
  $$('#logFilter button').forEach((b) => b.classList.toggle('on', b.dataset.f === f));
  for (const el of consoleEl.children) el.hidden = f !== 'all' && el.dataset.k !== f;
  consoleEl.scrollTop = consoleEl.scrollHeight;
};
$('#cmdForm').onsubmit = (e) => {
  e.preventDefault();
  const v = $('#cmdInput').value.trim().replace(/^\//, '');
  if (!v) return;
  $('#cmdInput').value = '';
  quiet(act('command', { cmd: v }));
};

// ---------------------------------------------------------------- first run
let setupFilled = false;
function fillSetup() {
  if (setupFilled) return;
  setupFilled = true;
  $('#setupName').value = S.settings.playerName || '';
}
function setupName() {
  const n = $('#setupName').value.trim();
  if (!n) { $('#setupName').focus(); toast('Type your Minecraft name first', 'error'); return null; }
  return n;
}
$('#createForm').onsubmit = (e) => {
  e.preventDefault();
  const playerName = setupName();
  if (!playerName) return;
  quiet(act('room/create', { name: e.target.name.value.trim() || 'Our world', playerName }).then((r) => toast(`Room created! Your code: ${r.code}`)));
};
$('#joinForm').onsubmit = (e) => {
  e.preventDefault();
  const playerName = setupName();
  if (!playerName) return;
  quiet(act('room/join', { code: e.target.code.value, playerName }).then((r) => toast(`Joined ${r.name}!`)));
};
$('#setupForm').onsubmit = (e) => {
  e.preventDefault();
  const playerName = setupName();
  if (!playerName) return;
  const f = e.target;
  quiet(act('settings', { repoUrl: f.repoUrl.value, playerName, token: f.token.value }));
};

let versions = null;
function getVersions() {
  if (!versions) versions = api('versions').catch((e) => { versions = null; toast(`Could not load Minecraft versions: ${e.message}`, 'error'); return { versions: [] }; });
  return versions;
}

let initDone = false;
async function initView() {
  if (S.settings.room) $('#initLead').innerHTML = `Room code <code>${esc(S.settings.room.code)}</code> — share it with friends. Set things up once; after that anyone in the room just presses Start.`;
  if (initDone) return;
  initDone = true;
  fillSelect($('#initMemory'), MEMORY, 4096, gb);
  fillSelect($('#initAutosave'), AUTOSAVE, 2, mins);
  renderProps($('#initProps'), {}, { initial: true });
  const { versions: list } = await getVersions();
  fillSelect($('#versionSelect'), list.slice(0, 40), list[0]);
}
if (window.desktop) {
  $('#pickFolder').hidden = false;
  $('#pickFolder').onclick = async () => { const p = await window.desktop.pickFolder(); if (p) $('#importPath').value = p; };
}
$('#initForm').onsubmit = (e) => {
  e.preventDefault();
  const f = e.target;
  quiet(act('init', {
    mcVersion: f.mcVersion.value, memoryMB: f.memoryMB.value, autosaveMinutes: f.autosaveMinutes.value,
    importPath: f.importPath.value.trim(), properties: collectProps($('#initProps')),
  }).then(() => toast('World created! Press Start server to play.')));
};

// ---------------------------------------------------------------- settings
$$('#cfgTabs button').forEach((b) => (b.onclick = () => {
  $$('#cfgTabs button').forEach((x) => x.classList.toggle('on', x === b));
  $$('[data-pane]').forEach((p) => (p.hidden = p.dataset.pane !== b.dataset.tab));
}));

async function loadConfig() {
  try { cfg = await api('server-config'); } catch (e) { toast(e.message, 'error'); return; }
  renderProps($('#cfgProps'), cfg.properties || {}, { initial: false });
  const w = cfg.world || {};
  fillSelect($('#rtMemory'), MEMORY, w.memoryMB, gb);
  fillSelect($('#rtAutosave'), AUTOSAVE, w.autosaveMinutes, mins);
  fillSelect($('#rtGithub'), GITHUB, w.githubMinutes || 10, mins);
  $('#rtLoader').value = w.loaderVersion || '';
  renderPlayerLists();
  const lf = $('#localForm');
  lf.repoUrl.value = S.settings.repoUrl;
  lf.playerName.value = S.settings.playerName;
  lf.addressOverride.value = S.settings.addressOverride;
  lf.cloudUrl.value = S.settings.cloudUrl || '';
  lf.token.value = '';
  lf.token.placeholder = S.settings.hasToken ? '(saved — unchanged)' : '(none)';
  $('#roomPanel').hidden = !S.settings.room;
  if (S.settings.room) $('#roomCodeText').textContent = S.settings.room.code;
  renderConfigLive();
  const { versions: list } = await getVersions();
  fillSelect($('#rtVersion'), list.slice(0, 40), w.mcVersion);
}

function renderConfigLive() {
  if (!cfg) return;
  const L = S.remoteLock;
  const other = L && S.lockFresh && L.machineId !== S.me.machineId && !S.hosting;
  const note = $('#cfgLockNote');
  note.hidden = !(other || S.hosting);
  note.textContent = other
    ? `${L.hostName} is hosting right now, so shared settings are read-only. Change them when nobody is hosting, or ask ${L.hostName}.`
    : 'You are hosting — server settings apply after Restart. Player changes apply instantly.';
  $('#savePropsBtn').disabled = !!other || !!S.op;
  $('#saveRuntimeBtn').disabled = !!other || !!S.op;
  $$('[data-padd] button').forEach((b) => (b.disabled = !!other || !!S.op));
  $('#onlineList').innerHTML = S.hosting
    ? ((S.players || []).length ? S.players.map((p) => `<div class="prow"><b>${esc(p)}</b>
        <span class="btn-row"><button class="btn tiny" data-pact="op" data-name="${esc(p)}">Op</button><button class="btn tiny" data-pact="kick" data-name="${esc(p)}">Kick</button><button class="btn tiny danger" data-pact="ban" data-name="${esc(p)}">Ban</button></span></div>`).join('')
      : '<p class="muted small">Nobody online.</p>')
    : '<p class="muted small">Kick and ban are available while you are hosting.</p>';
  $$('#onlineList [data-pact]').forEach((b) => (b.onclick = () => playerAct(b.dataset.pact, b.dataset.name)));
}

function renderPlayerLists() {
  const row = (name, action) => `<li><span>${esc(name)}</span><button class="btn tiny" data-pact="${action}" data-name="${esc(name)}">Remove</button></li>`;
  $('#wlList').innerHTML = cfg.whitelist.length ? cfg.whitelist.map((n) => row(n, 'whitelist-remove')).join('') : '<li class="empty">Empty</li>';
  $('#opList').innerHTML = cfg.ops.length ? cfg.ops.map((n) => row(n, 'deop')).join('') : '<li class="empty">No operators</li>';
  $$('.list [data-pact]').forEach((b) => (b.onclick = () => playerAct(b.dataset.pact, b.dataset.name)));
}

function playerAct(action, name) {
  quiet(act('player', { action, name }).then(() => {
    toast(`${action.replace('-', ' ')} ${name} ✓`);
    setTimeout(loadConfig, S.hosting ? 1500 : 0);
  }));
}
$$('[data-padd]').forEach((f) => (f.onsubmit = (e) => {
  e.preventDefault();
  const input = f.querySelector('input');
  playerAct(f.dataset.padd, input.value.trim());
  input.value = '';
}));

$('#savePropsBtn').onclick = () => quiet(act('server-config', { properties: collectProps($('#cfgProps')) })
  .then((r) => { toast(r.restartNeeded ? 'Saved. Press Restart on Home to apply.' : 'Saved — used next time anyone hosts.'); loadConfig(); }));

$('#saveRuntimeBtn').onclick = () => {
  const v = $('#rtVersion').value;
  if (cfg.world && v !== cfg.world.mcVersion && !confirm(`Change Minecraft ${cfg.world.mcVersion} → ${v}?\n\nUpgrading is one-way. All mods must support ${v}, and every player needs ${v}.`)) return;
  quiet(act('server-config', { world: { mcVersion: v, loaderVersion: $('#rtLoader').value.trim(), memoryMB: $('#rtMemory').value, autosaveMinutes: $('#rtAutosave').value, githubMinutes: $('#rtGithub').value } })
    .then((r) => { toast(r.restartNeeded ? 'Saved. Press Restart on Home to apply.' : 'Saved.'); loadConfig(); }));
};

$('#localForm').onsubmit = (e) => {
  e.preventDefault();
  const f = e.target;
  const patch = { playerName: f.playerName.value, addressOverride: f.addressOverride.value };
  if (f.repoUrl.value.trim() !== (S.settings.repoUrl || '')) patch.repoUrl = f.repoUrl.value;
  if (f.token.value === '-') patch.token = '';
  else if (f.token.value) patch.token = f.token.value;
  quiet(act('settings', patch).then(() => toast('Saved')));
};

$('#copyRoomCode').onclick = (e) => copyCode(e.target);
$('#leaveRoom').onclick = () => {
  if (confirm('Leave this room on this computer?\n\nThe world stays in the room for your friends. You can join again with the code.')) quiet(act('room/leave').then(() => setPage('home')));
};

// ---------------------------------------------------------------- misc
$('#refreshBtn').onclick = () => quiet(act('refresh').then(() => { toast('Up to date'); if (page === 'config') loadConfig(); }));
$('#publishBtn').onclick = () => quiet(act('publish'));
$$('[data-open]').forEach((b) => (b.onclick = () => quiet(act('open-folder', { which: b.dataset.open }))));

// ---------------------------------------------------------------- live updates
function connect() {
  const es = new EventSource(`/api/events?t=${TOKEN}`);
  es.addEventListener('state', (e) => { S = JSON.parse(e.data); render(); });
  es.addEventListener('history', (e) => { consoleEl.innerHTML = ''; addLogs(JSON.parse(e.data)); });
  es.addEventListener('log', (e) => addLogs([JSON.parse(e.data)]));
  es.onerror = () => { es.close(); setTimeout(connect, 2000); };
}
connect();
setInterval(() => { lastHero = ''; render(); }, 15000); // refresh "x min ago"
