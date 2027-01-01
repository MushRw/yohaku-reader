# Yohaku

一个自带离线能力的漫画阅读器。名字取自「余白」——漫画分格之间的那片空白。

> 接手开发先看 [HANDOVER.md](HANDOVER.md)：仓库地图、源维度约定、体检与 CI、已知缺口。

Yohaku 不绑定任何一个站点。装好之后它只知道一件事：你指定给它看的那个漫画文件夹。

- **本地文件夹**：随包提供，也是默认源。在图源设置里选一个目录，里面每个图片文件夹算一本；
  根目录下的 `.cbz`/`.zip` 桌面版直接当一本书读（章节按子目录分组）。不需要网络。
- **OPDS 书库**：指向你自己的 Komga / Kavita 之类的 OPDS 服务。
- **脚本图源**：一个 `.ysrc` 文件，导入即用，在沙箱里跑。格式见 [SOURCE-FORMAT.md](SOURCE-FORMAT.md)。

三种源在列表里是同一种东西：可切换、可停用、可删除。停用不等于注销——历史、追更和已下载的章节
仍然认得它们来自哪里。删除之后也留着这些记录：已经下载到本机的章节照常离线阅读，只有必须联网的
部分（详情页、没下载过的章节、封面）会说明图源已移除，重新导入同一个源就能接上原来的记录。

每个源自己的设置就在它自己那一行里（图源列表 → 齿轮）：本地源选文件夹，带账号的源在那里登录。
应用本身没有「账号」这一层——收藏、登录态都是源的东西，所以换一个源不会串味。

## 离线

读到哪留到哪。阅读过的章节会自动留一份在本机，用户主动下载的章节永久保留，缓存按容量上限淘汰。
断网时书架照常打开，下载过的内容照常翻页。

## 构建

```bash
npm install
npm run build                    # @yohaku/source → @yohaku/app
npx tsc --noEmit -p packages/app/tsconfig.json
npm test
```

`npm run check` 是端到端体检：它起一个无头 Edge，把「换源 → 详情 → 阅读 → 下载 → 追更」这些
必须真的点一遍的路径走完（脚本在 `scripts/checks/`）。需要先 `npm run build`；想一次做完用
`npm run check:all`。单跑一项用 `node scripts/checks/run.mjs --files=<脚本名片段>`，
例如 `--files=download`（Windows PowerShell 下别走 `npm run check -- …`，`--` 会被吞掉）。

| 目标 | 产物 |
|---|---|
| Web | `packages/app/dist` |
| Android | `packages/app/android`（Capacitor）+ `npx cap sync android` |
| Windows / Linux | `packages/desktop-tauri`（Tauri 2） |

早期还有过一个 Electron 外壳，Windows 上已由 Tauri 版本取代后删除。

## 站点图源

Yohaku 本身不带任何站点。JM 图源（协议、签名、模板、打包与发布）在独立仓库
`MushRw/yohaku-jm`，那个仓库产出 `yohaku-site.ysrc`，在本应用的「图源设置 → 导入文件」里导入。
两者之间只隔一份 [SOURCE-FORMAT.md](SOURCE-FORMAT.md) 契约，阅读器仓库里查不到站点主机与盐。

## Cloudflare 部署（可选）

`cloudflare/` 是同一套 SPA 的多用户托管形态：Workers Assets 伺服 `packages/app/dist`，同一个
Worker 在 `/api/*` 提供邮箱密码账号和按用户隔离的 `.ysrc` 存储（元数据与字节都在 D1）。
图片仍由浏览器直接请求图床，API 请求也由浏览器直发，Cloudflare 不代理图片流量；阅读记录、
追更和下载内容全部留在本机。设置页检测到 `/api/health` 才会显示「云端图源」区。

部署步骤和已知边界见 [cloudflare/README.md](cloudflare/README.md)。

## 公开镜像

`MushRw/yohaku-reader` 是纯代码镜像，外加一个只放客户端安装包的 `builds` 下载 release。
私有库每次 push `main`，`sync-public.yml` 先跑 `scripts/checks/public-leak-check.mjs` 再推：
拒绝私有路径（`.ysrc`、生成物、构建产物、工作区笔记等）、意外的二进制与归档魔数、超大文件，
并扫描目标树、全部历史 blob 和提交信息里是否出现常见凭据形状。站点主机与盐已在独立仓库
`yohaku-jm`，本仓库没有档案可比对。`audit-public.yml` 另行复查公开库实际内容（额外分支/标签、
历史偏离、release 资产白名单）。本地可跑 `npm run check:public`。

`builds` release 由 `public-release.yml` 在构建成功后从私有 `builds` release 复制，只认
`Yohaku.exe`、`Yohaku-windows-setup.exe`、`Yohaku-android.apk`、`Yohaku-linux.AppImage`、
`Yohaku-linux.deb`、`Yohaku-linux-x86_64.tar.gz` 六个名字；`yohaku-site.ysrc` 永不上传。
该工作流需要 `PUBLIC_RELEASE_TOKEN`（细粒度 PAT，对 `MushRw/yohaku-reader` 的 Contents 读写）；
没有这个 secret 时工作流只跳过不报错，可在 Actions 里手动触发补齐。

## 脚本源的沙箱

`.ysrc` 里的 JavaScript 跑在 QuickJS（wasm）里，看不到 `window`、`fetch`、`localStorage`。它能用的
只有宿主代为执行的 `yohaku.http`（受 manifest 的 `hosts` 白名单约束）、`yohaku.crypto`、`yohaku.now`、
`yohaku.sleep` 和 `yohaku.log`。有 CPU 预算、挂钟超时和内存上限，超了就地放弃那台虚拟机。

## 许可证

[MIT](LICENSE)
