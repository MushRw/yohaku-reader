/**
 * MangaDex 在线图源。
 *
 * 只调用 MangaDex 的公开 JSON API，不需要账号：
 *   - 列表/搜索：/manga（只要带英文翻译的作品，章节都取英文版）
 *   - 详情：/manga/{id}
 *   - 章节：/manga/{id}/feed
 *   - 页图：/at-home/server/{chapterId}，图片由 CDN 主机直出
 *
 * 章节名字、作品 id（series_id）与话数标题都来自 /chapter/{id}；pages() 接受
 * 章节 id，也接受作品 id（按第一话打开，详情页「开始阅读」在还没有阅读记录时
 * 会这样调）。
 *
 * 页图主机由 at-home 返回（*.mangadex.network 或 uploads.mangadex.org 等），
 * 所以 manifest 的 imageHosts 把它们都列上，否则 pages() 的地址校验会拒绝。
 */

const API = 'https://api.mangadex.org';
const UPLOADS = 'https://uploads.mangadex.org';
const COVERS = UPLOADS + '/covers/';
const LANG = 'en';
const LIMIT = 12;

/**
 * 桌面/安卓的原生桥会把这个头原样发出去；MangaDex 的 Cloudflare 规则会对
 * 「浏览器 UA」的 API/封面请求弹人机校验，对自带名称的客户端放行，所以这里
 * 明确报上名字。纯浏览器（fetch 不允许改 User-Agent）直连会被拦，这时退到
 * 托管版 Worker 的只读中继（cloudflare/src/worker.js 的 /api/relay/mangadex，
 * 由服务端带同样的 UA 去取）；直连成功过就不再探中继。
 */
const RELAY = 'https://yohaku.mushr.cc.cd/api/relay/mangadex';
const coverCache = {};
let apiRelay = false;
let coverRelay = false;

const HEADERS = {
  Accept: 'application/json',
  'User-Agent': 'YeComic/1.0 (+https://github.com/MushRw/yecomic)',
};

function parseJson(text) {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (error) {
    return { ok: false };
  }
}

function headerType(headers) {
  if (!headers) return '';
  return String(headers['content-type'] || headers['Content-Type'] || '').toLowerCase();
}

async function getJson(path) {
  if (!apiRelay) {
    let res = null;
    try {
      res = await yecomic.http(API + path, { headers: HEADERS });
    } catch (error) {
      res = null;
    }
    if (res) {
      const parsed = parseJson(res.body);
      if (parsed.ok && res.status === 200) return parsed.value;
      /* 能解析成 JSON 说明 API 真回了错误码；否则是被 Cloudflare 换了页面或请求失败。 */
      if (parsed.ok) throw new Error('MangaDex HTTP ' + res.status);
    }
    apiRelay = true;
  }
  const relayed = await yecomic.http(RELAY + '/api' + path, { headers: { Accept: 'application/json' } });
  if (relayed.status !== 200) throw new Error('MangaDex HTTP ' + relayed.status);
  const data = parseJson(relayed.body);
  if (!data.ok) throw new Error('MangaDex 返回的不是 JSON');
  return data.value;
}

/**
 * 取封面字节。直连时响应可能是被 Cloudflare 换掉的 HTML（状态 200 但不是
 * image/*），所以看 content-type 判断是否真的拿到了图，不是就走中继。
 */
async function fetchCover(url) {
  if (!coverRelay) {
    try {
      const res = await yecomic.http(url, { binary: true, headers: HEADERS });
      const type = headerType(res.headers);
      if (res.status === 200 && res.body && type.indexOf('image/') === 0) {
        return { body: res.body, type: type };
      }
    } catch (error) {
      /* 落到中继再试 */
    }
    coverRelay = true;
  }
  const path = url.indexOf(UPLOADS + '/') === 0 ? url.slice(UPLOADS.length) : url;
  const res = await yecomic.http(RELAY + '/uploads' + path, { binary: true, headers: { Accept: 'image/*' } });
  const type = headerType(res.headers);
  if (res.status !== 200 || !res.body || type.indexOf('image/') !== 0) return null;
  return { body: res.body, type: type };
}

/** MangaDex 的 title / description / tag 都是 { en: '…', ja: '…' } 形状。 */
function pick(map) {
  if (!map || typeof map !== 'object') return '';
  if (map[LANG]) return map[LANG];
  const keys = Object.keys(map);
  return keys.length ? map[keys[0]] : '';
}

function coverFile(manga) {
  const rels = manga.relationships || [];
  for (const rel of rels) {
    if (rel.type === 'cover_art' && rel.attributes && rel.attributes.fileName) {
      return rel.attributes.fileName;
    }
  }
  return '';
}

function coverUrl(manga) {
  const file = coverFile(manga);
  /* 256 的缩略图走脚本取字节（见 cover）：MangaDex 的封面主机对浏览器 UA
     弹 Cloudflare 人机校验，`<img src>` 直接加载会被拦；脚本带 User-Agent
     取回来（直连不行就经由中继）再转 data URL 才不卡这一关。 */
  return file ? COVERS + manga.id + '/' + file + '.256.jpg' : undefined;
}

function authorList(manga) {
  const out = [];
  for (const rel of manga.relationships || []) {
    if (rel.type !== 'author' && rel.type !== 'artist') continue;
    const name = rel.attributes && rel.attributes.name;
    if (name && out.indexOf(name) < 0) out.push(name);
  }
  return out;
}

function toAlbum(manga) {
  const a = manga.attributes || {};
  const tags = [];
  for (const tag of a.tags || []) {
    const name = pick(tag.attributes && tag.attributes.name);
    if (name) tags.push(name);
  }
  const out = {
    id: manga.id,
    name: pick(a.title) || '(无标题)',
    author: authorList(manga),
    description: pick(a.description),
    tags: tags,
    status: a.status,
    year: a.year,
  };
  /* 不放进 `image`：应用会直接把 `image` 当封面地址交给 <img>，那就又回到
     浏览器 UA 被拦的问题；`cover` 自定义字段只给 cover() 取用。 */
  const image = coverUrl(manga);
  if (image) out.cover = image;
  return out;
}

async function listManga(path, params, req) {
  const offset = req && req.cursor ? Number(req.cursor) || 0 : 0;
  const query = [
    'limit=' + LIMIT,
    'offset=' + offset,
    'contentRating[]=safe',
    'includes[]=cover_art',
    'includes[]=author',
    'includes[]=artist',
  ];
  for (const key in params) {
    query.push(encodeURIComponent(key) + '=' + encodeURIComponent(params[key]));
  }
  const data = await getJson(path + '?' + query.join('&'));
  const items = (data.data || []).map(toAlbum);
  const total = typeof data.total === 'number' ? data.total : items.length;
  const next = offset + LIMIT < total && items.length > 0 ? String(offset + LIMIT) : undefined;
  return { items: items, total: total, next: next };
}

function isReadable(chapter) {
  const a = chapter.attributes || {};
  /* 外链章节在别的站读，站内没有页图；pages 为 0 的没有内容。 */
  return !a.externalUrl && a.pages > 0;
}

async function feedRows(mangaId) {
  const base =
    '/manga/' +
    encodeURIComponent(mangaId) +
    '/feed?limit=100&order[volume]=asc&order[chapter]=asc&contentRating[]=safe';
  /* 先找英文版；没有英文翻译时退到任意语言，否则这个作品点进去是空的。 */
  let language = 'en';
  let data = await getJson(base + '&translatedLanguage[]=en');
  let rows = (data.data || []).filter(isReadable);
  if (!rows.length) {
    language = '';
    data = await getJson(base);
    rows = (data.data || []).filter(isReadable);
  }
  return { rows: rows, language: language };
}

function chapterRows(feed) {
  const rows = [];
  const seen = {};
  for (const chapter of feed.rows) {
    if (seen[chapter.id]) continue;
    seen[chapter.id] = true;
    const a = chapter.attributes || {};
    const number = a.chapter ? '第 ' + a.chapter + ' 话' : '章节';
    const prefix = !feed.language && a.translatedLanguage ? '[' + a.translatedLanguage + '] ' : '';
    rows.push({
      id: chapter.id,
      name: prefix + (a.title ? number + ' · ' + a.title : number),
    });
  }
  return rows;
}

/** /chapter/{id} 只在 id 真是章节时存在；404 或其它失败返回 null，由调用方决定下一步。 */
async function chapterInfo(id) {
  try {
    const data = await getJson('/chapter/' + encodeURIComponent(id));
    return data && data.data ? data.data : null;
  } catch (error) {
    return null;
  }
}

function mangaIdOf(chapter) {
  for (const rel of chapter.relationships || []) {
    if (rel.type === 'manga' && rel.id) return rel.id;
  }
  return undefined;
}

function chapterLabel(info) {
  const a = (info && info.attributes) || {};
  if (a.chapter) return '第 ' + a.chapter + ' 话' + (a.title ? ' · ' + a.title : '');
  return a.title || '章节';
}

({
  async latest(req) {
    return listManga('/manga', { 'order[latestUploadedChapter]': 'desc' }, req);
  },

  async search(keyword, req, opts) {
    const order = opts && opts.order;
    const sort =
      order === 'tf'
        ? 'followedCount'
        : order === 'mr'
          ? 'latestUploadedChapter'
          : 'relevance';
    const params = { title: keyword };
    params['order[' + sort + ']'] = 'desc';
    return listManga('/manga', params, req);
  },

  async random() {
    const data = await getJson(
      '/manga/random?contentRating[]=safe&includes[]=cover_art&includes[]=author&includes[]=artist',
    );
    if (!data || !data.data) return [];
    return [toAlbum(data.data)];
  },

  async album(id) {
    const data = await getJson(
      '/manga/' +
        encodeURIComponent(id) +
        '?includes[]=cover_art&includes[]=author&includes[]=artist',
    );
    if (!data || !data.data) throw new Error('MangaDex 没有这部作品');
    return toAlbum(data.data);
  },

  async chapters(id) {
    /* 详情页传作品 id（正常路径）。万一递来的是章节 id，/manga/<id>/feed
       会回 200 加空列表而不是错误，所以空表时再查一次这个 id 是不是章节，
       是的话取它所属作品的章节表。 */
    let feed = await feedRows(id);
    if (!feed.rows.length) {
      const info = await chapterInfo(id);
      const mangaId = info ? mangaIdOf(info) : undefined;
      if (mangaId && mangaId !== id) feed = await feedRows(mangaId);
    }
    return chapterRows(feed);
  },

  async pages(id) {
    /* 传进来的是章节 id；详情页在还没有阅读记录时直接用作品 id 打开「开始阅读」，
       那条路径也接受：按这部作品的第一话算。 */
    let info = await chapterInfo(id);
    let chapterId = id;
    if (!info) {
      const feed = await feedRows(id);
      const first = feed.rows[0];
      if (!first) throw new Error('MangaDex 找不到这一话');
      chapterId = first.id;
      info = await chapterInfo(chapterId);
    }
    const home = await getJson('/at-home/server/' + encodeURIComponent(chapterId));
    if (!home || home.result !== 'ok' || !home.baseUrl) {
      throw new Error('MangaDex 没有给出这一话的页图');
    }
    const chapter = home.chapter || {};
    const hash = chapter.hash;
    const files = chapter.data || [];
    if (!files.length) throw new Error('这一话没有图片');
    const base = String(home.baseUrl).replace(/\/+$/, '');
    const images = files.map(function (file, index) {
      return { page: index + 1, image: base + '/data/' + hash + '/' + file };
    });

    /* payload.id 是当前章节 id（阅读器拿它在章节表里定位当前话，也用作进度键）；
       作品 id 必须放 series_id，书架/追更靠它把同一部作品的章节归到一起。 */
    const payload = {
      id: chapterId,
      name: chapterLabel(info),
      scramble_id: 0,
      images: images,
    };
    const albumId = info ? mangaIdOf(info) : undefined;
    if (albumId) payload.series_id = albumId;
    return { payload: payload };
  },

  /* cover() 可以是 async：应用首帧先画占位，等这里返回后自动补上（见
     ScriptSource.cover）。先拿列表里带下来的封面地址；只拿得到 id 时再查一次
     详情。取到的字节转成 data URL，绕开封面主机的浏览器 UA 校验。 */
  async cover(item) {
    try {
      let url = item && (item.cover || item.image);
      if (!url && item && item.id) {
        const data = await getJson(
          '/manga/' + encodeURIComponent(item.id) + '?includes[]=cover_art',
        );
        url = data && data.data ? coverUrl(data.data) : undefined;
      }
      if (!url) return [];
      if (coverCache[url]) return [coverCache[url]];
      const got = await fetchCover(url);
      if (!got) return [];
      const dataUrl = 'data:' + got.type.split(';')[0] + ';base64,' + got.body;
      coverCache[url] = dataUrl;
      return [dataUrl];
    } catch (error) {
      return [];
    }
  },
});
