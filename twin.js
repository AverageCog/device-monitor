'use strict';
// An optional, read-only export, never a static directory or a second listener.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { isValidId } = require('./security');
const { readBytes } = require('./transport');

const files = new Map([
  ['/twin/', ['twin.html', 2 << 20]],
  ['/api/twin/snapshot', ['snapshot.json', 4 << 20]],
  ['/api/twin/history', ['history.json', 16 << 20]],
]);

async function readExport(dir, name, limit) {
  const target = path.join(dir, name);
  // Recheck the directory and leaf on every read: the publisher can replace files.
  if (await fs.promises.realpath(dir) !== dir) throw Error();
  const stat = await fs.promises.lstat(target);
  if (!stat.isFile() || stat.size > limit || stat.nlink !== 1) throw Error();
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const file = await fs.promises.open(target, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const opened = await file.stat();
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) throw Error();
    const bytes = await readBytes(file.createReadStream({autoClose:false, end:limit}), limit);
    if (!bytes.length || bytes.length !== opened.size) throw Error();
    return new TextDecoder('utf-8', {fatal:true}).decode(bytes);
  } finally { await file.close(); }
}

// Only trust a controlled static HTML export, never a template with interpolated
// telemetry. Browsers normalize CRLF/CR before hashing inline script and style text.
function htmlPolicy(html) {
  // A nonce on a script tag could authorize an external script in srcdoc.
  if (/<script\b[^>]*\b(?:src|href)\s*=/i.test(html)) throw Error();
  const hashes = {script:new Set(), style:new Set()};
  for (const [, tag, text] of html.replace(/\r\n?/g,'\n').matchAll(/<(script|style)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi)) {
    const set = hashes[tag.toLowerCase()];
    set.add("'sha256-" + crypto.createHash('sha256').update(text).digest('base64') + "'");
    if (set.size > 48) throw Error();
  }
  const sources = set => [...set].join(' ') || "'none'";
  return ["default-src 'none'", `script-src ${sources(hashes.script)}`, `style-src ${sources(hashes.style)}`,
    "img-src data:", "connect-src 'self'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'"].join('; ');
}

function overlay(bindings, latest, offlineMs) {
  const samples = {}, now = Date.now();
  for (const [role, id] of bindings) {
    const report = latest(id);
    if (report?.platform !== 'linux') continue;
    const { receivedAt, cpu, memory, power } = report, ageMs = now - receivedAt;
    if (!Number.isFinite(ageMs) || ageMs < 0) continue;
    const sample = samples[role] = {source:'device-monitor', receivedAt, ageMs, fresh:ageMs < offlineMs};
    if (sample.fresh) {
      sample.cpuPct = cpu.usage;
      sample.cpuTempC = cpu.temp;
      sample.memoryPct = memory.total && memory.used != null && memory.used <= memory.total ? 100 * memory.used / memory.total : null;
      sample.cpuPowerW = power?.cpu ?? null; // Reported CPU sensor only, not estimated wall power.
    }
  }
  return samples;
}

function createTwin({ TWIN_DIR, TWIN_NAS_ID, TWIN_PI_ID }) {
  if (!TWIN_DIR || !path.isAbsolute(TWIN_DIR)) return null;
  let dir;
  try {
    if (!fs.lstatSync(path.resolve(TWIN_DIR)).isDirectory()) return null;
    dir = fs.realpathSync(TWIN_DIR);
  } catch { return null; }
  // No guessing from mutable names, hostnames, model strings or report order.
  const bindings = TWIN_NAS_ID === TWIN_PI_ID ? [] :
    Object.entries({nas:TWIN_NAS_ID, pi:TWIN_PI_ID}).filter(([, id]) => isValidId(id));
  return {
    matches: url => files.has(url),
    async read(url, latest, offlineMs) {
      const [name, limit] = files.get(url);
      const text = await readExport(dir, name, limit);
      if (name === 'twin.html') return {body:text, csp:htmlPolicy(text)};
      const data = JSON.parse(text);
      if (name === 'snapshot.json' && data && typeof data === 'object' && !Array.isArray(data)) {
        // Never label a publisher-supplied object as verified hub telemetry.
        if (Object.hasOwn(data, 'deviceMonitor')) throw Error();
        const samples = overlay(bindings, latest, offlineMs);
        if (Object.keys(samples).length) return {body:{...data, deviceMonitor:samples}};
      }
      return {body:text};
    },
  };
}
module.exports = { createTwin };
