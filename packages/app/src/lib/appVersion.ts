/**
 * The version the platform actually installed.
 *
 * The settings footer used to carry a hand-written string, which is a number
 * that drifts within two releases and nobody notices because it still looks
 * like a version. Android reports `versionName` from `build.gradle`, the Windows
 * shell reports `tauri.conf.json`, and the browser build has no shell to ask —
 * it gets the same number baked in at build time by `vite.config.ts`, so all
 * three now agree. `scripts/sync-version.mjs` is what keeps them pointed at one
 * source.
 */

import { App } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import { isDesktopShell } from './native-bridge';

export async function readAppVersion(): Promise<string | null> {
  try {
    if (isDesktopShell) {
      /* Loaded lazily: the browser build has no Tauri IPC to talk to, and a
         top-level import would make every web page pay for the module. */
      const { getVersion } = await import('@tauri-apps/api/app');
      return (await getVersion()) || null;
    }
    if (Capacitor.isNativePlatform()) {
      return (await App.getInfo()).version || null;
    }
  } catch {
    /* A missing capability or an unavailable bridge is not worth an error
       state: the version line is the least important thing on this screen. */
  }
  return __APP_VERSION__ || null;
}

/** `navigator.storage.estimate()`, or `null` where the WebView has no such API. */
export async function readStorageEstimate(): Promise<{ usage: number; quota: number } | null> {
  try {
    if (!navigator.storage?.estimate) return null;
    const { usage = 0, quota = 0 } = await navigator.storage.estimate();
    return { usage, quota };
  } catch {
    return null;
  }
}
