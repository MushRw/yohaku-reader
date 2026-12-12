/**
 * 临时验收：设置页图源区的左右留白，以及无封面卡片的占位首字。
 *
 * 两件都只有肉眼能判断的事，用几何量一遍：图源那一行必须和同页其它行的
 * 左右边缘对齐（都是 `.row`，都该落在 `.rows` 的 --pad 内），占位块里必须
 * 真有一个字，而不是空的灰块。
 */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, extname, resolve } from 'node:path';

const REPO = resolve(import.meta.dirname, '../..');
const DIST = join(REPO, 'packages/app/dist');
const OUT = join(REPO, '.build/layout-check');
const PORT = 47839;
const CDP = 9429;
const EDGE = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
].find((p) => existsSync(p));

await mkdir(OUT, { recursive: true });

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
    `--user-data-dir=${join(OUT, `profile-${Date.now()}`)}`,
    `http://127.0.0.1:${PORT}/`,
  ],
  { stdio: 'ignore' },
);

let target;
for (let i = 0; i < 80 && !target; i++) {
  try {
    const list = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json();
    target = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  } catch {}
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
  if (r?.data) await writeFile(join(OUT, name), Buffer.from(r.data, 'base64'));
};

await send('Page.enable');
await send('Runtime.enable');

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

await waitFor("!!document.querySelector('.nav')", 30000);

await check('图源行与同页其它行左右对齐', async () => {
  await evalJs("location.hash = '#/settings'");
  await waitFor("!!document.querySelector('.section .rows .row')", 20000);
  await sleep(900);
  const r = await evalJs(`(() => {
    /* 图源区是唯一带 data-version 的 section。 */
    const section = document.querySelector('.section[data-version]');
    if (!section) return { ok: false, detail: 'no source section' };
    const rowsBox = section.querySelector('.rows');
    const row = rowsBox?.querySelector('.row');
    /* 拿同页另一条普通行做基准。 */
    const other = [...document.querySelectorAll('.section:not([data-version]) .rows .row')][0];
    if (!rowsBox || !row || !other) return { ok: false, detail: 'missing rows' };
    const a = row.getBoundingClientRect();
    const b = other.getBoundingClientRect();
    const pad = parseFloat(getComputedStyle(rowsBox).paddingLeft);
    return {
      ok: Math.abs(a.left - b.left) < 1 && Math.abs(a.right - b.right) < 1 && a.left >= pad - 1,
      detail: \`图源 left=\${a.left.toFixed(1)} right=\${a.right.toFixed(1)}；基准 left=\${b.left.toFixed(1)} right=\${b.right.toFixed(1)}；padding=\${pad}\`,
    };
  })()`);
  await shot('01-settings.png');
  return r;
});

await check('展开添加表单后输入框不贴边', async () => {
  await evalJs(`(() => {
    const btn = [...document.querySelectorAll('.section[data-version] .section__more')].find((b) => /添加/.test(b.textContent));
    btn?.click();
    return !!btn;
  })()`);
  await sleep(600);
  const r = await evalJs(`(() => {
    const input = document.querySelector('.section[data-version] .fields .field');
    const row = document.querySelector('.section[data-version] .rows .row');
    if (!input || !row) return { ok: false, detail: 'missing' };
    const a = input.getBoundingClientRect();
    const b = row.getBoundingClientRect();
    return {
      ok: Math.abs(a.left - b.left) < 1 && Math.abs(a.right - b.right) < 1,
      detail: \`输入框 left=\${a.left.toFixed(1)} right=\${a.right.toFixed(1)}；行 left=\${b.left.toFixed(1)} right=\${b.right.toFixed(1)}\`,
    };
  })()`);
  await shot('02-settings-adding.png');
  return r;
});

await check('无封面卡片画的是首字占位', async () => {
  await evalJs("location.hash = '#/'");
  await waitFor("!!document.querySelector('.card')", 30000);
  await sleep(2500);
  const r = await evalJs(`(() => {
    const slots = [...document.querySelectorAll('.card__img')];
    const fallback = slots.filter((e) => e.classList.contains('img-fallback'));
    const letters = fallback.map((e) => (e.querySelector('.img-fallback__initial')?.textContent ?? '').trim());
    const filled = letters.filter(Boolean);
    const empty = fallback.length - filled.length;
    return {
      ok: fallback.length === 0 || filled.length > 0,
      detail: \`占位槽 \${fallback.length} 个，其中带首字 \${filled.length} 个\${empty ? \`，空 \${empty}\` : ''}\${filled.length ? \`；示例「\${filled.slice(0, 5).join(' ')}」\` : ''}\`,
    };
  })()`);
  await shot('03-home-placeholder.png');
  return r;
});

console.log(`\n${pass} 通过 / ${fail} 失败`);
ws.close();
edge.kill();
server.close();
process.exit(fail ? 1 : 0);
