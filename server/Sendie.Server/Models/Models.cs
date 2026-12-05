namespace Sendie.Server.Models;

public static class RoomProtocol
{
    public const int Version = 3;
    public const string HubPath = "/hubs/v3/signaling";
    public const string ApiPath = "/api/v3/sessions";
    public static bool IsToken(string? value) =>
        value is { Length: 22 } && value.All(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_');
}

public record Session(
    string Id,
    DateTime CreatedAt,
    DateTime ExpiresAt,
    DateTime AbsoluteExpiresAt,
    DateTime? EmptySince = null,
    int PeerCount = 0,
    int ConnectedPeerPairs = 0,
    int MaxPeers = 10,
    bool IsLocked = false,
    bool IsHostOnlySending = false,
    string? CreatorUserId = null,  // Discord user ID of the session creator (host)
    bool IsHostConnected = false,  // Whether the host is currently connected to the session
    DateTime? HostLastSeen = null
);

/// <summary>Signaling admission only. The complete invitation is assembled in the host browser.</summary>
public sealed record SessionCreationResponse(
    string Id,
    string Secret,
    DateTime CreatedAt,
    DateTime ExpiresAt,
    DateTime AbsoluteExpiresAt,
    int MaxPeers,
    int PeerCount,
    bool IsLocked,
    bool IsHostOnlySending
)
{
    public int ProtocolVersion => RoomProtocol.Version;
}

/// <summary>Versioned admission result; the roster and policy are returned only after admission.</summary>
public sealed record JoinSessionResponse(
    bool Success,
    string? Error = null,
    bool IsInitiator = false,
    string[]? ExistingPeers = null,
    bool IsHost = false,
    string? HostConnectionId = null,
    int? MaxPeers = null,
    bool IsLocked = false,
    bool IsHostOnlySending = false,
    DateTimeOffset? AbsoluteExpiresAt = null)
{
    public int ProtocolVersion => RoomProtocol.Version;
}

public record Peer(
    string ConnectionId,
    string SessionId,
    bool IsInitiator
);

// Signaling Messages
public abstract record SignalingMessage(string Type);

public record OfferMessage(string Sdp) : SignalingMessage("offer");

public record AnswerMessage(string Sdp) : SignalingMessage("answer");

public record IceCandidateMessage(
    string Candidate,
    string? SdpMid,
    int? SdpMLineIndex
) : SignalingMessage("ice-candidate");

/// <summary>Public STUN endpoints. Relay credentials do not belong in this response.</summary>
public sealed record IceServerConfig(string[] Urls);
