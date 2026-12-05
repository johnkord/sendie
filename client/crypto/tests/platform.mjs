// Node supplies WebCrypto/WASM. This separate port models only the browser's
// encoded-transform event and frame streams; the release worker is unmodified.
import { parentPort, workerData } from 'node:worker_threads';
import { setImmediate } from 'node:timers/promises';
import { TransformStream, WritableStream } from 'node:stream/web';

// Emscripten's CLOCK_REALTIME uses Date.now(). Offset only this worker's wall
// clock; its monotonic clock, timeouts and OpenSSL verification are unmodified.
if (workerData.clockOffsetMs) {
  const now = Date.now;
  Date.now = () => now() + workerData.clockOffsetMs;
}
globalThis.self = {
  postMessage: (data, transfer) => parentPort.postMessage(data, transfer),
  ...(workerData.transforms ? { onrtctransform: null, RTCRtpScriptTransformer: class {} } : {}),
};
await import('../../public/pq-v2/worker.js');
parentPort.on('message', data => globalThis.self.onmessage({ data }));
const streams = new Map(), platform = workerData.port;
platform.on('message', async ({ id, options, stream, bytes }) => {
  try {
    if (options) {
      const input = new TransformStream();
      const slot = { writer: input.writable.getWriter() };
      slot.writer.closed.catch(() => {});
      const writable = new WritableStream({ write(frame) { slot.output = frame.data; } });
      globalThis.self.onrtctransform({ transformer: { options, readable: input.readable, writable } });
      streams.set(stream, slot);
      platform.postMessage({ id });
    } else {
      const slot = streams.get(stream);
      slot.output = null;
      await slot.writer.write({ data: bytes });
      await setImmediate();
      platform.postMessage({ id, result: slot.output }, slot.output ? [slot.output] : []);
    }
  } catch (e) {
    platform.postMessage({ id, error: String(e) });
  }
});
