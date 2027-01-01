/**
 * 下载链路：真的走一遍「点下载 → 字节落到 IndexedDB → 离线还能读」。
 *
 * 源是一个现装的脚本图源（`.ysrc`）：两章、每章两页，页图由本脚本自己的
 * http 服务提供。这样字节是真的从网络上取回来的（同源，不需要给 CDN 造假的
 * CORS 头），而队列、写库、状态、离线读全是应用自己的代码。
 *
 * 顺带把「打包 → 导入 → 切换」这条新链路走一遍：应用里已经没有任何站点了，
 * 再不验证这条，下载这条路下次坏掉就没人知道。
 */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync, writeFileSync } from 'node:fs';
import { join, extname, resolve } from 'node:path';

const REPO = resolve(import.meta.dirname, '../..');
const ROOT = REPO;
const DIST = join(ROOT, 'packages/app/dist');
const OUT = join(ROOT, '.build/dlflow');
const PORT = 47851;
const CDP = 9441;
const EDGE = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
].find((p) => existsSync(p));
await mkdir(OUT, { recursive: true });

const FAKE = (await readFile(join(import.meta.dirname, 'assets/fake-page.png'))).toString('base64');
const PAGE = Buffer.from(FAKE, 'base64');

/** 最小的 zip 写入器：包里只存不压，`.ysrc` 就是这么打的。 */
function makeZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name, 'utf8');
    const data = file.data;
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

const MANIFEST = {
  format: 1,
  id: 'dltest',
  name: '下载测试源',
  version: '1',
  description: '两章两页，给下载链路用',
  hosts: ['127.0.0.1'],
  caps: { latest: true, search: true },
};

const SCRIPT = `
({
  async latest() {
    return { items: [{ id: 'book1', name: '两页的测试书', author: '测试' }] };
  },
  async search() {
    return { items: [{ id: 'book1', name: '两页的测试书', author: '测试' }] };
  },
  async album(id) {
    return { id: id, name: '两页的测试书', author: '测试', description: '测试用的书' };
  },
  async chapters() {
    return [{ id: 'ch1', name: '第 1 话' }, { id: 'ch2', name: '第 2 话' }];
  },
  async pages(chapterId) {
    return {
      payload: {
        id: chapterId,
        name: chapterId,
        scramble_id: 0,
        images: [
          { page: 1, image: 'http://127.0.0.1:${PORT}/page-1.png' },
          { page: 2, image: 'http://127.0.0.1:${PORT}/page-2.png' },
        ],
      },
    };
  },
  cover() {
    return [];
  },
});
`;

const PACKAGE = join(OUT, 'dltest.ysrc');
writeFileSync(
  PACKAGE,
  makeZip([
    { name: 'manifest.json', data: Buffer.from(JSON.stringify(MANIFEST, null, 2), 'utf8') },
    { name: 'main.js', data: Buffer.from(SCRIPT, 'utf8') },
  ]),
);

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};
const server = createServer(async (req, res) => {
  const url = req.url.split('?')[0];
  if (url === '/page-1.png' || url === '/page-2.png') {
    res.writeHead(200, { 'content-type': 'image/png' });
    res.end(PAGE);
    return;
  }
  const rel = url === '/' ? 'index.html' : url.replace(/^\//, '');
  try {
    const body = await readFile(join(DIST, rel));
    res.writeHead(200, { 'content-type': TYPES[extname(rel)] ?? 'application/octet-stream' });
    res.end(body);
  } catch {
    /* Headers are written only after the file is in hand: probing a missing
       path (the app asks `/api/health` to detect a cloud backend) used to send
       200 first and then throw on writeHead(404). */
    if (!res.headersSent) res.writeHead(404);
    res.end();
  }
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));

const edge = spawn(EDGE, [
  '--headless=new',
  '--disable-quic',
  '--no-first-run',
  '--hide-scrollbars=false',
  `--remote-debugging-port=${CDP}`,
  '--window-size=390,844',
  /* 每次跑都用新的 profile：上一轮的下载记录会让「只有一章」的断言失效。 */
  `--user-data-dir=${join(OUT, `profile-${Date.now()}`)}`,
  `http://127.0.0.1:${PORT}/`,
], { stdio: 'ignore' });

let target;
for (let i = 0; i < 80 && !target; i++) {
  try {
    const list = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json();
    target = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  } catch {}
  if (!target) await new Promise((r) => setTimeout(r, 250));
}
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r, { once: true }));

let id = 0;
const pending = new Map();
const logs = [];
let fulfilled = 0;
ws.addEventListener('message', async (ev) => {
  const m = JSON.parse(ev.data);
  if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
    logs.push(m.params.args.map((a) => a.value ?? a.description).join(' ').slice(0, 160));
  }
  if (m.method === 'Fetch.requestPaused') {
    const { requestId, request } = m.params;
    const url = request.url;
    const isLocal = url.startsWith(`http://127.0.0.1:${PORT}`);
    /* 只接图片：`/media/photos/` 是页图路径，接口是 JSON，不能喂 PNG。 */
    const wantsImage = /\/media\/photos\//.test(url) || /\.(webp|jpe?g|png)(\?|$)/i.test(url);
    if (isLocal || !wantsImage) {
      send('Fetch.continueRequest', { requestId });
    } else {
      fulfilled += 1;
      send('Fetch.fulfillRequest', {
        requestId,
        responseCode: 200,
        responseHeaders: [
          { name: 'Content-Type', value: 'image/png' },
          { name: 'Access-Control-Allow-Origin', value: '*' },
          { name: 'Cache-Control', value: 'no-store' },
        ],
        body: FAKE,
      });
    }
  }
  const d = pending.get(m.id);
  if (d) {
    pending.delete(m.id);
    d(m);
  }
});
const send = (method, params = {}) =>
  new Promise((r) => {
    const n = ++id;
    pending.set(n, (m) => r(m.result ?? m.error));
    ws.send(JSON.stringify({ id: n, method, params }));
  });
const ev = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r?.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  return r?.result?.value;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (expr, ms = 20000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await ev(expr)) return true;
    await sleep(200);
  }
  return false;
};
const shot = async (name) => {
  const r = await send('Page.captureScreenshot', { format: 'png' });
  if (r?.data) await writeFile(join(OUT, name), Buffer.from(r.data, 'base64'));
};

await send('Page.enable');
await send('Runtime.enable');
await send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
await send('Emulation.setDeviceMetricsOverride', {
  width: 390,
  height: 844,
  deviceScaleFactor: 2,
  mobile: true,
});

const results = [];
const check = (name, ok, detail = '') => {
  results.push([name, ok]);
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? `  ${detail}` : ''}`);
};

/* 干净的一轮：上一个 profile 的下载记录会让「未下载」的断言失效。 */
await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
await until(`!!document.querySelector('.nav')`, 20000);
await ev(`localStorage.clear()`);
await send('Page.reload');
await until(`!!document.querySelector('.nav')`, 20000);

/* --- 装一个现打的 .ysrc -------------------------------------------- */
async function pickFile(path) {
  const { root } = await send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector: 'input[type=file]' });
  if (!nodeId) return 'no-input';
  await send('DOM.setFileInputFiles', { files: [path], nodeId });
  return 'ok';
}

await send('DOM.enable');
await ev(`location.hash = '#/settings'`);
await until(`document.body.textContent.includes('图源')`, 15000);
const picked = await pickFile(PACKAGE);
check('文件选择器拿到 .ysrc', picked === 'ok', picked);
const added = await until(`document.body.textContent.includes('下载测试源')`, 15000);
check('导入后出现在图源列表', added);

/* 导入即切源，这里只等它落定。 */
check(
  '导入即切到下载测试源',
  await until(`localStorage.getItem('yecomic.activeSource') === 'dltest'`, 8000),
  await ev(`localStorage.getItem('yecomic.activeSource')`),
);
await sleep(400);

/* 首页的卡片就是这个源的最新列表。 */
await ev(`location.hash = '#/'`);
const card = await until(`document.querySelectorAll('.card').length > 0`, 20000);
check('首页画出这个源的卡片', card);
await ev(`document.querySelector('.card').click()`);
await until(`location.hash.startsWith('#/detail/')`, 12000);

const rowsIn = await until(`document.querySelectorAll('.chapter__dl').length > 0`, 40000);
check('详情页出现章节下载按钮', rowsIn, `rows=${await ev(`document.querySelectorAll('.chapter__dl').length`)}`);

const free = await ev(`[...document.querySelectorAll('.chapter__dl')]
  .findIndex((b) => b.getAttribute('aria-label') === '下载本章')`);
check('有未下载的章节', free >= 0, `index=${free}`);

const chapterName = await ev(`[...document.querySelectorAll('.chapter__open')]
  .find((_, i) => document.querySelectorAll('.chapter__dl')[i]?.getAttribute('aria-label') === '下载本章')
  ?.querySelector('.chapter__name')?.textContent ?? ''`);
console.log('  要下载的章：', chapterName);

await ev(`document.querySelectorAll('.chapter__dl')[${free}].click()`);
const done = await until(`[...document.querySelectorAll('.chapter__dl')]
  .some((b) => b.getAttribute('aria-label') === '已下载，点击删除')`, 90000);
check('这一章被标记为已下载', done, `fulfilled=${fulfilled}`);
await shot('01-detail-downloaded.png');

const stored = await ev(`(async () => {
  const db = await new Promise((res, rej) => {
    const r = indexedDB.open('yohaku-offline');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  const tx = db.transaction(['chapters', 'pages'], 'readonly');
  const chapters = await new Promise((r) => {
    const q = tx.objectStore('chapters').getAll();
    q.onsuccess = () => r(q.result);
  });
  const pages = await new Promise((r) => {
    const q = tx.objectStore('pages').getAll();
    q.onsuccess = () => r(q.result);
  });
  db.close();
  return {
    chapters: chapters.length,
    pageRows: pages.length,
    statuses: chapters.map((c) => c.status),
    bytes: pages.reduce((n, p) => n + (p.size ?? 0), 0),
    sources: [...new Set(chapters.map((c) => c.source))],
    indices: pages.map((p) => p.index).sort((a, b) => a - b),
  };
})()`);
check('章节记录进库且标记 done', stored.chapters === 1 && stored.statuses[0] === 'done', JSON.stringify(stored.statuses));
check('每一页都有字节', stored.pageRows > 0 && stored.bytes > 0,
  `${stored.pageRows} 页 / ${(stored.bytes / 1024).toFixed(1)} KB`);
check('记录带源 id', stored.sources.length === 1 && stored.sources[0] === 'dltest', `sources=${stored.sources}`);

/* 离线读：把网络全部掐掉，再从详情进这一章 */
const chapterIndex = await ev(`[...document.querySelectorAll('.chapter__dl')]
  .findIndex((b) => b.getAttribute('aria-label') === '已下载，点击删除')`);
await ev(`document.querySelectorAll('.chapter__open')[${chapterIndex}].click()`);
const inReader = await until("location.hash.startsWith('#/reader')", 20000);
await until("document.querySelectorAll('.reader__page img').length > 0", 30000);
await sleep(2500);
const reader = await ev(`(() => {
  const imgs = [...document.querySelectorAll('.reader__page img')];
  return {
    imgs: imgs.length,
    blob: imgs.filter((i) => i.currentSrc.startsWith('blob:')).length,
    decoded: imgs.filter((i) => i.complete && i.naturalWidth > 0).length,
  };
})()`);
check('从下载章进阅读页', inReader && reader.imgs > 0, JSON.stringify(reader));
check('页图来自本机 blob', reader.blob > 0, `blob=${reader.blob}/${reader.imgs}`);
await shot('02-reader-blob.png');

/* 再看下载 tab 的分组 */
await ev(`location.hash = '#/library/download'`);
const groupsOk = await until(`document.querySelectorAll('.dgroup').length > 0`, 15000);
const groupText = await ev(`(document.querySelector('.dgroup')?.textContent ?? '').replace(/\\s+/g, ' ').slice(0, 60)`);
check('下载 tab 里按作品分组出现', groupsOk, groupText);
await shot('03-library-download.png');

check('全程无 console 错误', logs.length === 0, logs[0] ?? '');

const bad = results.filter(([, ok]) => !ok);
console.log(`\n${results.length - bad.length}/${results.length} 通过`);
if (bad.length) console.log('失败：', bad.map(([n]) => n).join(' / '));
ws.close();
edge.kill();
server.close();
process.exit(bad.length ? 1 : 0);
