#!/usr/bin/env node
/**
 * One release number, three installers.
 *
 * `packages/app/package.json` is the single source of truth. Everything that
 * reports a version to a user is written from it here, because the numbers had
 * drifted: Android shipped `2.6.1`, both desktop shells still said `1.0.0` from
 * the day the crate was created, and the browser build reported nothing at all.
 * A version is only useful if the thing that says it and the thing that was
 * installed agree.
 *
 *   node scripts/sync-version.mjs             copy the app version to the shells
 *   node scripts/sync-version.mjs 2.7.0       set a new version everywhere
 *   node scripts/sync-version.mjs --code      also stamp today as Android's versionCode
 *   node scripts/sync-version.mjs --check     report drift without writing (CI)
 *
 * Notes:
 * - `versionName` may repeat across releases, but `versionCode` must not go
 *   backwards or Android refuses the install. `--code` therefore keeps the
 *   existing value when today's date is somehow older than it.
 * - The root `package.json` and `@yecomic/source` keep their own private versions: they
 *   are not installed on any device, and changing them would only churn the
 *   lockfile. `@yecomic/app`'s entries in `package-lock.json` are updated because
 *   `npm ci` compares them.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const file = (rel) => resolve(ROOT, rel);

const TARGETS = {
  app: 'packages/app/package.json',
  lock: 'package-lock.json',
  desktopPkg: 'packages/desktop-tauri/package.json',
  tauriConf: 'packages/desktop-tauri/src-tauri/tauri.conf.json',
  cargo: 'packages/desktop-tauri/src-tauri/Cargo.toml',
  gradle: 'packages/app/android/app/build.gradle',
  /* Nothing builds iOS right now; the project is still in the tree, and a
     version that never moves is how this whole problem started. */
  ios: 'packages/app/ios/App/App.xcodeproj/project.pbxproj',
};

const argv = process.argv.slice(2);
const check = argv.includes('--check');
const stampCode = argv.includes('--code');
const wanted = argv.find((arg) => /^\d+\.\d+\.\d+$/.test(arg)) ?? null;

if (wanted === null && argv.some((arg) => !arg.startsWith('--'))) {
  console.error('A version must look like 1.2.3.');
  process.exit(2);
}

const SEMVER = /^\d+\.\d+\.\d+$/;

/** The version `packages/app/package.json` currently declares. */
function readSourceVersion() {
  const pkg = JSON.parse(readFileSync(file(TARGETS.app), 'utf8'));
  if (!SEMVER.test(pkg.version ?? '')) {
    throw new Error(`${TARGETS.app}: "${pkg.version}" is not a semver version`);
  }
  return pkg.version;
}

/** The value after `label` in a `file`-style config, for reporting drift. */
function versionNameInGradle(text) {
  return text.match(/versionName\s+"([^"]*)"/)?.[1] ?? null;
}

function versionCodeInGradle(text) {
  return Number(text.match(/versionCode\s+(\d+)/)?.[1] ?? NaN);
}

/**
 * Replaces exactly one match, or throws. A silent no-op is how the desktop
 * version managed to stay at 1.0.0 for a whole release cycle.
 */
function swap(text, pattern, replacement, label) {
  const re = new RegExp(pattern);
  if (!re.test(text)) throw new Error(`could not find ${label}`);
  return text.replace(re, replacement);
}

/** Rewrites the `version` of the `[package]` table without touching dependency pins. */
function setCargoVersion(text, version) {
  const start = text.indexOf('[package]');
  if (start < 0) throw new Error('Cargo.toml has no [package] table');
  const rest = text.slice(start + '[package]'.length);
  const nextTable = rest.search(/^\[/m);
  const head = rest.slice(0, nextTable < 0 ? undefined : nextTable);
  const tail = nextTable < 0 ? '' : rest.slice(nextTable);
  return text.slice(0, start + '[package]'.length) +
    swap(head, '(^|\\n)version = "[^"]*"', `$1version = "${version}"`, 'Cargo [package] version') +
    tail;
}

/** `packages/app`'s own record inside the lockfile, which `npm ci` checks. */
function setLockVersion(text, version) {
  const marker = '"packages/app": {';
  const at = text.indexOf(marker);
  if (at < 0) throw new Error('package-lock.json has no packages/app entry');
  const head = text.slice(0, at);
  const body = text.slice(at);
  return head + swap(body, '("version":\\s*)"[^"]*"', `$1"${version}"`, 'lockfile version for packages/app');
}

const source = readSourceVersion();
const version = wanted ?? source;

if (check) {
  const problems = [];
  const read = (rel) => readFileSync(file(rel), 'utf8');

  if (version !== source) {
    problems.push(`${TARGETS.app} says ${source}, expected ${version}`);
  }

  const desktopPkg = JSON.parse(read(TARGETS.desktopPkg));
  if (desktopPkg.version !== version) {
    problems.push(`${TARGETS.desktopPkg} says ${desktopPkg.version}, expected ${version}`);
  }

  const tauri = JSON.parse(read(TARGETS.tauriConf));
  if (tauri.version !== version) {
    problems.push(`${TARGETS.tauriConf} says ${tauri.version}, expected ${version}`);
  }

  const cargoVersion = read(TARGETS.cargo)
    .slice(read(TARGETS.cargo).indexOf('[package]'))
    .match(/version = "([^"]*)"/)?.[1];
  if (cargoVersion !== version) {
    problems.push(`${TARGETS.cargo} says ${cargoVersion}, expected ${version}`);
  }

  const androidName = versionNameInGradle(read(TARGETS.gradle));
  if (androidName !== version) {
    problems.push(`${TARGETS.gradle} says versionName ${androidName}, expected ${version}`);
  }

  if (existsSync(file(TARGETS.ios))) {
    const marketing = read(TARGETS.ios).match(/MARKETING_VERSION = ([^;]+);/)?.[1];
    if (marketing !== version) {
      problems.push(`${TARGETS.ios} says MARKETING_VERSION ${marketing}, expected ${version}`);
    }
  }

  if (problems.length > 0) {
    console.error('Version strings disagree:');
    for (const problem of problems) console.error(`  - ${problem}`);
    console.error('Run `npm run version:sync` and commit the result.');
    process.exit(1);
  }

  console.log(`Versions agree on ${version}.`);
  process.exit(0);
}

const changes = [];
const write = (rel, transform) => {
  const before = readFileSync(file(rel), 'utf8');
  const after = transform(before);
  if (after === before) return;
  writeFileSync(file(rel), after);
  changes.push(rel);
};

write(TARGETS.app, (text) =>
  swap(text, '("version":\\s*)"[^"]*"', `$1"${version}"`, 'app version'),
);
write(TARGETS.lock, (text) => setLockVersion(text, version));
write(TARGETS.desktopPkg, (text) =>
  swap(text, '("version":\\s*)"[^"]*"', `$1"${version}"`, 'desktop package version'),
);
write(TARGETS.tauriConf, (text) =>
  swap(text, '("version":\\s*)"[^"]*"', `$1"${version}"`, 'tauri.conf.json version'),
);
write(TARGETS.cargo, (text) => setCargoVersion(text, version));

let code = null;
write(TARGETS.gradle, (text) => {
  let out = swap(text, 'versionName\\s+"[^"]*"', `versionName "${version}"`, 'gradle versionName');
  if (stampCode) {
    /* Android compares versionCode as an integer, so a date is both monotonic
       and human-readable: 20261121 > 20261117. */
    const today = new Date();
    const wanted2 = Number(
      `${today.getFullYear()}${String(today.getMonth() + 1).padStart(2, '0')}${String(
        today.getDate(),
      ).padStart(2, '0')}`,
    );
    const current = versionCodeInGradle(out);
    code = Number.isFinite(current) && current > wanted2 ? current : wanted2;
    out = swap(out, 'versionCode\\s+\\d+', `versionCode ${code}`, 'gradle versionCode');
  }
  return out;
});

if (existsSync(file(TARGETS.ios))) {
  write(TARGETS.ios, (text) => {
    let out = text.replace(/MARKETING_VERSION = [^;]+;/g, `MARKETING_VERSION = ${version};`);
    /* Same reasoning as versionCode: the build number has to move forward. */
    if (code !== null) {
      out = out.replace(/CURRENT_PROJECT_VERSION = \d+;/g, `CURRENT_PROJECT_VERSION = ${code};`);
    }
    return out;
  });
}

if (changes.length === 0) {
  console.log(`Already at ${version} everywhere.`);
} else {
  console.log(`Set ${version}:`);
  for (const rel of changes) console.log(`  ${rel}`);
}
if (code !== null) console.log(`Android versionCode ${code}.`);