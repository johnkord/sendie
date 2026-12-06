import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ROOM_CHANNEL, SecurePeerChannel, dtlsFingerprint, type PeerTrust } from './SecurePeerChannel';

const fingerprint = Array(32).fill('aa').join(':');
const sdp = `v=0\r\na=fingerprint:sha-256 ${fingerprint}\r\n`;
class TestWorker {
  static latest: TestWorker;
  constructor() { TestWorker.latest = this; }
  onmessage: ((e: MessageEvent) => void) | null = null;
  terminate = vi.fn();
  rejectIdentity = false;
  identitySeed?: Uint8Array;
  postMessage = vi.fn((message: { id: number; op: string; value?: unknown }, transfer?: Transferable[]) => {
    const { id, op } = message;
    if (op === 'identity') {
      const { privateKey } = message.value as { privateKey: Uint8Array };
      expect(transfer).toEqual([privateKey.buffer]);
      this.identitySeed = privateKey;
      if (this.rejectIdentity) throw new Error('Could not post worker message');
      structuredClone(privateKey, { transfer });
    }
    queueMicrotask(() => this.onmessage?.(new MessageEvent('message', {
      data: { id, result: op === 'identity' ? Uint8Array.of(0x30, 1, 2) : undefined },
    })));
  });
  emit(event: string, value?: unknown) { this.onmessage?.(new MessageEvent('message', { data: { event, value } })); }
}
const hash = async (v: Uint8Array) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', v)), b => b.toString(16).padStart(2, '0')).join('');
async function fixture(role: PeerTrust['role'], rejectIdentity = false) {
  const pc = new RTCPeerConnection(), dc = pc.createDataChannel(ROOM_CHANNEL);
  const own = Uint8Array.of(0x30, 1, 2), other = Uint8Array.of(0x30, 3, 4);
  const ourPin = await hash(own), theirPin = await hash(other);
  const fp = theirPin.match(/../g)!.join(':');
  Object.defineProperties(pc, {
    localDescription: { value: { sdp } }, remoteDescription: { value: { sdp: sdp.replace(fingerprint, fp) } },
    sctp: { value: { transport: { getRemoteCertificates: () => [other.buffer] } } },
  });
  const invite = { admission: 'k'.repeat(22), bearer: 'A'.repeat(43), hostPin: role === 'admitting-host' ? ourPin : theirPin };
  const events = { pinned: vi.fn(), ready: vi.fn(), authenticatedFrame: vi.fn(), message: vi.fn(), failed: vi.fn() };
  const admit = vi.fn((pin, bearer) => pin === theirPin && bearer === invite.bearer);
  const applyRoster = vi.fn();
  const send = vi.spyOn(dc, 'send');
  const ownerKey = Uint8Array.of(9);
  const channel = new SecurePeerChannel(dc, pc, 'room', 'local', 'remote', false, {
    role, credential: { pin: ourPin, certificate: own, privateKey: ownerKey }, invite: () => invite,
    expectedPin: role === 'pinned-host' ? theirPin : undefined, admit, applyRoster,
  }, events);
  TestWorker.latest.rejectIdentity = rejectIdentity;
  dc.onopen?.call(dc, new Event('open'));
  await vi.waitFor(() => expect(rejectIdentity ? events.failed : send).toHaveBeenCalledOnce());
  const deliverCertificate = () => dc.onmessage?.call(dc, new MessageEvent('message', { data: other.buffer }));
  return { channel, ownerKey, events, send, worker: TestWorker.latest, admit, applyRoster, invite, theirPin, deliverCertificate, receiveCertificate: async () => {
    deliverCertificate();
    await vi.waitFor(() => expect(events.pinned).toHaveBeenCalledOnce());
    TestWorker.latest.emit('ready');
  } };
}
describe('v3 invite peer gate', () => {
  beforeEach(() => { vi.stubGlobal('Worker', TestWorker); vi.stubGlobal('RTCRtpScriptTransform', class {}); });
  afterEach(() => vi.unstubAllGlobals());
  it('transfers a detached peer copy while preserving the room credential for the next peer', async () => {
    const { worker, ownerKey, channel } = await fixture('admitting-host');
    expect(worker.identitySeed?.byteLength).toBe(0);
    expect([...ownerKey]).toEqual([9]);
    channel.close();
    expect([...ownerKey]).toEqual([9]);
  });
  it('clears an undetached copy when posting fails, and retains the room owner’s seed', async () => {
    const { worker, ownerKey, send } = await fixture('admitting-host', true);
    expect(Array.from(worker.identitySeed!)).toEqual([0]);
    expect(Array.from(ownerKey)).toEqual([9]);
    expect(send).not.toHaveBeenCalled();
  });
  it('never treats missing, ambiguous, or truncated DTLS fingerprints as a verified transport', () => {
    expect(dtlsFingerprint(sdp + sdp)).toBe(`sha-256 ${fingerprint}`);
    for (const value of ['', 'a=fingerprint:sha-256 aa:aa', sdp + sdp.replace(/aa/g, 'bb'), sdp + 'a=fingerprint:sha-1 aa:aa']) {
      expect(dtlsFingerprint(value)).toBeNull();
    }
  });
  it('does not dispatch or send content on a merely open data channel; premature plaintext closes the worker', async () => {
    const {channel: secure, events, send} = await fixture('admitting-host');
    expect(send).toHaveBeenCalledTimes(1); // public certificate only
    expect(secure.send('data', 'private file name')).toBe(false);
    expect(secure.send('chat', 'hello')).toBe(false);
    TestWorker.latest.emit('message', { kind: 'chat', data: 'unconfirmed' });
    expect(events.message).not.toHaveBeenCalled();
    expect(events.failed).toHaveBeenCalledOnce();
    expect(TestWorker.latest.terminate).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledTimes(1);
    TestWorker.latest.emit('ready');
    expect(events.ready).not.toHaveBeenCalled();
  });
  it('does not expose host content to a TLS-connected guest without the browser-only bearer', async () => {
    const { channel, worker, events, receiveCertificate } = await fixture('admitting-host');
    await receiveCertificate();
    expect(channel.send('chat', 'private')).toBe(false);
    worker.emit('message', { kind: 'data', data: '\u001esendie/invite/v3:' + JSON.stringify(['join', 'E'.repeat(43)]) });
    expect(events.failed).toHaveBeenCalledOnce();
    expect(events.ready).not.toHaveBeenCalled();
    expect(events.message).not.toHaveBeenCalled();
  });
  it('admits only after the encrypted join and rejects a guest claiming to introduce members', async () => {
    const { channel, worker, events, receiveCertificate, invite, applyRoster } = await fixture('admitting-host');
    await receiveCertificate();
    worker.emit('message', { kind: 'data', data: '\u001esendie/invite/v3:' + JSON.stringify(['join', invite.bearer]) });
    expect(channel.ready).toBe(true);
    expect(events.ready).toHaveBeenCalledOnce();
    worker.emit('message', { kind: 'data', data: '\u001esendie/invite/v3:' + JSON.stringify(['roster', invite.admission, invite.bearer, []]) });
    expect(events.failed).toHaveBeenCalledOnce();
    expect(applyRoster).not.toHaveBeenCalled();
  });
  it('sends the browser bearer only through the pinned host TLS worker and waits for acceptance', async () => {
    const { channel, worker, send, receiveCertificate, invite } = await fixture('pinned-host');
    await receiveCertificate();
    expect(worker.postMessage).toHaveBeenCalledWith(expect.objectContaining({ op: 'send',
      value: { kind: 'data', data: '\u001esendie/invite/v3:' + JSON.stringify(['join', invite.bearer]) } }));
    expect(send.mock.calls.map(c => c[0])).toEqual([Uint8Array.of(0x30, 1, 2), Uint8Array.of(0)]);
    expect(channel.ready).toBe(false);
    worker.emit('message', { kind: 'data', data: '\u001esendie/invite/v3:["accepted"]' });
    expect(channel.ready).toBe(true);
    channel.close();
  });
  it('does not pin a second guest from its presented certificate or link possession alone', async () => {
    const { channel, worker, events, theirPin, deliverCertificate } = await fixture('introduced-peer');
    deliverCertificate();
    expect(channel.send('data', 'offer')).toBe(false);
    expect(worker.postMessage.mock.calls.some(([m]) => m.op === 'pin')).toBe(false);
    channel.introduce(theirPin);
    await vi.waitFor(() => expect(events.pinned).toHaveBeenCalledOnce());
    expect(channel.ready).toBe(false);
    worker.emit('ready');
    expect(events.ready).toHaveBeenCalledOnce();
    expect(() => channel.introduce('e'.repeat(64))).toThrow('changed');
    channel.close();
  });
});
