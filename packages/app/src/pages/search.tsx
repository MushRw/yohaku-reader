import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { AlbumDetail, ComicSummary, SearchOrder } from '@yecomic/source';
import { splitTerms } from '@yecomic/source';
import { useApp } from '../lib/store';
import { activeSource } from '../lib/active';
import { coverFor } from '../lib/source';
import { useAsync } from '../lib/useAsync';
import { usePagedList } from '../lib/usePagedList';
import { useTermSearch } from '../lib/useTermSearch';
import { useSentinel } from '../lib/useSentinel';
import { usePrefs } from '../lib/prefs';
import { parseIdQuery } from '../lib/idQuery';
import { navigate } from '../lib/router';
import { cleanAuthor, timeAgo } from '../lib/format';
import {
  ChipSkeleton,
  ComicCard,
  Dots,
  GridSkeleton,
  Icon,
  LazyImage,
  ListFoot,
  Segmented,
  StateView,
} from '../components/ui';

/**
 * Hot tags change once in a blue moon, but the search tab is unmounted every
 * time another tab is opened — so entering it always refetched the chip row
 * and showed an empty strip until the answer landed. One promise per source is
 * enough; failures are not cached so the retry still works.
 *
 * Keyed by source because this lives longer than any page does: the app is
 * remounted on a source switch, this module is not, and a promise kept from
 * the previous source would hand its tags to the next one.
 */
let hotTagsCache: { sourceId: string; promise: Promise<string[]> } | null = null;

function loadHotTags(): Promise<string[]> {
  /* Trending keywords are a site feature; a library has none. Resolving to an
     empty row keeps the search page's own layout intact.
     The capability comes first: every source has a `hotTags` method (the script
     one throws when its package never declared it), so asking whether the
     method exists answers nothing — `caps` is where the promise is made. */
  const owner = activeSource();
  if (!owner.caps.hotTags || !owner.hotTags) return Promise.resolve([]);
  if (hotTagsCache && hotTagsCache.sourceId === owner.id) return hotTagsCache.promise;

  const entry: { sourceId: string; promise: Promise<string[]> } = {
    sourceId: owner.id,
    promise: Promise.resolve([]),
  };
  entry.promise = owner.hotTags().catch(() => {
    /* A decorative strip is not worth a failed page: drop the cached promise
       so the next visit asks again, and show the row as absent this time. */
    if (hotTagsCache === entry) hotTagsCache = null;
    return [];
  });
  hotTagsCache = entry;
  return entry.promise;
}

/**
 * The last submitted keyword, kept outside the component.
 *
 * The search tab is unmounted whenever another tab is opened, so the query used
 * to reset to empty: coming back from a comic showed the hot tags again instead
 * of the results the user was just scrolling through. The list itself is
 * restored from the page cache, which is keyed by this same keyword.
 */
let lastQuery = '';

/**
 * Recent keywords, most recent first.
 *
 * Purely local: the server has no search history endpoint, and a keyword is as
 * personal as the reading list. Capped at eight so the row stays one or two
 * lines; a repeat moves the entry to the front instead of duplicating it.
 */
const HISTORY_KEY = 'yecomic.search.history';
const HISTORY_MAX = 8;

function readHistory(): string[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(HISTORY_KEY) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string').slice(0, HISTORY_MAX) : [];
  } catch {
    return [];
  }
}

function writeHistory(list: string[]) {
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(list));
  } catch {
    /* private mode / quota: history is a convenience, not state worth failing on */
  }
}

/**
 * The search tab needs a source that can search.
 *
 * The guard sits in a wrapper with no hooks so the decision is made on every
 * render, including the first one after a source switch — a component whose
 * hook count depends on `caps` would be a React error rather than a degrade.
 */
export function SearchPage({ initialQuery }: { initialQuery?: string }) {
  const owner = activeSource();
  if (!owner.caps.search) {
    return (
      <StateView
        icon="info"
        title="当前图源不支持搜索"
        detail="这个图源只能按它自己的目录浏览，或者在首页看最新。"
      />
    );
  }
  return <SearchBody initialQuery={initialQuery} />;
}

function SearchBody({ initialQuery }: { initialQuery?: string }) {
  const [input, setInput] = useState(initialQuery ?? lastQuery);
  const [query, setQuery] = useState(initialQuery ?? lastQuery);
  const [history, setHistory] = useState<string[]>(readHistory);
  const inputRef = useRef<HTMLInputElement>(null);
  const { toast } = useApp();
  const prefs = usePrefs();

  const owner = activeSource();
  /* The cache key carries the source for the same reason the promise does:
     `useAsync` seeds its first render from storage, which outlives the remount
     a source switch triggers — without the id the new source would briefly show
     the previous one's tags, and then overwrite that cache with its own. */
  const { data: tags, error: tagsError, reload: reloadTags } = useAsync(
    loadHotTags,
    [owner.id],
    `search:tags:${owner.id}`,
  );

  useEffect(() => {
    lastQuery = query;
  }, [query]);

  useEffect(() => {
    /* `preventScroll` matters on desktop: focusing the field would otherwise
       jump the list back to the top right after the scroll restore. */
    inputRef.current?.focus({ preventScroll: true });
  }, []);

  const remember = (keyword: string) => {
    const next = [keyword, ...readHistory().filter((h) => h !== keyword)].slice(0, HISTORY_MAX);
    setHistory(next);
    writeHistory(next);
  };

  /* A tag chip or a section's "更多" arrives as `#/search/<keyword>`; the tab is
     kept mounted while the URL changes, so the prop has to drive the field. */
  useEffect(() => {
    if (!initialQuery) return;
    setInput(initialQuery);
    setQuery(initialQuery);
    remember(initialQuery);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialQuery]);

  const submit = (value: string) => {
    const q = value.trim();
    if (!q) {
      toast('请输入关键词');
      return;
    }
    remember(q);
    setQuery(q);
    inputRef.current?.blur();
    /* Results replace the whole body. Submitting from the bottom of the hot-tag
       list used to leave the scroll position untouched, so the first thing the
       new search showed was the middle of its own skeleton. */
    const body = document.querySelector('.app__body');
    if (body) body.scrollTop = 0;
  };

  return (
    <>
      <div className="topbar">
        <form
          style={{ flex: 1, display: 'flex' }}
          onSubmit={(e) => {
            e.preventDefault();
            submit(input);
          }}
        >
          <div className="search" style={{ flex: 1, margin: 0 }}>
            <Icon name="search" size={18} />
            <input
              ref={inputRef}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder={prefs.searchById ? '搜索漫画、作者、标签或编号' : '搜索漫画、作者、标签'}
              enterKeyHint="search"
              autoCapitalize="off"
              autoCorrect="off"
            />
            {input ? (
              <button
                type="button"
                className="iconbtn"
                style={{ width: 28, height: 28 }}
                onClick={() => {
                  setInput('');
                  setQuery('');
                }}
                aria-label="清空"
              >
                <Icon name="close" size={16} />
              </button>
            ) : null}
          </div>
        </form>
      </div>

      {!query ? (
        <div className="searchhome">
          {history.length > 0 ? (
            <section className="section">
              <div className="section__head">
                <div className="section__title">最近搜索</div>
                <button
                  className="section__more"
                  onClick={() => {
                    setHistory([]);
                    writeHistory([]);
                  }}
                >
                  <Icon name="trash" size={13} strokeWidth={2} />
                  清空
                </button>
              </div>
              <div className="chips">
                {history.map((keyword) => (
                  <button
                    key={keyword}
                    className="chip chip--icon"
                    onClick={() => {
                      setInput(keyword);
                      submit(keyword);
                    }}
                  >
                    <Icon name="clock" size={13} strokeWidth={2} />
                    {keyword}
                  </button>
                ))}
              </div>
            </section>
          ) : null}

          <section className="section">
            <div className="section__head">
              <div className="section__title">热门标签</div>
            </div>
            <div className="chips">
              {(tags ?? []).map((tag) => (
                <button
                  key={tag}
                  className="chip"
                  onClick={() => {
                    setInput(tag);
                    submit(tag);
                  }}
                >
                  {tag}
                </button>
              ))}
            </div>
            {/* A row of chip-shaped ghosts, not an empty div: the section used
                to show nothing at all until the request landed, which is
                indistinguishable from "this app has no tags". */}
            {!tags && !tagsError ? <ChipSkeleton /> : null}
            {tagsError && !tags ? (
              <button className="list-more" onClick={reloadTags}>
                热门标签加载失败 · 点此重试
              </button>
            ) : null}
          </section>

          <div className="px">
            <div className="tip">
              <span className="tip__icon">
                <Icon name="sparkle" size={16} />
              </span>
              <div>
                <div className="tip__title">怎么搜更准</div>
                <div className="tip__text">
                  {prefs.searchById
                    ? '关键词可以是作品名、作者或标签；直接输入数字（或 #数字）会先查这个编号，命中就置顶。'
                    : '关键词可以是作品名、作者或标签。编号直达在设置里开启后，输入数字可直接定位到那本漫画。'}
                  {' '}用空格分开多个词，只留下同时满足的漫画。
                </div>
              </div>
            </div>
          </div>
        </div>
      ) : (
        <SearchResults
          query={query}
          onRefine={(next) => {
            setInput(next);
            submit(next);
          }}
        />
      )}
    </>
  );
}

/*
 * The server's three sort modes. `tr` (top rated) is not offered because the
 * live API answers it with an empty result set — checked against 2.1.12.
 */
const SORT_ITEMS: ReadonlyArray<{ value: SearchOrder; label: string }> = [
  { value: 'mr', label: '最新' },
  { value: 'mv', label: '最多观看' },
  { value: 'tf', label: '最多收藏' },
];

/**
 * `/search` joins the words of a query with OR, so "A B" answers A or B. A
 * reader typing two words means both, so a multi-word query is searched term by
 * term and intersected on id (see `lib/useTermSearch`); one word keeps the
 * plain paged list it always had.
 */
function SearchResults({ query, onRefine }: { query: string; onRefine: (next: string) => void }) {
  const terms = useMemo(() => splitTerms(query), [query]);
  if (terms.length > 1) return <TermResults terms={terms} onRefine={onRefine} />;
  return <SingleResults query={query} />;
}

/** The sort switch and the one-line status, shared by both result shapes. */
function SortBar({
  order,
  onChange,
  status,
}: {
  order: SearchOrder;
  onChange: (next: SearchOrder) => void;
  status: ReactNode;
}) {
  return (
    <div className="sortbar">
      <Segmented items={SORT_ITEMS} value={order} onChange={onChange} />
      <span className="small muted sortbar__count">{status}</span>
    </div>
  );
}

function SingleResults({ query }: { query: string }) {
  const prefs = usePrefs();

  /*
   * The chosen order is part of the list's cache key too: without it, sorting
   * by "most viewed" after browsing "newest" would restore the newest results
   * from the page cache and look like the switch did nothing.
   */
  const [order, setOrder] = useState<SearchOrder>('mr');

  /*
   * One entry can mean two things: "find this exact album" when it looks like
   * an id, and "search this text". Both run in parallel — the id lookup is one
   * small request and gating it on the search would make the pinned card
   * appear a second late.
   */
  const idQuery = useMemo(() => (prefs.searchById ? parseIdQuery(query) : null), [prefs.searchById, query]);
  const keyword = idQuery ? idQuery.rest || idQuery.id : query;

  const [total, setTotal] = useState<number | null>(null);

  const list = usePagedList<ComicSummary>(
    (page) =>
      activeSource().search(keyword, { index: page }, { order }).then((result) => {
        // The server caps `total` at 10 000, so there is no exact number to show.
        if (page === 1) setTotal(result.total ?? null);
        return result.items;
      }),
    `${activeSource().id}:${keyword}|${order}`,
    {
      /* Ordering the same keyword re-fetches page 1; the rows already on screen
         belong to that keyword, so they stay until the new page arrives. A new
         keyword is a different list and must clear. */
      keepItems: (previous, next) =>
        String(previous).split('|')[0] === String(next).split('|')[0],
    },
  );

  useEffect(() => {
    setTotal(null);
  }, [keyword, order]);
  const lookup = useAsync<AlbumDetail | null>(
    () => {
      const owner = activeSource();
      /* Not every source can tell "no such album" from "request failed"; those
         that cannot simply skip the pinned-card shortcut. */
      return idQuery && owner.albumOrNull ? owner.albumOrNull(idQuery.id) : Promise.resolve(null);
    },
    [idQuery?.id ?? ''],
  );

  const sentinel = useSentinel(list.loadMore, list.items.length > 0);

  const pinnedId = lookup.data ? String(lookup.data.id) : null;
  const items = pinnedId ? list.items.filter((item) => String(item.id) !== pinnedId) : list.items;

  return (
    <div style={{ paddingTop: 4 }}>
      {idQuery ? (
        <IdMatch id={idQuery.id} album={lookup.data} loading={lookup.loading} error={lookup.error} onRetry={lookup.reload} />
      ) : null}

      {/* Sorting is offered even with no hits: "nothing under this order" is a
          different answer from "nothing at all", and the switch is the way to
          find that out. The count slot is where the eye is after pressing
          enter, so it is also where the wait is reported. "已加载 24" was a
          build log. */}
      <SortBar
        order={order}
        onChange={setOrder}
        status={
          list.loading && items.length === 0 ? (
            <>
              正在搜索「{keyword}」 <Dots label="正在搜索" />
            </>
          ) : total && total > 0 ? (
            total >= 10000 ? '约 1 万个结果' : `${total} 个结果`
          ) : items.length > 0 ? (
            `${items.length} 个结果`
          ) : (
            ''
          )
        }
      />

      {/* A 2 px indeterminate rail while the same list is re-ordered: the rows
          below stay put, so the only thing that moves is this line. */}
      {list.refreshing ? <div className="refresh-rail" aria-hidden="true" /> : null}

      {items.length > 0 ? (
        <>
          <div className={`grid${list.refreshing ? ' grid--stale' : ''}`}>
            {items.map((item, i) => (
              <ComicCard key={`${item.id}-${i}`} item={item} eager={i < 6} />
            ))}
          </div>
          <div ref={sentinel} style={{ height: 1 }} />
          <ListFoot
            loading={list.loading && !list.refreshing}
            error={list.error}
            done={list.done}
            onRetry={list.retry}
          />
        </>
      ) : list.error ? (
        <StateView title="搜索失败" detail={list.error.message} actionLabel="重试" onAction={list.retry} />
      ) : !list.done ? (
        // Nothing has come back yet (or the first page is still in flight);
        // showing "no results" here would flash before the data lands.
        <GridSkeleton />
      ) : idQuery ? (
        <div className="center muted small" style={{ padding: '6px 16px 18px' }}>
          没有其他相关的漫画
        </div>
      ) : (
        <StateView icon="search" title="没有找到结果" detail="试试其他关键词" />
      )}
    </div>
  );
}

/**
 * Results for a query with two or more words: every word must match.
 *
 * The chips are the query, and tapping one drops it — that is the fastest way
 * out of an over-narrow search, and it shows *why* the result set is small.
 */
function TermResults({ terms, onRefine }: { terms: string[]; onRefine: (next: string) => void }) {
  const [order, setOrder] = useState<SearchOrder>('mr');
  const list = useTermSearch(terms, order);
  const sentinel = useSentinel(list.loadMore, list.items.length > 0);

  const status =
    list.loading && list.hits === 0 ? (
      <>
        正在匹配 {terms.length} 个词 <Dots label="正在搜索" />
      </>
    ) : list.done && !list.capped ? (
      `${list.hits} 个结果`
    ) : list.hits > 0 ? (
      `命中 ${list.hits} · 已扫 ${list.scanned} 条`
    ) : (
      ''
    );

  return (
    <div style={{ paddingTop: 4 }}>
      <div className="terms">
        <div className="terms__lead">
          同时包含
          <span className="terms__hint">点一下去掉</span>
        </div>
        <div className="chips">
          {terms.map((term) => (
            <button
              key={term}
              className="chip chip--on chip--icon"
              onClick={() => onRefine(terms.filter((t) => t !== term).join(' '))}
              aria-label={`去掉「${term}」`}
            >
              {term}
              <Icon name="close" size={12} strokeWidth={2.6} />
            </button>
          ))}
        </div>
      </div>

      <SortBar order={order} onChange={setOrder} status={status} />

      {list.items.length > 0 ? (
        <>
          <div className="grid">
            {list.items.map((item, i) => (
              <ComicCard key={`${item.id}-${i}`} item={item} eager={i < 6} />
            ))}
          </div>
          <div ref={sentinel} style={{ height: 1 }} />
          {list.capped ? (
            <button className="list-more" onClick={list.loadMore}>
              继续深入搜索 · 已扫 {list.scanned} 条
            </button>
          ) : (
            <ListFoot loading={list.loading} error={list.error} done={list.done} onRetry={list.retry} />
          )}
        </>
      ) : list.error ? (
        <StateView title="搜索失败" detail={list.error.message} actionLabel="重试" onAction={list.retry} />
      ) : !list.done ? (
        <GridSkeleton />
      ) : (
        <>
          <StateView
            icon="search"
            title="没有同时包含的漫画"
            detail={`已扫描 ${list.scanned} 条。去掉一个词，或者换个说法试试。`}
          />
          {list.capped ? (
            <button className="list-more" onClick={list.loadMore}>
              继续深入搜索
            </button>
          ) : null}
        </>
      )}
    </div>
  );
}

/**
 * The pinned "this is the album you asked for" card.
 *
 * It sits above the keyword results and is fenced off with an accent border so
 * it never reads as one more grid result. Three states matter: still asking,
 * found, and the id does not exist — each says something different.
 */
function IdMatch({
  id,
  album,
  loading,
  error,
  onRetry,
}: {
  id: string;
  album: AlbumDetail | null | undefined;
  loading: boolean;
  error: Error | undefined;
  onRetry: () => void;
}) {
  if (loading) {
    return (
      <div className="pin">
        <div className="pin__head">
          <Icon name="bolt" size={13} />
          编号直达
        </div>
        <div className="idhit idhit--ghost">
          <div className="idhit__thumb skeleton" />
          <div className="idhit__body">
            <div className="skeleton" style={{ height: 13, width: '62%', borderRadius: 6 }} />
            <div className="skeleton" style={{ height: 11, width: '34%', borderRadius: 6, marginTop: 9 }} />
          </div>
        </div>
        <div className="pin__note">正在查找编号 {id}…</div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="pin">
        <div className="pin__head">
          <Icon name="bolt" size={13} />
          编号直达
        </div>
        <div className="idhit idhit--ghost">
          <div className="idhit__body">
            <div className="idhit__title">编号 {id} 暂时查不到</div>
            <div className="idhit__meta">{error.message}</div>
          </div>
          <button className="iconbtn" onClick={onRetry} aria-label="重试">
            <Icon name="refresh" size={18} />
          </button>
        </div>
        <div className="pin__note">网络恢复后可再试，下面的搜索结果不受影响</div>
      </div>
    );
  }

  if (!album) {
    return (
      <div className="pin">
        <div className="pin__head">
          <Icon name="bolt" size={13} />
          编号直达
        </div>
        <div className="idhit idhit--miss">
          <div className="idhit__body">
            <div className="idhit__title">没有编号 {id} 的漫画</div>
            <div className="idhit__meta">可能已下架，或编号输入有误</div>
          </div>
        </div>
        <div className="pin__note">下面仍是关键词的常规搜索结果</div>
      </div>
    );
  }

  const author = cleanAuthor(album.author);
  const updated = album.update_at ? timeAgo(album.update_at) : album.addtime ? timeAgo(Number(album.addtime)) : '';

  return (
    <div className="pin">
      <div className="pin__head">
        <Icon name="bolt" size={13} />
        编号直达
      </div>
      <button className="idhit" onClick={() => navigate({ name: 'detail', id: String(album.id) })}>
        <div className="idhit__thumb">
          <LazyImage sources={coverFor(album)} alt={album.name} className="card__img" eager />
        </div>
        <div className="idhit__body">
          <div className="idhit__title">{album.name}</div>
          <div className="idhit__meta">
            {author ? <span>{author}</span> : null}
            {album.total_photos ? <span>{album.total_photos}P</span> : null}
            {updated ? <span>{updated}</span> : null}
          </div>
          <div className="idhit__id">#{album.id}</div>
        </div>
        <Icon name="right" size={18} strokeWidth={2} />
      </button>
    </div>
  );
}
