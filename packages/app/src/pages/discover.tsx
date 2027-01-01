/**
 * 发现 —— 分类浏览、周榜、随便看看。
 *
 * 首页的两个 feed 都由服务端编排，回答的是「今天有什么」，回答不了「我想
 * 找某一类」。这一页补的是那个问题：`/categories/filter` 给十个主分类的
 * 分页列表，`/week` 给每周二十部的榜单，`random_recommend` 给一次运气。
 *
 * 两件事刻意不做：
 *  - **子分类**。接口发布了 `sub_categories`，但 `/categories/filter` 没有
 *    对应参数；传数字 id 会被忽略并安静地返回未过滤的列表——一个看起来
 *    生效、实际没生效的筛选，比没有这个筛选更糟。
 *  - **周榜的 `type`**。签名里有，服务端对每个值都返回同样的二十行。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CategoryOrder, ComicSummary, WeekIssue } from '@yecomic/source';
import { useApp } from '../lib/store';
import { activeSource } from '../lib/active';
import { hasDiscover } from '../lib/source';
import { navigate } from '../lib/router';
import { useAsync } from '../lib/useAsync';
import { usePagedList } from '../lib/usePagedList';
import { useSentinel } from '../lib/useSentinel';
import {
  ChipSkeleton,
  ComicCard,
  GridSkeleton,
  Icon,
  ListFoot,
  Segmented,
  StateView,
} from '../components/ui';

type Tab = 'category' | 'week' | 'schedule';

const TABS = [
  { value: 'category', label: '分类' },
  { value: 'week', label: '周榜' },
  { value: 'schedule', label: '排期' },
] as const;

/** `mr` newest, `mv` most viewed, `mp` most favourited — see `CategoryOrder`. */
const ORDERS: ReadonlyArray<{ value: CategoryOrder; label: string }> = [
  { value: 'mr', label: '最新' },
  { value: 'mv', label: '最多浏览' },
  { value: 'mp', label: '最多收藏' },
];

/** How many editions the picker shows; the feed publishes ~34. */
const ISSUE_LIMIT = 20;

/** One row of the release schedule's weekday chips: 1 = Monday … 7 = Sunday. */
const WEEKDAYS: ReadonlyArray<{ value: number; label: string }> = [
  { value: 1, label: '周一' },
  { value: 2, label: '周二' },
  { value: 3, label: '周三' },
  { value: 4, label: '周四' },
  { value: 5, label: '周五' },
  { value: 6, label: '周六' },
  { value: 7, label: '周日' },
];

/** Today's weekday in the server's numbering (Sunday is 7, not 0). */
function todayWeekday(): number {
  const day = new Date().getDay();
  return day === 0 ? 7 : day;
}

/** Which tab the user was last on, so a return trip does not reset to 分类. */
let lastTab: Tab = 'category';

/**
 * 发现 needs at least one of the four browsable feeds. A source that has none
 * of them (a bare OPDS feed) would render a page whose every control fails, so
 * the wrapper answers before any hook runs: a switch can change this, and a
 * component that renders fewer hooks on the second pass is a React error, not
 * a degrade.
 */
export function DiscoverPage() {
  const owner = activeSource();
  const { caps } = owner;
  /* The 分类 tab needs both halves of browsing: a tree and a way to list the
     albums in one. A source can have the tree without the list, which is
     exactly what a bare OPDS catalogue does. */
  const canBrowse = caps.categories && caps.popular;
  const canWeek = caps.weekly;
  const canSchedule = caps.schedule;
  if (!hasDiscover(caps)) {
    return (
      <StateView
        icon="info"
        title="当前图源没有发现页"
        detail="它没有可按分类浏览的内容，也没有周榜或排期。用搜索，或者去首页看最新。"
      />
    );
  }
  return <DiscoverBody canBrowse={canBrowse} canWeek={canWeek} canSchedule={canSchedule} />;
}

function DiscoverBody({
  canBrowse,
  canWeek,
  canSchedule,
}: {
  canBrowse: boolean;
  canWeek: boolean;
  canSchedule: boolean;
}) {
  const owner = activeSource();
  /* A tab that cannot answer is not shown. */
  const tabs = TABS.filter((item) =>
    item.value === 'week' ? canWeek : item.value === 'schedule' ? canSchedule : canBrowse,
  );
  const [tab, setTab] = useState<Tab>(() =>
    tabs.some((item) => item.value === lastTab) ? lastTab : (tabs[0]?.value ?? 'category'),
  );
  const [seen, setSeen] = useState<Record<Tab, boolean>>({
    category: lastTab === 'category',
    week: lastTab === 'week',
    schedule: lastTab === 'schedule',
  });
  const { toast } = useApp();
  const [shuffling, setShuffling] = useState(false);

  useEffect(() => {
    lastTab = tab;
    setSeen((prev) => (prev[tab] ? prev : { ...prev, [tab]: true }));
  }, [tab]);

  /*
   * One button, one album.
   *
   * The endpoint hands back thirty at a time; asking it for a single pick would
   * be the same request, so the draw happens here. No confirmation step — the
   * point is to be surprised, and the back gesture already undoes it.
   */
  const shuffle = async () => {
    if (shuffling) return;
    setShuffling(true);
    try {
      const pool = await activeSource().random!();
      const pick = pool[Math.floor(Math.random() * pool.length)];
      if (!pick) {
        toast('这次没抽到，再试一次');
        return;
      }
      navigate({ name: 'detail', id: String(pick.id) });
    } catch (error) {
      toast(error instanceof Error && error.message ? error.message : '抽签失败，请稍后再试');
    } finally {
      setShuffling(false);
    }
  };

  return (
    <>
      <div className="topbar">
        <div className="topbar__title">发现</div>
        {owner.caps.random ? (
          <button
            className="chip chip--icon shuffle"
            onClick={() => void shuffle()}
            data-busy={shuffling ? 'true' : undefined}
            disabled={shuffling}
          >
            <Icon name="sparkle" size={14} />
            随便看看
          </button>
        ) : null}
      </div>

      {tabs.length > 1 ? <Segmented items={tabs} value={tab} onChange={setTab} /> : null}

      {!canBrowse && !canWeek && !canSchedule ? (
        <StateView
          icon="sparkle"
          title="这个图源只有随机推荐"
          detail="点右上角「随便看看」，随机抽一部。"
        />
      ) : null}

      {canBrowse ? (
        <div className={`feed${tabs.length > 1 ? '' : ' feed--lead'}`} hidden={tab !== 'category'}>
          {seen.category ? <CategoryFeed /> : null}
        </div>
      ) : null}
      {canWeek ? (
        <div className={`feed${tabs.length > 1 ? '' : ' feed--lead'}`} hidden={tab !== 'week'}>
          {seen.week ? <WeekFeed /> : null}
        </div>
      ) : null}
      {canSchedule ? (
        <div className={`feed${tabs.length > 1 ? '' : ' feed--lead'}`} hidden={tab !== 'schedule'}>
          {seen.schedule ? <ScheduleFeed /> : null}
        </div>
      ) : null}
    </>
  );
}

/* ------------------------------------------------------------------ */

function CategoryFeed() {
  const cats = useAsync(() => activeSource().categories!(), [], 'discover:categories');
  /* Empty slug is the "all" row: `/categories` publishes it as 最新A漫 with no
     slug, and the filter endpoint reads an absent slug as "no filter". */
  const [slug, setSlug] = useState('');
  const [order, setOrder] = useState<CategoryOrder>('mr');

  const list = usePagedList<ComicSummary>(
    (page) =>
      activeSource().popular({ index: page }, { category: slug, order }).then((result) => result.items),
    `cat:${activeSource().id}:${slug}|${order}`,
    {
      /* Re-sorting re-fetches page 1 over rows that belong to the same
         category, so they stay until the new page lands. A different category
         is a different list and must clear. */
      keepItems: (previous, next) => String(previous).split('|')[0] === String(next).split('|')[0],
    },
  );
  const sentinel = useSentinel(list.loadMore, list.items.length > 0);

  const mains = useMemo(
    () => (cats.data ?? []).filter((c) => typeof c.slug === 'string' && c.slug.length > 0),
    [cats.data],
  );

  const pickCategory = (next: string) => {
    if (next === slug) return;
    setSlug(next);
    /* A new category starts at the top; without this the list collapses
       underneath a scroll position that no longer exists. */
    const body = document.querySelector('.app__body');
    if (body) body.scrollTop = 0;
  };

  if (cats.loading && !cats.data) {
    return (
      <div className="discover__head">
        <ChipSkeleton count={6} />
      </div>
    );
  }

  if (cats.error && !cats.data) {
    return (
      <StateView title="分类加载失败" detail={cats.error.message} actionLabel="重试" onAction={cats.reload} />
    );
  }

  return (
    <div className="load-fade">
      <div className="discover__bar">
        <div className="chips chips--scroll">
          <button
            className={`chip${slug === '' ? ' chip--on' : ''}`}
            onClick={() => pickCategory('')}
          >
            全部
          </button>
          {mains.map((c) => (
            <button
              key={String(c.id)}
              className={`chip${slug === String(c.slug) ? ' chip--on' : ''}`}
              onClick={() => pickCategory(String(c.slug))}
            >
              {c.name}
            </button>
          ))}
        </div>

        <div className="chips chips--scroll discover__orders">
          {ORDERS.map((o) => (
            <button
              key={o.value}
              className={`chip${order === o.value ? ' chip--on' : ''}`}
              onClick={() => setOrder(o.value)}
            >
              {o.label}
            </button>
          ))}
        </div>
      </div>

      {list.items.length === 0 ? (
        list.error ? (
          <StateView title="加载失败" detail={list.error.message} actionLabel="重试" onAction={list.retry} />
        ) : list.done ? (
          <StateView icon="library" title="这个分类还没有内容" detail="换一个分类看看" />
        ) : (
          <GridSkeleton />
        )
      ) : (
        <>
          <div className="grid">
            {list.items.map((item, i) => (
              <ComicCard key={`${item.id}-${i}`} item={item} eager={i < 6} />
            ))}
          </div>
          <div ref={sentinel} style={{ height: 1 }} />
          <ListFoot loading={list.loading} error={list.error} done={list.done} onRetry={list.retry} />
        </>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */

/**
 * `2026第267期11.27 - 11.20` → `267`.
 *
 * The feed has no separate number field; the edition number only exists inside
 * the human-readable range. Falling back to the id keeps a renamed issue from
 * rendering an empty chip.
 */
function issueNumber(issue: WeekIssue): string {
  const match = /第(\d+)期/.exec(String(issue.time ?? ''));
  return match ? match[1] : String(issue.id);
}

function WeekFeed() {
  const week = useAsync(() => activeSource().weekly!(), [], 'discover:week');
  const issues = useMemo(() => (week.data ?? []).slice(0, ISSUE_LIMIT), [week.data]);
  const [issueId, setIssueId] = useState<string>('');

  /* The first edition is the current one; nothing on screen explains why a
     chart should be empty before the user picks, so pick for them. */
  useEffect(() => {
    if (!issueId && issues.length > 0) setIssueId(String(issues[0].id));
  }, [issues, issueId]);

  /*
   * Not `useAsync`: it seeds from the previous key's state, so switching
   * editions would paint last week's twenty rows under this week's heading for
   * as long as the request takes. A chart is short enough to just clear it.
   */
  const [rows, setRows] = useState<ComicSummary[] | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [tick, setTick] = useState(0);
  const seq = useRef(0);

  useEffect(() => {
    if (!issueId) return;
    const id = ++seq.current;
    setRows(null);
    setError(null);
    activeSource()
      .weeklyAlbums!(issueId)
      .then((next: ComicSummary[]) => {
        if (id === seq.current) setRows(next);
      })
      .catch((e: Error) => {
        if (id === seq.current) setError(e);
      });
  }, [issueId, tick]);

  const retry = useCallback(() => setTick((t) => t + 1), []);

  if (week.loading && !week.data) {
    return (
      <div className="discover__head">
        <ChipSkeleton count={6} />
      </div>
    );
  }

  if (week.error && !week.data) {
    return <StateView title="榜单加载失败" detail={week.error.message} actionLabel="重试" onAction={week.reload} />;
  }

  if (issues.length === 0) {
    return <StateView icon="library" title="还没有榜单" detail="下周再来看看" />;
  }

  const current = issues.find((issue) => String(issue.id) === issueId) ?? issues[0];

  return (
    <div className="load-fade">
      <div className="discover__bar">
        <div className="chips chips--scroll">
          {issues.map((issue, index) => {
            const id = String(issue.id);
            return (
              <button
                key={id}
                className={`chip${id === issueId ? ' chip--on' : ''}`}
                onClick={() => setIssueId(id)}
              >
                {index === 0 ? '最新' : `第${issueNumber(issue)}期`}
              </button>
            );
          })}
        </div>
        {current?.time ? <div className="discover__range">{current.time}</div> : null}
      </div>

      {rows === null ? (
        error ? (
          <StateView title="榜单加载失败" detail={error.message} actionLabel="重试" onAction={retry} />
        ) : (
          <GridSkeleton count={6} />
        )
      ) : rows.length === 0 ? (
        <StateView icon="library" title="这期还没有内容" detail="换一期看看" />
      ) : (
        <div className="grid">
          {rows.map((item, i) => (
            <ComicCard key={`${item.id}-${i}`} item={item} eager={i < 6} rank={i + 1} />
          ))}
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */

/**
 * 排期：按星期看今天更新的作品。
 *
 * 接口的 `date` 是 1=周一 … 7=周日（各抓一周核对过更新日），`date=0`
 * 不是「全部」而是另一批未排期的旧作，所以这里只给星期 chips。默认选中
 * 今天；每页 40 条，带着 `pageSize: 40` 让最后一页不满时直接停下，不必
 * 为了一个空页多打一次请求。切星期和切周榜一样清空旧列表，不保留上一个
 * 星期的行。
 */
function ScheduleFeed() {
  const source = activeSource();
  const [day, setDay] = useState<number>(todayWeekday);

  const list = usePagedList<ComicSummary>(
    (page) => source.schedule!(day, { index: page }).then((result) => result.items),
    `sched:${source.id}:${day}`,
    { pageSize: 40 },
  );
  const sentinel = useSentinel(list.loadMore, list.items.length > 0);

  return (
    <div className="load-fade">
      <div className="discover__bar">
        <div className="chips chips--scroll" role="tablist" aria-label="排期星期">
          {WEEKDAYS.map((item) => (
            <button
              key={item.value}
              className={`chip${day === item.value ? ' chip--on' : ''}`}
              role="tab"
              aria-selected={day === item.value}
              onClick={() => setDay(item.value)}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      {list.items.length === 0 ? (
        list.error ? (
          <StateView title="排期加载失败" detail={list.error.message} actionLabel="重试" onAction={list.retry} />
        ) : list.done ? (
          <StateView icon="library" title="这一天还没有排期" detail="换一天看看" />
        ) : (
          <GridSkeleton />
        )
      ) : (
        <>
          <div className="grid">
            {list.items.map((item, i) => (
              <ComicCard key={`${item.id}-${i}`} item={item} eager={i < 6} />
            ))}
          </div>
          <div ref={sentinel} style={{ height: 1 }} />
          <ListFoot loading={list.loading} error={list.error} done={list.done} onRetry={list.retry} />
        </>
      )}
    </div>
  );
}
