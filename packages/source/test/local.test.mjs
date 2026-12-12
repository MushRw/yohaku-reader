/**
 * The local shelf, without a filesystem.
 *
 * `LocalSource` only ever talks to a `LocalLibrary`, so the whole contract can
 * be exercised from an array: what a page of the shelf looks like, how a
 * chapter id maps back to its book, and what happens before a folder has been
 * picked. The shell's own half (scanning a real folder, serving bytes) is
 * verified separately, because it needs a packaged app to be true.
 */

import { LocalSource } from '../dist/providers/local.js';

let pass = 0;
let fail = 0;
const check = (name, got, want) => {
  if (JSON.stringify(got) === JSON.stringify(want)) pass++;
  else {
    fail++;
    console.log(`FAIL ${name}\n  got  ${JSON.stringify(got)}\n  want ${JSON.stringify(want)}`);
  }
};
const ok = (name, value) => check(name, Boolean(value), true);

const BOOKS = [
  {
    id: '蓝天',
    title: '蓝天',
    path: 'C:\\comics\\蓝天',
    kind: 'dir',
    chapters: [{ id: '蓝天', name: '蓝天', images: ['C:\\comics\\蓝天\\01.jpg', 'C:\\comics\\蓝天\\02.jpg'] }],
    bytes: 0,
    mtime: 1_700_000_000_000,
  },
  {
    id: '长篇',
    title: '长篇',
    path: 'C:\\comics\\长篇',
    kind: 'dir',
    chapters: [
      { id: '长篇\\第1话', name: '第1话', images: ['C:\\comics\\长篇\\第1话\\p1.png'] },
      { id: '长篇\\第2话', name: '第2话', images: ['C:\\comics\\长篇\\第2话\\p1.png', 'C:\\comics\\长篇\\第2话\\p2.png'] },
    ],
    bytes: 0,
    mtime: 1_700_000_100_000,
  },
];

/** What the shell would build; the source must not care how. */
const pageUrl = (path) => `bridge://${encodeURIComponent(path)}`;

function library(root = 'C:\\comics') {
  return {
    root: () => root,
    scan: async () => BOOKS,
    pageUrl,
  };
}

{
  /* Nothing picked yet: an empty shelf, not an error. */
  const source = new LocalSource(library(null));
  check('未选文件夹时 configured', source.configured, false);
  const page = await source.latest({ index: 1 });
  check('未选文件夹时没有条目', page.items.length, 0);
  check('未选文件夹时没有封面', source.cover({ id: '蓝天' }), []);
}

{
  const source = new LocalSource(library());
  ok('选过文件夹后 configured', source.configured);

  const page = await source.latest({ index: 1 });
  check('书架的条目数', page.items.length, 2);
  check('第一条 id', page.items[0].id, '蓝天');
  check('每条都带 source', page.items.every((item) => item.source === 'local'), true);
  check('总页数按章累加', page.items[1].total_photos, 3);
  check('只有一页时没有 next', page.next, undefined);

  const detail = await source.album('长篇');
  check('详情章数', detail.series.length, 2);
  check('详情来源', detail.source, 'local');

  const chapters = await source.chapters('长篇');
  check('章节 id 是路径', chapters.map((c) => c.id), ['长篇\\第1话', '长篇\\第2话']);
  check('章节名', chapters[1].name, '第2话');

  const pages = await source.pages('长篇\\第2话');
  check('页数', pages.payload.images.length, 2);
  check('页地址交给 shell 生成', pages.payload.images[0].image, pageUrl('C:\\comics\\长篇\\第2话\\p1.png'));
  check('页码从 1 开始', pages.payload.images.map((p) => p.page), [1, 2]);
  check('本地页不需要解扰', pages.payload.scramble_id, 0);

  check('封面取第一章第一页', source.cover({ id: '蓝天' }), [pageUrl('C:\\comics\\蓝天\\01.jpg')]);
  check('未知书没有封面', source.cover({ id: '不存在' }), []);

  /* Search is over titles, and a page that narrows to nothing still answers. */
  const hit = await source.search('长', { index: 1 });
  check('搜索命中', hit.items.map((i) => i.id), ['长篇']);
  const miss = await source.search('没有这本', { index: 1 });
  check('搜索落空不报错', miss.items.length, 0);

  /* A second call must reuse the shelf: rescanning on every page would hit the
     disk once per scroll. */
  let scans = 0;
  const counted = new LocalSource({
    root: () => 'C:\\comics',
    scan: async () => {
      scans += 1;
      return BOOKS;
    },
    pageUrl,
  });
  await counted.latest({ index: 1 });
  await counted.latest({ index: 1 });
  check('书架只扫描一次', scans, 1);

  /* Unless the folder changed — that must be a real rescan. */
  counted.invalidate();
  await counted.latest({ index: 1 });
  check('invalidate 后重新扫描', scans, 2);
}

console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
