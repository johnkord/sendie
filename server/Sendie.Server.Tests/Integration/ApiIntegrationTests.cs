using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.Configuration;
using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using Sendie.Server.Services;

namespace Sendie.Server.Tests.Integration;

public class ApiIntegrationTests : IClassFixture<TestWebApplicationFactory>
{
    private readonly TestWebApplicationFactory _factory;
    private readonly HttpClient _client;

    public ApiIntegrationTests(TestWebApplicationFactory factory)
    {
        _factory = factory;
        _client = _factory.CreateClient();
    }

    #region Health Endpoint Tests

    [Fact]
    public async Task GetHealth_ShouldReturnOk()
    {
        // Act
        var response = await _client.GetAsync("/api/health");

        // Assert
        response.StatusCode.Should().Be(HttpStatusCode.OK);
    }

    [Fact]
    public async Task GetHealth_ShouldReturnHealthyStatus()
    {
        // Act
        var response = await _client.GetAsync("/api/health");
        var content = await response.Content.ReadFromJsonAsync<JsonElement>();

        // Assert
        content.GetProperty("status").GetString().Should().Be("healthy");
        content.TryGetProperty("timestamp", out _).Should().BeTrue();
    }

    #endregion

    #region ICE Servers Endpoint Tests

    [Fact]
    public async Task GetIceServers_ShouldReturnOk()
    {
        // Act
        var response = await _client.GetAsync("/api/ice-servers");

        // Assert
        response.StatusCode.Should().Be(HttpStatusCode.OK);
    }

    [Fact]
    public async Task GetIceServers_ShouldReturnArray()
    {
        // Act
        var response = await _client.GetAsync("/api/ice-servers");
        var content = await response.Content.ReadFromJsonAsync<JsonElement[]>();

        // Assert
        content.Should().NotBeNull();
        content!.Length.Should().BeGreaterThan(0);
    }

    [Fact]
    public async Task GetIceServers_ShouldContainStunServers()
    {
        // Act
        var response = await _client.GetAsync("/api/ice-servers");
        var content = await response.Content.ReadAsStringAsync();

        // Assert
        content.Should().Contain("stun:");
    }

    private WebApplicationFactory<Program> WithIce(string json) => _factory.WithWebHostBuilder(builder =>
        builder.ConfigureAppConfiguration((_, config) =>
            config.AddJsonStream(new MemoryStream(Encoding.UTF8.GetBytes(json)))));

    [Fact]
    public async Task CustomDiscoveryReplacesDefaultsWithoutCredentials()
    {
        using var configured = WithIce("""{"Ice":{"StunUrls":["stun:stun.example.org:3478","stuns:[::1]:5349"]}}""");
        using var client = configured.CreateClient();
        var servers = await client.GetFromJsonAsync<JsonElement[]>("/api/ice-servers");
        servers!.Select(s => s.GetProperty("urls")[0].GetString()).Should()
            .Equal("stun:stun.example.org:3478", "stuns:[::1]:5349");
        servers.Should().OnlyContain(s => s.EnumerateObject().Count() == 1);
    }

    [Theory]
    [InlineData("""{"Ice":{"StunUrls":[]}}""")]
    [InlineData("""{"Ice":{"Disabled":true,"StunUrls":["stun:ignored.example"]}}""")]
    public async Task ExplicitlyEmptyDiscoveryHasNoExternalFallback(string json)
    {
        using var configured = WithIce(json);
        using var client = configured.CreateClient();
        (await client.GetFromJsonAsync<JsonElement[]>("/api/ice-servers")).Should().BeEmpty();
    }

    [Theory]
    [InlineData("turn:relay.example:3478")]
    [InlineData("stun:user@host.example:3478")]
    [InlineData("stun:host.example:99999")]
    public void InvalidPublicDiscoveryFailsStartupRatherThanFallingBack(string value)
    {
        using var configured = WithIce(JsonSerializer.Serialize(new { Ice = new { StunUrls = new[] { value } } }));
        Action start = () => { using var client = configured.CreateClient(); };
        start.Should().Throw<InvalidOperationException>().WithMessage("Invalid Ice:StunUrls entry*");
    }

    #endregion

    #region Sessions Endpoint Tests

    [Fact]
    public async Task CreateSession_ReturnsPrivateVersionedInviteAndNonsecretLocation()
    {
        var response = await _client.PostAsync("/api/v3/sessions", null);
        response.StatusCode.Should().Be(HttpStatusCode.Created);
        var result = await response.Content.ReadFromJsonAsync<JsonElement>();
        result.GetProperty("protocolVersion").GetInt32().Should().Be(3);
        result.GetProperty("secret").GetString().Should().MatchRegex(@"^[A-Za-z0-9_-]{22}$");
        response.Headers.Location!.ToString().Should().Be($"/v3/s/{result.GetProperty("id").GetString()}");
        response.Headers.CacheControl!.NoStore.Should().BeTrue();
    }

    [Fact]
    public async Task CreateSession_ShouldReturnSessionWithId()
    {
        // Act
        var response = await _client.PostAsync("/api/v3/sessions", null);
        var content = await response.Content.ReadFromJsonAsync<JsonElement>();

        // Assert
        content.TryGetProperty("id", out var id).Should().BeTrue();
        id.GetString().Should().NotBeNullOrEmpty();
        // Session ID is 16 bytes base64 encoded (22 chars without padding)
        id.GetString()!.Length.Should().Be(22);
    }

    [Fact]
    public async Task CreateSession_ShouldReturnSessionWithTimestamps()
    {
        // Act
        var response = await _client.PostAsync("/api/v3/sessions", null);
        var content = await response.Content.ReadFromJsonAsync<JsonElement>();

        // Assert
        content.TryGetProperty("createdAt", out _).Should().BeTrue();
        content.TryGetProperty("expiresAt", out _).Should().BeTrue();
    }

    [Fact]
    public async Task CreateSession_ShouldUseServiceDefaultCapacity()
    {
        var response = await _client.PostAsync("/api/v3/sessions", null);
        var content = await response.Content.ReadFromJsonAsync<JsonElement>();

        content.GetProperty("maxPeers").GetInt32()
            .Should().Be(SessionService.DefaultMaxPeers);
    }

    [Fact]
    public async Task NeitherApiProvidesPublicRoomLookup()
    {
        // Arrange
        var createResponse = await _client.PostAsync("/api/v3/sessions", null);
        var session = await createResponse.Content.ReadFromJsonAsync<JsonElement>();
        var sessionId = session.GetProperty("id").GetString();

        // Act
        (await _client.GetAsync($"/api/sessions/{sessionId}")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await _client.GetAsync($"/api/v3/sessions/{sessionId}")).StatusCode.Should().Be(HttpStatusCode.NotFound);
    }

    [Fact]
    public async Task RetiredRoomAndHubRoutesAreNotAliases()
    {
        (await _client.PostAsync("/api/sessions", null)).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await _client.PostAsync("/api/v2/sessions", null)).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await _client.PostAsync("/hubs/v2/signaling/negotiate?negotiateVersion=1", null)).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await _client.PostAsync("/hubs/signaling/negotiate?negotiateVersion=1", null)).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await _client.PostAsync("/hubs/v3/signaling/negotiate?negotiateVersion=1", null)).StatusCode.Should().Be(HttpStatusCode.OK);
    }

    [Theory]
    [InlineData("guest", HttpStatusCode.Unauthorized)]
    [InlineData("not-allowed", HttpStatusCode.Forbidden)]
    public async Task OnlyAllowlistedAccountsCanCreateRooms(string role, HttpStatusCode expected)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, "/api/v3/sessions");
        request.Headers.Add("X-Test-Role", role);
        (await _client.SendAsync(request)).StatusCode.Should().Be(expected);
    }

    [Fact]
    public async Task CreateMultipleSessions_ShouldReturnUniqueIds()
    {
        // Arrange
        var sessionIds = new List<string>();

        // Act
        for (int i = 0; i < 10; i++)
        {
            var response = await _client.PostAsync("/api/v3/sessions", null);
            var session = await response.Content.ReadFromJsonAsync<JsonElement>();
            sessionIds.Add(session.GetProperty("id").GetString()!);
        }

        // Assert
        sessionIds.Distinct().Should().HaveCount(10);
    }

    #endregion
}
