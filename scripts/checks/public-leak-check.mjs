/**
 * Public-mirror leak gate.
 *
 * `sync-public.yml` pushes every commit from the private repo to the public
 * mirror, and a push is effectively irreversible: once a blob is reachable on
 * a public branch it can be fetched even if a later commit deletes it. So this
 * check runs *before* the push and inspects everything that would become
 * reachable: every path in the target tree, every blob in its history, and
 * every commit message. It fails closed.
 *
 * The real hosts and salts are never spelled out here. They come from the same
 * `SITE_PROFILE_B64` secret the release builds use (decoded in memory), or
 * locally from the git-ignored `packages/site-api/src/site.ts`. This file is
 * itself mirrored, so it must never print a value it matched — findings name
 * only the rule and the file/commit, with any needle in the text redacted.
 *
 *   node scripts/checks/public-leak-check.mjs                 local scan of HEAD
 *   node scripts/checks/public-leak-check.mjs --rev=<ref>     scan another ref (public audit)
 *   node scripts/checks/public-leak-check.mjs --require-profile   CI: stub/missing profile is fatal
 *
 * The structural rules (private-only paths, unexpected binaries, archive
 * payloads, oversized files, credential shapes) work without any profile.
 */
import { execFile, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const value = (name) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);

const ROOT = resolve(value('root') ?? join(HERE, '../..'));
const REV = value('rev') ?? 'HEAD';
const REQUIRE_PROFILE = flag('require-profile');

async function git(argv) {
  const { stdout } = await execFileAsync('git', argv, {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
  return stdout;
}

/* ------------------------------------------------------------------ profile */

function quotedStrings(block) {
  const out = [];
  const re = /'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g;
  let match;
  while ((match = re.exec(block))) out.push(match[1] ?? match[2] ?? match[3] ?? '');
  return out;
}

function fieldStrings(text, field) {
  const re = new RegExp(`\\b${field}\\s*:\\s*(\\[[\\s\\S]*?\\]|'(?:[^'\\\\]|\\\\.)*'|"(?:[^"\\\\]|\\\\.)*")`);
  const match = text.match(re);
  if (!match) return null;
  return quotedStrings(match[1]).filter(
    (s) => s.length > 0 && !s.includes('placeholder') && !s.includes('example.invalid'),
  );
}

function parseProfile(text) {
  const fields = {};
  for (const name of [
    'tokenSalt',
    'contentSalts',
    'bootstrapSalt',
    'bootstrapUrls',
    'imageMirrors',
    'lineHosts',
    'manifestHosts',
  ]) {
    const values = fieldStrings(text, name);
    if (!values) return { error: name };
    fields[name] = values;
  }
  if (fields.tokenSalt.length === 0 || fields.bootstrapSalt.length === 0) {
    return { error: 'tokenSalt/bootstrapSalt' };
  }
  if (fields.lineHosts.length === 0 || fields.manifestHosts.length === 0) {
    return { error: 'lineHosts/manifestHosts' };
  }
  return fields;
}

const SECOND_LEVEL = new Set(['com', 'net', 'org', 'gov', 'edu', 'ac', 'co', 'mil', 'gob', 'ltd', 'plc']);

/**
 * Registrable-ish base so `www.foo.net`, `api.foo.net` and `*.foo.net` all
 * catch a leaked bare `foo.net`. Handles the common `x.com.cn` shape too.
 */
function baseDomain(host) {
  const labels = host.split('.').filter(Boolean);
  if (labels.length <= 2) return host;
  const tld = labels[labels.length - 1];
  const second = labels[labels.length - 2];
  if (tld.length === 2 && SECOND_LEVEL.has(second)) return labels.slice(-3).join('.');
  return labels.slice(-2).join('.');
}

function buildNeedles(profile) {
  const entries = new Map(); // lowercased needle -> rule label (first rule wins)
  const add = (raw, kind) => {
    const v = raw.trim().toLowerCase();
    if (v.length >= 4 && !entries.has(v)) entries.set(v, kind);
  };

  for (const salt of [...profile.tokenSalt, ...profile.contentSalts, ...profile.bootstrapSalt]) {
    if (salt.length >= 8) add(salt, 'site salt');
  }

  const candidates = [
    ...profile.manifestHosts,
    ...profile.lineHosts,
    ...profile.imageMirrors,
    ...profile.bootstrapUrls,
  ];
  for (const item of candidates) {
    const raw = item.trim().toLowerCase();
    if (!raw) continue;
    let hostname = raw;
    if (/^[a-z][a-z0-9+.-]*:\/\//.test(raw)) {
      add(raw, 'site url');
      try {
        hostname = new URL(raw).hostname;
      } catch {
        continue;
      }
    }
    hostname = hostname.replace(/[/?#].*$/, '').replace(/\.$/, '');
    const wildcardless = hostname.replace(/^\*\./, '');
    // Mirror entries may be brace patterns (`cdn-msp{1,2,3}.foo.cc`); strip the
    // braces to reach the domain without pretending the pattern itself is a host.
    const clean = hostname.replace(/\{[^}]*\}/g, '').replace(/\*/g, '');
    for (const host of [wildcardless, clean]) {
      if (!/^[a-z0-9.-]+$/.test(host) || !host.includes('.')) continue;
      add(host, 'site host');
      add(baseDomain(host), 'site domain');
    }
  }

  return [...entries].map(([value, kind]) => ({ value, kind }));
}

function isStub(text) {
  return (
    text.includes('PLACEHOLDER_SITE') ||
    text.includes('example.invalid') ||
    text.includes('placeholder-token-salt')
  );
}

function loadProfile() {
  const raw = process.env.SITE_PROFILE_B64?.trim();
  if (raw) {
    const text = Buffer.from(raw, 'base64').toString('utf8');
    if (!text.includes('export const SITE')) {
      return { source: 'SITE_PROFILE_B64', bad: 'SITE_PROFILE_B64 does not decode to site.ts' };
    }
    if (isStub(text)) return { source: 'SITE_PROFILE_B64', bad: 'SITE_PROFILE_B64 holds the committed stub' };
    const profile = parseProfile(text);
    if (profile.error) {
      return { source: 'SITE_PROFILE_B64', bad: `site profile is missing ${profile.error}` };
    }
    return { source: 'SITE_PROFILE_B64', placeholder: false, needles: buildNeedles(profile) };
  }

  const local = join(ROOT, 'packages/site-api/src/site.ts');
  if (!existsSync(local)) return { source: null, placeholder: true, needles: [] };
  const text = readFileSync(local, 'utf8');
  if (isStub(text)) return { source: 'packages/site-api/src/site.ts', placeholder: true, needles: [] };
  const profile = parseProfile(text);
  if (profile.error) {
    return { source: 'packages/site-api/src/site.ts', bad: `site profile is missing ${profile.error}` };
  }
  return {
    source: 'packages/site-api/src/site.ts',
    placeholder: false,
    needles: buildNeedles(profile),
  };
}

/* ------------------------------------------------------------------ rules */

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SCAN_BYTES = 32 * 1024 * 1024;

const EXEMPT_ARCHIVES = new Set(['packages/app/android/gradle/wrapper/gradle-wrapper.jar']);

const PATH_RULES = [
  [/(^|\/)yohaku-site\.ysrc$/i, 'site source archive'],
  [/^packages\/site-api\/src\/site\.ts$/, 'real site profile'],
  [/^sources\/site\/main\.js$/, 'generated site script'],
  [/^sources\/site\/manifest\.json$/, 'generated site manifest'],
  [/(^|\/)\.workbuddy\//, 'workspace notes'],
  [/^\.build\//, 'local build scratch'],
  [/^out\//, 'packed source output'],
  [/^release\//, 'archived release output'],
  [/^builds\//, 'downloaded build output'],
  [/^\.src\//, 'decompiled app copy'],
  [/^\.src2112\//, 'decompiled app copy'],
  [/^v2112\//, 'decompiled app copy'],
  [/(^|\/)node_modules\//, 'dependencies'],
  [/(^|\/)dist\//, 'build output'],
  [/^packages\/desktop\/web\//, 'staged desktop web build'],
  [/^packages\/desktop\/release\//, 'electron-builder output'],
];

const BLOCKED_EXT = new Set([
  '.ysrc',
  '.apk',
  '.aab',
  '.ipa',
  '.exe',
  '.dll',
  '.dmg',
  '.msi',
  '.deb',
  '.rpm',
  '.appimage',
  '.keystore',
  '.jks',
  '.p12',
  '.pfx',
  '.pem',
  '.key',
  '.p8',
  '.mobileprovision',
  '.log',
  '.zip',
  '.gz',
  '.tgz',
  '.7z',
  '.rar',
  '.jar',
  '.db',
  '.sqlite',
  '.sqlite3',
]);

const BINARY_EXT = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.icns',
  '.bmp',
  '.ttf',
  '.otf',
  '.woff',
  '.woff2',
  '.eot',
]);

function baseName(path) {
  return path.slice(path.lastIndexOf('/') + 1).toLowerCase();
}

function extensionOf(path) {
  const name = baseName(path);
  return name.includes('.') ? name.slice(name.lastIndexOf('.')) : '';
}

function pathIssue(path) {
  for (const [pattern, label] of PATH_RULES) if (pattern.test(path)) return label;
  const name = baseName(path);
  if (name === '.env' || name.startsWith('.env.')) return '.env file';
  const ext = extensionOf(path);
  if (BLOCKED_EXT.has(ext) && !EXEMPT_ARCHIVES.has(path)) return `${ext} file`;
  return null;
}

function isAllowedBinary(path) {
  return EXEMPT_ARCHIVES.has(path) || BINARY_EXT.has(extensionOf(path));
}

function isArchive(buf) {
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b) {
    // local file header / empty archive / spanned archive
    if ((buf[2] === 3 && buf[3] === 4) || (buf[2] === 5 && buf[3] === 6) || (buf[2] === 7 && buf[3] === 8)) {
      return true;
    }
  }
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) return true;
  if (buf.length >= 6 && buf.subarray(0, 6).equals(Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]))) {
    return true;
  }
  if (buf.length >= 4 && buf.subarray(0, 4).toString('latin1') === 'Rar!') return true;
  if (buf.length >= 16 && buf.subarray(0, 16).toString('latin1') === 'SQLite format 3\0') return true;
  return false;
}

/**
 * Checked against lowercased content, so the patterns are lowercase too. They
 * are written so this file cannot match itself (the metacharacters sit between
 * the prefix and the body).
 */
const SECRET_PATTERNS = [
  ['private key block', /-----begin [a-z0-9 ]*private key-----/],
  ['github token', /\b(?:ghp|gho|ghu|ghs|ghr)_[a-z0-9]{30,}\b/],
  ['github fine-grained token', /\bgithub_pat_[a-z0-9_]{30,}\b/],
  ['aws access key', /\bakia[0-9a-z]{16}\b/],
];

/* ------------------------------------------------------------------ scan */

const profile = loadProfile();
if (profile.bad) {
  console.error(`public-leak-check: ${profile.bad}; refusing to certify the mirror`);
  process.exit(1);
}
if (profile.placeholder && REQUIRE_PROFILE) {
  console.error('public-leak-check: no real site profile (set SITE_PROFILE_B64); refusing to certify the mirror');
  process.exit(1);
}

const needles = profile.needles;
const needleValues = needles.map((n) => n.value);

const findings = [];
const seenKeys = new Set();
function report(kind, detail) {
  const key = `${kind}\0${detail}`;
  if (seenKeys.has(key)) return;
  seenKeys.add(key);
  findings.push({ kind, detail });
}

function redact(text) {
  let out = String(text);
  for (const needle of needleValues) {
    const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(escaped, 'gi'), '***');
  }
  return out;
}

function matchKinds(textLower) {
  const kinds = new Map();
  for (const n of needles) {
    if (textLower.includes(n.value)) kinds.set(n.kind, (kinds.get(n.kind) ?? 0) + 1);
  }
  for (const [kind, pattern] of SECRET_PATTERNS) {
    if (pattern.test(textLower)) kinds.set(kind, 1);
  }
  return kinds;
}

function forEachBlob(oids, visit) {
  return new Promise((resolvePromise, reject) => {
    if (oids.length === 0) return resolvePromise();
    const child = spawn('git', ['cat-file', '--batch'], { cwd: ROOT });
    let buf = Buffer.alloc(0);
    let pending = null;
    let failed = false;

    const pump = () => {
      try {
        for (;;) {
          if (!pending) {
            const nl = buf.indexOf(0x0a);
            if (nl === -1) break;
            const header = buf.subarray(0, nl).toString('utf8');
            buf = buf.subarray(nl + 1);
            const [oid, type, size] = header.split(' ');
            if (!size) throw new Error(`git cat-file: unexpected header: ${header.slice(0, 80)}`);
            pending = { oid, type, size: Number(size) };
          }
          if (buf.length < pending.size + 1) break;
          const content = buf.subarray(0, pending.size);
          buf = buf.subarray(pending.size + 1);
          const { oid, type } = pending;
          pending = null;
          if (type === 'blob') visit(oid, content);
        }
      } catch (error) {
        failed = true;
        child.kill();
        reject(error);
      }
    };

    child.stdout.on('data', (chunk) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      pump();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (failed) return;
      if (code !== 0) return reject(new Error(`git cat-file exited with ${code}`));
      pump();
      if (pending || buf.length) return reject(new Error('truncated git cat-file output'));
      resolvePromise();
    });
    child.stdin.end(`${oids.join('\n')}\n`);
  });
}

const headSha = (await git(['rev-parse', `${REV}^{commit}`])).trim();

/* Paths in the target tree: names are what the mirror would publish. */
const treeRaw = await git(['ls-tree', '-r', '-z', '--full-tree', headSha]);
const headEntries = [];
for (const chunk of treeRaw.split('\0')) {
  if (!chunk) continue;
  const tab = chunk.indexOf('\t');
  const [mode, type, oid] = chunk.slice(0, tab).split(' ');
  headEntries.push({ mode, type, oid, path: chunk.slice(tab + 1) });
}

const headPathsByOid = new Map();
for (const entry of headEntries) {
  if (entry.type !== 'blob') continue;
  if (!headPathsByOid.has(entry.oid)) headPathsByOid.set(entry.oid, []);
  headPathsByOid.get(entry.oid).push(entry.path);
  const issue = pathIssue(entry.path);
  if (issue) report('forbidden path', `${entry.path} (${issue})`);
}

/* Blobs reachable from the target ref: HEAD tree plus everything historical. */
const objectPaths = new Map();
const oids = [];
for (const line of (await git(['rev-list', '--objects', headSha])).split('\n')) {
  if (!line) continue;
  const sp = line.indexOf(' ');
  const oid = sp === -1 ? line : line.slice(0, sp);
  if (sp !== -1 && !objectPaths.has(oid)) objectPaths.set(oid, line.slice(sp + 1));
  oids.push(oid);
}

await forEachBlob(oids, (oid, content) => {
  const headPaths = headPathsByOid.get(oid);
  const historicalPath = objectPaths.get(oid);
  const location = headPaths
    ? headPaths.join(', ')
    : `historical blob ${oid.slice(0, 7)}${historicalPath ? ` (${historicalPath})` : ''}`;

  if (headPaths) {
    if (content.length > MAX_FILE_BYTES) {
      report('oversized file', `${headPaths[0]} (${content.length} bytes)`);
    }
    const binary = content.subarray(0, 8192).includes(0);
    const archive = isArchive(content);
    for (const path of headPaths) {
      if (binary && !isAllowedBinary(path)) report('unexpected binary', path);
      if (archive && !EXEMPT_ARCHIVES.has(path)) report('archive payload', path);
    }
  }

  if (content.length > MAX_SCAN_BYTES) {
    report('blob too large to scan', location);
    return;
  }
  const kinds = matchKinds(content.toString('latin1').toLowerCase());
  for (const [kind, count] of kinds) {
    report(kind, `${location}${count > 1 ? ` (${count} matches)` : ''}`);
  }
});

/* Commit messages travel with the commits. */
const logRaw = await git(['log', headSha, '--format=%H%n%B%x1e']);
for (const record of logRaw.split('\x1e')) {
  const trimmed = record.replace(/^\n+/, '');
  if (!trimmed) continue;
  const nl = trimmed.indexOf('\n');
  const sha = (nl === -1 ? trimmed : trimmed.slice(0, nl)).trim();
  if (!/^[0-9a-f]{40}$/.test(sha)) continue;
  const message = (nl === -1 ? '' : trimmed.slice(nl + 1)).toLowerCase();
  const kinds = matchKinds(message);
  if (kinds.size > 0) report('commit message', `commit ${sha.slice(0, 7)}`);
}

if (findings.length > 0) {
  console.error(`public-leak-check: FAIL (${findings.length} finding${findings.length === 1 ? '' : 's'})`);
  for (const finding of findings.slice(0, 40)) {
    console.error(`  - [${finding.kind}] ${redact(finding.detail)}`);
  }
  if (findings.length > 40) console.error(`  ... and ${findings.length - 40} more`);
  process.exit(1);
}

if (profile.placeholder) {
  console.warn(
    'public-leak-check: warning: no real site profile on this machine; host/salt scan skipped (structural checks ran)',
  );
}
console.log(
  `public-leak-check: OK  rev=${headSha.slice(0, 7)} tracked=${headEntries.length} objects=${oids.length} needles=${needles.length} profile=${profile.placeholder ? 'stub' : 'real'}`,
);
