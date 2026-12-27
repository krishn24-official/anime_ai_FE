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
  | { type: 'refreshed'; user: AuthSessionUser; accessToken: string; refreshToken: string }
  | { type: 'expired' }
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

class ApiClient {
  private token: string | null = localStorage.getItem('anime_ai_token');
  private refreshToken: string | null = localStorage.getItem('anime_ai_refresh_token');
  // Refresh tokens are single-use (rotated by the backend), so concurrent 401s
  // must share one in-flight refresh instead of each spending the same token.
  private refreshPromise: Promise<RefreshResult> | null = null;
  private authListeners = new Set<(event: AuthEvent) => void>();

  onAuthEvent(listener: (event: AuthEvent) => void): () => void {
    this.authListeners.add(listener);
    return () => this.authListeners.delete(listener);
  }

  private emitAuthEvent(event: AuthEvent) {
    this.authListeners.forEach((listener) => listener(event));
  }

  setToken(token: string) {
    this.token = token;
    localStorage.setItem('anime_ai_token', token);
  }

  getToken(): string | null {
    return this.token;
  }

  setRefreshToken(token: string) {
    this.refreshToken = token;
    localStorage.setItem('anime_ai_refresh_token', token);
  }

  getRefreshToken(): string | null {
    return this.refreshToken;
  }

  clearTokens() {
    this.token = null;
    this.refreshToken = null;
    localStorage.removeItem('anime_ai_token');
    localStorage.removeItem('anime_ai_refresh_token');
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
      // 1. Another request may already have refreshed the token while this one was in flight.
      // 2. Otherwise exchange the refresh token for a new pair.
      const result: RefreshResult =
        this.token !== null && this.token !== sentToken ? 'refreshed' : await this.refreshSession();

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
   * Concurrent callers share one request.
   *
   * Only a 401 from /auth/refresh means the session is over. After anything else (offline,
   * server asleep, 5xx, 429) the tokens are kept, so the user can simply try again.
   */
  refreshSession(): Promise<RefreshResult> {
    if (!this.refreshPromise) {
      this.refreshPromise = this.requestNewTokens()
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

  private async requestNewTokens(): Promise<RefreshResult> {
    const tokenToSpend = this.refreshToken;
    if (!tokenToSpend) return 'expired'; // nothing to renew it with
    try {
      const res = await fetch(`${BASE_URL}/auth/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refresh_token: tokenToSpend }),
        signal: AbortSignal.timeout?.(REFRESH_TIMEOUT_MS),
      });
      if (res.status === 401) return 'expired';
      if (!res.ok) return 'unavailable';
      const data = await res.json();
      if (!data?.access_token || !data?.refresh_token) return 'unavailable';

      this.setToken(data.access_token);
      this.setRefreshToken(data.refresh_token);
      if (data.user) {
        localStorage.setItem('anime_ai_user', JSON.stringify(data.user));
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

  /** Clear the logged-in user's credentials and notify the app, once. */
  private expireSession() {
    const hadUser = localStorage.getItem('anime_ai_user') !== null;
    this.clearTokens();
    if (hadUser) {
      localStorage.removeItem('anime_ai_user');
      this.emitAuthEvent({ type: 'expired' });
    }
  }
}

export const apiClient = new ApiClient();
