import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Minimal localStorage stand-in (vitest runs in the node environment here).
const makeStorage = (initial: Record<string, string> = {}) => {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (k: string) => (data.has(k) ? data.get(k)! : null),
    setItem: (k: string, v: string) => void data.set(k, String(v)),
    removeItem: (k: string) => void data.delete(k),
    clear: () => data.clear(),
    _data: data,
  };
};

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** An access token shaped like the backend's: `sub` is the user id. */
const jwt = (userId: string, name: string) =>
  `h.${btoa(JSON.stringify({ sub: userId, name })).replace(/=+$/, '')}.s`;
const OLD = jwt('u1', 'old');
const NEW = jwt('u1', 'new');

const ADMIN = { id: 'u1', email: 'admin@x.com', username: 'admin', is_admin: true };

// Fresh module instance per test so the client re-reads the stubbed localStorage.
const loadClient = async (storage: ReturnType<typeof makeStorage>) => {
  vi.stubGlobal('localStorage', storage);
  vi.resetModules();
  return (await import('./apiClient')).apiClient;
};

type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;
const mockFetch = (handler: Handler) => {
  const fn = vi.fn((input: RequestInfo | URL, init: RequestInit = {}) =>
    Promise.resolve(handler(String(input), init))
  );
  vi.stubGlobal('fetch', fn);
  return fn;
};
const authOf = (init: RequestInit) => (init.headers as Record<string, string>)?.Authorization;
const calls = (fn: ReturnType<typeof mockFetch>, path: string) =>
  fn.mock.calls.filter(([u]) => String(u).endsWith(path));

describe('apiClient session handling', () => {
  beforeEach(() => vi.unstubAllGlobals());
  afterEach(() => vi.unstubAllGlobals());

  it('refreshes an expired admin token and retries as the same user (no guest fallback)', async () => {
    const storage = makeStorage({
      anime_ai_token: OLD,
      anime_ai_refresh_token: 'refresh-1',
      anime_ai_user: JSON.stringify(ADMIN),
    });
    const fetchFn = mockFetch((url, init) => {
      if (url.endsWith('/auth/refresh'))
        return json(200, { user: ADMIN, access_token: NEW, refresh_token: 'refresh-2' });
      if (url.endsWith('/admin/trending'))
        return authOf(init) === `Bearer ${NEW}` ? json(200, [{ pinned: true }]) : json(401, { detail: 'expired' });
      return json(500, {});
    });
    const client = await loadClient(storage);
    const events: string[] = [];
    client.onAuthEvent((e) => events.push(e.type));

    const data = await client.get<unknown[]>('/admin/trending');

    expect(data).toHaveLength(1);
    expect(calls(fetchFn, '/auth/login')).toHaveLength(0);
    expect(storage.getItem('anime_ai_token')).toBe(NEW);
    expect(storage.getItem('anime_ai_refresh_token')).toBe('refresh-2');
    expect(events).toEqual(['refreshed']);
  });

  it('shares one refresh call between concurrent 401s (refresh tokens are single-use)', async () => {
    const storage = makeStorage({
      anime_ai_token: OLD,
      anime_ai_refresh_token: 'refresh-1',
      anime_ai_user: JSON.stringify(ADMIN),
    });
    const fetchFn = mockFetch((url, init) => {
      if (url.endsWith('/auth/refresh'))
        return json(200, { user: ADMIN, access_token: NEW, refresh_token: 'refresh-2' });
      return authOf(init) === `Bearer ${NEW}` ? json(200, { ok: true }) : json(401, {});
    });
    const client = await loadClient(storage);

    await Promise.all([client.get('/admin/anime'), client.get('/admin/movies'), client.get('/watchlist')]);

    expect(calls(fetchFn, '/auth/refresh')).toHaveLength(1);
  });

  it('expires the session when the refresh token is rejected, and never signs in as anyone else', async () => {
    const storage = makeStorage({
      anime_ai_token: OLD,
      anime_ai_refresh_token: 'revoked',
      anime_ai_user: JSON.stringify(ADMIN),
    });
    const fetchFn = mockFetch((url) =>
      url.endsWith('/auth/refresh')
        ? json(401, { detail: 'Invalid or revoked refresh token' })
        : json(401, { detail: 'Could not validate credentials' })
    );
    const client = await loadClient(storage);
    const events: string[] = [];
    client.onAuthEvent((e) => events.push(e.type));

    await expect(client.get('/admin/trending')).rejects.toThrow('Could not validate credentials');

    expect(events).toEqual(['expired']);
    expect(storage._data.size).toBe(0);
    expect(calls(fetchFn, '/admin/trending')).toHaveLength(1); // not replayed
    expect(calls(fetchFn, '/auth/login')).toHaveLength(0);
    expect(calls(fetchFn, '/auth/register')).toHaveLength(0);
  });

  it('never answers /auth/me with another profile after the session ends', async () => {
    const storage = makeStorage({
      anime_ai_token: OLD,
      anime_ai_refresh_token: 'revoked',
      anime_ai_user: JSON.stringify(ADMIN),
    });
    const fetchFn = mockFetch(() => json(401, { detail: 'Could not validate credentials' }));
    const client = await loadClient(storage);

    await expect(client.get('/auth/me')).rejects.toThrow();

    expect(calls(fetchFn, '/auth/login')).toHaveLength(0);
    expect(storage.getItem('anime_ai_user')).toBeNull();
  });

  it('sends a signed-out request once, without a token or a login attempt', async () => {
    const fetchFn = mockFetch(() => json(401, { detail: 'Could not validate credentials' }));
    const client = await loadClient(makeStorage());

    await expect(client.get('/watchlist')).rejects.toThrow('Could not validate credentials');

    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(authOf(fetchFn.mock.calls[0][1]!)).toBeUndefined();
  });

  it('does not replay a request when a different user signed in while it was in flight', async () => {
    const storage = makeStorage({
      anime_ai_token: OLD,
      anime_ai_refresh_token: 'refresh-1',
      anime_ai_user: JSON.stringify(ADMIN),
    });
    const fetchFn = mockFetch(() => {
      client.setToken(jwt('u2', 'someone-else'));
      return json(401, { detail: 'Could not validate credentials' });
    });
    const client = await loadClient(storage);

    await expect(client.delete('/admin/movies/1')).rejects.toThrow('Could not validate credentials');

    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  describe.each<[string, () => Response]>([
    ['a network error', () => { throw new TypeError('Failed to fetch'); }],
    ['a 500', () => json(500, { detail: 'boom' })],
    ['a 502 from the sleeping host', () => new Response('<html>Bad gateway</html>', { status: 502 })],
    ['a 429', () => json(429, { detail: 'Too many requests' })],
    ['a broken success response', () => json(200, {})],
  ])('when /auth/refresh answers with %s', (_name, refreshResponse) => {
    it('keeps the session, reports a retryable error, and works on the next try', async () => {
      const storage = makeStorage({
        anime_ai_token: OLD,
        anime_ai_refresh_token: 'refresh-1',
        anime_ai_user: JSON.stringify(ADMIN),
      });
      let serverIsBack = false;
      const fetchFn = mockFetch((url, init) => {
        if (url.endsWith('/auth/refresh'))
          return serverIsBack
            ? json(200, { user: ADMIN, access_token: NEW, refresh_token: 'refresh-2' })
            : refreshResponse();
        return authOf(init) === `Bearer ${NEW}` ? json(200, ['item']) : json(401, {});
      });
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const client = await loadClient(storage);
      const events: string[] = [];
      client.onAuthEvent((e) => events.push(e.type));

      await expect(client.get('/watchlist')).rejects.toMatchObject({ retryable: true });

      expect(events).toEqual(['unavailable']);
      expect(storage.getItem('anime_ai_token')).toBe(OLD);
      expect(storage.getItem('anime_ai_refresh_token')).toBe('refresh-1');
      expect(storage.getItem('anime_ai_user')).not.toBeNull();
      expect(calls(fetchFn, '/watchlist')).toHaveLength(1);

      serverIsBack = true;
      await expect(client.get('/watchlist')).resolves.toEqual(['item']);
      expect(events).toEqual(['unavailable', 'refreshed']);
    });
  });

  it('keeps the session when a renewed token is still refused by one route', async () => {
    const storage = makeStorage({
      anime_ai_token: OLD,
      anime_ai_refresh_token: 'refresh-1',
      anime_ai_user: JSON.stringify(ADMIN),
    });
    mockFetch((url) =>
      url.endsWith('/auth/refresh')
        ? json(200, { user: ADMIN, access_token: NEW, refresh_token: 'refresh-2' })
        : json(401, { detail: 'nope' })
    );
    const client = await loadClient(storage);

    await expect(client.get('/odd-route')).rejects.toMatchObject({ status: 401, message: 'nope' });
    expect(storage.getItem('anime_ai_token')).toBe(NEW);
  });

  it('shows readable text for FastAPI validation errors', async () => {
    mockFetch(() => json(422, { detail: [{ loc: ['query', 'limit'], msg: 'Input should be less' }] }));
    const client = await loadClient(makeStorage());
    await expect(client.get('/movies')).rejects.toThrow('Input should be less');
  });

  it('clears cached API responses when the session expires, but not when it is only unreachable', async () => {
    const deleteCache = vi.fn().mockResolvedValue(true);
    vi.stubGlobal('caches', { delete: deleteCache });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let refreshStatus = 503;
    mockFetch((url) => json(url.endsWith('/auth/refresh') ? refreshStatus : 401, {}));
    const client = await loadClient(
      makeStorage({
        anime_ai_token: OLD,
        anime_ai_refresh_token: 'refresh-1',
        anime_ai_user: JSON.stringify(ADMIN),
      })
    );

    await expect(client.get('/watchlist')).rejects.toThrow();
    expect(deleteCache).not.toHaveBeenCalled();

    refreshStatus = 401;
    await expect(client.get('/watchlist')).rejects.toThrow();
    expect(deleteCache).toHaveBeenCalledWith('api-cache');
  });
});
