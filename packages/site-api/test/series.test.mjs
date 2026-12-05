/**
 * Follow reminders rest on two rules, both pinned here.
 *
 * `/album` answers with the full chapter list, and its length is the only
 * trustworthy "how many chapters" number in the API — the detail payload has no
 * `update_at`, and list timestamps do not sort. A single-entry (or empty) list
 * is a one-shot volume, not a series worth reminding about.
 *
 * The delta is measured against the count the reader has *confirmed*, so a
 * reminder survives repeated background checks until the album is opened; a
 * zero count means "learn the size", never "forty new chapters".
 */

import { chapterDelta, seriesSnapshot } from '../dist/index.js';

let pass = 0;
let fail = 0;
const check = (name, got, want) => {
  if (JSON.stringify(got) === JSON.stringify(want)) pass++;
  else {
    fail++;
    console.log(`FAIL ${name}\n  got  ${JSON.stringify(got)}\n  want ${JSON.stringify(want)}`);
  }
};

const chapter = (id, name) => ({ id: String(id), name });

/* A serialized album: oldest first, newest last. */
const SERIES = [chapter(1, '第1話'), chapter(2, '第2話'), chapter(3, '第3話')];

check('a three-chapter series counts three', seriesSnapshot(SERIES), { total: 3, lastChapter: '第3話' });
check('the last entry is the newest chapter', seriesSnapshot(SERIES).lastChapter, '第3話');

/* The shapes that must not become follows. */
check('missing series is not a series', seriesSnapshot(undefined), null);
check('null series is not a series', seriesSnapshot(null), null);
check('an empty list is a single volume', seriesSnapshot([]), null);
check('one chapter is a single volume', seriesSnapshot([chapter(9, 'only')]), null);
check('a nameless last chapter still counts', seriesSnapshot([chapter(1, 'a'), { id: '2' }]), {
  total: 2,
  lastChapter: '',
});

/* Delta against the confirmed count. */
check('nothing known yet is a baseline', chapterDelta(0, 40), 0);
check('the same count is no news', chapterDelta(40, 40), 0);
check('three more chapters is three', chapterDelta(40, 43), 3);
check('a shrinking list is not negative news', chapterDelta(43, 40), 0);
check('a merge back to one volume is not news', chapterDelta(40, 1), 0);

/* Junk in, zero out — the badge must not go NaN. */
check('NaN known count', chapterDelta(Number.NaN, 40), 0);
check('NaN current count', chapterDelta(40, Number.NaN), 0);
check('negative known count', chapterDelta(-5, 40), 0);
check('Infinity current count', chapterDelta(40, Number.POSITIVE_INFINITY), 0);

console.log(`\nseries: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
