/**
 * Worker tests without a Cloudflare account: D1 is a thin adapter over Node's
 * built-in SQLite. Every migration is executed verbatim and in order, so a
 * schema/query mismatch fails here rather than on the first deployed request.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { fetchHandler } from '../src/worker.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const BASE = 'https://yecomic.test';

function fakeD1(sqlite) {
  return {
    prepare(sql) {
      const statement = sqlite.prepare(sql);
      let args = [];
      const bound = {
        bind(...values) {
          args = values;
          return bound;
        },
        async first() {
          return statement.get(...args) ?? null;
        },
        async all() {
          return { results: statement.all(...args), success: true };
        },
        async run() {
          const info = statement.run(...args);
          return { success: true, meta: { changes: info.changes } };
        },
      };
      return bound;
    },
  };
}

function makeEnv() {
  const sqlite = new DatabaseSync(':memory:');
  const dir = join(HERE, '../migrations');
  for (const name of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(join(dir, name), 'utf8'));
  }
  return { DB: fakeD1(sqlite), sqlite };
}

async function call(env, path, { method = 'GET', cookie, body, origin } = {}) {
  const headers = {};
  if (cookie) headers.cookie = cookie;
  if (origin) headers.origin = origin;
  let payload;
  if (body instanceof FormData) payload = body;
  else if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const response = await fetchHandler(new Request(BASE + path, { method, headers, body: payload }), env);
  const setCookie = response.headers.get('set-cookie');
  const text = await response.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: response.status, data, headers: response.headers, setCookie };
}

function sessionFrom(response) {
  assert.ok(response.setCookie, 'expected a session cookie');
  return response.setCookie.split(';')[0];
}

function uploadForm(fields, bytes) {
  const form = new FormData();
  form.append('name', fields.name ?? '测试源');
  form.append('version', fields.version ?? '1.0.0');
  form.append('file', new Blob([bytes], { type: 'application/zip' }), 'test.ysrc');
  return form;
}

test('health endpoint identifies a cloud deployment', async () => {
  const env = makeEnv();
  const res = await call(env, '/api/health');
  assert.equal(res.status, 200);
  assert.deepEqual(res.data, { ok: true, cloud: true });
});

test('register, me, logout and login round trip', async () => {
  const env = makeEnv();

  const short = await call(env, '/api/auth/register', { method: 'POST', body: { email: 'a@example.com', password: 'short' } });
  assert.equal(short.status, 400);

  const badEmail = await call(env, '/api/auth/register', { method: 'POST', body: { email: 'nope', password: 'longenough' } });
  assert.equal(badEmail.status, 400);

  const created = await call(env, '/api/auth/register', {
    method: 'POST',
    body: { email: 'Reader@Example.com', password: 'correct-horse' },
  });
  assert.equal(created.status, 201);
  assert.deepEqual(created.data, { user: { email: 'reader@example.com' } });
  const cookie = sessionFrom(created);

  const duplicate = await call(env, '/api/auth/register', {
    method: 'POST',
    body: { email: 'reader@example.com', password: 'another-pass' },
  });
  assert.equal(duplicate.status, 409);

  const me = await call(env, '/api/auth/me', { cookie });
  assert.equal(me.status, 200);
  assert.equal(me.data.user.email, 'reader@example.com');

  const anon = await call(env, '/api/auth/me');
  assert.equal(anon.status, 401);

  const wrong = await call(env, '/api/auth/login', {
    method: 'POST',
    body: { email: 'reader@example.com', password: 'wrong-password' },
  });
  assert.equal(wrong.status, 401);

  const logout = await call(env, '/api/auth/logout', { method: 'POST', cookie });
  assert.equal(logout.status, 200);
  assert.match(logout.setCookie, /Max-Age=0/);
  assert.equal((await call(env, '/api/auth/me', { cookie })).status, 401);

  const login = await call(env, '/api/auth/login', {
    method: 'POST',
    body: { email: 'READER@example.com', password: 'correct-horse' },
  });
  assert.equal(login.status, 200);
  assert.equal(login.data.user.email, 'reader@example.com');
  const freshCookie = sessionFrom(login);
  assert.equal((await call(env, '/api/auth/me', { cookie: freshCookie })).status, 200);
});

test('each user only sees their own packages', async () => {
  const env = makeEnv();
  const a = sessionFrom(
    await call(env, '/api/auth/register', { method: 'POST', body: { email: 'a@example.com', password: 'password-a' } }),
  );
  const b = sessionFrom(
    await call(env, '/api/auth/register', { method: 'POST', body: { email: 'b@example.com', password: 'password-b' } }),
  );

  const bytes = new Uint8Array([80, 75, 3, 4, 1, 2, 3, 4]);
  const uploaded = await call(env, '/api/sources/site', {
    method: 'PUT',
    cookie: a,
    body: uploadForm({ name: '站点图源', version: '1.0.0+abcd1234' }, bytes),
  });
  assert.equal(uploaded.status, 201);
  assert.equal(uploaded.data.package.id, 'site');
  assert.equal(uploaded.data.package.size, bytes.length);
  assert.match(uploaded.data.package.sha256, /^[0-9a-f]{64}$/);

  const listed = await call(env, '/api/sources', { cookie: a });
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.data.packages.map((p) => p.id), ['site']);
  assert.equal(listed.data.packages[0].version, '1.0.0+abcd1234');

  const downloaded = await call(env, '/api/sources/site', { cookie: a });
  assert.equal(downloaded.status, 200);
  assert.equal(downloaded.headers.get('content-type'), 'application/zip');
  // call() parsed the body as text; read the raw response again for exact bytes.
  const raw = await fetchHandler(new Request(`${BASE}/api/sources/site`, { headers: { cookie: a } }), env);
  assert.deepEqual(new Uint8Array(await raw.arrayBuffer()), bytes);

  assert.equal((await call(env, '/api/sources', { cookie: b })).data.packages.length, 0);
  assert.equal((await call(env, '/api/sources/site', { cookie: b })).status, 404);
  assert.equal((await call(env, '/api/sources/site', { method: 'DELETE', cookie: b })).status, 404);
  assert.equal((await call(env, '/api/sources', { cookie: a })).data.packages.length, 1);

  // Overwrite replaces metadata and bytes in place.
  const next = new Uint8Array([80, 75, 3, 4, 9, 9]);
  const replaced = await call(env, '/api/sources/site', {
    method: 'PUT',
    cookie: a,
    body: uploadForm({ name: '站点图源', version: '1.0.1' }, next),
  });
  assert.equal(replaced.status, 200);
  const after = await call(env, '/api/sources', { cookie: a });
  assert.equal(after.data.packages[0].version, '1.0.1');
  assert.equal(after.data.packages[0].size, next.length);

  const removed = await call(env, '/api/sources/site', { method: 'DELETE', cookie: a });
  assert.equal(removed.status, 200);
  assert.equal((await call(env, '/api/sources', { cookie: a })).data.packages.length, 0);
  assert.equal((await call(env, '/api/sources/site', { cookie: a })).status, 404);
});

test('upload guards: auth, id shape, size and cross-origin mutations', async () => {
  const env = makeEnv();
  const cookie = sessionFrom(
    await call(env, '/api/auth/register', { method: 'POST', body: { email: 'x@example.com', password: 'password-x' } }),
  );

  assert.equal(
    (await call(env, '/api/sources/site', { method: 'PUT', body: uploadForm({}, new Uint8Array([1])) })).status,
    401,
  );
  assert.equal(
    (
      await call(env, '/api/sources/Not%20Valid', {
        method: 'PUT',
        cookie,
        body: uploadForm({}, new Uint8Array([1])),
      })
    ).status,
    400,
  );

  const huge = new Uint8Array(2 * 1024 * 1024 + 1);
  const tooBig = await call(env, '/api/sources/huge', {
    method: 'PUT',
    cookie,
    body: uploadForm({}, huge),
  });
  assert.equal(tooBig.status, 413);

  const crossSite = await call(env, '/api/auth/logout', {
    method: 'POST',
    cookie,
    origin: 'https://evil.example',
  });
  assert.equal(crossSite.status, 403);
});

test('relay forwards MangaDex GETs with a client UA and refuses everything else', async () => {
  const env = makeEnv();
  const realFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    seen.push({ url: request.url, method: request.method, ua: request.headers.get('user-agent'), accept: request.headers.get('accept') });
    return new Response(Uint8Array.from([1, 2, 3]), {
      status: 200,
      headers: { 'content-type': 'image/jpeg', 'cache-control': 'public, max-age=60' },
    });
  };
  try {
    const raw = await fetchHandler(new Request(BASE + '/api/relay/mangadex/uploads/covers/a/b.256.jpg?v=2', { headers: { origin: 'https://app.example' } }), env);
    assert.equal(raw.status, 200);
    assert.deepEqual([...new Uint8Array(await raw.arrayBuffer())], [1, 2, 3]);
    assert.equal(raw.headers.get('access-control-allow-origin'), '*');
    assert.equal(raw.headers.get('content-type'), 'image/jpeg');
    assert.equal(raw.headers.get('cache-control'), 'public, max-age=60');
    assert.deepEqual(seen[0], {
      url: 'https://uploads.mangadex.org/covers/a/b.256.jpg?v=2',
      method: 'GET',
      ua: 'YeComic/1.0 (+https://github.com/MushRw/yecomic)',
      accept: '*/*',
    });
    const head = await fetchHandler(new Request(BASE + '/api/relay/mangadex/api/manga', { method: 'HEAD' }), env);
    assert.equal(head.status, 200);
    assert.equal(seen[1].method, 'HEAD');

    assert.equal((await call(env, '/api/relay/mangadex/api/manga?limit=1', { method: 'POST' })).status, 405);
    assert.equal((await call(env, '/api/relay/mangadex/other/x')).status, 404);
    assert.equal((await call(env, '/api/relay/mangadex/api//evil.example/x')).status, 200);
    assert.equal(seen[seen.length - 1].url, 'https://api.mangadex.org/evil.example/x');
    assert.equal((await call(env, '/api/relay/mangadex/api/..%2f..%2fevil')).status, 200);
    assert.equal(seen[seen.length - 1].url, 'https://api.mangadex.org/..%2f..%2fevil');
  } finally {
    globalThis.fetch = realFetch;
  }
});
