/**
 * Author identity, as far as this protocol can express it.
 *
 * The comic library has no author id: `/creator_author` is a different
 * catalogue (Patreon / Fanbox creators, ~21 000 of them, works that resolve to
 * `/media/library/...`) and does not overlap with the albums here. So an author
 * *is* a name, and a name is the whole identity — two people sharing one will
 * merge, which is the site's own limitation rather than something a client can
 * repair.
 *
 * `/comic` returns the authoritative list as an array of names; the paged
 * endpoints join the same names with spaces. Measured across albums: no element
 * of the array contains a space, and `array.join(' ')` matches the paged row
 * exactly, so splitting that string on whitespace recovers the same authors.
 */

/** Fields that carry "no author" as a literal string rather than as empty. */
const NO_AUTHOR = /^(n\/?a|none|null|nil|-+|\?+|未知|不詳|不详)$/i;

/**
 * A field that is nothing but a group tag.
 *
 * `cleanAuthor` deliberately falls back to the raw text when stripping would
 * blank the field, so `[漢化組]` survives there as a display string. It names
 * nobody, though, and a chip for it would open an author page that cannot
 * exist.
 */
const ONLY_GROUP = /^\[[^\]]*\]$/;

/**
 * Strip the noisy bracket prefixes that author fields often carry.
 *
 * `author` arrives as either a string or an array of strings depending on the
 * endpoint, so both are accepted. When several names arrive joined, they are
 * kept joined — this is the display form, not the identity form.
 */
export function cleanAuthor(author: string | string[] | undefined | null): string {
  const raw = Array.isArray(author) ? author.filter(Boolean).join(' / ') : author;
  if (!raw) return '';
  const cleaned = raw.replace(/^\[[^\]]*\]\s*/g, '').trim() || raw.trim();
  return NO_AUTHOR.test(cleaned) ? '' : cleaned;
}

/** Every author credited on an album, cleaned and de-duplicated. */
export function authorNames(author: string | string[] | undefined | null): string[] {
  const raw = Array.isArray(author) ? author : typeof author === 'string' ? author.split(/\s+/) : [];
  const names: string[] = [];
  for (const entry of raw) {
    const name = cleanAuthor(entry);
    if (!name || ONLY_GROUP.test(name) || names.includes(name)) continue;
    names.push(name);
  }
  return names;
}

/**
 * Does this row credit exactly this person?
 *
 * `/search` matches author names with LIKE, not equality: a name that is also
 * an ordinary word (`one`, `130`, `六月`) comes back with hundreds of albums by
 * other people. Token equality is the only exact signal the payload offers, so
 * anything that groups albums by author has to filter rows through here.
 */
export function matchesAuthor(author: string | string[] | undefined | null, name: string): boolean {
  const needle = name.trim();
  return needle.length > 0 && authorNames(author).includes(needle);
}
