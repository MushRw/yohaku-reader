# Yohaku 交接文档

> 更新：2026-12-12，`main @ fa9348f`，CI 三平台绿。写给接手的开发者，或者下一个 agent。
>
> 用户视角看 [README.md](README.md)；写图源看 [SOURCE-FORMAT.md](SOURCE-FORMAT.md)。
> 本文是**仓库内部**的地图：为什么这样分层、哪些地方改错会静默坏、现在缺什么。

---

## 0. 一分钟版本

Yohaku（余白）是一个自带离线能力的漫画阅读器。它**不绑定站点**：安装包里没有站点身份，
站点只是用户可以导入的一份 `.ysrc`（或者一个 OPDS 地址，或者桌面上的一个文件夹）。

现在能做的事：

- **三类图源**：本地文件夹（仅桌面壳）、OPDS、脚本源（`.ysrc`，QuickJS 沙箱）。
- **离线**：读过的章节自动缓存、手动下载永久保留，按源隔离，删源后下载仍可读。
- **书架**：最近阅读、追更（详情页手动追，章节数变多就提醒）、下载分组。
- **发现**：最新 / 搜索 / 分类 / 推荐 —— 取决于源声明的 `caps`。
- **三平台**：Android（Capacitor）、Windows（Tauri）、Linux（Tauri）；iOS 有工程但没接 CI。

三条贯穿全仓库的约束：

1. **仓库里不能有站点身份**（主机、盐、客户端版本）。它们全在本地 `site.ts`，由
   `scripts/build-site-source.mjs` 渲染进 `sources/site/main.js` 与 `manifest.json`——这两个产物
   gitignored，CI 从 `SITE_PROFILE_B64` 注入档案后再渲染。提交的只有 `.in` 模板，
   里面只有占位符，没有例外。
2. **id 只在源内唯一**。存储键、路由、封面、离线库、追更都必须带源，漏一处就是静默串号。
3. **能力由 `caps` 声明**，UI 只能看 `caps` 决定入口，不能靠“调用一下试试”。

---

## 1. 仓库地图

```
packages/
  site-api/       @yohaku/site    站点协议的纯逻辑：签名、加密、分页、类型、追更计数
  source/         @yohaku/source  图源契约 + 三个 provider + zip 读取 + 脚本宿主协议
  app/            @yohaku/app     React SPA（Vite），存储/离线/路由/UI 全在这里
  desktop-tauri/  Tauri 2 壳：loopback HTTP 桥、本地文件夹/压缩包扫描、窗口
sources/site/     站点图源模板 main.js.in + manifest.json.in（只有占位符，主机与盐在本机 site.ts）
examples/demo/    可以导入的最小脚本源
cloudflare/       可选的 CF Workers 部署：同源 `/api/*` 账号 + D1 按用户存 `.ysrc`（元数据 + 字节），静态资源伺服 app/dist
scripts/          打包、注入、版本同步、端到端检查
.github/workflows/ android / linux / windows-tauri（+ site-source / sync-public / audit-public）
```

每个包的职责边界：

- **`@yohaku/site` 不认识 Source**。它只知道“站点 API 长什么样”。脚本源也复用它
  （签名、`seriesSnapshot` 等），所以它不能引用 app。
- **`@yohaku/source` 不认识 React**。它定义 `Source`、三个 provider、`.ysrc` 的读包与校验。
- **`app` 不认识具体站点**。它只通过 `activeSource()` 拿一个 `Source`，然后问列表/详情/章节/页。

---

## 2. 一次阅读的数据流

```
页面组件
  └─ activeSource()                    // lib/active.ts，每次 render 重新读
       └─ Source（local | opds | script）
            ├─ latest / search / album / chapters / pages / cover
            └─ 具体实现：本地扫描 / OPDS XML / QuickJS 沙箱
```

- 页面**不留模块级 `source` 变量**。切源时 `App` 把源 id 拼进页面 key 重挂，
  旧页面带着缓存和 in-flight 请求一起消失。
- 阅读器先查 IndexedDB（完整或半截下载），再查内存 payload 缓存，最后才走 `pages()`。
- 图片字节：浏览器走 `fetch`（受 CORS 限制），Android 走 `CapacitorHttp`，桌面走 Tauri
  的 loopback 桥（`/__yohaku/fetch`，另一个请求路径是 IPC `yohaku_http`）。

---

## 3. 图源框架

### 3.1 契约

`packages/source/src/types.ts` 是唯一的契约。要点：

- **方法总是存在**，不支持时返回空列表或抛 `UnsupportedSourceError`。
  这样调用点不用到处判断“方法在不在”。
- **`caps` 决定 UI 入口**。`caps.search=false` 就不该出现搜索页；`caps.hotTags=false`
  就不该去问热搜。**踩过**：搜索页曾经无条件调用 `hotTags()`，一个“能搜索但没热搜”的
  脚本源抛出“不支持”，整页进了错误屏。现在的写法是先看 `caps.hotTags`。
- **分页用 cursor**，不用页码。`PageRequest { index, cursor }`，`next` 缺省 = 没有下一页。
- `pages()` 返回 `ReadPayload`（页面数组、`scramble_id`、`series_id`），不是 URL 列表。
  阅读器、离线库、追更都依赖这个形状。

### 3.2 三类实现

| 类型 | 代码 | 能做什么 | 限制 |
|---|---|---|---|
| 本地文件夹 `local` | `packages/source/src/providers/local.ts` + `packages/app/src/lib/local-library.ts` + Rust | 扫一个目录，图片文件夹成书 | **只在 Tauri 桌面壳里可用**；浏览器/Android 上 `root` 永远为空 |
| OPDS `opds_*` | `providers/opds.ts` | Atom 目录、CBZ 下载、Basic Auth | 凭据明文存 localStorage（自托管 LAN 的取舍，设置页有说明） |
| 脚本 `.ysrc` | `source/script/*` + `app/src/lib/script-*.ts` | manifest 声明的任意 HTTP JSON 接口 | QuickJS 沙箱，无 DOM/网络，所有请求由宿主代发 |

脚本源的关键约定：

- 包是一个 zip（只存不压），后缀 `.ysrc`；`manifest.json` + `main.js`（+ 可选 icon/README）。
- `manifest.hosts` 是**网络白名单**；请求白名单外的主机会在宿主侧直接报错，不会发出去。
- 脚本里的 `yohaku.store` 是**这个源私有的** localStorage 盒子（`yohaku.source.<id>.store`），
  应用读不到，所以账号会话不会串源。
- `main.js` 最后一行必须是**对象表达式**，不是 `module.exports`。
- 未知 manifest 字段会被拒绝（拼写错误应该报错，而不是“装上了但永远请求不到”）。

### 3.3 站点源为什么是文件

站点需要签名 + 响应用盐解密。盐不能进仓库，于是：

```
sources/site/main.js.in         提交的模板：协议、占位符，无秘密
sources/site/manifest.json.in   提交的模板：capability、占位符 __HOSTS__
        │  scripts/build-site-source.mjs（读本机 site.ts）
        ▼
sources/site/main.js            gitignored，带真实主机/盐/客户端版本
sources/site/manifest.json      gitignored，带真实主机白名单
        │  scripts/pack-source.mjs
        ▼
out/yohaku-site.ysrc            用户在图源设置里导入
```

- `packages/site-api/src/site.ts` 由 `npm install` 从 `site.example.ts` 复制而来，**永不提交**。
- `npm run site:check` 在占位档案上非零退出。
- `packages/site-api/scripts/check-bundle.mjs` 是**反向断言**：站点主机/盐出现在 web bundle、
  或出现在两个 `.in` 模板里，都是失败（从 `site.ts` 里现取 26 个标识符，日志只报数量）。
  CI 每个平台都跑。
- 档案新增字段时，`SITE_PROFILE_B64` 也要重做：它是整份 `site.ts` 的 base64，不跟着代码走。
  `build-site-source.mjs` 会点名缺哪个字段，而不是让 `JSON.stringify` 在 CI 里炸。
- 热搜接口是匿名的：`request('hot_tags', { anonymous: true })`。带过期会话会被 401。

---

## 4. 源维度（最容易写错的地方）

专辑/章节 id 是稠密整数，两本书库都会有 `12345`。凡是活过一次会话的东西都要带源。

### 4.1 存储键

| 键 | 内容 |
|---|---|
| `yohaku.activeSource` | 当前选中源 id |
| `yohaku.disabledSources` | 停用源黑名单（JSON 数组），没有 per-source 开关，避免迁移 |
| `yohaku.sources` | OPDS 源列表（id/name/url/凭据） |
| `yohaku.prefs` | 阅读偏好、缓存上限、主题等 |
| `yohaku.recent` | 本机阅读历史，每条带 `source` |
| `yohaku.follows` | 追更列表，每条带 `source` |
| `yohaku.progress.<scoped id>` | 章节读到哪里 |
| `yohaku.source.<id>.store` | 脚本源私有键值盒 |
| `yohaku.localRoot` | 桌面文件夹源的根目录 |
| `yohaku.search.history` / `yohaku.theme` / `yohaku.lastUser` | 搜索历史、主题、上次账号名 |

`storageId(source, id)` 的规则（`lib/keys.ts`）：

- `source === 'site'`（`DEFAULT_SOURCE`）→ **不加前缀**，保留旧安装的进度/历史。
- 其它源 → `source::id`。

⚠️ `DEFAULT_SOURCE = 'site'` 是历史包袱：它是“键早于源层”的那个源，不是“当前源”。
本地源的 id 是 `local`。

### 4.2 路由

`lib/router.ts` 的 `srcParam(source)` 给详情/阅读路由加 `?src=`。默认源省略，保持裸 hash。
从**任何本地记录**跳出去（历史、追更、下载行、阅读器翻章）都必须带源的 id，否则会落到
当前源的同号作品——另一个本子。

> **曾经的漏洞，已修（2026-12-12）**：`srcParam('site')` 过去返回 `undefined`，而
> `routeSource(undefined)` 解析成**当前源**。站点源 id 正是 `site`，所以切到别的源后，
> 站点下过的章节会以裸路由打开、落进当前源。现在任何有来源的记录都写 `src`，裸 hash 只表示
> “这条 id 不属于任何源”。`offline-source-check` 用一条真点击复现过：旧行为落在 `#/reader/7`
> 且 `pages=0`，现在落在 `#/reader/7?src=site` 并画出页面。

### 4.3 离线库

`lib/offline.ts`，IndexedDB `yohaku-offline`：

- v2，`pages` 主键 `[source, albumId, index]`，`chapters` 主键 `[source, id]`。
- v1 的两个 store 在 upgrade 时**直接删除重建**，不迁移：v1 记录没有 source 字段，
  猜“内置源”只会在真正需要它的机器上错。
- 删除 `.ysrc` 只删源，不删已下载的字节；打开时用 `routeSource(src)` 的“已移除源”替身，
  读本地 payload 可以，联网则明确报“图源已移除”。

### 4.4 追更

`lib/follows.ts`：

- **详情页手动追更 = 追更**（`followAlbum`，带 `manual` 标记）。读章节、浏览详情都不创建条目；详情页的 `markFollowSeen` 只在已存在时更新章节数、清提醒。
- 章节不足 2 话的单本详情页不显示追更按钮（`seriesSnapshot` 返回空，后台检查也会把这类行丢掉）。
- **账号「追更」收藏夹**（`caps.follows`）：手动追更的行登录时推送/补齐（`syncFollowCloud` 只迁移带 `manual` 且未 `cloud` 的本地行）；旧版本「读一章即追更」留下的无 `manual` 本地行保留在本机，不自动进账号夹。
- 检查 = 对每个追更调 `album(id)`，比较 `album.series` 的长度；`series` 少于 2 条视为单行本，丢弃。
- 首次检查（`total === 0`）只建立基准，不把已有章节报成新章。
- 每 6 小时一次、最多 30 本、3 并发；失败保留旧数字（断网不等于完结）。
- 打开详情即“已看到”，徽标清零；`total` 记的是用户确认过的数量，不是最新数量。
- `unfollow` 先等挂起的推送队列落地，再取消账号夹并删本机行；失败保留行并返回 false。

---

## 5. 身份与命名

改名已经做完，规则如下（新增代码必须一致）：

| 东西 | 值 |
|---|---|
| 产品名 | Yohaku（余白） |
| npm scope | `@yohaku/site`、`@yohaku/source`、`@yohaku/app` |
| 包目录 | `packages/site-api`（包名是 site，目录不是） |
| Android | `com.yohaku.reader`，Java 路径 `com/yohaku/reader` |
| Tauri | `com.yohaku.desktop`，产物 `Yohaku.exe` / `Yohaku-windows-setup.exe` / `Yohaku-linux-*` / `Yohaku-android.apk` |
| 存储 | `yohaku.*`；IDB `yohaku-offline` / `yohaku-sources` |
| 原生桥 | loopback `/__yohaku/*`；IPC 命令 `yohaku_http` / `yohaku_log` / `yohaku_local_*` |
| 脚本源 | 扩展名 `.ysrc`，guest 全局 `yohaku` |

自查：

```powershell
Get-ChildItem packages/*/src -Recurse -File | Select-String -Pattern 'jm_|jm-|jmsrc|jmcomic'
```

`git grep` 更彻底（会覆盖脚本、工作流和数据文件，不只是 `src`）：

```bash
git grep -n -I -E 'jm_|jm-|jmsrc|jmcomic'
```

改名后已无命中；新增代码若引入这些前缀，说明某处又绑定了旧站点。

---

## 6. 日常开发

### 6.1 命令

```bash
npm install                 # 同时把 site.example.ts 复制成 site.ts（占位）
npm run build               # site → source → app
npm run dev                 # Vite，仅 web 预览（没有原生桥，图片会受 CORS 限制）
npm test                    # node --test，22 个单测
npx tsc --noEmit -p packages/app/tsconfig.json
```

站点源打包（需要真实 `site.ts`）：

```bash
npm run pack:site           # → out/yohaku-site.ysrc
node scripts/pack-source.mjs examples/demo out/demo.ysrc
```

版本：

```bash
npm run version:sync 1.1.0  # 写进 app/package.json、Tauri、Cargo、Gradle、lock
npm run version:check       # CI 用它查漂移
```

`packages/app/package.json` 是版本的唯一来源。

### 6.2 提交前三件套

1. `npm run build`
2. `npx tsc --noEmit -p packages/app/tsconfig.json`
3. `npm test`（22/22；`integration.test.mjs` 默认 **skip**，要真实站点请 `npm run test:live`）

改到 UI/缓存/路由/离线时，再加：

```bash
npm run check               # 9 项端到端，约 2 分钟；需要先 build
npm run check:all           # build + check
node scripts/checks/run.mjs --files=follows,download
```

> 过滤参数别写成 `npm run check -- --files=…`：Windows PowerShell 5.1 会吃掉 `--`，
> npm 就把参数当自己的配置，结果仍是跑全部。直接调 `node` 最稳。

### 6.3 端到端体检的规矩

- 每个 `scripts/checks/*.mjs` 必须**收集断言**并以 `process.exit(失败数 ? 1 : 0)` 结束。
  `run.mjs` 只认退出码。**一个不会失败的检查不是检查**——2026-12-12 有三份脚本只打印
  不退出码，全套报 9/9 而实际全 ✗。
- 检查会起无头 Edge、走真实 DOM。图片请求、文件选择器、IndexedDB 都是真的。
- **只在 Windows 上能跑**：脚本里写死了 Edge 路径（`run.mjs` 虽然支持 `EDGE`，各脚本没有）。
- 需要 `packages/app/dist`；`run.mjs` 自动注入 `EDGE_NO_PROXY=1`（本机 MITM 代理会挡
  `127.0.0.1`；无头 Edge 又不读系统代理环境变量）。
- 本机 Vite/静态服务绑 `localhost`（`::1`），用 `127.0.0.1` 可能被拒；检查脚本自己起的
  服务绑 `127.0.0.1`，所以两边都存在，改地址时注意。

现有 9 项：

| 脚本 | 证明什么 |
|---|---|
| `offline-source-check` | 离线库按源隔离、删源后下载可读、路由带源 |
| `sources-check` | OPDS 添加 → 浏览 → 详情 → 阅读（CBZ 两页解码） |
| `active-source-check` | 切源、停用、caps 决定的导航 |
| `script-source-check` | `.ysrc` 导入、沙箱请求、越权拦截、热搜/无热搜两种搜索页 |
| `follows-check` | 详情不追更、读一章不追更、点追更进列表、基准、+2 提醒、清零、取消 |
| `download-groups` | 下载分组、折叠、数字序、整组删除确认 |
| `download-flow-check` | 真下载 → IndexedDB → 离线 blob 阅读 |
| `layout-check` | 设置行对齐、封面占位 |
| `windows-desktop-check` | 桌面布局、比例、无横向溢出 |

---

## 7. CI 与发布

| workflow | 触发 | 产物 |
|---|---|---|
| `android.yml` | push main / 手动 | `Yohaku-android.apk`（签名并校验证书指纹） |
| `linux.yml` | push main（路径过滤）/ 手动 | `.deb` + `.AppImage` + tar.gz |
| `windows-tauri.yml` | push main（路径过滤）/ 手动 | NSIS 安装包 + 便携 exe |
| `site-source.yml` | push main（只看打包输入）/ 手动 | `yohaku-site.ysrc` |
| `ios.yml` | push main（路径过滤）/ 手动 | 仅未签名的 iOS 模拟器构建（验证工程，不发布资产） |
| `sync-public.yml` | push main / 手动 | 公开镜像 `MushRw/yohaku-reader`（推前跑泄漏闸门） |
| `audit-public.yml` | 每日 / 镜像完成后 / 手动 | 复查公开镜像全历史与 main 同步状态 |
| `test.yml` | push main / 手动 | 构建 + `npm test`（含旧 `.ysrc` 兼容回归） |

- 全部发布到同一个 prerelease `builds`，每次 `--clobber` 覆盖，不累积。
- **`.ysrc` 与平台无关，所以它有自己的 workflow**。以前塞在 Windows job 里，它的新鲜度就绑在
  那条流水线的路径过滤上：改模板的提交只要没命中 Windows 的 paths，release 里的文件就停在上一版，
  没有任何东西会报错。现在 `site-source.yml` 只看打包输入（两个模板、三个打包脚本、`site-profile.ts`），
  跑一次约 30 秒，并且不装依赖——`npm ci` 的 postinstall 会写出占位的 `site.ts`，正是下一步要替换的文件。
- **模板行尾固定为 LF**（`.gitattributes`）。`core.autocrlf` 在 Windows 是开的、在 runner 上是关的，
  同一提交会产出 CRLF 与 LF 两份 `.ysrc`，digest 永远对不上；固定之后本地 `npm run pack:site` 的 sha256
  与 release 资产逐字节相同，`gh release view` 的 digest 可以直接用来验收发布步骤。
- Secrets：`ANDROID_KEYSTORE_BASE64`、`ANDROID_KEYSTORE_PASSWORD`、`SITE_PROFILE_B64`。
  缺任何一个，写档案/签名步骤会直接失败。
- Android 证书指纹钉在 `android.yml`：`338da470…125d98`。换 keystore 必须同一个提交改这里，
  否则签完名才被拦。keystore 本体在 `packages/app/android/keystore/`（gitignored）。
- `test.yml` 在 Linux 上跑构建 + `npm test`（含旧 `.ysrc` 兼容样本 `packages/source/test/compat.test.mjs`）；
  `npm run check` 需要 Windows + 无头 Edge，仍在本地或单独触发。
- `check-bundle.mjs` 在每个平台跑：确认 web bundle 里没有站点身份。

---

## 8. 已知缺口 / 建议下一步

按优先级：

1. **Android 本地文件夹**：SAF 选目录（`LocalLibraryPlugin` + `LocalWebViewClient`，见
   `.workbuddy/memory/SOURCES.md`）已实现，安卓新装可以用本地源；还没读压缩包，也还缺真机回归。
2. **`UI-TODO.md`**：2026-12-19 已按新架构复核（见文件顶部注记）；22 条已落地，仍成立的是返回键、
   骨架/加载态、板块页、`keepItems`、确认框、离线文案等内容类条目。
3. **iOS**：`ios.yml` 已接 macOS runner，跑未签名模拟器构建，只验证工程/同步/打包，不含真机与
   Archive/上传；签名与分发仍需证书配置。
4. **真机回归缺失**：安卓返回键、本地源 SAF（选目录/授权/扫描/供图）、后台恢复、Tauri 桥的日志路径，
   都只在无头 Edge 或模拟器旧包上验证过。上手后建议在真机上走一遍“导入源 → 阅读 → 下载 → 断网”。
5. **Cloudflare Web 部署**：`cloudflare/` 提供 Worker + D1（账号 + `.ysrc` 元数据与字节）的多用户托管，
   图片由浏览器直连图床；纯浏览器没有离线下载/后台预读（图床无 CORS），站点源自身账号的 `Cookie: AVS`
   链路在浏览器里也可能不可用。详见 `cloudflare/README.md`。
5. **本地源压缩包**：桌面版（Rust）已读根目录的 `.cbz`/`.zip`（`chapters_of_archive`，
   虚拟路径 `archive\u{1f}entry`）；Android 侧 `LocalLibraryPlugin` 还没有压缩包支持。

---

## 9. 本机环境坑（Windows）

- PowerShell 5.1 **不支持 `&&`**，也没有 `cd /d`。用 `;` 和 `$env:X='1'`。
- 长命令别接 `Select-Object -Last N`：它会缓冲到进程结束，看起来像卡死。要落盘就用
  `cmd /c "node ... > .build\log 2>&1"`；`*>` 会按控制台编码重写，中文变乱码。
- 无头 Edge 不读环境变量代理：本机开加速器时必须给 `EDGE_NO_PROXY=1`（`run.mjs` 已注入）。
- Node v22：`.ts` 直接 import 需要 `--experimental-strip-types`（`npm test` 已加）。
- Windows 的 `child.kill()` 只杀直接子进程；脚本收尾用 `taskkill /T /F` + 显式 `process.exit`，
  否则 npm→vite 的孙进程会拖住事件循环。
- 推送：加速器开着时裸 `git push` 可用（仓库级 `http.sslVerify false`）；历史已统一，
  **不要 force**。

---

## 10. 文档地图

| 文档 | 状态 | 说明 |
|---|---|---|
| `README.md` | 准 | 用户视角 |
| `SOURCE-FORMAT.md` | 准 | `.ysrc` 的公开格式，写新图源先看它 |
| `examples/demo` | 准 | 最小脚本源，可直接打包导入 |
| `UI-TODO.md` | 部分过期 | 11-15 的 UI 评审；按第 8 节第 2 条读 |
| `.workbuddy/memory/` | 本机 | agent 的长期笔记，**gitignored**，clone 后没有 |
| `HANDOVER.md` | 本文件 | 改架构时顺手更新第 4、8 节 |

---

## 11. 接手清单

第一天：

```bash
npm install
npm run build
npx tsc --noEmit -p packages/app/tsconfig.json
npm test
npm run check
npm run dev
```

然后把 `examples/demo` 打包、导入、读一章、下载、断网再读——这是最短的“我真的跑起来了”。

需要向交付方要的东西：

- 真实 `site.ts`（或 `SITE_PROFILE_B64`）。没有它，站点源只能打包出占位，`pack:site` 会拒绝。
- Android keystore 的密码（`keystore.properties`），以及确认 GitHub secrets 与之一致。
- GitHub 仓库写权限（CI 往 `builds` release 上传产物）。

判断“没坏”的最短路径：

1. 三件套全绿；
2. `npm run check` **9/9**，且每个子脚本都打印了自己的断言（不是只有一行汇总）；
3. 随便装一个 `.ysrc`，首页有卡片、详情有章节、阅读有图、下载后拔网还能翻。

---

如果这份文档和代码不一致，以代码为准，然后回来改文档——尤其是第 4 节和第 8 节。
