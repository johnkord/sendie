export interface User {
  discordId: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
  isAdmin: boolean;
  isAllowed: boolean;
}

export interface AllowedUser {
  discordUserId: string;
  addedAt: string;
  addedByAdminId: string;
  canRemove: boolean;
}

export interface AdminUsersResponse {
  admins: string[];
  users: AllowedUser[];
}

async function requireAdminSuccess(response: Response, fallback: string): Promise<void> {
  if (response.ok) return;
  if (response.status === 401) throw new Error('Sign in again to manage the allow-list.');
  if (response.status === 403) throw new Error('Administrator access is required.');
  if (response.headers.get('content-type')?.includes('application/json')) {
    let body: unknown;
    try {
      body = await response.json();
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
    }
    if (body && typeof body === 'object' && 'error' in body && typeof body.error === 'string' && body.error) {
      throw new Error(body.error);
    }
  }
  throw new Error(fallback);
}

class AuthService {
  /**
   * Get the currently authenticated user's information.
   * Returns null if not authenticated.
   */
  async getCurrentUser(): Promise<User | null> {
    try {
      const response = await fetch('/api/auth/me');
      if (response.status === 401) return null;
      if (!response.ok) throw new Error('Failed to get user');
      return await response.json();
    } catch {
      return null;
    }
  }

  /**
   * Redirect to Discord OAuth login.
   */
  login(returnUrl?: string): void {
    // Room fragments contain browser-only credentials; never put one in an OAuth request.
    const path = returnUrl ? new URL(returnUrl, window.location.origin).pathname : '/';
    const target = path === '/admin' ? '/admin' : '/';
    window.location.href = `/api/auth/login?returnUrl=${encodeURIComponent(target)}`;
  }

  /**
   * Log out the current user.
   */
  async logout(): Promise<void> {
    await fetch('/api/auth/logout', { method: 'POST' });
    window.location.href = '/';
  }

  /**
   * Get all allowed users (admin only).
   */
  async getAllowedUsers(): Promise<AdminUsersResponse> {
    const response = await fetch('/api/admin/users');
    await requireAdminSuccess(response, 'Could not load the allow-list.');
    return await response.json();
  }

  /**
   * Add a user to the allow-list (admin only).
   */
  async addUser(discordUserId: string): Promise<void> {
    const response = await fetch(`/api/admin/users/${discordUserId}`, {
      method: 'POST',
    });
    await requireAdminSuccess(response, 'Could not confirm the addition. Refresh the list before retrying.');
  }

  /**
   * Remove a user from the allow-list (admin only).
   */
  async removeUser(discordUserId: string): Promise<void> {
    const response = await fetch(`/api/admin/users/${discordUserId}`, {
      method: 'DELETE',
    });
    await requireAdminSuccess(response, 'Could not confirm the removal. Refresh the list before retrying.');
  }
}

export const authService = new AuthService();
