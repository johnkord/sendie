// The pinned TS 5.6 predates generic typed arrays. slice() returns
// Uint8Array<ArrayBuffer> on newer compilers; exclude shared buffers on both.
type OwnedBytes = ReturnType<Uint8Array['slice']> & { readonly buffer: ArrayBuffer };

export interface RoomCredential {
  certificate: OwnedBytes;
  privateKey: OwnedBytes;
  pin: string;
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function ownedBytes(value: unknown, limit: number): value is OwnedBytes {
  return value instanceof Uint8Array && value.buffer instanceof ArrayBuffer && value.byteOffset === 0 &&
    value.byteLength === value.buffer.byteLength && value.byteLength > 0 && value.byteLength <= limit;
}

/** Call once per room visit. Transfer only copies to peer workers; wipe the owner's seed on leave. */
export async function createRoomCredential(): Promise<RoomCredential> {
  if (typeof Worker !== 'function' || !globalThis.crypto?.subtle) throw new Error('Room credentials require a secure browser context.');
  const worker = new Worker('/pq-v2/worker.js', { type: 'module' });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const { certificate, privateKey } = await new Promise<Omit<RoomCredential, 'pin'>>((resolve, reject) => {
    const fail = () => reject(new Error('The post-quantum room credential could not be created.'));
    timer = setTimeout(fail, 15_000);
    worker.onerror = event => { event.preventDefault(); fail(); };
    worker.onmessageerror = fail;
    worker.onmessage = ({ data }: MessageEvent<unknown>) => {
      const material = object(data) && object(data.result) ? data.result : null;
      const key = material?.privateKey, cert = material?.certificate;
      if (object(data) && data.id === 1 && !('error' in data) && material && Object.keys(material).length === 2 &&
          ownedBytes(cert, 16_384) && cert[0] === 0x30 && ownedBytes(key, 32) && key.length === 32 && key.buffer !== cert.buffer) {
        resolve({ certificate: cert, privateKey: key });
      } else {
        if (key instanceof Uint8Array && key.buffer instanceof ArrayBuffer && key.byteLength) key.fill(0);
        fail();
      }
    };
    worker.postMessage({ id: 1, op: 'room-identity' });
  }).finally(() => {
    clearTimeout(timer);
    worker.onmessage = worker.onmessageerror = worker.onerror = null;
    worker.terminate();
  });

  try {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', certificate));
    const pin = Array.from(digest, b => b.toString(16).padStart(2, '0')).join('');
    return { certificate, privateKey, pin };
  } catch (error) {
    privateKey.fill(0);
    throw error;
  }
}
