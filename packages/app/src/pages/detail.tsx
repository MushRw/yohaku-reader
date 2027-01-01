import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { authorNames, seriesSnapshot, type ComicSummary } from '@yecomic/source';
import type { SourcedChapter } from '@yecomic/source';
import { useApp } from '../lib/store';
import { coverFor, routeSource, SourceGoneError } from '../lib/source';
import { goBack, navigate, srcParam } from '../lib/router';
import { useAsync } from '../lib/useAsync';
import { dropCache, readCache } from '../lib/staleCache';
import { ComicCard, ConfirmDialog, Icon, LazyImage, StateView } from '../components/ui';
import { formatCount, timeAgo } from '../lib/format';
import { readRecent } from '../lib/recent';
import { DEFAULT_SOURCE, readPageProgress } from '../lib/keys';
import { followAlbum, markFollowSeen, unfollow, useFollows } from '../lib/follows';
import {
  cancelDownload,
  downloadChapter,
  downloadSeries,
  removeChapter,
  useDownloadTasks,
  useOfflineStatuses,
  type DownloadTask,
} from '../lib/offline';
import { goToLogin, hasAccount, useAccount } from '../lib/account';

/** Chapters shown before the "expand all" control appears. */
const CHAPTER_PREVIEW = 40;

/*
 * Above this many rows the list opts into `content-visibility` (see the
 * `.list--long` rule). Below it, skipping offscreen rows buys nothing and costs
 * a re-layout the moment the pointer touches a row.
 */
const LONG_LIST = 60;

/** Stable identity so the resume lookup below does not re-run every render. */
const NO_SERIES: ComicSummary[] = [];

export function DetailPage({ id, src }: { id: string; src?: string }) {
  const { toast } = useApp();
  const user = useAccount();
  /* The id only means something inside its source. Without `src` the page is
     the default source, which is every link that existed before sources. */
  const origin = routeSource(src);
  const [expanded, setExpanded] = useState(false);
  /** Optimistic favourite state; `null` means "not touched yet, trust `/album`". */
  const [favOverride, setFavOverride] = useState<boolean | null>(null);
  const [favBusy, setFavBusy] = useState(false);
  /* Timestamp of the last successful toggle; used as the animation key so the
     heart pops on tap only. */
  const [favPulse, setFavPulse] = useState(0);
  /* Cached per album: coming back from the reader used to blank the page and
     refetch both payloads, which also reset the scroll position of the chapter
     list the user was just reading from. */
  const album = useAsync(() => origin.album(id), [id], `album:${id}`);
  /* Chapter lists come from the source as rows, not as a `/chapter` payload:
     that payload is this site's envelope, and only its `series` was ever used. */
  const chapters = useAsync(
    () => origin.chapters(id).catch(() => [] as SourcedChapter[]),
    [id],
    `chapters:${id}`,
  );

  /*
   * The title is repeated three times on a phone: truncated in the top bar,
   * over three lines in the hero, and again above the chapter list. The top-bar
   * copy only earns its place once the hero has scrolled away, so it fades in
   * with the scroll instead of competing with the headline on the first screen.
   *
   * Measured from the scroll container rather than from the headline's
   * position: on desktop the identity column is sticky, so the headline never
   * actually leaves the viewport and an intersection observer would keep the
   * top-bar copy hidden forever.
   */
  const [showBarTitle, setShowBarTitle] = useState(false);

  useLayoutEffect(() => {
    const body = document.querySelector('.app__body');
    if (!body) return;
    const onScroll = () => setShowBarTitle(body.scrollTop > 120);
    onScroll();
    body.addEventListener('scroll', onScroll, { passive: true });
    return () => body.removeEventListener('scroll', onScroll);
  }, [album.data]);

  /* Synopsis: clamp to four lines, and only offer "expand" when the text is
     actually longer. The old 140-character test showed the control on a short
     paragraph and hid it on a long one with wide glyphs. */
  const descRef = useRef<HTMLDivElement>(null);
  const [descOverflow, setDescOverflow] = useState(false);

  useLayoutEffect(() => {
    const el = descRef.current;
    if (!el || expanded) return;
    const clamped = el.classList.contains('desc--clamp');
    el.classList.remove('desc--clamp');
    const full = el.offsetHeight;
    el.classList.toggle('desc--clamp', clamped);
    const line = parseFloat(getComputedStyle(el).lineHeight) || 23;
    setDescOverflow(full > line * 4 + 6);
  }, [album.data, expanded]);

  /*
   * Opening the chapter list answers a follow reminder: the reader has seen how
   * many chapters exist, so a "+3" badge has done its job and the confirmed
   * count moves to what was just shown. Only an existing follow is touched —
   * browsing an album is not subscribing to it, the follow itself is created
   * when a chapter is actually read.
   *
   * Both dependencies are the `useAsync` payloads, not the derived arrays: the
   * effect must sit above the early returns like every other hook, and the
   * payloads only change when a real response lands.
   */
  useEffect(() => {
    const detail = album.data;
    const list = chapters.data;
    if (!detail || !Array.isArray(list)) return;
    const snapshot = seriesSnapshot(list);
    if (!snapshot) return;
    markFollowSeen(String(detail.id), snapshot, String(detail.name ?? ''), { source: origin.id });
  }, [album.data, chapters.data]);

  if (album.loading && !album.data) {
    return <DetailSkeleton />;
  }

  if (album.error || !album.data) {
    /* A source that has been removed answers nothing, and the honest page says
       so instead of "打不开这本漫画": the chapters this device downloaded are
       still readable from the shelf, only the online half is gone. */
    const gone = album.error instanceof SourceGoneError;
    return (
      <>
        <div className="topbar">
          <button className="iconbtn" onClick={() => goBack({ name: 'home' })} aria-label="返回">
            <Icon name="back" size={22} />
          </button>
          <div className="topbar__title">{gone ? '图源已移除' : '详情'}</div>
        </div>
        <StateView
          title={gone ? '这个图源已被移除' : '打不开这本漫画'}
          detail={
            gone
              ? '已下载的章节仍然可以在书架里离线阅读。要重新在线阅读，请把同一个图源重新导入（id 相同即可接上原来的记录）。'
              : album.error?.message
          }
          actionLabel="重试"
          onAction={album.reload}
        />
      </>
    );
  }

  const a = album.data;
  const cover = coverFor(a);

  /*
   * Is this album already in the account's favourites?
   *
   * `/album` is supposed to answer that with `is_favorite`, but the live answer
   * only carries it for some albums. When it is missing the heart used to look
   * empty on a comic that was already collected — and pressing it then
   * *removed* it, which is why a favourite could vanish instead of appearing.
   * The shelf's own `favorite` list is used as the fallback: it is already in
   * the stale cache whenever the user has opened that tab, so checking it costs
   * nothing.
   */
  /* Favourites belong to a source, so the shelf list this checks against is
     the one that source keeps. */
  const favSource = hasAccount(origin) ? origin : null;
  const cachedFavourites = favSource
    ? readCache<{ items: ComicSummary[] }>(`list:fav:${favSource.id}`)?.items
    : undefined;
  const knownFavourite =
    typeof a.is_favorite === 'boolean'
      ? a.is_favorite
      : Boolean(cachedFavourites?.some((item) => String(item.id) === String(a.id)));
  const favourite = favOverride ?? knownFavourite;

  /* `/favorite` toggles: it decides add-vs-remove from the current state and
     answers with `type: 'add' | 'del'`, so the button never has to send one. */
  const toggleFavourite = async () => {
    if (!favSource || !favSource.toggleFavorite) return;
    if (!user) {
      goToLogin(favSource);
      return;
    }
    if (favBusy) return;
    setFavBusy(true);
    try {
      const result = await favSource.toggleFavorite(a.id);
      /* `added` is null only when the server said nothing conclusive. Flipping
         blindly then is how a rejected request used to look like a success. */
      if (result.added === null) {
        toast(result.message || '收藏状态未确认，请刷新后查看');
      } else {
        setFavOverride(result.added);
        toast(result.message);
        /* The pop is a reaction to the tap, not to the page: keying it off
           `aria-pressed` made an already-favourited album bounce its heart
           every time the detail page mounted. */
        setFavPulse(Date.now());
      }
      /* Both the shelf list and this album's detail are cached; a toggle has to
         drop them or the shelf keeps showing a comic that was just removed. */
      dropCache(`list:fav:${favSource.id}`);
      dropCache(`album:${id}`);
    } catch (e) {
      const message = e instanceof Error && e.message ? e.message : '';
      toast(/unauthor|未授权|登录|401/i.test(message) ? '登录已过期，请重新登录' : '收藏失败，请稍后再试');
    } finally {
      setFavBusy(false);
    }
  };

  const seriesList: ComicSummary[] = chapters.data ?? NO_SERIES;
  const hasSeries = seriesList.length > 0;
  const tags = Array.isArray(a.tags) ? a.tags.slice(0, 12) : [];
  const authors = authorNames(a.author);

  return (
    <>
      <div className="topbar">
        <button className="iconbtn" onClick={() => goBack({ name: 'home' })} aria-label="返回">
          <Icon name="back" size={22} />
        </button>
        <div className={`topbar__title${showBarTitle ? '' : ' topbar__title--ghost'}`}>{a.name}</div>
        {favSource ? (
          <button
            className="iconbtn"
            onClick={toggleFavourite}
            aria-label={favourite ? '取消收藏' : '收藏'}
            aria-pressed={favourite}
            disabled={favBusy}
          >
            <span
              key={favPulse}
              className={`iconbtn__glyph${favPulse ? ' iconbtn__glyph--pop' : ''}`}
            >
              <Icon name="heart" size={20} />
            </span>
          </button>
        ) : (
          /* A source without accounts has nowhere to keep a favourite. The
             space is kept so the title still ends where it used to. */
          <span className="iconbtn iconbtn--ghost" aria-hidden="true" />
        )}
      </div>

      {/* Two columns from 900 px up: a 320 px identity card next to a reading
          column. A single 1240 px column put the cover at 156 px, ran the
          synopsis across ~1000 px and left 800 px of empty space beside a
          button capped at 420 px. */}
      <div className="detail">
        <div className="detail__side">
          <div className="hero">
            {cover[0] ? (
              <div className="hero__glow" aria-hidden="true" style={{ backgroundImage: `url("${cover[0]}")` }} />
            ) : null}
            <div className="hero__cover">
              <LazyImage sources={cover} alt={a.name} className="card__img" eager />
            </div>
            <div className="hero__info">
              <div className="hero__title">{a.name}</div>
              {/* One tappable chip per credited author. The array is the
                  authoritative list — the search rows carry the same names
                  joined by spaces, so a name that happens to be an everyday
                  word is far too ambiguous to make clickable there. */}
              {authors.length > 0 || a.addtime ? (
                <div className="hero__author">
                  {authors.map((person) => (
                    <button
                      key={person}
                      className="hero__authorlink"
                      onClick={() => navigate({ name: 'author', author: person })}
                      aria-label={`${person} 的作品`}
                    >
                      {person}
                    </button>
                  ))}
                  {a.addtime ? (
                    <span>{timeAgo(Number(a.addtime)) || String(a.addtime)}</span>
                  ) : null}
                </div>
              ) : null}
              <div className="hero__stats">
                {a.total_photos ? <span>{a.total_photos} 页</span> : null}
                {a.likes ? <span>{formatCount(a.likes)} 赞</span> : null}
                {a.total_views ? <span>{formatCount(a.total_views)} 浏览</span> : null}
              </div>
            </div>
          </div>

          <div className="actions">
            <ResumeButton
              albumId={String(a.id)}
              series={seriesList}
              albumName={String(a.name ?? '')}
              srcId={origin.id}
            />
            <FollowButton
              albumId={String(a.id)}
              series={seriesList}
              albumName={String(a.name ?? '')}
              srcId={origin.id}
              account={hasAccount(origin)}
              signedIn={Boolean(user)}
            />
          </div>

          {tags.length > 0 ? (
            /* One scrolling row: wrapping pushed the last chip onto a line of
               its own, where it looked like a stray label. They are tappable
               now instead of `pointer-events: none` — a chip that looks like a
               button and does nothing is worse than no chip. */
            <div className="chips chips--scroll">
              {tags.map((tag) => (
                <button
                  className="chip"
                  key={String(tag)}
                  onClick={() => navigate({ name: 'search', q: String(tag) })}
                >
                  {String(tag)}
                </button>
              ))}
            </div>
          ) : null}
        </div>

        <div className="detail__main">
          {a.description ? (
            <div className="desc-wrap">
              <div ref={descRef} className={`desc ${expanded ? '' : 'desc--clamp'}`}>
                {String(a.description)}
              </div>
              {descOverflow ? (
                <button className="desc-toggle" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>
                  {expanded ? '收起' : '展开全部'}
                  <Icon name="right" size={13} strokeWidth={2.4} />
                </button>
              ) : null}
            </div>
          ) : null}

          {hasSeries ? (
            <section className="section mt-4">
              <ChapterList
                albumId={String(a.id)}
                series={seriesList}
                albumName={String(a.name ?? '')}
                srcId={origin.id}
              />
            </section>
          ) : null}

          {Array.isArray(a.related_list) && a.related_list.length > 0 ? (
            <section className="section mt-4">
              <div className="section__head">
                <div className="section__title">相关推荐</div>
              </div>
              <div className="rail">
                {a.related_list.slice(0, 12).map((item, i) => (
                  <ComicCard key={`${item.id}-${i}`} item={item} />
                ))}
              </div>
            </section>
          ) : null}

          <div className="center small muted" style={{ padding: '8px 16px 20px' }}>
            {a.addtime ? `更新于 ${timeAgo(Number(a.addtime)) || a.addtime}` : ''}
          </div>
        </div>
      </div>
    </>
  );
}

/**
 * First-screen placeholder.
 *
 * The old one drew a cover and three lines and stopped there, while the real
 * page also has a button, a tag row, a synopsis and a chapter list — so the
 * page doubled in height the moment the data landed. This mirrors the whole
 * first screen, in the same two-column shape as the real layout.
 */
function DetailSkeleton() {
  return (
    <>
      <div className="topbar">
        <button className="iconbtn" onClick={() => goBack({ name: 'home' })} aria-label="返回">
          <Icon name="back" size={22} />
        </button>
        <div className="topbar__title" />
      </div>
      <div className="detail" aria-hidden="true">
        <div className="detail__side">
          <div className="hero">
            <div className="hero__cover skeleton" />
            <div className="hero__info">
              <div className="skeleton" style={{ height: 19, width: '88%', borderRadius: 6 }} />
              <div className="skeleton" style={{ height: 19, width: '54%', borderRadius: 6 }} />
              <div className="skeleton" style={{ height: 12, width: '40%', borderRadius: 6 }} />
              <div className="skeleton" style={{ height: 22, width: '76%', borderRadius: 999 }} />
            </div>
          </div>
          <div className="actions">
            <div className="skeleton" style={{ height: 48, width: '100%', borderRadius: 16 }} />
          </div>
          <div className="chips">
            {[54, 72, 46, 64].map((w, i) => (
              <span key={i} className="skeleton sk-chip" style={{ width: w }} />
            ))}
          </div>
        </div>
        <div className="detail__main">
          <div className="desc-wrap">
            {[100, 96, 100, 58].map((w, i) => (
              <div
                key={i}
                className="skeleton"
                style={{ height: 12, width: `${w}%`, borderRadius: 6, marginBottom: 9 }}
              />
            ))}
          </div>
          <div className="section mt-4">
            <div className="section__head">
              <div className="skeleton" style={{ width: 56, height: 15, borderRadius: 6 }} />
            </div>
            <div className="list">
              {Array.from({ length: 6 }, (_, i) => (
                <div key={i} className="skeleton" style={{ height: 52, borderRadius: 16 }} />
              ))}
            </div>
          </div>
        </div>
      </div>
    </>
  );
}

/**
 * Where the reader should reopen, and which row to mark.
 *
 * A multi-chapter series resumes on the chapter that was read last, not on the
 * first one the album happens to point at. Shared by the primary button and the
 * chapter list so the row it highlights is always the row the button opens.
 */
function resolveResume(albumId: string, series: ComicSummary[], sourceId: string) {
  const last = readRecent().find(
    (entry) =>
      (entry.source ?? sourceId) === sourceId &&
      (String(entry.id) === albumId || series.some((s) => String(s.id) === entry.id)),
  );
  /* With no history, start at the first chapter the source listed. Falling
     back to the album id only worked because the site source lets id 1 and the
     album id be the same number; a source whose chapter ids are their own
     answers that with a 404. */
  const id = last ? String(last.id) : series[0] ? String(series[0].id) : albumId;
  const page = readPageProgress(sourceId, id);
  return { id, page, inSeries: Boolean(last && String(last.id) !== albumId) };
}

/**
 * "Continue reading" button.
 *
 * Where to resume is derived from two local stores (the recent list and the
 * per-chapter page counter). Doing that inline in the page body meant a
 * `localStorage` read plus a JSON parse on every render — the description
 * toggle and the favourite button both trigger those. The lookup now runs once
 * per album, and only this button re-renders with it.
 */
function ResumeButton({
  albumId,
  series,
  albumName,
  srcId,
}: {
  albumId: string;
  series: ComicSummary[];
  albumName: string;
  srcId: string;
}) {
  const resume = useMemo(() => resolveResume(albumId, series, srcId), [albumId, series, srcId]);

  return (
    <button
      className="btn btn--primary btn--block"
      onClick={() => {
        /* Starting from here means the series and its chapter count are already
           on screen: if the series is followed, answer its reminder now
           instead of letting the shelf wait for the next background check. */
        const snapshot = seriesSnapshot(series);
        if (snapshot) markFollowSeen(albumId, snapshot, albumName, { source: srcId });
        navigate({ name: 'reader', id: resume.id, src: srcParam(srcId) });
      }}
    >
      <Icon name="play" size={18} />
      {resume.page > 0 ? `继续阅读 · 第 ${resume.page + 1} 页` : '开始阅读'}
    </button>
  );
}

/**
 * 追更按钮：详情页上的主动操作，也是唯一创建追更的入口。
 *
 * 已追更的行来自本机列表（含账号追更夹同步下来的行）；取消要等账号夹也
 * 移完才算成功，失败保留行并提示，免得下一次同步又把它捡回来。章节不足
 * 两话的单本不提供追更（后台检查按连载规则会把它丢掉）。
 */
function FollowButton({
  albumId,
  series,
  albumName,
  srcId,
  account,
  signedIn,
}: {
  albumId: string;
  series: ComicSummary[];
  albumName: string;
  srcId: string;
  /** 这个源带账号：未登录时追更只留在当前设备。 */
  account: boolean;
  signedIn: boolean;
}) {
  const { toast } = useApp();
  const follows = useFollows();
  const [busy, setBusy] = useState(false);
  const entry = follows.find(
    (item) => item.id === albumId && (item.source ?? DEFAULT_SOURCE) === srcId,
  );
  const snapshot = useMemo(() => seriesSnapshot(series), [series]);
  if (!entry && !snapshot) return null;
  const followed = Boolean(entry);

  const toggle = async () => {
    if (busy) return;
    if (!followed) {
      followAlbum(albumId, {
        name: albumName,
        source: srcId,
        ...(snapshot ? { snapshot } : {}),
      });
      toast(account && !signedIn ? '已追更；登录后会同步到账号' : '已追更');
      return;
    }
    setBusy(true);
    try {
      const ok = await unfollow(albumId, srcId);
      toast(ok ? '已取消追更' : '取消追更失败，请检查网络后再试');
    } catch {
      toast('取消追更失败，请检查网络后再试');
    } finally {
      setBusy(false);
    }
  };

  return (
    <button
      type="button"
      className="btn btn--follow"
      aria-pressed={followed}
      aria-label={followed ? '取消追更' : '追更'}
      disabled={busy}
      onClick={() => void toggle()}
    >
      <Icon name={followed ? 'check' : 'clock'} size={18} />
      {followed ? '已追更' : '追更'}
    </button>
  );
}

/**
 * Chapter rows.
 *
 * 40 is enough to see the structure and pick up where you left off; the rest is
 * a scroll nobody asked for, and it costs a few hundred nodes on every open.
 * The row that "continue reading" would open is marked with a progress pill, so
 * the list answers "where was I" without opening the reader first.
 *
 * A 50-chapter series is unreadable from the top when you are on chapter 34,
 * so the header offers "定位" (jump to the marked row) and an order switch.
 */
function ChapterList({
  albumId,
  series,
  albumName,
  srcId,
}: {
  albumId: string;
  series: ComicSummary[];
  /** Titled group heading in the download list; only this page knows it. */
  albumName: string;
  srcId: string;
}) {
  const [all, setAll] = useState(false);
  const [descending, setDescending] = useState(false);
  const resume = useMemo(() => resolveResume(albumId, series, srcId), [albumId, series, srcId]);
  const activeRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  /* Which chapters of this series are on the device, and whether they are
     whole. The reader's own chapter sheet has marked them for a while; this
     list — the one the user actually plans a download from — showed nothing,
     so "do I already have 12–30?" had to be answered by opening the reader. */
  const stored = useOfflineStatuses(srcId);
  const tasks = useDownloadTasks();
  const taskById = useMemo(() => {
    const map = new Map<string, DownloadTask>();
    for (const task of tasks) map.set(`${task.source}\u0000${task.albumId}`, task);
    return map;
  }, [tasks]);

  /* One pass over `localStorage` per list render rather than one per row: the
     chapter list is up to sixty rows, and this page already does a scroll
     restore and a data fetch on open. */
  const progressById = useMemo(() => {
    const map: Record<string, number> = {};
    for (const item of series) {
      const value = readPageProgress(srcId, String(item.id));
      if (value > 0) map[String(item.id)] = value;
    }
    return map;
  }, [series]);

  /* Numbering stays with the series, not with the current sort: "第 34 章" must
     not become "第 17 章" because the list was flipped. */
  const rows = useMemo(() => series.map((item, index) => ({ item, number: index + 1 })), [series]);
  const ordered = descending ? [...rows].reverse() : rows;
  const visible = all ? ordered : ordered.slice(0, CHAPTER_PREVIEW);
  const storedCount = rows.filter(({ item }) => stored.has(String(item.id))).length;

  const locate = () => {
    setDescending(false);
    setAll(true);
    /* The row has to exist before it can be scrolled to; one tick is enough
       for React to commit the expanded list. */
    window.setTimeout(() => {
      activeRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }, 90);
  };

  /*
   * Jump to a chapter by number.
   *
   * A 200-chapter series expanded into one list is a scroll nobody can steer:
   * `content-visibility: auto` keeps it cheap to render, but the thumb still
   * has to travel 200 rows to reach chapter 150. The rows are laid out with an
   * estimated height until they come into view, so the first `scrollIntoView`
   * can land short — a second one on the next frame corrects for the rows that
   * just got their real height.
   */
  const [jump, setJump] = useState('');
  const [landed, setLanded] = useState<number | null>(null);
  const jumpToChapter = (event: FormEvent) => {
    event.preventDefault();
    const wanted = Math.round(Number(jump));
    if (!Number.isFinite(wanted) || wanted < 1) return;
    const target = Math.min(series.length, wanted);
    setAll(true);
    setJump('');
    window.setTimeout(() => {
      const row = listRef.current?.querySelector<HTMLElement>(`[data-chapter="${target}"]`);
      if (!row) return;
      const place = (behavior: ScrollBehavior) => row.scrollIntoView({ block: 'center', behavior });
      place('auto');
      window.requestAnimationFrame(() => place('smooth'));
      setLanded(target);
      window.setTimeout(() => setLanded((value) => (value === target ? null : value)), 1600);
    }, 90);
  };

  return (
    <>
      <div className="section__head">
        <div className="section__title">
          章节<span className="section__count">{series.length}</span>
          {storedCount > 0 ? (
            <span className="section__stored">{storedCount} 章已下载</span>
          ) : null}
        </div>
        <div className="section__tools">
          {resume.inSeries ? (
            <button className="section__more" onClick={locate}>
              定位
            </button>
          ) : null}
          <button className="section__more" onClick={() => setDescending((v) => !v)}>
            {descending ? '倒序' : '正序'}
            <Icon name="right" size={13} strokeWidth={2.4} />
          </button>
        </div>
      </div>
      <SeriesDownload series={series} stored={stored} albumName={albumName} srcId={srcId} />
      {series.length > CHAPTER_PREVIEW ? (
        /* Placed above the list rather than inside the header: the header
           already carries "定位" and the order switch, and a numeric field in
           that row would squeeze the title to nothing at 390 px. */
        <form className="chapter-jump" onSubmit={jumpToChapter}>
          <label className="chapter-jump__label" htmlFor="chapter-jump">
            跳到
          </label>
          <input
            id="chapter-jump"
            className="chapter-jump__input"
            value={jump}
            onChange={(event) => setJump(event.target.value.replace(/\D/g, ''))}
            inputMode="numeric"
            placeholder={`1–${series.length}`}
            aria-label={`章节号，1 到 ${series.length}`}
          />
          <button className="chapter-jump__btn" type="submit" disabled={jump === ''}>
            跳转
          </button>
        </form>
      ) : null}
      <div className={`list${visible.length > LONG_LIST ? ' list--long' : ''}`} ref={listRef}>
        {visible.map(({ item, number }) => {
          const key = String(item.id);
          const current = resume.inSeries && key === resume.id;
          const read = progressById[key] ?? 0;
          return (
            <div
              className={`chapter chapter--split${current ? ' chapter--on' : ''}${
                landed === number ? ' chapter--landed' : ''
              }`}
              key={`${item.id}-${number}`}
              data-chapter={number}
            >
              <button
                className="chapter__open"
                ref={current ? activeRef : undefined}
                onClick={() => {
                  /* Same reasoning as the resume button: this list is the
                     authoritative chapter count, so an existing follow's
                     reminder is answered the moment the chapter is opened. */
                  const snapshot = seriesSnapshot(series);
                  if (snapshot) markFollowSeen(albumId, snapshot, albumName, { source: srcId });
                  navigate({ name: 'reader', id: key, src: srcParam(srcId) });
                }}
              >
                <span className="chapter__index">{String(number).padStart(2, '0')}</span>
                <span className="chapter__name">{item.name || `第 ${number} 章`}</span>
                {current ? (
                  <span className="chapter__progress">读到 {resume.page + 1}P</span>
                ) : read > 0 ? (
                  <span className="chapter__progress">{read + 1}P</span>
                ) : null}
              </button>
              <ChapterAction
                id={key}
                name={item.name || `第 ${number} 章`}
                albumName={albumName}
                srcId={srcId}
                stored={stored.get(key)}
                task={taskById.get(`${srcId}\u0000${key}`)}
              />
            </div>
          );
        })}
      </div>
      {series.length > CHAPTER_PREVIEW ? (
        <button className="list-more" aria-expanded={all} onClick={() => setAll((v) => !v)}>
          {all ? '收起章节' : `展开全部 ${series.length} 章`}
        </button>
      ) : null}
    </>
  );
}

/**
 * The download control at the end of a chapter row.
 *
 * Fetching a single chapter used to mean opening it: the reader's ⋮ sheet held
 * the only button, so picking chapters 12 and 13 out of a 200-chapter series
 * was open → back → open → back. The row's body still opens the reader; this is
 * a second, deliberate target beside it. It cannot be nested inside the row
 * button — a button inside a button is invalid and the inner one swallows the
 * outer's taps — hence `.chapter` is a plain div holding two buttons.
 *
 * Four states, one glyph each: an arrow to fetch, a clock while queued, the
 * percentage while it runs, a tick once it is whole. The tick deletes on tap
 * because that is the only way back from "on this device"; the confirmation
 * card is what keeps that from being a one-mistake loss.
 */
function ChapterAction({
  id,
  name,
  albumName,
  srcId,
  stored,
  task,
}: {
  id: string;
  name: string;
  /** Written into the offline record so the download list can group by album. */
  albumName: string;
  /** Which source the chapter belongs to; the queue needs it, not just the id. */
  srcId: string;
  stored: 'done' | 'partial' | undefined;
  task: DownloadTask | undefined;
}) {
  const { toast } = useApp();
  const [confirmDelete, setConfirmDelete] = useState(false);

  if (task?.status === 'running') {
    /* `total` is 0 until the chapter payload arrives, which takes a moment on a
       slow link. A hard "0 %" reads as "stuck", so that state gets a breathing
       dot instead of a number. */
    const percent = task.total > 0 ? Math.round((task.done / task.total) * 100) : 0;
    return (
      <button
        className="chapter__dl chapter__dl--on"
        aria-label={
          task.total > 0 ? `暂停下载，已完成 ${percent}%` : '暂停下载，正在读取章节'
        }
        onClick={() => {
          cancelDownload(id, srcId);
          toast('已暂停下载，进度保留');
        }}
      >
        {task.total > 0 ? (
          <span className="chapter__dl-pct">{percent}%</span>
        ) : (
          <span className="chapter__dl-pct chapter__dl-pct--wait" aria-hidden="true" />
        )}
      </button>
    );
  }

  if (task?.status === 'queued') {
    return (
      <button
        className="chapter__dl chapter__dl--queued"
        aria-label="排队中，点击优先下载"
        onClick={() => {
          /* Pulling it to the front rather than cancelling: the download list
             already has a stop control, and "download all" can leave this
             chapter three hundred places back. */
          downloadChapter(id, name, { front: true, seriesName: albumName, source: srcId });
          toast('已排到队首');
        }}
      >
        <Icon name="clock" size={15} />
      </button>
    );
  }

  if (stored === 'done') {
    return (
      <>
        <button
          className="chapter__dl chapter__dl--done"
          aria-label="已下载，点击删除"
          onClick={() => setConfirmDelete(true)}
        >
          <Icon name="check" size={15} strokeWidth={2.7} />
        </button>
        {confirmDelete ? (
          <ConfirmDialog
            title="删除离线文件？"
            detail={`《${name}》会从本机移除，需要时可以重新下载。`}
            confirmLabel="删除"
            danger
            onCancel={() => setConfirmDelete(false)}
            onConfirm={() => {
              setConfirmDelete(false);
              void removeChapter(id, srcId);
              toast('已删除离线文件');
            }}
          />
        ) : null}
      </>
    );
  }

  return (
    <button
      className={`chapter__dl${stored ? ' chapter__dl--partial' : ''}`}
      aria-label={stored ? '继续下载本章' : '下载本章'}
      onClick={() => {
        downloadChapter(id, name, { front: true, seriesName: albumName, source: srcId });
        toast(stored ? '已继续下载' : '已加入下载队列');
      }}
    >
      <Icon name="download" size={15} />
    </button>
  );
}

/**
 * Whole-series download, and where it stands.
 *
 * Queuing a few hundred chapters from the reader's sheet used to be a one-way
 * trip: the screen the user returns to — this one — said only "N 章已下载", with
 * no sign of whether the queue was moving, how far it had got, or how to stop
 * it. The only way to find out was to switch to the shelf and look there.
 *
 * The count is "on the device", not "finished": a chapter is written to
 * IndexedDB before its first page arrives so an interrupted download can be
 * resumed, which means a partial one is legitimately there.
 */
function SeriesDownload({
  series,
  stored,
  albumName,
  srcId,
}: {
  series: ComicSummary[];
  stored: Map<string, 'done' | 'partial'>;
  albumName: string;
  /* Passed through to the queue: a chapter id means nothing outside the source
     it came from, and the queue outlives the screen that filled it. */
  srcId: string;
}) {
  const tasks = useDownloadTasks();
  const { toast } = useApp();
  const [busy, setBusy] = useState(false);

  const ids = useMemo(() => new Set(series.map((item) => String(item.id))), [series]);
  const live = tasks.filter(
    (task) => ids.has(task.albumId) && (task.status === 'running' || task.status === 'queued'),
  );
  const running = live.filter((task) => task.status === 'running');
  const total = series.length;
  const onDevice = series.reduce((count, item) => count + (stored.has(String(item.id)) ? 1 : 0), 0);
  if (total === 0) return null;

  const allHere = live.length === 0 && onDevice >= total;
  const percent = Math.round((onDevice / total) * 100);

  return (
    <div className="series-dl">
      <div className="series-dl__row">
        <span className="series-dl__text">
          {live.length > 0 ? (
            <>
              正在下载 <b>{onDevice} / {total}</b> 章
              {running.length > 0 ? (
                <span className="series-dl__sub">
                  {' '}
                  · {running.length} 个任务并行
                  {running[0].total > 0
                    ? `，其一 ${running[0].done} / ${running[0].total} 页`
                    : ''}
                </span>
              ) : null}
            </>
          ) : allHere ? (
            <>全部 {total} 章都已保存到本机</>
          ) : (
            <>已保存 <b>{onDevice} / {total}</b> 章</>
          )}
        </span>
        {live.length > 0 ? (
          <button
            className="series-dl__act"
            onClick={() => {
              /* Per series, not `pauseAll()`: a user who queued two comics and
                 stops one has not asked for the other to stop too. */
              for (const task of live) cancelDownload(task.albumId, task.source);
              toast(`已暂停 ${live.length} 个下载`);
            }}
          >
            暂停
          </button>
        ) : allHere ? null : (
          <button
            className="series-dl__act series-dl__act--primary"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                const queued = await downloadSeries(
                  series.map((item) => ({ id: item.id, name: item.name })),
                  albumName,
                  srcId,
                );
                toast(queued > 0 ? `已加入 ${queued} 章到下载队列` : '没有需要下载的章节');
              } finally {
                setBusy(false);
              }
            }}
          >
            {onDevice > 0 ? `补齐剩余 ${total - onDevice} 章` : `下载全部 ${total} 章`}
          </button>
        )}
      </div>
      {onDevice > 0 && !allHere ? (
        <span className="series-dl__bar" aria-hidden="true">
          <i style={{ width: `${percent}%` }} />
        </span>
      ) : null}
    </div>
  );
}
