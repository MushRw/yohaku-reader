/**
 * Signed-in account state, as the active source describes it.
 *
 * The account belongs to a source, not to the app: a folder on this machine has
 * nobody to sign in as, and a site that does is the only thing that knows what
 * a session is. So everything here is a thin mirror of `Source.account()` /
 * `signIn()` / `signOut()`, cached into an external store so the screens that
 * draw a name or a heart re-render the moment the session changes.
 *
 * Two rules keep the mirror honest:
 *
 *  - **The cache is per source.** Signing into one source must not make another
 *    one look signed in. `loadedFor` records whose answer the cache holds.
 *  - **Signing out clears locally even when the request fails.** A dead token
 *    must still leave the UI showing the login form, or the reader is stuck
 *    looking at a name that cannot read anything.
 */

import { useEffect, useSyncExternalStore } from 'react';
import type { Source, SourceAccount } from '@yecomic/source';
import { activeSource } from './active';
import { navigate } from './router';

/** Best-effort: what the reader typed last, so the form can prefill it. */
const LAST_USER_KEY = 'yecomic.lastUser';

let account: SourceAccount | null = null;
let loadedFor = '';
/** Bumped so a late answer for the previous source is dropped. */
let generation = 0;

const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Ask the active source who is signed in.
 *
 * Cheap enough to call on mount: for a source without accounts it is a
 * capability check and nothing else, and for one with them it is a single
 * look-at-my-own-store read on the far side of the sandbox.
 */
export async function refreshAccount(): Promise<void> {
  const source = activeSource();
  const mine = ++generation;
  loadedFor = source.id;

  let next: SourceAccount | null = null;
  if (source.caps.account && source.account) {
    try {
      next = await source.account();
    } catch {
      /* An unreachable line is not a signed-out account; keeping the last
         known name is less alarming than flashing the login form. */
      if (mine !== generation) return;
      emit();
      return;
    }
  }
  if (mine !== generation) return;
  account = next;
  emit();
}

/** Drop the cache: the source was switched, removed, or signed out. */
export function forgetAccount(): void {
  generation += 1;
  account = null;
  loadedFor = '';
  emit();
}

/* Screens that signed in or out dispatch this; the shelf header and the heart
   on a detail page are components elsewhere and have to be told. */
window.addEventListener('yecomic:account', () => {
  void refreshAccount();
});

/** The signed-in account on the active source, or `null`. */
export function useAccount(): SourceAccount | null {
  const value = useSyncExternalStore(subscribe, () => account);
  useEffect(() => {
    /* Re-ask on mount: the screen may be the first thing after a cold start,
       and a switch between two account sources reuses this component. */
    void refreshAccount();
  }, []);
  return value;
}

export function currentAccount(): SourceAccount | null {
  return account;
}

/** Whether the cache belongs to the source that is active right now. */
export function accountLoadedFor(): string {
  return loadedFor;
}

/** Display name, with something to show for an account that has no name. */
export function displayName(user: SourceAccount | null): string {
  if (!user) return '';
  return String(user.name ?? '').trim() || '已登录用户';
}

export function lastUsername(): string {
  try {
    return localStorage.getItem(LAST_USER_KEY) ?? '';
  } catch {
    return '';
  }
}

/**
 * Sign in on one source.
 *
 * The source throws with a message worth showing ("无效的用户名和/或密码!"),
 * and the caller renders it verbatim: a generic "登录失败" on top of a server
 * that explained itself is a worse error message for no reason.
 */
export async function signIn(
  source: Source,
  username: string,
  password: string,
): Promise<SourceAccount> {
  if (!source.signIn) throw new Error('这个图源不支持登录');
  const result = await source.signIn(username, password);
  try {
    localStorage.setItem(LAST_USER_KEY, username.trim());
  } catch {
    /* storage disabled: the prefill just won't survive the session */
  }
  /* The cache describes the *active* source. Signing in to some other source
     from its settings page must not make the shelf header claim it. */
  if (source.id === activeSource().id) {
    account = result;
    loadedFor = source.id;
    generation += 1;
    emit();
  }
  return result;
}

export async function signOut(source: Source): Promise<void> {
  try {
    await source.signOut?.();
  } finally {
    /* Whatever the server said, the local session is over. */
    if (source.id === activeSource().id) forgetAccount();
  }
}

/** The account block for a source, if that source has one. */
export function hasAccount(source: Source): boolean {
  return source.caps.account === true;
}

/**
 * Go to the screen where credentials are entered.
 *
 * The account lives on the source's own settings page, so that is where a
 * "sign in to favourite this" tap lands — not on a page of its own that would
 * have to re-explain which source it is signing into.
 */
export function goToLogin(source: Source = activeSource()): void {
  navigate({ name: 'sourceSettings', id: source.id });
}
