/**
 * Negative cases for the public-mirror gate.
 *
 * The gate is the last thing standing between a private commit and a public
 * branch, so it is tested by building throwaway git repositories that contain
 * exactly the mistakes it exists to stop: private paths, archive bytes behind
 * innocent extensions, unexpected binaries, and credential shapes — including
 * content that was deleted from HEAD but remains in history.
 *
 * Every invocation passes `--root` so the working repository is never inspected.
 */
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';

const execFileAsync = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const CHECK = join(HERE, 'public-leak-check.mjs');

async function git(cwd, args) {
  return execFileAsync('git', args, { cwd, encoding: 'utf8' });
}

async function makeRepo(t) {
  const dir = await mkdtemp(join(tmpdir(), 'yecomic-leak-'));
  t.after(() => rm(dir, { recursive: true, force: true }).catch(() => undefined));
  await git(dir, ['init', '-q']);
  await git(dir, ['config', 'user.email', 'test@example.invalid']);
  await git(dir, ['config', 'user.name', 'Leak Test']);
  await git(dir, ['config', 'commit.gpgsign', 'false']);
  return dir;
}

async function commit(dir, files, message = 'fixture') {
  for (const [path, content] of Object.entries(files)) {
    if (content === null) {
      await git(dir, ['rm', '-q', '-f', '--ignore-unmatch', path]);
      continue;
    }
    const full = join(dir, ...path.split('/'));
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content);
    await git(dir, ['add', '-f', '--', path]);
  }
  await git(dir, ['commit', '-q', '--allow-empty', '-m', message]);
}

async function runCheck(dir) {
  const args = [CHECK, `--root=${dir}`];
  try {
    const { stdout, stderr } = await execFileAsync('node', args, { encoding: 'utf8' });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code ?? 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
  }
}

function expectFinding(result, kind, detailPart = '') {
  assert.notEqual(result.code, 0, `expected failure, got: ${result.stdout}`);
  assert.match(result.stderr, new RegExp(`\\[${kind}\\]`));
  if (detailPart) assert.ok(result.stderr.includes(detailPart), result.stderr);
}

test('clean repository passes', async (t) => {
  const dir = await makeRepo(t);
  await commit(dir, { 'README.md': '# fixture\n' });
  const result = await runCheck(dir);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /public-leak-check: OK/);
});

test('private path in the tree is refused', async (t) => {
  const dir = await makeRepo(t);
  await commit(dir, { 'README.md': 'ok\n' });
  await commit(dir, { 'out/yecomic-site.ysrc': 'stub\n' });
  expectFinding(await runCheck(dir), 'forbidden path', 'out/yecomic-site.ysrc');
});

test('.env file is refused', async (t) => {
  const dir = await makeRepo(t);
  await commit(dir, { '.env.local': 'A=1\n' });
  expectFinding(await runCheck(dir), 'forbidden path', '.env.local');
});

test('secret removed from HEAD but kept in history is still found', async (t) => {
  const dir = await makeRepo(t);
  await commit(dir, { 'leak.txt': `token=ghp_${'a'.repeat(36)}\n` });
  await commit(dir, { 'leak.txt': null });
  expectFinding(await runCheck(dir), 'github token', 'historical blob');
});

test('github token in a commit message is refused', async (t) => {
  const dir = await makeRepo(t);
  await commit(dir, { 'a.txt': 'hello\n' }, `pushed ghp_${'b'.repeat(36)} by accident`);
  expectFinding(await runCheck(dir), 'commit message', 'commit');
});

test('archive bytes behind a harmless extension are refused', async (t) => {
  const dir = await makeRepo(t);
  await commit(dir, { 'data.bin': Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]) });
  expectFinding(await runCheck(dir), 'archive payload', 'data.bin');
});

test('unexpected binary is refused', async (t) => {
  const dir = await makeRepo(t);
  await commit(dir, { 'blob.dat': Buffer.from([0x00, 0x01, 0x02, 0x03]) });
  expectFinding(await runCheck(dir), 'unexpected binary', 'blob.dat');
});

test('github token shape is refused', async (t) => {
  const dir = await makeRepo(t);
  await commit(dir, { 'config.txt': `token=ghp_${'a'.repeat(36)}\n` });
  expectFinding(await runCheck(dir), 'github token', 'config.txt');
});
