import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileControlMessage, FileStartMessage, FileTransferState } from '../types';
import { useAppStore } from '../stores/appStore';
import { signalingService } from './SignalingService';

type Handler = (peer: string, data: string | ArrayBuffer) => void;
const rtc = vi.hoisted(() => ({
  handler: undefined as Handler | undefined,
  peers: new Set<string>(),
  send: vi.fn((_peer: string, _data: string | ArrayBuffer) => true),
  buffered: vi.fn((_peer: string) => 0),
  low: vi.fn((_peer: string, _cb: () => void) => {}),
}));
vi.mock('./MultiPeerWebRTCService', () => ({
  multiPeerWebRTCService: {
    on: (event: string, handler: Handler) => { if (event === 'onDataChannelMessage') rtc.handler = handler; },
    sendTo: rtc.send,
    getBufferedAmount: rtc.buffered,
    onBufferedAmountLow: rtc.low,
    isDataChannelOpen: (peer: string) => rtc.peers.has(peer),
    getOpenChannels: () => [...rtc.peers],
  },
}));
vi.mock('./streamSaverInit', () => ({ default: { createWriteStream: vi.fn() } }));
import { MultiPeerFileTransferService } from './MultiPeerFileTransferService';

const HEADER = 32, CHUNK = 64 * 1024 - HEADER;
const ID = '00112233445566778899aabbccddeeff';
const engines: MultiPeerFileTransferService[] = [];
const createURL = vi.fn((_blob: Blob) => 'blob:test'), revokeURL = vi.fn();

function engine() {
  const service = new MultiPeerFileTransferService(), handle = rtc.handler!;
  engines.push(service);
  return { service, handle, emit: (peer: string, msg: object) => handle(peer, JSON.stringify(msg)) };
}

function connect() {
  const alice = engine(), bob = engine();
  rtc.send.mockImplementation((peer, data) => {
    if (peer === 'bob') queueMicrotask(() => bob.handle('alice', data));
    else if (peer === 'alice') queueMicrotask(() => alice.handle('bob', data));
    else throw new Error('Peer does not exist');
    return true;
  });
  bob.service.setAcceptIncomingFile(async () => true);
  return { alice, bob };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

function file(data: Uint8Array, name = 'file.bin'): File {
  return new File([data], name, { type: 'application/octet-stream' });
}

function bytes(size: number, seed = 0) {
  return Uint8Array.from({ length: size }, (_, i) => (i * 7 + seed) % 251);
}

function readBlob(blob: Blob) {
  return new Promise<Uint8Array>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(new Uint8Array(r.result as ArrayBuffer));
    r.onerror = reject;
    r.readAsArrayBuffer(blob);
  });
}

function offer(size = 3, fileId = ID): FileStartMessage {
  return { type: 'file-start', fileId, fileName: 'data.bin', fileSize: size,
    totalChunks: Math.ceil(size / CHUNK), fileType: 'application/octet-stream' };
}

function frame(start: FileStartMessage, index: number, payload: Uint8Array): ArrayBuffer {
  const buf = new ArrayBuffer(HEADER + payload.length), view = new DataView(buf);
  view.setUint32(0, 0x53444632);
  new Uint8Array(buf).set(start.fileId.match(/../g)!.map(b => parseInt(b, 16)), 4);
  view.setUint32(20, index);
  view.setUint32(24, start.totalChunks);
  view.setUint32(28, payload.length);
  new Uint8Array(buf, HEADER).set(payload);
  return buf;
}

function messages(type: FileControlMessage['type'], to?: string): FileControlMessage[] {
  return rtc.send.mock.calls.flatMap(([peer, data]) => {
    if (typeof data !== 'string' || (to && to !== peer)) return [];
    const message = JSON.parse(data) as FileControlMessage;
    return message.type === type ? [message] : [];
  });
}

function captureState(service: MultiPeerFileTransferService) {
  const states: FileTransferState[] = [];
  service.on('onTransferStart', state => states.push(state));
  return states;
}

function writer() {
  return { write: vi.fn(async (_b: Uint8Array) => {}), close: vi.fn(async () => {}),
    abort: vi.fn(async () => {}) };
}

function picker(choose: (options: { suggestedName: string }) => Promise<unknown>) {
  Object.defineProperty(window, 'showSaveFilePicker', { configurable: true, value: choose });
}

function setStorage(value: unknown) { Object.defineProperty(navigator, 'storage', { configurable: true, value }); }
const started = async () => vi.waitFor(() => expect(messages('file-accept')).toHaveLength(1));
const receipt = (start: FileStartMessage) => ({ type: 'file-receipt', fileId: start.fileId,
  chunksWritten: start.totalChunks, bytesWritten: start.fileSize, delivery: 'received' });

beforeEach(() => {
  useAppStore.getState().resetConnection();
  rtc.peers = new Set(['alice', 'bob']);
  rtc.send.mockReset().mockReturnValue(true);
  rtc.buffered.mockReset().mockReturnValue(0);
  rtc.low.mockClear();
  createURL.mockClear();
  revokeURL.mockClear();
  Object.defineProperties(URL, { createObjectURL: { configurable: true, value: createURL },
    revokeObjectURL: { configurable: true, value: revokeURL } });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  setStorage({});
});

afterEach(() => {
  for (const service of engines.splice(0)) service.resetRoom();
  Reflect.deleteProperty(window, 'showSaveFilePicker');
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('confirmed bulk file delivery', () => {
  it.each([0, 4 * 1024 * 1024 + 17])('downloads the exact %i bytes and confirms browser receipt', async size => {
    const { alice, bob } = connect();
    const sent = captureState(alice.service), received = captureState(bob.service);
    const source = bytes(size);
    await alice.service.sendFileToPeer(file(source), 'bob');

    expect(sent[0]).toMatchObject({ status: 'completed', delivery: 'received', bytesTransferred: size,
      recipients: { bob: 'received' } });
    expect(received[0]).toMatchObject({ status: 'completed', delivery: 'received', bytesTransferred: size });
    expect(createURL).toHaveBeenCalledTimes(1);
    expect(Buffer.from(await readBlob(createURL.mock.calls[0][0])).equals(Buffer.from(source))).toBe(true);
    const frames = rtc.send.mock.calls.filter(([, data]) => typeof data !== 'string');
    expect(frames).toHaveLength(Math.ceil(size / CHUNK));
    expect(frames.every(([, data]) => (data as ArrayBuffer).byteLength <= 64 * 1024)).toBe(true);
    expect(messages('file-receipt')).toHaveLength(1);
    expect(alice.service.getAllTransfers()).toEqual([]);
  });

  it('interleaves two offers to one peer; a slow writer caps credit and only its own receipt waits', async () => {
    const { alice } = connect();
    const slow = writer(), fast = writer(), allowWrite = deferred<void>(), allowClose = deferred<void>();
    const slowData: Uint8Array[] = [], fastData: Uint8Array[] = [];
    slow.write.mockImplementation(async b => { await allowWrite.promise; slowData.push(b); });
    slow.close.mockImplementation(() => allowClose.promise);
    fast.write.mockImplementation(async b => { fastData.push(b); });
    picker(async ({ suggestedName }) => ({ createWritable: async () => suggestedName === 'slow' ? slow : fast }));
    const states = captureState(alice.service);
    const slowSource = bytes(CHUNK * 20 + 1), fastSource = bytes(CHUNK * 2 + 3, 11);
    const slowSend = alice.service.sendFileToPeer(file(slowSource, 'slow'), 'bob');
    const fastSend = alice.service.sendFileToPeer(file(fastSource, 'fast'), 'bob');
    await fastSend;
    await vi.waitFor(() => {
      expect(rtc.send.mock.calls.filter(([, d]) => typeof d !== 'string')).toHaveLength(16 + 3);
    });
    expect(states[0].status).toBe('transferring');
    expect(Buffer.concat(fastData).equals(Buffer.from(fastSource))).toBe(true);
    allowWrite.resolve();
    await vi.waitFor(() => expect(slow.close).toHaveBeenCalledOnce());
    expect(messages('file-receipt')).toHaveLength(1);
    expect(states[0].status).toBe('transferring');
    allowClose.resolve();
    await slowSend;
    expect(Buffer.concat(slowData).equals(Buffer.from(slowSource))).toBe(true);
    expect(states.map(s => s.delivery)).toEqual(['persisted', 'persisted']);
  });

  it('a stalled local read does not block another file, and its late callback cannot send into the next room', async () => {
    const { alice } = connect(), states = captureState(alice.service);
    const reading = deferred<FileReader>();
    vi.spyOn(FileReader.prototype, 'readAsArrayBuffer').mockImplementationOnce(function (this: FileReader) {
      reading.resolve(this);
    });
    const stalled = expect(alice.service.sendFileToPeer(file(bytes(3)), 'bob')).rejects.toThrow(/cancelled/);
    const reader = await reading.promise;
    const stale = reader.onload!, abort = vi.spyOn(reader, 'abort');
    await alice.service.sendFileToPeer(file(bytes(5)), 'bob');
    expect(states[1].status).toBe('completed');
    alice.service.resetRoom();
    await stalled;
    expect(abort).toHaveBeenCalledOnce();
    const sent = rtc.send.mock.calls.length;
    reader.addEventListener('load', stale, { once: true });
    reader.dispatchEvent(new ProgressEvent('load'));
    expect(rtc.send.mock.calls).toHaveLength(sent);
  });

  it('honors only monotonic progress for chunks actually sent to the target', async () => {
    const sender = engine(), read = vi.spyOn(FileReader.prototype, 'readAsArrayBuffer');
    const done = sender.service.sendFileToPeer(file(bytes(18 * CHUNK)), 'bob');
    const s = messages('file-start')[0] as FileStartMessage;
    const ack = (peer: string, n: number) => sender.emit(peer, { type: 'file-progress', fileId: s.fileId, chunksWritten: n });
    sender.emit('bob', { type: 'file-accept', fileId: s.fileId });
    await vi.waitFor(() => expect(rtc.send.mock.calls.filter(([, d]) => typeof d !== 'string')).toHaveLength(16));
    ack('alice', 16);
    ack('bob', 17);
    ack('bob', 0.5);
    expect(read).toHaveBeenCalledTimes(16);
    ack('bob', 4);
    await vi.waitFor(() => expect(messages('file-end')).toHaveLength(1));
    sender.emit('bob', receipt(s));
    await done;
  });

  it('snapshots a broadcast, requires a receipt from each accepter, and never promotes disconnect to success', async () => {
    const sender = engine();
    rtc.buffered.mockImplementation(peer => peer === 'bob' ? 1024 * 1024 : 0);
    const states = captureState(sender.service), complete = vi.fn();
    sender.service.on('onTransferComplete', complete);
    const result = sender.service.broadcastFile(file(bytes(20)));
    const rejected = expect(result).rejects.toThrow(/disconnected/);
    const start = messages('file-start')[0] as FileStartMessage;
    const accept = { type: 'file-accept', fileId: start.fileId };
    rtc.peers.add('late');
    sender.emit('late', accept);
    sender.emit('late', { type: 'transfer-cancel', fileId: start.fileId });
    sender.emit('bob', accept);
    sender.emit('alice', receipt(start)); // Can't receipt an offer or another peer's bytes.
    sender.emit('alice', accept);
    await vi.waitFor(() => expect(messages('file-end', 'alice')).toHaveLength(1));
    expect(messages('file-end', 'bob')).toHaveLength(0);
    expect(rtc.send.mock.calls.some(([peer]) => peer === 'late')).toBe(false);
    sender.emit('late', receipt(start));
    sender.emit('alice', receipt(start));
    expect(complete).not.toHaveBeenCalled();
    sender.service.handlePeerDisconnected('bob');
    await rejected;
    expect(states[0]).toMatchObject({ status: 'failed', recipients: { alice: 'received', bob: 'failed' } });
    expect(complete).not.toHaveBeenCalled();
  });

  it('waits after the last send and rejects a size-mismatched receipt', async () => {
    const sender = engine();
    const result = expect(sender.service.sendFileToPeer(file(bytes(8)), 'bob')).rejects.toThrow(/receipt/);
    const start = messages('file-start')[0] as FileStartMessage;
    sender.emit('bob', { type: 'file-accept', fileId: start.fileId });
    await vi.waitFor(() => expect(messages('file-end')).toHaveLength(1));
    expect(sender.service.getTransfer(start.fileId)?.status).toBe('transferring');
    sender.emit('bob', { ...receipt(start), bytesWritten: 0 });
    await result;
  });

  it('reports explicit declines without dropping a slow accepter or adding a later peer', async () => {
    const sender = engine(), states = captureState(sender.service);
    const sent = sender.service.broadcastFile(file(bytes(0)));
    const start = messages('file-start')[0] as FileStartMessage;
    sender.emit('bob', { type: 'file-accept', fileId: start.fileId });
    sender.emit('bob', receipt(start));
    expect(states[0].status).toBe('transferring');
    sender.emit('alice', { type: 'file-decline', fileId: start.fileId });
    await sent;
    expect(states[0]).toMatchObject({ status: 'completed', recipients: { alice: 'declined', bob: 'received' } });
    const again = sender.service.sendFileToPeer(file(bytes(0)), 'alice');
    const next = messages('file-start')[2];
    sender.emit('alice', { type: 'file-decline', fileId: next.fileId });
    await again;
    expect(states[1].status).toBe('cancelled');
  });

  it('bounds/validates offers and enforces authorization before showing any consent prompt', async () => {
    const rx = engine(), accept = vi.fn(async () => true);
    rx.service.setAcceptIncomingFile(accept);
    const s = offer();
    for (const fields of [{ fileSize: -1 }, { fileSize: 1.5 }, { fileSize: Number.MAX_SAFE_INTEGER },
      { totalChunks: 0 }, { totalChunks: 1.5 }, { fileName: 'x'.repeat(300) },
      { fileType: {} }, { fileId: 'bad' }]) rx.emit('alice', { ...s, ...fields });
    rx.emit('unconfirmed', s);
    rx.service.acceptAllFrom('alice');
    useAppStore.getState().setConnection({ isHostOnlySending: true, hostConnectionId: 'bob' });
    rx.emit('alice', s);
    expect(accept).not.toHaveBeenCalled();
    expect(rx.service.getAllTransfers()).toEqual([]);
    expect(messages('file-accept')).toEqual([]);
    expect(messages('file-decline', 'unconfirmed')).toEqual([]);
    rx.emit('bob', { ...s, fileName: '../folder/file.bin' });
    await started();
    expect(accept).toHaveBeenCalledWith('bob', 'folder_file.bin', 3, s.fileType);
  });

  it('cancels offered and backpressured guest sends on a host-only policy change', async () => {
    const tx = engine();
    const identity = vi.spyOn(signalingService, 'getLocalConnectionId').mockReturnValue('alice');
    const source = file(bytes(2));
    rtc.peers.add('carol');
    rtc.buffered.mockReturnValue(256 * 1024);
    const stopped = ['bob', 'carol'].map(peer =>
      expect(tx.service.sendFileToPeer(source, peer)).rejects.toThrow(/only the host/i));
    const [first, second] = messages('file-start');
    tx.emit('bob', { type: 'file-accept', fileId: first.fileId });
    const resumeWriter = rtc.low.mock.calls[0][1];
    useAppStore.getState().setConnection({ isHostOnlySending: true, hostConnectionId: 'bob' });
    tx.service.enforceSendingPolicy();
    await Promise.all(stopped);
    tx.emit('carol', { type: 'file-accept', fileId: second.fileId });
    rtc.buffered.mockReturnValue(0);
    resumeWriter();
    expect(messages('transfer-cancel')).toHaveLength(2);
    await expect(tx.service.sendFileToPeer(source, 'bob')).rejects.toThrow(/only the host/i);
    await expect(tx.service.broadcastFile(source)).rejects.toThrow(/only the host/i);
    expect(messages('file-start')).toHaveLength(2);
    expect(rtc.send.mock.calls.every(([, payload]) => typeof payload === 'string')).toBe(true);

    identity.mockReturnValue('bob');
    const hostOffer = tx.service.sendFileToPeer(source, 'alice');
    const [allowed] = messages('file-start', 'alice');
    tx.emit('alice', { type: 'file-decline', fileId: allowed.fileId });
    await hostOffer;
  });

  it('ignores anonymous v1 bytes and other peers; only the offered peer can complete its exact bytes', async () => {
    const rx = engine(), s = offer(), data = bytes(3);
    rx.service.setAcceptIncomingFile(async () => true);
    rx.emit('alice', s);
    await started();
    rx.emit('alice', { type: 'file-chunk', fileId: ID, chunkIndex: 0 });
    rx.handle('alice', data.buffer);
    rx.handle('bob', frame(s, 0, data));
    rx.emit('bob', { type: 'file-end', fileId: ID });
    rx.emit('bob', { type: 'transfer-cancel', fileId: ID });
    expect(rx.service.getTransfer(ID)?.bytesTransferred).toBe(0);
    rx.handle('alice', frame(s, 0, data));
    rx.emit('alice', { type: 'file-end', fileId: ID });
    expect(messages('file-receipt', 'alice')).toEqual([receipt(s)]);
  });

  it('isolates two peers offering the same wire ID, including UI cancellation and historical row IDs', async () => {
    const rx = engine(), states = captureState(rx.service);
    rx.service.setAcceptIncomingFile(async () => true);
    rx.emit('alice', offer(3));
    rx.emit('bob', offer(5));
    await vi.waitFor(() => expect(states).toHaveLength(2));
    expect(states[0].fileId).not.toBe(states[1].fileId);
    rx.service.cancelTransfer(states[1].fileId);
    expect(messages('transfer-cancel', 'bob')).toEqual([{ type: 'transfer-cancel', fileId: ID }]);
    expect(rx.service.getTransfer(states[0].fileId)).not.toBeNull();
    rx.handle('alice', frame(offer(3), 0, bytes(3)));
    rx.emit('alice', { type: 'file-end', fileId: ID });
    expect(messages('file-receipt', 'alice')).toEqual([receipt(offer(3))]);
    rx.emit('alice', offer(3));
    await vi.waitFor(() => expect(states).toHaveLength(3));
    expect(new Set(states.map(s => s.fileId)).size).toBe(3);
  });

  it('enforces the receive window even if a sender ignores sink backpressure', async () => {
    const rx = engine(), s = offer(20 * CHUNK), sink = writer(), write = deferred<void>();
    sink.write.mockImplementation(() => write.promise);
    picker(async () => ({ createWritable: async () => sink }));
    rx.service.setAcceptIncomingFile(async () => true);
    rx.emit('alice', s);
    await started();
    const data = new Uint8Array(CHUNK);
    for (let i = 0; i < 17; i++) rx.handle('alice', frame(s, i, data));
    expect(sink.abort).toHaveBeenCalledOnce();
    write.resolve();
    await Promise.resolve();
    expect(sink.write).toHaveBeenCalledOnce();
    expect(messages('transfer-cancel')).toHaveLength(1);
    expect(messages('file-progress')).toEqual([]);
  });

  it.each(['index', 'count', 'length', 'short', 'oversize', 'duplicate', 'missing'])(
    'aborts on %s rather than acknowledging a bad download', async fault => {
      const rx = engine(), s = offer(), error = vi.fn();
      rx.service.on('onTransferError', error);
      rx.service.setAcceptIncomingFile(async () => true);
      rx.emit('alice', s);
      await started();
      const buf = frame(s, 0, bytes(fault === 'oversize' ? 64 * 1024 : fault === 'short' ? 2 : 3));
      const v = new DataView(buf);
      if (fault === 'index') v.setUint32(20, 1);
      if (fault === 'count') v.setUint32(24, 2);
      if (fault === 'length') v.setUint32(28, 0);
      if (fault === 'duplicate') rx.handle('alice', buf);
      if (fault !== 'missing') rx.handle('alice', buf);
      rx.emit('alice', { type: 'file-end', fileId: ID });
      expect(error).toHaveBeenCalledOnce();
      expect(messages('transfer-cancel')).toHaveLength(1);
      expect(messages('file-receipt')).toEqual([]);
      expect(createURL).not.toHaveBeenCalled();
    },
  );

  it.each(['write', 'close'] as const)('fails both endpoints once on a sink %s failure', async op => {
    const { alice, bob } = connect(), sink = writer(), error = vi.fn(), done = vi.fn();
    sink[op].mockRejectedValue(new Error('Disk is full'));
    picker(async () => ({ createWritable: async () => sink }));
    bob.service.on('onTransferError', error);
    alice.service.on('onTransferComplete', done);
    await expect(alice.service.sendFileToPeer(file(bytes(40)), 'bob')).rejects.toThrow(/receiver/i);
    expect(error).toHaveBeenCalledOnce();
    expect(done).not.toHaveBeenCalled();
    expect(sink.abort).toHaveBeenCalledOnce();
    expect(messages('file-receipt')).toEqual([]);
    expect(bob.service.getAllTransfers()).toEqual([]);
    expect(createURL).not.toHaveBeenCalled();
  });

  it('never turns a dismissed save picker into a browser download', async () => {
    const { alice } = connect(), states = captureState(alice.service);
    picker(async () => { throw new DOMException('Cancelled', 'AbortError'); });
    await alice.service.sendFileToPeer(file(bytes(3)), 'bob');
    expect(states[0].status).toBe('cancelled');
    expect(messages('file-accept')).toEqual([]);
    expect(createURL).not.toHaveBeenCalled();
  });

  it('asks again after interruption and ignores a late acceptance for the same peer and wire ID', async () => {
    const rx = engine(), s = offer(), oldConsent = deferred<boolean>();
    const freshConsent = deferred<boolean>(), choose = vi.fn(async () => ({ createWritable: writer }));
    picker(choose);
    const ask = vi.fn(() => freshConsent.promise).mockImplementationOnce(() => oldConsent.promise);
    rx.service.setAcceptIncomingFile(ask);
    rx.emit('alice', s);
    rx.service.acceptAllFrom('alice');
    rx.service.interruptTransfers();
    expect(rx.service.getAllTransfers()).toHaveLength(0);

    rx.emit('alice', s);
    expect(ask).toHaveBeenCalledTimes(2);
    oldConsent.resolve(true);
    await oldConsent.promise;
    expect(choose).not.toHaveBeenCalled();
    freshConsent.resolve(false);
    await vi.waitFor(() => expect(messages('file-decline')).toHaveLength(1));
    expect(messages('file-accept')).toHaveLength(0);
    expect(rx.service.getAllTransfers()).toHaveLength(0);
  });

  it('drops stale consent, pre-approval, and pending picker callbacks across room/peer lifetimes', async () => {
    const rx = engine(), s = offer(), consent = deferred<boolean>();
    const ask = vi.fn(() => consent.promise);
    rx.service.setAcceptIncomingFile(ask);
    rx.emit('alice', s);
    rx.emit('alice', s);
    expect(ask).toHaveBeenCalledOnce();
    rx.service.acceptAllFrom('alice');
    rx.service.resetRoom();
    rx.emit('alice', s);
    consent.resolve(true);
    await vi.waitFor(() => expect(messages('file-decline')).toHaveLength(1));
    expect(messages('file-accept')).toEqual([]);

    const chosen = deferred<ReturnType<typeof writer>>(), orphan = writer();
    const opening = vi.fn(() => chosen.promise);
    picker(async () => ({ createWritable: opening }));
    rx.service.acceptAllFrom('alice');
    rx.emit('alice', s);
    await vi.waitFor(() => expect(opening).toHaveBeenCalledOnce());
    rx.service.handlePeerDisconnected('alice');
    rx.emit('alice', s); // New connection with the same routing handle defaults to deny.
    chosen.resolve(orphan);
    await vi.waitFor(() => expect(orphan.abort).toHaveBeenCalledOnce());
    expect(messages('file-decline')).toHaveLength(2);
    expect(messages('file-accept')).toEqual([]);
  });

  it('opens a multi-GiB OPFS sink despite a pending persistence grant and removes only its own entry on abort', async () => {
    const rx = engine(), s = offer(5 * 1024 ** 3 + 123), sink = writer();
    const root = { removeEntry: vi.fn(async (_name: string) => {}), getFileHandle: vi.fn(async (_name: string) =>
      ({ createWritable: async () => sink })) };
    const persist = vi.fn(() => deferred<boolean>().promise);
    setStorage({ persisted: async () => false, persist, getDirectory: async () => root });
    rx.service.setAcceptIncomingFile(async () => true);
    rx.emit('alice', s);
    await started();
    expect(persist).toHaveBeenCalledOnce();
    expect(rx.service.getTransfer(ID)?.fileSize).toBe(5 * 1024 ** 3 + 123);
    rx.handle('alice', frame(s, 0, bytes(CHUNK)));
    expect(sink.write).toHaveBeenCalledOnce();
    rx.service.cancelTransfer(ID);
    expect(messages('transfer-cancel', 'alice')).toHaveLength(1);
    await vi.waitFor(() => expect(root.removeEntry).toHaveBeenCalledOnce());
    expect(root.getFileHandle.mock.calls[0]).toEqual([expect.stringMatching(/^sendie-[a-f0-9]{32}$/), { create: true }]);
    expect(root.removeEntry.mock.calls[0][0]).not.toBe(s.fileName);
    expect(root.removeEntry.mock.calls[0]).toEqual([root.getFileHandle.mock.calls[0][0]]);
    expect(sink.abort).toHaveBeenCalledOnce();
    expect(messages('file-receipt')).toEqual([]);
  });

  it('streams a large OPFS download, checks the closed file, and reclaims its URL, timer and entry on reset', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const rx = engine(), s = offer(100 * 1024 ** 2 + 1);
    let diskBytes = 0;
    const sink = { write: async (b: Uint8Array) => { diskBytes += b.length; }, close: vi.fn(async () => {}),
      abort: vi.fn(async () => {}) };
    const root = { removeEntry: vi.fn(async () => {}), getFileHandle: async () => ({
      createWritable: async () => sink,
      getFile: async () => ({ size: diskBytes, name: 'temporary-file' }),
    }) };
    setStorage({ getDirectory: async () => root });
    rx.service.setAcceptIncomingFile(async () => true);
    rx.emit('alice', s);
    await started();
    const full = frame(s, 0, new Uint8Array(CHUNK));
    for (let i = 0; i < s.totalChunks; i++) {
      const n = Math.min(CHUNK, s.fileSize - i * CHUNK);
      const f = n === CHUNK ? full : frame(s, i, new Uint8Array(n));
      new DataView(f).setUint32(20, i);
      rx.handle('alice', f);
      await Promise.resolve();
    }
    rx.emit('alice', { type: 'file-end', fileId: ID });
    await vi.waitFor(() => expect(messages('file-receipt')).toEqual([receipt(s)]));
    expect(sink.close).toHaveBeenCalledOnce();
    expect(createURL.mock.calls[0][0].size).toBe(s.fileSize);
    expect(vi.getTimerCount()).toBe(1);
    rx.service.resetRoom();
    rx.service.resetRoom();
    expect(vi.getTimerCount()).toBe(0);
    expect(revokeURL).toHaveBeenCalledOnce();
    expect(root.removeEntry).toHaveBeenCalledOnce();
    expect(sink.abort).not.toHaveBeenCalled();
  });

  it('aborts a stalled receiver close and never sends a receipt if the old close later resolves', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const rx = engine(), closing = deferred<void>(), sink = writer(), s = offer(0);
    sink.close.mockImplementation(() => closing.promise);
    picker(async () => ({ createWritable: async () => sink }));
    rx.service.setAcceptIncomingFile(async () => true);
    rx.emit('alice', s);
    await started();
    rx.emit('alice', { type: 'file-end', fileId: ID });
    expect(sink.close).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(35_000);
    expect(sink.abort).toHaveBeenCalledOnce();
    closing.resolve();
    await Promise.resolve();
    expect(messages('file-receipt')).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
