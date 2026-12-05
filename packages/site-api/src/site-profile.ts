/**
 * Deployment profile: everything that identifies *which* upstream site a build
 * talks to.
 *
 * The engine is deliberately site-agnostic — hosts, salts and the client
 * version string live behind this interface, never inline in the request code.
 * A real deployment supplies them in `site.ts`, which is git-ignored; the
 * committed `site.example.ts` is a stub so a fresh clone still type-checks and
 * builds. `scripts/ensure-site.mjs` copies one to the other on install.
 *
 * Why bother: a salt is not a config value, it is the shared secret that makes
 * a request look like it came from the official client. Committing it publishes
 * a working way around the upstream's authentication, which is a different
 * thing from publishing an HTTP client.
 */

export interface SiteProfile {
  /** Request signature: `Token = md5(ts + tokenSalt)`. */
  tokenSalt: string;

  /** Response keys, tried in order: `md5(ts + salt)`; ads use `md5(salt)`. */
  contentSalts: readonly string[];

  /** Key for the bootstrap document: `md5(bootstrapSalt)`. */
  bootstrapSalt: string;

  /** Bootstrap endpoints, best first. They serve the same document. */
  bootstrapUrls: readonly string[];

  /** Media CDN aliases; all of them serve a byte-identical tree. */
  imageMirrors: readonly string[];

  /** Client build string sent inside `Tokenparam`. */
  clientVersion: string;
}

/**
 * Host reserved for documentation (RFC 2606). Any profile whose bootstrap URL
 * points here is the stub, which is how the engine knows to fail loudly
 * instead of retrying a domain that cannot resolve.
 */
export const PLACEHOLDER_HOST = 'example.invalid';

export const PLACEHOLDER_SITE: SiteProfile = {
  tokenSalt: 'placeholder-token-salt',
  contentSalts: ['placeholder-content-salt'],
  bootstrapSalt: 'placeholder-bootstrap-salt',
  bootstrapUrls: [`https://${PLACEHOLDER_HOST}/newsvr.txt`],
  imageMirrors: [`img1.${PLACEHOLDER_HOST}`, `img2.${PLACEHOLDER_HOST}`],
  clientVersion: '0.0.0',
};

/** False when the build is running on `site.example.ts` rather than real values. */
export function isSiteConfigured(site: SiteProfile): boolean {
  return !site.bootstrapUrls.some((url) => url.includes(PLACEHOLDER_HOST));
}
