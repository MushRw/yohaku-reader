/**
 * Which source the app is browsing right now.
 *
 * The registry answers "what exists"; this module answers "what is selected"
 * and "what the user turned off". Two separate questions on purpose: a source
 * that is switched off must still resolve, because history entries, follows
 * and download records point at it by id — a disabled source should read as
 * "not in the picker", never as "unknown source, this record is broken".
 *
 * ## Why the pages read this instead of importing a handle
 *
 * Before there were two sources, `store.tsx` exported `source` — one binding,
 * decided at boot. Switching sources at runtime makes that binding a lie:
 * modules that captured it keep talking to the old backend long after the user
 * picked a new one. So screens call `activeSource()` when they render, and
 * `App` re-mounts the page tree when the id changes, which drops every cached
 * page, observer and in-flight effect along with it.
 */

import {
  UnsupportedSourceError,
  getSource,
  listSources,
  type Source,
  type SourceCaps,
} from '@yecomic/source';
import { useCallback, useEffect, useState } from 'react';

/** Selected source id. */
const ACTIVE_KEY = 'yecomic.activeSource';
/**
 * Sources the user switched off, by id.
 *
 * A deny-list rather than a per-source `enabled` flag so that a source added
 * later — or the built-in one on an existing install — starts out enabled
 * without a migration step.
 */
const DISABLED_KEY = 'yecomic.disabledSources';

/** Id of the null source. Never registered, never stored. */
export const NO_SOURCE_ID = 'none';

const NO_CAPS: SourceCaps = {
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

/**
 * A source that has nothing.
 *
 * Every page reads `caps` before calling anything, so the honest answer when
 * the user has switched everything off is a source that says exactly that.
 * Returning `undefined` instead would put a null check in thirty call sites
 * and still crash the first one that forgot.
 */
const NO_SOURCE: Source = {
  id: NO_SOURCE_ID,
  name: '没有可用图源',
  kind: 'builtin',
  caps: NO_CAPS,
  latest: async () => ({ items: [] }),
  search: async () => ({ items: [] }),
  popular: async () => ({ items: [] }),
  album: async () => {
    throw new UnsupportedSourceError(NO_SOURCE_ID, 'album');
  },
  chapters: async () => [],
  pages: async () => {
    throw new UnsupportedSourceError(NO_SOURCE_ID, 'pages');
  },
  cover: () => [],
};

function readString(key: string): string {
  try {
    return localStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
}

function writeString(key: string, value: string): void {
  try {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch {
    /* storage disabled: the choice holds for this session only */
  }
}

function readIds(key: string): string[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((value): value is string => typeof value === 'string');
  } catch {
    return [];
  }
}

function writeIds(key: string, ids: string[]): void {
  try {
    if (ids.length === 0) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(ids));
  } catch {
    /* storage disabled: the choice holds for this session only */
  }
}

/** Sources the user has not switched off, in registration order. */
export function enabledSources(): Source[] {
  const disabled = new Set(readIds(DISABLED_KEY));
  return listSources().filter((source) => !disabled.has(source.id));
}

export function isEnabled(id: string): boolean {
  return !readIds(DISABLED_KEY).includes(id);
}

/**
 * The id of the source to browse.
 *
 * Falls back to the first enabled source, so an install that removes the
 * selected library lands somewhere usable instead of on an empty shell. The
 * stored id is kept while it is merely disabled: switching the source back on
 * returns the user to where they were.
 */
export function activeSourceId(): string {
  const enabled = enabledSources();
  const stored = readString(ACTIVE_KEY);
  if (stored && enabled.some((source) => source.id === stored)) return stored;
  return enabled[0]?.id ?? '';
}

/** The source itself, or the null source when nothing is enabled. */
export function activeSource(): Source {
  return getSource(activeSourceId()) ?? NO_SOURCE;
}

/** Every source the app knows about, built-in first, for the settings list. */
export function knownSources(): Source[] {
  const builtin = listSources().filter((source) => source.kind === 'builtin');
  const added = listSources().filter((source) => source.kind !== 'builtin');
  return [...builtin, ...added];
}

export function setActiveSource(id: string): void {
  if (!getSource(id)) return;
  writeString(ACTIVE_KEY, id);
  window.dispatchEvent(new Event('yecomic:active'));
}

/**
 * Point the app at a source that has just been added.
 *
 * An imported `.ysrc` is almost by definition what the reader wants to browse
 * next. Leaving the previous source selected makes the home screen show
 * whatever it showed before, which reads as "the import did nothing" — and
 * when the previous one is the local shelf with no folder chosen, as "it will
 * not load".
 *
 * Switching it on first is not redundant: the id is written to `ACTIVE_KEY`
 * either way, but `activeSourceId` ignores a disabled source, so without this
 * the choice would be recorded and then quietly overruled by the fallback.
 */
export function activateImportedSource(id: string): void {
  if (!getSource(id)) return;
  setSourceEnabled(id, true);
  setActiveSource(id);
}

/**
 * Switch a source on or off.
 *
 * The caller is expected to refuse disabling the last enabled one; if it
 * happens anyway the app degrades to the null source rather than throwing,
 * because "there is nothing to browse" is a state the shell can draw.
 */
export function setSourceEnabled(id: string, enabled: boolean): void {
  const others = readIds(DISABLED_KEY).filter((value) => value !== id);
  writeIds(DISABLED_KEY, enabled ? others : [...others, id]);
  window.dispatchEvent(new Event('yecomic:sources'));
  window.dispatchEvent(new Event('yecomic:active'));
}

/**
 * The active source, as state.
 *
 * Only the shell and the settings list use this: everything below re-reads
 * `activeSource()` during a render that a switch has already caused.
 */
export function useActiveSource(): Source {
  const [current, setCurrent] = useState(activeSource);
  useEffect(() => {
    const sync = () => setCurrent(activeSource());
    window.addEventListener('yecomic:active', sync);
    window.addEventListener('yecomic:sources', sync);
    return () => {
      window.removeEventListener('yecomic:active', sync);
      window.removeEventListener('yecomic:sources', sync);
    };
  }, []);
  return current;
}

/** Re-run the calling component whenever the enabled set changes. */
export function useSourcesVersion(): number {
  const [version, setVersion] = useState(0);
  const bump = useCallback(() => setVersion((value) => value + 1), []);
  useEffect(() => {
    window.addEventListener('yecomic:sources', bump);
    window.addEventListener('yecomic:active', bump);
    return () => {
      window.removeEventListener('yecomic:sources', bump);
      window.removeEventListener('yecomic:active', bump);
    };
  }, [bump]);
  return version;
}
