/**
 * 追更提醒实机验证。
 *
 *   - 只浏览详情不追更；读一章才进列表
 *   - 首次检查建立基准（不把已有的 17 章报成新章）
 *   - 章节从 17 变成 19 时，书架显示 +2、底部 tab 亮红点
 *   - 打开详情即「已看到」：徽标清零
 *   - 取消追更回到空态
 *
 *   EDGE_NO_PROXY=1 node .build/follows-check.mjs
 */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';

const REPO = resolve(import.meta.dirname, '../..');
const ROOT = join(REPO, 'packages/app/dist');
const OUT = join(REPO, `.build/follows-${Date.now()}`);
const PORT = 5321;
const CDP = 9391;
const ALBUM = '1464880'; // 窺探未來的代價, 17 chapters
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const T = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };

const server = createServer((req, res) => {
  const p = normalize(decodeURIComponent((req.url ?? '/').split('?')[0]));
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
ws.addEventListener('message', (e) => {
  const m = JSON.parse(e.data);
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
const ev = async (expression) => (await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })).result.value;
async function until(expr, ms = 25000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await ev(expr)) return true;
    await sleep(250);
  }
  return false;
}
const shot = async (name) => {
  const { data } = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(OUT, `${name}.png`), Buffer.from(data, 'base64'));
};
const follows = () => ev(`JSON.stringify(JSON.parse(localStorage.getItem('yohaku.follows') || '[]'))`);
const rows = () => ev(`JSON.stringify([...document.querySelectorAll('.followrow .row__label')].map((n) => n.textContent))`);

await send('Page.enable');
await send('Runtime.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });

/* 干净起步 */
await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
await until(`!!document.querySelector('.nav')`, 20000);
await ev(`localStorage.clear()`);
console.log('已清空本地存储');

/* 1. 只浏览详情，不该追更 */
await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/#/detail/${ALBUM}` });
let ok = await until(`document.querySelectorAll('.chapter__open').length > 0`, 30000);
console.log(`详情章节列表: ${ok ? '✓' : '✗'}`);
const chapterCount = await ev(`document.querySelectorAll('.chapter__open').length`);
console.log(`章节数: ${chapterCount}（基准取实际值）`);
await sleep(1500);
console.log(`浏览详情后的追更列表: ${await follows()} ${(await ev(`localStorage.getItem('yohaku.follows') === null`)) ? '✓ 未追更' : '✗ 不该创建'}`);

/* 2. 读第一章 → 进追更 */
await ev(`document.querySelector('.chapter__open').click()`);
ok = await until(`location.hash.startsWith('#/reader/')`, 10000);
console.log(`\n点第一章: ${ok ? '✓' : '✗'} ${await ev('location.hash')}`);
ok = await until(`!!localStorage.getItem('yohaku.follows')`, 30000);
console.log(`阅读后出现追更条目: ${ok ? '✓' : '✗'}`);
console.log(`  ${await follows()}`);
/* 让阅读页的首屏请求先跑完：脚本能立刻跳走，真人是读完一章才回书架。 */
await sleep(3000);
await shot('01-reader');

/* 3. 书架追更 tab */
await ev(`location.hash = '#/library/follow'`);
ok = await until(`document.querySelectorAll('.followrow').length > 0`, 15000);
console.log(`\n追更列表: ${ok ? '✓' : '✗'}  ${await rows()}`);
await shot('02-follow-fresh');

/* 首次检查：把当前章节数当基准，不该出现「新增 N 章」 */
ok = await until(`new RegExp('共 ' + ${chapterCount} + ' 章').test(document.body.textContent || '')`, 20000);
console.log(`首次检查建立基准（共 ${chapterCount} 章）: ${ok ? '✓' : '✗'}`);
console.log(`  行文本: ${await rows()}`);
console.log(`  新章徽标: ${await ev(`document.querySelectorAll('.follow__badge').length`)}（应为 0）`);
const albumReqs = await ev(`JSON.stringify(performance.getEntriesByType('resource').map((r) => r.name).filter((n) => /album/i.test(n)))`);
console.log(`  album 资源请求: ${albumReqs}`);
console.log(`  checkedAt: ${await ev(`(JSON.parse(localStorage.getItem('yohaku.follows')||'[{}]')[0]||{}).checkedAt`)}`);
await shot('03-follow-baseline');

/* 手动检查按钮：区分「effect 没跑」和「检查失败」 */
const hasBar = await ev(`!!document.querySelector('.followbar__act')`);
if (hasBar) {
  await ev(`document.querySelector('.followbar__act').click()`);
  await sleep(4000);
  console.log(`手动检查后: ${await rows()}`);
  console.log(`  toast: ${await ev(`document.querySelector('.toast')?.textContent ?? ''`)}`);
  console.log(`  checkedAt: ${await ev(`(JSON.parse(localStorage.getItem('yohaku.follows')||'[{}]')[0]||{}).checkedAt`)}`);
}

/* 4. 伪造两章更新：把已知总数改小 2，清掉检查时间，重载 */
await ev(`(() => {
  const list = JSON.parse(localStorage.getItem('yohaku.follows') || '[]');
  for (const e of list) { e.total = Math.max(1, e.total - 2); e.checkedAt = 0; }
  localStorage.setItem('yohaku.follows', JSON.stringify(list));
})()`);
console.log(`  伪造后: ${await follows()}`);
/* 同文档的 hash 导航不会重新加载页面，内存里的 cache 会盖掉刚改的 total，
   所以这里必须整页重载。 */
await ev(`location.reload()`);
await sleep(1200);
ok = await until(`document.querySelectorAll('.follow__badge').length > 0`, 25000);
console.log(`\n自动检查出结果: ${ok ? '✓' : '✗'}`);
if (!ok) {
  /* 自动检查没成，手动按钮必须能补上——这也是失败条目不写 checkedAt 的意义。 */
  await ev(`document.querySelector('.followbar__act')?.click()`);
  await sleep(6000);
  console.log(`  手动检查后: ${await rows()}  徽标=${await ev(`document.querySelector('.follow__badge')?.textContent ?? '-'`)}`);
  console.log(`  条目: ${await follows()}`);
}
ok = await ev(`document.querySelectorAll('.follow__badge').length > 0`);
console.log(`\n发现新章: ${ok ? '✓' : '✗'}  徽标=${await ev(`document.querySelector('.follow__badge')?.textContent ?? '-'`)}`);
console.log(`  行文本: ${await rows()}`);
const tabBadge = await ev(`document.querySelector('.nav__badge')?.textContent ?? ''`);
console.log(`  底部 tab 红点: ${tabBadge === '2' ? '✓ 2' : `✗ "${tabBadge}"`}`);
await shot('04-follow-new');

/* 5. 打开详情 → 提醒清零 */
await ev(`document.querySelector('.followrow .row').click()`);
ok = await until(`location.hash.startsWith('#/detail/')`, 10000);
console.log(`\n点追更行进详情: ${ok ? '✓' : '✗'} ${await ev('location.hash')}`);
await until(`document.querySelectorAll('.chapter__open').length > 0`, 25000);
await sleep(1200);
await ev(`history.back()`);
ok = await until(`location.hash.startsWith('#/library/follow')`, 10000);
await until(`document.querySelectorAll('.followrow').length > 0`, 10000);
await sleep(600);
const badgeAfter = await ev(`document.querySelectorAll('.follow__badge').length`);
const tabAfter = await ev(`document.querySelector('.nav__badge')?.textContent ?? ''`);
console.log(`返回后徽标: ${badgeAfter === 0 ? '✓ 已清零' : `✗ 还剩 ${badgeAfter}`}，tab=${tabAfter || '无'} ${tabAfter === '' ? '✓' : '✗'}`);
console.log(`  行文本: ${await rows()}`);
await shot('05-follow-seen');

/* 6. 桌面宽度（列表还在） */
await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
await sleep(900);
await shot('06-desktop');
await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await sleep(500);

/* 7. 取消追更 */
await ev(`document.querySelector('.followrow .recent__more').click()`);
ok = await until(`!!document.querySelector('.sheet__panel')`, 5000);
console.log(`\n打开 ⋯ 菜单: ${ok ? '✓' : '✗'}`);
const acts = await ev(`JSON.stringify([...document.querySelectorAll('.sheet__act')].map((b) => b.textContent))`);
console.log(`  菜单项: ${acts}`);
await ev(`[...document.querySelectorAll('.sheet__act')].find((b) => b.textContent.includes('取消追更'))?.click()`);
await sleep(900);
const empty = await ev(`!!document.querySelector('.state')`);
console.log(`取消后空态: ${empty ? '✓' : '✗'}   ${await ev(`document.querySelector('.state__title')?.textContent ?? document.body.textContent.slice(0, 60)`)}`);
await shot('06-follow-empty');



console.log(`\n截图目录: ${OUT}`);
ws.close();
edge.kill();
server.close();
process.exit(0);
