/**
 * @yecomic/source — the backend contract the app talks to.
 *
 * One package, four layers: the contract (this directory), the registry and
 * key format every store depends on, and providers. Providers stay inside the
 * same package until there is a reason to split them: a separate npm package
 * per backend buys nothing while every provider still compiles with the app.
 */

export * from './model.js';
export * from './types.js';
export { authorNames, cleanAuthor, matchesAuthor } from './author.js';
export { chapterDelta, seriesSnapshot, type SeriesSnapshot } from './series.js';
export { MAX_SEARCH_TERMS, splitTerms, intersectByTerm } from './search.js';
export { needsDescramble, pageKeyFromPath, segmentCount } from './scramble.js';
export {
  getSource,
  listSources,
  registerSource,
  requireSource,
  splitKey,
  srcKey,
  unregisterSource,
} from './registry.js';
export { LocalSource, LOCAL_SOURCE_ID, type LocalLibrary } from './providers/local.js';
export { createOpdsSource, OpdsSource, parseAtom, unpackCbz, type OpdsConfig } from './providers/opds.js';
export { naturalCompare, readZipDirectory, readZipEntry, readZipText, type ZipEntry } from './zip.js';
export * from './script/index.js';
