# UI / UX 待办

> **2026-12-19 按新架构复核**：以下 22 条已在 2026-11-15 落地，复核时仍成立的有：返回键/`goBack`
> （`lib/backButton.ts`、`lib/router.ts`）、骨架与加载态（`BannerSkeleton`/`ChipSkeleton`/`GridSkeleton`）、
> 板块页（已改走 `activeSource().promoteList`，不再调已删除的 `api`）、`keepItems`、`ConfirmDialog`、
> 离线首页文案。已失效的表述：「登录页返回」随应用层账号页一起删除；账号阅读记录只在本机，不再与云端合并。
> 仍未覆盖的只有真机：`App.addListener('backButton')` 与安卓 SAF 本地源都需要安装包验证。

来源：2026-11-15 的几轮 UI 评审。按「坏了 → 难看 → 不好用 → 锦上添花」排序。
每项都写了落点文件，未标注「需决策」的直接做。

## P0 功能缺口

### 1. 安卓返回键没有接管
- 现状：没装 `@capacitor/app`，`capacitor.plugins.json` 是 `[]`，`MainActivity` 空实现，`BridgeActivity` 不重写 `onBackPressed`。按物理/手势返回 = `finish()` = 直接退出 App。
- 做法：装 `@capacitor/app`；新增 `lib/backButton.ts` 注册 `App.addListener('backButton', ...)`，优先级：
  1. 有弹层 → 关弹层（阅读页 chapters/download sheet 需要注册拦截器）
  2. `reader` → `leave()`
  3. 详情/登录 → 回上一页
  4. 非 home 的 tab → 回 home
  5. home → 第一次 `minimizeApp()`，再按 `exitApp()`
- 落点：`packages/app/package.json`、`src/lib/backButton.ts`(新)、`src/main.tsx`、`pages/reader.tsx`、`android/` 重新 `cap sync`
- 注意：改依赖要重新出包；CI 的 `android.yml` 会自动 sync。

### 2. 冷启动时返回会离开应用
- 现状：详情页 3 处、登录页、ErrorBoundary、阅读页 0 页态都是裸 `history.back()`。从深链/刷新进入时历史栈没有上一条，点了就白屏或退出。只有阅读页正常态做了 `coldEntry` 判断。
- 做法：`lib/router.ts` 加 `goBack(fallback: Route)`：应用内导航深度 > 0 才 `history.back()`，否则 `navigate(fallback, true)`。深度在 `navigate()` 里 +1、`goBack` 里 -1，初始 0。
- 落点：`lib/router.ts`、`pages/detail.tsx`、`pages/login.tsx`、`components/ErrorBoundary.tsx`、`pages/reader.tsx`

### 3. 切 tab 把历史栈撑爆
- 现状：`navigate()` 用 `location.hash`，首页→搜索→书架→设置来回点会一路 push。接了返回键后也要连按 N 次才退得出去。
- 做法：`BottomNav` 的 tab 切换走 `replace`（`navigate(route, true)`）。
- 落点：`app.tsx`

## P1 加载态

### 4. 首页推荐骨架漏了 banner
- 现状：`PromoteFeed` 的 loading 分支画 3 组「标题条 + rail」，真实内容开头是全宽 banner。数据到达整页下跳 180–220px。
- 做法：新增 `BannerSkeleton`（全宽、左侧封面块、两条文字、一个 CTA 条），loading 时先渲染它，rail 只画 2 组（第三组首屏看不到）。
- 落点：`components/ui.tsx`、`pages/home.tsx`

### 5. GridSkeleton 列数写死 3
- 现状：桌面 `.grid` 是 `auto-fill minmax(172px)`，1240 宽下 6 列；骨架按 3 列画，加载完重排两次。
- 做法：不传内联 `--cols`，让骨架直接用 `.grid` 的自适应规则；数量按「一屏两行」计算（手机 6–9、桌面 12–18）。
- 落点：`components/ui.tsx`

### 6. 详情页骨架只有 hero 头部
- 现状：只画封面 + 3 条线，真实首屏还有按钮、标签、简介、章节，加载完高度从 ~150px 变 ~500px。
- 做法：补 actions 条（48px 高、100% 宽）、chip 行、3 行简介、6 行章节。
- 落点：`pages/detail.tsx`

### 7. 搜索热门标签加载时是纯空白（bug）
- 现状：`{!tags ? <GridSkeleton count={0} /> : null}`，`count=0` 渲染空 div。
- 做法：换成 8–10 个 chip 形状骨架（高 30、宽 48–72）。
- 落点：`pages/search.tsx`、`components/ui.tsx`（新增 `ChipSkeleton`）

### 8. 搜索提交后不重置滚动（bug）
- 现状：`submit()` 不碰 `.app__body.scrollTop`。先滚到下面的热门标签再搜索，会停在骨架屏中间。
- 做法：提交时 `scrollTop = 0`（同 `home.tsx` 的 `switchTab`）。
- 落点：`pages/search.tsx`

### 9. 搜索等待没有上下文
- 现状：骨架上方只剩排序切换，右边计数位空白；输入框按回车后只有失焦。
- 做法：计数位在 loading 时显示「正在搜索「关键词」」；输入框右侧加 14px 三点脉冲（loading 时）。
- 落点：`pages/search.tsx`、`styles.css`

### 10. 阅读页图片占位是纯黑块
- 现状：图片到达前 `.reader__page` 是空盒子，快速翻页整屏黑。
- 做法：仅对 `inView` 的页加极淡 shimmer 或「页码 + 细不确定进度条」。**动画必须只在视口内开**，否则 260 页一起跑会掉帧。
- 落点：`pages/reader.tsx`、`styles.css`

### 11. 骨架质感与加载文案
- 现状：`1.3s` 全宽横扫，明暗差只有 `#12141c` ↔ `#191c26`，近黑背景上像一条脏带；「加载中…」「没有更多了」是纯文字行。
- 做法：shimmer 改 opacity 呼吸（0.55 ↔ 1，1.6s）；骨架 → 内容加 140ms 淡入；文案换三点脉冲或 80px 细线。
- 落点：`styles.css`

## P2 布局与信息层级

### 12. 桌面详情页改两栏（收益最大）
- 现状：1240px 单列铺满，封面 156px、标题一行 60 字、简介横跨 1000px、按钮被 `max-width:420px` 限在左边、右侧 800px 空白。
- 做法：`min-width: 900px` 下改成左栏 340px（封面 200 + 标题 + 作者 + 统计 + 按钮）+ 右栏（简介限宽 72ch + 章节双列）。
- 落点：`pages/detail.tsx`（结构要包一层容器）、`styles.css`
- 注意：这是唯一需要动 JSX 结构的布局改动。

### 13. 详情页移动首屏瘦身
- 标题出现三次（顶栏截断 / hero 三行 / 章节）；统计和时间各占一行；标签折行后剩一个孤字；简介 clamp 后「展开全部」单独一行。
- 做法：顶栏标题滚动后才淡入；统计 + 时间合成一条 meta；标签单行横滚或超 2 行显示「+N」；简介改 `line-clamp: 4` + 渐隐，点整段展开；章节列表自动滚到「继续阅读」那行并高亮，加正序/倒序。
- 落点：`pages/detail.tsx`、`styles.css`

### 14. 列表规范统一
- 现状：`grid` / `rail` / `rows` / `list>chapter` / `sheet__list` 五种列表，行高 56/62/48/50 各不相同，右箭头位置也不齐。
- 做法：抽 token（行高 52、图标 20、右槽 24、横向 `--pad`），五处共用。
- 落点：`styles.css`

### 15. 阅读页回访体验
- 目录 sheet 不显示「已下载 / 读到第几页」；底部条没有上一章下一章；点页码弹原生 `prompt()`。
- 做法：目录行加小徽标；底部条加章切换箭头（首末章禁用）；页码改内联输入或小面板。
- 落点：`pages/reader.tsx`

## P3 体验与一致性

### 16. 换排序保留旧结果（要改共享 hook）
- 现状：`resetKey`（`keyword|order`）变化时先 `setItems([])`，换排序 = 内容清空 → 骨架 → 新结果，三段跳。
- 做法：给 `usePagedList` 加 `keepItemsOnReset`；排序变化时保留旧列表 + 顶部 2px 进度条，新数据到达再替换。关键词变化仍清空（否则显示上一个词的结果）。
- 落点：`lib/usePagedList.ts`、`pages/search.tsx`
- 注意：hook 被首页「最新」、书架收藏共用，改完要回归这两处。

### 17. 首页「更多」跳转没带上下文
- 现状：`navigate({name:'search'})` 不带参数，落进去可能是空搜索页，也可能是上次的关键词（`lastQuery` 会保留）。
- 做法：要么按板块 tag 带查询跳转，要么先隐藏这个按钮。

### 18. 卡片没有已读标记
- 本地 `recent` 已有进度，首页/最新/收藏的卡片却一模一样。加「读到 60%」角标或封面暗角。

### 19. 书架历史重复
- 「最近阅读」按章节 id、「账号阅读记录」按专辑 id，同一本会出现两次。合并成一条列表，云端只补本机没有的部分。

### 20. 清除阅读记录没有二次确认
- 点一下清空本机进度，属于误操作风险。加确认弹层或改成「长按 + toast 撤销」。

### 21. 可点击性一致
- 详情页标签 `pointer-events: none`（看着能点却没反应）；`chip` 30px、`iconbtn` 40px，移动端热区偏小。
- 做法：标签能点进搜索，或改成明显不可点的展示样式；热区补到 44px。

### 22. 全局细节
- 离线时首页仍显示「内容加载失败 + 重试」，应改「当前离线，去书架看已下载」。
- 页码/统计数字加 `font-variant-numeric: tabular-nums`。
- 浅色主题下 `--line` 只有 7.5% 不透明度，需实际切一次确认卡片边界。

## 暂不做

- 换配色 / 改设计 token：现在暖橙 + 近黑中性色是自洽的，动它高风险低回报。
- 全局加动效、重做底部导航。
- 桌面双页对开、阅读亮度调节：等上面做完再说。

## 已完成

- **首页 banner 改成「继续阅读」位**（2026-11-15）：原来拿 `sections[0].content[0]` 当主推，属于凭空造层级，还会把第一板块少显示一本。现在只显示本机未读完的那一章（`readRecent()[0]`，`page > 0 && page < total - 1`），带「上次读到 / 第 N 页 / 进度条」；没有记录或已读完时不显示。同时去掉了 `skipId`，第一板块恢复 12 本。骨架分支也会先渲染这个 banner，从阅读页返回不再闪。
  - 落点：`pages/home.tsx`、`styles.css`（`.featured__kicker`、`.featured__progress`）
  - 验证：`.build/home-resume.mjs`（半读 / 已读完 / 无记录三种状态 + 手机与桌面截图）
  - 注意：`recent.at` 是毫秒，`timeAgo` 要秒，传参时已 `/1000`。

## 建议顺序

1. P0 全部（返回逻辑，三处一起改，不然中途状态更容易「按了没反应」）
2. P1 的 4/5/6/7/8（都是骨架与 bug，一次改完 `ui.tsx` + 两处 loading 分支）
3. P1 的 10/11（阅读页占位与手感）
4. P2 的 12（桌面两栏，单独一轮）
5. P2 的 13/14/15
6. P3，其中 16 要和 17 一起回归测试

## 已完成（2026-11-15，第二批）

22 条全部落地。下面按编号写落点与偏离说明。

**P0 返回逻辑**

1. 装了 `@capacitor/app@8.1.2`，新增 `lib/backButton.ts`：处理器栈 + 优先级链（弹层 → 阅读页 → 当前页 → 首页「再按一次退出」，第一次 `minimizeApp` 并 toast）。`main.tsx` 在首次渲染前安装，web 端自动 no-op。
2. `lib/router.ts` 改用 `history.state.yecomicDepth` 记录深度，新增 `goBack(fallback)`：深度 > 0 才 `history.back()`，否则 `replace` 到兜底页。详情页 3 处、登录页、ErrorBoundary、阅读页错误态全部替换；阅读页删除 `coldEntry` 判断。
3. `BottomNav` 的 tab 切换改 `navigate(route, true)`；`navigate()` 对「已在当前路由」直接返回，连点不再堆历史。
   - 验证：`.build/back-check.mjs` —— 首页 0 → 详情 1 → 返回 0；切 tab 恒为 0；冷启动深链返回落到首页；阅读页 Esc 回详情。

**P1 加载态**

4. `BannerSkeleton`，首页 loading 改为「续读 banner 或 banner 骨架 + 2 组 rail」。
5. `GridSkeleton` 去掉 `--cols`（跟随 `.grid` 自适应），默认 12；卡片骨架补两行文字；横滑骨架 `flex: none`（原来会被压成 78px，和真实 108px 对不上）。
6. 详情页骨架按两栏重画：封面 + 4 行 hero + 按钮条 + 4 个 chip + 4 行简介 + 6 行 52px 章节。
7. 新增 `ChipSkeleton`；热门标签失败时给「点此重试」，不再是空白。
8. `submit()` 归零 `.app__body.scrollTop`。
9. 计数位在加载时显示「正在搜索「关键词」」+ 三点脉冲；窄屏（≤470px）计数改到第二行（原来整条 `display: none`，等于手机上完全看不到等待）；翻页文案换三点 / 80px 细线。
10. 阅读页未就绪的页加 `.reader__page-wait`：暗底 + 极淡页码，只有 `inView` 的页挂 `--live` 呼吸动画。
11. 骨架改 opacity 呼吸（1.6s，1 ↔ 0.58）；`load-fade` 140ms 从骨架过渡到内容。

**P2 布局与信息层级**

12. 详情页 `min-width: 900px` 下两栏：左 320px（封面 ≤208、标题、作者、统计、按钮、标签，`position: sticky`），右 1fr（简介 72ch、章节双列）。`.actions .btn` 的 420px 限宽在侧栏里取消。
13. 顶栏标题按 `scrollTop > 120` 淡入（不用 IntersectionObserver：桌面侧栏是 sticky，标题永远在视口里）；更新时间并入作者行；标签改单行横滚；简介改为测量真实行高决定是否显示「展开全部」；章节列表加「正序 / 倒序」与「定位」按钮（定位 = 展开全部 + 滚动到当前章 + 高亮）。
14. 新增 `--row-h: 52px`，`.row` / `.chapter` 共用；chapter 内边距统一 11/14。
15. 目录 sheet 每行显示「已下载 ✓」与「读到 NP」；底部条在页码两侧加章节切换箭头（首末禁用而非隐藏）。

**P3 体验与一致性**

16. `usePagedList` 新增 `keepItems(prev, next)` 与 `refreshing`；搜索只在关键词变化时清空，排序变化保留旧网格 + 顶部 2px 进度条 + 旧网格降透明度。
17. 「更多」改成真正的板块页：新增 `#/section/:id/:title` 与 `pages/section.tsx`，用 `api.promoteList` 分页。原来它跳的是不带关键词的搜索页。
18. `RecentEntry` 增加 `albumId`（取 `ReadPayload.series_id`），卡片左上角显示「读到 N%」。
19. 书架用 `albumId` 去重，账号记录只补本机没有的专辑；顺带修了「读到第 N 页」少 1 的偏差。
20. 新增 `ConfirmDialog`（复用 sheet 遮罩），清除阅读记录必须先确认。
21. 详情标签可点，跳 `#/search/<tag>`；chip 视觉 34px、热区 44px；`iconbtn` 38 → 40。
22. 离线时首页显示「当前离线 / 去书架」而不是「重试」；计数与页码统一 `tabular-nums`；浅色 `--line` 0.075 → 0.09、`--line-strong` 0.13 → 0.15。

**与清单有出入的地方**

- 章节「自动滚到当前章」改成手动「定位」按钮：自动滚动会和滚动位置记忆、返回详情页的那次恢复打架。
- 阅读页页码输入本来就是 sheet（`prompt()` 早前已移除），本轮只补了章节箭头。
- 桌面双页对开、阅读亮度仍按原计划不做。

**本轮验证脚本**（`.build/`，均无头运行，未开前台窗口）

- `ui-audit.mjs`：首页 / 详情 / 搜索 / 设置确认框 / 阅读页 / 阅读页目录，手机 390 与桌面 1280 各一遍，附带浅色抽查与布局数值。
- `skeleton-shot.mjs`：用 CDP `Fetch` 挂起所有非本地请求，把骨架屏定在屏幕上截图。
- `back-check.mjs`：路由深度与返回链路。
- `section-check.mjs`：板块页 27 条、标签跳搜索 1462 条。
- `light-shot.mjs`、`probe-title.mjs`：浅色主题与顶栏标题淡入。
- `npm test` 4/4；`tsc --noEmit` 干净；`npx cap sync android` 已识别 `@capacitor/app`。

**未覆盖**

- 真机 / 模拟器未跑：返回键链路只在浏览器里验证了路由部分，`App.addListener('backButton')` 需要安装包确认。
