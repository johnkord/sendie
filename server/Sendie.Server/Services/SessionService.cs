using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text;
using Sendie.Server.Models;

namespace Sendie.Server.Services;

public class SessionService : ISessionService, IDisposable
{
    // Keep the invite grant outside mutable TTL/roster snapshots: a stale
    // metadata update must never be able to restore a revoked invitation.
    private sealed class Admission(byte[] hash)
    {
        public readonly SemaphoreSlim Order = new(1);
        public byte[] Hash = hash;
    }
    private readonly ConcurrentDictionary<string, Admission> _admissions = new();
    private readonly ConcurrentDictionary<string, Session> _sessions = new();
    private readonly ConcurrentDictionary<string, List<Peer>> _sessionPeers = new();
    private readonly record struct Membership(string Room, string? UserId);
    private readonly ConcurrentDictionary<string, Membership> _membershipByConnection = new();
    // Per-session set of canonicalized connection-pair tuples. Using
    // ConcurrentDictionary as a set so concurrent writers cannot corrupt
    // internal state (HashSet is not thread-safe).
    private readonly ConcurrentDictionary<string, ConcurrentDictionary<(string A, string B), byte>> _pairs = new();
    private readonly TimeProvider _clock;
    private readonly ITimer _cleanupTimer;
    private DateTime UtcNow => _clock.GetUtcNow().UtcDateTime;
    private readonly ILogger<SessionService>? _logger;
    // Rooms and their HMAC key all expire when this process exits.
    private readonly byte[] _secretPepper;

    // Session TTL configuration
    private readonly TimeSpan _baseTtl = TimeSpan.FromMinutes(30);
    private readonly TimeSpan _absoluteMaxTtlHostConnected = TimeSpan.FromHours(24);    // 24 hours when host is connected
    private readonly TimeSpan _absoluteMaxTtlHostDisconnected = TimeSpan.FromHours(4);  // 4 hours when host is disconnected
    private readonly TimeSpan _hostGracePeriod = TimeSpan.FromMinutes(30);              // Grace period after host disconnects
    private readonly TimeSpan _emptyTimeout = TimeSpan.FromMinutes(5);

    public SessionService(ILogger<SessionService> logger) : this(logger, RandomNumberGenerator.GetBytes(32))
    {
    }

    // Test-friendly constructor: deterministic pepper provided by the test
    // so we don't have to wire Data Protection into unit tests. Public so
    // the test project (no InternalsVisibleTo on this assembly) can reach it.
    // Do not call from production code; the DI-friendly ctor above does.
    public SessionService(ILogger<SessionService>? logger, byte[] testPepper, TimeProvider? clock = null)
    {
        _logger = logger;
        _secretPepper = testPepper;
        _clock = clock ?? TimeProvider.System;
        _cleanupTimer = _clock.CreateTimer(CleanupExpiredSessions, null, TimeSpan.FromMinutes(1), TimeSpan.FromMinutes(1));
    }

    public const int DefaultMaxPeers = 10;
    public const int AbsoluteMaxPeers = 10;

    public SessionCreationResponse CreateSession(string creatorUserId, int maxPeers = DefaultMaxPeers)
    {
        // Clamp maxPeers to valid range
        maxPeers = Math.Clamp(maxPeers, 2, AbsoluteMaxPeers);

        var id = GenerateUrlSafeRandom(16);
        // 16 random bytes (128 bits) of secret material. URL-safe base64,
        // exactly 22 chars after stripping padding — same shape as the ID.
        var secret = GenerateUrlSafeRandom(16);
        var secretHash = ComputeSecretHashBytes(id, secret);
        var now = UtcNow;

        // Session starts with host-disconnected TTL; will extend to 24h when host joins
        var session = new Session(
            Id: id,
            CreatedAt: now,
            ExpiresAt: now.Add(_baseTtl),
            AbsoluteExpiresAt: now.Add(_absoluteMaxTtlHostDisconnected),  // Will be extended when host connects
            MaxPeers: maxPeers,
            IsLocked: false,
            CreatorUserId: creatorUserId,  // Set at creation time from authenticated user
            IsHostConnected: false,
            HostLastSeen: null
        );

        _sessions[id] = session;
        _sessionPeers[id] = new List<Peer>();
        _admissions[id] = new Admission(secretHash);

        _logger?.LogInformation("Session {SessionId} created by user {UserId}, initial absolute max: {MaxTtl}h",
            id, creatorUserId, _absoluteMaxTtlHostDisconnected.TotalHours);

        return new SessionCreationResponse(
            Id: id,
            Secret: secret,
            CreatedAt: session.CreatedAt,
            ExpiresAt: session.ExpiresAt,
            AbsoluteExpiresAt: session.AbsoluteExpiresAt,
            MaxPeers: session.MaxPeers,
            PeerCount: 0,
            IsLocked: session.IsLocked,
            IsHostOnlySending: session.IsHostOnlySending);
    }

    public bool ValidateSecret(string sessionId, string? candidateSecret)
    {
        return RoomProtocol.IsToken(candidateSecret) && _admissions.TryGetValue(sessionId, out var grant) &&
            CryptographicOperations.FixedTimeEquals(grant.Hash, ComputeSecretHashBytes(sessionId, candidateSecret!));
    }

    public async Task<T> InRoomAsync<T>(string sessionId, T missing, Func<Task<T>> operation)
    {
        if (!_admissions.TryGetValue(sessionId, out var grant)) return missing;
        await grant.Order.WaitAsync();
        try
        {
            return GetSession(sessionId) is null ? missing : await operation();
        }
        finally
        {
            grant.Order.Release();
        }
    }

    // Called inside InRoomAsync together with removal and targeted delivery.
    public string RotateInvite(string sessionId)
    {
        var secret = GenerateUrlSafeRandom(16);
        _admissions[sessionId].Hash = ComputeSecretHashBytes(sessionId, secret);
        return secret;
    }

    private byte[] ComputeSecretHashBytes(string sessionId, string secret)
    {
        // HMAC-SHA256 keyed on the pepper, message = sessionId || "|" || secret.
        // Including the session ID prevents a hash collision across sessions
        // from being exploitable as a cross-session secret.
        using var hmac = new HMACSHA256(_secretPepper);
        var data = Encoding.UTF8.GetBytes(sessionId + "|" + secret);
        return hmac.ComputeHash(data);
    }

    private static string GenerateUrlSafeRandom(int byteCount)
    {
        var bytes = RandomNumberGenerator.GetBytes(byteCount);
        return Convert.ToBase64String(bytes)
            .Replace("+", "-")
            .Replace("/", "_")
            .TrimEnd('=');
    }

    public Session? GetSession(string id)
    {
        if (_sessions.TryGetValue(id, out var session))
        {
            var now = UtcNow;

            // Calculate the effective absolute max based on host connection state
            var effectiveAbsoluteMax = GetEffectiveAbsoluteMax(session);

            // Active pairs may renew the idle timeout, never the absolute lifetime.
            if (now >= effectiveAbsoluteMax)
            {
                RemoveSession(id);
                return null;
            }
            if (session.ConnectedPeerPairs > 0)
            {
                // Session is "alive" - extend TTL automatically
                var newExpiry = now.Add(_baseTtl);
                // But don't exceed effective absolute max
                if (newExpiry > effectiveAbsoluteMax)
                {
                    newExpiry = effectiveAbsoluteMax;
                }

                var extended = session with
                {
                    ExpiresAt = newExpiry,
                    AbsoluteExpiresAt = effectiveAbsoluteMax,
                    EmptySince = null
                };
                _sessions[id] = extended;

                var peerCount = _sessionPeers.TryGetValue(id, out var peers) ? peers.Count : 0;
                return extended with { PeerCount = peerCount };
            }

            // Check normal expiration
            if (session.ExpiresAt < now)
            {
                RemoveSession(id);
                return null;
            }

            // Update the stored absolute max if it changed
            if (session.AbsoluteExpiresAt != effectiveAbsoluteMax)
            {
                _sessions[id] = session with { AbsoluteExpiresAt = effectiveAbsoluteMax };
            }

            var count = _sessionPeers.TryGetValue(id, out var p) ? p.Count : 0;
            return session with { PeerCount = count, AbsoluteExpiresAt = effectiveAbsoluteMax };
        }
        return null;
    }

    /// <summary>
    /// Calculates the effective absolute maximum expiration based on host connection state.
    /// - Host connected: 24 hours from session creation
    /// - Host disconnected: grace period from HostLastSeen, or 4 hours from creation
    /// </summary>
    private DateTime GetEffectiveAbsoluteMax(Session session)
    {
        if (session.IsHostConnected)
        {
            // Host is connected - use 24-hour max from creation time
            return session.CreatedAt.Add(_absoluteMaxTtlHostConnected);
        }
        else if (session.HostLastSeen.HasValue)
        {
            // Host was connected but left - use grace period from when they left
            var graceExpiry = session.HostLastSeen.Value.Add(_hostGracePeriod);
            var originalMax = session.CreatedAt.Add(_absoluteMaxTtlHostDisconnected);

            // Use the later of: grace period expiry or original 4-hour max
            // This prevents the session from expiring sooner than expected if host leaves early
            var deadline = graceExpiry > originalMax ? graceExpiry : originalMax;
            var hardLimit = session.CreatedAt.Add(_absoluteMaxTtlHostConnected);
            return deadline < hardLimit ? deadline : hardLimit;
        }
        else
        {
            // Host never connected - use standard 4-hour max
            return session.CreatedAt.Add(_absoluteMaxTtlHostDisconnected);
        }
    }

    public bool SessionExists(string id)
    {
        return GetSession(id) != null;
    }

    public Peer? AddPeerToSession(string sessionId, string connectionId)
    {
        return AddPeerToSessionInternal(sessionId, connectionId, null);
    }

    /// <summary>
    /// Adds a peer to a session with an optional user ID for tracking authenticated users.
    /// </summary>
    public Peer? AddPeerToSession(string sessionId, string connectionId, string? userId)
    {
        return AddPeerToSessionInternal(sessionId, connectionId, userId);
    }

    private Peer? AddPeerToSessionInternal(string sessionId, string connectionId, string? userId)
    {
        if (!_sessionPeers.TryGetValue(sessionId, out var peers)) return null;

        Peer peer;
        lock (peers)
        {
            if (!_sessions.TryGetValue(sessionId, out var session)) return null;
            var now = UtcNow;
            if (GetEffectiveAbsoluteMax(session) <= now ||
                (session.ConnectedPeerPairs == 0 && session.ExpiresAt < now))
            {
                RemoveSession(sessionId);
                return null;
            }

            if (peers.Count >= session.MaxPeers) return null;
            var isInitiator = peers.Count == 0;
            if (!isInitiator && session.IsLocked) return null;
            if (!_membershipByConnection.TryAdd(connectionId, new Membership(sessionId, userId))) return null;
            peer = new Peer(connectionId, sessionId, isInitiator);
            peers.Add(peer);
            ExtendSession(sessionId);
            ClearSessionEmpty(sessionId);
        }

        return peer;
    }

    public void RemovePeerFromSession(string sessionId, string connectionId)
    {
        if (_sessionPeers.TryGetValue(sessionId, out var peers))
        {
            lock (peers)
            {
                if (peers.RemoveAll(p => p.ConnectionId == connectionId) == 0) return;
                ForgetConnection(sessionId, connectionId);
                ReleaseConnection(sessionId, connectionId);

                // Check if session is now empty
                if (peers.Count == 0)
                {
                    MarkSessionEmpty(sessionId);
                }
            }
        }
    }

    public List<Peer> GetPeersInSession(string sessionId)
    {
        if (_sessionPeers.TryGetValue(sessionId, out var peers))
        {
            lock (peers)
            {
                return peers.ToList();
            }
        }
        return new List<Peer>();
    }

    public Peer? GetPeerByConnectionId(string connectionId)
    {
        if (!_membershipByConnection.TryGetValue(connectionId, out var membership) ||
            !_sessionPeers.TryGetValue(membership.Room, out var peers)) return null;

        // The index locates the roster. Only current membership under its lock authorizes a peer.
        lock (peers)
        {
            if (!_sessions.TryGetValue(membership.Room, out var session)) return null;
            var now = UtcNow;
            if (GetEffectiveAbsoluteMax(session) <= now ||
                (session.ConnectedPeerPairs == 0 && session.ExpiresAt < now))
            {
                RemoveSession(membership.Room);
                return null;
            }
            foreach (var peer in peers)
                if (peer.ConnectionId == connectionId) return peer;
        }
        return null;
    }

    public int GetMaxPeersForSession(string sessionId)
    {
        if (_sessions.TryGetValue(sessionId, out var session))
        {
            return session.MaxPeers;
        }
        return DefaultMaxPeers;
    }

    public void ExtendSession(string sessionId)
    {
        if (_sessions.TryGetValue(sessionId, out var session))
        {
            var effectiveAbsoluteMax = GetEffectiveAbsoluteMax(session);
            var newExpiry = UtcNow.Add(_baseTtl);
            // Don't exceed effective absolute maximum
            if (newExpiry > effectiveAbsoluteMax)
            {
                newExpiry = effectiveAbsoluteMax;
            }

            _sessions[sessionId] = session with
            {
                ExpiresAt = newExpiry,
                AbsoluteExpiresAt = effectiveAbsoluteMax,
                EmptySince = null // Clear empty timer when extending
            };
        }
    }

    public void MarkSessionEmpty(string sessionId)
    {
        if (_sessions.TryGetValue(sessionId, out var session))
        {
            // Only mark empty if not already marked and no active P2P connections
            if (session.EmptySince == null && session.ConnectedPeerPairs == 0)
            {
                var now = UtcNow;
                var emptyExpiry = now.Add(_emptyTimeout);
                // Use the earlier of empty expiry or current expiry
                var newExpiry = emptyExpiry < session.ExpiresAt ? emptyExpiry : session.ExpiresAt;

                _sessions[sessionId] = session with
                {
                    ExpiresAt = newExpiry,
                    EmptySince = now
                };
            }
        }
    }

    public void ClearSessionEmpty(string sessionId)
    {
        if (_sessions.TryGetValue(sessionId, out var session))
        {
            if (session.EmptySince != null)
            {
                // Restore TTL when session becomes non-empty
                var newExpiry = UtcNow.Add(_baseTtl);
                if (newExpiry > session.AbsoluteExpiresAt)
                {
                    newExpiry = session.AbsoluteExpiresAt;
                }

                _sessions[sessionId] = session with
                {
                    ExpiresAt = newExpiry,
                    EmptySince = null
                };
            }
        }
    }

    public void RecordPair(string sessionId, string connectionA, string connectionB)
    {
        if (string.IsNullOrEmpty(connectionA) || string.IsNullOrEmpty(connectionB)) return;
        if (connectionA == connectionB) return;
        if (!_sessions.ContainsKey(sessionId)) return;

        var canonical = string.CompareOrdinal(connectionA, connectionB) <= 0
            ? (connectionA, connectionB)
            : (connectionB, connectionA);
        var bucket = _pairs.GetOrAdd(sessionId, _ => new ConcurrentDictionary<(string A, string B), byte>());
        var added = bucket.TryAdd(canonical, 0);

        // Refresh the count exposed on the Session record.
        SyncPairCount(sessionId);

        if (added)
        {
            ExtendSession(sessionId);
        }
    }

    public void ForgetPair(string sessionId, string connectionA, string connectionB)
    {
        if (!_pairs.TryGetValue(sessionId, out var bucket)) return;
        var canonical = string.CompareOrdinal(connectionA, connectionB) <= 0
            ? (connectionA, connectionB)
            : (connectionB, connectionA);
        bucket.TryRemove(canonical, out _);
        SyncPairCount(sessionId);
    }

    public void ForgetConnection(string sessionId, string connectionId)
    {
        if (!_pairs.TryGetValue(sessionId, out var bucket)) return;
        foreach (var key in bucket.Keys)
        {
            if (key.A == connectionId || key.B == connectionId)
            {
                bucket.TryRemove(key, out _);
            }
        }
        SyncPairCount(sessionId);
    }

    private void SyncPairCount(string sessionId)
    {
        var count = _pairs.TryGetValue(sessionId, out var bucket) ? bucket.Count : 0;
        // Only update if the session still exists. AddOrUpdate would resurrect
        // a deleted session record with a null value, which then surfaces as
        // a NullReferenceException in callers reading session fields.
        if (!_sessions.TryGetValue(sessionId, out var existing)) return;
        var updated = existing with { ConnectedPeerPairs = count };
        _sessions.TryUpdate(sessionId, updated, existing);
        // If TryUpdate fails because the value changed, the next read of
        // _sessions will pick up the latest version which will be re-synced
        // by the next Record/Forget call. Acceptable convergence for a count.
    }

    // Called under the owning roster lock, before another room may claim the connection.
    private void ReleaseConnection(string room, string connectionId)
    {
        if (_membershipByConnection.TryGetValue(connectionId, out var membership) && membership.Room == room)
            _membershipByConnection.TryRemove(new KeyValuePair<string, Membership>(connectionId, membership));
    }

    private void RemoveSession(string id)
    {
        if (!_sessionPeers.TryGetValue(id, out var peers)) return;
        lock (peers)
        {
            _sessions.TryRemove(id, out _);
            foreach (var peer in peers) ReleaseConnection(id, peer.ConnectionId);
            peers.Clear();
            _sessionPeers.TryRemove(id, out _);
            _pairs.TryRemove(id, out _);
            _admissions.TryRemove(id, out _);
        }
    }

    private void CleanupExpiredSessions(object? state)
    {
        var now = UtcNow;
        foreach (var (id, grant) in _admissions)
        {
            if (!grant.Order.Wait(0)) continue;
            try
            {
                if (_sessions.TryGetValue(id, out var session) &&
                    (GetEffectiveAbsoluteMax(session) <= now || (session.ConnectedPeerPairs == 0 && session.ExpiresAt < now)))
                    RemoveSession(id);
            }
            finally
            {
                grant.Order.Release();
            }
        }
    }

    public void Dispose() => _cleanupTimer.Dispose();

    // ============================================
    // Session Control (Host Powers)
    // ============================================

    public bool IsSessionCreator(string sessionId, string? userId)
    {
        if (string.IsNullOrEmpty(userId))
            return false;

        if (_sessions.TryGetValue(sessionId, out var session))
        {
            return session.CreatorUserId == userId;
        }
        return false;
    }

    public bool LockSession(string sessionId, string? userId)
    {
        if (string.IsNullOrEmpty(userId))
            return false;

        // Atomic compare-and-set so concurrent admin actions cannot lose updates.
        while (_sessions.TryGetValue(sessionId, out var session))
        {
            if (session.CreatorUserId != userId) return false;
            if (session.IsLocked) return true;
            var updated = session with { IsLocked = true };
            if (_sessions.TryUpdate(sessionId, updated, session)) return true;
        }
        return false;
    }

    public bool UnlockSession(string sessionId, string? userId)
    {
        if (string.IsNullOrEmpty(userId))
            return false;

        while (_sessions.TryGetValue(sessionId, out var session))
        {
            if (session.CreatorUserId != userId) return false;
            if (!session.IsLocked) return true;
            var updated = session with { IsLocked = false };
            if (_sessions.TryUpdate(sessionId, updated, session)) return true;
        }
        return false;
    }

    public bool IsSessionLocked(string sessionId)
    {
        if (_sessions.TryGetValue(sessionId, out var session))
        {
            return session.IsLocked;
        }
        return false;
    }

    public string? GetSessionCreatorUserId(string sessionId)
    {
        if (_sessions.TryGetValue(sessionId, out var session))
        {
            return session.CreatorUserId;
        }
        return null;
    }

    /// <summary>
    /// Gets the current ConnectionId of the session host (if they're connected).
    /// Returns null if the host is not currently in the session.
    /// </summary>
    public string? GetHostConnectionId(string sessionId)
    {
        if (!_sessions.TryGetValue(sessionId, out var session))
            return null;

        var creatorUserId = session.CreatorUserId;
        if (string.IsNullOrEmpty(creatorUserId))
            return null;

        // Find the connection ID that belongs to the creator
        if (_sessionPeers.TryGetValue(sessionId, out var peers))
        {
            lock (peers)
            {
                foreach (var peer in peers)
                {
                    if (_membershipByConnection.TryGetValue(peer.ConnectionId, out var member) &&
                        member.Room == sessionId && member.UserId == creatorUserId)
                    {
                        return peer.ConnectionId;
                    }
                }
            }
        }

        return null;
    }

    public bool EnableHostOnlySending(string sessionId, string? userId)
    {
        if (string.IsNullOrEmpty(userId))
            return false;

        while (_sessions.TryGetValue(sessionId, out var session))
        {
            if (session.CreatorUserId != userId) return false;
            if (session.IsHostOnlySending) return true;
            var updated = session with { IsHostOnlySending = true };
            if (_sessions.TryUpdate(sessionId, updated, session)) return true;
        }
        return false;
    }

    public bool DisableHostOnlySending(string sessionId, string? userId)
    {
        if (string.IsNullOrEmpty(userId))
            return false;

        while (_sessions.TryGetValue(sessionId, out var session))
        {
            if (session.CreatorUserId != userId) return false;
            if (!session.IsHostOnlySending) return true;
            var updated = session with { IsHostOnlySending = false };
            if (_sessions.TryUpdate(sessionId, updated, session)) return true;
        }
        return false;
    }

    public bool IsHostOnlySending(string sessionId)
    {
        if (_sessions.TryGetValue(sessionId, out var session))
        {
            return session.IsHostOnlySending;
        }
        return false;
    }

    // ============================================
    // Host Presence Tracking (for 24-hour session persistence)
    // ============================================

    /// <summary>
    /// Checks if the host (session creator) is currently connected to the session.
    /// </summary>
    public bool IsHostCurrentlyConnected(string sessionId)
    {
        if (_sessions.TryGetValue(sessionId, out var session))
        {
            return session.IsHostConnected;
        }
        return false;
    }

    /// <summary>
    /// Updates the host connection state when a peer joins or leaves.
    /// This affects the session's TTL - 24 hours when host is connected, shorter when disconnected.
    /// </summary>
    public void UpdateHostConnectionState(string sessionId, string connectionId, string? userId, bool isConnecting)
    {
        if (string.IsNullOrEmpty(userId))
            return;

        if (!_sessions.TryGetValue(sessionId, out var session))
            return;

        // Only the creator's connection affects host presence
        if (session.CreatorUserId != userId)
            return;

        // A second tab of the creator may still be admitted after this one leaves.
        if (!isConnecting && GetHostConnectionId(sessionId) != null) return;

        var now = UtcNow;

        if (isConnecting)
        {
            // Host is connecting - extend to 24-hour TTL
            var newAbsoluteMax = session.CreatedAt.Add(_absoluteMaxTtlHostConnected);
            var newExpiry = now.Add(_baseTtl);
            if (newExpiry > newAbsoluteMax)
            {
                newExpiry = newAbsoluteMax;
            }

            _sessions[sessionId] = session with
            {
                IsHostConnected = true,
                HostLastSeen = now,
                AbsoluteExpiresAt = newAbsoluteMax,
                ExpiresAt = newExpiry
            };

            _logger?.LogInformation(
                "Host connected to session {SessionId}. TTL extended to 24 hours (absolute max: {AbsoluteMax})",
                sessionId, newAbsoluteMax);
        }
        else
        {
            // Host is disconnecting - record last seen time and recalculate TTL
            var disconnected = session with { IsHostConnected = false, HostLastSeen = now };
            var newAbsoluteMax = GetEffectiveAbsoluteMax(disconnected);
            _sessions[sessionId] = disconnected with { AbsoluteExpiresAt = newAbsoluteMax };

            _logger?.LogInformation(
                "Host disconnected from session {SessionId}. Absolute max: {AbsoluteMax}", sessionId, newAbsoluteMax);
        }
    }
}
