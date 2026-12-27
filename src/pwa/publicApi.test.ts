import { describe, it, expect } from 'vitest';
import { PUBLIC_API_URL } from './publicApi';

const API = 'https://anime-ai-mk4x.onrender.com';

describe('what the service worker may cache', () => {
  it.each([
    '/home/today',
    '/home/hero?limit=7',
    '/anime?page=1&limit=50',
    '/movies/movie_inception',
    '/tv-series?page=2&limit=50&search=a%20b',
    '/characters?skip=0&limit=50',
    '/characters/birthdays/range?start_date=2026-01-01&end_date=2026-01-02',
    '/actors/search/tom',
    '/voice-actors/va_1',
    '/news?page=1',
    '/episodes/ep_1',
    '/content/trending?limit=10',
    '/content/tv_series/tv_loki',
    '/search?q=naruto',
    '/game/characters',
  ])('caches public %s', (path) => {
    expect(PUBLIC_API_URL.test(API + path)).toBe(true);
  });

  it.each([
    '/auth/me',
    '/watchlist',
    '/content/anime/anime_naruto/rating',
    '/content/anime/anime_naruto/watchlist',
    '/content/anime/anime_naruto/comments',
    '/tier-lists/my',
    '/tier-lists/public',
    '/tier-lists/123',
    '/admin/movies?limit=20',
    '/admin/news/1',
    '/agent',
    '/chat',
    '/ws',
    '/health',
    '/some-future-route',
    '/watchlist?next=/anime',
  ])('never caches %s', (path) => {
    expect(PUBLIC_API_URL.test(API + path)).toBe(false);
  });

  it('only matches the API itself', () => {
    expect(PUBLIC_API_URL.test('https://evil.example/anime')).toBe(false);
    expect(PUBLIC_API_URL.test('https://anime-ai-mk4x.onrender.com.evil.example/anime')).toBe(false);
    expect(PUBLIC_API_URL.test(`https://evil.example/?u=${API}/anime`)).toBe(false);
  });
});
