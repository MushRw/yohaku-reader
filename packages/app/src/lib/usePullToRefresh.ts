/**
 * Pull-to-refresh for the main scroll container.
 *
 * The feed had no way to ask for new data: `staleCache` expires an entry after
 * five minutes, and nothing else re-ran the request, so a phone left open
 * overnight showed yesterday's list until the app was restarted. A down-drag at
 * the top of a list is the gesture every Android app has, and the one nobody
 * has to be taught.
 *
 * Two decisions worth knowing:
 *
 *  - The gesture never calls `preventDefault`, because the touch listeners have
 *    to be passive to keep scrolling smooth. That means the content does not
 *    translate with the finger; only the pill does. A content drag would need a
 *    transform on the page box, which fights the scroll position restore in
 *    `app.tsx` for very little gain.
 *  - A horizontal drag cancels the gesture. Tag and chapter rows scroll
 *    sideways, and starting one of those at the top of the page would otherwise
 *    register as a pull.
 */

import { useEffect } from 'react';

/** How far the finger travels before a release counts as a refresh. */
const THRESHOLD_PX = 64;
/** Above this the pill is pinned at "release to refresh" instead of growing. */
const MAX_PROGRESS = 1;

export function usePullToRefresh(el: HTMLElement | null, onRefresh: () => void, enabled = true): void {
  useEffect(() => {
    if (!el || !enabled) return;

    let startY = 0;
    let startX = 0;
    /** True between touchstart at the top and the end of that gesture. */
    let armed = false;
    let pulling = false;
    let progress = 0;

    const paint = (value: number, busy: boolean) => {
      el.dataset.pull = busy ? 'busy' : value >= 1 ? 'ready' : value > 0 ? 'pull' : 'off';
      el.style.setProperty('--pull', value.toFixed(3));
    };

    const reset = () => {
      armed = false;
      pulling = false;
      progress = 0;
      /* Let the CSS transition carry it back instead of snapping. */
      el.dataset.pull = 'off';
      el.style.setProperty('--pull', '0');
    };

    const onStart = (event: TouchEvent) => {
      if (event.touches.length !== 1) return reset();
      /* Only from a standing start at the top: a pull in the middle of the
         feed is a scroll. */
      armed = el.scrollTop <= 0;
      pulling = false;
      progress = 0;
      startY = event.touches[0].clientY;
      startX = event.touches[0].clientX;
    };

    const onMove = (event: TouchEvent) => {
      if (!armed || event.touches.length !== 1) return;
      const dy = event.touches[0].clientY - startY;
      const dx = event.touches[0].clientX - startX;
      if (!pulling) {
        if (dy < 6) return;
        /* Sideways first: that is a rail, not a pull. */
        if (Math.abs(dx) > Math.abs(dy)) return reset();
        if (el.scrollTop > 0) return reset();
        pulling = true;
      }
      progress = Math.min(MAX_PROGRESS, Math.max(0, dy / THRESHOLD_PX));
      paint(progress, false);
    };

    const onEnd = () => {
      if (!armed) return;
      const fire = pulling && progress >= 1;
      armed = false;
      pulling = false;
      progress = 0;
      if (!fire) return reset();
      /* Pinned at full while the page remounts, then it fades out. Guarded on
         the dataset so a new gesture that started in the meantime keeps its
         own state. */
      paint(MAX_PROGRESS, true);
      onRefresh();
      window.setTimeout(() => {
        if (el.dataset.pull === 'busy') paint(0, false);
      }, 260);
    };

    el.addEventListener('touchstart', onStart, { passive: true });
    el.addEventListener('touchmove', onMove, { passive: true });
    el.addEventListener('touchend', onEnd, { passive: true });
    el.addEventListener('touchcancel', onEnd, { passive: true });
    return () => {
      el.removeEventListener('touchstart', onStart);
      el.removeEventListener('touchmove', onMove);
      el.removeEventListener('touchend', onEnd);
      el.removeEventListener('touchcancel', onEnd);
      reset();
    };
  }, [el, enabled, onRefresh]);
}
