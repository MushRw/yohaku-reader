/**
 * Android back button.
 *
 * Capacitor's `BridgeActivity` does not override `onBackPressed`, so without a
 * listener the system back gesture finishes the activity — from the reader,
 * from a detail page, from anywhere. `@capacitor/app` forwards the event to JS;
 * this module decides what "back" means in the current screen.
 *
 * The chain is deliberately explicit rather than a global history stack:
 *   1. something is open on top (a sheet, a dialog)   → close it
 *   2. the reader                                      → leave it
 *   3. any page pushed from another page               → pop it
 *   4. at the entry screen                             → minimise, then exit
 *
 * Screens register their own interceptors while mounted (`registerBackHandler`),
 * so the reader can close a sheet without the router knowing about sheets.
 */

import { App } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import { goBack, parseRoute } from './router';

type BackHandler = () => boolean;

/* Most recently registered handler runs first: it belongs to the screen that
   is actually on top. */
const handlers: BackHandler[] = [];

export function registerBackHandler(handler: BackHandler): () => void {
  handlers.unshift(handler);
  return () => {
    const index = handlers.indexOf(handler);
    if (index >= 0) handlers.splice(index, 1);
  };
}

/** Time window in which a second press on the entry screen exits the app. */
const EXIT_WINDOW_MS = 2200;
let lastHomePress = 0;

/**
 * Ask the app to leave, or to shrink.
 *
 * Android's own convention is "the first press goes home, the second one
 * leaves": quitting on a single press reads as a crash to anyone who is used to
 * a browser or any other app. `minimizeApp` is the polite version of that.
 */
async function pressHome(): Promise<void> {
  const now = Date.now();
  if (now - lastHomePress < EXIT_WINDOW_MS) {
    await App.exitApp();
    return;
  }
  lastHomePress = now;
  window.dispatchEvent(new CustomEvent('yohaku:back-hint'));
  await App.minimizeApp();
}

async function handleBack(): Promise<void> {
  for (const handler of [...handlers]) {
    try {
      if (handler()) return;
    } catch {
      /* A broken interceptor must not swallow the press. */
    }
  }

  const route = parseRoute(location.hash);
  if (route.name !== 'home') {
    goBack({ name: 'home' });
    return;
  }
  await pressHome();
}

/** Wires the listener. No-op on the web, where the browser owns the gesture. */
export function installBackButton(): void {
  if (!Capacitor.isNativePlatform()) return;
  void App.addListener('backButton', () => {
    void handleBack();
  });
}
