/**
 * 当前图源切换与能力降级的端到端验证。
 *
 * 起一个最小 OPDS 服务（一个 entry + 一个两页 CBZ），然后在 App 里验证：
 *   1. 添加 OPDS 后自动切换为当前源，底部导航按该源的能力重排
 *   2. 首页用该源的最新列表（能出卡片），而不是别的源的推荐位
 *   3. 点「切换」回到本地源，导航恢复 4 个 tab
 *   4. 停用一个源：行变灰；试图停用最后一个时被拒绝
 *   5. 全程 0 console 错误
 *
 *   EDGE_NO_PROXY=1 node .build/active-source-check.mjs
 */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';

const REPO = resolve(import.meta.dirname, '../..');
const ROOT = join(REPO, 'packages/app/dist');
const OUT = join(REPO, `.build/active-src-${Date.now()}`);
const PORT = 5323;
const CDP = 9393;
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const T = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };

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

const PROXY = process.env.EDGE_PROXY;
const NOPROXY = process.env.EDGE_NO_PROXY;
const edge = spawn('C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', [
  '--headless=new', `--remote-debugging-port=${CDP}`, '--remote-allow-origins=*', '--no-first-run', '--disable-gpu',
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
const navLabels = () => ev(`[...document.querySelectorAll('.nav__label')].map((n) => n.textContent).join(',')`);
const rowClick = (name, label) =>
  ev(`
    (() => {
      const row = [...document.querySelectorAll('.row')].find((r) => r.textContent.includes(${JSON.stringify(name)}));
      if (!row) return 'no-row';
      const el = [...row.querySelectorAll('button')].find((b) => (b.textContent || '').includes(${JSON.stringify(label)}));
      if (!el) return 'no-btn';
      el.click();
      return 'ok';
    })()
  `);

await send('Page.enable');
await send('Runtime.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });

await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
await until(`!!document.querySelector('.nav')`, 20000);
await ev(`localStorage.clear()`);
await send('Page.reload');
await until(`!!document.querySelector('.nav')`, 20000);

const results = [];
const check = (label, ok, extra = '') => {
  results.push([label, ok, extra]);
  console.log(`${ok ? '✓' : '✗'} ${label}${extra ? `  ${extra}` : ''}`);
};

check('启动默认是本地源', (await navLabels()) === '首页,搜索,书架,设置', `tabs=${await navLabels()}`);

/* --- 添加 OPDS，应自动切换 --------------------------------------- */
await ev(`location.hash = '#/settings'`);
await until(`document.body.textContent.includes('图源')`, 15000);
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
await sleep(250);
await ev(`[...document.querySelectorAll('button')].find((b) => b.textContent.includes('添加图源')).click()`);
await until(`document.body.textContent.includes('测试书库')`, 10000);

const activeId = await ev(`localStorage.getItem('yecomic.activeSource') ?? ''`);
check('添加后自动切换为当前源', activeId.startsWith('opds_'), `yecomic.activeSource=${activeId}`);
const tabsAfter = await navLabels();
check('导航丢掉 发现 / 搜索', tabsAfter === '首页,书架,设置', `tabs=${tabsAfter}`);
await shot('01-settings-switched');

/* --- 首页跟随当前源 ---------------------------------------------- */
await ev(`location.hash = '#/'`);
const homeCard = await until(`document.querySelectorAll('.grid .card').length > 0`, 20000);
check('首页渲染该源的最新列表', homeCard, `cards=${await ev(`document.querySelectorAll('.grid .card').length`)}`);
const title = await ev(`[...document.querySelectorAll('.card__title')].map((n) => n.textContent).join('|')`);
check('卡片来自测试书库', title.includes('两页的测试书'), `title=${title}`);
const feedTabs = await ev(`document.querySelector('.segmented')?.textContent ?? ''`);
check('推荐 tab 已隐藏（该源没有策展）', !feedTabs.includes('推荐'), `seg=${feedTabs}`);
await shot('02-home-opds');

/* --- 切回本地源 -------------------------------------------------- */
await ev(`location.hash = '#/settings'`);
await until(`document.body.textContent.includes('测试书库')`, 8000);
const clickSwitch = await rowClick('本地漫画', '切换');
const backTabs = await until(`[...document.querySelectorAll('.nav__label')].length === 4`, 8000);
check('点「切换」回到本地源', clickSwitch === 'ok' && backTabs, `click=${clickSwitch} tabs=${await navLabels()}`);
await shot('03-back-to-local');

/* --- 停用：行变灰；最后一个不许停用 ------------------------------ */
await ev(`location.hash = '#/settings'`);
await until(`document.body.textContent.includes('测试书库')`, 8000);
await ev(`
  (() => {
    const row = [...document.querySelectorAll('.row')].find((r) => r.textContent.includes('测试书库'));
    row.querySelector('[role=switch]').click();
  })()
`);
await sleep(400);
const dimmed = await ev(`
  (() => {
    const row = [...document.querySelectorAll('.row')].find((r) => r.textContent.includes('测试书库'));
    return row?.dataset.dim === 'true' && row.textContent.includes('已停用');
  })()
`);
check('停用后行变灰并标注', dimmed);
check('停用集已写入', (await ev(`localStorage.getItem('yecomic.disabledSources') ?? ''`)).includes('opds_'),
  `disabled=${await ev(`localStorage.getItem('yecomic.disabledSources') ?? ''`)}`);

/* 现在只剩下本地源可用，再停用它应当被拒绝 */
await ev(`
  (() => {
    const row = [...document.querySelectorAll('.row')].find((r) => r.textContent.includes('本地漫画'));
    row.querySelector('[role=switch]').click();
  })()
`);
await sleep(500);
const refused = await ev(`document.body.textContent.includes('至少保留一个可用的图源')`);
check('拒绝停用最后一个可用源', refused, `disabled=${await ev(`localStorage.getItem('yecomic.disabledSources') ?? ''`)}`);
await shot('04-source-rows');

/* --- 删源要问，删空之后设置还能进 -------------------------------- */

/* Two enabled sources again: "停用最后一个" is refused on purpose (just
   verified above), so the only way to reach "nothing available" is to switch
   one off while another is on, then delete the other. That is the sequence
   that used to lock the app. */
const setSwitch = (name, on) => ev(`
  (() => {
    const row = [...document.querySelectorAll('.row')].find((r) => r.textContent.includes(${JSON.stringify(name)}));
    if (!row) return 'no-row';
    const sw = row.querySelector('[role=switch]');
    if (!sw) return 'no-switch';
    const state = sw.getAttribute('aria-checked') === 'true';
    if (state !== ${on}) sw.click();
    return 'ok';
  })()
`);
await setSwitch('测试书库', true);
await sleep(300);
await setSwitch('本地漫画', false);
await sleep(300);
check('两源时允许停用其一', (await ev(`localStorage.getItem('yecomic.disabledSources') ?? ''`)).includes('local'),
  `disabled=${await ev(`localStorage.getItem('yecomic.disabledSources') ?? ''`)}`);

/* The bin sits next to the switch; tapping it by accident used to delete the
   source outright. It asks now, and cancelling has to leave the row alone. */
const askDelete = () => ev(`
  (() => {
    const row = [...document.querySelectorAll('.row')].find((r) => r.textContent.includes('测试书库'));
    if (!row) return 'no-row';
    const bin = row.querySelector('.chip--danger');
    if (!bin) return 'no-bin';
    bin.click();
    return 'ok';
  })()
`);
check('删除按钮在行里', (await askDelete()) === 'ok');
const askedFirst = await until(`!!document.querySelector('.confirm')`, 5000);
check('删除先弹确认', askedFirst);
await ev(`[...document.querySelectorAll('.confirm__actions .btn')].find((b) => b.textContent.includes('取消')).click()`);
await sleep(300);
check('取消后图源还在', await ev(`document.body.textContent.includes('测试书库')`),
  `confirm=${await ev(`!!document.querySelector('.confirm')`)}`);

await askDelete();
await until(`!!document.querySelector('.confirm')`, 5000);
await ev(`[...document.querySelectorAll('.confirm__actions .btn')].find((b) => b.textContent.includes('删除')).click()`);
await until(`!document.body.textContent.includes('测试书库')`, 8000);
check('确认后图源被删除', !(await ev(`document.body.textContent.includes('测试书库')`)));

/* Nothing enabled at all. Home has to explain that, and the notice's one
   button has to actually arrive somewhere — every route, including
   `#/settings`, used to draw the same notice, so the door opened onto itself. */
await ev(`location.hash = '#/'`);
await until(`document.body.textContent.includes('还没有可用的图源')`, 10000);
const homeText = await ev(`document.body.textContent.replace(/\\s+/g, ' ').slice(0, 160)`);
check('没有可用源时首页给出说明', homeText.includes('还没有可用的图源'), `body=${homeText}`);
await shot('05-no-source');
await ev(`[...document.querySelectorAll('button')].find((b) => b.textContent.includes('打开设置'))?.click()`);
const reachedSettings = await until(
  `document.body.textContent.includes('图源') && document.body.textContent.includes('本地漫画')`,
  8000,
);
check('说明页的「打开设置」真的进得去', reachedSettings,
  `body=${(await ev(`document.body.textContent`)).slice(0, 40)}`);
await shot('05-no-source');

await setSwitch('本地漫画', true);
await sleep(400);
check('重新启用后回到可用', (await navLabels()).includes('首页'), `tabs=${await navLabels()}`);

check('全程无 console 错误', logs.length === 0, logs.length ? logs[0].slice(0, 160) : '');

const bad = results.filter((r) => !r[1]);
console.log(`\n${results.length - bad.length}/${results.length} 通过`);
console.log(`产物: ${OUT}`);

ws.close();
edge.kill();
server.close();
process.exitCode = bad.length ? 1 : 0;
