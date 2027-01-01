/**
 * Which source a row belongs to.
 *
 * Rows carry `source` once they come from a source, but cached rows, older
 * history entries and hand-built objects (`{ id: albumId }` for a thumbnail)
 * do not — those belong to the default source, which is also the only one that
 * existed before this layer. Resolving through one function means the grid
 * never hard-codes a source id and a second source only changes what the rows
 * say about themselves.
 */

import type { ComicSummary } from '@yecomic/source';
import { getSource, type Source, type SourceCaps } from '@yecomic/source';
import { useCallback, useEffect, useState } from 'react';
import { activeSource } from './active';
import { imageCandidates } from './imageMirrors';

export function sourceFor(item?: unknown): Source {
  const raw = item && typeof item === 'object' ? (item as { source?: unknown }).source : undefined;
  const id = typeof raw === 'string' ? raw : '';
  return (id ? getSource(id) : undefined) ?? activeSource();
}

/**
 * A source a record points at that is no longer installed.
 *
 * Removing a `.ysrc` or an OPDS library does not delete what it already
 * downloaded: the bytes are on this device and they do not need the source to
 * be readable. But the record still names its source, and falling back to
 * whichever source is active would open a *different* book that happens to
 * share the id.
 *
 * So a route whose `src` is not registered resolves to this: a stand-in that
 * carries the same id, so the local store and the progress keys still line up,
 * and refuses everything that would need the network. Reading a downloaded
 * chapter works; an online one fails with a message that says why.
 */
export class SourceGoneError extends Error {
  constructor(readonly sourceId: string) {
    super(`图源「${sourceId}」已移除`);
    this.name = 'SourceGoneError';
  }
}

const GONE_CAPS: SourceCaps = {
  search: false,
  latest: false,
  popular: false,
  categories: false,
  weekly: false,
  schedule: false,
  random: false,
  promote: false,
  hotTags: false,
  account: false,
  favoriteFolders: false,
  history: false,
  follows: false,
  lines: false,
};

/** Which stand-ins are stand-ins; the interface has no room for a flag. */
const GONE = new WeakSet<Source>();
const goneCache = new Map<string, Source>();

function goneSource(id: string): Source {
  const cached = goneCache.get(id);
  if (cached) return cached;
  const source: Source = {
    id,
    name: '已移除的图源',
    kind: 'builtin',
    caps: GONE_CAPS,
    latest: async () => ({ items: [] }),
    search: async () => ({ items: [] }),
    popular: async () => ({ items: [] }),
    album: async () => {
      throw new SourceGoneError(id);
    },
    chapters: async () => {
      throw new SourceGoneError(id);
    },
    pages: async () => {
      throw new SourceGoneError(id);
    },
    cover: () => [],
  };
  GONE.add(source);
  goneCache.set(id, source);
  return source;
}

export function isSourceGone(source: Source): boolean {
  return GONE.has(source);
}

/** Whether a source id still resolves to an installed source. */
export function sourceInstalled(id: string): boolean {
  return Boolean(getSource(id));
}

/**
 * Whether a source has any feed the 发现 page can draw.
 *
 * `random` is its own entry point (the "随便看看" button in the top bar), but a
 * source that only declares `random` still has a page worth showing; without
 * this it was told "这个图源没有发现页" and the capability was unreachable.
 */
export function hasDiscover(caps: SourceCaps): boolean {
  return Boolean(caps.weekly || caps.schedule || caps.random || (caps.categories && caps.popular));
}

/**
 * The source a route names, including one that has been removed.
 *
 * `undefined` means "no `src` in the hash", which is the active source — every
 * link written before sources existed. A named id that is not registered is
 * *not* treated the same way: that would silently open another library's book.
 */
export function routeSource(src?: string): Source {
  if (!src) return activeSource();
  return getSource(src) ?? goneSource(src);
}

/**
 * Covers that arrive later than the render that asked for them.
 *
 * `cover()` is synchronous in the contract, and it is for the built-in source
 * and for OPDS. A script source resolves it inside a VM, which can only be
 * crossed asynchronously, so its first answer is an empty list and the card
 * draws the placeholder it already has. These listeners are how that
 * placeholder turns into the image, keyed by `source:id` so one arriving cover
 * re-renders one card instead of the whole grid.
 */
const coverWaiters = new Map<string, Set<() => void>>();

export function coverKey(source: Source, item: ComicSummary): string {
  return `${source.id}:${item.id}`;
}

export function noteCoverReady(key: string): void {
  coverWaiters.get(key)?.forEach((listener) => listener());
}

export function subscribeCover(key: string, listener: () => void): () => void {
  const set = coverWaiters.get(key) ?? new Set<() => void>();
  set.add(listener);
  coverWaiters.set(key, set);
  return () => {
    set.delete(listener);
    if (set.size === 0) coverWaiters.delete(key);
  };
}

/** Re-render when this row's cover becomes available. */
export function useCoverTick(key: string): number {
  const [tick, setTick] = useState(0);
  const bump = useCallback(() => setTick((value) => value + 1), []);
  useEffect(() => subscribeCover(key, bump), [key, bump]);
  return tick;
}

/**
 * Candidate cover URLs, best first.
 *
 * Not `api.coverSources`: that one rewrites the host into this site's mirror
 * rotation, which turns another source's absolute URL into a 404 against the
 * wrong CDN. The source owns its own image addressing.
 */
export function coverFor(item: ComicSummary, slot?: number): string[] {
  /* A record from a source that is gone must not borrow another library's
     cover: it would be the cover of a different book with the same number. */
  const named = (item as { source?: unknown }).source;
  if (typeof named === 'string' && named && !getSource(named)) return [];
  const source = sourceFor(item);
  /* 源给的首选地址（脚本源给绝对地址），再按清单里的 `imageMirrors` 展开成
     同一张封面的各个镜像，卡片才能在一条失败时换下一条。源自己给了多条就
     逐条展开再去重 —— 后给的候选排在前面几条的镜像之后。 */
  const out: string[] = [];
  for (const url of source.cover(item, slot)) {
    for (const candidate of imageCandidates(url, source.imageMirrors, slot)) {
      if (candidate && !out.includes(candidate)) out.push(candidate);
    }
  }
  return out;
}

/**
 * Candidate URLs for one reader page, best first.
 *
 * A source hands out one address per page; when it declares `imageMirrors`
 * the app expands that address into the failover list the reader walks (next
 * host on error, a spare connection when one stalls). `slot` is the page
 * index: it rotates which mirror leads so a chapter spreads across connections
 * instead of queueing every page behind one. `blob:` URLs from disk pass
 * through untouched.
 */
export function pageSources(path: string, slot?: number, sourceId?: string): string[] {
  if (!path) return [];
  const source = (sourceId ? getSource(sourceId) : undefined) ?? activeSource();
  return imageCandidates(path, source?.imageMirrors, slot);
}
