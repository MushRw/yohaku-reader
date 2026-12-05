/**
 * Incremental list loader: accumulates pages, ignores duplicate in-flight
 * requests, and stops cleanly on an empty page.
 *
 * Every load carries a generation number. Switching tabs or editing the search
 * keyword resets the list, and a page that was already in flight for the old
 * query must not land in the new one — without the guard the grid briefly shows
 * results for a query the user has already left.
 *
 * Results are also kept in a short-lived cache keyed by `resetKey`. A page
 * component is unmounted the moment the user opens a comic, so without it every
 * trip back rebuilds the grid from page 1 and loses the place in the list. On a
 * fresh-enough hit the list is restored synchronously and the network is left
 * alone — a reload would replace pages 2..N and shrink the grid back to its
 * first screen, which is exactly what the scroll restore depends on.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { readCache, writeCache } from './staleCache';
import { isNetworkError, useReconnectRetry } from './useReconnect';

export interface PagedList<T> {
  items: T[];
  loading: boolean;
  error: Error | null;
  done: boolean;
  /** True while a key change is re-fetching *over* items still on screen. */
  refreshing: boolean;
  loadMore: () => void;
  retry: () => void;
  reload: () => void;
}

export interface PagedListOptions {
  pageSize?: number;
  /**
   * Keep the current rows on screen while a new `resetKey` loads.
   *
   * Switching a search from "newest" to "most viewed" only changes the order,
   * so blanking the grid makes the same 60 albums disappear and come back.
   * The predicate decides per key pair: keywords still clear, ordering does
   * not. Generic on purpose — other lists (a day picker, a filter) can use it.
   */
  keepItems?: (previousKey: unknown, nextKey: unknown) => boolean;
}

/**
 * Identity used to drop duplicates that arrive in two pages.
 *
 * These payloads all carry an `id`; falling back to a JSON prefix keeps the
 * hook usable for plain shapes without paying for a full stringify of every
 * item on every page (that was the 300-item list's hot spot).
 */
function keyOf(value: unknown): string {
  if (value && typeof value === 'object' && 'id' in value) return String((value as { id: unknown }).id);
  try {
    return JSON.stringify(value).slice(0, 80);
  } catch {
    return String(value);
  }
}

/** Only primitive keys can name a cache entry; composite keys are ignored. */
function cacheKeyOf(resetKey: unknown): string | null {
  if (typeof resetKey === 'string') return resetKey ? `list:${resetKey}` : null;
  if (typeof resetKey === 'number') return `list:${resetKey}`;
  return null;
}

interface CachedList<T> {
  items: T[];
  page: number;
  done: boolean;
}

export function usePagedList<T>(
  fetchPage: (page: number) => Promise<T[]>,
  resetKey: unknown = null,
  pageSizeOrOptions: number | PagedListOptions = 0,
): PagedList<T> {
  const options: PagedListOptions =
    typeof pageSizeOrOptions === 'number' ? { pageSize: pageSizeOrOptions } : pageSizeOrOptions;
  const { pageSize = 0 } = options;
  const cacheKey = cacheKeyOf(resetKey);

  const [items, setItems] = useState<T[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [done, setDone] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  /* `keepItems` is read inside the reset effect, which only re-runs on key
     change; a ref keeps a fresh closure without adding it to the deps. */
  const keepRef = useRef(options.keepItems);
  keepRef.current = options.keepItems;
  const previousKeyRef = useRef<unknown>(resetKey);

  const pageRef = useRef(0);
  /*
   * The page whose fetch failed, if any.
   *
   * `retry` used to re-request `pageRef.current`, which is the last page that
   * *succeeded* — so after "load more" failed, pressing retry fetched the page
   * already on screen, every row was dropped as a duplicate, and the list
   * stayed exactly where it was with no way forward.
   */
  const failedPageRef = useRef<number | null>(null);
  const busyRef = useRef(false);
  const genRef = useRef(0);
  const fetchRef = useRef(fetchPage);
  fetchRef.current = fetchPage;

  /* `items` has to be readable outside the state updater: the merge, the
     duplicate filter and the cache write all need the committed list, and
     computing them inside `setItems` would run twice under StrictMode. */
  const itemsRef = useRef<T[]>([]);
  const doneRef = useRef(false);

  /* The reconnect retry needs the loader and the loader needs to arm the
     retry — a ref in between keeps the two from referring to each other. */
  const loadRef = useRef<(targetPage: number, replace: boolean) => Promise<void>>(
    async () => undefined,
  );
  const armRetry = useReconnectRetry(() => {
    const target = Math.max(1, pageRef.current);
    void loadRef.current(target, pageRef.current === 0);
  });

  const load = useCallback(
    async (targetPage: number, replace: boolean) => {
      if (busyRef.current) return;
      busyRef.current = true;
      const gen = genRef.current;
      setLoading(true);
      setError(null);

      try {
        const next = await fetchRef.current(targetPage);
        // The query changed while this page was in flight — drop it.
        if (gen !== genRef.current) return;
        const list = Array.isArray(next) ? next : [];
        const finished = list.length === 0 || (pageSize > 0 && list.length < pageSize);
        if (finished) doneRef.current = true;

        const base = replace ? [] : itemsRef.current;
        let merged = list;
        if (base.length > 0) {
          const seen = new Set(base.map(keyOf));
          const fresh = list.filter((x) => !seen.has(keyOf(x)));
          merged = fresh.length === 0 ? base : [...base, ...fresh];
        }

        itemsRef.current = merged;
        setItems(merged);
        setDone(doneRef.current);
        pageRef.current = targetPage;
        failedPageRef.current = null;
        if (cacheKey) {
          writeCache<CachedList<T>>(cacheKey, { items: merged, page: targetPage, done: doneRef.current });
        }
      } catch (e) {
        if (gen !== genRef.current) return;
        failedPageRef.current = targetPage;
        setError(e as Error);
        /* A dead network is not the user's mistake: retry by itself as soon
           as the connection is back. */
        if (isNetworkError(e)) armRetry();
      } finally {
        if (gen === genRef.current) {
          busyRef.current = false;
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [armRetry, cacheKey, pageSize],
  );

  loadRef.current = load;

  // Reset whenever the caller changes the query, restoring a recent cache hit.
  useEffect(() => {
    const previousKey = previousKeyRef.current;
    previousKeyRef.current = resetKey;
    genRef.current += 1;
    busyRef.current = false;
    failedPageRef.current = null;
    setError(null);

    const keep =
      itemsRef.current.length > 0 && keepRef.current?.(previousKey, resetKey) === true;
    if (keep) {
      /* The old rows stay, and stay readable, until the new page lands. */
      setRefreshing(true);
      void load(1, true);
      return;
    }

    const hit = cacheKey ? readCache<CachedList<T>>(cacheKey) : undefined;
    if (hit && hit.items.length > 0) {
      itemsRef.current = hit.items;
      doneRef.current = hit.done;
      pageRef.current = hit.page;
      setItems(hit.items);
      setDone(hit.done);
      setLoading(false);
      return;
    }

    itemsRef.current = [];
    doneRef.current = false;
    pageRef.current = 0;
    setItems([]);
    setDone(false);
    void load(1, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resetKey]);

  const loadMore = useCallback(() => {
    if (busyRef.current || done) return;
    void load(pageRef.current + 1, false);
  }, [done, load]);

  const retry = useCallback(() => {
    const target = failedPageRef.current ?? Math.max(1, pageRef.current);
    void load(target, pageRef.current === 0);
  }, [load]);

  const reload = useCallback(() => {
    genRef.current += 1;
    busyRef.current = false;
    failedPageRef.current = null;
    itemsRef.current = [];
    doneRef.current = false;
    setItems([]);
    setDone(false);
    void load(1, true);
  }, [load]);

  return { items, loading, error, done, refreshing, loadMore, retry, reload };
}
