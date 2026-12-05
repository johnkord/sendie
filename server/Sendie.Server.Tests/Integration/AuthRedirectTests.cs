using System.Net;
using System.Net.Http;
using AspNet.Security.OAuth.Discord;
using FluentAssertions;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;
using Xunit;

namespace Sendie.Server.Tests.Integration;

/// <summary>
/// Phase 0 regression tests: the open-redirect protection on /api/auth/login
/// must reject any returnUrl that is not strictly a relative path under the
/// application root.
/// </summary>
public class AuthRedirectTests : IClassFixture<WebApplicationFactory<Program>>
{
    private readonly WebApplicationFactory<Program> _factory;

    public AuthRedirectTests(WebApplicationFactory<Program> factory)
    {
        _factory = factory;
    }

    [Theory]
    [InlineData("https://evil.example/")]                  // absolute http(s) URL
    [InlineData("//evil.example/path")]                    // protocol-relative
    [InlineData("/\\\\evil.example/")]                     // backslash variant
    [InlineData("javascript:alert(1)")]                    // js scheme
    [InlineData("http://localhost:5173/admin")]            // looks-local
    public async Task Login_RejectsUnsafeReturnUrl(string returnUrl)
    {
        // Don't follow redirects so we can inspect the Location header.
        var client = _factory.CreateClient(new WebApplicationFactoryClientOptions
        {
            AllowAutoRedirect = false,
        });

        var resp = await client.GetAsync($"/api/auth/login?returnUrl={Uri.EscapeDataString(returnUrl)}");

        // Auth challenge results in either a 302 to Discord OR a 401 if Discord OAuth
        // isn't fully wired in tests. Either way, the response must not include the
        // attacker-controlled URL anywhere in headers/body.
        var location = resp.Headers.Location?.ToString() ?? "";
        var body = await resp.Content.ReadAsStringAsync();
        location.Should().NotContain("evil.example");
        body.Should().NotContain("evil.example");
        location.Should().NotContain("javascript:");
    }

    [Fact]
    public async Task Login_ReturnsDevelopmentUsersToTheirRequestedFrontendPage()
    {
        using var client = _factory.CreateClient(new WebApplicationFactoryClientOptions
        {
            AllowAutoRedirect = false,
        });

        using var response = await client.GetAsync("/api/auth/login?returnUrl=/admin");
        response.StatusCode.Should().Be(HttpStatusCode.Redirect);
        var state = QueryHelpers.ParseQuery(response.Headers.Location!.Query)["state"].ToString();
        var discord = _factory.Services.GetRequiredService<IOptionsMonitor<DiscordAuthenticationOptions>>()
            .Get(DiscordAuthenticationDefaults.AuthenticationScheme);
        discord.StateDataFormat.Unprotect(state)!.RedirectUri.Should().Be("http://localhost:5173/admin");
    }

    [Fact]
    public async Task InvalidCallbackIsNeutralAndDoesNotEchoProviderInput()
    {
        using var client = _factory.CreateClient(new WebApplicationFactoryClientOptions { AllowAutoRedirect = false });
        var response = await client.GetAsync("/signin-discord?error=access_denied&state=local-invalid");
        response.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        response.Headers.Location.Should().BeNull();
        response.Headers.CacheControl!.NoStore.Should().BeTrue();
        (await response.Content.ReadAsStringAsync()).Should().NotContain("local-invalid");
    }
}
