/**
 * API responses the service worker may keep for offline use. Used by vite.config.ts.
 *
 * This is an allowlist: only routes that answer the same for everybody. A new route is not
 * cached until it is added here. Left out on purpose, because they can differ per user:
 * auth, admin, watchlist, ratings, comments, tier lists, agent and chat.
 */
const PUBLIC_PATHS = [
  'home/(?:today|hero)',
  'events/(?:today|range)',
  '(?:anime|manga|movies|tv-series|characters|actors|organizations)(?:/.+)?',
  'voice-actors/[^/]+',
  'relationships/.+',
  'news(?:/[^/]+)?',
  'episodes/[^/]+',
  'chapters/[^/]+',
  'content/(?:trending|releases-range|announced-range|weekly-suggestions)',
  'content/(?:anime|manga|movie|tv_series)/[^/]+', // details only, not /rating, /comments, ...
  'game/characters',
  'search',
];

export const API_CACHE_NAME = 'api-cache';

const API_ORIGIN = 'https://anime-ai-mk4x\\.onrender\\.com';

/** Matches the full URL, as Workbox requires for other origins. */
export const PUBLIC_API_URL = new RegExp(
  `^(?:${API_ORIGIN}|https?://[^/]+/api)/(?:${PUBLIC_PATHS.join('|')})/?(?:\\?.*)?$`
    // "." must not run past the path into the query string
    .replace(/\.\+/g, '[^?]+')
);
