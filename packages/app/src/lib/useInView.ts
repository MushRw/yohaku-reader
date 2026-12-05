import { useEffect, useState, type RefObject } from 'react';

/**
 * Tracks whether an element is near the viewport.
 *
 * `root` must be the actual scroll container. A nested scroller clips its
 * children, and the default (window) root then reports them as off-screen the
 * moment they leave the container's box — which makes a preload margin like
 * `1600px` behave like `0px`.
 *
 * `once: false` is used by the reader so off-screen canvases can be released
 * and rebuilt — a long chapter would otherwise hold tens of megabytes of
 * decoded bitmaps.
 */
export function useInView(
  ref: RefObject<Element | null>,
  options: { root?: RefObject<Element | null>; rootMargin?: string; once?: boolean } = {},
): boolean {
  const { root, rootMargin = '0px', once = false } = options;
  const [inView, setInView] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;

    if (typeof IntersectionObserver === 'undefined') {
      setInView(true);
      return;
    }

    const io = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (entry.isIntersecting) {
          setInView(true);
          if (once) io.disconnect();
        } else if (!once) {
          setInView(false);
        }
      },
      { root: root?.current ?? null, rootMargin },
    );

    io.observe(el);
    return () => io.disconnect();
  }, [ref, root, rootMargin, once]);

  return inView;
}
