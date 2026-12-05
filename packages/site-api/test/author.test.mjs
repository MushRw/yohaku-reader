/**
 * Author identity.
 *
 * The whole author-page feature rests on one claim: a name is the identity, and
 * the paged endpoints spell it out as a space-joined string while `/comic`
 * returns the same names as an array. These checks pin the normalisation both
 * shapes go through, and the exact-match rule that keeps a common word from
 * dragging in every album that merely mentions it.
 */

import { authorNames, cleanAuthor, matchesAuthor } from '../dist/index.js';

let pass = 0;
let fail = 0;
const check = (name, got, want) => {
  if (got === want) pass++;
  else {
    fail++;
    console.log(`FAIL ${name}\n  got  ${JSON.stringify(got)}\n  want ${JSON.stringify(want)}`);
  }
};

/* The two shapes the API answers with, for the same album. */
const AS_ARRAY = ['LICO', '호소야', '플아다'];
const AS_STRING = 'LICO 호소야 플아다';

check('an array keeps one entry per person', authorNames(AS_ARRAY).join('|'), 'LICO|호소야|플아다');
check('a joined string splits back into the same people', authorNames(AS_STRING).join('|'), 'LICO|호소야|플아다');
check('both shapes agree', authorNames(AS_ARRAY).join(' '), authorNames(AS_STRING).join(' '));

check('no author is an empty list', authorNames(undefined).length, 0);
check('an empty string is an empty list', authorNames('   ').length, 0);
check('repeats collapse', authorNames(['LICO', 'LICO']).join('|'), 'LICO');

/*
 * Cleaning is a payload rule, not a display choice: the same name has to come
 * out the same way or a chip leads to a page that cannot find it again.
 */
check('a bracketed group prefix is dropped', cleanAuthor('[漢化組] 金世蘭'), '金世蘭');
check('the prefix is dropped when it is glued on', cleanAuthor('[漢化組]金世蘭'), '金世蘭');
check('a bracket-only field is not a name', authorNames(['[漢化組]']).length, 0);
check('but it keeps its text for display', cleanAuthor('[漢化組]'), '[漢化組]');
check('a group tag next to a name is dropped', authorNames(['[漢化組]', '金世蘭']).join('|'), '金世蘭');
check('"N/A" is not a name', cleanAuthor('N/A'), '');
check('"未知" is not a name', cleanAuthor('未知'), '');
check('a real name survives untouched', cleanAuthor('金世蘭'), '金世蘭');

/* Matching -------------------------------------------------------------- */

check('exact match', matchesAuthor(AS_STRING, 'LICO'), true);
check('exact match, past the first name', matchesAuthor(AS_STRING, '호소야'), true);
check('array shape matches too', matchesAuthor(AS_ARRAY, '플아다'), true);
check('a prefix is not a person', matchesAuthor('Ahnyoung', 'Ahn'), false);
check('a common word does not leak in', matchesAuthor('某人的one piece同人', 'one'), false);
check('a bare word is not a match', matchesAuthor('abc', ''), false);
check('padding is ignored', matchesAuthor(AS_STRING, '  LICO  '), true);
check('the joined display form is not a name', matchesAuthor(AS_STRING, 'LICO 호소야'), false);
check('missing author never matches', matchesAuthor(undefined, 'LICO'), false);

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exitCode = 1;
