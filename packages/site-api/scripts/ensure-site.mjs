/**
 * Creates `packages/site-api/src/site.ts` from the committed stub when it is
 * missing, and reports whether the build is still on the stub.
 *
 * `site.ts` holds the deployment's hosts and salts and is git-ignored, so a
 * fresh clone has no site identity at all. Without this step the TypeScript
 * build would fail on an unresolved import before the user could read any
 * instructions; with it, `npm install` is enough to get a building tree.
 *
 * Runs from `postinstall` and from the API package's `prebuild`, so both the
 * "clean clone" and "build after pulling" paths are covered. Never overwrites
 * an existing file — real values must survive.
 *
 * `--check` (npm run site:check) exits non-zero on the stub, which is what a
 * release build should do: shipping a binary that cannot reach any server is
 * always a mistake, and it is silent otherwise.
 */

import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const checkOnly = process.argv.includes('--check');

const here = dirname(fileURLToPath(import.meta.url));
const target = join(here, '..', 'src', 'site.ts');
const example = join(here, '..', 'src', 'site.example.ts');

if (!existsSync(target)) {
  copyFileSync(example, target);
  console.log('[site] created src/site.ts from site.example.ts (stub profile)');
}

const onStub = readFileSync(target, 'utf8') === readFileSync(example, 'utf8');

if (onStub) {
  console.log('[site] profile is the committed stub: fill in src/site.ts to reach a real server');
  if (checkOnly) process.exit(1);
} else if (checkOnly) {
  console.log('[site] profile is configured');
}
