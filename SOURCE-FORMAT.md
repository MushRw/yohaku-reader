# 脚本图源格式（`.ysrc`）

一个图源就是**一个文件**。用户在图源设置里点「导入文件」选中它，App 校验后存到本机，
之后它和内置源、OPDS 书库在图源列表里是同一种东西：可切换、可停用、可删除。

装完之后 App 里只有自带的本地文件夹源，用哪个站点的东西由你导入决定。

## 打包

```
examples/demo/
├── manifest.json     必填
├── main.js           必填
├── icon.png          可选（也可以是 icon.jpg / icon.webp）
└── README.md         可选，导入前展示
```

```bash
node scripts/pack-source.mjs examples/demo out/demo.ysrc
```

打包产物是一个 zip，文件名后缀 `.ysrc`。用 `unzip -l` 能直接看清里面有什么。

`examples/` 下还有 `mangadex/`：接 MangaDex 公开 API 的在线图源，能当真实网络的完整参考
（分页、搜索、章节、`random`、以及封面走 `yecomic.http({ binary: true })` 转 `data:` URL 的写法）。

## 带秘密的源

有的站点要求每个请求带签名、响应还要解密，而且连它连哪个主机都不想公开。这种源用
「模板 + 打包时注入」：提交 `main.js.in`（以及需要白名单时的 `manifest.json.in`），把密钥和
主机写成占位符，运行时生成的 `main.js` / `manifest.json` 才进包。

JM 站点源就是照这个做的，但它在独立仓库 `MushRw/yecomic-jm` 里（模板 `sources/site/*.in`、
打包脚本与部署档案 `site.ts` 都在那边）；阅读器仓库只保留本文件的公开契约与运行沙箱。
两个生成物都要进 `.gitignore`——它们是仓库里唯一含密钥和真实主机的文件，那边的 `check-bundle.mjs`
会反过来扫描 `.in` 模板，模板里出现真实主机就让构建失败。

## manifest.json

```json
{
  "format": 1,
  "id": "demo",
  "name": "示例源",
  "version": "1.0.0",
  "minApp": "1.0.0",
  "description": "一句话说明",
  "author": "you",
  "hosts": ["api.example.com", "*.img.example.com"],
  "imageHosts": ["*.img.example.com"],
  "caps": { "latest": true, "search": true }
}
```

| 字段 | 说明 |
|---|---|
| `format` | 固定 `1`。格式改到不兼容时才会加 |
| `id` | `[a-z0-9_-]{1,32}`，永久不变。书架、进度、下载都按它存 |
| `name` | 显示名，≤40 字 |
| `version` | 作者版本号。写 `1.2.3` 这类 semver 时导入会按它比较新旧；`+abc` 这类构建后缀不参与排序 |
| `minApp` | 可选，最低应用版本（semver）。低于它的 App 导入时直接拒绝并说明当前版本 |
| `hosts` | **网络白名单**，脚本只能请求这里列出的主机 |
| `imageHosts` | 只给图片用的白名单，省略时等于 `hosts` |
| `caps` | 声明哪些方法有意义，见下表 |

`hosts` 里的写法：完整主机名，或 `*.example.com`（只匹配**一级**子域，
`a.b.example.com` 不匹配）。带协议、端口、路径都会在导入时被拒。

未知字段会被拒绝而不是忽略——它们几乎总是拼写错误（`cap` 写成 `caps`），
静默忽略的结果是「源能装、但永远请求不到自己的接口」。

### 版本检验（导入同 id 时）

导入一个本机已有的 `id`，会先比较版本再决定：

- **更新**：覆盖安装，提示「已从 A 升级到 B」。
- **相同版本、内容相同**：不重写，提示「已是该版本」。
- **相同版本、内容不同**：替换并提示「版本号仍是 B，内容已更新」。（`yecomic-jm` 的站点源每次重新打包会把
  内容摘要写进 `version` 的 `+构建` 后缀，例如 `1.0.0+a1b2c3d4`，所以任何模板或部署档案变化
  都会产生新的版本串。）
- **更旧**：拒绝，提示已安装的版本；要回退得先删掉这个图源。
- `version` 不是 semver（作者随便写的字符串）时不做新旧判断，同版本按内容是否相同处理。
- `minApp` 高于当前应用版本时拒绝导入。应用版本取安装包的版本（桌面/安卓读原生信息，
  浏览器构建取构建时写入的版本号）。
- 图源列表的来源行会显示脚本源的版本（`脚本 · v1.2.3`）。

### 兼容性承诺（format 1）

`format: 1` 是冻结契约：**新版本 App 必须能继续导入、运行按 format 1 打包的旧 `.ysrc`**。
`minApp` 只保护反方向（新包在旧 App 上被拒绝），旧包在新 App 上能不能跑由下面这些规则保证：

- **manifest 只增不改**：已有字段的名字、类型、含义不变；新字段必须可选、缺省有合理默认值。
  解析器永远保留 v1 字段（`format`、`id`、`name`、`version`、`minApp`、`description`、`author`、
  `homepage`、`hosts`、`imageHosts`、`imageMirrors`、`caps`），旧包缺少的新字段一律按默认值处理。
- **caps 只加不删**：新能力标志默认 `false`；旧 manifest 没声明的能力（如 `lines`、`account`、
  `follows`）在运行时按「不支持」处理（返回空列表或 `UnsupportedSourceError`），不是崩溃。
  旧 App 仍会拒绝它不认识的字段/能力（防拼写错误），所以需要新字段的包要同时写 `minApp`。
- **`yecomic.*` 只加不改**：`http`、`crypto.*`、`now`、`sleep`、`log`、`store` 的参数与返回形状不变；
  新能力用新方法/新可选字段加，例如要改变语义就加 `http2` 或选项，绝不原地改旧方法。
  脚本侧不要假设新方法一定存在，用 `typeof yecomic.foo === 'function'` 探测。
- **图源方法契约只加不改**：`latest`/`search`/`popular`/`album`/`chapters`/`pages`/`cover` 等
  方法名与返回字段不变；新增可选方法由声明了对应 `caps` 的包提供，旧包没实现的方法由
  `ScriptSource` 统一降级（`lines()` 返回 `[]`、其它能力抛 `UnsupportedSourceError`）。
- **破坏性改动只能进 `format: 2`**：删字段/改返回形状/改白名单语义都必须升格式，并让 App
  同时认新格式与 format 1 的读取器；不要在 format 1 里悄悄改变行为。
- **回归闸门**：`packages/source/test/compat.test.mjs` 用冻结的真实旧包（`fixtures/legacy-v1-0.9.0.ysrc.b64`）
  验证「旧 manifest 解析 → 旧包读取 → 旧方法 + 旧 `yecomic.*` 运行 → 未声明新能力安全降级」。
  以后每个兼容性修复/新格式都新增一份冻结样本，**不要改旧样本**。`npm test` 必跑（CI `test.yml`）。

### caps

| 标志 | 为真时 App 会 |
|---|---|
| `latest` | 首页显示「最新」列表 |
| `search` | 显示搜索页与首页放大镜 |
| `popular` + `categories` | 发现页显示分类浏览 |
| `weekly` | 发现页显示周榜 |
| `schedule` | 发现页显示排期（按星期） |
| `random` | 发现页显示「随便看看」 |
| `promote` | 首页显示「推荐」位 |
| `hotTags` | 搜索页显示热门词 |
| `account` | 图源设置里出现「账号」：登录、退出、收藏 |
| `favoriteFolders` | 收藏页顶部出现收藏夹切换（需同时声明 `account`） |
| `history` | 书架「最近阅读」里补出账号的云端阅读记录（需同时声明 `account`） |
| `follows` | 书架「追更」改从账号里专门的「追更」收藏夹读写，换设备登录也能看到（需同时声明 `account`；应用只在详情页手动追更时调用 `follow`/`unfollow`） |

没声明的能力，对应的入口不会出现；声明了却没实现，调用时会报「没有实现 xxx」。

## main.js

整个文件求值的结果必须是源对象：

```js
({
  async latest(req) { /* … */ },
  // …
});
```

最后一行是**表达式**，不是 `module.exports`，也不是 `export default`：沙箱里没有模块加载器，
ES module 的解析器只会多一个可以出错的入口，而这里唯一要做的事就是把对象交出来。

### 可以用的东西

沙箱里没有 `window`、`document`、`fetch`、`localStorage`、`require`。
全部外界能力只有这些：

| API | 说明 |
|---|---|
| `yecomic.http(url, { method, headers, body, form, binary })` | 返回 `{ status, headers, body }`；`form` 是对象，由宿主按 `multipart/form-data` 发出（登录、收藏这类写接口要的就是它）；`binary: true` 时 `body` 是 base64。只能访问 `hosts` 里的主机 |
| `yecomic.store.get(key)` / `set(key, value)` / `delete(key)` | 这个图源自己的字符串键值盒子，持久保存。会话、上次选的文件夹之类只有源自己该读的东西放这里——应用读不到 |
| `yecomic.crypto.md5(s)` | 十六进制 md5 |
| `yecomic.crypto.aesEcbDecrypt(base64, key)` | AES-ECB 解密，返回 UTF-8 字符串 |
| `yecomic.crypto.base64Decode(s)` / `base64Encode(s)` | 二进制串（一个字符一个字节）与 base64 互转 |
| `yecomic.now()` | 毫秒时间戳 |
| `yecomic.sleep(ms)` | 定时，可以 `await` |
| `yecomic.log(...)` | 写进这个源的诊断日志 |

参数和返回值都经过 JSON，所以只能传纯数据。

### 必须实现的方法

按 `caps` 决定哪些是必须的：

```
latest(req)         -> { items, total?, next? }
search(q, req, o)   -> { items, total?, next? }
popular(req, o)     -> { items, total?, next? }
album(id)           -> 详情对象（至少有 id）
chapters(albumId)   -> [{ id, name }]
pages(chapterId)    -> { payload: { id, name, scramble_id, images: [{ page, image }] }, headers? }
cover(item, slot)   -> [封面 URL]   ← 同步

/* 发现页按 caps 取用 */
categories()        -> [{ id, name, slug? }]
weekly()            -> [{ id, title?, time? }]
weeklyAlbums(id)    -> [{ id, name, … }]
schedule(day, req)  -> { items, total?, next? }   // day 1=周一 … 7=周日
random()            -> [{ id, name, … }]
promote()           -> [{ id, title, content: […] }]
promoteList(id, p)  -> [{ id, name, … }]
hotTags()           -> [string]

/* 只有声明了 caps.account 才需要 */
account()                      -> { name, detail? } | null
signIn(username, password)     -> { name, detail? }
signOut()                      -> undefined
favorites(req)                 -> { items, total?, next? }   // req.folder 可按收藏夹过滤
toggleFavorite(id)             -> { added, message }

/* 只有声明了 caps.favoriteFolders 才需要 */
favoriteFolders()              -> [{ id, name, count? }]

/* 只有声明了 caps.history 才需要（没登录时返回空列表） */
history(req)                   -> { items, total?, next? }

/* 只有声明了 caps.follows 才需要（追更存在账号的专门收藏夹里） */
follows(req)                   -> { items, total?, next? }   // 追更夹里的作品
follow(albumId)                -> undefined                  // 幂等：加进夹（夹不存在时创建）
unfollow(albumId)              -> undefined                  // 幂等：移出夹；不在夹里时不动收藏
```

`signIn` 抛出的错误会被原样显示给用户，所以抛服务器自己的话（「无效的用户名和
/或密码!」）比「登录失败」有用。凭证存在 `yecomic.store` 里，之后自己带在请求头
上；应用既不读也不转交它们。

`toggleFavorite` 返回 `added: null` 表示服务器没说清是加还是取消——界面会照实
说「状态未确认」，而不是把一个被拒绝的请求画成成功。

`follows` 的三件事是一组：`follow(albumId)` 要把作品放进账号里一个固定的追更收藏夹
（夹名由源自己定，如「追更」；第一次追更时才创建），已经在夹里时什么也不做；
`unfollow(albumId)` 从夹里移出，不在夹里时也不要去动用户自己的收藏开关。
没登录时 `follows` 返回空列表、`follow` 抛错（或按源的能力拒绝）。

`req` 是 `{ index, cursor }`。`index` 从 1 开始；`cursor` 是上一页返回的 `next`，
怎么用完全由源决定（页码、offset、不透明的 token 都行）。

`next` 返回 `undefined` 就是「没有下一页」。**不要在 `index > 1` 且拿不到游标时回落成第一页**，
那会让列表无限循环。

`pages()` 里的图片地址必须落在 `hosts`/`imageHosts` 里（`blob:` 与 `data:` 放行），
否则整次调用报错——这条是为了让 manifest 的声明对得上实际行为。

`pages()` 的 `payload` 里有两个 id，别写混：

| 字段 | 含义 |
|---|---|
| `id` | **这一话的章节 id**。阅读器用它当进度/下载/缓存的键，并在章节表里定位当前话 |
| `series_id` | **作品 id**。书架、追更、返回详情页都用它；不填时应用只能退回用 `id`，多章作品会被归错 |

`chapters(albumId)` 在详情页拿到的始终是作品 id；阅读页取章节表也按 `payload.series_id`
（取不到才退回 `id`）。详情页「开始阅读」在还没有阅读记录时用章节表第一项的 id 打开，
所以 `pages()` 一般只会收到章节 id——想兼容更旧的调用方（或单话作品里作品 id 即章节 id）
也可以顺便接受作品 id。

`cover()` 是同步的，但脚本在 VM 另一侧，所以第一次调用返回空数组、卡片先画占位图，
地址到达后自动补上。
