/**
 * Hard deadline on a request.
 *
 * Not every transport honours `AbortSignal`: the Android WebView bridge in
 * Capacitor drops it and gives its native socket no timeout either, so a
 * request to a silently dropped route stays pending for minutes. The client
 * must therefore stop waiting on its own clock, fail over to another line, and
 * hand the error back — otherwise the UI spins forever and the offline banner
 * never appears, because no failure ever reaches it.
 *
 * A stub fetch that never settles is the honest way to test this: no timer, no
 * reject, nothing the engine can rescue the promise with.
 */

import { SiteClient } from '../dist/index.js';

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

const makeStorage = (withSetting) => {
  const mem = new Map();
  mem.set('yohaku.apiUrl', `https://${HOST_A}`);
  mem.set('yohaku.lines', JSON.stringify([
    { host: HOST_A, label: 'A' },
    { host: HOST_B, label: 'B' },
  ]));
  if (withSetting) mem.set('yohaku.setting', JSON.stringify({ img_host: 'img.invalid' }));
  return {
    get: (k) => mem.get(k) ?? null,
    set: (k, v) => void mem.set(k, v),
    remove: (k) => void mem.delete(k),
  };
};

/** Counts calls per host and never settles. */
const hangingFetch = () => {
  const calls = [];
  const impl = (url) => {
    calls.push(new URL(url).host);
    return new Promise(() => {});
  };
  return { impl, calls };
};

const time = async (run) => {
  const started = Date.now();
  try {
    await run();
  } catch {
    /* the error itself is asserted separately */
  }
  return Date.now() - started;
};

console.log('\n=== deadline ===');

{
  /* Budget smaller than a second attempt: one call, on time, then an error. */
  const { impl, calls } = hangingFetch();
  const client = new SiteClient({
    storage: makeStorage(true),
    fetchImpl: impl,
    timeoutMs: 120,
    maxAttempts: 3,
    budgetMs: 1_600,
  });

  let kind = null;
  const elapsed = await time(async () => {
    try {
      await client.get('/album', { id: 1 });
    } catch (error) {
      kind = error.kind;
      throw error;
    }
  });

  check('hung transport reports a timeout', kind, 'timeout');
  check('gives up within the attempt timeout', elapsed < 900, true);
  check('does not burn attempts it has no time for', calls.length, 1);
}

{
  /* A budget wide enough for three attempts must actually fail over. */
  const { impl, calls } = hangingFetch();
  const client = new SiteClient({
    storage: makeStorage(true),
    fetchImpl: impl,
    timeoutMs: 120,
    maxAttempts: 3,
    budgetMs: 5_000,
  });

  let kind = null;
  const elapsed = await time(async () => {
    try {
      await client.get('/album', { id: 1 });
    } catch (error) {
      kind = error.kind;
      throw error;
    }
  });

  check('timeout after every attempt', kind, 'timeout');
  check('tries a different line each time', calls.length, 2);
  check('no duplicate host inside one request', new Set(calls).size, calls.length);
  check('still bounded', elapsed < 2_000, true);
}

{
  /* The signal still works where the transport honours it; that path must not
     be shadowed by the deadline. */
  const client = new SiteClient({
    storage: makeStorage(true),
    fetchImpl: (url, init) =>
      new Promise((_, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const abort = new Error('aborted');
          abort.name = 'AbortError';
          reject(abort);
        });
      }),
    timeoutMs: 150,
    maxAttempts: 1,
    budgetMs: 1_600,
  });

  let kind = null;
  await time(async () => {
    try {
      await client.get('/album', { id: 1 });
    } catch (error) {
      kind = error.kind;
    }
  });
  check('abort is reported as a timeout, not as a cancel', kind, 'timeout');
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exitCode = 1;
