import { roomAllowsFileSender, useAppStore } from '../stores/appStore';
import {
  signalingService,
  multiPeerWebRTCService,
  multiPeerFileTransferService,
  voiceService,
  cameraService,
  screenShareService,
  watchPartyService,
  chatService
} from './index';
import type { JoinSessionResult } from './SignalingService';
import { diffPeerRoster } from './roomReconciliation';
import { forgetHost, hostIdentity, invitePath, type RoomInvite } from './roomInvite';
import { createRoomCredential, type RoomCredential } from './roomCredential';

export type RemovalState = 'pending' | 'delayed' | 'unconfirmed' | null;

interface RoomView {
  setInvite(invite: RoomInvite | null): void;
  setRemovalState(state: RemovalState): void;
  onKicked(): void;
}

function admissionGate() {
  let release = () => {};
  const ready = new Promise<void>(resolve => { release = resolve; });
  return { ready, release };
}

/** One visit owns all room subscriptions, the peer credential and outstanding join attempts. */
export function enterRoom(sessionId: string, initialInvite: RoomInvite, { setInvite, setRemovalState, onKicked }: RoomView) {
  let invite = initialInvite;
  let identityForVisit: RoomCredential | null = null;
  let guestIdentity: RoomCredential | null = null;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  const previousBroadcasts = new Set<string>();
  let gate = admissionGate();
  let removal: RemovalState = null;
  function updateRemoval(state: RemovalState) {
    removal = state;
    setRemovalState(state);
  }
  function interruptRemoval() {
    if (removal === 'pending' || removal === 'delayed') updateRemoval('unconfirmed');
  }
  let lockRequest = 0;
  let disposed = false;
  const active = () => !disposed;
  const { setConnection, addPeer, updatePeer, removePeer, addTransfer, updateTransfer } = useAppStore.getState();
  const setRoomExpiry = (iso: string) => {
    clearTimeout(expiryTimer);
    const end = Date.parse(iso);
    const stop = () => {
      if (!active()) return;
      leave();
      setConnection({ sessionId: null, status: 'error', error: 'This room has expired. Create a new room to continue.' });
    };
    if (!Number.isFinite(end) || end <= Date.now()) { stop(); return; }
    // No current Sendie room lasts more than 24h; never overflow a platform timeout.
    expiryTimer = setTimeout(stop, Math.min(end - Date.now(), 24 * 60 * 60 * 1000));
  };

  multiPeerFileTransferService.setAcceptIncomingFile(async (peerId, fileName, fileSize, _fileType) => {
    const { autoReceive: auto, peers: peersMap } = useAppStore.getState();
    // Auto-receive opt-in still respected, but only for already-connected peers
    // (i.e., not a brand-new joiner pushing a file before any human notices).
    const peerState = peersMap.get(peerId);
    if (auto && peerState?.status === 'connected') return true;
    const friendly = peerState?.friendlyName ?? `Peer ${peerId.substring(0, 8)}`;
    const sizeMb = (fileSize / 1024 / 1024).toFixed(2);
    const accept = window.confirm(
      `${friendly} wants to send you:\n\n` +
      `  ${fileName} (${sizeMb} MB)\n\n` +
      `Only accept files from peers you trust. Click OK to accept, Cancel to decline.`,
    );
    return accept;
  });
  const unsubscribePolicy = useAppStore.subscribe(({ connection: next }, { connection: old }) => {
    if (next.isHostOnlySending && (!old.isHostOnlySending || next.hostConnectionId !== old.hostConnectionId)) {
      multiPeerFileTransferService.enforceSendingPolicy();
      watchPartyService.enforceSendingPolicy();
    }
  });
  watchPartyService.setAcceptIncomingMedia(async (peerId, fileName, fileSize) => {
    const peer = useAppStore.getState().peers.get(peerId);
    const friendly = peer?.friendlyName ?? `Peer ${peerId.substring(0, 8)}`;
    const sizeMb = (fileSize / 1024 / 1024).toFixed(2);
    return window.confirm(
      `${friendly} wants to start a watch party with:\n\n`
      + `  ${fileName} (${sizeMb} MB)\n\n`
      + `The media will be stored locally in this browser. Click OK to accept.`,
    );
  });

  const updateConnectionStatus = () => {
    const connectedCount = multiPeerWebRTCService.connectedPeerCount;
    const hasOpenChannels = multiPeerWebRTCService.hasOpenDataChannels;

    if (connectedCount === 0) {
      setConnection({ status: 'waiting-for-peer' });
    } else if (hasOpenChannels) {
      setConnection({ status: 'connected' });
    } else {
      setConnection({ status: 'partially-connected' });
    }
  };

  // Signaling Event handlers
  const handlePeerJoined = async (peerId: string) => {
    console.log('Peer joined:', peerId);
    addPeer(peerId, { status: 'connecting' });

    // Don't create an offer here - the joining peer will create offers to existing peers.
    // This prevents "glare" (both sides sending offers simultaneously).
    // We just wait for their offer.
    updateConnectionStatus();
  };

  const handlePeerLeft = (peerId: string) => {
    console.log('Peer left:', peerId);
    multiPeerWebRTCService.closePeerConnection(peerId);
    removePeer(peerId);
    updateConnectionStatus();
  };

  const handleOffer = async (peerId: string, sdp: string) => {
    console.log('Received offer from:', peerId);

    if (!useAppStore.getState().peers.has(peerId)) return;
    await multiPeerWebRTCService.handleOffer(peerId, sdp);
  };

  const handleAnswer = async (peerId: string, sdp: string) => {
    console.log('Received answer from:', peerId);
    await multiPeerWebRTCService.handleAnswer(peerId, sdp);
  };

  const handleIceCandidate = async (
    peerId: string,
    candidate: string,
    sdpMid: string | null,
    sdpMLineIndex: number | null
  ) => {
    if (useAppStore.getState().peers.has(peerId))
      await multiPeerWebRTCService.handleIceCandidate(peerId, candidate, sdpMid, sdpMLineIndex);
  };

  // WebRTC Event handlers
  const handlePeerConnected = (peerId: string) => {
    console.log('Peer connected:', peerId);
    updatePeer(peerId, { status: 'connected' });
    updateConnectionStatus();
  };

  const handlePeerDisconnected = (peerId: string) => {
    console.log('Peer disconnected:', peerId);
    updatePeer(peerId, { status: 'disconnected', dataChannelOpen: false, verification: 'pending', safetyCode: null,
      cameraState: null, voiceState: null, screenState: null });
    // Tidy up any in-flight transfers to/from this peer so the UI doesn't
    // sit on a "waiting" state forever (the per-peer send loop checks this
    // anyway via isDataChannelOpen, but the cancellation state needs to be
    // reflected in the transfer record so checkTransferComplete fires).
    multiPeerFileTransferService.handlePeerDisconnected(peerId);
    if (!multiPeerWebRTCService.hasOpenDataChannels) {
      voiceService.reset(); cameraService.reset(); screenShareService.reset();
    }
    updateConnectionStatus();
  };

  // The transport opens application data only after invite admission and mutual TLS.
  const dispatchPendingFilesToPeer = async (peerId: string) => {
    const allowed = () => roomAllowsFileSender(signalingService.getLocalConnectionId());
    if (!allowed()) return;
    const { broadcastMode, clearOneTimeQueuedFiles, getBroadcastFiles, getOneTimeQueuedFiles } =
      useAppStore.getState();

    // "Is this the first verified peer in this session lifecycle?" If yes,
    // they get the one-time queued files. We answer it by checking that no
    // other open data channel currently belongs to a verified peer.
    const isFirstVerifiedPeer = multiPeerWebRTCService.getOpenChannels().every(id => id === peerId);
    const deliveryGate = gate;

    if (isFirstVerifiedPeer) {
      const oneTimeFiles = getOneTimeQueuedFiles();
      if (oneTimeFiles.length > 0) {
        clearOneTimeQueuedFiles();
        console.log(`Sending ${oneTimeFiles.length} queued files to first verified peer: ${peerId}`);
        for (const qf of oneTimeFiles) {
          if (!active() || !allowed() || gate !== deliveryGate || !multiPeerWebRTCService.isDataChannelOpen(peerId)) return;
          try {
            await multiPeerFileTransferService.sendFileToPeer(qf.file, peerId);
          } catch (error) {
            console.error('Failed to send queued file:', error);
          }
        }
      }
    }

    // Send broadcast files to this newly-verified peer (idempotent: the
    // ref tracks which peers already received the broadcast set).
    if (broadcastMode && !previousBroadcasts.has(peerId)) {
      const broadcastFiles = getBroadcastFiles();
      if (broadcastFiles.length > 0) {
        console.log(`Sending ${broadcastFiles.length} broadcast files to peer: ${peerId}`);
        previousBroadcasts.add(peerId);
        for (const qf of broadcastFiles) {
          if (!active() || !allowed() || gate !== deliveryGate || !multiPeerWebRTCService.isDataChannelOpen(peerId)) return;
          try {
            await multiPeerFileTransferService.sendFileToPeer(qf.file, peerId);
          } catch (error) {
            console.error('Failed to send broadcast file:', error);
          }
        }
      }
    }
  };

  const handleDataChannelOpen = async (peerId: string) => {
    console.log('Data channel opened with:', peerId);
    updatePeer(peerId, { dataChannelOpen: true, verification: 'verified', status: 'connected',
      safetyCode: multiPeerWebRTCService.getSafetyCode(peerId) ?? null, error: undefined, friendlyName: `Peer ${peerId.slice(0, 8)}` });
    updateConnectionStatus();

    await dispatchPendingFilesToPeer(peerId);
  };

  const handleDataChannelClose = (peerId: string) => {
    console.log('Data channel closed with:', peerId);
    updatePeer(peerId, { dataChannelOpen: false });
    updateConnectionStatus();
  };

  // Session Control Event Handlers
  const handleSessionLocked = () => {
    console.log('Session locked by host');
    setConnection({ isLocked: true });
  };

  const handleSessionUnlocked = () => {
    console.log('Session unlocked by host');
    setConnection({ isLocked: false });
  };

  const handleKicked = () => {
    console.log('You have been kicked from the session');
    leave();
    onKicked();
  };

  const handleHostOnlySendingEnabled = () => {
    console.log('Host-only sending enabled');
    setConnection({ isHostOnlySending: true });
  };

  const handleHostOnlySendingDisabled = () => {
    console.log('Host-only sending disabled');
    setConnection({ isHostOnlySending: false });
  };

  const handleHostConnectionChanged = (hostConnectionId: string | null, absoluteExpiresAt: string) => {
    multiPeerWebRTCService.changeHost(hostConnectionId);
    setConnection({ hostConnectionId });
    setRoomExpiry(absoluteExpiresAt);
  };

  const handleSignalingReconnecting = (error: Error | null) => {
    console.warn('Signaling connection interrupted:', error);
    interruptRemoval();
    gate.release();
    gate = admissionGate();
    multiPeerFileTransferService.interruptTransfers();
    multiPeerWebRTCService.interruptRoom();
    watchPartyService.reset();
    voiceService.reset();
    cameraService.reset();
    screenShareService.reset();
    previousBroadcasts.clear();
    setConnection({ status: 'connecting', error: null });
  };

  function configureMembership(result: Extract<JoinSessionResult, { success: true }>) {
    const id = signalingService.getLocalConnectionId();
    if (!id || !identityForVisit) throw new Error('Cannot establish this room’s local connection identity.');
    const creator = !!hostIdentity(sessionId, invite);
    if (result.isHost !== creator || result.isHost !== (result.hostConnectionId === id))
      throw new Error('The original host tab must stay open. Ask the host to create a new room.');
    multiPeerWebRTCService.setLocalConnectionId(id);
    multiPeerWebRTCService.setRoomAuthority(identityForVisit, invite, creator, result.hostConnectionId, result.isLocked);
    setConnection({ status: 'waiting-for-peer', error: null, localFriendlyName: `Peer ${id.slice(0, 8)}`,
      isInitiator: result.isInitiator, isHost: result.isHost, hostConnectionId: result.hostConnectionId,
      maxPeers: result.maxPeers, isLocked: result.isLocked, isHostOnlySending: result.isHostOnlySending });
    setRoomExpiry(result.absoluteExpiresAt);
    return creator;
  }

  const handleSignalingReconnected = async (joining: ReturnType<typeof admissionGate>) => {
    if (!active() || gate !== joining) return;
    try {
      const result = await signalingService.joinSession(sessionId, invite.admission);
      if (!active() || gate !== joining) return;
      if (!result.success) {
        throw new Error(result.error ?? 'The room no longer exists.');
      }
      const creator = configureMembership(result);
      if (!active() || gate !== joining) return;
      const currentPeers = useAppStore.getState().peers;
      const expectedPeerIds = result.existingPeers ?? [];
      const roster = diffPeerRoster(currentPeers.keys(), expectedPeerIds);
      for (const peerId of roster.removed) {
        multiPeerWebRTCService.closePeerConnection(peerId);
        removePeer(peerId);
      }
      for (const peerId of roster.added) {
        addPeer(peerId, { status: 'connecting' });
      }
      joining.release();
      for (const peerId of expectedPeerIds) {
        if (!active() || gate !== joining) return;
        if ((creator || peerId === result.hostConnectionId) && !multiPeerWebRTCService.isDataChannelOpen(peerId)) {
          await multiPeerWebRTCService.connectToPeer(peerId);
          if (!active() || gate !== joining) return;
        }
      }
      updateConnectionStatus();
    } catch (error) {
      if (!active() || gate !== joining) return;
      const message = error instanceof Error ? error.message : 'Could not restore the room.';
      leave();
      console.error('Signaling reconnect failed:', error);
      setConnection({
        status: 'error',
        error: `Could not restore this room after reconnecting: ${message}`,
      });
    }
  };

  const handleSignalingClosed = (error: Error | null) => {
    console.error('Signaling connection closed:', error);
    interruptRemoval();
    leave();
    setConnection({
      status: 'error',
      error: 'The signaling connection closed. Reload or return home to create a new room.',
    });
  };
  const handleKickPeer = async (peerId: string) => {
    if (!active() || removal) return;
    const attempt = gate;
    updateRemoval('pending');
    const timer = setTimeout(() => {
      if (active() && gate === attempt)
        updateRemoval('delayed');
    }, 10000);
    try {
      const complete = multiPeerWebRTCService.beginKick(peerId);
      const admission = await signalingService.kickPeer(peerId);
      if (!active() || gate !== attempt) return;
      complete(admission);
      updateRemoval(null);
    } catch {
      if (active() && gate === attempt) updateRemoval('unconfirmed');
    } finally { clearTimeout(timer); }
  };

  const webRtcUnsubscribers: Array<() => void> = [];
  const trackWebRtcSubscription = (unsubscribe: () => void) => {
    if (disposed) {
      unsubscribe();
    } else {
      webRtcUnsubscribers.push(unsubscribe);
    }
  };

  const init = async () => {
    const joining = gate;
    try {
      setConnection({ status: 'connecting', sessionId });

      if (!('RTCRtpScriptTransform' in globalThis) || !crypto.subtle)
        throw new Error('This browser cannot protect room data and media. Use a supported current browser.');
      await multiPeerWebRTCService.initialize(sessionId);
      if (!active()) return;
      const creatorIdentity = hostIdentity(sessionId, invite);
      const identity = creatorIdentity ?? (guestIdentity = await createRoomCredential());
      if (!active()) { guestIdentity?.privateKey.fill(0); return; }
      identityForVisit = identity;
      await signalingService.connect();
      if (!active()) return;
      const afterAdmission = <Args extends unknown[]>(handler: (...args: Args) => void | Promise<void>) =>
        (...args: Args) => {
          const arrival = gate;
          void arrival.ready.then(() => {
            if (active() && gate === arrival) return handler(...args);
          }).catch(() => {
            if (active() && gate === arrival) setConnection({ status: 'error', error: 'Peer negotiation failed. Rejoin this room.' });
          });
        };
      signalingService.on('onPeerJoined', afterAdmission(handlePeerJoined));
      signalingService.on('onPeerLeft', afterAdmission(handlePeerLeft));
      signalingService.on('onOffer', afterAdmission(handleOffer));
      signalingService.on('onAnswer', afterAdmission(handleAnswer));
      signalingService.on('onIceCandidate', afterAdmission(handleIceCandidate));
      signalingService.on('onSessionLocked', handleSessionLocked);
      signalingService.on('onSessionUnlocked', handleSessionUnlocked);
      signalingService.on('onKicked', handleKicked);
      signalingService.on('onHostOnlySendingEnabled', handleHostOnlySendingEnabled);
      signalingService.on('onHostOnlySendingDisabled', handleHostOnlySendingDisabled);
      signalingService.on('onHostConnectionChanged', afterAdmission(handleHostConnectionChanged));
      signalingService.on('onReconnecting', handleSignalingReconnecting);
      signalingService.on('onReconnected', () => {
        void handleSignalingReconnected(gate);
      });
      signalingService.on('onClosed', handleSignalingClosed);

      // Setup multi-peer WebRTC event handlers
      trackWebRtcSubscription(multiPeerWebRTCService.on('onPeerConnected', handlePeerConnected));
      trackWebRtcSubscription(multiPeerWebRTCService.on('onPeerDisconnected', handlePeerDisconnected));
      trackWebRtcSubscription(multiPeerWebRTCService.on('onDataChannelOpen', handleDataChannelOpen));
      trackWebRtcSubscription(multiPeerWebRTCService.on('onDataChannelClose', handleDataChannelClose));

      trackWebRtcSubscription(multiPeerWebRTCService.on('onInviteUpdated', updated => {
        if (!active()) return;
        invite = updated;
        setInvite(updated);
        window.history.replaceState(window.history.state, '', invitePath(sessionId, updated));
      }));
      trackWebRtcSubscription(multiPeerWebRTCService.on('onError', (id, error) => {
        updatePeer(id, { status: 'failed', verification: 'failed', dataChannelOpen: false,
          safetyCode: null, error: error.message });
      }));

      // Setup file transfer event handlers
      multiPeerFileTransferService.on('onTransferStart', (transfer) => addTransfer(transfer));
      multiPeerFileTransferService.on('onTransferProgress', (transfer) =>
        updateTransfer(transfer.fileId, transfer)
      );
      multiPeerFileTransferService.on('onTransferComplete', (transfer) =>
        updateTransfer(transfer.fileId, transfer)
      );
      // Surface transfer errors to the user. If the transfer is already
      // tracked (mid-flight failure), attach the message to the row so
      // it renders inline. If it is not tracked yet (e.g. an incoming
      // file that we refused before showing UI for it, like a Firefox
      // OPFS SecurityError), fall back to alert() so the user actually
      // sees an explanation instead of silence.
      multiPeerFileTransferService.on('onTransferError', (fileId, error) => {
        const message = error?.message ?? 'Transfer failed';
        const tracked = useAppStore.getState().transfers.some((t) => t.fileId === fileId);
        if (tracked) {
          updateTransfer(fileId, { status: 'failed', errorMessage: message });
        } else {
          // No row to attach to; the user would otherwise see nothing.
          // alert() is intentionally crude here; without a toast system
          // it's the simplest way to make a refusal visible.
          console.error(`Transfer ${fileId} failed before UI registration:`, message);
          window.alert(`File transfer could not start:\n\n${message}`);
        }
      });

      // Join the session
      const result = await signalingService.joinSession(sessionId, invite.admission);
      if (!active() || gate !== joining) return;

      if (!result.success) {
        leave();
        // Check for rate limit error
        const errorMsg = result.error || 'Failed to join session';
        const isRateLimited = errorMsg.includes('Rate limit exceeded');
        const isLocked = errorMsg.includes('Session is locked');

        if (isRateLimited) {
          const match = errorMsg.match(/(\d+)\s*seconds?/);
          const retryAfter = match ? parseInt(match[1], 10) : 60;
          setConnection({
            status: 'error',
            error: `Too many join attempts. Please wait ${retryAfter} seconds before trying again.`
          });
        } else if (isLocked) {
          setConnection({
            status: 'error',
            error: '🔒 This session is locked. The host has prevented new people from joining.'
          });
        } else {
          setConnection({ status: 'error', error: errorMsg });
        }
        return;
      }

      configureMembership(result);
      if (!active() || gate !== joining) return;
      joining.release();

      // If there are existing peers, initiate connections to each
      if (result.existingPeers && result.existingPeers.length > 0) {
        for (const peerId of result.existingPeers) {
          if (!active() || gate !== joining) return;
          console.log('Connecting to existing peer:', peerId);
          addPeer(peerId, { status: 'connecting' });
          if (creatorIdentity || peerId === result.hostConnectionId)
            await multiPeerWebRTCService.connectToPeer(peerId);
          if (!active()) return;
        }
        updateConnectionStatus();
      }
    } catch (error) {
      if (!active() || gate !== joining) return;
      leave();
      console.error('Initialization error:', error);

      // Check for rate limit error
      const errorMsg = error instanceof Error ? error.message : 'Connection failed';
      const isRateLimited = errorMsg.includes('Rate limit exceeded');

      if (isRateLimited) {
        const match = errorMsg.match(/(\d+)\s*seconds?/);
        const retryAfter = match ? parseInt(match[1], 10) : 60;
        setConnection({
          status: 'error',
          error: `⏱️ Too many requests. Please wait ${retryAfter} seconds before trying again.`
        });
      } else {
        setConnection({
          status: 'error',
          error: errorMsg
        });
      }
    }
  };

  async function offerFiles(files: File[]) {
    const attempt = gate;
    const { broadcastMode, addQueuedFile } = useAppStore.getState();
    const sendNow = multiPeerWebRTCService.hasOpenDataChannels;
    for (const file of files) {
      if (!active() || attempt !== gate) return;
      if (!roomAllowsFileSender(signalingService.getLocalConnectionId())) {
        window.alert('Only the host can send files in this session.');
        return;
      }
      if (!sendNow || broadcastMode) addQueuedFile(file);
      if (!sendNow) continue;
      try { await multiPeerFileTransferService.broadcastFile(file); }
      catch { if (active() && attempt === gate) console.warn('Could not complete a selected file offer.'); }
    }
  }

  async function toggleLock() {
    const attempt = gate;
    const request = ++lockRequest;
    if (!active()) return;
    try {
      if (useAppStore.getState().connection.isLocked) {
        const result = await signalingService.unlockSession();
        if (active() && attempt === gate && request === lockRequest && result.success) multiPeerWebRTCService.setHostLock(false);
      } else {
        multiPeerWebRTCService.setHostLock(true);
        await signalingService.lockSession();
      }
    } catch { console.warn('Could not confirm the room lock change.'); }
  }

  function dispose(removeHostIdentity = window.location.pathname !== `/v3/s/${sessionId}`) {
    if (disposed) return;
    disposed = true;
    gate.release();
    clearTimeout(expiryTimer);
    unsubscribePolicy();
    watchPartyService.resetAcceptIncomingMedia();
    signalingService.off('onPeerJoined');
    signalingService.off('onPeerLeft');
    signalingService.off('onOffer');
    signalingService.off('onAnswer');
    signalingService.off('onIceCandidate');
    signalingService.off('onSessionLocked');
    signalingService.off('onSessionUnlocked');
    signalingService.off('onKicked');
    signalingService.off('onHostOnlySendingEnabled');
    signalingService.off('onHostOnlySendingDisabled');
    signalingService.off('onHostConnectionChanged');
    signalingService.off('onReconnecting');
    signalingService.off('onReconnected');
    signalingService.off('onClosed');
    for (const unsubscribe of webRtcUnsubscribers) unsubscribe();
    multiPeerFileTransferService.off('onTransferStart');
    multiPeerFileTransferService.off('onTransferProgress');
    multiPeerFileTransferService.off('onTransferComplete');
    multiPeerFileTransferService.off('onTransferError');
    multiPeerFileTransferService.resetRoom();
    voiceService.reset();
    cameraService.reset();
    screenShareService.reset();
    watchPartyService.reset();
    chatService.reset();
    multiPeerWebRTCService.resetRoom();
    guestIdentity?.privateKey.fill(0);
    identityForVisit = null;
    if (removeHostIdentity) forgetHost(sessionId);
    useAppStore.getState().resetConnection();
    previousBroadcasts.clear();
    void signalingService.disconnect().catch(() => console.warn('Could not finish disconnecting from signaling.'));
  }

  function leave() {
    dispose(true);
    setInvite(null);
  }

  void init();
  return { dispose, leave, offerFiles, toggleLock, kick: handleKickPeer, updateConnectionStatus, clearBroadcastRecipients: () => previousBroadcasts.clear() };
}
