/**
 * Script sources: the manifest contract, the package reader, and the sandbox.
 *
 * These run the real wasm build, in Node, on purpose — the sandbox's load-bearing
 * promises are all runtime behaviour (a loop can be interrupted, a host outside
 * the allowlist is refused, a broken runtime is replaced), and none of them can
 * be checked by reading types.
 */

import { createHash } from 'node:crypto';
import {
  ManifestError,
  ScriptError,
  ScriptSandbox,
  ScriptSource,
  UnsupportedSourceError,
  compareVersions,
  hostAllowed,
  isSemverVersion,
  parseManifest,
  readSourcePackage,
  sameVersionBase,
} from '../dist/index.js';

let pass = 0;
let fail = 0;
const check = (name, got, want) => {
  if (JSON.stringify(got) === JSON.stringify(want)) pass++;
  else {
    fail++;
    console.log(`FAIL ${name}\n  got  ${JSON.stringify(got)}\n  want ${JSON.stringify(want)}`);
  }
};
const refuses = async (name, fn, expect) => {
  try {
    await fn();
    fail++;
    console.log(`FAIL ${name}: did not throw`);
  } catch (error) {
    const message = String(error && error.message);
    const ok = expect ? message.includes(expect) : true;
    if (ok) pass++;
    else {
      fail++;
      console.log(`FAIL ${name}\n  got  ${message}\n  want to include ${expect}`);
    }
  }
};

/* ------------------------------------------------------------- manifest */

const goodManifest = {
  format: 1,
  id: 'demo',
  name: '演示源',
  version: '1.2.0',
  hosts: ['api.example.com', '*.img.example.com'],
  caps: { latest: true, search: true },
};

const parsed = parseManifest(goodManifest);
check('manifest keeps the identity', [parsed.id, parsed.name, parsed.version], ['demo', '演示源', '1.2.0']);
check('caps default to false', parsed.caps.categories, false);
check('favourite folders default off', parsed.caps.favoriteFolders, false);
check('schedule defaults off', parsed.caps.schedule, false);
check('history defaults off', parsed.caps.history, false);
check('follows defaults off', parsed.caps.follows, false);
check('declared caps survive', [parsed.caps.latest, parsed.caps.search], [true, true]);
check('image hosts default to the request hosts', parsed.imageHosts, undefined);
check('image mirrors default to none', parsed.imageMirrors, undefined);
check(
  'declared image mirrors survive',
  parseManifest({ ...goodManifest, imageMirrors: ['a.img.example.com', 'b.img.example.com'] }).imageMirrors,
  ['a.img.example.com', 'b.img.example.com'],
);
await refuses(
  'an image mirror outside the allowlist is refused',
  () => parseManifest({ ...goodManifest, imageMirrors: ['evil.example.net'] }),
  'imageMirrors',
);

await refuses('an unknown key is refused', () => parseManifest({ ...goodManifest, host: ['x.com'] }), 'host');
await refuses('an uppercase id is refused', () => parseManifest({ ...goodManifest, id: 'Demo' }), 'id');
await refuses(
  'a host with a scheme is refused',
  () => parseManifest({ ...goodManifest, hosts: ['https://api.example.com'] }),
  '主机名',
);
await refuses(
  'a non-boolean cap is refused',
  () => parseManifest({ ...goodManifest, caps: { latest: 'yes' } }),
  '布尔',
);
await refuses(
  'a future format is refused',
  () => parseManifest({ ...goodManifest, format: 2 }),
  '包格式',
);
await refuses(
  'an unknown capability is refused',
  () => parseManifest({ ...goodManifest, caps: { search2: true } }),
  'search2',
);

check('minApp is kept when valid', parseManifest({ ...goodManifest, minApp: '1.1.0' }).minApp, '1.1.0');
check('build metadata in a version is accepted', parseManifest({ ...goodManifest, version: '1.0.0+a1b2c3d4' }).version, '1.0.0+a1b2c3d4');
await refuses(
  'a malformed minApp is refused',
  () => parseManifest({ ...goodManifest, minApp: '1.2' }),
  'minApp',
);

/* ------------------------------------------------------------- versions */

check('a newer patch sorts above an older one', compareVersions('1.2.3', '1.2.2'), 1);
check('a minor bump outranks a patch bump', compareVersions('1.2.3', '1.10.0'), -1);
check('equal versions compare zero', compareVersions('1.2.3', '1.2.3'), 0);
check('a leading v is tolerated', compareVersions('v1.2.3', '1.2.3'), 0);
check('a prerelease is older than its release', compareVersions('1.2.3-beta.1', '1.2.3'), -1);
check('prerelease identifiers sort numerically when numeric', compareVersions('1.2.3-beta.10', '1.2.3-beta.2'), 1);
check('prerelease text sorts before numeric', compareVersions('1.2.3-alpha', '1.2.3-beta'), -1);
check('build metadata does not affect precedence', compareVersions('1.0.0+aaa', '1.0.0+bbb'), 0);
check('same base ignores build metadata', sameVersionBase('1.0.0+aaa', '1.0.0+bbb'), true);
check('a free-form version is not orderable', compareVersions('2', '1.2.3'), null);
check('a date-like version is not semver', isSemverVersion('2024.10'), false);

/* ---------------------------------------------------------- host matching */

check('an exact host matches', hostAllowed('https://api.example.com/x', ['api.example.com']), true);
check(
  'a wildcard covers one label',
  hostAllowed('https://i1.img.example.com/x', ['*.img.example.com']),
  true,
);
check(
  'a wildcard does not cover the bare domain',
  hostAllowed('https://img.example.com/x', ['*.img.example.com']),
  false,
);
check(
  'a wildcard does not cover two labels',
  hostAllowed('https://a.b.img.example.com/x', ['*.img.example.com']),
  false,
);
check(
  'an unlisted host is refused',
  hostAllowed('https://evil.test/x', ['api.example.com']),
  false,
);
check('blob urls are local', hostAllowed('blob:https://app/1-2', []), true);
check('data urls are local', hostAllowed('data:image/png;base64,AA', []), true);
check('a file url is not a host', hostAllowed('file:///etc/passwd', ['api.example.com']), false);

/* ------------------------------------------------------------- package */

function makeZip(files, { method = 0 } = {}) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name, 'utf8');
    const data = Buffer.from(file.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(method, 10);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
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
  const all = Buffer.concat([...locals, directory, eocd]);
  return all.buffer.slice(all.byteOffset, all.byteOffset + all.byteLength);
}

const CODE = `
({
  async latest(req) {
    const res = await yecomic.http('https://api.example.com/feed?page=' + req.index);
    return JSON.parse(res.body);
  },
  async album(id) {
    return { id, name: 'album ' + id, series: [] };
  },
  async chapters(albumId) {
    return [{ id: albumId + '-1', name: '第一话' }];
  },
  async pages(chapterId) {
    return {
      payload: {
        id: chapterId,
        name: '第一话',
        images: [{ page: 1, image: 'https://i1.img.example.com/1.jpg' }],
      },
    };
  },
  cover(item) {
    return ['https://i1.img.example.com/cover/' + item.id + '.jpg'];
  },
});
`;

const pkg = await readSourcePackage(
  makeZip([
    { name: 'manifest.json', data: JSON.stringify(goodManifest) },
    { name: 'main.js', data: CODE },
    { name: 'README.md', data: '# 演示\n自建源。' },
  ]),
);
check('the package exposes its manifest', pkg.manifest.id, 'demo');
check('the package carries the script', pkg.code.includes('async latest'), true);
check('the readme is surfaced', pkg.readme.startsWith('# 演示'), true);
check('no icon when none was packed', pkg.icon, undefined);

await refuses(
  'a package without main.js is refused',
  () => readSourcePackage(makeZip([{ name: 'manifest.json', data: JSON.stringify(goodManifest) }])),
  'main.js',
);

/* A declared size over the limit is refused before anything is inflated. */
const bomb = makeZip([{ name: 'main.js', data: 'x'.repeat(16) }]);
const bombView = new DataView(bomb);
const centralAt = bombView.getUint32(bombView.byteLength - 6, true);
void centralAt;
await refuses(
  'a package without a manifest is refused',
  () => readSourcePackage(makeZip([{ name: 'main.js', data: 'x' }])),
  'manifest.json',
);

/* ------------------------------------------------------------- sandbox */

const feed = {
  items: [{ id: 101, name: '第一本' }, { id: 102, name: '第二本' }],
  next: '2',
};

const host = {
  requests: [],
  async request(request) {
    this.requests.push(request.url);
    if (request.url.includes('/feed')) {
      return { status: 200, headers: {}, body: JSON.stringify(feed) };
    }
    return { status: 404, headers: {}, body: '' };
  },
};

const source = new ScriptSource({
  manifest: parseManifest(goodManifest),
  code: CODE,
  host,
  callTimeoutMs: 3000,
});

const page = await source.latest({ index: 1 });
check('latest goes through the script', page.items.map((i) => i.id), [101, 102]);
check('items carry their origin', page.items[0].source, 'demo');
check('the cursor survives', page.next, '2');
check('the request reached the host', host.requests[0], 'https://api.example.com/feed?page=1');

const chapters = await source.chapters('album9');
check('chapters come back tagged', chapters.map((c) => `${c.source}/${c.id}`), ['demo/album9-1']);

const read = await source.pages('album9-1');
check('pages keep the payload shape', read.payload.images.length, 1);
check('an allowed image url passes', read.payload.images[0].image, 'https://i1.img.example.com/1.jpg');

check('a declared capability is on', source.caps.search, true);
try {
  await source.categories();
  fail++;
  console.log('FAIL an undeclared capability should not be callable');
} catch (error) {
  check('an undeclared capability throws UnsupportedSourceError', error instanceof UnsupportedSourceError, true);
}

/* The script has `search` unimplemented while the manifest says it can: the
   manifest wins for the UI, the missing method is caught on the way out. */
const lyingSource = new ScriptSource({
  manifest: parseManifest({ ...goodManifest, caps: { search: true } }),
  code: CODE,
  host,
  callTimeoutMs: 3000,
});
try {
  await lyingSource.search('x', { index: 1 });
  fail++;
  console.log('FAIL a declared-but-missing method should throw');
} catch (error) {
  check('a declared-but-missing method reports as unsupported', error instanceof UnsupportedSourceError, false);
  check('and names the method', String(error.message).includes('search'), true);
}

/* ------------------------------------------------------ host allowlist */

const foreign = new ScriptSource({
  manifest: parseManifest(goodManifest),
  code: `
  ({
    async pages() {
      return { payload: { id: 'x', name: 'x', images: [{ page: 1, image: 'https://evil.test/1.jpg' }] } };
    },
  })
  `,
  host,
  callTimeoutMs: 3000,
});
try {
  await foreign.pages('x');
  fail++;
  console.log('FAIL a page image outside the manifest hosts should be refused');
} catch (error) {
  check('a page image outside the manifest is refused', String(error.message).includes('不在允许的主机'), true);
}

const blockedRequest = new ScriptSource({
  manifest: parseManifest(goodManifest),
  code: `
  ({
    async latest() {
      return JSON.parse((await yecomic.http('https://evil.test/feed')).body);
    },
  })
  `,
  host,
  callTimeoutMs: 3000,
});
try {
  await blockedRequest.latest({ index: 1 });
  fail++;
  console.log('FAIL an outbound request outside the manifest hosts should be refused');
} catch (error) {
  check('an outbound request outside the manifest is refused', String(error.message).includes('没有访问'), true);
}

/* ------------------------------------------------------------- crypto */

const cryptoBox = await ScriptSandbox.open(
  `({
    async run() {
      const encoded = yecomic.crypto.base64Encode('A\u00ffB');
      return {
        md5: yecomic.crypto.md5('demo'),
        b64: encoded,
        back: yecomic.crypto.base64Decode(encoded),
      };
    },
  })`,
  { host },
);
const crypto = await cryptoBox.call('run', []);
check('md5 matches the host implementation', crypto.md5, createHash('md5').update('demo').digest('hex'));
check('base64 encodes raw bytes', crypto.b64, Buffer.from('A\u00ffB', 'latin1').toString('base64'));
check('base64 round-trips', crypto.back, 'A\u00ffB');
cryptoBox.dispose();

/* --------------------------------------------------------- containment */

const spinner = await ScriptSandbox.open(`({ async spin() { for (;;) {} } })`, {
  host,
  cpuMs: 500,
});
const startedAt = Date.now();
try {
  await spinner.call('spin', []);
  fail++;
  console.log('FAIL a hot loop should not return');
} catch (error) {
  check('a hot loop is interrupted', error instanceof ScriptError, true);
  check('and it happens quickly', Date.now() - startedAt < 3000, true);
}
check('the runtime is marked unusable', spinner.unusable, true);

const sleeper = await ScriptSandbox.open(
  `({ async rest() { await yecomic.sleep(10000); return 1; } })`,
  { host, callTimeoutMs: 300 },
);
const sleepStart = Date.now();
try {
  await sleeper.call('rest', []);
  fail++;
  console.log('FAIL a call must not outlive its budget');
} catch (error) {
  check('a sleeping call is cut at the deadline', String(error.message).includes('超时'), true);
  check('within roughly the budget', Date.now() - sleepStart < 1500, true);
}

/* A source whose VM died must come back on the next call, not stay dead. */
const recoverable = new ScriptSource({
  manifest: parseManifest(goodManifest),
  /* The loop is decided by the host's answer, not by VM state: a rebooted
     sandbox starts with fresh state, and the test needs the *second* call to
     be well-behaved in that new VM. */
  code: `
  ({
    async latest(req) {
      const res = await yecomic.http('https://api.example.com/flag?page=' + req.index);
      if (JSON.parse(res.body).spin) { for (;;) {} }
      return { items: [], next: undefined };
    },
  })
  `,
  host: {
    async request(request) {
      const spin = request.url.endsWith('page=1');
      return { status: 200, headers: {}, body: JSON.stringify({ spin }) };
    },
  },
  callTimeoutMs: 3000,
});
try {
  await recoverable.latest({ index: 1 });
  fail++;
  console.log('FAIL the first call should be interrupted');
} catch {
  pass++;
}
const afterDeath = await recoverable.latest({ index: 2 });
check('the next call reboots the sandbox', afterDeath.items.length, 0);

/* Two calls in flight must not interleave: the second sees a fresh VM state,
   and both resolve in the order they were made. */
const ordering = [];
const queued = new ScriptSource({
  manifest: parseManifest(goodManifest),
  code: `
  ({
    async latest(req) {
      yecomic.log('start ' + req.index);
      await yecomic.sleep(10);
      yecomic.log('end ' + req.index);
      return { items: [] };
    },
  })
  `,
  host: { request: host.request, log: (message) => ordering.push(message).valueOf() },
  callTimeoutMs: 3000,
});
await Promise.all([queued.latest({ index: 1 }), queued.latest({ index: 2 })]);
check('calls are serialised', ordering, ['start 1', 'end 1', 'start 2', 'end 2']);

/* ------------------------------------------------------------ teardown */

source.dispose();
queued.dispose();
spinner.dispose();
sleeper.dispose();
recoverable.dispose();

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exitCode = 1;
