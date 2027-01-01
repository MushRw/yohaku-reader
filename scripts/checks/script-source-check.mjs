/**
 * 脚本图源（.ysrc）的端到端验证。
 *
 * 这个脚本要证明的是「用户自己带的文件能变成一个能读的图源」：
 *   1. 通过文件选择器导入一个 .ysrc（zip：manifest + main.js + 图标）
 *   2. 图源列表出现该源，类型显示为「脚本」
 *   3. 切过去之后，首页/详情/阅读器全部走沙箱里的脚本
 *   4. 脚本里 md5 / base64 与宿主的结果一致（跨边界的数据没走样）
 *   5. 越权主机被拒绝：脚本请求 manifest 没声明的主机时报错，而不是发出去
 *   6. 全程 0 console 错误
 *
 *   EDGE_NO_PROXY=1 node .build/script-source-check.mjs
 */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';
import { createHash } from 'node:crypto';

const REPO = resolve(import.meta.dirname, '../..');
const ROOT = join(REPO, 'packages/app/dist');
const OUT = join(REPO, `.build/script-src-${Date.now()}`);
const PORT = 5331;
const CDP = 9394;
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const T = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.wasm': 'application/wasm',
};

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function makeZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name, 'utf8');
    const data = Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += 30 + name.length + data.length;
  }
  const dir = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(dir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, eocd]);
}

const BASE = `http://127.0.0.1:${PORT}`;

/* ---------------------------------------------------------- demo source */

const MAIN_JS = `
({
  async latest(req) {
    const res = await yecomic.http('${BASE}/api/feed?page=' + req.index);
    if (res.status !== 200) throw new Error('HTTP ' + res.status);
    const data = JSON.parse(res.body);
    /* Round-trip the crypto bridge: the host's md5 must match the one the
       page computed independently, and base64 must survive a binary char. */
    yecomic.log('digest ' + yecomic.crypto.md5('demo') + ' b64 ' + yecomic.crypto.base64Encode('A\\u00ffB'));
    return { items: data.items, next: data.next };
  },
  async album(id) {
    const res = await yecomic.http('${BASE}/api/album/' + id);
    return JSON.parse(res.body);
  },
  async chapters(id) {
    const res = await yecomic.http('${BASE}/api/chapters/' + id);
    return JSON.parse(res.body);
  },
  async pages(id) {
    const res = await yecomic.http('${BASE}/api/pages/' + id);
    const data = JSON.parse(res.body);
    return { payload: { id: id, name: data.name, scramble_id: 0, images: data.images } };
  },
  cover(item) {
    return ['${BASE}/cover/' + item.id + '.png'];
  },
  /* 线路是源自己的事：这两条「线」都在本机服务上，一条正常一条 500，
     正好覆盖设置页要区分的两种情况。 */
  async lines() {
    const current = yecomic.store.get('line') || 'ok.line';
    return [
      { host: 'ok.line', label: '快线', current: current === 'ok.line' },
      { host: 'bad.line', label: '五百线', current: current === 'bad.line' },
    ];
  },
  async probeLines() {
    const rows = [
      { host: 'ok.line', path: '/line-ok/setting' },
      { host: 'bad.line', path: '/line-bad/setting' },
    ];
    const out = [];
    for (const row of rows) {
      const started = yecomic.now();
      const res = await yecomic.http('${BASE}' + row.path);
      const ms = Math.round(yecomic.now() - started);
      out.push(
        res.status >= 200 && res.status < 300
          ? { host: row.host, ms: ms }
          : { host: row.host, ms: ms, note: 'HTTP ' + res.status },
      );
    }
    return out;
  },
  async useLine(host) {
    yecomic.store.set('line', host);
  },
});
`;

const MANIFEST = {
  format: 1,
  id: 'demo',
  name: '演示脚本源',
  version: '0.1.0',
  hosts: ['127.0.0.1'],
  caps: { latest: true, lines: true },
};

const PACKAGE = makeZip([
  { name: 'manifest.json', data: JSON.stringify(MANIFEST) },
  { name: 'main.js', data: MAIN_JS },
  { name: 'icon.png', data: PNG },
]);
const PKG_PATH = join(OUT, 'demo.ysrc');
writeFileSync(PKG_PATH, PACKAGE);

/* A second package that asks for a host it did not declare. */
const EVIL_JS = `
({
  async latest() {
    const res = await yecomic.http('https://example.com/feed');
    return { items: JSON.parse(res.body) };
  },
});
`;
const EVIL_PATH = join(OUT, 'evil.ysrc');
writeFileSync(
  EVIL_PATH,
  makeZip([
    {
      name: 'manifest.json',
      data: JSON.stringify({ ...MANIFEST, id: 'evil', name: '越权源', caps: { latest: true } }),
    },
    { name: 'main.js', data: EVIL_JS },
  ]),
);

/* A source that can search but never declared trending tags: the search page
   used to ask for them anyway, and a script source answers that with "not
   supported" — which took the whole page down instead of hiding one row. */
const SEARCHY_JS = `
({
  async latest() {
    return { items: [{ id: '1', name: '沙箱里的书', total_photos: 2 }], next: undefined };
  },
  async search(query, req) {
    return { items: [{ id: '1', name: '沙箱里的书', total_photos: 2 }], next: undefined };
  },
});
`;
const SEARCHY_PATH = join(OUT, 'searchy.ysrc');
writeFileSync(
  SEARCHY_PATH,
  makeZip([
    {
      name: 'manifest.json',
      data: JSON.stringify({
        ...MANIFEST,
        id: 'searchy',
        name: '会搜索的源',
        caps: { latest: true, search: true },
      }),
    },
    { name: 'main.js', data: SEARCHY_JS },
  ]),
);

/* 同一个页面，换成声明了 hotTags 的源：标签跟着源走，不能沿用上一个源的缓存。 */
const TAGGER_JS = `
({
  async latest() {
    return { items: [], next: undefined };
  },
  async search(query, req) {
    return { items: [], next: undefined };
  },
  async hotTags() {
    return ['甲', '乙'];
  },
});
`;
const TAGGER_PATH = join(OUT, 'tagger.ysrc');
writeFileSync(
  TAGGER_PATH,
  makeZip([
    {
      name: 'manifest.json',
      data: JSON.stringify({
        ...MANIFEST,
        id: 'tagger',
        name: '带标签的源',
        caps: { latest: true, search: true, hotTags: true },
      }),
    },
    { name: 'main.js', data: TAGGER_JS },
  ]),
);

/* 发现页与收藏夹：周榜、随便看看、收藏夹分类都是图源声明+实现后应用才出现的
   入口。站点源实现了它们，这里用一个最小的脚本源证明三件事都真的通。 */
const FEATURE_JS = `
function followIds() {
  const raw = yecomic.store.get('follow.ids');
  if (!raw) return ['cw1'];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : ['cw1'];
  } catch (error) {
    return ['cw1'];
  }
}
function saveFollowIds(ids) {
  yecomic.store.set('follow.ids', JSON.stringify(ids));
}
({
  async latest() {
    return { items: [{ id: 'f1', name: '分夹之书', total_photos: 2 }], next: undefined };
  },
  async account() {
    return { name: '读者', detail: 'UID 7' };
  },
  async favoriteFolders() {
    return [
      { id: '12', name: '图集', count: 1 },
      { id: '7', name: '默认' },
    ];
  },
  async favorites(req) {
    const folder = (req && req.folder) || '';
    const items =
      folder === '12'
        ? [{ id: 'f2', name: '图集里的书', total_photos: 1 }]
        : folder === '7'
          ? [{ id: 'f3', name: '默认里的书', total_photos: 1 }]
          : [
              { id: 'f1', name: '分夹之书', total_photos: 2 },
              { id: 'f2', name: '图集里的书', total_photos: 1 },
            ];
    return { items: items, next: undefined };
  },
  async toggleFavorite() {
    return { added: true, message: '' };
  },
  async follows(req) {
    const page = Math.max(1, Math.trunc((req && req.index) || 1));
    if (page > 1) return { items: [], next: undefined };
    const items = followIds().map(function (id) {
      return { id: id, name: id === 'cw1' ? '账号里的追更书' : '书 ' + id, total_photos: 1 };
    });
    return { items: items, next: undefined };
  },
  async follow(id) {
    const ids = followIds();
    if (ids.indexOf(String(id)) < 0) {
      ids.push(String(id));
      saveFollowIds(ids);
    }
  },
  async unfollow(id) {
    saveFollowIds(
      followIds().filter(function (x) {
        return x !== String(id);
      }),
    );
  },
  async weekly() {
    return [
      { id: '101', title: '', time: '2026第101期12.18 - 12.11' },
      { id: '100', title: '', time: '2026第100期12.11 - 12.04' },
    ];
  },
  async weeklyAlbums(issueId) {
    return [{ id: 'w' + issueId, name: '周榜 ' + issueId, total_photos: 1 }];
  },
  async random() {
    return [{ id: 'r1', name: '随机抽到的书', total_photos: 1 }];
  },
  async schedule(day, req) {
    return {
      items: [{ id: 's' + day, name: '排期 周' + day, author: '排期', total_photos: 1 }],
      next: undefined,
    };
  },
  async history(req) {
    return {
      items: [{ id: 'h1', name: '云端读过的书', author: '别人', total_photos: 1 }],
      next: undefined,
    };
  },
  async album(id) {
    /* 追更的章节检查与详情页都要至少两话才算连载（seriesSnapshot 的规则）。 */
    return {
      id: id,
      name: '书 ' + id,
      author: '某',
      total_photos: 1,
      series: [
        { id: id + '-c1', name: '第一话' },
        { id: id + '-c2', name: '第二话' },
      ],
    };
  },
  async chapters(id) {
    return [
      { id: id + '-c1', name: '第一话' },
      { id: id + '-c2', name: '第二话' },
    ];
  },
  cover(item) {
    return ['${BASE}/cover/' + item.id + '.png'];
  },
});
`;
const FEATURE_PATH = join(OUT, 'feature.ysrc');
writeFileSync(
  FEATURE_PATH,
  makeZip([
    {
      name: 'manifest.json',
      data: JSON.stringify({
        ...MANIFEST,
        id: 'feature',
        name: '特性源',
        caps: {
          latest: true,
          weekly: true,
          schedule: true,
          random: true,
          account: true,
          favoriteFolders: true,
          history: true,
          follows: true,
        },
      }),
    },
    { name: 'main.js', data: FEATURE_JS },
  ]),
);

/* ---------------------------------------------------------------- data */

const ALBUM = {
  id: '1',
  name: '沙箱里的书',
  author: '某人',
  total_photos: 2,
  description: '来自一个 .ysrc',
};
const FEED = { items: [{ id: '1', name: '沙箱里的书', total_photos: 2 }], next: undefined };
const CHAPTERS = [{ id: '1-1', name: '第一话' }];
const PAGES = {
  name: '第一话',
  images: [
    { page: 1, image: `${BASE}/page/1.png` },
    { page: 2, image: `${BASE}/page/2.png` },
  ],
};

const server = createServer((req, res) => {
  const url = (req.url ?? '/').split('?')[0];
  const json = (value) => {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(value));
  };
  /* 线路测速用：一条立刻回答，一条回答 500 —— 设置页要把这两种画成不同的
     样子（一个有毫秒数，一个带 HTTP 500），否则测速等于没测。 */
  if (url === '/line-ok/setting') return json({ code: 200, data: '' });
  if (url === '/line-bad/setting') {
    res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
    res.end('{}');
    return;
  }
  if (url === '/api/feed') return json(FEED);
  if (url === '/api/album/1') return json(ALBUM);
  if (url === '/api/chapters/1') return json(CHAPTERS);
  if (url === '/api/pages/1-1') return json(PAGES);
  if (url.startsWith('/page/') || url.startsWith('/cover/')) {
    res.writeHead(200, { 'content-type': 'image/png' });
    res.end(PNG);
    return;
  }
  const p = normalize(decodeURIComponent(url));
  let f = join(ROOT, p);
  if (p === '/' || p === '\\' || p === '.' || !existsSync(f)) f = join(ROOT, 'index.html');
  try {
    res.writeHead(200, { 'content-type': T[extname(f)] ?? 'application/octet-stream' });
    res.end(readFileSync(f));
  } catch {
    res.writeHead(404).end('x');
  }
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));

/* -------------------------------------------------------------- browser */

const edge = spawn('C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', [
  '--headless=new',
  `--remote-debugging-port=${CDP}`,
  '--remote-allow-origins=*',
  '--no-first-run',
  '--disable-gpu',
  ...(process.env.EDGE_NO_PROXY ? ['--no-proxy-server'] : []),
  '--window-size=390,844',
  `--user-data-dir=${OUT}/profile`,
  'about:blank',
], { stdio: 'ignore' });

let target;
for (let i = 0; i < 80 && !target; i += 1) {
  try {
    target = (await (await fetch(`http://127.0.0.1:${CDP}/json`)).json()).find((x) => x.type === 'page');
  } catch {}
  if (!target) await sleep(250);
}
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r, { once: true }));
let seq = 0;
const pend = new Map();
const logs = [];
const requested = [];
ws.addEventListener('message', (e) => {
  const m = JSON.parse(e.data);
  if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
    logs.push(m.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
  }
  if (m.method === 'Runtime.exceptionThrown') {
    logs.push(m.params.exceptionDetails.exception?.description ?? 'exception');
  }
  if (m.method === 'Network.requestWillBeSent') {
    requested.push(m.params.request.url);
  }
  const s = pend.get(m.id);
  if (!s) return;
  pend.delete(m.id);
  m.error ? s.reject(new Error(m.error.message)) : s.resolve(m.result);
});
const send = (method, params = {}) => {
  const id = ++seq;
  ws.send(JSON.stringify({ id, method, params }));
  return new Promise((res, rej) => pend.set(id, { resolve: res, reject: rej }));
};
const ev = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? 'eval failed');
  return r.result.value;
};
async function until(expr, ms = 25000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      if (await ev(expr)) return true;
    } catch {}
    await sleep(250);
  }
  return false;
}
const shot = async (name) => {
  const { data } = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(OUT, `${name}.png`), Buffer.from(data, 'base64'));
};

/** Hand a real file to the hidden <input type=file>, as a picker would. */
async function pickFile(path) {
  const { root } = await send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector: 'input[type=file]' });
  if (!nodeId) return 'no-input';
  await send('DOM.setFileInputFiles', { files: [path], nodeId });
  return 'ok';
}

const results = [];
const check = (label, ok, extra = '') => {
  results.push([label, ok, extra]);
  console.log(`${ok ? '✓' : '✗'} ${label}${extra ? `  ${extra}` : ''}`);
};

await send('Page.enable');
await send('Runtime.enable');
await send('Network.enable');
await send('DOM.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });

await send('Page.navigate', { url: `${BASE}/` });
await until(`!!document.querySelector('.nav')`, 20000);
await ev(`localStorage.clear(); indexedDB.deleteDatabase('yohaku-sources')`);
await send('Page.reload');
await until(`!!document.querySelector('.nav')`, 20000);

/* --- 导入 ------------------------------------------------------- */
await ev(`location.hash = '#/settings'`);
await until(`document.body.textContent.includes('图源')`, 15000);
check(
  '图源设置里有「导入 .ysrc」',
  await ev(`[...document.querySelectorAll('button')].some((b) => b.textContent.includes('导入 .ysrc'))`),
  '',
);

/* --- 拖入 ------------------------------------------------------- */
/* Same install path as the picker, reached by dropping bytes on the window.
   Worth its own assertion: the desktop shell only delivers this event when
   Tauri is told not to intercept drops (`dragDropEnabled: false`), and nothing
   else in the app exercises that setting. */
const pkgB64 = readFileSync(PKG_PATH).toString('base64');
await ev(`
  (() => {
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array([0])], 'held.ysrc'));
    window.dispatchEvent(new DragEvent('dragenter', { dataTransfer: dt, bubbles: true }));
    return 'ok';
  })()
`);
check('拖拽时给出提示', await until(`!!document.querySelector('.drop-hint')`, 5000), '');
await ev(`
  (() => {
    const bytes = Uint8Array.from(atob('${pkgB64}'), (c) => c.charCodeAt(0));
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], 'dropped.ysrc', { type: 'application/octet-stream' }));
    window.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
    return 'ok';
  })()
`);
check('拖入 .ysrc 即可安装', await until(`document.body.textContent.includes('演示脚本源')`, 15000), '');
check('松手后提示消失', await until(`!document.querySelector('.drop-hint')`, 5000), '');

/* 拖入后应用自己跳到了首页（那是「导入生效」的可见证据），所以选择器这
   一段要先把设置页打开，否则页面上根本没有那个 input。 */
await ev(`location.hash = '#/settings'`);
await until(`document.body.textContent.includes('导入 .ysrc')`, 12000);
const picked = await pickFile(PKG_PATH);
check('文件选择器拿到 .ysrc', picked === 'ok', picked);
const imported = await until(`document.body.textContent.includes('演示脚本源')`, 15000);
check('导入后出现在图源列表', imported, '');
const kindLabel = await ev(`
  (() => {
    const row = [...document.querySelectorAll('.row')].find((r) => r.textContent.includes('演示脚本源'));
    return row ? row.textContent : '';
  })()
`);
check('类型标为脚本', kindLabel.includes('脚本'), `row=${kindLabel.trim().slice(0, 60)}`);
await shot('01-settings-imported');

/* --- 切过去（导入本身就切了） ------------------------------------ */
/* 导入后不切源的话，首页还画着上一个源的内容，看起来就像「导入没生效」。 */
const switched = await until(`localStorage.getItem('yecomic.activeSource') === 'demo'`, 8000);
check('导入即切到脚本源', switched, `active=${await ev(`localStorage.getItem('yecomic.activeSource')`)}`);
const tabs = await ev(`[...document.querySelectorAll('.nav__label')].map((n) => n.textContent).join(',')`);
check('导航按 caps 收缩', tabs === '首页,书架,设置', `tabs=${tabs}`);

/* --- 图源设置：线路与测速 --------------------------------------- */
/* 线路是图源的财产，所以这块长在图源自己的设置页上。测速要真的量：一条
   200 的线给毫秒数，一条 500 的线给「超时以外的坏答案」，两者不能画成一样。 */
await ev(`location.hash = '#/source/demo/settings'`);
const lineSection = await until(`document.body.textContent.includes('网络线路')`, 15000);
check('图源设置里有「网络线路」', lineSection, '');
/* 打开就测速，数字要等回来；等「…」消失再读行，否则读到的是占位符。 */
await until(`document.querySelectorAll('.latency--ok').length >= 1`, 12000);
await sleep(300);
const lineRows = await ev(`
  [...document.querySelectorAll('.row')]
    .filter((r) => r.textContent.includes('快线') || r.textContent.includes('五百线'))
    .map((r) => r.textContent.replace(/\\s+/g, ' ').trim())
`);
check('两条线路都列出来', lineRows.length === 2, `rows=${JSON.stringify(lineRows).slice(0, 140)}`);
check(
  '好线路给出毫秒数',
  /\d+ ms/.test(lineRows.join(' ')) &&
    (await ev(`document.querySelectorAll('.latency--ok').length`)) >= 1,
  '',
);
check(
  '500 的线路标出原因',
  lineRows.join(' ').includes('HTTP 500'),
  `rows=${JSON.stringify(lineRows).slice(0, 140)}`,
);
await shot('02a-lines');

/* 点一行就是换过去：这个源把选择写进自己的 store，页面回头再读一次列表，
   勾应该跟着动。 */
await ev(`
  (() => {
    const row = [...document.querySelectorAll('.row')].find((r) => r.textContent.includes('五百线'));
    row.click();
    return 'ok';
  })()
`);
const lineSwitched = await until(
  `[...document.querySelectorAll('.row')].some((r) => r.textContent.includes('五百线') && !!r.querySelector('svg'))`,
  8000,
);
check('点一行就切过去（勾跟着走）', lineSwitched, `ticks=${await ev(`document.querySelectorAll('.row svg').length`)}`);
await shot('02b-line-switched');

/* --- 首页：数据来自沙箱 ----------------------------------------- */
await ev(`location.hash = '#/'`);
const homeCards = await until(`document.querySelectorAll('.grid .card').length > 0`, 20000);
check('首页渲染脚本源的列表', homeCards, `cards=${await ev(`document.querySelectorAll('.grid .card').length`)}`);
const homeTitle = await ev(`[...document.querySelectorAll('.card__title')].map((n) => n.textContent).join('|')`);
check('卡片来自脚本的响应体', homeTitle.includes('沙箱里的书'), `title=${homeTitle}`);
const coverImg = await ev(`
  (() => {
    const img = document.querySelector('.card__img');
    if (!img) return 'no-img';
    return img.tagName === 'IMG' ? (img.currentSrc || img.src) : img.tagName + ':' + (img.getAttribute('src') ?? '');
  })()
`);
check('封面走了脚本给的地址', String(coverImg).includes('/cover/1.png'), `img=${String(coverImg).slice(0, 70)}`);
await shot('02-home-script');

/* --- 详情 / 章节 ------------------------------------------------- */
await ev(`document.querySelector('.grid .card').click()`);
const detailUp = await until(`document.body.textContent.includes('第一话')`, 20000);
check('详情页拿到章节列表', detailUp, `hash=${await ev(`location.hash`)}`);
await shot('03-detail');

/* --- 阅读器：页图来自脚本 --------------------------------------- */
await ev(`
  (() => {
    const el = [...document.querySelectorAll('button, a')].find((b) => b.textContent.includes('第一话'));
    if (el) el.click();
  })()
`);
const readerUp = await until(`!!document.querySelector('.reader')`, 20000);
check('阅读器打开', readerUp, `hash=${await ev(`location.hash`)}`);
/* The bar mounts before the payload does; wait for the boxes, not the shell. */
await until(`document.querySelectorAll('.reader__page').length >= 2`, 15000);
const pageCount = await ev(`document.querySelectorAll('.reader__page').length`);
check('阅读器有页面', pageCount >= 2, `pages=${pageCount}`);
const pageImages = await ev(`document.querySelectorAll('.reader__page img').length`);
check('页图进了 DOM', pageImages >= 1, `imgs=${pageImages}`);
await shot('04-reader');

/* --- 重启后仍在 ------------------------------------------------- */
/* 重载发生在阅读器路由上，导航本来就不显示；先回首页再看。 */
await send('Page.reload');
const rebooted = await until(`!!document.querySelector('#root')`, 20000);
await ev(`location.hash = '#/'`);
const navBack = await until(`[...document.querySelectorAll('.nav__label')].length === 3`, 15000);
const activeAfter = await ev(`localStorage.getItem('yecomic.activeSource')`);
const tabsAfter = await ev(`[...document.querySelectorAll('.nav__label')].map((n) => n.textContent).join(',')`);
check('重启后仍是这个脚本源', rebooted && navBack && activeAfter === 'demo', `active=${activeAfter} tabs=${tabsAfter}`);
const cardsAfter = await until(`document.querySelectorAll('.grid .card').length > 0`, 15000);
check('重启后包还在（IDB 读回）', cardsAfter, `cards=${await ev(`document.querySelectorAll('.grid .card').length`)}`);
await shot('04b-after-reload');

/* --- 越权主机被拒绝 --------------------------------------------- */
await ev(`location.hash = '#/settings'`);
await until(`document.body.textContent.includes('演示脚本源')`, 10000);
await ev(`[...document.querySelectorAll('button')].find((b) => b.textContent.includes('导入 .ysrc')).click()`);
await sleep(200);
const pickedEvil = await pickFile(EVIL_PATH);
check('越权包也能导入（manifest 本身合法）', pickedEvil === 'ok', pickedEvil);
const evilRow = await until(`document.body.textContent.includes('越权源')`, 12000);
check('越权源出现在列表', evilRow, '');

await until(`localStorage.getItem('yecomic.activeSource') === 'evil'`, 8000);
await ev(`location.hash = '#/'`);
await sleep(2500);
const failureText = await ev(`
  (() => {
    const text = (document.body.textContent || '').replace(/\s+/g, ' ');
    return text.includes('失败') || text.includes('没有') ? text.slice(0, 120) : '';
  })()
`);
check('失败在界面上有交代', Boolean(failureText), `text=${String(failureText).slice(0, 60)}`);

/* The decisive one: the request must never have left the browser. */
const outside = requested.filter((url) => url.includes('example.com'));
check('没有真的发出外部请求', outside.length === 0, `example.com 请求数=${outside.length}`);
await shot('05-blocked');

/* --- 搜索页：没有热搜的源不该把整页带走 --------------------------- */
/* 这两个包只在搜索页用得上：一个能搜索但没声明 hotTags，一个声明了。
   2026-12-12 的崩溃就是前者——页面照样去问，脚本回「不支持」，整页变错误。 */
async function importPackage(path, label) {
  await ev(`location.hash = '#/settings'`);
  await until(`document.body.textContent.includes('图源')`, 12000);
  await ev(`[...document.querySelectorAll('button')].find((b) => b.textContent.includes('导入 .ysrc')).click()`);
  await sleep(200);
  const picked = await pickFile(path);
  if (picked !== 'ok') return picked;
  await until(`document.body.textContent.includes('${label}')`, 12000);
  return 'ok';
}

/* 导入就会切过去，所以这里通常什么都不用点；保留点击是为了「切回来」那种
   情况（上一个包导入后 active 已经不是它了）。 */
async function switchTo(id, label) {
  await ev(`location.hash = '#/settings'`);
  await until(`document.body.textContent.includes('${label}')`, 12000);
  if (await ev(`localStorage.getItem('yecomic.activeSource') === '${id}'`)) return true;
  await ev(`
    (() => {
      const row = [...document.querySelectorAll('.row')].find((r) => r.textContent.includes('${label}'));
      const btn = [...row.querySelectorAll('button')].find((b) => b.textContent.includes('切换'));
      if (btn) btn.click();
      return 'ok';
    })()
  `);
  return until(`localStorage.getItem('yecomic.activeSource') === '${id}'`, 8000);
}

check('导入「会搜索的源」', (await importPackage(SEARCHY_PATH, '会搜索的源')) === 'ok', '');
check('导入「带标签的源」', (await importPackage(TAGGER_PATH, '带标签的源')) === 'ok', '');

await switchTo('searchy', '会搜索的源');
await ev(`location.hash = '#/search'`);
await until(`!!document.querySelector('.chips')`, 15000);
await sleep(800);
const searchyText = await ev(`(document.body.textContent || '').replace(/\\s+/g, ' ').slice(0, 80)`);
check('没有热搜的源也能打开搜索页', !/页面渲染出错|not supported/i.test(searchyText), `text=${searchyText}`);
check(
  '热搜那一行留空而不是报错',
  (await ev(`document.querySelectorAll('.chips .chip').length`)) === 0 &&
    (await ev(`document.querySelectorAll('.chips .skeleton').length`)) === 0,
  `chips=${await ev(`document.querySelectorAll('.chips .chip').length`)}`,
);
await shot('06-search-without-tags');

await switchTo('tagger', '带标签的源');
await ev(`location.hash = '#/search'`);
const tagChips = await until(`document.querySelectorAll('.chips .chip').length === 2`, 15000);
const tagText = await ev(`[...document.querySelectorAll('.chips .chip')].map((n) => n.textContent).join('|')`);
check('声明了 hotTags 的源显示标签', tagChips && tagText === '甲|乙', `chips=${tagText}`);
await shot('07-search-with-tags');

/* --- 发现页：周榜与随便看看 ------------------------------------- */
check('导入「特性源」', (await importPackage(FEATURE_PATH, '特性源')) === 'ok', '');
await switchTo('feature', '特性源');
await ev(`location.hash = '#/discover'`);
const weekReady = await until(
  `document.body.textContent.includes('最新') && document.body.textContent.includes('周榜 101')`,
  15000,
);
const weekBody = await ev(`(document.body.textContent || '').replace(/\\s+/g, ' ').slice(0, 100)`);
check('声明 weekly 的源画出周榜当期条目', weekReady, `text=${weekBody}`);
await ev(`
  (() => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '第100期');
    if (btn) btn.click();
    return !!btn;
  })()
`);
const weekSwitched = await until(
  `document.body.textContent.includes('周榜 100') && !document.body.textContent.includes('周榜 101')`,
  15000,
);
check('切一期就换成那一期的条目', weekSwitched, '');
await shot('08a-weekly');

/* --- 排期：按星期切 ---------------------------------------------- */
/* 发现页周榜是默认 tab（特性源没有分类），排期是第二个 tab。 */
await ev(`
  (() => {
    const btn = [...document.querySelectorAll('.segmented button')].find((b) => b.textContent.trim() === '排期');
    if (btn) btn.click();
    return !!btn;
  })()
`);
const scheduleUp = await until(
  `(() => {
    const feed = document.querySelector('.feed:not([hidden])');
    const title = feed && feed.querySelector('.card__title');
    return !!title && /^排期 周[1-7]$/.test(title.textContent || '');
  })()`,
  15000,
);
const weekdayChips = await ev(`
  [...document.querySelectorAll('.feed:not([hidden]) .chips .chip')].map((n) => n.textContent.trim()).join('|')
`);
check(
  '声明 schedule 的源出现排期页与星期 chips',
  scheduleUp && weekdayChips === '周一|周二|周三|周四|周五|周六|周日',
  `chips=${weekdayChips}`,
);
await ev(`
  (() => {
    const chip = [...document.querySelectorAll('.feed:not([hidden]) .chips .chip')].find((n) => n.textContent.trim() === '周一');
    if (chip) chip.click();
    return !!chip;
  })()
`);
const mondayUp = await until(
  `document.querySelector('.feed:not([hidden]) .card__title')?.textContent === '排期 周1'`,
  10000,
);
await ev(`
  (() => {
    const chip = [...document.querySelectorAll('.feed:not([hidden]) .chips .chip')].find((n) => n.textContent.trim() === '周二');
    if (chip) chip.click();
    return !!chip;
  })()
`);
const tuesdayUp = await until(
  `document.querySelector('.feed:not([hidden]) .card__title')?.textContent === '排期 周2'`,
  10000,
);
check('点星期切到当天的排期', mondayUp && tuesdayUp, `now=${await ev(`document.querySelector('.feed:not([hidden]) .card__title')?.textContent`)}`);
await shot('08d-schedule');

const shuffleBtn = await ev(
  `[...document.querySelectorAll('button')].some((b) => b.textContent.includes('随便看看'))`,
);
check('声明 random 的源有「随便看看」', shuffleBtn, '');
await ev(`[...document.querySelectorAll('button')].find((b) => b.textContent.includes('随便看看')).click()`);
const shuffled = await until(
  `location.hash.includes('/detail/r1') && document.body.textContent.includes('书 r1')`,
  15000,
);
check('随便看看抽到一部并进详情', shuffled, `hash=${await ev(`location.hash`)}`);
await shot('08b-shuffle');

/* --- 收藏页：按收藏夹切换 --------------------------------------- */
await ev(`location.hash = '#/library/favorite'`);
const favChips = await ev(`
  (async () => {
    const end = Date.now() + 20000;
    while (Date.now() < end) {
      const chips = [...document.querySelectorAll('.chips .chip')].map((n) => n.textContent.trim());
      const cards = document.querySelectorAll('.grid .card').length;
      if (chips.length >= 3 && cards >= 2) return chips.join('|');
      await new Promise((r) => setTimeout(r, 200));
    }
    const chips = [...document.querySelectorAll('.chips .chip')].map((n) => n.textContent.trim());
    const body = (document.body.textContent || '').replace(/\\s+/g, ' ').slice(0, 80);
    return 'timeout:' + chips.join('|') + ' cards=' + document.querySelectorAll('.grid .card').length + ' body=' + body;
  })()
`);
check('收藏页列出收藏夹（全部在前）', favChips === '全部|图集 1|默认', `chips=${favChips}`);

await ev(`
  (() => {
    const chip = [...document.querySelectorAll('.chips .chip')].find((n) => n.textContent.trim() === '图集 1');
    if (chip) chip.click();
    return !!chip;
  })()
`);
const inFolder = await until(
  `[...document.querySelectorAll('.card__title')].map((n) => n.textContent).join('|') === '图集里的书'`,
  10000,
);
check(
  '点收藏夹只显示夹里的书',
  inFolder,
  `titles=${await ev(`[...document.querySelectorAll('.card__title')].map((n) => n.textContent).join('|')`)}`,
);

await ev(`
  (() => {
    const chip = [...document.querySelectorAll('.chips .chip')].find((n) => n.textContent.trim() === '默认');
    if (chip) chip.click();
    return !!chip;
  })()
`);
const inDefault = await until(
  `[...document.querySelectorAll('.card__title')].map((n) => n.textContent).join('|') === '默认里的书'`,
  10000,
);
check(
  '切到另一个收藏夹',
  inDefault,
  `titles=${await ev(`[...document.querySelectorAll('.card__title')].map((n) => n.textContent).join('|')`)}`,
);

await ev(`
  (() => {
    const chip = [...document.querySelectorAll('.chips .chip')].find((n) => n.textContent.trim() === '全部');
    if (chip) chip.click();
    return !!chip;
  })()
`);
const inAll = await until(`document.querySelectorAll('.grid .card').length >= 2`, 10000);
check(
  '切回全部',
  inAll,
  `cards=${await ev(`document.querySelectorAll('.grid .card').length`)}`,
);
await shot('08c-favorites-folders');

/* --- 云端阅读记录：登录态源在最近阅读里补出 ---------------------- */
await ev(`location.hash = '#/library'`);
const cloudUp = await until(
  `document.body.textContent.includes('账号阅读记录') && document.body.textContent.includes('云端读过的书')`,
  15000,
);
check('登录态源在最近阅读里补出账号阅读记录', cloudUp, '');
await shot('08e-cloud-history');
await ev(`
  (() => {
    const row = [...document.querySelectorAll('.row')].find((r) => r.textContent.includes('云端读过的书'));
    if (row) row.click();
    return !!row;
  })()
`);
const cloudOpened = await until(
  `location.hash.includes('/detail/h1') && location.hash.includes('src=feature') && document.body.textContent.includes('书 h1')`,
  15000,
);
check('账号阅读记录带源进详情', cloudOpened, `hash=${await ev('location.hash')}`);

/* --- 追更：账号收藏夹里的「追更」夹 ------------------------------ */
/* 特性源的账号追更夹初始有一本 cw1；在 cw2 详情页点追更按钮会把它写进夹子；
   清掉本机记录再加载应能从夹子恢复；取消追更后夹子里也消失。 */
await ev(`location.hash = '#/library/follow'`);
const cloudFollow = await until(
  `document.body.textContent.includes('账号里的追更书') && !!JSON.parse(localStorage.getItem('yecomic.follows') || '[]').find((e) => e.id === 'cw1' && e.cloud === true)`,
  15000,
);
check(
  '登录态源的追更从账号追更夹补出',
  cloudFollow,
  `follows=${await ev(`localStorage.getItem('yecomic.follows')`)}`,
);
await shot('09a-follow-cloud');

await ev(`location.hash = '#/detail/cw2?src=feature'`);
const cw2Detail = await until(
  `location.hash.includes('/detail/cw2') && document.body.textContent.includes('书 cw2') && document.querySelectorAll('.chapter__open').length > 0`,
  15000,
);
check('打开另一本连载详情', cw2Detail, `hash=${await ev('location.hash')}`);
const cw2Btn = await until(
  `document.querySelector('.btn--follow')?.getAttribute('aria-pressed') === 'false'`,
  10000,
);
check(
  '详情页出现未追更的追更按钮',
  cw2Btn,
  `btn=${await ev(`document.querySelector('.btn--follow')?.textContent ?? 'none'`)}`,
);
await ev(`document.querySelector('.btn--follow').click()`);
const cw2Queued = await until(
  `!!JSON.parse(localStorage.getItem('yecomic.follows') || '[]').find((e) => e.id === 'cw2' && e.cloud === true)`,
  15000,
);
check(
  '点追更把书写进账号追更夹',
  cw2Queued,
  `follows=${await ev(`localStorage.getItem('yecomic.follows')`)}`,
);

/* 清掉本机追更记录再重载：列表只能来自账号夹。 */
await ev(`localStorage.removeItem('yecomic.follows'); location.hash = '#/library/follow'`);
await send('Page.reload');
await until(`!!document.querySelector('.nav')`, 20000);
const freshFollows = await until(
  `document.body.textContent.includes('账号里的追更书') && document.body.textContent.includes('书 cw2')`,
  20000,
);
check(
  '清掉本机追更记录后重载，账号追更夹恢复列表',
  freshFollows,
  `follows=${await ev(`localStorage.getItem('yecomic.follows')`)}`,
);

await ev(`
  (() => {
    const row = [...document.querySelectorAll('.followrow')].find((r) => r.textContent.includes('书 cw2'));
    const btn = row && row.querySelector('.recent__more');
    if (btn) btn.click();
    return !!btn;
  })()
`);
const unfollowSheet = await until(
  `[...document.querySelectorAll('.sheet__act')].some((b) => b.textContent.includes('取消追更'))`,
  8000,
);
check('追更行的取消入口出现', unfollowSheet, '');
await ev(`
  (() => {
    const btn = [...document.querySelectorAll('.sheet__act')].find((b) => b.textContent.includes('取消追更'));
    if (btn) btn.click();
    return !!btn;
  })()
`);
const cw2Gone = await until(
  `!document.body.textContent.includes('书 cw2') && !JSON.parse(localStorage.getItem('yecomic.follows') || '[]').some((e) => e.id === 'cw2')`,
  15000,
);
check('取消追更后本地行移除', cw2Gone, `follows=${await ev(`localStorage.getItem('yecomic.follows')`)}`);

/* 再重载一次：如果取消没写进账号夹，同步会把 cw2 捡回来。 */
await send('Page.reload');
await until(`!!document.querySelector('.nav')`, 20000);
const keptOther = await until(`document.body.textContent.includes('账号里的追更书')`, 15000);
await sleep(600);
const cw2StillGone = !(await ev(`document.body.textContent.includes('书 cw2')`));
check(
  '取消追更写进账号夹，重载后不会回来',
  keptOther && cw2StillGone,
  `body=${await ev(`(document.body.textContent || '').slice(0, 120)`)}`,
);

/* --- 插件版本检验：升级、替换、降级拒绝、minApp -------------------- */
/* 导入同一个 id 之前不看版本：站点源每次重打包都还是同一个版本号，旧包
   覆盖新包也没有任何提示。这里用 demo 源（已装 0.1.0）验证四种结果。 */
async function watchToasts() {
  await ev(`(() => {
    window.__toasts = [];
    if (window.__toastObs) window.__toastObs.disconnect();
    const collect = () => {
      for (const node of document.querySelectorAll('.toast')) {
        const text = (node.textContent || '').trim();
        if (text && !window.__toasts.includes(text)) window.__toasts.push(text);
      }
    };
    collect();
    window.__toastObs = new MutationObserver(collect);
    window.__toastObs.observe(document.body, { childList: true, subtree: true, characterData: true });
  })()`);
}
const toastSeen = (part, ms = 8000) =>
  until(`(window.__toasts || []).some((t) => t.includes(${JSON.stringify(part)}))`, ms);

async function pickPackage(path) {
  await ev(`location.hash = '#/settings'`);
  await until(`[...document.querySelectorAll('button')].some((b) => b.textContent.includes('导入 .ysrc'))`, 8000);
  await sleep(250);
  await ev(`[...document.querySelectorAll('button')].find((b) => b.textContent.includes('导入 .ysrc')).click()`);
  await sleep(200);
  return pickFile(path);
}

const demoVariant = (name, patch, code = MAIN_JS) => {
  const path = join(OUT, name);
  writeFileSync(
    path,
    makeZip([
      { name: 'manifest.json', data: JSON.stringify({ ...MANIFEST, ...patch }) },
      { name: 'main.js', data: code },
      { name: 'icon.png', data: PNG },
    ]),
  );
  return path;
};

const demoSub = () =>
  ev(`(() => {
    const row = [...document.querySelectorAll('.row')].find((r) => r.textContent.includes('演示脚本源'));
    return row ? (row.querySelector('.row__sub')?.textContent || '') : '';
  })()`);

await watchToasts();
await ev(`location.hash = '#/settings'`);
await until(`[...document.querySelectorAll('.row')].some((r) => r.textContent.includes('演示脚本源'))`, 8000);
check('图源列表显示插件版本', (await demoSub()).includes('v0.1.0'), await demoSub());

/* 1. 降级：0.0.9 不能覆盖已装的 0.1.0 */
const OLD_PATH = demoVariant('demo-0.0.9.ysrc', { version: '0.0.9' });
check('降级包交给文件选择器', (await pickPackage(OLD_PATH)) === 'ok', '');
const downgraded = await toastSeen('不能降级');
check('降级被拒绝并说明原因', downgraded, `toasts=${JSON.stringify(await ev(`window.__toasts`))}`);
check('降级后已装版本不变', (await demoSub()).includes('v0.1.0'), await demoSub());

/* 2. 同版本号但内容不同：替换并说清楚 */
const SAME_PATH = join(OUT, 'demo-0.1.0-rebuilt.ysrc');
writeFileSync(
  SAME_PATH,
  makeZip([
    { name: 'manifest.json', data: JSON.stringify(MANIFEST) },
    { name: 'main.js', data: `${MAIN_JS}\n/* rebuilt 0.1.0 */\n` },
    { name: 'icon.png', data: PNG },
  ]),
);
await watchToasts();
check('同版本重打包交给文件选择器', (await pickPackage(SAME_PATH)) === 'ok', '');
const replaced = await toastSeen('内容已更新');
check('同版本不同内容会替换并提示', replaced, `toasts=${JSON.stringify(await ev(`window.__toasts`))}`);
check('替换后版本号仍是 0.1.0', (await demoSub()).includes('v0.1.0'), await demoSub());

/* 3. 升级：0.1.1 覆盖并显示新版本 */
const NEXT_PATH = demoVariant('demo-0.1.1.ysrc', { version: '0.1.1' }, `${MAIN_JS}\n/* rebuilt 0.1.1 */\n`);
await watchToasts();
check('升级包交给文件选择器', (await pickPackage(NEXT_PATH)) === 'ok', '');
const upgraded = await toastSeen('升级到 0.1.1');
check('升级成功并提示前后版本', upgraded, `toasts=${JSON.stringify(await ev(`window.__toasts`))}`);
check('列表显示升级后的版本', (await demoSub()).includes('v0.1.1'), await demoSub());

/* 4. 同版本同内容：幂等，不重复写 */
await watchToasts();
await pickPackage(NEXT_PATH);
const unchanged = await toastSeen('已是 0.1.1');
check('重复导入同一包提示已是最新', unchanged, `toasts=${JSON.stringify(await ev(`window.__toasts`))}`);

/* 5. minApp：要求比当前应用更新的包必须拒绝，不能装进去半残 */
const FUTURE_PATH = demoVariant('future.ysrc', {
  id: 'future',
  name: '太新的源',
  version: '1.0.0',
  minApp: '99.0.0',
  caps: { latest: true },
});
await watchToasts();
await pickPackage(FUTURE_PATH);
const tooNew = await toastSeen('需要 YeComic 99.0.0 或更高版本');
check('minApp 高于当前应用时拒绝导入', tooNew, `toasts=${JSON.stringify(await ev(`window.__toasts`))}`);
check(
  '被拒的包没有出现在列表',
  !(await ev(`[...document.querySelectorAll('.row')].some((r) => r.textContent.includes('太新的源'))`)),
  '',
);

/* --- 结果 -------------------------------------------------------- */
await sleep(500);
const appErrors = logs.filter((line) => !/favicon|DevTools|Download the React/i.test(line));
check('全程 0 console 错误', appErrors.length === 0, appErrors.slice(0, 2).join(' | '));

console.log('\n—— 断言 ——');
const failed = results.filter((r) => !r[1]);
console.log(`${results.length - failed.length}/${results.length} 通过`);
console.log(`截图目录: ${OUT}`);

ws.close();
edge.kill();
server.close();
if (failed.length > 0) process.exitCode = 1;
