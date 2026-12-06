import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { createAudit, readInvite } from './scenarios/admission.mjs';
import { createDriver, inviteField, snapshot, timeout } from './scenarios/driver.mjs';
import { journeys } from './scenarios/journeys.mjs';

import { forwardingBenchmark } from './scenarios/forwarding-benchmark.mjs';

const root = import.meta.dirname;
const args = process.argv.slice(2);
const open = args.includes('--open'), launchSmoke = args.includes('--launch-smoke');
const caseArg = args.find(a => a.startsWith('--cases='));
const benchmark = args.includes('--benchmark-forwarding');
const cases = benchmark ? Object.fromEntries([2, 3].flatMap(count => ['watch', 'file'].map(path =>
  [path + '-' + count, (driver, movie) => forwardingBenchmark(driver, movie, count, path)]))) : journeys;
const selected = open || launchSmoke ? ['launch'] : caseArg?.slice('--cases='.length).split(',') ?? Object.keys(cases);
const engines = args.filter(a => !a.startsWith('--'));
if (!engines.length) engines.push('chrome', benchmark ? 'chrome' : 'firefox');
if (args.includes('--help')) {
  console.log(`node tests/browser/run.mjs [chrome|firefox chrome|firefox] [--open | --launch-smoke | --benchmark-forwarding | --cases=${Object.keys(journeys).join(',')}]`);
  process.exit(0);
}
if (!root || Number(process.versions.node.split('.')[0]) < 24) throw new Error('Run with the project’s Node 24 runtime.');
if ((benchmark && (open || launchSmoke || engines.includes('firefox'))) || engines.length !== 2 || engines.some(e => !['chrome', 'firefox'].includes(e)) ||
    args.some(a => a.startsWith('--') && !['--open', '--launch-smoke', '--benchmark-forwarding'].includes(a) && !a.startsWith('--cases=')) ||
    ((open || launchSmoke) && (caseArg || (open && launchSmoke))) ||
    (!open && !launchSmoke && selected.some(s => !Object.hasOwn(cases, s)))) throw new Error('Invalid engines or cases. See --help.');
const built = resolve(process.env.FULL_APP_DIST || resolve(root, '../../client/dist'));
// Chromium uses UNIX sockets below TMPDIR (108-byte sockaddr limit on Linux).
const scratch = await mkdtemp(join(tmpdir(), 'sendie-room-'));
const dist = join(scratch, 'spa');
const fixtureArtifacts = join(scratch, 'dotnet');
const fixtureDll = join(fixtureArtifacts, 'bin', 'FixtureHost', 'release', 'FixtureHost.dll');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const runFile = promisify(execFile);
let activeHost, current, browsers = [], interrupted = false, clip;
const localEnv = { ...process.env, TMPDIR: scratch, TEMP: scratch, TMP: scratch,
  DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_NOLOGO: 'true' };

async function movie() {
  if (!clip) {
    const path = join(scratch, 'generated.webm');
    await runFile('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
      '-i', benchmark ? 'testsrc2=size=640x360:rate=15' : 'testsrc2=size=160x96:rate=8', '-t', '24', '-an', '-c:v', 'libvpx', '-deadline', 'realtime',
      '-cpu-used', '8', '-threads', '1', '-b:v', benchmark ? '1500k' : '65k', '-fflags', '+bitexact', path], { env: localEnv });
    clip = await readFile(path);
    assert.ok(clip.length > 65536);
  }
  return clip;
}

async function fixture() {
  const audit = createAudit();
  const proc = spawn('dotnet', [fixtureDll, dist],
    { cwd: scratch, env: localEnv, stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = once(proc, 'close');
  // Handle a missing dotnet runtime as well as ordinary exit; never echo a ticket/invitation.
  void exited.catch(() => {});
  proc.stdin.on('error', () => {});
  activeHost = { proc, exited };
  const startupErrors = new Set();
  const observeLog = (line, source) => {
    audit.observe('log', line, source);
    if (!started) {
      for (const code of line.match(/\b(?:[A-Z]\w*Exception|(?:CS|MSB|NETSDK|NU)\d{4})\b/g) ?? []) startupErrors.add(code);
      if (line.includes('requires private parent-process pipes')) startupErrors.add('private pipe unavailable');
      if (line.includes('install or update .NET')) startupErrors.add('required runtime unavailable');
    }
  };
  createInterface({ input: proc.stderr }).on('line', line => observeLog(line, 'fixture stderr'));
  const lines = createInterface({ input: proc.stdout });
  const timer = setTimeout(() => { proc.stdin.end(); proc.kill(); }, 90000);
  const ready = Promise.withResolvers();
  let started = false;
  lines.on('line', line => {
    if (!started && line.startsWith('{')) {
      try {
        const { origin, hostTicket, memberTicket } = JSON.parse(line);
        assert.ok(/^http:\/\/127\.0\.0\.1:\d+$/.test(origin) && hostTicket && memberTicket, 'invalid fixture startup record');
        started = true;
        ready.resolve({ origin, hostTicket, memberTicket, audit });
      } catch { ready.reject(new Error('Invalid private startup record from fixture')); }
    } else observeLog(line, 'fixture stdout');
  });
  lines.on('close', () => {
    if (!started) ready.reject(new Error(`Loopback fixture did not start${startupErrors.size ? ` (${[...startupErrors].join(', ')})` : ''}`));
  });
  try {
    return await ready.promise;
  } finally { clearTimeout(timer); }
}
async function stopFixture() {
  if (!activeHost) return;
  const { proc, exited } = activeHost;
  activeHost = undefined;
  proc.stdin.end();
  const timer = setTimeout(() => proc.kill(), 10000);
  try { await exited.catch(() => {}); } finally { clearTimeout(timer); }
}
async function shutdown() {
  await current?.close().catch(() => {});
  current = undefined;
  await Promise.all(browsers.map(b => b.close().catch(() => {})));
  await stopFixture();
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
  interrupted = true;
  process.exitCode = 1;
  void shutdown();
});

function safeError(error) {
  // Playwright action errors can include full URLs and entered form values.
  if (error?.generatedMessage) return 'Fixture assertion failed (actual and expected values withheld)';
  const lines = String(error?.message ?? error).split('\n').filter(l => !l.includes('<launching>'));
  const important = lines.filter(l => /\b(?:ERROR|FATAL|Timeout|waiting for|process exited|crash|sandbox)\b/i.test(l));
  return [...new Set([lines[0], ...important.slice(0, 4)])].join(' ')
    .replace(/(?:https?|wss?):\/\/\S+/gi, '[url]')
    .replace(/(?:[0-9a-f]{8}\s+){7}[0-9a-f]{8}/gi, '[code]')
    .replace(/[a-z0-9_+/=-]{20,}/gi, '[redacted]').slice(0, 700);
}
async function diagnostics(driver) {
  for (const e of driver?.endpoints ?? []) {
    const s = await snapshot(e.page).catch(() => null);
    const visibleStates = await e.page.evaluate(() => {
      const text = document.body.innerText.toLowerCase();
      return ['waiting for peers', 'does not match', 'failed', 'protected', 'receiving', 'cancelled',
        'waiting for the other', 'worker', 'signaling connection closed', 'session is locked',
        'cannot protect', 'error', 'watch together (follower)', 'sending to viewers', 'receiving from host',
        'pick local file', 'declined', 'loading media', 'unexpected or unconfirmed media receiver',
        'invalid media acknowledgement', 'media key mapping reused', 'peer transport interrupted'].filter(t => text.includes(t));
    }).catch(() => []);
    const alerts = await e.page.getByRole('alert').count().catch(() => 0);
    console.error('   ', e.role, JSON.stringify({
      hub: e.v3Hub, oldHub: e.oldHub, joins: e.admissions.map(r => r.success), manualUi: e.manualUi,
      unexpectedDialogs: e.unexpectedDialogs, errors: e.pageErrors,
      outside: e.outside, diagnostics: e.failures, visibleStates, alerts,
      livePCs: s?.livePCs, wire: s?.wire, storage: s?.storage, rtcErrors: s?.rtcErrors,
      workers: s?.workers.map(w => ({ ready: w.ready, closed: w.closed, failed: w.failed,
        media: w.media.map(f => `${f.direction}:${f.source}`) })),
    }));
    if (s?.livePCs && driver.endpoints.length <= 3) {
      const counters = await e.page.evaluate(() => window.__fullAppObservation.rtpCounters()).catch(() => null);
      console.error('   ', e.role, 'RTP counters:', JSON.stringify(counters));
    }
  }
}

async function openApp({ origin, hostTicket, audit }) {
  const contexts = [];
  try {
    for (const browser of browsers) {
      const ctx = await browser.newContext();
      contexts.push(ctx);
      await ctx.route('**/*', r => {
        const u = new URL(r.request().url());
        return (['http:', 'https:'].includes(u.protocol) && u.origin !== origin) || u.pathname.startsWith('/probe/')
          ? r.abort() : r.continue();
      });
    }
    await contexts[0].addCookies([{ name: 'fixture-host', value: hostTicket, url: origin, httpOnly: true, sameSite: 'Strict' }]);
    const [host, guest] = await Promise.all(contexts.map(ctx => ctx.newPage()));
    await Promise.all([host.goto(origin), guest.goto(origin)]);
    await Promise.all([host.getByRole('button', { name: 'Create new session' }).waitFor(),
      guest.getByRole('heading', { name: 'Authentication required' }).waitFor()]);
    assert.equal(await host.evaluate(() => '__fullAppObservation' in window), false);
    assert.equal(await guest.evaluate(() => '__fullAppObservation' in window), false);
    if (open) {
      console.log('  Create a room in the signed-in window. Paste its invite in the guest window’s address bar.');
      console.log('  Closing either window ends the disposable fixture. No test instrumentation or ticket is exposed.');
      await Promise.race([host.waitForEvent('close', { timeout: 0 }), guest.waitForEvent('close', { timeout: 0 })]);
    } else {
      audit.beginInvite();
      await host.getByRole('button', { name: 'Create new session' }).click();
      await host.getByText('Host controls', { exact: true }).waitFor();
      const link = await inviteField(host).inputValue();
      audit.remember(readInvite(link, origin));
      await guest.goto(link);
      await Promise.all([host, guest].map(p => p.getByTestId('peer-confirmed')
        .filter({ hasText: /^Encrypted · joined by invite$/ }).waitFor({ timeout })));
    }
  } finally { await Promise.all(contexts.map(c => c.close().catch(() => {}))); }
}

try {
  for (const name of ['TMPDIR', 'TEMP', 'TMP']) process.env[name] = scratch;
  // Build under the repository's global.json, not the system SDK selected from a temp directory.
  // Only the compiled host gets private pipes; compiler diagnostics contain no tickets.
  const build = spawn('dotnet', ['build', join(root, 'host', 'FixtureHost.csproj'), '-c', 'Release',
    '--artifacts-path', fixtureArtifacts, '--nologo', '--verbosity', 'quiet'],
  { cwd: root, env: localEnv, stdio: ['ignore', 'inherit', 'inherit'] });
  const [code] = await once(build, 'close');
  if (code !== 0) throw new Error(`Building the loopback fixture failed (exit ${code}).`);
  // Check actual build inputs before starting browsers. The room journey also verifies the wire version.
  // Pin one real build per invocation even if another developer rebuilds
  // client/dist halfway through the engine matrix.
  await readFile(join(built, 'pq-v2/worker.js'));
  await cp(built, dist, { recursive: true });
  const index = await readFile(join(dist, 'index.html'), 'utf8');
  const entry = /<script\b[^>]*\bsrc=["']\/(assets\/[^"']+\.js)["']/.exec(index)?.[1];
  assert.ok(entry, 'no built React entry asset in client/dist/index.html');
  const files = await Promise.all(['index.html', entry, 'pq-v2/worker.js', 'pq-v2/tls.mjs', 'pq-v2/tls.wasm'].map(async name => {
    try { return [name, sha(await readFile(join(dist, name)))]; }
    catch { throw new Error(`Missing client/dist/${name}. Build the production SPA and provider first.`); }
  }));
  const { chromium, firefox } = await import('playwright-core');
  for (const engine of engines) {
    const signals = { headless: !open, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false };
    browsers.push(engine === 'firefox' ? await firefox.launch({ ...signals, firefoxUserPrefs: {
      'media.peerconnection.ice.loopback': true, 'media.peerconnection.ice.force_interface': 'lo',
      'media.peerconnection.ice.obfuscate_host_addresses': false, 'media.autoplay.default': 0,
      'media.autoplay.blocking_policy': 0, 'media.autoplay.block-webaudio': false,
    } }) : await chromium.launch({ ...signals, executablePath: process.env.CHROME_BIN, args: [
      '--autoplay-policy=no-user-gesture-required', '--allow-loopback-in-peer-connection',
      '--disable-features=WebRtcHideLocalIpsWithMdns', '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
    ] }));
  }
  console.log(`Built SPA ${files[1][1].slice(0, 12)} / WASM ${files.at(-1)[1].slice(0, 12)} — ${engines.map((e, i) => `${e} ${browsers[i].version()}`).join(' → ')}; serial loopback cases`);
  for (const name of selected) {
    if (interrupted) break;
    console.log(`  ${name}`);
    let info, passed = false;
    try {
      info = await fixture();
      for (const [path, digest] of files) {
        const r = await fetch(`${info.origin}/${path === 'index.html' ? '' : path}`);
        assert.ok(r.ok && sha(Buffer.from(await r.arrayBuffer())) === digest,
          `fixture did not serve the built product ${path}`);
        if (path.endsWith('.wasm')) assert.match(r.headers.get('content-type') ?? '', /^application\/wasm\b/);
        if (path === 'index.html' || path.endsWith('worker.js')) {
          const policy = r.headers.get('content-security-policy') ?? '';
          assert.ok(/worker-src 'self'/.test(policy) && /script-src 'self' 'wasm-unsafe-eval'/.test(policy) &&
            !policy.includes("'unsafe-eval'") && r.headers.get('referrer-policy') === 'no-referrer', 'unexpected fixture document/worker policy');
        }
      }
      if (name === 'launch') await openApp(info);
      else {
        current = createDriver(browsers, engines, info);
        await cases[name](current, movie);
        await current.assertClean();
      }
      passed = true;
    } catch (e) {
      console.error(`  FAIL ${name}: ${safeError(e)}`);
      await diagnostics(current);
      process.exitCode = 1;
    } finally {
      await current?.close().catch(() => {}); current = undefined;
      await stopFixture();
    }
    try { info?.audit.assertClean(); }
    catch (e) { console.error(`  FAIL ${name}: ${safeError(e)}`); passed = false; process.exitCode = 1; }
    if (passed) console.log(`  PASS ${name}`);
  }
} catch (e) {
  console.error(`Full-app runner: ${safeError(e)}`); process.exitCode = 1;
} finally {
  await shutdown();
  await rm(scratch, { recursive: true, force: true });
}
