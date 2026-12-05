/**
 * Short-lived result cache for the screens a user bounces in and out of.
 *
 * The router swaps the whole page component on every navigation, so a trip
 * into a comic and back used to refetch the feed and rebuild the grid from
 * scratch: back to the top, skeletons where the covers already were. Keeping
 * the last result for a few minutes makes the return trip instant — and,
 * because cards are `aspect-ratio` boxes, the scroll position can be restored
 * before a single image has decoded.
 *
 * Entries expire after `TTL_MS` so a feed cannot go stale for the whole
 * session, and the map is capped so a long browsing session cannot grow it
 * without bound.
 */

const TTL_MS = 5 * 60_000;
const MAX_ENTRIES = 16;

interface Entry {
  value: unknown;
  at: number;
}

const store = new Map<string, Entry>();

export function readCache<T>(key: string): T | undefined {
  const hit = store.get(key);
  if (!hit) return undefined;
  if (Date.now() - hit.at > TTL_MS) {
    store.delete(key);
    return undefined;
  }
  /* Re-insert so the eviction below drops the least recently *used* entry
     rather than the oldest write. */
  store.delete(key);
  store.set(key, hit);
  return hit.value as T;
}

export function writeCache<T>(key: string, value: T): void {
  store.delete(key);
  store.set(key, { value, at: Date.now() });
  while (store.size > MAX_ENTRIES) {
    const oldest = store.keys().next();
    if (oldest.done) break;
    store.delete(oldest.value);
  }
}

export function dropCache(key: string): void {
  store.delete(key);
}
