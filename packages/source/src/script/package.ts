/**
 * Reading a `.ysrc` file.
 *
 * A package is a zip with three well-known names at its root:
 *
 *   manifest.json   required — identity, capabilities, host allowlist
 *   main.js         required — the script, evaluated in the sandbox
 *   icon.png        optional — shown in the source list
 *   README.md       optional — shown on the import screen
 *
 * Zip rather than a header-in-a-JS-file because an icon is binary, and because
 * "which fields are metadata and which are code" should not depend on parsing
 * past a comment. The reader is the same one that opens CBZs.
 *
 * Sizes are checked against the *declared uncompressed* size before inflating,
 * so a small file cannot expand into memory: a 512 KB limit on `main.js` is a
 * limit on what we allocate, not on what the archive claims to compress to.
 */

import { LIMITS, ManifestError, parseManifest, type SourceManifest } from './manifest.js';
import { readZipDirectory, readZipEntry, readZipText, type ZipEntry } from '../zip.js';

export interface SourcePackage {
  manifest: SourceManifest;
  /** The script, as text. Never executed here. */
  code: string;
  /** Optional square icon; the caller turns it into a blob URL. */
  icon?: { bytes: Uint8Array; type: string };
  /** Optional markdown, shown before install. */
  readme?: string;
  /** Size of the whole package, for the source list. */
  size: number;
}

const ICON_TYPES: Record<string, string> = {
  'icon.png': 'image/png',
  'icon.jpg': 'image/jpeg',
  'icon.jpeg': 'image/jpeg',
  'icon.webp': 'image/webp',
};

/** Case-insensitive lookup at the archive root only. */
function find(entries: ZipEntry[], name: string): ZipEntry | undefined {
  const wanted = name.toLowerCase();
  return entries.find((entry) => {
    if (entry.name.startsWith('__MACOSX/')) return false;
    const base = entry.name.replace(/^\.\//, '');
    if (base.includes('/')) return false;
    return base.toLowerCase() === wanted;
  });
}

function guard(entry: ZipEntry, limit: number, label: string): void {
  if (entry.size > limit) {
    throw new ManifestError(`${label} 太大（${Math.round(entry.size / 1024)} KB，上限 ${Math.round(limit / 1024)} KB）`);
  }
}

/** Parse a package. Throws `ManifestError` with a sentence the import screen can show. */
export async function readSourcePackage(buffer: ArrayBuffer): Promise<SourcePackage> {
  const entries = readZipDirectory(buffer);

  const manifestEntry = find(entries, 'manifest.json');
  if (!manifestEntry) throw new ManifestError('包里没有 manifest.json');
  const codeEntry = find(entries, 'main.js');
  if (!codeEntry) throw new ManifestError('包里没有 main.js');

  guard(manifestEntry, LIMITS.manifestBytes, 'manifest.json');
  guard(codeEntry, LIMITS.codeBytes, 'main.js');

  let raw: unknown;
  try {
    raw = JSON.parse(await readZipText(buffer, manifestEntry));
  } catch (error) {
    if (error instanceof ManifestError) throw error;
    throw new ManifestError('manifest.json 不是合法的 JSON');
  }
  const manifest = parseManifest(raw);

  const code = await readZipText(buffer, codeEntry);
  if (!code.trim()) throw new ManifestError('main.js 是空的');

  const iconEntry = entries.find((entry) => {
    if (entry.name.startsWith('__MACOSX/')) return false;
    return ICON_TYPES[entry.name.replace(/^\.\//, '').toLowerCase()] !== undefined;
  });
  let icon: SourcePackage['icon'];
  if (iconEntry) {
    guard(iconEntry, LIMITS.iconBytes, '图标');
    const name = iconEntry.name.replace(/^\.\//, '').toLowerCase();
    icon = { bytes: await readZipEntry(buffer, iconEntry), type: ICON_TYPES[name] ?? 'image/png' };
  }

  const readmeEntry = find(entries, 'readme.md');
  if (readmeEntry && readmeEntry.size <= LIMITS.readmeBytes) {
    const readme = await readZipText(buffer, readmeEntry);
    if (readme.trim()) {
      return { manifest, code, icon, readme, size: buffer.byteLength };
    }
  }

  return { manifest, code, icon, size: buffer.byteLength };
}
