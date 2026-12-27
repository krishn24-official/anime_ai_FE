import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * Two browser tabs: separate apiClient modules sharing one localStorage, one Web Locks
 * manager and one server whose refresh tokens are single-use.
 */
const jwt = (userId: string, name: string) =>
  `h.${btoa(JSON.stringify({ sub: userId, name })).replace(/=+$/, '')}.s`;
const USER = { id: 'u1', email: 'a@x.com', username: 'a' };
const OTHER = { id: 'u2', email: 'b@x.com', username: 'b' };

type StorageListener = (event: { key: string | null }) => void;

const makeStorage = () => {
  const data = new Map<string, string>();
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, String(v)),
    removeItem: (k: string) => void data.delete(k),
  };
};

/** Minimal exclusive lock with the same queueing as navigator.locks.request. */
const makeLocks = () => {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    request: vi.fn((_name: string, task: () => Promise<unknown>) => {
      const run = tail.then(task);
      tail = run.catch(() => {});
      return run;
    }),
  };
};

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

let storage: ReturnType<typeof makeStorage>;
let locks: ReturnType<typeof makeLocks>;
let liveRefreshToken: string;
let validAccess: string;
let refreshCalls: string[];
let loggedOut: string[];
let duringRefresh: () => void;

const signIn = (user: typeof USER, access: string, refresh: string) => {
  storage.setItem('anime_ai_token', access);
  storage.setItem('anime_ai_refresh_token', refresh);
  storage.setItem('anime_ai_user', JSON.stringify(user));
};
const signOut = () => {
  for (const key of ['anime_ai_token', 'anime_ai_refresh_token', 'anime_ai_user']) storage.removeItem(key);
};

const openTab = async () => {
  let notify: StorageListener = () => {};
  vi.stubGlobal('window', {
    addEventListener: (type: string, listener: StorageListener) => {
      if (type === 'storage') notify = listener;
    },
  });
  vi.resetModules();
  const { apiClient } = await import('./apiClient');
  const events: { type: string; user?: { id: string } }[] = [];
  apiClient.onAuthEvent((event) => events.push(event));
  return { client: apiClient, events, storageChanged: (key: string | null) => notify({ key }) };
};

beforeEach(() => {
  storage = makeStorage();
  locks = makeLocks();
  liveRefreshToken = 'refresh-1';
  validAccess = 'none yet';
  refreshCalls = [];
  loggedOut = [];
  duringRefresh = () => {};
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('navigator', { locks });
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    const body = init.body ? JSON.parse(String(init.body)) : {};
    if (url.endsWith('/auth/logout')) {
      loggedOut.push(body.refresh_token);
      return json(200, {});
    }
    if (url.endsWith('/auth/refresh')) {
      refreshCalls.push(body.refresh_token);
      duringRefresh();
      if (body.refresh_token !== liveRefreshToken) return json(401, { detail: 'revoked' });
      const n = refreshCalls.length + 1;
      liveRefreshToken = `refresh-${n}`;
      validAccess = jwt('u1', `access-${n}`);
      return json(200, { user: USER, access_token: validAccess, refresh_token: liveRefreshToken });
    }
    const sent = (init.headers as Record<string, string>).Authorization;
    return sent === `Bearer ${validAccess}` ? json(200, { ok: true }) : json(401, { detail: 'expired' });
  });
  signIn(USER, jwt('u1', 'access-1'), 'refresh-1');
});
afterEach(() => vi.unstubAllGlobals());

describe('several tabs', () => {
  it('refreshes once when two tabs find the token expired at the same moment', async () => {
    const [a, b] = [await openTab(), await openTab()];

    const results = await Promise.all([a.client.get('/watchlist'), b.client.get('/watchlist')]);

    expect(results).toEqual([{ ok: true }, { ok: true }]);
    expect(refreshCalls).toEqual(['refresh-1']);
    expect(locks.request).toHaveBeenCalledTimes(2);
    expect([...a.events, ...b.events].map((e) => e.type)).not.toContain('expired');
  });

  it('spends the refresh token another tab stored, not the one it started with', async () => {
    const tab = await openTab();
    liveRefreshToken = 'refresh-from-other-tab';
    signIn(USER, jwt('u1', 'also-expired'), 'refresh-from-other-tab');

    await tab.client.get('/watchlist');

    expect(refreshCalls).toEqual(['refresh-from-other-tab']);
  });

  it('still refreshes in browsers without Web Locks', async () => {
    vi.stubGlobal('navigator', {});
    const tab = await openTab();
    await expect(tab.client.get('/watchlist')).resolves.toEqual({ ok: true });
  });

  it('does not bring a session back when the user signs out during a refresh', async () => {
    const tab = await openTab();
    duringRefresh = signOut;

    await expect(tab.client.get('/watchlist')).rejects.toThrow();

    expect(storage.getItem('anime_ai_token')).toBeNull();
    await vi.waitFor(() => expect(loggedOut).toEqual(['refresh-2']));
  });

  it('keeps the new account when another tab switches user during a refresh', async () => {
    const tab = await openTab();
    duringRefresh = () => signIn(OTHER, jwt('u2', 'other'), 'other-refresh');

    await expect(tab.client.delete('/tier-lists/1')).rejects.toThrow('expired');

    expect(storage.getItem('anime_ai_refresh_token')).toBe('other-refresh');
    expect(tab.events.map((e) => e.type)).not.toContain('expired');
  });
});

describe('storage events', () => {
  it('passes on a session renewed or started by another tab', async () => {
    const tab = await openTab();
    signIn(OTHER, jwt('u2', 'x'), 'r');
    tab.storageChanged('anime_ai_user');
    expect(tab.events).toEqual([
      { type: 'synced', user: OTHER, accessToken: jwt('u2', 'x'), refreshToken: 'r' },
    ]);
  });

  it('waits until all keys of another tab\'s sign-in are written', async () => {
    const tab = await openTab();
    storage.setItem('anime_ai_token', jwt('u2', 'x')); // the stored user is still u1
    tab.storageChanged('anime_ai_token');
    expect(tab.events).toEqual([]);
  });

  it.each([['anime_ai_user'], [null]])('signs out when another tab did (key %s)', async (key) => {
    const tab = await openTab();
    signOut();
    tab.storageChanged(key);
    expect(tab.events).toEqual([{ type: 'signedOut' }]);
  });

  it('ignores unrelated keys', async () => {
    const tab = await openTab();
    tab.storageChanged('stored_notifications');
    expect(tab.events).toEqual([]);
  });
});
