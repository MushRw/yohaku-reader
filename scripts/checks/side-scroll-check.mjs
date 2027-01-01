/**
 * 侧滑区在桌面（鼠标）上能滑：`.rail` 与 `.chips--scroll` 都藏了滚动条，以前
 * 只认触摸，桌面鼠标纵向滚轮只滚页面、按住拖只会选中文字。这里用真的输入事件
 * 验证 lib/sideScroll 的三条承诺：
 *   1. 纵向滚轮在溢出的横滑行上变成横向滚动，页面本身不动；
 *   2. 滑到尽头后滚轮交还给页面（不变成滚动陷阱）；
 *   3. 按住横向拖能滑，且松手后那一下点击不会误开卡片；普通点击仍然进详情。
 * 另外确认不溢出的行/普通区域上，纵向滚轮照常滚页面。
 *
 * 源是现打的：promote 两节各 12 本（首页两条 rail 必然溢出），categories 24 条
 * （发现页分类 chips 溢出），album 带 16 个标签。
 */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { existsSync, writeFileSync } from 'node:fs';
import { join, extname, resolve } from 'node:path';

const REPO = resolve(import.meta.dirname, '../..');
const DIST = join(REPO, 'packages/app/dist');
const OUT = join(REPO, '.build/side-scroll');
const PORT = 47837;
const CDP = 9427;
const EDGE = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
].find((p) => existsSync(p));

await mkdir(OUT, { recursive: true });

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

const SCRIPT = `
(function () {
  var BOOKS = [];
  for (var n = 0; n < 12; n++) {
    BOOKS.push({ id: 'b' + n, name: '横滑测试 ' + (n + 1), author: '测试作者', total_photos: 1 });
  }
  var CATS = [];
  for (var c = 0; c < 24; c++) {
    CATS.push({ id: 'c' + c, name: '分类' + (c + 1) + ' · 冒险与日常', slug: 'c' + c });
  }
  var TAGS = [];
  for (var t = 0; t < 16; t++) TAGS.push('长标签' + (t + 1) + '·校园冒险');
  return {
    async promote() {
      return [
        { id: '1', title: '本周推荐', content: BOOKS },
        { id: '2', title: '编辑精选', content: BOOKS.slice().reverse() },
      ];
    },
    async latest() { return { items: BOOKS, next: undefined }; },
    async categories() { return CATS; },
    async popular() { return { items: BOOKS, next: undefined }; },
    async album(id) {
      var book = BOOKS.filter(function (b) { return b.id === id; })[0] || BOOKS[0];
      return {
        id: book.id,
        name: book.name,
        author: '测试作者',
        description: '横滑测试用的书',
        tags: TAGS,
      };
    },
    async chapters(albumId) {
      return [{ id: albumId + '-c1', name: '第一话' }];
    },
    async pages(chapterId) {
      return { payload: { id: chapterId, name: chapterId, scramble_id: 0, images: [] } };
    },
    cover() { return []; },
  };
})();
`;

const MANIFEST = {
  format: 1,
  id: 'sidetest',
  name: '横滑测试源',
  version: '1',
  description: '给桌面横滑体检用',
  hosts: ['127.0.0.1'],
  caps: { latest: true, promote: true, categories: true, popular: true },
};

const PACKAGE = join(OUT, 'sidetest.ysrc');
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
  const rel = req.url.split('?')[0] === '/' ? 'index.html' : req.url.split('?')[0].replace(/^\//, '');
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
    `--remote-debugging-port=${CDP}`,
    '--window-size=1280,900',
    '--user-data-dir=' + join(OUT, `profile-${Date.now()}`),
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

await send('Page.enable');
await send('Runtime.enable');
await send('DOM.enable');

let pass = 0;
let fail = 0;
const check = async (name, fn) => {
  let ok = false;
  let detail = '';
  try {
    const r = await fn();
    ok = r === true || r?.ok === true;
    detail = r?.detail ?? '';
  } catch (e) {
    detail = String(e.message ?? e);
  }
  if (ok) {
    pass += 1;
    console.log(`ok   ${name}${detail ? ` — ${detail}` : ''}`);
  } else {
    fail += 1;
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
};

/** Hand a real file to the hidden <input type=file>, as a picker would. */
async function pickFile(path) {
  const { root } = await send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector: 'input[type=file]' });
  if (!nodeId) return 'no-input';
  await send('DOM.setFileInputFiles', { files: [path], nodeId });
  return 'ok';
}

/** A real wheel notch over a point. `deltaY > 0` is one notch down. */
async function wheel(x, y, deltaY, deltaX = 0) {
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await send('Input.dispatchMouseEvent', {
    type: 'mouseWheel',
    x,
    y,
    deltaX,
    deltaY,
    button: 'none',
    pointerType: 'mouse',
  });
  await sleep(120);
}

/** A real left-button press, move, release. */
async function drag(x1, y1, x2, y2, steps = 6) {
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x1, y: y1 });
  await send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: x1,
    y: y1,
    button: 'left',
    buttons: 1,
    clickCount: 1,
  });
  for (let i = 1; i <= steps; i++) {
    const x = Math.round(x1 + ((x2 - x1) * i) / steps);
    const y = Math.round(y1 + ((y2 - y1) * i) / steps);
    await send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y,
      button: 'left',
      buttons: 1,
      pointerType: 'mouse',
    });
    await sleep(20);
  }
  await send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: x2,
    y: y2,
    button: 'left',
    buttons: 0,
    clickCount: 1,
  });
  await sleep(200);
}

await waitFor("document.readyState === 'complete' && !!document.querySelector('.app')");
await evalJs(`localStorage.clear()`);
await send('Page.reload');
await waitFor("!!document.querySelector('.app')", 20000);
await evalJs(`location.hash = '#/settings'`);
await waitFor("document.body.textContent.includes('图源')", 15000);
const picked = await pickFile(PACKAGE);
await waitFor("localStorage.getItem('yecomic.activeSource') === 'sidetest'", 15000);
await sleep(400);
await evalJs(`location.hash = '#/'`);
/* 上一轮留下的 `lastTab` 可能是「最新」（导入前本地源没有推荐），要把
   首页切回「推荐」才能看到 rail。 */
await waitFor("!!document.querySelector('.app')", 15000);
await evalJs(`(() => {
  const btn = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '推荐');
  if (btn) btn.click();
})()`);

const railReady = await waitFor(
  "(() => { const r = document.querySelector('.rail'); return !!r && r.getBoundingClientRect().width > 50 && r.querySelectorAll('.card').length >= 12; })()",
  30000,
);

/* 首页第一条 rail：先确认它真的溢出，否则后面的断言没有意义。 */
const railBox = await evalJs(`(() => {
  const rail = document.querySelector('.rail');
  if (!rail) return null;
  const r = rail.getBoundingClientRect();
  return {
    x: Math.round(r.left + r.width / 2),
    y: Math.round(r.top + r.height / 2),
    sw: rail.scrollWidth,
    cw: rail.clientWidth,
    top: Math.round(r.top),
    height: Math.round(r.height),
  };
})()`);
const railOverflows = !!railBox && railBox.sw > railBox.cw + 1 && railBox.top >= 0 && railBox.top < 800;

await check('首页 rail 出现且真的横向溢出', () => ({
  ok: railReady && railOverflows,
  detail: railBox ? `scrollWidth=${railBox.sw} clientWidth=${railBox.cw} y=${railBox.top}` : `railReady=${railReady} pick=${picked}`,
}));

await evalJs(`(() => {
  const body = document.querySelector('.app__body');
  if (body) body.scrollTop = 0;
  const rail = document.querySelector('.rail');
  if (rail) rail.scrollLeft = 0;
})()`);
await sleep(200);

await check('纵向滚轮在 rail 上变成横向滚动，页面不动', async () => {
  const y = railBox.y;
  const x = railBox.x;
  await wheel(x, y, 120);
  const r = await evalJs(`(() => {
    const rail = document.querySelector('.rail');
    const body = document.querySelector('.app__body');
    return { left: Math.round(rail.scrollLeft), page: Math.round(body ? body.scrollTop : -1) };
  })()`);
  return { ok: r.left >= 60 && r.page === 0, detail: `scrollLeft=${r.left} pageScrollTop=${r.page}` };
});

await check('滑到 rail 尽头后滚轮交还给页面', async () => {
  for (let i = 0; i < 40; i++) await wheel(railBox.x, railBox.y, 400);
  const atEnd = await evalJs(`(() => {
    const rail = document.querySelector('.rail');
    const body = document.querySelector('.app__body');
    return {
      left: Math.round(rail.scrollLeft),
      max: Math.round(rail.scrollWidth - rail.clientWidth),
      page: Math.round(body ? body.scrollTop : -1),
    };
  })()`);
  return {
    ok: atEnd.left >= atEnd.max - 2 && atEnd.page > 0,
    detail: `scrollLeft=${atEnd.left}/${atEnd.max} pageScrollTop=${atEnd.page}`,
  };
});

/* 回到顶部并复位 rail，准备拖拽。 */
await evalJs(`(() => {
  const body = document.querySelector('.app__body');
  if (body) body.scrollTop = 0;
  const rail = document.querySelector('.rail');
  if (rail) rail.scrollLeft = 0;
})()`);
await sleep(250);

await check('鼠标往左拖 rail 会向右滑', async () => {
  const startHash = await evalJs('location.hash');
  await drag(railBox.x, railBox.y, railBox.x - 180, railBox.y);
  const r = await evalJs(`(() => {
    const rail = document.querySelector('.rail');
    return { left: Math.round(rail.scrollLeft), hash: location.hash, dragging: rail.classList.contains('is-dragging') };
  })()`);
  return {
    ok: r.left >= 120 && r.hash === startHash && !r.dragging,
    detail: `scrollLeft=${r.left} hash=${r.hash} (${startHash})`,
  };
});

await check('在同一张卡片上短拖也不开详情（拖拽结束的 click 被吞）', async () => {
  await evalJs(`document.querySelector('.rail').scrollLeft = 0`);
  await sleep(150);
  const card = await evalJs(`(() => {
    const el = document.querySelector('.rail .card');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x1: Math.round(r.left + r.width - 30), x2: Math.round(r.left + r.width - 80), y: Math.round(r.top + r.height / 2), w: Math.round(r.width) };
  })()`);
  if (!card) return { ok: false, detail: 'no card' };
  const before = await evalJs('location.hash');
  await drag(card.x1, card.y, card.x2, card.y, 4);
  const r = await evalJs(`(() => {
    const rail = document.querySelector('.rail');
    return { left: Math.round(rail.scrollLeft), hash: location.hash };
  })()`);
  return {
    ok: r.left >= 25 && r.hash === before,
    detail: `scrollLeft=${r.left} hash=${r.hash} (cardWidth=${card.w}, dx=${card.x1 - card.x2})`,
  };
});

await check('拖完立刻点一下卡片仍能进详情（只是拖拽那一次点击被吞）', async () => {
  /* 拖完 rail 停在 180px 处，第一张卡片可能只露出一角（甚至落在侧栏下），
     所以先复位再点第一张——这条断言量的是「点击没被残留的吞点击状态挡掉」。 */
  await evalJs(`document.querySelector('.rail').scrollLeft = 0`);
  await sleep(150);
  const card = await evalJs(`(() => {
    const el = document.querySelector('.rail .card');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  })()`);
  if (!card) return { ok: false, detail: 'no card' };
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: card.x, y: card.y });
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: card.x, y: card.y, button: 'left', buttons: 1, clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: card.x, y: card.y, button: 'left', buttons: 0, clickCount: 1 });
  const ok = await waitFor("location.hash.startsWith('#/detail')", 8000);
  return { ok, detail: `hash=${await evalJs('location.hash')}` };
});

await check('详情页标签 chips 溢出时，纵向滚轮同样能横滑', async () => {
  const ready = await waitFor("document.querySelectorAll('.chips--scroll .chip').length >= 10", 15000);
  const box = await evalJs(`(() => {
    const chips = document.querySelector('.chips--scroll');
    if (!chips) return null;
    chips.scrollIntoView({ block: 'center' });
    const r = chips.getBoundingClientRect();
    return {
      x: Math.round(r.left + r.width / 2),
      y: Math.round(r.top + r.height / 2),
      sw: chips.scrollWidth,
      cw: chips.clientWidth,
    };
  })()`);
  if (!box || box.sw <= box.cw + 1) {
    return { ok: false, detail: `ready=${ready} box=${JSON.stringify(box)}` };
  }
  await evalJs(`document.querySelector('.chips--scroll').scrollLeft = 0`);
  await wheel(box.x, box.y, 120);
  const left = await evalJs(`Math.round(document.querySelector('.chips--scroll').scrollLeft)`);
  return { ok: left >= 60, detail: `scrollLeft=${left} (sw=${box.sw} cw=${box.cw})` };
});

await check('发现页分类 chips 溢出时，纵向滚轮也能横滑', async () => {
  await evalJs(`location.hash = '#/discover'`);
  const ready = await waitFor(
    "document.querySelectorAll('.discover__bar .chips--scroll .chip').length >= 20",
    20000,
  );
  const box = await evalJs(`(() => {
    const rows = [...document.querySelectorAll('.discover__bar .chips--scroll')];
    const chips = rows.find((n) => n.scrollWidth > n.clientWidth + 1);
    if (!chips) return null;
    chips.scrollLeft = 0;
    const r = chips.getBoundingClientRect();
    return {
      x: Math.round(r.left + r.width / 2),
      y: Math.round(r.top + r.height / 2),
      sw: chips.scrollWidth,
      cw: chips.clientWidth,
    };
  })()`);
  if (!box) return { ok: false, detail: `ready=${ready} no overflowing chip row` };
  await wheel(box.x, box.y, 120);
  const left = await evalJs(`(() => {
    const rows = [...document.querySelectorAll('.discover__bar .chips--scroll')];
    return Math.round(rows.find((n) => n.scrollWidth > n.clientWidth + 1).scrollLeft);
  })()`);
  return { ok: left >= 60, detail: `scrollLeft=${left} (sw=${box.sw} cw=${box.cw})` };
});

await check('不在横滑行上的纵向滚轮照常滚页面', async () => {
  await evalJs(`(() => {
    const body = document.querySelector('.app__body');
    if (body) body.scrollTop = 0;
  })()`);
  await sleep(150);
  /* 分类条下方、列表上方的一处空白标题区；先探到坐标再滚。 */
  const point = await evalJs(`(() => {
    const el = document.querySelector('.discover__bar') || document.body;
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.max(140, Math.round(r.bottom + 12)) };
  })()`);
  await wheel(point.x, point.y, 300);
  const top = await evalJs(`Math.round(document.querySelector('.app__body').scrollTop)`);
  return { ok: top > 0, detail: `pageScrollTop=${top} at (${point.x},${point.y})` };
});

console.log(`\n${pass}/${pass + fail}`);
edge.kill();
server.close();
process.exit(fail === 0 ? 0 : 1);
