/**
 * User preferences that must survive a restart.
 *
 * They live outside the React tree so a page can read a value during its very
 * first render (localStorage is synchronous but not observable). A small
 * listener set plus `useSyncExternalStore` keeps every mounted page in sync the
 * moment the settings screen flips a switch.
 */

import { useSyncExternalStore } from 'react';

export interface Prefs {
  /**
   * Treat a bare number or `#number` typed into the search box as a comic id:
   * look that album up and pin it above the ordinary keyword results.
   */
  searchById: boolean;
  /**
   * How many pages of runway the reader gives itself in the scroll direction.
   *
   * Both ends of the range are a real trade: a page file is ~200 KB, so on a
   * metered phone every extra page is traffic the user pays for, while a
   * longer runway is what keeps a fling from outrunning the CDN. It also
   * bounds how many page canvases stay decoded (≈4 MB each), which is why the
   * ceiling is low rather than "however far you like".
   */
  readAhead: number;
  /**
   * How far the reader is zoomed, 1 = fit the column.
   *
   * Remembered across chapters on purpose: the people who zoom are the ones
   * who cannot read the page without it, and asking them to pinch again on
   * every chapter is the same as not having the feature.
   */
  readerZoom: number;
  /**
   * Walk into the next chapter by itself once the end of this one is reached.
   *
   * Off by default. A serial reader wants it and will find the switch; a
   * reader who jumps between chapters does not, and having the page leave on
   * its own would read as the app losing their place.
   */
  autoNext: boolean;
  /**
   * How many chapters download at once.
   *
   * The queue used to be strictly serial, so a chapter queued behind "download
   * the whole series" waited for three hundred others. Two in parallel is the
   * default: the pages of a chapter are already fetched eight at a time, and
   * the total is capped (see `PAGE_BUDGET` in offline.ts), so this splits a
   * fixed connection budget rather than adding to it.
   */
  downloadParallel: number;
  /**
   * How much space the read-through cache may take, in megabytes.
   *
   * The reader keeps the pages just ahead of the page on screen, and those
   * copies are the app's to throw away — so they are capped by bytes rather
   * than by chapter count, which stopped describing anything once a cached
   * chapter could be four pages. Zero would mean "no ceiling"; the UI does not
   * offer it, because a cache nobody bounds is a cache that fills the disk.
   */
  cacheLimitMB: number;
}

const STORAGE_KEY = 'yecomic.prefs';

export const READ_AHEAD_MIN = 1;
/**
 * Ten, up from six.
 *
 * The old ceiling was set when every page kept a full-resolution canvas, so
 * the limit was really a bitmap budget. That is no longer true: a canvas is
 * only painted while its page is on screen and is released shortly after it
 * leaves. What read-ahead actually costs now is *requests started early*, and
 * those are spread over five mirrors, so ten pages is about two per host —
 * still under the browser's per-host connection limit.
 *
 * Past ten the WebView starts discarding decoded bitmaps, and a discarded page
 * has to be fetched and decoded again when it scrolls in, which is worse than
 * not having preloaded it.
 */
export const READ_AHEAD_MAX = 10;
/**
 * Four pages, not three: the old hard-coded 3400 px window was 3.8 pages on
 * the reference device, and shrinking the default would have made flings start
 * waiting on a slow CDN.
 */
export const READ_AHEAD_DEFAULT = 4;

/** Zoom is a layout width multiplier, so 1 is "fit the column" and 3 is the
 *  point where a phone shows a third of a page — past that panning costs more
 *  than the extra size buys. */
export const ZOOM_MIN = 1;
export const ZOOM_MAX = 3;

/** One at a time (what the queue used to do) up to three. */
export const PARALLEL_MIN = 1;
export const PARALLEL_MAX = 3;
export const PARALLEL_DEFAULT = 2;

/**
 * Cache ceilings offered in settings.
 *
 * Four steps rather than a stepper: the value is a budget, not a dial, and
 * nobody tunes it by 1 MB. 512 MB is the default — roughly two or three books
 * worth of read-through pages, which covers hopping between two series without
 * asking for any conscious decision.
 */
export const CACHE_LIMIT_OPTIONS = [256, 512, 1024, 2048] as const;
export const CACHE_LIMIT_MIN = 128;
export const CACHE_LIMIT_MAX = 4096;
export const CACHE_LIMIT_DEFAULT = 512;

const DEFAULTS: Prefs = {
  searchById: true,
  readAhead: READ_AHEAD_DEFAULT,
  readerZoom: ZOOM_MIN,
  autoNext: false,
  downloadParallel: PARALLEL_DEFAULT,
  cacheLimitMB: CACHE_LIMIT_DEFAULT,
};

/** Numbers come back from storage as strings about as often as not. */
function clampPages(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return READ_AHEAD_DEFAULT;
  return Math.min(READ_AHEAD_MAX, Math.max(READ_AHEAD_MIN, Math.round(n)));
}

function clampZoom(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return ZOOM_MIN;
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(n * 100) / 100));
}

function clampParallel(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return PARALLEL_DEFAULT;
  return Math.min(PARALLEL_MAX, Math.max(PARALLEL_MIN, Math.round(n)));
}

function clampCache(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return CACHE_LIMIT_DEFAULT;
  return Math.min(CACHE_LIMIT_MAX, Math.max(CACHE_LIMIT_MIN, Math.round(n)));
}

function read(): Prefs {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULTS };
    const parsed = JSON.parse(raw) as Partial<Record<keyof Prefs, unknown>>;
    return {
      // Unknown / corrupted values fall back to the default rather than
      // silently becoming `false`.
      searchById: typeof parsed.searchById === 'boolean' ? parsed.searchById : DEFAULTS.searchById,
      readAhead: clampPages(parsed.readAhead),
      readerZoom: clampZoom(parsed.readerZoom),
      autoNext: typeof parsed.autoNext === 'boolean' ? parsed.autoNext : DEFAULTS.autoNext,
      downloadParallel: clampParallel(parsed.downloadParallel),
      cacheLimitMB: clampCache(parsed.cacheLimitMB),
    };
  } catch {
    return { ...DEFAULTS };
  }
}

let current = read();
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getPrefs(): Prefs {
  return current;
}

export function setPref<K extends keyof Prefs>(key: K, value: Prefs[K]): void {
  /* Clamp on the way in too, so a caller cannot store 0 pages or 40 through a
     component that forgot the bounds. */
  const next = (
    key === 'readAhead'
      ? clampPages(value)
      : key === 'readerZoom'
        ? clampZoom(value)
        : key === 'downloadParallel'
          ? clampParallel(value)
          : key === 'cacheLimitMB'
            ? clampCache(value)
            : value
  ) as Prefs[K];
  if (current[key] === next) return;
  current = { ...current, [key]: next };
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(current));
  } catch {
    /* Storage full or unavailable: the switch still holds for this session. */
  }
  for (const listener of listeners) listener();
}

export function usePrefs(): Prefs {
  return useSyncExternalStore(subscribe, getPrefs, getPrefs);
}
