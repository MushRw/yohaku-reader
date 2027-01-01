/**
 * Cloudflare Worker for the hosted YeComic build.
 *
 * Four jobs, all on the same origin as the app:
 *
 *   1. Accounts: email + password (PBKDF2-SHA256) and a HttpOnly session
 *      cookie. There is no admin surface and no password reset mail; a
 *      deployment that wants either adds it here.
 *   2. Per-user `.ysrc` storage in D1: metadata and archive bytes live on the
 *      same row. Every query is scoped by `user_id`, so one account can never
 *      list or download another's source. A `.ysrc` carries the upstream
 *      salts; treating it as private per-user data is the reason this layer
 *      exists. Bytes were originally meant for R2, but R2 needs a payment
 *      method to enable; packages are small and capped per account, so D1
 *      alone keeps the deployment to one binding.
 *   3. Static assets: everything that is not `/api/*` is the built SPA. Image
 *      bytes are deliberately absent from this Worker — the reader's `<img>`
 *      tags fetch them straight from the image hosts in the browser, so CF
 *      never proxies page traffic.
 *   4. `/api/relay/mangadex/*`: a read-only relay for the example MangaDex
 *      source. That API puts a bot challenge in front of browser user agents,
 *      and a page cannot change its own User-Agent; this route adds a client
 *      UA server-side. Fixed upstream hosts and GET/HEAD only — never an open
 *      proxy.
 *
 * Password hashing uses WebCrypto only (no Node built-ins), which is why the
 * same module runs in `wrangler dev` and in the Node test suite.
 */

const SESSION_COOKIE = 'yecomic_session';
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
const PBKDF2_ITERATIONS = 100_000;
const MAX_PACKAGE_BYTES = 2 * 1024 * 1024;
const MAX_PACKAGES_PER_USER = 50;
const PACKAGE_ID_RE = /^[a-z0-9_-]{1,32}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const encoder = new TextEncoder();

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...headers,
    },
  });

const fail = (status, error) => json({ error }, status);

function bytesToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

/** BLOB columns come back as ArrayBuffer, a typed array, or a number array
 *  depending on the D1/Node sqlite runtime; normalise all three. */
function toBytes(value) {
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (Array.isArray(value)) return Uint8Array.from(value);
  return new Uint8Array(0);
}

function base64Url(bytes) {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomBytes(length) {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

async function sha256Hex(input) {
  const data = typeof input === 'string' ? encoder.encode(input) : input;
  const digest = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function hashPassword(password, salt, iterations) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    key,
    256,
  );
  return bytesToBase64(new Uint8Array(bits));
}

/** Length-independent comparison of two same-length secret strings. */
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function readCookie(request, name) {
  const header = request.headers.get('cookie') || '';
  for (const part of header.split(';')) {
    const at = part.indexOf('=');
    if (at < 0) continue;
    if (part.slice(0, at).trim() !== name) continue;
    return part.slice(at + 1).trim();
  }
  return '';
}

function sessionCookie(request, token, maxAge) {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

/**
 * Block cross-site mutations that somehow carry a session cookie. SameSite=Lax
 * already stops browser cross-site POSTs; this also covers a request that
 * omits the cookie but tries to drive an action from another origin in a
 * client that does not enforce SameSite.
 */
function sameOrigin(request) {
  const origin = request.headers.get('origin');
  if (!origin) return true;
  try {
    return new URL(origin).host === new URL(request.url).host;
  } catch {
    return false;
  }
}

async function readJsonBody(request) {
  try {
    const value = await request.json();
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

async function createSession(env, userId, request) {
  const token = base64Url(randomBytes(32));
  const tokenHash = await sha256Hex(token);
  const now = Math.floor(Date.now() / 1000);
  await env.DB.prepare(
    'INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
  )
    .bind(tokenHash, userId, now, now + SESSION_TTL_SECONDS)
    .run();
  return { token, cookie: sessionCookie(request, token, SESSION_TTL_SECONDS) };
}

async function currentSession(request, env) {
  const token = readCookie(request, SESSION_COOKIE);
  if (!token) return null;
  const tokenHash = await sha256Hex(token);
  const now = Math.floor(Date.now() / 1000);
  const row = await env.DB.prepare(
    'SELECT u.id AS id, u.email AS email, s.token_hash AS token_hash ' +
      'FROM sessions s JOIN users u ON u.id = s.user_id ' +
      'WHERE s.token_hash = ? AND s.expires_at > ?',
  )
    .bind(tokenHash, now)
    .first();
  if (!row) return null;
  return { id: String(row.id), email: String(row.email), tokenHash: String(row.token_hash) };
}

function packageFromRow(row) {
  return {
    id: String(row.id),
    name: String(row.name),
    version: String(row.version),
    size: Number(row.size),
    sha256: String(row.sha256),
    updatedAt: Number(row.updated_at),
  };
}

async function handleRegister(request, env) {
  const body = await readJsonBody(request);
  if (!body) return fail(400, '请求格式不正确');
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  if (!EMAIL_RE.test(email) || email.length > 254) return fail(400, '请填写有效的邮箱');
  if (password.length < 8) return fail(400, '密码至少 8 位');
  if (password.length > 200) return fail(400, '密码太长');

  const existing = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(email).first();
  if (existing) return fail(409, '这个邮箱已经注册过了');

  const salt = randomBytes(16);
  const passwordHash = await hashPassword(password, salt, PBKDF2_ITERATIONS);
  const id = crypto.randomUUID();
  const now = Math.floor(Date.now() / 1000);
  try {
    await env.DB.prepare(
      'INSERT INTO users (id, email, password_hash, password_salt, iterations, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    )
      .bind(id, email, passwordHash, bytesToBase64(salt), PBKDF2_ITERATIONS, now)
      .run();
  } catch (error) {
    /* Two simultaneous registrations for the same email: the UNIQUE index
       decides, and the loser gets the same answer as a sequential retry. */
    const again = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(email).first();
    if (again) return fail(409, '这个邮箱已经注册过了');
    throw error;
  }

  const session = await createSession(env, id, request);
  return json({ user: { email } }, 201, { 'set-cookie': session.cookie });
}

async function handleLogin(request, env) {
  const body = await readJsonBody(request);
  if (!body) return fail(400, '请求格式不正确');
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  if (!email || !password) return fail(400, '请输入邮箱和密码');

  const user = await env.DB.prepare(
    'SELECT id, email, password_hash, password_salt, iterations FROM users WHERE email = ?',
  )
    .bind(email)
    .first();
  if (!user) return fail(401, '邮箱或密码不正确');

  const salt = Uint8Array.from(atob(String(user.password_salt)), (c) => c.charCodeAt(0));
  const iterations = Number(user.iterations) || PBKDF2_ITERATIONS;
  const candidate = await hashPassword(password, salt, iterations);
  if (!safeEqual(candidate, String(user.password_hash))) return fail(401, '邮箱或密码不正确');

  const session = await createSession(env, String(user.id), request);
  return json({ user: { email: String(user.email) } }, 200, { 'set-cookie': session.cookie });
}

async function handleUpload(request, env, user, packageId) {
  if (!PACKAGE_ID_RE.test(packageId)) return fail(400, '图源 id 只能是 a-z、0-9、下划线和连字符（1–32 位）');

  let form;
  try {
    form = await request.formData();
  } catch {
    return fail(400, '上传内容不是表单数据');
  }
  const file = form.get('file');
  if (!file || typeof file.arrayBuffer !== 'function') return fail(400, '缺少 .ysrc 文件');
  const size = Number(file.size);
  if (!Number.isFinite(size) || size <= 0) return fail(400, '.ysrc 文件是空的');
  if (size > MAX_PACKAGE_BYTES) return fail(413, `图源太大（上限 ${Math.round(MAX_PACKAGE_BYTES / 1024 / 1024)} MB）`);

  const name = String(form.get('name') ?? '').trim();
  const version = String(form.get('version') ?? '').trim();
  if (!name || name.length > 100) return fail(400, '图源名称缺失或太长');
  if (!version || version.length > 64) return fail(400, '图源版本缺失或太长');

  const existing = await env.DB.prepare('SELECT id FROM sources WHERE user_id = ? AND id = ?')
    .bind(user.id, packageId)
    .first();
  if (!existing) {
    const countRow = await env.DB.prepare('SELECT COUNT(*) AS count FROM sources WHERE user_id = ?')
      .bind(user.id)
      .first();
    if (Number(countRow?.count ?? 0) >= MAX_PACKAGES_PER_USER) {
      return fail(409, `每个账号最多保存 ${MAX_PACKAGES_PER_USER} 个图源`);
    }
  }

  const bytes = new Uint8Array(await file.arrayBuffer());
  const sha256 = await sha256Hex(bytes);

  const now = Date.now();
  await env.DB.prepare(
    'INSERT INTO sources (user_id, id, name, version, size, sha256, bytes, updated_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?) ' +
      'ON CONFLICT(user_id, id) DO UPDATE SET name = excluded.name, version = excluded.version, ' +
      'size = excluded.size, sha256 = excluded.sha256, bytes = excluded.bytes, updated_at = excluded.updated_at',
  )
    .bind(user.id, packageId, name, version, size, sha256, bytes, now)
    .run();

  return json({ package: { id: packageId, name, version, size, sha256, updatedAt: now } }, existing ? 200 : 201);
}

/** Upstream hosts the relay may read. MangaDex's API and cover host share the
 *  same Cloudflare rule; `*.mangadex.network` page images are loaded by `<img>`
 *  directly and need no relay. */
const RELAY_UPSTREAMS = {
  api: 'https://api.mangadex.org/',
  uploads: 'https://uploads.mangadex.org/',
};
const RELAY_UA = 'YeComic/1.0 (+https://github.com/MushRw/yecomic)';

async function handleRelay(request, path, url) {
  const method = request.method.toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return fail(405, '只支持 GET');
  const match = /^\/api\/relay\/mangadex\/(api|uploads)\/(.*)$/.exec(path);
  if (!match) return fail(404, '接口不存在');
  const base = RELAY_UPSTREAMS[match[1]];
  let target;
  try {
    target = new URL(match[2], base);
  } catch {
    return fail(400, '路径不正确');
  }
  /* 路径里带 %2e%2e 或编码斜杠时 URL 解析可能把目标带出白名单主机。 */
  if (target.origin + '/' !== new URL(base).origin + '/' || !target.pathname.startsWith(new URL(base).pathname)) {
    return fail(400, '路径不正确');
  }
  target.search = url.search;
  let upstream;
  try {
    upstream = await fetch(target.toString(), {
      method,
      headers: { 'User-Agent': RELAY_UA, Accept: request.headers.get('accept') || '*/*' },
    });
  } catch {
    return fail(502, '上游请求失败');
  }
  const headers = new Headers();
  const type = upstream.headers.get('content-type');
  if (type) headers.set('content-type', type);
  const cache = upstream.headers.get('cache-control');
  if (cache) headers.set('cache-control', cache);
  /* 本地 `npm run dev` 的页面与 Worker 不同源；只读公开数据，放开来源无妨。 */
  headers.set('access-control-allow-origin', '*');
  headers.set('access-control-expose-headers', 'content-type');
  return new Response(method === 'HEAD' ? null : upstream.body, { status: upstream.status, headers });
}

async function routeApi(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();

  if (path === '/api/health' && method === 'GET') return json({ ok: true, cloud: true });
  if (path.startsWith('/api/relay/')) return handleRelay(request, path, url);
  if (!env.DB) return fail(503, '这个部署还没有绑定 D1 数据库');

  if (!sameOrigin(request)) return fail(403, '跨站请求被拒绝');

  if (path === '/api/auth/register' && method === 'POST') return handleRegister(request, env);
  if (path === '/api/auth/login' && method === 'POST') return handleLogin(request, env);
  if (path === '/api/auth/me' && method === 'GET') {
    const user = await currentSession(request, env);
    if (!user) return fail(401, '未登录');
    return json({ user: { email: user.email } });
  }
  if (path === '/api/auth/logout' && method === 'POST') {
    const token = readCookie(request, SESSION_COOKIE);
    if (token) {
      const tokenHash = await sha256Hex(token);
      await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run();
    }
    return json({ ok: true }, 200, { 'set-cookie': sessionCookie(request, '', 0) });
  }

  if (path === '/api/sources' && method === 'GET') {
    const user = await currentSession(request, env);
    if (!user) return fail(401, '未登录');
    const rows = await env.DB.prepare(
      'SELECT id, name, version, size, sha256, updated_at FROM sources WHERE user_id = ? ORDER BY id',
    )
      .bind(user.id)
      .all();
    return json({ packages: (rows.results ?? []).map(packageFromRow) });
  }

  const match = /^\/api\/sources\/([^/]+)$/.exec(path);
  if (match) {
    let packageId;
    try {
      packageId = decodeURIComponent(match[1]);
    } catch {
      return fail(400, '图源 id 不正确');
    }
    const user = await currentSession(request, env);
    if (!user) return fail(401, '未登录');

    if (method === 'PUT') return handleUpload(request, env, user, packageId);
    if (method === 'DELETE') {
      const info = await env.DB.prepare('DELETE FROM sources WHERE user_id = ? AND id = ?')
        .bind(user.id, packageId)
        .run();
      if (!Number(info?.meta?.changes ?? 0)) return fail(404, '云端没有这个图源');
      return json({ ok: true });
    }
    if (method === 'GET') {
      const row = await env.DB.prepare(
        'SELECT name, version, size, sha256, bytes FROM sources WHERE user_id = ? AND id = ?',
      )
        .bind(user.id, packageId)
        .first();
      if (!row) return fail(404, '云端没有这个图源');
      const bytes = toBytes(row.bytes);
      if (!bytes.length) return fail(404, '云端图源文件丢失了');
      return new Response(bytes, {
        status: 200,
        headers: {
          'content-type': 'application/zip',
          'content-length': String(row.size),
          'content-disposition': `attachment; filename="${packageId}.ysrc"`,
          'cache-control': 'private, no-store',
          'x-yecomic-version': String(row.version),
          'x-yecomic-sha256': String(row.sha256),
        },
      });
    }
  }

  return fail(404, '接口不存在');
}

async function fetchHandler(request, env) {
  const url = new URL(request.url);
  if (url.pathname.startsWith('/api/')) {
    try {
      return await routeApi(request, env);
    } catch (error) {
      console.error('yecomic api error', error);
      return fail(500, '服务器内部错误');
    }
  }
  if (env.ASSETS) return env.ASSETS.fetch(request);
  return new Response('Not found', { status: 404 });
}

export default { fetch: fetchHandler };
export { fetchHandler, routeApi };
