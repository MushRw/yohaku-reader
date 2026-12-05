/**
 * Follow list — the serials this device has read, and whether they moved.
 *
 * Why a local list and not the server's: `/album_tracking` and the favourite
 * folders both require an account, and the reader may never sign in. What the
 * app already knows is enough — every chapter it opens belongs to a series, and
 * `/album` lists that series' chapters. So "follow" means "read at least one
 * chapter on this device", and a reminder means "the chapter list got longer".
 *
 * The check costs one `/album` per follow, so it is throttled and capped:
 * thirty series, three requests at a time, once every six hours. A failure
 * keeps the old number rather than dropping the reminder — a dead line is not
 * news that the comic ended.
 */

import { chapterDelta, seriesSnapshot } from '@yohaku/site';
import { getSource } from '@yohaku/source';
import { useEffect, useState } from 'react';
import { api } from './store';
import { activeSource } from './active';
import { DEFAULT_SOURCE, storageId } from './keys';

export interface FollowEntry {
  /** Series album id. Chapters share it through `read.series_id`. */
  id: string;
  /** Which source this series belongs to; absent means the default one. */
  source?: string;
  /** Series name, filled in from the album payload when the reader has none. */
  name: string;
  /**
   * Chapters the reader has confirmed seeing.
   *
   * Only the detail page (which lists every chapter) and a caught-up reader
   * advance this. A background check that finds forty chapters on a fresh
   * follow must not call them forty new ones, and a check that finds three
   * more must keep saying three until the album is actually opened.
   */
  total: number;
  /** Newest chapter name, for "最新：…" under the title. */
  lastChapter: string;
  /** Chapters added since `total` was confirmed. */
  added: number;
  /** Newest chapter name at the time `added` was measured. */
  addedChapter: string;
  /** Name of the chapter last opened in the reader; used to notice catch-up. */
  reading: string;
  /** Last time this series was read or opened. Orders the shelf, drives eviction. */
  seenAt: number;
  /** Last successful background check. */
  checkedAt: number;
}

const KEY = 'yohaku.follows';
/** A shelf longer than this is a reading list, not a reminder. */
const MAX = 30;
/** One check per six hours: chapters do not land faster than that. */
const SYNC_EVERY = 6 * 60 * 60 * 1000;
const PARALLEL = 3;

let cache: FollowEntry[] | null = null;

function load(): FollowEntry[] {
  if (cache) return cache;
  try {
    const raw = localStorage.getItem(KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    cache = Array.isArray(parsed) ? (parsed as FollowEntry[]) : [];
  } catch {
    cache = [];
  }
  return cache;
}

function persist(list: FollowEntry[]): void {
  cache = list;
  try {
    /* An empty array is written back as a removed key, same as the history:
       nothing is left to parse on the next cold start. */
    if (list.length === 0) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, JSON.stringify(list));
  } catch {
    /* storage disabled: the list lives for this session, which is enough */
  }
  window.dispatchEvent(new Event('yohaku:follows'));
}

/**
 * Keep the newest `MAX` rows.
 *
 * Rows with a pending reminder are evicted last: dropping one would silently
 * swallow the only reason the user would open the shelf.
 */
function trim(list: FollowEntry[]): FollowEntry[] {
  if (list.length <= MAX) return list;
  const sorted = [...list].sort((a, b) => {
    if ((a.added > 0) !== (b.added > 0)) return a.added > 0 ? -1 : 1;
    return b.seenAt - a.seenAt;
  });
  return sorted.slice(0, MAX);
}

export function readFollows(): FollowEntry[] {
  return load();
}

export function followCount(): number {
  return load().reduce((sum, entry) => sum + (entry.added > 0 ? entry.added : 0), 0);
}

/**
 * Record that a chapter of this series was opened.
 *
 * `name` and `chapter` are whatever the reader knows; a series first met
 * through a deep link has neither, and the next background check fills the
 * name in from the album.
 */
export function followAlbum(
  id: string,
  opts: { name?: string; chapter?: string; source?: string } = {},
): void {
  if (!id) return;
  const list = load();
  const now = Date.now();
  const origin = opts.source ?? DEFAULT_SOURCE;
  const index = list.findIndex(
    (entry) => entry.id === id && (entry.source ?? DEFAULT_SOURCE) === origin,
  );
  if (index >= 0) {
    const entry = list[index];
    /* Re-opening the same chapter a minute later is not news, and every write
       wakes the tab badge and the shelf. */
    if (now - entry.seenAt < 60_000 && entry.reading === (opts.chapter || entry.reading)) return;
    list[index] = {
      ...entry,
      name: entry.name || opts.name || '',
      reading: opts.chapter || entry.reading,
      seenAt: now,
    };
  } else {
    list.unshift({
      id,
      source: origin,
      name: opts.name ?? '',
      total: 0,
      lastChapter: '',
      added: 0,
      addedChapter: '',
      reading: opts.chapter ?? '',
      seenAt: now,
      checkedAt: 0,
    });
  }
  persist(trim(list));
}

/**
 * The reader has seen the chapter list (detail page) or caught up, so the
 * reminder is answered.
 *
 * Browsing an album does not create an entry — the detail page calls this on
 * mount, and a row for every album ever glanced at would be noise. `create` is
 * for the moment a chapter is actually opened from that list: the page already
 * knows the series name and chapter count, so recording them here saves the
 * first background check and lets the shelf show "共 17 章" immediately.
 */
export function markFollowSeen(
  id: string,
  snapshot: { total: number; lastChapter: string },
  name?: string,
  options: { create?: boolean; source?: string } = {},
): void {
  const list = load();
  const origin = options.source ?? DEFAULT_SOURCE;
  let index = list.findIndex(
    (entry) => entry.id === id && (entry.source ?? DEFAULT_SOURCE) === origin,
  );
  if (index < 0) {
    if (!options.create) return;
    list.unshift({
      id,
      source: origin,
      name: name ?? '',
      total: snapshot.total,
      lastChapter: snapshot.lastChapter,
      added: 0,
      addedChapter: '',
      reading: '',
      seenAt: Date.now(),
      checkedAt: Date.now(),
    });
    persist(trim(list));
    return;
  }
  const entry = list[index];
  list[index] = {
    ...entry,
    name: name || entry.name,
    total: snapshot.total,
    lastChapter: snapshot.lastChapter,
    added: 0,
    addedChapter: '',
    seenAt: Date.now(),
  };
  persist(list);
}

export function unfollow(id: string, source: string = DEFAULT_SOURCE): void {
  const list = load();
  const next = list.filter(
    (entry) => !(entry.id === id && (entry.source ?? DEFAULT_SOURCE) === source),
  );
  if (next.length !== list.length) persist(next);
}

async function runPool<T>(items: T[], size: number, worker: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const lanes = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++];
      await worker(item);
    }
  });
  await Promise.all(lanes);
}

/**
 * Ask the server whether every followed series grew.
 *
 * Returns the number of pending chapters after the pass (not the number found
 * by this pass), which is what the tab badge shows either way.
 *
 * `force` skips the six-hour throttle — the "check now" button in the shelf.
 */
export function syncFollows(force = false): Promise<number> {
  /* Two callers (the app shell and the shelf) fire four seconds after mount;
     without this they would run the same thirty requests twice. */
  if (inflight) return inflight;
  inflight = runSync(force).finally(() => {
    inflight = null;
  });
  return inflight;
}

let inflight: Promise<number> | null = null;

async function runSync(force: boolean): Promise<number> {
  const now = Date.now();
  const list = load();
  if (list.length === 0) return 0;

  /*
   * Freshness is per row, not one global timestamp.
   *
   * A global "last checked" had two failure modes worth avoiding: a pass where
   * every request died still counted as checked (so the shelf said "waiting for
   * the first check" for six hours), and a newly followed series could ride on
   * another row's timestamp. `checkedAt` only moves when an album actually
   * answered, so a failed row is simply due again next time.
   */
  const due = force ? list : list.filter((entry) => now - (entry.checkedAt || 0) >= SYNC_EVERY);
  if (due.length === 0) return followCount();

  /*
   * The shelf calls this the moment it mounts, which can be half a second after
   * a cold start — before `/setting` has answered. `/album` would then fail to
   * bootstrap and the whole pass would be wasted, with the in-flight lock
   * making the fourth-second attempt join the same doomed promise. Waiting for
   * the client to be ready is one line and removes that race entirely.
   */
  try {
    await api.client.ensureReady();
  } catch {
    /* Offline, or every line is dead: the album requests would fail the same
       way. Leave `checkedAt` alone so the next visit tries again. */
    return followCount();
  }

  /* One dead line is enough: the rest would queue behind the same timeout and
     turn a two-second check into a minute of failing requests. */
  let aborted = false;
  let dirty = false;
  const drop = new Set<string>();

  await runPool(due, PARALLEL, async (entry) => {
    if (aborted) return;
    const origin = entry.source ?? DEFAULT_SOURCE;
    try {
      /* Check against the source the row came from: a follow can now be a
         series in another library, and asking the default source about it
         would either 404 or, worse, find a same-numbered album. */
      const owner = getSource(origin) ?? activeSource();
      const album = await owner.album(entry.id);
      const snapshot = seriesSnapshot(album.series);
      if (!snapshot) {
        /* A one-shot volume, or the series was merged away: nothing to remind
           about, and keeping the row would cost a request every six hours. */
        drop.add(storageId(origin, entry.id));
        return;
      }
      const target = load().find(
        (row) => row.id === entry.id && (row.source ?? DEFAULT_SOURCE) === origin,
      );
      if (!target) return;
      const caughtUp = Boolean(target.reading) && target.reading === snapshot.lastChapter;
      const baseline = target.total === 0;
      const added = baseline || caughtUp ? 0 : chapterDelta(target.total, snapshot.total);
      if (baseline || caughtUp) target.total = snapshot.total;
      target.name = target.name || String(album.name ?? '');
      target.lastChapter = snapshot.lastChapter;
      target.added = added;
      target.addedChapter = added > 0 ? snapshot.lastChapter : '';
      target.checkedAt = now;
      dirty = true;
    } catch (error) {
      const kind = (error as { kind?: string })?.kind;
      if (kind === 'network' || kind === 'timeout') aborted = true;
      /* Any other failure is one album; the rest of the shelf is still worth
         checking, and the old count is still true. */
    }
  });

  if (drop.size > 0) {
    persist(load().filter((entry) => !drop.has(storageId(entry.source ?? DEFAULT_SOURCE, entry.id))));
  } else if (dirty) {
    persist(load());
  }
  return followCount();
}

/** Live follow list. Re-renders when the reader follows or a check lands. */
export function useFollows(): FollowEntry[] {
  const [list, setList] = useState<FollowEntry[]>(readFollows);
  useEffect(() => {
    /* A fresh array on every notification: `persist` mutates the cached rows in
       place, so `setList(readFollows())` would hand React the same reference it
       already has and the update would be skipped. */
    const refresh = () => setList([...readFollows()]);
    window.addEventListener('yohaku:follows', refresh);
    return () => window.removeEventListener('yohaku:follows', refresh);
  }, []);
  return list;
}

/** Sum of pending chapters, for the tab badge. */
export function useFollowBadge(): number {
  const list = useFollows();
  return list.reduce((sum, entry) => sum + (entry.added > 0 ? entry.added : 0), 0);
}

/**
 * Background check, once per app run and again when the network returns.
 *
 * Delayed on purpose: the first four seconds belong to the feed, and a check
 * that fought the hero image for the line would cost more than a badge is
 * worth. The shelf also calls `syncFollows()` on mount, where the throttle
 * makes it nearly free.
 */
export function useFollowSync(delayMs = 4000): void {
  useEffect(() => {
    const run = () => {
      void syncFollows().catch(() => {
        /* offline: the next online event retries */
      });
    };
    const timer = window.setTimeout(run, delayMs);
    window.addEventListener('yohaku:online', run);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('yohaku:online', run);
    };
  }, [delayMs]);
}
