import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';

export const api = '/api/v3/sessions';
export const hub = '/hubs/v3/signaling';
const token = /^[\w-]{22}$/;
const fingerprint = k => createHash('sha256').update(k).digest('hex');

export function readInvite(link, origin) {
  const url = new URL(link);
  const id = /^\/v3\/s\/([\w-]{22})$/.exec(url.pathname)?.[1];
  const fields = /^#k=([\w-]{22})&a=([\w-]{43})&h=([a-f0-9]{64})$/.exec(url.hash);
  assert.ok(id && fields && url.origin === origin && !url.search && !url.username && !url.password,
    'expected the canonical, same-origin click-to-join invitation');
  const [, k, a, h] = fields;
  assert.ok(Buffer.from(a, 'base64url').toString('base64url') === a, 'noncanonical browser authorization key');
  return { id, k, a, h };
}

// Gecko's nsIScriptError.message includes its source location in the *value*
// supplied to Juggler, unlike console API calls from the SPA bundle. Normalize
// only this native trailer, cross-checked against Playwright's separate location.
// The warning text, even if it includes the identical URL, is always audited.
export function nativeWarningText(text, { engine, level, args, location, origin }) {
  if (engine !== 'firefox' || level !== 'warning' || args !== 1 || location.lineNumber !== 0 ||
      location.columnNumber !== 1 || !text.startsWith('[JavaScript Warning: "')) return text;
  let url;
  try { url = new URL(location.url); } catch { return text; }
  if (url.origin !== origin || !/^\/(?:v[23]\/)?s\/[\w-]{22}$/.test(url.pathname) || !url.hash) return text;
  const trailer = ` {file: "${location.url}" line: 0}]`;
  if (!text.endsWith(`"${trailer}`)) return text;
  url.hash = '';
  return `${text.slice(0, -trailer.length)} {file: "${url.href}" line: 0}]`;
}

// Match even observations made before Create/rotation displays the invite.
// Never retain observed traffic, credentials, substrings or application records.
export function createAudit() {
  const salt = randomBytes(32), known = new Map(), hints = new Map(), leaks = new Set();
  const digest = bytes => createHash('sha256').update(salt).update(bytes).digest('base64url');
  // Cheap reject filter; a positive always requires the full salted digest.
  const hint = (bytes, i, n) => bytes.readUInt32BE(i) ^ bytes.readUInt32BE(i + n - 4);
  const forbidden = (surface, kind) => kind === 'a' || kind === 'h' ||
    kind === 'k' && ['log', 'HTTP request', 'URL'].includes(surface.split(':')[0]);
  let early;
  function learn(bytes, kind) {
    known.set(digest(bytes), kind);
    if (!hints.has(bytes.length)) hints.set(bytes.length, new Set());
    hints.get(bytes.length).add(hint(bytes, 0, bytes.length));
  }
  function observe(surface, value, classification) {
    if (value == null) return;
    if (classification) surface += `: ${classification}`;
    const binary = Buffer.isBuffer(value), bytes = binary ? value : Buffer.from(value);
    if (early && !early.has(surface)) early.set(surface, new Set());
    function scan(start, end, sizes) {
      for (const n of sizes) for (let i = start; i + n <= end; i++) {
        if (!early && !hints.get(n)?.has(hint(bytes, i, n))) continue;
        const tag = digest(bytes.subarray(i, i + n));
        early?.get(surface).add(tag);
        const kind = known.get(tag);
        if (forbidden(surface, kind)) leaks.add(`${surface} [${kind}]`);
      }
    }
    // Search substrings too (including credentials in a URL, larger string,
    // JSON value, unpadded/padded base64, base64url, or a hex-encoded field).
    for (const run of bytes.toString('latin1').matchAll(/[A-Za-z0-9_+/-]{22,}/g)) {
      scan(run.index, run.index + run[0].length, [22, 43, 64]);
    }
    if (binary) scan(0, bytes.length, [32]);
  }
  return {
    beginInvite() { assert.ok(!early, 'overlapping invitation creation'); early = new Map(); },
    remember({ k, a, h }) {
      learn(Buffer.from(k), 'k');
      for (const [kind, bytes] of [['a', Buffer.from(a, 'base64url')], ['h', Buffer.from(h, 'hex')]]) {
        for (const needle of [bytes, ...[bytes.toString('base64url'), bytes.toString('base64').replace(/=+$/, ''),
          bytes.toString('hex'), bytes.toString('hex').toUpperCase()].map(s => Buffer.from(s))]) {
          learn(needle, kind);
        }
      }
      for (const [surface, tags] of early ?? []) {
        for (const [tag, kind] of known) if (tags.has(tag) && forbidden(surface, kind)) leaks.add(`${surface} [${kind}]`);
      }
      early = undefined;
    },
    observe,
    assertClean() {
      assert.ok(!leaks.size, `invitation material was exposed in ${[...leaks].join(', ')} (values withheld)`);
    },
  };
}

export function observeSocket(e, ws) {
  const u = new URL(ws.url());
  e.audit.observe('URL', u.origin + u.pathname + u.search);
  if (u.host !== new URL(e.origin).host) e.outside++;
  const isRoom = u.pathname === hub;
  if (isRoom) e.v3Hub++;
  else if (u.pathname.startsWith('/hubs/')) e.oldHub++;
  const pending = new Map(), kicks = new Set();
  for (const event of ['framesent', 'framereceived']) ws.on(event, ({ payload }) => {
    e.audit.observe('SignalR frame', payload, `${e.engine} ${event === 'framesent' ? 'sent' : 'received'}`);
    if (!isRoom) return;
    for (const record of payload.toString().split('\x1e').filter(Boolean)) {
      let m;
      try { m = JSON.parse(record); } catch { e.invalidHubFrames++; continue; }
      if (event === 'framesent' && m.type === 1 && m.target?.toLowerCase() === 'joinsession') {
        const args = m.arguments;
        if (!Array.isArray(args) || args.length !== 3 || !token.test(args[0]) || !token.test(args[1]) ||
            args[2] !== 3 || typeof m.invocationId !== 'string') { e.invalidHubFrames++; continue; }
        pending.set(m.invocationId, { id: args[0], keyHash: fingerprint(args[1]) });
      } else if (event === 'framereceived' && m.type === 3 && pending.has(m.invocationId)) {
        e.admissions.push({ ...pending.get(m.invocationId), version: m.result?.protocolVersion,
          success: m.result?.success, host: m.result?.isHost, peers: m.result?.existingPeers?.length });
        pending.delete(m.invocationId);
        e.events.emit('admission');
      } else if (event === 'framesent' && m.type === 1 && m.target?.toLowerCase() === 'kickpeer') {
        kicks.add(m.invocationId);
      } else if (event === 'framereceived' && m.type === 3 && token.test(m.result?.admission)) {
        if (!kicks.delete(m.invocationId)) e.invalidHubFrames++;
        e.rotations++;
      } else if (event === 'framereceived' && m.type === 1 && m.target?.toLowerCase() === 'oninviterotated') {
        e.invalidHubFrames++;
        e.rotations++;
      }
    }
  });
}

export async function waitAdmission(e, { id, k }, since, success, timeout) {
  const keyHash = fingerprint(k), signal = AbortSignal.timeout(timeout);
  for (;;) {
    const result = e.admissions.slice(since).find(r => r.id === id && r.keyHash === keyHash);
    if (result) {
      assert.equal(result.version, 3, 'server returned the wrong room protocol');
      assert.equal(result.success, success, 'unexpected real JoinSession admission result');
      return result;
    }
    try { await once(e.events, 'admission', { signal }); }
    catch { throw new Error('No matching v3 JoinSession completion on the real signaling WebSocket'); }
  }
}
