/**
 * 站点源（`.ysrc`）的协议实现，用真沙箱跑、用假服务器喂。
 *
 * 这条源的价值全在「请求签名对不对、响应解得开不开、形状是否满足契约」，
 * 三件都能在本地验证，不需要连上游：假服务器按真实格式加密应答，
 * 脚本照常解密，然后按图源契约返回。
 */
import { createCipheriv, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ScriptSource, parseManifest } from '../dist/index.js';
import { renderSiteManifest, renderSiteSource } from '../../../scripts/lib/render-site-source.mjs';

const REPO = resolve(import.meta.dirname, '../../..');

/* 测试用假盐：模板是提交的、真实盐只在 `site.ts` 里，所以这里自己编一套
   注入进去，两边对得上就行。这样这条测试本身可以入库，也不会泄露任何东西。 */
const TOKEN_SALT = 'test-token-salt';
const CONTENT_SALT = 'test-content-salt';
const BOOTSTRAP_SALT = 'test-bootstrap-salt';

const PROFILE = {
  tokenSalt: TOKEN_SALT,
  contentSalts: [CONTENT_SALT],
  bootstrapSalt: BOOTSTRAP_SALT,
  bootstrapUrls: ['https://bootstrap.test.invalid/newsvr.txt'],
  lineHosts: ['line.test.invalid'],
  imageMirrors: ['img.test.invalid'],
  clientVersion: '9.9.9',
};

const CODE = renderSiteSource(readFileSync(join(REPO, 'sources/site/main.js.in'), 'utf8'), PROFILE);
const MANIFEST = parseManifest(
  JSON.parse(
    renderSiteManifest(readFileSync(join(REPO, 'sources/site/manifest.json.in'), 'utf8'), {
      manifestHosts: ['*.test.invalid'],
      imageMirrors: PROFILE.imageMirrors,
    }),
  ),
);

const md5 = (value) => createHash('md5').update(value).digest('hex');
const encrypt = (plain, key) => {
  const cipher = createCipheriv('aes-256-ecb', Buffer.from(key, 'utf8'), null);
  return Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]).toString('base64');
};

let pass = 0;
let fail = 0;
const check = (name, got, want) => {
  if (JSON.stringify(got) === JSON.stringify(want)) pass++;
  else {
    fail++;
    console.log(`FAIL ${name}\n  got  ${JSON.stringify(got)}\n  want ${JSON.stringify(want)}`);
  }
};

check(
  '站点源的 build 后缀写进 manifest.version',
  JSON.parse(
    renderSiteManifest(
      readFileSync(join(REPO, 'sources/site/manifest.json.in'), 'utf8'),
      { manifestHosts: ['*.test.invalid'], imageMirrors: [] },
      '+abc12345',
    ),
  ).version,
  '1.0.0+abc12345',
);

const ALBUM = {
  id: '1033833',
  name: 'Beautiful Days',
  author: '六月 姊接',
  image: '',
  update_at: 1797003768,
  total_photos: 2,
};

const requests = [];

/** 假收藏夹状态：追更测试要在同一台假站点上真的建夹、收藏、移夹、取消。 */
const favState = {
  folders: [
    { FID: '12', name: '图集', count: 4 },
    { FID: '7', name: '默认' },
  ],
  favorites: new Map([['1033833', { id: '1033833', folderId: '' }]]),
  nextFolderId: 100,
};
const fakeAlbum = (id) =>
  id === '1033833'
    ? ALBUM
    : { id, name: '已收藏的书 ' + id, author: '某人', image: '', total_photos: 1 };

/**
 * 源自己的盒子，跨调用保留。
 *
 * 登录把会话写进来，后面的收藏请求再读出去——这正是「会话持久化」要验证
 * 的那条路径，所以测试里也得有个真的（内存里的）盒子。
 */
const box = new Map();
const store = {
  get: (key) => (box.has(key) ? box.get(key) : null),
  set: (key, value) => box.set(key, value),
  remove: (key) => box.delete(key),
};

/** 一台按真实协议应答的假站点。 */
const host = {
  async request({ url, method, headers, form }) {
    requests.push({ url, method, headers, form });

    if (url.includes('newsvr')) {
      const body = encrypt(
        JSON.stringify({
          Server: ['line.test.invalid'],
          jm3_Server: [['line.test.invalid', '线路1']],
          img_host: 'https://img.test.invalid',
        }),
        md5(BOOTSTRAP_SALT),
      );
      return { status: 200, headers: {}, body };
    }

    /* 应答必须用请求自己的时间戳加密，否则脚本解不开——这同时证明了
       它把时间戳算在了每一次请求上，而不是模块加载时。 */
    const time = String(headers.Tokenparam).split(',')[0];
    const reply = (data) => ({
      status: 200,
      headers: {},
      body: JSON.stringify({ code: 200, data: encrypt(JSON.stringify(data), md5(time + CONTENT_SALT)) }),
    });

    const path = new URL(url).pathname;

    if (path === '/latest') return reply({ content: [ALBUM] });
    if (path === '/search') return reply({ total: 41, content: [ALBUM] });
    if (path === '/categories/filter') return reply({ total: 7, content: [ALBUM] });
    if (path === '/week') {
      return reply({
        categories: [
          { id: '271', title: '', time: '2026第270期12.18 - 12.11' },
          { id: '270', title: '', time: '2026第269期12.11 - 12.04' },
        ],
        type: [{ id: '1', name: '日榜' }],
      });
    }
    if (path === '/week/filter') return reply([ALBUM, { ...ALBUM, id: '1033834' }]);
    if (path === '/random_recommend') return reply([{ ...ALBUM, id: '1033834' }]);
    if (path === '/serialization') {
      /* 排期接口按 date+page：假服务器把请求的 date 标进 id，断言就能看出
         源真的把星期传了过去。真实响应是 { total, list }（不是 content）。 */
      const date = new URL(url).searchParams.get('date');
      return reply({ total: 43, list: [ALBUM, { ...ALBUM, id: '1033834', category: { id: '5', title: '韓漫' } }] });
    }
    if (path === '/watch_list') {
      if (headers.Authorization !== 'Bearer jwt-abc' || headers.Cookie !== 'AVS=avs-1') {
        return { status: 401, headers: {}, body: JSON.stringify({ errorMsg: '请先登录' }) };
      }
      return reply({ total: 2, content: [ALBUM] });
    }
    if (path === '/album') {
      const id = new URL(url).searchParams.get('id') || ALBUM.id;
      return reply({
        ...fakeAlbum(id),
        is_favorite: favState.favorites.has(String(id)),
        series: [{ id, name: '' }],
      });
    }
    if (path === '/chapter') return reply({ series: [{ id: '1033833', name: '第 1 话' }, { id: '1033978', name: '第 2 话' }] });
    if (path === '/login') {
      /* 登录必须匿名：带着旧会话去登录，服务器会说「你已经是这个人了」。 */
      if (headers.Authorization || headers.Cookie) return { status: 400, headers: {}, body: '' };
      if (!form || form.username !== 'reader' || form.password !== 'secret') {
        return {
          status: 401,
          headers: {},
          body: JSON.stringify({ errorMsg: '无效的用户名和/或密码!' }),
        };
      }
      return reply({ jwttoken: 'jwt-abc', s: 'avs-1', nickname: '小明', uid: 42 });
    }
    if (path === '/logout') return reply({});
    if (path === '/hot_tags') {
      /* 匿名接口：服务器对带过期会话的请求会直接 401。 */
      if (headers.Authorization || headers.Cookie) {
        return { status: 401, headers: {}, body: JSON.stringify({ errorMsg: '登录已过期' }) };
      }
      return reply(['标签A', '标签B']);
    }
    if (path === '/favorite_folder') {
      if (headers.Authorization !== 'Bearer jwt-abc' || headers.Cookie !== 'AVS=avs-1') {
        return { status: 401, headers: {}, body: JSON.stringify({ errorMsg: '请先登录' }) };
      }
      if (method === 'POST') {
        const type = form && form.type;
        if (type === 'add') {
          if (favState.folders.some((f) => f.name === form.folder_name)) {
            return reply({ status: 'error', msg: '文件夹名称重复' });
          }
          favState.folders.push({ FID: String(favState.nextFolderId++), name: form.folder_name });
          return reply({ status: 'ok', msg: '已新增收藏夹' });
        }
        if (type === 'move') {
          const row = favState.favorites.get(String(form.aid));
          if (!row) return reply({ status: 'error', msg: '尚未收藏' });
          row.folderId = String(form.folder_id);
          return reply({ status: 'ok', msg: '已移入收藏夹' });
        }
      }
      return reply({ status: 'error', msg: '不支持的收藏夹操作' });
    }
    if (path === '/favorite') {
      /* 收藏是登录态接口：两个头缺一不可。 */
      if (headers.Authorization !== 'Bearer jwt-abc' || headers.Cookie !== 'AVS=avs-1') {
        return { status: 401, headers: {}, body: JSON.stringify({ errorMsg: '请先登录' }) };
      }
      if (method === 'POST') {
        const aid = String(form && form.aid);
        if (favState.favorites.has(aid)) {
          favState.favorites.delete(aid);
          return reply({ type: 'del', msg: '已取消收藏' });
        }
        favState.favorites.set(aid, { id: aid, folderId: '' });
        return reply({ type: 'add', msg: '已加入收藏' });
      }
      const folderId = new URL(url).searchParams.get('folder_id') || '';
      const rows = [...favState.favorites.values()].filter((row) => row.folderId === folderId);
      return reply({
        total: rows.length,
        content: rows.map((row) => fakeAlbum(row.id)),
        folder_list: [...favState.folders, { FID: '', name: '全部' }],
      });
    }
    if (path === '/comic_read') {
      return reply({
        id: '1033833',
        name: '第 1 话',
        scramble_id: '220980',
        images: [{ page: 1, image: '/media/photos/1033833/00001.jpg' }, { page: 2, image: '/media/photos/1033833/00002.jpg' }],
      });
    }
    return { status: 404, headers: {}, body: '' };
  },
  store,
};

const source = new ScriptSource({ manifest: MANIFEST, code: CODE, host, callTimeoutMs: 5000 });
check('镜像表随清单暴露给应用（同步，不过沙箱）', source.imageMirrors, ['img.test.invalid']);

const latest = await source.latest({ index: 1 });
check('最新一条', latest.items.map((i) => i.id), ['1033833']);
check('条目带来源', latest.items[0].source, 'site');
check('满页意味着还有下一页', latest.next, '2');

const latestRequest = requests.find((r) => r.url.includes('/latest'));
check('请求带页码和语言', /page=1/.test(latestRequest.url) && /lang=TW/.test(latestRequest.url), true);

const time = String(latestRequest.headers.Tokenparam).split(',')[0];
check('Token 是时间戳加盐的 md5', latestRequest.headers.Token, md5(time + TOKEN_SALT));
check(
  'Tokenparam 带客户端版本',
  latestRequest.headers.Tokenparam.endsWith(',' + PROFILE.clientVersion),
  true,
);

const week = await source.weekly();
check('周榜期数列表', week, [
  { id: '271', title: '', time: '2026第270期12.18 - 12.11' },
  { id: '270', title: '', time: '2026第269期12.11 - 12.04' },
]);
const weekAlbums = await source.weeklyAlbums('271');
check('周榜一期的条目', weekAlbums.map((i) => i.id), ['1033833', '1033834']);
check('周榜条目带来源', weekAlbums[0].source, 'site');
const weekCall = requests.find((r) => r.url.includes('/week/filter'));
check('周榜一期请求带期号', /[?&]id=271(&|$)/.test(weekCall.url), true);

check('站点清单声明了排期与云端阅读记录', [MANIFEST.caps.schedule, MANIFEST.caps.history], [true, true]);

const schedule = await source.schedule(2, { index: 1 });
check('排期条目', schedule.items.map((i) => i.id), ['1033833', '1033834']);
check('排期条目带来源', schedule.items[0].source, 'site');
check(
  '排期条目封面是绝对地址',
  schedule.items[0].image,
  'https://img.test.invalid/media/albums/1033833.jpg',
);
const schedCall = requests.find((r) => r.url.includes('/serialization'));
check(
  '排期请求带 type=0、星期与页码',
  /[?&]type=0(&|$)/.test(schedCall.url) &&
    /[?&]date=2(&|$)/.test(schedCall.url) &&
    /[?&]page=1(&|$)/.test(schedCall.url),
  true,
);
await source.schedule(0, { index: 2 });
const schedClamped = [...requests].reverse().find((r) => r.url.includes('/serialization'));
check(
  '排期星期越界时钳到 1..7',
  /[?&]date=1(&|$)/.test(schedClamped.url) && /[?&]page=2(&|$)/.test(schedClamped.url),
  true,
);

const random = await source.random();
check('随便看看的条目', random.map((i) => i.id), ['1033834']);
check('随便看看条目带来源', random[0].source, 'site');

const search = await source.search('days', { index: 1 });
check('搜索总数透传', search.total, 41);
check('搜索关键词进入请求', requests.some((r) => /search_query=days/.test(r.url)), true);

const album = await source.album('1033833');
check('详情名', album.name, 'Beautiful Days');

const chapters = await source.chapters('1033833');
check('章节列表', chapters.map((c) => c.id), ['1033833', '1033978']);
check('章节名', chapters[1].name, '第 2 话');

const pages = await source.pages('1033833');
check('页数', pages.payload.images.length, 2);
check('图片地址补成绝对', pages.payload.images[0].image, 'https://img.test.invalid/media/photos/1033833/00001.jpg');
check('解扰阈值透传', pages.payload.scramble_id, '220980');

/* `cover` is synchronous in the contract but the script sits behind a VM
   boundary, so the first call always answers empty and the real list shows up
   one tick later — that is the documented behaviour, and the test has to go
   through it rather than around it. */
const coverItem = { id: 'cover1', image: '/media/x.jpg' };
check('第一次问封面是空（还没过 VM）', source.cover(coverItem), []);
await new Promise((resolve) => setTimeout(resolve, 300));
check('封面地址补全', source.cover(coverItem), [
  'https://img.test.invalid/media/x.jpg',
]);
check('没有封面地址时不瞎猜', source.cover({ id: '1033833', image: '' }), []);

/* 线路表只该拉一次：每次请求都重新拉会把首屏拖成三倍。 */
const bootstrapCalls = requests.filter((r) => r.url.includes('newsvr')).length;
check('线路表只拉一次', bootstrapCalls, 1);

/* --- 账号与收藏 ---------------------------------------------------- */

check('没登录时没有账号', await source.account(), null);
check('没登录时收藏是空列表', (await source.favorites({ index: 1 })).items, []);
check('没登录时没有收藏夹', await source.favoriteFolders(), []);
check('没登录时追更列表为空', (await source.follows({ index: 1 })).items, []);
let followSignedOut = '';
try {
  await source.follow('1033833');
} catch (error) {
  followSignedOut = error.message;
}
check('没登录时追更报错', followSignedOut, '请先登录后再追更');
const watchBefore = requests.filter((r) => r.url.includes('/watch_list')).length;
check('没登录时没有云端阅读记录', (await source.history({ index: 1 })).items, []);
check(
  '没登录时问阅读记录不发请求',
  requests.filter((r) => r.url.includes('/watch_list')).length === watchBefore,
  true,
);

let loginError = '';
try {
  await source.signIn('reader', 'wrong');
} catch (error) {
  loginError = error.message;
}
check('密码错误时透出服务器的原话', loginError, '无效的用户名和/或密码!');
check('登录失败不留会话', await source.account(), null);

const me = await source.signIn('reader', 'secret');
check('登录后拿到账号名', me.name, '小明');
check('账号名之后可读回', (await source.account())?.name, '小明');

const loginCall = requests.find((r) => r.url.endsWith('/login') && r.form?.password === 'secret');
check('登录用表单字段', loginCall.form, { username: 'reader', password: 'secret' });
check('登录不带旧凭证', !loginCall.headers.Authorization && !loginCall.headers.Cookie, true);

/* 热搜是装饰性的一行，但它是匿名接口：带着会话去问会被 401 拦下来，而搜索页
   并不需要登录才能显示它。这条断言就是防止哪天顺手把 readSession() 加回去。 */
const tags = await source.hotTags();
check('热搜词', tags, ['标签A', '标签B']);
const tagCall = [...requests].reverse().find((r) => r.url.includes('/hot_tags'));
check('热搜不带登录态', !tagCall.headers.Authorization && !tagCall.headers.Cookie, true);

const favourites = await source.favorites({ index: 1 });
check('收藏列表', favourites.items.map((i) => i.id), ['1033833']);
check('收藏条目带来源', favourites.items[0].source, 'site');
const favCall = [...requests].reverse().find((r) => r.url.includes('/favorite'));
check('收藏请求带登录态', favCall.headers.Authorization === 'Bearer jwt-abc' && favCall.headers.Cookie === 'AVS=avs-1', true);

const historyPage = await source.history({ index: 1 });
check('云端阅读记录', historyPage.items.map((i) => i.id), ['1033833']);
check('云端阅读记录带来源', historyPage.items[0].source, 'site');
const historyCall = [...requests].reverse().find((r) => r.url.includes('/watch_list'));
check(
  '阅读记录请求带登录态',
  historyCall.headers.Authorization === 'Bearer jwt-abc' && historyCall.headers.Cookie === 'AVS=avs-1',
  true,
);

const folders = await source.favoriteFolders();
check('收藏夹列表（跳过空 id）', folders, [
  { id: '12', name: '图集', count: 4 },
  { id: '7', name: '默认' },
]);

await source.favorites({ index: 1, folder: '12' });
const folderCall = [...requests].reverse().find((r) => r.url.includes('/favorite'));
check('按收藏夹取收藏带上 folder_id', /[?&]folder_id=12(&|$)/.test(folderCall.url), true);

const toggled = await source.toggleFavorite('1033833');
check('收藏是开关：已收藏再点取消', toggled.added, false);
check('取消收藏带原话', toggled.message, '已取消收藏');
check('开关真的把收藏删了', favState.favorites.has('1033833'), false);

/* --- 追更：账号收藏夹里名为「追更」的夹 ---------------------------- */
check('站点清单声明了账号追更夹', MANIFEST.caps.follows, true);
check('还没建追更夹时追更列表为空', (await source.follows({ index: 1 })).items, []);

const postCount = () => requests.filter((r) => r.method === 'POST').length;
const beforeFollow = postCount();
await source.follow('1033833');
const followFolder = favState.folders.find((f) => f.name === '追更');
check('首次追更建了「追更」收藏夹', Boolean(followFolder), true);
const createCall = requests.find((r) => r.url.endsWith('/favorite_folder') && r.form?.type === 'add');
check('建夹请求带夹名', createCall?.form, { type: 'add', folder_id: '', folder_name: '追更', aid: '' });
const moveCall = requests.find((r) => r.url.endsWith('/favorite_folder') && r.form?.type === 'move');
check(
  '移入追更夹的请求带夹 id/名与作品 id',
  moveCall?.form?.folder_id === followFolder?.FID &&
    moveCall?.form?.folder_name === '追更' &&
    moveCall?.form?.aid === '1033833',
  true,
);
check('追更时把书加入收藏并移进夹', favState.favorites.get('1033833')?.folderId, followFolder?.FID);
check('首次追更写请求：建夹 + 收藏 + 移夹', postCount() - beforeFollow, 3);

const followed = await source.follows({ index: 1 });
check('追更列表返回追更夹里的书', followed.items.map((i) => i.id), ['1033833']);
check('追更条目带来源', followed.items[0].source, 'site');

/* 已经追更的书再读下一章：不能再 toggle 一次把它取消掉。 */
const beforeRepeat = postCount();
await source.follow('1033833');
check('重复追更不发写请求', postCount() - beforeRepeat, 0);

/* 已收藏但在别的夹里：直接 move 进追更夹，不能先 toggle 把它取消。 */
favState.favorites.set('555', { id: '555', folderId: '' });
const togglesBeforeOther = requests.filter((r) => r.url.endsWith('/favorite') && r.method === 'POST').length;
await source.follow('555');
check(
  '已收藏的书追更时不再 toggle',
  requests.filter((r) => r.url.endsWith('/favorite') && r.method === 'POST').length,
  togglesBeforeOther,
);
check('已收藏的书被移进追更夹', favState.favorites.get('555')?.folderId, followFolder?.FID);

await source.unfollow('1033833');
check('取消追更把书移出收藏夹', favState.favorites.has('1033833'), false);
const afterUnfollow = await source.follows({ index: 1 });
check('取消追更后列表只剩另一本', afterUnfollow.items.map((i) => i.id), ['555']);
const beforeNoop = postCount();
await source.unfollow('1033833');
check('不在追更夹里的书取消追更不发写请求', postCount() - beforeNoop, 0);

await source.signOut();
check('退出后没有账号', await source.account(), null);
check('退出也清掉了拿到的会话', box.get('session.jwt'), undefined);

console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
