/**
 * Writes `packages/site-api/src/site.ts` from the `SITE_PROFILE_B64` secret.
 *
 * `site.ts` is git-ignored, so a CI checkout has no site identity and
 * `ensure-site.mjs` silently falls back to the committed stub. The resulting
 * binary builds fine, launches fine, and fails every request with
 * "no site profile" — a broken release that looks healthy in the log. So the
 * workflows call this *before* `npm ci` (postinstall would create the stub
 * first and, since `ensure-site` never overwrites, the stub would win) and
 * this script refuses to continue without a real profile.
 *
 * The value is base64 of the whole file rather than individual fields: it
 * keeps the multi-line TS module, the Chinese comments and the salts intact
 * through YAML and shell quoting, and it is one thing to rotate.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const target = join(here, '..', 'src', 'site.ts');
const raw = process.env.SITE_PROFILE_B64?.trim();

const fail = (message) => {
  console.error(`[site] ${message}`);
  console.error('[site] generate it locally with:');
  console.error(
    '[site]   node -e "console.log(require(\'fs\').readFileSync(\'packages/site-api/src/site.ts\').toString(\'base64\'))"',
  );
  console.error('[site] then store the output as the SITE_PROFILE_B64 repository secret');
  process.exit(1);
};

if (!raw) fail('SITE_PROFILE_B64 is empty, so the build would ship the stub profile');

let text;
try {
  text = Buffer.from(raw, 'base64').toString('utf8');
} catch (error) {
  fail(`SITE_PROFILE_B64 is not valid base64: ${error.message}`);
}

if (!text.includes('export const SITE')) {
  fail('decoded secret does not look like site.ts (no `export const SITE`)');
}

/* The stub points at an RFC 2606 reserved host; detecting it here turns the
   "someone pasted the wrong value" case into a failed build instead of an app
   that cannot reach anything. */
if (text.includes('example.invalid')) {
  fail('decoded secret is the committed stub, not a real profile');
}

mkdirSync(dirname(target), { recursive: true });
writeFileSync(target, text);
console.log(`[site] wrote src/site.ts from secret (${text.length} chars)`);
