import { useEffect, useCallback, useRef, useState } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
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
} from '../services';
import { 
  FileDropZone, 
  FileQueue,
  TransferProgress, 
  ConnectionStatusDisplay, 
  SessionLink, 
  UserHeader,
  PeerList,
  VoiceControls,
  CameraControls,
  RemoteVideos,
  ScreenShareControls,
  RemoteScreens,
  WatchPartyPanel,
  ChatPanel,
  Footer 
} from '../components';
import { diffPeerRoster } from '../services/roomReconciliation';
import { forgetHost, hostIdentity, invitePath, type RoomInvite } from '../services/roomInvite';
import { createRoomCredential, type RoomCredential } from '../services/roomCredential';

export default function MultiPeerSessionPage({ initialInvite }: { initialInvite: RoomInvite }) {
  const { sessionId } = useParams<{ sessionId: string }>();
  const navigate = useNavigate();
  
  const { 
    connection, 
    setConnection, 
    peers,
    addPeer,
    updatePeer,
    removePeer,
    transfers, 
    addTransfer, 
    updateTransfer,
    queuedFiles,
    broadcastMode,
    autoReceive,
    removeQueuedFile,
    clearOneTimeQueuedFiles,
    clearBroadcastFiles,
    setBroadcastMode,
    setAutoReceive,
  } = useAppStore();
  
  const roomLifecycleRef = useRef<symbol | null>(null);
  const initializedRef = useRef(false);
  // Track which peers have already received broadcast files
  const peersReceivedBroadcastRef = useRef<Set<string>>(new Set());
  const [invite, setInvite] = useState<RoomInvite | null>(initialInvite);
  const inviteRef = useRef(initialInvite);
  const identityRef = useRef<RoomCredential | null>(null);
  const [rotationNotice, setRotationNotice] = useState('');
  const expiryTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const endRoomLocally = useCallback(() => {
    roomLifecycleRef.current = null;
    clearTimeout(expiryTimer.current);
    multiPeerFileTransferService.resetRoom();
    multiPeerWebRTCService.resetRoom();
    voiceService.reset(); cameraService.reset(); screenShareService.reset();
    watchPartyService.reset(); chatService.reset();
    if (sessionId) forgetHost(sessionId);
    identityRef.current?.privateKey.fill(0);
    identityRef.current = null;
    setInvite(null);
    useAppStore.getState().resetConnection();
    // The hub runs LeaveSession on disconnect. Revocation never waits for its reply.
    void signalingService.disconnect().catch(error => console.warn('Could not finish disconnecting from signaling:', error));
  }, [sessionId]);
  const setRoomExpiry = useCallback((iso: string) => {
    const life = roomLifecycleRef.current;
    clearTimeout(expiryTimer.current);
    const end = Date.parse(iso);
    const stop = () => {
      if (!life || roomLifecycleRef.current !== life) return;
      endRoomLocally();
      setConnection({ sessionId: null, status: 'error', error: 'This room has expired. Create a new room to continue.' });
    };
    if (!Number.isFinite(end) || end <= Date.now()) { stop(); return; }
    // No current Sendie room lasts more than 24h; never overflow a platform timeout.
    expiryTimer.current = setTimeout(stop, Math.min(end - Date.now(), 24 * 60 * 60 * 1000));
  }, [endRoomLocally, setConnection]);

  // Set up incoming-file accept policy on mount.
  // Default: prompt the user per file; per-peer "accept all" is held in the service.
  // If the user has explicitly toggled autoReceive on, files from already-known
  // peers (status=connected) are accepted silently as a convenience.
  useEffect(() => {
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
    return () => {
      unsubscribePolicy();
      multiPeerFileTransferService.resetAcceptances();
      watchPartyService.resetAcceptIncomingMedia();
    };
  }, []);

  // Initialize connection
  useEffect(() => {
    if (!sessionId || initializedRef.current) return;
    initializedRef.current = true;
    const roomLifecycle = Symbol(sessionId);
    const previousBroadcasts = peersReceivedBroadcastRef.current;
    roomLifecycleRef.current = roomLifecycle;
    let disposed = false;
    const active = () => !disposed && roomLifecycleRef.current === roomLifecycle;
    let guestIdentity: RoomCredential | null = null;
    const webRtcUnsubscribers: Array<() => void> = [];
    const trackWebRtcSubscription = (unsubscribe: () => void) => {
      if (disposed) {
        unsubscribe();
      } else {
        webRtcUnsubscribers.push(unsubscribe);
      }
    };

    const init = async () => {
      try {
        setConnection({ status: 'connecting', sessionId });

        if (!('RTCRtpScriptTransform' in globalThis) || !crypto.subtle)
          throw new Error('This browser cannot protect room data and media. Use a supported current browser.');
        await multiPeerWebRTCService.initialize(sessionId);
        if (!active()) return;
        const creatorIdentity = hostIdentity(sessionId, inviteRef.current);
        const identity = creatorIdentity ?? (guestIdentity = await createRoomCredential());
        if (!active()) { guestIdentity?.privateKey.fill(0); return; }
        identityRef.current = identity;
        await signalingService.connect();
        if (!active()) {
          // A newer room lifecycle may now own the shared signaling service.
          // Disconnect only when no replacement lifecycle exists.
          if (roomLifecycleRef.current === null) {
            await signalingService.disconnect();
          }
          return;
        }

        // Hub events may arrive before the join result assigns the local connection ID.
        let releaseAdmission: () => void = () => {};
        const admission = new Promise<void>(resolve => { releaseAdmission = resolve; });
        trackWebRtcSubscription(releaseAdmission);
        const afterAdmission = <Args extends unknown[]>(handler: (...args: Args) => void | Promise<void>) =>
          (...args: Args) => { void admission.then(() => {
            if (!disposed && roomLifecycleRef.current === roomLifecycle) return handler(...args);
          }).catch(() => { if (!disposed) setConnection({ status: 'error', error: 'Peer negotiation failed. Rejoin this room.' }); }); };
        signalingService.on('onPeerJoined', afterAdmission(handlePeerJoined));
        signalingService.on('onPeerLeft', handlePeerLeft);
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
          void handleSignalingReconnected(roomLifecycle);
        });
        signalingService.on('onClosed', handleSignalingClosed);

        // Setup multi-peer WebRTC event handlers
        trackWebRtcSubscription(multiPeerWebRTCService.on('onPeerConnected', handlePeerConnected));
        trackWebRtcSubscription(multiPeerWebRTCService.on('onPeerDisconnected', handlePeerDisconnected));
        trackWebRtcSubscription(multiPeerWebRTCService.on('onDataChannelOpen', handleDataChannelOpen));
        trackWebRtcSubscription(multiPeerWebRTCService.on('onDataChannelClose', handleDataChannelClose));

        trackWebRtcSubscription(multiPeerWebRTCService.on('onInviteUpdated', updated => {
          if (!active()) return;
          inviteRef.current = updated;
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
        const result = await signalingService.joinSession(sessionId, inviteRef.current.admission);
        if (!active()) return;
        
        if (!result.success) {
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

        // PoC: tell the WebRTC service our own connection ID so it can
        // assign polite-peer roles deterministically. Must happen before
        // any peer connections are created.
        const localConnId = signalingService.getLocalConnectionId();
        if (localConnId) {
          if (result.isHost !== !!creatorIdentity || result.isHost !== (result.hostConnectionId === localConnId)) {
            await signalingService.disconnect();
            throw new Error('The original host tab must stay open. Ask the host to create a new room.');
          }
          multiPeerWebRTCService.setLocalConnectionId(localConnId);
          multiPeerWebRTCService.setRoomAuthority(identity, inviteRef.current, !!creatorIdentity,
            result.hostConnectionId, result.isLocked);
          setConnection({ localFriendlyName: `Peer ${localConnId.slice(0, 8)}` });
        } else throw new Error('Cannot establish this room’s local connection identity.');
        setConnection({ status: 'waiting-for-peer', isInitiator: result.isInitiator, isHost: result.isHost,
          hostConnectionId: result.hostConnectionId, maxPeers: result.maxPeers, isLocked: result.isLocked,
          isHostOnlySending: result.isHostOnlySending });
        setRoomExpiry(result.absoluteExpiresAt);
        if (roomLifecycleRef.current !== roomLifecycle) return;
        releaseAdmission();

        // If there are existing peers, initiate connections to each
        if (result.existingPeers && result.existingPeers.length > 0) {
          for (const peerId of result.existingPeers) {
            if (!active()) return;
            console.log('Connecting to existing peer:', peerId);
            addPeer(peerId, { status: 'connecting' });
            if (creatorIdentity || peerId === result.hostConnectionId)
              await multiPeerWebRTCService.connectToPeer(peerId);
            if (!active()) return;
          }
          updateConnectionStatus();
        }
      } catch (error) {
        if (!active()) return;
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

    init();

    return () => {
      // Cleanup
      disposed = true;
      clearTimeout(expiryTimer.current);
      initializedRef.current = false;
      if (roomLifecycleRef.current === roomLifecycle) {
        roomLifecycleRef.current = null;
      }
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
      identityRef.current = null;
      if (window.location.pathname !== `/v3/s/${sessionId}`) forgetHost(sessionId);
      useAppStore.getState().resetConnection();
      previousBroadcasts.clear();
      signalingService.disconnect();
    };
    // This effect owns one room lifetime. Re-running it when callback
    // identities change would disconnect a healthy room mid-session.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  // Helper to update overall connection status based on peer states
  const updateConnectionStatus = useCallback(() => {
    const connectedCount = multiPeerWebRTCService.connectedPeerCount;
    const hasOpenChannels = multiPeerWebRTCService.hasOpenDataChannels;
    
    if (connectedCount === 0) {
      setConnection({ status: 'waiting-for-peer' });
    } else if (hasOpenChannels) {
      setConnection({ status: 'connected' });
    } else {
      setConnection({ status: 'partially-connected' });
    }
  }, [setConnection]);

  // Signaling Event handlers
  const handlePeerJoined = useCallback(async (peerId: string) => {
    console.log('Peer joined:', peerId);
    addPeer(peerId, { status: 'connecting' });
    
    // Don't create an offer here - the joining peer will create offers to existing peers.
    // This prevents "glare" (both sides sending offers simultaneously).
    // We just wait for their offer.
    updateConnectionStatus();
  }, [addPeer, updateConnectionStatus]);

  const handlePeerLeft = useCallback((peerId: string) => {
    console.log('Peer left:', peerId);
    multiPeerWebRTCService.closePeerConnection(peerId);
    removePeer(peerId);
    updateConnectionStatus();
  }, [removePeer, updateConnectionStatus]);

  const handleOffer = useCallback(async (peerId: string, sdp: string) => {
    console.log('Received offer from:', peerId);

    if (!useAppStore.getState().peers.has(peerId)) return;
    await multiPeerWebRTCService.handleOffer(peerId, sdp);
  }, []);

  const handleAnswer = useCallback(async (peerId: string, sdp: string) => {
    console.log('Received answer from:', peerId);
    await multiPeerWebRTCService.handleAnswer(peerId, sdp);
  }, []);

  const handleIceCandidate = useCallback(async (
    peerId: string, 
    candidate: string, 
    sdpMid: string | null, 
    sdpMLineIndex: number | null
  ) => {
    if (useAppStore.getState().peers.has(peerId))
      await multiPeerWebRTCService.handleIceCandidate(peerId, candidate, sdpMid, sdpMLineIndex);
  }, []);

  // WebRTC Event handlers
  const handlePeerConnected = useCallback((peerId: string) => {
    console.log('Peer connected:', peerId);
    updatePeer(peerId, { status: 'connected' });
    updateConnectionStatus();
  }, [updatePeer, updateConnectionStatus]);

  const handlePeerDisconnected = useCallback((peerId: string) => {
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
  }, [updatePeer, updateConnectionStatus]);

  // The transport opens application data only after invite admission and mutual TLS.
  const dispatchPendingFilesToPeer = useCallback(async (peerId: string) => {
    const allowed = () => roomAllowsFileSender(signalingService.getLocalConnectionId());
    if (!allowed()) return;
    const { broadcastMode, clearOneTimeQueuedFiles, getBroadcastFiles, getOneTimeQueuedFiles } =
      useAppStore.getState();

    // "Is this the first verified peer in this session lifecycle?" If yes,
    // they get the one-time queued files. We answer it by checking that no
    // other open data channel currently belongs to a verified peer.
    const isFirstVerifiedPeer = multiPeerWebRTCService.getOpenChannels().every(id => id === peerId);
    const life = roomLifecycleRef.current;

    if (isFirstVerifiedPeer) {
      const oneTimeFiles = getOneTimeQueuedFiles();
      if (oneTimeFiles.length > 0) {
        clearOneTimeQueuedFiles();
        console.log(`Sending ${oneTimeFiles.length} queued files to first verified peer: ${peerId}`);
        for (const qf of oneTimeFiles) {
          if (!allowed() || roomLifecycleRef.current !== life || !multiPeerWebRTCService.isDataChannelOpen(peerId)) return;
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
    if (broadcastMode && !peersReceivedBroadcastRef.current.has(peerId)) {
      const broadcastFiles = getBroadcastFiles();
      if (broadcastFiles.length > 0) {
        console.log(`Sending ${broadcastFiles.length} broadcast files to peer: ${peerId}`);
        peersReceivedBroadcastRef.current.add(peerId);
        for (const qf of broadcastFiles) {
          if (!allowed() || roomLifecycleRef.current !== life || !multiPeerWebRTCService.isDataChannelOpen(peerId)) return;
          try {
            await multiPeerFileTransferService.sendFileToPeer(qf.file, peerId);
          } catch (error) {
            console.error('Failed to send broadcast file:', error);
          }
        }
      }
    }
  }, []);

  const handleDataChannelOpen = useCallback(async (peerId: string) => {
    console.log('Data channel opened with:', peerId);
    updatePeer(peerId, { dataChannelOpen: true, verification: 'verified', status: 'connected',
      safetyCode: multiPeerWebRTCService.getSafetyCode(peerId) ?? null, error: undefined, friendlyName: `Peer ${peerId.slice(0, 8)}` });
    updateConnectionStatus();

    await dispatchPendingFilesToPeer(peerId);
  }, [updatePeer, updateConnectionStatus, dispatchPendingFilesToPeer]);

  const handleDataChannelClose = useCallback((peerId: string) => {
    console.log('Data channel closed with:', peerId);
    updatePeer(peerId, { dataChannelOpen: false });
    updateConnectionStatus();
  }, [updatePeer, updateConnectionStatus]);

  // Session Control Event Handlers
  const handleSessionLocked = useCallback(() => {
    console.log('Session locked by host');
    setConnection({ isLocked: true });
  }, [setConnection]);

  const handleSessionUnlocked = useCallback(() => {
    console.log('Session unlocked by host');
    setConnection({ isLocked: false });
  }, [setConnection]);

  const handleKicked = useCallback(() => {
    console.log('You have been kicked from the session');
    endRoomLocally();
    navigate('/', { state: { kicked: true } });
  }, [navigate, endRoomLocally]);

  const handleHostOnlySendingEnabled = useCallback(() => {
    console.log('Host-only sending enabled');
    setConnection({ isHostOnlySending: true });
  }, [setConnection]);

  const handleHostOnlySendingDisabled = useCallback(() => {
    console.log('Host-only sending disabled');
    setConnection({ isHostOnlySending: false });
  }, [setConnection]);

  const handleHostConnectionChanged = useCallback((hostConnectionId: string | null, absoluteExpiresAt: string) => {
    multiPeerWebRTCService.changeHost(hostConnectionId);
    setConnection({ hostConnectionId });
    setRoomExpiry(absoluteExpiresAt);
  }, [setConnection, setRoomExpiry]);

  const handleSignalingReconnecting = useCallback((error: Error | null) => {
    console.warn('Signaling connection interrupted:', error);
    multiPeerFileTransferService.interruptTransfers();
    multiPeerWebRTCService.closeAllConnections();
    peersReceivedBroadcastRef.current.clear();
    setConnection({ status: 'connecting', error: null });
  }, [setConnection]);

  const handleSignalingReconnected = useCallback(async (roomLifecycle: symbol) => {
    if (!sessionId || roomLifecycleRef.current !== roomLifecycle) return;
    try {
      const result = await signalingService.joinSession(sessionId, inviteRef.current.admission);
      if (roomLifecycleRef.current !== roomLifecycle) return;
      if (!result.success) {
        throw new Error(result.error ?? 'The room no longer exists.');
      }
      setRoomExpiry(result.absoluteExpiresAt);
      if (roomLifecycleRef.current !== roomLifecycle) return;

      const localConnectionId = signalingService.getLocalConnectionId();
      if (localConnectionId) {
        multiPeerWebRTCService.setLocalConnectionId(localConnectionId);
      } else throw new Error('Could not restore the local connection identity.');
      const credential = identityRef.current;
      if (!credential) throw new Error('Room identity is no longer available.');
      const creator = !!hostIdentity(sessionId, inviteRef.current);
      if (result.isHost !== creator || result.isHost !== (result.hostConnectionId === localConnectionId))
        throw new Error('The original host tab is no longer available. Create a new room.');
      multiPeerWebRTCService.setRoomAuthority(credential, inviteRef.current, creator, result.hostConnectionId, result.isLocked);
      setConnection({
        status: 'connecting',
        error: null,
        isInitiator: result.isInitiator ?? false,
        isHost: result.isHost ?? false,
        hostConnectionId: result.hostConnectionId ?? null,
        maxPeers: result.maxPeers ?? useAppStore.getState().connection.maxPeers,
        isLocked: result.isLocked ?? false,
        isHostOnlySending: result.isHostOnlySending ?? false,
      });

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
      for (const peerId of expectedPeerIds) {
        if (roomLifecycleRef.current !== roomLifecycle) return;
        if ((creator || peerId === result.hostConnectionId) && !multiPeerWebRTCService.isDataChannelOpen(peerId)) {
          await multiPeerWebRTCService.connectToPeer(peerId);
          if (roomLifecycleRef.current !== roomLifecycle) return;
        }
      }
      updateConnectionStatus();
    } catch (error) {
      if (roomLifecycleRef.current !== roomLifecycle) return;
      const message = error instanceof Error ? error.message : 'Could not restore the room.';
      console.error('Signaling reconnect failed:', error);
      setConnection({
        status: 'error',
        error: `Could not restore this room after reconnecting: ${message}`,
      });
    }
  }, [sessionId, addPeer, removePeer, setConnection, setRoomExpiry, updateConnectionStatus]);

  const handleSignalingClosed = useCallback((error: Error | null) => {
    console.error('Signaling connection closed:', error);
    multiPeerWebRTCService.closeAllConnections();
    multiPeerFileTransferService.resetRoom();
    setConnection({
      status: 'error',
      error: 'The signaling connection closed. Reload or return home to create a new room.',
    });
  }, [setConnection]);

  // Session Control Actions (Host Only)
  const handleToggleLock = useCallback(async () => {
    try {
      if (connection.isLocked) {
        const result = await signalingService.unlockSession();
        if (!result.success) {
          console.error('Failed to unlock session:', result.error);
        } else multiPeerWebRTCService.setHostLock(false);
      } else {
        multiPeerWebRTCService.setHostLock(true);
        const result = await signalingService.lockSession();
        if (!result.success) {
          console.error('Failed to lock session:', result.error);
        }
      }
    } catch (error) {
      console.error('Failed to toggle session lock:', error);
    }
  }, [connection.isLocked]);

  const handleKickPeer = useCallback(async (peerId: string) => {
    const life = roomLifecycleRef.current;
    setRotationNotice('Removing the guest. New admissions are paused until the invite rotates.');
    const timer = setTimeout(() => {
      if (roomLifecycleRef.current === life)
        setRotationNotice('Still waiting for the removal. New admissions are paused; create a new room if the connection does not recover.');
    }, 10000);
    try {
      const complete = multiPeerWebRTCService.beginKick(peerId);
      const admission = await signalingService.kickPeer(peerId);
      if (roomLifecycleRef.current !== life) return;
      complete(admission);
      setRotationNotice('');
    } catch (error) {
      if (roomLifecycleRef.current === life) setRotationNotice(`Revocation could not be confirmed. Create a new room. ${error instanceof Error ? error.message : ''}`);
    } finally { clearTimeout(timer); }
  }, []);

  const handleToggleHostOnlySending = useCallback(async () => {
    try {
      if (connection.isHostOnlySending) {
        const result = await signalingService.disableHostOnlySending();
        if (!result.success) {
          console.error('Failed to disable host-only sending:', result.error);
        }
      } else {
        const result = await signalingService.enableHostOnlySending();
        if (!result.success) {
          console.error('Failed to enable host-only sending:', result.error);
        }
      }
    } catch (error) {
      console.error('Failed to toggle host-only sending:', error);
    }
  }, [connection.isHostOnlySending]);

  // File handling - either queue files or send immediately based on state
  const handleFilesSelected = useCallback(async (files: File[]) => {
    if (!roomAllowsFileSender(signalingService.getLocalConnectionId())) {
      window.alert('Only the host can send files in this session.');
      return;
    }
    const hasOpenChannels = multiPeerWebRTCService.hasOpenDataChannels;
    const { broadcastMode, addQueuedFile } = useAppStore.getState();
    
    // If no peers connected, queue the files
    if (!hasOpenChannels) {
      console.log(`Queueing ${files.length} files (broadcast mode: ${broadcastMode})`);
      for (const file of files) {
        addQueuedFile(file);
      }
      return;
    }

    // If broadcast mode is on, add to broadcast queue and send to all current peers
    if (broadcastMode) {
      console.log(`Adding ${files.length} files to broadcast queue and sending to current peers`);
      for (const file of files) {
        addQueuedFile(file);
        try {
          await multiPeerFileTransferService.broadcastFile(file);
        } catch (error) {
          console.error('Failed to broadcast file:', error);
        }
      }
      return;
    }

    // Normal mode: just broadcast to current peers
    for (const file of files) {
      try {
        await multiPeerFileTransferService.broadcastFile(file);
      } catch (error) {
        console.error('Failed to broadcast file:', error);
      }
    }
  }, []);

  const handleCancelTransfer = useCallback((fileId: string) => {
    multiPeerFileTransferService.cancelTransfer(fileId);
  }, []);

  const handleLeaveSession = useCallback(() => {
    endRoomLocally();
    navigate('/');
  }, [navigate, endRoomLocally]);

  const handleDisconnectPeer = useCallback((peerId: string) => {
    multiPeerWebRTCService.disconnectPeer(peerId);
    removePeer(peerId);
    updateConnectionStatus();
  }, [removePeer, updateConnectionStatus]);

  // Toggle broadcast mode
  const handleToggleBroadcastMode = useCallback(() => {
    setBroadcastMode(!broadcastMode);
    // Reset the peers received tracking when turning on broadcast mode
    if (!broadcastMode) {
      peersReceivedBroadcastRef.current.clear();
    }
  }, [broadcastMode, setBroadcastMode]);

  // Toggle auto-receive
  const handleToggleAutoReceive = useCallback(() => {
    setAutoReceive(!autoReceive);
  }, [autoReceive, setAutoReceive]);

  const connectedPeerCount = Array.from(peers.values()).filter(p => p.status === 'connected').length;
  const confirmedPeers = Array.from(peers.values()).filter(p => p.dataChannelOpen && p.verification === 'verified');
  const canShare = confirmedPeers.length > 0;
  const isConnected = connection.status === 'connected' || connection.status === 'partially-connected';

  // Phase 2: only allow sending when every open data channel is also verified.
  // An unverified peer is either mid-verification or actively failing it; in
  // either case we refuse to expose file data.
  const allOpenChannelsVerified = Array.from(peers.values())
    .filter((p) => p.dataChannelOpen)
    .every((p) => p.verification === 'verified');

  // Can't send if host-only sending is enabled and you're not the host
  const hostOnlyRestricted = connection.isHostOnlySending && !connection.isHost;
  const canSendFiles =
    isConnected
    && multiPeerWebRTCService.hasOpenDataChannels
    && allOpenChannelsVerified
    && !hostOnlyRestricted;
  // Allow queueing files when alone in session (but not if host-only restricted)
  const canQueueFiles = !canSendFiles && peers.size === 0 && !hostOnlyRestricted;

  return (
    <div className="min-h-screen p-4 md:p-6 relative">
      <UserHeader />

      <div className="mx-auto max-w-6xl pt-12">
        {/* Header bar. Sticky on desktop so the leave button + auto-receive
            toggle stay reachable while scrolling through transfers. */}
        <header className="mb-6 flex items-center justify-between gap-3">
          <h1
            className="flex items-center gap-2 text-2xl font-bold text-white cursor-pointer hover:text-slate-300 transition-colors"
            onClick={() => navigate('/')}
            title="Go to home page"
          >
            <span aria-hidden>📤</span>
            <span>Sendie</span>
          </h1>
          <div className="flex items-center gap-3">
            <label
              className="flex items-center gap-2 text-xs text-slate-400 select-none"
              title={autoReceive ? 'Auto-receive enabled' : 'Auto-receive disabled'}
            >
              <span>Auto-receive</span>
              <button
                onClick={handleToggleAutoReceive}
                className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors ${
                  autoReceive ? 'bg-emerald-500' : 'bg-slate-600'
                }`}
              >
                <span
                  className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${
                    autoReceive ? 'translate-x-5' : 'translate-x-1'
                  }`}
                />
              </button>
            </label>
            <button
              onClick={handleLeaveSession}
              className="px-3 py-1.5 rounded-md text-sm text-slate-300 hover:text-white hover:bg-white/5 transition-colors"
              title="Leave this session and return to home"
            >
              Leave session
            </button>
          </div>
        </header>

        {/* Two-column layout: sidebar (left) + main (right) on lg+.
            Single-column on mobile. The sidebar is visually quieter so
            the main column (drop zone, transfers, live screens) reads
            as the primary surface. */}
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          {/* ---------- SIDEBAR ----------
              order-2 on mobile so the primary action (drop zone in
              <main>) reads first. lg:order-1 puts it back to the left
              on desktop. The sidebar holds identity-only state
              (status, host controls, invite, peers) so it stays a
              compact column. col-span-4 / 4 leaves the main column
              the wider canvas for actions. */}
          <aside className="space-y-4 order-2 lg:order-1 lg:col-span-4">
            <ConnectionStatusDisplay
              status={connection.status}
              sessionId={connection.sessionId}
              connectedPeerCount={connectedPeerCount}
              maxPeers={connection.maxPeers}
              error={connection.error}
            />

            {/* Host controls: compact strip rather than a full card. */}
            {connection.isHost && (
              <div className="rounded-xl border border-slate-700/50 bg-slate-900/40 p-3">
                <div className="mb-2 flex items-center gap-2 text-xs font-medium text-amber-300/80 uppercase tracking-wide">
                  <span aria-hidden>👑</span>
                  <span>Host controls</span>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    onClick={handleToggleHostOnlySending}
                    className={`flex items-center justify-center gap-1.5 px-2 py-1.5 rounded-md text-xs font-medium transition-colors ${
                      connection.isHostOnlySending
                        ? 'bg-purple-500/15 text-purple-300 hover:bg-purple-500/25 border border-purple-500/30'
                        : 'bg-slate-800/60 text-slate-300 hover:bg-slate-700/60 border border-slate-700'
                    }`}
                    title={connection.isHostOnlySending ? 'Only you can send files' : 'Everyone can send files'}
                  >
                    <span aria-hidden>{connection.isHostOnlySending ? '📤' : '👥'}</span>
                    <span>{connection.isHostOnlySending ? 'Host only' : 'Everyone'}</span>
                  </button>
                  <button
                    onClick={handleToggleLock}
                    className={`flex items-center justify-center gap-1.5 px-2 py-1.5 rounded-md text-xs font-medium transition-colors ${
                      connection.isLocked
                        ? 'bg-red-500/15 text-red-300 hover:bg-red-500/25 border border-red-500/30'
                        : 'bg-slate-800/60 text-slate-300 hover:bg-slate-700/60 border border-slate-700'
                    }`}
                    title={connection.isLocked ? 'Unlock session to allow new people to join' : 'Lock session to prevent new people from joining'}
                  >
                    <span aria-hidden>{connection.isLocked ? '🔒' : '🔓'}</span>
                    <span>{connection.isLocked ? 'Locked' : 'Unlocked'}</span>
                  </button>
                </div>
              </div>
            )}

            {/* Non-host indicators when restricted. Compact pill rather
                than a full card. */}
            {!connection.isHost && connection.isLocked && (
              <div className="flex items-center gap-2 rounded-md border border-slate-700/50 bg-slate-900/40 px-3 py-2 text-xs text-slate-300">
                <span aria-hidden>🔒</span>
                <span>This session is locked by the host</span>
              </div>
            )}
            {!connection.isHost && connection.isHostOnlySending && (
              <div className="flex items-center gap-2 rounded-md border border-purple-500/30 bg-purple-500/10 px-3 py-2 text-xs text-purple-200">
                <span aria-hidden>📤</span>
                <span>Only the host can send files in this session</span>
              </div>
            )}

            {/* Session link: only while still seeking peers. */}
            {rotationNotice && <p role="status" className="text-sm text-amber-300">{rotationNotice}</p>}
            {!rotationNotice && (connection.status === 'waiting-for-peer' || peers.size < connection.maxPeers - 1) && sessionId && invite && !connection.isLocked && connection.status !== 'error' && (
              <SessionLink shareUrl={window.location.origin + invitePath(sessionId, invite)} />
            )}

            {(peers.size > 0 || connection.localFriendlyName) && (
              <PeerList
                peers={peers}
                localFriendlyName={connection.localFriendlyName}
                onRemovePeer={handleDisconnectPeer}
                onKickPeer={connection.isHost && !rotationNotice ? handleKickPeer : undefined}
                isHost={connection.isHost}
                hostConnectionId={connection.hostConnectionId}
              />
            )}
          </aside>

          {/* ---------- MAIN ----------
              col-span-8 so the main column gets the visual weight.
              min-h with flex-col so a near-empty main (just the drop
              zone) centers vertically instead of stranding the drop
              zone at the top with empty space below. The threshold is
              the typical sidebar height. */}
          <main className="space-y-6 order-1 lg:order-2 lg:col-span-8 lg:flex lg:flex-col lg:min-h-[36rem]">
            {peers.size > 0 && (
              <p className="text-sm text-slate-300" aria-live="polite">
                {canShare
                  ? `Encrypted connections: ${confirmedPeers.map(p => p.friendlyName ?? p.peerId.slice(0, 8)).join(', ')}`
                  : 'Waiting for the host to authenticate the invite. Nothing is shared yet.'}
              </p>
            )}
            {/* Live remote tiles dominate when active. */}
            {peers.size > 0 && (
              <div className="space-y-4">
                <RemoteScreens peers={peers} />
                <RemoteVideos peers={peers} />
              </div>
            )}

            {/* Active transfers are the second priority once the room
                has live activity. */}
            {transfers.length > 0 && (
              <section className="space-y-3" aria-label="Active transfers">
                <div className="flex items-baseline justify-between">
                  <h2 className="text-lg font-semibold text-white">Transfers</h2>
                  <span className="text-xs text-slate-500">
                    {transfers.length} item{transfers.length !== 1 ? 's' : ''}
                  </span>
                </div>
                {transfers.map((transfer) => (
                  <TransferProgress
                    key={transfer.fileId}
                    transfer={transfer}
                    onCancel={
                      transfer.status === 'transferring' || transfer.status === 'pending'
                        ? () => handleCancelTransfer(transfer.fileId)
                        : undefined
                    }
                  />
                ))}
              </section>
            )}

            {/* File queue surfaces ahead of the drop zone when present. */}
            {(canSendFiles || canQueueFiles || queuedFiles.length > 0) && (
              <FileQueue
                queuedFiles={queuedFiles}
                broadcastMode={broadcastMode}
                onRemoveFile={removeQueuedFile}
                onClearOneTimeFiles={clearOneTimeQueuedFiles}
                onClearBroadcastFiles={clearBroadcastFiles}
                onToggleBroadcastMode={handleToggleBroadcastMode}
              />
            )}

            {/* Drop zone: this is THE primary action of the page, so
                it gets emphasis. The wrapping div gets flex-1 so the
                empty-state hero variant grows to fill the empty main
                column instead of stranding at the top. */}
            <div className={transfers.length === 0 && peers.size === 0 ? 'lg:flex-1 lg:flex lg:items-center' : ''}>
              <div className="w-full">
                <FileDropZone
                  onFilesSelected={handleFilesSelected}
                  disabled={!canSendFiles && !canQueueFiles}
                  disabledMessage={hostOnlyRestricted ? 'Only the host can send files in this session' : undefined}
                  variant={transfers.length === 0 ? 'hero' : 'compact'}
                />

                {/* Inline help only when it adds new info that the
                    buttons don't already convey. The "all transfers
                    are E2E encrypted" line lives in the Footer; no
                    need to repeat. */}
                {connection.status === 'waiting-for-peer' && queuedFiles.length > 0 && (
                  <p className="mt-4 text-center text-sm text-slate-400">
                    Files queued. They will be offered only after a guest joins by invite over an encrypted connection.
                  </p>
                )}
              </div>
            </div>

            {/* Live-share controls grouped into a single section so they
                read as one capability ("share live media"). Lives in
                main column rather than sidebar because they are
                actions paired with file transfer, not identity. */}
            {canShare && (
              <section
                className="rounded-xl border border-slate-700/50 bg-slate-900/40 p-4 space-y-3"
                aria-label="Live sharing"
              >
                <div className="text-xs font-medium uppercase tracking-wide text-slate-400">
                  Share live media
                </div>
                <div className="flex flex-wrap items-center gap-3">
                  <VoiceControls />
                  <CameraControls />
                  <ScreenShareControls />
                </div>
              </section>
            )}

            {canShare && <WatchPartyPanel />}

            {/* Chat lives at the bottom of main; expanded panel is
                tall enough to be useful without scrolling away from
                the drop zone above. */}
            {canShare && <ChatPanel />}
          </main>
        </div>

        <Footer />
      </div>
    </div>
  );
}
