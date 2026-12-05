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

import type { ComicSummary } from '@yohaku/site';
import { getSource, type Source, type SourceCaps } from '@yohaku/source';
import { useCallback, useEffect, useState } from 'react';
import { api } from './store';
import { activeSource } from './active';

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
  random: false,
  promote: false,
  hotTags: false,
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
  return sourceFor(item).cover(item, slot);
}

/**
 * Candidate URLs for one reader page.
 *
 * Only the site hands out host-relative paths that belong to its mirror
 * rotation. An OPDS page is already a `blob:` URL (unpacked from the archive),
 * and rewriting its host would produce an address on the wrong CDN — the page
 * then fails with no visible reason. Anything already absolute is returned
 * untouched.
 */
export function pageSources(path: string, slot?: number): string[] {
  if (/^(blob:|data:|https?:)/i.test(path)) return [path];
  return api.imageSources(path, slot);
}
