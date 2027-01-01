/**
 * One source's catalogue.
 *
 * OPDS paginates by link, not by page number: the feed hands back a `next`
 * URL and expects it to be followed verbatim. `usePagedList` still speaks
 * numbers, so this page keeps the URLs it has been given and translates: page
 * N means "follow the cursor page N-1 returned". A feed without `next` ends
 * the list, which is exactly what an empty page would have said.
 */

import { useMemo, useRef } from 'react';
import { getSource, type Source } from '@yecomic/source';
import type { ComicSummary } from '@yecomic/source';
import { ComicCard, GridSkeleton, Icon, ListFoot, StateView } from '../components/ui';
import { usePagedList } from '../lib/usePagedList';
import { useSentinel } from '../lib/useSentinel';
import { navigate } from '../lib/router';

export function SourcePage({ id }: { id: string }) {
  const source = getSource(id);

  if (!source) {
    return (
      <>
        <BackBar title="图源" />
        <StateView
          icon="search"
          title="这个图源不存在"
          detail="可能已被删除，回到设置里重新添加"
          actionLabel="回到设置"
          onAction={() => navigate({ name: 'settings' }, true)}
        />
      </>
    );
  }

  return <SourceFeed source={source} />;
}

function BackBar({ title }: { title: string }) {
  return (
    <div className="topbar">
      <button className="chip chip--icon" onClick={() => navigate({ name: 'settings' }, true)} aria-label="返回">
        <Icon name="back" size={14} strokeWidth={2.2} />
        图源
      </button>
      <div className="topbar__title">{title}</div>
    </div>
  );
}

function SourceFeed({ source }: { source: Source }) {
  /* The cursor each page returned, indexed by the page that produced it. Reset
     with the list because a different source is a different feed. */
  const cursors = useRef<string[]>([]);

  const list = usePagedList<ComicSummary>(
    async (page) => {
      const cursor = page <= 1 ? undefined : cursors.current[page - 1];
      /* No cursor for a page beyond the first means the previous feed had no
         `next`: the list is over. Without this the fallback reloads the root
         feed and the grid scrolls forever. */
      if (page > 1 && !cursor) return [];
      const result = await source.latest({ index: page, cursor });
      if (result.next) cursors.current[page] = result.next;
      return result.items;
    },
    `source:${source.id}`,
  );
  const sentinel = useSentinel(list.loadMore, list.items.length > 0);
  const title = useMemo(() => source.name, [source]);

  return (
    <>
      <BackBar title={title} />
      {list.items.length > 0 ? (
        <>
          <div className="grid">
            {list.items.map((item, i) => (
              <ComicCard key={`${item.id}-${i}`} item={item} eager={i < 6} />
            ))}
          </div>
          <div ref={sentinel} style={{ height: 1 }} />
          <ListFoot loading={list.loading} error={list.error} done={list.done} onRetry={list.retry} />
        </>
      ) : list.error ? (
        <StateView title="加载失败" detail={list.error.message} actionLabel="重试" onAction={list.retry} />
      ) : !list.done ? (
        <GridSkeleton />
      ) : (
        <StateView icon="search" title="这个图源没有内容" detail="检查地址是不是 catalogue 入口" />
      )}
    </>
  );
}
