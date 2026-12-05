/**
 * The "load the next page" trigger at the bottom of a paged list.
 *
 * Every list in the app renders its sentinel only *after* the first page
 * arrives — before that there is a skeleton, and the sentinel does not exist
 * yet. The observer was armed from an effect that depended on `loadMore` alone,
 * so it ran once against a null ref and never came back: the first page landed,
 * the sentinel mounted, and nothing was ever observing it. Lists looked like
 * they ended after one page.
 *
 * Re-attaching when the list stops being empty is what fixes it, and the load
 * callback is held in a ref so a new closure does not tear the observer down
 * on every render.
 */

import { useEffect, useRef } from 'react';

/** Returns the ref to hang on the sentinel element. */
export function useSentinel(onHit: () => void, hasItems: boolean, rootMargin = '800px 0px') {
  const ref = useRef<HTMLDivElement>(null);
  const hitRef = useRef(onHit);
  hitRef.current = onHit;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) hitRef.current();
      },
      { rootMargin },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [hasItems, rootMargin]);

  return ref;
}
