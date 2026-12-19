/**
 * What a `.ysrc` package promises, and what the app checks before running it.
 *
 * The manifest is the *contract* half of a source file: it is read, validated
 * and shown to the user before a single line of the script is executed. That
 * ordering is the point — the import screen has to be able to say "this source
 * wants to talk to these three hosts" without trusting the code it is warning
 * about.
 *
 * `hosts` is not documentation. The sandbox has no network of its own; every
 * request it makes goes through the host, which refuses anything not listed
 * here. A source that lies about its hosts does not get the extra ones, it
 * gets an error.
 */

import type { SourceCaps } from '../types.js';
import { isSemverVersion } from './version.js';

/** The only package format this build understands. */
export const PACKAGE_FORMAT = 1;

/** Guard rails: a source is a few dozen KB of text, not a payload. */
export const LIMITS = {
  manifestBytes: 16 * 1024,
  codeBytes: 512 * 1024,
  iconBytes: 128 * 1024,
  readmeBytes: 64 * 1024,
  hostsCount: 32,
} as const;

export interface SourceManifest {
  /** Package format. Bumped when the shape changes incompatibly. */
  format: number;
  /** Url-safe, stable across versions: `[a-z0-9_-]{1,32}`. */
  id: string;
  name: string;
  /** Author's own version, free-form; shown in the list. */
  version: string;
  /**
   * Lowest app version this package works with, semver (`1.2.3`).
   *
   * Checked at import time against the running app. Without it a package that
   * uses a newer capability installs cleanly into an older build and then just
   * does less, with nothing telling the reader why.
   */
  minApp?: string;
  description?: string;
  author?: string;
  homepage?: string;
  /**
   * Hosts the script may request.
   *
   * Exact match, or a leading wildcard for one label: `*.example.com` covers
   * `api.example.com` but not `example.com` and not `a.b.example.com`.
   */
  hosts: string[];
  caps: SourceCaps;
  /** Extra hosts only page images may come from; defaults to `hosts`. */
  imageHosts?: string[];
  /**
   * Hosts that serve a byte-identical copy of the same image tree, in the
   * order the author prefers them.
   *
   * Declared instead of returned per image because the *app* is the one that
   * knows which host failed or stalled: it keeps the health record and turns
   * one image URL into a failover list (the next host on error, a second
   * connection when the first goes quiet). Without this list an image has one
   * address, and a single refused handshake or hung mirror is the end of it.
   *
   * Every entry must also be covered by `hosts`: the allowlist stays the one
   * place that decides who this source may talk to.
   */
  imageMirrors?: string[];
}

export class ManifestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ManifestError';
  }
}

const ID_RE = /^[a-z0-9_-]{1,32}$/;
/** A hostname, or `*.` plus one. No scheme, no path, no port. */
const HOST_RE = /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;

const CAP_KEYS: Array<keyof SourceCaps> = [
  'search',
  'latest',
  'popular',
  'categories',
  'weekly',
  'schedule',
  'random',
  'promote',
  'hotTags',
  'account',
  'favoriteFolders',
  'history',
  'follows',
  'lines',
];

/** Every capability off, ready to be selectively turned on. */
export function noCaps(): SourceCaps {
  return {
    search: false,
    latest: false,
    popular: false,
    categories: false,
    weekly: false,
    schedule: false,
    random: false,
    promote: false,
    hotTags: false,
    account: false,
    favoriteFolders: false,
    history: false,
    follows: false,
    lines: false,
  };
}

function text(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string') throw new ManifestError(`${field} 必须是字符串`);
  const trimmed = value.trim();
  if (!trimmed) throw new ManifestError(`${field} 不能为空`);
  if (trimmed.length > max) throw new ManifestError(`${field} 太长（上限 ${max} 字）`);
  return trimmed;
}

function optionalText(value: unknown, field: string, max: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  return text(value, field, max);
}

function hostList(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) throw new ManifestError(`${field} 必须是字符串数组`);
  if (value.length > LIMITS.hostsCount) throw new ManifestError(`${field} 条目太多`);
  const hosts: string[] = [];
  for (const raw of value) {
    if (typeof raw !== 'string') throw new ManifestError(`${field} 里有非字符串`);
    const host = raw.trim().toLowerCase();
    if (!HOST_RE.test(host)) throw new ManifestError(`${field} 里的主机名无效: ${raw}`);
    if (!hosts.includes(host)) hosts.push(host);
  }
  return hosts;
}

/**
 * Parse and validate a `manifest.json`.
 *
 * Strict on purpose. An unknown top-level key is almost always a typo in a
 * field the author believed was doing something (`cap` vs `caps`, `host` vs
 * `hosts`), and silently ignoring it produces a source that mysteriously
 * cannot reach its own API. Naming the key is a better outcome than a runtime
 * `undefined`.
 */
export function parseManifest(raw: unknown): SourceManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ManifestError('manifest.json 必须是一个对象');
  }
  const input = raw as Record<string, unknown>;

  const known = new Set([
    'format',
    'id',
    'name',
    'version',
    'minApp',
    'description',
    'author',
    'homepage',
    'hosts',
    'caps',
    'imageHosts',
    'imageMirrors',
  ]);
  for (const key of Object.keys(input)) {
    if (!known.has(key)) throw new ManifestError(`manifest.json 里有未知字段: ${key}`);
  }

  if (input.format !== PACKAGE_FORMAT) {
    throw new ManifestError(`不支持的包格式 ${String(input.format)}（这个版本只认 ${PACKAGE_FORMAT}）`);
  }

  const id = text(input.id, 'id', 32);
  if (!ID_RE.test(id)) throw new ManifestError('id 只能用小写字母、数字、下划线和连字符');

  if (!input.caps || typeof input.caps !== 'object' || Array.isArray(input.caps)) {
    throw new ManifestError('caps 必须是对象');
  }
  const capsRaw = input.caps as Record<string, unknown>;
  for (const key of Object.keys(capsRaw)) {
    if (!(CAP_KEYS as string[]).includes(key)) throw new ManifestError(`caps 里有未知能力: ${key}`);
  }
  const caps = noCaps();
  for (const key of CAP_KEYS) {
    const value = capsRaw[key];
    if (value === undefined) continue;
    if (typeof value !== 'boolean') throw new ManifestError(`caps.${key} 必须是布尔值`);
    caps[key] = value;
  }

  const hosts = hostList(input.hosts ?? [], 'hosts');
  const imageHosts =
    input.imageHosts === undefined ? undefined : hostList(input.imageHosts, 'imageHosts');
  const imageMirrors =
    input.imageMirrors === undefined ? undefined : hostList(input.imageMirrors, 'imageMirrors');
  if (imageMirrors) {
    for (const mirror of imageMirrors) {
      /* A mirror is a promise that the app will request this host for images;
         letting it name a host outside `hosts` would route around the one
         list the importer was shown before installing. */
      if (!hostAllowed(`https://${mirror}/`, hosts)) {
        throw new ManifestError(`imageMirrors 里的主机不在 hosts 白名单里: ${mirror}`);
      }
    }
  }

  const version = optionalText(input.version, 'version', 32) ?? '0';
  const minApp = optionalText(input.minApp, 'minApp', 32);
  if (minApp !== undefined && !isSemverVersion(minApp)) {
    throw new ManifestError('minApp 必须是形如 1.2.3 的版本号');
  }

  return {
    format: PACKAGE_FORMAT,
    id,
    name: text(input.name, 'name', 40),
    version,
    ...(minApp ? { minApp } : {}),
    description: optionalText(input.description, 'description', 200),
    author: optionalText(input.author, 'author', 60),
    homepage: optionalText(input.homepage, 'homepage', 200),
    hosts,
    caps,
    imageHosts,
    ...(imageMirrors ? { imageMirrors } : {}),
  };
}

/**
 * Does `url` point at a host this source is allowed to reach?
 *
 * `blob:` and `data:` are local images the script produced itself, not a
 * network destination, so they pass. Everything else must be `http(s)` and
 * match an allowlist entry.
 */
export function hostAllowed(url: string, hosts: readonly string[]): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol === 'blob:' || parsed.protocol === 'data:') return true;
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;

  const host = parsed.hostname.toLowerCase();
  return hosts.some((pattern) => {
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(2);
      /* Exactly one label in front: `a.img.example.com` must not match
         `*.img.example.com`, because the wildcard is a claim about one
         subdomain level, not a suffix test. */
      if (!host.endsWith(`.${suffix}`)) return false;
      const label = host.slice(0, host.length - suffix.length - 1);
      return label.length > 0 && !label.includes('.');
    }
    return host === pattern;
  });
}
