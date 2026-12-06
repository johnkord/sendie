using System.Security.Claims;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.SignalR;
using Sendie.Server.Hubs;
using Sendie.Server.Models;
using Sendie.Server.Services;

namespace Sendie.Server.Tests.Hubs;

public sealed class SignalingHubTests : IDisposable
{
    private sealed class Clock : TimeProvider
    {
        public DateTimeOffset Now { get; set; } = DateTimeOffset.UtcNow;
        public override DateTimeOffset GetUtcNow() => Now;
    }

    private readonly Clock _clock = new();
    private readonly SessionService _sessions;
    private readonly Mock<IRateLimiterService> _limits = new();
    private readonly Mock<IHubCallerClients> _clients = new();
    private readonly Mock<IGroupManager> _groups = new();
    private readonly Mock<IClientProxy> _others = new();
    private readonly Mock<IClientProxy> _group = new();

    public SignalingHubTests()
    {
        _sessions = new SessionService(null, new byte[32], _clock);
        _limits.Setup(l => l.IsAllowed(It.IsAny<string>(), It.IsAny<RateLimitPolicy>())).Returns(RateLimitResult.Allowed(1));
        _clients.Setup(c => c.OthersInGroup(It.IsAny<string>())).Returns(_others.Object);
        _clients.Setup(c => c.Group(It.IsAny<string>())).Returns(_group.Object);
    }

    private SignalingHub Hub(string id, string? user = null)
    {
        var context = new Mock<HubCallerContext>();
        context.SetupGet(c => c.ConnectionId).Returns(id);
        context.SetupGet(c => c.Features).Returns(new FeatureCollection());
        if (user != null) context.SetupGet(c => c.User).Returns(
            new ClaimsPrincipal(new ClaimsIdentity([new Claim("urn:discord:id", user)], "test")));
        return new SignalingHub(_sessions, _limits.Object) { Context = context.Object, Clients = _clients.Object, Groups = _groups.Object };
    }

    [Fact]
    public async Task JoinRequiresCurrentVersionAndSecretBeforeGroupAdmission()
    {
        var room = _sessions.CreateSession("creator");
        var hub = Hub("guest");
        foreach (var result in new[] { await hub.JoinSession(room.Id, room.Secret, 1),
            await hub.JoinSession(room.Id, null, 3), await hub.JoinSession(room.Id, new string('x', 22), 3),
            await hub.JoinSession("bad", room.Secret, 3) })
        {
            result.Success.Should().BeFalse();
            result.ProtocolVersion.Should().Be(3);
            result.ExistingPeers.Should().BeNull();
        }
        _groups.Verify(g => g.AddToGroupAsync(It.IsAny<string>(), It.IsAny<string>(), default), Times.Never);
        _sessions.GetPeersInSession(room.Id).Should().BeEmpty();
    }

    [Fact]
    public async Task ReconciliationKeepsMembershipInLockedRoomWithoutAnnouncingNewPeer()
    {
        var room = _sessions.CreateSession("creator", 3);
        var host = Hub("host", "creator");
        var guest = Hub("guest");
        (await host.JoinSession(room.Id, room.Secret, 3)).IsHost.Should().BeTrue();
        (await guest.JoinSession(room.Id, room.Secret, 3)).ExistingPeers.Should().Equal("host");
        (await host.LockSession()).Success.Should().BeTrue();
        var result = await guest.JoinSession(room.Id, room.Secret, 3);
        result.Success.Should().BeTrue();
        result.IsLocked.Should().BeTrue();
        result.MaxPeers.Should().Be(3);
        result.HostConnectionId.Should().Be("host");
        (await Hub("late").JoinSession(room.Id, room.Secret, 3)).Success.Should().BeFalse();
        _sessions.GetPeersInSession(room.Id).Should().HaveCount(2);
        _others.Verify(p => p.SendCoreAsync("OnPeerJoined", It.Is<object?[]>(a => (string?)a[0] == "guest"), default), Times.Once);
        _groups.Verify(g => g.AddToGroupAsync("guest", room.Id, default), Times.Exactly(2));
        var other = _sessions.CreateSession("another");
        (await guest.JoinSession(other.Id, other.Secret, 3)).Success.Should().BeFalse();
        await guest.LeaveSession();
        _groups.Verify(g => g.RemoveFromGroupAsync("guest", room.Id, default), Times.Once);
        _group.Verify(p => p.SendCoreAsync("OnPeerLeft", It.Is<object?[]>(a => (string?)a[0] == "guest"), default), Times.Once);
        (await guest.JoinSession(other.Id, other.Secret, 3)).Success.Should().BeTrue();
    }

    [Fact]
    public async Task LeavingAnExpiredRoomReleasesTheConnectionForANewRoom()
    {
        var oldRoom = _sessions.CreateSession("old-creator");
        var hub = Hub("same-connection", "new-creator");
        (await hub.JoinSession(oldRoom.Id, oldRoom.Secret, 3)).Success.Should().BeTrue();

        _clock.Now = _clock.Now.AddMinutes(31);
        await hub.LeaveSession();
        var newRoom = _sessions.CreateSession("new-creator");
        var joined = await hub.JoinSession(newRoom.Id, newRoom.Secret, 3);
        joined.Success.Should().BeTrue();
        joined.IsHost.Should().BeTrue();

        // A late callback for the old roster must preserve the new account association.
        _sessions.RemovePeerFromSession(oldRoom.Id, "same-connection");
        (await hub.LockSession()).Success.Should().BeTrue();
        _sessions.GetPeerByConnectionId("same-connection")!.SessionId.Should().Be(newRoom.Id);
    }

    [Fact]
    public async Task OnlyActiveCreatorTabCanModerateAndSecondTabKeepsHostPresence()
    {
        var room = _sessions.CreateSession("creator");
        var first = Hub("first", "creator");
        var second = Hub("second", "creator");
        var guest = Hub("guest");
        await first.JoinSession(room.Id, room.Secret, 3);
        (await second.JoinSession(room.Id, room.Secret, 3)).IsHost.Should().BeFalse();
        await guest.JoinSession(room.Id, room.Secret, 3);
        (await second.KickPeer("guest")).Success.Should().BeFalse();
        (await guest.EnableHostOnlySending()).Success.Should().BeFalse();
        (await first.EnableHostOnlySending()).Success.Should().BeTrue();
        await first.OnDisconnectedAsync(null);
        _sessions.IsHostCurrentlyConnected(room.Id).Should().BeTrue();
        var result = await second.JoinSession(room.Id, room.Secret, 3);
        result.IsHost.Should().BeTrue();
        result.IsHostOnlySending.Should().BeTrue();
        (await second.DisableHostOnlySending()).Success.Should().BeTrue();
        await second.OnDisconnectedAsync(null);
        _sessions.IsHostCurrentlyConnected(room.Id).Should().BeFalse();
    }

    [Fact]
    public async Task AdmissionWaitsForKickPublicationAndNeverAcceptsRevokedLink()
    {
        var room = _sessions.CreateSession("creator");
        var host = Hub("host", "creator");
        await host.JoinSession(room.Id, room.Secret, 3);
        await Hub("kicked").JoinSession(room.Id, room.Secret, 3);
        var guest = Hub("staying");
        await guest.JoinSession(room.Id, room.Secret, 3);
        var publish = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var recipients = new Mock<IClientProxy>();
        recipients.Setup(p => p.SendCoreAsync("OnPeerLeft", It.Is<object?[]>(args => args.Length == 1 && (string?)args[0] == "kicked"), default))
            .Returns(publish.Task);
        _clients.Setup(c => c.Clients(It.Is<IReadOnlyList<string>>(ids => ids.SequenceEqual(new[] { "host", "staying" }))))
            .Returns(recipients.Object);
        _clients.Setup(c => c.Client("kicked")).Returns(new Mock<ISingleClientProxy>().Object);
        var kick = host.KickPeer("kicked");
        var oldJoin = Hub("new-id").JoinSession(room.Id, room.Secret, 3);
        oldJoin.IsCompleted.Should().BeFalse();
        _sessions.ValidateSecret(room.Id, room.Secret).Should().BeFalse();
        publish.SetResult();
        var response = await kick;
        response.Success.Should().BeTrue();
        var rotated = response.Admission;
        rotated.Should().NotBeNullOrEmpty().And.NotBe(room.Secret);
        recipients.Verify(p => p.SendCoreAsync("OnPeerLeft", It.IsAny<object?[]>(), default), Times.Once);
        recipients.VerifyNoOtherCalls();
        (await oldJoin).Success.Should().BeFalse();
        var reconciled = await guest.JoinSession(room.Id, rotated, 3);
        reconciled.ExistingPeers.Should().Equal("host");
        (await Hub("new-id").JoinSession(room.Id, rotated, 3)).Success.Should().BeTrue();
    }

    public void Dispose() => _sessions.Dispose();
}
