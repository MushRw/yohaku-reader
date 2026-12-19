/**
 * Paste the deployment's salts and hosts into the committed templates.
 *
 * The templates are what is committed: they spell out the protocol but not
 * who it talks to, so the repository stays publishable while a real build
 * still sends requests the upstream accepts. Turning one into the other is
 * this file and nothing else — the build script writes the results to disk,
 * the test calls it with made-up values so the committed test carries none of
 * the real ones.
 *
 * Placeholders are bare identifiers rather than string literals so a template
 * that ever forgets one fails at parse time instead of shipping the word
 * `__TOKEN_SALT__` as a salt.
 */

const SCRIPT_PLACEHOLDERS = [
  'TOKEN_SALT',
  'CONTENT_SALTS',
  'BOOTSTRAP_SALT',
  'BOOTSTRAP_URLS',
  'FALLBACK_LINES',
  'FALLBACK_IMAGES',
  'CLIENT_VERSION',
];

const MANIFEST_PLACEHOLDERS = ['HOSTS', 'IMAGE_MIRRORS', 'BUILD'];

function replace(template, values, expected, where) {
  const pattern = new RegExp(`__(${expected.join('|')})__`, 'g');

  const missing = expected.filter((name) => !template.includes(`__${name}__`));
  if (missing.length > 0) {
    throw new Error(`${where} 里找不到占位符: ${missing.join(', ')}`);
  }

  const out = template.replace(pattern, (_match, name) => values[name]);

  /* Belt and braces: a value that itself contains a placeholder, or a template
     with an extra one we did not list, would otherwise sail through. */
  const leftover = out.match(/__[A-Z][A-Z0-9_]*__/);
  if (leftover) throw new Error(`${where} 里还有没替换的占位符: ${leftover[0]}`);

  return out;
}

/** The profile stores bare mirrors (`cdn-1.example`); the script wants URLs. */
function asUrl(host) {
  return /^[a-z]+:\/\//i.test(host) ? host : `https://${host}`;
}

/**
 * @param {string} template contents of `main.js.in`
 * @param {{ tokenSalt: string, contentSalts: readonly string[], bootstrapSalt: string,
 *           bootstrapUrls: readonly string[], lineHosts: readonly string[],
 *           imageMirrors: readonly string[], clientVersion: string }} profile
 * @returns {string} runnable script
 */
export function renderSiteSource(template, profile) {
  const values = {
    TOKEN_SALT: JSON.stringify(String(profile.tokenSalt)),
    CONTENT_SALTS: JSON.stringify([...profile.contentSalts].map(String)),
    BOOTSTRAP_SALT: JSON.stringify(String(profile.bootstrapSalt)),
    BOOTSTRAP_URLS: JSON.stringify([...profile.bootstrapUrls].map(String)),
    FALLBACK_LINES: JSON.stringify([...profile.lineHosts].map(String)),
    FALLBACK_IMAGES: JSON.stringify([...profile.imageMirrors].map(asUrl)),
    CLIENT_VERSION: JSON.stringify(String(profile.clientVersion)),
  };

  return replace(template, values, SCRIPT_PLACEHOLDERS, 'main.js.in');
}

/**
 * @param {string} template contents of `manifest.json.in`
 * @param {{ manifestHosts: readonly string[], imageMirrors: readonly string[] }} profile
 * @param {string} [build] suffix stamped after the author version, e.g. `+a1b2c3d4`
 * @returns {string} manifest with the network allow-list filled in
 */
export function renderSiteManifest(template, profile, build = '') {
  /* The arrays are pasted in as values, so they have to be indented by hand or
     the file reads like a mistake even though it parses. */
  const inline = (list) => JSON.stringify([...list].map(String), null, 2).replace(/\n/g, '\n  ');
  const values = {
    HOSTS: inline(profile.manifestHosts),
    IMAGE_MIRRORS: inline(profile.imageMirrors ?? []),
    BUILD: String(build),
  };

  return replace(template, values, MANIFEST_PLACEHOLDERS, 'manifest.json.in');
}
