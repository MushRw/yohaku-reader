/**
 * Stub site profile — copy to `site.ts` and fill in to talk to a real server.
 *
 * `scripts/ensure-site.mjs` does the copy automatically when `site.ts` is
 * missing, which is what makes a fresh clone build without manual steps. The
 * copy is git-ignored, so real values never reach the repository.
 *
 * `npm run site:check` reports whether the build is running on this stub.
 */

import { PLACEHOLDER_SITE, type SiteProfile } from './site-profile.js';

export const SITE: SiteProfile = PLACEHOLDER_SITE;
