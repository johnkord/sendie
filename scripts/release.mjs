// Offline receipt over exact Docker image IDs (not registry tags).
import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const recipe = new URL('../deploy/local/compose.yaml', import.meta.url);
const digest = /^sha256:[0-9a-f]{64}$/;
function requireThat(condition, message) {
  if (!condition) throw Error(message);
}
export function candidate(release, source, clean, platform, gateway, server) {
  requireThat(typeof release === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(release), 'invalid release ID');
  requireThat(typeof source === 'string' && /^[a-f0-9]{40}([a-f0-9]{24})?$/.test(source), 'invalid source commit');
  requireThat(typeof clean === 'boolean' && ['linux/amd64', 'linux/arm64'].includes(platform), 'invalid build metadata');
  requireThat(typeof gateway === 'string' && typeof server === 'string' &&
    digest.test(gateway) && digest.test(server) && gateway !== server, 'two different image IDs required');
  return Buffer.from(JSON.stringify({
    format: 'sendie-release/v2', target: 'single-host-loopback', release, source, clean, platform,
    gateway, server, compose: `sha256:${createHash('sha256').update(readFileSync(recipe)).digest('hex')}`,
  }, null, 2) + '\n');
}
function checked(bytes, release) {
  requireThat(bytes.length <= 4096, 'oversized manifest');
  const m = JSON.parse(bytes);
  requireThat(m.clean === true, 'unsigned development build: a clean source tree is required');
  requireThat(m.release === release, 'not the independently requested release ID');
  const canonical = candidate(release, m.source, m.clean, m.platform, m.gateway, m.server);
  requireThat(canonical.equals(bytes), 'wrong target, runtime recipe, format or noncanonical manifest');
  return m;
}
export function signManifest(bytes, release, key) {
  checked(bytes, release);
  requireThat(key.type === 'private' && key.asymmetricKeyType === 'ml-dsa-65', 'ML-DSA-65 private key required');
  return sign(null, bytes, key);
}
export function verifyManifest(bytes, signature, release, trust) {
  requireThat(trust.type === 'public' && trust.asymmetricKeyType === 'ml-dsa-65', 'ML-DSA-65 operator trust required');
  requireThat(signature.length === 3309 && verify(null, bytes, trust, signature), 'invalid release signature');
  return checked(bytes, release);
}
function smallFile(path, max) {
  const f = statSync(path);
  requireThat(f.isFile() && f.size <= max, 'missing or oversized input');
  return readFileSync(path);
}
function main([op, ...args]) {
  if (op === 'receipt-ids' && args.length === 3) {
    const [release, source, receipt] = args;
    const m = checked(smallFile(receipt, 4096), release);
    requireThat(m.source === source, 'not the independently requested source commit');
    console.log(m.gateway, m.server, m.platform);
    return;
  }
  if (op === 'candidate' && args.length === 6) {
    const [release, source, state, platform, gateway, server] = args;
    requireThat(['clean', 'dirty'].includes(state), 'expected clean or dirty source state');
    process.stdout.write(candidate(release, source, state === 'clean', platform, gateway, server));
    return;
  }
  requireThat(['sign', 'verify', 'verify-ids'].includes(op) && args.length === 4,
    'usage: node scripts/release.mjs {sign|verify} EXPECTED_RELEASE MANIFEST DETACHED_SIGNATURE KEY.pem');
  const [release, manifest, signature, keyFile] = args;
  const bytes = smallFile(manifest, 4096);
  if (op === 'sign') {
    requireThat((statSync(keyFile).mode & 0o077) === 0, 'private key must be owner-only');
    writeFileSync(signature, signManifest(bytes, release, createPrivateKey(smallFile(keyFile, 32768))),
      { flag: 'wx', mode: 0o600 });
  } else {
    const anchor = smallFile(keyFile, 16384);
    requireThat(anchor.toString().startsWith('-----BEGIN PUBLIC KEY-----'), 'expected a provisioned SPKI public key');
    const m = verifyManifest(bytes, smallFile(signature, 4096), release, createPublicKey(anchor));
    if (op === 'verify-ids') console.log(m.gateway, m.server, m.platform);
    else console.log(`Verified ${m.release} (${m.platform})\ngateway ${m.gateway}\nserver  ${m.server}\nNo deployment or admission performed.`);
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(process.argv.slice(2)); }
  catch (e) { console.error(`Release refused: ${e.message}`); process.exitCode = 1; }
}
