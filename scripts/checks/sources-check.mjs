/**
 * 图源框架端到端验证。
 *
 * 起一个最小 OPDS 服务（一个 entry + 一个两页 CBZ），在 App 里走完：
 *   设置 → 图源 → 添加 → 浏览 → 详情 → 阅读
 * 同时确认默认的本地文件夹源还在（应用已经不内置任何站点）。
 *
 *   EDGE_NO_PROXY=1 node .build/sources-check.mjs
 */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';

const REPO = resolve(import.meta.dirname, '../..');
const ROOT = join(REPO, 'packages/app/dist');
const OUT = join(REPO, `.build/sources-${Date.now()}`);
const PORT = 5322;
const CDP = 9392;
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const T = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

/* ---------------------------------------------------------------- OPDS */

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

const CBZ = makeZip([
  { name: '001.png', data: PNG },
  { name: '002.png', data: PNG },
]);

const FEED = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>urn:uuid:test</id>
  <title>测试书库</title>
  <link rel="self" href="/opds"/>
  <entry>
    <title>两页的测试书</title>
    <id>urn:uuid:book-1</id>
    <author><name>某人</name></author>
    <link rel="http://opds-spec.org/image" href="/cover.png" type="image/png"/>
    <link rel="http://opds-spec.org/acquisition" href="/book.cbz" type="application/vnd.comicbook+zip"/>
  </entry>
</feed>`;

const server = createServer((req, res) => {
  const url = (req.url ?? '/').split('?')[0];
  if (url === '/opds') {
    res.writeHead(200, { 'content-type': 'application/atom+xml; charset=utf-8' });
    res.end(FEED);
    return;
  }
  if (url === '/book.cbz') {
    res.writeHead(200, { 'content-type': 'application/vnd.comicbook+zip' });
    res.end(CBZ);
    return;
  }
  if (url === '/cover.png') {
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

/* ---------------------------------------------------------------- CDP */

const PROXY = process.env.EDGE_PROXY;
const NOPROXY = process.env.EDGE_NO_PROXY;
const edge = spawn('C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', [
  '--headless=new', `--remote-debugging-port=${CDP}`, '--remote-allow-origins=*', '--no-first-run',
  '--disable-gpu',
  ...(PROXY ? [`--proxy-server=${PROXY}`, '--proxy-bypass-list=127.0.0.1;localhost'] : NOPROXY ? ['--no-proxy-server'] : []),
  '--window-size=390,844', `--user-data-dir=${OUT}/profile`, 'about:blank',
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
ws.addEventListener('message', (e) => {
  const m = JSON.parse(e.data);
  if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
    logs.push(m.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
  }
  if (m.method === 'Runtime.exceptionThrown') {
    logs.push(m.params.exceptionDetails.exception?.description ?? 'exception');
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

await send('Page.enable');
await send('Runtime.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });

const results = [];
const check = (name, ok, detail = '') => {
  results.push([name, ok]);
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? `  ${detail}` : ''}`);
};

await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
await until(`!!document.querySelector('.nav')`, 20000);
await ev(`localStorage.clear()`);
await send('Page.reload');
await until(`!!document.querySelector('.nav')`, 20000);

/* 1. 没有站点也要有默认源 */
check('应用启动，底部导航在', await ev(`!!document.querySelector('.nav')`),
  await ev(`[...document.querySelectorAll('.nav__item')].map((n) => n.textContent.trim()).join(',')`));

/* 2. 设置页 → 图源 */
await ev(`location.hash = '#/settings'`);
const hasSection = await until(`document.body.textContent.includes('图源')`, 15000);
check('设置页出现「图源」', hasSection);
check('默认的本地漫画源在列表里',
  await until(`document.body.textContent.includes('本地漫画')`, 10000));
await shot('01-settings');

/* 3. 表单添加 */
await ev(`[...document.querySelectorAll('button')].find((b) => b.textContent.includes('添加')).click()`);
await until(`document.querySelectorAll('.field').length === 4`, 8000);
await ev(`
  (() => {
    const set = (el, v) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const f = [...document.querySelectorAll('.field')];
    set(f[0], '测试书库');
    set(f[1], 'http://127.0.0.1:${PORT}/opds');
  })()
`);
await sleep(300);
await ev(`[...document.querySelectorAll('button')].find((b) => b.textContent.includes('添加图源')).click()`);
const added = await until(`document.body.textContent.includes('测试书库')`, 10000);
check('添加 OPDS 源', added);
const stored = await ev(`localStorage.getItem('yecomic.sources')`);
check('添加的源写进了存储', Boolean(stored) && stored.includes('测试书库') && stored.includes('opds'),
  String(stored).slice(0, 120));
await shot('02-added');

/* 4. 浏览该源 */
await ev(`
  (() => {
    const rows = [...document.querySelectorAll('.row')];
    const row = rows.find((r) => r.textContent.includes('测试书库'));
    row.querySelector('button').click();
  })()
`);
const inFeed = await until(`location.hash.startsWith('#/source/')`, 8000);
const hasCard = await until(`document.querySelectorAll('.card').length > 0`, 15000);
check('进入源浏览页并画出卡片', inFeed && hasCard,
  `cards=${await ev(`document.querySelectorAll('.card').length`)}`);
check('卡片来自 OPDS 的 entry', (await ev(`[...document.querySelectorAll('.card__title')].map((n) => n.textContent).join(' | ')`)).includes('两页的测试书'));
await shot('03-feed');

/* 5. 详情 */
await ev(`document.querySelector('.card').click()`);
const inDetail = await until(`location.hash.startsWith('#/detail/')`, 8000);
const heroName = await ev(`document.querySelector('.hero__title, h1, .detail__title')?.textContent ?? ''`);
check('进入详情', inDetail && heroName.includes('两页的测试书'), `${await ev('location.hash')} ${heroName}`);
await sleep(800);
await shot('04-detail');

/* 6. 阅读 */
const opened = await until(`!!document.querySelector('.btn--primary')`, 8000);
if (opened) {
  await ev(`document.querySelector('.btn--primary').click()`);
}
const inReader = await until(`location.hash.startsWith('#/reader/')`, 12000);
const pageBoxes = await until(`document.querySelectorAll('.reader__page').length >= 2`, 25000);
check('进入阅读页', inReader);
check('CBZ 的两页都在', pageBoxes,
  `页盒=${await ev(`document.querySelectorAll('.reader__page').length`)}`);
await sleep(2500);
check('页图真的解码了', (await ev(`[...document.querySelectorAll('.reader__page img')]
  .filter((i) => i.complete && i.naturalWidth > 0).length`)) > 0);
await shot('05-reader');

const appErrors = logs.filter((line) => !/favicon|DevTools|Download the React/i.test(line));
check('全程 0 console 错误', appErrors.length === 0, appErrors.slice(0, 2).join(' | '));

const bad = results.filter(([, ok]) => !ok);
console.log(`\n${results.length - bad.length}/${results.length} 通过`);
if (bad.length) console.log('失败：', bad.map(([n]) => n).join(' / '));
console.log(`产物: ${OUT}`);

ws.close();
edge.kill();
server.close();
process.exit(bad.length ? 1 : 0);
