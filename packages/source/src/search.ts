/**
 * Multi-keyword search helpers.
 *
 * The server joins the words of a query with OR: "慾望 黑絲襪" returns the 105
 * albums matching the first, the 4 matching the second, and nothing that
 * contains both (measured: 105 + 4 = 109). A reader typing two words means
 * "both", so the intersection has to be computed here.
 *
 * It cannot be a substring filter over the returned rows. List payloads carry
 * `name` and `author` but not `tags`, and the server does match tags: of the
 * first 80 rows for `慾望`, 44 contain the word in no field we can see, yet the
 * server put them there on purpose (`慾海交鋒` matches the tag, not the title).
 * Filtering those out would answer a question nobody asked. So each term is
 * searched on its own and the results are intersected on `id` — the one field
 * that means the same thing to both sides.
 */

import type { ComicSummary } from './model.js';

/**
 * How many words one query may require at once.
 *
 * Each term costs one request per page scanned, so this is a request budget as
 * much as a sanity limit: past five words the intersection is either empty or
 * a single album the reader could have found with fewer.
 */
export const MAX_SEARCH_TERMS = 5;

/**
 * Split a query into the terms that must all match.
 *
 * Whitespace in any width separates terms (the IME produces U+3000), repeats
 * collapse, and matching is case-insensitive for the duplicate check only —
 * the original spelling is kept, because the server may care about it.
 */
export function splitTerms(raw: string): string[] {
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const piece of raw.split(/[\s\u3000]+/)) {
    const term = piece.trim();
    if (!term) continue;
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push(term);
    if (terms.length >= MAX_SEARCH_TERMS) break;
  }
  return terms;
}

/**
 * Rows of the smallest result set that also appear in every other one.
 *
 * `rows` comes from the term with the fewest hits, so the walk is as short as
 * the intersection can be; the returned order is that term's order, which is
 * the order the user chose in the sort bar.
 */
export function intersectByTerm(
  rows: readonly ComicSummary[],
  others: ReadonlyArray<ReadonlySet<string>>,
): ComicSummary[] {
  const seen = new Set<string>();
  const out: ComicSummary[] = [];
  for (const row of rows) {
    const id = String(row.id);
    if (seen.has(id)) continue;
    seen.add(id);
    if (others.every((set) => set.has(id))) out.push(row);
  }
  return out;
}
