#!/usr/bin/env node
/**
 * Run the integration test against the live server.
 *
 * The test reads `YOHAKU_LIVE` to decide whether to run at all, and npm scripts
 * have no portable way to set an environment variable for the command they
 * call (`FOO=1 cmd` is sh-only, `set FOO=1 &&` is cmd-only). Spawning the
 * runner with an env we control sidesteps the shell entirely.
 *
 * Kept async: `spawnSync` fails with EBUSY on some Windows setups.
 */
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const child = spawn(process.execPath, ['--test', 'packages/site-api/test/integration.test.mjs'], {
  cwd: ROOT,
  stdio: 'inherit',
  env: { ...process.env, YOHAKU_LIVE: '1' },
});

child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 1);
});
