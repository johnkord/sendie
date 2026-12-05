using System.Net.Http.Json;
using System.Text.Json;
using System.Collections.Concurrent;
using Microsoft.AspNetCore.Http.Connections;
using Microsoft.AspNetCore.SignalR;
using Microsoft.AspNetCore.SignalR.Client;

namespace Sendie.Server.Tests.Integration;

public sealed class InviteHubIntegrationTests(TestWebApplicationFactory factory) : IClassFixture<TestWebApplicationFactory>
{
    private HubConnection Connection(bool guest = true) => new HubConnectionBuilder()
        .WithUrl(new Uri(factory.Server.BaseAddress, "/hubs/v3/signaling"), options =>
        {
            options.Transports = HttpTransportType.LongPolling;
            options.HttpMessageHandlerFactory = _ => factory.Server.CreateHandler();
            if (guest) options.Headers["X-Test-Role"] = "guest";
        }).Build();

    private async Task<(string Id, string Secret)> CreateRoom()
    {
        using var client = factory.CreateClient();
        var response = await client.PostAsync("/api/v3/sessions", null);
        var room = await response.EnsureSuccessStatusCode().Content.ReadFromJsonAsync<JsonElement>();
        return (room.GetProperty("id").GetString()!, room.GetProperty("secret").GetString()!);
    }

    [Fact]
    public async Task WireRejectsUnversionedJoinsAndRetiredIdentityMethods()
    {
        var room = await CreateRoom();
        await using var guest = Connection();
        await guest.StartAsync();
        await Assert.ThrowsAsync<HubException>(() => guest.InvokeAsync<JsonElement>("JoinSession", room.Id, room.Secret));
        foreach (var version in new[] { 1, 2, 4 })
        {
            var refused = await guest.InvokeAsync<JsonElement>("JoinSession", room.Id, room.Secret, version);
            refused.GetProperty("success").GetBoolean().Should().BeFalse();
            refused.GetProperty("protocolVersion").GetInt32().Should().Be(3);
        }
        var joined = await guest.InvokeAsync<JsonElement>("JoinSession", room.Id, room.Secret, 3);
        joined.GetProperty("success").GetBoolean().Should().BeTrue();
        joined.GetProperty("protocolVersion").GetInt32().Should().Be(3);
        joined.GetProperty("absoluteExpiresAt").GetDateTimeOffset().Should().BeAfter(DateTimeOffset.UtcNow);
        await Assert.ThrowsAsync<HubException>(() => guest.InvokeAsync("SendPublicKeyTo", "peer", "key"));
        await Assert.ThrowsAsync<HubException>(() => guest.InvokeAsync("SendSignature", "signature", "challenge"));
    }

    [Fact]
    public async Task KickRotatesForRemainingMembersOnlyAndBlocksReadmissionAndSignaling()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        var room = await CreateRoom();
        var secondRoom = await CreateRoom();
        await using var host = Connection(guest: false);
        await using var staying = Connection();
        await using var kicked = Connection();
        await using var external = Connection();
        await Task.WhenAll(new[] { host, staying, kicked, external }.Select(c => c.StartAsync(timeout.Token)));
        async Task<bool> Join(HubConnection c, string id, string secret) =>
            (await c.InvokeAsync<JsonElement>("JoinSession", id, secret, 3, timeout.Token)).GetProperty("success").GetBoolean();
        foreach (var connection in new[] { host, staying, kicked }) (await Join(connection, room.Id, room.Secret)).Should().BeTrue();
        (await Join(external, secondRoom.Id, secondRoom.Secret)).Should().BeTrue();
        var memberLeft = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        var kickReceived = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var sameRoomOffer = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var offers = new ConcurrentQueue<string>();
        int leaks = 0;
        staying.On<string>("OnPeerLeft", removed => memberLeft.TrySetResult(removed));
        staying.On<string, string>("OnInviteRotated", (_, _) => { Interlocked.Increment(ref leaks); });
        kicked.On<string, string>("OnInviteRotated", (_, _) => { Interlocked.Increment(ref leaks); });
        external.On<string, string>("OnInviteRotated", (_, _) => { Interlocked.Increment(ref leaks); });
        kicked.On("OnKicked", () => kickReceived.SetResult());
        staying.On<string, string>("OnOffer", (_, sdp) =>
        {
            offers.Enqueue(sdp);
            if (sdp == "same-room") sameRoomOffer.SetResult();
        });

        (await staying.InvokeAsync<JsonElement>("KickPeer", host.ConnectionId!, timeout.Token)).GetProperty("success").GetBoolean().Should().BeFalse();
        (await host.InvokeAsync<JsonElement>("KickPeer", external.ConnectionId!, timeout.Token)).GetProperty("success").GetBoolean().Should().BeFalse();
        var rotation = await host.InvokeAsync<JsonElement>("KickPeer", kicked.ConnectionId!, timeout.Token);
        rotation.GetProperty("success").GetBoolean().Should().BeTrue();
        var next = rotation.GetProperty("admission").GetString()!;
        (await memberLeft.Task.WaitAsync(timeout.Token)).Should().Be(kicked.ConnectionId);
        next.Should().NotBe(room.Secret);
        await kickReceived.Task.WaitAsync(timeout.Token);
        (await Join(kicked, room.Id, room.Secret)).Should().BeFalse();
        await kicked.InvokeAsync("SendOfferTo", staying.ConnectionId!, "removed", timeout.Token);
        await external.InvokeAsync("SendOfferTo", staying.ConnectionId!, "different-room", timeout.Token);
        await host.InvokeAsync("SendOfferTo", staying.ConnectionId!, "same-room", timeout.Token);
        await sameRoomOffer.Task.WaitAsync(timeout.Token);
        (await Join(staying, room.Id, next)).Should().BeTrue();
        offers.Should().Equal("same-room");
        await kicked.StopAsync(timeout.Token);
        await kicked.StartAsync(timeout.Token); // new ID cannot revive the old invite
        (await Join(kicked, room.Id, room.Secret)).Should().BeFalse();
        (await Join(kicked, room.Id, next)).Should().BeTrue(); // possession of a re-shared invite is not an identity ban
        (await Join(external, secondRoom.Id, secondRoom.Secret)).Should().BeTrue();
        Volatile.Read(ref leaks).Should().Be(0);
    }
}
