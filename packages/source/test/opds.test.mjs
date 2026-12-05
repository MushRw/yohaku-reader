/**
 * OPDS parsing, pinned against the two feeds a self-hosted library publishes.
 *
 * The parser is regex-based on purpose (no DOMParser in Node, and the package
 * has no runtime dependencies), so the cases that matter are the ones a real
 * feed exercises: namespaced links, entities in titles, relative hrefs, and a
 * feed-level `next` that must not be confused with an entry's link.
 */

import { parseAtom } from '../dist/providers/opds.js';
import { readZipDirectory } from '../dist/zip.js';

let pass = 0;
let fail = 0;
const check = (name, got, want) => {
  if (JSON.stringify(got) === JSON.stringify(want)) pass++;
  else {
    fail++;
    console.log(`FAIL ${name}\n  got  ${JSON.stringify(got)}\n  want ${JSON.stringify(want)}`);
  }
};

const NAVIGATION = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opds="http://opds-spec.org/2010/catalog">
  <id>urn:uuid:catalog</id>
  <title>我的书库</title>
  <link rel="self" href="/opds/v1.2/catalog"/>
  <link rel="next" href="/opds/v1.2/catalog?page=2"/>
  <entry>
    <title>漫画 &amp; 画集</title>
    <id>urn:uuid:folder-1</id>
    <link rel="subsection" href="/opds/v1.2/catalog?folder=1" type="application/atom+xml"/>
  </entry>
</feed>`;

const ACQUISITION = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opds="http://opds-spec.org/2010/catalog">
  <id>urn:uuid:folder-1</id>
  <title>漫画 &amp; 画集</title>
  <link rel="next" href="catalog?page=2"/>
  <entry>
    <title><![CDATA[第一本 & 第二本]]></title>
    <id>urn:uuid:book-1</id>
    <author><name>某作者</name></author>
    <summary>简介</summary>
    <link rel="http://opds-spec.org/image" href="/img/1.jpg" type="image/jpeg"/>
    <link rel="http://opds-spec.org/image/thumbnail" href="/thumb/1.jpg" type="image/jpeg"/>
    <link rel="http://opds-spec.org/acquisition" href="/book/1.cbz" type="application/vnd.comicbook+zip"/>
  </entry>
  <entry>
    <title>第二本</title>
    <id>urn:uuid:book-2</id>
    <link rel="http://opds-spec.org/acquisition/open-access" href="book/2.cbz" type="application/zip"/>
  </entry>
</feed>`;

const nav = parseAtom(NAVIGATION, 'http://nas:25600/opds/v1.2/catalog');
check('a navigation feed is recognised', nav.navigation, true);
check('a navigation feed has one entry', nav.entries.length, 1);
check('entities are decoded', nav.entries[0].title, '漫画 & 画集');
check('relative next is resolved', nav.next, 'http://nas:25600/opds/v1.2/catalog?page=2');

const acq = parseAtom(ACQUISITION, 'http://nas:25600/opds/v1.2/catalog?folder=1');
check('an acquisition feed is not navigation', acq.navigation, false);
check('cdata titles survive', acq.entries[0].title, '第一本 & 第二本');
check('the author name is extracted', acq.entries[0].author, '某作者');
check('feed-level next resolves against the feed', acq.next, 'http://nas:25600/opds/v1.2/catalog?page=2');
check(
  'thumbnail link is found',
  acq.entries[0].links.find((l) => l.rel.includes('thumbnail'))?.href,
  'http://nas:25600/thumb/1.jpg',
);
check(
  'acquisition link resolves',
  acq.entries[0].links.find((l) => l.rel.includes('acquisition'))?.href,
  'http://nas:25600/book/1.cbz',
);
check('second entry id', acq.entries[1].id, 'urn:uuid:book-2');

/* ------------------------------------------------------------- zip table */

function makeZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name, 'utf8');
    const data = Buffer.from(file.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += 30 + name.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(directory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  const all = Buffer.concat([...locals, directory, eocd]);
  return all.buffer.slice(all.byteOffset, all.byteOffset + all.byteLength);
}

const archive = makeZip([
  { name: 'p1.jpg', data: 'AAAA' },
  { name: '__MACOSX/._p1.jpg', data: 'junk' },
  { name: 'p2.jpg', data: 'BBBBBB' },
]);
const entries = readZipDirectory(archive);
check('the directory lists every file', entries.map((e) => e.name), ['p1.jpg', '__MACOSX/._p1.jpg', 'p2.jpg']);
check('sizes come from the central directory', entries.map((e) => e.compressedSize), [4, 4, 6]);
check('offsets point at local headers', entries[0].offset, 0);
check('the third file starts after the first two', entries[2].offset, 30 + 6 + 4 + 30 + 17 + 4);
check(
  'a truncated archive is refused',
  (() => {
    try {
      readZipDirectory(new ArrayBuffer(10));
      return 'accepted';
    } catch {
      return 'refused';
    }
  })(),
  'refused',
);

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exitCode = 1;
