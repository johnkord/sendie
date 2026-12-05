/* global AbortSignal */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { URL } from 'node:url';
import { Worker, MessageChannel } from 'node:worker_threads';

export const fingerprint = bytes => createHash('sha256').update(bytes).digest('hex');
export const context = '["sendie/room/v2","room","alice","sha-256 aa","bob","sha-256 bb"]';
export class Peer extends EventEmitter {
  logs = { wire: [], ready: [], message: [], failure: [], media: [] };
  pending = new Map();
  index = 0;
  constructor(t, transforms = true, clockOffsetMs = 0) {
    super();
    const { port1, port2 } = new MessageChannel();
    this.port = port1;
    this.worker = new Worker(new URL('./platform.mjs', import.meta.url), {
      workerData: { port: port2, transforms, clockOffsetMs }, transferList: [port2],
    });
    const handle = ({ id, event, value, result, error }) => {
      if (event) {
        assert.ok(Object.hasOwn(this.logs, event), `unexpected event ${event}`);
        this.logs[event].push(value);
        this.emit(event, value);
      } else {
        const done = this.pending.get(id);
        assert.ok(done, 'Every command gets exactly one reply');
        this.pending.delete(id);
        if (error) done.reject(new Error(error)); else done.resolve(result);
      }
    };
    this.worker.on('message', handle);
    this.port.on('message', handle);
    t.after(async () => { this.port.close(); await this.worker.terminate(); });
  }
  call(channel, data, transfer = []) {
    const id = ++this.index;
    const result = new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
    channel.postMessage({ id, ...data }, transfer);
    return result;
  }
  rpc(op, value, transfer = []) { return this.call(this.worker, { op, value }, transfer); }
  install(direction, source, keyId) {
    return this.call(this.port, { stream: `${direction}:${keyId}`, options: { direction, source, keyId } });
  }
  frame(direction, keyId, bytes) {
    const data = Uint8Array.from(bytes).buffer;
    return this.call(this.port, { stream: `${direction}:${keyId}`, bytes: data }, [data]);
  }
  async until(event, matches = () => true) {
    const signal = AbortSignal.timeout(8000);
    for (;;) {
      const seen = this.logs[event].find(matches);
      if (seen !== undefined) return seen;
      await once(this, event, { signal });
    }
  }
}
export async function pair(t, otherContext = context, credentials = [], clockOffsets = []) {
  const a = new Peer(t, true, clockOffsets[0]), b = new Peer(t, true, clockOffsets[1]);
  const [alice, bob] = await Promise.all([a, b].map(async (peer, i) => {
    const room = credentials[i];
    if (!room) return peer.rpc('identity');
    const privateKey = room.privateKey.slice();
    const reply = peer.rpc('identity', { certificate: room.certificate, privateKey }, [privateKey.buffer]);
    assert.equal(privateKey.byteLength, 0, 'the peer owns only a disposable transfer');
    const cert = await reply;
    assert.deepEqual(cert, room.certificate, 'import returns the exact room DER');
    return cert;
  }));
  assert.ok(alice instanceof Uint8Array && bob instanceof Uint8Array);
  assert.notDeepEqual(alice, bob);
  await Promise.all([[a, bob], [b, alice]].map(([p, cert]) =>
    p.rpc('pin', { cert, code: fingerprint(cert).toUpperCase().match(/.{4}/g).join('-') })));
  await b.rpc('start', { host: false, context: otherContext });
  await a.rpc('start', { host: true, context });
  return [a, b];
}
export async function flush(a, b, split = false) {
  while (a.logs.wire.length || b.logs.wire.length) {
    for (const [from, to] of [[a, b], [b, a]]) {
      for (const record of from.logs.wire.splice(0)) {
        assert.ok(record instanceof Uint8Array && record.length > 5 && record.length <= 16384);
        assert.equal(record.length, 5 + record[3] * 256 + record[4], 'one complete TLS record per outbound frame');
        if (split) {
          await to.rpc('wire', record.slice(0, 3));
          await to.rpc('wire', record.slice(3));
        } else await to.rpc('wire', record);
      }
    }
  }
}
