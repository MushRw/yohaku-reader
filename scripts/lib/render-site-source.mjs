/**
 * Paste the deployment's salts into `sources/site/main.js.in`.
 *
 * The template is what is committed: it spells out the protocol but not the
 * secrets, so the repository stays publishable while a real build still sends
 * requests the upstream accepts. Turning one into the other is this function
 * and nothing else — the build script writes it to disk, the test calls it with
 * made-up salts so the committed test carries none of the real ones.
 *
 * Placeholders are bare identifiers rather than string literals so a template
 * that ever forgets one fails at parse time instead of shipping the word
 * `__TOKEN_SALT__` as a salt.
 */

const PLACEHOLDERS = ['TOKEN_SALT', 'CONTENT_SALTS', 'BOOTSTRAP_SALT'];

const PATTERN = new RegExp(`__(${PLACEHOLDERS.join('|')})__`, 'g');

/**
 * @param {string} template contents of `main.js.in`
 * @param {{ tokenSalt: string, contentSalts: readonly string[], bootstrapSalt: string }} profile
 * @returns {string} runnable script
 */
export function renderSiteSource(template, profile) {
  const values = {
    TOKEN_SALT: JSON.stringify(String(profile.tokenSalt)),
    CONTENT_SALTS: JSON.stringify([...profile.contentSalts].map(String)),
    BOOTSTRAP_SALT: JSON.stringify(String(profile.bootstrapSalt)),
  };

  const missing = PLACEHOLDERS.filter((name) => !template.includes(`__${name}__`));
  if (missing.length > 0) {
    throw new Error(`模板里找不到占位符: ${missing.join(', ')}`);
  }

  const code = template.replace(PATTERN, (_match, name) => values[name]);

  /* Belt and braces: a salt that itself contains a placeholder, or a template
     with a fourth one we did not list, would otherwise sail through. */
  const leftover = code.match(/__[A-Z][A-Z0-9_]*__/);
  if (leftover) throw new Error(`还有没替换的占位符: ${leftover[0]}`);

  return code;
}
