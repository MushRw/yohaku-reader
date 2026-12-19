/**
 * Mirror ordering for page images.
 *
 * The order matters twice: the configured mirrors must come first so the URL
 * stays stable (that is what makes the WebView HTTP cache work), and whichever
 * mirror last answered must move to the front so the next image does not pay
 * for a dead host again.
 *
 * Host names are read out of the client instead of being written here, so this
 * file carries no deployment identity and passes against the committed stub as
 * well as against a real profile.
 */

import { SiteClient } from '../dist/index.js';

let pass = 0;
let fail = 0;
const check = (name, got, want) => {
  if (got === want) pass++;
  else {
    fail++;
    console.log(`FAIL ${name}\n  got  ${got}\n  want ${want}`);
  }
};

const mem = new Map();
const storage = {
  get: (k) => mem.get(k) ?? null,
  set: (k, v) => void mem.set(k, v),
  remove: (k) => void mem.delete(k),
};

/** Any URL works here; the host is only the fallback candidate. */
const path = 'https://api.invalid/media/photos/1220047/00001.jpg';
const hostOf = (url) => new URL(url).host;
const tail = '/media/photos/1220047/00001.jpg';

const client = new SiteClient({ storage });
const first = client.imageSources(path);

check('produces candidates', first.length >= 2, true);
check('keeps the path', first[0].endsWith(tail), true);
check('stable across calls', client.imageSources(path)[0], first[0]);
check('no duplicate hosts', new Set(first.map(hostOf)).size, first.length);

/* The URL's own host is a moving target, so it must be the last resort. */
check('URL host is the last resort', hostOf(first[first.length - 1]), hostOf(path));

/* Everything before the last entry is a configured mirror. */
const mirrors = first.slice(0, -1);
check('at least two mirrors configured', mirrors.length >= 2, true);
check('mirror leads', hostOf(first[0]), hostOf(mirrors[0]));

// A different mirror answered - it must lead from now on.
const winner = mirrors[1];
client.noteImageHost(`${winner}${tail}`);
const reordered = client.imageSources(path);
check('answering mirror moves to the front', hostOf(reordered[0]), hostOf(winner));
check('same number of candidates', reordered.length, first.length);

// Anything that is not a configured mirror is ignored, so a stray URL cannot
// poison the preference.
client.noteImageHost('https://somewhere-else.invalid/other.jpg');
check('unknown host ignored', hostOf(client.imageSources(path)[0]), hostOf(winner));

client.noteImageHost('data:image/png;base64,AAAA');
check('data URL ignored', hostOf(client.imageSources(path)[0]), hostOf(winner));

// The preference is persisted, so the first image of the next launch already
// starts on the good host.
const restarted = new SiteClient({ storage });
check('survives a restart', hostOf(restarted.imageSources(path)[0]), hostOf(winner));

/*
 * A stall demotes; it does not fail.
 *
 * `noteImageSlow` is what the reader calls when a mirror holds the connection
 * past the stall ceiling. It must stay out of the cooldown that `noteImageFail`
 * starts: that cooldown lasts minutes, so counting "slow" as "failed" shrinks
 * the mirror rotation every time the network hiccups — and a shorter rotation
 * is exactly how a slow chapter turns into a stuck one.
 */
const stalled = mirrors.find((host) => host !== winner);
if (stalled) {
  for (let i = 0; i < 6; i += 1) client.noteImageSlow(`${stalled}${tail}`);

  const afterStalls = client.imageSources(path).map(hostOf);
  const rankedMirrors = afterStalls.slice(0, -1);

  check('stalled mirror is still a candidate', afterStalls.includes(hostOf(stalled)), true);
  check(
    'stalled mirror sinks behind the one that answers',
    rankedMirrors[rankedMirrors.length - 1],
    hostOf(stalled),
  );

  /* A failed mirror, by contrast, is the only route to a cooldown — and a
     cooldown is why `imageSources` keeps it as a last-resort candidate while
     keeping it out of the slot rotation. Not asserted here: the cooldown is
     private and the difference it makes only shows up across minutes. */
}

/*
 * When a page counts as late.
 *
 * The ceiling is derived from the mirror's own median page time rather than a
 * constant, because no single number serves both a 1 s link and a 3G phone.
 * The rules about which timings are allowed to teach it matter as much as the
 * arithmetic: a cache hit, a cover thumbnail or a preloaded page all measure
 * something other than what a reader waits for.
 */
const fresh = () =>
  new SiteClient({ storage: { get: () => null, set: () => {}, remove: () => {} } });
const mirrorA = `${mirrors[0]}${tail}`;
const mirrorB = `${mirrors[1] ?? mirrors[0]}${tail}`;

const timing = fresh();
/* The unmeasured fallback, which only ever applies to the first pages of a
   session. Six seconds on purpose: at four, a cold page was still in flight
   when the timer fired and a second line downloaded the same bytes again. */
const UNMEASURED = 6000;
check('no samples yet — fixed ceiling', timing.imageStallMs(mirrorA), UNMEASURED);

/* Covers ride the same delivery path but are three orders of magnitude
   smaller; letting them in would pull the median to the floor. */
timing.noteImageHost(mirrorA, 300, 'other');
check('a cover is not a sample', timing.imageStallMs(mirrorA), UNMEASURED);

/* A cache hit measures the disk, and a 40 s "load" is a failure wearing a
   success's clothes. Neither describes the link. */
timing.noteImageHost(mirrorA, 30, 'page');
timing.noteImageHost(mirrorA, 40_000, 'page');
check('cache hits and timeouts are not samples', timing.imageStallMs(mirrorA), UNMEASURED);

/* Two seconds a page on this mirror: 2.5× lands at 5 s. */
for (let i = 0; i < 3; i += 1) timing.noteImageHost(mirrorA, 2000, 'page');
check('median sets the ceiling', timing.imageStallMs(mirrorA), 5000);

/* A mirror that has never answered inherits the pool, so the first page of a
   session is not judged by the fallback constant. */
check('untried mirror inherits the pool', timing.imageStallMs(mirrorB), 5000);

/* A slow link must not be declared late every page: 2.5× of 6 s is 15 s, and
   re-queueing a page from zero is worse than waiting for the first attempt. */
const slowLink = fresh();
for (let i = 0; i < 5; i += 1) slowLink.noteImageHost(mirrorA, 6000, 'page');
check('slow links are not rushed', slowLink.imageStallMs(mirrorA), 8000);

/* And a fast one still gets a floor, so a single jitter is not a stall. */
const fastLink = fresh();
for (let i = 0; i < 5; i += 1) fastLink.noteImageHost(mirrorA, 300, 'page');
check('fast links keep a floor', fastLink.imageStallMs(mirrorA), 2500);

/*
 * Losing a race is not failing.
 *
 * Two lines were in flight and one of them was faster. The loser still
 * delivered, so it must stay in the rotation — it should only stop leading.
 */
const race = fresh();
const order = race.imageSources(path).map(hostOf);
/* Full URLs, not bare hosts: the client identifies a mirror by parsing the
   URL, so a hostname on its own is silently ignored. */
const loserUrl = mirrors[1] ?? mirrors[0];
const loser = hostOf(loserUrl);
for (let i = 0; i < 3; i += 1) race.noteImageHedge(loserUrl, 'lost');
const afterRace = race.imageSources(path).map(hostOf);
check('losing a race is not a failure', afterRace.includes(loser), true);
/* Compare against the other mirror, not the loser's old absolute index: with
   only two mirrors in the stub profile there is no room to move down, only
   to fall behind the winner. */
check(
  'losing races costs the lead',
  afterRace.indexOf(loser) > afterRace.indexOf(hostOf(mirrors[0])),
  true,
);

/* A win must never be worth less than a loss. Both hosts are otherwise
   untouched, so the only difference between them is which side of the race
   they were on. */
const decided = fresh();
const pair = decided.imageSources(path).slice(0, -1);
decided.noteImageHedge(pair[0], 'won');
decided.noteImageHedge(pair[1], 'lost');
const decidedOrder = decided.imageSources(path).map(hostOf);
check(
  'winning a race outranks losing one',
  decidedOrder.indexOf(hostOf(pair[0])) < decidedOrder.indexOf(hostOf(pair[1])),
  true,
);

console.log(`=== ${pass} passed, ${fail} failed ===`);
if (fail > 0) process.exitCode = 1;
