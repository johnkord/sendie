import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { api, hub, nativeWarningText, observeSocket, readInvite, waitAdmission } from './admission.mjs';
import { observeBrowser } from './instrument.mjs';

export const timeout = Number(process.env.FULL_APP_TIMEOUT_MS || 20000);
export const button = (page, name) => page.getByRole('button', { name, exact: true });
export const confirmed = page => page.getByTestId('peer-confirmed');
export const upload = page => page.locator('input[type=file][multiple]');
export const inviteField = page => page.locator('input[readonly][value*="/v3/s/"]');
export const snapshot = page => page.evaluate(() => window.__fullAppObservation.snapshot());
export const markers = (page, ...values) => page.evaluate(m => window.__fullAppObservation.addMarkers(m), values);
export const unique = prefix => `full-app-${prefix}-${randomUUID()}`;
export const check = message => console.log(`    ✓ ${message}`);
export const waitCount = (page, n) => page.waitForFunction(n => document.querySelectorAll('[data-testid=peer-confirmed]').length === n, n);

export function inspected(promise) {
  const limit = Promise.withResolvers();
  const timer = setTimeout(() => limit.reject(new Error('Timed out inspecting real browser HTTP traffic')), timeout);
  return Promise.race([promise, limit.promise]).finally(() => clearTimeout(timer));
}

function resourceClass(url) {
  let path;
  try { path = new URL(url).pathname; } catch { return 'no-source'; }
  if (path === hub || path === `${hub}/negotiate`) return 'hub';
  if (path === api) return 'create';
  if (path.startsWith('/api/admin/')) return 'admin API';
  if (path === '/api/auth/me') return 'auth API';
  if (path === '/api/ice-servers') return 'ICE API';
  if (path.startsWith('/assets/')) return 'SPA asset';
  if (path.startsWith('/pq-v2/')) return 'provider';
  if (/^\/(?:v[23]\/)?s\//.test(path)) return 'room document';
  return 'other';
}
export function fixtureData() {
  const marker = unique('file-payload');
  const file = randomBytes(160 * 1024 + 137);
  for (let offset = 0; offset + marker.length < file.length; offset += 4096) file.write(marker, offset);
  return { file, marker, name: `${unique('file')}.bin` };
}

export async function captureAuthResponse(route, audit, captured) {
  // Make the original anonymous GET once, with its actual cookies and no redirects.
  // Chromium can discard an unread challenge on navigation. Audit the real upstream
  // bytes before delivering those same bytes and status to this specific request.
  const response = await route.fetch({ maxRedirects: 0 });
  try {
    const bytes = await response.body();
    audit.observe('HTTP response', JSON.stringify(response.headers()), 'chrome auth upstream headers');
    audit.observe('HTTP response', bytes, 'chrome auth upstream body');
    if (response.status() === 401) captured.set(route.request(), bytes.length);
    await route.fulfill({ response, body: bytes });
  } finally { await response.dispose(); }
}

export function createDriver(browsers, engines, info) {
  const { origin, hostTicket, memberTicket, audit } = info;
  const endpoints = [], pending = new Set();
  function track(promise) {
    pending.add(promise);
    promise.then(() => pending.delete(promise), () => pending.delete(promise));
  }
  async function peer(role, options = {}) {
    const index = role === 'host' ? 0 : 1;
    const context = await browsers[index].newContext({ acceptDownloads: true, serviceWorkers: 'allow' });
    const engine = engines[index];
    // Firefox may present a native site-storage prompt in persist(). Grant it
    // at the browser layer; real origin-scoped OPFS writes still execute.
    if (engine === 'firefox') await context.grantPermissions(['persistent-storage'], { origin });
    if (role === 'host' || role === 'member') {
      await context.addCookies([{ name: 'fixture-host', value: role === 'host' ? hostTicket : memberTicket,
        url: origin, httpOnly: true, sameSite: 'Strict' }]);
      if (role === 'host' && engine === 'chrome') await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
    } else {
      assert.equal((await context.cookies()).length, 0, 'guest context must start anonymous');
    }
    const capturedAuth = new WeakMap();
    const e = { role, origin, audit, context, page: null, engine, joinedId: '', v3Hub: 0, oldHub: 0, probe: 0,
      admissions: [], events: new EventEmitter(), rotations: 0, invalidHubFrames: 0, manualUi: false,
      auditErrors: new Set(), nativeLocations: 0, emptyAuth: 0,
      secretInQuery: 0, expectedDialogs: [], dialogs: 0, unexpectedDialogs: 0, downloads: 0, pageErrors: 0,
      failures: [], outside: 0, workerRequestsBlocked: 0, wasmPolicyApplied: 0 };
    endpoints.push(e);
    const httpError = (op, url, err) => {
      const category = [['discarded', /evicted|no resource|not found|no data|unknown request/i],
        ['closed', /closed|destroyed/i], ['interrupted', /abort|interrupt|NS_BINDING/i],
        ['empty', /body is unavailable|no body/i]].find(([, re]) => re.test(err?.message ?? ''))?.[0] ?? 'other';
      e.auditErrors.add(`${e.engine} ${op} ${resourceClass(url)} ${category}`);
    };
    await context.addInitScript(observeBrowser, { missingTransform: !!options.missingTransform });
    await context.route('**/*', async route => {
      const u = new URL(route.request().url());
      if (['http:', 'https:'].includes(u.protocol) && u.origin !== origin) { e.outside++; return route.abort(); }
      if (u.pathname.startsWith('/probe/')) { e.probe++; return route.abort(); }
      if (engine === 'chrome' && role !== 'host' && role !== 'member' && u.href === `${origin}/api/auth/me` &&
          route.request().method() === 'GET') {
        try { await captureAuthResponse(route, audit, capturedAuth); }
        catch (err) { httpError('auth upstream capture', u.href, err); await route.abort().catch(() => {}); }
        return;
      }
      if (options.blockWorker && u.pathname === '/pq-v2/worker.js') { e.workerRequestsBlocked++; return route.abort(); }
      if (options.blockWasm && u.pathname === '/pq-v2/worker.js') {
        const response = await route.fetch();
        const headers = response.headers();
        // Change only the native worker's execution policy, not its bytes.
        headers['content-security-policy'] = "default-src 'self'; script-src 'self'; connect-src 'self'";
        e.wasmPolicyApplied++;
        return route.fulfill({ response, headers });
      }
      return route.continue();
    });
    e.page = await context.newPage();
    const p = e.page;
    p.setDefaultTimeout(timeout); p.setDefaultNavigationTimeout(timeout);
    context.on('request', req => {
      const u = new URL(req.url());
      if (!['http:', 'https:'].includes(u.protocol)) return;
      if (u.pathname.startsWith('/hubs/') && u.pathname !== hub && !u.pathname.startsWith(`${hub}/`)) e.oldHub++;
      if (['k', 'a', 'h'].some(key => u.searchParams.has(key))) e.secretInQuery++;
      // A navigation's client-side fragment is not part of the HTTP request target.
      const resource = `${engine} ${resourceClass(u.href)}`;
      audit.observe('URL', u.origin + u.pathname + u.search, resource);
      audit.observe('HTTP request', req.postDataBuffer(), `${resource} body`);
      track(req.allHeaders().then(headers => audit.observe('HTTP request', JSON.stringify(headers), `${resource} headers`),
        err => httpError('request headers', req.url(), err)));
    });
    p.on('websocket', ws => observeSocket(e, ws));
    context.on('response', response => {
      const path = new URL(response.url()).pathname;
      const resource = `${engine} ${resourceClass(response.url())}`;
      track(response.allHeaders().then(h => audit.observe('HTTP response', JSON.stringify(h), `${resource} headers`),
        err => httpError('response headers', response.url(), err)));
      if (!path.startsWith('/api/') && !path.startsWith('/hubs/')) return;
      if (response.status() < 200 || response.status() === 204 || response.status() >= 300 && response.status() < 400) return;
      if (response.status() === 401 && capturedAuth.has(response.request())) {
        if (capturedAuth.get(response.request()) === 0) e.emptyAuth++;
        capturedAuth.delete(response.request());
        return; // Exact delivered body was already audited, including a nonempty challenge.
      }
      track(response.body().then(bytes => {
        audit.observe('HTTP response', bytes, `${resource} body`);
        if (path === `${hub}/negotiate` && response.ok()) {
          // Public identifier for the visible moderation target, never used to authorize a peer.
          e.joinedId = JSON.parse(bytes.toString()).connectionId || '';
        }
      }).catch(err => httpError(`response body ${response.status()}`, response.url(), err)));
    });
    p.on('download', () => e.downloads++);
    p.on('pageerror', err => { e.pageErrors++; audit.observe('log', err.stack || err.message, `${engine} page error`); });
    context.on('console', msg => {
      const text = msg.text(), args = msg.args(), location = msg.location();
      const checked = nativeWarningText(text, { engine, origin, level: msg.type(), args: args.length, location });
      const native = checked !== text;
      if (native) e.nativeLocations++;
      const source = `${engine} ${native ? 'native warning' : 'console'} ${resourceClass(location.url)}`;
      audit.observe('log', checked, `${source} text`);
      if (text === 'full-app:manual-verification-ui') e.manualUi = true;
      // Chromium abbreviates logged objects in text(); also check their actual values.
      for (const arg of args) track(arg.jsonValue().then(value => audit.observe('log',
        JSON.stringify(native && value === text ? checked : value), `${source} argument`)).catch(() => {}));
      if (!['error', 'warning'].includes(msg.type())) return;
      // Preserve categories only. Never print SignalR URLs, SDP, errors or invitations.
      for (const part of ['WebAssembly', 'CSP', 'ICE connection', 'fingerprint', 'verification failed',
        'SecurityError', 'NotAllowedError', 'OperationError', 'DataError', 'watch party', 'transfer failed',
        'signaling connection', 'SFrame', 'TLS', 'transform', 'autoplay']) {
        if (text.toLowerCase().includes(part.toLowerCase()) && !e.failures.includes(part)) e.failures.push(part);
      }
    });
    p.on('dialog', async dialog => {
      e.dialogs++;
      const i = e.expectedDialogs.findIndex(d => d.matches(dialog.message()));
      if (i < 0) { e.unexpectedDialogs++; await dialog.dismiss().catch(() => {}); return; }
      const [wanted] = e.expectedDialogs.splice(i, 1);
      try { if (wanted.accept) await dialog.accept(); else await dialog.dismiss(); wanted.resolve(); }
      catch (err) { wanted.reject(err); }
    });
    return e;
  }
  return { origin, peer, endpoints, audit,
    async close() { await Promise.all(endpoints.map(e => e.context.close())); },
    async assertClean() {
      for (const e of endpoints) {
        assert.equal(e.probe, 0, 'production UI requested a probe asset');
        assert.equal(e.oldHub, 0, 'legacy signaling fallback');
        assert.equal(e.secretInQuery, 0, 'a request carried an invitation parameter in its query');
        assert.equal(e.invalidHubFrames, 0, 'unexpected signaling frame or JoinSession arguments');
        assert.equal(e.manualUi, false, 'a manual verification control appeared during the journey');
        assert.equal(e.outside, 0, 'production page requested a non-fixture origin');
        assert.equal(e.pageErrors, 0, 'uncaught exception in the SPA');
        assert.equal(e.unexpectedDialogs, 0, 'unexpected product confirmation or error dialog');
        if (!e.page.isClosed()) {
          const { wire, prematurePlayback, manualUi } = await snapshot(e.page);
          assert.equal(manualUi, false, 'peer verification form rendered');
          assert.equal(wire.wrongLabel + wire.textWrites, 0, 'unexpected data-channel protocol or unprotected text write');
          assert.equal(wire.markerSeen, false, 'a known content marker reached the RTC data channel in plaintext');
          assert.equal(prematurePlayback, 0, 'remote media bound to a playback element before its first authenticated frame');
        }
      }
      await inspected(Promise.allSettled([...pending]));
      const errors = endpoints.flatMap(e => [...e.auditErrors]);
      assert.ok(!errors.length, `could not inspect HTTP traffic: ${errors.join(', ')}`);
      audit.assertClean();
      const count = endpoints.reduce((n, e) => n + e.nativeLocations, 0);
      if (count) check(`audited ${count} Firefox native warning(s) separately from their document-location fragments`);
      const empty = endpoints.reduce((n, e) => n + e.emptyAuth, 0);
      if (empty) check(`verified ${empty} empty anonymous Chromium auth response(s) from actual loopback bytes`);
    } };
}

export function expectDialog(endpoint, matches, accept = true) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Expected product consent dialog did not appear')), timeout);
    endpoint.expectedDialogs.push({ matches, accept, resolve: () => { clearTimeout(timer); resolve(); },
      reject: e => { clearTimeout(timer); reject(e); } });
  });
}

export async function createRoom(host, origin) {
  const p = host.page;
  if (p.url() !== `${origin}/`) await p.goto(`${origin}/`);
  const since = host.admissions.length;
  host.audit.beginInvite();
  const [response] = await Promise.all([
    p.waitForResponse(r => new URL(r.url()).pathname === api && r.request().method() === 'POST'),
    button(p, 'Create new session').click(),
  ]);
  assert.equal(response.status(), 201, 'real Create API did not return Created');
  const created = await response.json();
  assert.equal(created.protocolVersion, 3);
  assert.ok(created.id && created.secret);
  const location = new URL(response.headers().location, origin);
  assert.ok(location.origin === origin && location.pathname === `/v3/s/${created.id}` && !location.hash && !location.search,
    'the public Location header must not include the room secret');
  await p.getByText('Host controls', { exact: true }).waitFor();
  const field = inviteField(p), value = await field.inputValue();
  const invite = readInvite(value, origin);
  host.audit.remember(invite);
  assert.ok(invite.id === created.id && invite.k === created.secret && value === p.url(), 'created room and share control must match');
  const admission = await waitAdmission(host, invite, since, true, timeout);
  assert.equal(admission.host, true, 'real admission did not recognize the creating host');
  if (host.engine === 'chrome') {
    await p.getByTitle('Copy session link to clipboard').click();
    assert.ok(await p.evaluate(expected => navigator.clipboard.readText().then(text => text === expected), value),
      'actual clipboard must contain the complete invitation');
  } else {
    await field.click();
    assert.ok(await field.evaluate(el => el.value.slice(el.selectionStart, el.selectionEnd) === el.value),
      'select-to-copy should include the complete invitation');
  }
  return value;
}

export async function join(e, link, { success = true, beforeAdmission, paste = false } = {}) {
  const invite = readInvite(link, e.origin);
  e.audit.remember(invite);
  const since = e.admissions.length;
  const reached = Promise.withResolvers(), release = Promise.withResolvers();
  if (beforeAdmission) {
    await e.page.route(`**${hub}/negotiate*`, async route => {
      reached.resolve();
      await release.promise;
      await route.continue();
    }, { times: 1 });
  }
  try {
    if (paste) {
      await e.page.getByRole('textbox', { name: /invite link/i }).fill(link);
      await button(e.page, 'Join session').click();
    } else await e.page.goto(link, { waitUntil: 'domcontentloaded' }); // No click, pin input or confirmation.
    if (beforeAdmission) {
      const timer = setTimeout(() => reached.reject(new Error('No real negotiation reached the admission gate')), timeout);
      try { await reached.promise; } finally { clearTimeout(timer); }
      assert.equal(e.admissions.length, since, 'a new admission bypassed delayed negotiation');
      await beforeAdmission();
    }
  } finally { release.resolve(); }
  const admission = await waitAdmission(e, invite, since, success, timeout);
  if (success) assert.equal(admission.host, false, 'guest obtained host admission');
  assert.equal(await e.page.getByText('Host controls', { exact: true }).count(), 0, 'guest acquired host controls');
  return admission;
}

export async function protectedMesh(...endpoints) {
  const expected = endpoints.length - 1;
  await Promise.all(endpoints.map(e => waitCount(e.page, expected)));
  for (const e of endpoints) {
    const cards = e.page.getByTestId('peer-verification');
    assert.equal(await cards.count(), expected, 'wrong peer roster size');
    for (const card of await cards.all()) {
      const status = confirmed(card);
      assert.equal(await status.count(), 1);
      assert.equal((await status.innerText()).trim(), 'Encrypted · joined by invite');
    }
    const state = await snapshot(e.page);
    const profiles = state.workers.filter(w => w.ready && !w.closed).map(w => w.profile);
    assert.equal(state.livePCs, expected, 'missing or extra pairwise RTC connection');
    assert.equal(profiles.length, expected, 'each peer must have a real, ready protected worker');
    for (const profile of profiles) {
      assert.equal(profile?.protocol, 'TLSv1.3');
      assert.equal(profile.group, 'X25519MLKEM768');
      assert.equal(profile.cipher, 'TLS_AES_256_GCM_SHA384');
      assert.equal(profile.signature?.toLowerCase().replace(/-/g, ''), 'mldsa65');
      assert.equal(profile.sframe, 'AES_GCM_256_SHA512');
    }
  }
}
// Installed only on the reconnecting guest. Refuse resumption of that one socket
// so SignalR must negotiate and join again, even with stateful reconnect enabled.
function interruptibleSignaling(hub) {
  let current, interrupted;
  window.WebSocket = class extends WebSocket {
    constructor(url, ...args) {
      if (url === interrupted) throw new DOMException('Signaling connection interrupted', 'NetworkError');
      super(url, ...args);
      if (new URL(this.url).pathname === hub) current = this;
    }
  };
  window.interruptGuestSignaling = () => {
    if (current?.readyState !== WebSocket.OPEN) throw new Error('Guest signaling is not connected');
    interrupted = current.url;
    current.close();
  };
}

export async function startPendingCamera(page) {
  const permission = await page.evaluateHandle(() => {
    const devices = navigator.mediaDevices, capture = devices.getUserMedia.bind(devices);
    const pending = { grant: null, track: null };
    devices.getUserMedia = async options => {
      devices.getUserMedia = capture;
      await new Promise(resolve => { pending.grant = resolve; });
      const stream = await capture(options);
      [pending.track] = stream.getVideoTracks();
      return stream;
    };
    return pending;
  });
  await button(page, 'Start camera').click();
  await page.waitForFunction(pending => !!pending.grant, permission);
  return permission;
}

export async function twoPeers(driver, { interruptGuest = false } = {}) {
  const [a, b] = await Promise.all([driver.peer('host'), driver.peer('guest')]);
  if (interruptGuest) await b.page.addInitScript(interruptibleSignaling, hub);
  const link = await createRoom(a, driver.origin);
  await join(b, link);
  await protectedMesh(a, b);
  return { a, b, link };
}
export async function chat(from, receivers, text) {
  await markers(from.page, text);
  await from.page.getByPlaceholder('Message. Enter to send.').fill(text);
  await button(from.page, 'Send').click();
  await Promise.all(receivers.map(e => e.page.getByText(text, { exact: true }).waitFor()));
}
export function assertEncryptedDelta(before, after, minBytes) {
  assert.ok(after.wire.bytes - before.wire.bytes > minBytes, 'expected application traffic did not reach the RTC channel');
  assert.ok(after.wire.tlsWrites > before.wire.tlsWrites, 'no TLS application-data records observed');
  assert.equal(after.wire.otherWrites, before.wire.otherWrites, 'non-TLS outer write while sending confirmed content');
  assert.equal(after.wire.textWrites + after.wire.wrongLabel, 0);
  assert.equal(after.wire.markerSeen, false, 'plaintext marker found on RTC channel');
}
export function fileOffer(endpoint, name, bytes, mimeType = 'application/octet-stream') {
  return upload(endpoint.page).setInputFiles({ name, mimeType, buffer: bytes });
}
export async function exactDownload(download, bytes, name) {
  assert.equal(download.suggestedFilename(), name);
  assert.equal(await download.failure(), null);
  const chunks = [];
  for await (const chunk of await download.createReadStream()) chunks.push(chunk);
  assert.ok(Buffer.concat(chunks).equals(bytes), 'actual browser download differs from the selected bytes');
}
