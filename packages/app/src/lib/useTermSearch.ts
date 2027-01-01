/**
 * Search that means AND, on a server that means OR.
 *
 * `splitTerms` decides when a query is multi-word; this hook then searches each
 * word separately and intersects the ids. The word with the fewest hits is the
 * anchor: the intersection cannot be bigger than it, so walking its rows is the
 * shortest way to an answer, and once the anchor is fully read the answer is
 * final — zero hits at that point really means zero, not "not yet".
 *
 * That property is what keeps the paging contract honest. A filtered list that
 * is simply short leaves the grid empty with no way forward, so the hook keeps
 * its own cursors and, when the budget runs out before the anchor is exhausted,
 * says so and offers to go deeper instead of claiming there is nothing.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { intersectByTerm, type ComicSummary, type SearchOrder } from '@yecomic/source';
import { activeSource } from './active';
import { readCache, writeCache } from './staleCache';
import { isNetworkError, useReconnectRetry } from './useReconnect';

/** Rows per search page; fixed by the server. */
const RAW_PAGE = 80;
/** Cards handed to the grid per step. */
const BATCH = 24;
/** Pages per term read before returning control to the screen. */
const PAGES_PER_PASS = 4;
/**
 * Requests one pass may spend, however they divide between the terms.
 *
 * Two common words can overlap hundreds of times, but only in the pages we have
 * actually read — stopping at one round would show eleven results for a pair
 * that has thousands, which reads as a broken search rather than a shallow one.
 * One screen of hits is the target; past that the footer asks before spending
 * more.
 */
const MAX_REQUESTS_PER_PASS = 10;
/**
 * Hard per-term depth. Search starts repeating itself around page 40 and `total`
 * is capped at 10 000, so there is nothing honest past this.
 */
const MAX_PAGES = 24;

interface Snapshot {
  /** Rows of the anchor term, in the order the server gave them. */
  rows: ComicSummary[];
  anchor: number;
  /** Ids seen per term, for the intersection. */
  ids: string[][];
  /** Next page to fetch per term. */
  cursor: number[];
  exhausted: boolean[];
  totals: number[];
  /** Pages per term this pass is allowed to read. */
  cap: number;
  /** How many intersection rows the grid already has. */
  emitted: number;
}

export interface TermSearch {
  items: ComicSummary[];
  loading: boolean;
  error: Error | null;
  /** No further request will happen without `loadMore` (budget or server end). */
  done: boolean;
  /** Stopped by the page budget, not by the end of the results. */
  capped: boolean;
  /** Size of the intersection found so far. */
  hits: number;
  /** Rows read across all terms — what "已扫描" reports. */
  scanned: number;
  loadMore: () => void;
  retry: () => void;
}

export function useTermSearch(terms: readonly string[], order: SearchOrder): TermSearch {
  const key = `${terms.join('\u0001')}|${order}`;
  const termsRef = useRef(terms);
  termsRef.current = terms;
  const orderRef = useRef(order);
  orderRef.current = order;

  const [items, setItems] = useState<ComicSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [done, setDone] = useState(false);
  const [capped, setCapped] = useState(false);
  const [hits, setHits] = useState(0);
  const [scanned, setScanned] = useState(0);

  const rows = useRef<ComicSummary[]>([]);
  const anchor = useRef(-1);
  const ids = useRef<string[][]>([]);
  const sets = useRef<Set<string>[]>([]);
  const cursor = useRef<number[]>([]);
  const exhausted = useRef<boolean[]>([]);
  const totals = useRef<number[]>([]);
  const cap = useRef(PAGES_PER_PASS);
  const emitted = useRef(0);
  const intersection = useRef<ComicSummary[]>([]);

  const busy = useRef(false);
  const gen = useRef(0);

  const loadRef = useRef<() => Promise<void>>(async () => undefined);
  const armRetry = useReconnectRetry(() => void loadRef.current());

  /** Term with the fewest hits; ties go to the earlier word. */
  const pickAnchor = useCallback(() => {
    const list = termsRef.current;
    let best = 0;
    for (let i = 1; i < list.length; i += 1) {
      if ((totals.current[i] ?? 0) < (totals.current[best] ?? 0)) best = i;
    }
    return best;
  }, []);

  /**
   * Recompute the intersection and hand the grid the next batch.
   *
   * `grow` is false on a cache restore: the rows already handed over stay put,
   * and the buffered ones wait for the sentinel.
   */
  const publish = useCallback((grow: boolean) => {
    if (anchor.current < 0) return 0;
    const others: Set<string>[] = [];
    for (let i = 0; i < sets.current.length; i += 1) {
      if (i !== anchor.current) others.push(sets.current[i]);
    }
    const unique = intersectByTerm(rows.current, others);
    intersection.current = unique;

    const limit = grow ? unique.length : Math.min(unique.length, emitted.current);
    const want = grow ? Math.min(limit, emitted.current + BATCH) : limit;
    emitted.current = want;
    setItems(unique.slice(0, want));
    setHits(unique.length);
    setScanned(ids.current.reduce((n, list) => n + list.length, 0));
    return want;
  }, []);

  const settle = useCallback(() => {
    const allOut = exhausted.current.length > 0 && exhausted.current.every(Boolean);
    const stuck =
      !allOut && exhausted.current.every((out, i) => out || cursor.current[i] > cap.current);
    setDone(allOut || stuck);
    /* At the hard depth there is nothing left to offer: the button would raise
       a cap that cannot grow, so it is reported as a finished search instead. */
    setCapped(stuck && cap.current < MAX_PAGES);
  }, []);

  const persist = useCallback(
    (cacheKey: string) => {
      writeCache<Snapshot>(cacheKey, {
        rows: rows.current,
        anchor: anchor.current,
        ids: ids.current,
        cursor: cursor.current,
        exhausted: exhausted.current,
        totals: totals.current,
        cap: cap.current,
        emitted: emitted.current,
      });
    },
    [],
  );

  const load = useCallback(async () => {
    if (busy.current) return;
    const list = termsRef.current;
    if (list.length < 2) return;
    busy.current = true;
    const g = gen.current;
    setLoading(true);
    setError(null);

    try {
      /* A pass starts by handing over whatever the last pass already found:
         nothing new is requested until the grid is short of a batch. */
      publish(true);
      if (intersection.current.length - emitted.current >= BATCH) {
        settle();
        return;
      }

      const cacheKey = key;
      let first = anchor.current < 0;

      /* One lookup per pass: the source cannot change mid-pass (a switch
         re-mounts the page this hook lives on), and reading it inside the loop
         would parse storage once per term per round. */
      const owner = activeSource();

      let spent = 0;
      while (spent < MAX_REQUESTS_PER_PASS) {
        const pending: number[] = [];
        for (let i = 0; i < list.length; i += 1) {
          if (!exhausted.current[i] && cursor.current[i] <= cap.current) pending.push(i);
        }
        if (pending.length === 0) break;
        spent += pending.length;

        const answers = await Promise.all(
          pending.map((i) =>
            owner.search(list[i], { index: cursor.current[i] }, { order: orderRef.current }),
          ),
        );
        if (g !== gen.current) return;

        /* Round zero sees every term, so it is also where the anchor is
           chosen — but its rows are needed for whichever term wins, and that is
           only known after all answers are in. */
        const firstRows: ComicSummary[][] = [];

        pending.forEach((i, k) => {
          const result = answers[k];
          const set = sets.current[i];
          for (const row of result.items) {
            const id = String(row.id);
            if (set.has(id)) continue;
            set.add(id);
            ids.current[i].push(id);
          }
          if (first) firstRows[i] = result.items;
          totals.current[i] = result.total ?? 0;
          cursor.current[i] += 1;
          if (result.items.length === 0 || cursor.current[i] * RAW_PAGE >= (result.total ?? Infinity)) {
            exhausted.current[i] = true;
          }
        });

        if (first) {
          anchor.current = pickAnchor();
          const seed = firstRows[anchor.current] ?? [];
          rows.current = seed.slice();
          first = false;
        } else {
          const at = pending.indexOf(anchor.current);
          if (at >= 0) rows.current.push(...answers[at].items);
        }

        publish(true);
        /* An empty anchor is the answer: the intersection cannot be larger than
           the smallest set, and that set has now been read to the end. */
        if (rows.current.length === 0) break;
        if (intersection.current.length - emitted.current >= BATCH) break;
      }

      settle();
      persist(cacheKey);
    } catch (e) {
      if (g !== gen.current) return;
      setError(e as Error);
      if (isNetworkError(e)) armRetry();
    } finally {
      if (g === gen.current) {
        busy.current = false;
        setLoading(false);
      }
    }
  }, [armRetry, key, persist, pickAnchor, publish, settle]);

  loadRef.current = load;

  useEffect(() => {
    gen.current += 1;
    busy.current = false;
    setError(null);
    setItems([]);
    setHits(0);
    setScanned(0);
    setDone(false);
    setCapped(false);

    rows.current = [];
    anchor.current = -1;
    ids.current = termsRef.current.map(() => []);
    sets.current = termsRef.current.map(() => new Set<string>());
    cursor.current = termsRef.current.map(() => 1);
    exhausted.current = termsRef.current.map(() => false);
    totals.current = termsRef.current.map(() => 0);
    cap.current = PAGES_PER_PASS;
    emitted.current = 0;
    intersection.current = [];

    const hit = readCache<Snapshot>(key);
    if (hit && hit.anchor >= 0) {
      rows.current = hit.rows;
      anchor.current = hit.anchor;
      ids.current = hit.ids;
      sets.current = hit.ids.map((list) => new Set(list));
      cursor.current = hit.cursor;
      exhausted.current = hit.exhausted;
      totals.current = hit.totals;
      cap.current = hit.cap;
      emitted.current = hit.emitted;
      publish(false);
      settle();
      return;
    }

    void loadRef.current();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const loadMore = useCallback(() => {
    if (busy.current) return;
    if (!done) {
      void loadRef.current();
      return;
    }
    if (!capped) return;
    /* "Go deeper": another pass, four more pages per term, up to the hard
       depth where the server starts repeating itself. */
    if (cap.current >= MAX_PAGES) return;
    cap.current = Math.min(MAX_PAGES, cap.current + PAGES_PER_PASS);
    setDone(false);
    setCapped(false);
    void loadRef.current();
  }, [capped, done]);

  return { items, loading, error, done, capped, hits, scanned, loadMore, retry: loadMore };
}
