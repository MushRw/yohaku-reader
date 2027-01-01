import { useEffect, useMemo, useState } from 'react';
import type { ComicSummary, PromoteSection } from '@yecomic/source';
import { LOCAL_SOURCE_ID, type LocalSource } from '@yecomic/source';
import { useApp } from '../lib/store';
import { activeSource, useSourcesVersion } from '../lib/active';
import { navigate, srcParam } from '../lib/router';
import { supportsLocalLibrary } from '../lib/local-library';
import { useAsync } from '../lib/useAsync';
import { usePagedList } from '../lib/usePagedList';
import { useSentinel } from '../lib/useSentinel';
import { timeAgo } from '../lib/format';
import { readRecent, type RecentEntry } from '../lib/recent';
import { useAlbumCover } from '../lib/cover';
import {
  BannerSkeleton,
  ComicCard,
  GridSkeleton,
  Icon,
  LazyImage,
  ListFoot,
  RailSkeleton,
  Segmented,
  StateView,
} from '../components/ui';

type Tab = 'promote' | 'latest';

const FEED_TABS = [
  { value: 'promote', label: '推荐' },
  { value: 'latest', label: '最新' },
] as const;

/**
 * Which feed the user was last on.
 *
 * The page is unmounted whenever a comic is opened, so this used to reset to
 * 推荐 every single time — a reader who lives in 最新 had to click back to it
 * after every chapter.
 */
let lastTab: Tab = 'promote';

export function HomePage() {
  const owner = activeSource();
  /* 推荐 is this site's curated feed; a library has no such thing. Rather than
     showing an empty rail behind a tab that cannot work, the tab itself is
     dropped and the page opens on 最新. */
  const feedTabs = owner.caps.promote ? FEED_TABS : FEED_TABS.filter((item) => item.value === 'latest');
  const [tab, setTab] = useState<Tab>(() => (owner.caps.promote ? lastTab : 'latest'));
  const [seen, setSeen] = useState<Record<Tab, boolean>>({
    promote: owner.caps.promote,
    latest: !owner.caps.promote || lastTab === 'latest',
  });
  const { theme, toggleTheme } = useApp();

  /* Both feeds stay mounted once visited: unmounting threw away the loaded
     pages, so every trip back to "推荐" refetched the promote block and
     flashed its skeleton over content the user had already seen. */
  useEffect(() => {
    lastTab = tab;
    setSeen((prev) => (prev[tab] ? prev : { ...prev, [tab]: true }));
  }, [tab]);

  /* Switching feeds starts at the top, the way any list does — and it also
     re-points the saved scroll position, so returning from a comic does not
     drop the user into the middle of the other feed. */
  const switchTab = (next: Tab) => {
    if (next === tab) return;
    setTab(next);
    const body = document.querySelector('.app__body');
    if (body) body.scrollTop = 0;
  };

  return (
    <>
      <div className="topbar">
        <div className="brand">
          <span className="brand__mark" aria-hidden="true">
            <Icon name="bolt" size={14} />
          </span>
          <span className="brand__name">YeComic</span>
        </div>
        {owner.caps.search ? (
          <button className="iconbtn" onClick={() => navigate({ name: 'search' })} aria-label="搜索">
            <Icon name="search" size={21} />
          </button>
        ) : null}
        <button className="iconbtn" onClick={toggleTheme} aria-label="切换主题">
          <Icon name={theme === 'dark' ? 'sun' : 'moon'} size={20} />
        </button>
      </div>

      {/* One feed needs no switcher: a full-width pill with a single option
          reads as a button that does nothing. */}
      {feedTabs.length > 1 ? <Segmented items={feedTabs} value={tab} onChange={switchTab} /> : null}

      <div className={`feed${feedTabs.length > 1 ? '' : ' feed--lead'}`} hidden={tab !== 'promote'}>
        {seen.promote ? <PromoteFeed /> : null}
      </div>
      <div className={`feed${feedTabs.length > 1 ? '' : ' feed--lead'}`} hidden={tab !== 'latest'}>
        {seen.latest ? <LatestFeed /> : null}
      </div>
    </>
  );
}

/* ------------------------------------------------------------------ */

function PromoteFeed() {
  const { data, error, loading, reload } = useAsync(() => activeSource().promote!(), [], 'home:promote');
  const { online } = useApp();

  /*
   * The banner at the top of the feed is not an editorial pick.
   *
   * It used to show the first album of the first section, which put one book
   * on a pedestal for no reason the user could see — and because that book was
   * also skipped in the rail below, the first section silently lost an entry.
   * The one item that can justify being bigger than the rest is the chapter
   * this device left half-read: it is the only card here that says "you were
   * in the middle of this", and it doubles as the missing continue-reading
   * entry point on the home screen.
   */
  const resume = useMemo(readResume, []);

  if (loading && !data) {
    return (
      <div>
        {resume ? <ResumeBanner entry={resume} /> : <BannerSkeleton />}
        {/* Two rails, not three: the third one is never on the first screen,
            and painting it only delays the two the user can actually see. */}
        {Array.from({ length: 2 }, (_, i) => (
          <div className="section" key={i}>
            <div className="section__head">
              <div className="skeleton" style={{ width: 96, height: 14, borderRadius: 6 }} />
            </div>
            <RailSkeleton />
          </div>
        ))}
      </div>
    );
  }

  if (error && !data) {
    return (
      <div>
        {resume ? <ResumeBanner entry={resume} /> : null}
        {online ? (
          <StateView title="内容加载失败" detail={error.message} actionLabel="重试" onAction={reload} />
        ) : (
          /* "Retry" is the wrong offer on a dead link: nothing will change
             until the connection does. Downloaded chapters still work, so
             point at them instead. */
          <StateView
            icon="download"
            title="当前离线"
            detail="推荐内容需要联网。已下载的章节在书架里可以照常阅读。"
            actionLabel="去书架"
            actionIcon="library"
            onAction={() => navigate({ name: 'library', tab: 'download' })}
          />
        )}
      </div>
    );
  }

  const sections = (data ?? []).filter((s) => Array.isArray(s.content) && s.content.length > 0);

  return (
    <div className="load-fade">
      {resume ? <ResumeBanner entry={resume} /> : null}
      {sections.map((section, index) => (
        <SectionRail key={section.id ?? index} section={section} index={index} />
      ))}
    </div>
  );
}

/**
 * The chapter this device was last reading, if it is still unfinished.
 *
 * `page` is the 0-based index of the page on screen, so a chapter counts as
 * unfinished while `page < total - 1`. A freshly opened chapter sits at page 0
 * and is *not* offered — that is the detail page's "start reading" job, not a
 * resume.
 */
function readResume(): RecentEntry | null {
  const entry = readRecent()[0];
  if (!entry || !entry.total || entry.page <= 0) return null;
  if (entry.page >= entry.total - 1) return null;
  return entry;
}

/**
 * "Pick up where you stopped".
 *
 * Same artwork treatment as the old featured card — the chapter's own first
 * page blurred behind, sharp on the left, bleeding off the right edge on
 * desktop — but the copy states a fact instead of an opinion: where you were,
 * how far in, and one action.
 */
function ResumeBanner({ entry }: { entry: RecentEntry }) {
  /* The artwork is the album's cover, not the page the reader stopped on.
     That page looks like a better preview right up until the album turns out
     to be scrambled: the CDN serves those sliced into shuffled strips, and an
     <img> or a background layer that paints the bytes raw reads as torn. The
     cover is a small jpeg, it is what every card in the app already shows, and
     rebuilding it from the album id means a mirror switch cannot strand it. */
  const cover = useAlbumCover(entry.albumId ?? entry.id, 0, entry.source);

  const page = entry.page + 1;
  const pct = Math.max(0, Math.min(100, Math.round((page / entry.total) * 100)));
  /* `at` is `Date.now()` (ms) while `timeAgo` speaks Unix seconds — passing it
     straight through made every banner read "刚刚". */
  const meta = [`第 ${page} / ${entry.total} 页`, timeAgo(entry.at / 1000)].filter(Boolean).join(' · ');

  return (
    <button className="featured" onClick={() => navigate({ name: 'reader', id: entry.id, src: srcParam(entry.source) })}>
      {/* Backdrop layers live in their own clipped box: a masked or filtered
          child can escape the parent's border-radius in Chromium, which left a
          sliver of artwork hanging under the bottom edge. */}
      <span className="featured__media" aria-hidden="true">
        <span
          className="featured__bg"
          style={cover[0] ? { backgroundImage: `url("${cover[0]}")` } : undefined}
        />
        <span className="featured__veil" />
        <span
          className="featured__poster"
          style={cover[0] ? { backgroundImage: `url("${cover[0]}")` } : undefined}
        />
      </span>
      <span className="featured__cover">
        <LazyImage sources={cover} alt={entry.name} className="card__img" eager />
      </span>
      <span className="featured__body">
        <span className="featured__kicker">上次读到</span>
        <span className="featured__title">{entry.name}</span>
        {meta ? <span className="featured__meta">{meta}</span> : null}
        <span className="featured__cta">
          <Icon name="play" size={12} />
          继续阅读
        </span>
      </span>
      {/* A 3 px rail pinned to the edge: it reads as "already 27% through"
          without taking a line away from the copy. */}
      <span className="featured__progress" aria-hidden="true">
        <i style={{ width: `${pct}%` }} />
      </span>
    </button>
  );
}

function SectionRail({ section, index }: { section: PromoteSection; index: number }) {
  const items = section.content.slice(0, 12);

  return (
    <section className="section">
      <div className="section__head">
        <div className="section__title">{section.title}</div>
        {/* This used to open the search tab with no query, so "更多" landed on
            an empty search page or on whatever was searched last. The section
            has its own paged endpoint, so it opens that instead. */}
        {section.content.length > 6 ? (
          <button
            className="section__more"
            onClick={() =>
              navigate({ name: 'section', id: String(section.id), title: section.title })
            }
            aria-label={`查看 ${section.title} 的全部内容`}
          >
            更多
            <Icon name="right" size={13} strokeWidth={2.4} />
          </button>
        ) : null}
      </div>
      <div className="rail">
        {items.map((item, i) => (
          <ComicCard key={`${item.id}-${i}`} item={item} eager={index === 0 && i < 3} />
        ))}
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------ */

function LatestFeed() {
  const owner = activeSource();
  /* Bumped when a source changes what it would return without changing id —
     picking a folder for the local shelf is the case: same source, different
     shelf, so the list cache has to be keyed by something that moves. */
  const version = useSourcesVersion();
  const list = usePagedList<ComicSummary>(
    (page) => owner.latest({ index: page }).then((r) => r.items),
    /* Keyed by source too: the page tree is remounted on a switch, but the
       list cache outlives it, and without the id the new source opens on the
       old source's rows. */
    `latest:${owner.id}:${version}`,
  );
  const sentinel = useSentinel(list.loadMore, list.items.length > 0);

  /* A source without a newest-first feed has nothing to put here; saying so is
     better than a skeleton that never resolves. */
  if (!owner.caps.latest) {
    return <StateView icon="info" title="当前图源没有列表" detail="它可能只能按分类或搜索浏览" />;
  }

  /* The local shelf is the default source, and its only empty state is "no
     folder picked yet". That is not a failure — it is the next step, so it
     gets a button instead of a retry loop. Where the shell cannot pick a folder
     (browser, iOS) the same slot has to point at the real way to add a source. */
  if (owner.id === LOCAL_SOURCE_ID && (owner as LocalSource).configured === false) {
    const local = supportsLocalLibrary();
    return (
      <StateView
        icon="library"
        title={local ? '选择漫画文件夹' : '还没有添加图源'}
        detail={
          local
            ? '书架从本机的一个文件夹读取：每个子文件夹是一本漫画。图片直接从磁盘读，不经过网络。'
            : '这个平台用不了本地文件夹；可以到设置里导入 .ysrc 脚本图源或添加 OPDS 书库。'
        }
        actionLabel={local ? '选择文件夹' : '打开设置'}
        onAction={() =>
          local ? navigate({ name: 'sourceSettings', id: LOCAL_SOURCE_ID }) : navigate({ name: 'settings' })
        }
      />
    );
  }

  if (list.items.length === 0) {
    if (list.error) {
      return <StateView title="加载失败" detail={list.error.message} actionLabel="重试" onAction={list.retry} />;
    }
    return <GridSkeleton />;
  }

  return (
    <div className="load-fade">
      <div className="grid">
        {list.items.map((item, i) => (
          <ComicCard key={`${item.id}-${i}`} item={item} eager={i < 6} />
        ))}
      </div>

      <div ref={sentinel} style={{ height: 1 }} />

      <ListFoot loading={list.loading} error={list.error} done={list.done} onRetry={list.retry} />
    </div>
  );
}
