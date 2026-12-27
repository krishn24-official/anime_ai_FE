import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';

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
