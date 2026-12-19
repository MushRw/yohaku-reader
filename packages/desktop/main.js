'use strict';

/**
 * Electron shell for the JM web core.
 *
 * Two things here are not obvious and must not be "simplified" away:
 *
 * 1. The app is served from a custom `app://yohaku` scheme instead of
 *    `file://`. Chromium refuses IndexedDB on file:// origins, and every
 *    downloaded chapter lives in IndexedDB. A localhost server was the other
 *    candidate but its ephemeral port would change the *origin* on every
 *    launch, silently orphaning all previously downloaded chapters.
 *
 * 2. `webSecurity: false` plus the `yohaku:http` IPC bridge. The image CDNs do not
 *    return CORS headers, so a renderer-side `fetch` for page bytes fails
 *    exactly like it does inside the Android WebView. The bridge hands those
 *    requests to the main process (`net.fetch`), which has no CORS at all.
 */

const { app, BrowserWindow, Menu, shell, ipcMain, net, protocol } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const fsp = require('node:fs/promises');

const ROOT = __dirname;
const WEB_DIR = path.join(ROOT, 'web');
const APP_SCHEME = 'app';
const APP_HOST = 'yohaku';
const START_URL = `${APP_SCHEME}://${APP_HOST}/index.html`;

const argShot = process.argv.find((a) => a.startsWith('--shot='));
const shotPath = argShot ? argShot.slice('--shot='.length) : null;
const selfTest = process.argv.includes('--selftest');
// Selftest only needs an arbitrary external URL to prove the bridge works; keep
// the real site host out of the tree. Override with YOHAKU_SELFTEST_PROBE.
const selfTestProbe = process.env.YOHAKU_SELFTEST_PROBE || 'https://example.com/';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
};

function mimeFor(file) {
  return MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
}

// Must run before `app.whenReady()`.
protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
  },
]);

function registerProtocol() {
  protocol.handle(APP_SCHEME, async (request) => {
    try {
      const url = new URL(request.url);
      let pathname = decodeURIComponent(url.pathname);
      if (!pathname || pathname === '/') pathname = '/index.html';
      const rel = path.normalize(pathname).replace(/^[\\/]+/, '');
      const file = path.join(WEB_DIR, rel);
      // Never serve anything outside web/ — `..` in a crafted URL must not escape.
      if (file !== WEB_DIR && !file.startsWith(WEB_DIR + path.sep)) {
        return new Response('forbidden', { status: 403 });
      }
      const buf = await fsp.readFile(file);
      return new Response(buf, {
        headers: { 'content-type': mimeFor(file), 'cache-control': 'no-cache' },
      });
    } catch {
      return new Response('not found', { status: 404 });
    }
  });
}

function stateFile() {
  return path.join(app.getPath('userData'), 'window-state.json');
}

function readState() {
  try {
    return JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
  } catch {
    return {};
  }
}

function saveState(win) {
  if (!win || win.isDestroyed() || win.isMinimized()) return;
  const bounds = typeof win.getNormalBounds === 'function' ? win.getNormalBounds() : win.getBounds();
  try {
    fs.writeFileSync(stateFile(), JSON.stringify(bounds));
  } catch {
    /* best effort */
  }
}

function buildMenu(win) {
  const template = [
    {
      label: '文件',
      submenu: [{ label: '退出', accelerator: 'Alt+F4', click: () => app.quit() }],
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { label: '重新加载', accelerator: 'CmdOrCtrl+R', click: () => win.webContents.reload() },
        { label: '开发者工具', accelerator: 'F12', click: () => win.webContents.toggleDevTools() },
        { type: 'separator' },
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '全屏' },
      ],
    },
    {
      label: '帮助',
      submenu: [
        { label: '打开数据目录', click: () => shell.openPath(app.getPath('userData')) },
        {
          label: '关于',
          click: () => {
            // Avoid a native dialog dependency; the renderer is fine with this.
            win.webContents.executeJavaScript(
              `alert('Yohaku ${app.getVersion()}\\nElectron ${process.versions.electron}\\nChromium ${process.versions.chrome}')`,
            );
          },
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function createWindow() {
  const saved = readState();
  const options = {
    width: saved.width || 1280,
    height: saved.height || 860,
    minWidth: 400,
    minHeight: 520,
    backgroundColor: '#0b0c10',
    title: 'Yohaku',
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(ROOT, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // The preload script needs `require('electron')`; with the context bridge
      // on, that means the sandbox has to be off.
      sandbox: false,
      // Image CDNs send no CORS headers and the API is fetched from a
      // custom-scheme origin, so the same-origin policy has to be relaxed here.
      webSecurity: false,
      spellcheck: false,
      // Downloads must keep running while the window is in the background.
      backgroundThrottling: false,
    },
  };
  if (typeof saved.x === 'number' && typeof saved.y === 'number') {
    options.x = saved.x;
    options.y = saved.y;
  }

  const win = new BrowserWindow(options);
  buildMenu(win);

  const iconPath = path.join(ROOT, 'icon.png');
  if (fs.existsSync(iconPath)) win.setIcon(fs.readFileSync(iconPath));

  // The page sets document.title from index.html; keep the shell's own name.
  win.on('page-title-updated', (event) => event.preventDefault());

  win.once('ready-to-show', () => win.show());
  win.on('resize', () => saveState(win));
  win.on('move', () => saveState(win));
  win.on('close', () => saveState(win));

  // External links (ads, community pages) belong in the system browser, never
  // in a window that has node access.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(`${APP_SCHEME}://${APP_HOST}/`)) {
      event.preventDefault();
      if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    }
  });

  await win.loadURL(START_URL);
  return win;
}

ipcMain.handle('yohaku:http', async (_event, options) => {
  const url = options && options.url;
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
    return { status: 0, headers: {}, data: '', error: 'invalid url' };
  }
  const timeout = Number.isFinite(options.timeout) ? options.timeout : 30_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await net.fetch(url, {
      method: (options.method || 'GET').toUpperCase(),
      headers: options.headers || {},
      body: options.body,
      signal: controller.signal,
    });
    const buffer = Buffer.from(await response.arrayBuffer());
    const headers = {};
    response.headers.forEach((value, key) => {
      headers[key] = value;
    });
    return { status: response.status, headers, data: buffer.toString('base64') };
  } catch (error) {
    return { status: 0, headers: {}, data: '', error: String((error && error.message) || error) };
  } finally {
    clearTimeout(timer);
  }
});

async function runPostLoad(win) {
  if (!shotPath && !selfTest) return;

  // Give the home feed a moment to finish its first requests.
  await new Promise((resolve) => setTimeout(resolve, selfTest ? 6000 : 9000));

  if (selfTest) {
    const script = `(async () => {
      const out = { origin: location.origin, protocol: location.protocol };
      out.idb = typeof indexedDB;
      try {
        const db = await new Promise((resolve, reject) => {
          const request = indexedDB.open('yohaku-selftest', 1);
          request.onupgradeneeded = () => request.result.createObjectStore('s');
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        await new Promise((resolve, reject) => {
          const tx = db.transaction('s', 'readwrite');
          tx.objectStore('s').put('ok', 'k');
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
        out.idbWrite = true;
        db.close();
      } catch (e) {
        out.idbWrite = false;
        out.idbError = String(e);
      }
      out.capHttp = !!(window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.CapacitorHttp);
      try {
        const res = await fetch(location.origin + '/index.html');
        out.localFetch = res.status;
      } catch (e) {
        out.localFetch = 'ERR ' + e.message;
      }
      try {
        const res = await window.Capacitor.Plugins.CapacitorHttp.get({ url: ${JSON.stringify(selfTestProbe)}, responseType: 'blob' });
        out.bridgeStatus = res && res.status;
        out.bridgeBytes = res && typeof res.data === 'string' ? res.data.length : 0;
      } catch (e) {
        out.bridgeStatus = 'ERR ' + e.message;
      }
      out.rootText = (document.querySelector('#root') || {}).childElementCount;
      out.bodyLen = document.body.innerText.length;
      return JSON.stringify(out);
    })()`;
    try {
      const result = await win.webContents.executeJavaScript(script, true);
      console.log('SELFTEST ' + result);
    } catch (error) {
      console.log('SELFTEST_ERROR ' + String((error && error.message) || error));
    }
  }

  if (shotPath) {
    try {
      const image = await win.webContents.capturePage();
      await fsp.mkdir(path.dirname(path.resolve(shotPath)), { recursive: true });
      await fsp.writeFile(path.resolve(shotPath), image.toPNG());
      console.log('SHOT_OK ' + path.resolve(shotPath));
    } catch (error) {
      console.log('SHOT_ERROR ' + String((error && error.message) || error));
    }
  }

  app.exit(0);
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const win = BrowserWindow.getAllWindows()[0];
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });

  app.whenReady().then(async () => {
    app.setAppUserModelId('com.yohaku.desktop');
    registerProtocol();
    const win = await createWindow();
    void runPostLoad(win);

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) void createWindow();
    });
  });

  app.on('window-all-closed', () => app.quit());
}
