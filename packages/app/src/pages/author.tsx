/**
 * One author's shelf.
 *
 * A name is not a query: the detail page used to print the author list as inert
 * text, so "what else did this person draw" meant retyping the name into the
 * search tab and scrolling past everything that merely mentioned it. The chip
 * here opens a page that has already done that work.
 *
 * The list is a scan rather than a page count — see `useAuthorAlbums` — so the
 * subtitle reports how many albums have been confirmed instead of a server
 * total that counts LIKE matches by other people.
 */

import { useAuthorAlbums } from '../lib/useAuthorAlbums';
import { useSentinel } from '../lib/useSentinel';
import { goBack } from '../lib/router';
import { ComicCard, GridSkeleton, Icon, ListFoot, StateView } from '../components/ui';

export function AuthorPage({ author }: { author: string }) {
  const list = useAuthorAlbums(author);
  const sentinel = useSentinel(list.loadMore, list.items.length > 0);

  return (
    <>
      <div className="topbar">
        <button
          className="iconbtn"
          /* A cold deep link has nothing behind it; landing on a search for the
             same name is at least a page that explains where they came from. */
          onClick={() => goBack({ name: 'search', q: author })}
          aria-label="返回"
        >
          <Icon name="back" size={22} />
        </button>
        <div className="topbar__title">{author}</div>
      </div>

      {list.items.length === 0 ? (
        list.error ? (
          <StateView title="作者页加载失败" detail={list.error.message} actionLabel="重试" onAction={list.retry} />
        ) : list.done ? (
          /* The name exists as a keyword but credits nobody: usually a title
             the user half-remembers, or a pen name written differently. */
          <StateView icon="search" title="没有找到这位作者的作品" detail="同名不同人很常见，可以回搜索页确认一下" />
        ) : (
          <GridSkeleton />
        )
      ) : (
        <div className="load-fade">
          <div className="author__meta">
            {list.done ? `共 ${list.items.length} 部作品` : `已找到 ${list.items.length} 部`}
          </div>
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
