/**
 * One-time copy of the old `yohaku.*` localStorage keys to `yecomic.*`.
 *
 * The rename reached the storage keys, but a browser that already used the
 * hosted build holds reading progress, follows, prefs and the script store
 * under the old prefix. This module is imported first in `main.tsx`, so the
 * copy runs before any module that reads storage while it loads (prefs, theme).
 * The old keys stay behind: a tab still running the previous bundle during a
 * deploy keeps working, and they are harmless once nothing reads them.
 *
 * IndexedDB names (`yohaku-offline`, `yohaku-sources`) are deliberately not
 * renamed or migrated: moving a database would lose installed source packages
 * and the offline cache for everyone who already has them, and the names are
 * invisible to the user.
 */
const OLD_PREFIX = 'yohaku.';
const NEW_PREFIX = 'yecomic.';

try {
  const keys: string[] = [];
  for (let i = 0; i < localStorage.length; i += 1) {
    const key = localStorage.key(i);
    if (key && key.startsWith(OLD_PREFIX)) keys.push(key);
  }
  for (const key of keys) {
    const value = localStorage.getItem(key);
    if (value === null) continue;
    const next = NEW_PREFIX + key.slice(OLD_PREFIX.length);
    if (localStorage.getItem(next) === null) localStorage.setItem(next, value);
  }
} catch {
  /* Storage unavailable or full: the app still runs from defaults. */
}
