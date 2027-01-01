/**
 * Hash router. Small enough to own: three tabs, a detail page and a reader.
 *
 * Every entry we push carries its own depth. `location.hash = …` used to be
 * enough, but it made "go back" unknowable: a cold start on `#/detail/123`
 * looks exactly like a deep in-app history, so the back button had no way to
 * tell "there is a page behind this" from "this is the first page". Writing an
 * index into `history.state` answers that without guessing from
 * `history.length`, which counts tabs the user opened last week.
 */

import { useEffect, useRef, useState } from 'react';

export type LibraryTab = 'recent' | 'follow' | 'favorite' | 'download';

export type Route =
  | { name: 'home' }
  | { name: 'discover' }
  | { name: 'search'; q?: string }
  | { name: 'library'; tab?: LibraryTab }
  | { name: 'settings' }
  /** `src` names the source the id belongs to; absent means the default one. */
  | { name: 'detail'; id: string; src?: string }
  | { name: 'reader'; id: string; src?: string }
  /** A source's own catalogue, opened from the source list. */
  | { name: 'source'; id: string }
  /** One source's settings: its folder, its account, its line. */
  | { name: 'sourceSettings'; id: string }
  /** A name, not an id: the library has no author endpoint. See `@yecomic/source`'s author module. */
  | { name: 'author'; author: string }
  /** One home section, opened from its "更多" link. */
  | { name: 'section'; id: string; title?: string };

/** Position of the current entry inside our own stack (0 = the entry point). */
const STATE_KEY = 'yecomicDepth';

interface RouteState {
  [STATE_KEY]?: number;
}

/** `?src=` on a detail/reader hash, so one id can name two different albums. */
function srcQuery(src?: string): string {
  return src ? `?src=${encodeURIComponent(src)}` : '';
}

/**
 * The `src` field for a route to a record that knows its source.
 *
 * Always written when there is a source — including the default one. The old
 * shortcut ("default source keeps a plain hash") read as tidiness and behaved
 * as a data bug: `src` absent does not mean "the default source", it means
 * "whichever source is active", so a site download opened after switching to
 * a folder landed on a different album that happened to share the number.
 *
 * Every jump from a record — a history row, a download, a follow, the next
 * chapter — has to go through this. A plain hash is now reserved for links
 * that genuinely belong to no particular source (an id typed into search).
 */
export function srcParam(source?: string): string | undefined {
  return source || undefined;
}

function detailRoute(name: 'detail' | 'reader', raw: string): Route {
  const [rawId, query = ''] = raw.split('?');
  const src = new URLSearchParams(query).get('src') ?? undefined;
  return { name, id: decodeURIComponent(rawId), src };
}

export function parseRoute(hash: string): Route {
  const path = hash.replace(/^#\/?/, '').replace(/\/$/, '');
  if (!path) return { name: 'home' };

  const [head, ...rest] = path.split('/');
  switch (head) {
    case 'discover':
      return { name: 'discover' };
    case 'search':
      /* `#/search/<keyword>` lets a tag or a section drive the search tab
         instead of dropping the user on whatever they searched last. */
      return rest.length > 0 && rest[0] ? { name: 'search', q: decodeURIComponent(rest.join('/')) } : { name: 'search' };
    case 'library': {
      /* `#/library/download` lets settings deep-link into the right tab
         instead of dropping the user on "recent" to find it themselves. */
      const tab = rest[0];
      return tab === 'favorite' || tab === 'download' || tab === 'follow'
        ? { name: 'library', tab }
        : { name: 'library' };
    }
    case 'settings':
      return { name: 'settings' };
    case 'section':
      return rest[0]
        ? { name: 'section', id: decodeURIComponent(rest[0]), title: rest[1] ? decodeURIComponent(rest[1]) : undefined }
        : { name: 'home' };
    case 'author':
      return rest[0] ? { name: 'author', author: decodeURIComponent(rest.join('/')) } : { name: 'home' };
    case 'detail':
      return rest[0] ? detailRoute('detail', rest[0]) : { name: 'home' };
    case 'reader':
      return rest[0] ? detailRoute('reader', rest[0]) : { name: 'home' };
    case 'source':
      if (!rest[0]) return { name: 'settings' };
      if (rest[1] === 'settings') return { name: 'sourceSettings', id: decodeURIComponent(rest[0]) };
      return { name: 'source', id: decodeURIComponent(rest[0]) };
    default:
      return { name: 'home' };
  }
}

export function routeToHash(route: Route): string {
  switch (route.name) {
    case 'home':
      return '#/';
    case 'search':
      return route.q ? `#/search/${encodeURIComponent(route.q)}` : '#/search';
    case 'library':
      return route.tab ? `#/library/${route.tab}` : '#/library';
    case 'detail':
      return `#/detail/${encodeURIComponent(route.id)}${srcQuery(route.src)}`;
    case 'reader':
      return `#/reader/${encodeURIComponent(route.id)}${srcQuery(route.src)}`;
    case 'source':
      return `#/source/${encodeURIComponent(route.id)}`;
    case 'sourceSettings':
      return `#/source/${encodeURIComponent(route.id)}/settings`;
    case 'author':
      return `#/author/${encodeURIComponent(route.author)}`;
    case 'section':
      return route.title
        ? `#/section/${encodeURIComponent(route.id)}/${encodeURIComponent(route.title)}`
        : `#/section/${encodeURIComponent(route.id)}`;
    default:
      return `#/${route.name}`;
  }
}

function depthOf(): number {
  const state = history.state as RouteState | null;
  const value = state?.[STATE_KEY];
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function emitChange(): void {
  window.dispatchEvent(new HashChangeEvent('hashchange'));
}

export type NavDirection = 'forward' | 'back';

/*
 * Which way the last navigation went.
 *
 * Going back lands on a page that already exists: its data is in the stale
 * cache and its scroll position is restored in the same commit. Replaying the
 * entrance fade there turns a return trip into a black frame followed by the
 * content the user was just looking at — the animation says "loading" about
 * something that was never gone. Pages ask this before mounting so a back
 * navigation simply appears.
 */
let direction: NavDirection = 'forward';

export function lastDirection(): NavDirection {
  return direction;
}

/**
 * Push or replace a route.
 *
 * Navigating to where we already are is a no-op — the bottom tabs are easy to
 * tap twice, and each tap used to add an entry that the back button then had
 * to walk through.
 */
export function navigate(route: Route, replace = false): void {
  const hash = routeToHash(route);
  if (hash === routeToHash(parseRoute(location.hash))) return;

  const depth = depthOf();
  if (replace) history.replaceState({ ...(history.state ?? {}), [STATE_KEY]: depth }, '', hash);
  else history.pushState({ [STATE_KEY]: depth + 1 }, '', hash);
  emitChange();
}

/**
 * Leave the current page.
 *
 * Only walks the history stack when this session actually pushed something;
 * otherwise it *replaces* the current entry with `fallback`. A cold start on a
 * deep link, a browser refresh, or restoring the app from the background all
 * leave an empty stack, and `history.back()` there leaves the site or blanks
 * the WebView.
 */
export function goBack(fallback: Route): void {
  if (depthOf() > 0) {
    history.back();
    return;
  }
  navigate(fallback, true);
}

export function useRoute(): Route {
  const [route, setRoute] = useState<Route>(() => parseRoute(location.hash));
  /* Depth of the entry currently rendered; the next one is compared against
     it to tell a push from a pop. */
  const depthRef = useRef(depthOf());

  useEffect(() => {
    /* Stamp the entry we were opened on, so a later `goBack` can tell "cold
       start" (0) from "user pushed a page" (1+). */
    if ((history.state as RouteState | null)?.[STATE_KEY] === undefined) {
      try {
        history.replaceState({ ...(history.state ?? {}), [STATE_KEY]: 0 }, '', location.href);
      } catch {
        /* Some WebView shells refuse `replaceState` on their own origin; the
           depth then stays 0, which is the same answer this would have given. */
      }
    }
    const onChange = () => {
      const depth = depthOf();
      direction = depth < depthRef.current ? 'back' : 'forward';
      depthRef.current = depth;
      setRoute(parseRoute(location.hash));
    };
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);

  return route;
}
