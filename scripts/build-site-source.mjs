/**
 * Build `sources/site/main.js` from the committed template plus the local
 * deployment profile, then it is ready for `pack-source.mjs`.
 *
 *   node --experimental-strip-types scripts/build-site-source.mjs
 *   npm run pack:site        # this, then the zip
 *
 * The output is git-ignored: it is the one file in the tree that contains the
 * salts, and the reason the site left the app in the first place. Running this
 * on a clone whose `site.ts` is still the stub is an error, not a warning —
 * a `.ysrc` built from placeholder salts imports cleanly and then fails every
 * request, which is the worst possible way to find out.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { renderSiteSource } from './lib/render-site-source.mjs';

const REPO = resolve(import.meta.dirname, '..');
const TEMPLATE = join(REPO, 'sources/site/main.js.in');
const OUTPUT = join(REPO, 'sources/site/main.js');
const PROFILE = join(REPO, 'packages/site-api/src/site.ts');
const PROFILE_MODULE = join(REPO, 'packages/site-api/src/site-profile.ts');

let site;
try {
  ({ SITE: site } = await import(pathToFileURL(PROFILE).href));
} catch (error) {
  console.error(`读不到 ${PROFILE}\n先跑 npm install（它会从 site.example.ts 复制一份）。`);
  console.error(String(error && error.message ? error.message : error));
  process.exit(1);
}

const { isSiteConfigured } = await import(pathToFileURL(PROFILE_MODULE).href);
if (!isSiteConfigured(site)) {
  console.error(
    'site.ts 还是占位档案，打出来的源连不上任何站点。\n' +
      '先把 packages/site-api/src/site.ts 填成真实值再打包。',
  );
  process.exit(1);
}

const code = renderSiteSource(readFileSync(TEMPLATE, 'utf8'), site);
writeFileSync(OUTPUT, code);

const kib = (Buffer.byteLength(code) / 1024).toFixed(1);
console.log(`已注入盐 → ${OUTPUT}（${kib} KB）`);
console.log(`  线路 x${site.bootstrapUrls.length}，内容盐 x${site.contentSalts.length}`);
