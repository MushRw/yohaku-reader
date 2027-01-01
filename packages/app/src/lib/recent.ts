/**
 * Local reading history.
 *
 * Stored on device only — it is a convenience feature, not an account sync, so
 * it works before the user ever signs in.
 */

import { DEFAULT_SOURCE } from './keys';

export interface RecentEntry {
  id: string;
  name: string;
  /**
   * Which source the chapter belongs to.
   *
   * Absent on entries written before sources existed, and those all belong to
   * the default one — the type keeps the field optional so history written by
   * an older build is still readable instead of being wiped.
   */
  source?: string;
  /**
   * The album this chapter belongs to.
   *
   * A chapter id is what the reader knows, but every list and every card is
   * keyed by album id — without this the shelf cannot tell that "read on this
   * account" and "read on this device" are the same comic, no card can say how
   * far in you are, and the cover of the row has nothing to point at.
   */
  albumId?: string;
  /** 0-based index of the page on screen. */
  page: number;
  total: number;
  at: number;
}

const KEY = 'yecomic.recent';
const MAX = 30;

/*
 * Parsed once and kept in memory.
 *
 * Every card asks "have I started this one?" while rendering, and a grid is a
 * hundred cards — a `JSON.parse` per card was measurable. All writes go through
 * this module, so the cache cannot go stale behind our back.
 */
let cache: RecentEntry[] | null = null;

function load(): RecentEntry[] {
  if (cache) return cache;
  try {
    const raw = localStorage.getItem(KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    cache = Array.isArray(parsed) ? parsed : [];
  } catch {
    cache = [];
  }
  return cache;
}

export function readRecent(): RecentEntry[] {
  return load();
}

export function recordRecent(entry: Omit<RecentEntry, 'at'>): void {
  try {
    /* Identity is (source, chapter id): the same number in two libraries is
       two different chapters, and de-duplicating on the id alone would delete
       the other source's row. */
    const source = entry.source ?? DEFAULT_SOURCE;
    const list = load().filter(
      (e) => !((e.source ?? DEFAULT_SOURCE) === source && e.id === entry.id),
    );
    cache = [{ ...entry, source, at: Date.now() }, ...list].slice(0, MAX);
    localStorage.setItem(KEY, JSON.stringify(cache));
  } catch {
    /* storage full or disabled: history is best-effort */
  }
}

/**
 * How far into an album this device has read, if at all.
 *
 * Matches the chapter entry itself (single-chapter albums use the album id as
 * the chapter id) or any chapter that belongs to the album.
 */
export function albumProgress(
  albumId: string,
  source: string = DEFAULT_SOURCE,
): { page: number; total: number; percent: number } | null {
  const entry = load().find(
    (e) =>
      (e.source ?? DEFAULT_SOURCE) === source &&
      ((e.albumId ?? e.id) === albumId || e.id === albumId),
  );
  if (!entry || entry.total <= 0 || entry.page <= 0) return null;
  const page = Math.min(entry.page + 1, entry.total);
  return { page, total: entry.total, percent: Math.round((page / entry.total) * 100) };
}

/**
 * Drop a single entry.
 *
 * `yecomic.progress.<chapter>` is deliberately left alone: that is what the reader
 * resumes from and what the chapter list marks as read. Removing the shelf row
 * only forgets the shortcut, so a mistaken tap costs nothing but a reopen.
 */
export function removeRecent(id: string, source: string = DEFAULT_SOURCE): void {
  const list = load();
  const next = list.filter(
    (entry) => !((entry.source ?? DEFAULT_SOURCE) === source && entry.id === id),
  );
  if (next.length === list.length) return;
  cache = next;
  try {
    /* An empty array is written back as a removed key: the first run of the app
       then reads `null` instead of parsing one, and nothing is left to clean. */
    if (next.length === 0) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    /* storage disabled: the row is gone for this session, which is enough */
  }
}

export function clearRecent(): void {
  cache = [];
  localStorage.removeItem(KEY);
}
