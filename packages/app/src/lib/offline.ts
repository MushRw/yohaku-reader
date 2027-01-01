/**
 * Offline downloads.
 *
 * Why this is not just "let the HTTP cache do it": the WebView keeps ~20 MB of
 * media, evicts by LRU, and gives no way to ask what is in there. A downloaded
 * chapter has to survive that, be listed, be measurable and be deletable — so
 * the bytes are copied out into IndexedDB as Blobs and the reader prefers them.
 *
 * Getting the bytes at all is the awkward part. The page is served from
 * `http://localhost` and the CDN sends no `Access-Control-Allow-Origin`, so
 * `fetch` fails on every image (`Failed to fetch`, verified on device). The
 * Capacitor runtime ships a native HTTP bridge that is not subject to CORS, and
 * it returns the body as base64 — that is the only path to the raw bytes, so
 * it is what `fetchBytes` uses, with plain `fetch` kept as a fallback for a
 * future web build where CORS would be configured.
 */

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { ReadPayload } from '@yecomic/source';
import { getSource, type Source } from '@yecomic/source';
import { activeSource } from './active';
import { getPrefs } from './prefs';
import { pageSources } from './source';
import { noteImageFail, noteImageOk } from './imageMirrors';

/* ------------------------------------------------------------------ */
/* Storage                                                             */
/* ------------------------------------------------------------------ */

const DB_NAME = 'yohaku-offline';
/**
 * 2 namespaced every record by the source that produced it.
 *
 * A chapter id is only unique *within* one source: the built-in site and a
 * script source both number their chapters from 1, so one id is a different
 * book on each. Sharing a key range meant the second download of an id that
 * already existed silently overwrote the first chapter's record and then wrote
 * its pages on top of the other chapter's bytes — the list showed one book
 * while half of it was another book's pages. No error anywhere.
 */
const DB_VERSION = 2;
const STORE_PAGES = 'pages';
const STORE_CHAPTERS = 'chapters';

/**
 * Parallel page fetches.
 *
 * Measured against the real CDN, which speaks HTTP/1.1 only: one connection
 * carries one request at a time, so throughput scales with the number of
 * connections until the link saturates. Twelve pages of ~430 KB took 29 s at
 * 3 workers (179 KB/s), 16 s at 6 (337 KB/s) and 9 s at 9 (589 KB/s); 12 and
 * 16 workers were slower again (461 / 386 KB/s) as the connections started
 * competing for the same bandwidth. Eight sits at the knee of that curve.
 *
 * OkHttp pools five connections per host by default, which is why the slot
 * below matters as much as the number: the workers have to land on different
 * mirrors or they queue up behind the pool anyway.
 */
const PAGE_CONCURRENCY = 8;

/**
 * Page connections across *all* running chapters.
 *
 * `PAGE_CONCURRENCY` was measured for one chapter on its own, and the curve it
 * produced is not additive: twelve chapters' worth of requests on the same five
 * mirrors is the 16-worker case, which was slower than 8. So chapters share one
 * budget instead of each taking a full helping — two chapters get four workers
 * apiece, three get two. `workersFor` is the only place that arithmetic lives.
 */
const PAGE_BUDGET = PAGE_CONCURRENCY;

/**
 * Connections a read-through cache run may use.
 *
 * Half the budget on purpose. While a chapter is being cached the reader is
 * also pulling the pages on screen, and those two together must not exceed
 * what was measured as the optimum for five mirrors at once — going past it
 * makes both slower, which is the exact problem this feature exists to fix.
 */
const AUTO_WORKERS = Math.floor(PAGE_BUDGET / 2);

/**
 * Connections a read-through run may keep while the reader is waiting.
 *
 * Not zero. A single page on its own is not what makes a reader wait, and a
 * run that goes fully silent has to be restarted every time a page settles,
 * which turns a slow link into a series of starts that never gets anywhere.
 * One worker is the compromise: the cache still advances, and everything else
 * on the link belongs to the screen.
 */
const FOREGROUND_YIELD_WORKERS = 1;

/** Below this a running chapter is not worth keeping the slot for. */
const MIN_TASK_WORKERS = 2;

/** Below this a response is an error page, not a page image. */
const MIN_IMAGE_BYTES = 1024;

/**
 * How long to wait before re-fetching the pages that failed.
 *
 * A chapter that lost a connection for one page used to end as "1 页下载失败":
 * the user had to notice, tap the chapter again and let it re-check 300 pages
 * to fetch one. Nearly all of those are a blip on one mirror, so the pages that
 * failed get a second, serial attempt — after a pause, which also gives the
 * health score time to move that mirror down the list for this page index.
 */
const RETRY_PAUSE_MS = 900;

/** Above this many failed pages the link is down, not flaky, and a serial
 *  retry would hold the queue for minutes to learn what the first attempt
 *  already knew. */
const RETRY_MAX_PAGES = 20;
/** Hard stop for the retry pass. One page can burn three mirror timeouts. */
const RETRY_DEADLINE_MS = 30_000;

export interface OfflinePageRef {
  page: number;
  image: string;
}

export interface OfflineChapter {
  /** Source that produced this chapter. Part of the key, not a label. */
  source: string;
  id: string;
  name: string;
  total: number;
  /** Pages actually on disk — less than `total` for a partial download. */
  done: number;
  bytes: number;
  at: number;
  status: 'partial' | 'done';
  scrambleId?: string | number;
  /**
   * The album this chapter belongs to.
   *
   * A chapter id is all the reader needs, but the download list is a list of
   * *albums the user owns chapters of*: after three series of eighty chapters
   * a flat list cannot answer "which comic is this" or "delete all of these".
   * Records written before this existed have neither field and are grouped
   * under a single "unknown" heading — backfilling them would mean an API call
   * per chapter to redraw a list that is meant to work offline.
   */
  seriesId?: string;
  /** Captured at download time; the album name is not in the read payload. */
  seriesName?: string;
  /**
   * Written by the reader's read-through cache rather than by a user request.
   *
   * Stored exactly like a real download — a chapter is a chapter — but only
   * these are evicted when the newest copies push the oldest out, and the
   * download list groups them apart so a chapter the user never asked for
   * does not read as one they did.
   */
  auto?: boolean;
  /** Host-relative paths, in reading order — enough to rebuild the reader
      without asking the server. */
  pages: OfflinePageRef[];
}

interface StoredPage {
  /** Source that produced this page. First in the key, see `DB_VERSION`. */
  source: string;
  /** Chapter id. Named `albumId` since before chapters and albums were told
      apart; kept because the whole store and its key ranges spell it this way. */
  albumId: string;
  index: number;
  page: number;
  image: string;
  blob: Blob;
  size: number;
}

/**
 * The source a record belongs to, when the caller did not say.
 *
 * Every entry point that takes only a chapter id defaults to the source being
 * browsed: a chapter id is meaningless without one, and the pages that have an
 * id in hand are the pages showing that source.
 */
function sourceOf(source?: string): string {
  return source ?? activeSource().id;
}

/** Composite key for a chapter, for the in-memory queue. `\0` cannot occur in
    either half, so the join is unambiguous. */
function refKey(source: string, id: string): string {
  return `${source}\u0000${id}`;
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      /* The stores are recreated rather than migrated. A v1 record has no
         source field, and the record itself does not say which source wrote
         it — guessing "the built-in one" would be right for most installs and
         wrong for exactly the ones this change is about. The only v1 stores in
         existence predate the release, so the honest migration is to drop them
         and let the user download what they want again. */
      for (const name of [STORE_PAGES, STORE_CHAPTERS]) {
        if (db.objectStoreNames.contains(name)) db.deleteObjectStore(name);
      }
      /* Keyed by source, chapter *and* page index: an index is what the reader
         renders by, and it stays stable even if the server renumbers. */
      db.createObjectStore(STORE_PAGES, { keyPath: ['source', 'albumId', 'index'] });
      db.createObjectStore(STORE_CHAPTERS, { keyPath: ['source', 'id'] });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return dbPromise;
}

/**
 * How many pages of one chapter are on disk.
 *
 * `count` on the key range answers that from the index alone, without
 * deserialising a single record — and a record carries a Blob plus the whole
 * page list, so asking for the entries just to measure them is the expensive
 * way round. Reconciliation asks this for every chapter on every mount.
 */
async function storedCount(albumId: string, source: string): Promise<number> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_PAGES, 'readonly');
    const range = IDBKeyRange.bound([source, albumId, 0], [source, albumId, Number.MAX_SAFE_INTEGER]);
    const request = tx.objectStore(STORE_PAGES).count(range);
    request.onsuccess = () => resolve(Number(request.result) || 0);
    request.onerror = () => reject(request.error);
  });
}

/**
 * Which page indexes are on disk, without reading a single Blob.
 *
 * `storedStats` deserialises whole records — fine once per run, too expensive
 * for the question the reader asks on every scroll stop ("are the next four
 * pages already here?"). Keys are enough for that, and `getAllKeys` never
 * touches the payload.
 */
async function storedIndexes(albumId: string, source: string): Promise<Set<number>> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_PAGES, 'readonly');
    const range = IDBKeyRange.bound([source, albumId, 0], [source, albumId, Number.MAX_SAFE_INTEGER]);
    const request = tx.objectStore(STORE_PAGES).getAllKeys(range);
    request.onsuccess = () => {
      const keys = (request.result as IDBValidKey[] | undefined) ?? [];
      /* Keys are [source, albumId, index]; the index is the third element. */
      resolve(new Set(keys.map((key) => Number((key as [string, string, number])[2]))));
    };
    request.onerror = () => reject(request.error);
  });
}

/** Every page index already stored for one chapter, and how many bytes they
    take. The byte count matters on a resumed download: without it the chapter
    would report only the bytes fetched this run and look smaller than it is. */
async function storedStats(
  albumId: string,
  source: string,
): Promise<{ indexes: Set<number>; bytes: number }> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_PAGES, 'readonly');
    const range = IDBKeyRange.bound([source, albumId, 0], [source, albumId, Number.MAX_SAFE_INTEGER]);
    const request = tx.objectStore(STORE_PAGES).getAll(range);
    request.onsuccess = () => {
      const records = (request.result as StoredPage[] | undefined) ?? [];
      resolve({
        indexes: new Set(records.map((record) => Number(record.index))),
        bytes: records.reduce((sum, record) => sum + (record.size || 0), 0),
      });
    };
    request.onerror = () => reject(request.error);
  });
}

async function putPage(record: StoredPage): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_PAGES, 'readwrite');
    tx.objectStore(STORE_PAGES).put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

async function putChapter(chapter: OfflineChapter): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_CHAPTERS, 'readwrite');
    tx.objectStore(STORE_CHAPTERS).put(chapter);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/** One page's bytes, or null when that page was never downloaded. */
export async function readPage(albumId: string, index: number, source?: string): Promise<Blob | null> {
  try {
    const db = await openDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_PAGES, 'readonly');
      const request = tx.objectStore(STORE_PAGES).get([sourceOf(source), albumId, index]);
      request.onsuccess = () => resolve((request.result as StoredPage | undefined)?.blob ?? null);
      request.onerror = () => reject(request.error);
    });
  } catch {
    return null;
  }
}

export async function readChapter(id: string, source?: string): Promise<OfflineChapter | null> {
  try {
    const db = await openDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_CHAPTERS, 'readonly');
      const request = tx.objectStore(STORE_CHAPTERS).get([sourceOf(source), id]);
      request.onsuccess = () => resolve((request.result as OfflineChapter | undefined) ?? null);
      request.onerror = () => reject(request.error);
    });
  } catch {
    return null;
  }
}

/**
 * Rebuild a chapter payload from disk, so the reader opens with no network.
 *
 * A record carries the whole page list even when only some of the pages are
 * stored, which is why the reader asks for both: `requireComplete` is the
 * safe form ("is this chapter fully here, so it can be read with the network
 * switched off?"), and `false` returns what there is. The reader takes the
 * partial record as its payload and lets `useOfflinePageUrl` hand each missing
 * page back to the network — without that, a 20-of-44 chapter refetched all
 * 44 pages, including the 20 on disk.
 */
export async function readLocalPayload(
  id: string,
  requireComplete = true,
  source?: string,
): Promise<ReadPayload | null> {
  const record = await readChapter(id, source);
  if (!record || record.pages.length === 0) return null;
  if (requireComplete && record.status !== 'done') return null;
  return {
    id,
    name: record.name,
    scramble_id: record.scrambleId,
    total_page: record.total,
    images: record.pages.map((ref) => ({ page: ref.page, image: ref.image })),
  };
}

export async function listChapters(): Promise<OfflineChapter[]> {
  try {
    const db = await openDb();
    const all = await new Promise<OfflineChapter[]>((resolve, reject) => {
      const tx = db.transaction(STORE_CHAPTERS, 'readonly');
      const request = tx.objectStore(STORE_CHAPTERS).getAll();
      request.onsuccess = () => resolve((request.result as OfflineChapter[]) ?? []);
      request.onerror = () => reject(request.error);
    });
    return all.sort((a, b) => b.at - a.at);
  } catch {
    return [];
  }
}

/**
 * Bring the chapter records back in line with what is actually on disk.
 *
 * A record is written before the first byte arrives, so its counters start
 * at zero — but a download that was killed later on leaves the record behind
 * with stale numbers while the pages it did fetch are still stored. The list
 * would then claim "0 pages, 0 MB" for a chapter that is half there.
 *
 * Two things are fixed here:
 * - a record whose pages are all gone is deleted; it can never be read, so
 *   it is just clutter;
 * - a record whose counters drifted is rewritten with the real numbers.
 */
async function reconcileChapters(): Promise<void> {
  const all = await listChapters();
  for (const chapter of all) {
    const task = tasks.get(refKey(chapter.source, chapter.id));
    const live = Boolean(task && (task.status === 'running' || task.status === 'queued'));
    if (live) continue;

    /*
     * Cheap path first. A record whose page count already matches disk needs
     * no byte recount: the only thing that drifts without changing the count
     * is a replaced page, which no code path here does. This is what keeps a
     * library of thirty chapters from deserialising six thousand records every
     * time the shelf (or a detail page) mounts.
     */
    const count = await storedCount(chapter.id, chapter.source);
    if (count === 0) {
      await deletePages(chapter.id, chapter.source);
      await deleteChapterRecord(chapter.id, chapter.source);
      continue;
    }
    if (count === chapter.done && chapter.bytes > 0) continue;

    const stored = await storedStats(chapter.id, chapter.source);
    const done = stored.indexes.size;
    if (chapter.done === done && chapter.bytes === stored.bytes) continue;

    await putChapter({
      ...chapter,
      done,
      bytes: stored.bytes,
      /* Still incomplete if fewer pages are stored than the chapter has. */
      status: done >= chapter.total ? 'done' : 'partial',
    });
  }

  /* The ceiling may have been lowered while this device was asleep; a store
     that is already over it is trimmed the first time the shelf asks. */
  await evictAuto(true);
}

async function deletePages(albumId: string, source: string): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_PAGES, 'readwrite');
    const range = IDBKeyRange.bound([source, albumId, 0], [source, albumId, Number.MAX_SAFE_INTEGER]);
    tx.objectStore(STORE_PAGES).delete(range);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

async function deleteChapterRecord(id: string, source: string): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_CHAPTERS, 'readwrite');
    tx.objectStore(STORE_CHAPTERS).delete([source, id]);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/** Drop a chapter and its pages; no-op while it is still downloading. */
export async function removeChapter(id: string, source?: string): Promise<void> {
  const key = refKey(sourceOf(source), id);
  const task = tasks.get(key);
  if (task) {
    /* The worker checks whether its task is still registered before writing;
       dropping it first is what stops a half-deleted chapter from reappearing
       the moment the in-flight page lands. */
    task.cancelled = true;
    tasks.delete(key);
    const at = queue.indexOf(key);
    if (at >= 0) queue.splice(at, 1);
    publish();
  }
  const owner = sourceOf(source);
  await deletePages(id, owner);
  await deleteChapterRecord(id, owner);
  chaptersChanged();
}

/**
 * Drop a whole album's chapters in one pass.
 *
 * Deleting an eighty-chapter album one row at a time is eighty transactions per
 * store plus eighty repaints of the shelf. This takes the same cancel-then-
 * delete order as `removeChapter` (so an in-flight page cannot land after the
 * delete and resurrect a record) but does all the erasing in a single
 * transaction.
 *
 * Takes records rather than ids because a bare id does not say whose chapter
 * it is, and the caller always has the record in hand.
 */
export async function removeChapters(
  chapters: Array<Pick<OfflineChapter, 'id' | 'source'>>,
): Promise<void> {
  if (chapters.length === 0) return;
  for (const chapter of chapters) {
    const key = refKey(chapter.source, chapter.id);
    const task = tasks.get(key);
    if (!task) continue;
    task.cancelled = true;
    tasks.delete(key);
    const at = queue.indexOf(key);
    if (at >= 0) queue.splice(at, 1);
  }
  publish();
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([STORE_PAGES, STORE_CHAPTERS], 'readwrite');
    const pages = tx.objectStore(STORE_PAGES);
    const records = tx.objectStore(STORE_CHAPTERS);
    for (const chapter of chapters) {
      pages.delete(
        IDBKeyRange.bound(
          [chapter.source, chapter.id, 0],
          [chapter.source, chapter.id, Number.MAX_SAFE_INTEGER],
        ),
      );
      records.delete([chapter.source, chapter.id]);
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
  chaptersChanged();
}

export async function clearOffline(): Promise<void> {
  for (const task of [...tasks.values()]) cancelDownload(task.albumId, task.source);
  tasks.clear();
  publish();
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([STORE_PAGES, STORE_CHAPTERS], 'readwrite');
    tx.objectStore(STORE_PAGES).clear();
    tx.objectStore(STORE_CHAPTERS).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
  chaptersChanged();
}

/**
 * What is on disk, split the way the settings screen says it.
 *
 * Downloads and read-through copies are counted apart: the first is a library
 * the user built, the second is scratch space with a ceiling, and adding them
 * into one "12 章" made the cache look like a collection.
 */
export async function offlineSummary(): Promise<{
  chapters: number;
  bytes: number;
  cacheChapters: number;
  cacheBytes: number;
}> {
  const all = await listChapters();
  const manual = all.filter((item) => !item.auto);
  const auto = all.filter((item) => item.auto);
  return {
    chapters: manual.length,
    bytes: manual.reduce((sum, item) => sum + (item.bytes || 0), 0),
    cacheChapters: auto.length,
    cacheBytes: auto.reduce((sum, item) => sum + (item.bytes || 0), 0),
  };
}

/* ------------------------------------------------------------------ */
/* Bytes on the wire                                                   */
/* ------------------------------------------------------------------ */

interface NativeHttp {
  get(options: {
    url: string;
    responseType?: string;
    headers?: Record<string, string>;
    connectTimeout?: number;
    readTimeout?: number;
  }): Promise<{ status?: number; data?: unknown }>;
}

function nativeHttp(): NativeHttp | null {
  const bridge = (window as unknown as { Capacitor?: { Plugins?: Record<string, unknown> } }).Capacitor;
  const plugin = bridge?.Plugins?.['CapacitorHttp'] as NativeHttp | undefined;
  return plugin && typeof plugin.get === 'function' ? plugin : null;
}

function base64ToBlob(data: string): Blob | null {
  let payload = data;
  const comma = payload.indexOf(',');
  if (payload.startsWith('data:') && comma > 0) payload = payload.slice(comma + 1);
  try {
    const binary = atob(payload);
    if (binary.length < MIN_IMAGE_BYTES) return null;
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: 'image/jpeg' });
  } catch {
    return null;
  }
}

async function fetchBytes(url: string): Promise<Blob | null> {
  const bridge = nativeHttp();
  if (bridge) {
    const response = await bridge.get({
      url,
      responseType: 'blob',
      /* A stalled CDN edge otherwise hangs the whole chapter. */
      connectTimeout: 20_000,
      readTimeout: 30_000,
    });
    if (Number(response?.status) !== 200 || typeof response.data !== 'string') return null;
    return base64ToBlob(response.data);
  }

  /* Web fallback: only reaches here when CORS is actually configured. */
  const response = await fetch(url);
  if (!response.ok) return null;
  const blob = await response.blob();
  return blob.size >= MIN_IMAGE_BYTES ? blob : null;
}

/**
 * Download one page, walking its mirror candidates.
 *
 * `pageSources` turns the page's one address into the source's image mirrors
 * in health order: the same list the reader walks. A download that only tried
 * the first host turned one hung mirror into a chapter with a missing page,
 * retried as a whole. `blob:`/`data:` addresses come back single and need no
 * network at all.
 */
async function fetchPage(path: string, slot: number, sourceId: string): Promise<Blob | null> {
  for (const url of pageSources(path, slot, sourceId)) {
    try {
      const blob = await fetchBytes(url);
      if (blob) {
        noteImageOk(url);
        return blob;
      }
      noteImageFail(url);
    } catch {
      noteImageFail(url);
    }
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Queue                                                               */
/* ------------------------------------------------------------------ */

export type TaskStatus = 'queued' | 'running' | 'paused' | 'done' | 'error' | 'cancelled';

export interface DownloadTask {
  albumId: string;
  /**
   * Which source the chapter belongs to. Resolved when the task is queued.
   *
   * Downloading while browsing one source and having the queue fetch from
   * whichever source is active later is the kind of bug that only shows up
   * when there are two: the same numeric id exists in both, and the second one
   * answers with a different book. The id alone is also not enough to *find*
   * the task — the queue keys on `source` and `albumId` together, for the same
   * reason the record store does.
   */
  source: string;
  name: string;
  total: number;
  done: number;
  bytes: number;
  status: TaskStatus;
  error?: string;
  /**
   * 1-based place in the waiting queue; 0 when the task is not waiting.
   *
   * "下载全部" on a series can leave the chapter the user actually wants at
   * position 250. The list says so, and resuming a chapter puts it at 1.
   */
  position: number;
  /** Started by opening a chapter, not by tapping download. */
  auto: boolean;
}

interface InternalTask extends DownloadTask {
  /** `refKey(source, albumId)`. The map, the queue and `live` are all keyed by
      this rather than by the chapter id, which repeats across sources. */
  key: string;
  cancelled: boolean;
  /**
   * Album name for the download list's group heading.
   *
   * Carried on the task because the read payload has the album *id* but not
   * its title, and the page that queued the download is the only place that
   * knows it.
   */
  seriesName?: string;
  /**
   * The page list, when whoever queued this already had it.
   *
   * The reader has just fetched the payload to draw the chapter; asking for it
   * again would be a second round-trip for a document that is already in
   * memory — and on a cold start that round-trip is one of the ones the user
   * actually waits through. Consumed on first use and dropped, so a task that
   * sits in the queue holding a chapter's metadata does not hold the whole
   * read payload for minutes.
   */
  payload?: ReadPayload;
  /**
   * The page window a read-through run is responsible for.
   *
   * Absent means the whole chapter — that is what a download is. A reader's
   * background copy only ever owns the few pages after the page on screen, so
   * it carries `{ from, to }` instead of the implicit 0..total.
   */
  range?: { from: number; to: number };
}

const tasks = new Map<string, InternalTask>();
const queue: string[] = [];
const listeners = new Set<() => void>();
const chapterListeners = new Set<() => void>();
let snapshot: DownloadTask[] = [];
let draining = false;

/** Chapters downloading right now, by ref key. */
const live = new Set<string>();

/**
 * The chapter open in the reader, if any.
 *
 * Eviction never takes it: the pages being read are exactly the ones whose
 * removal would be felt (the next page has to go back to the network, and the
 * reading position may need them again a second later). It is one id, not a
 * set — a reader has one chapter on screen.
 */
let readingChapter: string | null = null;

/** Told which chapter the reader has open, by id and source. */
export function noteReadingChapter(id: string | null, source?: string): void {
  readingChapter = id ? refKey(sourceOf(source), id) : null;
}

/**
 * Told when `live` changes, so a chapter that lost its neighbour can stop
 * sharing the connection budget. See the page pump in `runTask`.
 */
const liveWatchers = new Set<() => void>();

/**
 * Pages on screen whose bytes have not arrived yet.
 *
 * Only the reader knows this; the download queue sees its own workers and
 * nothing else. A read-through run is a background courtesy — it exists so the
 * *next* open is fast — so when somebody is actually staring at a blank page,
 * it is the run that has to give up the link.
 */
let foregroundWait = 0;

/** Pump loops that re-read the connection allowance when it changes. */
const paceWatchers = new Set<() => void>();

/**
 * Count a page the reader is waiting on, or release one (`delta` of -1).
 *
 * Called from the reader as pages enter and leave the "on screen, no bytes
 * yet" state. Wakes every running pump so a cache that is already mid-flight
 * drops to one connection instead of waiting for the current pages to finish.
 */
export function noteForegroundWait(delta: number): void {
  const next = Math.max(0, foregroundWait + delta);
  if (next === foregroundWait) return;
  foregroundWait = next;
  for (const watcher of paceWatchers) watcher();
}

/**
 * Page connections for one chapter, given how many are downloading.
 *
 * Read repeatedly while a chapter runs rather than once when it starts: the
 * neighbour finishing is exactly the moment this chapter could go faster.
 */
function workersFor(runningChapters: number): number {
  const share = Math.floor(PAGE_BUDGET / Math.max(1, runningChapters));
  return Math.max(MIN_TASK_WORKERS, Math.min(PAGE_CONCURRENCY, share));
}

/** Resolves the drain loop when it is waiting for a slot. */
let wakeDrain: (() => void) | null = null;

function wake(): void {
  const resolve = wakeDrain;
  wakeDrain = null;
  resolve?.();
}

/**
 * Re-read the queue without waiting for whatever is running to finish.
 *
 * `drain` only looks for work when one of its jobs settles, and a 300-page
 * chapter can hold it for minutes. Anything that adds to the queue, or changes
 * how many chapters may run at once, calls this.
 */
export function kickDownloads(): void {
  if (draining) wake();
  else void drain();
}

/**
 * Apply a change to the parallel limit now rather than at the next settlement.
 *
 * Raising it pulls queued chapters in straight away. Lowering it stops the
 * chapters that started last — the ones the user is least likely to be
 * watching — and leaves their pages on disk, so raising it again resumes
 * instead of restarting. Without this the setting reads as a no-op on a queue
 * that is already moving.
 */
export function applyParallelLimit(): void {
  const cap = getPrefs().downloadParallel;
  const active = [...live];
  if (active.length > cap) {
    for (const key of active.slice(cap)) {
      const task = tasks.get(key);
      if (task) cancelDownload(task.albumId, task.source);
    }
    return;
  }
  if (queue.length > 0) kickDownloads();
}

function publish(): void {
  /* The queue is read once into a map instead of `indexOf` per task: "download
     the whole series" queues three hundred chapters and publish runs every
     four pages, so the quadratic version was real work on the main thread. */
  const place = new Map<string, number>();
  queue.forEach((key, index) => place.set(key, index + 1));
  snapshot = [...tasks.values()].map((task) => ({
    albumId: task.albumId,
    source: task.source,
    name: task.name,
    total: task.total,
    done: task.done,
    bytes: task.bytes,
    status: task.status,
    error: task.error,
    position: place.get(task.key) ?? 0,
    auto: task.auto === true,
  }));
  for (const listener of listeners) listener();
}

/** Told the list-screens to re-read IndexedDB (chapter finished or removed). */
function chaptersChanged(): void {
  for (const listener of chapterListeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot(): DownloadTask[] {
  return snapshot;
}

export function useDownloadTasks(): DownloadTask[] {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function subscribeChapters(listener: () => void): () => void {
  chapterListeners.add(listener);
  return () => chapterListeners.delete(listener);
}

export function cancelDownload(albumId: string, source?: string): void {
  const key = refKey(sourceOf(source), albumId);
  const task = tasks.get(key);
  if (!task) return;
  task.cancelled = true;
  if (task.status === 'queued') {
    task.status = 'cancelled';
    const at = queue.indexOf(key);
    if (at >= 0) queue.splice(at, 1);
  } else if (task.status === 'running') {
    /* A page already in flight cannot be aborted — the transport has no signal
       to hand it — so the worker stops at the next page boundary. Saying so
       now rather than two seconds later matters: a button that keeps reading
       "暂停" after being pressed looks like the tap was missed. */
    task.status = 'paused';
  }
  publish();
}

/**
 * Stop everything that is running or waiting.
 *
 * Queuing a series is a single tap that can schedule three hundred chapters —
 * which is hours of downloading, over mobile data, that used to be stoppable
 * only one chapter at a time. Pages already fetched stay on disk.
 */
export function pauseAll(): number {
  let stopped = 0;
  for (const task of [...tasks.values()]) {
    if (task.status === 'running' || task.status === 'queued') {
      cancelDownload(task.albumId, task.source);
      stopped += 1;
    }
  }
  return stopped;
}

/**
 * Start over: drop what is on disk and fetch the chapter again.
 *
 * Resuming is the default for a half-finished download, but a chapter that
 * already completed has nothing left to resume — the pages would be skipped
 * and the file would silently stay as it was. Redownloading means the old
 * copy has to go first.
 */
export async function restartDownload(albumId: string, name = '', source?: string): Promise<void> {
  await removeChapter(albumId, source);
  downloadChapter(albumId, name, { source });
}

export function downloadChapter(
  albumId: string,
  name = '',
  options: {
    front?: boolean;
    seriesName?: string;
    auto?: boolean;
    /** Already fetched by the caller; skips the payload round-trip. */
    payload?: ReadPayload;
    /** Which source the chapter belongs to; absent means the default one. */
    source?: string;
    /** Internal: the window a read-through run should fetch. */
    range?: { from: number; to: number };
  } = {},
): void {
  const source = sourceOf(options.source);
  const key = refKey(source, albumId);
  /* The user asking for this chapter takes it out of the read-through pool:
     a chapter they downloaded on purpose must not be evicted to make room for
     one the reader cached by accident. */
  if (options.auto !== true) void claimChapter(albumId, source);
  let existing = tasks.get(key);
  if (existing && options.auto !== true && existing.auto) {
    if (existing.range) {
      /* A window run owns a few pages in the middle of the chapter. Flipping
         its flag would leave everything before the window unfetched and call
         the result done, so it is stopped and a whole-chapter run starts in
         its place — `have` skips whatever the window already wrote. */
      existing.cancelled = true;
      tasks.delete(key);
      const at = queue.indexOf(key);
      if (at >= 0) queue.splice(at, 1);
      existing = undefined;
    } else {
      existing.auto = false;
      publish();
    }
  }
  if (existing) {
    if (existing.status === 'running' || existing.status === 'done') return;
    if (existing.status === 'queued') {
      /* Already waiting. `front` still means something: the chapter rows on a
         detail page call this on every tap, and with three hundred chapters
         queued "I want *this* one" has to be able to win without first
         cancelling and re-queuing. */
      if (!options.front) return;
      const at = queue.indexOf(key);
      if (at > 0) {
        queue.splice(at, 1);
        queue.unshift(key);
        publish();
      }
      return;
    }
  }
  tasks.set(key, {
    key,
    albumId,
    source,
    name,
    total: 0,
    done: 0,
    bytes: 0,
    status: 'queued',
    cancelled: false,
    position: 0,
    seriesName: options.seriesName,
    auto: options.auto === true,
    payload: options.payload,
    range: options.range,
  });
  /* `front` is for the user explicitly asking for *this* chapter now: a
     series download queues every chapter, and the one being resumed is the one
     they want to read next. Everything else still joins at the back. */
  if (options.front) queue.unshift(key);
  else queue.push(key);
  publish();
  void drain();
}

/** Queue every chapter of a series that is not on disk yet. */
export async function downloadSeries(
  series: Array<{ id: string | number; name?: string }>,
  seriesName?: string,
  source?: string,
): Promise<number> {
  const owner = sourceOf(source);
  /* Only a chapter the user actually owns is skipped. A read-through copy with
     every page on disk is still not "downloaded" — "download all" should adopt
     it (and clear the flag) rather than leave it evictable. */
  const stored = new Set(
    (await listChapters())
      .filter((c) => c.source === owner && c.status === 'done' && !c.auto)
      .map((c) => c.id),
  );
  let queued = 0;
  for (const item of series) {
    const id = String(item.id);
    if (stored.has(id)) continue;
    const task = tasks.get(refKey(owner, id));
    if (task && (task.status === 'running' || task.status === 'queued')) continue;
    downloadChapter(id, item.name ?? '', { seriesName, source: owner });
    queued += 1;
  }
  return queued;
}

/** Jobs the drain loop has started and not yet seen settle. */
const running = new Set<Promise<void>>();

/**
 * The user asked for this chapter, so it stops being an evictable copy.
 *
 * Only the on-disk record needs changing: a task in flight is handled by
 * `downloadChapter` flipping its own flag.
 */
async function claimChapter(id: string, source: string): Promise<void> {
  const record = await readChapter(id, source);
  if (!record?.auto) return;
  await putChapter({ ...record, auto: undefined });
}

/**
 * Keep the pages just ahead of the reader on disk.
 *
 * This used to copy the *whole* chapter in the background the moment it opened,
 * which is a lot of traffic for a book being skimmed: the 44-page chapter was
 * fetched whether the reader stopped at page 3 or finished it, and the copy was
 * a chapter-sized object that had to be counted in chapters because that was
 * the only unit there was.
 *
 * Now the unit is the page, matching `prefs.readAhead`: the reader reports the
 * page on screen and the window `[current + 1, current + readAhead]` is fetched
 * — the same runway the preload window already covers, so what lands on disk is
 * what the reader is about to look at rather than a chapter they may never
 * finish. The window slides as they scroll; the queue's own `have` check means
 * a page is only ever written once.
 *
 * Nothing here touches a chapter the user downloaded themselves.
 */
export interface PrefetchWindowOptions {
  name?: string;
  seriesName?: string;
  /** The page list, when the reader already fetched it (it always has). */
  payload?: ReadPayload;
  /** Which source the chapter belongs to; absent means the default one. */
  source?: string;
  /** First page of the window: the page after the one on screen. */
  from: number;
  /** How many pages it covers, i.e. `prefs.readAhead`. */
  count: number;
}

export function prefetchWindow(albumId: string, options: PrefetchWindowOptions): void {
  if (!albumId) return;
  /* A browser has no native HTTP bridge, and the image CDNs send no CORS
     headers, so `fetchBytes` cannot read pages there. Running the background
     copy anyway would fail every page and report healthy mirrors as broken;
     the online reader's `<img>` tags do not need CORS, so it still reads. */
  if (!nativeHttp()) return;
  const source = sourceOf(options.source);
  const key = refKey(source, albumId);
  const from = Math.max(0, Math.floor(options.from));
  let to = from + Math.max(1, Math.floor(options.count)) - 1;
  /* The last page has nothing after it. Without this the reader sitting on the
     final page queues a window that is entirely past the end, which writes a
     zero-page record and shows up as an empty cache row. */
  const pages = options.payload?.images?.length ?? 0;
  if (pages > 0) to = Math.min(to, pages - 1);
  if (to < from) return;

  const existing = tasks.get(key);
  if (existing) {
    /* The user's own download owns this chapter; a courtesy copy must not
       compete with it, let alone get it cancelled. */
    if (!existing.auto) return;
    if (existing.status === 'running' || existing.status === 'queued') {
      /* A whole-chapter run already covers this window. */
      if (!existing.range) return;
      /* The reader moved on. Extending keeps the run it already paid for
         instead of cancelling and re-queuing on every scroll stop — but only
         when the new window touches the old one: a jump (the page sheet, the
         scrubber) lands somewhere the cursor will never reach. */
      const adjacent = from <= existing.range.to + 1 && from >= existing.range.from;
      if (adjacent) {
        existing.range.to = Math.max(existing.range.to, to);
        if (existing.status === 'queued') existing.range.from = Math.min(existing.range.from, from);
        return;
      }
      existing.cancelled = true;
      tasks.delete(key);
      const at = queue.indexOf(key);
      if (at >= 0) queue.splice(at, 1);
      publish();
    } else {
      /* Finished, failed or paused: this window is the next one, not a resume. */
      tasks.delete(key);
    }
  }

  void (async () => {
    const record = await readChapter(albumId, source);
    if (tasks.has(key)) return;
    /* Half-fetched or paused by the user: they decide what happens next. */
    if (record && !record.auto) return;
    if (record?.status === 'done') {
      /* Already whole. Touch the timestamp so eviction sees the copy being
         *read* rather than the one fetched longest ago. */
      await putChapter({ ...record, at: Date.now() });
      return;
    }

    /* Everything in the window is already on disk — the reader is scrolling
       back through pages they have seen. No task, no record write. */
    const have = await storedIndexes(albumId, source);
    let missing = 0;
    for (let index = from; index <= to; index += 1) if (!have.has(index)) missing += 1;
    if (missing === 0) {
      if (record) await putChapter({ ...record, at: Date.now() });
      return;
    }

    downloadChapter(albumId, options.name ?? '', {
      auto: true,
      seriesName: options.seriesName,
      payload: options.payload,
      source: options.source,
      range: { from, to },
    });
  })();
}

/**
 * Throw away every read-through copy, leaving user downloads alone.
 *
 * The reader creates these without asking, so there has to be one obvious way
 * to undo the whole category — otherwise the only alternative is deleting
 * twelve rows one at a time from a list the user never curated.
 */
export async function clearAutoChapters(): Promise<number> {
  const auto = (await listChapters()).filter((chapter) => chapter.auto);
  if (auto.length === 0) return 0;
  await removeChapters(auto.map((chapter) => ({ id: chapter.id, source: chapter.source })));
  return auto.length;
}

/**
 * Turn a read-through copy into a download the user owns.
 *
 * The reader caches a few pages ahead so the next screen is fast; that is not
 * the same promise as "this chapter is on the device". Promoting finishes the
 * chapter — the cached pages are kept, the rest is queued at the front of the
 * line — and clears the flag, so the copy stops being an eviction candidate.
 */
export async function promoteChapter(id: string, source?: string): Promise<boolean> {
  const record = await readChapter(id, source);
  if (!record) return false;
  if (record.auto) {
    await putChapter({ ...record, auto: undefined });
    chaptersChanged();
  }
  /* Everything is already here: clearing the flag is the whole promotion, and
     re-downloading 44 pages to arrive at the same bytes would be silly. */
  if (record.status === 'done') return true;
  downloadChapter(id, record.name, { front: true, seriesName: record.seriesName, source });
  return true;
}

/**
 * Keep the read-through copies under the user's byte ceiling.
 *
 * A count of chapters made sense when a cached chapter was a whole chapter; now
 * that a copy can be four pages, the only number that describes what is being
 * spent is bytes. `prefs.cacheLimitMB` is the ceiling, the oldest copies go
 * first, and a run that is still writing is never a candidate — its timestamp
 * is the one it started with, so a long run looks like the oldest copy on disk
 * exactly while it is being written.
 *
 * Only automatic copies are considered. Anything the user asked for stays until
 * they say otherwise, whatever the ceiling says.
 */
let evictedAt = 0;

async function evictAuto(force = false): Promise<void> {
  const limitMb = getPrefs().cacheLimitMB;
  if (!(limitMb > 0)) return;
  /* Every window run ends here, and a window run is four pages. The listing
     deserialises chapter records, so it is throttled on the automatic path;
     a setting change or a shelf mount passes `force`. */
  if (!force && Date.now() - evictedAt < 10_000) return;
  evictedAt = Date.now();
  const limit = limitMb * 1024 * 1024;

  const auto = (await listChapters()).filter(
    (chapter) =>
      chapter.auto &&
      !live.has(refKey(chapter.source, chapter.id)) &&
      refKey(chapter.source, chapter.id) !== readingChapter,
  );
  let total = auto.reduce((sum, chapter) => sum + (chapter.bytes || 0), 0);
  if (total <= limit) return;

  auto.sort((a, b) => a.at - b.at);
  const drop: Array<Pick<OfflineChapter, 'id' | 'source'>> = [];
  for (const chapter of auto) {
    if (total <= limit) break;
    drop.push({ id: chapter.id, source: chapter.source });
    total -= chapter.bytes || 0;
  }
  if (drop.length > 0) await removeChapters(drop);
}

/** Re-apply the ceiling after the setting changes. */
export async function applyCacheLimit(): Promise<void> {
  await evictAuto(true);
}


/**
 * Start chapters until the parallel limit is reached, then wait for a slot.
 *
 * This used to `await runTask()` inside a `while`, which made the queue strictly
 * serial: "download the whole series" on a 300-chapter album meant chapter 2
 * waited for 299 others, and a chapter the user explicitly asked for only moved
 * up the line, it did not start. Now up to `downloadParallel` chapters run at
 * once and the next one starts the moment any of them finishes.
 */
async function drain(): Promise<void> {
  if (draining) {
    wake();
    return;
  }
  draining = true;
  try {
    for (;;) {
      const cap = getPrefs().downloadParallel;
      while (running.size < cap && queue.length > 0) {
        const key = queue.shift() as string;
        const task = tasks.get(key);
        if (!task || task.cancelled) continue;
        /* `job` deletes itself on settle; the closure has to reference the
           variable rather than re-derive it, hence the explicit annotation. */
        const job: Promise<void> = runTask(task)
          .catch((error) => {
            task.status = 'error';
            task.error = String((error as Error)?.message ?? error);
            publish();
          })
          .finally(() => {
            running.delete(job);
          });
        running.add(job);
      }
      /* Slot filled or nothing left to start: wait for either a job to settle
         or `kickDownloads` to say the queue grew. */
      if (running.size === 0) break;
      await new Promise<void>((resolve) => {
        const done = (): void => {
          if (wakeDrain === done) wakeDrain = null;
          resolve();
        };
        wakeDrain = done;
        void Promise.race(running).then(done);
      });
    }
  } finally {
    draining = false;
    wakeDrain = null;
  }
}

async function runTask(task: InternalTask): Promise<void> {
  task.status = 'running';
  live.add(task.key);
  publish();

  try {
    await downloadPages(task);
  } finally {
    live.delete(task.key);
    /* A chapter left on its own is entitled to the whole budget. */
    for (const watcher of liveWatchers) watcher();
  }
}

/**
 * The source a queued chapter belongs to.
 *
 * Tasks carry the source they were queued from, because "which source is the
 * app on *now*" is a different question and the answer may have changed while
 * the chapter sat in the queue. Records that predate the field, and the resume
 * button on the download list (which only knows a chapter id), fall back to the
 * active source — the behaviour everything had before there was a second one.
 */
function ownerSource(id: string | undefined): Source {
  return (id ? getSource(id) : undefined) ?? activeSource();
}

async function downloadPages(task: InternalTask): Promise<void> {
  /*
   * The reader already has this document — it fetched it to draw the chapter,
   * and that fetch is the one the user waits through on a cold open. Asking
   * again costs one more round-trip and one more decryption to learn a page
   * list that is sitting in memory a component away.
   *
   * Cleared on the way out: the task outlives this function in the map, and
   * nothing may keep a chapter's metadata (or the reader's reference to it)
   * alive for as long as a download runs.
   */
  const given = task.payload;
  task.payload = undefined;
  const payload = given ?? (await ownerSource(task.source).pages(task.albumId)).payload;
  const pages: OfflinePageRef[] = (payload.images ?? []).map((image) => ({
    page: Number(image.page),
    image: String(image.image),
  }));
  if (pages.length === 0) throw new Error('本章没有可下载的页面');

  task.total = pages.length;
  task.name = task.name || payload.name || task.albumId;

  /* Written before the first byte so an interrupted download still shows up
     in the list and can be resumed instead of starting over invisibly. */
  const have = await storedStats(task.albumId, task.source);
  task.done = have.indexes.size;
  task.bytes = have.bytes;

  await putChapter({
    source: task.source,
    id: task.albumId,
    name: task.name,
    total: pages.length,
    done: have.indexes.size,
    bytes: have.bytes,
    at: Date.now(),
    status: 'partial',
    scrambleId: payload.scramble_id,
    seriesId: payload.series_id ? String(payload.series_id) : undefined,
    seriesName: task.seriesName,
    /* Written here as well as on completion: an interrupted read-through run
       leaves a partial record behind, and without the flag it would look like
       a download the user started and therefore could never be evicted. */
    auto: task.auto === true,
    pages,
  });
  publish();
  /* The record exists now, so the chapter shows up in the download list as
     "in progress" instead of appearing only once it is finished. */
  chaptersChanged();

  /* A read-through run is bounded to its window; a download runs to the end. */
  const firstPage = Math.max(0, task.range?.from ?? 0);
  const endPage = task.range ? Math.min(pages.length, task.range.to + 1) : pages.length;
  let cursor = firstPage;
  let written = 0;
  /** Page indexes that could not be fetched, retried once below. */
  const failedIndexes = new Set<number>();

  /* Fetch one page and put it on disk. Returns whether the page landed; the
     caller decides whether that counts as a failure worth retrying. */
  const fetchInto = async (index: number): Promise<boolean> => {
    let blob: Blob | null = null;
    try {
      blob = await fetchPage(pages[index].image, index, task.source);
    } catch {
      blob = null;
    }
    if (!blob) return false;
    /*
     * Checked again after the await. Deleting a chapter, or emptying the whole
     * store, cannot abort a request that is already on the wire — so the bytes
     * land after the deletion and writing them here would put the page back
     * on disk with no chapter record pointing at it. Orphan pages like that
     * are invisible to the shelf and are never cleaned up.
     */
    if (task.cancelled || tasks.get(task.key) !== task) return false;
    try {
      await putPage({
        source: task.source,
        albumId: task.albumId,
        index,
        page: pages[index].page,
        image: pages[index].image,
        blob,
        size: blob.size,
      });
    } catch {
      return false;
    }
    task.done += 1;
    task.bytes += blob.size;
    written += 1;
    if (written % 4 === 0) publish();
    return true;
  };

  const worker = async () => {
    for (;;) {
      if (task.cancelled || tasks.get(task.key) !== task) return;
      /*
       * Give the link back while the reader is waiting.
       *
       * Between pages, not mid-request: aborting a page that is already on the
       * wire throws away the bytes it has paid for. The surplus workers retire
       * as they finish, and the pump does not respawn them until the wait is
       * over, so the run settles at one connection on its own.
       */
      if (task.auto && foregroundWait > 0 && active > FOREGROUND_YIELD_WORKERS) return;
      const index = cursor;
      cursor += 1;
      if (index >= endPage) return;
      if (have.indexes.has(index)) continue;
      if (!(await fetchInto(index))) failedIndexes.add(index);
    }
  };

  /*
   * Page pump.
   *
   * A fixed `Promise.all(Array.from({ length: n }, worker))` cannot grow, and
   * this pool has to: a chapter started alongside another is sized at half the
   * budget, and when the neighbour finishes nothing promotes it back. So the
   * count is re-read each round and workers wait on `nudged` instead of simply
   * exiting, letting the loop spawn more of them.
   */
  let active = 0;
  let nudged: (() => void) | null = null;
  const nudge = (): void => {
    const resolve = nudged;
    nudged = null;
    resolve?.();
  };

  const spawn = (): void => {
    active += 1;
    void worker()
      .catch(() => {
        /* A worker only throws on a bug; the page it was fetching is already
           accounted for as a failure. Keep the pool going. */
      })
      .finally(() => {
        active -= 1;
        nudge();
      });
  };

  liveWatchers.add(nudge);
  paceWatchers.add(nudge);
  try {
    for (;;) {
      const share = workersFor(live.size);
      /* A read-through run yields half the budget to the pages on screen. */
      let want = task.auto ? Math.min(AUTO_WORKERS, share) : share;
      /* And every connection but one while a page the reader is waiting on has
         not arrived yet. */
      if (task.auto && foregroundWait > 0) want = Math.min(want, FOREGROUND_YIELD_WORKERS);
      while (!task.cancelled && active < want && cursor < endPage) spawn();
      if (active === 0) break;
      await new Promise<void>((resolve) => {
        nudged = resolve;
      });
    }
  } finally {
    liveWatchers.delete(nudge);
    paceWatchers.delete(nudge);
  }

  /*
   * Second pass, serial and only over the pages that failed.
   *
   * Serial on purpose: the point is that the mirror which just failed is not
   * the one being asked again, and eight simultaneous retries would put back
   * exactly the pressure that made the first attempt fail.
   *
   * Skipped when the failures look like a dead link rather than a blip — the
   * chapter stays partial either way, and a resume picks it up later.
   */
  /* Judged against the pages this run was asked for, not the chapter: a
     four-page window that lost two is half of it, where the same two failures
     inside a 44-page download are a blip. */
  const asked = Math.max(1, endPage - firstPage);
  const worthRetrying =
    failedIndexes.size > 0 &&
    failedIndexes.size <= RETRY_MAX_PAGES &&
    failedIndexes.size * 2 <= asked;

  if (!task.cancelled && worthRetrying) {
    await new Promise((resolve) => setTimeout(resolve, RETRY_PAUSE_MS));
    const until = Date.now() + RETRY_DEADLINE_MS;
    for (const index of [...failedIndexes]) {
      if (task.cancelled || tasks.get(task.key) !== task) break;
      if (Date.now() > until) break;
      /* One slot over: the lead mirror for this index is the one that failed. */
      if (await fetchInto(index)) failedIndexes.delete(index);
    }
  }

  const failed = failedIndexes.size;

  /* Removed mid-flight: the pages and record are already gone, and re-writing
     them here would resurrect the chapter the user just deleted. */
  if (tasks.get(task.key) !== task) return;

  const complete = !task.cancelled && failed === 0 && task.done >= pages.length;
  const record: OfflineChapter = {
    source: task.source,
    id: task.albumId,
    name: task.name,
    total: pages.length,
    done: task.done,
    bytes: task.bytes,
    at: Date.now(),
    status: complete ? 'done' : 'partial',
    scrambleId: payload.scramble_id,
    seriesId: payload.series_id ? String(payload.series_id) : undefined,
    seriesName: task.seriesName,
    auto: task.auto === true,
    pages,
  };

  if (task.cancelled && task.done === 0) {
    await deletePages(task.albumId, task.source);
    await deleteChapterRecord(task.albumId, task.source);
    task.status = 'cancelled';
  } else {
    await putChapter(record);
    if (complete) {
      task.status = 'done';
      task.error = undefined;
    } else if (task.cancelled) {
      /* Paused by the user, not a failure — the pages already fetched stay on
         disk and the next run picks up where this one stopped. */
      task.status = 'paused';
      task.error = undefined;
    } else {
      task.status = 'error';
      task.error = `${failed} 页下载失败`;
    }
  }
  publish();
  chaptersChanged();

  if (record.auto) {
    /* After the record is written, so the pages that just landed are counted
       before anything is chosen for removal. */
    void evictAuto();
    if (task.range && !task.cancelled && tasks.get(task.key) === task) {
      /* A window run is finished when its pages are. Keeping the task would
         make the next scroll look like a chapter already "downloaded" — the
         reader moves on, so the run goes away and the record stays. */
      tasks.delete(task.key);
      publish();
    }
  }
}

/** Format a byte count for the storage line and the chapter rows. */
export function formatBytes(bytes: number): string {
  if (!bytes || bytes < 0) return '0 MB';
  const mb = bytes / (1024 * 1024);
  if (mb < 0.1) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (mb < 1024) return `${mb.toFixed(mb < 10 ? 1 : 0)} MB`;
  return `${(mb / 1024).toFixed(1)} GB`;
}

/* ------------------------------------------------------------------ */
/* React helpers                                                       */
/* ------------------------------------------------------------------ */

/**
 * A `blob:` URL for a stored page, created only once the page is wanted.
 *
 * The URL is revoked on unmount, so a long chapter never accumulates object
 * URLs; if the page scrolls back into view the Blob is read again (a few
 * milliseconds) rather than held in memory for the whole chapter.
 *
 * The previous URL is cleared before a new one is created. React runs the
 * cleanup of the old effect *before* the new effect body, so leaving the old
 * value in state would briefly point the `<img>` at an already-revoked URL —
 * the page would show as broken instead of simply blank.
 *
 * `missing` distinguishes "not read yet" from "not on disk". A half-finished
 * chapter has no copy of some pages, and those should fall back to the
 * network rather than stay blank forever.
 */
export function useOfflinePageUrl(
  albumId: string,
  index: number,
  enabled: boolean,
  source?: string,
): { url: string | null; missing: boolean } {
  const [state, setState] = useState<{ url: string | null; missing: boolean }>({
    url: null,
    missing: false,
  });
  const owner = sourceOf(source);

  useEffect(() => {
    setState({ url: null, missing: false });
    if (!enabled) return;
    let dead = false;
    let created: string | null = null;
    void readPage(albumId, index, owner).then((blob) => {
      if (dead) return;
      if (!blob) {
        setState({ url: null, missing: true });
        return;
      }
      created = URL.createObjectURL(blob);
      setState({ url: created, missing: false });
    });
    return () => {
      dead = true;
      if (created) URL.revokeObjectURL(created);
    };
  }, [albumId, index, enabled, owner]);

  return state;
}

/**
 * Which chapters are on disk, and whether they are whole.
 *
 * A chapter row that also offers a download control needs the difference:
 * tapping a finished chapter should offer to delete it, tapping a half-fetched
 * one should resume it. Only the chapter store is read — walking the page store
 * is what makes a full listing expensive, and the reader is where that cost
 * belongs.
 */
export function useOfflineStatuses(source?: string): Map<string, 'done' | 'partial'> {
  const [statuses, setStatuses] = useState<Map<string, 'done' | 'partial'>>(() => new Map());
  const owner = sourceOf(source);

  useEffect(() => {
    let dead = false;
    const load = () => {
      void listChapters().then((list) => {
        /* Read-through copies are excluded on purpose. A chapter the reader
           merely passed through now has a few pages on disk, and a tick that
           says "downloaded" for it would be a lie the user acts on (delete the
           app, get on a plane). Only what they asked for is listed.

           One source only: the map is keyed by chapter id, and both sources
           hand out the same numbers. A tick borrowed from another library
           would offer to delete a chapter that is not on the device. */
        if (!dead) {
          setStatuses(
            new Map(
              list
                .filter((chapter) => !chapter.auto && chapter.source === owner)
                .map((chapter) => [chapter.id, chapter.status]),
            ),
          );
        }
      });
    };
    load();
    const unsubscribe = subscribeChapters(load);
    return () => {
      dead = true;
      unsubscribe();
    };
  }, [owner]);

  return statuses;
}

/**
 * Chapters on disk, re-read whenever a download finishes or is removed.
 *
 * Deliberately *not* keyed on every progress tick: each chapter record carries
 * its whole page list, so re-reading the store while a 260-page chapter is
 * still arriving would copy megabytes of metadata dozens of times a second.
 * Live progress comes from `useDownloadTasks` instead.
 */
export function useOfflineChapters(): { chapters: OfflineChapter[]; reload: () => void } {
  const [chapters, setChapters] = useState<OfflineChapter[]>([]);
  const pending = useRef(0);

  const reload = useCallback(() => {
    const token = ++pending.current;
    void listChapters().then((list) => {
      if (token === pending.current) setChapters(list);
    });
  }, []);

  useEffect(() => {
    /* Bring the records back in line with what is really on disk, then show
       what is there. */
    void reconcileChapters().then(() => {
      const token = ++pending.current;
      void listChapters().then((list) => {
        if (token === pending.current) setChapters(list);
      });
    });
    return subscribeChapters(reload);
  }, [reload]);

  return { chapters, reload };
}
