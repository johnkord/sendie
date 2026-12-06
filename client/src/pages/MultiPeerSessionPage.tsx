import { useEffect, useCallback, useRef, useState } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { useAppStore } from '../stores/appStore';
import { signalingService, multiPeerWebRTCService, multiPeerFileTransferService } from '../services';
import { observedRoomStage } from '../services/roomStatus';
import { enterRoom, type RemovalState } from '../services/roomSession';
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
import { invitePath, type RoomInvite } from '../services/roomInvite';

const removalMessages: Record<NonNullable<RemovalState>, string> = {
  pending: 'Removing the guest. New admissions are paused until the invite rotates.',
  delayed: 'Still waiting for the removal. New admissions are paused.',
  unconfirmed: 'Guest removal could not be confirmed. New admissions are paused for this room.',
};

export default function MultiPeerSessionPage({ initialInvite }: { initialInvite: RoomInvite }) {
  const { sessionId } = useParams<{ sessionId: string }>();
  const navigate = useNavigate();
  
  const { 
    connection, 
    peers,
    removePeer,
    transfers,
    queuedFiles,
    broadcastMode,
    autoReceive,
    removeQueuedFile,
    clearOneTimeQueuedFiles,
    clearBroadcastFiles,
    setBroadcastMode,
    setAutoReceive,
  } = useAppStore();

  const [invite, setInvite] = useState<RoomInvite | null>(initialInvite);
  const [removalState, setRemovalState] = useState<RemovalState>(null);
  const room = useRef<ReturnType<typeof enterRoom> | null>(null);
  // The route keys visits by room and host pin. Rerenders may parse a fresh invite object.
  const entryInvite = useRef(initialInvite);
  useEffect(() => {
    if (!sessionId) return;
    const visit = enterRoom(sessionId, entryInvite.current, { setInvite, setRemovalState,
      onKicked: () => navigate('/', { state: { kicked: true } }) });
    room.current = visit;
    return () => { room.current = null; visit.dispose(); };
  }, [sessionId, navigate]);

  // Session Control Actions (Host Only)
  const handleToggleLock = () => room.current?.toggleLock();

  const handleKickPeer = (peerId: string) => room.current?.kick(peerId);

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

  const handleFilesSelected = (files: File[]) => room.current?.offerFiles(files);

  const handleCancelTransfer = useCallback((fileId: string) => {
    multiPeerFileTransferService.cancelTransfer(fileId);
  }, []);

  const handleLeaveSession = useCallback(() => {
    room.current?.leave();
    navigate('/');
  }, [navigate]);

  const handleDisconnectPeer = useCallback((peerId: string) => {
    multiPeerWebRTCService.disconnectPeer(peerId);
    removePeer(peerId);
    room.current?.updateConnectionStatus();
  }, [removePeer]);

  // Toggle broadcast mode
  const handleToggleBroadcastMode = useCallback(() => {
    setBroadcastMode(!broadcastMode);
    // Reset the peers received tracking when turning on broadcast mode
    if (!broadcastMode) {
      room.current?.clearBroadcastRecipients();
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
  const canQueueFiles = connection.status === 'waiting-for-peer' && peers.size === 0 && !hostOnlyRestricted;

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
              stage={observedRoomStage(connection, peers.values(), transfers)}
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
            {removalState && (
              <div className="space-y-2 text-sm text-amber-300">
                <p role="status">{removalMessages[removalState]}</p>
                {removalState !== 'pending' && <button type="button" onClick={handleLeaveSession}
                  className="text-purple-300 underline">Return home to create a new room</button>}
              </div>
            )}
            {!removalState && (connection.status === 'waiting-for-peer' || peers.size < connection.maxPeers - 1) && sessionId && invite && !connection.isLocked && connection.status !== 'error' && (
              <SessionLink shareUrl={window.location.origin + invitePath(sessionId, invite)} />
            )}

            {(peers.size > 0 || connection.localFriendlyName) && (
              <PeerList
                peers={peers}
                localFriendlyName={connection.localFriendlyName}
                onRemovePeer={handleDisconnectPeer}
                onKickPeer={connection.isHost && !removalState ? handleKickPeer : undefined}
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
                  disabledMessage={connection.status === 'error' ? 'File selection is unavailable in this room.'
                    : hostOnlyRestricted ? 'Only the host can send files in this session' : undefined}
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
