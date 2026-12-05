/**
 * Offline detection.
 *
 * The app shows an "offline" notice so the user knows why a chapter will not
 * open. Two things have to hold for it to be honest:
 *
 * 1. A request that cannot reach the server must report a network error.
 * 2. The probe that checks whether the server is back must not be answered
 *    from the HTTP cache — a cached answer says "reachable" while the network
 *    is dead, and the notice would come down again right after it went up.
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

const mem = new Map();
const storage = {
  get: (k) => mem.get(k) ?? null,
  set: (k, v) => void mem.set(k, v),
  remove: (k) => void mem.delete(k),
};

/* A fetch that always fails the way a blocked host does. */
const deadFetch = async () => {
  throw new TypeError('Failed to fetch');
};

let networkErrors = 0;
let networkOk = 0;
const client = new SiteClient({
  storage,
  fetchImpl: deadFetch,
  maxAttempts: 1,
  onNetworkError: () => {
    networkErrors += 1;
  },
  onNetworkOk: () => {
    networkOk += 1;
  },
});

/* Pretend the client already knows a line, so it does not try to bootstrap. */
client.lines.setLines([{ host: 'api.example.test', label: 'test' }]);
client.setApiHost('api.example.test');

let threw = null;
try {
  await client.get('promote');
} catch (error) {
  threw = error;
}

check('a dead host raises an error', threw !== null, true);
check('the error is a network error', threw?.kind, 'network');
/* Two requests fail: the `/setting` pre-fetch that `ensureReady` makes, then
   the actual one. Both are network failures. */
check('the network callback fired', networkErrors >= 1, true);
check('the success callback did not fire', networkOk, 0);

/* ------------------------------------------------------------------ */
/* The health probe must skip the cache                               */
/* ------------------------------------------------------------------ */

const seen = [];
const cachingFetch = async (url, init) => {
  seen.push({ url, cache: init?.cache ?? 'default' });
  return {
    ok: true,
    status: 200,
    json: async () => ({ code: 200, data: { categories: [] } }),
  };
};

/* `skipSetting` avoids the `/setting` pre-fetch, so the only request seen
   here is the one under test. */
const probe = new SiteClient({ storage, fetchImpl: cachingFetch, maxAttempts: 1 });
probe.lines.setLines([{ host: 'api.example.test', label: 'test' }]);
probe.setApiHost('api.example.test');
await probe.get('categories', {}, { noCache: true, skipSetting: true });

check('the probe bypasses the cache', seen[0].cache, 'no-store');

/* A normal request keeps the default caching behaviour — the app relies on
   it for the page images. */
const normal = new SiteClient({ storage, fetchImpl: cachingFetch, maxAttempts: 1 });
normal.lines.setLines([{ host: 'api.example.test', label: 'test' }]);
normal.setApiHost('api.example.test');
await normal.get('categories', {}, { skipSetting: true });

check('ordinary requests stay cacheable', seen[1].cache, 'default');

console.log(`# === ${pass} passed, ${fail} failed ===`);
if (fail > 0) process.exit(1);
