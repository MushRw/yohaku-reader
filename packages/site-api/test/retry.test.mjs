/**
 * 两种「解不开」不能同等对待。
 *
 * 服务端偶尔对热门接口（`categories/filter` 实测过）返回空 body 或截断的
 * 响应——那不是密钥问题，重试一次就好。真正的解密失败换线路也没用，只会
 * 让一次请求白跑三遍。
 *
 * 这条分界线由 `SiteError.retryable` 承载，上面两处必须各自守住：
 *   - `response was not JSON` 标为 retryable，走线路轮换
 *   - `could not decrypt payload` 保持不可重试，立即上报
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

const makeStorage = () => {
  const mem = new Map();
  mem.set('yohaku.apiUrl', `https://${HOST_A}`);
  mem.set('yohaku.lines', JSON.stringify([
    { host: HOST_A, label: 'A' },
    { host: HOST_B, label: 'B' },
  ]));
  mem.set('yohaku.setting', JSON.stringify({ img_host: 'img.invalid' }));
  return {
    get: (k) => mem.get(k) ?? null,
    set: (k, v) => void mem.set(k, v),
    remove: (k) => void mem.delete(k),
  };
};

const asJson = (body) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const asHtml = () =>
  new Response('<html><body>502 Bad Gateway</body></html>', {
    status: 200,
    headers: { 'content-type': 'text/html' },
  });

const makeClient = (fetchImpl, maxAttempts = 3) =>
  new SiteClient({ storage: makeStorage(), fetchImpl, timeoutMs: 2_000, maxAttempts, budgetMs: 10_000 });

console.log('\n=== retry semantics ===');

{
  /* A body that is not JSON is the server dropping a response: the next
     attempt usually gets a real one, so it must not surface to the user. */
  let calls = 0;
  const client = makeClient(() => {
    calls += 1;
    return Promise.resolve(calls === 1 ? asHtml() : asJson({ code: 200, data: { ok: true } }));
  });

  const value = await client.get('/categories/filter', { page: 1 });
  check('a non-JSON body is retried', calls, 2);
  check('and the second answer is returned', value?.ok, true);
}

{
  /* Every attempt drops the body: two lines means two attempts, then it gives
     up rather than looping over the same host. */
  let calls = 0;
  const client = makeClient(() => {
    calls += 1;
    return Promise.resolve(asHtml());
  });

  let kind = null;
  try {
    await client.get('/categories/filter', { page: 1 });
  } catch (error) {
    kind = error.kind;
  }
  check('it still fails once every line has dropped one', kind, 'decrypt');
  check('without repeating a host', calls, 2);
}

{
  /* A cipher string that will not open is a key problem. Rotating the host
     cannot change the key, so the first failure is the answer. */
  let calls = 0;
  const client = makeClient(() => {
    calls += 1;
    return Promise.resolve(asJson({ code: 200, data: 'not-a-cipher' }));
  });

  let kind = null;
  try {
    await client.get('/categories/filter', { page: 1 });
  } catch (error) {
    kind = error.kind;
  }
  check('a payload that will not decrypt is reported', kind, 'decrypt');
  check('and is not retried', calls, 1);
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exitCode = 1;
