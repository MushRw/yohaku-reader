/**
 * Pins the parts of the source contract that are cheap to get wrong and
 * expensive to notice later.
 *
 * The adapter is exercised against a recording fake instead of the live API:
 * what needs locking down is the translation (page number -> cursor, rows ->
 * rows with an origin, `/chapter`'s series -> a chapter list), not the network.
 */

import { SiteSource, splitKey, srcKey, registerSource, getSource, listSources } from '../dist/index.js';

let pass = 0;
let fail = 0;
const check = (name, got, want) => {
  if (JSON.stringify(got) === JSON.stringify(want)) pass++;
  else {
    fail++;
    console.log(`FAIL ${name}\n  got  ${JSON.stringify(got)}\n  want ${JSON.stringify(want)}`);
  }
};

const rows = (n, prefix = 'a') =>
  Array.from({ length: n }, (_, i) => ({ id: String(i + 1), name: `${prefix}${i + 1}` }));

function fakeApi() {
  const calls = [];
  return {
    calls,
    latest: async (page) => (calls.push(['latest', page]), rows(page === 9 ? 0 : 3)),
    search: async (options) => (
      calls.push(['search', options]),
      { total: 4703, items: rows(3) }
    ),
    categoryAlbums: async (options) => (
      calls.push(['categoryAlbums', options]),
      { total: 10000, items: rows(2), raw: {} }
    ),
    album: async (id) => (calls.push(['album', id]), { id, name: 'detail' }),
    chapter: async (id) => (
      calls.push(['chapter', id]),
      { id, name: 'chapter', series: id === 'one-shot' ? [] : rows(2, 'ch') }
    ),
    read: async (id) => (
      calls.push(['read', id]),
      { id, name: 'payload', images: [{ page: 1, image: '/media/1.jpg' }], scramble_id: 220980 }
    ),
    serialization: async (options) => (
      calls.push(['serialization', options]),
      rows(2, 's')
    ),
    history: async (page) => (calls.push(['history', page]), rows(1, 'h')),
    imageSources: (path, slot) => (calls.push(['imageSources', path, slot]), [`img:${path}:${slot}`]),
  };
}

const source = new SiteSource(fakeApi());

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

/* --------------------------------------------------------- page -> cursor */

const api = fakeApi();
const s = new SiteSource(api);

check('latest asks for the requested page', (await s.latest({ index: 2 })).items.length, 3);
check('...and passes the number through', api.calls[0], ['latest', 2]);
check('a full page points at the next one', (await s.latest({ index: 2 })).next, '3');
check('rows remember their source', (await s.latest({ index: 1 })).items[0].source, 'site');
check('an empty page ends the list', (await s.latest({ index: 9 })).next, undefined);

api.calls.length = 0;
await s.latest({ index: 1, cursor: '7' });
check('a cursor outranks the index', api.calls[0], ['latest', 7]);

api.calls.length = 0;
await s.latest({ index: 3, cursor: 'not-a-number' });
check('a broken cursor falls back to the index', api.calls[0], ['latest', 3]);

/* --------------------------------------------------------------- search */

api.calls.length = 0;
const found = await s.search('慾望', { index: 2 }, { order: 'tf', mainTag: '0', subTag: 'doujin' });
check('search maps every option', api.calls[0], [
  'search',
  { query: '慾望', page: 2, order: 'tf', category: undefined, mainTag: '0', subTag: 'doujin' },
]);
check('search keeps the server total', found.total, 4703);
check('search rows carry the source', found.items[0].source, 'site');

/* -------------------------------------------------------------- popular */

api.calls.length = 0;
const cat = await s.popular({ index: 1 }, { category: 'doujin', order: 'mp' });
check('popular maps the category order', api.calls[0], ['categoryAlbums', { page: 1, category: 'doujin', order: 'mp' }]);
check('popular keeps the clamped total', cat.total, 10000);

/* -------------------------------------------------------------- chapters */

check('a series answers its chapters', (await s.chapters('123')).length, 2);
check('chapters carry the source', (await s.chapters('123'))[0].source, 'site');
check('a one-shot answers no chapters', await s.chapters('one-shot'), []);

/* ----------------------------------------------------------------- pages */

const pages = await s.pages('456');
check('pages hand back the payload untouched', pages.payload.scramble_id, 220980);
check('pages carry no headers unless a source needs them', pages.headers, undefined);

/* ---------------------------------------------------- schedule / history */

const scheduled = await s.schedule(2, { index: 3 });
check('schedule asks for the clamped weekday and page', api.calls.at(-1), [
  'serialization',
  { type: '0', date: 2, page: 3 },
]);
check('schedule rows carry their origin', scheduled.items.map((i) => i.source), ['site', 'site']);
check('schedule clamps an out-of-range day', (await s.schedule(9, { index: 1 }), api.calls.at(-1)?.[1]?.date), 7);
const historyPage = await s.history({ index: 2 });
check('history asks for the requested page', api.calls.at(-1), ['history', 2]);
check('history rows carry their origin', historyPage.items.map((i) => i.id + ':' + i.source), ['1:site']);

/* ----------------------------------------------------------------- cover */

check('covers delegate to the source mirrors', s.cover({ id: '1', name: 'x', image: '/media/a.jpg' }, 4), [
  'img:/media/a.jpg:4',
]);

/* -------------------------------------------------------------- caps */

check('the built-in source claims everything it has', s.caps, {
  search: true,
  latest: true,
  popular: true,
  categories: true,
  weekly: true,
  schedule: true,
  random: true,
  promote: true,
  hotTags: true,
  account: true,
  /* The built-in source has one flat favourites list; folders and the
     account-backed follow folder are script source capabilities. */
  favoriteFolders: false,
  history: true,
  follows: false,
  /* The line list lives in the script source: the built-in one has a single
     address baked in at build time. */
  lines: false,
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exitCode = 1;
