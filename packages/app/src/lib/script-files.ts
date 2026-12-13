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

import { readSourcePackage, type SourcePackage } from '@yohaku/source';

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
 */
export async function installBytes(buffer: ArrayBuffer): Promise<StoredPackage> {
  const parsed = await readSourcePackage(buffer);
  const record: StoredPackage = {
    id: parsed.manifest.id,
    manifest: parsed.manifest,
    code: parsed.code,
    icon: parsed.icon ? new Blob([ownBuffer(parsed.icon.bytes)], { type: parsed.icon.type }) : undefined,
    installedAt: Date.now(),
    size: parsed.size,
  };
  await transact('readwrite', (store) => store.put(record));
  return record;
}

/** Parse a file the user picked, then store it. Throws `ManifestError`. */
export async function installFile(file: File): Promise<StoredPackage> {
  return installBytes(await file.arrayBuffer());
}

export async function removePackage(id: string): Promise<void> {
  await transact('readwrite', (store) => store.delete(id));
}
