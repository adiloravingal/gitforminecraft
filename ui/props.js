// Friendly editor for server.properties. Known keys get proper controls and
// help text; any other key the server writes shows up under "Advanced".
const B = 'bool';
const N = 'number';
const T = 'text';
const opts = (...o) => ({ type: 'select', options: o });

const PROP_GROUPS = [
  {
    id: 'general', title: 'General', fields: [
      ['motd', T, 'Server name', 'Shown in the multiplayer list.', 'Our Minecraft world'],
      ['max-players', N, 'Max players', '', '20'],
      ['gamemode', opts('survival', 'creative', 'adventure', 'spectator'), 'Default game mode', 'For new players.', 'survival'],
      ['difficulty', opts('peaceful', 'easy', 'normal', 'hard'), 'Difficulty', '', 'normal'],
      ['hardcore', B, 'Hardcore', 'One life; dead players become spectators.', 'false'],
      ['force-gamemode', B, 'Force game mode', 'Reset players to the default mode every time they join.', 'false'],
      ['allow-flight', B, 'Allow flight', 'Recommended ON with mods (avoids "flying is not enabled" kicks).', 'true'],
      ['pause-when-empty-seconds', N, 'Pause when empty (seconds)', 'World stops ticking when nobody is online. 0 = never pause.', '60'],
      ['player-idle-timeout', N, 'AFK kick (minutes)', '0 = never kick.', '0'],
    ],
  },
  {
    id: 'world', title: 'World', fields: [
      ['level-seed', T, 'Seed', 'Only used when the world is first generated. Empty = random.', '', { initOnly: true }],
      ['level-type', opts('minecraft:normal', 'minecraft:flat', 'minecraft:large_biomes', 'minecraft:amplified', 'minecraft:single_biome_surface'), 'World type', 'Only used when the world is first generated.', 'minecraft:normal', { initOnly: true }],
      ['generate-structures', B, 'Generate structures', 'Villages, temples, etc. in new chunks.', 'true'],
      ['spawn-protection', N, 'Spawn protection radius', 'Non-ops cannot build this close to spawn. 0 = off.', '0'],
      ['view-distance', N, 'View distance (chunks)', '3–32. Higher = more RAM/CPU for the host.', '10'],
      ['simulation-distance', N, 'Simulation distance (chunks)', 'How far mobs/redstone/crops keep running.', '10'],
      ['max-world-size', N, 'World border radius', 'Max 29999984.', '29999984'],
      ['level-name', T, 'World folder name', 'Changing this starts a different (new) world.', 'world', { advanced: true }],
    ],
  },
  {
    id: 'access', title: 'Players & security', fields: [
      ['white-list', B, 'Whitelist', 'Only whitelisted players can join. Manage the list in the Players tab.', 'false'],
      ['enforce-whitelist', B, 'Kick non-whitelisted', 'Kick online players removed from the whitelist.', 'false'],
      ['online-mode', B, 'Online mode', 'Require real Minecraft accounts. Keep ON unless you know why not.', 'true'],
      ['enforce-secure-profile', B, 'Require signed chat', 'Turn OFF if friends get "invalid profile" kicks.', 'true'],
      ['op-permission-level', opts('1', '2', '3', '4'), 'Operator level', '4 = full control (incl. /stop).', '4'],
      ['hide-online-players', B, 'Hide player list', 'Hide who is online in the server list.', 'false'],
      ['log-ips', B, 'Log IP addresses', '', 'true'],
    ],
  },
  {
    id: 'resources', title: 'Resource pack', fields: [
      ['resource-pack', T, 'Resource pack URL', 'Direct download link to a .zip.', ''],
      ['resource-pack-sha1', T, 'Resource pack SHA-1', 'Optional checksum.', ''],
      ['require-resource-pack', B, 'Require resource pack', 'Players who decline are kicked.', 'false'],
      ['resource-pack-prompt', T, 'Prompt message', '', ''],
    ],
  },
  {
    id: 'perf', title: 'Network & performance', fields: [
      ['server-port', N, 'Port', 'Default 25565. Friends must add :port if you change it.', '25565'],
      ['network-compression-threshold', N, 'Compression threshold', 'Lower uses more CPU, less bandwidth. On Wi-Fi 256 is fine.', '256'],
      ['sync-chunk-writes', B, 'Sync chunk writes', 'Safer saves; turn OFF only if saving lags.', 'true'],
      ['max-tick-time', N, 'Watchdog (ms)', 'Crash the server if one tick takes longer. -1 disables (useful for heavy modpacks).', '60000'],
      ['rate-limit', N, 'Packet rate limit', '0 = off.', '0'],
    ],
  },
];

const KNOWN = new Set(PROP_GROUPS.flatMap((g) => g.fields.map((f) => f[0])));
const SECRET = /password|secret/i;

function escAttr(s) { return String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]); }

function fieldHtml([key, type, label, help, def, flags = {}], value, { initial }) {
  const v = value ?? def;
  const note = flags.initOnly && !initial ? ' <span class="tag">new chunks / new world only</span>' : '';
  let input;
  if (type === B) {
    input = `<label class="switch"><input type="checkbox" data-key="${key}" ${String(v) === 'true' ? 'checked' : ''}><span></span></label>`;
  } else if (typeof type === 'object') {
    const options = type.options.includes(String(v)) ? type.options : [String(v), ...type.options];
    input = `<select data-key="${key}">${options.map((o) => `<option ${o === String(v) ? 'selected' : ''}>${escAttr(o)}</option>`).join('')}</select>`;
  } else {
    input = `<input data-key="${key}" type="${type === N ? 'number' : 'text'}" value="${escAttr(v)}">`;
  }
  return `<div class="field ${type === B ? 'is-bool' : ''}">
    <div class="f-text"><div class="f-label">${escAttr(label)}${note}</div>${help ? `<div class="f-help">${escAttr(help)}</div>` : ''}<code class="f-key">${key}</code></div>
    <div class="f-input">${input}</div></div>`;
}

// Render all groups into `root`. `values` = current properties (may be {} for a new world).
function renderProps(root, values, { initial = false, groups = null } = {}) {
  let html = '';
  for (const g of PROP_GROUPS) {
    if (groups && !groups.includes(g.id)) continue;
    const fields = g.fields.filter((f) => !(initial && f[5] && f[5].advanced));
    html += `<fieldset class="pgroup"><legend>${g.title}</legend>${fields.map((f) => fieldHtml(f, values[f[0]], { initial })).join('')}</fieldset>`;
  }
  if (!initial) {
    const extra = Object.keys(values).filter((k) => !KNOWN.has(k)).sort();
    if (extra.length) {
      html += `<details class="pgroup adv"><summary>Advanced — all other settings (${extra.length})</summary>
        ${extra.map((k) => `<div class="field"><div class="f-text"><code class="f-key strong">${k}</code></div>
          <div class="f-input"><input data-key="${k}" type="${SECRET.test(k) ? 'password' : 'text'}" value="${escAttr(values[k])}"></div></div>`).join('')}
        <div class="field"><div class="f-text"><div class="f-label">Add a setting</div><div class="f-help">key=value, e.g. for a mod that reads server.properties.</div></div>
          <div class="f-input"><input data-newprop placeholder="key=value"></div></div>
      </details>`;
    }
  }
  root.innerHTML = html;
}

function collectProps(root) {
  const out = {};
  root.querySelectorAll('[data-key]').forEach((el) => {
    out[el.dataset.key] = el.type === 'checkbox' ? String(el.checked) : el.value.trim();
  });
  const np = root.querySelector('[data-newprop]');
  if (np && np.value.includes('=')) {
    const i = np.value.indexOf('=');
    out[np.value.slice(0, i).trim()] = np.value.slice(i + 1).trim();
  }
  return out;
}
