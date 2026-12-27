import { clearApiCache } from '../pwa/apiCache';

const BASE_URL = import.meta.env.VITE_API_URL || '';

interface RequestOptions extends RequestInit {
  params?: Record<string, string | number>;
}

export interface AuthSessionUser {
  id: string;
  email: string;
  username: string;
  display_name?: string;
  is_admin?: boolean;
}

export type AuthEvent =
  | { type: 'refreshed' | 'synced'; user: AuthSessionUser; accessToken: string; refreshToken: string }
  | { type: 'expired' }
  /** Another tab signed out. */
  | { type: 'signedOut' }
  /** The session could not be renewed right now, but may still be valid. */
  | { type: 'unavailable' };

/** `unavailable`: network error or server trouble, so the session may still be good. */
type RefreshResult = 'refreshed' | 'expired' | 'unavailable';

/** A failed API request. `status` is 0 when the server could not be reached. */
export class ApiError extends Error {
  readonly status: number;
  /** True when trying the same thing again later may work. */
  readonly retryable: boolean;

  constructor(message: string, status: number, retryable = false) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.retryable = retryable;
  }
}

export const SESSION_UNAVAILABLE_MESSAGE =
  "Couldn't reach the server to renew your session. You're still signed in, please try again.";

// The free host can take up to a minute to wake up.
const REFRESH_TIMEOUT_MS = 75_000;

// Auth endpoints that must never trigger the refresh logic
// (they either issue credentials themselves or would loop).
const CREDENTIAL_ENDPOINTS = [
  '/auth/login',
  '/auth/register',
  '/auth/token',
  '/auth/refresh',
  '/auth/logout',
  '/auth/forgot-password',
  '/auth/verify-otp',
  '/auth/reset-password',
];

/** The user id inside an access token, or null if it can't be read. */
const tokenUserId = (token: string | null): string | null => {
  try {
    const payload = token!.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(atob(payload)).sub ?? null;
  } catch {
    return null;
  }
};

const TOKEN_KEY = 'anime_ai_token';
const REFRESH_TOKEN_KEY = 'anime_ai_refresh_token';
const USER_KEY = 'anime_ai_user';

/**
 * Run `task` in one tab at a time. Refresh tokens are single-use, so two tabs spending the
 * same one would sign the user out. Browsers without Web Locks just run it.
 */
const withRefreshLock = <T>(task: () => Promise<T>): Promise<T> =>
  typeof navigator !== 'undefined' && navigator.locks
    ? navigator.locks.request('anime_ai_refresh', task)
    : task();

class ApiClient {
  // Always read from localStorage, never kept in memory: another tab may have renewed the
  // tokens, signed out, or signed in as someone else since this tab last looked.
  private get token(): string | null {
    return localStorage.getItem(TOKEN_KEY);
  }
  private get refreshToken(): string | null {
    return localStorage.getItem(REFRESH_TOKEN_KEY);
  }
  // Refresh tokens are single-use (rotated by the backend), so concurrent 401s
  // must share one in-flight refresh instead of each spending the same token.
  private refreshPromise: Promise<RefreshResult> | null = null;
  private authListeners = new Set<(event: AuthEvent) => void>();

  constructor() {
    // Fires only for changes made by other tabs.
    if (typeof window !== 'undefined') {
      window.addEventListener('storage', (event) => this.handleStorageChange(event.key));
    }
  }

  /** Another tab signed in, signed out or renewed the session: tell this tab's app. */
  private handleStorageChange(key: string | null) {
    // A null key means the whole storage was cleared.
    if (key !== null && ![TOKEN_KEY, REFRESH_TOKEN_KEY, USER_KEY].includes(key)) return;

    const { token, refreshToken } = this;
    const storedUser = localStorage.getItem(USER_KEY);
    if (!token || !storedUser) {
      this.emitAuthEvent({ type: 'signedOut' });
      return;
    }
    try {
      const user: AuthSessionUser = JSON.parse(storedUser);
      // The keys are written one after another. Skip half-written states; the event for
      // the last key follows.
      if (!refreshToken || user.id !== tokenUserId(token)) return;
      this.emitAuthEvent({ type: 'synced', user, accessToken: token, refreshToken });
    } catch {
      // unreadable user: ignore
    }
  }

  onAuthEvent(listener: (event: AuthEvent) => void): () => void {
    this.authListeners.add(listener);
    return () => this.authListeners.delete(listener);
  }

  private emitAuthEvent(event: AuthEvent) {
    this.authListeners.forEach((listener) => listener(event));
  }

  setToken(token: string) {
    localStorage.setItem(TOKEN_KEY, token);
  }

  getToken(): string | null {
    return this.token;
  }

  setRefreshToken(token: string) {
    localStorage.setItem(REFRESH_TOKEN_KEY, token);
  }

  getRefreshToken(): string | null {
    return this.refreshToken;
  }

  /** Forget the session, on logout and on expiry. */
  clearTokens() {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(REFRESH_TOKEN_KEY);
    void clearApiCache();
  }

  async request<T>(endpoint: string, options: RequestOptions = {}): Promise<T> {
    const { params, headers, ...customOptions } = options;
    
    let url = `${BASE_URL}${endpoint}`;
    if (params) {
      const searchParams = new URLSearchParams();
      Object.entries(params).forEach(([key, val]) => {
        if (val !== undefined && val !== null) {
          searchParams.append(key, String(val));
        }
      });
      const queryString = searchParams.toString();
      if (queryString) {
        url += `?${queryString}`;
      }
    }

    const defaultHeaders: Record<string, string> = {};
    if (!(options.body instanceof FormData)) {
      defaultHeaders['Content-Type'] = 'application/json';
    }

    const sentToken = this.token;
    const send = (token: string | null) => {
      const authHeaders: Record<string, string> = { ...defaultHeaders };
      if (token) {
        authHeaders['Authorization'] = `Bearer ${token}`;
      }
      return fetch(url, {
        ...customOptions,
        headers: {
          ...authHeaders,
          ...headers,
        },
      });
    };

    let response = await send(sentToken);

    const isCredentialEndpoint = CREDENTIAL_ENDPOINTS.some((p) => endpoint.startsWith(p));
    if (response.status === 401 && sentToken && !isCredentialEndpoint) {
      const result = await this.refreshSession(sentToken);

      if (result === 'unavailable') {
        throw new ApiError(SESSION_UNAVAILABLE_MESSAGE, 0, true);
      }
      if (result === 'refreshed' && this.belongsToSameUser(sentToken)) {
        response = await send(this.token);
      }
      // Otherwise the session ended, or someone else signed in meanwhile. Their account must
      // not carry out this request, so it fails with the original 401.
    }

    if (!response.ok) {
      let errorMessage = 'An error occurred';
      try {
        const errorData = await response.json();
        // FastAPI reports invalid fields as a list of { msg }.
        const detail = Array.isArray(errorData.detail) ? errorData.detail[0]?.msg : errorData.detail;
        errorMessage = detail || errorData.message || errorMessage;
      } catch {
        errorMessage = response.statusText || errorMessage;
      }
      throw new ApiError(errorMessage, response.status, response.status >= 500);
    }

    // Handle 204 No Content or similar empty responses
    if (response.status === 204) {
      return {} as T;
    }

    return response.json();
  }

  async get<T>(endpoint: string, options?: RequestOptions): Promise<T> {
    return this.request<T>(endpoint, { ...options, method: 'GET' });
  }

  async post<T>(endpoint: string, body?: any, options?: RequestOptions): Promise<T> {
    const isFormData = body instanceof FormData;
    return this.request<T>(endpoint, {
      ...options,
      method: 'POST',
      body: isFormData ? body : (body ? JSON.stringify(body) : undefined),
    });
  }

  async put<T>(endpoint: string, body?: any, options?: RequestOptions): Promise<T> {
    const isFormData = body instanceof FormData;
    return this.request<T>(endpoint, {
      ...options,
      method: 'PUT',
      body: isFormData ? body : (body ? JSON.stringify(body) : undefined),
    });
  }

  async patch<T>(endpoint: string, body?: any, options?: RequestOptions): Promise<T> {
    const isFormData = body instanceof FormData;
    return this.request<T>(endpoint, {
      ...options,
      method: 'PATCH',
      body: isFormData ? body : (body ? JSON.stringify(body) : undefined),
    });
  }

  async delete<T>(endpoint: string, options?: RequestOptions): Promise<T> {
    return this.request<T>(endpoint, { ...options, method: 'DELETE' });
  }

  private belongsToSameUser(sentToken: string): boolean {
    const userId = tokenUserId(sentToken);
    return userId !== null && userId === tokenUserId(this.token);
  }

  /**
   * Exchange the stored refresh token for a new access/refresh token pair.
   * Concurrent callers share one request, and tabs take turns. If the tokens were already
   * replaced since `failedToken` was used (by another request or tab), those are kept.
   *
   * Only a 401 from /auth/refresh means the session is over. After anything else (offline,
   * server asleep, 5xx, 429) the tokens are kept, so the user can simply try again.
   */
  refreshSession(failedToken: string | null = this.token): Promise<RefreshResult> {
    if (this.hasNewerToken(failedToken)) return Promise.resolve('refreshed');
    if (!this.refreshPromise) {
      this.refreshPromise = withRefreshLock(() => this.requestNewTokens(failedToken))
        .then((result) => {
          if (result === 'expired') this.expireSession();
          if (result === 'unavailable') this.emitAuthEvent({ type: 'unavailable' });
          return result;
        })
        .finally(() => {
          this.refreshPromise = null;
        });
    }
    return this.refreshPromise;
  }

  private hasNewerToken(failedToken: string | null): boolean {
    return this.token !== null && this.token !== failedToken;
  }

  private async requestNewTokens(failedToken: string | null): Promise<RefreshResult> {
    // Another tab may have renewed the session while this one waited for the lock.
    if (this.hasNewerToken(failedToken)) return 'refreshed';

    const tokenToSpend = this.refreshToken;
    if (!tokenToSpend) return 'expired'; // nothing to renew it with
    try {
      const res = await fetch(`${BASE_URL}/auth/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refresh_token: tokenToSpend }),
        signal: AbortSignal.timeout?.(REFRESH_TIMEOUT_MS),
      });
      if (res.status === 401) {
        // Only this token is dead. Someone may have signed in again in the meantime.
        return this.refreshToken === tokenToSpend ? 'expired' : this.currentState();
      }
      if (!res.ok) return 'unavailable';
      const data = await res.json();
      if (!data?.access_token || !data?.refresh_token) return 'unavailable';

      if (this.refreshToken !== tokenToSpend) {
        // The user signed out (or in again) while waiting. Don't bring the old session
        // back, and don't leave its new token usable.
        this.post('/auth/logout', { refresh_token: data.refresh_token }).catch(() => {});
        return this.currentState();
      }

      this.setToken(data.access_token);
      this.setRefreshToken(data.refresh_token);
      if (data.user) {
        localStorage.setItem(USER_KEY, JSON.stringify(data.user));
        this.emitAuthEvent({
          type: 'refreshed',
          user: data.user,
          accessToken: data.access_token,
          refreshToken: data.refresh_token,
        });
      }
      return 'refreshed';
    } catch (err) {
      console.error('Token refresh failed:', err);
      return 'unavailable';
    }
  }

  /** For when the stored session changed during a refresh. */
  private currentState(): RefreshResult {
    return this.token ? 'refreshed' : 'expired';
  }

  /** Clear the logged-in user's credentials and notify the app, once. */
  private expireSession() {
    const hadUser = localStorage.getItem(USER_KEY) !== null;
    this.clearTokens();
    if (hadUser) {
      localStorage.removeItem(USER_KEY);
      this.emitAuthEvent({ type: 'expired' });
    }
  }
}

export const apiClient = new ApiClient();
