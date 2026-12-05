import { useEffect, useState } from 'react';
import { CLIENT_VERSION } from '@yohaku/site';
import { api, useApp } from '../lib/store';
import { readAppVersion, readStorageEstimate } from '../lib/appVersion';
import { ConfirmDialog, Icon, Stepper } from '../components/ui';
import { SourceSection } from '../components/SourceSection';
import { clearRecent } from '../lib/recent';
import {
  CACHE_LIMIT_OPTIONS,
  PARALLEL_MAX,
  PARALLEL_MIN,
  READ_AHEAD_MAX,
  READ_AHEAD_MIN,
  setPref,
  usePrefs,
} from '../lib/prefs';
import { displayName, goToLogin, signOut, useAccount } from '../lib/account';
import { navigate } from '../lib/router';
import {
  applyCacheLimit,
  applyParallelLimit,
  clearOffline,
  formatBytes,
  offlineSummary,
  subscribeChapters,
} from '../lib/offline';

function latencyClass(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return 'dot dot--bad';
  if (ms < 600) return 'dot dot--ok';
  if (ms < 1200) return 'dot dot--mid';
  return 'dot dot--bad';
}

/** Same thresholds as the dot, used for the numeric pill. */
function latencyTone(ms: number | null | undefined): 'ok' | 'mid' | 'bad' {
  if (ms === null || ms === undefined) return 'bad';
  if (ms < 600) return 'ok';
  if (ms < 1200) return 'mid';
  return 'bad';
}

export function SettingsPage() {
  const { theme, toggleTheme, toast } = useApp();
  const prefs = usePrefs();
  const user = useAccount();
  const [latency, setLatency] = useState<Record<string, number | null>>({});
  const [probing, setProbing] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [currentUrl, setCurrentUrl] = useState(api.client.currentApiUrl ?? '');
  const [offline, setOffline] = useState<{
    chapters: number;
    bytes: number;
    cacheChapters: number;
    cacheBytes: number;
  } | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [confirmOffline, setConfirmOffline] = useState(false);
  const [version, setVersion] = useState<string | null>(null);
  const [storage, setStorage] = useState<{ usage: number; quota: number } | null>(null);

  useEffect(() => {
    void readAppVersion().then(setVersion);
  }, []);

  /* Re-measured whenever the download shelf changes: `estimate()` is the only
     way to see what the WebView is actually holding, and the chapter byte count
     next to it misses the caches an offline read also keeps. */
  useEffect(() => {
    void readStorageEstimate().then(setStorage);
  }, [offline]);

  /* Re-read when a download lands or is deleted, so this line never claims the
     old size. Subscribing beats polling, and the summary is two numbers. */
  useEffect(() => {
    const load = () => {
      void offlineSummary().then(setOffline);
    };
    load();
    return subscribeChapters(load);
  }, []);

  const [lines, setLines] = useState(() => api.client.lines.snapshot());

  const probe = async (targets: typeof lines) => {
    if (targets.length === 0) return;
    setProbing(true);
    const results = await Promise.all(
      targets.map(async (line) => [line.host, await api.client.probeHost(line.host)] as const),
    );
    setLatency(Object.fromEntries(results));
    setProbing(false);
  };

  /* Opening settings before the first bootstrap has landed used to leave a
     permanent "尚未获取线路": the list was read once while rendering and never
     re-read, so the page kept claiming there were no lines while the rest of the
     app was happily fetching. Ask for them here, then measure. */
  const loadLines = async () => {
    setProbing(true);
    try {
      await api.client.bootstrap(true);
      const next = api.client.lines.snapshot();
      setLines(next);
      setCurrentUrl(api.client.currentApiUrl ?? '');
      await probe(next);
    } catch {
      /* stay on the empty state; the retry button is right there */
    } finally {
      setProbing(false);
    }
  };

  // Measure once on entry so the list is informative without a tap.
  useEffect(() => {
    if (lines.length > 0) void probe(lines);
    else void loadLines();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const switchLine = (host: string) => {
    api.client.useLine(host);
    setCurrentUrl(api.client.currentApiUrl ?? '');
    toast(`已切换到 ${lines.find((l) => l.host === host)?.label ?? host}`);
  };

  return (
    <>
      <div className="topbar">
        <div className="topbar__title">设置</div>
        <button className="iconbtn" onClick={toggleTheme} aria-label="切换主题">
          <Icon name={theme === 'dark' ? 'sun' : 'moon'} size={20} />
        </button>
      </div>

      <div className="section">
        <div className="section__head">
          <div className="section__title">账号</div>
        </div>
        <div className="rows">
          {user ? (
            <>
              <div className="row row--static">
                <span className="accountbar__avatar accountbar__avatar--on">
                  {displayName(user).slice(0, 1).toUpperCase()}
                </span>
                <span className="row__label">
                  {displayName(user)}
                  <div className="row__sub">{user.uid ? `UID ${user.uid}` : '已登录'}</div>
                </span>
              </div>
              <button className="row" onClick={goToLogin}>
                <Icon name="refresh" size={19} />
                <span className="row__label">
                  切换账号
                  <div className="row__sub">用另一个账号登录，当前账号不会被登出服务器</div>
                </span>
                <Icon name="right" size={16} strokeWidth={2.2} />
              </button>
              <button
                className="row"
                disabled={loggingOut}
                onClick={async () => {
                  setLoggingOut(true);
                  await signOut();
                  setLoggingOut(false);
                  toast('已退出登录');
                }}
              >
                <Icon name="close" size={19} />
                <span className="row__label">
                  退出登录
                  <div className="row__sub">收藏与账号信息会从本机移除</div>
                </span>
              </button>
            </>
          ) : (
            <button className="row" onClick={goToLogin}>
              <Icon name="heart" size={19} />
              <span className="row__label">
                登录账号
                <div className="row__sub">登录后收藏、阅读记录可跨设备同步</div>
              </span>
              <Icon name="right" size={16} strokeWidth={2.2} />
            </button>
          )}
        </div>
      </div>

      <SourceSection />

      <div className="section">
        <div className="section__head">
          <div className="section__title">网络线路</div>
          <button
            className="section__more"
            onClick={() => (lines.length > 0 ? void probe(lines) : void loadLines())}
            disabled={probing}
          >
            {probing ? '测速中…' : lines.length > 0 ? '重新测速' : '重新获取'}
          </button>
        </div>

        <div className="rows">
          {lines.length === 0 ? (
            <div className="row row--static">
              <span className="dot dot--bad" />
              <span className="row__label muted">尚未获取线路</span>
              <button className="row__action" onClick={loadLines} disabled={probing}>
                {probing ? '获取中…' : '获取'}
              </button>
            </div>
          ) : null}

          {lines.map((line) => {
            const active = currentUrl.includes(line.host);
            const ms = latency[line.host];
            return (
              <button className="row" key={line.host} onClick={() => switchLine(line.host)}>
                <span className={latencyClass(ms)} />
                <span className="row__label">
                  {line.label}
                  <div className="row__sub">{line.host}</div>
                </span>
                <span className={`latency latency--${latencyTone(ms)}`}>
                  {probing ? '…' : ms === null || ms === undefined ? '超时' : `${Math.round(ms)} ms`}
                </span>
                {/* Reserve the tick's column on every row so the latency pills
                    share one right edge. */}
                {active ? <Icon name="check" size={18} /> : <span className="row__slot" />}
              </button>
            );
          })}
        </div>
        <div className="small muted px mt-2">
          线路延迟越低越好。请求失败时会自动换线重试，无需手动干预。
        </div>
      </div>

      <div className="section">
        <div className="section__head">
          <div className="section__title">搜索</div>
        </div>
        <div className="rows">
          <button
            className="row"
            onClick={() => {
              setPref('searchById', !prefs.searchById);
              toast(prefs.searchById ? '已关闭编号直达' : '已开启编号直达');
            }}
            aria-pressed={prefs.searchById}
          >
            <Icon name="bolt" size={19} />
            <span className="row__label">
              编号直达
              <div className="row__sub">输入数字或 #数字 时，把该编号的漫画单独置顶并加边框</div>
            </span>
            <span className={`switch${prefs.searchById ? ' switch--on' : ''}`} aria-hidden="true">
              <i />
            </span>
          </button>
        </div>
      </div>

      <div className="section">
        <div className="section__head">
          <div className="section__title">阅读</div>
        </div>
        <div className="rows">
          <div className="row row--static row--stack">
            <span className="row__head">
              <Icon name="library" size={19} />
              <span className="row__label">
                预读页数
                <div className="row__sub">
                  往前多备几页，翻页时不用等；调小省流量，调大更顺
                </div>
              </span>
            </span>
            <Stepper
              value={prefs.readAhead}
              min={READ_AHEAD_MIN}
              max={READ_AHEAD_MAX}
              suffix="页"
              label="预读页数"
              onChange={(pages) => setPref('readAhead', pages)}
            />
          </div>
          <button
            className="row"
            aria-pressed={prefs.autoNext}
            onClick={() => {
              setPref('autoNext', !prefs.autoNext);
              toast(prefs.autoNext ? '已关闭自动下一章' : '已开启自动下一章');
            }}
          >
            <Icon name="clock" size={19} />
            <span className="row__label">
              读完自动进入下一章
              <div className="row__sub">翻到最后一页后停 3 秒自动翻章，随时可以取消</div>
            </span>
            <span className={`switch${prefs.autoNext ? ' switch--on' : ''}`} aria-hidden="true">
              <i />
            </span>
          </button>
        </div>
        <div className="small muted px mt-2">
          阅读时向前预读 {prefs.readAhead} 页、向后保留 1 页（每页约 200 KB，预读只影响流量，
          不常驻内存）。预读范围内的页会顺手存到本机，下次打开同一章不必重下——占用的空间受
          「缓存空间上限」约束，回到前面翻过的页不会再走网络。
          阅读页支持双指缩放，双击画面在 1× 与 2× 之间切换。
        </div>
      </div>

      <div className="section">
        <div className="section__head">
          <div className="section__title">外观</div>
        </div>
        <div className="rows">
          <button className="row" onClick={toggleTheme}>
            <Icon name={theme === 'dark' ? 'moon' : 'sun'} size={19} />
            <span className="row__label">深色模式</span>
            <span className="row__value">{theme === 'dark' ? '已开启' : '已关闭'}</span>
          </button>
        </div>
      </div>

      <div className="section">
        <div className="section__head">
          <div className="section__title">存储</div>
        </div>
        <div className="rows">
          <div className="row row--static">
            <Icon name="library" size={19} />
            <span className="row__label">
              本机存储
              <div className="row__sub">
                {storage === null
                  ? '统计中…'
                  : `已用 ${formatBytes(storage.usage)} · 上限 ${formatBytes(storage.quota)}`}
              </div>
            </span>
            {storage && storage.quota > 0 ? (
              /* Quotas run to gigabytes, so a shelf with a handful of chapters
                 rounds to a useless "0.0%"; say "under a tenth" instead. */
              <span className="row__value">
                {storage.usage / storage.quota >= 0.001
                  ? `${((storage.usage / storage.quota) * 100).toFixed(1)}%`
                  : '<0.1%'}
              </span>
            ) : null}
          </div>
          <button className="row" onClick={() => navigate({ name: 'library', tab: 'download' })}>
            <Icon name="download" size={19} />
            <span className="row__label">
              离线下载
              <div className="row__sub">
                {offline === null
                  ? '统计中…'
                  : offline.chapters === 0 && offline.cacheChapters === 0
                    ? '还没有下载内容，阅读页右上角可下载'
                    : [
                        offline.chapters > 0 ? `${offline.chapters} 章 · ${formatBytes(offline.bytes)}` : '',
                        offline.cacheChapters > 0
                          ? `阅读缓存 ${formatBytes(offline.cacheBytes)}`
                          : '',
                      ]
                        .filter(Boolean)
                        .join(' · ') || '还没有下载内容，阅读页右上角可下载'}
              </div>
            </span>
            <Icon name="right" size={16} strokeWidth={2.2} />
          </button>
          {/* Directly under the download row, because it only means anything to
              someone who is downloading. Sits in the storage block rather than
              the reading block: it trades total throughput for queue latency,
              not reading behaviour. */}
          <div className="row row--static row--stack">
            <span className="row__head">
              <Icon name="list" size={19} />
              <span className="row__label">
                同时下载
                <div className="row__sub">
                  同时进行的章节数。总连接数不变，多开会更快清空队列，单章会慢一些
                </div>
              </span>
            </span>
            <Stepper
              value={prefs.downloadParallel}
              min={PARALLEL_MIN}
              max={PARALLEL_MAX}
              suffix="章"
              label="同时下载章节数"
              onChange={(chapters) => {
                setPref('downloadParallel', chapters);
                /* The queue only re-reads this when a job settles, which on a
                   300-page chapter is minutes away — and lowering the limit
                   has to actually stop something, or the row looks inert. */
                applyParallelLimit();
              }}
            />
          </div>
          {/* The cache had no ceiling at all: the reader copied chapters on
              its own and the only limit was a chapter count, which stopped
              meaning anything once a cached chapter became four pages. This is
              the number the shelf's "阅读缓存" line reports against. */}
          <div className="row row--static row--stack">
            <span className="row__head">
              <Icon name="download" size={19} />
              <span className="row__label">
                缓存空间上限
                <div className="row__sub">
                  阅读时顺手存下的页面最多占这么多，超出后自动清理最久没读的，下载的章节不受影响
                </div>
              </span>
            </span>
            <div className="chips" style={{ padding: 0 }}>
              {CACHE_LIMIT_OPTIONS.map((mb) => (
                <button
                  key={mb}
                  className={`chip${prefs.cacheLimitMB === mb ? ' chip--on' : ''}`}
                  aria-pressed={prefs.cacheLimitMB === mb}
                  onClick={() => {
                    setPref('cacheLimitMB', mb);
                    void applyCacheLimit();
                    toast(`缓存上限已设为 ${mb >= 1024 ? `${mb / 1024} GB` : `${mb} MB`}`);
                  }}
                >
                  {mb >= 1024 ? `${mb / 1024} GB` : `${mb} MB`}
                </button>
              ))}
            </div>
          </div>
          {/* Deleting chapters one row at a time is the shelf's job; emptying
              the whole store had no control at all, even though the storage
              layer has always supported it. Hidden when there is nothing to
              clear — a row that says "0 章" and does nothing is worse than no
              row. */}
          {offline && offline.chapters + offline.cacheChapters > 0 ? (
            <button className="row" onClick={() => setConfirmOffline(true)}>
              <Icon name="trash" size={19} />
              <span className="row__label">
                清空离线内容
                <div className="row__sub">
                  删除本机保存的 {offline.chapters + offline.cacheChapters} 章（
                  {formatBytes(offline.bytes + offline.cacheBytes)}）
                </div>
              </span>
            </button>
          ) : null}
          <button className="row" onClick={() => setConfirmClear(true)}>
            <Icon name="close" size={19} />
            <span className="row__label">
              清除阅读记录
              <div className="row__sub">仅删除本机的阅读进度与历史</div>
            </span>
          </button>
          <button
            className="row"
            onClick={async () => {
              await api.client.bootstrap(true);
              setCurrentUrl(api.client.currentApiUrl ?? '');
              toast('线路列表已刷新');
            }}
          >
            <Icon name="refresh" size={19} />
            <span className="row__label">
              刷新线路
              <div className="row__sub">重新从服务器获取可用线路</div>
            </span>
          </button>
        </div>
      </div>

      <div className="center small muted" style={{ padding: '16px 16px 24px' }}>
        Yohaku{version ? ` ${version}` : ''} · 协议 {CLIENT_VERSION}
      </div>

      {confirmClear ? (
        <ConfirmDialog
          title="清除阅读记录？"
          detail="会删除本机保存的阅读进度与历史，已下载的章节不受影响。这个操作无法撤销。"
          confirmLabel="清除"
          danger
          onCancel={() => setConfirmClear(false)}
          onConfirm={() => {
            clearRecent();
            setConfirmClear(false);
            toast('已清除本地阅读记录');
          }}
        />
      ) : null}

      {confirmOffline ? (
        <ConfirmDialog
          title="清空离线内容？"
          detail={`本机保存的 ${offline?.chapters ?? 0} 章会全部删除，正在进行的下载也会停止。阅读记录和收藏不受影响，需要时可以重新下载。`}
          confirmLabel="全部删除"
          danger
          onCancel={() => setConfirmOffline(false)}
          onConfirm={async () => {
            await clearOffline();
            setConfirmOffline(false);
            toast('已清空离线内容');
          }}
        />
      ) : null}
    </>
  );
}
