/**
 * Pins the parts of the source contract that are cheap to get wrong and
 * expensive to notice later: the key format every store depends on and the
 * source-id validation in the registry.
 */

import { splitKey, srcKey, registerSource, getSource, listSources } from '../dist/index.js';

let pass = 0;
let fail = 0;
const check = (name, got, want) => {
  if (JSON.stringify(got) === JSON.stringify(want)) pass++;
  else {
    fail++;
    console.log(`FAIL ${name}\n  got  ${JSON.stringify(got)}\n  want ${JSON.stringify(want)}`);
  }
};

/* ---------------------------------------------------------------- keys */

check('key carries the source', srcKey('site', 12345), 'site::12345');
check('key round-trips', splitKey(srcKey('opds_komga', 'abc')), { source: 'opds_komga', id: 'abc' });
check('a bare id is not a key', splitKey('12345'), null);
check(
  'source ids with colons are refused',
  (() => {
    try {
      registerSource({ id: 'opds:komga' });
      return 'accepted';
    } catch {
      return 'refused';
    }
  })(),
  'refused',
);

registerSource({ id: 'probe', name: 'Probe' });
check('a registered source is listed', listSources().map((s) => s.id).includes('probe'), true);
check('a registered source is retrievable', getSource('probe')?.name, 'Probe');

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exitCode = 1;
