/**
 * Which line gets the first request, on a cold start.
 *
 * The line list is a list, not a ranking, and every freshly restored line
 * scores the same — so without a tiebreak the app opens on whichever host the
 * bootstrap document happens to name first. Measured against the live site,
 * that was a line answering 503: 1.5 s lost before the failover found a host
 * that worked, on every cold start.
 *
 * Two things now decide it: the line the client is configured with (the last
 * one that answered) and the counts saved from the previous session. The
 * second half only helps if it survives a restart, which is what the client
 * tests at the bottom assert.
 */

import { SiteClient, LineManager } from '../dist/index.js';

let pass = 0;
let fail = 0;
const check = (name, got, want) => {
  if (got === want) pass++;
  else {
    fail++;
    console.log(`FAIL ${name}\n  got  ${got}\n  want ${want}`);
  }
};

const HOST_A = 'line-a.invalid';
const HOST_B = 'line-b.invalid';
const HOST_C = 'line-c.invalid';
const LINES = [
  { host: HOST_A, label: 'A' },
  { host: HOST_B, label: 'B' },
  { host: HOST_C, label: 'C' },
];

/** A clock the test controls, so cooldowns can expire without waiting. */
let clock = 1_000;
const manager = () => new LineManager({ now: () => clock });

console.log('\n=== line pick ===');

{
  /* The behaviour this replaces, kept as the baseline the rest is measured
     against: all counts are zero, so declaration order decides. */
  const lines = manager();
  lines.setLines(LINES);
  check('declaration order without evidence', lines.pick().host, HOST_A);
  check('the configured line leads', lines.pick(undefined, HOST_C).host, HOST_C);
  check('an excluded line cannot lead', lines.pick(new Set([HOST_C]), HOST_C).host, HOST_A);
}

{
  /* A head start must not outlast evidence. */
  const lines = manager();
  lines.setLines(LINES);

  lines.reportSuccess(HOST_B, 300);
  check('a measured line outranks an unmeasured preference', lines.pick(undefined, HOST_C).host, HOST_B);

  clock += 60_000;
  const failed = manager();
  failed.setLines(LINES);
  failed.reportFailure(HOST_C, 'boom');
  check('a failure cancels the head start', failed.pick(undefined, HOST_C).host, HOST_A);
}

{
  /* Cooldowns are session state, but a cooling line must still be skipped when
     a healthy one exists. */
  const lines = manager();
  lines.setLines(LINES);
  lines.reportFailure(HOST_A, 'boom');
  check('a cooling line is skipped', lines.pick(undefined, HOST_A).host, HOST_B);
  clock += 300_000;
  check(
    'and comes back when it expires',
    lines.snapshot().find((s) => s.host === HOST_A).cooldownUntil <= clock,
    true,
  );
}

{
  /*
   * Restored counters are capped.
   *
   * A line that has answered fifty times in previous sessions must not stay
   * unbeatable after it goes bad — the score barely moves once reliability is
   * near one, so uncapped history would outlast the evidence by days.
   */
  const lines = manager();
  lines.setLines(LINES);
  lines.hydrate([{ host: HOST_A, success: 50, failure: 0, latencyMs: 300 }]);
  check('history is capped', lines.snapshot().find((s) => s.host === HOST_A).success, 4);

  clock += 60_000;
  for (let i = 0; i < 3; i += 1) lines.reportFailure(HOST_A, 'boom');
  clock += 300_000;
  check('a bad line loses to an unmeasured one', lines.pick().host !== HOST_A, true);

  /* Nothing is restored for a host that is not in the list: a stale name must
     not resurrect a line the bootstrap document no longer publishes. */
  const stale = manager();
  stale.setLines(LINES);
  stale.hydrate([{ host: 'gone.invalid', success: 4, latencyMs: 200 }]);
  check('unknown hosts are ignored', stale.snapshot().every((s) => s.success === 0), true);
}

/* ------------------------------------------------------------------ */
/* the client, end to end                                              */
/* ------------------------------------------------------------------ */

const storageOf = (mem) => ({
  get: (k) => mem.get(k) ?? null,
  set: (k, v) => void mem.set(k, v),
  remove: (k) => void mem.delete(k),
});

const makeMem = () => {
  const mem = new Map();
  mem.set('yohaku.lines', JSON.stringify(LINES));
  /* Enough to keep `/setting` out of the way; the host is irrelevant here. */
  mem.set('yohaku.setting', JSON.stringify({ img_host: 'img.invalid' }));
  return mem;
};

const okFetch = () => {
  const calls = [];
  const impl = (url) => {
    calls.push(new URL(url).host);
    return Promise.resolve({ ok: true, status: 200, json: async () => ({ code: 200, data: { ok: 1 } }) });
  };
  return { impl, calls };
};

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

{
  /* The line the app is pointed at answers first, not the first in the list. */
  const mem = makeMem();
  mem.set('yohaku.apiUrl', `https://${HOST_C}`);
  const { impl, calls } = okFetch();
  const client = new SiteClient({ storage: storageOf(mem), fetchImpl: impl });

  await client.get('/album', { id: 1 });
  check('the configured line answers first', calls[0], HOST_C);
}

{
  /* Health survives the restart, and the cap survives with it. */
  const mem = makeMem();
  mem.set('yohaku.apiUrl', `https://${HOST_B}`);
  const first = new SiteClient({ storage: storageOf(mem), fetchImpl: okFetch().impl });
  await first.get('/album', { id: 1 });
  await first.get('/album', { id: 2 });

  /* The write is coalesced; one second is the documented window. */
  await wait(1_200);
  const saved = JSON.parse(mem.get('yohaku.lineHealth') ?? '{}');
  check('health is written', saved[HOST_B]?.[0], 2);

  const restarted = new SiteClient({ storage: storageOf(mem), fetchImpl: okFetch().impl });
  const restored = restarted.lines.snapshot().find((s) => s.host === HOST_B);
  check('health is restored', restored.success, 2);
  /* And the other lines stay clean, so the restored one leads. */
  const clean = restarted.lines.snapshot().filter((s) => s.host !== HOST_B);
  check('untouched lines carry nothing', clean.every((s) => s.success === 0 && s.failure === 0), true);
}

{
  /* Where the reader is told to open connections. */
  const client = new SiteClient({ storage: storageOf(makeMem()), fetchImpl: okFetch().impl });
  const hosts = client.imageHosts();
  check('mirrors are listed', hosts.length >= 2, true);
  check('the configured image host is included', hosts.includes('img.invalid'), true);
  check('no duplicate hosts', new Set(hosts).size, hosts.length);
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exitCode = 1;
