/**
 * Keep the screen on while a chapter is open.
 *
 * Android dims after 30 seconds by default, which in a reader means the screen
 * goes dark roughly a page and a half in, and every recovery costs the reader a
 * thumb on the power button. The Capacitor plugin sets FLAG_KEEP_SCREEN_ON on
 * the native side and falls back to the Screen Wake Lock API in a browser, so
 * one call covers the phone, the desktop shell and the web build.
 *
 * Best-effort by design: a platform that refuses a wake lock — a browser
 * without the API, a policy that blocks it — must not take the reader down with
 * it, so every call is swallowed.
 */

import { useEffect } from 'react';
import { KeepAwake } from '@capacitor-community/keep-awake';

let held = false;

function quiet(promise: Promise<unknown>): void {
  void promise.catch(() => undefined);
}

/**
 * Hold the screen awake for as long as `active` is true.
 *
 * The lock is re-requested when the page becomes visible again: the platform
 * releases it automatically when the document is hidden (switching apps,
 * locking the phone), and without this the reader would come back to a lock
 * that is no longer held.
 */
export function useKeepAwake(active = true): void {
  useEffect(() => {
    if (!active) return;
    held = true;
    quiet(KeepAwake.keepAwake());

    const onVisible = () => {
      if (held && document.visibilityState === 'visible') quiet(KeepAwake.keepAwake());
    };
    document.addEventListener('visibilitychange', onVisible);

    return () => {
      held = false;
      document.removeEventListener('visibilitychange', onVisible);
      quiet(KeepAwake.allowSleep());
    };
  }, [active]);
}
