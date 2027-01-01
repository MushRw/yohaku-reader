/**
 * Sources the app knows about, and their lifecycle.
 *
 * The only built-in source is the local folder, constructed here and registered
 * at boot because this module is the one that reads the user's list. Everything
 * else is a small JSON list (OPDS) or a `.ysrc` in IndexedDB, instantiated at
 * boot. Keeping the list flat (id, kind, url, credentials) is what let the
 * script source become one more `kind` rather than a second storage format — and
 * what let the site leave the app entirely without touching this file.
 *
 * Registered is not the same as enabled: switching a source off leaves it in
 * the registry so that history, follows and downloads that point at it still
 * resolve. `active.ts` owns what is selected and what is switched off.
 *
 * Credentials are stored on the device in plain text. That is acceptable for a
 * LAN library behind basic auth and unacceptable for anything else — which is
 * exactly the trade-off a self-hosted reader makes, and the settings screen
 * says so.
 */

import {
  LocalSource,
  ScriptSource,
  createOpdsSource,
  getSource,
  registerSource,
  unregisterSource,
} from '@yecomic/source';
import { localLibrary } from './local-library';
import { createScriptHost } from './script-host';
import {
  listPackages,
  removePackage,
  installBytes,
  type InstallOutcome,
  type StoredPackage,
} from './script-files';
import { readAppVersion } from './appVersion';
import { noteCoverReady } from './source';

/**
 * Comics on this machine, and the default source.
 *
 * Constructed here, not in a provider factory, because it needs no network
 * client: the only thing it talks to is the shell (or, in a test, a fake shelf).
 */
export const localSource = new LocalSource(localLibrary);
/* Covers can only be addressed once the shelf has been scanned, which happens
   after the first paint; this is how the placeholder turns into an image. */
localSource.onCover((id) => noteCoverReady(`local:${id}`));

export interface StoredSource {
  id: string;
  kind: 'opds';
  name: string;
  url: string;
  user?: string;
  password?: string;
}

const KEY = 'yecomic.sources';

export function readStoredSources(): StoredSource[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(KEY) ?? '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (row): row is StoredSource =>
        Boolean(row) &&
        typeof row === 'object' &&
        typeof (row as StoredSource).id === 'string' &&
        typeof (row as StoredSource).url === 'string',
    );
  } catch {
    return [];
  }
}

function writeStoredSources(list: StoredSource[]): void {
  try {
    if (list.length === 0) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, JSON.stringify(list));
  } catch {
    /* storage disabled: the source still works for this session */
  }
  window.dispatchEvent(new Event('yecomic:sources'));
}

/** Url-safe id from a display name; two libraries called "书库" get _2, _3. */
export function makeSourceId(name: string, taken: string[]): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  const base = `opds_${slug || 'library'}`.slice(0, 32);
  if (!taken.includes(base)) return base;
  let n = 2;
  while (taken.includes(`${base}_${n}`)) n += 1;
  return `${base}_${n}`;
}

function instantiate(config: StoredSource): void {
  const existing = getSource(config.id);
  if (existing) unregisterSource(config.id);
  registerSource(
    createOpdsSource({
      id: config.id,
      name: config.name,
      url: config.url,
      user: config.user,
      password: config.password,
    }),
  );
}

/** Register the built-in sources and every stored one. Idempotent; runs at boot. */
export function bootSources(): void {
  /* Order is the order of the settings list and the fallback for "no source
     chosen yet", so the local shelf comes first: a folder on this machine is
     the thing a reader who has not touched any settings can actually use.
     The site is not built in any more — it is an imported `.ysrc`, so an app
     that has never imported one simply does not know that site exists. */
  if (!getSource(localSource.id)) registerSource(localSource);
  for (const config of readStoredSources()) instantiate(config);
}

/**
 * Tell the shell that the set of sources changed.
 *
 * The registry is read through `activeSource()` on every render, so adding or
 * removing a source has to be announced — the shell re-derives the active one
 * from the registry, and it may just have stopped existing. Deleting an OPDS
 * library used to be silent: the row vanished, storage was correct, and every
 * screen kept rendering a source object nothing could fetch from.
 */
function announce(): void {
  window.dispatchEvent(new Event('yecomic:sources'));
  window.dispatchEvent(new Event('yecomic:active'));
}

export function addOpdsSource(input: {
  name: string;
  url: string;
  user?: string;
  password?: string;
}): StoredSource {
  const list = readStoredSources();
  const id = makeSourceId(
    input.name,
    list.map((row) => row.id),
  );
  const config: StoredSource = {
    id,
    kind: 'opds',
    name: input.name.trim() || '书库',
    url: input.url.trim(),
    user: input.user?.trim() || undefined,
    password: input.password || undefined,
  };
  writeStoredSources([...list, config]);
  instantiate(config);
  announce();
  return config;
}

export function removeStoredSource(id: string): void {
  writeStoredSources(readStoredSources().filter((row) => row.id !== id));
  unregisterSource(id);
  announce();
}

bootSources();

/* ------------------------------------------------------------------ */
/* Script sources                                                      */
/* ------------------------------------------------------------------ */

/**
 * Packages live in IndexedDB, which is asynchronous, while `bootSources` runs
 * at module load. Rather than make every screen wait, scripts register when
 * they arrive and announce it: `active.ts` listens for `yecomic:sources`, so an
 * install whose selected source is a script lands on it a beat after first
 * paint instead of showing the wrong library.
 */
function registerScript(row: StoredPackage): ScriptSource {
  const existing = getSource(row.id);
  if (existing) unregisterSource(row.id);

  const source = new ScriptSource({
    manifest: row.manifest,
    code: row.code,
    host: createScriptHost(row.id),
  });
  /* Covers land after the card has painted; the key matches `coverKey()`. */
  source.onCover((id) => noteCoverReady(`${row.id}:${id}`));
  registerSource(source);
  return source;
}

/** Load every installed package. Safe to call twice. */
export async function bootScriptSources(): Promise<void> {
  const rows = await listPackages();
  if (rows.length === 0) return;
  for (const row of rows) registerScript(row);
  window.dispatchEvent(new Event('yecomic:sources'));
}

/** Import a `.ysrc` the user picked. Throws `ManifestError` on a bad file. */
export async function installScriptSource(file: File): Promise<InstallOutcome> {
  return installScriptBytes(await file.arrayBuffer());
}

/**
 * Install `.ysrc` bytes that did not come from a file picker (cloud restore).
 * Same validation, registration and disposal path as a picked file.
 */
export async function installScriptBytes(buffer: ArrayBuffer): Promise<InstallOutcome> {
  const outcome = await installBytes(buffer, { appVersion: await readAppVersion() });
  const existing = getSource(outcome.record.id);
  /* Upgrading replaces the registered instance; its wasm runtime is still
     alive until disposed, and a leaked sandbox holds a worker-sized chunk of
     memory for the rest of the session. */
  if (existing && existing.kind === 'script') (existing as ScriptSource).dispose();
  registerScript(outcome.record);
  announce();
  return outcome;
}

/**
 * One sentence for every install result, shared by the picker and the drop
 * handler so "it said nothing" and "it silently replaced my source" cannot
 * drift apart.
 */
export function installNotice(outcome: InstallOutcome): string {
  const { record, change, previousVersion } = outcome;
  const name = record.manifest.name;
  const version = record.manifest.version;
  if (change === 'upgraded') return `已从 ${previousVersion} 升级到 ${version}，并切到 ${name}`;
  if (change === 'replaced') return `版本号仍是 ${version}，内容已更新，并切到 ${name}`;
  if (change === 'unchanged') return `${name} 已是 ${version}，直接切到它`;
  return `已导入并切到 ${name}`;
}

export async function removeScriptSource(id: string): Promise<void> {
  await removePackage(id);
  const existing = getSource(id);
  if (existing && existing.kind === 'script') {
    (existing as ScriptSource).dispose();
    unregisterSource(id);
  }
  announce();
}
