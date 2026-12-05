/**
 * @yohaku/site — a standalone client for a comic-site protocol.
 *
 * Zero runtime dependencies; runs in a browser, a WebView and Node.
 *
 * Site identity (hosts, salts, client build string) is not part of this
 * package's source: it comes from a `SiteProfile` supplied by the deployment.
 */

export {
  SiteClient,
  type AuthState,
  type ImageSampleKind,
  type SiteClientOptions,
  type RequestOptions,
} from './client.js';
export {
  SiteApi,
  createApi,
  asList,
  type CategoryOrder,
  type SearchOptions,
  type SearchOrder,
} from './api.js';
export { SiteError, isJmError, isAbort, type SiteErrorKind } from './errors.js';
export { authorNames, cleanAuthor, matchesAuthor } from './author.js';
export { seriesSnapshot, chapterDelta, type SeriesSnapshot } from './series.js';
export { MAX_SEARCH_TERMS, splitTerms, intersectByTerm } from './search.js';
export { isSiteConfigured, type SiteProfile } from './site-profile.js';
export { LineManager, type LineManagerOptions, type LineHealthRecord } from './line-manager.js';
export { segmentCount, needsDescramble, pageKeyFromPath } from './scramble.js';
export { md5, aesEcbDecrypt, aesEcbDecryptBytes, base64Decode } from './crypto.js';
export { createDefaultStorage, type SiteStorage } from './storage.js';
export { PATHS, CLIENT_VERSION, DEFAULT_TIMEOUT_MS } from './constants.js';
export type * from './types.js';
