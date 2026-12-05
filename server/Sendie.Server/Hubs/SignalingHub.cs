using Microsoft.AspNetCore.SignalR;
using Sendie.Server.Models;
using Sendie.Server.Services;

namespace Sendie.Server.Hubs;

// Guests need no account. Signaling admission alone never grants peer content.
public sealed class SignalingHub(ISessionService sessions, IRateLimiterService limits) : Hub
{
    private string ConnectionId => Context.ConnectionId;
    private string? DiscordId => Context.User?.FindFirst("urn:discord:id")?.Value;
    private static readonly JoinSessionResponse InvalidInvite = new(false, "Invalid or expired invitation");
    private static readonly ControlResult NotMember = new(false, "Not in a session");
    public sealed record ControlResult(bool Success, string? Error = null, string? Admission = null);

    private string? LimitError(RateLimitPolicy policy, string? key = null)
    {
        var result = limits.IsAllowed(key ?? ConnectionId, policy);
        return result.IsAllowed ? null : $"Rate limit exceeded. Try again in {result.RetryAfter.TotalSeconds:F0} seconds.";
    }

    public Task<JoinSessionResponse> JoinSession(string sessionId, string? secret, int protocolVersion)
    {
        var rateError = LimitError(RateLimitPolicy.SessionJoin, Context.GetHttpContext()?.Connection.RemoteIpAddress?.ToString());
        if (rateError != null) return Task.FromResult(new JoinSessionResponse(false, rateError));
        if (protocolVersion != RoomProtocol.Version)
            return Task.FromResult(new JoinSessionResponse(false, "This room requires a current Sendie invite"));
        if (!RoomProtocol.IsToken(sessionId) || !RoomProtocol.IsToken(secret)) return Task.FromResult(InvalidInvite);

        return sessions.InRoomAsync(sessionId, InvalidInvite, async () =>
        {
            if (!sessions.ValidateSecret(sessionId, secret)) return InvalidInvite;
            var peer = sessions.GetPeerByConnectionId(ConnectionId);
            if (peer != null && peer.SessionId != sessionId)
                return new JoinSessionResponse(false, "Already joined another session");

            var isNew = peer == null;
            if (isNew)
            {
                if (sessions.IsSessionLocked(sessionId)) return new JoinSessionResponse(false, "Session is locked");
                peer = sessions.AddPeerToSession(sessionId, ConnectionId, DiscordId);
                if (peer == null) return new JoinSessionResponse(false, "Session not found or full");
            }
            // Idempotent for stateful reconnect, including an already-locked room.
            await Groups.AddToGroupAsync(ConnectionId, sessionId);
            sessions.UpdateHostConnectionState(sessionId, ConnectionId, DiscordId, isConnecting: true);
            if (isNew) await Clients.OthersInGroup(sessionId).SendAsync("OnPeerJoined", ConnectionId);
            var host = sessions.GetHostConnectionId(sessionId);
            var session = sessions.GetSession(sessionId);
            if (session == null) return InvalidInvite;
            await Clients.Group(sessionId).SendAsync("OnHostConnectionChanged", host, session.AbsoluteExpiresAt);
            return new JoinSessionResponse(true, IsInitiator: peer!.IsInitiator,
                ExistingPeers: sessions.GetPeersInSession(sessionId).Select(p => p.ConnectionId).Where(id => id != ConnectionId).ToArray(),
                IsHost: host == ConnectionId, HostConnectionId: host, MaxPeers: session.MaxPeers,
                IsLocked: session.IsLocked, IsHostOnlySending: session.IsHostOnlySending, AbsoluteExpiresAt: session.AbsoluteExpiresAt);
        });
    }

    private Task<T> WithMember<T>(T missing, Func<Peer, Task<T>> operation)
    {
        var peer = sessions.GetPeerByConnectionId(ConnectionId);
        if (peer == null) return Task.FromResult(missing);
        return sessions.InRoomAsync(peer.SessionId, missing, () =>
            // A kick or disconnect may have won while this invocation was queued.
            sessions.GetPeerByConnectionId(ConnectionId) == peer ? operation(peer) : Task.FromResult(missing));
    }

    public Task LeaveSession() => WithMember(false, async peer =>
    {
        sessions.RemovePeerFromSession(peer.SessionId, ConnectionId);
        sessions.UpdateHostConnectionState(peer.SessionId, ConnectionId, DiscordId, isConnecting: false);
        await Groups.RemoveFromGroupAsync(ConnectionId, peer.SessionId);
        await Clients.Group(peer.SessionId).SendAsync("OnPeerLeft", ConnectionId);
        if (sessions.GetSession(peer.SessionId) is { } session)
            await Clients.Group(peer.SessionId).SendAsync("OnHostConnectionChanged", sessions.GetHostConnectionId(peer.SessionId), session.AbsoluteExpiresAt);
        return true;
    });

    public override async Task OnDisconnectedAsync(Exception? exception)
    {
        try { await LeaveSession(); }
        finally
        {
            limits.ClearKey(ConnectionId);
            await base.OnDisconnectedAsync(exception);
        }
    }

    private Task ToMember(string target, RateLimitPolicy policy, Func<string, Task> send)
    {
        if (LimitError(policy) is string error) throw new HubException(error);
        return WithMember(false, async peer =>
        {
            if (target == ConnectionId || sessions.GetPeerByConnectionId(target)?.SessionId != peer.SessionId) return false;
            await send(peer.SessionId);
            return true;
        });
    }

    public Task SendOfferTo(string targetPeerId, string sdp) =>
        ToMember(targetPeerId, RateLimitPolicy.SignalingMessage, _ => Clients.Client(targetPeerId).SendAsync("OnOffer", ConnectionId, sdp));

    public Task SendAnswerTo(string targetPeerId, string sdp) =>
        ToMember(targetPeerId, RateLimitPolicy.SignalingMessage, _ => Clients.Client(targetPeerId).SendAsync("OnAnswer", ConnectionId, sdp));

    public Task SendIceCandidateTo(string targetPeerId, string candidate, string? sdpMid, int? sdpMLineIndex) =>
        ToMember(targetPeerId, RateLimitPolicy.IceCandidate, _ => Clients.Client(targetPeerId).SendAsync("OnIceCandidate", ConnectionId, candidate, sdpMid, sdpMLineIndex));

    public Task ReportConnectionEstablished(string targetPeerId) =>
        ToMember(targetPeerId, RateLimitPolicy.PairReport, room =>
        {
            sessions.RecordPair(room, ConnectionId, targetPeerId);
            return Task.CompletedTask;
        });

    public Task ReportConnectionClosed(string targetPeerId) =>
        ToMember(targetPeerId, RateLimitPolicy.PairReport, room =>
        {
            sessions.ForgetPair(room, ConnectionId, targetPeerId);
            return Task.CompletedTask;
        });

    private Task<ControlResult> AsHost(Func<string, Task<ControlResult>> operation) =>
        WithMember(NotMember, peer => sessions.GetHostConnectionId(peer.SessionId) == ConnectionId &&
            sessions.IsSessionCreator(peer.SessionId, DiscordId)
                ? operation(peer.SessionId) : Task.FromResult(new ControlResult(false, "Only the host can do that")));

    public Task<ControlResult> KickPeer(string targetPeerId) => AsHost(async room =>
    {
        if (targetPeerId == ConnectionId) return new ControlResult(false, "Cannot kick yourself");
        if (sessions.GetPeerByConnectionId(targetPeerId)?.SessionId != room)
            return new ControlResult(false, "Peer not found in session");

        // Commit revocation before any asynchronous delivery. The same room gate
        // covers JoinSession and successive kicks, including the order of their
        // events. Return the signaling token only to the invoking host; it
        // distributes the complete replacement invite over authenticated peer links.
        sessions.RemovePeerFromSession(room, targetPeerId);
        var secret = sessions.RotateInvite(room);
        var remaining = sessions.GetPeersInSession(room).Select(p => p.ConnectionId).ToArray();
        await Groups.RemoveFromGroupAsync(targetPeerId, room);
        await Clients.Client(targetPeerId).SendAsync("OnKicked");
        await Clients.Clients(remaining).SendAsync("OnPeerLeft", targetPeerId);
        return new ControlResult(true, Admission: secret);
    });

    private Task<ControlResult> SetPolicy(Func<string, string?, bool> change, string notification) => AsHost(async room =>
    {
        if (!change(room, DiscordId)) return NotMember;
        await Clients.Group(room).SendAsync(notification);
        return new ControlResult(true);
    });

    public Task<ControlResult> LockSession() => SetPolicy(sessions.LockSession, "OnSessionLocked");
    public Task<ControlResult> UnlockSession() => SetPolicy(sessions.UnlockSession, "OnSessionUnlocked");
    public Task<ControlResult> EnableHostOnlySending() => SetPolicy(sessions.EnableHostOnlySending, "OnHostOnlySendingEnabled");
    public Task<ControlResult> DisableHostOnlySending() => SetPolicy(sessions.DisableHostOnlySending, "OnHostOnlySendingDisabled");
}
