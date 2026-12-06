import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { candidate, signManifest, verifyManifest } from './release.mjs';

test('offline ML-DSA release gate binds independent trust, intended release, exact images and recipe', () => {
  const operator = generateKeyPairSync('ml-dsa-65');
  const other = generateKeyPairSync('ml-dsa-65');
  const classic = generateKeyPairSync('ed25519');
  const receipt = (clean, digest = 'a') => candidate('review-42', 'f'.repeat(40), clean, 'linux/amd64',
    `sha256:${digest.repeat(64)}`, `sha256:${'b'.repeat(64)}`);
  const bytes = receipt(true);
  const sig = signManifest(bytes, 'review-42', operator.privateKey);
  assert.equal(verifyManifest(bytes, sig, 'review-42', operator.publicKey).release, 'review-42');
  assert.throws(() => verifyManifest(bytes, sig, 'review-42', other.publicKey));
  assert.throws(() => verifyManifest(bytes, sig, 'review-43', operator.publicKey));
  assert.throws(() => verifyManifest(receipt(true, 'c'), sig, 'review-42', operator.publicKey));
  assert.throws(() => verifyManifest(bytes, Buffer.alloc(0), 'review-42', operator.publicKey));
  assert.throws(() => verifyManifest(bytes, sign(null, bytes, classic.privateKey), 'review-42', classic.publicKey));
  assert.throws(() => signManifest(bytes, 'review-42', classic.privateKey));
  assert.throws(() => signManifest(receipt(false), 'review-42', operator.privateKey));
  for (const changed of [
    receipt(false),
    Buffer.from(bytes.toString().replace('single-host-loopback', 'azure-direct')),
    Buffer.from(bytes.toString().replace(/"compose": "sha256:[a-f0-9]+"/, `"compose": "sha256:${'0'.repeat(64)}"`)),
    Buffer.from(bytes.toString().replace('"gateway":', '"gateway": "mutable:latest", "gateway":')),
  ]) {
    assert.throws(() => verifyManifest(changed, sign(null, changed, operator.privateKey), 'review-42', operator.publicKey));
  }
});

test('CLI reads raw detached signature and explicit independent PEM trust, never overwrites a signature', () => {
  const scratch = process.env.SENDIE_SIGN_TEST_DIR;
  assert.ok(scratch, 'run via scripts/edge.sh in its private scratch directory');
  const dir = join(scratch, 'disposable-signature-cli');
  mkdirSync(dir, { mode: 0o700 });
  const file = name => join(dir, name);
  const cli = (op, release, key) => spawnSync(process.execPath,
    [new URL('./release.mjs', import.meta.url).pathname, op, release, file('manifest'), file('sig'), file(key)],
    { encoding: 'utf8' });
  try {
    const keys = generateKeyPairSync('ml-dsa-65');
    writeFileSync(file('private'), keys.privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
    writeFileSync(file('public'), keys.publicKey.export({ format: 'pem', type: 'spki' }));
    // Synthetic digests only; no key in this test can promote real images.
    writeFileSync(file('manifest'), candidate('cli-check', 'f'.repeat(40), true, 'linux/amd64',
      `sha256:${'a'.repeat(64)}`, `sha256:${'b'.repeat(64)}`));
    const ids = (release, source) => spawnSync(process.execPath, [new URL('./release.mjs', import.meta.url).pathname,
      'receipt-ids', release, source, file('manifest')], { encoding: 'utf8' });
    assert.equal(ids('cli-check', 'f'.repeat(40)).stdout.trim(), `sha256:${'a'.repeat(64)} sha256:${'b'.repeat(64)} linux/amd64`);
    assert.notEqual(ids('other', 'f'.repeat(40)).status, 0);
    assert.notEqual(ids('cli-check', 'e'.repeat(40)).status, 0);
    chmodSync(file('private'), 0o644);
    assert.equal(cli('sign', 'cli-check', 'private').status, 1);
    chmodSync(file('private'), 0o600);
    assert.equal(cli('sign', 'cli-check', 'private').status, 0);
    assert.equal(cli('sign', 'cli-check', 'private').status, 1);
    const verified = cli('verify-ids', 'cli-check', 'public');
    assert.equal(verified.status, 0);
    assert.equal(verified.stdout.trim(), `sha256:${'a'.repeat(64)} sha256:${'b'.repeat(64)} linux/amd64`);
    assert.equal(cli('verify', 'cli-check', 'private').status, 1);
    assert.equal(cli('verify', 'other', 'public').status, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
