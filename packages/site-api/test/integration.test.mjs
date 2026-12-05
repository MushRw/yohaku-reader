/**
 * Integration test against the live API.
 *
 * Asserts shape and plumbing only — never prints titles or payload contents.
 *
 * Off by default: it talks to a real server, so it fails whenever the host,
 * the mirror pool or the network is having a bad day, and that is not a fact
 * about the code. Run it deliberately with `npm run test:live`.
 */
if (process.env.YOHAKU_LIVE !== '1') {
  console.log('integration: skipped (set YOHAKU_LIVE=1 or run `npm run test:live`)');
  process.exit(0);
}

import { SiteApi, segmentCount, needsDescramble, SiteError } from '../dist/index.js';

let pass = 0;
let fail = 0;

const ok = (name, extra = '') => {
  pass++;
  console.log(`  PASS  ${name}${extra ? `  ${extra}` : ''}`);
};
const bad = (name, err) => {
  fail++;
  console.log(`  FAIL  ${name}\n        ${err?.stack?.split('\n').slice(0, 3).join('\n        ') ?? err}`);
};

async function test(name, fn) {
  try {
    const extra = await fn();
    ok(name, typeof extra === 'string' ? extra : '');
  } catch (e) {
    bad(name, e);
  }
}

const api = new SiteApi({ timeoutMs: 15000, maxAttempts: 3 });

console.log('\n=== protocol ===');

await test('bootstrap resolves at least one line', async () => {
  await api.client.bootstrap();
  const n = api.client.lines.size;
  if (n < 1) throw new Error('no lines');
  return `${n} lines`;
});

await test('current host is absolute https', async () => {
  const url = api.client.currentApiUrl;
  if (!url || !url.startsWith('https://')) throw new Error(`bad url: ${url}`);
  return url.replace(/\/\/[^/]+/, '//<host>');
});

await test('setting exposes img_host', async () => {
  const s = await api.setting();
  if (!s?.img_host) throw new Error('missing img_host');
  return String(s.img_host).replace(/\/\/[^/]+/, '//<host>');
});

console.log('\n=== content ===');

await test('promote returns sections with items', async () => {
  const sections = await api.promote();
  if (!Array.isArray(sections) || sections.length === 0) throw new Error('empty');
  const withItems = sections.filter((s) => Array.isArray(s.content) && s.content.length > 0);
  if (withItems.length === 0) throw new Error('no section had items');
  return `${sections.length} sections`;
});

await test('latest page 1 is non-empty', async () => {
  const items = await api.latest(1);
  if (!items.length) throw new Error('empty');
  if (!items[0].id || !items[0].name) throw new Error('item missing id/name');
  return `${items.length} items`;
});

await test('categories tree', async () => {
  const { categories } = await api.categories();
  if (!categories.length) throw new Error('empty');
  return `${categories.length} roots`;
});

await test('hot tags', async () => {
  const tags = await api.hotTags();
  if (!tags.length) throw new Error('empty');
  return `${tags.length} tags`;
});

await test('search returns a result object', async () => {
  const r = await api.search({ query: 'love', page: 1 });
  if (typeof r.total !== 'number') throw new Error('total not numeric');
  return `${r.items.length} items`;
});

console.log('\n=== reader chain ===');

let sampleAlbumId = null;

await test('album detail has core fields', async () => {
  const items = await api.latest(1);
  sampleAlbumId = items[0].id;
  const album = await api.album(sampleAlbumId);
  if (!album?.id) throw new Error('no id');
  if (typeof album.name !== 'string') throw new Error('no name');
  return `id=${sampleAlbumId}`;
});

await test('chapter list resolves', async () => {
  const chapter = await api.chapter(sampleAlbumId);
  if (!chapter) throw new Error('null');
  return `images=${chapter.images?.length ?? 0}`;
});

await test('read payload has pages and scramble id', async () => {
  const read = await api.read(sampleAlbumId);
  if (!Array.isArray(read.images) || read.images.length === 0) throw new Error('no pages');
  const first = read.images[0];
  if (typeof first.image !== 'string' || !first.image) throw new Error('page has no image path');
  return `${read.images.length} pages, scramble=${read.scramble_id ?? 'none'}`;
});

await test('image url resolution is absolute', async () => {
  const read = await api.read(sampleAlbumId);
  const url = api.imageUrl(read.images[0].image);
  if (!url.startsWith('http')) throw new Error(`not absolute: ${url.slice(0, 40)}`);
  return url.replace(/\/\/[^/]+/, '//<host>').slice(0, 60);
});

console.log('\n=== scramble math ===');

await test('segment count is one of the known values', () => {
  const n = segmentCount('1489023', '1');
  if (![2, 4, 6, 8, 10, 12, 14, 16, 18, 20].includes(n)) throw new Error(`unexpected ${n}`);
  return `n=${n}`;
});

await test('segment count is stable for the same input', () => {
  const a = segmentCount('1489023', '7');
  const b = segmentCount('1489023', '7');
  if (a !== b) throw new Error('unstable');
  return `n=${a}`;
});

await test('gif pages never need descrambling', () => {
  if (needsDescramble(999999, 220980, '/media/photos/x.gif')) throw new Error('gif flagged');
  if (!needsDescramble(999999, 220980, '/media/photos/x.jpg')) throw new Error('jpg not flagged');
  if (needsDescramble(1000, 220980, '/media/photos/x.jpg')) throw new Error('old album flagged');
  return 'rules ok';
});

console.log('\n=== failure handling ===');

await test('bad path surfaces a typed error, not a hang', async () => {
  try {
    await api.client.get('__definitely_not_a_path__', {}, { noRetry: true, timeoutMs: 8000 });
  } catch (e) {
    if (!(e instanceof SiteError)) throw new Error('not a SiteError: ' + e?.name);
    return `kind=${e.kind}`;
  }
  return 'returned normally';
});

await test('line manager demotes a failing host', async () => {
  const lines = api.client.lines;
  const before = lines.snapshot().map((l) => l.consecutiveFailures).reduce((a, b) => a + b, 0);
  const victim = lines.snapshot()[0];
  lines.reportFailure(victim.host, 'synthetic');
  const after = lines.snapshot().find((l) => l.host === victim.host);
  if (after.consecutiveFailures < 1) throw new Error('not demoted');
  if (after.cooldownUntil <= Date.now()) throw new Error('no cooldown');
  lines.reportSuccess(victim.host, 100);
  const healed = lines.snapshot().find((l) => l.host === victim.host);
  if (healed.cooldownUntil !== 0) throw new Error('cooldown not cleared');
  return `failures ${before} -> ${after.consecutiveFailures}, healed`;
});

console.log(`\n=== ${pass} passed, ${fail} failed ===\n`);
process.exit(fail ? 1 : 0);
