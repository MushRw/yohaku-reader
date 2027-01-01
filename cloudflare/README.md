# Cloudflare 部署（可选）

把应用作为静态 SPA 交给 Cloudflare Workers Assets，同一个 Worker 在 `/api/*` 提供账号、
**按用户隔离的 `.ysrc` 存储**和一条只读中继。图片不经过 Cloudflare：阅读器的 `<img>` 直接向图床请求，
API 请求也由浏览器直接发（上游允许跨域）；Worker 只处理账号、D1 里的 `.ysrc`（元数据 + 字节），
以及 `/api/relay/mangadex/*`。

中继是给 `examples/mangadex` 这类「上游按 User-Agent 弹人机校验」的源用的：纯浏览器改不了
`User-Agent`，直连会被 Cloudflare 换成人机校验页；这条路由在服务端带 `YeComic/1.0` 的 UA 去取
`api.mangadex.org` / `uploads.mangadex.org`，只放行 GET/HEAD 和这两个固定上游（不是开放代理），
响应带 `access-control-allow-origin: *` 供本地 `npm run dev` 跨源使用。桌面/安卓的原生桥不经过它。

## 存的到底是什么

| 数据 | 位置 | 说明 |
|---|---|---|
| 账号 / 会话 | D1 `users`、`sessions` | 密码 PBKDF2-SHA256（10 万次），会话 cookie `HttpOnly; SameSite=Lax` |
| `.ysrc` 元数据 + 字节 | D1 `sources`（`bytes` 为 BLOB） | 每条带 `user_id`，所有读写都按当前会话的 `user_id` 过滤；上限 2 MB/个、50 个/账号；覆盖上传按同 id 替换 |

字节放在 D1 而不是 R2：R2 需要账号先开通并绑定支付方式（`r2 bucket create` 报 code 10042），
而单包上限 2 MB、每账号 50 个，D1 BLOB 的免费额度足够，还少一个绑定。

不存阅读历史、追更、收藏、下载的章节或图片。`.ysrc` 里有上游盐，所以 D1 按私有数据对待；
Worker 没有管理员接口，也没有找回密码邮件。公开对外的部署建议再加 Cloudflare Turnstile / 限流。

## 首次部署

```bash
npm install
npm run build                       # 生成 packages/app/dist

cd cloudflare
npm install                         # 安装 wrangler

npx wrangler d1 create yohaku
# 把输出的 database_id 填回 wrangler.jsonc 的 d1_databases[0].database_id
npx wrangler d1 migrations apply yohaku --remote -c wrangler.jsonc
npx wrangler deploy -c wrangler.jsonc
```

`wrangler.jsonc` 里的 `assets.directory` 指向 `../packages/app/dist`，`run_worker_first` 只拦
`/api/*`，其余路径作为静态文件返回；应用用 hash 路由，不需要服务端 rewrite。

入口用自己 zone 下的自定义域名：`routes` 里写 `{ "pattern": "yecomic.<你的域名>", "custom_domain": true }`，
部署时 Cloudflare 会自动建 DNS 记录并签发证书；`workers_dev` 显式为 `false`（国内访问
`*.workers.dev` 被污染）。换域名只改这一条再 `wrangler deploy`。

之后每次更新：重新 `npm run build`，再 `npx wrangler deploy -c wrangler.jsonc`。

## 本地跑

```bash
npm install
npm run build
cd cloudflare
npm install
npx wrangler d1 migrations apply yohaku --local -c wrangler.jsonc
npx wrangler dev -c wrangler.jsonc
```

本地数据落在 `cloudflare/.wrangler/state`（不要提交）。没有绑定真实 `database_id` 时
`wrangler dev` 仍可跑本地 D1；部署前必须换成 `wrangler d1 create` 给的 id。

## 已知边界

- **离线下载/后台预读在纯浏览器里不可用**：图床不回 CORS 头，`fetchBytes` 读不到字节；在线阅读
  走 `<img>` 正常。有原生桥的桌面/安卓壳不受影响。纯浏览器里 `prefetchWindow` 已直接跳过，
  避免把健康镜像误报成失败。
- **图源自身账号**（`caps.account`）：站点客户端会用 `Cookie: AVS=...` 传会话，浏览器禁止脚本
  设置 `Cookie` 头，因此这条账号链路在纯浏览器里可能不可用；匿名阅读/搜索/章节不受影响。
- **图片直连的前提**：图片主机允许浏览器直接加载（指令已统一加 `referrerPolicy="no-referrer"`）；
  若图床加 hotlink/Referer 校验或要求特殊请求头，需要在 Worker 增加图片代理（会改变流量路径）。
- 这是同一条 SPA 的多用户部署，不存在管理员后台；账号泄漏或需要清空时直接操作 D1。
