#:sdk Microsoft.NET.Sdk.Web
#:project ../../../server/Sendie.Server/Sendie.Server.csproj
#:property PublishAot=false
using System.Net;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.Claims;
using System.Text.Json;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.Extensions.Options;
using Microsoft.Win32.SafeHandles;
using Sendie.Server;

const string hostId = "710000000000000001";
const string memberId = "710000000000000002";
const string cookieName = "fixture-host";
const string scheme = CookieAuthenticationDefaults.AuthenticationScheme;
if (args.Length != 1) throw new ArgumentException("Expected the built SPA directory.");
if (!Console.IsInputRedirected || !Console.IsOutputRedirected || !HasParentPipe(0) || !HasParentPipe(1))
    throw new InvalidOperationException("The browser fixture requires private parent-process pipes, not a terminal or log file.");

var spaRoot = Path.GetFullPath(args[0]);
if (!File.Exists(Path.Combine(spaRoot, "index.html")))
    throw new FileNotFoundException("Build the SPA before running the browser fixture.");
var dataRoot = Path.GetFullPath($".sendie-fixture-{Guid.NewGuid():N}");
if (dataRoot.StartsWith(Path.TrimEndingDirectorySeparator(spaRoot) + Path.DirectorySeparatorChar, StringComparison.Ordinal))
    throw new InvalidOperationException("Run from outside the served asset directory.");

try
{
    var builder = WebApplication.CreateBuilder(new WebApplicationOptions
    {
        WebRootPath = spaRoot,
        EnvironmentName = "LoopbackFixture"
    });
    // Never inherit operator credentials, listeners, trusted proxies or durable state.
    builder.Configuration.Sources.Clear();
    builder.Configuration.AddInMemoryCollection(new Dictionary<string, string?>
    {
        ["AccessControl:Admins:0"] = hostId, ["DataDirectory"] = dataRoot, ["Ice:Disabled"] = "true",
        ["AccessControl:InitialAllowList:0"] = memberId,
        ["Discord:ClientId"] = "unused-fixture-id", ["Discord:ClientSecret"] = "unused-fixture-secret"
    });
    builder.WebHost.ConfigureKestrel(options => options.Listen(IPAddress.Loopback, 0));
    builder.Logging.ClearProviders();
    builder.AddSendieServices();
    builder.Services.AddDataProtection().UseEphemeralDataProtectionProvider();
    builder.Services.PostConfigure<CookieAuthenticationOptions>(scheme, options =>
    {
        options.Cookie.Name = cookieName;
        options.Cookie.SameSite = SameSiteMode.Strict;
        options.Cookie.SecurePolicy = CookieSecurePolicy.SameAsRequest;
    });
    await using var app = builder.Build();
    app.Use(async (http, next) =>
    {
        var authority = $"127.0.0.1:{http.Connection.LocalPort}";
        if (http.Request.Host.ToString() != authority ||
            (http.Request.Headers.TryGetValue("Origin", out var value) && value != $"http://{authority}"))
        {
            http.Response.StatusCode = StatusCodes.Status403Forbidden;
            return;
        }
        // No external identity/ICE traffic in a local synthetic-content fixture.
        if (http.Request.Path is { Value: "/api/auth/login" or "/signin-discord" } || http.Request.Path.StartsWithSegments("/probe"))
        {
            http.Response.StatusCode = StatusCodes.Status404NotFound;
            return;
        }
        http.Response.OnStarting(() =>
        {
            http.Response.Headers.ContentSecurityPolicy =
                "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; worker-src 'self'; " +
                "style-src 'self' 'unsafe-inline'; media-src 'self' blob:; img-src 'self' data: blob:; " +
                "frame-ancestors 'none'; base-uri 'none'; object-src 'none'";
            http.Response.Headers.CacheControl = "no-store";
            http.Response.Headers["Referrer-Policy"] = "no-referrer";
            http.Response.Headers.XContentTypeOptions = "nosniff";
            return Task.CompletedTask;
        });
        await next();
    });
    app.UseDefaultFiles();
    app.UseStaticFiles();
    app.UseSendie();
    foreach (var path in new[] { "/admin", "/v3/s/{id?}", "/v2/s/{**legacy}", "/s/{**legacy}" })
        app.MapFallbackToFile(path, "index.html");
    await app.StartAsync();
    // Only the parent runner receives these ephemeral cookies. No HTTP fixture-login endpoint exists.
    var properties = new AuthenticationProperties { IssuedUtc = DateTimeOffset.UtcNow, ExpiresUtc = DateTimeOffset.UtcNow.AddHours(1) };
    var format = app.Services.GetRequiredService<IOptionsMonitor<CookieAuthenticationOptions>>().Get(scheme).TicketDataFormat;
    string Ticket(string id, string name) => format.Protect(new AuthenticationTicket(new ClaimsPrincipal(new ClaimsIdentity([
        new Claim("urn:discord:id", id), new Claim("urn:discord:username", name)
    ], scheme)), properties, scheme));
    Console.WriteLine(JsonSerializer.Serialize(new
    {
        origin = app.Urls.Single(), hostTicket = Ticket(hostId, "fixture-host"), memberTicket = Ticket(memberId, "fixture-member")
    }, JsonSerializerOptions.Web));
    await Console.In.ReadLineAsync();
    await app.StopAsync();
}
finally
{
    if (Directory.Exists(dataRoot)) Directory.Delete(dataRoot, recursive: true);
}

static bool HasParentPipe(int fd)
{
    if (OperatingSystem.IsLinux())
        return new FileInfo($"/proc/self/fd/{fd}").LinkTarget is string target &&
            (target.StartsWith("pipe:[", StringComparison.Ordinal) || target.StartsWith("socket:[", StringComparison.Ordinal));
    // On systems without procfs use the runtime's native pipe-handle check.
    var raw = OperatingSystem.IsWindows() ? GetStdHandle(fd == 0 ? -10 : -11) : new IntPtr(fd);
    using var handle = new SafePipeHandle(raw, ownsHandle: false);
    try
    {
        using var pipe = new AnonymousPipeClientStream(fd == 0 ? PipeDirection.In : PipeDirection.Out, handle);
        return pipe.IsConnected;
    }
    catch (Exception e) when (e is ArgumentException or IOException or UnauthorizedAccessException)
    {
        return false;
    }
}

[DllImport("kernel32.dll")]
static extern IntPtr GetStdHandle(int nStdHandle);
