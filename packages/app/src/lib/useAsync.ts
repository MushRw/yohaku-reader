/**
 * Data loading primitive with race protection.
 *
 * Every fetch carries a sequence number so a slow, stale response can never
 * overwrite a fresh one — a real problem on flaky mobile networks.
 *
 * An optional `cacheKey` seeds the state from the last result of the same
 * request. Screens are unmounted on navigation, so without it every return to
 * the home feed re-renders its skeleton and shifts the grid under the restored
 * scroll position. A seeded call still refreshes in the background, but leaves
 * `loading` false so nothing flashes while it does.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { readCache, writeCache } from './staleCache';
import { isNetworkError, useReconnectRetry } from './useReconnect';

export interface AsyncState<T> {
  data: T | undefined;
  error: Error | undefined;
  loading: boolean;
}

export function useAsync<T>(
  loader: () => Promise<T>,
  deps: unknown[],
  cacheKey?: string,
): AsyncState<T> & { reload: () => void } {
  const [state, setState] = useState<AsyncState<T>>(() => {
    const seed = cacheKey ? readCache<T>(cacheKey) : undefined;
    return { data: seed, error: undefined, loading: seed === undefined };
  });
  const seq = useRef(0);
  const [tick, setTick] = useState(0);
  const loaderRef = useRef(loader);
  loaderRef.current = loader;

  const cacheKeyRef = useRef(cacheKey);
  cacheKeyRef.current = cacheKey;

  /* A dead network leaves the page on its error screen even after the
     connection comes back; arming the retry lets it load itself again. */
  const armRetry = useReconnectRetry(() => setTick((t) => t + 1));

  useEffect(() => {
    const id = ++seq.current;
    /* Keep whatever is already on screen; only an empty state shows a
       skeleton, so a background refresh is invisible. */
    setState((prev) => ({ ...prev, loading: prev.data === undefined, error: undefined }));

    loaderRef
      .current()
      .then((data) => {
        if (id !== seq.current) return;
        setState({ data, error: undefined, loading: false });
        const key = cacheKeyRef.current;
        if (key && data !== undefined) writeCache(key, data);
      })
      .catch((error: Error) => {
        if (id !== seq.current) return;
        setState((prev) => ({ ...prev, error, loading: false }));
        if (isNetworkError(error)) armRetry();
      });

    return () => {
      // Invalidate this run if deps change mid-flight.
      seq.current++;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick, armRetry, cacheKey]);

  const reload = useCallback(() => setTick((t) => t + 1), []);

  return { ...state, reload };
}
