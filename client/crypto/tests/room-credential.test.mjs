import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { test } from 'node:test';
import { URL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { MessageChannel, Worker } from 'node:worker_threads';
import { createRoomCredential } from '../../src/services/roomCredential.ts';
import { Peer, context, fingerprint, pair, flush } from './peer.mjs';

const opts = { timeout: 30000 };
const minute = 60_000, roomLifetime = 24 * 60 * minute, skewAllowance = 10 * minute;

// Adapt the page's dedicated Worker port, without replacing its crypto, Wasm or RPC.
function browserWorkers(t) {
  const original = globalThis.Worker;
  const live = new Set();
  class DedicatedWorker {
    constructor(path, options) {
      assert.equal(path, '/pq-v2/worker.js');
      assert.deepEqual(options, { type: 'module' });
      const { port1, port2 } = new MessageChannel();
      this.port = port1;
      this.worker = new Worker(new URL('./platform.mjs', import.meta.url), {
        workerData: { port: port2, transforms: false }, transferList: [port2],
      });
      this.worker.on('message', data => this.onmessage?.({ data }));
      this.worker.on('messageerror', () => this.onmessageerror?.());
      this.worker.on('error', () => this.onerror?.({ preventDefault() {} }));
      live.add(this);
    }
    postMessage(data) { this.worker.postMessage(data); }
    terminate() { this.port.close(); live.delete(this); return this.worker.terminate(); }
  }
  globalThis.Worker = DedicatedWorker;
  t.after(async () => {
    if (original === undefined) delete globalThis.Worker; else globalThis.Worker = original;
    await Promise.all([...live].map(worker => worker.terminate()));
  });
  return live;
}

test('room visits mint distinct pins; repeated room credentials do not repeat TLS or SFrame keys', opts, async t => {
  const live = browserWorkers(t);
  const earliestIssue = Math.floor(Date.now() / 1000) * 1000;
  const rooms = await Promise.all([createRoomCredential(), createRoomCredential()]);
  const latestIssue = Date.now();
  t.after(() => rooms.forEach(room => room.privateKey.fill(0)));
  assert.equal(live.size, 0, 'generation workers are terminated before the credential is returned');
  for (const room of rooms) {
    const leaf = new X509Certificate(room.certificate);
    assert.equal(leaf.publicKey.asymmetricKeyType, 'ml-dsa-65');
    assert.ok(leaf.verify(leaf.publicKey));
    const issue = leaf.validFromDate.getTime() + skewAllowance;
    assert.ok(issue >= earliestIssue && issue <= latestIssue, 'notBefore is backdated by ten minutes');
    assert.equal(leaf.validToDate - leaf.validFromDate, roomLifetime + 2 * skewAllowance);
    assert.equal(room.pin, fingerprint(room.certificate));
  }
  assert.notEqual(rooms[0].pin, rooms[1].pin);
  const links = await Promise.all([pair(t, context, rooms), pair(t, context, rooms)]);
  const clear = Uint8Array.of(5, 8, 13);
  const epochs = await Promise.all(links.map(async ([tx, rx]) => {
    await flush(tx, rx);
    assert.equal(tx.logs.ready.length, 1);
    assert.equal(rx.logs.ready.length, 1);
    await tx.install('send', 'mic', 1);
    await rx.install('receive', 'mic', 1);
    const frame = new Uint8Array(await tx.frame('send', 1, clear));
    await rx.rpc('send', { kind: 'chat', data: 'same message' });
    assert.equal(rx.logs.wire.length, 1);
    return { tx, rx, frame, record: rx.logs.wire.shift() };
  }));
  const [first, next] = epochs;
  assert.ok(!isDeepStrictEqual(first.frame, next.frame), 'same frame and counter, different exporter-derived keys');
  assert.ok(!isDeepStrictEqual(first.record, next.record), 'same TLS record position and message, different epoch');
  await first.tx.rpc('wire', first.record);
  assert.deepEqual(first.tx.logs.message, [{ kind: 'chat', data: 'same message' }]);
  assert.deepEqual(new Uint8Array(await first.rx.frame('receive', 1, first.frame)), clear);
  await assert.rejects(next.tx.rpc('wire', first.record), /TLS read/);
  assert.equal(next.tx.logs.message.length, 0);
  assert.equal(await next.rx.frame('receive', 1, first.frame).catch(() => null), null);
  assert.match(await next.rx.until('failure'), /SFrame authentication/);
});

test('independent device clocks: pinned TLS accepts skew within the allowance and refuses it outside, at either end of a room', opts, async t => {
  for (const difference of [9 * minute, 20 * minute]) {
    const deviceClocks = [-3 * minute, -3 * minute + difference];
    const rooms = await Promise.all(deviceClocks.map(async offset => {
      const generator = new Peer(t, false, offset);
      const room = await generator.rpc('room-identity');
      await generator.worker.terminate();
      return room;
    }));
    t.after(() => rooms.forEach(room => room.privateKey.fill(0)));
    for (const age of [0, roomLifetime]) {
      // Both local imports and exact pins succeed on their respective devices.
      // At creation the slower peer checks notBefore; near the end the faster
      // peer checks notAfter. Only the real TLS handshake can refuse here.
      const [host, guest] = await pair(t, context, rooms, deviceClocks.map(clock => clock + age));
      if (difference < skewAllowance) {
        await flush(host, guest);
        assert.equal(host.logs.ready.length, 1);
        assert.equal(guest.logs.ready.length, 1);
      } else {
        await assert.rejects(flush(host, guest), /mutual TLS handshake.*clock/);
        assert.equal((age === 0 ? host : guest).logs.failure.length, 1);
        assert.equal(host.logs.ready.length + guest.logs.ready.length, 0);
      }
    }
  }
});

test('room import rejects a mismatched key, invalid signature, trailing data, non-DER and seed length', opts, async t => {
  browserWorkers(t);
  const [room, other] = await Promise.all([createRoomCredential(), createRoomCredential()]);
  t.after(() => { room.privateKey.fill(0); other.privateKey.fill(0); });
  const cert = room.certificate;
  const damaged = cert.slice(); damaged[damaged.length - 1] ^= 1;
  const trailing = new Uint8Array(cert.length + 1); trailing.set(cert);
  const ber = new Uint8Array(cert.length + 1);
  ber.set([0x30, cert[1] + 1, 0]); ber.set(cert.subarray(2), 3); // Non-minimal outer length.
  for (const [certificate, key] of [[cert, other.privateKey], [damaged, room.privateKey],
    [trailing, room.privateKey], [ber, room.privateKey], [cert, new Uint8Array(33)]]) {
    const peer = new Peer(t);
    const privateKey = key.slice();
    await assert.rejects(peer.rpc('identity', { certificate, privateKey }, [privateKey.buffer]), /credential/);
    await assert.rejects(peer.rpc('identity'), /closed/);
    assert.equal(peer.logs.ready.length, 0);
    await peer.worker.terminate();
  }
});
