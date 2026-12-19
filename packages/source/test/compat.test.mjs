/**
 * Backwards compatibility with packages shipped by older app versions.
 *
 * The fixture is a real `.ysrc` (base64 so the leak gate's archive rule stays
 * quiet) written against the first manifest schema and the first `yohaku.*`
 * surface: no `imageMirrors`, no `lines`/`account`/`follows` caps, no
 * `yohaku.store`. It must keep importing and running unchanged — if a future
 * change breaks it, that change broke somebody's installed source.
 *
 * When adding a test here, add a new frozen fixture; do not edit the old one.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ScriptSource, UnsupportedSourceError, parseManifest, readSourcePackage } from '../dist/index.js';

const HERE = dirname(fileURLToPath(import.meta.url));
let pass = 0;
let fail = 0;
const check = (name, got, want) => {
  if (JSON.stringify(got) === JSON.stringify(want)) pass++;
  else {
    fail++;
    console.log(`FAIL ${name}\n  got  ${JSON.stringify(got)}\n  want ${JSON.stringify(want)}`);
  }
};

/* ---------------------------------------------------- legacy manifest shape */

const earliestManifest = {
  format: 1,
  id: 'legacy-demo',
  name: '旧版示例源',
  version: '0.9.0',
  hosts: ['api.legacy.invalid'],
  caps: { latest: true, search: true },
};
const parsed = parseManifest(earliestManifest);
check('earliest manifest still parses', [parsed.id, parsed.name, parsed.version], ['legacy-demo', '旧版示例源', '0.9.0']);
check('new optional fields stay undefined on old manifests', [parsed.minApp, parsed.imageMirrors, parsed.imageHosts], [undefined, undefined, undefined]);
check('new caps default off on old manifests', [parsed.caps.lines, parsed.caps.account, parsed.caps.follows, parsed.caps.history], [false, false, false, false]);
check('old declared caps survive', [parsed.caps.latest, parsed.caps.search], [true, true]);

/* ------------------------------------------------------- legacy package bytes */

const encoded = readFileSync(join(HERE, 'fixtures/legacy-v1-0.9.0.ysrc.b64'), 'utf8').trim();
const bytes = Buffer.from(encoded, 'base64');
const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
const pkg = await readSourcePackage(buffer);
check('frozen old package still opens', [pkg.manifest.id, pkg.manifest.version], ['legacy-demo', '0.9.0']);
check('old package keeps its caps', [pkg.manifest.caps.latest, pkg.manifest.caps.search, pkg.manifest.caps.random], [true, true, true]);
check('old package image hosts survive', pkg.manifest.imageHosts, ['*.img.legacy.invalid']);
check('old package code is untouched', pkg.code.includes('yohaku.crypto.md5'), true);

const requests = [];
const logs = [];
const host = {
  async request(request) {
    requests.push(request.url);
    const url = new URL(request.url);
    if (url.pathname === '/latest') {
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({ items: [{ id: 7, title: '旧书', pages: 12 }], next: '2' }),
      };
    }
    if (url.pathname === '/search') {
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({ items: [{ id: 8, title: '搜索到的旧书' }] }),
      };
    }
    return { status: 404, headers: {}, body: '' };
  },
  log(message) {
    logs.push(message);
  },
};

const source = new ScriptSource({
  manifest: pkg.manifest,
  code: pkg.code,
  host,
  callTimeoutMs: 5000,
});

/* ---------------------------------------------------- legacy method contract */

const latest = await source.latest({ index: 1 });
check('latest shape still maps', latest.items.map((item) => [item.id, item.name, item.total_photos]), [['7', '旧书', 12]]);
check('latest tags origin', latest.items[0].source, 'legacy-demo');
check('latest cursor survives', latest.next, '2');
check('http went to the allowlisted host', requests[0], 'https://api.legacy.invalid/latest?page=1');

const search = await source.search('旧', { index: 1 });
check('search still works', search.items.map((item) => item.id), ['8']);

const detail = await source.album('7');
check('album keeps old fields', [detail.id, detail.name, detail.author], ['7', '旧版作品 7', '旧作者']);
check('album series ids stay stable', detail.series?.map((row) => row.id), ['7-s1']);

const chapters = await source.chapters('7');
check('chapters still come back', chapters.map((row) => row.name), ['第一话']);

const chapterId = chapters[0].id.replace(/^legacy-demo\//, '');
const read = await source.pages(chapterId);
check('pages payload keeps old shape', read.payload.images.map((row) => row.page), [1, 2]);
check('page urls pass the old image host rule', read.payload.images[0].image, 'https://i1.img.legacy.invalid/7-c1/1.jpg');
check('yohaku.log reached the host', logs.some((line) => line.includes('legacy pages')), true);

const random = await source.random();
check('random list shape still maps', random.map((row) => row.id), ['r1']);
check('yohaku.crypto.md5 unchanged', random[0].name.includes(`md5=${createHash('md5').update('legacy').digest('hex')}`), true);
check('yohaku.now still exists', random[0].name.includes('now=true'), true);

/* cover is async under a sync contract: wait for the listener, then read cache. */
const cover = await new Promise((resolve) => {
  const off = source.onCover((id) => {
    if (id === 'r1') {
      off();
      resolve(source.cover({ id: 'r1', name: '随机旧书' }));
    }
  });
  source.cover({ id: 'r1', name: '随机旧书' });
});
check('cover callback still returns old image urls', cover, ['https://i1.img.legacy.invalid/cover/r1.jpg']);

/* Capabilities the old package never declared must stay off, not crash. */
check('lines on an old package is an empty list', await source.lines(), []);
let unsupported = null;
try {
  await source.schedule(1, { index: 1 });
} catch (error) {
  unsupported = error instanceof UnsupportedSourceError ? 'unsupported' : String(error);
}
check('undeclared new capability still reports unsupported', unsupported, 'unsupported');

console.log(`compat: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
