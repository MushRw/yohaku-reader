/**
 * End-to-end check for the offline store's source dimension.
 *
 * IndexedDB cannot be exercised outside a browser, so this serves the app's
 * dev build, drives a headless Edge over CDP, and calls the real module:
 *
 *   - a v1 store (no `source`) is dropped, not silently mis-attributed;
 *   - two sources that both use chapter id "7" keep separate pages/records;
 *   - deleting one source's chapter leaves the other one readable.
 *
 * Run: node .build/offline-source-check.mjs
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, unlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '../..');
const DEV_PORT = 5199;
/* Vite binds `localhost`, which resolves to `::1` here — 127.0.0.1 refuses. */
const DEV_HOST = 'localhost';
const CDP_PORT = 9300 + (Date.now() % 500);
const PROFILE = mkdtempSync(join(tmpdir(), 'yohaku-offline-check-'));
const TEST_PAGE = join(ROOT, 'packages/app/public/__offline_check.html');
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
/** 1x1 png: enough for an <img> decode, small enough to inline in the seed. */
const TINY_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, fail) => setTimeout(() => fail(new Error(`timed out: ${label}`)), ms)),
  ]);
}

function killTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore' });
  } else {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* already gone */ }
  }
}

async function waitHttp(url, tries = 120) {
  for (let i = 0; i < tries; i += 1) {
    try {
      const response = await fetch(url);
      if (response.ok) return response;
    } catch {
      /* not up yet */
    }
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${url}`);
}

function waitExit(child) {
  return new Promise((done) => child.once('exit', done));
}

async function cdp(ws) {
  let id = 0;
  const pending = new Map();
  const events = new Map();
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.id) {
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      if (message.error) entry.reject(new Error(JSON.stringify(message.error)));
      else entry.resolve(message.result);
      return;
    }
    const waiters = events.get(message.method);
    if (!waiters) return;
    events.delete(message.method);
    for (const resolveEvent of waiters) resolveEvent(message.params);
  });
  return {
    send(method, params = {}) {
      id += 1;
      const mine = id;
      ws.send(JSON.stringify({ id: mine, method, params }));
      return new Promise((resolve, reject) => pending.set(mine, { resolve, reject }));
    },
    once(method) {
      return new Promise((resolveEvent) => {
        const list = events.get(method) ?? [];
        list.push(resolveEvent);
        events.set(method, list);
      });
    },
  };
}

const seed = `
(async () => {
  const results = [];
  const check = (name, ok, detail) => {
    results.push({ name, ok: Boolean(ok), detail: detail === undefined ? '' : String(detail) });
  };

  /* offline.ts pulls in store.tsx, and the React plugin refuses to load any
     .tsx until its refresh preamble is installed by the page. */
  for (let i = 0; i < 100 && !window.__vite_plugin_react_preamble_installed__; i += 1) {
    await new Promise((r) => setTimeout(r, 50));
  }
  if (!window.__vite_plugin_react_preamble_installed__) {
    check('react preamble', false, 'not installed by the probe page');
    return results;
  }

  /* --- a v1 store, the shape that existed before this change ------------- */
  await new Promise((resolve, reject) => {
    const request = indexedDB.open('yohaku-offline', 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore('pages', { keyPath: ['albumId', 'index'] });
      db.createObjectStore('chapters', { keyPath: 'id' });
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction(['pages', 'chapters'], 'readwrite');
      tx.objectStore('pages').put({
        albumId: 'legacy', index: 0, page: 0, image: '/legacy.png',
        blob: new Blob(['OLD']), size: 3,
      });
      tx.objectStore('chapters').put({
        id: 'legacy', name: 'legacy', total: 1, done: 1, bytes: 3, at: 1,
        status: 'done', pages: [{ page: 0, image: '/legacy.png' }],
      });
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => reject(tx.error);
    };
  });

  const m = await import('/src/lib/offline.ts');

  /* Opening the module's DB upgrades 1 -> 2, which recreates both stores. */
  const legacy = await m.readChapter('legacy', 'site');
  check('v1 chapter is not silently claimed by a source', legacy === null, legacy);
  const legacyPage = await m.readPage('legacy', 0, 'site');
  check('v1 page bytes are gone with the old store', legacyPage === null, legacyPage);

  /* --- seed the same chapter id under two sources ------------------------ */
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open('yohaku-offline');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const tx = db.transaction(['pages', 'chapters'], 'readwrite');
  const pages = tx.objectStore('pages');
  const chapters = tx.objectStore('chapters');
  for (const [source, bytes, name] of [['alpha', 'ALPHA', 'alpha chapter'], ['beta', 'BETA', 'beta chapter']]) {
    pages.put({
      source, albumId: '7', index: 0, page: 0, image: '/p-' + source + '.png',
      blob: new Blob([bytes]), size: bytes.length,
    });
    chapters.put({
      source, id: '7', name, total: 1, done: 1, bytes: bytes.length, at: source === 'alpha' ? 10 : 20,
      status: 'done', pages: [{ page: 0, image: '/p-' + source + '.png' }],
    });
  }
  await new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });

  const alphaPage = await m.readPage('7', 0, 'alpha');
  const betaPage = await m.readPage('7', 0, 'beta');
  check('alpha page keeps its own bytes', alphaPage && (await alphaPage.text()) === 'ALPHA');
  check('beta page keeps its own bytes', betaPage && (await betaPage.text()) === 'BETA');

  const alphaRecord = await m.readChapter('7', 'alpha');
  const betaRecord = await m.readChapter('7', 'beta');
  check('alpha record is the alpha chapter', alphaRecord && alphaRecord.name === 'alpha chapter');
  check('beta record is the beta chapter', betaRecord && betaRecord.name === 'beta chapter');

  const alphaPayload = await m.readLocalPayload('7', true, 'alpha');
  check('alpha payload names the alpha chapter', alphaPayload && alphaPayload.name === 'alpha chapter');

  const all = await m.listChapters();
  check('both sources are listed', all.filter((c) => c.id === '7').length === 2, all.length);

  /* --- deleting one side must not touch the other ------------------------ */
  await m.removeChapters([{ id: '7', source: 'alpha' }]);
  const afterAlpha = await m.readChapter('7', 'alpha');
  const stillBeta = await m.readPage('7', 0, 'beta');
  check('deleting alpha removes only alpha', afterAlpha === null);
  check('beta survives alpha delete', stillBeta && (await stillBeta.text()) === 'BETA');

  await m.removeChapter('7', 'beta');
  const afterBeta = await m.readChapter('7', 'beta');
  check('deleting beta leaves nothing behind', afterBeta === null);
  check('no orphan pages after both deletes', (await m.listChapters()).length === 0);

  /* --- a jump from a record has to carry its source ---------------------- */
  /* Storage being namespaced is not enough: a row that says "open chapter 7"
     without naming the source lands on the *active* source's 7, which is a
     different book. The route is how the source survives the tap.
     The default source used to be exempt from this — a plain hash meant "the
     site", and it stopped being true the day a second source could be active. */
  const r = await import('/src/lib/router.ts');
  check('a record from the default source names it too', r.srcParam('site') === 'site');
  check('another source is named in the route', r.srcParam('alpha') === 'alpha');
  check('an id with no source stays a bare hash', r.srcParam(undefined) === undefined);
  for (const name of ['reader', 'detail']) {
    const hash = r.routeToHash({ name, id: '7', src: r.srcParam('alpha') });
    const back = r.parseRoute(hash);
    check(name + ' route keeps its source', back.id === '7' && back.src === 'alpha', hash);
  }

  /* --- a removed source is a stand-in, not "whatever is active" ---------- */
  /* Deleting a .ysrc must not delete the chapters it downloaded, and must not
     resolve its ids against the source that happens to be active either. */
  const src = await import('/src/lib/source.ts');
  const ghost = src.routeSource('ghost-source');
  check('a removed source keeps its id', ghost.id === 'ghost-source', ghost.id);
  check('a removed source is marked as gone', src.isSourceGone(ghost) === true);
  const active = src.routeSource(undefined);
  check('no src in the route still means the active source', ghost.id !== active.id);
  let refused = false;
  try {
    await ghost.pages('7');
  } catch (error) {
    refused = error instanceof src.SourceGoneError;
  }
  check('an online fetch through it fails with a named error', refused);
  const ghostCover = src.coverFor({ id: '7', name: '', source: 'ghost-source' });
  check('and it borrows no other library cover', ghostCover.length === 0, ghostCover.join(','));

  db.close();
  return results;
})()
`;

let server;
let edge;
let ws;
let exitCode = 0;
try {
  writeFileSync(
    TEST_PAGE,
    [
      '<!doctype html><meta charset="utf-8"><title>offline check</title>',
      '<script type="module">',
      "  import RefreshRuntime from '/@react-refresh';",
      '  RefreshRuntime.injectIntoGlobalHook(window);',
      '  window.$RefreshReg$ = () => {};',
      '  window.$RefreshSig$ = () => (type) => type;',
      '  window.__vite_plugin_react_preamble_installed__ = true;',
      '</script>',
      '<p>probe</p>',
    ].join('\n'),
  );
  server = spawn(process.platform === 'win32' ? 'cmd.exe' : 'npm', [
    ...(process.platform === 'win32' ? ['/c'] : []),
    'npm run dev -w @yecomic/app -- --port',
    String(DEV_PORT),
    '--strictPort',
  ], { cwd: ROOT, stdio: ['ignore', 'ignore', 'pipe'] });
  await waitHttp(`http://${DEV_HOST}:${DEV_PORT}/__offline_check.html`);
  console.error('[check] dev server up');

  edge = spawn(EDGE, [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--no-proxy-server',
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${PROFILE}`,
    'about:blank',
  ], { stdio: 'ignore' });

  await waitHttp(`http://127.0.0.1:${CDP_PORT}/json/version`);
  let targets = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
  for (let i = 0; !targets.some((t) => t.type === 'page') && i < 40; i += 1) {
    await sleep(250);
    targets = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
  }
  const target = targets.find((t) => t.type === 'page');
  if (!target) throw new Error('no page target');

  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((done, fail) => {
    ws.addEventListener('open', done, { once: true });
    ws.addEventListener('error', fail, { once: true });
  });
  const client = await cdp(ws);
  console.error('[check] cdp connected');
  await client.send('Page.enable');
  await client.send('Runtime.enable');
  await client.send('Page.navigate', { url: `http://${DEV_HOST}:${DEV_PORT}/__offline_check.html` });
  /* Do not await `Page.loadEventFired`: the probe page is trivial and can
     finish loading before the subscription is in place, which hangs forever.
     The seed itself waits for the React preamble, so readyState is enough. */
  for (let i = 0; i < 100; i += 1) {
    const state = await client.send('Runtime.evaluate', {
      expression: 'document.readyState',
      returnByValue: true,
    });
    if (state.result?.value === 'complete') break;
    await sleep(100);
  }
  await sleep(200);
  console.error('[check] page ready, running seed');

  const evaluated = await withTimeout(
    client.send('Runtime.evaluate', {
      expression: seed,
      awaitPromise: true,
      returnByValue: true,
    }),
    120_000,
    'seed evaluation',
  );
  if (evaluated.exceptionDetails) {
    throw new Error(
      'evaluate failed: ' +
        (evaluated.exceptionDetails.exception?.description ??
          evaluated.exceptionDetails.text),
    );
  }
  const results = evaluated.result?.value ?? [];

  /* --- phase 2: the app itself, reading through a source that is gone ---- */
  /* The module checks above prove the store keeps the bytes. This proves the
     screen still opens them: deleting a source must not cost the user what is
     already on the device, and must not silently borrow another library. */
  await client.send('Page.navigate', { url: `http://${DEV_HOST}:${DEV_PORT}/` });
  for (let i = 0; i < 80; i += 1) {
    const ready = await client.send('Runtime.evaluate', {
      expression: 'document.body.innerText.length',
      returnByValue: true,
    });
    if ((ready.result?.value ?? 0) > 0) break;
    await sleep(250);
  }

  const appSeed = `
    (async () => {
      const png = Uint8Array.from(atob('${TINY_PNG}'), (c) => c.charCodeAt(0));
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('yohaku-offline', 2);
        request.onupgradeneeded = () => {
          const d = request.result;
          if (!d.objectStoreNames.contains('pages')) {
            d.createObjectStore('pages', { keyPath: ['source', 'albumId', 'index'] });
          }
          if (!d.objectStoreNames.contains('chapters')) {
            d.createObjectStore('chapters', { keyPath: ['source', 'id'] });
          }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const tx = db.transaction(['pages', 'chapters'], 'readwrite');
      const pages = tx.objectStore('pages');
      const chapters = tx.objectStore('chapters');
      const names = ['/gone-1.png', '/gone-2.png'];
      for (let index = 0; index < 2; index += 1) {
        const blob = new Blob([png], { type: 'image/png' });
        pages.put({
          source: 'ghost-source', albumId: '7', index, page: index,
          image: names[index], blob, size: blob.size,
        });
      }
      chapters.put({
        source: 'ghost-source', id: '7', name: '已下载的那一章', total: 2, done: 2,
        bytes: 200, at: Date.now(), status: 'done', scrambleId: 0,
        pages: [{ page: 0, image: names[0] }, { page: 1, image: names[1] }],
      });
      await new Promise((resolve, reject) => {
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      db.close();
      location.hash = '#/reader/7?src=ghost-source';
      return true;
    })()
  `;
  const seeded = await client.send('Runtime.evaluate', {
    expression: appSeed,
    awaitPromise: true,
    returnByValue: true,
  });
  if (seeded.exceptionDetails) {
    throw new Error('app seed failed: ' + JSON.stringify(seeded.exceptionDetails));
  }
  await sleep(3000);

  const readProbe = await client.send('Runtime.evaluate', {
    expression:
      "JSON.stringify({ pages: document.querySelectorAll('.reader__page').length, gate: !!document.querySelector('.reader__gate') })",
    returnByValue: true,
  });
  const read = JSON.parse(readProbe.result?.value ?? '{}');
  results.push({
    name: 'a downloaded chapter of a removed source still opens',
    ok: read.pages > 0 && !read.gate,
    detail: `pages=${read.pages} gate=${read.gate}`,
  });

  await client.send('Runtime.evaluate', {
    expression: "location.hash = '#/reader/8?src=ghost-source'",
  });
  await sleep(3500);
  const goneProbe = await client.send('Runtime.evaluate', {
    expression:
      "(document.querySelector('.reader__gate') || document.body).innerText.replace(/\\n+/g, ' ')",
    returnByValue: true,
  });
  const goneText = String(goneProbe.result?.value ?? '');
  results.push({
    name: 'an online chapter of a removed source says why it cannot open',
    ok: goneText.includes('图源已被移除'),
    detail: goneText.slice(0, 80),
  });

  /* --- phase 3: the row itself must carry the source --------------------- */
  /* The module assertions above check the helper. This one checks the caller:
     a chapter downloaded while the site was active, opened after the user
     switched to another library, must still open the site's chapter — not
     whatever album happens to hold the same id in the source that is active
     now. That is what a bare hash did: "no src" reads as "the active source". */
  await client.send('Page.navigate', { url: `http://${DEV_HOST}:${DEV_PORT}/` });
  for (let i = 0; i < 80; i += 1) {
    const ready = await client.send('Runtime.evaluate', {
      expression: 'document.body.innerText.length',
      returnByValue: true,
    });
    if ((ready.result?.value ?? 0) > 0) break;
    await sleep(250);
  }

  const linkSeed = `
    (async () => {
      const png = Uint8Array.from(atob('${TINY_PNG}'), (c) => c.charCodeAt(0));
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('yohaku-offline', 2);
        request.onupgradeneeded = () => {
          const d = request.result;
          if (!d.objectStoreNames.contains('pages')) {
            d.createObjectStore('pages', { keyPath: ['source', 'albumId', 'index'] });
          }
          if (!d.objectStoreNames.contains('chapters')) {
            d.createObjectStore('chapters', { keyPath: ['source', 'id'] });
          }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const blob = new Blob([png], { type: 'image/png' });
      const tx = db.transaction(['pages', 'chapters'], 'readwrite');
      tx.objectStore('pages').put({
        source: 'site', albumId: '7', index: 0, page: 0,
        image: '/site-1.png', blob, size: blob.size,
      });
      tx.objectStore('chapters').put({
        source: 'site', id: '7', name: '站点下过的那一章', total: 1, done: 1,
        bytes: blob.size, at: Date.now(), status: 'done', auto: true, scrambleId: 0,
        pages: [{ page: 0, image: '/site-1.png' }],
      });
      await new Promise((resolve, reject) => {
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      db.close();
      /* A second library, and it is the active one. */
      localStorage.setItem(
        'yecomic.sources',
        JSON.stringify([{ id: 'alpha', kind: 'opds', name: '另一家书库', url: 'http://127.0.0.1:1/opds' }]),
      );
      localStorage.setItem('yecomic.activeSource', 'alpha');
      return true;
    })()
  `;
  const linkSeeded = await client.send('Runtime.evaluate', {
    expression: linkSeed,
    awaitPromise: true,
    returnByValue: true,
  });
  if (linkSeeded.exceptionDetails) {
    throw new Error('link seed failed: ' + JSON.stringify(linkSeeded.exceptionDetails));
  }

  await client.send('Page.reload');
  await sleep(2500);
  await client.send('Runtime.evaluate', { expression: "location.hash = '#/library/download'" });
  await sleep(2500);
  /* Cached chapters are one tap away; the row is the thing under test. */
  await client.send('Runtime.evaluate', {
    expression: `
      (() => {
        const open = [...document.querySelectorAll('button')].find((b) => b.textContent.includes('查看缓存章节'));
        if (open) open.click();
        return Boolean(open);
      })()
    `,
  });
  await sleep(1200);
  const clickedRow = await client.send('Runtime.evaluate', {
    expression: `
      (() => {
        /* By name: the download groups above it are rows of their own, and the
           first .dload__open on the page is not the one under test. */
        const row = [...document.querySelectorAll('.dload__open')].find((b) => b.textContent.includes('站点下过的那一章'));
        if (!row) return 'no-row';
        row.click();
        return 'ok';
      })()
    `,
    returnByValue: true,
  });
  await sleep(2500);
  const jumped = await client.send('Runtime.evaluate', {
    expression:
      "JSON.stringify({ hash: location.hash, pages: document.querySelectorAll('.reader__page').length, active: localStorage.getItem('yecomic.activeSource') })",
    returnByValue: true,
  });
  const jump = JSON.parse(jumped.result?.value ?? '{}');
  results.push({
    name: 'a site download opens as the site, not as the active library',
    ok: clickedRow.result?.value === 'ok' && String(jump.hash).includes('src=site') && jump.pages > 0,
    detail: `row=${clickedRow.result?.value} hash=${jump.hash} pages=${jump.pages} active=${jump.active}`,
  });

  let failed = 0;
  for (const result of results) {
    if (result.ok) console.log(`ok   ${result.name}`);
    else {
      failed += 1;
      console.log(`FAIL ${result.name} ${result.detail ? `(${result.detail})` : ''}`);
    }
  }
  console.log(`\n${results.length - failed}/${results.length}`);
  exitCode = failed > 0 ? 1 : 0;
} finally {
  try { ws?.close(); } catch { /* closed already */ }
  /* `kill()` on Windows only reaps the direct child; npm -> vite and Edge's
     utility processes outlive it and keep the event loop (and the temp
     profile) alive. Kill the whole tree, then leave explicitly. */
  killTree(edge?.pid);
  killTree(server?.pid);
  if (existsSync(TEST_PAGE)) unlinkSync(TEST_PAGE);
  try { rmSync(PROFILE, { recursive: true, force: true }); } catch { /* Edge may still hold it */ }
  process.exit(exitCode);
}
