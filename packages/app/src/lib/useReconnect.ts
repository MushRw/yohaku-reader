/**
 * Retry a failed load once the network is back.
 *
 * The offline banner already says when the connection is gone and when it
 * returns, but the page underneath it stays on its error screen — and a
 * dropped connection is not something the user can fix by tapping "重试".
 * So a load that failed for network reasons arms itself, and the next
 * `yecomic:online` event (emitted by the API client as soon as *any* request
 * succeeds, including the 8-second health probe that runs while the app
 * believes it is offline) triggers the load again.
 *
 * Only transport failures are retried this way. A "business" error such as
 * "this album does not exist" would fail again in exactly the same way, so
 * those stay put and wait for the user.
 */

import { useCallback, useEffect, useRef } from 'react';

/** True for the errors that mean "the server could not be reached". */
export function isNetworkError(error: unknown): boolean {
  const kind = (error as { kind?: unknown } | null | undefined)?.kind;
  return kind === 'network' || kind === 'timeout';
}

/**
 * Returns an `arm` function. Call it when a load failed for network reasons;
 * the retry runs on the next `yecomic:online` event.
 *
 * The callback is held in a ref rather than in the dependency list, so
 * callers can pass an inline closure without re-subscribing on every render.
 */
export function useReconnectRetry(onRetry: () => void): () => void {
  const retryRef = useRef(onRetry);
  retryRef.current = onRetry;
  const armedRef = useRef(false);

  useEffect(() => {
    const handler = () => {
      if (!armedRef.current) return;
      armedRef.current = false;
      retryRef.current();
    };
    window.addEventListener('yecomic:online', handler);
    return () => {
      window.removeEventListener('yecomic:online', handler);
      armedRef.current = false;
    };
  }, []);

  return useCallback(() => {
    armedRef.current = true;
  }, []);
}
