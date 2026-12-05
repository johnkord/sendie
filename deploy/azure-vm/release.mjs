#!/usr/bin/env node
// Offline CLI: no registry, Docker socket, key generation or deployment.
import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { constants, openSync, fstatSync, lstatSync, readSync, closeSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const usage = `Node 24 with ML-DSA-65, from the reviewed checkout on the publisher/offline signer:
  release.mjs prepare PROFILE RELEASE COMMIT CLEAN_GATE.json GATEWAY_REPO@DIGEST SERVER_REPO@DIGEST BUNDLE
  release.mjs sign PROFILE RELEASE COMMIT CLEAN_GATE.json BUNDLE PRIVATE_PKCS8.pem
Verifier (needs only this program, adjacent compose.yaml, bundle and independently provisioned trust):
  release.mjs verify PROFILE RELEASE COMMIT BUNDLE EXTERNAL_SPKI.pem
  release.mjs verify-images PROFILE RELEASE COMMIT BUNDLE EXTERNAL_SPKI.pem
BUNDLE contains {gateway,server}.manifest.json and .config.json (verbatim image manifest
and config), plus .index.json for a registry index, and source proofs if needed. See
publish.mjs collect for existing ACR digests. prepare creates release.json; sign rechecks the clean
receipt, raw images and recipe and creates release.sig. Neither overwrites. Transport the
gate independently to the signer. Provision PROFILE and the verifier key independently of
the bundle; authorize RELEASE and COMMIT out of band. See profile.example.json (offline only).`;
export const roles = ['gateway', 'server'];
export const repo = (profile, role) => `${profile.registry}/${profile.repositories[role]}`;
const platform = 'linux/amd64';
const exampleRegistry = 'registry.example.invalid';
const validDigest = s => typeof s === 'string' && /^sha256:[0-9a-f]{64}$/.test(s);
export function requireRef(profile, role, ref) {
  const prefix = `${repo(profile, role)}@`;
  need(typeof ref === 'string' && ref.startsWith(prefix) && validDigest(ref.slice(prefix.length)),
    'expected an immutable digest in the profile repository for this role');
}
export const digest = b => `sha256:${createHash('sha256').update(b).digest('hex')}`;
export class Refusal extends Error {}
export function need(condition, reason) { if (!condition) throw new Refusal(reason); }
const rawLimit = 128 * 1024;
const imageTypes = ['application/vnd.oci.image.manifest.v1+json', 'application/vnd.docker.distribution.manifest.v2+json'];
const configTypes = ['application/vnd.oci.image.config.v1+json', 'application/vnd.docker.container.image.v1+json'];
const indexTypes = ['application/vnd.oci.image.index.v1+json', 'application/vnd.docker.distribution.manifest.list.v2+json'];
const layerTypes = ['application/vnd.docker.image.rootfs.diff.tar.gzip',
  ...['', '+gzip', '+zstd'].map(s => `application/vnd.oci.image.layer.v1.tar${s}`)];
const canonical = m => Buffer.from(JSON.stringify(m, null, 2) + '\n');
const json = bytes => JSON.parse(bytes.toString('utf8'));
const writeNew = (file, bytes) => writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });

function small(file, max, trusted = false, privateKey = false) {
  const fd = openSync(resolve(file), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    need(st.isFile() && st.size > 0 && st.size <= max, 'missing, empty or oversized input file');
    if (trusted) need(st.nlink === 1 && [0, process.getuid()].includes(st.uid) && !(st.mode & 0o022),
      'trusted files must be operator- or root-controlled, not writable by others or hard-linked');
    if (privateKey) need(st.uid === process.getuid() && (st.mode & 0o077) === 0, 'private key must be owner-only');
    const bytes = Buffer.alloc(st.size);
    for (let n = 0; n < bytes.length;) {
      const count = readSync(fd, bytes, n, bytes.length - n, null);
      need(count > 0, 'input changed while reading');
      n += count;
    }
    need(!readSync(fd, Buffer.alloc(1), 0, 1, null), 'input changed while reading');
    return bytes;
  } finally { closeSync(fd); }
}

function independent(file, bundle) {
  // The publisher checks its inputs *before* the new output directory exists.
  let root;
  try { root = realpathSync(bundle); }
  catch (e) {
    if (e.code !== 'ENOENT') throw e;
    root = join(realpathSync(dirname(resolve(bundle))), basename(resolve(bundle)));
  }
  const path = resolve(file), rel = relative(root, realpathSync(path));
  need(rel.startsWith(`..${sep}`), 'trust inputs and original gate must be outside the bundle');
  for (let p = dirname(path); ; p = dirname(p)) {
    const st = lstatSync(p);
    need(st.isDirectory() && [0, process.getuid()].includes(st.uid) && !(st.mode & 0o022),
      'trust inputs require operator- or root-controlled directories without symlinks');
    if (p === dirname(p)) break;
  }
}

function exactKeys(obj, keys) {
  return obj !== null && typeof obj === 'object' && !Array.isArray(obj) &&
    Object.keys(obj).length === keys.length && keys.every(k => Object.hasOwn(obj, k));
}
export function loadProfile(file, bundle) {
  independent(file, bundle);
  const bytes = small(file, 4096, true), p = json(bytes);
  const fields = ['target', 'hostname', 'vmHostname', 'registry', 'repositories', 'project', 'volume', 'httpsBind'];
  need(exactKeys(p, fields) && exactKeys(p.repositories, roles) &&
    fields.filter(k => k !== 'repositories').every(k => typeof p[k] === 'string'), 'invalid operator profile fields');
  const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  const labels = p.hostname.split('.');
  need(labels.length >= 2 && labels.every(s => label.test(s)) && /^[a-z]/.test(labels.at(-1)) &&
    p.hostname.length <= 253 && label.test(p.vmHostname), 'expected DNS hostname and single-label VM hostname');
  need([p.target, p.project, p.volume].every(s => /^[a-z0-9][a-z0-9_-]{0,62}$/.test(s)) &&
    ['127.0.0.1', '0.0.0.0'].includes(p.httpsBind), 'invalid target, project, volume or HTTPS bind address');
  need(p.registry === exampleRegistry || (label.test(p.registry.split('.')[0]) &&
    /^[a-z0-9]{5,50}(?:-[a-z0-9]+)?\.azurecr\.io$/.test(p.registry)), 'expected an Azure public cloud ACR login server');
  for (const role of roles) {
    const name = p.repositories[role];
    need(typeof name === 'string' && repo(p, role).length <= 255 &&
      name.split('/').every(s => /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/.test(s)), 'invalid profile repository path');
  }
  need(p.repositories.gateway !== p.repositories.server, 'distinct role repositories required');
  // Profile strings have a restricted ASCII alphabet; refuse ambiguous duplicate or escaped keys.
  need(bytes.toString('utf8').replace(/[ \t\r\n]/g, '') === JSON.stringify(p), 'ambiguous profile JSON');
  return { target: p.target, hostname: p.hostname, vmHostname: p.vmHostname, registry: p.registry,
    repositories: { gateway: p.repositories.gateway, server: p.repositories.server },
    project: p.project, volume: p.volume, httpsBind: p.httpsBind };
}
export function requireLiveProfile(p) {
  need(p.registry !== exampleRegistry, 'the example registry is only for offline signing and verification');
}

function expected(release, source) {
  need(typeof release === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(release), 'invalid release ID');
  need(typeof source === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(source), 'expected a full commit ID');
}
export async function checkedGate(release, source, file, bundle) {
  expected(release, source);
  independent(file, bundle);
  const bytes = small(file, 4096, true), m = json(bytes);
  need(m.release === release && m.source === source && m.clean === true && m.platform === platform,
    'wrong release, commit, dirty tree or unsupported gate platform');
  // Reuse the loopback gate's canonical encoding, including its trusted local recipe.
  const { candidate } = await import('../../scripts/release.mjs');
  need(candidate(release, source, true, platform, m.gateway, m.server).equals(bytes),
    'not the canonical local gate receipt from this checkout');
  return { ...m, receipt: digest(bytes) };
}

export function manifestConfig(raw) {
  need(raw.length <= rawLimit, 'oversized distribution manifest');
  const m = json(raw);
  const descriptor = (d, types) => d && Object.keys(d).every(k => ['mediaType', 'digest', 'size', 'annotations'].includes(k)) &&
    types.includes(d.mediaType) && validDigest(d.digest) && Number.isSafeInteger(d.size) && d.size > 0;
  need(Object.keys(m).every(k => ['schemaVersion', 'mediaType', 'config', 'layers', 'annotations'].includes(k)) &&
    m.schemaVersion === 2 && imageTypes.includes(m.mediaType) && descriptor(m.config, configTypes) &&
    Array.isArray(m.layers) && m.layers.length > 0 && m.layers.every(d => descriptor(d, layerTypes)),
  'expected a single-platform OCI or Docker V2 image manifest, not a tag, index or artifact');
  return m.config.digest;
}
function amd64Descriptor(raw) {
  need(raw.length <= rawLimit, 'oversized image index');
  const root = json(raw);
  if (!indexTypes.includes(root.mediaType)) return null;
  need(Object.keys(root).every(k => ['schemaVersion', 'mediaType', 'manifests', 'annotations'].includes(k)) &&
    root.schemaVersion === 2 && Array.isArray(root.manifests), 'invalid image index');
  const matches = root.manifests.filter(d => d.platform?.os === 'linux' && d.platform?.architecture === 'amd64');
  const d = matches[0];
  need(matches.length === 1 && Object.keys(d).every(k => ['mediaType', 'digest', 'size', 'platform', 'annotations'].includes(k)) &&
    (d.platform.variant === undefined || d.platform.variant === 'v1') &&
    imageTypes.includes(d.mediaType) && validDigest(d.digest) && Number.isSafeInteger(d.size) && d.size > 0,
  'index must select exactly one supported linux/amd64 image');
  return d;
}
export const sourceChild = raw => amd64Descriptor(raw)?.digest ?? null;
function image(profile, bundle, role, testedId) {
  need(validDigest(testedId), 'invalid tested image ID');
  const raw = small(join(bundle, `${role}.manifest.json`), rawLimit);
  const repository = repo(profile, role), child = digest(raw), platformRef = `${repository}@${child}`, config = manifestConfig(raw);
  let root = child, index;
  try { index = small(join(bundle, `${role}.index.json`), rawLimit); }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (index) {
    root = digest(index);
    const d = amd64Descriptor(index);
    need(d && d.digest === child && d.size === raw.length && d.mediaType === json(raw).mediaType,
      'index does not select this exact platform manifest');
    need([root, child, config].includes(testedId), 'registry index is not the gated index, selected manifest or config');
  }
  const blob = small(join(bundle, `${role}.config.json`), rawLimit), c = json(blob);
  need(digest(blob) === config && json(raw).config.size === blob.length && c.os === 'linux' && c.architecture === 'amd64' &&
    (c.variant === undefined || c.variant === 'v1'), 'actual config digest, size or platform mismatch');
  const result = { ref: `${repository}@${root}`, platformRef, config, testedId };
  linkGateImage(bundle, role, result, raw);
  return result;
}
function linkGateImage(bundle, role, { ref, platformRef, config, testedId }, published) {
  const dist = platformRef.split('@')[1];
  if ([ref.split('@')[1], dist, config].includes(testedId)) return;
  // Some containerd image stores use manifest/index IDs rather than config IDs.
  // Demand the content-addressed path from the *tested* ID to the published config.
  const raw = small(join(bundle, `${role}.source.json`), rawLimit);
  need(digest(raw) === testedId, 'source image evidence does not match the gated ID');
  const d = amd64Descriptor(raw);
  if (!d) {
    need(manifestConfig(raw) === config, 'published image does not have the gated config');
  } else {
    const manifest = d.digest === dist ? published : small(join(bundle, `${role}.source-platform.json`), rawLimit);
    need(digest(manifest) === d.digest && manifest.length === d.size && json(manifest).mediaType === d.mediaType &&
      manifestConfig(manifest) === config, 'published config differs from the gated platform');
  }
}
function encode(profile, release, source, receipt, gateway, server) {
  expected(release, source);
  need(validDigest(receipt) && gateway.config !== server.config && gateway.testedId !== server.testedId &&
    gateway.ref.split('@')[1] !== server.ref.split('@')[1], 'invalid receipt or duplicated images');
  return canonical({
    format: 'sendie-azure-vm-reference/v1', target: profile.target, hostname: profile.hostname,
    profile: digest(canonical(profile)),
    release, source, clean: true, platform, localReceipt: receipt, gateway, server,
    compose: digest(readFileSync(new URL('./compose.yaml', import.meta.url))),
  });
}
async function candidate(profile, release, source, gateFile, bundle, refs) {
  const gate = await checkedGate(release, source, gateFile, bundle);
  const images = roles.map((role, i) => {
    const evidence = image(profile, bundle, role, gate[role]);
    if (refs) need(refs[i] === evidence.ref, 'requested repository digest differs from the profile and image evidence');
    return evidence;
  });
  return encode(profile, release, source, gate.receipt, ...images);
}
export async function prepare(profileFile, release, source, gateFile, gatewayRef, serverRef, bundle) {
  const profile = loadProfile(profileFile, bundle);
  writeNew(join(bundle, 'release.json'), await candidate(profile, release, source, gateFile, bundle, [gatewayRef, serverRef]));
}

function key(file, bundle, privateKey) {
  independent(file, bundle);
  const bytes = small(file, 32768, true, privateKey);
  const label = privateKey ? 'PRIVATE KEY' : 'PUBLIC KEY';
  const pem = new RegExp(`^-----BEGIN ${label}-----\\r?\\n((?:[A-Za-z0-9+/=]+\\r?\\n)+)-----END ${label}-----(?:\\r?\\n)?$`)
    .exec(bytes.toString('utf8'));
  need(pem, privateKey ? 'expected one PKCS#8 PEM' : 'expected one external SPKI PEM');
  const k = privateKey ? createPrivateKey(bytes) : createPublicKey(bytes);
  need(k.asymmetricKeyType === 'ml-dsa-65', 'only ML-DSA-65 operator keys are accepted');
  if (!privateKey) need(k.export({ type: 'spki', format: 'der' }).equals(Buffer.from(pem[1], 'base64')),
    'expected exactly one DER SPKI, no trailing data');
  return k;
}
export async function signRelease(profileFile, release, source, gateFile, bundle, privateFile) {
  const profile = loadProfile(profileFile, bundle);
  const bytes = small(join(bundle, 'release.json'), 4096);
  need(bytes.equals(await candidate(profile, release, source, gateFile, bundle)),
    'candidate differs from the authorized gate, target or recipe');
  writeNew(join(bundle, 'release.sig'), sign(null, bytes, key(privateFile, bundle, true)));
}
function verifyWithProfile(profile, release, source, bundle, publicFile) {
  expected(release, source);
  const bytes = small(join(bundle, 'release.json'), 4096), sig = small(join(bundle, 'release.sig'), 3309);
  need(sig.length === 3309 && verify(null, bytes, key(publicFile, bundle, false), sig), 'invalid release signature');
  const m = json(bytes);
  const images = roles.map(role => image(profile, bundle, role, m[role].testedId));
  need(encode(profile, release, source, m.localReceipt, ...images).equals(bytes),
    'wrong release, source, target, tested configs, recipe or noncanonical manifest');
  return m;
}
export function verifyRelease(profileFile, release, source, bundle, publicFile) {
  return verifyWithProfile(loadProfile(profileFile, bundle), release, source, bundle, publicFile);
}

// Raw Compose env files are data, never shell; do not echo invalid keys or values.
export function checkServerEnv(bytes) {
  need(bytes.length > 0 && bytes.length <= 65536 && !/[^\x20-\x7e\n]/.test(bytes.toString('latin1')),
    'server.env must contain printable ASCII lines without control characters');
  const entries = new Map();
  for (const line of bytes.toString('ascii').split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('='), name = line.slice(0, eq), value = line.slice(eq + 1);
    need(eq > 0 && !entries.has(name), 'malformed or duplicate server.env key');
    const index = '(?:0|[1-9][0-9]{0,2})';
    let ok;
    if (name === 'Discord__ClientId' || new RegExp(`^AccessControl__(?:Admins|InitialAllowList)__${index}$`).test(name)) {
      ok = /^[1-9][0-9]{0,19}$/.test(value);
    } else if (name === 'Discord__ClientSecret') ok = /^[!-~]{1,512}$/.test(value);
    else if (name === 'Ice__Disabled') ok = /^(true|false)$/i.test(value);
    else if (/^Ice__StunUrls__(?:[0-9]|1[0-5])$/.test(name)) {
      const authority = /^stuns?:([a-zA-Z0-9.[\]:-]{1,290})$/.exec(value)?.[1];
      ok = authority && !authority.endsWith(':') && URL.canParse(`http://${authority}`) &&
        new URL(`http://${authority}`).port !== '0';
    }
    need(ok, 'unsupported server.env key or application value');
    entries.set(name, value);
  }
  need(entries.has('Discord__ClientId') && entries.has('Discord__ClientSecret') && entries.has('AccessControl__Admins__0'),
    'server.env requires Discord client configuration and at least the first operator admin');
}

async function main([op, ...args]) {
  if (op === '--help' && !args.length) return console.log(usage);
  if (op === 'prepare' && args.length === 7) return prepare(...args);
  if (op === 'sign' && args.length === 6) return signRelease(...args);
  if ((['verify', 'verify-images'].includes(op) && args.length === 5) || (op === 'admit-host' && args.length === 6)) {
    const [profileFile, release, source, bundle, publicFile, machine] = args;
    const p = loadProfile(profileFile, bundle), m = verifyWithProfile(p, release, source, bundle, publicFile);
    if (op === 'verify-images') console.log(m.gateway.platformRef, m.gateway.config, m.server.platformRef, m.server.config);
    else if (op === 'admit-host') {
      requireLiveProfile(p);
      need(machine === p.vmHostname, 'VM hostname differs from the independent profile');
      console.log(p.target, p.hostname, p.project, p.volume, p.httpsBind, repo(p, 'gateway'), repo(p, 'server'),
        m.gateway.platformRef, m.gateway.config, m.server.platformRef, m.server.config);
    }
    else console.log(`Verified ${m.release} (${m.source}) for ${m.hostname}, ${m.platform}; no deployment performed.`);
    return;
  }
  if (op === 'check-env' && args.length === 1) return checkServerEnv(small(args[0], 65536));
  throw new Refusal(usage);
}
if (import.meta.main ?? (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)) {
  try { await main(process.argv.slice(2)); }
  catch (e) { console.error(`VM release refused: ${e instanceof Refusal ? e.message : 'unreadable, invalid or existing input/output'}`); process.exitCode = 1; }
}
