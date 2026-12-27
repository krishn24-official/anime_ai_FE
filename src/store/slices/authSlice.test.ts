import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { configureStore } from '@reduxjs/toolkit';

let slice: typeof import('./authSlice');

beforeAll(async () => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
  slice = await import('./authSlice');
});
afterAll(() => vi.unstubAllGlobals());

const USER = { id: 'u1', email: 'a@x.com', username: 'a' };
const tokens = { user: USER, accessToken: 'a', refreshToken: 'r' };

describe('session state', () => {
  it('stays signed in while the server is unreachable, until the session is renewed', () => {
    const { default: reducer, sessionRefreshed, sessionUnavailable } = slice;
    let state = reducer(undefined, sessionRefreshed(tokens));

    state = reducer(state, sessionUnavailable());
    expect(state).toMatchObject({ currentUser: USER, sessionUnavailable: true });

    state = reducer(state, sessionRefreshed(tokens));
    expect(state).toMatchObject({ currentUser: USER, sessionUnavailable: false });
  });

  it('signs out and drops the retry message when the session has really expired', () => {
    const { default: reducer, sessionExpired, sessionRefreshed, sessionUnavailable } = slice;
    let state = reducer(undefined, sessionRefreshed(tokens));
    state = reducer(state, sessionUnavailable());
    state = reducer(state, sessionExpired());
    expect(state).toMatchObject({ currentUser: null, sessionUnavailable: false });
    expect(state.error).toContain('expired');
  });
});

describe('logging out', () => {
  it.each([[200], [500]])('clears cached API responses (server answers %i)', async (status) => {
    const deleteCache = vi.fn().mockResolvedValue(true);
    vi.stubGlobal('caches', { delete: deleteCache });
    vi.stubGlobal('localStorage', { getItem: () => 'refresh-1', setItem: () => {}, removeItem: () => {} });
    vi.stubGlobal('fetch', async () => new Response('{}', { status }));
    const store = configureStore({ reducer: { auth: slice.default } });

    await store.dispatch(slice.logoutUserThunk());

    expect(deleteCache).toHaveBeenCalledWith('api-cache');
  });
});

describe('failed logins', () => {
  const login = async (fetchMock: () => Promise<Response>) => {
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
    vi.stubGlobal('fetch', fetchMock);
    const store = configureStore({ reducer: { auth: slice.default } });
    await store.dispatch(slice.loginUserThunk({ identifier: 'a', password: 'b' }));
    return store.getState().auth.error;
  };
  const answer = (status: number, detail: string) => async () =>
    new Response(JSON.stringify({ detail }), { status });

  it('says the email/username or password is incorrect', async () => {
    expect(await login(answer(401, 'Invalid email/username or password'))).toBe(
      'Incorrect email/username or password'
    );
  });

  it('keeps other errors, which are not about the password', async () => {
    const limited = 'Too many requests. Please try again in 5 minutes.';
    expect(await login(answer(429, limited))).toBe(limited);
    expect(await login(answer(500, 'Invalid server state'))).toBe('Invalid server state');
    expect(
      await login(async () => {
        throw new TypeError('Failed to fetch');
      })
    ).toBe('Failed to fetch');
  });
});
