/**
 * How long a page may stay silent before the reader opens a second line.
 *
 * An unreachable host fails fast (TLS reset, DNS, 5xx) and `onerror` moves on.
 * The failure that actually strands a chapter is the quiet one: the socket
 * opens, the first packets arrive, and then nothing — no error, no load, no
 * timeout of the reader's own. The page stays a grey shimmer between two
 * finished pages.
 *
 * One fixed number cannot serve both a 1 s link and a 3G phone, so the limit
 * is derived from what this reader has actually seen: the median of the last
 * few successful page loads from the same host, multiplied out and clamped.
 * The samples live in memory only — a cold start pays one fixed budget before
 * it has a better opinion, which is exactly the case the fixed value is for.
 *
 * This used to sit on the site client, next to the mirror ranking it fed.
 * There are no mirrors to rank any more — a source hands out the address it
 * means — but the timing question is about the reader, not about any site.
 */

/** Before there are samples: generous enough for 3G, not a stall of its own. */
const DEFAULT_STALL_MS = 4_000;

/** A page that is merely slow on a shared link is cheaper to wait for. */
const STALL_FACTOR = 2.5;
const STALL_MIN_MS = 2_500;
const STALL_MAX_MS = 8_000;

/** How many page timings per host the median is taken over. */
const SAMPLE_COUNT = 8;

/** Successful page loads, keyed by host. */
const samples = new Map<string, number[]>();

function hostOf(url: string): string {
  const match = /^https?:\/\/([^/]+)/i.exec(url);
  return match ? match[1].toLowerCase() : '';
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

/** Record how long one page took to load, in milliseconds. */
export function noteImageLoaded(url: string, elapsedMs: number): void {
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return;
  const host = hostOf(url);
  if (!host) return;
  const list = samples.get(host) ?? [];
  list.push(elapsedMs);
  if (list.length > SAMPLE_COUNT) list.splice(0, list.length - SAMPLE_COUNT);
  samples.set(host, list);
}

/** Every sample from every host, for a page from a host we have not seen yet. */
function globalMedian(): number | null {
  const all: number[] = [];
  for (const list of samples.values()) all.push(...list);
  return median(all);
}

/**
 * How long this page gets before a second connection is worth opening.
 *
 * `url` narrows the samples to the host that page would come from; without
 * one, every host's timings are pooled.
 */
export function imageStallMs(url?: string | null): number {
  const host = url ? hostOf(url) : '';
  const own = host ? median(samples.get(host) ?? []) : null;
  const p50 = own ?? globalMedian();
  if (p50 === null) return DEFAULT_STALL_MS;
  return Math.min(STALL_MAX_MS, Math.max(STALL_MIN_MS, Math.round(p50 * STALL_FACTOR)));
}

/** Forget every sample; tests use it, nothing in the app needs to. */
export function resetImageTiming(): void {
  samples.clear();
}
