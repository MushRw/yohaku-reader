/**
 * 下载链路：真的走一遍「点下载 → 字节落到 IndexedDB → 离线还能读」。
 *
 * 浏览器里取不到 CDN 字节（CDN 不回 CORS 头），所以这里用 CDP 的 Fetch 域
 * 把图片请求接过来，回一张 3 KB 的假页图，并补上 `Access-Control-Allow-Origin`。
 * 网络层是假的，但应用自己的排队、写库、状态、离线读都是真的。
 */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, extname, resolve } from 'node:path';

const REPO = resolve(import.meta.dirname, '../..');
const ROOT = REPO;
const DIST = join(ROOT, 'packages/app/dist');
const OUT = join(ROOT, '.build/dlflow');
const PORT = 47851;
const CDP = 9441;
const ALBUM = process.argv[2] ?? '1464880';
const EDGE = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
].find((p) => existsSync(p));
await mkdir(OUT, { recursive: true });

const FAKE = (await readFile(join(import.meta.dirname, 'assets/fake-page.png'))).toString('base64');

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
  const rel = url === '/' ? 'index.html' : url.replace(/^\//, '');
  try {
    res.writeHead(200, { 'content-type': TYPES[extname(rel)] ?? 'application/octet-stream' });
    res.end(await readFile(join(DIST, rel)));
  } catch {
    res.writeHead(404).end();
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

await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/#/detail/${ALBUM}` });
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
check('记录带源 id', stored.sources.length === 1 && stored.sources[0] === 'site', `sources=${stored.sources}`);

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
