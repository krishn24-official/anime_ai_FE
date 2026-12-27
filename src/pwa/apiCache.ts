import { API_CACHE_NAME } from './publicApi';

/** Drop cached API responses, so the next person on this device starts clean. */
export const clearApiCache = async (): Promise<void> => {
  try {
    if ('caches' in globalThis) await caches.delete(API_CACHE_NAME);
  } catch (err) {
    console.error('Could not clear the API cache:', err);
  }
};
