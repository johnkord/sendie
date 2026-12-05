namespace Sendie.Server.Services;

/// <summary>
/// Service for managing the allow-list of Discord users who can access the application.
/// Admins are defined at configuration time and can add/remove users at runtime.
/// </summary>
public interface IAllowListService
{
    /// <summary>
    /// Check if a Discord user is allowed to access the application.
    /// </summary>
    bool IsAllowed(string discordUserId);

    /// <summary>
    /// Check if a Discord user is an administrator.
    /// </summary>
    bool IsAdmin(string discordUserId);

    /// <summary>
    /// Add a user to the allow-list. Only admins can perform this action.
    /// </summary>
    /// <returns>Changed only after the runtime grant has been persisted.</returns>
    AllowListChange AddUser(string discordUserId, string addedByAdminId);

    /// <summary>
    /// Remove a user from the allow-list. Only admins can perform this action.
    /// Configuration grants (including admins) cannot be removed.
    /// </summary>
    /// <returns>Changed only after the runtime grant's removal has been persisted.</returns>
    AllowListChange RemoveUser(string discordUserId, string removedByAdminId);

    /// <summary>
    /// Get all users on the allow-list.
    /// </summary>
    IReadOnlyList<AllowedUser> GetAllowedUsers();

    /// <summary>
    /// Get all admin Discord user IDs.
    /// </summary>
    IReadOnlyList<string> GetAdmins();
}

/// <summary>
/// Represents a user on the allow-list.
/// </summary>
public sealed record AllowedUser(
    string DiscordUserId,
    DateTime AddedAt,
    string AddedByAdminId,
    bool CanRemove
);

public enum AllowListChange
{
    Changed,
    AlreadyAllowed,
    NotFound,
    ConfigurationManaged,
    InvalidDiscordId,
    Forbidden,
    PersistenceFailed
}
