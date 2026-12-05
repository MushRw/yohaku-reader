/**
 * Fails the build if the web bundle does not actually carry the real site
 * profile.
 *
 * The Tauri/Android/IPA artifacts all embed a *compressed* copy of
 * `packages/app/dist`, so inspecting a finished binary for `example.invalid`
 * proves nothing — the check has to read the bundle while it is still plain
 * text.
 *
 * The assertion is positive rather than negative on purpose. `example.invalid`
 * lives in `PLACEHOLDER_SITE` inside `site-profile.ts`, which the bundler keeps
 * for `isSiteConfigured()` even on a correct build, so its presence says
 * nothing. Instead this pulls a bootstrap host out of `src/site.ts` and
 * requires that exact string to appear in the bundle: if the profile was not
 * compiled in, the host cannot be there.
 *
 * Host names are not printed — only whether they were found — so a CI log is
 * not a place to learn the deployment's endpoints.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const profilePath = join(here, '..', 'src', 'site.ts');
const assets = join(here, '..', '..', 'app', 'dist', 'assets');

let profile;
try {
  profile = readFileSync(profilePath, 'utf8');
} catch {
  console.error(`[bundle] cannot read ${profilePath}`);
  process.exit(1);
}

if (profile.includes('example.invalid')) {
  console.error('[bundle] src/site.ts is the committed stub, not a real profile');
  process.exit(1);
}

const hosts = [...profile.matchAll(/https:\/\/([^/'"\s]+)/g)].map((m) => m[1]);
if (hosts.length === 0) {
  console.error('[bundle] src/site.ts declares no bootstrap host — it is the stub copied from site.example.ts');
  process.exit(1);
}

let files;
try {
  files = readdirSync(assets)
    .filter((name) => name.endsWith('.js'))
    .map((name) => readFileSync(join(assets, name), 'utf8'));
} catch {
  console.error(`[bundle] no web bundle at ${assets} — run \`npm run build\` first`);
  process.exit(1);
}

if (files.length === 0) {
  console.error('[bundle] no .js files in the web bundle');
  process.exit(1);
}

const missing = hosts.filter((host) => !files.some((text) => text.includes(host)));
if (missing.length === hosts.length) {
  console.error('[bundle] the web bundle does not contain the configured profile —');
  console.error('[bundle] it was built before src/site.ts existed, or from a stale dist');
  process.exit(1);
}

console.log(`[bundle] web bundle carries the configured profile (${hosts.length - missing.length}/${hosts.length} hosts)`);
