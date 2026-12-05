using System.Diagnostics.Metrics;
using System.Globalization;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace Sendie.Server.Services;

/// <summary>
/// Configuration grants are immutable. Runtime grants are published only after committing to disk.
/// </summary>
public sealed class AllowListService : IAllowListService, IDisposable
{
    private readonly HashSet<string> _admins;
    private readonly Dictionary<string, AllowedUser> _configuredUsers;
    private Dictionary<string, PersistedUser> _runtimeUsers;
    private readonly ILogger<AllowListService> _logger;
    private readonly string _persistencePath;
    private readonly FileStream _writerLease;
    private readonly object _gate = new();
    private static readonly Meter Meter = new("Sendie.Server.AccessControl");
    private static readonly Counter<long> WriteFailures = Meter.CreateCounter<long>("sendie.allowlist.write.failures");
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        WriteIndented = true,
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        RespectRequiredConstructorParameters = true,
        RespectNullableAnnotations = true,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
        AllowDuplicateProperties = false
    };

    private sealed record PersistedUser(string DiscordUserId, DateTime AddedAt, string AddedByAdminId);

    public AllowListService(IConfiguration config, ILogger<AllowListService> logger, IWebHostEnvironment env)
    {
        _logger = logger;
        var dataDir = config["DataDirectory"] ?? Path.Combine(env.ContentRootPath, "data");
        Directory.CreateDirectory(dataDir);
        _persistencePath = Path.Combine(dataDir, "allowlist.json");

        _admins = new(config.GetSection("AccessControl:Admins").Get<string[]>() ?? [], StringComparer.Ordinal);
        var seeds = config.GetSection("AccessControl:InitialAllowList").Get<string[]>() ?? [];
        var now = DateTime.UtcNow;
        _configuredUsers = _admins.Union(seeds, StringComparer.Ordinal).ToDictionary(
            id => id, id => new AllowedUser(id, now, "config", CanRemove: false), StringComparer.Ordinal);
        // Each server authorizes from memory. Never let overlapping processes serve divergent snapshots.
        try
        {
            _writerLease = new FileStream(_persistencePath + ".lock", FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            throw new InvalidOperationException("The allow-list requires exclusive access to its data directory. Check storage access and run only one server.", ex);
        }

        try
        {
            _runtimeUsers = LoadPersistedUsers();
        }
        catch (InvalidOperationException)
        {
            _writerLease.Dispose();
            throw;
        }
        _logger.LogInformation("Loaded {AdminCount} admins, {ConfiguredCount} configuration grants and {RuntimeCount} runtime grants",
            _admins.Count, _configuredUsers.Count, _runtimeUsers.Count);
    }

    private static bool IsValidDiscordId(string? id) =>
        id is { Length: >= 17 and <= 19 } && id.All(char.IsDigit);

    private static bool IsValidGrantor(string? id) =>
        ulong.TryParse(id, NumberStyles.None, CultureInfo.InvariantCulture, out var snowflake) && snowflake != 0;

    private Dictionary<string, PersistedUser> LoadPersistedUsers()
    {
        var runtime = new Dictionary<string, PersistedUser>(StringComparer.Ordinal);
        try
        {
            using var file = File.OpenRead(_persistencePath);
            var users = JsonSerializer.Deserialize<List<PersistedUser>>(file, JsonOptions)
                ?? throw new JsonException("Expected an array of runtime grants.");
            foreach (var user in users)
            {
                if (user is null || !IsValidDiscordId(user.DiscordUserId) || !IsValidGrantor(user.AddedByAdminId) ||
                    !runtime.TryAdd(user.DiscordUserId, user))
                    throw new JsonException("Invalid or duplicate runtime grant.");
            }
        }
        catch (FileNotFoundException) when (new FileInfo(_persistencePath).LinkTarget is null)
        {
            // A new installation has no runtime grants. An unreadable policy is not a new installation.
        }
        catch (Exception ex) when (ex is JsonException or IOException or UnauthorizedAccessException)
        {
            throw new InvalidOperationException("Cannot load the persisted allow-list. Repair or restore it before starting.", ex);
        }
        return runtime;
    }

    // Called under _gate: a second writer must plan from the last committed state, not from a pending change.
    private bool TryCommit(Dictionary<string, PersistedUser> planned)
    {
        ObjectDisposedException.ThrowIf(!_writerLease.CanWrite, this);
        var stagedPath = _persistencePath + ".tmp";
        var staged = false;
        try
        {
            // Remove any uncommitted file from an interrupted write. CreateNew does not follow a stale link.
            File.Delete(stagedPath);
            using (var file = new FileStream(stagedPath, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                staged = true;
                JsonSerializer.Serialize(file, planned.Values, JsonOptions);
                file.Flush(flushToDisk: true);
            }
            File.Move(stagedPath, _persistencePath, overwrite: true);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            WriteFailures.Add(1);
            _logger.LogError(ex, "Could not persist allow-list change");
            if (staged)
            {
                try { File.Delete(stagedPath); }
                catch (Exception cleanupError) when (cleanupError is IOException or UnauthorizedAccessException)
                {
                    _logger.LogWarning(cleanupError, "Could not discard uncommitted allow-list file");
                }
            }
            return false;
        }

        _runtimeUsers = planned;
        return true;
    }

    public bool IsAllowed(string discordUserId)
    {
        lock (_gate)
            return _configuredUsers.ContainsKey(discordUserId) || _runtimeUsers.ContainsKey(discordUserId);
    }

    public bool IsAdmin(string discordUserId) => _admins.Contains(discordUserId);

    private bool CanChangeAccess(string adminId)
    {
        if (IsAdmin(adminId) && IsValidGrantor(adminId)) return true;
        _logger.LogWarning("Denied an allow-list change by account {UserId}", adminId);
        return false;
    }

    public AllowListChange AddUser(string discordUserId, string addedByAdminId)
    {
        if (!CanChangeAccess(addedByAdminId)) return AllowListChange.Forbidden;
        if (!IsValidDiscordId(discordUserId)) return AllowListChange.InvalidDiscordId;
        lock (_gate)
        {
            if (_configuredUsers.ContainsKey(discordUserId) || _runtimeUsers.ContainsKey(discordUserId))
                return AllowListChange.AlreadyAllowed;

            var planned = new Dictionary<string, PersistedUser>(_runtimeUsers, StringComparer.Ordinal)
            {
                [discordUserId] = new(discordUserId, DateTime.UtcNow, addedByAdminId)
            };
            if (!TryCommit(planned)) return AllowListChange.PersistenceFailed;
            _logger.LogInformation("Admin {AdminId} added user {UserId} to the allow-list", addedByAdminId, discordUserId);
            return AllowListChange.Changed;
        }
    }

    public AllowListChange RemoveUser(string discordUserId, string removedByAdminId)
    {
        if (!CanChangeAccess(removedByAdminId)) return AllowListChange.Forbidden;
        lock (_gate)
        {
            if (_configuredUsers.ContainsKey(discordUserId)) return AllowListChange.ConfigurationManaged;
            if (!_runtimeUsers.ContainsKey(discordUserId)) return AllowListChange.NotFound;

            var planned = new Dictionary<string, PersistedUser>(_runtimeUsers, StringComparer.Ordinal);
            planned.Remove(discordUserId);
            if (!TryCommit(planned)) return AllowListChange.PersistenceFailed;
            _logger.LogInformation("Admin {AdminId} removed user {UserId} from the allow-list", removedByAdminId, discordUserId);
            return AllowListChange.Changed;
        }
    }

    public IReadOnlyList<AllowedUser> GetAllowedUsers()
    {
        lock (_gate)
            return [.. _configuredUsers.Values, .. _runtimeUsers.Values
                .Where(u => !_configuredUsers.ContainsKey(u.DiscordUserId))
                .Select(u => new AllowedUser(u.DiscordUserId, u.AddedAt, u.AddedByAdminId, CanRemove: true))];
    }

    public IReadOnlyList<string> GetAdmins() => [.. _admins];

    public void Dispose()
    {
        // Leave the lock file in place; the OS releases exclusive ownership when the handle closes.
        lock (_gate) _writerLease.Dispose();
    }
}
