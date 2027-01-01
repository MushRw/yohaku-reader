import { useEffect, useState } from 'react';
import { useApp } from '../lib/store';
import { readAppVersion, readStorageEstimate } from '../lib/appVersion';
import { ConfirmDialog, Icon, Stepper } from '../components/ui';
import { SourceSection } from '../components/SourceSection';
import { CloudSection } from '../components/CloudSection';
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
import { navigate } from '../lib/router';
import {
  applyCacheLimit,
  applyParallelLimit,
  clearOffline,
  formatBytes,
  offlineSummary,
  subscribeChapters,
} from '../lib/offline';

export function SettingsPage() {
  const { theme, toggleTheme, toast } = useApp();
  const prefs = usePrefs();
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

  return (
    <>
      <div className="topbar">
        <div className="topbar__title">设置</div>
        <button className="iconbtn" onClick={toggleTheme} aria-label="切换主题">
          <Icon name={theme === 'dark' ? 'sun' : 'moon'} size={20} />
        </button>
      </div>

      <SourceSection />

      <CloudSection />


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
        </div>
      </div>

      <div className="center small muted" style={{ padding: '16px 16px 24px' }}>
        YeComic{version ? ` ${version}` : ''}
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
