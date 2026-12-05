import { multiPeerWebRTCService } from './MultiPeerWebRTCService';
import { signalingService } from './SignalingService';
import { cryptoService } from './CryptoService';
import {
  classifyTimelineChange,
  expectedMediaTime,
  type TimelinePoint,
} from './watchPartySync';
import type { DataChannelMessage } from '../types';
import { roomAllowsFileSender, useAppStore } from '../stores/appStore';
import { sanitizeFilename } from '../utils/formatters';
import {
  WATCH_PARTY_FORWARD_CHUNK_SIZE,
  WATCH_PARTY_MAX_MEMORY_BYTES,
  expectedWatchPartyChunkBytes,
  validateWatchPartyFileChunk,
  validateWatchPartyFileStart,
} from './watchPartyTransferPolicy';

/**
 * Synced media playback ("watch party") service.
 *
 *   - Local mode assumes participants selected the same movie.
 *     Forward mode offers the host's file over each protected link.
 *   - One peer is the "host" with authoritative timeline. Host sends
 *     wp-timeline messages over the existing data channel; followers
 *     run a drift loop on every rendered frame to converge.
 *   - Clock offset is estimated by piggybacking the host's
 *     AudioContext.currentTime on each timeline message and combining
 *     with RTCStatsReport.currentRoundTripTime; no separate ping
 *     protocol.
 *   - Lookahead reservation for play / seek transitions (anchorMono is
 *     set 500 ms in the future) so all peers begin playback at the
 *     same wall-clock instant rather than catching up.
 */

// How often the host re-broadcasts its timeline state during playback.
// 2 s is enough for follower drift to be corrected continuously without
// flooding the data channel; on every state transition (play/pause/seek/
// rate change) we send immediately regardless.
// 1 s heartbeat. Drift can accumulate up to one heartbeat before
// the next correction; 1 s is the largest interval that keeps the
// receiver feeling 'in sync' subjectively. Smaller intervals burn
// data-channel bandwidth without proportional benefit.
const TIMELINE_HEARTBEAT_MS = 1000;

// Lookahead in seconds for state transitions. The host schedules play
// or seek at hostMono + this offset so the follower's drift loop has
// time to converge before the moment of transition. 500 ms exceeds
// realistic public-internet RTTs while staying short enough that users
// don't notice the pre-roll.
const TRANSITION_LOOKAHEAD_S = 0.5;

// Drift correction thresholds (seconds).
//   < SOFT_DRIFT_S        : do nothing (within human perception slack)
//   SOFT_DRIFT_S..HARD_S  : nudge playbackRate by +/- 5 percent
//   >= HARD_DRIFT_S       : hard seek (jolts the user, but converges)
// Plex / Jellyfin / Syncplay use 50 ms / 1 s; we use 100 ms / 1 s so
// brief voice-traffic blips don't trigger spurious nudges.
const SOFT_DRIFT_S = 0.5;
// 0.5 s used to be 1.0 s. With the smoother corrected drift loop
// (no compounding rate nudge, seek cooldown, no correction during
// buffering) hard seeks no longer thrash, so we can use them more
// aggressively and keep receivers within half a second of host.
const HARD_DRIFT_S = 1.5;
// Maximum rate deviation from host_rate. We scale linearly with
// drift magnitude so a 100 ms drift gives ~1% nudge while a 400 ms
// drift gives the full 5%. Constant 5% on every drift size means
// small drifts feel laggy to recover; proportional feels natural.
const RATE_NUDGE_MAX = 0.05;

// Rolling-median window for clock offset samples. Larger windows reject
// outliers better but lag behind real clock changes; 9 is a good
// balance for 2 s heartbeats (about 18 s of history).
const OFFSET_WINDOW = 9;

// Stale-timeline timeout. If we haven't seen a heartbeat in this long
// while expecting one (host disconnected, partition), pause locally
// and surface a "host disconnected" status. 3x the heartbeat plus a
// fudge factor for jittery links.
const STALE_TIMELINE_MS = TIMELINE_HEARTBEAT_MS * 3 + 1000;

export type WatchPartyRole = 'host' | 'follower' | 'idle';
// 'local' = each peer plays their own local copy.
// 'forward' = host sends the file bytes to peers via the data channel;
// peers play from the resulting in-memory Blob URL with the timeline
// algorithm.
export type WatchPartyMode = 'local' | 'forward';

// --- Forward-mode tuning ---

// Pause sending when local SCTP buffered amount exceeds this many
// bytes; resume after the channel drains. We poll instead of using
// the bufferedamountlow event because the file-transfer service
// also subscribes to that event.
const FORWARD_HIGH_WATERMARK = 128 * 1024;

export interface WatchPartyState {
  // Stable id assigned at session start by the host. Followers ignore
  // messages with a different sessionId (e.g. a previous, abandoned
  // session whose stragglers are still in the air).
  sessionId: string | null;
  role: WatchPartyRole;
  // Transport mode. 'local' = each peer plays from a local file and
  // we sync timestamps.
  mode: WatchPartyMode;
  hostPeerId: string | null;
  // Display-only metadata advertised by the host.
  mediaName: string | null;
  mediaDuration: number;
  // The user's locally-loaded file. In 'forward' mode receivers
  // synthesize this from received chunks once the file finishes
  // arriving.
  localFile: File | null;
  // Per-peer file-forward progress (0..1). Host: progress to each
  // follower. Follower: their own receive progress (single value
  // keyed by hostPeerId in the same map).
  forwardProgress: Map<string, number>;
  // Peers that declined or could not prepare storage. Hosts treat these
  // peers as not participating rather than blocking playback forever.
  forwardDeclined: Set<string>;
  // Null selects the UI's object URL for the local or received file.
  playbackUrl: string | null;
  // Last-seen heartbeat info (followers only).
  lastTimelineAt: number;
  // Most recent error message surfaced for the UI; cleared on next
  // successful action.
  error: string | null;
}

export interface WatchPartyPeerInfo {
  peerId: string;
  state: 'idle' | 'ready' | 'buffering';
  // Optional last-known mediaTime, used for seekbar dots.
  mediaTime?: number;
  // Estimated drift relative to the host's authoritative timeline,
  // computed locally by aggregating stats. Set only on followers'
  // self-report; UI displays as a colored dot.
  drift?: number;
}

export type WatchPartyEvents = {
  onStateChange: (state: Readonly<WatchPartyState>) => void;
  onPeersChange: (peers: ReadonlyMap<string, WatchPartyPeerInfo>) => void;
  onError: (err: Error) => void;
  // Fired on the host when a follower's file transfer completes
  // (forwardProgress reaches 1). UI listens to offer the host a
  // 'rewind for everyone' toast for late joiners. peerId identifies
  // the follower that just finished.
  onPeerCompletedForward: (peerId: string) => void;
};

type AcceptIncomingWatchPartyMedia = (
  peerId: string,
  fileName: string,
  fileSize: number,
  fileType: string,
) => Promise<boolean>;

class WatchPartyService {
  private state: WatchPartyState = {
    sessionId: null,
    role: 'idle',
    mode: 'local',
    hostPeerId: null,
    mediaName: null,
    mediaDuration: 0,
    localFile: null,
    forwardProgress: new Map(),
    forwardDeclined: new Set(),
    playbackUrl: null,
    lastTimelineAt: 0,
    error: null,
  };
  // Per-peer status, including ourselves. Receivers update from
  // wp-peer-state messages; the host publishes its own state on every
  // change so the follower UI can see the room ready-state.
  private peers: Map<string, WatchPartyPeerInfo> = new Map();
  private events: Partial<WatchPartyEvents> = {};
  private acceptIncomingMedia: AcceptIncomingWatchPartyMedia = async () => false;
  // Rolling clock-offset samples per peer. Followers maintain one
  // entry per host (almost always a single host); hosts are
  // bystanders here.
  private offsetSamplesByPeer: Map<string, number[]> = new Map();
  // Last-applied host clock offset (seconds). Add to local
  // AudioContext.currentTime to get host time.
  private hostClockOffset = 0;

  // Lazily-instantiated AudioContext for the monotonic clock. iOS
  // Safari requires a user gesture before any AudioContext is
  // 'running', but it'll happily report currentTime in 'suspended'
  // state too, so we don't actually need to start it. Reuse a single
  // instance to avoid leaking.
  private audioCtx: AudioContext | null = null;

  // Reference to the bound video element. Set by the UI via
  // attachVideoElement when it mounts the player. Used by both host
  // (to read local state and broadcast) and followers (to drive drift
  // correction).
  private videoEl: HTMLVideoElement | null = null;
  // Cancel handle for the bound rVFC / rAF loop.
  private driftLoopCancel: (() => void) | null = null;
  // Heartbeat timer, host only.
  private heartbeatTimer: number | null = null;
  // Watchdog for stale timeline messages, follower only.
  private staleTimelineTimer: number | null = null;
  // Monotonic seq counter used by the host. Followers ignore older
  // seqs; on partition recovery, highest seq wins with peerId as
  // tiebreak.
  private nextSeq = 0;
  // Last received timeline (followers): the source of truth for the
  // drift loop. Hosts ignore this; their authoritative state lives on
  // the video element.
  private lastTimeline: Extract<DataChannelMessage, { type: 'wp-timeline' }> | null = null;
  // Local-mono timestamp at which we last detected a host-initiated
  // state change (play/pause/seek/rate). The drift loop checks this
  // and clears its post-seek cooldown when a host action arrives,
  // so explicit user actions are never swallowed by the cooldown.
  private driftSeekCooldownClearedAt = 0;
  // Queued seek to apply once the host's <video> has loaded
  // metadata. Used for the resume-position flow where the UI knows the
  // resume point before the element exists. Cleared on apply.
  private pendingHostSeek: number | null = null;

  // -------- Forward-mode state --------

  // Host: the file we are forwarding, kept until the session ends so
  // late joiners can request a re-send.
  private forwardSourceFile: File | null = null;
  // Host: per-peer chunks-acked counter.
  private forwardAckedByPeer: Map<string, number> = new Map();
  // Host: per-peer fan-out cancellers (so leave() can stop them).
  private forwardCancelByPeer: Map<string, () => void> = new Map();
  // Host: pending receiver decisions. Media chunks are never sent before
  // the receiver explicitly accepts and prepares a storage target.
  private forwardDecisionByPeer: Map<
    string,
    { sessionId: string; resolve: (accepted: boolean) => void; timeout: number }
  > = new Map();

  // Follower receive state. OPFS is preferred so large media never has to
  // live in JS memory. The Map is a bounded fallback for browsers where OPFS
  // is unavailable or blocked.
  private receiveBuffers: Map<number, Uint8Array> = new Map();
  private receiveOfferPeerId: string | null = null;
  private receiveGeneration = 0;
  private receiveOfferSessionId: string | null = null;
  private receiveFromPeerId: string | null = null;
  private receiveTotalChunks = 0;
  private receiveExpectedBytes = 0;
  private receiveBytesWritten = 0;
  private receiveNextChunk = 0;
  private receiveMimeType = 'video/mp4';
  private receiveFileName = '';
  private receiveOpfsHandle: FileSystemFileHandle | null = null;
  private receiveOpfsWritable: FileSystemWritableFileStream | null = null;
  private receiveOpfsName: string | null = null;
  private receiveWriteQueue: Promise<void> = Promise.resolve();
  // Follower: Blob URL for the assembled file. Revoked on leave.
  private receivedBlobUrl: string | null = null;
  private receivedOpfsName: string | null = null;
  // Follower: progress reported back to host every PROGRESS_ACK_EVERY chunks.
  private static readonly PROGRESS_ACK_EVERY = 32;

  constructor() {
    multiPeerWebRTCService.on('onDataChannelMessage', (peerId, data) => {
      if (typeof data !== 'string') return;
      let msg: DataChannelMessage;
      try {
        msg = JSON.parse(data) as DataChannelMessage;
      } catch {
        return;
      }
      this.handleMessage(peerId, msg);
    });
    multiPeerWebRTCService.on('onPeerDisconnected', (peerId) => {
      this.peers.delete(peerId);
      this.offsetSamplesByPeer.delete(peerId);
      this.state.forwardProgress.delete(peerId);
      this.state.forwardDeclined.delete(peerId);
      this.resolveForwardDecision(peerId, false);
      this.forwardCancelByPeer.get(peerId)?.();
      this.forwardCancelByPeer.delete(peerId);
      if (this.receiveOfferPeerId === peerId) this.resetIncomingForwardFields();
      // If the host disconnected, stop the session locally and let
      // the user know. We don't auto-promote in v1; the user explicitly
      // takes over via the host-request flow.
      if (this.state.role === 'follower' && this.state.hostPeerId === peerId) {
        this.surfaceError('Host disconnected from watch party.');
        this.leave();
      }
      this.emitPeers();
    });
    // Re-announce our state when a new peer's data channel opens, so
    // a late joiner sees us in the right state without waiting for the
    // next heartbeat.
    multiPeerWebRTCService.on('onDataChannelOpen', (peerId) => {
      this.enforceSendingPolicy();
      if (this.state.role === 'host' && this.state.sessionId) {
        this.sendTimeline(peerId);
        // Forward-mode late-joiner: start a fresh forward to this peer.
        if (this.state.mode === 'forward' && this.forwardSourceFile) {
          void this.startForwardTo(peerId);
        }
      } else if (this.state.role !== 'idle' && this.state.sessionId) {
        this.broadcastPeerState();
      }
    });
  }

  on<K extends keyof WatchPartyEvents>(event: K, handler: WatchPartyEvents[K]): void {
    this.events[event] = handler;
  }
  off<K extends keyof WatchPartyEvents>(event: K): void {
    delete this.events[event];
  }

  setAcceptIncomingMedia(handler: AcceptIncomingWatchPartyMedia): void {
    this.acceptIncomingMedia = handler;
  }

  resetAcceptIncomingMedia(): void {
    this.acceptIncomingMedia = async () => false;
  }

  enforceSendingPolicy(): void {
    const sender = this.state.role === 'host' ? this.getMyPeerId() : this.state.hostPeerId ?? this.receiveOfferPeerId;
    if (sender && !roomAllowsFileSender(sender)) {
      this.leave();
      this.surfaceError('Watch party ended: only the room host may send files now.');
    }
  }

  getState(): Readonly<WatchPartyState> { return this.state; }
  getPeers(): ReadonlyMap<string, WatchPartyPeerInfo> { return this.peers; }
  /** Most recently observed clock offset (host time minus local time), seconds. */
  getHostClockOffset(): number { return this.hostClockOffset; }

  /**
   * Local AudioContext.currentTime in SECONDS. Two reasons we use this
   * over performance.now():
   *   - Not throttled in backgrounded tabs (browsers clamp
   *     performance.now()-driven setTimeout to 1 Hz when hidden).
   *   - Same clock that drives audio output, which is what we are
   *     ultimately syncing. Audio drift makes lip-sync break first.
   */
  private localMono(): number {
    if (!this.audioCtx) {
      try {
        this.audioCtx = new (window.AudioContext || (window as unknown as {
          webkitAudioContext: typeof AudioContext;
        }).webkitAudioContext)();
      } catch {
        // Fallback: performance.now() in seconds. Worse but viable.
        return performance.now() / 1000;
      }
    }
    return this.audioCtx.currentTime;
  }

  // -------- Host: start / control --------

  /**
   * Become the host: pick a local file (the caller already obtained it
   * via a file picker / drop) and start a new session. Broadcasts an
   * initial paused timeline at currentTime=0. Followers will see
   * 'host loaded movie X' and load their own file.
   *
   * @param mode  'local' (default) = each peer plays from a local copy
   *              of the file; we sync timestamps. 'stream' = host
   *              streams rendered A/V via WebRTC tracks; followers
   *              receive without needing a local copy.
   */
  async startAsHost(file: File, mode: WatchPartyMode = 'local'): Promise<void> {
    if (this.state.role !== 'idle') {
      throw new Error('Already in a watch party. Leave first.');
    }
    const openPeers = multiPeerWebRTCService.getOpenChannels();
    if (!openPeers.length) {
      throw new Error('Wait for every connected peer to finish channel verification.');
    }
    const myPeerId = this.getMyPeerId();
    if (!roomAllowsFileSender(myPeerId)) {
      throw new Error('Only the room host may start a watch party in host-only mode.');
    }
    const sessionId = cryptoService.generateFileId();
    this.state = {
      sessionId,
      role: 'host',
      mode,
      hostPeerId: myPeerId,
      mediaName: file.name,
      mediaDuration: 0, // populated when the video metadata loads
      localFile: file,
      forwardProgress: new Map(),
      forwardDeclined: new Set(),
      playbackUrl: null,
      lastTimelineAt: this.localMono(),
      error: null,
    };
    // Host starts in 'ready' (we have a file) but mediaTime=0 / paused.
    // mediaDuration is filled in by the UI via setMediaDuration once
    // the video element has loaded metadata.
    this.peers.set(myPeerId, { peerId: myPeerId, state: 'ready', mediaTime: 0 });
    this.nextSeq = 0;
    this.emitState();
    this.emitPeers();
    if (mode === 'local') {
      // Send initial timeline so followers know what's happening.
      this.broadcastTimeline();
      this.startHeartbeat();
    } else if (mode === 'forward') {
      // Kick off a file forward to every currently-connected peer.
      // The timeline heartbeat ALSO starts so followers can sync once
      // they have the file. Late joiners are picked up in
      // onDataChannelOpen.
      this.forwardSourceFile = file;
      this.startHeartbeat();
      for (const peerId of multiPeerWebRTCService.getOpenChannels()) {
        if (peerId === myPeerId) continue;
        void this.startForwardTo(peerId);
      }
    }
  }

  /**
   * Set the host's media duration once the <video> element knows it.
   * Causes a heartbeat so followers learn the duration.
   */
  setMediaDuration(seconds: number): void {
    if (this.state.role !== 'host') return;
    if (this.state.mediaDuration === seconds) return;
    this.state = { ...this.state, mediaDuration: seconds };
    this.emitState();
    this.broadcastTimeline();
  }

  /**
   * Host: kick off play. Uses lookahead reservation: schedule the play
   * moment slightly in the future so all peers hit it at the same wall
   * clock rather than catching up over the first second of playback.
   */
  hostPlay(): void {
    if (this.state.role !== 'host' || !this.videoEl) return;
    // Use the lookahead so receivers see anchorMono > hostMono and
    // their drift loop holds them paused at anchorTime until the
    // moment of transition.
    this.broadcastTimeline({
      playing: true,
      anchorTimeOverride: this.videoEl.currentTime,
      lookahead: TRANSITION_LOOKAHEAD_S,
    });
    // Schedule the local play to fire at exactly the lookahead
    // moment too, keeping the host aligned with the followers.
    setTimeout(() => {
      void this.videoEl?.play().catch(() => {
        // autoplay policy may reject if no user gesture in chain;
        // surface so UI can render a click-to-play overlay.
        this.surfaceError('Browser blocked auto-play; click the video to start.');
      });
    }, TRANSITION_LOOKAHEAD_S * 1000);
  }

  hostPause(): void {
    if (this.state.role !== 'host' || !this.videoEl) return;
    this.videoEl.pause();
    this.broadcastTimeline({
      playing: false,
      anchorTimeOverride: this.videoEl.currentTime,
    });
  }

  hostSeek(seconds: number): void {
    if (this.state.role !== 'host' || !this.videoEl) return;
    this.videoEl.currentTime = Math.max(0, Math.min(seconds, this.videoEl.duration || seconds));
    // Re-broadcast immediately so followers seek too. If we were
    // playing, lookahead reservation gives us frame-accurate alignment
    // on the new position.
    const wasPlaying = !this.videoEl.paused;
    this.broadcastTimeline({
      playing: wasPlaying,
      anchorTimeOverride: this.videoEl.currentTime,
      lookahead: wasPlaying ? TRANSITION_LOOKAHEAD_S : 0,
    });
  }

  hostSetPlaybackRate(rate: number): void {
    if (this.state.role !== 'host' || !this.videoEl) return;
    this.videoEl.playbackRate = rate;
    this.broadcastTimeline({
      playing: !this.videoEl.paused,
      anchorTimeOverride: this.videoEl.currentTime,
      playbackRate: rate,
    });
  }

  /**
   * Queue a seek to apply once the host's video has loaded metadata.
   * Used by the resume flow: the UI knows the resume point before
   * the <video> element is bound. Calling this before
   * attachVideoElement has no effect until metadata loads; calling
   * after metadata has already loaded applies immediately if there
   * is a video element.
   */
  setPendingHostSeek(seconds: number): void {
    if (this.state.role !== 'host') return;
    if (this.videoEl && this.videoEl.readyState >= 1 && this.videoEl.duration > 0) {
      // Metadata already loaded; apply now.
      this.hostSeek(seconds);
      return;
    }
    this.pendingHostSeek = seconds;
  }

  /**
   * Anyone: leave the watch party. Host triggers wp-end so followers
   * tear down too; followers just stop listening.
   */
  leave(): void {
    // Save resume point before tearing down (host only). Best-effort;
    // fire-and-forget the async save. The user might pick the same
    // file again later and we want 'Resume at MM:SS?' to work.
    if (
      this.state.role === 'host'
      && this.state.localFile
      && this.videoEl
      && this.videoEl.currentTime > 0
    ) {
      void saveResumePoint(
        this.state.localFile,
        this.videoEl.currentTime,
        this.videoEl.duration || 0,
      );
    }
    if (this.state.sessionId && this.state.role === 'host') {
      multiPeerWebRTCService.broadcast(JSON.stringify({
        type: 'wp-end',
        sessionId: this.state.sessionId,
      } satisfies DataChannelMessage));
    }
    const incomingPeerId = this.receiveFromPeerId ?? this.receiveOfferPeerId;
    const incomingSessionId = this.state.sessionId ?? this.receiveOfferSessionId;
    if (incomingPeerId && incomingSessionId) {
      this.sendForwardDecline(incomingPeerId, incomingSessionId);
    }
    // Forward-mode teardown.
    for (const cancel of this.forwardCancelByPeer.values()) cancel();
    this.forwardCancelByPeer.clear();
    for (const decision of this.forwardDecisionByPeer.values()) {
      clearTimeout(decision.timeout);
      decision.resolve(false);
    }
    this.forwardDecisionByPeer.clear();
    this.forwardAckedByPeer.clear();
    this.forwardSourceFile = null;
    const activeWritable = this.receiveOpfsWritable;
    const activeOpfsName = this.receiveOpfsName;
    const receivedOpfsName = this.receivedOpfsName;
    this.resetIncomingForwardFields();
    activeWritable?.abort().catch(() => {});
    void this.discardOpfsEntry(activeOpfsName);
    void this.discardOpfsEntry(receivedOpfsName);
    this.receivedOpfsName = null;
    if (this.receivedBlobUrl) {
      URL.revokeObjectURL(this.receivedBlobUrl);
      this.receivedBlobUrl = null;
    }
    this.stopHeartbeat();
    this.stopStaleWatchdog();
    if (this.driftLoopCancel) { this.driftLoopCancel(); this.driftLoopCancel = null; }
    this.state = {
      sessionId: null,
      role: 'idle',
      mode: 'local',
      hostPeerId: null,
      mediaName: null,
      mediaDuration: 0,
      localFile: null,
      forwardProgress: new Map(),
      forwardDeclined: new Set(),
      playbackUrl: null,
      lastTimelineAt: 0,
      error: null,
    };
    this.peers.clear();
    this.offsetSamplesByPeer.clear();
    this.lastTimeline = null;
    this.pendingHostSeek = null;
    this.hostClockOffset = 0;
    this.videoEl = null;
    this.emitState();
    this.emitPeers();
  }

  // -------- Follower: load + bind --------

  /**
   * Follower: pick a local file matching the host's announced movie.
   * Caller supplies the File from a picker / drop. After this we
   * advertise 'ready' to the room.
   */
  setFollowerFile(file: File): void {
    if (this.state.role !== 'follower' && this.state.role !== 'idle') {
      // Ignore on host; they already have a file.
      return;
    }
    if (this.state.role === 'idle') {
      // No host advertised yet; nothing to do.
      this.surfaceError('No active watch party to join.');
      return;
    }
    this.state = { ...this.state, localFile: file };
    this.emitState();
    this.broadcastPeerState();
  }

  /**
   * Bind to the rendered <video> element. Called by the UI on mount.
   * Returns an unbind function that the caller MUST run on unmount,
   * including before remounting (e.g. when switching from host to
   * follower role). Drives the drift loop for followers and ferries
   * play/pause events from the host's element back into the
   * timeline.
   */
  attachVideoElement(el: HTMLVideoElement): () => void {
    this.videoEl = el;
    if (this.state.role === 'host') {
      // Hosts don't run a drift loop; they ARE the timeline. Just
      // capture metadata and forward play/pause events as timeline
      // messages so followers stay aligned with manual <video>
      // controls (e.g. native browser play button, MediaSession).
      const onPlay = () => this.broadcastTimeline({ playing: true });
      const onPause = () => this.broadcastTimeline({ playing: false });
      // Both 'seeking' (start of scrub) and 'seeked' (final position
      // after scrub completes) get broadcast. Without 'seeking',
      // followers only catch up after the host releases the scrubber,
      // which feels laggy on long drags. Both events are cheap.
      const onSeeking = () => this.broadcastTimeline();
      const onSeeked = () => this.broadcastTimeline();
      // Forward playback rate changes too (native browser controls
      // expose 0.5x/1x/1.5x/2x menus).
      const onRateChange = () => this.broadcastTimeline({ playbackRate: el.playbackRate });
      const onLoadedMeta = () => {
        this.setMediaDuration(el.duration || 0);
        // Apply a queued resume seek now that we know the duration.
        if (this.pendingHostSeek !== null && this.pendingHostSeek > 0) {
          const target = Math.min(this.pendingHostSeek, (el.duration || this.pendingHostSeek) - 1);
          this.pendingHostSeek = null;
          try { el.currentTime = target; } catch { /* ignore */ }
          this.broadcastTimeline();
        }
      };
      el.addEventListener('play', onPlay);
      el.addEventListener('pause', onPause);
      el.addEventListener('seeking', onSeeking);
      el.addEventListener('seeked', onSeeked);
      el.addEventListener('ratechange', onRateChange);
      el.addEventListener('loadedmetadata', onLoadedMeta);
      return () => {
        el.removeEventListener('play', onPlay);
        el.removeEventListener('pause', onPause);
        el.removeEventListener('seeking', onSeeking);
        el.removeEventListener('seeked', onSeeked);
        el.removeEventListener('ratechange', onRateChange);
        el.removeEventListener('loadedmetadata', onLoadedMeta);
        this.videoEl = null;
      };
    }
    // Follower: start the drift loop. Use rVFC if available, rAF as
    // fallback (Safari < 16.4).
    const stop = this.startDriftLoop(el);
    // One-shot initial sync: when the receiver's video first has
    // enough data to play, hard-seek to the host's expected position
    // immediately. Without this, the receiver starts at t=0 while
    // the host is N seconds in (host plays during transfer time),
    // and the drift loop has to wait for its hard threshold to fire.
    // Doing the sync once here, deterministically, makes startup
    // crisp.
    const initialSync = () => {
      const tl = this.lastTimeline;
      console.log(
        '[watch-party] initialSync: readyState=', el.readyState,
        'paused=', el.paused, 'currentTime=', el.currentTime,
        'tl=', tl ? `playing=${tl.playing} anchorTime=${tl.anchorTime}` : 'null',
      );
      if (!tl) return;
      const anchorMonoLocal = tl.anchorMono - this.hostClockOffset;
      const elapsed = tl.playing ? Math.max(0, this.localMono() - anchorMonoLocal) : 0;
      const expected = tl.anchorTime + elapsed * tl.playbackRate;
      if (Math.abs(el.currentTime - expected) > 0.5) {
        try { el.currentTime = Math.max(0, expected); } catch { /* ignore */ }
      }
      // Critical: kick off playback if host says playing. Without this
      // the drift loop never starts because rVFC only fires for
      // playing videos. Try unmuted first; muted fallback satisfies
      // browser autoplay policy when no user gesture is in scope.
      if (tl.playing && el.paused) {
        this.tryPlayWithFallback(el);
      }
    };
    el.addEventListener('canplay', initialSync, { once: true });
    el.addEventListener('loadeddata', initialSync, { once: true });
    // The events above fire when the source is loaded enough to play.
    // If our listener attaches AFTER the browser has already loaded
    // the source (very fast Blob URL on a remount), readyState is
    // already >= 2 and the events won't re-fire. Trigger immediately.
    if (el.readyState >= 2 /* HAVE_CURRENT_DATA */) {
      console.log('[watch-party] initialSync: readyState already', el.readyState, '; running immediately');
      initialSync();
    }
    return () => {
      el.removeEventListener('canplay', initialSync);
      el.removeEventListener('loadeddata', initialSync);
      stop();
      this.videoEl = null;
    };
  }

  /**
   * Attempt to play the element. Try unmuted first (the receiver
   * default UI is unmuted); on autoplay-policy rejection, fall back
   * to muted play which is universally permitted.
   */
  private tryPlayWithFallback(el: HTMLVideoElement): void {
    el.play().then(() => {
      console.log('[watch-party] play() unmuted succeeded');
    }).catch((err) => {
      console.warn('[watch-party] play() unmuted rejected:', err?.name, err?.message);
      if (!el.muted) {
        el.muted = true;
        el.play().then(() => {
          console.log('[watch-party] play() muted succeeded after unmuted reject');
        }).catch((err2) => {
          console.error('[watch-party] play() muted ALSO rejected:', err2?.name, err2?.message);
          this.surfaceError('Click the video to start playback.');
        });
      }
    });
  }

  // -------- Internal: timeline broadcast --------

  private broadcastTimeline(opts?: {
    playing?: boolean;
    anchorTimeOverride?: number;
    lookahead?: number;
    playbackRate?: number;
  }): void {
    if (this.state.role !== 'host' || !this.state.sessionId) return;
    const lookahead = opts?.lookahead ?? 0;
    const playing = opts?.playing ?? (this.videoEl ? !this.videoEl.paused : false);
    const anchorTime = opts?.anchorTimeOverride ?? this.videoEl?.currentTime ?? 0;
    const playbackRate = opts?.playbackRate ?? this.videoEl?.playbackRate ?? 1;
    const hostMono = this.localMono();
    const msg: DataChannelMessage = {
      type: 'wp-timeline',
      seq: this.nextSeq++,
      hostPeerId: this.state.hostPeerId ?? this.getMyPeerId(),
      sessionId: this.state.sessionId,
      playing,
      anchorMono: hostMono + lookahead,
      anchorTime,
      playbackRate,
      hostMono,
      mediaName: this.state.mediaName ?? '',
      mediaDuration: this.state.mediaDuration,
    };
    multiPeerWebRTCService.broadcast(JSON.stringify(msg));
  }

  private sendTimeline(peerId: string): void {
    if (this.state.role !== 'host' || !this.state.sessionId || !this.videoEl) return;
    const hostMono = this.localMono();
    const msg: DataChannelMessage = {
      type: 'wp-timeline',
      seq: this.nextSeq++,
      hostPeerId: this.state.hostPeerId ?? this.getMyPeerId(),
      sessionId: this.state.sessionId,
      playing: !this.videoEl.paused,
      anchorMono: hostMono,
      anchorTime: this.videoEl.currentTime,
      playbackRate: this.videoEl.playbackRate,
      hostMono,
      mediaName: this.state.mediaName ?? '',
      mediaDuration: this.state.mediaDuration,
    };
    multiPeerWebRTCService.sendTo(peerId, JSON.stringify(msg));
  }

  private broadcastPeerState(): void {
    if (!this.state.sessionId || this.state.role === 'idle') return;
    const peerState: 'idle' | 'ready' | 'buffering' = this.state.localFile ? 'ready' : 'idle';
    const mediaTime = this.videoEl?.currentTime;
    const msg: DataChannelMessage = {
      type: 'wp-peer-state',
      sessionId: this.state.sessionId,
      state: peerState,
      mediaTime,
    };
    multiPeerWebRTCService.broadcast(JSON.stringify(msg));
    // Also keep our own peer entry in sync.
    const myId = this.getMyPeerId();
    this.peers.set(myId, {
      peerId: myId,
      state: peerState,
      mediaTime,
    });
    this.emitPeers();
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    let resumeSaveCounter = 0;
    this.heartbeatTimer = window.setInterval(() => {
      this.broadcastTimeline();
      // Save resume point every ~10 heartbeats (10 s) while host is
      // actively playing. Survives tab crash / browser kill that
      // bypasses leave().
      resumeSaveCounter++;
      if (
        resumeSaveCounter % 10 === 0
        && this.state.role === 'host'
        && this.state.localFile
        && this.videoEl
        && !this.videoEl.paused
        && this.videoEl.currentTime > 0
      ) {
        void saveResumePoint(
          this.state.localFile,
          this.videoEl.currentTime,
          this.videoEl.duration || 0,
        );
      }
    }, TIMELINE_HEARTBEAT_MS);
  }
  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private startStaleWatchdog(): void {
    this.stopStaleWatchdog();
    this.staleTimelineTimer = window.setInterval(() => {
      if (this.state.role !== 'follower') return;
      const sinceMs = (this.localMono() - this.state.lastTimelineAt) * 1000;
      if (sinceMs > STALE_TIMELINE_MS) {
        this.surfaceError('Lost sync with host (no recent heartbeat). Pausing locally.');
        if (this.videoEl && !this.videoEl.paused) this.videoEl.pause();
      }
    }, 1000);
  }
  private stopStaleWatchdog(): void {
    if (this.staleTimelineTimer !== null) {
      clearInterval(this.staleTimelineTimer);
      this.staleTimelineTimer = null;
    }
  }

  // -------- Internal: incoming messages --------

  private handleMessage(peerId: string, msg: DataChannelMessage): void {
    if (
      msg.type.startsWith('wp-')
      && msg.type !== 'wp-file-start'
      && !multiPeerWebRTCService.isDataChannelOpen(peerId)
    ) {
      return;
    }
    switch (msg.type) {
      case 'wp-timeline': return this.handleTimeline(peerId, msg);
      case 'wp-peer-state': return this.handlePeerState(peerId, msg);
      case 'wp-file-start': return this.handleFileStart(peerId, msg);
      case 'wp-file-accept': return this.handleFileAccept(peerId, msg);
      case 'wp-file-decline': return this.handleFileDecline(peerId, msg);
      case 'wp-file-chunk-meta': return this.handleFileChunkMeta(peerId, msg);
      case 'wp-file-end': return this.handleFileEnd(peerId, msg);
      case 'wp-file-ack': return this.handleFileAck(peerId, msg);
      case 'wp-file-ready': return this.handleFileReady(peerId, msg);
      case 'wp-end': return this.handleEnd(peerId, msg);
      case 'wp-host-request': return this.handleHostRequest(peerId, msg);
      case 'wp-host-grant': return this.handleHostGrant(peerId, msg);
      default: return;
    }
  }

  private handleTimeline(
    peerId: string,
    msg: Extract<DataChannelMessage, { type: 'wp-timeline' }>,
  ): void {
    if (msg.hostPeerId !== peerId || !roomAllowsFileSender(peerId)) return;
    if (
      this.state.role === 'follower'
      && this.state.hostPeerId
      && this.state.hostPeerId !== peerId
    ) {
      return;
    }
    // First-time discovery: we weren't in a session and now someone is
    // hosting one. Move to follower with their session id.
    if (this.state.role === 'idle') {
      this.state = {
        ...this.state,
        sessionId: msg.sessionId,
        role: 'follower',
        mode: 'local',
        hostPeerId: msg.hostPeerId,
        mediaName: msg.mediaName,
        mediaDuration: msg.mediaDuration,
        lastTimelineAt: this.localMono(),
      };
      this.emitState();
      this.startStaleWatchdog();
    }
    // Wrong session (stragglers from before).
    if (msg.sessionId !== this.state.sessionId) return;
    // We are the host receiving our own echo somehow; ignore.
    if (this.state.role === 'host') return;
    // LWW with seq + peerId tiebreak.
    if (this.lastTimeline) {
      if (msg.seq < this.lastTimeline.seq) return;
      if (msg.seq === this.lastTimeline.seq && msg.hostPeerId > this.lastTimeline.hostPeerId) return;
    }
    // Detect a host-initiated state change (play, pause, seek, rate
    // change) and apply it DIRECTLY to the video element here, instead
    // of relying on the drift loop's next tick. Direct application is
    // both faster (no rVFC wait) and more robust (the drift loop's
    // canMeasure / cooldown gates can't swallow it). The drift loop
    // continues to handle small ongoing drift after the snap.
    const prev = this.lastTimeline;
    // Compare incoming anchorTime against where we'd EXPECT it given
    // the previous timeline plus elapsed wall-clock. Heartbeats advance
    // anchorTime by the heartbeat interval (~1 s), which is NOT a seek;
    // a seek is when anchorTime jumps to a value the previous timeline
    // would not predict. See watchPartySync.classifyTimelineChange and
    // its unit tests for the exact rules.
    const change = classifyTimelineChange(prev as TimelinePoint | null, msg);
    const { seekJump, playFlip, rateChange, hostChanged } = change;
    this.lastTimeline = msg;
    if (hostChanged) this.driftSeekCooldownClearedAt = this.localMono();
    if (hostChanged && this.videoEl) {
      const el = this.videoEl;
      const expected = expectedMediaTime(msg, this.hostClockOffset, this.localMono());
      if (seekJump) {
        try { el.currentTime = Math.max(0, expected); } catch { /* ignore */ }
      }
      if (rateChange && Math.abs(el.playbackRate - msg.playbackRate) > 0.005) {
        el.playbackRate = msg.playbackRate;
      }
      if (playFlip) {
        if (msg.playing && el.paused) {
          this.tryPlayWithFallback(el);
        } else if (!msg.playing && !el.paused) {
          el.pause();
        }
      }
    }
    // Belt-and-suspenders: even if there was no playFlip (e.g. host
    // has been playing all along but the receiver remounted between
    // MSE-failure and Blob-bind), if host says playing and we're
    // paused with a loaded source, kick off play. Cheap; idempotent.
    if (this.videoEl && msg.playing && this.videoEl.paused && this.videoEl.readyState >= 2) {
      this.tryPlayWithFallback(this.videoEl);
    }
    // Update offset estimate.
    this.recordOffsetSample(peerId, msg.hostMono);
    // Refresh metadata if the host learned the duration.
    if (msg.mediaDuration && msg.mediaDuration !== this.state.mediaDuration) {
      this.state = { ...this.state, mediaDuration: msg.mediaDuration };
    }
    this.state = {
      ...this.state,
      lastTimelineAt: this.localMono(),
      error: null, // any live heartbeat clears 'lost sync' errors
    };
    this.emitState();
  }

  private handlePeerState(
    peerId: string,
    msg: Extract<DataChannelMessage, { type: 'wp-peer-state' }>,
  ): void {
    if (msg.sessionId !== this.state.sessionId) return;
    this.peers.set(peerId, {
      peerId,
      state: msg.state,
      mediaTime: msg.mediaTime,
    });
    this.emitPeers();
  }

  private handleEnd(
    peerId: string,
    msg: Extract<DataChannelMessage, { type: 'wp-end' }>,
  ): void {
    if (msg.sessionId !== this.state.sessionId) return;
    if (this.state.hostPeerId !== peerId) return; // only the host can end
    this.surfaceError('Host ended the watch party.');
    this.leave();
  }

  // v1 placeholders for the host-takeover flow. Wired into the UI in
  // a follow-up; the protocol shape is finalized here so we don't have
  // to migrate later.
  private handleHostRequest(_peerId: string, _msg: Extract<DataChannelMessage, { type: 'wp-host-request' }>): void {
    // Future: surface a prompt to the current host with [Grant]/[Deny].
  }
  private handleHostGrant(_peerId: string, _msg: Extract<DataChannelMessage, { type: 'wp-host-grant' }>): void {
    // Future: if msg.newHostPeerId === me, role = host; else update hostPeerId.
  }

  // -------- Internal: clock-offset estimation --------

  private async recordOffsetSample(peerId: string, hostMono: number): Promise<void> {
    // hostMono is the host's AudioContext.currentTime at send. The
    // wire delay is approximately RTT/2 (Cristian's assumption: even
    // split). Combined estimate of host's clock at this instant:
    //   estimatedHostNow = hostMono + RTT/2
    // Offset (host time minus local time at receive):
    //   offset = estimatedHostNow - localMono()
    const localNow = this.localMono();
    const rtt = await multiPeerWebRTCService.getCurrentRoundTripTime(peerId);
    // Fall back to 0.1 s (typical public-internet RTT) if WebRTC stats
    // didn't yield a sample. Better than throwing the sample away;
    // the median across many samples will smooth this.
    const oneWay = (rtt ?? 0.1) / 2;
    const sample = (hostMono + oneWay) - localNow;

    let arr = this.offsetSamplesByPeer.get(peerId);
    if (!arr) {
      arr = [];
      this.offsetSamplesByPeer.set(peerId, arr);
    }
    arr.push(sample);
    if (arr.length > OFFSET_WINDOW) arr.shift();

    // Median of the rolling window. Sort a copy; arrays are tiny.
    const sorted = [...arr].sort((a, b) => a - b);
    this.hostClockOffset = sorted[Math.floor(sorted.length / 2)];
  }

  // -------- Internal: drift loop (followers only) --------

  private startDriftLoop(el: HTMLVideoElement): () => void {
    let cancelled = false;
    let lastReportedMediaTime = -1;
    let lastReportSentAt = 0;
    // Cooldown after a hard seek. Without this, the loop hard-seeks
    // every frame because buffering keeps mediaTime frozen while
    // 'expected' advances. 800 ms is enough for most decoders to
    // resume playback after a seek.
    let seekCooldownUntil = 0;
    // Throttle rate adjustments. Browsers apply a small audio
    // resample on every playbackRate change; doing it at 60 Hz
    // produces audible micro-pitch-jitter and visible motion judder.
    // We only allow a rate-nudge once per RATE_THROTTLE_MS, with a
    // deadband around drift=0 where we fully restore host_rate
    // and stop nudging entirely.
    let lastRateChangeAt = 0;
    const RATE_THROTTLE_MS = 1000;
    const DEADBAND_S = 0.5;
    // rVFC support detection. Safari 16.4+, Chrome 83+, Firefox 132+.
    type FrameMeta = { mediaTime: number };
    type RVFCEl = HTMLVideoElement & {
      requestVideoFrameCallback?: (cb: (_now: number, m: FrameMeta) => void) => number;
      cancelVideoFrameCallback?: (id: number) => void;
    };
    const rvfcEl = el as RVFCEl;
    const hasRVFC = typeof rvfcEl.requestVideoFrameCallback === 'function';

    const tickShared = (frameMediaTime: number) => {
      if (cancelled) return;
      const tl = this.lastTimeline;
      if (!tl) return;

      // Convert host's anchorMono to local mono using the offset.
      // anchorMono is host AudioContext.currentTime when timeline was
      // emitted; offset = hostTime - localTime, so:
      //   anchorMonoInLocal = anchorMono - offset
      const anchorMonoLocal = tl.anchorMono - this.hostClockOffset;
      const localNow = this.localMono();
      const elapsed = tl.playing ? Math.max(0, localNow - anchorMonoLocal) : 0;
      const expected = tl.anchorTime + elapsed * tl.playbackRate;

      const drift = frameMediaTime - expected;

      // Skip correction entirely while we're not actually able to
      // play forward; readyState < HAVE_FUTURE_DATA (3) means decoder
      // is mid-buffering. Measuring drift here is meaningless and
      // applying corrections feeds the buffering loop.
      const canMeasure = el.readyState >= 3;
      // Clear the cooldown if a host-initiated state change arrived
      // since we set it. Explicit user actions should never be
      // swallowed by drift dampening.
      if (this.driftSeekCooldownClearedAt * 1000 > seekCooldownUntil - 800) {
        seekCooldownUntil = 0;
      }
      const inSeekCooldown = localNow * 1000 < seekCooldownUntil;

      if (canMeasure && !inSeekCooldown && Math.abs(drift) >= HARD_DRIFT_S) {
        // Hard seek. Pin a cooldown so we don't immediately re-seek
        // before the decoder can resume playback.
        try {
          el.currentTime = Math.max(0, expected);
          seekCooldownUntil = localNow * 1000 + 800;
        } catch {
          // ignore
        }
        // Reset to host rate; rate nudges from before the seek would
        // compound otherwise.
        if (Math.abs(el.playbackRate - tl.playbackRate) > 0.005) {
          el.playbackRate = tl.playbackRate;
          lastRateChangeAt = localNow * 1000;
        }
      } else if (
        canMeasure
        && !inSeekCooldown
        && Math.abs(drift) >= SOFT_DRIFT_S
        && (localNow * 1000 - lastRateChangeAt) >= RATE_THROTTLE_MS
      ) {
        // Rate nudge proportional to drift magnitude. A 100 ms drift
        // (right at the soft threshold) gets ~1% nudge; a 400 ms
        // drift hits the full 5% cap. Linear ramp between.
        // Throttled to at most once per RATE_THROTTLE_MS so audio
        // doesn't pitch-jitter from per-frame resamples.
        const magnitude = Math.min(1, Math.abs(drift) / HARD_DRIFT_S);
        const delta = RATE_NUDGE_MAX * magnitude;
        const target = tl.playbackRate * (1 - delta * Math.sign(drift));
        if (Math.abs(el.playbackRate - target) > 0.005) {
          el.playbackRate = target;
          lastRateChangeAt = localNow * 1000;
        }
      } else if (
        canMeasure
        && Math.abs(drift) < DEADBAND_S
        && Math.abs(el.playbackRate - tl.playbackRate) > 0.005
        && (localNow * 1000 - lastRateChangeAt) >= RATE_THROTTLE_MS
      ) {
        // In the deadband and not at host rate: restore host rate
        // exactly. Throttled the same as nudges so we don't toggle
        // rate every frame as drift crosses the deadband edge.
        el.playbackRate = tl.playbackRate;
        lastRateChangeAt = localNow * 1000;
      }

      // Honor playing state from host. If host says play and we're
      // paused, attempt play(). Try unmuted first (the user wanted
      // sound by default); if the browser denies autoplay-with-sound
      // (no Media Engagement Index), fall back to muted autoplay
      // which is universally allowed. The UI shows a 'tap to unmute'
      // pill so the user can grant audio with one click.
      if (tl.playing && el.paused && el.readyState >= 2) {
        el.play().catch(() => {
          if (!el.muted) {
            el.muted = true;
            el.play().catch(() => {
              this.surfaceError('Click the video to enable playback (browser autoplay policy).');
            });
          }
        });
      } else if (!tl.playing && !el.paused) {
        el.pause();
      }

      // Emit our peer-state every ~1 s so the host can render seekbar
      // dots without a flood of messages.
      if (localNow - lastReportSentAt > 1.0
          && Math.abs(frameMediaTime - lastReportedMediaTime) > 0.5) {
        lastReportedMediaTime = frameMediaTime;
        lastReportSentAt = localNow;
        this.broadcastPeerState();
      }
    };

    if (hasRVFC && rvfcEl.requestVideoFrameCallback) {
      const tick = (_now: number, meta: FrameMeta) => {
        tickShared(meta.mediaTime);
        if (!cancelled) rvfcEl.requestVideoFrameCallback!(tick);
      };
      rvfcEl.requestVideoFrameCallback(tick);
    } else {
      const tick = () => {
        tickShared(el.currentTime);
        if (!cancelled) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    }

    this.driftLoopCancel = () => { cancelled = true; };
    return this.driftLoopCancel;
  }

  // -------- Helpers --------

  private surfaceError(msg: string): void {
    this.state = { ...this.state, error: msg };
    this.emitState();
    this.events.onError?.(new Error(msg));
  }

  private getMyPeerId(): string {
    // Must match the peerId emitted by MultiPeerWebRTCService's
    // onDataChannelMessage callback, which is the signaling
    // connection id (NOT the user-visible friendly name). Fallback
    // 'self' is only used in the degenerate single-peer test case
    // where signaling has not yet assigned an id.
    return signalingService.getLocalConnectionId() ?? 'self';
  }

  private emitState(): void { this.events.onStateChange?.(this.state); }
  private emitPeers(): void { this.events.onPeersChange?.(this.peers); }

  /**
   * Tear down on session leave. Idempotent.
   */
  reset(): void {
    this.leave();
  }

  // -------- Forward mode: host-side file fan-out --------

  private async startForwardTo(peerId: string): Promise<void> {
    this.enforceSendingPolicy();
    const file = this.forwardSourceFile;
    if (!file || this.state.role !== 'host') return;
    if (!multiPeerWebRTCService.isDataChannelOpen(peerId)) return;
    if (!this.peers.has(peerId)) {
      this.peers.set(peerId, { peerId, state: 'idle' });
      this.emitPeers();
    }
    let cancelled = false;
    this.forwardCancelByPeer.set(peerId, () => {
      cancelled = true;
      this.resolveForwardDecision(peerId, false);
    });
    const totalChunks = Math.ceil(file.size / WATCH_PARTY_FORWARD_CHUNK_SIZE);
    const start: DataChannelMessage = {
      type: 'wp-file-start',
      sessionId: this.state.sessionId!,
      hostPeerId: this.state.hostPeerId!,
      mediaName: file.name,
      mediaSize: file.size,
      mediaType: file.type || 'video/mp4',
      totalChunks,
    };
    const accepted = await this.offerForwardToPeer(peerId, start);
    this.enforceSendingPolicy();
    if (cancelled) return;
    if (!accepted) {
      this.state.forwardProgress.delete(peerId);
      this.state.forwardDeclined.add(peerId);
      this.forwardCancelByPeer.delete(peerId);
      this.emitState();
      return;
    }
    this.state.forwardDeclined.delete(peerId);
    this.forwardAckedByPeer.set(peerId, 0);
    this.state.forwardProgress.set(peerId, 0);
    this.emitState();
    for (let i = 0; i < totalChunks; i++) {
      if (cancelled) return;
      // Backpressure: wait until SCTP buffered bytes drop below the
      // low watermark. Conservative; we accept slower sends in
      // exchange for not exhausting browser-side buffers.
      while (
        !cancelled
        && multiPeerWebRTCService.getBufferedAmount(peerId) > FORWARD_HIGH_WATERMARK
      ) {
        await new Promise((r) => setTimeout(r, 50));
      }
      if (cancelled) {
        this.forwardCancelByPeer.delete(peerId);
        return;
      }
      // Also wait until receiver hasn't fallen too far behind on
      // ACKs. Lets us drop the chunked send if the receiver has
      // stalled.
      while (
        !cancelled
        && (this.forwardAckedByPeer.get(peerId) ?? 0) + 256 < i
      ) {
        await new Promise((r) => setTimeout(r, 50));
      }
      if (cancelled) {
        this.forwardCancelByPeer.delete(peerId);
        return;
      }
      const slice = file.slice(
        i * WATCH_PARTY_FORWARD_CHUNK_SIZE,
        (i + 1) * WATCH_PARTY_FORWARD_CHUNK_SIZE,
      );
      const buf = await slice.arrayBuffer();
      this.enforceSendingPolicy();
      if (cancelled || this.state.sessionId !== start.sessionId) return;
      const b64 = bytesToBase64(new Uint8Array(buf));
      const msg: DataChannelMessage = {
        type: 'wp-file-chunk-meta',
        sessionId: this.state.sessionId!,
        chunkIndex: i,
        data: b64,
      };
      if (!multiPeerWebRTCService.sendTo(peerId, JSON.stringify(msg))) {
        this.forwardCancelByPeer.delete(peerId);
        this.surfaceError('The protected connection closed before all watch-party bytes could be sent.');
        return;
      }
      // Approximate progress (host's view) using i+1.
      this.state.forwardProgress.set(peerId, ((i + 1) / totalChunks) * 0.99);
      // Throttle re-renders: emit state every 16 chunks.
      if (i % 16 === 0) this.emitState();
    }
    if (cancelled) return;
    const end: DataChannelMessage = {
      type: 'wp-file-end',
      sessionId: this.state.sessionId!,
    };
    multiPeerWebRTCService.sendTo(peerId, JSON.stringify(end));
    this.emitState();
    this.forwardCancelByPeer.delete(peerId);
  }

  private offerForwardToPeer(
    peerId: string,
    start: Extract<DataChannelMessage, { type: 'wp-file-start' }>,
  ): Promise<boolean> {
    this.resolveForwardDecision(peerId, false);
    return new Promise((resolve) => {
      const timeout = window.setTimeout(() => {
        this.resolveForwardDecision(peerId, false);
      }, 30_000);
      this.forwardDecisionByPeer.set(peerId, {
        sessionId: start.sessionId,
        resolve,
        timeout,
      });
      if (!multiPeerWebRTCService.sendTo(peerId, JSON.stringify(start))) {
        this.resolveForwardDecision(peerId, false);
      }
    });
  }

  private resolveForwardDecision(peerId: string, accepted: boolean): void {
    const pending = this.forwardDecisionByPeer.get(peerId);
    if (!pending) return;
    clearTimeout(pending.timeout);
    this.forwardDecisionByPeer.delete(peerId);
    pending.resolve(accepted);
  }

  private handleFileAccept(
    peerId: string,
    msg: Extract<DataChannelMessage, { type: 'wp-file-accept' }>,
  ): void {
    const pending = this.forwardDecisionByPeer.get(peerId);
    if (!pending || pending.sessionId !== msg.sessionId) return;
    this.resolveForwardDecision(peerId, true);
  }

  private handleFileDecline(
    peerId: string,
    msg: Extract<DataChannelMessage, { type: 'wp-file-decline' }>,
  ): void {
    if (msg.sessionId !== this.state.sessionId) return;
    this.resolveForwardDecision(peerId, false);
    const cancel = this.forwardCancelByPeer.get(peerId);
    this.forwardCancelByPeer.delete(peerId);
    cancel?.();
    this.state.forwardProgress.delete(peerId);
    this.state.forwardDeclined.add(peerId);
    this.emitState();
  }

  private handleFileReady(
    peerId: string,
    msg: Extract<DataChannelMessage, { type: 'wp-file-ready' }>,
  ): void {
    if (this.state.role !== 'host' || msg.sessionId !== this.state.sessionId) return;
    this.state.forwardProgress.set(peerId, 1);
    this.state.forwardDeclined.delete(peerId);
    this.emitState();
    const hostPosition = this.videoEl?.currentTime ?? 0;
    if (hostPosition > 5 && this.videoEl && !this.videoEl.paused) {
      this.events.onPeerCompletedForward?.(peerId);
    }
  }

  // -------- Forward mode: file-forward receiver side --------

  private handleFileStart(
    peerId: string,
    msg: Extract<DataChannelMessage, { type: 'wp-file-start' }>,
  ): void {
    void this.acceptFileStart(peerId, msg);
  }

  private async acceptFileStart(
    peerId: string,
    msg: Extract<DataChannelMessage, { type: 'wp-file-start' }>,
  ): Promise<void> {
    if (this.state.role === 'host' || this.receiveOfferPeerId || this.receiveFromPeerId) {
      this.sendForwardDecline(peerId, msg.sessionId);
      return;
    }
    const room = useAppStore.getState().connection;
    const validationError = validateWatchPartyFileStart(peerId, msg, {
      peerVerified: multiPeerWebRTCService.isDataChannelOpen(peerId),
      roomHostOnly: room.isHostOnlySending,
      roomHostPeerId: room.hostConnectionId,
      activeWatchPartyHostPeerId:
        this.state.role === 'follower' ? this.state.hostPeerId : null,
    });
    if (validationError) {
      console.warn(`[watch-party] Declining media from ${peerId}: ${validationError}`);
      this.sendForwardDecline(peerId, msg.sessionId);
      return;
    }
    if (this.state.sessionId && msg.sessionId !== this.state.sessionId) {
      this.sendForwardDecline(peerId, msg.sessionId);
      return;
    }

    const generation = ++this.receiveGeneration;
    this.receiveOfferPeerId = peerId;
    this.receiveOfferSessionId = msg.sessionId;
    const safeFileName = sanitizeFilename(msg.mediaName);
    let accepted = false;
    try {
      accepted = await this.acceptIncomingMedia(
        peerId,
        safeFileName,
        msg.mediaSize,
        msg.mediaType,
      );
    } catch (error) {
      console.error('[watch-party] Incoming-media prompt failed:', error);
    }
    if (this.receiveGeneration !== generation || this.receiveOfferPeerId !== peerId) return;
    if (!accepted || !multiPeerWebRTCService.isDataChannelOpen(peerId)) {
      this.receiveOfferPeerId = null;
      this.receiveOfferSessionId = null;
      this.sendForwardDecline(peerId, msg.sessionId);
      return;
    }

    try {
      await this.prepareForwardStorage(msg.mediaSize, msg.sessionId, generation);
    } catch (error) {
      if (this.receiveGeneration !== generation) return;
      this.receiveOfferPeerId = null;
      this.receiveOfferSessionId = null;
      const reason = error instanceof Error ? error.message : 'Could not prepare media storage.';
      this.sendForwardDecline(peerId, msg.sessionId);
      this.surfaceError(reason);
      return;
    }
    if (this.receiveGeneration !== generation) return;
    if (this.receiveOfferPeerId !== peerId) {
      const writable = this.receiveOpfsWritable;
      const opfsName = this.receiveOpfsName;
      this.resetIncomingForwardFields();
      writable?.abort().catch(() => {});
      void this.discardOpfsEntry(opfsName);
      return;
    }
    this.receiveOfferPeerId = null;
    this.receiveOfferSessionId = null;

    this.receiveFromPeerId = peerId;
    this.receiveTotalChunks = msg.totalChunks;
    this.receiveExpectedBytes = msg.mediaSize;
    this.receiveBytesWritten = 0;
    this.receiveNextChunk = 0;
    this.receiveMimeType = msg.mediaType;
    this.receiveFileName = safeFileName;
    this.receiveWriteQueue = Promise.resolve();
    this.state = {
      ...this.state,
      sessionId: msg.sessionId,
      role: 'follower',
      mode: 'forward',
      hostPeerId: peerId,
      mediaName: safeFileName,
      mediaDuration: 0,
      lastTimelineAt: this.localMono(),
      error: null,
    };
    this.state.forwardProgress.set(peerId, 0);
    this.emitState();
    this.startStaleWatchdog();
    if (!multiPeerWebRTCService.sendTo(peerId, JSON.stringify({
      type: 'wp-file-accept',
      sessionId: msg.sessionId,
    } satisfies DataChannelMessage))) {
      this.failIncomingForward(peerId, 'The sender disconnected before the transfer began.', false);
    }
  }

  private handleFileChunkMeta(
    peerId: string,
    msg: Extract<DataChannelMessage, { type: 'wp-file-chunk-meta' }>,
  ): void {
    if (this.state.role !== 'follower' || this.state.mode !== 'forward') return;
    const validationError = validateWatchPartyFileChunk(peerId, msg, {
      expectedPeerId: this.receiveFromPeerId,
      expectedSessionId: this.state.sessionId,
      nextChunkIndex: this.receiveNextChunk,
      totalChunks: this.receiveTotalChunks,
    });
    if (validationError) {
      this.failIncomingForward(peerId, validationError);
      return;
    }
    let bytes: Uint8Array;
    try {
      bytes = base64ToBytes(msg.data);
    } catch {
      this.failIncomingForward(peerId, 'A media chunk was not valid base64 data.');
      return;
    }
    const expectedBytes = expectedWatchPartyChunkBytes(
      this.receiveExpectedBytes,
      msg.chunkIndex,
    );
    if (bytes.byteLength !== expectedBytes) {
      this.failIncomingForward(
        peerId,
        `Chunk ${msg.chunkIndex} has ${bytes.byteLength} bytes; expected ${expectedBytes}.`,
      );
      return;
    }
    const generation = this.receiveGeneration;
    this.receiveNextChunk += 1;
    this.receiveWriteQueue = this.receiveWriteQueue
      .then(async () => {
        if (
          generation !== this.receiveGeneration || this.receiveFromPeerId !== peerId
          || this.state.sessionId !== msg.sessionId
        ) return;
        if (this.receiveOpfsWritable) {
          await this.receiveOpfsWritable.write(bytes);
        } else {
          this.receiveBuffers.set(msg.chunkIndex, bytes);
        }
        if (generation !== this.receiveGeneration) return;
        this.receiveBytesWritten += bytes.byteLength;
        const committed = msg.chunkIndex + 1;
        this.state.forwardProgress.set(peerId, committed / this.receiveTotalChunks);
        if (
          committed % WatchPartyService.PROGRESS_ACK_EVERY === 0
          || committed === this.receiveTotalChunks
        ) {
          this.emitState();
          multiPeerWebRTCService.sendTo(peerId, JSON.stringify({
            type: 'wp-file-ack',
            sessionId: msg.sessionId,
            chunkIndex: msg.chunkIndex,
          } satisfies DataChannelMessage));
        }
      })
      .catch((error) => {
        if (generation !== this.receiveGeneration) return;
        const message = error instanceof Error ? error.message : 'Media storage write failed.';
        this.failIncomingForward(peerId, message);
      });
  }

  private handleFileEnd(
    peerId: string,
    msg: Extract<DataChannelMessage, { type: 'wp-file-end' }>,
  ): void {
    const generation = this.receiveGeneration;
    void this.finishIncomingForward(peerId, msg).catch((error) => {
      if (generation !== this.receiveGeneration) return;
      const reason = error instanceof Error ? error.message : 'Could not finalize watch-party media.';
      this.failIncomingForward(peerId, reason);
    });
  }

  private async finishIncomingForward(
    peerId: string,
    msg: Extract<DataChannelMessage, { type: 'wp-file-end' }>,
  ): Promise<void> {
    if (
      this.state.role !== 'follower'
      || this.state.mode !== 'forward'
      || peerId !== this.receiveFromPeerId
      || msg.sessionId !== this.state.sessionId
    ) return;
    if (this.receiveNextChunk !== this.receiveTotalChunks) {
      this.failIncomingForward(peerId, 'The sender ended the transfer before every chunk arrived.');
      return;
    }
    const generation = this.receiveGeneration;
    await this.receiveWriteQueue;
    if (generation !== this.receiveGeneration || peerId !== this.receiveFromPeerId) return;
    if (this.receiveBytesWritten !== this.receiveExpectedBytes) {
      this.failIncomingForward(
        peerId,
        `Received ${this.receiveBytesWritten} bytes; expected ${this.receiveExpectedBytes}.`,
      );
      return;
    }

    const baseType = (this.receiveMimeType.split(';')[0] || 'video/mp4').trim();
    let source: Blob;
    if (this.receiveOpfsWritable && this.receiveOpfsHandle) {
      await this.receiveOpfsWritable.close();
      if (generation !== this.receiveGeneration) return;
      this.receiveOpfsWritable = null;
      source = await this.receiveOpfsHandle.getFile();
      if (generation !== this.receiveGeneration) return;
    } else {
      const parts: BlobPart[] = [];
      for (let index = 0; index < this.receiveTotalChunks; index += 1) {
        const part = this.receiveBuffers.get(index);
        if (!part) {
          this.failIncomingForward(peerId, `Missing committed chunk ${index}.`);
          return;
        }
        parts.push(part);
      }
      source = new Blob(parts, { type: baseType });
    }

    const file = new File([source], this.receiveFileName, { type: baseType });
    if (this.receivedBlobUrl) URL.revokeObjectURL(this.receivedBlobUrl);
    if (this.receivedOpfsName) void this.discardOpfsEntry(this.receivedOpfsName);
    this.receivedBlobUrl = URL.createObjectURL(file);
    this.receivedOpfsName = this.receiveOpfsName;
    this.resetIncomingForwardFields();
    this.state = {
      ...this.state,
      localFile: file,
      mode: 'local',
      playbackUrl: this.receivedBlobUrl,
      error: null,
    };
    this.emitState();
    this.broadcastPeerState();
    multiPeerWebRTCService.sendTo(peerId, JSON.stringify({
      type: 'wp-file-ready',
      sessionId: msg.sessionId,
    } satisfies DataChannelMessage));
  }

  private async prepareForwardStorage(mediaSize: number, sessionId: string, generation: number): Promise<void> {
    this.receiveBuffers.clear();
    if (typeof navigator.storage?.getDirectory === 'function') {
      let root: FileSystemDirectoryHandle | null = null;
      let opfsName: string | null = null;
      try {
        const estimate = await navigator.storage.estimate();
        const available = (estimate.quota ?? 0) - (estimate.usage ?? 0);
        if (estimate.quota && available < mediaSize) {
          throw new Error(
            `This browser has ${Math.max(0, available)} bytes of site storage available, `
            + `but the watch-party media needs ${mediaSize} bytes.`,
          );
        }
        if (typeof navigator.storage.persist === 'function') {
          // Firefox can keep the persistence prompt pending. Durability against
          // eviction is optional; preparing and committing the actual sink is not.
          void navigator.storage.persist().catch(() => false);
        }
        root = await navigator.storage.getDirectory();
        opfsName = `sendie-watch-${sessionId}-${crypto.randomUUID()}`;
        const handle = await root.getFileHandle(opfsName, { create: true });
        const writable = await handle.createWritable();
        if (generation !== this.receiveGeneration) {
          await writable.abort();
          await root.removeEntry(opfsName);
          return;
        }
        this.receiveOpfsHandle = handle;
        this.receiveOpfsWritable = writable;
        this.receiveOpfsName = opfsName;
        return;
      } catch (error) {
        if (root && opfsName) {
          await root.removeEntry(opfsName).catch(() => {});
        }
        if (mediaSize > WATCH_PARTY_MAX_MEMORY_BYTES) {
          const detail = error instanceof Error ? error.message : 'OPFS is unavailable.';
          throw new Error(
            `This browser could not prepare disk-backed watch-party storage. ${detail}`,
          );
        }
      }
    }
    if (mediaSize > WATCH_PARTY_MAX_MEMORY_BYTES) {
      throw new Error(
        `This browser cannot receive watch-party media larger than `
        + `${WATCH_PARTY_MAX_MEMORY_BYTES} bytes without OPFS.`,
      );
    }
  }

  private failIncomingForward(peerId: string, reason: string, notifySender = true): void {
    if (peerId !== this.receiveFromPeerId) return;
    const sessionId = this.state.sessionId;
    const writable = this.receiveOpfsWritable;
    const opfsName = this.receiveOpfsName;
    this.resetIncomingForwardFields();
    writable?.abort().catch(() => {});
    void this.discardOpfsEntry(opfsName);
    if (notifySender && sessionId) this.sendForwardDecline(peerId, sessionId);
    this.state = {
      ...this.state,
      mode: 'local',
      localFile: null,
      playbackUrl: null,
      error: reason,
    };
    this.emitState();
    this.events.onError?.(new Error(reason));
  }

  private resetIncomingForwardFields(): void {
    ++this.receiveGeneration;
    this.receiveOfferPeerId = null;
    this.receiveOfferSessionId = null;
    this.receiveFromPeerId = null;
    this.receiveTotalChunks = 0;
    this.receiveExpectedBytes = 0;
    this.receiveBytesWritten = 0;
    this.receiveNextChunk = 0;
    this.receiveMimeType = 'video/mp4';
    this.receiveFileName = '';
    this.receiveBuffers.clear();
    this.receiveOpfsHandle = null;
    this.receiveOpfsWritable = null;
    this.receiveOpfsName = null;
    this.receiveWriteQueue = Promise.resolve();
  }

  private sendForwardDecline(peerId: string, sessionId: string): void {
    if (sessionId.length === 0 || sessionId.length > 128) return;
    multiPeerWebRTCService.sendTo(peerId, JSON.stringify({
      type: 'wp-file-decline',
      sessionId,
    } satisfies DataChannelMessage));
  }

  private async discardOpfsEntry(name: string | null): Promise<void> {
    if (!name || typeof navigator.storage?.getDirectory !== 'function') return;
    try {
      const root = await navigator.storage.getDirectory();
      await root.removeEntry(name);
    } catch {
      // Best effort. The browser may already have evicted the entry.
    }
  }

  private handleFileAck(
    peerId: string,
    msg: Extract<DataChannelMessage, { type: 'wp-file-ack' }>,
  ): void {
    if (this.state.role !== 'host') return;
    if (msg.sessionId !== this.state.sessionId) return;
    const prev = this.forwardAckedByPeer.get(peerId) ?? -1;
    if (msg.chunkIndex > prev) {
      this.forwardAckedByPeer.set(peerId, msg.chunkIndex);
    }
  }
}

// -------- Helpers --------

function bytesToBase64(bytes: Uint8Array): string {
  // arrays (String.fromCharCode.apply has an arg-count cap).
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}


// -------- Resume helpers (persistent playback position) --------

// localStorage key prefix for resume entries. We keep the prefix
// stable so we can sweep stale entries on read.
const RESUME_KEY_PREFIX = 'sendie:wp-resume:';
// Drop entries older than this. 30 days matches user expectation
// of 'I'll come back to this movie later' without growing the
// store unbounded.
const RESUME_TTL_MS = 30 * 24 * 60 * 60 * 1000;
// Don't bother prompting if the saved position is < 30 s into the
// movie; user would just play from start anyway.
const RESUME_MIN_OFFSET_S = 30;
// Or > duration - 60 s (we're at the credits; just restart).
const RESUME_END_BUFFER_S = 60;

interface ResumeRecord {
  mediaName: string;
  mediaSize: number;
  anchorTime: number;
  duration: number;
  savedAt: number;
}

async function fileFingerprint(file: File): Promise<string> {
  // Use SHA-256 of (name + '\u0000' + size) as the key. We don't hash
  // the bytes (would force a full read of multi-GB files); name+size
  // disambiguates two unrelated movies that happen to share a name
  // without paying that cost.
  const data = new TextEncoder().encode(`${file.name}\u0000${file.size}`);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 32); // 128 bits is plenty
}

export async function loadResumePoint(file: File): Promise<ResumeRecord | null> {
  try {
    const key = RESUME_KEY_PREFIX + (await fileFingerprint(file));
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const rec = JSON.parse(raw) as ResumeRecord;
    // TTL sweep.
    if (Date.now() - rec.savedAt > RESUME_TTL_MS) {
      localStorage.removeItem(key);
      return null;
    }
    // Don't prompt for trivial offsets or near-end positions.
    if (rec.anchorTime < RESUME_MIN_OFFSET_S) return null;
    if (rec.duration > 0 && rec.anchorTime > rec.duration - RESUME_END_BUFFER_S) return null;
    return rec;
  } catch {
    return null;
  }
}

async function saveResumePoint(file: File, anchorTime: number, duration: number): Promise<void> {
  try {
    const key = RESUME_KEY_PREFIX + (await fileFingerprint(file));
    const rec: ResumeRecord = {
      mediaName: file.name,
      mediaSize: file.size,
      anchorTime,
      duration,
      savedAt: Date.now(),
    };
    localStorage.setItem(key, JSON.stringify(rec));
  } catch {
    // localStorage may be full or disabled; silently drop.
  }
}

export async function clearResumePoint(file: File): Promise<void> {
  try {
    const key = RESUME_KEY_PREFIX + (await fileFingerprint(file));
    localStorage.removeItem(key);
  } catch {
    // ignore
  }
}

export const watchPartyService = new WatchPartyService();
