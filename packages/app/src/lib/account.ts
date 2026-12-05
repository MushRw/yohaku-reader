/**
 * Signed-in account state.
 *
 * The tokens themselves live inside the API client (it persists `yohaku.jwt` and
 * `yohaku.avs` and signs every request with them). This module only keeps the
 * *display* half — the member object `/login` returns — and exposes it to React
 * through an external store so every screen re-renders the moment the session
 * changes.
 */

import { useSyncExternalStore } from 'react';
import type { MemberProfile } from '@yohaku/site';
import { api } from './store';
import { navigate } from './router';

const PROFILE_KEY = 'yohaku.member';
const LAST_USER_KEY = 'yohaku.lastUser';
const RETURN_KEY = 'yohaku.login.from';

const listeners = new Set<() => void>();

function readProfile(): MemberProfile | null {
  /* A profile without a token is a leftover from an expired session: the
     client drops credentials on 401, so trusting the profile alone would show
     a name for an account that can no longer read the favourites list. */
  if (!api.client.isAuthenticated) return null;
  try {
    const raw = localStorage.getItem(PROFILE_KEY);
    return raw ? (JSON.parse(raw) as MemberProfile) : null;
  } catch {
    return null;
  }
}

let profile: MemberProfile | null = readProfile();

function emit(): void {
  for (const listener of listeners) listener();
}

function commit(next: MemberProfile | null): void {
  profile = next;
  if (next) localStorage.setItem(PROFILE_KEY, JSON.stringify(next));
  else localStorage.removeItem(PROFILE_KEY);
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/* The API client calls this when the server rejects the stored credentials. */
window.addEventListener('yohaku:unauthorized', () => {
  if (profile) commit(null);
});

/** The signed-in member, or `null`. */
export function useAccount(): MemberProfile | null {
  return useSyncExternalStore(subscribe, () => profile);
}

export function currentAccount(): MemberProfile | null {
  return profile;
}

/** Display name: nickname when the account has one, else the login name. */
export function displayName(user: MemberProfile | null): string {
  if (!user) return '';
  const name = user.nickname || user.username || '';
  return String(name).trim() || '已登录用户';
}

export function lastUsername(): string {
  return localStorage.getItem(LAST_USER_KEY) ?? '';
}

/**
 * Sign in. Throws the API's `SiteError` so the form can show the server's own
 * wording ("无效的用户名和/或密码!").
 */
export async function signIn(username: string, password: string): Promise<MemberProfile> {
  const data = await api.login(username, password);
  localStorage.setItem(LAST_USER_KEY, username.trim());
  commit(data);
  return data;
}

export async function signOut(): Promise<void> {
  await api.logout();
  commit(null);
}

/**
 * Go to the login screen, remembering where the reader came from.
 *
 * A plain push would work for the back button, but after a successful sign-in
 * the user should land back on the page that asked for credentials — not on
 * whatever history happens to be underneath.
 */
export function goToLogin(): void {
  sessionStorage.setItem(RETURN_KEY, location.hash || '#/');
  navigate({ name: 'login' });
}

/** Return to the page that asked for a login, replacing the login entry. */
export function backAfterLogin(): void {
  const from = sessionStorage.getItem(RETURN_KEY) ?? '';
  sessionStorage.removeItem(RETURN_KEY);
  if (from && from !== '#/login') {
    history.replaceState(null, '', from);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    return;
  }
  navigate({ name: 'library' }, true);
}
