/**
 * 示例源 —— 把一个 JSON 接口包成图源。
 *
 * 规则只有三条：
 *   1. 整个文件求值的结果必须是这个对象（最后一行是一个表达式，不带 return）。
 *   2. 只通过 `yecomic.*` 接触外界，没有 window / document / fetch / localStorage。
 *   3. 参数和返回值都会被 JSON 序列化过，所以只能传纯数据（不传函数、Map、Blob）。
 *
 * `yecomic` 上有什么（全在这里了）：
 *   yecomic.http(url, { method, headers, body, binary }) -> Promise<{ status, headers, body }>
 *       只能访问 manifest.hosts 里声明过的主机，否则直接报错。
 *       binary: true 时 body 是 base64。
 *   yecomic.crypto.md5(s) / aesEcbDecrypt(base64, key) / base64Decode(s) / base64Encode(s)
 *   yecomic.now()                     -> 毫秒时间戳
 *   yecomic.sleep(ms)                 -> Promise
 *   yecomic.log(...)                  -> 写进设置页的诊断日志
 *
 * 需要实现的方法（caps 里声明为 true 的才必须实现）：
 *   latest(req)        -> { items, total?, next? }
 *   search(q, req, o)  -> { items, total?, next? }
 *   popular(req, o)    -> { items, total?, next? }
 *   album(id)          -> 作品详情对象（至少要有 id）
 *   chapters(albumId)  -> [ { id, name }, ... ]
 *   pages(chapterId)   -> { payload: { id, name, scramble_id, images: [{ page, image }] }, headers? }
 *   cover(item, slot)  -> [封面地址]（同步）
 *
 * req 是 { index, cursor }：index 从 1 开始，cursor 是上一页的 next。
 */

const BASE = 'https://api.example.com';

async function getJson(path) {
  const res = await yecomic.http(BASE + path);
  if (res.status !== 200) throw new Error('HTTP ' + res.status + ' ' + path);
  return JSON.parse(res.body);
}

/** 把接口的书目转成图源契约要求的形状。 */
function album(row) {
  return {
    id: String(row.id),
    name: row.title,
    author: row.author,
    total_photos: row.pages,
  };
}

({
  async latest(req) {
    const data = await getJson('/albums?page=' + req.index);
    return {
      items: data.items.map(album),
      /* next 是游标，不是页码：返回 undefined 表示没有下一页。 */
      next: data.hasMore ? String(req.index + 1) : undefined,
    };
  },

  async search(keyword, req) {
    const data = await getJson('/search?q=' + encodeURIComponent(keyword) + '&page=' + req.index);
    return { items: data.items.map(album), next: data.hasMore ? String(req.index + 1) : undefined };
  },

  async album(id) {
    const data = await getJson('/albums/' + id);
    return album(data);
  },

  async chapters(albumId) {
    const data = await getJson('/albums/' + albumId + '/chapters');
    return data.items.map((row) => ({ id: String(row.id), name: row.title }));
  },

  async pages(chapterId) {
    const data = await getJson('/chapters/' + chapterId);
    return {
      payload: {
        id: chapterId,
        name: data.title,
        /* 0 = 所有页都不打散；打散的站点填服务端给的那个分界值。 */
        scramble_id: 0,
        images: data.images.map((url, index) => ({ page: index + 1, image: url })),
      },
    };
  },

  cover(item) {
    return [BASE + '/covers/' + item.id + '.jpg'];
  },
});
