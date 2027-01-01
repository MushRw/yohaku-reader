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

import { ManifestError, compareVersions, readSourcePackage, type SourcePackage } from '@yecomic/source';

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
  /**
   * The original `.ysrc` bytes, when they came from an import/cloud download.
   * Keeping them makes cloud upload byte-for-byte, including any optional
   * README; older records lack the field and `packageBytes()` rebuilds an
   * equivalent archive from the fields above.
   */
  bytes?: ArrayBuffer;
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
        `这个图源需要 YeComic ${manifest.minApp} 或更高版本（当前 ${options.appVersion}）`,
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
    bytes: ownBuffer(new Uint8Array(buffer)),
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


/* ------------------------------------------------------------------ */
/* Raw archive for cloud upload                                        */
/* ------------------------------------------------------------------ */

/**
 * Stored (uncompressed) zip of a few root files, matching what
 * `scripts/pack-source.mjs` writes. Only used for records installed before
 * `bytes` was kept: rebuilding loses the optional README, nothing else.
 */
function storedZip(files: Array<{ name: string; data: Uint8Array }>): ArrayBuffer {
  const enc = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const file of files) {
    const name = enc.encode(file.name);
    const data = file.data;
    const crc = crc32(data);
    const local = new Uint8Array(30);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, name.length, true);
    locals.push(local, name, data);

    const central = new Uint8Array(46);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    centrals.push(central, name);
    offset += 30 + name.length + data.length;
  }
  const dirSize = centrals.reduce((total, part) => total + part.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, dirSize, true);
  ev.setUint32(16, offset, true);

  const out = new Uint8Array(offset + dirSize + 22);
  let at = 0;
  for (const part of [...locals, ...centrals, eocd]) {
    out.set(part, at);
    at += part.length;
  }
  return out.buffer;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let value = n;
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[n] = value >>> 0;
  }
  return table;
})();

function crc32(data: Uint8Array): number {
  let value = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) value = CRC_TABLE[(value ^ data[i]) & 0xff] ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}

/** The bytes to upload for a stored package, including pre-`bytes` records. */
export async function packageBytes(record: StoredPackage): Promise<ArrayBuffer> {
  if (record.bytes && record.bytes.byteLength > 0) return record.bytes;
  const enc = new TextEncoder();
  const files: Array<{ name: string; data: Uint8Array }> = [
    { name: 'manifest.json', data: enc.encode(`${JSON.stringify(record.manifest)}\n`) },
    { name: 'main.js', data: enc.encode(record.code) },
  ];
  if (record.icon && record.icon.size > 0) {
    const ext = record.icon.type === 'image/png' ? 'png' : record.icon.type === 'image/webp' ? 'webp' : 'jpg';
    files.push({ name: `icon.${ext}`, data: new Uint8Array(await record.icon.arrayBuffer()) });
  }
  return storedZip(files);
}
