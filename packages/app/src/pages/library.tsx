import { useEffect, useMemo, useState } from 'react';
import type { ComicSummary } from '@yecomic/source';
import type { FavoriteFolder } from '@yecomic/source';
import { useApp } from '../lib/store';
import { sourceInstalled } from '../lib/source';
import { usePagedList } from '../lib/usePagedList';
import { useSentinel } from '../lib/useSentinel';
import {
  ActionSheet,
  ComicCard,
  ConfirmDialog,
  GridSkeleton,
  Icon,
  LazyImage,
  ListFoot,
  Segmented,
  StateView,
} from '../components/ui';
import { cleanAuthor } from '../lib/format';
import { readRecent, removeRecent, type RecentEntry } from '../lib/recent';
import {
  syncFollows,
  unfollow,
  useFollows,
  type FollowEntry,
} from '../lib/follows';
import { useAlbumCover } from '../lib/cover';
import { registerBackHandler } from '../lib/backButton';
import { navigate, srcParam, type LibraryTab } from '../lib/router';
import { usePrefs } from '../lib/prefs';
import { displayName, goToLogin, hasAccount, useAccount } from '../lib/account';
import { activeSource, useActiveSource } from '../lib/active';
import {
  cancelDownload,
  clearAutoChapters,
  downloadChapter,
  formatBytes,
  pauseAll,
  promoteChapter,
  removeChapter,
  removeChapters,
  useDownloadTasks,
  useOfflineChapters,
  useOfflinePageUrl,
  type DownloadTask,
  type OfflineChapter,
} from '../lib/offline';

type Tab = LibraryTab;

const ALL_TABS = [
  { value: 'recent', label: '最近阅读' },
  { value: 'follow', label: '追更' },
  { value: 'favorite', label: '收藏' },
  { value: 'download', label: '下载' },
] as const;

export function LibraryPage({ tab: requested }: { tab?: Tab }) {
  const [tab, setTab] = useState<Tab>(requested ?? 'recent');
  /* 收藏 is a source's feature, not the shelf's: a folder on this machine has
     nobody to keep a list for, so the tab is not offered at all. */
  const source = useActiveSource();
  const tabs = useMemo(
    () => (hasAccount(source) ? ALL_TABS : ALL_TABS.filter((t) => t.value !== 'favorite')),
    [source.id],
  );
  /* Switching to a source without accounts must not strand the page on a tab
     that no longer exists. */
  useEffect(() => {
    if (tab === 'favorite' && !hasAccount(source)) setTab('recent');
  }, [source.id, tab]);

  /* Deep links from settings (`#/library/download`) arrive as a new prop while
     this component stays mounted. */
  useEffect(() => {
    if (requested) setTab(requested);
  }, [requested]);

  return (
    <>
      <div className="topbar">
        <div className="topbar__title">书架</div>
        <button className="iconbtn" onClick={() => navigate({ name: 'settings' })} aria-label="设置">
          <Icon name="settings" size={20} />
        </button>
      </div>

      <AccountBar />

      <Segmented items={tabs} value={tab} onChange={setTab} />

      {tab === 'download' ? (
        <Downloads />
      ) : tab === 'recent' ? (
        <RecentShelf />
      ) : tab === 'follow' ? (
        <FollowShelf />
      ) : (
        <FavoritesTab />
      )}
    </>
  );
}

function AccountBar() {
  const user = useAccount();
  const source = useActiveSource();
  if (!hasAccount(source)) return null;
  return (
    <button
      className="accountbar"
      onClick={() => goToLogin(source)}
    >
      <span className={`accountbar__avatar${user ? ' accountbar__avatar--on' : ''}`}>
        {user ? displayName(user).slice(0, 1).toUpperCase() : <Icon name="heart" size={17} />}
      </span>
      <span className="accountbar__label">
        <span className="accountbar__name">{user ? displayName(user) : '未登录'}</span>
        <span className="accountbar__sub">
          {user ? '收藏已与账号同步' : '点此登录，收藏可跨设备同步'}
        </span>
      </span>
      <Icon name="right" size={16} strokeWidth={2.2} />
    </button>
  );
}

/* ------------------------------------------------------------------ */
/* Local filtering                                                     */
/* ------------------------------------------------------------------ */

/** Below this many rows a filter box is noise rather than a shortcut. */
const FILTER_MIN = 6;

/**
 * Case-insensitive substring match over the fields a shelf row actually shows.
 *
 * Local only — the shelf is a few dozen rows on this device and the favourites
 * list arrives a page at a time, so nothing here goes near the network.
 */
function matches(needle: string, ...values: Array<string | number | null | undefined>): boolean {
  if (!needle) return true;
  return values.some((value) => value != null && String(value).toLowerCase().includes(needle));
}

function FilterField({
  value,
  onChange,
  placeholder,
}: {
  value: string;
  onChange: (next: string) => void;
  placeholder: string;
}) {
  return (
    <div className="search">
      <Icon name="search" size={17} />
      <input
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        aria-label={placeholder}
        enterKeyHint="search"
        autoCapitalize="off"
        autoCorrect="off"
      />
      {value ? (
        <button
          type="button"
          className="iconbtn"
          style={{ width: 28, height: 28 }}
          onClick={() => onChange('')}
          aria-label="清空筛选"
        >
          <Icon name="close" size={15} />
        </button>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Recent                                                              */
/* ------------------------------------------------------------------ */

function RecentShelf() {
  const [recent, setRecent] = useState<RecentEntry[]>(readRecent);
  /** The account's own reading history, as the server knows it. */
  const [cloud, setCloud] = useState<ComicSummary[]>([]);
  const [filter, setFilter] = useState('');
  /** The entry whose ⋯ menu is open, if any. */
  const [menu, setMenu] = useState<RecentEntry | null>(null);
  const { toast } = useApp();
  const source = activeSource();
  const user = useAccount();

  /*
   * The row opens the reader, so the second action needs a menu — a chevron
   * and a delete glyph at the same edge read as one target. Back has to close
   * the sheet first, same as the reader: without this the gesture would pop
   * the whole shelf tab out from under it.
   */
  useEffect(() => {
    if (!menu) return;

    const close = () => {
      setMenu(null);
      return true;
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      close();
    };

    window.addEventListener('keydown', onKeyDown);
    const unregister = registerBackHandler(close);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      unregister();
    };
  }, [menu]);

  /*
   * The server's reading history, when the source keeps one and someone is
   * signed in. Local history knows which chapter was read on this device; the
   * server lists albums. Every recent entry records its album id, so the cloud
   * block only adds what this device has never opened — the same comic used to
   * appear twice, once per block. A failed request stays silent: the local
   * list is still a complete answer for this device.
   */
  const signedIn = user !== null;
  useEffect(() => {
    setCloud([]);
    if (!source.caps.history || !source.history || !signedIn) return;
    let dead = false;
    source
      .history({ index: 1 })
      .then((page) => {
        if (!dead) setCloud(page.items);
      })
      .catch(() => {
        if (!dead) setCloud([]);
      });
    return () => {
      dead = true;
    };
  }, [source, signedIn]);

  const localAlbums = useMemo(
    () => new Set(recent.map((entry) => String(entry.albumId ?? entry.id))),
    [recent],
  );
  const cloudOnly = useMemo(
    () => cloud.filter((item) => !localAlbums.has(String(item.id))),
    [cloud, localAlbums],
  );

  const needle = filter.trim().toLowerCase();
  const shownRecent = useMemo(
    () =>
      needle
        ? recent.filter((entry) => matches(needle, entry.name, entry.id, entry.albumId))
        : recent,
    [recent, needle],
  );
  const shownCloud = useMemo(
    () =>
      needle
        ? cloudOnly.filter((item) =>
            matches(needle, item.name, cleanAuthor(item.author), String(item.id), ...(item.tags ?? [])),
          )
        : cloudOnly,
    [cloudOnly, needle],
  );
  if (recent.length === 0 && cloudOnly.length === 0) {
    return <StateView icon="library" title="还没有阅读记录" detail="打开任意一本漫画后会出现在这里" />;
  }

  const total = recent.length + cloudOnly.length;
  const nothingMatched = shownRecent.length === 0 && shownCloud.length === 0;

  return (
    <>
      {total >= FILTER_MIN ? (
        <FilterField value={filter} onChange={setFilter} placeholder={`在 ${total} 条记录里筛选`} />
      ) : null}

      {nothingMatched ? (
        <StateView
          icon="search"
          title="没有匹配的记录"
          detail={`最近读过的 ${total} 本里没有「${filter.trim()}」`}
          actionLabel="清空筛选"
          onAction={() => setFilter('')}
        />
      ) : null}

      {shownRecent.length > 0 ? (
        <div className="rows">
          {shownRecent.map((entry) => {
            const pct =
              entry.total > 0 ? Math.min(100, Math.round((entry.page / entry.total) * 100)) : 0;
            return (
              /* Not a single `<button class="row">`: a second control cannot
                 live inside a button. The row keeps its own hit area and the
                 menu trigger sits beside it, which also means a tap on one
                 never opens the other. */
              <div className="recentrow" key={entry.id}>
                <button
                  className="row recent"
                  onClick={() => navigate({ name: 'reader', id: entry.id, src: srcParam(entry.source) })}
                >
                  <span className="recent__cover">
                    <RecentThumb entry={entry} />
                  </span>
                  <span className="row__label">
                    <span className="recent__name">{entry.name}</span>
                    <div className="row__sub">
                      {entry.page > 0
                        ? `读到第 ${entry.page + 1} 页 · 共 ${entry.total} 页`
                        : `共 ${entry.total} 页`}
                    </div>
                    {pct > 0 ? (
                      <span className="recent__bar" aria-hidden="true">
                        <i style={{ width: `${pct}%` }} />
                      </span>
                    ) : null}
                  </span>
                </button>
                <button
                  className="recent__more"
                  aria-label={`《${entry.name}》的更多操作`}
                  aria-haspopup="dialog"
                  onClick={() => setMenu(entry)}
                >
                  <Icon name="more" size={18} strokeWidth={2.6} />
                </button>
              </div>
            );
          })}
        </div>
      ) : null}

      {shownCloud.length > 0 ? (
        <div className="section">
          <div className="section__head">
            <div className="section__title">账号阅读记录</div>
          </div>
          <div className="rows">
            {shownCloud.map((item) => (
              <button
                key={String(item.id)}
                className="row recent"
                onClick={() => navigate({ name: 'detail', id: String(item.id), src: srcParam(source.id) })}
              >
                <span className="recent__cover">
                  <CloudThumb albumId={String(item.id)} source={source.id} />
                </span>
                <span className="row__label">
                  <span className="recent__name">{item.name}</span>
                  <div className="row__sub">记在账号里 · 换设备也能看到</div>
                </span>
                <Icon name="right" size={16} strokeWidth={2.2} />
              </button>
            ))}
          </div>
        </div>
      ) : null}

      <ActionSheet
        open={menu !== null}
        title={menu?.name ?? ''}
        onClose={() => setMenu(null)}
        actions={
          menu
            ? [
                {
                  icon: 'info',
                  label: '查看详情',
                  detail: '简介、章节列表、下载整部',
                  onSelect: () =>
                    navigate({ name: 'detail', id: String(menu.albumId ?? menu.id), src: srcParam(menu.source) }),
                },
                {
                  icon: 'trash',
                  label: '从最近阅读移除',
                  detail: '只删这条记录，不会删已下载的章节',
                  danger: true,
                  onSelect: () => {
                    removeRecent(menu.id, menu.source);
                    setRecent(readRecent());
                    toast('已从最近阅读移除');
                  },
                },
              ]
            : []
        }
      />
    </>
  );
}

/**
 * The thumbnail of one history row.
 *
 * This used to be `entry.path` — the image of the page being read — which
 * looks like a nicer preview than a cover until the album turns out to be
 * scrambled: those pages are served sliced into shuffled strips, so a raw
 * <img> paints something that reads as torn. Everything else in the app shows
 * the album cover, it is one small jpeg instead of a 300 KB page, and it is
 * rebuilt from the album id on every render, so a mirror switch cannot strand
 * it the way a URL captured at read time could.
 */
function RecentThumb({ entry }: { entry: RecentEntry }) {
  const albumId = entry.albumId ?? entry.id;
  /* The album id doubles as the mirror slot, same as `ComicCard`. */
  const sources = useAlbumCover(albumId, Number(albumId) || 0, entry.source);
  return <LazyImage sources={sources} alt="" />;
}

/** Thumbnail of a cloud-history row: the album id is all the row needs. */
function CloudThumb({ albumId, source }: { albumId: string; source: string }) {
  const sources = useAlbumCover(albumId, Number(albumId) || 0, source);
  return <LazyImage sources={sources} alt="" />;
}

/* ------------------------------------------------------------------ */
/* Follows                                                             */
/* ------------------------------------------------------------------ */

/**
 * Serials read on this device, newest reminder first.
 *
 * The rows are albums, not chapters: a follow points at the series, the shelf
 * opens its detail page, and "最新：第 18 話" comes from the last check. A row
 * with a reminder carries the number where the chevron would be — a badge on
 * the cover would fight the progress pill and the page count.
 */
function FollowShelf() {
  const follows = useFollows();
  /* Subscribing here also asks the source who is signed in, so the shelf gets
     the account's follow folder as soon as the account is known. */
  const user = useAccount();
  const { toast } = useApp();
  const [checking, setChecking] = useState(false);
  const [menu, setMenu] = useState<FollowEntry | null>(null);

  /*
   * The app shell already checks shortly after launch; arriving here is when
   * the answer matters. Membership sync runs on every call (the six-hour
   * throttle only covers the per-album chapter checks), so a fresh device or a
   * newly signed-in account fills the shelf — and a sign-in/out while this tab
   * is open refetches immediately.
   */
  useEffect(() => {
    void syncFollows().catch(() => {
      /* offline: the badge keeps the previous answer */
    });
  }, [user?.name]);

  /* Back must close the sheet before the shelf leaves, same as the recent list. */
  useEffect(() => {
    if (!menu) return;
    const close = () => {
      setMenu(null);
      return true;
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      close();
    };
    window.addEventListener('keydown', onKeyDown);
    const unregister = registerBackHandler(close);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      unregister();
    };
  }, [menu]);

  const rows = useMemo(
    () =>
      [...follows].sort(
        (a, b) => (b.added > 0 ? 1 : 0) - (a.added > 0 ? 1 : 0) || b.seenAt - a.seenAt,
      ),
    [follows],
  );
  const pending = useMemo(
    () => follows.reduce((sum, entry) => sum + (entry.added > 0 ? entry.added : 0), 0),
    [follows],
  );

  const check = async () => {
    if (checking) return;
    setChecking(true);
    try {
      const total = await syncFollows(true);
      toast(total > 0 ? `发现 ${total} 章更新` : '已是最新');
    } catch {
      toast('检查失败，请稍后再试');
    } finally {
      setChecking(false);
    }
  };

  if (follows.length === 0) {
    return (
      <StateView
        icon="library"
        title="还没有追更"
        detail="在作品详情页点「追更」就会出现在这里；登录后同步到账号的「追更」收藏夹，换设备也能看到"
      />
    );
  }

  return (
    <>
      <div className="followbar">
        <span className="followbar__text">
          {pending > 0 ? `${pending} 章还没看` : `${follows.length} 部在追`}
        </span>
        <button
          type="button"
          className="followbar__act"
          onClick={() => void check()}
          disabled={checking}
        >
          {checking ? '检查中…' : '检查更新'}
        </button>
      </div>

      <div className="rows">
        {rows.map((entry) => (
          <div className="recentrow followrow" key={entry.id}>
            <button
              className="row recent"
              onClick={() => navigate({ name: 'detail', id: entry.id, src: srcParam(entry.source) })}
            >
              <span className="recent__cover">
                <FollowThumb albumId={entry.id} source={entry.source} />
              </span>
              <span className="row__label">
                {/* Never fall back to `reading`: that field holds the last
                    chapter title on rows written by older builds, and showing
                    a chapter name as the shelf title makes a follow look like
                    a single chapter. The album name is backfilled by the next
                    check when a row still has none. */}
                <span className="recent__name">{entry.name || '未命名连载'}</span>
                <div className="row__sub">
                  {entry.added > 0
                    ? `新增 ${entry.added} 章${chapterLabel(entry) ? ` · ${chapterLabel(entry)}` : ''}`
                    : entry.lastChapter
                      ? `共 ${entry.total} 章${chapterLabel(entry) ? ` · 最新：${chapterLabel(entry)}` : ''}`
                      : entry.total > 0
                        ? `共 ${entry.total} 章`
                        : '正在检查更新…'}
                </div>
              </span>
              {entry.added > 0 ? (
                <span className="follow__badge" aria-label={`${entry.added} 章未读`}>
                  +{entry.added}
                </span>
              ) : (
                <Icon name="right" size={16} strokeWidth={2.2} />
              )}
            </button>
            <button
              className="recent__more"
              aria-label={`《${entry.name || entry.id}》的更多操作`}
              aria-haspopup="dialog"
              onClick={() => setMenu(entry)}
            >
              <Icon name="more" size={18} strokeWidth={2.6} />
            </button>
          </div>
        ))}
      </div>

      <ActionSheet
        open={menu !== null}
        title={menu?.name || '追更'}
        onClose={() => setMenu(null)}
        actions={
          menu
            ? [
                {
                  icon: 'info',
                  label: '查看详情',
                  detail: '章节列表、下载整部',
                  onSelect: () => navigate({ name: 'detail', id: menu.id, src: srcParam(menu.source) }),
                },
                {
                  icon: 'trash',
                  label: '取消追更',
                  detail: '从追更列表（含账号的追更收藏夹）移除，阅读进度与离线章节都保留',
                  danger: true,
                  onSelect: () => {
                    void unfollow(menu.id, menu.source)
                      .then((ok) => {
                        toast(ok ? '已取消追更' : '取消追更失败，请检查网络后再试');
                      })
                      .catch(() => toast('取消追更失败，请检查网络后再试'));
                  },
                },
              ]
            : []
        }
      />
    </>
  );
}

function FollowThumb({ albumId, source }: { albumId: string; source?: string }) {
  const sources = useAlbumCover(albumId, Number(albumId) || 0, source);
  return <LazyImage sources={sources} alt="" />;
}

/**
 * The newest chapter name without the series title in front of it.
 *
 * Chapter names repeat the album — "窺探未來的代價 第17話" on a row already
 * titled 窺探未來的代價 — and the repetition is what pushed the subtitle onto a
 * second line on a phone. Cutting the shared prefix leaves "第17話", which is
 * the only part that is news.
 */
function chapterLabel(entry: FollowEntry): string {
  const raw = (entry.added > 0 ? entry.addedChapter || entry.lastChapter : entry.lastChapter) || '';
  if (!raw) return '';
  if (entry.name && raw.startsWith(entry.name)) {
    const rest = raw.slice(entry.name.length).replace(/^[\s:：·\-—]+/, '');
    if (rest) return rest;
  }
  return raw;
}

/* ------------------------------------------------------------------ */
/* Favourites                                                          */
/* ------------------------------------------------------------------ */

function FavoritesTab() {
  const user = useAccount();
  const source = useActiveSource();
  if (!user) {
    return (
      <StateView
        icon="heart"
        title="登录后可同步收藏"
        detail="收藏保存在账号里，换设备登录也能看到"
        actionLabel="去登录"
        onAction={() => goToLogin(source)}
      />
    );
  }
  return <Favorites sourceId={source.id} />;
}

/** How many matches are enough before the auto-paging below stops. */
const FILTER_ENOUGH = 12;

/**
 * One page of the active source's favourites, as the paged-list hook wants it.
 *
 * The hook predates sources and hands back rows; a source answers with an
 * `AlbumPage`, which also carries the cursor for the next one. Flattening here
 * keeps the cursor out of the hook — it asks for "page N", which is what every
 * source with a publish date answers to anyway.
 */
async function loadFavourites(page: number, folder: string): Promise<ComicSummary[]> {
  const source = activeSource();
  if (!source.favorites) return [];
  const result = await source.favorites(folder ? { index: page, folder } : { index: page });
  return result.items;
}

function Favorites({ sourceId }: { sourceId: string }) {
  const source = activeSource();

  /*
   * The account's own folders, when the source has them. Fetched once per
   * source: it is a short list that changes only when the user reorganises
   * their shelf elsewhere, and a failure here must not take the favourites
   * themselves down — the screen simply stays on "all".
   */
  const [folders, setFolders] = useState<FavoriteFolder[]>([]);
  const [folder, setFolder] = useState('');
  useEffect(() => {
    setFolders([]);
    setFolder('');
    if (!source.caps.favoriteFolders || !source.favoriteFolders) return;
    let dead = false;
    source
      .favoriteFolders()
      .then((rows) => {
        if (!dead) setFolders(rows);
      })
      .catch(() => {
        if (!dead) setFolders([]);
      });
    return () => {
      dead = true;
    };
  }, [sourceId]);

  /* Keyed by source and folder: switching either must not show the previous
     list for a frame, and a stale page cursor would be worse than a reload.
     The list itself comes from the active source — it is that site's shelf. */
  const list = usePagedList<ComicSummary>(
    (page) => loadFavourites(page, folder),
    `fav:${sourceId}:${folder}`,
  );
  /* The shelf used to render page one and stop: there was no sentinel at all,
     so a favourites list longer than one page had no way to grow. */
  const sentinel = useSentinel(list.loadMore, list.items.length > 0);

  const [filter, setFilter] = useState('');
  /* A keyword typed for one folder would make the next folder open on
     "没有匹配的收藏" before the user touched anything. */
  const pickFolder = (next: string) => {
    if (next === folder) return;
    setFolder(next);
    setFilter('');
  };
  const needle = filter.trim().toLowerCase();
  const shown = useMemo(
    () =>
      needle
        ? list.items.filter((item) =>
            matches(needle, item.name, cleanAuthor(item.author), String(item.id), ...(item.tags ?? [])),
          )
        : list.items,
    [list.items, needle],
  );

  /*
   * A filter only sees the pages that were fetched, and the sentinel below
   * cannot help while it is asking: with no matches the list is shorter than
   * the viewport, the sentinel is already visible and IntersectionObserver
   * never fires again — so a title on page 5 would report "no match" forever.
   * Pages are requested one at a time until the filter has a screenful or the
   * list ends; `loading` is the guard that keeps this from queueing them all.
   */
  useEffect(() => {
    if (!needle || list.done || list.loading || list.error) return;
    if (shown.length >= FILTER_ENOUGH) return;
    list.loadMore();
  }, [needle, shown.length, list.done, list.loading, list.error, list.loadMore]);

  /* Only a *first* page failure replaces the screen; a failed "load more"
     belongs at the bottom, where the rest of the list is still readable. */
  if (list.items.length === 0) {
    if (list.error) {
      return <StateView title="收藏加载失败" detail={list.error.message} actionLabel="重试" onAction={list.retry} />;
    }
    return list.loading ? <GridSkeleton count={9} /> : <StateView icon="heart" title="收藏夹是空的" />;
  }

  return (
    <div className="load-fade">
      {folders.length > 0 ? (
        <div className="chips chips--scroll" role="tablist" aria-label="收藏夹">
          <button
            className={`chip${folder === '' ? ' chip--on' : ''}`}
            role="tab"
            aria-selected={folder === ''}
            onClick={() => pickFolder('')}
          >
            全部
          </button>
          {folders.map((entry) => (
            <button
              key={entry.id}
              className={`chip${folder === entry.id ? ' chip--on' : ''}`}
              role="tab"
              aria-selected={folder === entry.id}
              onClick={() => pickFolder(entry.id)}
            >
              {entry.name}
              {entry.count !== undefined ? ` ${entry.count}` : ''}
            </button>
          ))}
        </div>
      ) : null}

      {list.items.length >= FILTER_MIN ? (
        <FilterField
          value={filter}
          onChange={setFilter}
          placeholder={`在收藏里筛选（已加载 ${list.items.length} 部）`}
        />
      ) : null}

      {shown.length > 0 ? (
        <>
          <div className="grid">
            {shown.map((item, i) => (
              <ComicCard key={`${item.id}-${i}`} item={item} />
            ))}
          </div>
          <div ref={sentinel} style={{ height: 1 }} />
          <ListFoot loading={list.loading} error={list.error} done={list.done} onRetry={list.retry} />
        </>
      ) : list.loading ? (
        /* Still paging through the favourites looking for a match. */
        <GridSkeleton count={6} />
      ) : (
        <StateView
          icon="search"
          title="没有匹配的收藏"
          detail={`已加载的 ${list.items.length} 部里没有「${filter.trim()}」`}
          actionLabel="清空筛选"
          onAction={() => setFilter('')}
        />
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Downloaded chapters                                                 */
/* ------------------------------------------------------------------ */

/** Group key for records that predate `seriesId`. */
const UNGROUPED = '__ungrouped__';

/**
 * Long albums start folded.
 *
 * A series download of eighty chapters used to be eighty rows, each one reading
 * a page out of IndexedDB for its thumbnail. Folding by default is what makes
 * the screen say "these are the three comics you own" instead of scrolling
 * through a wall of chapter titles. Short groups stay open, because folding a
 * two-chapter album hides everything the user came for.
 */
const GROUP_AUTO_OPEN = 8;

interface DownloadGroup {
  key: string;
  /** Album title; falls back to the id, since a read payload has no name. */
  title: string;
  /** Whether `title` is a real name or the id placeholder. */
  named: boolean;
  chapters: OfflineChapter[];
  /** The library every chapter in the group came from. */
  source: string;
  bytes: number;
  /** Newest chapter in the group — the group's position in the list. */
  at: number;
}

/**
 * Chapter numbers out of names like "17.1" or "第 12 話".
 *
 * Compared element-wise rather than as a float so that "2.10" sorts after
 * "2.9", which is the whole reason the CDN numbers chapters this way.
 */
function chapterRank(name: string): number[] {
  return (name.match(/\d+/g) ?? []).slice(0, 3).map(Number);
}

function byChapterOrder(a: OfflineChapter, b: OfflineChapter): number {
  const left = chapterRank(a.name);
  const right = chapterRank(b.name);
  if (left.length > 0 && right.length > 0) {
    for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
      const diff = (left[i] ?? -1) - (right[i] ?? -1);
      if (diff !== 0) return diff;
    }
  }
  /* Unnumbered names have nothing to order on but when they were fetched,
     which for a series download is reading order anyway. */
  return a.at - b.at;
}

function groupChapters(chapters: OfflineChapter[]): DownloadGroup[] {
  const map = new Map<string, DownloadGroup>();
  for (const chapter of chapters) {
    /* The source belongs in the key: two libraries number their albums from 1,
       so `s:12` is a different book on each and merging them would offer to
       delete a series the user never downloaded. */
    const key = chapter.seriesId ? `s:${chapter.source}:${chapter.seriesId}` : `${UNGROUPED}${chapter.source}`;
    let group = map.get(key);
    if (!group) {
      group = {
        key,
        title: chapter.seriesId ? `作品 ${chapter.seriesId}` : '未记录作品',
        named: false,
        source: chapter.source,
        chapters: [],
        bytes: 0,
        at: 0,
      };
      map.set(key, group);
    }
    /* The first record written for an album may have been queued from the
       reader, which knows the album id but not its title. Take the name
       whenever one of the chapters does have it. */
    if (!group.named && chapter.seriesName) {
      group.title = chapter.seriesName;
      group.named = true;
    }
    group.chapters.push(chapter);
    group.bytes += chapter.bytes || 0;
    if (chapter.at > group.at) group.at = chapter.at;
  }
  const groups = [...map.values()];
  for (const group of groups) group.chapters.sort(byChapterOrder);
  return groups.sort((a, b) => b.at - a.at);
}

function Downloads() {
  const { chapters } = useOfflineChapters();
  const tasks = useDownloadTasks();
  const { toast } = useApp();
  const prefs = usePrefs();
  /** Cached chapters are folded away: they are not what the screen is for. */
  const [autoOpen, setAutoOpen] = useState(false);
  /*
   * Deleting a chapter throws away every page of it. It used to happen on the
   * first tap of a 36 px icon button, in a list where every row has one, which
   * is one misplaced thumb away from losing a download the user waited for on
   * a train. The project already had a confirm sheet; this screen just never
   * used it.
   */
  const [pending, setPending] = useState<OfflineChapter | null>(null);
  const [pendingGroup, setPendingGroup] = useState<DownloadGroup | null>(null);
  /** Explicit fold state; `undefined` means "whatever the group's size says". */
  const [folded, setFolded] = useState<Record<string, boolean>>({});

  /*
   * The reader copies pages to disk on its own (see `prefetchWindow`). Those
   * belong on this screen — they take up space and the user deserves to see
   * what is using it — but not in the list of things they asked for: a summary
   * line, a fold-out list, and one button to drop the lot.
   */
  const manual = useMemo(() => chapters.filter((chapter) => !chapter.auto), [chapters]);
  const auto = useMemo(() => chapters.filter((chapter) => chapter.auto), [chapters]);
  const groups = useMemo(() => groupChapters(manual), [manual]);
  const taskById = useMemo(() => {
    /* Keyed by source *and* id: the same chapter number exists in every source,
       and a paused task from one library must not speak for another's row. */
    const map = new Map<string, DownloadTask>();
    for (const task of tasks) map.set(`${task.source}\u0000${task.albumId}`, task);
    return map;
  }, [tasks]);

  if (chapters.length === 0) {
    return (
      <StateView
        icon="download"
        title="还没有离线内容"
        detail="打开章节后点右上角的下载按钮，页面会保存到本机"
      />
    );
  }

  const bytes = manual.reduce((sum, chapter) => sum + (chapter.bytes || 0), 0);
  const autoBytes = auto.reduce((sum, chapter) => sum + (chapter.bytes || 0), 0);
  /* Queuing a series is one tap that can schedule a few hundred chapters, and
     until now the only way out was pausing them one at a time. Read-through
     runs are excluded: they are not in the list below, so "pausing everything"
     would stop something the user cannot see. */
  const active = tasks.filter(
    (task) => !task.auto && (task.status === 'running' || task.status === 'queued'),
  ).length;
  const isLive = (task: DownloadTask | undefined): boolean =>
    Boolean(task && (task.status === 'running' || task.status === 'queued'));

  return (
    <>
      {manual.length > 0 ? (
        <div className="download-summary">
          <span>
            {groups.length > 1 ? `${groups.length} 部 · ` : ''}
            {manual.length} 章 · 占用 {formatBytes(bytes)}
          </span>
          {active > 0 ? (
            <button
              className="download-summary__act"
              onClick={() => {
                const stopped = pauseAll();
                toast(`已暂停 ${stopped} 个下载`);
              }}
            >
              全部暂停
            </button>
          ) : null}
        </div>
      ) : null}
      <div className="dgroups">
        {groups.map((group) => {
          const expanded = !(folded[group.key] ?? group.chapters.length > GROUP_AUTO_OPEN);
          const liveCount = group.chapters.filter((chapter) =>
            isLive(taskById.get(`${chapter.source}\u0000${chapter.id}`)),
          ).length;
          return (
            <div className="dgroup" key={group.key}>
              <div className="dgroup__head">
                <button
                  className="dgroup__toggle"
                  aria-expanded={expanded}
                  onClick={() => setFolded((prev) => ({ ...prev, [group.key]: expanded }))}
                >
                  <Icon name={expanded ? 'down' : 'right'} size={15} strokeWidth={2.5} />
                  <span className="dgroup__title">{group.title}</span>
                  <span className="dgroup__meta">
                    {group.chapters.length} 章 · {formatBytes(group.bytes)}
                    {liveCount > 0 ? ` · ${liveCount} 个下载中` : ''}
                    {/* Readable, but nothing more can be fetched from it. */}
                    {sourceInstalled(group.source) ? '' : ' · 图源已移除'}
                  </span>
                </button>
                {/* A paused download keeps its pages, so "remove the whole
                    album" has to cancel what is still running before it
                    erases; `removeChapters` does both. */}
                <button
                  className="dgroup__del"
                  aria-label={`删除《${group.title}》的全部离线内容`}
                  onClick={() => setPendingGroup(group)}
                >
                  <Icon name="trash" size={16} />
                </button>
              </div>
              {expanded ? (
                <div className="rows">
                  {group.chapters.map((chapter) => {
                    const task = taskById.get(`${chapter.source}\u0000${chapter.id}`);
                    const live = isLive(task);
                    const percent =
                      task && task.total > 0 ? Math.round((task.done / task.total) * 100) : 0;
                    const meta =
                      task?.status === 'queued'
                        ? /* Waiting, not downloading — and where in the line it is. */
                          `排队中 · 第 ${task.position || 1} 位`
                        : live
                          ? `下载中 ${task?.done ?? 0} / ${task?.total ?? chapter.total} 页 · ${formatBytes(task?.bytes ?? 0)}`
                          : chapter.status === 'done'
                            ? `${chapter.total} 页 · ${formatBytes(chapter.bytes)}`
                            : `已存 ${chapter.done ?? 0} / ${chapter.total} 页 · ${formatBytes(chapter.bytes)}`;

                    return (
                      <div className="dload" key={`${chapter.source}\u0000${chapter.id}`}>
                        <button
                          className="dload__open"
                          /* The reader resolves its source from `?src=`, so a
                             chapter from a library that is not the active one
                             still opens the book it belongs to. */
                          onClick={() =>
                            navigate({ name: 'reader', id: chapter.id, src: srcParam(chapter.source) })
                          }
                        >
                          <OfflineThumb albumId={chapter.id} source={chapter.source} />
                          <span className="dload__body">
                            <span className="dload__name">{chapter.name}</span>
                            <span className="dload__meta">{meta}</span>
                            {/* Only a *running* task has a proportion to show. A queued
                                one used to get an empty rail, which reads as "stuck at
                                0%" rather than "not started". */}
                            {task?.status === 'running' ? (
                              <span className="dload__bar">
                                <i style={{ width: `${percent}%` }} />
                              </span>
                            ) : null}
                          </span>
                        </button>
                        {live ? (
                          /* Stop a running download without throwing away what it already
                             fetched — the pages on disk stay and can be resumed. */
                          <button
                            className="dload__del"
                            aria-label="暂停下载"
                            onClick={() => {
                              cancelDownload(chapter.id, chapter.source);
                              toast('已暂停下载');
                            }}
                          >
                            <Icon name="close" size={16} />
                          </button>
                        ) : (
                          <>
                            {/* A paused or interrupted chapter used to have exactly one
                                control — delete. Resuming meant reopening the chapter in
                                the reader and finding the download button again, which is
                                the wrong place for a task the list already knows about.
                                Tapping it also jumps the queue: "download all" can leave
                                this chapter behind ninety others, and it is the one the
                                user just asked for. */}
                            {chapter.status !== 'done' ? (
                              <button
                                className="dload__act"
                                aria-label="继续下载"
                                onClick={() => {
                                  downloadChapter(chapter.id, chapter.name, {
                                    front: true,
                                    seriesName: chapter.seriesName,
                                    source: chapter.source,
                                  });
                                  toast(active > 0 ? '已排到队首，优先下载' : '已继续下载');
                                }}
                              >
                                <Icon name="play" size={15} />
                              </button>
                            ) : null}
                            <button
                              className="dload__del"
                              aria-label="删除离线文件"
                              onClick={() => setPending(chapter)}
                            >
                              <Icon name="close" size={16} />
                            </button>
                          </>
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>

      {auto.length > 0 ? (
        <>
          <div className="download-summary download-summary--auto">
            <span>
              阅读缓存 {auto.length} 章 · {formatBytes(autoBytes)} / {formatBytes(prefs.cacheLimitMB * 1024 * 1024)}
            </span>
            <button
              className="download-summary__act"
              onClick={() => {
                void clearAutoChapters().then((count) => toast(`已清理 ${count} 章阅读缓存`));
              }}
            >
              清理
            </button>
          </div>
          {/* Cached copies are listed on request, not by default: they are a
              by-product of reading, and the screen's job is what the user
              asked for. But each one can become a download in a tap, which is
              the only way out of "I read half of it on the train". */}
          <button className="list-more" aria-expanded={autoOpen} onClick={() => setAutoOpen((v) => !v)}>
            {autoOpen ? '收起缓存章节' : `查看缓存章节（${auto.length}）`}
          </button>
          {autoOpen ? (
            <div className="rows">
              {auto.map((chapter) => (
                <div className="dload" key={`${chapter.source}\u0000${chapter.id}`}>
                  <button
                    className="dload__open"
                    onClick={() =>
                      navigate({ name: 'reader', id: chapter.id, src: srcParam(chapter.source) })
                    }
                  >
                    <CacheThumb chapter={chapter} />
                    <span className="dload__body">
                      <span className="dload__name">{chapter.name}</span>
                      <span className="dload__meta">
                        已缓存 {chapter.done} / {chapter.total} 页 · {formatBytes(chapter.bytes)}
                      </span>
                    </span>
                  </button>
                  <button
                    className="dload__act"
                    aria-label="转为下载"
                    onClick={async () => {
                      const ok = await promoteChapter(chapter.id, chapter.source);
                      toast(ok ? '已转为下载' : '这一章已不在本机');
                    }}
                  >
                    <Icon name="download" size={15} />
                  </button>
                  <button
                    className="dload__del"
                    aria-label="删除缓存"
                    onClick={() => setPending(chapter)}
                  >
                    <Icon name="close" size={16} />
                  </button>
                </div>
              ))}
            </div>
          ) : null}
        </>
      ) : null}

      {pending ? (
        <ConfirmDialog
          title="删除离线文件？"
          detail={`《${pending.name}》的 ${pending.done || pending.total} 页会从本机移除，需要时可以重新下载。`}
          confirmLabel="删除"
          danger
          onCancel={() => setPending(null)}
          onConfirm={async () => {
            const target = pending;
            setPending(null);
            await removeChapter(target.id, target.source);
            toast('已删除离线文件');
          }}
        />
      ) : null}

      {pendingGroup ? (
        <ConfirmDialog
          title={`删除《${pendingGroup.title}》的全部离线内容？`}
          detail={`${pendingGroup.chapters.length} 章 · ${formatBytes(pendingGroup.bytes)} 会从本机移除，需要时可以重新下载。`}
          confirmLabel="全部删除"
          danger
          onCancel={() => setPendingGroup(null)}
          onConfirm={async () => {
            const target = pendingGroup;
            setPendingGroup(null);
            await removeChapters(
              target.chapters.map((chapter) => ({ id: chapter.id, source: chapter.source })),
            );
            toast(`已删除 ${target.chapters.length} 章离线文件`);
          }}
        />
      ) : null}
    </>
  );
}

/** First page of a downloaded chapter, read from disk — works with no network. */
function OfflineThumb({ albumId, source }: { albumId: string; source: string }) {
  const { url } = useOfflinePageUrl(albumId, 0, true, source);
  return <span className="dload__thumb">{url ? <img src={url} alt="" /> : null}</span>;
}

/**
 * Thumbnail for a read-through copy.
 *
 * Its first page is usually *not* on disk — the window starts after the page
 * the reader was on, so a cached chapter often begins at page 5. Falling back
 * to the album cover keeps the row from being a grey rectangle, and the album
 * id is the one every chapter of a series shares.
 */
function CacheThumb({ chapter }: { chapter: OfflineChapter }) {
  const { url } = useOfflinePageUrl(chapter.id, 0, true, chapter.source);
  const coverId = chapter.seriesId ?? chapter.id;
  const sources = useAlbumCover(coverId, Number(coverId) || 0, chapter.source);
  return (
    <span className="dload__thumb">
      {url ? <img src={url} alt="" /> : sources.length > 0 ? <LazyImage sources={sources} alt="" /> : null}
    </span>
  );
}
