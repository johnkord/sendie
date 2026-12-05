import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { candidate as localReceipt } from '../../scripts/release.mjs';
import { checkServerEnv, digest, loadProfile, prepare, repo, signRelease, verifyRelease } from './release.mjs';

const release = 'synthetic-test-only', source = 'f'.repeat(40);
const bytes = m => Buffer.from(JSON.stringify(m));
const cliPath = fileURLToPath(new URL('./release.mjs', import.meta.url));
const example = new URL('./profile.example.json', import.meta.url);
function syntheticImage(bundle, policy, role, revision = 'first') {
  const config = bytes({ os: 'linux', architecture: 'amd64', config: { Labels: { synthetic: `${role}-${revision}` } } });
  const raw = bytes({
    schemaVersion: 2, mediaType: 'application/vnd.oci.image.manifest.v1+json',
    config: { mediaType: 'application/vnd.oci.image.config.v1+json', size: config.length, digest: digest(config) },
    layers: [{ mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip', size: 7, digest: digest(bytes(role)) }],
  });
  writeFileSync(join(bundle, `${role}.manifest.json`), raw);
  writeFileSync(join(bundle, `${role}.config.json`), config);
  return { raw, config: digest(config), ref: `${repo(policy, role)}@${digest(raw)}` };
}
function fixture(t, mockAcr = false) {
  const dir = join(dirname(cliPath), `.sendie-vm-test-${randomUUID()}`), bundle = join(dir, 'bundle');
  mkdirSync(dir, { mode: 0o700 });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(bundle, { mode: 0o700 });
  const profile = join(dir, 'operator-profile.json'), policy = JSON.parse(readFileSync(example));
  if (mockAcr) policy.registry = `fixture${randomUUID().replaceAll('-', '')}.azurecr.io`;
  writeFileSync(profile, bytes(policy), { mode: 0o600 });
  const file = f => join(bundle, f), gate = join(dir, 'separate-local-gate.json');
  const gateway = syntheticImage(bundle, policy, 'gateway'), server = syntheticImage(bundle, policy, 'server');
  const receipt = (g = gateway.config, s = server.config, clean = true, platform = 'linux/amd64') =>
    localReceipt(release, source, clean, platform, g, s);
  writeFileSync(gate, receipt(), { mode: 0o600 });
  const prepareArgs = [profile, release, source, gate, gateway.ref, server.ref, bundle];
  const operator = generateKeyPairSync('ml-dsa-65'), priv = join(dir, 'offline.pem'), trust = join(dir, 'trust.pem');
  writeFileSync(priv, operator.privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
  writeFileSync(trust, operator.publicKey.export({ format: 'pem', type: 'spki' }), { mode: 0o644 });
  const signArgs = [profile, release, source, gate, bundle, priv], verifyArgs = [profile, release, source, bundle, trust];
  return { profile, policy, bundle, file, gate, gateway, server, receipt, prepareArgs, operator, priv, trust, signArgs, verifyArgs };
}

test('actual detached ML-DSA-65 CLI signs only the approved gate and verifies with independent SPKI, offline', t => {
  const f = fixture(t), cli = (...args) => spawnSync(process.execPath, [cliPath, ...args], { encoding: 'utf8' });
  const ok = (...args) => { const r = cli(...args); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  const no = (...args) => { const r = cli(...args); assert.equal(r.status, 1); assert.equal(r.stdout, ''); return r.stderr; };
  ok('prepare', ...f.prepareArgs);
  no('prepare', ...f.prepareArgs);
  chmodSync(f.priv, 0o640);
  no('sign', ...f.signArgs);
  chmodSync(f.priv, 0o600);
  copyFileSync(f.gate, f.file('untrusted-gate.json'));
  no('sign', f.profile, release, source, f.file('untrusted-gate.json'), f.bundle, f.priv);
  copyFileSync(f.priv, f.file('artifact-private.pem'));
  no('sign', ...f.signArgs.slice(0, -1), f.file('artifact-private.pem'));
  ok('sign', ...f.signArgs);
  assert.equal(readFileSync(f.file('release.sig')).length, 3309);
  no('sign', ...f.signArgs);
  ok('verify', ...f.verifyArgs);
  assert.equal(ok('verify-images', ...f.verifyArgs), [f.gateway.ref, f.gateway.config, f.server.ref, f.server.config].join(' '));
  no('admit-host', ...f.verifyArgs, f.policy.vmHostname); // The reserved registry is never a live target.
  no('verify', f.profile, 'not-authorized', source, f.bundle, f.trust);
  no('verify', f.profile, release, '0'.repeat(40), f.bundle, f.trust);
  no('verify', f.profile, release, source, f.bundle, f.priv);
  no('verify', release, source, f.bundle, f.trust);
  copyFileSync(f.trust, f.file('artifact-key.pem'));
  no('verify', f.profile, release, source, f.bundle, f.file('artifact-key.pem'));
  const extraDer = Buffer.concat([f.operator.publicKey.export({ type: 'spki', format: 'der' }), Buffer.from('extra')]);
  writeFileSync(f.trust, `-----BEGIN PUBLIC KEY-----\n${extraDer.toString('base64')}\n-----END PUBLIC KEY-----\n`);
  no('verify', ...f.verifyArgs);
  writeFileSync(f.trust, generateKeyPairSync('ml-dsa-65').publicKey.export({ type: 'spki', format: 'pem' }));
  no('verify', ...f.verifyArgs);
  writeFileSync(f.file('release.json'), 'INVALID-SYNTHETIC-SENSITIVE-MARKER');
  assert.doesNotMatch(no('sign', ...f.signArgs), /SENSITIVE-MARKER/);
});

test('the independent profile binds both DNS and VM names, exact role repositories, target and host policy', async t => {
  const f = fixture(t, true), alternate = join(dirname(f.profile), 'alternate.json');
  const changes = [
    { hostname: 'other.example.invalid' }, { vmHostname: 'other-vm' }, { target: 'other-lab' },
    { registry: 'registry.example.invalid' }, { repositories: { ...f.policy.repositories, gateway: 'other/gateway' } },
    { project: 'other-stack' }, { volume: 'other-data' }, { httpsBind: '0.0.0.0' },
  ];
  await prepare(...f.prepareArgs);
  for (const change of changes) {
    writeFileSync(alternate, bytes({ ...f.policy, ...change }), { mode: 0o600 });
    await assert.rejects(signRelease(alternate, ...f.signArgs.slice(1)));
  }
  copyFileSync(f.profile, f.file('pretend-policy.json'));
  await assert.rejects(signRelease(f.file('pretend-policy.json'), ...f.signArgs.slice(1)));
  await signRelease(...f.signArgs);
  assert.throws(() => verifyRelease(f.file('pretend-policy.json'), ...f.verifyArgs.slice(1)));
  for (const change of changes) {
    writeFileSync(alternate, bytes({ ...f.policy, ...change }));
    assert.throws(() => verifyRelease(alternate, ...f.verifyArgs.slice(1)));
  }
  writeFileSync(alternate, JSON.stringify(Object.fromEntries(Object.entries(f.policy).reverse()), null, 4));
  assert.equal(verifyRelease(alternate, ...f.verifyArgs.slice(1)).target, f.policy.target);
  const host = vm => spawnSync(process.execPath, [cliPath, 'admit-host', ...f.verifyArgs, vm], { encoding: 'utf8' });
  const admitted = host(f.policy.vmHostname);
  assert.equal(admitted.status, 0, admitted.stderr);
  assert.deepEqual(admitted.stdout.trim().split(' '), [f.policy.target, f.policy.hostname, f.policy.project, f.policy.volume,
    f.policy.httpsBind, repo(f.policy, 'gateway'), repo(f.policy, 'server'), f.gateway.ref, f.gateway.config, f.server.ref, f.server.config]);
  const wrongMachine = host('not-the-designated-vm');
  assert.equal(wrongMachine.status, 1);
  assert.equal(wrongMachine.stdout, '');
});

test('trust files cannot be redirected to the bundle; malformed or ambiguous profiles are refused', t => {
  const f = fixture(t), read = () => loadProfile(f.profile, f.bundle);
  for (const change of [
    { registry: 'unrelated.invalid' }, { registry: 'registry.azurecr.io.example.invalid' }, { registry: 'https://registry.example.invalid' },
    { repositories: { gateway: 'example/gateway:latest', server: 'example/server' } },
    { repositories: { gateway: '../gateway', server: 'example/server' } }, { repositories: { gateway: 'same', server: 'same' } },
    { hostname: 'host.invalid:443' }, { hostname: '*.invalid' }, { hostname: '127.0.0.1' }, { vmHostname: '' },
    { target: 'two targets' }, { project: '-option' }, { volume: '/host/path' }, { httpsBind: '*' }, { publicKey: 'from-bundle' },
  ]) {
    writeFileSync(f.profile, bytes({ ...f.policy, ...change }));
    assert.throws(read);
  }
  writeFileSync(f.profile, bytes(f.policy).toString().replace('"target":', '"target":"ambiguous","target":'));
  assert.throws(read);
  copyFileSync(example, f.profile);
  chmodSync(f.profile, 0o666);
  assert.throws(read);
  chmodSync(f.profile, 0o600);
  linkSync(f.profile, f.file('hardlink.json'));
  assert.throws(read);
  rmSync(f.profile);
  symlinkSync(f.file('hardlink.json'), f.profile);
  assert.throws(read);
});

test('conversion rejects wrong or dirty gate, altered local recipe/encoding, wrong repositories and tag-only references', async t => {
  const f = fixture(t), pass = f.receipt(), m = JSON.parse(pass);
  for (const wrong of [
    f.receipt(undefined, undefined, false), f.receipt(undefined, undefined, true, 'linux/arm64'),
    bytes({ ...m, release: 'not-approved' }), bytes({ ...m, source: '1'.repeat(40) }),
    Buffer.from(pass.toString().replace('single-host-loopback', 'other-host')),
    Buffer.from(pass.toString().replace(m.compose, digest('weaker local recipe'))),
    Buffer.from(pass.toString().replace('"clean": true', '"clean": false, "clean": true')),
    f.receipt(digest('another local config')),
  ]) {
    writeFileSync(f.gate, wrong);
    await assert.rejects(prepare(...f.prepareArgs));
  }
  writeFileSync(f.gate, pass);
  for (const ref of [
    f.gateway.config, f.gateway.ref.replace('@sha256:', ':tag-'), f.gateway.ref + ':latest',
    f.gateway.ref.replace(f.policy.registry, 'other.invalid'), f.gateway.ref.replace('/gateway@', '/otherservice@'),
    f.gateway.ref.replace('/gateway@', '/server@'), `${repo(f.policy, 'gateway')}@${digest('altered distribution manifest')}`,
  ]) await assert.rejects(prepare(f.profile, release, source, f.gate, ref, f.server.ref, f.bundle));
  await assert.rejects(prepare(f.profile, release, source, f.gate, f.server.ref, f.gateway.ref, f.bundle));
  const original = JSON.parse(f.gateway.raw);
  for (const raw of [
    bytes({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.index.v1+json', manifests: [] }),
    bytes({ ...original, config: { ...original.config, digest: f.server.config } }),
    bytes({ ...original, layers: [{ ...original.layers[0], urls: ['https://unrelated.invalid/layer'] }] }),
  ]) {
    writeFileSync(f.file('gateway.manifest.json'), raw);
    await assert.rejects(prepare(f.profile, release, source, f.gate, `${repo(f.policy, 'gateway')}@${digest(raw)}`, f.server.ref, f.bundle));
  }
});

test('even an authentic signature cannot admit a weaker target, incorrect config/recipe, noncanonical or dirty manifest', async t => {
  const f = fixture(t);
  await prepare(...f.prepareArgs);
  const original = readFileSync(f.file('release.json')), m = JSON.parse(original);
  assert.equal(m.localReceipt, digest(readFileSync(f.gate)));
  const stamped = (data, key = f.operator.privateKey) => {
    writeFileSync(f.file('release.json'), data);
    writeFileSync(f.file('release.sig'), sign(null, data, key));
  };
  for (const edited of [
    { target: 'single-host-loopback' }, { clean: false }, { hostname: 'other.invalid' }, { platform: 'linux/arm64' },
    { format: 'sendie-release/v2' }, { profile: digest('other policy') }, { gateway: { ...m.gateway, config: f.server.config } },
    { gateway: { ...m.gateway, ref: m.gateway.ref.replace(f.policy.registry, 'other.invalid') } },
    { compose: digest('altered VM compose recipe') }, { trust: 'artifact-controlled' },
  ]) {
    stamped(Buffer.from(JSON.stringify({ ...m, ...edited }, null, 2) + '\n'));
    assert.throws(() => verifyRelease(...f.verifyArgs));
    rmSync(f.file('release.sig'));
    await assert.rejects(signRelease(...f.signArgs));
  }
  for (const data of [bytes(m), Buffer.from(original.toString().replace('"clean": true', '"clean": false, "clean": true'))]) {
    stamped(data);
    assert.throws(() => verifyRelease(...f.verifyArgs));
  }
  stamped(original);
  writeFileSync(f.file('gateway.manifest.json'), Buffer.concat([f.gateway.raw, Buffer.from('\n')]));
  assert.throws(() => verifyRelease(...f.verifyArgs));
  writeFileSync(f.file('gateway.manifest.json'), f.gateway.raw);
  const config = readFileSync(f.file('gateway.config.json'));
  writeFileSync(f.file('gateway.config.json'), Buffer.concat([config, Buffer.from('\n')]));
  assert.throws(() => verifyRelease(...f.verifyArgs));
  writeFileSync(f.file('gateway.config.json'), config);
  writeFileSync(f.file('release.sig'), Buffer.alloc(3309));
  assert.throws(() => verifyRelease(...f.verifyArgs));
  rmSync(f.file('release.sig'));
  assert.throws(() => verifyRelease(...f.verifyArgs));
  for (const type of ['ed25519', 'ml-dsa-44']) {
    rmSync(f.file('release.sig'), { force: true });
    const k = generateKeyPairSync(type);
    writeFileSync(f.priv, k.privateKey.export({ type: 'pkcs8', format: 'pem' }));
    writeFileSync(f.trust, k.publicKey.export({ type: 'spki', format: 'pem' }));
    await assert.rejects(signRelease(...f.signArgs));
    stamped(original, k.privateKey);
    assert.throws(() => verifyRelease(...f.verifyArgs));
  }
});

test('containerd source index/manifest IDs must cryptographically lead to the tested linux/amd64 config', async t => {
  const f = fixture(t);
  const originalManifest = bytes({ ...JSON.parse(f.gateway.raw), annotations: { synthetic: 'different distribution encoding' } });
  const descriptor = { mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: digest(originalManifest),
    size: originalManifest.length, platform: { os: 'linux', architecture: 'amd64' } };
  const index = manifests => bytes({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.index.v1+json', manifests });
  const root = index([descriptor]);
  writeFileSync(f.gate, f.receipt(digest(root), digest(f.server.raw)));
  await assert.rejects(prepare(...f.prepareArgs)); // Claimed source ID without its original bytes.
  writeFileSync(f.file('gateway.source.json'), root);
  writeFileSync(f.file('gateway.source-platform.json'), f.server.raw);
  await assert.rejects(prepare(...f.prepareArgs)); // Wrong platform manifest.
  writeFileSync(f.file('gateway.source-platform.json'), originalManifest);
  for (const wrong of [index([descriptor, descriptor]), index([{ ...descriptor, platform: { os: 'linux', architecture: 'arm64' } }])]) {
    writeFileSync(f.gate, f.receipt(digest(wrong)));
    writeFileSync(f.file('gateway.source.json'), wrong);
    await assert.rejects(prepare(...f.prepareArgs));
  }
  writeFileSync(f.gate, f.receipt(digest(root), digest(f.server.raw)));
  writeFileSync(f.file('gateway.source.json'), root);
  await prepare(...f.prepareArgs);
  await signRelease(...f.signArgs);
  rmSync(f.priv); rmSync(f.gate);
  assert.equal(verifyRelease(...f.verifyArgs).gateway.config, f.gateway.config);
});

test('registry index selection rejects ambiguous descriptors, lying platform annotations and a different tested index', async t => {
  const f = fixture(t);
  for (const change of ['duplicate', 'wrong-arch', 'actual-arm64', 'child-size', 'other-index']) {
    const config = bytes({ os: 'linux', architecture: change === 'actual-arm64' ? 'arm64' : 'amd64' });
    const m = JSON.parse(f.gateway.raw);
    m.config = { ...m.config, digest: digest(config), size: config.length };
    const raw = bytes(m), descriptor = { mediaType: m.mediaType, digest: digest(raw),
      size: raw.length + Number(change === 'child-size'), platform: { os: 'linux', architecture: change === 'wrong-arch' ? 'arm64' : 'amd64' } };
    const index = bytes({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.index.v1+json',
      manifests: change === 'duplicate' ? [descriptor, { ...descriptor, platform: { ...descriptor.platform, variant: 'v3' } }] : [descriptor] });
    writeFileSync(f.file('gateway.manifest.json'), raw);
    writeFileSync(f.file('gateway.index.json'), index);
    writeFileSync(f.file('gateway.config.json'), config);
    writeFileSync(f.gate, f.receipt(change === 'other-index' ? digest('another gated index') : digest(index)));
    await assert.rejects(prepare(f.profile, release, source, f.gate, `${repo(f.policy, 'gateway')}@${digest(index)}`, f.server.ref, f.bundle));
  }
});

test('the resolved Compose recipe starts nothing by default and uses the selected host policy', async t => {
  const f = fixture(t), dir = dirname(f.profile);
  await prepare(...f.prepareArgs);
  await signRelease(...f.signArgs);
  const m = verifyRelease(...f.verifyArgs), p = f.policy;
  const env = { PATH: process.env.PATH, HOME: dir, SENDIE_PROJECT: p.project, SENDIE_TARGET: p.target, SENDIE_HOST: p.hostname,
    SENDIE_HTTPS_BIND: p.httpsBind, SENDIE_DATA_VOLUME: p.volume, SENDIE_GATEWAY_IMAGE: m.gateway.platformRef,
    SENDIE_SERVER_IMAGE: m.server.platformRef, SENDIE_TLS_DIR: dir, SENDIE_SERVER_ENV: '/dev/null' };
  const compose = (vars, ...args) => spawnSync('docker', ['--host', 'unix:///dev/null', 'compose', '--env-file',
    '/dev/null', '-f', join(dirname(cliPath), 'compose.yaml'), ...args], { encoding: 'utf8', env: vars });
  const inactive = compose(env, 'config', '--services');
  if (inactive.error?.code === 'ENOENT') return t.skip('Docker CLI absent; install Compose v2.30+ to validate the recipe');
  assert.equal(inactive.status, 0, inactive.stderr);
  assert.equal(inactive.stdout.trim(), '');
  const config = (...args) => ['--profile', 'signed-start', 'config', ...args];
  assert.notEqual(compose({ ...env, SENDIE_SERVER_ENV: '' }, ...config('--quiet')).status, 0);
  const selected = compose(env, ...config('--format', 'json'));
  assert.equal(selected.status, 0, selected.stderr);
  const { name, services: { gateway, server }, volumes } = JSON.parse(selected.stdout);
  assert.equal(name, p.project);
  assert.deepEqual([gateway.image, server.image], [m.gateway.platformRef, m.server.platformRef]);
  assert.deepEqual([gateway.environment.SENDIE_HOST, server.environment.AllowedHosts], [p.hostname, p.hostname]);
  assert.deepEqual(gateway.ports.map(port => [port.host_ip, port.target, String(port.published)]), [[p.httpsBind, 443, '443']]);
  assert.equal(server.network_mode, 'service:gateway');
  assert.equal(server.environment.ASPNETCORE_URLS, 'http://127.0.0.1:8080');
  assert.equal(server.ports?.length ?? 0, 0);
  assert.equal(volumes['server-data'].name, p.volume);
  assert.equal(volumes['server-data'].external, true);
  const data = server.volumes.find(v => v.target === '/app/data');
  assert.equal(data.type, 'volume');
  assert.equal(data.source, 'server-data');
  assert.ok(!data.read_only);
});

test('only explicit dual-signed replacement can recreate the incumbent pair on its original data volume', async t => {
  const f = fixture(t, true), dir = dirname(f.bundle), next = join(dir, 'next'), gate = join(dir, 'second-gate.json');
  const nextRelease = 'synthetic-second', nextSource = 'e'.repeat(40);
  await prepare(...f.prepareArgs);
  await signRelease(...f.signArgs);
  mkdirSync(next, { mode: 0o700 });
  const gateway = syntheticImage(next, f.policy, 'gateway', 'second'), server = syntheticImage(next, f.policy, 'server', 'second');
  writeFileSync(gate, localReceipt(nextRelease, nextSource, true, 'linux/amd64', gateway.config, server.config), { mode: 0o600 });
  await prepare(f.profile, nextRelease, nextSource, gate, gateway.ref, server.ref, next);
  await signRelease(f.profile, nextRelease, nextSource, gate, next, f.priv);
  const volume = join(dir, f.policy.volume);
  mkdirSync(join(volume, 'keys'), { recursive: true });
  writeFileSync(join(volume, 'allowlist.json'), '["synthetic-member"]');
  writeFileSync(join(volume, 'keys', 'fixture.xml'), '<synthetic-protection-key/>');
  const env = { PATH: process.env.PATH, runtime: process.execPath, here: dirname(cliPath), sim: dir,
    machine: f.policy.vmHostname, profile: f.profile, trust: f.trust, tls: join(dir, 'tls'),
    release: nextRelease, source_id: nextSource, bundle: next, old_release: release, old_source: source, old_bundle: f.bundle,
    replacing: 'true', fault: '' };
  const run = overrides => spawnSync('bash', [join(dirname(cliPath), 'test', 'synthetic-host.sh')],
    { env: { ...env, ...overrides }, encoding: 'utf8' });
  const first = run({ replacing: 'false', release, source_id: source, bundle: f.bundle });
  assert.equal(first.status, 0, first.stderr);
  const active = () => readFileSync(join(dir, 'active'), 'utf8');
  const previous = active(), actions = () => readFileSync(join(dir, 'actions'), 'utf8').trim().split('\n');
  assert.ok(previous.includes(f.gateway.ref) && previous.includes(f.server.ref));
  const refuses = overrides => {
    const r = run(overrides);
    assert.equal(r.status, 1, r.stderr);
    assert.equal(active(), previous);
    assert.deepEqual(actions(), ['--no-recreate']);
  };
  refuses({ replacing: 'false' });
  refuses({ old_release: 'unapproved-current' });
  refuses({ source_id: source });
  const otherProfile = join(dir, 'other-profile.json'), otherBundle = join(dir, 'other-bundle');
  writeFileSync(otherProfile, bytes({ ...f.policy, target: 'other-target' }), { mode: 0o600 });
  mkdirSync(otherBundle);
  for (const role of ['gateway', 'server']) for (const kind of ['manifest', 'config']) {
    const file = `${role}.${kind}.json`;
    copyFileSync(f.file(file), join(otherBundle, file));
  }
  await prepare(otherProfile, release, source, f.gate, f.gateway.ref, f.server.ref, otherBundle);
  await signRelease(otherProfile, release, source, f.gate, otherBundle, f.priv);
  refuses({ old_bundle: otherBundle });
  for (const fault of ['orphan', 'foreign-volume-user', 'wrong-volume', 'volume-owner', 'extra-network', 'network-owner', 'foreign-endpoint',
    'namespace-sharer', 'wrong-image', 'wrong-kit', 'wrong-target', 'wrong-host', 'wrong-tls', 'wrong-namespace']) refuses({ fault });
  for (const path of [f.file('release.sig'), join(next, 'release.sig')]) {
    const signature = readFileSync(path);
    writeFileSync(path, Buffer.alloc(signature.length));
    refuses({});
    writeFileSync(path, signature);
  }
  const success = run({});
  assert.equal(success.status, 0, success.stderr);
  assert.ok(active().includes(gateway.ref) && active().includes(server.ref));
  assert.deepEqual(actions(), ['--no-recreate', '--force-recreate']);
  assert.equal(readFileSync(join(volume, 'allowlist.json'), 'utf8'), '["synthetic-member"]');
  assert.equal(readFileSync(join(volume, 'keys', 'fixture.xml'), 'utf8'), '<synthetic-protection-key/>');
  const stale = run({});
  assert.equal(stale.status, 1, stale.stderr);
  assert.deepEqual(actions(), ['--no-recreate', '--force-recreate']);
});

test('publisher and read-only collector pin config, index and child (fake Docker/registry; real archive hashing)', async t => {
  const f = fixture(t, true), dir = dirname(f.bundle), bin = join(dir, 'fake-bin'), output = join(dir, 'published');
  mkdirSync(bin);
  if (spawnSync('bash', ['--version']).error?.code === 'ENOENT') {
    // The pinned Alpine test image has BusyBox ash with pipefail, not Ubuntu's bash.
    writeFileSync(join(bin, 'bash'), '#!/bin/sh\nexec /bin/sh "$@"\n', { mode: 0o700 });
  }
  const roots = [];
  for (const role of ['gateway', 'server']) {
    const arch = join(dir, `${role}-archive`), hex = f[role].config.slice(7);
    mkdirSync(join(arch, 'blobs', 'sha256'), { recursive: true });
    const member = role === 'gateway' ? `blobs/sha256/${hex}` : `${hex}.json`;
    copyFileSync(f.file(`${role}.config.json`), join(arch, member));
    const archive = spawnSync('tar', ['-cf', '-', '-C', arch, member]);
    assert.equal(archive.status, 0);
    writeFileSync(join(dir, `${role}.tar`), archive.stdout);
    const descriptor = { mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: digest(f[role].raw),
      size: f[role].raw.length, platform: { os: 'linux', architecture: 'amd64' } };
    const index = bytes({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.index.v1+json',
      manifests: [descriptor, { ...descriptor, digest: digest('attestation'), platform: { os: 'unknown', architecture: 'unknown' } }] });
    writeFileSync(f.file(`${role}.index.json`), index);
    roots.push(`${repo(f.policy, role)}@${digest(index)}`);
  }
  writeFileSync(join(bin, 'git'), `#!/bin/sh
case "$*" in '--no-optional-locks rev-parse HEAD') echo '${source}';; '--no-optional-locks status --porcelain --untracked-files=normal') :;; *) exit 1;; esac
`, { mode: 0o700 });
  writeFileSync(join(bin, 'docker'), `#!${process.execPath}
const fs = require('node:fs'), home = process.env.HOME, a = process.argv.slice(2);
if (a.shift() !== '--host' || a.shift() !== 'unix:///var/run/docker.sock') process.exit(1);
fs.appendFileSync(home + '/calls', JSON.stringify(a) + '\\n');
if (a[0] === 'version') console.log('linux/amd64');
else if (a[1] === 'inspect' && a[0] === 'image') {
  const id = a.at(-1), bad = id === '${f.server.config}' && fs.existsSync(home + '/wrong-platform');
  console.log(id, bad ? 'linux/arm64' : 'linux/amd64');
} else if (a[0] === 'buildx' && a.slice(1, 4).join(' ') === 'imagetools inspect --raw') {
  const repos = ${JSON.stringify(Object.fromEntries(['gateway', 'server'].map(r => [r, repo(f.policy, r)])))};
  let role = Object.keys(repos).find(r => a[4].startsWith(repos[r] + ':upload-') || a[4].startsWith(repos[r] + '@sha256:'));
  if (!role) process.exit(1);
  const isIndex = ${JSON.stringify(roots)}.includes(a[4]);
  process.stdout.write(fs.readFileSync(home + '/bundle/' + role + (isIndex ? '.index.json' : '.manifest.json')));
} else if (a[0] === 'image' && a[1] === 'save') {
  const role = a[2] === '${f.gateway.ref}' ? 'gateway' : a[2] === '${f.server.ref}' ? 'server' : null;
  if (!role) process.exit(1);
  process.stdout.write(fs.readFileSync(home + '/' + role + '.tar'));
} else if (a[0] !== 'image' || !['tag','push','pull'].includes(a[1])) process.exit(1);
`, { mode: 0o700 });
  const cli = (op = 'publish', ...args) => spawnSync(process.execPath, [fileURLToPath(new URL('./publish.mjs', import.meta.url)),
    op, f.profile, release, source, f.gate, ...(args.length ? args : [output])], { encoding: 'utf8', env: { PATH: `${bin}:${process.env.PATH}`, HOME: dir } });
  const calls = () => readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n').map(s => JSON.parse(s));
  for (const ref of [roots[0].replace(f.policy.registry, 'unapproved.invalid'), roots[0].replace('@sha256:', ':tag-')]) {
    assert.equal(cli('collect', ref, roots[1], join(dir, 'untrusted')).status, 1);
  }
  copyFileSync(example, f.profile);
  assert.equal(cli().status, 1);
  assert.equal(existsSync(join(dir, 'calls')), false);
  writeFileSync(f.profile, bytes(f.policy));
  writeFileSync(join(dir, 'wrong-platform'), '');
  assert.equal(cli().status, 1);
  assert.ok(calls().every(c => !['push', 'tag'].includes(c[1])));
  rmSync(join(dir, 'wrong-platform'));
  const result = cli();
  assert.equal(result.status, 0, result.stderr);
  const all = calls(), pushes = all.filter(a => a[1] === 'push');
  assert.equal(pushes.length, 2);
  for (const [i, role] of ['gateway', 'server'].entries()) {
    assert.deepEqual(pushes[i].slice(0, 4), ['image', 'push', '--platform', 'linux/amd64']);
    assert.ok(pushes[i][4].startsWith(`${repo(f.policy, role)}:upload-`));
    assert.ok(all.some(a => a[0] === 'buildx' && a.at(-1) === f[role].ref));
    assert.equal(JSON.parse(readFileSync(join(output, 'release.json')))[role].config, f[role].config);
  }
  assert.equal(existsSync(join(output, 'release.sig')), false);
  const collected = join(dir, 'collected');
  writeFileSync(f.gate, f.receipt(...roots.map(ref => ref.split('@')[1])));
  const count = calls().length, result2 = cli('collect', ...roots, collected);
  assert.equal(result2.status, 0, result2.stderr);
  assert.ok(calls().slice(count).every(a => !['tag', 'push'].includes(a[1])));
  await signRelease(f.profile, release, source, f.gate, collected, f.priv);
  const signed = verifyRelease(f.profile, release, source, collected, f.trust);
  for (const [i, role] of ['gateway', 'server'].entries()) {
    assert.deepEqual(signed[role], { ref: roots[i], platformRef: f[role].ref, config: f[role].config, testedId: roots[i].split('@')[1] });
  }
});

test('raw application env allowlist never accepts server binding/host overrides, controls, duplicate keys or credentialed ICE', () => {
  const config = 'Discord__ClientId=10\nDiscord__ClientSecret=synthetic-$=#-only\nAccessControl__Admins__0=20\n';
  checkServerEnv(Buffer.from(config + '# synthetic\nIce__Disabled=false\nIce__StunUrls__0=stun:stun.invalid:3478\n'));
  for (const bad of [
    'ASPNETCORE_URLS=http://0.0.0.0:8080', 'AllowedHosts=*', 'DOTNET_STARTUP_HOOKS=invalid', 'ReverseProxy__KnownProxies__0=192.0.2.2',
    'export AccessControl__Admins__1=30', 'Discord__ClientSecret=duplicate',
    'Ice__Disabled=true\r', 'Ice__StunUrls__0=stun:user@host.invalid', 'Ice__StunUrls__0=turn:host.invalid',
    'Ice__StunUrls__1=stun:host.invalid:0', 'AccessControl__Admins__01=199', 'AccessControl__Admins__1=not-a-user-id',
    '\0AllowedHosts=*',
  ]) assert.throws(() => checkServerEnv(Buffer.from(config + bad)));
  assert.throws(() => checkServerEnv(Buffer.from(config.replace('AccessControl__Admins__0', 'AccessControl__InitialAllowList__0'))));
});
