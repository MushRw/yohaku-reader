/**
 * Package versions, compared the way an importer needs them.
 *
 * `manifest.version` is free-form on purpose (authors write `1.4`, `2`,
 * `2024.10`), so the comparator only orders strings that actually follow
 * semver. Anything else returns `null` — the caller then falls back to plain
 * string equality and treats "different" as a replacement, not an upgrade.
 *
 * Build metadata (`+sha`) is ignored for precedence, as semver specifies. The
 * site source stamps a content digest there so every repack is visible as a new
 * version in the list, while a same-base reimport still lands in the
 * "same version, different contents" path instead of pretending to know which
 * hash is newer.
 */

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;

export interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
  build: string | undefined;
}

export function parseVersion(value: string): ParsedVersion | null {
  const match = SEMVER_RE.exec(String(value).trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
    build: match[5],
  };
}

export function isSemverVersion(value: string): boolean {
  return parseVersion(value) !== null;
}

/** Semver precedence for one prerelease identifier: numeric < text. */
function compareIdentifier(a: string, b: string): number {
  const aNum = /^\d+$/.test(a);
  const bNum = /^\d+$/.test(b);
  if (aNum && bNum) return Math.sign(Number(a) - Number(b));
  if (aNum) return -1;
  if (bNum) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * -1 / 0 / 1 as `a` is older than / equal to / newer than `b`.
 * `null` when either side is not semver and direct string comparison cannot
 * order them.
 */
export function compareVersions(a: string, b: string): number | null {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return null;
  for (const key of ['major', 'minor', 'patch'] as const) {
    const diff = pa[key] - pb[key];
    if (diff !== 0) return Math.sign(diff);
  }
  /* A prerelease is older than the release it precedes. */
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;
  const length = Math.min(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < length; i += 1) {
    const diff = compareIdentifier(pa.prerelease[i], pb.prerelease[i]);
    if (diff !== 0) return diff;
  }
  return Math.sign(pa.prerelease.length - pb.prerelease.length);
}

/** Same precedence base, explicitly ignoring `+build`. */
export function sameVersionBase(a: string, b: string): boolean {
  return compareVersions(a, b) === 0;
}
