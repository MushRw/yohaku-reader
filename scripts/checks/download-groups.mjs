/**
 * 下载列表按作品分组。
 *
 * 直接往 IndexedDB（yohaku-offline）里写三组记录，不碰网络：
 *   - 长作品 9 章  → 超过自动折叠阈值，应默认收起
 *   - 短作品 3 章  → 默认展开
 *   - 无 seriesId 的 2 章 → 归到「未记录作品」
 *
 * 然后验：组头文案/顺序、折叠、组内章节顺序（按 1.1 < 2.10 这种数字序）、
 * 整组删除的确认与真实删除。
 *
 *   node .build/download-groups.mjs
 */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';

const REPO = resolve(import.meta.dirname, '../..');
const ROOT = join(REPO, 'packages/app/dist');
const OUT = join(REPO, '.build/download-groups');
const PORT = 5271;
const CDP = 9401;

mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.woff2': 'font/woff2',
};

const server = createServer((req, res) => {
  const p = normalize(decodeURIComponent((req.url ?? '/').split('?')[0]));
  let file = join(ROOT, p);
  if (p === '/' || p === '\\' || p === '.' || !existsSync(file)) file = join(ROOT, 'index.html');
  try {
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
    res.end(readFileSync(file));
  } catch {
    res.writeHead(404).end('x');
  }
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));

const edge = spawn(
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  [
    '--headless=new',
    `--remote-debugging-port=${CDP}`,
    '--remote-allow-origins=*',
    '--no-first-run',
    '--disable-gpu',
    '--window-size=390,844',
    `--user-data-dir=${OUT}/profile`,
    'about:blank',
  ],
  { stdio: 'ignore' },
);

let target;
for (let i = 0; i < 80 && !target; i += 1) {
  try {
    const list = await (await fetch(`http://127.0.0.1:${CDP}/json`)).json();
    target = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  } catch {
    /* not up yet */
  }
  if (!target) await sleep(250);
}
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r, { once: true }));

let id = 0;
const pending = new Map();
ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(ev.data);
  const done = pending.get(msg.id);
  if (done) {
    pending.delete(msg.id);
    done(msg);
  }
});
const send = (method, params = {}) =>
  new Promise((r) => {
    const myId = ++id;
    pending.set(myId, (msg) => r(msg.result ?? msg.error));
    ws.send(JSON.stringify({ id: myId, method, params }));
  });
const evaluate = async (expression) => {
  const result = await send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  return result?.exceptionDetails ? `THROW ${result.exceptionDetails.text}` : result?.result?.value;
};

const shot = async (name) => {
  const png = await send('Page.captureScreenshot', { format: 'png' });
  if (!png?.data) return;
  writeFileSync(join(OUT, `${name}.png`), Buffer.from(png.data, 'base64'));
};

await send('Page.enable');
await send('Emulation.setDeviceMetricsOverride', {
  width: 390,
  height: 844,
  deviceScaleFactor: 2,
  mobile: true,
});

/* Settings first: the shelf is a local screen, but the app boots into home and
   asks for /setting, which this offline harness cannot answer. */
await send('Page.addScriptToEvaluateOnNewDocument', {
  source: `try {
    localStorage.setItem('yecomic.prefs', JSON.stringify({
      searchById: true, readAhead: 4, readerZoom: 1, autoNext: false, downloadParallel: 2,
    }));
  } catch {}`,
});

const report = {};
const step = (name) => console.log(`\n--- ${name} ---`);
const results = [];
const check = (name, ok, detail = '') => {
  results.push([name, ok]);
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? `  ${detail}` : ''}`);
};

await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/#/settings` });
await sleep(4000);

step('seed IndexedDB');
report.seeded = await evaluate(`(async () => {
  const stamp = Date.now();
  const albumLong = { seriesId: '900001', seriesName: '長編作品のテスト' };
  const albumShort = { seriesId: '900002', seriesName: '短編テスト' };
  const chapters = [];
  /* 9 chapters: 1.1 .. 9.1 — over the auto-fold threshold. Deliberately out of
     order so the sort is visible. */
  const longNames = ['3.1', '1.1', '9.1', '2.10', '2.2', '7.1', '5.1', '8.1', '4.1'];
  longNames.forEach((name, i) => {
    chapters.push({
      id: '91' + String(i).padStart(4, '0'),
      name,
      total: 24,
      done: 24,
      bytes: 3_000_000 + i * 1000,
      at: stamp - 200_000 + i * 1000,
      status: 'done',
      scrambleId: 0,
      ...albumLong,
      pages: [{ page: 1, image: '/media/photos/900001/00001.webp' }],
    });
  });
  ['1.1', '1.2', '1.3'].forEach((name, i) => {
    chapters.push({
      id: '92' + String(i).padStart(4, '0'),
      name,
      total: 18,
      done: 18,
      bytes: 2_000_000,
      at: stamp - 50_000 + i * 1000,
      status: 'done',
      scrambleId: 0,
      ...albumShort,
      pages: [{ page: 1, image: '/media/photos/900002/00001.webp' }],
    });
  });
  /* Two records from before seriesId existed. */
  ['未编号甲', '未编号乙'].forEach((name, i) => {
    chapters.push({
      id: '93' + String(i).padStart(4, '0'),
      name,
      total: 12,
      done: 12,
      bytes: 1_000_000,
      at: stamp - 400_000 + i * 1000,
      status: 'done',
      scrambleId: 0,
      pages: [{ page: 1, image: '/media/photos/900003/00001.webp' }],
    });
  });

  /* v2: 每条记录都带 source，主键 ['source','albumId','index'] / ['source','id']。 */
  for (const chapter of chapters) chapter.source = 'site';
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open('yohaku-offline', 2);
    request.onupgradeneeded = () => {
      const d = request.result;
      for (const name of ['pages', 'chapters']) {
        if (d.objectStoreNames.contains(name)) d.deleteObjectStore(name);
      }
      d.createObjectStore('pages', { keyPath: ['source', 'albumId', 'index'] });
      d.createObjectStore('chapters', { keyPath: ['source', 'id'] });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

  /* A 40x53 coloured blob per chapter so the thumbnail slot has something. */
  const canvas = document.createElement('canvas');
  canvas.width = 40;
  canvas.height = 53;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#3a4a6a';
  ctx.fillRect(0, 0, 40, 53);
  const blob = await new Promise((r) => canvas.toBlob(r, 'image/png'));

  await new Promise((resolve, reject) => {
    const tx = db.transaction(['chapters', 'pages'], 'readwrite');
    for (const chapter of chapters) tx.objectStore('chapters').put(chapter);
    for (const chapter of chapters) {
      tx.objectStore('pages').put({
        source: 'site',
        albumId: chapter.id,
        index: 0,
        page: 1,
        image: chapter.pages[0].image,
        blob,
        size: blob.size,
      });
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
  return { chapters: chapters.length };
})()`);
console.log('seeded', report.seeded);

step('open the download tab');
await evaluate(`location.hash = '#/library/download'`);
await sleep(1800);

const readGroups = `[...document.querySelectorAll('.dgroup')].map((g) => ({
  title: g.querySelector('.dgroup__title')?.textContent ?? null,
  meta: g.querySelector('.dgroup__meta')?.textContent?.replace(/\\s+/g, ' ').trim() ?? null,
  expanded: g.querySelector('.dgroup__toggle')?.getAttribute('aria-expanded') === 'true',
  rows: [...g.querySelectorAll('.dload__name')].map((n) => n.textContent),
}))`;

report.groups = await evaluate(readGroups);
report.summary = await evaluate(
  `document.querySelector('.download-summary')?.textContent?.replace(/\\s+/g, ' ').trim() ?? null`,
);
console.log('groups', JSON.stringify(report.groups, null, 2));
console.log('summary', report.summary);
await shot('folded');

const byTitle = (list, title) => list.find((g) => g.title === title) ?? null;
const LONG = '長編作品のテスト';
const SHORT = '短編テスト';
const UNKNOWN = '未记录作品';
check('三组都在（长 / 短 / 未记录）',
  report.groups.length === 3 &&
    [LONG, SHORT, UNKNOWN].every((t) => byTitle(report.groups, t) !== null),
  report.groups.map((g) => g.title).join(' | '));
check('短作品默认展开，章节按插入顺序',
  JSON.stringify(byTitle(report.groups, SHORT)?.rows) === JSON.stringify(['1.1', '1.2', '1.3']) &&
    byTitle(report.groups, SHORT)?.expanded === true);
check('长作品默认收起', byTitle(report.groups, LONG)?.expanded === false &&
  byTitle(report.groups, LONG)?.rows.length === 0);
check('没有 seriesId 的记录归到「未记录作品」',
  byTitle(report.groups, UNKNOWN)?.expanded === true &&
    JSON.stringify(byTitle(report.groups, UNKNOWN)?.rows) === JSON.stringify(['未编号甲', '未编号乙']));
check('汇总：3 部 · 14 章', /3 部/.test(report.summary ?? '') && /14 章/.test(report.summary ?? ''),
  report.summary);

/* Target by title, not by position: groups are ordered by newest chapter, and
   the two-chapter album is the most recent. */

const boxOfGroupControl = (title, selector) => `(() => {
  const group = [...document.querySelectorAll('.dgroup')].find(
    (g) => g.querySelector('.dgroup__title')?.textContent === ${JSON.stringify(title)},
  );
  const el = group?.querySelector(${JSON.stringify(selector)});
  if (!el) return null;
  el.scrollIntoView({ block: 'center' });
  const r = el.getBoundingClientRect();
  return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
})()`;

step('expand the long album');
const longToggle = await evaluate(boxOfGroupControl(LONG, '.dgroup__toggle'));
const click = async (x, y) => {
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
};
if (longToggle) {
  await click(longToggle.x, longToggle.y);
  await sleep(500);
}
report.afterExpand = await evaluate(readGroups);
report.longAfterExpand = report.afterExpand.find((g) => g.title === LONG) ?? null;
console.log('long album after expand', JSON.stringify(report.longAfterExpand, null, 2));
check('展开后长作品按数字序列出 9 章',
  report.longAfterExpand?.expanded === true &&
    JSON.stringify(report.longAfterExpand?.rows) ===
      JSON.stringify(['1.1', '2.2', '2.10', '3.1', '4.1', '5.1', '7.1', '8.1', '9.1']),
  (report.longAfterExpand?.rows ?? []).join(' '));
await shot('expanded');

step('group delete asks first');
const trashBox = await evaluate(boxOfGroupControl(LONG, '.dgroup__del'));
if (trashBox) {
  await click(trashBox.x, trashBox.y);
  await sleep(500);
}
report.confirm = await evaluate(`(() => {
  const card = document.querySelector('.confirm');
  if (!card) return null;
  const r = card.getBoundingClientRect();
  return {
    title: card.querySelector('.confirm__title')?.textContent ?? null,
    detail: card.querySelector('.confirm__text')?.textContent ?? null,
    inBody: Boolean(card.closest('.sheet')?.parentElement === document.body),
    centred: Math.abs(r.x + r.width / 2 - window.innerWidth / 2) < 3,
    buttons: [...card.querySelectorAll('.confirm__actions .btn')].map((b) => b.textContent),
  };
})()`);
console.log('confirm', JSON.stringify(report.confirm, null, 2));
check('整组删除先确认，文案点明作品与数量',
  (report.confirm?.title ?? '').includes(`《${LONG}》`) &&
    (report.confirm?.detail ?? '').includes('9 章') &&
    JSON.stringify(report.confirm?.buttons) === JSON.stringify(['取消', '全部删除']));
check('确认框在屏幕中间、挂在 body 上',
  report.confirm?.centred === true && report.confirm?.inBody === true);
await shot('confirm');

step('cancel leaves everything in place');
const cancelBox = await evaluate(`(() => {
  const button = document.querySelector('.confirm__actions .btn');
  if (!button) return null;
  const r = button.getBoundingClientRect();
  return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
})()`);
if (cancelBox) {
  await click(cancelBox.x, cancelBox.y);
  await sleep(400);
}
report.afterCancel = await evaluate(`({
  groups: document.querySelectorAll('.dgroup').length,
  confirmOpen: Boolean(document.querySelector('.confirm')),
})`);
console.log('after cancel', JSON.stringify(report.afterCancel));
check('取消后什么都没删', report.afterCancel?.groups === 3 && report.afterCancel?.confirmOpen === false);

step('confirming deletes the whole album');
const trashAgain = await evaluate(boxOfGroupControl(LONG, '.dgroup__del'));
if (trashAgain) {
  await click(trashAgain.x, trashAgain.y);
  await sleep(450);
}
const confirmBox = await evaluate(`(() => {
  const buttons = [...document.querySelectorAll('.confirm__actions .btn')];
  const button = buttons[buttons.length - 1];
  if (!button) return null;
  const r = button.getBoundingClientRect();
  return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
})()`);
if (confirmBox) {
  await click(confirmBox.x, confirmBox.y);
  await sleep(900);
}
report.afterDelete = await evaluate(`(async () => {
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open('yohaku-offline');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const left = await new Promise((resolve, reject) => {
    const request = db.transaction('chapters', 'readonly').objectStore('chapters').getAll();
    request.onsuccess = () => resolve(request.result.map((c) => c.id));
    request.onerror = () => reject(request.error);
  });
  db.close();
  return {
    groups: [...document.querySelectorAll('.dgroup__title')].map((n) => n.textContent),
    rows: document.querySelectorAll('.dload').length,
    chapterIds: left.sort(),
  };
})()`);
console.log('after delete', JSON.stringify(report.afterDelete, null, 2));
check('只删掉了长作品这一组',
  JSON.stringify(report.afterDelete?.groups) === JSON.stringify([SHORT, UNKNOWN]) &&
    report.afterDelete?.rows === 5,
  `${report.afterDelete?.groups?.join(' | ')} rows=${report.afterDelete?.rows}`);
check('库里只剩另外两组的 5 章',
  JSON.stringify(report.afterDelete?.chapterIds) ===
    JSON.stringify(['920000', '920001', '920002', '930000', '930001']),
  (report.afterDelete?.chapterIds ?? []).join(','));
await shot('deleted');

/* A desktop pass, because the shelf has its own grid above 900 px. */
await send('Emulation.setDeviceMetricsOverride', {
  width: 1280,
  height: 860,
  deviceScaleFactor: 1,
  mobile: false,
});
await sleep(1200);
await shot('desktop');

writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, null, 2));
const pageError = await evaluate('window.__err ?? null');
check('页面没有未捕获的异常', pageError === null, String(pageError));

const bad = results.filter(([, ok]) => !ok);
console.log(`\n${results.length - bad.length}/${results.length} 通过`);
if (bad.length) console.log('失败：', bad.map(([n]) => n).join(' / '));
console.log(`报告: ${join(OUT, 'report.json')}`);

ws.close();
edge.kill();
server.close();
process.exit(bad.length ? 1 : 0);
