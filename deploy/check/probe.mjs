import assert from 'node:assert/strict';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import tls from 'node:tls';
import { publicHost } from './target.mjs';

const remote = publicHost(process.argv.slice(2));
const port = remote ? 443 : Number(process.env.SENDIE_PORT);
const host = remote ?? (process.env.SENDIE_HOST || 'localhost');
const authority = port === 443 ? host : `${host}:${port}`;
const group = 'X25519MLKEM768';
const options = {
  host: remote ?? '127.0.0.1', port, servername: host, rejectUnauthorized: true,
  ...(!remote && { ca: fs.readFileSync('/trust/ca.pem') }),
  minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3', ecdhCurve: group,
};

function get(path, { headers = {}, method = 'GET' } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      ...options, method, path, agent: false, headers: { Host: authority, ...headers },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve({
        code: res.statusCode, headers: res.headers, body: Buffer.concat(chunks),
      }));
    });
    req.setTimeout(5000, () => req.destroy(Error('HTTP timeout')));
    req.on('error', reject);
    req.end();
  });
}

// Read to close, including post-handshake TLS 1.3 tickets. Assert an actual
// TLS alert on negative probes, not merely DNS, connect, or client setup errors.
function handshake(overrides = {}) {
  return new Promise((resolve, reject) => {
    let protocol, negotiatedGroup, reused, session;
    let tickets = 0;
    const sock = tls.connect({ ...options, ...overrides });
    sock.setTimeout(5000, () => sock.destroy(Error('TLS timeout')));
    sock.on('session', () => { tickets++; });
    sock.once('secureConnect', () => {
      protocol = sock.getProtocol();
      negotiatedGroup = sock.getEphemeralKeyInfo()?.name;
      reused = sock.isSessionReused();
      session = sock.getSession();
      sock.write(`GET /health HTTP/1.1\r\nHost: ${authority}\r\nConnection: close\r\n\r\n`);
    });
    sock.on('data', () => {});
    sock.once('error', reject);
    sock.once('end', () => resolve({ protocol, negotiatedGroup, reused, tickets, session }));
  });
}

const hs = await handshake();
assert.equal(hs.protocol, 'TLSv1.3');
if (hs.negotiatedGroup) assert.equal(hs.negotiatedGroup.toUpperCase(), group.toUpperCase());
assert.equal(hs.reused, false);
assert.equal(hs.tickets, 0, '0-RTT and PSK resumption require a ticket; none may be issued');
assert.equal((await handshake({ session: hs.session })).reused, false);
for (const curve of ['X25519', 'prime256v1', 'SecP256r1MLKEM768', 'MLKEM768']) {
  await assert.rejects(handshake({ ecdhCurve: curve, session: hs.session }), /alert handshake failure/i);
}
await assert.rejects(handshake({ minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2', ecdhCurve: 'X25519' }),
  /alert protocol version/i);
await assert.rejects(handshake({ servername: 'other.invalid' }), /unrecognized name/i);
await assert.rejects(handshake({ ca: [] }), /issuer certificate|self.signed|unable to verify/i);
assert.equal(JSON.parse((await get('/health')).body).status, 'healthy');
console.log(`${process.version}/OpenSSL ${process.versions.openssl}: trusted TLS 1.3 ${group}, no tickets; classical, TLS 1.2, wrong SNI and wrong trust refused.`);
if (remote || process.argv.includes('--published-only')) {
  const raw = await new Promise((resolve, reject) => {
    const sock = net.connect(port, options.host, () =>
      sock.write(`GET / HTTP/1.1\r\nHost: ${authority}\r\nConnection: close\r\n\r\n`));
    let reply = '';
    sock.setTimeout(5000, () => sock.destroy(Error('cleartext probe timeout')));
    sock.on('data', chunk => { reply += chunk.toString('latin1'); });
    sock.once('error', reject);
    sock.once('end', () => resolve(reply));
  });
  assert.match(raw, /^HTTP\/1\.[01] 400 /);
  assert.doesNotMatch(raw, /id="root"/);
  if (!remote) process.exit(0);
}

// Only the enforcing listener may bind non-loopback in the service namespace.
const interfaces = remote ? [] : Object.values(os.networkInterfaces()).flat().filter(a => a.family === 'IPv4' && !a.internal);
if (!remote) assert.ok(interfaces.length > 0);
for (const iface of interfaces) {
  await assert.rejects(new Promise((resolve, reject) => {
    const sock = net.connect(8080, iface.address);
    sock.setTimeout(3000, () => sock.destroy(Error('origin probe timeout')));
    sock.once('error', reject);
    sock.once('connect', () => { sock.destroy(); resolve(); });
  }), { code: 'ECONNREFUSED' });
}
assert.equal((await get('/', { headers: { Host: 'other.invalid' } })).code, 421);
assert.equal((await get('/api/auth/me', { headers: { Origin: 'https://other.invalid' } })).code, 403);
const page = await get('/v3/s/edge-check');
assert.equal(page.code, 200);
assert.match(page.body.toString(), /id="root"/);
const paths = ['/pq-v2/worker.js', '/pq-v2/tls.mjs', '/pq-v2/tls.wasm'];
const assets = await Promise.all(paths.map(p => get(p)));
for (const [index, res] of [page, ...assets].entries()) {
  assert.equal(res.code, 200);
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  const csp = res.headers['content-security-policy'];
  assert.doesNotMatch(csp, /'unsafe-eval'/);
  assert.equal(csp.includes("'wasm-unsafe-eval'"), index === 1);
}
assert.match(page.headers['content-security-policy'], /worker-src 'self';/);
assert.match(assets[0].headers['content-type'], /javascript/);
assert.match(assets[1].headers['content-type'], /javascript/);
assert.equal(assets[2].headers['content-type'], 'application/wasm');
assert.deepEqual([...assets[2].body.subarray(0, 4)], [0, 97, 115, 109]);
const bundle = page.body.toString().match(/src="(\/assets\/[^"]+\.js)"/)?.[1];
assert.ok(bundle, 'real Vite bootstrap');
assert.match((await get(bundle)).headers['cache-control'], /immutable/);
for (const [path, marker] of [['/LICENSE.txt', 'Sendie contributors'], ['/THIRD-PARTY-NOTICES.txt', 'StreamSaver']]) {
  const notice = await get(path);
  assert.equal(notice.code, 200);
  assert.match(notice.headers['content-type'], /^text\/plain\b/);
  assert.ok(notice.body.toString().includes(marker), `missing distribution notice at ${path}`);
}
assert.equal((await get('/pq-v2/missing.js')).code, 404);
assert.equal((await get('/assets/missing.js')).code, 404);
assert.equal(JSON.parse((await get('/api/health')).body).status, 'healthy');
const ice = JSON.parse((await get('/api/ice-servers')).body);
if (remote) {
  assert.ok(Array.isArray(ice) && ice.every(s => Array.isArray(s.urls) && s.urls.length &&
    s.urls.every(url => typeof url === 'string' && /^stuns?:[a-z0-9.:[\]-]+$/i.test(url)) &&
    !s.credential && !s.username), 'public STUN discovery only');
} else assert.deepEqual(ice, []);
assert.equal((await get('/api/v3/sessions', { method: 'POST' })).code, 401);
for (const path of ['/api/sessions', '/hubs/signaling/negotiate', '/api/v2/sessions', '/hubs/v2/signaling/negotiate']) {
  assert.equal((await get(path, { method: 'POST' })).code, 404, 'retired route must not be usable');
}
const auth = await get('/api/auth/login', {
  headers: { 'X-Forwarded-Proto': 'http', 'X-Forwarded-Host': 'other.invalid' },
});
assert.equal(auth.code, 302);
const challenge = new URL(auth.headers.location);
assert.equal(challenge.protocol, 'https:');
assert.equal(challenge.hostname, 'discord.com');
assert.equal(challenge.searchParams.get('redirect_uri'), `https://${authority}/signin-discord`);
assert.ok(auth.headers['set-cookie']?.some(c => /;\s*secure/i.test(c) && /;\s*httponly/i.test(c)));
// Invalid state must reach the OAuth handler, never SPA fallback or a provider.
const callback = await get('/signin-discord?error=access_denied&state=local-invalid');
assert.equal(callback.code, 400);
assert.doesNotMatch(callback.body.toString(), /id="root"|local-invalid/);
console.log('SPA, CSP, MIME, cache, origin isolation, production health, v3 API, legacy retirement and OAuth challenge/callback passed. No OAuth provider contacted.');
