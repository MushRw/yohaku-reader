/**
 * Cover URLs for an album id, from a screen that may have nothing else to ask
 * the API for.
 *
 * `coverSources` builds the URL on `img_host`, and `img_host` only exists once
 * `/setting` has answered. That is fine for a grid of cards — the cards are
 * painted from an API response, so the host is already known — but the two
 * screens that show a cover from *local* data (the history list and the
 * "pick up where you stopped" banner) can be the first thing after a cold
 * start. There the client answers with no candidates at all and the cover
 * silently never appears.
 *
 * So: if the list comes back empty, ask for the settings once and rebuild when
 * they land. Offline it stays empty, and a later visit tries again.
 */

import { useEffect, useMemo, useState } from 'react';
import { api } from './store';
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
  const [ready, setReady] = useState(false);
  const sources = useMemo(
    () => coverFor({ id: albumId, name: '', source }, slot),
    [albumId, ready, slot, source],
  );

  useEffect(() => {
    if (sources.length > 0 || ready) return;
    let alive = true;
    void api.client
      .ensureReady()
      .catch(() => {
        /* offline: no cover this time */
      })
      .then(() => {
        if (alive) setReady(true);
      });
    return () => {
      alive = false;
    };
  }, [ready, sources]);

  return sources;
}
