/**
 * Recognise a comic id typed into the search box.
 *
 * Two shapes count: an explicit `#1234567`, and a bare number long enough to
 * be an album id. Very short digit runs are ignored on purpose — plenty of
 * titles contain "2" or "10", and looking those up would only produce a
 * "not found" banner above perfectly good results.
 */

/** Ids are six or seven digits; four keeps a margin without much noise. */
const MIN_BARE_DIGITS = 4;

const TAGGED = /#\s*(\d+)/;
/** A run of digits anywhere in the text, e.g. "1485385" or "全彩 1485385". */
const BARE = new RegExp(`(\\d{${MIN_BARE_DIGITS},})`);

export interface IdQuery {
  id: string;
  /** What is left for the ordinary keyword search; may be empty. */
  rest: string;
}

/** Remove the matched token and squeeze the leftover whitespace. */
function strip(input: string, match: RegExpExecArray): string {
  return `${input.slice(0, match.index)} ${input.slice(match.index + match[0].length)}`
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseIdQuery(input: string): IdQuery | null {
  const text = input.trim();
  if (!text) return null;

  // `#123` is explicit, so any length is accepted and it wins over a bare run.
  const tagged = TAGGED.exec(text);
  if (tagged) {
    return { id: normalise(tagged[1]), rest: strip(text, tagged) };
  }

  const bare = BARE.exec(text);
  if (bare) {
    return { id: normalise(bare[1]), rest: strip(text, bare) };
  }

  return null;
}

/** `#00123` and `123` are the same album; drop padding and stray zeros. */
function normalise(digits: string): string {
  const n = Number(digits);
  return Number.isSafeInteger(n) && n > 0 ? String(n) : digits;
}
