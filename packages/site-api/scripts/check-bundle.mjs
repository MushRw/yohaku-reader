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
   much a leak as the endpoint it signs for.
   Hosts come in three shapes in the profile — inside a bootstrap URL, as a
   bare line host, and as a `*.domain` allow-list entry — so all three are
   collected. Missing one is how a template keeps a real domain for months. */
const needles = [
  ...[...profile.matchAll(/https?:\/\/([^/'"\s]+)/g)].map((m) => m[1]),
  ...[...profile.matchAll(/'([a-z0-9*][a-z0-9*.-]*\.[a-z]{2,})'/gi)].map((m) =>
    m[1].replace(/^\*\./, ''),
  ),
  ...[...profile.matchAll(/(?:Salt|Salts)\s*[:=]\s*\[?\s*'([^']+)'/g)].map((m) => m[1]),
]
  .filter((value) => value.length >= 6)
  .filter((value, index, all) => all.indexOf(value) === index);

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

/* The committed templates are the other half of the promise. The bundle check
   says "the app forgot the site"; this one says "and the repository does not
   remember it either". A template is supposed to hold placeholders, so a real
   host there is the same failure as a host in dist. */
const templates = [
  join(here, '..', '..', '..', 'sources', 'site', 'main.js.in'),
  join(here, '..', '..', '..', 'sources', 'site', 'manifest.json.in'),
];

function scan(label, texts) {
  const hits = needles.filter((needle) => texts.some((text) => text.includes(needle)));
  if (hits.length > 0) {
    console.error(
      `[bundle] ${label} still carries the site: ${hits.length}/${needles.length} identifiers found.`,
    );
    return false;
  }
  console.log(`[bundle] ${label} carries none of the site's ${needles.length} identifiers`);
  return true;
}

let ok = scan('the web bundle', files);

const templateTexts = [];
for (const path of templates) {
  try {
    templateTexts.push(readFileSync(path, 'utf8'));
  } catch {
    console.error(`[bundle] cannot read ${path}`);
    ok = false;
  }
}
if (templateTexts.length > 0 && !scan('the committed templates', templateTexts)) ok = false;

if (!ok) {
  console.error('[bundle] the site belongs in the built .ysrc, nowhere else in the tree.');
  process.exit(1);
}
