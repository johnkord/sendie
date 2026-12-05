import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { Peer, context, fingerprint, pair, flush } from './peer.mjs';

const opts = { timeout: 30000 };
test('real worker exchanges mutually verified profiles and exact bounded application messages', opts, async t => {
  const [a, b] = await pair(t);
  assert.equal(a.logs.ready.length + b.logs.ready.length, 0);
  await flush(a, b, true);
  for (const peer of [a, b]) {
    assert.equal(peer.logs.ready.length, 1);
    const { group, cipher, signature, provider, protocol, sframe } = peer.logs.ready[0];
    assert.deepEqual([protocol, group, cipher, signature.toLowerCase(), sframe],
      ['TLSv1.3', 'X25519MLKEM768', 'TLS_AES_256_GCM_SHA384', 'mldsa65', 'AES_GCM_256_SHA512']);
    assert.match(provider, /^OpenSSL 3\.5\.10 /);
  }
  const data = randomBytes(128 * 1024);
  for (const [from, to, kind, payload] of [
    [a, b, 'data', Uint8Array.from(data).buffer], [b, a, 'chat', '\uFEFF' + 'λ🌍\0'.repeat(10000)],
    [b, a, 'data', Uint8Array.from(data.subarray(0, 65536)).buffer], [a, b, 'chat', new ArrayBuffer(0)],
    [b, a, 'data', ''],
  ]) {
    await from.rpc('send', { kind, data: payload });
    if (from.logs.wire.length > 1) {
      const end = from.logs.wire.pop();
      await flush(a, b, true);
      assert.equal(to.logs.message.length, 0, 'partial application records never dispatch');
      from.logs.wire.push(end);
    }
    await flush(a, b, true);
    assert.deepEqual(to.logs.message.splice(0), [{ kind, data: payload }]);
  }
  await assert.rejects(a.rpc('send', { kind: 'data', data: new ArrayBuffer(128 * 1024 + 1) }));
  assert.equal(a.logs.wire.length, 0);
});

test('an unavailable transform, bypass commands, incorrect pin or a send before readiness closes the peer', opts, async t => {
  const unavailable = new Peer(t, false);
  await assert.rejects(unavailable.rpc('identity'), /transform/);
  const direct = new Peer(t);
  const cert = await direct.rpc('identity');
  await assert.rejects(direct.rpc('start', { host: true, context, pin: cert }), /pinned/);
  const bad = new Peer(t);
  await bad.rpc('identity');
  await assert.rejects(bad.rpc('pin', { cert, code: '0'.repeat(64) }), /fingerprint/);
  await assert.rejects(bad.rpc('pin', { cert, code: fingerprint(cert) }), /closed/);
  const unexpected = new Peer(t);
  await assert.rejects(unexpected.rpc('identity', 'probe'));
  const [early] = await pair(t);
  const count = early.logs.wire.length;
  await assert.rejects(early.rpc('send', { kind: 'chat', data: 'no' }), /confirmation/);
  assert.equal(early.logs.wire.length, count);
});

test('both context views must match; a bounded incoming wire RPC cannot skip TLS authentication', opts, async t => {
  const [a, b] = await pair(t, context + 'different');
  await assert.rejects(flush(a, b), /confirmation/);
  assert.equal(a.logs.ready.length + b.logs.ready.length, 0);
  assert.equal(a.logs.message.length + b.logs.message.length, 0);
  const [over] = await pair(t);
  await assert.rejects(over.rpc('wire', new Uint8Array(16385)), /transport/);
});

test('pinning a valid different certificate, even with the same subject, never authorizes the presented peer', opts, async t => {
  const a = new Peer(t), b = new Peer(t), replacement = new Peer(t);
  const [alice, , other] = await Promise.all([a, b, replacement].map(p => p.rpc('identity')));
  await a.rpc('pin', { cert: other, code: fingerprint(other) });
  await b.rpc('pin', { cert: alice, code: fingerprint(alice) });
  await b.rpc('start', { host: false, context });
  await a.rpc('start', { host: true, context });
  await assert.rejects(flush(a, b), /mutual TLS/);
  assert.equal(a.logs.ready.length + b.logs.ready.length, 0);
});

const sources = ['mic', 'camera', 'screen', 'screen-audio'];
test('both directions and all four sources, 16 MiB video, replacement and bounded reordered/replayed counters', opts, async t => {
  const [a, b] = await pair(t);
  for (const [sender, receiver, firstId] of [[a, b, 1], [b, a, 2]]) {
    for (const [i, source] of sources.entries()) {
      await sender.install('send', source, firstId + i * 2);
      await receiver.install('receive', source, firstId + i * 2);
    }
  }
  assert.equal(await a.frame('send', 1, [1, 2, 3]), null);
  assert.equal(a.logs.media.length, 0);
  await flush(a, b);
  for (const [sender, receiver, firstId] of [[a, b, 1], [b, a, 2]]) {
    for (const [i, source] of sources.entries()) {
      const id = firstId + i * 2;
      const clear = randomBytes(source === 'camera' && id === 3 ? 16 * 1024 * 1024 : 32 + i);
      const cipher = await sender.frame('send', id, clear);
      assert.ok(cipher.byteLength > clear.length);
      const opened = await receiver.frame('receive', id, new Uint8Array(cipher));
      assert.deepEqual(new Uint8Array(opened), new Uint8Array(clear));
      for (const [peer, direction, inputBytes, outputBytes] of [[sender, 'send', clear.length, cipher.byteLength],
        [receiver, 'receive', cipher.byteLength, clear.length]]) {
        const event = await peer.until('media', e => e.direction === direction && e.keyId === id);
        assert.deepEqual(event, { direction, source, keyId: id, inputBytes, outputBytes });
      }
    }
  }
  const sealed = [];
  for (let i = 0; i < 70; ++i) sealed.push(new Uint8Array(await a.frame('send', 1, [i])));
  for (const i of [68, 65, 67]) assert.deepEqual(new Uint8Array(await b.frame('receive', 1, sealed[i])), Uint8Array.of(i));
  for (const i of [65, 0]) assert.equal(await b.frame('receive', 1, sealed[i]), null);
  assert.equal(a.logs.media.length, 8);
  assert.equal(b.logs.media.length, 8);
  await a.install('send', 'mic', 9);
  await b.install('receive', 'mic', 9);
  const newer = new Uint8Array(await a.frame('send', 9, [0]));
  assert.notDeepEqual(newer, sealed[0]);
  assert.deepEqual(new Uint8Array(await b.frame('receive', 9, newer)), Uint8Array.of(0));
  await b.frame('receive', 9, sealed[69]).catch(() => {});
  assert.match(await b.until('failure'), /authentication or key/);
  await a.install('send', 'mic', 9);
  assert.match(await a.until('failure'), /reused/);
});

test('a correct ID cannot open the wrong source or another epoch, and a changed AEAD tag never passes', opts, async t => {
  let previous;
  for (const reason of ['tag', 'source', 'epoch']) {
    const [a, b] = await pair(t);
    await flush(a, b);
    await a.install('send', 'mic', 1);
    await b.install('receive', reason === 'source' ? 'screen-audio' : 'mic', 1);
    const frame = new Uint8Array(await a.frame('send', 1, [1, 2, 3]));
    const input = reason === 'epoch' ? previous : new Uint8Array(frame);
    if (reason === 'tag') input[input.length - 1] ^= 1;
    const output = await b.frame('receive', 1, input).catch(() => null);
    assert.equal(output, null);
    assert.match(await b.until('failure'), /authentication or key/);
    assert.equal(b.logs.media.length, 0);
    previous = frame;
  }
});

test('sender role, bounded key ID, and source-size checks are fail-closed', opts, async t => {
  const [a, b] = await pair(t);
  await flush(a, b);
  await a.install('send', 'screen', 32767);
  await b.install('receive', 'screen', 32767);
  await a.frame('send', 32767, new Uint8Array(16 * 1024 * 1024 + 1)).catch(() => {});
  assert.match(await a.until('failure'), /size/);
  assert.equal(a.logs.media.length, 0);
  await b.install('receive', 'camera', 32769);
  assert.match(await b.until('failure'), /mapping/);
  const [wrongRole] = await pair(t);
  await wrongRole.install('send', 'mic', 2);
  assert.match(await wrongRole.until('failure'), /role/);
});
