#!/usr/bin/env node
// Publisher ONLY. Never install on the VM or connect the offline signer to ACR.
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkedGate, digest, loadProfile, manifestConfig, need, prepare, Refusal, repo, requireLiveProfile, requireRef, roles, sourceChild } from './release.mjs';

const usage = `Node 24 with ML-DSA-65 on the clean gate's Linux/amd64 publisher, Docker Engine API 1.46+, buildx, GNU tar:
  publish.mjs publish PROFILE RELEASE COMMIT CLEAN_GATE.json NEW_BUNDLE_DIRECTORY
  publish.mjs collect PROFILE RELEASE COMMIT CLEAN_GATE.json GATEWAY_REPO@DIGEST SERVER_REPO@DIGEST NEW_BUNDLE_DIRECTORY
collect is read-only at ACR. It reads the existing index/manifest by exact digest, selects
one linux/amd64 child (ignores unknown attestation platforms), pulls that child locally,
and hashes the original config blob. No tag or push. Use this for already published roots.
publish instead pushes the two tested local IDs (no build) to the two independently configured ACR repositories,
using unique upload tags and existing scoped Docker authentication. Tags/layers may remain if
interrupted; never sign a partial bundle. No key, password, registry argument or "latest".
Transfer the bundle to the offline signer; deliver the original gate separately.`;
const host = ['--host', 'unix:///var/run/docker.sock'];
const gitRoot = fileURLToPath(new URL('../../', import.meta.url));

function run(program, argv, step, discard = false) {
  const result = spawnSync(program, argv, {
    cwd: gitRoot, stdio: ['ignore', discard ? 'ignore' : 'pipe', 'ignore'], maxBuffer: 128 * 1024,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, LC_ALL: 'C' },
  });
  need(result.status === 0, step);
  return result.stdout;
}
const docker = (args, step, discard) => run('docker', [...host, ...args], step, discard);
function sourceBlob(id, hash, config = false) {
  // Stream locally; never extract image layers or buffer a docker save in memory.
  const hex = hash.slice(7);
  for (const entry of [`blobs/sha256/${hex}`, ...(config ? [`${hex}.json`] : [])]) {
    let raw;
    try {
      raw = run('bash', ['-o', 'pipefail', '-c', 'docker --host unix:///var/run/docker.sock image save "$1" | tar -xOf - "$2"',
        'read-content-addressed-blob', id, entry], 'archive member unavailable');
    } catch (e) { if (e instanceof Refusal) continue; throw e; }
    need(digest(raw) === hash, 'archive blob does not have the required content digest');
    return raw;
  }
  throw new Refusal('cannot prove image identity from the local Docker archive');
}

function checkPublisher(source, gate) {
  const git = args => run('git', ['--no-optional-locks', ...args], 'cannot validate publisher checkout').toString().trim();
  need(git(['rev-parse', 'HEAD']) === source && !git(['status', '--porcelain', '--untracked-files=normal']),
    'publisher must use the clean reviewed gate commit');
  for (const role of roles) {
    const actual = docker(['image', 'inspect', '--format', '{{.Id}} {{.Os}}/{{.Architecture}}', gate[role]],
      'both tested local images must already exist').toString().trim();
    need(actual === `${gate[role]} linux/amd64`, 'wrong image ID or platform on publisher');
  }
}
async function assemble(profileFile, release, source, gateFile, bundle, existing) {
  const profile = loadProfile(profileFile, bundle);
  requireLiveProfile(profile);
  const gate = await checkedGate(release, source, gateFile, bundle);
  if (existing) roles.forEach((role, i) => requireRef(profile, role, existing[i]));
  need(docker(['version', '--format', '{{.Server.Os}}/{{.Server.Arch}}'], 'local Docker unavailable').toString().trim() ===
    'linux/amd64', 'Linux/amd64 Docker daemon required');
  if (!existing) checkPublisher(source, gate);
  mkdirSync(bundle, { mode: 0o700 }); // Refuse to overwrite even an empty existing bundle.
  const save = (name, raw) => writeFileSync(join(bundle, name), raw, { flag: 'wx', mode: 0o600 });
  const tag = `upload-${randomUUID()}`, refs = [];
  const inspect = ref => docker(['buildx', 'imagetools', 'inspect', '--raw', ref], 'cannot read raw ACR manifest');
  for (const [i, role] of roles.entries()) {
    const id = gate[role], repository = repo(profile, role);
    let ref = existing?.[i];
    if (!ref) {
      const name = `${repository}:${tag}`;
      docker(['image', 'tag', id, name], 'tagging tested image failed', true);
      docker(['image', 'push', '--platform', 'linux/amd64', name], 'single-platform push failed', true);
      ref = `${repository}@${digest(inspect(name))}`;
    }
    const root = inspect(ref), rootDigest = digest(root);
    need(ref === `${repository}@${rootDigest}`, 'ACR does not serve the requested root digest');
    const dist = sourceChild(root) ?? rootDigest, platformRef = `${repository}@${dist}`;
    const raw = dist === rootDigest ? root : inspect(platformRef);
    need(digest(raw) === dist, 'ACR returned a different platform manifest');
    const config = manifestConfig(raw);
    if (dist !== rootDigest) save(`${role}.index.json`, root);
    save(`${role}.manifest.json`, raw);
    if (![rootDigest, dist, config].includes(id)) {
      const original = sourceBlob(id, id), child = sourceChild(original);
      save(`${role}.source.json`, original);
      if (child && child !== dist) save(`${role}.source-platform.json`, sourceBlob(id, child));
    }
    docker(['image', 'pull', '--platform', 'linux/amd64', platformRef], 'cannot pull signed-candidate child by digest', true);
    save(`${role}.config.json`, sourceBlob(platformRef, config, true));
    refs.push(ref);
  }
  await prepare(profileFile, release, source, gateFile, ...refs, bundle);
  console.log(`Unsigned bundle prepared for ${release}. No release signed or deployed.`);
}
try {
  const [op, ...args] = process.argv.slice(2);
  if (op === '--help' && !args.length) console.log(usage);
  else if (op === 'publish' && args.length === 5) await assemble(...args);
  else if (op === 'collect' && args.length === 7) await assemble(...args.slice(0, 4), args[6], args.slice(4, 6));
  else throw new Refusal(usage);
} catch (e) {
  console.error(`Publication refused: ${e instanceof Refusal ? e.message : 'invalid, missing or existing input/output'}`);
  process.exitCode = 1;
}
