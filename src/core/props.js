// server.properties <-> object, preserving order and comments on write.
function parseProps(text) {
  const out = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const i = line.indexOf('=');
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).replace(/\\(.)/g, '$1'); // Java .properties unescape
  }
  return out;
}
function writeProps(text, values) {
  const seen = new Set();
  const lines = String(text || '').split(/\r?\n/).filter((l, i, a) => !(i === a.length - 1 && l === '')).map((line) => {
    if (!line || line.startsWith('#')) return line;
    const i = line.indexOf('=');
    if (i <= 0) return line;
    const k = line.slice(0, i).trim();
    seen.add(k);
    return k in values ? `${k}=${clean(values[k])}` : line;
  });
  for (const [k, v] of Object.entries(values)) if (!seen.has(k)) lines.push(`${k}=${clean(v)}`);
  return `${lines.join('\n')}\n`;
}
const clean = (v) => String(v ?? '').replace(/[\r\n]/g, ' ').replace(/\\/g, '\\\\');

module.exports = { parseProps, writeProps };
