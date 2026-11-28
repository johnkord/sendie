using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.StaticFiles;

[assembly: HostingStartup(typeof(Sendie.ClientHosting.ClientHostingStartup))]

namespace Sendie.ClientHosting;

// Serves the built client from wwwroot/ on App Service, where there is no nginx container, without changing Sendie.Server.
public sealed class ClientHostingStartup : IHostingStartup, IStartupFilter
{
    // The same policies as client/nginx.conf.
    private const string ClientPolicy = "default-src 'self'; connect-src 'self'; img-src 'self' https://cdn.discordapp.com data:; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; worker-src 'self' blob:; media-src 'self' blob:; object-src 'none'";
    private const string StreamPolicy = "default-src 'self'; script-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'self'; base-uri 'none'; object-src 'none'; media-src 'self' blob:; worker-src 'self' blob:";
    private static readonly string[] Backend = ["/api", "/hubs", "/signin-discord", "/health"];

    public void Configure(IWebHostBuilder builder) => builder.ConfigureServices(services =>
    {
        // Unauthenticated API and hub calls get the cookie scheme's 401 instead of a redirect to Discord.
        services.PostConfigure<AuthenticationOptions>(options =>
            options.DefaultChallengeScheme = CookieAuthenticationDefaults.AuthenticationScheme);
        services.AddTransient<IStartupFilter, ClientHostingStartup>();
    });

    public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next) => app =>
    {
        var healthOnlyHost = app.ApplicationServices.GetRequiredService<IConfiguration>()["SendieHosting:HealthOnlyHost"];
        if (!string.IsNullOrEmpty(healthOnlyHost))
        {
            // Sign-in cookies and the Discord redirect belong to the custom domain, so the default name serves only health.
            if (Uri.CheckHostName(healthOnlyHost) != UriHostNameType.Dns || !healthOnlyHost.EndsWith(".azurewebsites.net", StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("SendieHosting:HealthOnlyHost must be the app's default *.azurewebsites.net hostname.");
            app.Use(async (context, invokeNext) =>
            {
                if (string.Equals(context.Request.Host.Host.TrimEnd('.'), healthOnlyHost, StringComparison.OrdinalIgnoreCase) &&
                    !((HttpMethods.IsGet(context.Request.Method) || HttpMethods.IsHead(context.Request.Method)) && context.Request.Path == "/health"))
                {
                    context.Response.Headers.CacheControl = "no-store";
                    context.Response.StatusCode = StatusCodes.Status404NotFound;
                    return;
                }
                await invokeNext();
            });
        }
        app.MapWhen(context => (HttpMethods.IsGet(context.Request.Method) || HttpMethods.IsHead(context.Request.Method))
            && !Backend.Any(prefix => context.Request.Path.StartsWithSegments(prefix)), client =>
        {
            client.Use(async (context, invokeNext) =>
            {
                if (!Path.HasExtension(context.Request.Path.Value) && !context.Request.Path.StartsWithSegments("/streamsaver"))
                    context.Request.Path = "/index.html";
                await invokeNext();
            });
            client.UseStaticFiles(new StaticFileOptions { OnPrepareResponse = SetHeaders });
            client.Run(context =>
            {
                context.Response.StatusCode = StatusCodes.Status404NotFound;
                return Task.CompletedTask;
            });
        });
        next(app);
    };

    private static void SetHeaders(StaticFileResponseContext file)
    {
        var path = file.Context.Request.Path;
        var headers = file.Context.Response.Headers;
        var stream = path.StartsWithSegments("/streamsaver");
        headers.ContentSecurityPolicy = stream ? StreamPolicy : ClientPolicy;
        headers.XFrameOptions = stream ? "SAMEORIGIN" : "DENY";
        headers.XContentTypeOptions = "nosniff";
        headers["Referrer-Policy"] = "strict-origin-when-cross-origin";
        headers["Permissions-Policy"] = "camera=(self), microphone=(self), geolocation=(), interest-cohort=()";
        headers["X-Robots-Tag"] = "noindex, nofollow";
        headers.CacheControl = path.StartsWithSegments("/assets") ? "public, max-age=31536000, immutable" : "no-store";
        if (stream) headers["Service-Worker-Allowed"] = "/streamsaver/";
    }
}
