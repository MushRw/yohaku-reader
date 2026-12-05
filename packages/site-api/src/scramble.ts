/**
 * Page image scrambling.
 *
 * The server slices a page vertically into N strips and shuffles them, so the
 * raw image looks shredded. N is derived from `md5(aid + page)` and the album
 * id decides which modulo applies. This module reproduces that derivation;
 * the actual canvas compositing lives in the renderer.
 */

import { md5 } from './crypto.js';

/** Album id boundaries that select the modulo. */
const RANGE_LOW = 268_850;
const RANGE_HIGH = 421_925;
const RANGE_HIGH_NEXT = 421_926;

/** Segment count for each key value. */
const SEGMENTS = [2, 4, 6, 8, 10, 12, 14, 16, 18, 20];

/**
 * The key the server uses when slicing a page.
 *
 * It is the image **file name** (`00029`), not the page number (`29`). Hashing
 * the wrong one changes the strip count and shreds the page, so this mirrors
 * the stock client's `path.match(/\/([^/]+)\.webp/)` exactly.
 */
export function pageKeyFromPath(
  imagePath: string | null | undefined,
  fallback: string | number,
): string {
  const match = /\/([^/]+)\.webp/i.exec(imagePath ?? '');
  return match ? match[1] : String(fallback);
}

/**
 * How many vertical strips the page was cut into.
 *
 * `aid` and `key` are the raw values (the stock client base64-encodes them
 * only to immediately decode them again inside the same function).
 */
export function segmentCount(aid: string | number, key: string | number): number {
  const digest = md5(`${aid}${key}`);
  const lastChar = digest.slice(-1);
  let code = lastChar.charCodeAt(0);

  const id = Number(aid);
  if (id >= RANGE_LOW && id <= RANGE_HIGH) {
    code = code % 10;
  } else if (id >= RANGE_HIGH_NEXT) {
    code = code % 8;
  }

  return SEGMENTS[code] ?? 10;
}

/**
 * Whether a page needs reassembly. GIFs are never sliced, and albums older
 * than `scrambleId` predate the scheme.
 */
export function needsDescramble(
  aid: string | number,
  scrambleId: string | number | undefined,
  imagePath: string | undefined | null,
): boolean {
  if (imagePath && imagePath.includes('.gif')) return false;
  if (!scrambleId) return false;
  return Number(aid) >= Number(scrambleId);
}
