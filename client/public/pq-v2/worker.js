/* global self, crypto, TextEncoder, TextDecoder, TransformStream, AbortController */
import loadProvider from './tls.mjs';

const WIRE = 16384, TLS_FRAGMENT = 16000, MESSAGE = 128 * 1024, FRAME = 16 * 1024 * 1024;
const ROOM_SEED = 32;
const sources = ['mic', 'camera', 'screen', 'screen-audio'];
const hasTransforms = 'onrtctransform' in self && typeof self.RTCRtpScriptTransformer === 'function' &&
  typeof TransformStream === 'function';
const encoder = new TextEncoder(), decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const emit = (event, value, transfer = []) => self.postMessage({ event, value }, transfer);
let phase = 'new', lib, cert, host, context, profile;
const slots = new Map(), lastId = [0, 0];
const header = new Uint8Array(5);
let headerUsed = 0, body, bodyUsed = 0;

function requireThat(ok, reason) {
  if (!ok) throw new Error(reason);
}
function fields(value, ...names) {
  return value !== null && typeof value === 'object' && Object.keys(value).length === names.length &&
    names.every(name => Object.hasOwn(value, name));
}
function ownedBytes(value, limit) {
  return value instanceof Uint8Array && value.buffer instanceof ArrayBuffer && value.byteOffset === 0 &&
    value.length === value.buffer.byteLength && value.length > 0 && value.length <= limit;
}
function discardKey(value) {
  const key = value?.privateKey;
  if (key instanceof Uint8Array && key.buffer instanceof ArrayBuffer && key.byteLength) key.fill(0);
}
function fail(error) {
  const reason = error instanceof Error ? error.message : 'Protected peer failed';
  if (phase !== 'failed') {
    phase = 'failed';
    cert = context = body = undefined;
    for (const slot of slots.values()) slot.abort.abort();
    emit('failure', reason);
  }
  return reason;
}
function checked(value, operation) {
  requireThat(value >= 0, `${operation} failed`);
  return value;
}
function copyOut(n, ptr = lib._outbuf()) {
  return lib.HEAPU8.slice(ptr, ptr + n);
}
function put(bytes) {
  requireThat(bytes.length > 0 && bytes.length <= 32768, 'Provider input outside bounds');
  lib.HEAPU8.set(bytes, lib._inbuf());
  return bytes.length;
}
function textBytes(text, limit) {
  requireThat(typeof text === 'string' && text.length <= limit, 'Text outside bounds');
  const bytes = encoder.encode(text);
  requireThat(bytes.length <= limit && decoder.decode(bytes) === text, 'Invalid or oversize UTF-8');
  return bytes;
}
function drain() {
  for (;;) {
    const n = checked(lib._drain_record(), 'TLS record framing');
    if (!n) return;
    const record = copyOut(n);
    emit('wire', record, [record.buffer]);
  }
}
function write(type, bytes) {
  const packet = new Uint8Array(5 + bytes.length);
  packet[0] = type;
  new DataView(packet.buffer).setUint32(1, bytes.length);
  packet.set(bytes, 5);
  for (let at = 0; at < packet.length; at += TLS_FRAGMENT) {
    checked(lib._send_app(put(packet.subarray(at, at + TLS_FRAGMENT))), 'TLS write');
    drain();
  }
}
function install(slot) {
  checked(lib._install_media(slot.rx, slot.index, slot.keyId), 'SFrame key installation');
}
function complete(type, bytes) {
  if (phase === 'confirming') {
    checked(lib._verify_context(put(bytes)), 'Peer exporter confirmation');
    for (const slot of [...slots.values()].sort((a, b) => a.keyId - b.keyId)) install(slot);
    phase = 'ready';
    emit('ready', profile);
    return;
  }
  const kind = type < 4 ? 'data' : 'chat', binary = type === 3 || type === 5;
  emit('message', { kind, data: binary ? bytes.buffer : decoder.decode(bytes) }, binary ? [bytes.buffer] : []);
}
function parse(bytes) {
  let at = 0;
  while (at < bytes.length) {
    if (!body) {
      const n = Math.min(header.length - headerUsed, bytes.length - at);
      header.set(bytes.subarray(at, at + n), headerUsed);
      at += n; headerUsed += n;
      const type = header[0];
      requireThat(phase === 'confirming' ? type === 1 : phase === 'ready' && type >= 2 && type <= 5,
        'Unexpected application record for peer state');
      if (headerUsed !== header.length) return;
      const size = new DataView(header.buffer).getUint32(1);
      requireThat(type === 1 ? size === 32 : size <= MESSAGE, 'Invalid application record length');
      body = new Uint8Array(size);
      bodyUsed = 0;
    }
    const n = Math.min(body.length - bodyUsed, bytes.length - at);
    body.set(bytes.subarray(at, at + n), bodyUsed);
    at += n; bodyUsed += n;
    if (bodyUsed === body.length) {
      const payload = body;
      body = undefined;
      headerUsed = 0;
      complete(header[0], payload);
    }
  }
}
function pump() {
  if (phase === 'handshake') {
    const done = lib._handshake();
    requireThat(done >= 0, 'Pinned mutual TLS handshake failed for the invitation or room introduction. Check both device clocks. If they are correct, ask the host for a fresh link.');
    drain();
    if (!done) return;
    profile = {
      protocol: lib.UTF8ToString(lib._protocol_name()), group: lib.UTF8ToString(lib._group_name()),
      cipher: lib.UTF8ToString(lib._cipher_name()), signature: lib.UTF8ToString(lib._peer_sig()),
      sframe: 'AES_GCM_256_SHA512', provider: lib.UTF8ToString(lib._version()),
    };
    requireThat(profile.protocol === 'TLSv1.3' && profile.group === 'X25519MLKEM768' &&
      profile.cipher === 'TLS_AES_256_GCM_SHA384' && profile.signature.toLowerCase().replaceAll('-', '') === 'mldsa65',
    'Required TLS profile was not negotiated');
    const proof = copyOut(checked(lib._bind_context(put(context)), 'TLS context binding'));
    context = undefined;
    phase = 'confirming';
    write(1, proof);
  }
  for (;;) {
    const n = checked(lib._read_app(), 'TLS read');
    if (!n) break;
    parse(copyOut(n));
  }
  drain();
}

async function command(op, value) {
  requireThat(phase !== 'failed', 'Peer is closed');
  switch (op) {
    case 'room-identity':
    case 'identity': {
      const mint = op === 'room-identity';
      requireThat(phase === 'new' && (!mint || (value === undefined && !slots.size)), 'Unexpected identity request');
      if (value !== undefined) requireThat(fields(value, 'certificate', 'privateKey') &&
        ownedBytes(value.certificate, WIRE) && ownedBytes(value.privateKey, ROOM_SEED) &&
        value.privateKey.length === ROOM_SEED, 'Invalid room credential');
      requireThat((mint || hasTransforms) && crypto?.subtle, 'Required encoded transforms or secure context unavailable');
      lib = await loadProvider();
      requireThat(phase === 'new' && lib._sframe_known_answer() === 1, 'Compiled SFrame self-check failed');
      let identity;
      if (mint || value !== undefined) {
        try {
          if (mint) {
            const certificate = copyOut(checked(lib._room_identity(), 'Room ML-DSA-65 generation'));
            phase = 'issued';
            return { certificate, privateKey: copyOut(ROOM_SEED, lib._room_seedbuf()) };
          }
          lib.HEAPU8.set(value.privateKey, lib._room_seedbuf());
          value.privateKey.fill(0);
          const size = lib._import_identity(put(value.certificate), value.privateKey.length);
          requireThat(size > 0, 'Room ML-DSA-65 credential import failed. Check your device clock and rejoin the room.');
          identity = copyOut(size);
        } finally {
          lib._clear_room_seed();
        }
      } else {
        identity = copyOut(checked(lib._identity(), 'ML-DSA-65 identity'));
      }
      phase = 'identity';
      return identity;
    }
    case 'pin': {
      requireThat(phase === 'identity' && fields(value, 'cert', 'code') && value.cert instanceof Uint8Array && value.cert.buffer instanceof ArrayBuffer &&
        value.cert.length > 0 && value.cert.length <= WIRE && typeof value.code === 'string' &&
        value.code.length <= 256, 'Invalid peer certificate or pin');
      const code = value.code.replace(/[\s:-]/g, '').toLowerCase();
      const copy = value.cert.slice();
      const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', copy));
      requireThat(phase === 'identity' && /^[0-9a-f]{64}$/.test(code) &&
        Array.from(hash, b => b.toString(16).padStart(2, '0')).join('') === code,
      'The peer fingerprint does not match the invitation or room introduction. Ask the host for a fresh link.');
      cert = copy;
      phase = 'pinned';
      return;
    }
    case 'start':
      requireThat(phase === 'pinned' && fields(value, 'host', 'context') && typeof value.host === 'boolean',
        'TLS requires a pinned peer fingerprint from the invitation or room introduction.');
      host = value.host;
      context = textBytes(value.context, 8192);
      requireThat(context.length > 0, 'Empty TLS exporter context');
      for (const slot of slots.values()) checkRole(slot);
      checked(lib._start(host ? 1 : 0, put(cert)), 'Peer trust');
      cert = undefined;
      phase = 'handshake';
      pump();
      return;
    case 'wire':
      requireThat(['handshake', 'confirming', 'ready'].includes(phase) && value instanceof Uint8Array &&
        value.buffer instanceof ArrayBuffer && value.length > 0 && value.length <= WIRE, 'Invalid TLS transport input');
      checked(lib._feed(put(value)), 'TLS feed');
      pump();
      return;
    case 'send': {
      requireThat(phase === 'ready' && fields(value, 'kind', 'data') && (value.kind === 'chat' || value.kind === 'data'),
        'Cannot send before confirmation or with unknown kind');
      const binary = value.data instanceof ArrayBuffer;
      const bytes = binary ? new Uint8Array(value.data) : textBytes(value.data, MESSAGE);
      requireThat(bytes.length <= MESSAGE, 'Application message exceeds 128 KiB');
      write((value.kind === 'chat' ? 4 : 2) + Number(binary), bytes);
      return;
    }
    default: throw new Error('Unknown protected-peer operation');
  }
}

// Serialize identity initialization, fingerprint hashing, and all subsequent
// requests in port order; neither asynchronous operation opens a state race.
let tail = Promise.resolve();
const pendingIds = new Set();
self.onmessage = ({ data }) => {
  const { id, op, value } = data ?? {};
  if (!(Number.isSafeInteger(id) || (typeof id === 'string' && id.length > 0 && id.length <= 128)) ||
      pendingIds.has(id) || pendingIds.size >= 64) {
    discardKey(value);
    self.postMessage({ id, error: fail(new Error('Invalid, duplicate, or excessive protected-peer request')) });
    return;
  }
  pendingIds.add(id);
  tail = tail.then(async () => {
    let result;
    try {
      result = await command(op, value);
      const transfer = op === 'room-identity' ? [result.certificate.buffer, result.privateKey.buffer] :
        result instanceof Uint8Array ? [result.buffer] : [];
      self.postMessage({ id, result }, transfer);
    } catch (e) {
      self.postMessage({ id, error: fail(e) });
    } finally {
      discardKey(value);
      discardKey(result); // Normally detached; scrub if postMessage failed.
      pendingIds.delete(id);
      if (phase === 'issued') self.close?.();
    }
  });
};

function checkRole(slot) {
  requireThat((slot.keyId % 2 === 1) === (slot.rx ? !host : host), 'SFrame key ID has the wrong sender role');
}
self.onrtctransform = ({ transformer }) => {
  try {
    requireThat(phase !== 'failed' && phase !== 'issued' && hasTransforms, 'Encoded transform unavailable');
    const { direction, source, keyId } = transformer.options ?? {};
    const index = sources.indexOf(source), rx = Number(direction === 'receive');
    requireThat((direction === 'send' || direction === 'receive') && index >= 0 &&
      Number.isInteger(keyId) && keyId > lastId[rx] && keyId <= 32767, 'Invalid or reused SFrame mapping');
    const key = index + rx * sources.length;
    const slot = { keyId, rx, index, abort: new AbortController() };
    if (host !== undefined) checkRole(slot);
    if (phase === 'ready') install(slot);
    const previous = slots.get(key);
    slots.set(key, slot);
    previous?.abort.abort();
    lastId[rx] = keyId;
    let first = true;
    const stream = new TransformStream({
      transform(frame, controller) {
        if (phase !== 'ready' || slots.get(key) !== slot) return;
        try {
          const data = frame.data;
          requireThat(data instanceof ArrayBuffer && data.byteLength <= FRAME + (rx ? 33 : 0), 'Invalid encoded frame size');
          const inputBytes = data.byteLength;
          if (!inputBytes) return; // Browser gap frame; no authenticated content.
          const ptr = lib._prepare_frame(inputBytes);
          requireThat(ptr, 'SFrame allocation failed');
          lib.HEAPU8.set(new Uint8Array(data), ptr); // prepare_frame may grow the WASM heap.
          const size = checked(lib._media_frame(rx, index, keyId, inputBytes), 'SFrame authentication or key selection');
          if (!size) return; // Authenticated counter already delivered, or outside the replay window.
          const output = copyOut(size, lib._frame_output());
          frame.data = output.buffer;
          controller.enqueue(frame);
          if (first) {
            first = false;
            emit('media', { direction, source, keyId, inputBytes, outputBytes: size });
          }
        } catch (e) {
          fail(e);
          controller.error(e);
        }
      },
    });
    transformer.readable.pipeThrough(stream, { signal: slot.abort.signal })
      .pipeTo(transformer.writable, { signal: slot.abort.signal })
      .catch(e => { if (slots.get(key) === slot && !slot.abort.signal.aborted) fail(e); });
  } catch (e) {
    fail(e);
  }
};
