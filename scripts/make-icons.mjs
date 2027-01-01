#!/usr/bin/env node
// Regenerates every icon/splash raster from the SVG sources in
// packages/app/resources. The rasters are committed, so this only needs to run
// when the artwork changes -- CI never calls it.
//
// Rasterisation runs through a headless Edge/Chrome driven over CDP, drawing
// each SVG into a canvas sized to the exact target. The SVG's own width/height
// attributes are rewritten per size first, so every raster is a true vector
// render rather than a downscaled 1024px bitmap -- which matters at 24-48px.
//
// Why not `--screenshot`: Chromium enforces a ~500px minimum window on Windows,
// so small captures come back as the top-left corner of a 500px layout.
//
//   node scripts/make-icons.mjs [--browser <path>]
//
// Sources:
//   icon.svg        rounded square   -> web favicon, Tauri, legacy launcher icon
//   icon-square.svg full-bleed square-> iOS (must be opaque; iOS masks it itself)
//   icon-round.svg  circle           -> legacy round launcher icon
//   icon-mark.svg   mark on nothing  -> Android adaptive foreground, splash

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { statSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const RES = path.join(root, 'packages/app/resources');
const ANDROID = path.join(root, 'packages/app/android/app/src/main/res');
const PORT = 9341;

const CANDIDATES = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
];

const exists = (p) => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

const argIdx = process.argv.indexOf('--browser');
const browser = argIdx > -1 ? process.argv[argIdx + 1] : CANDIDATES.find(exists);
if (!browser) {
  console.error('no chromium-based browser found; pass --browser <path>');
  process.exit(1);
}

// --- browser session ---------------------------------------------------------
const child = spawn(
  browser,
  [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--user-data-dir=' + path.join(process.env.TEMP || '/tmp', 'yecomic-icon-profile'),
    `--remote-debugging-port=${PORT}`,
    'about:blank',
  ],
  { stdio: 'ignore' },
);

async function wsUrl() {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      const targets = await res.json();
      const page = targets.find((t) => t.type === 'page');
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch {
      /* browser not up yet */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('devtools endpoint never came up');
}

const socket = new WebSocket(await wsUrl());
await new Promise((resolve, reject) => {
  socket.addEventListener('open', resolve, { once: true });
  socket.addEventListener('error', reject, { once: true });
});

let seq = 0;
const pending = new Map();
socket.addEventListener('message', (ev) => {
  const msg = JSON.parse(ev.data);
  const slot = pending.get(msg.id);
  if (!slot) return;
  pending.delete(msg.id);
  msg.error ? slot.reject(new Error(msg.error.message)) : slot.resolve(msg.result);
});

function send(method, params = {}) {
  const id = ++seq;
  socket.send(JSON.stringify({ id, method, params }));
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
}

await send('Page.enable');
await send('Runtime.enable');

// Source files are read once and embedded as data URLs, so the page needs no
// file:// access at all.
const sources = new Map();
for (const name of ['icon.svg', 'icon-square.svg', 'icon-round.svg', 'icon-mark.svg']) {
  sources.set(name, await fs.readFile(path.join(RES, name), 'utf8'));
}

function sized(name, w, h) {
  const svg = sources.get(name).replace(/width="1024"\s+height="1024"/, `width="${w}" height="${h}"`);
  return 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64');
}

// Draws `name` at exactly w x h. `inset` (percent) shrinks the artwork inside a
// background fill -- used for splash screens, where the mark must sit on the
// shell's own colour rather than on a rounded tile.
async function render(name, w, h = w, { background = null, inset = 0 } = {}) {
  const art = sized(name, inset ? Math.round(w * (1 - inset * 2)) : w, inset ? Math.round(h * (1 - inset * 2)) : h);
  const expression = `(async () => {
    const img = new Image();
    img.src = ${JSON.stringify(art)};
    await img.decode();
    const c = document.createElement('canvas');
    c.width = ${w}; c.height = ${h};
    const ctx = c.getContext('2d');
    ${background ? `ctx.fillStyle = ${JSON.stringify(background)}; ctx.fillRect(0, 0, ${w}, ${h});` : ''}
    ctx.drawImage(img, ${inset ? `(${w} - img.width) / 2, (${h} - img.height) / 2, img.width, img.height` : '0, 0, ' + w + ', ' + h});
    return c.toDataURL('image/png').split(',')[1];
  })()`;
  const { result, exceptionDetails } = await send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (exceptionDetails) throw new Error(exceptionDetails.text || 'canvas render failed');
  return Buffer.from(result.value, 'base64');
}

const written = [];
async function write(name, outFile, w, h = w, opts) {
  const buf = await render(name, w, h, opts);
  await fs.mkdir(path.dirname(outFile), { recursive: true });
  await fs.writeFile(outFile, buf);
  written.push([path.relative(root, outFile).replace(/\\/g, '/'), buf.length]);
}

// --- desktop (Tauri regenerates its own set from this master at build time) ---
await write('icon.svg', path.join(root, 'packages/desktop-tauri/app-icon.png'), 1024);

// --- web ---------------------------------------------------------------------
const pub = path.join(root, 'packages/app/public');
await fs.mkdir(pub, { recursive: true });
await fs.copyFile(path.join(RES, 'icon.svg'), path.join(pub, 'icon.svg'));
written.push(['packages/app/public/icon.svg', 0]);
await write('icon.svg', path.join(pub, 'apple-touch-icon.png'), 180);

// --- iOS: opaque full-bleed square, no alpha --------------------------------
await write(
  'icon-square.svg',
  path.join(root, 'packages/app/ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png'),
  1024,
);

// --- Android ----------------------------------------------------------------
const DENSITIES = [
  ['mdpi', 1],
  ['hdpi', 1.5],
  ['xhdpi', 2],
  ['xxhdpi', 3],
  ['xxxhdpi', 4],
];

for (const [density, scale] of DENSITIES) {
  const dir = path.join(ANDROID, `mipmap-${density}`);
  await write('icon.svg', path.join(dir, 'ic_launcher.png'), Math.round(48 * scale));
  await write('icon-round.svg', path.join(dir, 'ic_launcher_round.png'), Math.round(48 * scale));
  // Adaptive foreground: 108dp canvas; the mark is already inset to the 66%
  // safe zone inside icon-mark.svg, so it survives circular masks.
  await write('icon-mark.svg', path.join(dir, 'ic_launcher_foreground.png'), Math.round(108 * scale));
}

// Adaptive background is a flat colour: a gradient here gets cropped by the
// launcher mask anyway.
await fs.writeFile(
  path.join(ANDROID, 'values/ic_launcher_background.xml'),
  `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <color name="ic_launcher_background">#14161d</color>
</resources>
`,
);
written.push(['packages/app/android/app/src/main/res/values/ic_launcher_background.xml', 0]);

// The Capacitor template ships these two vectors; the mipmaps replace them.
// Leaving them around keeps the template's teal one reference away from view.
for (const dead of ['drawable/ic_launcher_background.xml', 'drawable-v24/ic_launcher_foreground.xml']) {
  await fs.rm(path.join(ANDROID, dead), { force: true });
}

// --- splash -----------------------------------------------------------------
// Same colour as the app shell, so the hand-off has no flash.
const SPLASH = [
  'drawable/splash.png',
  'drawable-port-mdpi/splash.png',
  'drawable-port-hdpi/splash.png',
  'drawable-port-xhdpi/splash.png',
  'drawable-port-xxhdpi/splash.png',
  'drawable-port-xxxhdpi/splash.png',
  'drawable-land-mdpi/splash.png',
  'drawable-land-hdpi/splash.png',
  'drawable-land-xhdpi/splash.png',
  'drawable-land-xxhdpi/splash.png',
  'drawable-land-xxxhdpi/splash.png',
];

async function pngSize(file) {
  const buf = await fs.readFile(file);
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

for (const rel of SPLASH) {
  const file = path.join(ANDROID, rel);
  let dim;
  try {
    dim = await pngSize(file);
  } catch {
    continue; // this template does not ship that bucket
  }
  await write('icon-mark.svg', file, dim.width, dim.height, { background: '#0b0c10', inset: 0 });
}

socket.close();
child.kill();

for (const [file, size] of written) {
  console.log(`${size ? String(size).padStart(8) + ' B  ' : '            '}${file}`);
}
console.log(`\n${written.length} files written`);
