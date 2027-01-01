/**
 * Albums by one author, scanned out of `/search`.
 *
 * There is no author endpoint for the main library (see `lib/author.ts`), so
 * the only way in is a keyword search — and that is a LIKE match over titles,
 * authors and tags. For a name like `LICO` almost every row is the right person;
 * for `one` it is 9 rows out of 407, and the rest belong to whoever wrote the
 * word in a title.
 *
 * That breaks the usual paging contract twice over. One raw page of 80 often
 * yields a handful of matches, sometimes none, so "one page in, one page out"
 * would show empty screens; and the page cache would restore a list whose raw
 * cursor had moved on, so the next scroll would rescan from the start and emit
 * nothing but duplicates.
 *
 * So this hook keeps its own cursor: `found` is every match seen so far, and
 * each call hands the grid whatever has not been handed over yet. The cache
 * stores the cursor next to the rows, which makes a return trip from a comic
 * both instant and resumable.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { matchesAuthor, type ComicSummary } from '@yecomic/source';
import { activeSource } from './active';
import { readCache, writeCache } from './staleCache';
import { isNetworkError, useReconnectRetry } from './useReconnect';

/** Rows the server returns per search page; `perPage` is fixed at 80. */
const RAW_PAGE = 80;
/** Matches the grid wants before a call hands anything over. */
const BATCH = 24;
/** Raw pages one call may walk before returning a short batch. */
const MAX_SCAN = 8;
/**
 * Past roughly page 40 (~3 200 rows) the server starts repeating itself, and
 * `total` is capped at 10 000 anyway. This only matters for an author whose
 * name is an everyday word; no measured author comes close.
 */
const MAX_RAW = 40;

interface CachedScan {
  /** Every match found so far. */
  found: ComicSummary[];
  /** How many of them the grid already has. */
  emitted: number;
  /** Next raw search page to read. */
  raw: number;
  exhausted: boolean;
}

export interface AuthorAlbums {
  items: ComicSummary[];
  loading: boolean;
  error: Error | null;
  done: boolean;
  loadMore: () => void;
  retry: () => void;
}

export function useAuthorAlbums(author: string): AuthorAlbums {
  const [items, setItems] = useState<ComicSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [done, setDone] = useState(false);

  /** Every match found so far, in the order the server returned them. */
  const found = useRef<ComicSummary[]>([]);
  /** How many of `found` the grid already has. */
  const emitted = useRef(0);
  const raw = useRef(1);
  const exhausted = useRef(false);
  const busy = useRef(false);
  const gen = useRef(0);
  const timer = useRef(0);

  /* The reconnect retry needs the loader and the loader needs to arm the
     retry — a ref in between keeps the two from referring to each other. */
  const loadRef = useRef<() => Promise<void>>(async () => undefined);
  const armRetry = useReconnectRetry(() => void loadRef.current());

  const load = useCallback(async () => {
    if (busy.current) return;
    if (exhausted.current && emitted.current >= found.current.length) return;

    busy.current = true;
    const g = gen.current;
    setLoading(true);
    setError(null);

    try {
      const owner = activeSource();
      let scanned = 0;
      while (
        found.current.length - emitted.current < BATCH &&
        !exhausted.current &&
        raw.current <= MAX_RAW &&
        scanned < MAX_SCAN
      ) {
        const page = raw.current;
        const result = await owner.search(author, { index: page });
        if (g !== gen.current) return;

        const seen = new Set(found.current.map((item) => String(item.id)));
        for (const row of result.items) {
          const id = String(row.id);
          if (seen.has(id) || !matchesAuthor(row.author, author)) continue;
          seen.add(id);
          found.current.push(row);
        }

        raw.current = page + 1;
        scanned += 1;
        /* `total` counts the LIKE matches, so it says how far the pages go —
           not how many of them are this author's. */
        if (result.items.length === 0 || page * RAW_PAGE >= (result.total ?? Infinity)) exhausted.current = true;
      }

      /* Past this depth there is nothing left to read, whatever `total` says:
         stop, so the "keep scanning" timeout below cannot spin forever. */
      if (raw.current > MAX_RAW) exhausted.current = true;

      /* One raw page can be almost entirely this author (a prolific one filled
         a whole page with 77 matches). Hand the grid a batch, not whatever one
         request happened to return: 77 cards appearing at once is a layout the
         user did not ask to scroll through. */
      const next = found.current.slice(emitted.current, emitted.current + BATCH);
      emitted.current += next.length;
      if (next.length > 0) setItems(found.current.slice(0, emitted.current));
      setDone(exhausted.current && emitted.current >= found.current.length);
      writeCache<CachedScan>(`author:${author}`, {
        found: found.current.slice(),
        emitted: emitted.current,
        raw: raw.current,
        exhausted: exhausted.current,
      });

      /* A batch that matched nothing is not the end of the list. Keep reading
         after a frame, so the footer spinner stands for real work. */
      if (next.length === 0 && !exhausted.current) {
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => {
          if (g === gen.current) void loadRef.current();
        }, 0);
      }
    } catch (e) {
      if (g !== gen.current) return;
      setError(e as Error);
      /* A dropped connection is not something "retry" can fix; wait for the
         network to come back instead. */
      if (isNetworkError(e)) armRetry();
    } finally {
      if (g === gen.current) {
        busy.current = false;
        setLoading(false);
      }
    }
  }, [armRetry, author]);

  loadRef.current = load;

  useEffect(() => {
    gen.current += 1;
    window.clearTimeout(timer.current);
    busy.current = false;
    setError(null);

    const hit = readCache<CachedScan>(`author:${author}`);
    if (hit) {
      found.current = hit.found;
      emitted.current = hit.emitted;
      raw.current = hit.raw;
      exhausted.current = hit.exhausted;
      setItems(hit.found.slice(0, hit.emitted));
      setDone(hit.exhausted && hit.emitted >= hit.found.length);
      /* No request on a restore: the page is coming back from a comic, not
         asking for more. Matches already scanned but not yet shown stay
         buffered, and the sentinel claims them if the user is at the bottom. */
    } else {
      found.current = [];
      emitted.current = 0;
      raw.current = 1;
      exhausted.current = false;
      setItems([]);
      setDone(false);
      void loadRef.current();
    }

    return () => {
      /* A scan scheduled for a page that is no longer on screen must not run. */
      gen.current += 1;
      window.clearTimeout(timer.current);
    };
  }, [author]);

  const loadMore = useCallback(() => {
    void loadRef.current();
  }, []);

  return { items, loading, error, done, loadMore, retry: loadMore };
}
