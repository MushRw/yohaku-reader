# MangaDex 示例源

使用 [MangaDex](https://mangadex.org) 公开 API 的在线图源，不需要账号和密钥。

- 首页「最新」：按最近更新排序，只列有英文翻译的作品
- 搜索：按标题搜索（三种排序对应 MangaDex 的更新时间 / 关注数 / 相关度）
- 发现页「随便看看」：随机取一部
- 章节：取英文版；外链章节（在别的站读的那种）会跳过
- 页图：通过 `/at-home/server` 拿 CDN 地址直接加载

```bash
node scripts/pack-source.mjs examples/mangadex out/mangadex.ysrc
```

在应用「设置 → 图源 → 导入 .ysrc」里导入即可。访问需要能连上 `api.mangadex.org`
和 `*.mangadex.network` / `uploads.mangadex.org`。

MangaDex 会对浏览器的 API 请求做 Cloudflare 人机校验，所以脚本请求带了自己的
`User-Agent`（`Yohaku/1.0`）：桌面/安卓的原生网络桥会把它原样发出、可以正常用；
纯浏览器（包括 Cloudflare 网页版）不允许脚本改 `User-Agent`，会看到 `MangaDex HTTP 403`。
