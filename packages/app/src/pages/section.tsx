/**
 * One home section, in full.
 *
 * The "更多" link on the home feed used to open the search tab with no query —
 * landing the user on an empty search page, or worse, on whatever they had
 * searched the week before. The promote feed ships a stable id per section and
 * the API already has a paged endpoint for it, so the link now goes somewhere
 * that actually lists the section.
 */

import type { ComicSummary } from '@yecomic/source';
import { activeSource } from '../lib/active';
import { usePagedList } from '../lib/usePagedList';
import { useSentinel } from '../lib/useSentinel';
import { goBack } from '../lib/router';
import { ComicCard, GridSkeleton, Icon, ListFoot, StateView } from '../components/ui';

export function SectionPage({ id, title }: { id: string; title?: string }) {
  const owner = activeSource();
  /* A section id belongs to one source's curation. Reaching this route on a
     source that does not publish sections answers with an empty list rather
     than a TypeError from calling an absent method. */
  const list = usePagedList<ComicSummary>(
    (page) => (owner.promoteList ? owner.promoteList(id, page) : Promise.resolve([])),
    `section:${owner.id}:${id}`,
  );
  const sentinel = useSentinel(list.loadMore, list.items.length > 0);

  return (
    <>
      <div className="topbar">
        <button className="iconbtn" onClick={() => goBack({ name: 'home' })} aria-label="返回">
          <Icon name="back" size={22} />
        </button>
        <div className="topbar__title">{title || '板块'}</div>
      </div>

      {list.items.length === 0 ? (
        list.error ? (
          <StateView title="板块加载失败" detail={list.error.message} actionLabel="重试" onAction={list.retry} />
        ) : list.done ? (
          <StateView icon="library" title="这个板块还没有内容" detail="过一会儿再来看看" />
        ) : (
          <GridSkeleton />
        )
      ) : (
        <div className="load-fade">
          <div className="grid">
            {list.items.map((item, i) => (
              <ComicCard key={`${item.id}-${i}`} item={item} eager={i < 6} />
            ))}
          </div>
          <div ref={sentinel} style={{ height: 1 }} />
          <ListFoot loading={list.loading} error={list.error} done={list.done} onRetry={list.retry} />
        </div>
      )}
    </>
  );
}
