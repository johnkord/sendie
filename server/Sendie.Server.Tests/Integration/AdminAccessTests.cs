using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Sendie.Server.Services;

namespace Sendie.Server.Tests.Integration;

public sealed class AdminAccessTests(TestWebApplicationFactory factory) : IClassFixture<TestWebApplicationFactory>, IDisposable
{
    private const string Users = "/api/admin/users";
    private const string Seed = "100000000000000003";
    private const string Runtime = TestAuthHandler.OtherUserId;
    private readonly string _root = Path.Combine(AppContext.BaseDirectory, $"access-{Guid.NewGuid():N}");
    private string DataDirectory => Path.Combine(_root, "data");
    private string PolicyFile => Path.Combine(DataDirectory, "allowlist.json");

    private WebApplicationFactory<Program> Start(string seed = Seed) => factory.WithWebHostBuilder(builder =>
    {
        builder.UseEnvironment("Testing");
        builder.ConfigureAppConfiguration((_, config) => config.AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["DataDirectory"] = DataDirectory,
            ["Discord:ClientId"] = "test-client",
            ["Discord:ClientSecret"] = "test-only",
            ["AccessControl:Admins:0"] = TestAuthHandler.TestUserId,
            ["AccessControl:InitialAllowList:0"] = seed
        }));
        builder.ConfigureServices(services => services.AddSingleton<IAllowListService, AllowListService>());
    });

    public void Dispose()
    {
        if (Directory.Exists(_root)) Directory.Delete(_root, recursive: true);
    }

    [Fact]
    public async Task OnlyRuntimeGrantsAreRemovableAndOnlyByAnAdmin()
    {
        using var host = Start();
        using var admin = host.CreateClient();
        using var other = host.CreateClient();
        other.DefaultRequestHeaders.Add("X-Test-Role", "not-allowed");
        (await other.PostAsync($"{Users}/{Runtime}", null)).StatusCode.Should().Be(HttpStatusCode.Forbidden);
        (await other.PostAsync("/api/v3/sessions", null)).StatusCode.Should().Be(HttpStatusCode.Forbidden);

        var added = await admin.PostAsync($"{Users}/{Runtime}", null);
        added.StatusCode.Should().Be(HttpStatusCode.Created);
        added.Headers.Location!.ToString().Should().Be($"{Users}/{Runtime}");
        (await admin.PostAsync($"{Users}/{Runtime}", null)).StatusCode.Should().Be(HttpStatusCode.Conflict);
        (await other.PostAsync("/api/v3/sessions", null)).StatusCode.Should().Be(HttpStatusCode.Created);
        (await other.DeleteAsync($"{Users}/{Runtime}")).StatusCode.Should().Be(HttpStatusCode.Forbidden);

        var list = await admin.GetFromJsonAsync<JsonElement>(Users);
        var users = list.GetProperty("users").EnumerateArray().ToDictionary(u => u.GetProperty("discordUserId").GetString()!);
        foreach (var id in new[] { Seed, TestAuthHandler.TestUserId })
        {
            users[id].GetProperty("canRemove").GetBoolean().Should().BeFalse();
            var response = await admin.DeleteAsync($"{Users}/{id}");
            response.StatusCode.Should().Be(HttpStatusCode.Conflict);
            (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("error").GetString().Should().Contain("configuration");
            host.Services.GetRequiredService<IAllowListService>().IsAllowed(id).Should().BeTrue();
        }
        users[Runtime].GetProperty("canRemove").GetBoolean().Should().BeTrue();

        var persisted = JsonSerializer.Deserialize<JsonElement[]>(File.ReadAllBytes(PolicyFile))!.Should().ContainSingle().Subject;
        persisted.EnumerateObject().Select(p => p.Name).Should().BeEquivalentTo("discordUserId", "addedAt", "addedByAdminId");
        persisted.GetProperty("discordUserId").GetString().Should().Be(Runtime);
        (await admin.DeleteAsync($"{Users}/{Runtime}")).StatusCode.Should().Be(HttpStatusCode.NoContent);
        (await other.PostAsync("/api/v3/sessions", null)).StatusCode.Should().Be(HttpStatusCode.Forbidden);
        (await admin.DeleteAsync($"{Users}/{Runtime}")).StatusCode.Should().Be(HttpStatusCode.NotFound);
    }

    [Fact]
    public async Task FailedWritesDoNotChangeLiveOrRestartedAccess()
    {
        const string newUser = "100000000000000004";
        using (var host = Start())
        using (var admin = host.CreateClient())
        {
            (await admin.PostAsync($"{Users}/{Runtime}", null)).StatusCode.Should().Be(HttpStatusCode.Created);
            var lastGood = File.ReadAllBytes(PolicyFile);
            var blockedStage = PolicyFile + ".tmp";
            Directory.CreateDirectory(blockedStage);
            try
            {
                // A directory at the staging path blocks writes but leaves the last good file readable, even as root.
                var failures = await Task.WhenAll(
                    admin.PostAsync($"{Users}/{newUser}", null),
                    admin.DeleteAsync($"{Users}/{Runtime}"));
                foreach (var failure in failures)
                {
                    failure.StatusCode.Should().Be(HttpStatusCode.ServiceUnavailable);
                    var error = (await failure.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("error").GetString();
                    error.Should().Contain("not changed").And.NotContain(_root);
                }
                var live = host.Services.GetRequiredService<IAllowListService>();
                live.IsAllowed(newUser).Should().BeFalse();
                live.IsAllowed(Runtime).Should().BeTrue();
            }
            finally
            {
                Directory.Delete(blockedStage);
            }
            File.ReadAllBytes(PolicyFile).Should().Equal(lastGood);
        }

        // A crash can leave a partially written staging file. Only the committed file is authoritative.
        File.WriteAllText(PolicyFile + ".tmp", "[");
        using var restarted = Start();
        var access = restarted.Services.GetRequiredService<IAllowListService>();
        access.IsAllowed(Runtime).Should().BeTrue();
        access.IsAllowed(newUser).Should().BeFalse();
        using var retry = restarted.CreateClient();
        (await retry.PostAsync($"{Users}/{newUser}", null)).StatusCode.Should().Be(HttpStatusCode.Created);
        File.Exists(PolicyFile + ".tmp").Should().BeFalse();
    }

    [Theory]
    [InlineData("{")]
    [InlineData("null")]
    [InlineData("[null]")]
    [InlineData("""[{"discordUserId":"100000000000000002"}]""")]
    [InlineData("""[{"discordUserId":"not a Discord ID","addedAt":"2025-01-01T00:00:00Z","addedByAdminId":"100000000000000001"}]""")]
    [InlineData("""[{"discordUserId":"100000000000000002","addedAt":"2025-01-01T00:00:00Z","addedByAdminId":"config"}]""")]
    [InlineData("""[{"discordUserId":"100000000000000002","addedAt":"2025-01-01T00:00:00Z","addedByAdminId":"100000000000000001","unknownPolicyField":true}]""")]
    public void InvalidStoredPolicyRefusesStartupWithoutRewritingTheFile(string contents)
    {
        Directory.CreateDirectory(DataDirectory);
        File.WriteAllText(PolicyFile, contents);
        using var host = Start();
        Action start = () => { using var client = host.CreateClient(); };
        start.Should().Throw<InvalidOperationException>().WithMessage("*persisted allow-list*");
        File.ReadAllText(PolicyFile).Should().Be(contents);
    }

    [Fact]
    public void UnreadablePolicyIsNotTreatedAsAnAbsentFile()
    {
        Directory.CreateDirectory(PolicyFile);
        using var host = Start();
        Action start = () => { using var client = host.CreateClient(); };
        start.Should().Throw<InvalidOperationException>().WithMessage("*persisted allow-list*");
        Directory.Exists(PolicyFile).Should().BeTrue();
    }

    [Fact]
    public async Task ASecondServerCannotOverwriteTheActiveWritersPolicy()
    {
        using var first = Start();
        using var admin = first.CreateClient();
        (await admin.PostAsync($"{Users}/{Runtime}", null)).StatusCode.Should().Be(HttpStatusCode.Created);
        var lastGood = File.ReadAllBytes(PolicyFile);
        using var second = Start();
        Action start = () => { using var client = second.CreateClient(); };
        start.Should().Throw<InvalidOperationException>().WithMessage("*exclusive access*");
        File.ReadAllBytes(PolicyFile).Should().Equal(lastGood);
    }

    [Fact]
    public async Task ConfigurationTakesPrecedenceWithoutDiscardingAnExistingRuntimeGrant()
    {
        Directory.CreateDirectory(DataDirectory);
        File.WriteAllText(PolicyFile, $$"""
            [{"discordUserId":"{{Seed}}","addedAt":"2025-01-01T00:00:00Z","addedByAdminId":"{{TestAuthHandler.TestUserId}}"}]
            """);
        using (var host = Start())
        using (var admin = host.CreateClient())
        {
            (await admin.DeleteAsync($"{Users}/{Seed}")).StatusCode.Should().Be(HttpStatusCode.Conflict);
            (await admin.PostAsync($"{Users}/{Runtime}", null)).StatusCode.Should().Be(HttpStatusCode.Created);
        }

        using var restarted = Start(seed: TestAuthHandler.TestUserId);
        var grant = restarted.Services.GetRequiredService<IAllowListService>().GetAllowedUsers().Single(u => u.DiscordUserId == Seed);
        grant.CanRemove.Should().BeTrue();
        grant.AddedAt.Should().Be(new DateTime(2025, 1, 1, 0, 0, 0, DateTimeKind.Utc));
        grant.AddedByAdminId.Should().Be(TestAuthHandler.TestUserId);
    }

    [Fact]
    public async Task ConcurrentAddsAndRemovalsAreNotLostOnRestart()
    {
        var ids = Enumerable.Range(0, 12).Select(i => $"2000000000000000{i:D2}").ToArray();
        using (var host = Start())
        using (var admin = host.CreateClient())
        {
            var adds = await Task.WhenAll(ids.Take(8).Select(id => admin.PostAsync($"{Users}/{id}", null)));
            adds.Should().OnlyContain(r => r.StatusCode == HttpStatusCode.Created);
            var remove = Task.WhenAll(ids.Take(4).Select(id => admin.DeleteAsync($"{Users}/{id}")));
            var add = Task.WhenAll(ids.Skip(8).Select(id => admin.PostAsync($"{Users}/{id}", null)));
            (await remove).Should().OnlyContain(r => r.StatusCode == HttpStatusCode.NoContent);
            (await add).Should().OnlyContain(r => r.StatusCode == HttpStatusCode.Created);
        }

        using var restarted = Start();
        var access = restarted.Services.GetRequiredService<IAllowListService>();
        access.GetAllowedUsers().Select(u => u.DiscordUserId)
            .Should().BeEquivalentTo(ids.Skip(4).Append(Seed).Append(TestAuthHandler.TestUserId));
    }
}
