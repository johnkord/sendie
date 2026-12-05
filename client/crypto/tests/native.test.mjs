import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { connect } from 'node:net';
import { test } from 'node:test';
import { createServer } from 'node:tls';
import { fileURLToPath, URL } from 'node:url';
import { Peer, context, fingerprint } from './peer.mjs';

// The native peer uses the test-only Go helper only to generate a
// disposable keypair/certificate. Node/OpenSSL, not the Wasm adapter, runs TLS
// and computes and encodes both role-specific exporter proofs.
const helper = fileURLToPath(new URL('./interop/build/native/keygen', import.meta.url));
const opts = { timeout: 20000 };
const pem = (name, value) => `-----BEGIN ${name}-----\n${value.match(/.{1,64}/g).join('\n')}\n-----END ${name}-----\n`;
function packet(type, bytes, declared = bytes.length) {
  const header = Buffer.alloc(5);
  header[0] = type;
  header.writeUInt32BE(declared, 1);
  return Buffer.concat([header, bytes]);
}
async function native(t) {
  const peer = new Peer(t);
  const own = await peer.rpc('identity');
  const { Cert, Key } = JSON.parse(execFileSync(helper, ['keygen'], { timeout: 5000 }));
  const cert = Buffer.from(Cert, 'base64');
  const server = createServer({ cert: pem('CERTIFICATE', Cert), key: pem('PRIVATE KEY', Key),
    ca: pem('CERTIFICATE', Buffer.from(own).toString('base64')), requestCert: true, rejectUnauthorized: true,
    minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3', ecdhCurve: 'X25519MLKEM768',
    sigalgs: 'mldsa65', ciphers: 'TLS_AES_256_GCM_SHA384' });
  const connected = once(server, 'secureConnection');
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const socket = connect(server.address().port, '127.0.0.1');
  let session;
  t.after(() => { session?.destroy(); socket.destroy(); server.close(); });
  await once(socket, 'connect');
  peer.on('wire', bytes => socket.write(bytes));
  let feed = Promise.resolve();
  socket.on('data', data => {
    for (let at = 0; at < data.length; at += 16384) {
      const fragment = data.subarray(at, at + 16384);
      feed = feed.then(() => peer.rpc('wire', fragment)).catch(() => {});
    }
  });
  await peer.rpc('pin', { cert, code: fingerprint(cert) });
  await peer.rpc('start', { host: true, context });
  [session] = await connected;
  assert.ok(session.authorized && !session.isSessionReused());
  assert.deepEqual(session.getPeerCertificate().raw, Buffer.from(own));
  const derive = role => session.exportKeyingMaterial(32, `EXPORTER-Sendie-v2-${role}-confirmation`, Buffer.from(context));
  const clientProof = packet(1, derive('client')), serverProof = packet(1, derive('server'));
  const first = [];
  while (Buffer.concat(first).length < 37) first.push((await once(session, 'data'))[0]);
  assert.deepEqual(Buffer.concat(first), clientProof);
  assert.equal(peer.logs.ready.length, 0, 'local TLS Finished alone never releases content');
  return { peer, session, clientProof, serverProof };
}

test('native TLS peer independently verifies the production exporter and split/coalesced typed framing', opts, async t => {
  const { peer, session, serverProof } = await native(t);
  const txt = packet(4, Buffer.from('🌍 native chat')), bin = packet(3, Buffer.from([255, 0, 128]));
  session.write(serverProof.subarray(0, 4));
  session.write(Buffer.concat([serverProof.subarray(4), txt, bin]));
  await peer.until('ready');
  while (peer.logs.message.length < 2) await once(peer, 'message');
  assert.deepEqual(peer.logs.message, [
    { kind: 'chat', data: '🌍 native chat' }, { kind: 'data', data: Uint8Array.of(255, 0, 128).buffer },
  ]);
  const bytes = Buffer.alloc(65536, 0x96), pieces = [];
  let size = 0;
  session.on('data', n => { pieces.push(n); size += n.length; });
  await peer.rpc('send', { kind: 'chat', data: Uint8Array.from(bytes).buffer });
  while (size < 65541) await once(session, 'data');
  assert.deepEqual(Buffer.concat(pieces), packet(5, bytes));
  session.write(packet(2, Buffer.alloc(0), 128 * 1024 + 1));
  assert.match(await peer.until('failure'), /length/);
  assert.equal(peer.logs.message.length, 2);
});

test('native TLS cannot release wrong-stage, reflected, truncated or non-UTF-8 application records', opts, async t => {
  for (const refusal of ['wrong-stage', 'reflection', 'partial', 'bad-text']) {
    const { peer, session, clientProof, serverProof } = await native(t);
    if (refusal === 'reflection') session.write(clientProof);
    else if (refusal === 'wrong-stage') session.write(packet(2, Buffer.from('unconfirmed')));
    else {
      session.write(serverProof);
      await peer.until('ready');
      if (refusal === 'partial') session.end(packet(3, Buffer.from('partial'), 65536));
      else session.write(packet(4, Buffer.from([0xff, 0xfe])));
    }
    await peer.until('failure');
    assert.equal(peer.logs.message.length, 0);
    assert.equal(peer.logs.ready.length, refusal === 'wrong-stage' || refusal === 'reflection' ? 0 : 1);
  }
});
