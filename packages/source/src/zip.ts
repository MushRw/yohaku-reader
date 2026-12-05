/**
 * The smallest zip reader this app needs.
 *
 * Two callers, one format family: a CBZ is a zip of images, and a `.ysrc` is
 * a zip of text. Both want the same three things — the central directory, one
 * entry's bytes, and a stable order — so the reader lives here instead of
 * inside the OPDS provider.
 *
 * Deliberately not a zip library: stored + deflate only, no encryption, no
 * zip64, no multi-disk. That covers every comic archive and every source
 * package we hand out, and it keeps this package's runtime dependency count at
 * zero. Anything outside that shape is rejected loudly rather than half-read.
 */

const EOCD_SIG = 0x06054b50;
const CENTRAL_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;

/** End of central directory is 22 bytes plus a comment of up to 64 KB. */
const EOCD_SCAN_LIMIT = 65_557;

export interface ZipEntry {
  name: string;
  /** 0 = stored, 8 = deflate. Anything else is refused by `readZipEntry`. */
  method: number;
  /** Size of the compressed bytes. */
  compressedSize: number;
  /** Uncompressed size, from the central directory. */
  size: number;
  /** Offset of the local header, from the start of the archive. */
  offset: number;
}

function readU32(view: DataView, at: number): number {
  return view.getUint32(at, true);
}

function readU16(view: DataView, at: number): number {
  return view.getUint16(at, true);
}

/**
 * The archive's table of contents.
 *
 * Scans backwards for the End Of Central Directory record: it is the only
 * structure with a fixed tail signature, so it is the one reliable anchor when
 * the archive has a comment of unknown length.
 */
export function readZipDirectory(buffer: ArrayBuffer): ZipEntry[] {
  const view = new DataView(buffer);
  const length = buffer.byteLength;

  let eocd = -1;
  for (let at = length - 22; at >= Math.max(0, length - EOCD_SCAN_LIMIT); at -= 1) {
    if (readU32(view, at) === EOCD_SIG) {
      eocd = at;
      break;
    }
  }
  if (eocd < 0) throw new Error('不是有效的 zip（找不到目录）');

  const count = readU16(view, eocd + 10);
  const cdOffset = readU32(view, eocd + 16);

  const entries: ZipEntry[] = [];
  let at = cdOffset;
  for (let i = 0; i < count; i += 1) {
    if (at + 46 > length || readU32(view, at) !== CENTRAL_SIG) break;
    const method = readU16(view, at + 10);
    const compressedSize = readU32(view, at + 20);
    const size = readU32(view, at + 24);
    const nameLength = readU16(view, at + 28);
    const extraLength = readU16(view, at + 30);
    const commentLength = readU16(view, at + 32);
    const offset = readU32(view, at + 42);
    const name = new TextDecoder('utf-8').decode(new Uint8Array(buffer, at + 46, nameLength));
    entries.push({ name, method, compressedSize, size, offset });
    at += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

/** Slice one entry's compressed bytes out of the archive. */
function entryBytes(buffer: ArrayBuffer, entry: ZipEntry): Uint8Array {
  const view = new DataView(buffer);
  if (entry.offset + 30 > buffer.byteLength) throw new Error(`zip 条目越界: ${entry.name}`);
  if (readU32(view, entry.offset) !== LOCAL_SIG) throw new Error(`zip 条目损坏: ${entry.name}`);
  const nameLength = readU16(view, entry.offset + 26);
  const extraLength = readU16(view, entry.offset + 28);
  const start = entry.offset + 30 + nameLength + extraLength;
  return new Uint8Array(buffer, start, entry.compressedSize);
}

/**
 * A fresh ArrayBuffer holding just these bytes.
 *
 * `Uint8Array` is typed over `ArrayBufferLike` in TS 5.6 and no longer counts
 * as a `BlobPart`; copying into a standalone buffer both fixes the type and
 * avoids handing `Blob` a view over a larger archive.
 */
export function ownBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
}

async function inflateRaw(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([ownBuffer(bytes)]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** One entry, decompressed. Refuses methods a comic archive never uses. */
export async function readZipEntry(buffer: ArrayBuffer, entry: ZipEntry): Promise<Uint8Array> {
  const raw = entryBytes(buffer, entry);
  if (entry.method === 0) return raw;
  if (entry.method === 8) return inflateRaw(raw);
  throw new Error(`不支持的 zip 压缩方式 ${entry.method}: ${entry.name}`);
}

/** One entry as text, for the package's `manifest.json` and `main.js`. */
export async function readZipText(buffer: ArrayBuffer, entry: ZipEntry): Promise<string> {
  return new TextDecoder('utf-8').decode(await readZipEntry(buffer, entry));
}

/** Natural order: `p2.jpg` before `p10.jpg`, which a plain sort gets wrong. */
export function naturalCompare(a: string, b: string): number {
  const split = (value: string) => value.split(/(\d+)/).filter((part) => part !== '');
  const left = split(a.toLowerCase());
  const right = split(b.toLowerCase());
  for (let i = 0; i < Math.min(left.length, right.length); i += 1) {
    const x = left[i];
    const y = right[i];
    if (x === y) continue;
    const nx = Number(x);
    const ny = Number(y);
    if (Number.isFinite(nx) && Number.isFinite(ny)) return nx - ny;
    return x < y ? -1 : 1;
  }
  return left.length - right.length;
}
