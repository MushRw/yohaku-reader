/**
 * Per-album page geometry cache.
 *
 * A page's height is unknown until its bitmap decodes, so the reader has to lay
 * out a placeholder first. That placeholder used to be a fixed 3:4, which is
 * 7.7% shorter than the 836x1200 the CDN actually serves, and 46% off for a
 * double-page spread (1672x1200) — enough to move the page under the reader's
 * thumb every time an image landed, and to land "resume" about a screen and a
 * half off target.
 *
 * So the reader learns instead: the album's ordinary pages feed a running
 * average, anything outside ±8% of it (spreads, title pages) is stored by page
 * key. The first open of an album is then very close to right, and every later
 * open is exact — no reflow at all.
 */

const PREFIX = 'yecomic.pg.';

/** What the CDN serves for virtually every page: 836x1200. */
export const DEFAULT_RATIO = 836 / 1200;

/** Beyond this deviation a page is treated as a one-off (e.g. a spread). */
const OUTLIER_TOLERANCE = 0.08;

interface Geometry {
  /** Running mean ratio (w / h) of the album's ordinary pages. */
  d: number;
  /** How many pages fed that mean. */
  n: number;
  /** Per-page overrides, keyed by the image file name. */
  m: Record<string, number>;
}

const cache = new Map<string, Geometry>();
const dirty = new Set<string>();
let timer = 0;

function load(albumId: string): Geometry {
  const hit = cache.get(albumId);
  if (hit) return hit;

  let geometry: Geometry = { d: 0, n: 0, m: {} };
  try {
    const raw = localStorage.getItem(PREFIX + albumId);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<Geometry> & { m?: Record<string, number> };
      if (typeof parsed.d === 'number' && parsed.d > 0) {
        geometry = {
          d: parsed.d,
          n: Number(parsed.n) || 1,
          m: parsed.m && typeof parsed.m === 'object' ? parsed.m : {},
        };
      }
    }
  } catch {
    /* corrupted entry: start over rather than crash the reader */
  }

  cache.set(albumId, geometry);
  return geometry;
}

function flush(): void {
  timer = 0;
  for (const albumId of dirty) {
    const geometry = cache.get(albumId);
    if (!geometry) continue;
    try {
      localStorage.setItem(PREFIX + albumId, JSON.stringify(geometry));
    } catch {
      /* storage full: the next session just measures again */
    }
  }
  dirty.clear();
}

function schedule(albumId: string): void {
  dirty.add(albumId);
  if (timer) return;
  timer = window.setTimeout(flush, 800);
}

/** Placeholder ratio for a page whose bitmap has not arrived yet. */
export function ratioFor(albumId: string, pageKey: string): number {
  const geometry = load(albumId);
  return geometry.m[pageKey] ?? (geometry.d > 0 ? geometry.d : DEFAULT_RATIO);
}

/** Feed one decoded page back into the album's model. */
export function rememberRatio(albumId: string, pageKey: string, width: number, height: number): void {
  if (!width || !height) return;
  const ratio = width / height;
  const geometry = load(albumId);
  const base = geometry.d > 0 ? geometry.d : ratio;

  if (Math.abs(ratio - base) / base <= OUTLIER_TOLERANCE) {
    geometry.d = (base * geometry.n + ratio) / (geometry.n + 1);
    geometry.n += 1;
    // A page previously filed as an exception may have been a mis-detection.
    delete geometry.m[pageKey];
  } else {
    if (geometry.m[pageKey] === ratio) return;
    geometry.m[pageKey] = ratio;
  }

  schedule(albumId);
}

/* Opening a chapter is often the moment the app is backgrounded. */
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', flush);
}
