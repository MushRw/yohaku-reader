/**
 * Installed script packages, on disk.
 *
 * A `.ysrc` is small (tens of KB of text plus an icon), but it is *code* and
 * it belongs with the library rather than in `localStorage`: same rule as the
 * offline store, and the same reason — a 5 MB string quota is not where a
 * source file should live.
 *
 * Only validated packages get here. `readSourcePackage` has already checked
 * the manifest, the size limits and the presence of `main.js`; this module
 * stores bytes and hands them back.
 */

import { ManifestError, compareVersions, readSourcePackage, type SourcePackage } from '@yohaku/source';

const DB_NAME = 'yohaku-sources';
const DB_VERSION = 1;
const STORE = 'packages';

export interface StoredPackage {
  id: string;
  manifest: SourcePackage['manifest'];
  code: string;
  /** Optional icon, stored as a blob so the list can show it without a URL. */
  icon?: Blob;
  installedAt: number;
  /** Package size in bytes, for the list's caption. */
  size: number;
}

/** What an import did to what was already installed under the same id. */
export type InstallChange = 'installed' | 'upgraded' | 'replaced' | 'unchanged';

export interface InstallOutcome {
  record: StoredPackage;
  change: InstallChange;
  /** Version that was installed before this import, when there was one. */
  previousVersion?: string;
}

export interface InstallOptions {
  /**
   * Running app version, for the manifest's `minApp` gate. Left out only on
   * platforms that cannot report one; then the gate is skipped rather than
   * failing every install.
   */
  appVersion?: string | null;
}

/**
 * A standalone ArrayBuffer for these bytes.
 *
 * `Uint8Array` is typed over `ArrayBufferLike` in TS 5.6, which no longer
 * counts as a `BlobPart`; copying also keeps the Blob from holding a view over
 * a larger archive.
 */
function ownBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return dbPromise;
}

function transact<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const tx = db.transaction(STORE, mode);
        const request = work(tx.objectStore(STORE));
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      }),
  );
}

/** Every installed package, oldest first. */
export async function listPackages(): Promise<StoredPackage[]> {
  try {
    const rows = await transact<StoredPackage[]>('readonly', (store) => store.getAll() as IDBRequest<StoredPackage[]>);
    return rows.sort((a, b) => a.installedAt - b.installedAt);
  } catch {
    /* A browser with IndexedDB disabled still boots: it just has no scripts. */
    return [];
  }
}

export async function getPackage(id: string): Promise<StoredPackage | undefined> {
  try {
    return await transact<StoredPackage | undefined>(
      'readonly',
      (store) => store.get(id) as IDBRequest<StoredPackage | undefined>,
    );
  } catch {
    return undefined;
  }
}

/**
 * Parse a package's bytes and store it.
 *
 * The single path every entry point uses. A file picked from the system
 * dialog, a file dropped on the window and a file handed over by the shell all
 * arrive as bytes, so none of them can skip validation or disagree with the
 * others about what "installed" means.
 *
 * Version checks live here rather than in a screen for that same reason:
 *
 *  - `minApp` is enforced against the running app, so a package built for a
 *    newer build is refused with a sentence instead of half-working.
 *  - A downgrade is refused. Re-importing an old `.ysrc` by mistake used to
 *    quietly replace the newer one; the only way back is to delete the source
 *    first, which is deliberate enough to not be an accident.
 *  - Same version with identical bytes is a no-op (reports `unchanged`).
 *    Same version with different contents replaces and reports `replaced`:
 *    the site source stamps a content digest as build metadata, so a repacked
 *    template changes the manifest even when the author version did not.
 */
export async function installBytes(
  buffer: ArrayBuffer,
  options: InstallOptions = {},
): Promise<InstallOutcome> {
  const parsed = await readSourcePackage(buffer);
  const manifest = parsed.manifest;

  if (manifest.minApp && options.appVersion) {
    const order = compareVersions(options.appVersion, manifest.minApp);
    if (order === null || order < 0) {
      throw new ManifestError(
        `这个图源需要 Yohaku ${manifest.minApp} 或更高版本（当前 ${options.appVersion}）`,
      );
    }
  }

  const existing = await getPackage(manifest.id);
  let change: InstallChange = 'installed';
  let previousVersion: string | undefined;
  if (existing) {
    previousVersion = existing.manifest.version;
    const order = compareVersions(manifest.version, existing.manifest.version);
    if (order !== null && order < 0) {
      throw new ManifestError(
        `本机已安装 ${existing.manifest.name} ${existing.manifest.version}，不能降级到 ${manifest.version}；` +
          '确实要回退请先删除这个图源再导入',
      );
    }
    const sameIcon = (existing.icon?.size ?? 0) === (parsed.icon?.bytes.length ?? 0);
    if (
      existing.code === parsed.code &&
      JSON.stringify(existing.manifest) === JSON.stringify(manifest) &&
      sameIcon
    ) {
      return { record: existing, change: 'unchanged', previousVersion };
    }
    change = order === 1 ? 'upgraded' : 'replaced';
  }

  const record: StoredPackage = {
    id: manifest.id,
    manifest,
    code: parsed.code,
    icon: parsed.icon ? new Blob([ownBuffer(parsed.icon.bytes)], { type: parsed.icon.type }) : undefined,
    installedAt: Date.now(),
    size: parsed.size,
  };
  await transact('readwrite', (store) => store.put(record));
  return { record, change, previousVersion };
}

/** Parse a file the user picked, then store it. Throws `ManifestError`. */
export async function installFile(file: File, options: InstallOptions = {}): Promise<InstallOutcome> {
  return installBytes(await file.arrayBuffer(), options);
}

export async function removePackage(id: string): Promise<void> {
  await transact('readwrite', (store) => store.delete(id));
}
