import { multiPeerWebRTCService as transport } from './MultiPeerWebRTCService';
import { signalingService } from './SignalingService';
import { roomAllowsFileSender } from '../stores/appStore';
import { sanitizeFilename } from '../utils/formatters';
import streamSaver from './streamSaverInit';
import type {
  FileControlMessage, FileDelivery, FileRecipientStatus, FileStartMessage, FileTransferState,
} from '../types';

// Inside the confirmed pair's ordered stream: SDF2 | 16-byte transfer ID |
// uint32 index | uint32 total chunks | uint32 payload length | payload.
// All integers are big endian. No other message supplies context for a chunk.
const MAGIC = 0x53444632;
const HEADER = 32;
const MAX_FRAME = 64 * 1024;
const CHUNK = MAX_FRAME - HEADER;
const MAX_FILE = 0xffffffff * CHUNK;
const MAX_CONTROL = 4096;
const ID = /^[0-9a-f]{32}$/;
const MIME = /^[A-Za-z0-9!#$%&'+.^_`~-]+\/[A-Za-z0-9!#$%&'+.^_`~-]+$/;
const DEFAULT_TYPE = 'application/octet-stream';

// At most 1 MiB of unacknowledged bulk data per offer/recipient, 4 MiB
// per peer, and 32 MiB per room in each direction, even across broadcasts.
const WINDOW = 16;
const ACK_INTERVAL = 4;
const MAX_JOBS_PER_PEER = 4;
const MAX_JOBS = 32;
const MAX_UI_IDS = 4096;
const BUFFER_HIGH_WATER = 64 * 1024;
const STREAMING_THRESHOLD = 100 * 1024 * 1024;
const MEMORY_BUDGET = 512 * 1024 * 1024;
const STREAMSAVER_LIMIT = 1024 * 1024 * 1024;
const OFFER_TIMEOUT = 5 * 60_000;
const PROGRESS_TIMEOUT = 30_000;
const DOWNLOAD_GRACE = 5 * 60_000;

export type MultiPeerFileTransferEvents = {
  onTransferStart: (transfer: FileTransferState) => void;
  onTransferProgress: (transfer: FileTransferState) => void;
  onTransferComplete: (transfer: FileTransferState) => void;
  onTransferError: (fileId: string, error: Error) => void;
  onIncomingFile: (peerId: string, fileId: string, fileName: string, fileSize: number, fileType: string) => void;
  onFileDeclined: (peerId: string, fileId: string) => void;
};

type AcceptIncomingFile = (peerId: string, name: string, size: number, type: string) => Promise<boolean>;
type Timer = ReturnType<typeof setTimeout>;
interface Writer {
  write(bytes: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}
type Entry = { root: FileSystemDirectoryHandle; name: string; handle: FileSystemFileHandle };
type Fields = Record<string, unknown>;

interface Outgoing {
  file: File;
  offer: FileStartMessage;
  state: FileTransferState;
  peers: Map<string, Job>;
  resolve: () => void;
  reject: (error: Error) => void;
  error?: Error;
}

interface Job {
  transfer: Outgoing;
  peer: string;
  phase: FileRecipientStatus;
  sent: number;
  acked: number;
  deadline: number;
  reader?: FileReader;
  payload?: ArrayBuffer;
}

interface Pump {
  jobs: Set<Job>;
  running: boolean;
}

interface Incoming {
  key: string;
  peer: string;
  offer: FileStartMessage;
  state: FileTransferState;
  phase: 'choosing' | 'receiving' | 'ending' | 'closing';
  sink: 'memory' | 'picker' | 'opfs' | 'stream-saver';
  writer?: Writer;
  entry?: Entry;
  memoryReserved: number;
  parts: Uint8Array[];
  queue: Uint8Array[];
  draining: boolean;
  arrived: number;
  written: number;
  deadline: number;
}

const hex = Array.from({ length: 256 }, (_, n) => n.toString(16).padStart(2, '0'));
const toHex = (bytes: Uint8Array) => Array.from(bytes, b => hex[b]).join('');
const newId = () => toHex(crypto.getRandomValues(new Uint8Array(16)));
const validId = (id: unknown): id is string => typeof id === 'string' && id.length === 32 && ID.test(id);
const validType = (type: unknown): type is string =>
  typeof type === 'string' && type.length <= 255 && MIME.test(type);
const validSize = (size: unknown): size is number =>
  typeof size === 'number' && Number.isSafeInteger(size) && size >= 0 && size <= MAX_FILE;
const safeName = (name: string) => sanitizeFilename(name.replace(/[\u202a-\u202e\u2066-\u2069]/g, ''));
const deny = async () => false;
const asError = (error: unknown) => error instanceof Error ? error : new Error('File transfer failed');
const terminal = (phase: FileRecipientStatus) =>
  phase === 'received' || phase === 'persisted' || phase === 'declined' || phase === 'cancelled' || phase === 'failed';

function parseOffer(msg: Fields, fileId: string): FileStartMessage | undefined {
  if (!validSize(msg.fileSize) || msg.totalChunks !== Math.ceil(msg.fileSize / CHUNK) ||
      typeof msg.fileName !== 'string' || !msg.fileName.trim() || msg.fileName.length > 255 ||
      !validType(msg.fileType)) return;
  return { type: 'file-start', fileId, fileName: safeName(msg.fileName), fileSize: msg.fileSize,
    fileType: msg.fileType, totalChunks: msg.totalChunks };
}

function makeFrame(offer: FileStartMessage, index: number, payload: ArrayBuffer): ArrayBuffer {
  const frame = new ArrayBuffer(HEADER + payload.byteLength);
  const bytes = new Uint8Array(frame), view = new DataView(frame);
  view.setUint32(0, MAGIC);
  for (let i = 0; i < 16; i++) bytes[4 + i] = parseInt(offer.fileId.slice(i * 2, i * 2 + 2), 16);
  view.setUint32(20, index);
  view.setUint32(24, offer.totalChunks);
  view.setUint32(28, payload.byteLength);
  bytes.set(new Uint8Array(payload), HEADER);
  return frame;
}

function stateFor(offer: FileStartMessage, direction: 'send' | 'receive'): FileTransferState {
  const { fileId, fileName, fileSize, fileType } = offer;
  return { fileId, fileName, fileSize, fileType, direction, status: 'pending', bytesTransferred: 0,
    startTime: null, speed: 0 };
}

function updateSpeed(state: FileTransferState, bytes: number): void {
  const elapsed = state.startTime === null ? 0 : Date.now() - state.startTime;
  state.speed = elapsed > 0 ? bytes * 1000 / elapsed : 0;
}

function send(peer: string, msg: FileControlMessage | ArrayBuffer): boolean {
  try {
    return transport.isDataChannelOpen(peer) &&
      transport.sendTo(peer, msg instanceof ArrayBuffer ? msg : JSON.stringify(msg));
  } catch { return false; }
}

function removeEntry(entry?: Entry): void {
  if (entry) void entry.root.removeEntry(entry.name).catch(() => {});
}

function discard(writer?: Writer, entry?: Entry): void {
  if (!writer) { removeEntry(entry); return; }
  const aborted = writer.abort().catch(() => {});
  // Some failed writers never settle. Try the private entry now, and retry
  // after abort if the filesystem still holds its write lock.
  if (entry) void entry.root.removeEntry(entry.name).catch(() => aborted.then(() => removeEntry(entry)));
}

export class MultiPeerFileTransferService {
  private events: Partial<MultiPeerFileTransferEvents> = {};
  private outgoing = new Map<string, Outgoing>();
  private incoming = new Map<string, Incoming>();
  private uiIds = new Set<string>();
  private pumps = new Map<string, Pump>();
  private lowWaiters = new Map<string, () => void>();
  private downloads = new Map<Timer, () => void>();
  private memoryReserved = 0;
  private requestedPersistence = false;
  private watchdog?: ReturnType<typeof setInterval>;
  private acceptIncomingFile: AcceptIncomingFile = deny;
  private acceptAllFromPeer = new Set<string>();

  constructor() {
    transport.on('onDataChannelMessage', (peer, data) => this.handleMessage(peer, data));
    transport.on('onPeerDisconnected', peer => this.handlePeerDisconnected(peer));
  }

  setAcceptIncomingFile(handler: AcceptIncomingFile): void { this.acceptIncomingFile = handler; }
  acceptAllFrom(peer: string): void {
    if (transport.isDataChannelOpen(peer)) this.acceptAllFromPeer.add(peer);
  }
  resetAcceptances(): void { this.acceptAllFromPeer.clear(); }
  enforceSendingPolicy(): void {
    if (!roomAllowsFileSender(signalingService.getLocalConnectionId())) {
      for (const t of this.outgoing.values()) this.cancelOutgoing(t, true, 'Only the host may send files now.');
    }
    for (const t of this.incoming.values()) if (!roomAllowsFileSender(t.peer)) {
      if (t.phase === 'choosing') this.decline(t);
      else this.abortIncoming(t, new Error('Only the host may send files now.'));
    }
  }
  on<K extends keyof MultiPeerFileTransferEvents>(event: K, handler: MultiPeerFileTransferEvents[K]): void {
    this.events[event] = handler;
  }
  off<K extends keyof MultiPeerFileTransferEvents>(event: K): void { delete this.events[event]; }

  async sendFileToPeer(file: File, peerId: string): Promise<void> {
    if (!transport.isDataChannelOpen(peerId)) throw new Error('Peer does not have a confirmed data channel');
    return this.offerFile(file, [peerId]);
  }

  async broadcastFile(file: File): Promise<void> {
    // Snapshot recipients once. An explicitly retained file is offered to a
    // later confirmed peer by the page via a separate sendFileToPeer call.
    const peers = [...new Set(transport.getOpenChannels())];
    if (!peers.length) throw new Error('No connected peers to send file to');
    return this.offerFile(file, peers);
  }

  private offerFile(file: File, peers: string[]): Promise<void> {
    if (!roomAllowsFileSender(signalingService.getLocalConnectionId())) throw new Error('Only the host may send files.');
    if (!validSize(file.size)) throw new Error('Unsupported file size');
    if (peers.some(peer => !transport.isDataChannelOpen(peer))) throw new Error('Recipient is not confirmed');
    const active = [...this.outgoing.values()].flatMap(t => [...t.peers.values()]);
    if (active.length + peers.length > MAX_JOBS ||
        peers.some(peer => active.filter(j => j.peer === peer).length >= MAX_JOBS_PER_PEER)) {
      throw new Error('Too many simultaneous file transfers');
    }
    const fileId = newId();
    if (this.uiIds.has(fileId) || this.getTransfer(fileId) || peers.some(peer => this.incoming.has(`${fileId}:${peer}`))) {
      throw new Error('Transfer identifier is already in use');
    }
    if (this.uiIds.size < MAX_UI_IDS) this.uiIds.add(fileId);
    const offer: FileStartMessage = { type: 'file-start', fileId, fileName: safeName(file.name),
      fileSize: file.size, fileType: validType(file.type) ? file.type : DEFAULT_TYPE,
      totalChunks: Math.ceil(file.size / CHUNK) };
    const state = stateFor(offer, 'send');
    state.recipients = Object.fromEntries(peers.map(peer => [peer, 'offered' as const]));
    return new Promise((resolve, reject) => {
      const t: Outgoing = { file, offer, state, peers: new Map(), resolve, reject };
      for (const peer of peers) t.peers.set(peer, { transfer: t, peer, phase: 'offered',
        sent: 0, acked: 0, deadline: Date.now() + OFFER_TIMEOUT });
      this.outgoing.set(fileId, t);
      this.syncWatchdog();
      this.events.onTransferStart?.(state);
      for (const job of t.peers.values()) {
        if (this.outgoing.get(fileId) !== t) break;
        if (!send(job.peer, offer)) this.failJob(job, new Error('The file offer could not be sent'), false);
      }
    });
  }

  private setPhase(job: Job, phase: FileRecipientStatus): void {
    job.phase = phase;
    job.transfer.state.recipients![job.peer] = phase;
  }

  private startJob(job: Job): void {
    if (!roomAllowsFileSender(signalingService.getLocalConnectionId())) { this.enforceSendingPolicy(); return; }
    const { state } = job.transfer;
    this.setPhase(job, 'sending');
    job.deadline = Date.now() + PROGRESS_TIMEOUT;
    state.status = 'transferring';
    state.startTime ??= Date.now();
    let pump = this.pumps.get(job.peer);
    if (!pump) {
      pump = { jobs: new Set(), running: false };
      this.pumps.set(job.peer, pump);
    }
    pump.jobs.add(job);
    this.events.onTransferProgress?.(state);
    this.wake(job.peer);
  }

  private removeJob(job: Job): void {
    const reader = job.reader;
    job.reader = job.payload = undefined;
    if (reader) {
      reader.onload = reader.onerror = reader.onabort = null;
      reader.abort();
    }
    const pump = this.pumps.get(job.peer);
    if (pump && pump.jobs.delete(job) && !pump.jobs.size) {
      this.pumps.delete(job.peer);
    }
  }

  private waitForLow(peer: string): void {
    // At most one notification per connection, not one per file. Do not
    // capture a transfer or reader: cancellation can retire all of them
    // before the secure worker / SCTP queue drains.
    if (this.lowWaiters.has(peer)) return;
    const callback = () => {
      if (this.lowWaiters.get(peer) !== callback) return;
      this.lowWaiters.delete(peer);
      this.wake(peer);
    };
    this.lowWaiters.set(peer, callback);
    transport.onBufferedAmountLow(peer, callback);
  }

  // A single writer per peer rotates runnable transfers. A slow file read
  // does not occupy the writer: each job may prefetch one bounded slice.
  private wake(peer: string): void {
    const pump = this.pumps.get(peer);
    if (!pump || pump.running || this.lowWaiters.has(peer)) return;
    if (!roomAllowsFileSender(signalingService.getLocalConnectionId())) { this.enforceSendingPolicy(); return; }
    pump.running = true;
    try {
      while (this.pumps.get(peer) === pump) {
        if (!transport.isDataChannelOpen(peer)) { this.handlePeerDisconnected(peer); return; }
        const job = [...pump.jobs].find(j => !j.reader &&
          (j.sent === j.transfer.offer.totalChunks || j.sent - j.acked < WINDOW));
        if (!job) return;
        if (transport.getBufferedAmount(peer) > BUFFER_HIGH_WATER) { this.waitForLow(peer); return; }
        pump.jobs.delete(job);
        pump.jobs.add(job);
        const { offer } = job.transfer;
        try {
          if (job.sent === offer.totalChunks) {
            this.setPhase(job, 'awaiting-receipt');
            this.removeJob(job);
            job.deadline = Date.now() + PROGRESS_TIMEOUT;
            if (!send(peer, { type: 'file-end', fileId: offer.fileId })) throw new Error('File end was not sent');
            if (!terminal(job.phase)) this.progress(job.transfer);
          } else if (job.payload) {
            const payload = job.payload;
            job.payload = undefined;
            if (!send(peer, makeFrame(offer, job.sent++, payload))) throw new Error('File data could not be sent');
            job.deadline = Date.now() + PROGRESS_TIMEOUT;
          } else {
            this.readSlice(job);
          }
        } catch (error) { this.failJob(job, asError(error)); }
      }
    } finally { pump.running = false; }
  }

  private readSlice(job: Job): void {
    const { file } = job.transfer;
    const offset = job.sent * CHUNK, size = Math.min(CHUNK, file.size - offset);
    const reader = new FileReader();
    job.reader = reader;
    reader.onload = reader.onabort = reader.onerror = () => {
      reader.onload = reader.onabort = reader.onerror = null;
      if (job.reader !== reader) return;
      job.reader = undefined;
      const data = reader.result;
      if (reader.error || !(data instanceof ArrayBuffer) || data.byteLength !== size) {
        this.failJob(job, new Error('The local file could not be read in full'));
      } else {
        job.payload = data;
      }
      this.wake(job.peer);
    };
    reader.readAsArrayBuffer(file.slice(offset, offset + size));
  }

  private failJob(job: Job, error: Error, notify = true): void {
    if (terminal(job.phase) || this.outgoing.get(job.transfer.offer.fileId) !== job.transfer) return;
    this.setPhase(job, 'failed');
    job.transfer.error ??= error;
    this.removeJob(job);
    if (notify) send(job.peer, { type: 'transfer-cancel', fileId: job.transfer.offer.fileId });
    this.settle(job.transfer);
  }

  private progress(t: Outgoing): void {
    const bytes = [...t.peers.values()].filter(j => j.phase !== 'declined')
      .map(j => Math.min(t.offer.fileSize, j.acked * CHUNK));
    t.state.bytesTransferred = bytes.length ? Math.min(...bytes) : 0;
    updateSpeed(t.state, bytes.reduce((n, b) => n + b, 0));
    this.events.onTransferProgress?.(t.state);
  }

  private settle(t: Outgoing): void {
    if (this.outgoing.get(t.offer.fileId) !== t) return;
    const jobs = [...t.peers.values()];
    if (!jobs.every(j => terminal(j.phase))) { this.progress(t); return; }
    this.outgoing.delete(t.offer.fileId);
    this.syncWatchdog();
    if (t.error) {
      t.state.status = 'failed';
      t.state.errorMessage = t.error.message;
      t.reject(t.error);
      this.events.onTransferError?.(t.offer.fileId, t.error);
      return;
    }
    const delivered = jobs.filter(j => j.phase === 'received' || j.phase === 'persisted');
    t.state.status = delivered.length ? 'completed' : 'cancelled';
    if (delivered.length) {
      t.state.bytesTransferred = t.offer.fileSize;
      t.state.delivery = delivered.every(j => j.phase === 'persisted') ? 'persisted' : 'received';
    }
    t.resolve();
    this.events.onTransferComplete?.(t.state);
  }

  private handleMessage(peer: string, data: ArrayBuffer | string): void {
    if (!transport.isDataChannelOpen(peer)) return;
    if (typeof data !== 'string') {
      if (data instanceof ArrayBuffer) this.chunk(peer, data);
      return;
    }
    if (data.length > MAX_CONTROL) return;
    let msg: Fields;
    try { msg = JSON.parse(data); } catch { return; }
    if (!msg || typeof msg !== 'object' || !validId(msg.fileId)) return;
    const id = msg.fileId;
    const job = this.outgoing.get(id)?.peers.get(peer);
    const fromPeer = this.incoming.get(`${id}:${peer}`);
    switch (msg.type) {
      case 'file-start': {
        if (fromPeer) return; // Retransmission cannot replace an in-flight consent or sink.
        const offer = parseOffer(msg, id);
        if (!offer || job || !this.allowed(peer) || this.incoming.size >= MAX_JOBS ||
            [...this.incoming.values()].filter(i => i.peer === peer).length >= MAX_JOBS_PER_PEER) {
          send(peer, { type: 'file-decline', fileId: id });
          return;
        }
        this.beginIncoming(peer, offer);
        break;
      }
      case 'file-accept':
        if (job?.phase === 'offered') this.startJob(job);
        break;
      case 'file-decline':
        if (job?.phase === 'offered') {
          this.setPhase(job, 'declined');
          this.events.onFileDeclined?.(peer, id);
          this.settle(job.transfer);
        }
        break;
      case 'file-progress':
        if (job && (job.phase === 'sending' || job.phase === 'awaiting-receipt') &&
            typeof msg.chunksWritten === 'number' && Number.isSafeInteger(msg.chunksWritten) &&
            msg.chunksWritten > job.acked && msg.chunksWritten <= job.sent) {
          job.acked = msg.chunksWritten;
          job.deadline = Date.now() + PROGRESS_TIMEOUT;
          this.progress(job.transfer);
          this.wake(peer);
        }
        break;
      case 'file-end':
        if (fromPeer) {
          if (fromPeer.phase !== 'receiving' || fromPeer.arrived !== fromPeer.offer.totalChunks) {
            this.abortIncoming(fromPeer, new Error('File ended without its exact chunk count'));
          } else {
            fromPeer.phase = 'ending';
            void this.drain(fromPeer);
          }
        }
        break;
      case 'file-receipt':
        if (job?.phase === 'awaiting-receipt') {
          if (msg.bytesWritten !== job.transfer.offer.fileSize || msg.chunksWritten !== job.sent ||
              (msg.delivery !== 'received' && msg.delivery !== 'persisted')) {
            this.failJob(job, new Error('Receiver sent an invalid final delivery receipt'));
          } else {
            job.acked = job.sent;
            this.setPhase(job, msg.delivery);
            this.settle(job.transfer);
          }
        }
        break;
      case 'transfer-cancel':
        if (fromPeer) this.abortIncoming(fromPeer, new Error('Sender cancelled the file transfer'), false);
        if (job) this.failJob(job, new Error('Receiver could not complete the file transfer'), false);
        break;
    }
  }

  private allowed(peer: string): boolean {
    return transport.isDataChannelOpen(peer) && roomAllowsFileSender(peer);
  }

  private live(t: Incoming): boolean { return this.incoming.get(t.key) === t; }

  private active(t: Incoming): boolean {
    if (!this.live(t)) return false;
    if (this.allowed(t.peer)) return true;
    this.abortIncoming(t, new Error('Peer is no longer authorized for this transfer'));
    return false;
  }

  private beginIncoming(peer: string, offer: FileStartMessage): void {
    const state = stateFor(offer, 'receive');
    // The UI/API keys rows by fileId alone. Keep normal IDs unchanged but
    // never let another offer overwrite a live transfer or its history. Once
    // the bounded ledger fills, use our own (non-wire) namespace for new rows.
    if (this.uiIds.size < MAX_UI_IDS && !this.uiIds.has(offer.fileId)) this.uiIds.add(offer.fileId);
    else state.fileId = `receive-${newId()}`;
    const t: Incoming = { key: `${offer.fileId}:${peer}`, peer, offer, state, phase: 'choosing', sink: 'memory',
      parts: [], queue: [], memoryReserved: 0, arrived: 0, written: 0, draining: false,
      deadline: Date.now() + OFFER_TIMEOUT };
    // Register before awaiting consent or touching storage; every continuation
    // checks this exact object, not just a reusable peer/transfer ID.
    this.incoming.set(t.key, t);
    this.syncWatchdog();
    void this.prepare(t).catch(error => this.abortIncoming(t, asError(error)));
  }

  private decline(t: Incoming): void {
    if (!this.live(t)) return;
    this.drop(t);
    send(t.peer, { type: 'file-decline', fileId: t.offer.fileId });
    this.events.onFileDeclined?.(t.peer, t.state.fileId);
  }

  private async prepare(t: Incoming): Promise<void> {
    const { peer, offer } = t;
    let accepted = this.acceptAllFromPeer.has(peer);
    if (!accepted) {
      try { accepted = (await this.acceptIncomingFile(peer, offer.fileName, offer.fileSize, offer.fileType)) === true; }
      catch { accepted = false; }
    }
    if (!this.active(t)) return;
    if (!accepted) { this.decline(t); return; }
    await this.chooseSink(t);
    if (!this.active(t)) return;
    t.phase = 'receiving';
    t.deadline = Date.now() + PROGRESS_TIMEOUT;
    t.state.status = 'transferring';
    t.state.startTime = Date.now();
    this.events.onIncomingFile?.(peer, t.state.fileId, offer.fileName, offer.fileSize, offer.fileType);
    if (!this.active(t)) return;
    this.events.onTransferStart?.(t.state);
    if (this.active(t) && !send(peer, { type: 'file-accept', fileId: offer.fileId })) {
      this.abortIncoming(t, new Error('Could not accept file on this channel'), false);
    }
  }

  private async chooseSink(t: Incoming): Promise<void> {
    const { fileName, fileSize } = t.offer;
    if (typeof window.showSaveFilePicker === 'function') {
      let handle: FileSystemFileHandle | undefined;
      try { handle = await window.showSaveFilePicker({ suggestedName: fileName }); }
      catch (error) {
        const name = (error as Error)?.name;
        if (name === 'AbortError' || name === 'NotAllowedError') { this.decline(t); return; }
        // E.g. automatic acceptance without transient user activation. Never
        // silently fall back after cancellation or a write to a chosen file.
        if (name !== 'SecurityError' && name !== 'NotSupportedError') throw error;
      }
      if (!this.active(t)) return;
      if (handle) {
        const writer = await handle.createWritable();
        if (!this.active(t)) { discard(writer); return; }
        t.writer = writer;
        t.sink = 'picker';
        return;
      }
    }

    if (fileSize > STREAMING_THRESHOLD || this.memoryReserved + fileSize > MEMORY_BUDGET) {
      const storage = navigator.storage;
      if (typeof storage?.getDirectory === 'function') {
        if (this.downloads.size + [...this.incoming.values()].filter(i => i.sink === 'opfs').length >= MAX_JOBS) {
          throw new Error('Too many browser-managed downloads are still being delivered; please retry shortly');
        }
        t.sink = 'opfs'; // Reserve the download/cleanup slot before awaiting filesystem access.
        // Firefox can leave the optional permission request pending forever.
        // OPFS itself needs no persistence grant. Request it at most once per
        // page lifetime, without holding a transfer or deferring real I/O.
        if (typeof storage.persist === 'function' && !this.requestedPersistence) {
          this.requestedPersistence = true;
          try { void storage.persist().catch(() => {}); } catch { /* Optional storage permission. */ }
        }
        if (!this.active(t)) return;
        try {
          const root = await storage.getDirectory();
          if (!this.active(t)) return;
          // This tab owns only this random temporary name, never a name or
          // path supplied by a peer. Concurrent rooms/tabs cannot collide.
          const name = `sendie-${newId()}`;
          const handle = await root.getFileHandle(name, { create: true });
          const entry = { root, name, handle };
          if (!this.active(t)) { removeEntry(entry); return; }
          t.entry = entry;
          const writer = await handle.createWritable();
          if (!this.active(t)) { discard(writer, entry); return; }
          t.writer = writer;
          return;
        } catch {
          if (!this.active(t)) return;
          removeEntry(t.entry);
          t.entry = undefined;
          t.sink = 'memory';
        }
      }
      if (/firefox/i.test(navigator.userAgent)) {
        throw new Error('Firefox needs OPFS for large downloads. Allow site storage in a normal window, or use a browser with a save picker.');
      }
      if (typeof WritableStream !== 'undefined') {
        if (fileSize > STREAMSAVER_LIMIT) throw new Error('Files over 1 GiB need a save picker or OPFS storage');
        try {
          t.writer = streamSaver.createWriteStream(fileName, { size: fileSize }).getWriter();
          t.sink = 'stream-saver';
          return;
        } catch { /* Try the bounded in-memory sink before refusing. */ }
      }
    }
    if (this.memoryReserved + fileSize > MEMORY_BUDGET) throw new Error('Not enough memory for this download; a streaming sink is required');
    this.memoryReserved += fileSize;
    t.memoryReserved = fileSize;
  }

  private chunk(peer: string, frame: ArrayBuffer): void {
    if (frame.byteLength < 20) return;
    const view = new DataView(frame);
    if (view.getUint32(0) !== MAGIC) return;
    const id = toHex(new Uint8Array(frame, 4, 16));
    const t = this.incoming.get(`${id}:${peer}`);
    if (!t || !this.active(t)) return;
    const { fileSize, totalChunks } = t.offer;
    const size = frame.byteLength - HEADER;
    if (t.phase !== 'receiving' || frame.byteLength < HEADER || frame.byteLength > MAX_FRAME ||
        view.getUint32(20) !== t.arrived || view.getUint32(24) !== totalChunks ||
        t.arrived >= totalChunks || size !== view.getUint32(28) ||
        size !== Math.min(CHUNK, fileSize - t.arrived * CHUNK) || t.arrived - t.written >= WINDOW) {
      this.abortIncoming(t, new Error('File chunk does not match its offer, position, size or receive window'));
      return;
    }
    t.arrived++;
    t.queue.push(new Uint8Array(frame, HEADER));
    void this.drain(t);
  }

  private async drain(t: Incoming): Promise<void> {
    if (t.draining) return;
    t.draining = true;
    try {
      while (this.active(t) && t.queue.length) {
        const bytes = t.queue.shift()!;
        if (t.writer) await t.writer.write(bytes);
        else t.parts.push(bytes);
        if (!this.active(t)) return;
        t.state.bytesTransferred += bytes.byteLength;
        t.written++;
        t.deadline = Date.now() + PROGRESS_TIMEOUT;
        updateSpeed(t.state, t.state.bytesTransferred);
        this.events.onTransferProgress?.(t.state);
        if (this.active(t) && t.written % ACK_INTERVAL === 0 &&
            !send(t.peer, { type: 'file-progress', fileId: t.offer.fileId, chunksWritten: t.written })) {
          throw new Error('Could not acknowledge file progress');
        }
      }
      if (this.active(t) && t.phase === 'ending') await this.finish(t);
    } catch (error) { this.abortIncoming(t, asError(error)); }
    finally { t.draining = false; }
  }

  private async finish(t: Incoming): Promise<void> {
    t.phase = 'closing';
    const { fileId, fileSize, totalChunks, fileType } = t.offer;
    if (t.written !== totalChunks || t.state.bytesTransferred !== fileSize) throw new Error('File byte count is incomplete');
    if (t.writer) {
      await t.writer.close();
      if (!this.active(t)) return;
      t.writer = undefined;
    }
    if (t.entry) {
      const file = await t.entry.handle.getFile();
      if (!this.active(t)) return;
      if (file.size !== fileSize) throw new Error('Stored file size does not match the offer');
      this.download(t, file);
      t.entry = undefined; // Deferred download cleanup owns the entry now.
    } else if (t.sink === 'memory') {
      const blob = new Blob(t.parts, { type: fileType });
      if (blob.size !== fileSize) throw new Error('Assembled file size does not match the offer');
      this.download(t, blob);
    }
    if (!this.active(t)) return;
    const delivery: FileDelivery = t.sink === 'picker' ? 'persisted' : 'received';
    if (!send(t.peer, { type: 'file-receipt', fileId, chunksWritten: t.written,
      bytesWritten: t.state.bytesTransferred, delivery })) throw new Error('Could not confirm file delivery');
    if (!this.live(t)) return;
    this.drop(t);
    t.state.status = 'completed';
    t.state.delivery = delivery;
    this.events.onTransferComplete?.(t.state);
  }

  private download(t: Incoming, blob: Blob): void {
    const entry = t.entry;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    try {
      a.href = url;
      a.download = t.offer.fileName;
      document.body.appendChild(a);
      a.click();
    } catch (error) {
      URL.revokeObjectURL(url);
      throw error;
    } finally { a.remove(); }
    if (!entry || !this.live(t)) { URL.revokeObjectURL(url); return; }
    // OPFS-backed blobs stay disk-backed while the browser starts its copy.
    // A room reset reclaims these immediately, including already-finished files.
    const release = () => {
      clearTimeout(timer);
      this.downloads.delete(timer);
      URL.revokeObjectURL(url);
      removeEntry(entry);
    };
    const timer = setTimeout(release, DOWNLOAD_GRACE);
    this.downloads.set(timer, release);
  }

  private drop(t: Incoming): void {
    if (!this.live(t)) return;
    this.incoming.delete(t.key);
    this.memoryReserved -= t.memoryReserved;
    t.memoryReserved = 0;
    t.parts.length = t.queue.length = 0;
    discard(t.writer, t.entry);
    t.writer = t.entry = undefined;
    this.syncWatchdog();
  }

  private abortIncoming(t: Incoming, error: Error, notify = true): void {
    if (!this.live(t)) return;
    this.drop(t);
    t.state.status = 'failed';
    t.state.errorMessage = error.message;
    if (notify) send(t.peer, { type: 'transfer-cancel', fileId: t.offer.fileId });
    this.events.onTransferError?.(t.state.fileId, error);
  }

  private syncWatchdog(): void {
    if (!this.incoming.size && !this.outgoing.size) {
      clearInterval(this.watchdog);
      this.watchdog = undefined;
    } else if (this.watchdog === undefined) {
      this.watchdog = setInterval(() => {
        const now = Date.now();
        for (const t of this.incoming.values()) if (now >= t.deadline) {
          this.abortIncoming(t, new Error('File transfer stalled waiting for consent, data or the download sink'));
        }
        for (const t of this.outgoing.values()) for (const job of t.peers.values()) {
          if (!terminal(job.phase) && now >= job.deadline) {
            this.failJob(job, new Error('File transfer timed out without confirmed delivery'));
          }
        }
      }, 5_000);
    }
  }

  private cancelOutgoing(t: Outgoing, notify: boolean, reason = 'Transfer cancelled'): void {
    this.outgoing.delete(t.offer.fileId);
    this.syncWatchdog();
    t.state.status = 'cancelled';
    t.state.errorMessage = reason;
    for (const job of t.peers.values()) {
      this.removeJob(job);
      if (!terminal(job.phase)) {
        this.setPhase(job, 'cancelled');
        if (notify) send(job.peer, { type: 'transfer-cancel', fileId: t.offer.fileId });
      }
    }
    t.reject(new Error(t.state.errorMessage));
    this.events.onTransferComplete?.(t.state);
  }

  private cancelIncoming(t: Incoming, notify: boolean): void {
    this.drop(t);
    t.state.status = 'cancelled';
    if (notify) send(t.peer, { type: 'transfer-cancel', fileId: t.offer.fileId });
    if (t.phase !== 'choosing') this.events.onTransferComplete?.(t.state);
  }

  cancelTransfer(fileId: string): void {
    const out = this.outgoing.get(fileId);
    if (out) this.cancelOutgoing(out, true);
    const inc = this.localIncoming(fileId);
    if (inc) this.cancelIncoming(inc, true);
  }

  handlePeerDisconnected(peerId: string): void {
    this.acceptAllFromPeer.delete(peerId);
    this.lowWaiters.delete(peerId);
    for (const t of this.outgoing.values()) {
      const job = t.peers.get(peerId);
      if (job) this.failJob(job, new Error('Peer disconnected before confirming file delivery'), false);
    }
    for (const t of this.incoming.values()) {
      if (t.peer === peerId) this.abortIncoming(t, new Error('Peer disconnected during file transfer'), false);
    }
  }

  /** Invalidate work and approvals tied to the interrupted channels. The room UI stays mounted. */
  interruptTransfers(): void {
    this.lowWaiters.clear();
    this.resetAcceptances();
    for (const t of this.outgoing.values()) this.cancelOutgoing(t, false);
    for (const t of this.incoming.values()) this.cancelIncoming(t, false);
  }

  /** Forget everything belonging to this room. The next room installs its own UI and consent policy. */
  resetRoom(): void {
    this.events = {};
    this.acceptIncomingFile = deny;
    this.interruptTransfers();
    this.uiIds.clear();
    for (const release of this.downloads.values()) release();
  }

  getTransfer(fileId: string): FileTransferState | null {
    return this.outgoing.get(fileId)?.state ?? this.localIncoming(fileId)?.state ?? null;
  }

  private localIncoming(fileId: string): Incoming | undefined {
    return [...this.incoming.values()].find(t => t.state.fileId === fileId);
  }

  getAllTransfers(): FileTransferState[] {
    return [...this.outgoing.values(), ...this.incoming.values()].map(t => t.state);
  }
}

export const multiPeerFileTransferService = new MultiPeerFileTransferService();
