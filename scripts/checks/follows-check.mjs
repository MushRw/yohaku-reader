/**
 * 追更提醒实机验证。
 *
 * 源是当场打包导入的 `.ysrc`：这本书的 `series` 数组就在本脚本的 http 服务
 * 里，所以「更新了两章」是真的让服务多给两章，而不是把 localStorage 里的数字
 * 改小去骗检查。
 *
 *   - 只浏览详情不追更；读一章也不追更
 *   - 详情页点「追更」才进列表（带上章节数，不报新章）
 *   - 首次检查建立基准（不把已有的 17 章报成新章）
 *   - 章节从 17 变成 19 时，书架显示 +2、底部 tab 亮红点
 *   - 打开详情即「已看到」：徽标清零
 *   - 取消追更回到空态
 *
 *   EDGE_NO_PROXY=1 node .build/follows-check.mjs
 */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';

const REPO = resolve(import.meta.dirname, '../..');
const ROOT = join(REPO, 'packages/app/dist');
const OUT = join(REPO, `.build/follows-${Date.now()}`);
const PORT = 5321;
const CDP = 9391;
const BASE = `http://127.0.0.1:${PORT}`;
const ALBUM = '1';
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

/** 最小的 zip 写入器：包里只存不压，`.ysrc` 就是这么打的。 */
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

/**
 * 这本书现在有多少章。改它 = 服务端更新，检查必须在网络里看到这件事。
 * 17 是首页打开时的样子，19 是「三天后又更了两话」。
 */
let chapterCount = 17;
const chapters = () =>
  Array.from({ length: chapterCount }, (_, i) => {
    const n = i + 1;
    return { id: `1-${n}`, name: `第 ${n} 話` };
  });

const SCRIPT = `
({
  async latest() {
    return { items: [{ id: '1', name: '追更测试书', author: '测试' }] };
  },
  async album(id) {
    const res = await yecomic.http('${BASE}/api/album/' + id);
    if (res.status !== 200) throw new Error('HTTP ' + res.status);
    return JSON.parse(res.body);
  },
  async chapters(id) {
    const res = await yecomic.http('${BASE}/api/chapters/' + id);
    return JSON.parse(res.body);
  },
  async pages(id) {
    const res = await yecomic.http('${BASE}/api/pages/' + id);
    const data = JSON.parse(res.body);
    /* series_id is what tells the reader which album this chapter belongs to;
       without it the chapter id becomes the follow's album id. */
    return { payload: { id: id, name: data.name, series_id: '${ALBUM}', scramble_id: 0, images: data.images } };
  },
  cover(item) {
    return ['${BASE}/cover/' + item.id + '.png'];
  },
});
`;

const MANIFEST = {
  format: 1,
  id: 'followtest',
  name: '追更测试源',
  version: '1',
  description: '章节数会变的书，给追更链路用',
  hosts: ['127.0.0.1'],
  caps: { latest: true },
};

const PACKAGE = join(OUT, 'followtest.ysrc');
writeFileSync(
  PACKAGE,
  makeZip([
    { name: 'manifest.json', data: JSON.stringify(MANIFEST, null, 2) },
    { name: 'main.js', data: SCRIPT },
  ]),
);

const server = createServer((req, res) => {
  const url = (req.url ?? '/').split('?')[0];
  const json = (value) => {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(value));
  };
  if (url === `/api/album/${ALBUM}`) {
    return json({
      id: ALBUM,
      name: '追更测试书',
      author: '测试',
      description: '章节数由检查脚本控制',
      series: chapters(),
    });
  }
  if (url === `/api/chapters/${ALBUM}`) return json(chapters());
  if (url.startsWith('/api/pages/')) {
    return json({
      name: '第 1 話',
      images: [
        { page: 1, image: `${BASE}/page/1.png` },
        { page: 2, image: `${BASE}/page/2.png` },
      ],
    });
  }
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
    logs.push(m.params.args.map((a) => a.value ?? a.description).join(' ').slice(0, 160));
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
  if (r?.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  return r?.result?.value;
};
async function until(expr, ms = 25000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await ev(expr)) return true;
    await sleep(200);
  }
  return false;
}
const shot = async (name) => {
  const { data } = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(OUT, `${name}.png`), Buffer.from(data, 'base64'));
};
const follows = () => ev(`localStorage.getItem('yecomic.follows')`);
const rowText = () => ev(`(document.querySelector('.followrow .row__sub')?.textContent ?? '').trim()`);

const results = [];
const check = (name, ok, detail = '') => {
  results.push([name, ok]);
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? `  ${detail}` : ''}`);
};

await send('Page.enable');
await send('Runtime.enable');
await send('DOM.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });

/* 干净起步 */
await send('Page.navigate', { url: `${BASE}/` });
await until(`!!document.querySelector('.nav')`, 20000);
await ev(`localStorage.clear()`);
await send('Page.reload');
await until(`!!document.querySelector('.nav')`, 20000);

/* --- 装一个现打的 .ysrc，切过去 ------------------------------------ */
async function pickFile(path) {
  const { root } = await send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector: 'input[type=file]' });
  if (!nodeId) return 'no-input';
  await send('DOM.setFileInputFiles', { files: [path], nodeId });
  return 'ok';
}

await ev(`location.hash = '#/settings'`);
await until(`document.body.textContent.includes('图源')`, 15000);
const picked = await pickFile(PACKAGE);
check('文件选择器拿到 .ysrc', picked === 'ok', picked);
check('导入后出现在图源列表', await until(`document.body.textContent.includes('追更测试源')`, 15000));
/* 导入本身就切过去了；下面的提前断言一下，顺带证明这条行为没坏。 */
check(
  '导入即切到追更测试源',
  await until(`localStorage.getItem('yecomic.activeSource') === 'followtest'`, 8000),
  await ev(`localStorage.getItem('yecomic.activeSource')`),
);
await sleep(400);

/* 1. 只浏览详情，不该追更 */
await ev(`location.hash = '#/'`);
check('首页出卡片', await until(`document.querySelectorAll('.card').length > 0`, 20000));
await ev(`document.querySelector('.card').click()`);
check('进入详情页', await until(`location.hash.startsWith('#/detail/')`, 12000), await ev('location.hash'));
const listed = await until(`document.querySelectorAll('.chapter__open').length === ${chapterCount}`, 30000);
check(`详情列出 ${chapterCount} 章`, listed, `rows=${await ev(`document.querySelectorAll('.chapter__open').length`)}`);
await sleep(1200);
check('只看详情不会追更', (await follows()) === null);

/* 2. 读第一章不该自动追更 */
await ev(`document.querySelector('.chapter__open').click()`);
check('点第一章进阅读页', await until(`location.hash.startsWith('#/reader/')`, 10000), await ev('location.hash'));
await sleep(1800);
check('读了一章也不自动追更', (await follows()) === null, `follows=${await follows()}`);
await shot('01-reader');
await ev(`history.back()`);
check(
  '返回详情页',
  await until(
    `location.hash.startsWith('#/detail/') && document.querySelectorAll('.chapter__open').length === ${chapterCount}`,
    15000,
  ),
  await ev('location.hash'),
);

/* 3. 详情页手动追更：只有点按钮才进列表 */
const followBtn = await ev(`(() => {
  const btn = document.querySelector('.btn--follow');
  return btn ? btn.getAttribute('aria-pressed') + '|' + btn.textContent.trim() : 'none';
})()`);
check('详情页有追更按钮，初始未追更', followBtn === 'false|追更', followBtn);
await ev(`document.querySelector('.btn--follow').click()`);
const manual = await until(`(() => {
  const e = (JSON.parse(localStorage.getItem('yecomic.follows') || '[]'))[0];
  return !!e && e.manual === true && e.source === 'followtest' && e.total === ${chapterCount};
})()`, 10000);
const entry = JSON.parse((await follows()) ?? '[]')[0] ?? {};
check(
  '点追更立即进列表，带源、章节数和主动标记',
  manual,
  `id=${entry.id} source=${entry.source} total=${entry.total} manual=${entry.manual}`,
);
const pressed = await until(
  `document.querySelector('.btn--follow')?.getAttribute('aria-pressed') === 'true'`,
  5000,
);
check('按钮变成已追更', pressed, await ev(`document.querySelector('.btn--follow')?.textContent ?? ''`));
await sleep(300);
await shot('01b-detail-followed');
await sleep(1500);

/* 4. 书架追更 tab：详情已经写入了 17 章，不该报成新章 */
await ev(`location.hash = '#/library/follow'`);
check('追更列表出现这一行', await until(`document.querySelectorAll('.followrow').length > 0`, 15000));
const seeded = await until(`(document.querySelector('.followrow .row__sub')?.textContent ?? '').includes('共 ${chapterCount} 章')`, 25000);
check(`详情已写入 ${chapterCount} 章`, seeded, await rowText());
check('列表标题是整部作品名，不是章节名',
  (await ev(`document.querySelector('.followrow .recent__name')?.textContent?.trim() ?? ''`)) === '追更测试书',
  await ev(`document.querySelector('.followrow .recent__name')?.textContent ?? ''`));
check('新追的连载不报新章', (await ev(`document.querySelectorAll('.follow__badge').length`)) === 0);
await shot('02-follow-baseline');

/* 3b. 深链追更（没有详情页帮忙数章节）走的是基准分支：
     total=0 的第一次检查只学大小，不能把已有的 17 章报成新章。 */
await ev(`(() => {
  const list = JSON.parse(localStorage.getItem('yecomic.follows') || '[]');
  for (const e of list) {
    e.total = 0; e.lastChapter = ''; e.checkedAt = 0;
    /* 旧版留下的行：name 空着、reading 是章节名，标题不能拿它顶替。 */
    e.name = ''; e.reading = '第七章 不该显示';
  }
  localStorage.setItem('yecomic.follows', JSON.stringify(list));
})()`);
await ev(`location.reload()`);
await sleep(800);
check('旧行标题回填作品名',
  await until(`document.querySelector('.followrow .recent__name')?.textContent?.trim() === '追更测试书'`, 30000),
  await ev(`document.querySelector('.followrow .recent__name')?.textContent ?? ''`));
const baseline = await until(`(document.querySelector('.followrow .row__sub')?.textContent ?? '').includes('共 ${chapterCount} 章')`, 30000);
check('首次检查只建立基准，不报新章',
  baseline && (await ev(`document.querySelectorAll('.follow__badge').length`)) === 0,
  await rowText());
await shot('03-follow-baseline-check');

/* 4. 服务端更新两章：重载后自动检查应报 +2 */
chapterCount = 19;
await ev(`(() => {
  const list = JSON.parse(localStorage.getItem('yecomic.follows') || '[]');
  for (const e of list) e.checkedAt = 0;
  localStorage.setItem('yecomic.follows', JSON.stringify(list));
})()`);
/* 同文档的 hash 导航不会重新加载页面，内存里的 cache 会盖掉刚改的 checkedAt */
await ev(`location.reload()`);
await sleep(800);
check('自动检查发现两章更新', await until(`document.querySelectorAll('.follow__badge').length > 0`, 30000),
  `badge=${await ev(`document.querySelector('.follow__badge')?.textContent ?? '-'`)}`);
check('徽标是 +2', (await ev(`document.querySelector('.follow__badge')?.textContent ?? ''`)) === '+2', await rowText());
const tabBadge = await ev(`document.querySelector('.nav__badge')?.textContent ?? ''`);
check('底部 tab 红点是 2', tabBadge === '2', `"${tabBadge}"`);
await shot('03-follow-new');

/* 5. 打开详情 → 提醒清零 */
await ev(`document.querySelector('.followrow .row').click()`);
check('点追更行进详情', await until(`location.hash.startsWith('#/detail/')`, 10000), await ev('location.hash'));
await until(`document.querySelectorAll('.chapter__open').length === ${chapterCount}`, 25000);
await sleep(1200);
await ev(`history.back()`);
await until(`location.hash.startsWith('#/library/follow')`, 10000);
await until(`document.querySelectorAll('.followrow').length > 0`, 10000);
await sleep(600);
const badgeAfter = await ev(`document.querySelectorAll('.follow__badge').length`);
const tabAfter = await ev(`document.querySelector('.nav__badge')?.textContent ?? ''`);
check('看过详情后徽标清零', badgeAfter === 0 && tabAfter === '', `badge=${badgeAfter} tab="${tabAfter}"`);
await shot('04-follow-seen');

/* 6. 桌面宽度（列表还在） */
await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
await sleep(800);
await shot('05-desktop');
await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await sleep(400);

/* 7. 取消追更 */
await ev(`document.querySelector('.followrow .recent__more').click()`);
check('打开 ⋯ 菜单', await until(`!!document.querySelector('.sheet__panel')`, 5000));
await ev(`[...document.querySelectorAll('.sheet__act')].find((b) => b.textContent.includes('取消追更'))?.click()`);
await sleep(900);
check('取消后回到空态', await ev(`!!document.querySelector('.state')`),
  await ev(`document.querySelector('.state__title')?.textContent ?? ''`));
check('追更记录已移除', (await follows()) === null);
await shot('06-follow-empty');

check('全程 0 console 错误', logs.length === 0, logs.slice(0, 2).join(' | '));

const bad = results.filter(([, ok]) => !ok);
console.log(`\n${results.length - bad.length}/${results.length} 通过`);
if (bad.length) console.log('失败：', bad.map(([n]) => n).join(' / '));
console.log(`截图目录: ${OUT}`);
ws.close();
edge.kill();
server.close();
process.exit(bad.length ? 1 : 0);
