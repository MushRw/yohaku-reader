/**
 * @yohaku/source — the backend contract the app talks to.
 *
 * One package, four layers: the contract (this directory), the registry and
 * key format every store depends on, and providers. Providers stay inside the
 * same package until there is a reason to split them: a separate npm package
 * per site buys nothing while every provider still compiles with the app.
 */

export * from './types.js';
export {
  getSource,
  listSources,
  registerSource,
  requireSource,
  splitKey,
  srcKey,
  unregisterSource,
} from './registry.js';
export { createSiteSource, SiteSource, SITE_SOURCE_ID } from './providers/site.js';
export { LocalSource, LOCAL_SOURCE_ID, type LocalLibrary } from './providers/local.js';
export { createOpdsSource, OpdsSource, parseAtom, unpackCbz, type OpdsConfig } from './providers/opds.js';
export { naturalCompare, readZipDirectory, readZipEntry, readZipText, type ZipEntry } from './zip.js';
export * from './script/index.js';
