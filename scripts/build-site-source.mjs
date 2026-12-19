/**
 * Build `sources/site/main.js` and `sources/site/manifest.json` from the
 * committed templates plus the local deployment profile.
 *
 *   node --experimental-strip-types scripts/build-site-source.mjs
 *   npm run pack:site        # this, then the zip
 *
 * Both outputs are git-ignored: they are the two files in the tree that name
 * the upstream, and the reason the site left the app in the first place.
 * Running this on a clone whose `site.ts` is still the stub is an error, not a
 * warning — a `.ysrc` built from placeholders imports cleanly and then fails
 * every request, which is the worst possible way to find out.
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { renderSiteManifest, renderSiteSource } from './lib/render-site-source.mjs';

const REPO = resolve(import.meta.dirname, '..');
const TEMPLATE = join(REPO, 'sources/site/main.js.in');
const MANIFEST_TEMPLATE = join(REPO, 'sources/site/manifest.json.in');
const OUTPUT = join(REPO, 'sources/site/main.js');
const MANIFEST_OUTPUT = join(REPO, 'sources/site/manifest.json');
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

/* The hosts moved out of the template and into the profile. A `site.ts` that
   predates that move (CI's secret is a whole-file copy, and secrets are not
   code) would render `undefined` into the manifest — so say which field is
   missing instead of dying inside JSON.stringify. */
for (const field of ['bootstrapUrls', 'lineHosts', 'imageMirrors', 'manifestHosts']) {
  const value = site[field];
  if (!Array.isArray(value) || value.length === 0) {
    console.error(
      `site.ts 缺少 ${field}。\n` +
        '这几个字段是主机从模板搬进档案之后新增的；如果这是 CI，' +
        '把本机 site.ts 重新做一份 SITE_PROFILE_B64 存回仓库 secret。',
    );
    process.exit(1);
  }
}

const code = renderSiteSource(readFileSync(TEMPLATE, 'utf8'), site);
writeFileSync(OUTPUT, code);

/* The author version stays `1.0.0`; the build metadata carries a digest of the
   rendered bytes, so any template or profile change is a new version string.
   Without it every repack looked like the same 1.0.0 and "upgrade or not" could
   never be told apart at import time. Computed from the rendered outputs
   (deterministic: LF templates, same profile) so a local pack and CI produce
   byte-identical archives. */
const manifestTemplate = readFileSync(MANIFEST_TEMPLATE, 'utf8');
const bareManifest = renderSiteManifest(manifestTemplate, site);
const build = createHash('sha256')
  .update(code)
  .update('\n')
  .update(bareManifest)
  .digest('hex')
  .slice(0, 8);
const manifest = renderSiteManifest(manifestTemplate, site, `+${build}`);
/* Parse it here: a manifest that only fails when the user imports the file has
   already cost them the download. */
JSON.parse(manifest);
writeFileSync(MANIFEST_OUTPUT, manifest);

const kib = (Buffer.byteLength(code) / 1024).toFixed(1);
console.log(`已注入盐与主机 → ${OUTPUT}（${kib} KB）`);
console.log(`  线路 x${site.bootstrapUrls.length}，内容盐 x${site.contentSalts.length}`);
console.log(
  `已注入白名单 → ${MANIFEST_OUTPUT}（版本 1.0.0+${build}，${site.manifestHosts.length} 条主机，` +
    `${site.lineHosts.length} 条兜底线路，${site.imageMirrors.length} 个镜像）`,
);
