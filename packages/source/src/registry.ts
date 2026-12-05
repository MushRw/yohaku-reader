/**
 * Source registry and the key format shared by every store.
 *
 * The registry is in-memory on purpose: which sources exist is a boot concern
 * (built-in sources register themselves, imported ones are read from storage
 * before first render), not something the reader should query at runtime.
 */

import type { Source } from './types.js';

const registry = new Map<string, Source>();

/**
 * Separator between a source id and a record id.
 *
 * Source ids may themselves contain a colon (`opds:komga` would be the
 * obvious naming), so the separator has to be something no id can contain.
 * All source ids are validated to be `[a-z0-9_-]+`; `::` cannot collide.
 */
const SEP = '::';

export function registerSource(source: Source): void {
  if (!/^[a-z0-9_-]+$/.test(source.id)) {
    throw new Error(`source id must match [a-z0-9_-]+: ${source.id}`);
  }
  registry.set(source.id, source);
}

export function unregisterSource(id: string): void {
  registry.delete(id);
}

export function getSource(id: string): Source | undefined {
  return registry.get(id);
}

/** Same as `getSource`, for call sites that cannot continue without one. */
export function requireSource(id: string): Source {
  const source = registry.get(id);
  if (!source) throw new Error(`unknown source: ${id}`);
  return source;
}

export function listSources(): Source[] {
  return [...registry.values()];
}

/**
 * The key a record is stored under.
 *
 * Album and chapter ids are dense integers and every source will eventually
 * hand out the same one (`12345` exists in the site's catalogue and in a
 * self-hosted library). Storing the bare id means a progress record from one
 * source resumes the same-numbered album from another — the kind of bug that
 * only shows up after the user has two sources and one of them lies.
 */
export function srcKey(sourceId: string, id: string | number): string {
  return `${sourceId}${SEP}${id}`;
}

export function splitKey(key: string): { source: string; id: string } | null {
  const at = key.indexOf(SEP);
  if (at <= 0) return null;
  return { source: key.slice(0, at), id: key.slice(at + SEP.length) };
}
