import { isRoomToken, signalingService } from './SignalingService';
import { dtlsFingerprint, ROOM_CHANNEL, SecurePeerChannel, type Intro, type PeerTrust } from './SecurePeerChannel';
import { signalingSdp } from './rtcSdp';
import type { MediaSourceKind } from '../types';
import type { RoomCredential } from './roomCredential';
import { freshBearer, matchesBearer, type RoomInvite } from './roomInvite';

type Payload = ArrayBuffer | string;
export type MultiPeerWebRTCEvents = {
  onPeerConnected: (id: string) => void;
  onPeerDisconnected: (id: string) => void;
  onDataChannelOpen: (id: string) => void;
  onDataChannelClose: (id: string) => void;
  onDataChannelMessage: (id: string, data: Payload) => void;
  onChatMessage: (id: string, data: string) => void;
  onInviteUpdated: (invite: RoomInvite) => void;
  onError: (id: string, error: Error) => void;
  onTrack: (id: string, stream: MediaStream, kind: 'audio' | 'video', source: MediaSourceKind) => void;
  onFingerprintInvariantViolated: (id: string, expected: string, got: string) => void;
};
const sources: readonly MediaSourceKind[] = ['mic', 'camera', 'screen', 'screen-audio'];
const mediaKind = (source: MediaSourceKind) => source === 'mic' || source === 'screen-audio' ? 'audio' : 'video';
const MEDIA_CONTROL = '\u001esendie/media/v2:';
const SCREEN_FANOUT = 4;
type LocalSource = { track: MediaStreamTrack; stream: MediaStream };
type Slot = { keyId: number; tx: RTCRtpTransceiver; mid: string | null; accepted: boolean };
type Mapping = { source: MediaSourceKind; keyId: number; mid: string };
type EventArgs = { [K in keyof MultiPeerWebRTCEvents]: Parameters<MultiPeerWebRTCEvents[K]> };
class RoomEvents<E extends { [K in keyof E]: unknown[] }> {
  private listeners: { [K in keyof E]?: Set<(...args: E[K]) => void> } = {};
  on<K extends keyof E>(name: K, fn: (...args: E[K]) => void) {
    const listeners = this.listeners[name] ??= new Set();
    listeners.add(fn);
    return () => { listeners.delete(fn); };
  }
  protected emit<K extends keyof E>(name: K, ...args: E[K]) {
    const listeners = this.listeners[name];
    if (listeners) for (const fn of listeners) fn(...args);
  }
}
type Peer = {
  pc: RTCPeerConnection; secure?: SecurePeerChannel; pending: RTCIceCandidateInit[];
  initialLocal: 'first' | 'replacement' | 'applied'; localIce: RTCIceCandidate[];
  descriptions: Promise<void>; ignoreOffer: boolean; fingerprint?: string; pendingMediaOffer?: string;
  slots: Map<MediaSourceKind, Slot>; receivers: Map<string, RTCTrackEvent>;
  maps: Map<string, Mapping>; seen: Set<number>; wired: Set<string>;
};

function checkIce(value: unknown): value is RTCIceServer[] {
  return Array.isArray(value) && value.every(item => item && typeof item === 'object' &&
    (typeof item.urls === 'string' || (Array.isArray(item.urls) && item.urls.every((s: unknown) => typeof s === 'string'))));
}
export class MultiPeerWebRTCService extends RoomEvents<EventArgs> {
  private peers = new Map<string, Peer>();
  private iceServers: RTCIceServer[] = [];
  private localId = '';
  private room = '';
  private tracks = new Map<MediaSourceKind, LocalSource>();
  private generation = 0;
  private authority?: { credential: RoomCredential; invite: RoomInvite; creator: boolean; hostId: string | null; locked: boolean };
  private introductions = new Map<string, string>();
  private revoked = new Set<string>();
  private blockedIds = new Set<string>();
  private rotation: symbol | null = null;

  get roomGeneration() { return this.generation; }
  async initialize(room: string) {
    const generation = ++this.generation;
    this.room = room;
    const response = await fetch('/api/ice-servers', { cache: 'no-store' });
    if (!response.ok) throw new Error('Unable to load this deployment’s connection settings.');
    const config: unknown = await response.json();
    if (!checkIce(config)) throw new Error('Invalid ICE server configuration.');
    if (generation === this.generation) this.iceServers = config;
  }
  setLocalConnectionId(id: string) { this.localId = id; }
  setRoomAuthority(credential: RoomCredential, invite: RoomInvite, creator: boolean, hostId: string | null, locked: boolean) {
    if (!this.localId || (creator && (credential.pin !== invite.hostPin || hostId !== this.localId)) ||
        (!creator && hostId === this.localId)) throw new Error('The original host tab is required. Create a new room.');
    const previous = this.authority;
    if (previous) this.closeAllConnections();
    const keepHostLock = creator && previous?.creator && previous.credential === credential;
    this.authority = { credential, invite, creator, hostId, locked: keepHostLock ? previous.locked : locked };
    this.introductions.clear();
  }
  changeHost(id: string | null) {
    const a = this.authority;
    if (!a || id === a.hostId) return;
    this.introductions.clear();
    this.closeAllConnections();
    a.hostId = id;
  }
  setHostLock(locked: boolean) {
    if (this.authority?.creator) this.authority.locked = locked;
  }
  disconnectPeer(id: string) {
    this.blockedIds.add(id);
    const pin = this.peers.get(id)?.secure?.peerPin || this.introductions.get(id);
    if (pin) this.revoked.add(pin);
    this.closePeerConnection(id);
    if (this.rotation) this.publishRoster(true);
  }
  beginKick(id: string) {
    const a = this.authority;
    if (!a?.creator || a.hostId !== this.localId) throw new Error('Only the original host can revoke an invitation.');
    if (this.rotation) throw new Error('A removal is already pending.');
    const operation = this.rotation = Symbol('kick');
    this.disconnectPeer(id);
    // Only the reply to this host-initiated kick can reopen admission.
    return (admission: string) => {
      if (this.rotation !== operation || this.authority !== a || !isRoomToken(admission) || admission === a.invite.admission)
        throw new Error('Invite rotation was not confirmed for this room.');
      a.invite = { ...a.invite, admission, bearer: freshBearer() };
      this.rotation = null;
      this.emit('onInviteUpdated', a.invite);
      this.publishRoster();
    };
  }
  private publishRoster(revocation = false) {
    const a = this.authority;
    if (!a?.creator || (this.rotation && !revocation) || a.hostId !== this.localId) return;
    const members: Intro[] = [];
    for (const [id, p] of this.peers) if (p.secure?.ready) members.push([id, p.secure.peerPin]);
    for (const [id, p] of this.peers) if (p.secure?.ready)
      p.secure.sendRoster(a.invite, members.filter(([member]) => member !== id));
  }
  private acceptRoster(host: Peer, admission: string, bearer: string, entries: Intro[]) {
    const a = this.authority;
    if (!a || a.creator || !a.hostId || this.peers.get(a.hostId) !== host || !host.secure?.ready ||
        host.secure.peerPin !== a.invite.hostPin) throw new Error('Unauthenticated room roster.');
    const next = new Map(entries);
    const pins = new Set(entries.map(([, pin]) => pin));
    if (next.size !== entries.length || pins.size !== entries.length || pins.has(a.invite.hostPin) ||
        pins.has(a.credential.pin) || next.has(this.localId) || next.has(a.hostId)) throw new Error('Conflicting host introductions.');
    for (const [id, pin] of next) if (this.blockedIds.has(id) || this.revoked.has(pin)) next.delete(id);
    const previous = this.introductions;
    this.introductions = next;
    for (const [id, pin] of previous) if (next.get(id) !== pin) this.closePeerConnection(id);
    for (const [id, pin] of next) {
      this.peers.get(id)?.secure?.introduce(pin);
      if (this.localId < id) void this.connectToPeer(id).catch(e => {
        const p = this.peers.get(id);
        if (p) this.fail(id, p, e);
      });
    }
    if (a.invite.admission !== admission || a.invite.bearer !== bearer) {
      a.invite = { ...a.invite, admission, bearer };
      this.emit('onInviteUpdated', a.invite);
    }
  }
  getSafetyCode(id: string) { return this.peers.get(id)?.secure?.safetyCode; }
  private fail(id: string, peer: Peer, error: unknown) {
    if (this.peers.get(id) !== peer) return;
    this.closePeerConnection(id);
    this.emit('onError', id, error instanceof Error ? error : new Error(String(error)));
  }
  createPeerConnection(id: string): RTCPeerConnection {
    if (this.peers.has(id)) this.closePeerConnection(id);
    return this.newPeer(id).pc;
  }
  private newPeer(id: string, certificate?: RTCCertificate): Peer {
    // Chromium must reserve the encoded pipeline at connection creation. The
    // authenticated source mapping can arrive after the first SDP negotiation.
    const config: RTCConfiguration & { encodedInsertableStreams: boolean } = {
      iceServers: this.iceServers, bundlePolicy: 'max-bundle', encodedInsertableStreams: true,
      ...(certificate && { certificates: [certificate] }),
    };
    const pc = new RTCPeerConnection(config);
    const p: Peer = { pc, pending: [], initialLocal: certificate ? 'replacement' : 'first', localIce: [],
      descriptions: Promise.resolve(), ignoreOffer: false, slots: new Map(),
      receivers: new Map(), maps: new Map(), seen: new Set(), wired: new Set() };
    this.peers.set(id, p);
    const current = () => this.peers.get(id) === p;
    pc.onnegotiationneeded = () => this.queueDescription(id, p, async () => {
      if (pc.signalingState !== 'stable') return;
      // Separate native description generation from applying it: Chromium's
      // implicit path can try to apply a fingerprint before its DTLS identity exists.
      const offer = await pc.createOffer();
      if (!current()) return;
      if (!await this.applyLocal(id, p, offer, () => this.connectToPeer(id))) return;
      if (current() && pc.localDescription?.type === 'offer') {
        await signalingService.sendOfferTo(id, signalingSdp(pc.localDescription.sdp));
        if (current()) this.announce(p);
      }
    });
    pc.onicecandidate = ({ candidate }) => {
      if (!current() || !candidate) return;
      if (p.initialLocal === 'applied') this.sendIce(id, p, candidate);
      else if (p.localIce.length < 128) p.localIce.push(candidate);
      else this.fail(id, p, 'Too many pending local ICE candidates');
    };
    pc.oniceconnectionstatechange = () => {
      if (!current()) return;
      if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') this.emit('onPeerConnected', id);
      if (['failed', 'closed', 'disconnected'].includes(pc.iceConnectionState))
        this.fail(id, p, 'Peer transport interrupted. Rejoin to establish fresh keys.');
    };
    pc.ondatachannel = ({ channel }) => {
      if (!current()) { channel.close(); return; }
      this.setup(id, p, channel, false);
    };
    pc.ontrack = event => {
      if (!current()) return;
      const mid = event.transceiver.mid;
      if (!p.secure?.ready || !mid || p.receivers.size >= 16 || (p.receivers.has(mid) && p.receivers.get(mid)?.receiver !== event.receiver)) {
        this.fail(id, p, 'Unexpected or unconfirmed media receiver'); return;
      }
      if (p.wired.has(mid)) return;
      // Unmapped tracks must not be rendered/played even if the remote SDP groups them.
      event.track.enabled = false;
      p.receivers.set(mid, event);
      try { this.bindReceiver(p, mid); } catch (e) { this.fail(id, p, e); }
    };
    return p;
  }
  private sendIce(id: string, p: Peer, c: RTCIceCandidate) {
    void signalingService.sendIceCandidateTo(id, c.candidate, c.sdpMid, c.sdpMLineIndex).catch(e => this.fail(id, p, e));
  }
  private async applyLocal(id: string, p: Peer, description: RTCSessionDescriptionInit, restart: () => Promise<void>) {
    try {
      await p.pc.setLocalDescription(description);
    } catch (error) {
      if (this.peers.get(id) !== p) return false;
      // Chromium can generate a first SDP fingerprint before the native transport has
      // its identity. That PC is unusable; never replace a signaled or pinned identity.
      if (p.initialLocal !== 'first' || p.fingerprint || p.secure?.ready || !(error instanceof DOMException) ||
          error.name !== 'OperationError' || !/Fingerprint provided but no identity available\./i.test(error.message)) throw error;
      const algorithm: EcKeyGenParams = { name: 'ECDSA', namedCurve: 'P-256' };
      const cert = await RTCPeerConnection.generateCertificate(algorithm);
      if (this.peers.get(id) !== p) return false;
      const replacement = this.newPeer(id, cert);
      replacement.pending = p.pending.splice(0); // Remote ICE still belongs to the original, unchanged offer.
      this.closeTransport(p);                   // Never signal candidates from the abandoned local transport.
      try { await restart(); } catch (e) { this.fail(id, replacement, e); }
      return false;
    }
    if (this.peers.get(id) !== p) return false;
    p.initialLocal = 'applied';
    for (const c of p.localIce.splice(0)) this.sendIce(id, p, c);
    return true;
  }
  private setup(id: string, p: Peer, dc: RTCDataChannel, initiator: boolean) {
    if (p.secure || dc.label !== ROOM_CHANNEL || !dc.ordered || dc.maxPacketLifeTime !== null || dc.maxRetransmits !== null) {
      dc.close(); this.fail(id, p, 'Incompatible or duplicate room channel. Legacy connections are not supported.'); return;
    }
    try {
      const a = this.authority;
      if (!a || this.blockedIds.has(id) || (a.creator && a.hostId !== this.localId)) throw new Error('Room authority is unavailable.');
      const role = a.creator ? 'admitting-host' : a.hostId === id ? 'pinned-host' : 'introduced-peer';
      if (role === 'pinned-host' && this.revoked.has(a.invite.hostPin)) throw new Error('The host was disconnected locally. Rejoin to reconnect.');
      const trust: PeerTrust = {
        credential: a.credential, role, invite: () => a.invite,
        expectedPin: role === 'pinned-host' ? a.invite.hostPin : this.introductions.get(id),
        admit: (pin, bearer) => a.creator && this.authority === a && this.peers.get(id) === p &&
          !a.locked && !this.rotation && !this.blockedIds.has(id) && !this.revoked.has(pin) &&
          matchesBearer(a.invite.bearer, bearer) && ![...this.peers.values()].some(other => other !== p && other.secure?.ready && other.secure.peerPin === pin),
        applyRoster: (admission, bearer, members) => this.acceptRoster(p, admission, bearer, members),
      };
      p.secure = new SecurePeerChannel(dc, p.pc, this.room, this.localId, id, initiator, trust, {
        pinned: fp => { p.fingerprint = fp; },
        ready: () => {
          if (this.peers.get(id) !== p) return;
          if (p.pendingMediaOffer !== undefined) void this.handleOffer(id, p.pendingMediaOffer);
          if (a.creator) this.publishRoster();
          for (const [source, local] of this.tracks) this.addSlot(p, source, local);
          void signalingService.reportConnectionEstablished(id).catch(e => this.fail(id, p, e));
          this.emit('onDataChannelOpen', id);
        },
        authenticatedFrame: (source, keyId) => {
          const mapping = [...p.maps.values()].find(m => m.source === source && m.keyId === keyId);
          const track = mapping && p.receivers.get(mapping.mid)?.track;
          if (!mapping || !track || !p.wired.has(mapping.mid)) throw new Error('Media not bound to the confirmed receiver');
          // Expose only this authenticated track, never siblings from SDP stream grouping.
          this.emit('onTrack', id, new MediaStream([track]), mediaKind(source), source);
        },
        message: (kind, data) => {
          if (kind === 'chat') {
            if (typeof data !== 'string') throw new Error('Invalid chat record');
            this.emit('onChatMessage', id, data);
          } else if (typeof data === 'string' && data.startsWith(MEDIA_CONTROL)) {
            this.mediaControl(p, data.slice(MEDIA_CONTROL.length));
          } else this.emit('onDataChannelMessage', id, data);
        },
        failed: reason => this.fail(id, p, reason),
      });
    } catch (e) { this.fail(id, p, e); }
  }
  private getPeer(id: string) {
    if (!this.peers.has(id)) this.createPeerConnection(id);
    return this.peers.get(id)!;
  }
  async connectToPeer(id: string) {
    const p = this.getPeer(id);
    if (p.secure) return;
    this.setup(id, p, p.pc.createDataChannel(ROOM_CHANNEL, { ordered: true }), true);
  }
  private checkFingerprint(id: string, p: Peer, sdp: string) {
    if (!p.fingerprint) return true;
    const now = dtlsFingerprint(sdp);
    if (now === p.fingerprint) return true;
    this.emit('onFingerprintInvariantViolated', id, p.fingerprint, now ?? 'missing or inconsistent');
    this.fail(id, p, 'The peer’s transport identity changed. Verification has been cleared.');
    return false;
  }
  // Keep both steps of answering an offer together. A local negotiationneeded
  // callback between setRemoteDescription and setLocalDescription can otherwise
  // consume the pending remote offer and send the answer as a new offer.
  private queueDescription(id: string, peer: Peer, operation: () => Promise<void>) {
    peer.descriptions = peer.descriptions.then(async () => {
      if (this.peers.get(id) === peer) await operation();
    }).catch(error => this.fail(id, peer, error));
    return peer.descriptions;
  }

  async handleOffer(id: string, sdp: string) {
    const p = this.getPeer(id), pc = p.pc;
    if (!p.secure?.ready && /^m=(?:audio|video) /m.test(sdp)) {
      // On an existing pinned data connection, signaling can beat the encrypted
      // admission reply. Hold one renegotiation; do not create a receiver yet.
      if (!p.secure || !p.fingerprint || p.pendingMediaOffer !== undefined || sdp.length > 32 * 1024) {
        this.fail(id, p, 'Unexpected media offer before room admission'); return;
      }
      if (this.checkFingerprint(id, p, sdp)) p.pendingMediaOffer = sdp;
      return;
    }
    await this.queueDescription(id, p, async () => {
      p.ignoreOffer = this.localId >= id && pc.signalingState !== 'stable';
      if (p.ignoreOffer) {
        if (p.pendingMediaOffer !== undefined) { p.pendingMediaOffer = undefined; p.pending.length = 0; }
        return;
      }
      if (!this.checkFingerprint(id, p, sdp)) return;
      await pc.setRemoteDescription({ type: 'offer', sdp });
      if (this.peers.get(id) !== p) return;
      p.pendingMediaOffer = undefined;
      const answer = await pc.createAnswer();
      if (this.peers.get(id) !== p) return;
      if (!await this.applyLocal(id, p, answer, () => this.handleOffer(id, sdp))) return;
      for (const c of p.pending.splice(0)) await pc.addIceCandidate(c);
      if (this.peers.get(id) === p && pc.localDescription?.type === 'answer') {
        await signalingService.sendAnswerTo(id, signalingSdp(pc.localDescription.sdp));
        if (this.peers.get(id) === p) this.announce(p);
      }
    });
  }
  async handleAnswer(id: string, sdp: string) {
    const p = this.peers.get(id);
    if (!p) return;
    await this.queueDescription(id, p, async () => {
      if (!this.checkFingerprint(id, p, sdp)) return;
      await p.pc.setRemoteDescription({ type: 'answer', sdp });
      if (this.peers.get(id) !== p) return;
      for (const c of p.pending.splice(0)) await p.pc.addIceCandidate(c);
      this.announce(p);
    });
  }
  async handleIceCandidate(id: string, candidate: string, sdpMid: string | null, sdpMLineIndex: number | null) {
    const p = this.getPeer(id), c = { candidate, sdpMid, sdpMLineIndex };
    if (p.ignoreOffer) return;
    if (p.initialLocal !== 'applied' || !p.pc.remoteDescription || p.pendingMediaOffer !== undefined) {
      if (p.pending.length >= 128) { this.fail(id, p, 'Too many pending ICE candidates'); return; }
      p.pending.push(c); return;
    }
    try { await p.pc.addIceCandidate(c); } catch (e) { if (!p.ignoreOffer) this.fail(id, p, e); }
  }
  getRemoteFingerprint(id: string) { return dtlsFingerprint(this.peers.get(id)?.pc.remoteDescription?.sdp); }
  pinRemoteFingerprint(id: string, fp: string) {
    const p = this.peers.get(id);
    if (p) p.fingerprint = fp;
  }

  // Negotiate an empty sender first. A source track is attached ONLY after the
  // receiver acknowledges its authenticated mapping and has installed SFrame.
  private addSlot(p: Peer, source: MediaSourceKind, local: LocalSource) {
    const secure = p.secure;
    if (!secure?.ready) return;
    const previous = p.slots.get(source);
    if (previous) return this.installTrack(p, source);
    if ((source === 'screen' || source === 'screen-audio') &&
        [...this.peers.values()].filter(other => other !== p && other.slots.has(source) && other.secure?.ready).length >= SCREEN_FANOUT) return;
    const kind = mediaKind(source);
    const tx = p.pc.addTransceiver(kind, { direction: 'sendonly', streams: [local.stream] });
    const codec = kind === 'audio' ? 'audio/opus' : 'video/vp8';
    const codecs = RTCRtpSender.getCapabilities(kind)?.codecs.filter(c => c.mimeType.toLowerCase() === codec);
    if (!codecs?.length) throw new Error(`Protected ${source} requires ${codec}.`);
    tx.setCodecPreferences(codecs);
    const keyId = p.slots.size * 2 + (secure.initiator ? 1 : 2);
    secure.attach(tx.sender, { direction: 'send', source, keyId });
    p.slots.set(source, { tx, keyId, mid: null, accepted: false });
  }
  private announce(p: Peer) {
    if (!p.secure?.ready || p.pc.signalingState !== 'stable') return;
    for (const [source, slot] of p.slots) {
      const mid = slot.tx.mid;
      if (!mid || slot.mid === mid) continue;
      if (slot.mid !== null) throw new Error('Media identifier changed after binding');
      slot.mid = mid;
      if (!p.secure.send('data', MEDIA_CONTROL + JSON.stringify(['map', mid, source, slot.keyId])))
        throw new Error('Could not send protected media mapping');
    }
  }
  private mediaControl(p: Peer, text: string) {
    if (text.length > 256 || !p.secure?.ready) throw new Error('Invalid media mapping');
    const m: unknown = JSON.parse(text);
    if (!Array.isArray(m) || m.length !== 4) throw new Error('Invalid media mapping');
    const [op, mid, source, keyId] = m;
    if (typeof mid !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(mid) || !sources.includes(source) ||
        !Number.isSafeInteger(keyId) || keyId < 1 || keyId > 32767) throw new Error('Invalid media source or key');
    if (op === 'map') {
      if (keyId % 2 === Number(p.secure.initiator) || p.seen.has(keyId) || p.maps.has(mid) ||
          [...p.maps.values()].some(map => map.source === source)) throw new Error('Media key mapping reused');
      p.seen.add(keyId); p.maps.set(mid, { mid, source, keyId }); this.bindReceiver(p, mid);
    } else if (op === 'ack') {
      const slot = p.slots.get(source);
      if (!slot || slot.accepted || slot.mid !== mid || slot.keyId !== keyId) throw new Error('Invalid media acknowledgement');
      slot.accepted = true;
      this.installTrack(p, source);
    } else throw new Error('Unknown protected media operation');
  }
  private bindReceiver(p: Peer, mid: string) {
    const map = p.maps.get(mid), event = p.receivers.get(mid);
    if (!map || !event || p.wired.has(mid) || !p.secure?.ready) return;
    if (event.track.kind !== mediaKind(map.source)) throw new Error('Protected media kind mismatch');
    p.secure.attach(event.receiver, { direction: 'receive', source: map.source, keyId: map.keyId });
    event.track.enabled = true;
    p.wired.add(mid);
    if (!p.secure.send('data', MEDIA_CONTROL + JSON.stringify(['ack', mid, map.source, map.keyId])))
      throw new Error('Failed to acknowledge protected media receiver');
  }
  private installTrack(p: Peer, source: MediaSourceKind) {
    const slot = p.slots.get(source);
    if (!slot?.accepted || !p.secure?.ready) return;
    const local = this.tracks.get(source);
    void slot.tx.sender.replaceTrack(local?.track ?? null).catch(e => {
      for (const [id, peer] of this.peers) if (p === peer) this.fail(id, p, e);
    });
  }
  addLocalTrack(track: MediaStreamTrack, stream: MediaStream, source: MediaSourceKind) {
    if (track.kind !== mediaKind(source) || this.tracks.has(source)) throw new Error(`Unexpected or duplicate ${source} track`);
    const local = { track, stream }; this.tracks.set(source, local);
    for (const [id, p] of this.peers) { try { this.addSlot(p, source, local); } catch (e) { this.fail(id, p, e); } }
  }
  removeLocalTrack(track: MediaStreamTrack) {
    for (const [source, local] of this.tracks) {
      if (track !== local.track) continue;
      this.tracks.delete(source);
      for (const p of this.peers.values()) this.installTrack(p, source);
      break;
    }
    track.stop();
  }
  async replaceCamera(old: MediaStreamTrack, replacement: MediaStreamTrack) {
    const local = this.tracks.get('camera');
    if (!local || local.track !== old || replacement.kind !== 'video') throw new Error('Camera source is no longer active');
    this.tracks.set('camera', { track: replacement, stream: local.stream });
    await Promise.all([...this.peers].map(async ([id, p]) => {
      const slot = p.slots.get('camera');
      if (slot?.accepted) {
        try { await slot.tx.sender.replaceTrack(replacement); } catch (e) { this.fail(id, p, e); }
      }
    }));
  }
  sendTo(id: string, data: Payload) { return this.peers.get(id)?.secure?.send('data', data) ?? false; }
  sendChatTo(id: string, data: string) { return this.peers.get(id)?.secure?.send('chat', data) ?? false; }
  private fanout(send: (id: string) => boolean) {
    const success: string[] = [], failed: string[] = [];
    for (const id of this.getOpenChannels()) (send(id) ? success : failed).push(id);
    return { success, failed };
  }
  broadcast(data: Payload) { return this.fanout(id => this.sendTo(id, data)); }
  broadcastChat(data: string) { return this.fanout(id => this.sendChatTo(id, data)); }
  getOpenChannels() { return [...this.peers.keys()].filter(id => this.isDataChannelOpen(id)); }
  isDataChannelOpen(id: string) { return this.peers.get(id)?.secure?.ready === true; }
  isPeerConnected(id: string) { return ['connected', 'completed'].includes(this.peers.get(id)?.pc.iceConnectionState ?? ''); }
  get connectedPeerCount() { return [...this.peers.keys()].filter(id => this.isPeerConnected(id)).length; }
  get hasOpenDataChannels() { return this.getOpenChannels().length > 0; }
  async getCurrentRoundTripTime(id: string): Promise<number | null> {
    const pc = this.peers.get(id)?.pc;
    if (!pc) return null;
    const stats = await pc.getStats();
    let rtt: number | null = null;
    stats.forEach(s => { if (s.type === 'candidate-pair' && typeof s.currentRoundTripTime === 'number' && (rtt === null || s.nominated)) rtt = s.currentRoundTripTime; });
    return rtt;
  }
  getBufferedAmount(id: string) { return this.peers.get(id)?.secure?.bufferedAmount ?? 0; }
  onBufferedAmountLow(id: string, cb: () => void) { this.peers.get(id)?.secure?.whenWritable(cb); }
  private closeTransport(p: Peer) {
    p.pendingMediaOffer = undefined;
    p.pending.length = p.localIce.length = 0;
    p.secure?.close();
    p.pc.ontrack = p.pc.onicecandidate = p.pc.ondatachannel = p.pc.oniceconnectionstatechange = p.pc.onnegotiationneeded = null;
    p.pc.close();
  }
  closePeerConnection(id: string) {
    const p = this.peers.get(id);
    if (!p) return;
    this.peers.delete(id);
    if (!this.hasOpenDataChannels) {
      ++this.generation;
      for (const { track } of this.tracks.values()) track.stop();
      this.tracks.clear();
    }
    const wasReady = p.secure?.ready;
    this.closeTransport(p);
    if (wasReady) void signalingService.reportConnectionClosed(id).catch(e => console.warn('Could not report peer closure:', e));
    this.emit('onDataChannelClose', id);
    this.emit('onPeerDisconnected', id);
    const a = this.authority;
    if (a?.creator) this.publishRoster();
    else if (id === a?.hostId) {
      this.introductions.clear();
      this.closeAllConnections();
    }
  }
  closeAllConnections() { for (const id of [...this.peers.keys()]) this.closePeerConnection(id); }
  interruptRoom() {
    ++this.generation;
    this.closeAllConnections();
  }
  resetRoom() {
    ++this.generation;
    this.authority = undefined; this.introductions.clear(); this.revoked.clear(); this.blockedIds.clear(); this.rotation = null;
    this.closeAllConnections();
    for (const { track } of this.tracks.values()) track.stop();
    this.tracks.clear(); this.localId = ''; this.room = '';
  }
}
export const multiPeerWebRTCService = new MultiPeerWebRTCService();
