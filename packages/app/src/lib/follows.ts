/**
 * Follows — the serials the reader chose to keep an eye on.
 *
 * A follow is a deliberate tap on the detail page's 追更 button: opening a
 * chapter does not create one. Each row remembers how many chapters the reader
 * has confirmed seeing, and a background check against `/album` notices when
 * the chapter list grows. That check costs one `/album` per follow, so it is
 * throttled and capped: thirty rows, three requests at a time, once every six
 * hours. A failure keeps the old number rather than dropping the reminder — a
 * dead line is not news that the comic ended.
 *
 * ## The account folder
 *
 * When the active source declares `caps.follows`, the membership lives in the
 * account: a dedicated favourites folder named "追更" (created by the first
 * follow). Local rows stay as the reminder cache and as the offline fallback;
 * `syncFollowCloud()` reconciles them with that folder — rows the account
 * dropped elsewhere are removed, rows the account has that this device lacks
 * are added, and rows the reader followed by hand (`manual`) while signed out
 * are pushed into the folder. Rows from the old read-a-chapter-followed-it
 * behaviour carry no `manual` flag and stay local until re-followed by hand.
 */

import { chapterDelta, seriesSnapshot } from '@yecomic/source';
import { getSource, listSources, type Source, type SourcedSummary } from '@yecomic/source';
import { useEffect, useState } from 'react';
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
  /**
   * 用户主动追更（详情页按钮）。
   *
   * 只有带这个标记的行才会在登录后补写进账号「追更」收藏夹；旧版
   * 「读一章即追更」留下的本地行没有它，不会自动迁移。
   */
  manual?: boolean;
  /**
   * 已经在账号的「追更」收藏夹里。
   *
   * Absent means the row exists only on this device: followed while signed
   * out, before the source supported accounts, or the push to the folder has
   * not succeeded yet. Only rows with this flag are removed when the account
   * folder no longer has them; local-only rows are migrated instead.
   */
  cloud?: boolean;
}

const KEY = 'yecomic.follows';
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
  window.dispatchEvent(new Event('yecomic:follows'));
}

/**
 * Keep the newest `MAX` local rows.
 *
 * Rows with a pending reminder are evicted last: dropping one would silently
 * swallow the only reason the user would open the shelf. Account-backed rows
 * are never evicted here: the folder's size is the account's decision, and a
 * local cap dropping them would make the next sync put them straight back.
 */
function trim(list: FollowEntry[]): FollowEntry[] {
  const cloud = list.filter((entry) => entry.cloud);
  const local = list.filter((entry) => !entry.cloud);
  if (local.length <= MAX) return [...cloud, ...local];
  const sorted = [...local].sort((a, b) => {
    if ((a.added > 0) !== (b.added > 0)) return a.added > 0 ? -1 : 1;
    return b.seenAt - a.seenAt;
  });
  return [...cloud, ...sorted.slice(0, MAX)];
}

export function readFollows(): FollowEntry[] {
  return load();
}

export function followCount(): number {
  return load().reduce((sum, entry) => sum + (entry.added > 0 ? entry.added : 0), 0);
}

/**
 * 手动追更：详情页按钮调用，阅读章节不会走到这里。
 *
 * `snapshot` 是页面上刚看到的章节数与最新章：写入后书架立刻显示「共 N 章」，
 * 首次后台检查不必从头建立基准，也不会把已有章节报成新章。写入后异步推送到
 * 账号的「追更」收藏夹；未登录或离线则留待之后同步补上。
 */
export function followAlbum(
  id: string,
  opts: {
    name?: string;
    snapshot?: { total: number; lastChapter: string };
    source?: string;
  } = {},
): void {
  if (!id) return;
  const list = load();
  const now = Date.now();
  const origin = opts.source ?? DEFAULT_SOURCE;
  const index = list.findIndex(
    (entry) => entry.id === id && (entry.source ?? DEFAULT_SOURCE) === origin,
  );
  const snap = opts.snapshot;
  if (index >= 0) {
    const entry = list[index];
    list[index] = {
      ...entry,
      name: entry.name || opts.name || '',
      manual: true,
      added: 0,
      addedChapter: '',
      ...(snap ? { total: snap.total, lastChapter: snap.lastChapter, checkedAt: now } : {}),
      seenAt: now,
    };
  } else {
    list.unshift({
      id,
      source: origin,
      name: opts.name ?? '',
      manual: true,
      total: snap?.total ?? 0,
      lastChapter: snap?.lastChapter ?? '',
      added: 0,
      addedChapter: '',
      reading: '',
      seenAt: now,
      checkedAt: snap ? now : 0,
    });
  }
  persist(trim(list));
  /* 写进账号的追更夹是后台的事：离线操作不该等一次网络往返才进列表。 */
  scheduleFollowPush(origin, id);
}

/**
 * The reader has seen the chapter list (detail page) or caught up, so the
 * reminder is answered.
 *
 * Browsing an album does not create an entry — the detail page calls this on
 * mount, and a row for every album ever glanced at would be noise. Only an
 * existing follow is updated; the follow itself is created by the detail
 * page's 追更 button (`followAlbum`).
 */
export function markFollowSeen(
  id: string,
  snapshot: { total: number; lastChapter: string },
  name?: string,
  options: { source?: string } = {},
): void {
  const list = load();
  const origin = options.source ?? DEFAULT_SOURCE;
  const index = list.findIndex(
    (entry) => entry.id === id && (entry.source ?? DEFAULT_SOURCE) === origin,
  );
  if (index < 0) return;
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

/* ------------------------------------------------------------------ */
/* Account-backed follows                                              */
/* ------------------------------------------------------------------ */

type CloudSource = Source & {
  follows: NonNullable<Source['follows']>;
  follow: NonNullable<Source['follow']>;
  unfollow: NonNullable<Source['unfollow']>;
};

function canFollowInAccount(source: Source | undefined): source is CloudSource {
  return Boolean(
    source &&
      source.caps.follows &&
      typeof source.follows === 'function' &&
      typeof source.follow === 'function' &&
      typeof source.unfollow === 'function',
  );
}

/** Ask the source itself, not the app's cache: follows span every source. */
async function signedIn(source: Source): Promise<boolean> {
  if (!source.caps.account || typeof source.account !== 'function') return false;
  try {
    return (await source.account()) !== null;
  } catch {
    return false;
  }
}

function followIndex(list: FollowEntry[], sourceId: string, id: string): number {
  return list.findIndex(
    (entry) => entry.id === id && (entry.source ?? DEFAULT_SOURCE) === sourceId,
  );
}

function markCloud(sourceId: string, id: string, cloud: boolean): void {
  const list = load();
  const index = followIndex(list, sourceId, id);
  if (index < 0) return;
  if (Boolean(list[index].cloud) === cloud) return;
  list[index] = { ...list[index], cloud };
  persist(list);
}

/*
 * Pushes run one at a time, off the caller's path. A script source is one VM
 * behind one serial queue: firing thirty migration pushes at once would put
 * every cover/detail call behind them. One by one, each finishes in a few
 * round trips and the shelf can still be used meanwhile.
 */
const pushJobs = new Map<string, Promise<void>>();
let pushChain: Promise<void> = Promise.resolve();

function queueFollowPush(source: CloudSource, albumId: string): void {
  const key = storageId(source.id, albumId);
  if (pushJobs.has(key)) return;
  const job = pushChain
    .then(async () => {
      if (!(await signedIn(source))) return;
      const entry = load().find(
        (row) => row.id === albumId && (row.source ?? DEFAULT_SOURCE) === source.id,
      );
      if (!entry || entry.cloud) return;
      await source.follow(albumId);
      markCloud(source.id, albumId, true);
    })
    .catch(() => {
      /* Offline or refused: the row stays local and the next sync or follow
         tap tries again. */
    })
    .finally(() => {
      pushJobs.delete(key);
    });
  pushChain = job;
  pushJobs.set(key, job);
}

function scheduleFollowPush(sourceId: string, albumId: string): void {
  const source = getSource(sourceId);
  if (canFollowInAccount(source)) queueFollowPush(source, albumId);
}

/** Every album in the account's follow folder, across its pages. */
async function readAllFollows(source: CloudSource): Promise<SourcedSummary[]> {
  const out: SourcedSummary[] = [];
  for (let page = 1; page <= 20; page++) {
    const result = await source.follows({ index: page });
    const rows = result.items ?? [];
    if (rows.length === 0) break;
    out.push(...rows);
    if (result.total !== undefined && out.length >= result.total) break;
    if (!result.next) break;
  }
  return out;
}

function cloudEntry(sourceId: string, summary: SourcedSummary): FollowEntry {
  return {
    id: String(summary.id),
    source: sourceId,
    name: String(summary.name ?? ''),
    total: 0,
    lastChapter: '',
    added: 0,
    addedChapter: '',
    reading: '',
    /* Never opened here: keep it behind rows actually read on this device
       until the reader opens it and the ordinary follow write raises it. */
    seenAt: 0,
    checkedAt: 0,
    cloud: true,
    manual: true,
  };
}

/**
 * Reconcile local follow rows with each signed-in account's follow folder.
 *
 * A failed listing is skipped rather than read as an empty folder: a dead line
 * is not news that the reader unfollowed everything. Rows that never reached
 * the account (read while signed out, or from before the folder existed) are
 * queued into it instead of being deleted.
 */
async function syncFollowCloud(): Promise<void> {
  for (const source of listSources()) {
    if (!canFollowInAccount(source)) continue;
    if (!(await signedIn(source))) continue;

    let remoteRows: SourcedSummary[];
    try {
      remoteRows = await readAllFollows(source);
    } catch {
      continue;
    }

    const remote = new Map<string, SourcedSummary>();
    for (const row of remoteRows) remote.set(String(row.id), row);

    let list = load();
    let changed = false;

    /* Membership the account no longer has was unfollowed somewhere else. */
    const kept = list.filter((entry) => {
      if ((entry.source ?? DEFAULT_SOURCE) !== source.id) return true;
      if (!entry.cloud) return true;
      return remote.has(entry.id);
    });
    if (kept.length !== list.length) {
      list = kept;
      changed = true;
    }

    /* What the account has: add missing rows, mark local rows as in-folder. */
    for (const [id, row] of remote) {
      const index = followIndex(list, source.id, id);
      if (index >= 0) {
        const entry = list[index];
        const name = entry.name || String(row.name ?? '');
        if (!entry.cloud || name !== entry.name) {
          list[index] = { ...entry, cloud: true, name };
          changed = true;
        }
      } else {
        list.push(cloudEntry(source.id, row));
        changed = true;
      }
    }

    /* Only rows the reader followed by hand are pushed into the folder: a
       row left over from the old read-a-chapter-followed-it behaviour must
       not silently turn into an account favourite (and bulks up the folder
       with every comic ever opened on this device). */
    for (const entry of list) {
      if ((entry.source ?? DEFAULT_SOURCE) !== source.id) continue;
      if (!entry.cloud && entry.manual && !remote.has(entry.id)) queueFollowPush(source, entry.id);
    }

    const trimmed = trim(list);
    if (changed || trimmed.length !== load().length) persist(trimmed);
  }
}

/**
 * 取消追更。账号里有的条目先在账号夹里移除，成功后才删本机行；失败保留
 * 行并返回 false，界面据此如实提示，避免下一次同步又把它从夹里捡回来。
 */
export async function unfollow(id: string, sourceId: string = DEFAULT_SOURCE): Promise<boolean> {
  const source = getSource(sourceId);
  const before = load().find(
    (row) => row.id === id && (row.source ?? DEFAULT_SOURCE) === sourceId,
  );
  if (!before) return true;
  if ((before.cloud || before.manual) && canFollowInAccount(source)) {
    /* 先等挂起的追更推送落地：否则取消请求会先发出，随后完成的 follow 又把
       书放回夹子，下次同步就把它捡回来了。 */
    try {
      await pushChain;
    } catch {
      /* 推送失败不影响取消 */
    }
  }
  const current = load().find(
    (row) => row.id === id && (row.source ?? DEFAULT_SOURCE) === sourceId,
  );
  if (!current) return true;
  if (current.cloud && canFollowInAccount(source)) {
    try {
      if (await signedIn(source)) await source.unfollow(id);
    } catch {
      return false;
    }
  }
  const next = load().filter(
    (row) => !(row.id === id && (row.source ?? DEFAULT_SOURCE) === sourceId),
  );
  if (next.length !== load().length) persist(next);
  return true;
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
  /* Membership first: on a fresh device the local list is empty until this
     pulls the account's folder, and a server-side unfollow should be gone
     before the chapter check decides what is due. */
  try {
    await syncFollowCloud();
  } catch {
    /* The local shelf is still a complete answer for this device. */
  }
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
  /* A row with no album name is always due: older builds stored the chapter
     title in `reading` and left `name` empty, and the next album fetch is the
     only way to fill the shelf with the series title. */
  const due = force
    ? list
    : list.filter((entry) => !entry.name || now - (entry.checkedAt || 0) >= SYNC_EVERY);
  if (due.length === 0) return followCount();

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
    window.addEventListener('yecomic:follows', refresh);
    return () => window.removeEventListener('yecomic:follows', refresh);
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
    window.addEventListener('yecomic:online', run);
    /* Signing in or out changes whose folder the shelf mirrors; the badge must
       not wait for the next launch to notice. */
    window.addEventListener('yecomic:account', run);
    window.addEventListener('yecomic:active', run);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('yecomic:online', run);
      window.removeEventListener('yecomic:account', run);
      window.removeEventListener('yecomic:active', run);
    };
  }, [delayMs]);
}
