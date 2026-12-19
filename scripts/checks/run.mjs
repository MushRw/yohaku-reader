/**
 * 一条命令跑完所有端到端体检。
 *
 * 每个脚本都是「起一个无头 Edge、开几个页面、断言 DOM」的独立进程：它们自带
 * 端口，互不干扰，但也不能并行 —— 同一台机器上同时开五个浏览器只会让超时判
 * 定变得不可信。所以这里串行跑，谁失败就记下来，最后一起报。
 *
 *   npm run check               全部（需要先 npm run build）
 *   node scripts/checks/run.mjs --files=follows,download
 *   node scripts/checks/run.mjs --skip=windows
 *
 * 过滤参数直接调 node，不要写成 `npm run check -- --files=…`：Windows PowerShell
 * 5.1 会把 `--` 吃掉，npm 随后把 `--files` 当成自己的配置，脚本收到的参数是空的，
 * 「只跑一项」就悄悄变成「跑全部」。`--only=` 还额外撞上 npm 自己的配置项。
 *
 * 脚本里用到的 `EDGE_NO_PROXY=1` 由这里统一注入：本机走 MITM 代理时，无头 Edge
 * 只认系统设置，直连的本地服务会被代理挡掉。
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const REPO = join(import.meta.dirname, '../..');
const DIST = join(REPO, 'packages/app/dist');
const EDGE_FILES = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
];

const ALL = [
  ['offline store + a removed source', 'offline-source-check.mjs'],
  ['opds source, end to end', 'sources-check.mjs'],
  ['active source and caps', 'active-source-check.mjs'],
  ['script source (.ysrc)', 'script-source-check.mjs'],
  ['follows shelf', 'follows-check.mjs'],
  ['download list grouping', 'download-groups.mjs'],
  ['download, end to end', 'download-flow-check.mjs'],
  ['settings gutter and cover placeholder', 'layout-check.mjs'],
  ['sideways rows with a mouse', 'side-scroll-check.mjs'],
  ['windows desktop layout', 'windows-desktop-check.mjs', { windowsOnly: true }],
];

const args = process.argv.slice(2);
const arg = (name) => args.find((a) => a.startsWith(`--${name}=`))?.split('=')[1];
const only = (arg('files') ?? arg('only'))?.split(',').filter(Boolean);
const skip = arg('skip')?.split(',').filter(Boolean) ?? [];

if (!existsSync(DIST)) {
  console.error(`没有找到 ${DIST}\n先跑 npm run build。`);
  process.exit(1);
}
if (process.platform !== 'win32' && !process.env.EDGE) {
  console.error('这些脚本靠 Windows 上的 Edge 驱动；其他平台请设 EDGE=<chromium 路径>。');
  process.exit(1);
}

const chosen = ALL.filter(([, file]) => {
  if (only && !only.some((o) => file.includes(o))) return false;
  if (skip.some((s) => file.includes(s))) return false;
  return true;
});

/* 选空不算成功：否则 `--files=拼错` 会打印 0/0 全过，看起来像一次体检。 */
if (chosen.length === 0) {
  console.error(`没有匹配的检查：files=${only?.join(',') ?? '(全部)'} skip=${skip.join(',') || '(无)'}`);
  process.exit(1);
}

const results = [];
for (const [label, file, opts] of chosen) {
  if (opts?.windowsOnly && process.platform !== 'win32') {
    console.log(`\n=== ${label} — 跳过（非 Windows）`);
    continue;
  }
  console.log(`\n=== ${label}  (${file})`);
  const started = Date.now();
  const code = await new Promise((resolve) => {
    const child = spawn(process.execPath, [join(import.meta.dirname, file)], {
      cwd: REPO,
      stdio: 'inherit',
      env: { ...process.env, EDGE_NO_PROXY: process.env.EDGE_NO_PROXY ?? '1' },
    });
    child.on('exit', (c) => resolve(c ?? 1));
    child.on('error', () => resolve(1));
  });
  results.push({ label, ok: code === 0, seconds: Math.round((Date.now() - started) / 1000) });
}

const bad = results.filter((r) => !r.ok);
console.log('\n———————————— 汇总 ————————————');
for (const r of results) console.log(`${r.ok ? '✓' : '✗'} ${r.label}  ${r.seconds}s`);
console.log(bad.length ? `\n${bad.length} 项失败` : `\n${results.length}/${results.length} 全过`);
process.exit(bad.length ? 1 : 0);
