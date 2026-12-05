using Sendie.Server.Models;

namespace Sendie.Server.Services;

internal static class IceDiscovery
{
    private static readonly string[] Defaults = [
        "stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302", "stun:stun2.l.google.com:19302"
    ];

    public static IceServerConfig[] Read(IConfiguration configuration)
    {
        var ice = configuration.GetSection("Ice");
        if (ice.Value is not (null or "")) throw new InvalidOperationException("Ice must be a configuration object.");
        var options = ice.GetChildren().ToArray();
        if (options.Any(o => !o.Key.Equals("Disabled", StringComparison.OrdinalIgnoreCase) &&
                             !o.Key.Equals("StunUrls", StringComparison.OrdinalIgnoreCase)))
            throw new InvalidOperationException("Unknown Ice option. Use Ice:StunUrls or Ice:Disabled.");
        if (ice.GetValue<bool>("Disabled")) return [];

        // Looking up the key (not just its children) distinguishes an explicit []
        // from no configuration. Never silently replace an empty list with Google.
        var list = options.SingleOrDefault(o => o.Key.Equals("StunUrls", StringComparison.OrdinalIgnoreCase));
        if (list?.Value is not (null or "")) throw new InvalidOperationException("Ice:StunUrls must be an array.");
        var urls = list == null ? Defaults : list.GetChildren().Select(entry =>
            int.TryParse(entry.Key, out _) ? entry.Value : null).ToArray();
        if (urls.Length > 16) throw new InvalidOperationException("Ice:StunUrls supports up to 16 discovery URLs.");
        return urls.Select(url => IsStunUrl(url)
            ? new IceServerConfig([url!])
            : throw new InvalidOperationException("Invalid Ice:StunUrls entry. Use stun: or stuns: host[:port], without credentials.")).ToArray();
    }

    private static bool IsStunUrl(string? url)
    {
        if (url == null || url.Length > 300) return false;
        var colon = url.IndexOf(':');
        if (colon < 0 || url[..colon] is not ("stun" or "stuns")) return false;
        var authority = url[(colon + 1)..];
        return authority.Length > 0 && authority[^1] != ':' &&
            authority.All(c => char.IsAsciiLetterOrDigit(c) || c is '.' or '-' or '[' or ']' or ':') &&
            Uri.TryCreate("http://" + authority, UriKind.Absolute, out var parsed) &&
            parsed.HostNameType is UriHostNameType.Dns or UriHostNameType.IPv4 or UriHostNameType.IPv6 && parsed.Port > 0;
    }
}
