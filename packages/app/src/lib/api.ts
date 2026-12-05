/**
 * The site client and the source built on top of it.
 *
 * These live apart from `store.tsx` so that `sources.ts` can register the
 * built-in source without importing the React store: the store imports
 * `sources.ts` for its boot side effect, and a module that is imported *by*
 * the store cannot also import *from* it — the boot order would run
 * `bootSources()` while `store.tsx` is still half-evaluated.
 *
 * Everything the screens use still comes through here: `api` for images and
 * the account, `siteSource` as the concrete backend, and `activeSource()` in
 * `active.ts` for "which source am I looking at".
 */

import { SiteApi } from '@yohaku/site';
import { createSiteSource } from '@yohaku/source';
import { androidFetch } from './android-fetch';

export const api = new SiteApi({
  /* Eight seconds per attempt, fourteen across all of them. A dead line is
     worth one failover, not a minute of spinner: three full 12-second attempts
     plus backoff is what "有时候等很久都连不上" felt like. Whatever is left
     of the budget at the end is all the third attempt gets, and if there is
     less than 1.5 s left it is not started at all. */
  timeoutMs: 8_000,
  maxAttempts: 3,
  budgetMs: 14_000,
  /* Native sockets with real timeouts on Android; passthrough everywhere else. */
  fetchImpl: androidFetch,
  onUnauthorized: () => {
    /* The client already dropped the tokens; this tells the account store to
       drop the cached profile too, so the UI stops claiming to be signed in.
       A window event keeps the two modules from importing each other. */
    window.dispatchEvent(new Event('yohaku:unauthorized'));
  },
  onNetworkError: () => {
    window.dispatchEvent(new Event('yohaku:offline'));
  },
  onNetworkOk: () => {
    window.dispatchEvent(new Event('yohaku:online'));
  },
});

/**
 * The site-backed source.
 *
 * Not registered here: `sources.ts` decides what exists at boot, because that
 * is also the module that knows whether the user switched this one off.
 */
export const siteSource = createSiteSource(api);
