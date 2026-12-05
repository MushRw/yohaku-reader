/**
 * Per-route scroll memory for the main scroll container.
 *
 * The app scrolls `.app__body`, not the window, and that element is reused
 * across routes — its children are replaced, so `scrollTop` snaps back to 0
 * (or to whatever the new, shorter content allows) on every navigation. The
 * reader is worse: it replaces the whole tree, so the position is gone by the
 * time the user comes back.
 *
 * Positions live in a module-level map keyed by the route hash, which keeps
 * them alive across component unmounts without touching storage.
 */

const positions = new Map<string, number>();

export function rememberScroll(key: string, top: number): void {
  positions.set(key, top);
}

export function recallScroll(key: string): number {
  return positions.get(key) ?? 0;
}
