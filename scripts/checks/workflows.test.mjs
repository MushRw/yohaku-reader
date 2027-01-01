/**
 * Guard the workflow files themselves.
 *
 * A typo in `.github/workflows/*.yml` — or in the bash a `run:` step embeds —
 * only shows up when GitHub tries to start the job, by which point the push is
 * already out and the failure reads like an infrastructure problem. Parse
 * every workflow here and syntax-check each bash `run:` block so the mistake
 * lands in `npm test` instead.
 *
 * `${{ ... }}` is GitHub expression syntax, not shell; it is replaced by a
 * placeholder before bash sees the script, exactly like the runner
 * substitutes it before handing the script over.
 */
import { readdir, readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from 'yaml';

const execFileAsync = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const WORKFLOWS = join(HERE, '..', '..', '.github', 'workflows');

// Shells whose grammar is bash's; a step that asks for pwsh/python is its own
// dialect and is left alone.
const BASH_SHELLS = new Set([undefined, null, '', 'bash', 'sh']);

async function workflowFiles() {
  const names = await readdir(WORKFLOWS);
  return names.filter((name) => /\.ya?ml$/.test(name)).sort();
}

function scriptsOf(workflow) {
  const out = [];
  for (const [jobId, job] of Object.entries(workflow.jobs ?? {})) {
    for (const [index, step] of (job.steps ?? []).entries()) {
      if (typeof step?.run !== 'string') continue;
      const shell = step.shell === undefined ? job.defaults?.run?.shell : step.shell;
      out.push({ job: jobId, step: step.name ?? step.uses ?? `#${index}`, shell, script: step.run });
    }
  }
  return out;
}

test('every workflow file parses and is shaped like a workflow', async () => {
  const files = await workflowFiles();
  assert.ok(files.length > 0, 'no workflow files found');
  for (const file of files) {
    const doc = parse(await readFile(join(WORKFLOWS, file), 'utf8'));
    assert.ok(doc && typeof doc === 'object', `${file}: not a mapping`);
    assert.equal(typeof doc.name, 'string', `${file}: missing name`);
    assert.notEqual(doc.on, undefined, `${file}: missing on:`);
    assert.ok(doc.jobs && typeof doc.jobs === 'object', `${file}: missing jobs:`);
    for (const [id, job] of Object.entries(doc.jobs)) {
      assert.ok(job && job['runs-on'], `${file}: job ${id} has no runs-on`);
      assert.ok(Array.isArray(job.steps) && job.steps.length > 0, `${file}: job ${id} has no steps`);
      for (const step of job.steps) {
        assert.ok(step && (step.uses || typeof step.run === 'string'), `${file}: job ${id} has a step with neither uses nor run`);
      }
    }
  }
});

test('every bash run block is valid shell', async (t) => {
  for (const file of await workflowFiles()) {
    const doc = parse(await readFile(join(WORKFLOWS, file), 'utf8'));
    for (const { job, step, shell, script } of scriptsOf(doc)) {
      if (!BASH_SHELLS.has(shell)) continue;
      const substituted = script.replace(/\$\{\{[\s\S]*?\}\}/g, 'expr');
      try {
        await execFileAsync('bash', ['-n', '-c', substituted]);
      } catch (error) {
        if (error.code === 'ENOENT') {
          t.skip('bash is not installed');
          return;
        }
        assert.fail(`${file} · ${job} · ${step}: bash -n failed\n${error.stderr || error.message}`);
      }
    }
  }
});
