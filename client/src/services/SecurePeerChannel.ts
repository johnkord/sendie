import type { MediaSourceKind } from '../types';
import type { RoomCredential } from './roomCredential';
import { validBearer, validPin, type RoomInvite } from './roomInvite';

export const ROOM_CHANNEL = 'sendie/room/v3';
const ADMISSION = '\u001esendie/invite/v3:';
export type PeerRole = 'admitting-host' | 'pinned-host' | 'introduced-peer';
export type Intro = readonly [id: string, pin: string];
export type PeerTrust = {
  role: PeerRole; credential: RoomCredential; expectedPin?: string;
  invite: () => RoomInvite;
  admit: (pin: string, bearer: string) => boolean;
  applyRoster: (admission: string, bearer: string, members: Intro[]) => void;
};
type Payload = string | ArrayBuffer;
type Kind = 'data' | 'chat';
type Direction = 'send' | 'receive';
type TransformOptions = { direction: Direction; source: MediaSourceKind; keyId: number };
type Handlers = {
  pinned: (fingerprint: string) => void;
  ready: () => void;
  authenticatedFrame: (source: MediaSourceKind, keyId: number) => void;
  message: (kind: Kind, data: Payload) => void;
  failed: (reason: string) => void;
};
const MAX_QUEUED = 2 * 1024 * 1024;
const LOW_WATER = 64 * 1024;

function hex(bytes: ArrayBuffer) {
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
}
export function dtlsFingerprint(sdp?: string): string | null {
  if (!sdp) return null;
  const lines = [...sdp.matchAll(/^a=fingerprint:([^\r\n]+)\r?$/gmi)].map(m => m[1].trim().toLowerCase());
  if (!lines.length || lines.some(line => line !== lines[0]) || !/^sha-256 (?:[0-9a-f]{2}:){31}[0-9a-f]{2}$/.test(lines[0])) return null;
  return lines[0];
}
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** TLS completion and application admission are separate: an unknown guest gets only the join exchange. */
export class SecurePeerChannel {
  private readonly worker: Worker;
  private readonly pending = new Map<number, {
    resolve: (result: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout>;
  }>();
  peerPin = '';
  safetyCode = '';
  private certificateSent = false;
  private pinning = false;
  private tlsReady = false;
  private remoteCert: Uint8Array | null = null;
  private sequence = 0;
  private queued = 0;
  private waiters = new Set<() => void>();
  private verifiedPin = false;
  private responderPrepared = false;
  private starting = false;
  private closed = false;
  private handshakeTimer?: ReturnType<typeof setTimeout>;
  ready = false;

  constructor(private readonly dc: RTCDataChannel, private readonly pc: RTCPeerConnection,
    private readonly roomId: string, private readonly localId: string, private readonly peerId: string,
    readonly initiator: boolean, private readonly trust: PeerTrust, private readonly events: Handlers) {
    if (!roomId || !localId || !peerId || localId === peerId) throw new Error('Missing or conflicting room identities');
    if (typeof RTCRtpScriptTransform !== 'function' || !crypto.subtle) throw new Error('This browser cannot protect room data and media.');
    this.worker = new Worker('/pq-v2/worker.js', { type: 'module' });
    this.handshakeTimer = setTimeout(() => this.fail('The WebRTC connection did not open. Check network or TURN configuration and rejoin.'), 45000);
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = LOW_WATER;
    dc.onbufferedamountlow = () => this.notifyWritable();
    dc.onclose = () => this.fail(this.ready ? 'The protected connection closed.' : 'The host or peer disconnected before admission. Ask the host for a current invite.');
    dc.onerror = () => this.fail('The protected data channel failed.');
    dc.onmessage = e => this.receiveWire(e.data).catch(error => this.fail(error.message));
    this.worker.onerror = () => this.fail('The post-quantum worker could not start or continue. Check browser support and site policy.');
    this.worker.onmessageerror = () => this.fail('Invalid message from the protected worker.');
    this.worker.onmessage = ({ data }) => {
      try { this.fromWorker(data); } catch (e) { this.fail(e instanceof Error ? e.message : 'Invalid worker response'); }
    };
    dc.onopen = () => { void this.open().catch(e => this.fail(e.message)); };
    if (dc.readyState === 'open') void this.open().catch(e => this.fail(e.message));
  }

  private async open() {
    this.dc.onopen = null;
    clearTimeout(this.handshakeTimer);
    this.handshakeTimer = setTimeout(() => this.fail('Room authentication timed out. Ask the host for a current invite.'), 60000);
    const { certificate, privateKey } = this.trust.credential;
    const seed = privateKey.slice();
    let cert: unknown;
    try {
      cert = await this.rpc('identity', { certificate, privateKey: seed }, [seed.buffer]);
    } finally {
      if (seed.byteLength) seed.fill(0);
    }
    if (!(cert instanceof Uint8Array) || cert.length < 2 || cert.length > 16384) throw new Error('Invalid local peer certificate');
    const code = hex(await crypto.subtle.digest('SHA-256', new Uint8Array(cert)));
    if (this.closed) return;
    if (code !== this.trust.credential.pin) throw new Error('Room identity could not be loaded.');
    this.dc.send(new Uint8Array(cert));
    this.certificateSent = true;
    await this.tryPin();
  }
  introduce(pin: string) {
    if (!validPin(pin) || this.trust.role !== 'introduced-peer' ||
        (this.trust.expectedPin && this.trust.expectedPin !== pin))
      throw new Error('The host changed an active member identity.');
    this.trust.expectedPin = pin;
    void this.tryPin().catch(e => this.fail(e.message));
  }
  private rpc(op: string, value?: unknown, transfer?: Transferable[]): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error('Peer connection closed'));
    if (this.pending.size >= 512) return Promise.reject(new Error('Protected connection exceeded its operation budget'));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.fail('The protected peer worker stopped responding.'), 15000);
      this.pending.set(id, { resolve, reject, timer });
      try {
        if (transfer) this.worker.postMessage({ id, op, value }, transfer);
        else this.worker.postMessage({ id, op, value });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }
  private async receiveWire(payload: unknown) {
    if (!(payload instanceof ArrayBuffer) || !payload.byteLength || payload.byteLength > 16384) throw new Error('Invalid protected-channel packet');
    const bytes = new Uint8Array(payload);
    if (!this.remoteCert) {
      if (bytes.length < 2 || bytes[0] !== 0x30) throw new Error('Missing room peer certificate');
      this.remoteCert = bytes;
      await this.tryPin();
    } else if (this.initiator && !this.responderPrepared) {
      if (bytes.length !== 1 || bytes[0] !== 0) throw new Error('Invalid TLS preparation marker');
      this.responderPrepared = true;
      await this.start();
    } else {
      if (!this.starting) throw new Error('Unexpected traffic before room authentication');
      await this.rpc('wire', bytes);
    }
  }
  private async tryPin() {
    if (this.closed || this.pinning || !this.certificateSent || !this.remoteCert) return;
    if (this.trust.role !== 'admitting-host' && !this.trust.expectedPin) return;
    this.pinning = true;
    const cert = this.remoteCert;
    this.peerPin = hex(await crypto.subtle.digest('SHA-256', new Uint8Array(cert)));
    if (this.peerPin === this.trust.credential.pin) throw new Error('Another endpoint presented this browser’s room identity.');
    // The host initially knows only the guest's presented key. Possession of the
    // browser-only bearer must still be demonstrated inside this TLS channel.
    const code = this.trust.role === 'admitting-host' ? this.peerPin : this.trust.expectedPin;
    await this.rpc('pin', { cert, code });
    const pins = [this.trust.credential.pin, this.peerPin].sort();
    this.safetyCode = hex(await crypto.subtle.digest('SHA-256',
      new TextEncoder().encode(JSON.stringify(['sendie/safety/v3', this.roomId, ...pins]))));
    if (this.closed) return;
    this.verifiedPin = true;
    await this.start();
  }
  private async start() {
    if (this.starting || !this.verifiedPin || (this.initiator && !this.responderPrepared)) return;
    this.starting = true;
    const ours = dtlsFingerprint(this.pc.localDescription?.sdp), theirs = dtlsFingerprint(this.pc.remoteDescription?.sdp);
    const cert = this.pc.sctp?.transport.getRemoteCertificates()[0];
    if (!ours || !theirs || !cert) throw new Error('Cannot establish the identity of the bundled WebRTC transport');
    const observed = hex(await crypto.subtle.digest('SHA-256', cert)).match(/../g)?.join(':');
    if (`sha-256 ${observed}` !== theirs) throw new Error('The active DTLS certificate differs from the signaled identity');
    if (this.closed) return;
    if (theirs !== dtlsFingerprint(this.pc.remoteDescription?.sdp)) throw new Error('The peer transport changed during authentication.');
    this.events.pinned(theirs);
    clearTimeout(this.handshakeTimer);
    this.handshakeTimer = setTimeout(() => this.fail('Mutual peer authentication timed out.'), 15000);
    const endpoints = this.initiator ? [this.localId, ours, this.peerId, theirs] : [this.peerId, theirs, this.localId, ours];
    await this.rpc('start', { host: this.initiator, context: JSON.stringify([ROOM_CHANNEL, this.roomId, ...endpoints]) });
    if (!this.initiator && !this.closed) this.dc.send(Uint8Array.of(0));
  }
  private control(record: unknown[]) {
    void this.rpc('send', { kind: 'data', data: ADMISSION + JSON.stringify(record) })
      .catch(e => this.fail(e.message));
  }
  sendRoster(invite: RoomInvite, members: Intro[]) {
    if (!this.ready || this.trust.role !== 'admitting-host') throw new Error('Cannot introduce members on this channel.');
    this.control(['roster', invite.admission, invite.bearer, members]);
  }
  private admitted() {
    clearTimeout(this.handshakeTimer);
    this.ready = true;
    this.events.ready();
  }
  private receiveControl(text: string) {
    if (text.length > 4096) throw new Error('Oversized room admission message.');
    let m: unknown;
    try { m = JSON.parse(text); } catch { throw new Error('Malformed room admission message.'); }
    if (!Array.isArray(m)) throw new Error('Invalid room admission message.');
    if (!this.ready && this.trust.role === 'admitting-host' && m.length === 2 && m[0] === 'join' &&
        validBearer(m[1]) && this.trust.admit(this.peerPin, m[1])) {
      this.control(['accepted']);
      this.admitted();
    } else if (!this.ready && this.trust.role === 'pinned-host' && m.length === 1 && m[0] === 'accepted') {
      this.admitted();
    } else if (this.ready && this.trust.role === 'pinned-host' && m.length === 4 && m[0] === 'roster' &&
        typeof m[1] === 'string' && /^[A-Za-z0-9_-]{22}$/.test(m[1]) && validBearer(m[2]) &&
        Array.isArray(m[3]) && m[3].length <= 9) {
      const members: Intro[] = m[3].map((entry: unknown) => {
        if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' ||
            !/^[A-Za-z0-9_-]{1,128}$/.test(entry[0]) || !validPin(entry[1])) throw new Error('Invalid host introduction.');
        return [entry[0], entry[1]];
      });
      this.trust.applyRoster(m[1], m[2], members);
    } else throw new Error('Room invite or member authorization was refused. Ask the host for a current link.');
  }
  private fromWorker(m: unknown) {
    if (this.closed) return;
    if (!isObject(m)) throw new Error('Invalid worker envelope');
    if (typeof m.id === 'number') {
      const reply = this.pending.get(m.id);
      if (!reply) throw new Error('Unmatched worker response');
      clearTimeout(reply.timer);
      this.pending.delete(m.id);
      if (typeof m.error === 'string') reply.reject(new Error(m.error)); else reply.resolve(m.result);
      return;
    }
    const value = m.value;
    switch (m.event) {
      case 'wire':
        if (!(value instanceof Uint8Array) || value.length > 16384 || this.dc.bufferedAmount > MAX_QUEUED)
          throw new Error('Invalid packet or protected channel write budget exceeded');
        this.dc.send(new Uint8Array(value)); break;
      case 'ready':
        if (!this.verifiedPin || !this.starting || this.tlsReady) throw new Error('Unexpected worker readiness');
        this.tlsReady = true;
        if (this.trust.role === 'pinned-host') this.control(['join', this.trust.invite().bearer]);
        else if (this.trust.role === 'introduced-peer') this.admitted();
        break;
      case 'message':
        if (!this.tlsReady || !isObject(value) || (value.kind !== 'chat' && value.kind !== 'data') ||
            (typeof value.data !== 'string' && !(value.data instanceof ArrayBuffer))) throw new Error('Invalid protected message');
        if (value.kind === 'data' && typeof value.data === 'string' && value.data.startsWith(ADMISSION)) {
          this.receiveControl(value.data.slice(ADMISSION.length)); break;
        }
        if (!this.ready) throw new Error('Content received before invite admission.');
        this.events.message(value.kind, value.data); break;
      case 'failure': throw new Error(typeof value === 'string' ? value : 'Protected connection failed');
      case 'media':
        if (!this.ready || !isObject(value) || !Number.isSafeInteger(value.keyId) || typeof value.keyId !== 'number' ||
            (value.direction !== 'send' && value.direction !== 'receive') ||
            (value.source !== 'mic' && value.source !== 'camera' && value.source !== 'screen' && value.source !== 'screen-audio'))
          throw new Error('Invalid protected media notification');
        if (value.direction === 'receive') this.events.authenticatedFrame(value.source, value.keyId);
        break;
      default: throw new Error('Unknown protected-worker event');
    }
  }
  send(kind: Kind, data: Payload): boolean {
    if (!this.ready || this.closed) return false;
    const size = typeof data === 'string' ? new TextEncoder().encode(data).length : data.byteLength;
    if (size > 128 * 1024 || this.bufferedAmount + size > MAX_QUEUED) {
      this.fail('Protected message or send queue exceeded its size limit'); return false;
    }
    this.queued += size + 16;
    void this.rpc('send', { kind, data }).then(() => {
      this.queued -= size + 16; this.notifyWritable();
    }, e => this.fail(e.message));
    return true;
  }
  get bufferedAmount() { return this.queued + this.dc.bufferedAmount; }
  whenWritable(cb: () => void) {
    this.waiters.add(cb);
    if (this.bufferedAmount <= LOW_WATER) queueMicrotask(() => this.notifyWritable());
  }
  private notifyWritable() {
    if (this.closed || this.bufferedAmount > LOW_WATER) return;
    const waiting = [...this.waiters]; this.waiters.clear();
    for (const cb of waiting) cb();
  }
  attach(endpoint: RTCRtpSender | RTCRtpReceiver, options: TransformOptions) {
    if (!this.ready || endpoint.transform) throw new Error('Protected media transform unavailable or already attached');
    endpoint.transform = new RTCRtpScriptTransform(this.worker, options);
  }
  private fail(reason: string) {
    if (this.closed) return;
    this.close();
    this.events.failed(reason);
  }
  close() {
    if (this.closed) return;
    this.closed = true; this.ready = false;
    this.dc.onopen = this.dc.onclose = this.dc.onerror = this.dc.onmessage = this.dc.onbufferedamountlow = null;
    this.dc.close();
    this.worker.terminate();
    clearTimeout(this.handshakeTimer);
    this.remoteCert = null; this.peerPin = ''; this.safetyCode = '';
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error('Peer connection closed')); }
    this.pending.clear(); this.waiters.clear();
  }
}
