/**
 * Chapter-count bookkeeping for the follow list.
 *
 * A serialized album answers `/album` (and `/chapter`, identically) with a
 * `series` array holding every chapter, oldest first. That array is the only
 * dependable "how many chapters exist" signal the API offers: the detail
 * payload carries no `update_at` at all, and the paged lists carry a timestamp
 * that does not sort, so diffing the count is what a follow check can trust.
 *
 * Single-volume albums answer with an empty array, which is exactly the
 * distinction the shelf needs — nothing to follow, nothing to remind about.
 */

import type { ComicSummary } from './model.js';

export interface SeriesSnapshot {
  /** Number of chapters the album currently has. */
  total: number;
  /** Name of the newest chapter, for "最新：第 18 話" in the shelf. */
  lastChapter: string;
}

/**
 * The comparable shape of a chapter list, or `null` when this album is not a
 * series.
 *
 * One entry is still a single volume as far as reminders go: there is no
 * chapter two to wait for, and treating it as a follow would put every album
 * ever read on the shelf.
 */
export function seriesSnapshot(series: ComicSummary[] | null | undefined): SeriesSnapshot | null {
  if (!Array.isArray(series) || series.length < 2) return null;
  const last = series[series.length - 1];
  if (!last || last.id == null) return null;
  return { total: series.length, lastChapter: String(last.name ?? '') };
}

/**
 * How many chapters are new relative to the count the reader has seen.
 *
 * A zero `known` is a baseline, not a backlog: the first time we look at an
 * album we learn its size, and calling forty existing chapters "new" would put
 * a red badge on every series the reader has ever opened. A list that shrank is
 * a merge or a takedown, never a negative update, so it reports zero.
 *
 * The caller keeps `known` as the confirmed count rather than the latest one:
 * a reminder survives repeated checks until the reader actually opens the
 * album, which is the whole point of the badge.
 */
export function chapterDelta(known: number, current: number): number {
  if (!Number.isFinite(known) || known <= 0) return 0;
  if (!Number.isFinite(current) || current <= known) return 0;
  return current - known;
}
