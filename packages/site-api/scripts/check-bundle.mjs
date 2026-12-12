/**
 * Fails the build if the web bundle still carries the site's identity.
 *
 * The site is a `.ysrc` the user imports now, so the app must not know its
 * hosts or its salts — that is the point of the split, and it is the kind of
 * promise that quietly stops being true. A leftover import of the site client,
 * a constant that reached the bundle through a helper module, and the identity
 * is back inside every installer without anything failing.
 *
 * Negative assertion, unlike the check this replaces: the presence of a host
 * is the bug. Names are never printed — only how many were looked for and how
 * many were found — so a CI log is not a place to learn the deployment's
 * endpoints.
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

/* Hosts, plus the salts: a request signature compiled into the app is just as
   much a leak as the endpoint it signs for. */
const needles = [
  ...[...profile.matchAll(/https:\/\/([^/'"\s]+)/g)].map((m) => m[1]),
  ...[...profile.matchAll(/(?:Salt|Salts)\s*[:=]\s*\[?\s*'([^']+)'/g)].map((m) => m[1]),
].filter((value) => value.length >= 6);

if (needles.length === 0) {
  console.error('[bundle] src/site.ts declares no hosts or salts — it is the stub copied from site.example.ts');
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

const found = needles.filter((needle) => files.some((text) => text.includes(needle)));
if (found.length > 0) {
  console.error(
    `[bundle] the web bundle still carries the site: ${found.length}/${needles.length} identifiers found.`,
  );
  console.error('[bundle] it belongs in sources/site (the .ysrc), not in the app.');
  process.exit(1);
}

console.log(`[bundle] web bundle carries none of the site's ${needles.length} identifiers`);
