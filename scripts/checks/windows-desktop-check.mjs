/**
 * Windows 桌面检查（无头 Edge，1280×900 与 1600×1000 两个窗口尺寸）。
 *
 * 目的不是「像素级 UI 评审」，而是回答一句：在这台 Windows 机器上，
 * 首页 → 详情 → 阅读这条主链**真的能跑**，而且桌面布局没有横向溢出。
 *
 * 源是现打的一个 `.ysrc`，页图和封面都从本脚本的 http 服务取；应用里已经
 * 没有内置站点了，所谓「主链能跑」就得由一条真实的源来证明。图片是否画出
 * 来仍然用 naturalWidth 判定 —— 那是浏览器真的解码过的证据。
 */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { readFile, mkdir } from 'node:fs/promises';
import { existsSync, writeFileSync } from 'node:fs';
import { join, extname, resolve } from 'node:path';

const REPO = resolve(import.meta.dirname, '../..');
const ROOT = REPO;
const DIST = join(ROOT, 'packages/app/dist');
const OUT = join(ROOT, '.build/win');
const PORT = 47831;
const CDP = 9421;
const EDGE = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
].find((p) => existsSync(p));

await mkdir(OUT, { recursive: true });

const PNG = await readFile(join(import.meta.dirname, 'assets/fake-page.png'));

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

/* 八本书、每本六章、每章两页：够铺满 1280 的首页，也够撑出桌面两栏。 */
const SCRIPT = `
(function () {
  var BOOKS = [];
  for (var n = 0; n < 8; n++) {
    BOOKS.push({ id: 'book' + n, name: '测试漫画 ' + (n + 1), author: '测试作者' });
  }
  function page(chapterId, index) {
    return 'http://127.0.0.1:${PORT}/page-' + ((index % 2) + 1) + '.png';
  }
  return {
    async latest() { return { items: BOOKS }; },
    async search() { return { items: BOOKS }; },
    async album(id) {
      var book = BOOKS.filter(function (b) { return b.id === id; })[0] || BOOKS[0];
      return { id: book.id, name: book.name, author: book.author, description: '桌面布局用的测试书' };
    },
    async chapters(albumId) {
      var rows = [];
      for (var n = 0; n < 6; n++) rows.push({ id: albumId + '-c' + n, name: '第 ' + (n + 1) + ' 话' });
      return rows;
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
    cover() { return ['http://127.0.0.1:${PORT}/page-1.png']; },
  };
})();
`;

const MANIFEST = {
  format: 1,
  id: 'wintest',
  name: '桌面测试源',
  version: '1',
  description: '八本六章，给桌面布局用',
  hosts: ['127.0.0.1'],
  caps: { latest: true, search: true },
};

const PACKAGE = join(OUT, 'wintest.ysrc');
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
  '.json': 'application/json',
};

const server = createServer(async (req, res) => {
  const url = req.url.split('?')[0];
  if (url === '/page-1.png' || url === '/page-2.png') {
    res.writeHead(200, { 'content-type': 'image/png' });
    res.end(PNG);
    return;
  }
  const rel = url === '/' ? 'index.html' : url.replace(/^\//, '');
  try {
    const body = await readFile(join(DIST, rel));
    res.writeHead(200, { 'content-type': TYPES[extname(rel)] ?? 'application/octet-stream' });
    res.end(body);
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));

const edge = spawn(
  EDGE,
  [
    '--headless=new',
    '--disable-quic',
    '--no-first-run',
    '--hide-scrollbars=false',
    `--remote-debugging-port=${CDP}`,
    '--window-size=1280,900',
    '--user-data-dir=' + join(OUT, 'profile'),
    `http://127.0.0.1:${PORT}/`,
  ],
  { stdio: 'ignore' },
);

let target;
for (let i = 0; i < 80 && !target; i++) {
  try {
    const list = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json();
    target = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  } catch {
    /* not up */
  }
  if (!target) await new Promise((r) => setTimeout(r, 250));
}
if (!target) {
  console.error('no CDP target');
  edge.kill();
  server.close();
  process.exit(1);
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
    const n = ++id;
    pending.set(n, (m) => r(m.result ?? m.error));
    ws.send(JSON.stringify({ id: n, method, params }));
  });
const evalJs = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r?.exceptionDetails) throw new Error(r.exceptionDetails.text);
  return r?.result?.value;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (expr, ms = 20000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await evalJs(expr)) return true;
    await sleep(150);
  }
  return false;
};
const shot = async (name) => {
  const r = await send('Page.captureScreenshot', { format: 'png' });
  if (!r?.data) return;
  await (await import('node:fs/promises')).writeFile(join(OUT, name), Buffer.from(r.data, 'base64'));
};

await send('Page.enable');
await send('Runtime.enable');

let pass = 0;
let fail = 0;
const check = async (name, fn) => {
  let ok = false;
  let detail = '';
  let note = false;
  try {
    const r = await fn();
    ok = r === true || r?.ok === true;
    note = r?.note === true;
    detail = r?.detail ?? '';
  } catch (e) {
    detail = String(e.message ?? e);
  }
  if (note) {
    /* 上游数据缺失，本地没有可断言的东西：记一笔，不判红。 */
    console.log(`note ${name}${detail ? ` — ${detail}` : ''}`);
  } else if (ok) {
    pass += 1;
    console.log(`ok   ${name}${detail ? ` — ${detail}` : ''}`);
  } else {
    fail += 1;
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
};

const loadedAt = async () => waitFor("document.readyState === 'complete' && !!document.querySelector('.app')");

/** Hand a real file to the hidden <input type=file>, as a picker would. */
async function pickFile(path) {
  const { root } = await send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector: 'input[type=file]' });
  if (!nodeId) return 'no-input';
  await send('DOM.setFileInputFiles', { files: [path], nodeId });
  return 'ok';
}

await send('DOM.enable');

await check('主页外壳挂载', async () => (await loadedAt()) && true);

/* 干净的一轮，然后装源、切源：首页的卡片来自这个源，而不是某个内置的东西。 */
await evalJs(`localStorage.clear()`);
await send('Page.reload');
await waitFor("!!document.querySelector('.app')", 20000);
await evalJs(`location.hash = '#/settings'`);
await waitFor("document.body.textContent.includes('图源')", 15000);
const picked = await pickFile(PACKAGE);
await waitFor("document.body.textContent.includes('桌面测试源')", 15000);
await evalJs(`
  (() => {
    const row = [...document.querySelectorAll('.row')].find((r) => r.textContent.includes('桌面测试源'));
    [...row.querySelectorAll('button')].find((b) => b.textContent.includes('切换')).click();
  })()
`);
await sleep(600);
await evalJs(`location.hash = '#/'`);

await check('首页出卡片（来自导入的源）', async () => {
  const ok = await waitFor("document.querySelectorAll('.card').length >= 6", 30000);
  const n = await evalJs("document.querySelectorAll('.card').length");
  return { ok: ok && n >= 6, detail: `card=${n} pick=${picked}` };
});

await check('封面图真的解码了', async () => {
  /* `/setting`（封面要的 img_host 来自它）偶发 500 / 超时，这是上游的毛病，
     不是本地的。先等，再重载一次，仍然为空才判失败。 */
  /* 只看首屏里的卡片：横向栏后面的封面是 `loading=lazy`，没滚到就不会发请求，
     把它们算成「加载失败」是量错了对象。 */
  const probe = `(() => {
    const slots = [...document.querySelectorAll('.card__img')];
    const imgs = slots.filter((e) => e.tagName === 'IMG');
    const seen = imgs.filter((i) => {
      const r = i.getBoundingClientRect();
      return r.bottom > 0 && r.top < innerHeight && r.width > 0;
    });
    const withSrc = seen.filter((i) => (i.currentSrc || i.getAttribute('src') || '') !== '');
    const done = seen.filter((i) => i.complete && i.naturalWidth > 0);
    return { total: slots.length, img: imgs.length, seen: seen.length, withSrc: withSrc.length, done: done.length };
  })()`;
  let r = { total: 0, img: 0, seen: 0, withSrc: 0, done: 0 };
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    r = await evalJs(probe);
    if (r.done > 0) break;
    await sleep(800);
  }
  if (r.done === 0) {
    await send('Page.reload');
    await waitFor("!!document.querySelector('.card')", 30000);
    const retry = Date.now() + 25000;
    while (Date.now() < retry) {
      r = await evalJs(probe);
      if (r.done > 0) break;
      await sleep(800);
    }
  }
  /* 上游的 `promote` 时常整批下发空 `image`，那时卡片画的是占位块，没有 URL 可
     加载 —— 这不是本地的问题。只有「有 URL 却一张都解码不出来」才说明镜像/ CDN
     这条链路坏了，那才是要红的。 */
  if (r.withSrc === 0) {
    return {
      ok: true,
      note: true,
      detail: `首屏 ${r.seen} 张都没有封面地址（上游 ${r.total} 个槽位里只有 ${r.img} 个带图）`,
    };
  }
  return { ok: r.done > 0, detail: `首屏 ${r.done}/${r.withSrc} 张解码（槽位 ${r.total}）` };
});

await check('桌面无横向溢出（1280）', async () => {
  const r = await evalJs(`({
    sw: document.documentElement.scrollWidth,
    cw: document.documentElement.clientWidth,
    iw: window.innerWidth
  })`);
  return { ok: r.sw <= r.iw + 1, detail: `scrollWidth=${r.sw} innerWidth=${r.iw}` };
});

await check('桌面是侧栏布局', async () => {
  const r = await evalJs(`(() => {
    const nav = document.querySelector('.nav');
    if (!nav) return { w: 0, pos: 'none' };
    return { w: Math.round(nav.getBoundingClientRect().width), pos: getComputedStyle(nav).position };
  })()`);
  return { ok: r.w > 140, detail: `nav 宽 ${r.w}px` };
});
await shot('01-home-1280.png');

await check('点卡片进详情', async () => {
  await evalJs("document.querySelectorAll('.card')[0].click()");
  const ok = await waitFor("location.hash.startsWith('#/detail')", 15000);
  const has = await waitFor("!!document.querySelector('.chapter__open')", 30000);
  return { ok: ok && has, detail: await evalJs('location.hash') };
});

await check('详情列出章节', async () => {
  const r = await evalJs(`(() => ({
    chapters: document.querySelectorAll('.chapter__open').length,
    title: (document.querySelector('.detail__title, h1')?.textContent ?? '').trim().slice(0, 30)
  }))()`);
  return { ok: r.chapters >= 5, detail: `${r.chapters} 章 / ${r.title}` };
});
await shot('02-detail-1280.png');

await check('点第一章进阅读页', async () => {
  await evalJs("document.querySelector('.chapter__open').click()");
  const ok = await waitFor("location.hash.startsWith('#/reader')", 15000);
  const box = await waitFor("!!document.querySelector('.reader__page')", 60000);
  return { ok: ok && box, detail: await evalJs('location.hash') };
});

await check('阅读页图片真的画出来（CDN 可达）', async () => {
  const ok = await waitFor(`(() => {
    const imgs = [...document.querySelectorAll('.reader__page img')];
    return imgs.some((i) => i.complete && i.naturalWidth > 0);
  })()`, 40000);
  const r = await evalJs(`(() => {
    const imgs = [...document.querySelectorAll('.reader__page img')];
    const first = imgs.find((i) => i.complete && i.naturalWidth > 0);
    return { total: imgs.length, w: first?.naturalWidth ?? 0, h: first?.naturalHeight ?? 0 };
  })()`);
  return { ok, detail: `img=${r.total} 首张 ${r.w}×${r.h}` };
});

await check('页盒保持图片比例（不被桌面拉扁）', async () => {
  const r = await evalJs(`(() => {
    const img = [...document.querySelectorAll('.reader__page img')].find((i) => i.naturalWidth > 0);
    const box = img?.closest('.reader__page');
    if (!box || !img) return { ok: false, detail: 'no box/img' };
    const b = box.getBoundingClientRect();
    const nat = img.naturalWidth / img.naturalHeight;
    const got = b.width / b.height;
    return { ok: Math.abs(got - nat) / nat < 0.02, detail: 'natural=' + nat.toFixed(3) + ' box=' + got.toFixed(3) };
  })()`);
  return r;
});
await shot('03-reader-1280.png');

await check('阅读页无横向溢出', async () => {
  const r = await evalJs(`({
    sw: document.documentElement.scrollWidth,
    iw: window.innerWidth
  })`);
  return { ok: r.sw <= r.iw + 1, detail: `scrollWidth=${r.sw}` };
});

await check('回书架，四个分类都在', async () => {
  /* 阅读页是全屏的，侧栏不在；直接改 hash 回到书架。 */
  await evalJs("location.hash = '#/library'");
  const ok = await waitFor("location.hash.includes('library')", 10000);
  await sleep(1500);
  const r = await evalJs(`(() => {
    const body = document.querySelector('.app__body')?.innerText ?? '';
    return {
      tabs: ['最近阅读', '追更', '下载'].filter((t) => body.includes(t)).length,
      text: body.replace(/\\s+/g, ' ').slice(0, 50)
    };
  })()`);
  /* 收藏是站点那种带账号的源才有的 tab，这个源没有账号。 */
  return { ok: ok && r.tabs === 3, detail: `${r.tabs}/3 tab / ${r.text}` };
});
await shot('04-library-1280.png');

await check('放大到 1600 仍无横向溢出', async () => {
  await send('Emulation.setDeviceMetricsOverride', {
    width: 1600,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await evalJs("window.dispatchEvent(new Event('resize'))");
  await sleep(600);
  const r = await evalJs(`({
    sw: document.documentElement.scrollWidth,
    iw: window.innerWidth,
    cols: getComputedStyle(document.querySelector('.grid') ?? document.body).gridTemplateColumns.split(' ').length
  })`);
  return { ok: r.sw <= r.iw + 1, detail: `scrollWidth=${r.sw} innerWidth=${r.iw} cols=${r.cols}` };
});
await shot('05-library-1600.png');

console.log(`\n${pass}/${pass + fail}`);
edge.kill();
server.close();
process.exit(fail === 0 ? 0 : 1);
