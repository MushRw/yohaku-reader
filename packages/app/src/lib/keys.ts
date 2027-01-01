/**
 * Storage keys, scoped by source.
 *
 * Album and chapter ids are only unique inside one source: a self-hosted
 * library and this site can both hold an album `12345`. Every key that
 * outlives a session therefore carries the source, and every read goes through
 * this module rather than formatting a key inline.
 *
 * The default source writes **unprefixed** keys. That is deliberate: those
 * keys already exist on millions of installs, and a rename would mean a
 * migration that can lose reading progress if it runs while the app is being
 * killed. Prefixing the default source buys nothing — nobody else can claim
 * `12345` without their own prefix — so the old key stays exactly where it is,
 * and only the sources added later are namespaced.
 */

import { srcKey } from '@yecomic/source';

/** The source whose keys predate this layer. Never prefix its keys. */
export const DEFAULT_SOURCE = 'site';

/**
 * The id a record is stored under.
 *
 * Reads as a plain id for the default source, so existing progress, history
 * and offline rows keep working without a migration; every other source gets
 * `source::id`.
 */
export function storageId(source: string | undefined, id: string | number): string {
  const named = source || DEFAULT_SOURCE;
  return named === DEFAULT_SOURCE ? String(id) : srcKey(named, id);
}

/** `yecomic.progress.<scoped chapter id>` — what the reader resumes from. */
export function progressKey(source: string | undefined, chapterId: string): string {
  return `yecomic.progress.${storageId(source, chapterId)}`;
}

/**
 * How far into a chapter the reader got, in pages.
 *
 * A missing or malformed value is 0, not an error: a page number saved by an
 * older build or half-written during a crash should cost a scroll, not a
 * broken reader.
 */
export function readPageProgress(source: string | undefined, chapterId: string): number {
  try {
    const value = Number(localStorage.getItem(progressKey(source, chapterId)) ?? 0);
    return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
  } catch {
    return 0;
  }
}

export function writePageProgress(source: string | undefined, chapterId: string, page: number): void {
  try {
    localStorage.setItem(progressKey(source, chapterId), String(Math.max(0, Math.trunc(page))));
  } catch {
    /* storage disabled: the page is remembered for this session only */
  }
}
