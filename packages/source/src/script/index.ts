/**
 * Script sources: a `.ysrc` file the user imports.
 *
 * The public surface is deliberately small — read a package, validate a
 * manifest, run a script as a `Source` — because everything else in here
 * (wasm, promise pumping, interrupt handling) is implementation the app should
 * be able to forget about.
 */

export {
  LIMITS,
  PACKAGE_FORMAT,
  ManifestError,
  hostAllowed,
  noCaps,
  parseManifest,
  type SourceManifest,
} from './manifest.js';
export { readSourcePackage, type SourcePackage } from './package.js';
export {
  ScriptError,
  ScriptSandbox,
  type SandboxOptions,
  type ScriptHost,
  type ScriptRequest,
  type ScriptResponse,
  type ScriptStore,
} from './runner.js';
export { ScriptSource, isUnsupported, type ScriptSourceOptions } from './source.js';
export {
  compareVersions,
  isSemverVersion,
  parseVersion,
  sameVersionBase,
  type ParsedVersion,
} from './version.js';
