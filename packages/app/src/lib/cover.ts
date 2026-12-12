/**
 * Cover URLs for an album id, from a screen that may have nothing else to ask
 * the API for.
 *
 * Which is why this is a hook at all: the two screens that show a cover from
 * *local* data (the history list and the "pick up where you stopped" banner)
 * can be the first thing after a cold start, before the source has answered
 * anything. They ask the source that owns the album, keyed by id, and a source
 * that needs to load something first says so by answering empty and then
 * announcing the URL.
 */

import { useMemo } from 'react';
import { coverFor } from './source';

/**
 * Cover candidates for an album, from local data.
 *
 * `source` is the one the album belongs to. Omitting it means the active
 * source, which is right for anything painted from a live response — those
 * cards came from that source in the first place. It matters for the rows that
 * outlive a session: history, follows and downloads are keyed by source, and
 * an album 12345 in a second source is a different book than the default
 * source's 12345, so the cover has to be asked for from the right one.
 */
export function useAlbumCover(albumId: string, slot = 0, source?: string): string[] {
  /* A source that resolves its covers asynchronously (a script source) shows
     a placeholder first and tells the card when the URL arrives; the card
     re-renders on that event, so this hook has nothing to wait for. */
  return useMemo(() => coverFor({ id: albumId, name: '', source }, slot), [albumId, slot, source]);
}
