import type { PeerConnectionState } from '../types';

interface PeerListProps {
  peers: Map<string, PeerConnectionState>;
  localFriendlyName?: string | null;
  onRemovePeer?: (peerId: string) => void;
  onKickPeer?: (peerId: string) => void;
  isHost?: boolean;
  hostConnectionId?: string | null;
}

const statusConfig: Record<PeerConnectionState['status'], { color: string; icon: string; label: string }> = {
  connecting: { color: 'text-yellow-400', icon: '◐', label: 'Connecting' },
  connected: { color: 'text-green-400', icon: '●', label: 'Connected' },
  disconnected: { color: 'text-gray-400', icon: '○', label: 'Disconnected' },
  failed: { color: 'text-red-400', icon: '✕', label: 'Failed' },
};

function PeerVerification({ peer }: { peer: PeerConnectionState }) {
  if (peer.verification === 'failed') return <p role="alert" className="text-xs text-red-300">{peer.error || 'Room authentication failed. Ask the host for a current invite.'}</p>;
  if (!peer.dataChannelOpen || peer.verification !== 'verified') return <p className="text-xs text-slate-400">Waiting for the host and a protected connection…</p>;
  return <>
    <p className="text-xs text-emerald-300" data-testid="peer-confirmed">Encrypted · joined by invite</p>
    {peer.safetyCode && <details className="text-xs text-slate-400">
      <summary className="cursor-pointer">Compare safety code (optional)</summary>
      <p>To check a particular person, compare this same code over a separate trusted conversation.</p>
      <code className="select-all break-all">{peer.safetyCode.match(/.{8}/g)?.join(' ')}</code>
    </details>}
  </>;
}

export function PeerList({ peers, localFriendlyName, onRemovePeer, onKickPeer, isHost, hostConnectionId }: PeerListProps) {
  const peerArray = Array.from(peers.entries());
  
  if (peerArray.length === 0 && !localFriendlyName) {
    return null;
  }

  return (
    <div className="rounded-xl border border-slate-700/50 bg-slate-900/40 p-4">
      {/* Local identity sits inline at the top of the same card so the
          peer list reads as "you, plus everyone else here" rather than
          "two stacked nested cards". */}
      {localFriendlyName && (
        <div className="mb-3">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-xs uppercase tracking-wide text-slate-500">You</span>
            <span className="text-base font-medium font-mono text-white">{localFriendlyName}</span>
            {isHost && (
              <span className="px-1.5 py-0.5 bg-amber-500/15 text-amber-300 text-xs rounded border border-amber-500/30 flex items-center gap-1">
                <span aria-hidden>👑</span><span>Host</span>
              </span>
            )}
          </div>
        </div>
      )}

      {peerArray.length > 0 && (
        <div className="mb-2 flex items-center justify-between">
          <h3 className="text-xs font-medium uppercase tracking-wide text-slate-500">
            Peers ({peerArray.filter(([_, p]) => p.status === 'connected').length}/{peerArray.length})
          </h3>
        </div>
      )}

      <div className="space-y-2">
        {peerArray.map(([peerId, state]) => {
          const config = statusConfig[state.status];
          const displayName = state.friendlyName || `Peer ${peerId.substring(0, 8)}`;
          const isPeerHost = peerId === hostConnectionId;

          return (
            <div
              key={peerId}
              data-testid="peer-verification"
              className="flex items-start justify-between gap-2 p-2.5 bg-slate-800/40 rounded-lg border border-slate-700/30"
            >
              {/* Body: name on its own line so a long hyphenated friendly
                  name ('elderberry-garnet-larch-honeysuckle') wraps at the
                  hyphens rather than every character. status text and the
                  SAS verification code each get their own row below. */}
              <div className="flex items-start gap-2 min-w-0 flex-1">
                <span className={`mt-0.5 text-base shrink-0 ${config.color}`} aria-hidden>{config.icon}</span>
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-baseline gap-1.5 min-w-0">
                    <p
                      className="text-sm text-white font-mono leading-tight"
                      style={{ overflowWrap: 'anywhere', wordBreak: 'break-word' }}
                    >
                      {displayName}
                    </p>
                    {isPeerHost && (
                      <span className="shrink-0 px-1 py-0.5 bg-amber-500/15 text-amber-300 text-[10px] rounded border border-amber-500/30">
                        👑
                      </span>
                    )}
                    {state.voiceState?.sharing && (
                      <span
                        className={`shrink-0 text-sm ${state.voiceState.muted ? 'text-slate-400' : 'text-emerald-400'}`}
                        title={state.voiceState.muted ? 'Microphone muted' : 'Speaking'}
                      >
                        {state.voiceState.muted ? '🔇' : '🎙️'}
                      </span>
                    )}
                  </div>
                  <p className={`text-xs ${config.color}`}>
                    {config.label}
                  </p>
                  <PeerVerification peer={state}/>
                </div>
              </div>

              {/* Action buttons fixed at the top-right so they never get
                  squeezed by name wrapping. */}
              <div className="flex items-center gap-1 shrink-0">
                {isHost && onKickPeer && (
                  <button
                    onClick={() => onKickPeer(peerId)}
                    className="p-1 text-slate-400 hover:text-red-400 hover:bg-red-500/15 rounded transition-colors"
                    title="Kick from session"
                  >
                    🚫
                  </button>
                )}

                {onRemovePeer && (
                  <button
                    onClick={() => onRemovePeer(peerId)}
                    className="p-1 text-slate-400 hover:text-red-400 transition-colors"
                    title="Disconnect peer"
                  >
                    ✕
                  </button>
                )}
              </div>
            </div>
          );
        })}

        {peerArray.length === 0 && (
          <p className="text-xs text-slate-500 italic">Waiting for someone to join...</p>
        )}
      </div>
    </div>
  );
}
