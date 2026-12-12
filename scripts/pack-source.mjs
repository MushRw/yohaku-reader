/**
 * Pack a directory into a `.ysrc`.
 *
 *   node scripts/pack-source.mjs examples/demo [out.ysrc]
 *
 * A package is a zip with well-known names at the root, so packing is just
 * "zip these files"; this exists so authors do not have to guess whether the
 * archive needs a top-level folder (it does not) or which icon name is picked
 * up (icon.png / icon.jpg / icon.webp).
 *
 * Stored, not deflated: a source is a few dozen KB of text, and a plain
 * archive is inspectable with `unzip -l` when something goes wrong.
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

const dir = process.argv[2];
if (!dir) {
  console.error('用法: node scripts/pack-source.mjs <源目录> [输出.ysrc]');
  process.exit(1);
}

const root = resolve(dir);
const manifestPath = join(root, 'manifest.json');
const codePath = join(root, 'main.js');
if (!existsSync(manifestPath)) {
  console.error(`缺少 ${manifestPath}`);
  process.exit(1);
}
if (!existsSync(codePath)) {
  console.error(`缺少 ${codePath}`);
  process.exit(1);
}

/** Read and validate just enough to fail before writing the archive. */
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
if (manifest.format !== 1) {
  console.error(`manifest.format 必须是 1，实际是 ${JSON.stringify(manifest.format)}`);
  process.exit(1);
}
if (!/^[a-z0-9_-]{1,32}$/.test(String(manifest.id ?? ''))) {
  console.error('manifest.id 只能用小写字母、数字、下划线和连字符（1–32 位）');
  process.exit(1);
}

const outPath = resolve(
  process.argv[3] ?? `${basename(root)}.ysrc`,
);
mkdirSync(dirname(outPath), { recursive: true });

const files = [{ name: 'manifest.json', data: readFileSync(manifestPath) }];
files.push({ name: 'main.js', data: readFileSync(codePath) });

for (const name of ['icon.png', 'icon.jpg', 'icon.webp', 'README.md']) {
  const full = join(root, name);
  if (existsSync(full)) files.push({ name, data: readFileSync(full) });
}

/**
 * CRC-32 of a buffer, as every zip field expects it.
 *
 * Written out rather than pulled from a dependency: the archive is deliberately
 * uncompressed, so this is the only nontrivial byte-level work in the file.
 * Leaving the field at zero produces an archive that our own reader opens and
 * that every other tool (`unzip`, Explorer, Python's `zipfile`) rejects as
 * corrupt — the worst kind of "works on my machine".
 */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let value = n;
    for (let bit = 0; bit < 8; bit++) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[n] = value >>> 0;
  }
  return table;
})();

function crc32(data) {
  let value = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    value = CRC_TABLE[(value ^ data[i]) & 0xff] ^ (value >>> 8);
  }
  return (value ^ 0xffffffff) >>> 0;
}

const locals = [];
const centrals = [];
let offset = 0;
for (const file of files) {
  const name = Buffer.from(file.name, 'utf8');
  const data = file.data;
  const crc = crc32(data);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(name.length, 26);
  locals.push(local, name, data);

  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(name.length, 28);
  central.writeUInt32LE(offset, 42);
  centrals.push(central, name);
  offset += 30 + name.length + data.length;
}

const directory = Buffer.concat(centrals);
const eocd = Buffer.alloc(22);
eocd.writeUInt32LE(0x06054b50, 0);
eocd.writeUInt16LE(files.length, 8);
eocd.writeUInt16LE(files.length, 10);
eocd.writeUInt32LE(directory.length, 12);
eocd.writeUInt32LE(offset, 16);

const archive = Buffer.concat([...locals, directory, eocd]);
writeFileSync(outPath, archive);
console.log(`已打包 ${files.length} 个文件 → ${outPath}（${Math.round(archive.length / 1024)} KB）`);
for (const file of files) console.log(`  ${file.name}  ${file.data.length} 字节`);
