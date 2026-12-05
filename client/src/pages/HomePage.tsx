import { useState, useCallback, useEffect } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import type { SessionCreationResponse } from '../types';
import { UserHeader, Footer } from '../components';
import { isRoomToken, ROOM_PROTOCOL_VERSION } from '../services/SignalingService';
import { createHostInvite, invitePath, readInvite } from '../services/roomInvite';

/**
 * Parse rate limit error from response or error message.
 * Returns retry time in seconds if rate limited, null otherwise.
 */
function parseRateLimitError(response?: Response, error?: Error): { retryAfter: number } | null {
  // Check for HTTP 429
  if (response?.status === 429) {
    const retryAfter = response.headers.get('Retry-After');
    return { retryAfter: retryAfter ? parseInt(retryAfter, 10) : 60 };
  }
  
  // Check for SignalR rate limit message
  if (error?.message?.includes('Rate limit exceeded')) {
    const match = error.message.match(/(\d+)\s*seconds?/);
    return { retryAfter: match ? parseInt(match[1], 10) : 60 };
  }
  
  return null;
}

export default function HomePage() {
  const navigate = useNavigate();
  const location = useLocation();
  const [loading, setLoading] = useState(false);
  const [invite, setInvite] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [rateLimitRetry, setRateLimitRetry] = useState<number | null>(null);
  const [showHowItWorks, setShowHowItWorks] = useState(false);
  const [kickedMessage, setKickedMessage] = useState<string | null>(null);

  // Check if user was kicked from a session
  useEffect(() => {
    if (location.state?.kicked) {
      setKickedMessage('You have been removed from the session by the host.');
      // Clear the state so the message doesn't persist on refresh
      window.history.replaceState({}, document.title);
    }
  }, [location.state]);

  const handleCreateSession = useCallback(async () => {
    setLoading(true);
    setError(null);
    setRateLimitRetry(null);

    try {
      const response = await fetch('/api/v3/sessions', {
        method: 'POST',
      });

      const rateLimit = parseRateLimitError(response);
      if (rateLimit) {
        setRateLimitRetry(rateLimit.retryAfter);
        setError(`You're creating sessions too quickly.`);
        return;
      }

      if (!response.ok) {
        throw new Error('Failed to create session');
      }

      const session: SessionCreationResponse & { protocolVersion: number } = await response.json();
      if (session?.protocolVersion !== ROOM_PROTOCOL_VERSION || !isRoomToken(session.id) || !isRoomToken(session.secret)) {
        throw new Error('The server did not return a valid Sendie room.');
      }
      navigate(invitePath(session.id, await createHostInvite(session.id, session.secret)));
    } catch (err) {
      const rateLimit = parseRateLimitError(undefined, err instanceof Error ? err : undefined);
      if (rateLimit) {
        setRateLimitRetry(rateLimit.retryAfter);
        setError(`You're creating sessions too quickly.`);
      } else {
        setError(err instanceof Error ? err.message : 'Failed to create session');
      }
    } finally {
      setLoading(false);
    }
  }, [navigate]);

  const handleJoinSession = useCallback((e: React.FormEvent) => {
    e.preventDefault();
    setRateLimitRetry(null);
    setError(null);
    try {
      const url = new URL(invite.trim(), window.location.origin);
      if (url.origin === window.location.origin && /^\/(?:v2\/)?s\//.test(url.pathname)) {
        setInvite('');
        setError('This invitation has expired. Ask the host for a new invite link.');
        return;
      }
      if (url.origin === window.location.origin && !url.username && !url.password && !url.search &&
          /^\/v3\/s\/[A-Za-z0-9_-]{22}$/.test(url.pathname) && readInvite(url.hash)) {
        // Only JoinSession may decide whether this invite is valid. Never send
        // the pasted fragment to an HTTP lookup, a redirect or an access log.
        navigate(url.pathname + url.hash);
        return;
      }
    } catch {
      // Malformed or incomplete link; show the same actionable message.
    }
    setError('Paste the complete Sendie invite link from this server, including everything after #.');
  }, [invite, navigate]);

  return (
    <div className="min-h-screen flex flex-col items-center justify-center p-4 relative">
      <UserHeader />
      
      <div className="max-w-md w-full">
        {/* Kicked Message */}
        {kickedMessage && (
          <div className="mb-6 p-4 rounded-xl bg-red-500/10 border border-red-500/30">
            <div className="flex items-center gap-2">
              <span aria-hidden>🚫</span>
              <p className="text-red-300">{kickedMessage}</p>
            </div>
            <button
              onClick={() => setKickedMessage(null)}
              className="mt-2 text-sm text-red-400 hover:text-red-300"
            >
              Dismiss
            </button>
          </div>
        )}

        {/* Logo and Title */}
        <div className="text-center mb-8">
          <h1 className="text-5xl font-bold text-white mb-2">
            <span aria-hidden>📤</span> Sendie
          </h1>
          <p className="text-xl text-slate-300">
            Private P2P Collaboration Rooms
          </p>
          <p className="text-slate-500 mt-2">
            Create a room and share a private invite. Guests just open the link.
          </p>
        </div>

        {/* Create Session Button */}
        <button
          onClick={handleCreateSession}
          disabled={loading}
          className={`
            w-full py-4 px-6 rounded-xl font-semibold text-lg
            transition-all duration-200
            ${loading
              ? 'bg-slate-700 cursor-not-allowed text-slate-400'
              : 'bg-purple-600 hover:bg-purple-700 hover:scale-[1.02] active:scale-[0.98] text-white shadow-lg shadow-purple-500/25'
            }
          `}
        >
          {loading ? 'Creating...' : 'Create new session'}
        </button>

        {/* Divider */}
        <div className="flex items-center gap-4 my-6">
          <div className="flex-1 h-px bg-slate-700/60" />
          <span className="text-slate-500 text-sm">or</span>
          <div className="flex-1 h-px bg-slate-700/60" />
        </div>

        {/* Join Session Form */}
        <form onSubmit={handleJoinSession} className="space-y-3">
          <input
            type="text"
            value={invite}
            onChange={(e) => setInvite(e.target.value)}
            aria-label="Sendie invite link"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            placeholder="Paste the complete invite link"
            disabled={loading}
            className={`
              w-full px-4 py-3 rounded-xl
              bg-slate-900/50 border border-slate-700/60
              text-white placeholder-slate-500
              focus:outline-none focus:border-purple-500
              transition-colors
              ${loading ? 'opacity-50 cursor-not-allowed' : ''}
            `}
          />
          
          <button
            type="submit"
            disabled={loading || !invite.trim()}
            className={`
              w-full py-3 px-6 rounded-xl font-medium
              transition-all duration-200
              ${loading || !invite.trim()
                ? 'bg-slate-800/50 text-slate-500 cursor-not-allowed border border-slate-700/40'
                : 'bg-slate-800 hover:bg-slate-700 text-white border border-slate-700'
              }
            `}
          >
            Join session
          </button>
        </form>

        {/* Error Message */}
        {error && (
          <div className="mt-4 p-4 bg-red-500/10 border border-red-500/30 rounded-lg">
            <div className="flex items-start gap-3">
              <span className="text-red-400 text-xl">{rateLimitRetry ? '⏱️' : '⚠️'}</span>
              <div>
                <p className="text-red-400 font-medium">{error}</p>
                {rateLimitRetry && (
                  <p className="text-red-400/70 text-sm mt-1">
                    Please wait {rateLimitRetry < 60 
                      ? `${rateLimitRetry} seconds` 
                      : rateLimitRetry < 3600
                        ? `${Math.ceil(rateLimitRetry / 60)} minutes`
                        : `${Math.ceil(rateLimitRetry / 3600)} hour${Math.ceil(rateLimitRetry / 3600) > 1 ? 's' : ''}`
                    } before trying again.
                  </p>
                )}
              </div>
            </div>
          </div>
        )}

        {/* Features */}
        <div className="mt-12 grid grid-cols-3 gap-4 text-center">
          <div className="p-3">
            <div className="text-2xl mb-1" aria-hidden>🔒</div>
            <p className="text-xs text-slate-400">End-to-end encrypted</p>
          </div>
          <div className="p-3">
            <div className="text-2xl mb-1" aria-hidden>🚀</div>
            <p className="text-xs text-slate-400">No server upload limit</p>
          </div>
          <div className="p-3">
            <div className="text-2xl mb-1" aria-hidden>👥</div>
            <p className="text-xs text-slate-400">Up to 10 peers</p>
          </div>
        </div>

        {/* How it works toggle */}
        <div className="mt-8">
          <button
            onClick={() => setShowHowItWorks(!showHowItWorks)}
            className="w-full text-center text-gray-500 hover:text-gray-300 text-sm transition-colors flex items-center justify-center gap-1"
          >
            How does it work?
            <span className={`transition-transform ${showHowItWorks ? 'rotate-180' : ''}`}>▼</span>
          </button>
          
          {showHowItWorks && (
            <div className="mt-4 p-4 bg-gray-800/50 rounded-xl border border-gray-700 text-sm text-gray-300 space-y-3">
              <p>
                <strong className="text-white">Files never touch our servers.</strong> When you create a session and share the link, 
                Sendie establishes direct peer-to-peer connections between browsers using WebRTC.
              </p>
              <p>
                <strong className="text-white">Treat invitations as private.</strong> Anyone with the complete link can
                request admission. Removing a peer invalidates the old invite for everyone.
              </p>
              <p>
                <strong className="text-white">No codes to type.</strong> The link identifies the host, whose browser
                introduces room members to each other. An optional safety code is available if you want to check a particular person.
              </p>
            </div>
          )}
        </div>

        <Footer />
      </div>
    </div>
  );
}
