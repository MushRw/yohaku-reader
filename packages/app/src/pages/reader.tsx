/**
 * Full-screen reader.
 *
 * Two things drive the design:
 *  1. Pages are reassembled from shuffled strips, which must happen on a
 *     canvas — so the raw file can never be shown directly.
 *  2. A long chapter cannot keep every decoded bitmap alive, so canvases are
 *     released once they leave the preload window.
 *
 * The reading surface is keyed by chapter id, so switching chapters remounts it
 * and every piece of per-chapter state (scroll, restore flag, scrub, sheets)
 * starts clean instead of leaking across chapters.
 */

import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
} from 'react';
import type { ComicSummary, ReadPayload } from '@yecomic/source';
import type { SourcedChapter } from '@yecomic/source';
import type { Source } from '@yecomic/source';
import { needsDescramble, pageKeyFromPath, segmentCount } from '@yecomic/source';
import { useApp } from '../lib/store';
import {
  progressKey as pageKeyOf,
  readPageProgress,
  writePageProgress,
} from '../lib/keys';
import { isSourceGone, pageSources, routeSource, SourceGoneError } from '../lib/source';
import { useAsync } from '../lib/useAsync';
import { useInView } from '../lib/useInView';
import { recordRecent } from '../lib/recent';
import {
  cancelDownload,
  downloadChapter,
  downloadSeries,
  formatBytes,
  noteForegroundWait,
  noteReadingChapter,
  prefetchWindow,
  promoteChapter,
  readChapter,
  readLocalPayload,
  removeChapter,
  restartDownload,
  subscribeChapters,
  useDownloadTasks,
  useOfflinePageUrl,
  useOfflineStatuses,
  type OfflineChapter,
} from '../lib/offline';
import { ratioFor, rememberRatio } from '../lib/pageGeometry';
import { preconnectImages } from '../lib/preconnect';
import { imageStallMs, noteImageLoaded } from '../lib/imageTiming';
import { noteImageFail, noteImageOk, noteImageSlow } from '../lib/imageMirrors';
import { getPrefs, setPref, usePrefs, ZOOM_MAX } from '../lib/prefs';
import { useKeepAwake } from '../lib/keepAwake';
import { readCache, writeCache } from '../lib/staleCache';
import { goBack, navigate, srcParam } from '../lib/router';
import { registerBackHandler } from '../lib/backButton';
import { ActionSheet, Icon } from '../components/ui';

/*
 * Cross-chapter warm-up.
 *
 * Reading a chapter to its end and tapping "下一章" used to cost a full
 * round-trip for the payload *plus* the first page's bytes — three or four
 * seconds of "加载中…" right at the moment the user is most engaged. A page
 * file is ~200 KB and the CDN answers one request at a time per connection, so
 * the image is the expensive half; the payload alone is worth little.
 *
 * Both are fetched a few pages before the end instead, which is exactly when
 * the user is most likely to continue. `warmed` keeps a fling near the end from
 * queueing the same chapter over and over; a failed attempt is removed again so
 * a later chapter visit can retry.
 */
const WARM_WINDOW_PAGES = 5;
const WARM_IMAGE_COUNT = 2;
const warmed = new Set<string>();

async function warmChapter(origin: Source, id: string): Promise<void> {
  const key = `${origin.id}:${id}`;
  if (warmed.has(key)) return;
  warmed.add(key);
  try {
    let payload: ReadPayload | null = await readLocalPayload(id, true, origin.id);
    if (!payload) {
      /* Keyed by source as well as id: the same chapter number is a different
         document in every library, and a cached payload from one would be
         drawn against the images of another. */
      payload = readCache<ReadPayload>(`read:${origin.id}:${id}`) ?? null;
      if (!payload) {
        payload = (await origin.pages(id)).payload;
        writeCache(`read:${origin.id}:${id}`, payload);
      }
    }

    const pages = payload.images ?? [];
    await Promise.all(
      pages.slice(0, WARM_IMAGE_COUNT).map((page) => {
        const url = pageSources(page.image)[0];
        if (!url) return Promise.resolve();
        /* A plain Image() writes into the same HTTP cache the reader reads
           from, so the first page renders from disk when it is opened. */
        return new Promise<void>((resolve) => {
          const img = new Image();
          img.decoding = 'async';
          img.onload = () => resolve();
          img.onerror = () => resolve();
          img.src = url;
        });
      }),
    );
  } catch {
    /* Warm-up is best-effort: never surface an error for a chapter the user
       has not asked for. */
    warmed.delete(id);
  }
}

/*
 * How far outside the viewport a page begins downloading.
 *
 * The window is measured in pages and the page height comes from the first
 * page box actually on screen (see `pagePx` in the reader), because a page is
 * as tall as the column is wide — a phone page and a desktop page differ by
 * several hundred pixels for the same "three pages ahead".
 *
 * Grounded in the test device: 1080×1920 at density 280 is 617×1097 CSS px,
 * and with the CDN's real 0.6967 page ratio one page is 886 px tall — so a
 * screen ≈ 1.24 pages. A page file measures ~198 KB and takes ~1.3 s to
 * arrive, while a comfortable downward scroll eats one screen per ~0.8 s.
 * Hiding the download therefore needs ≈1.6 screens of runway: two screens
 * leaves headroom for a fling without queueing so many requests that the page
 * you are about to look at waits behind them.
 *
 * Backwards is cheaper. People return a page at a time rather than a chapter,
 * and those bytes are already in the HTTP cache (the CDN sends
 * `max-age=315360000`), so one page is plenty — spending the difference on
 * the direction actually being read is the whole point of the asymmetry. That
 * half of the window is fixed; the setting only moves the forward edge.
 *
 * Budget note: a mounted page holds a full-size canvas (780×1120×4 B ≈ 3.3 MB
 * on a phone at dpr 2, 4.4 MB on desktop), and that is the one layer the
 * browser will not reclaim. Fetching is therefore no longer what caps the
 * window — painting is, and painting happens in `paintWindowMargin` (±2 pages),
 * which keeps a fling at 9 bitmaps / 30 MB where the old shared window peaked
 * at 22 / 73 MB. So the forward window can be as long as the setting allows
 * without costing memory; `readAhead` only decides how early the bytes arrive.
 */
const PRELOAD_BEHIND_PAGES = 1;
/** Page height before the first page box has been measured, in px. */
const PAGE_FALLBACK_PX = 886;

/*
 * How long the first screen may hold the preload window shut.
 *
 * A page is ~199 KB and one CDN socket moves 60–90 KB/s, so the hero page
 * alone is a few seconds. Holding the window for that long buys back
 * everything the preload used to cost the first screen; holding it longer
 * means the hero is not merely slow but broken, and the rest of the chapter
 * should be allowed to try anyway. Hence a ceiling, not a timer on the
 * normal path — `ChapterSurface` opens the gate the moment the hero has its
 * bytes.
 */
const HERO_GATE_MS = 6_000;

/*
 * How long the page has to stay put before it is worth caching the pages after
 * it.
 *
 * The window follows `current`, and `current` changes on every scroll frame. A
 * fling crosses thirty pages; without a pause that is thirty windows queued to
 * fetch four pages each, almost all of them stale by the time the queue reaches
 * them. Long enough that a stop is a decision, short enough that a reader who
 * pauses to look at a panel has the next pages by the time they move.
 */
const CACHE_SETTLE_MS = 650;

/*
 * How many pages may be fetching at once, once the first screen is up.
 *
 * The gate above stops the window from opening before the hero has its bytes,
 * but the instant it opened the entire window asked for a `src` in the same
 * frame — six requests for one screen, all sharing a 60–90 KB/s socket, so the
 * page the reader was about to turn to finished last. Slots fix the order:
 * nearest page first, and only a few at a time so the queue keeps moving.
 *
 * Three is where both use cases pass. Two is gentler on a slow link but cannot
 * keep up with a reader who skims — measured at 0.8 pages a second, it left
 * four of eighteen pages still loading when they scrolled past, where the
 * unbounded window left one. Three matches that and still cuts the opening
 * burst from six requests to one. Above three, the pages on screen are back to
 * sharing a socket between them for no gain.
 */
const PRELOAD_SLOTS = 3;

/*
 * How much longer a page away from the viewport may take before its mirror is
 * considered dead.
 *
 * The stall deadline cannot tell a host that accepted the connection and then
 * went quiet from a link that is simply busy, and a half-downloaded preload
 * page looks exactly like a dead one. Walking to the next mirror throws away
 * everything the first one delivered, so a page that was merely slow gets
 * restarted — and after a couple of those it fails outright. Four times the
 * usual deadline is long enough for a page nobody is waiting on to finish at
 * its own pace, and still bounds the case of a host that has gone silent.
 */
const PRELOAD_STALL_FACTOR = 4;

/**
 * Hands out a fixed number of concurrent image requests, nearest page first.
 *
 * A slot is held from the moment a page may set `src` until its request
 * settles, so the count describes the network rather than the intent. Waiting
 * pages are ordered by a live distance instead of a captured one: the reader
 * scrolls while they wait, and the page that just became "next" has to be
 * able to cut in front of one that is now three screens away.
 */
class LoadGate {
  private active = 0;
  private waiting: Array<{ order: () => number; grant: () => void }> = [];

  constructor(private readonly limit: number) {}

  /**
   * Queue for a slot. The returned function withdraws the request — a no-op
   * once the slot has been handed over, which `release` covers.
   */
  ask(order: () => number, grant: () => void): () => void {
    const waiter = { order, grant };
    this.waiting.push(waiter);
    this.pump();
    return () => {
      const at = this.waiting.indexOf(waiter);
      if (at >= 0) this.waiting.splice(at, 1);
    };
  }

  /** A settled request gives its slot back to the queue. */
  release(): void {
    if (this.active > 0) this.active -= 1;
    this.pump();
  }

  private pump(): void {
    if (!this.waiting.length) return;
    this.waiting.sort((a, b) => a.order() - b.order());
    while (this.active < this.limit && this.waiting.length) {
      this.active += 1;
      this.waiting.shift()?.grant();
    }
  }
}

/**
 * Holds one of the gate's slots while a page is trying to get its bytes.
 *
 * `want` says the page has a request to make; `release` is called where that
 * request settles. Keeping the two apart is what stops an ordinary re-render —
 * a new hero index, a new mirror candidate — from handing the slot back while
 * the request it was granted for is still running.
 */
function useLoadSlot(gate: LoadGate, want: boolean, order: () => number) {
  const [held, setHeld] = useState(false);
  const heldRef = useRef(false);
  /* The distance changes with every scroll; reading it through a ref keeps the
     queue's ordering fresh without re-asking (and losing) a place each time. */
  const orderRef = useRef(order);
  orderRef.current = order;

  useEffect(() => {
    if (!want || heldRef.current) return;
    return gate.ask(
      () => orderRef.current(),
      () => {
        heldRef.current = true;
        setHeld(true);
      },
    );
  }, [gate, want]);

  const release = useCallback(() => {
    if (!heldRef.current) return;
    heldRef.current = false;
    setHeld(false);
    gate.release();
  }, [gate]);

  /* Nothing may keep a slot past unmount, or the chapter slowly starves. */
  useEffect(
    () => () => {
      if (!heldRef.current) return;
      heldRef.current = false;
      gate.release();
    },
    [gate],
  );

  return { held, release };
}

/*
 * How long one mirror gets before a second line is opened for the same page.
 *
 * An unreachable host fails fast (TLS reset, DNS, 5xx) and `onerror` walks to
 * the next candidate on its own. The failure that actually strands a chapter
 * is the quiet one: the socket opens, the first packets arrive, and then
 * nothing — no error, no load, no timeout of our own. The page stays a grey
 * shimmer between two finished pages, and because the preload window is only
 * a few pages, the reader can scroll past it before anything would retry.
 *
 * The ceiling is no longer a constant. `api.imageStallMs()` derives it from
 * the mirror's own median page time (×2.5, clamped to 2.5–8 s), because one
 * fixed number cannot serve both a 1 s link and a 3G phone: 4 s is generous on
 * the first and still too eager on the second, where every page would be
 * declared late and the rotation would churn.
 */

/*
 * Budget for opening a second connection.
 *
 * A hedge is one extra download of a page that was going to arrive anyway, so
 * it has to stay a minority behaviour. Tokens accrue with every page the
 * chapter actually delivers and are spent one per race; three at the cap means
 * a burst of three bad pages is survivable, while a chapter that keeps needing
 * races settles at roughly one in four pages.
 *
 * The CDN throttles each connection to 60–90 KB/s, so two connections really
 * do add throughput here — this is not the usual "parallel requests steal from
 * each other" case. It is still bounded, because a page that is merely slow is
 * cheaper to wait for than to fetch twice.
 */
const HEDGE_TOKENS_START = 2;
const HEDGE_TOKENS_MAX = 3;
const HEDGE_TOKEN_PER_PAGE = 0.25;
const HEDGE_TOKEN_COST = 1;

/*
 * How long the end of a chapter waits before taking the reader into the next
 * one, when that is switched on.
 *
 * Three seconds is long enough to notice and undo, short enough that a serial
 * reader does not have to sit through it. The countdown only starts when the
 * reader is actually at the bottom, and any scroll away cancels it.
 */
const AUTO_NEXT_SECONDS = 3;

/*
 * Escape and the Android back gesture both leave the reader. `goBack` walks the
 * history stack when this session pushed something — that returns the user to
 * wherever they came from — and falls back to the album page on a cold deep
 * link, which has nothing behind it.
 */

/** IntersectionObserver margins run top / right / bottom / left. */
function preloadMargin(dir: 'down' | 'up', pagePx: number, aheadPages: number): string {
  const ahead = Math.round(pagePx * aheadPages);
  const behind = Math.round(pagePx * PRELOAD_BEHIND_PAGES);
  return dir === 'down'
    ? `${behind}px 0px ${ahead}px 0px`
    : `${ahead}px 0px ${behind}px 0px`;
}

/*
 * The window in which a page is *painted*, which is not the window in which it
 * is *fetched*.
 *
 * Those two used to be the same `inView`, so raising `readAhead` to 10 pages
 * also held 12 full-size canvases at once: 40 MB on a phone, 53 MB on desktop,
 * and a canvas is the one layer the browser will not reclaim (the bytes sit in
 * the HTTP cache and the decoded bitmap in the image cache, both evictable;
 * this buffer is not).
 *
 * Fetching early is cheap — it is one more request whose bytes are already
 * going to the disk cache. Painting early is what costs memory, and it only
 * has to be early enough to beat the thumb: two pages is roughly one and a
 * half screens, so a fling still lands on a page that is already assembled.
 */
const PAINT_AHEAD_PAGES = 2;

/*
 * How many page boxes are sampled to decide what "one page" is worth in pixels.
 *
 * Both windows are counted in pages and IntersectionObserver counts in pixels,
 * so this measurement decides how much runway they actually buy. It cannot be
 * page one's height: chapters routinely open on a wide spread — a 1672×1200
 * scan ahead of 1200×1722 ones — and that single page would size the window at
 * a third of what the rest of the chapter needs, which is exactly the case
 * where preloading looks like it is doing nothing. One odd page is normal; the
 * median of the first several is what a page is.
 */
const PAGE_SAMPLE = 8;

function paintWindowMargin(pagePx: number): string {
  const edge = Math.round(pagePx * PAINT_AHEAD_PAGES);
  return `${edge}px 0px ${edge}px 0px`;
}

/** Shared by every page of one chapter; see the token note above. */
interface HedgeBudget {
  tokens: number;
}

/**
 * A mutable ref, spelled structurally.
 *
 * `RefObject<T>` in this version of the React types carries `T | null`, which
 * would push a null check into every token read for a box the parent always
 * creates with a value.
 */
interface RefBox<T> {
  current: T;
}

/**
 * Whether a page is inside the visible part of the reader right now.
 *
 * `useInView` answers a different question: it is true anywhere inside the
 * preload margin, which is several screens tall. A second connection is only
 * worth opening for a page the reader is actually looking at — for a page four
 * screens ahead it would just take bandwidth from the pages in between.
 */
function isOnScreen(el: HTMLElement | null, frame: HTMLElement | null): boolean {
  if (!el || !el.isConnected) return false;
  const box = el.getBoundingClientRect();
  const area = frame ? frame.getBoundingClientRect() : null;
  const top = area ? area.top : 0;
  const bottom = area ? area.bottom : window.innerHeight;
  /* A sliver counts as off screen: the next page has already taken over. */
  return box.bottom > top + 8 && box.top < bottom - 8;
}

/**
 * One keyboard turn, alive across frames.
 *
 * `shift` is the accumulated height change of pages *above* the viewport
 * during this turn. Those pages leave the reader's view but still move every
 * target below them; `shiftAbove` adds the delta here the moment a bitmap
 * decodes, so the animation's coordinate frame follows the layout instead of
 * snapping the page back to where the destination used to be.
 */
interface TurnSlot {
  raf: number;
  /** When the latest key press asked for a turn; a repeat within 600 ms continues from `target`. */
  at: number;
  /** When the current easing segment started (a re-anchor starts a new one). */
  started: number;
  duration: number;
  /** Where the turn is heading in scrollTop coordinates, kept current. */
  target: number;
  /** Start of the current segment in layout-shift-free coordinates. */
  from: number;
  /**
   * Destination for a plain screen step (no page edge in reach), in the same
   * shift-free coordinates: layout above the viewport moves the page and the
   * view together, so the logical destination does not move.
   */
  logicalTo: number;
  /** Page whose top is the destination, or -1 for a screen step. */
  edge: number;
  /** Logical goal written on the previous frame; a change means the layout moved under the curve. */
  logicalGoal: number;
  shift: number;
}

const TURN_SLOT: TurnSlot = {
  raf: 0,
  at: 0,
  started: 0,
  duration: 0,
  target: -1,
  from: 0,
  logicalTo: 0,
  edge: -1,
  logicalGoal: 0,
  shift: 0,
};

/**
 * Animate one page turn to an edge (or screen step) over a short ease-out.
 *
 * `scroll-behavior: smooth` would be one line, but its duration and curve are
 * browser-defined and read as sluggish next to the rest of the UI's motion.
 * Owning it also lets the destination be resolved live on every frame: pages
 * above the viewport settle from their placeholder height to their real one
 * while a turn is under way, and a fixed pixel target calculated before that
 * lands in the wrong place (or, worse, the layout jump drags the page
 * backwards mid-motion).
 *
 * Two coordinate systems keep the motion honest:
 *  - `shift` moves with pages above the viewport. Content under the reader
 *    stays put because both scrollTop and the destination move by the same
 *    amount.
 *  - `from`..`logicalGoal` is the ease in coordinates without that shift. If
 *    the logical goal itself changes mid-flight (a page between the viewport
 *    and the target changed height), the ease restarts from the current
 *    position instead of jumping to the new interpolated point.
 */
function animateTurn(
  el: HTMLElement,
  slot: TurnSlot,
  opts: {
    from: number;
    /** Page index to land on, or -1 for a plain screen step. */
    edge: number;
    /** For a screen step: the destination in shift-free coordinates. */
    logicalTo: number;
    nodes: Array<HTMLDivElement | null>;
    onDone?: () => void;
  },
): void {
  cancelAnimationFrame(slot.raf);
  const { edge, nodes } = opts;
  const clamp = (value: number) =>
    Math.max(0, Math.min(Math.max(0, el.scrollHeight - el.clientHeight), value));

  slot.at = performance.now();
  slot.started = slot.at;
  slot.shift = 0;
  slot.from = opts.from;
  slot.logicalTo = opts.logicalTo;
  slot.edge = edge;

  const initialGoal = edge >= 0 ? (nodes[edge]?.offsetTop ?? slot.logicalTo) : slot.logicalTo;
  slot.target = clamp(initialGoal);
  slot.logicalGoal = slot.target;

  const distance = Math.abs(slot.target - opts.from);
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduced || distance < 2) {
    el.scrollTop = slot.target;
    slot.raf = 0;
    opts.onDone?.();
    return;
  }

  /* Longer travel gets a little more time: a full turn should feel deliberate,
     a small nudge should not crawl. */
  slot.duration = Math.min(420, 190 + distance * 0.22);

  const tick = (now: number) => {
    const max = Math.max(0, el.scrollHeight - el.clientHeight);
    const rawGoal = edge >= 0 ? (nodes[edge]?.offsetTop ?? slot.target) : slot.logicalTo + slot.shift;
    const goal = Math.max(0, Math.min(max, rawGoal));
    const logicalGoal = goal - slot.shift;

    if (Math.abs(logicalGoal - slot.logicalGoal) > 0.5) {
      /* The layout moved the endpoint itself. Start a fresh ease where the
         reader is; moving them to the new interpolated point on this frame
         would read as a jump. */
      slot.from = el.scrollTop - slot.shift;
      slot.started = now;
    }
    slot.logicalGoal = logicalGoal;
    slot.target = goal;

    const progress = Math.min(1, (now - slot.started) / slot.duration);
    const eased = 1 - Math.pow(1 - progress, 3);
    el.scrollTop = slot.from + (logicalGoal - slot.from) * eased + slot.shift;
    if (progress < 1) {
      slot.raf = requestAnimationFrame(tick);
      return;
    }
    slot.raf = 0;
    opts.onDone?.();
  };
  slot.raf = requestAnimationFrame(tick);
}

export function ReaderPage({ id, src }: { id: string; src?: string }) {
  /* Everything below — payload, chapter list, progress, cache keys — belongs to
     the source named in the route. A reader opened from a library must not ask
     the default source to decrypt the id it was given. */
  const origin = routeSource(src);
  /* The screen timeout is 30 s by default, which is shorter than one page. */
  useKeepAwake();


  /*
   * Downloaded chapters never touch the network: the payload is rebuilt from
   * IndexedDB, which is both instant and the only thing that works offline.
   *
   * A half-finished download is served the same way, and this is the case that
   * used to get nothing out of it. `readLocalPayload` insists on a complete
   * chapter by default, so a record with 20 of 44 pages was treated as absent:
   * the reader asked the server for the payload and then fetched all 44 pages
   * over the network, including the 20 sitting on disk. Per-page lookup already
   * covers the gap — a page with no blob sets `missing` and falls back to its
   * mirror — so the record's own page list is enough to start from.
   */
  const read = useAsync<{ payload: ReadPayload; offline: boolean; fetchable: boolean }>(
    async () => {
      const local = await readLocalPayload(id, true, origin.id);
      if (local) return { payload: local, offline: true, fetchable: false };
      const partial = await readLocalPayload(id, false, origin.id);
      if (partial) return { payload: partial, offline: true, fetchable: true };
      /* A warmed chapter (see `warmChapter`) is already here. */
      const warm = readCache<ReadPayload>(`read:${origin.id}:${id}`);
      if (warm) return { payload: warm, offline: false, fetchable: true };
      const payload = (await origin.pages(id)).payload;
      writeCache(`read:${origin.id}:${id}`, payload);
      return { payload, offline: false, fetchable: true };
    },
    [id, origin.id],
  );

  /* The chapter list is what makes "next chapter" possible; a failure here
     must not take the reader down with it.
     `chapters()` takes the ALBUM id while the route carries a CHAPTER id, so
     the album id only arrives with the payload (`series_id`; some sources let
     the first chapter id double as the album id, so `payload.id` is the
     fallback). Asking with the chapter id happened to work for the site
     source, whose /chapter endpoint accepts both, and 404s on a source that
     only serves /manga/<id>/feed. */
  const chapterAlbum = read.data
    ? String(read.data.payload.series_id ?? read.data.payload.id ?? id)
    : '';
  const chapter = useAsync<SourcedChapter[]>(
    () => (chapterAlbum ? origin.chapters(chapterAlbum).catch(() => []) : Promise.resolve([])),
    [chapterAlbum],
  );

  /*
   * One request at a time until the reader can see something.
   *
   * Every page the reader asks for early is an `<img src>`, and a `src` is a
   * request that cannot be taken back or demoted. Entering a chapter used to
   * fire the hero page and the whole preload window together — five requests
   * for the one screen being looked at — so the hero queued behind its own
   * preload. On a throttled link that was not a rounding error: the first
   * screen waited on downloads nobody had asked to see. Nothing in the window
   * gets a `src` until the hero has its bytes; `ChapterSurface` reports that
   * through `heroDone`, and `HERO_GATE_MS` is the escape hatch for a hero
   * that never arrives.
   */
  /*
   * The moment the payload names its hosts, open connections to them.
   *
   * This used to fire on mount against a client that knew the CDN by name; the
   * source knows instead, and the payload is where it says. The first page is
   * still gated on its own bytes, so the handshake lands while the reader is
   * looking at the page it just asked for.
   */
  useEffect(() => {
    const pages = read.data?.payload.images;
    if (!pages || pages.length === 0) return;
    preconnectImages(pages.slice(0, 4).map((page) => page.image));
  }, [read.data]);

  const [firstScreen, setFirstScreen] = useState(false);
  const heroDone = useCallback(() => setFirstScreen(true), []);
  useEffect(() => {
    /* The clock starts with the payload, not with the screen: a chapter that
       takes twelve seconds to load has spent the gate's patience before it
       even had a page to show. */
    if (firstScreen || !read.data) return;
    const timer = window.setTimeout(() => setFirstScreen(true), HERO_GATE_MS);
    return () => window.clearTimeout(timer);
  }, [firstScreen, read.data]);

  /* Nothing to go back to with a chapter id in hand: `detail` wants an album
     id. `goBack` still pops the history entry that led here, so this fallback
     only matters when the reader was opened cold (a link, a reload). */
  const back = useCallback(() => goBack({ name: 'home' }), []);

  const pending = !read.data && !read.error;

  /*
   * A request can legitimately run for 14 s. Six seconds is where waiting
   * stops feeling like loading and starts feeling like a freeze, so that is
   * where the screen admits it and offers a way out.
   */
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!pending) {
      setSlow(false);
      return;
    }
    const timer = window.setTimeout(() => setSlow(true), 6_000);
    return () => window.clearTimeout(timer);
  }, [pending]);

  /*
   * Leaving before the payload exists.
   *
   * `ChapterSurface` owns back and Escape once it mounts, but it cannot mount
   * without the payload — so during a 14-second request the screen had no exit
   * at all: no button, no gesture (nothing registered yet), no Escape. This
   * covers exactly that window and unregisters the moment the surface takes
   * over, so the two never both claim the button.
   */
  useEffect(() => {
    if (!pending && !read.error) return;

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      back();
    };

    window.addEventListener('keydown', onKeyDown);
    const unregister = registerBackHandler(() => {
      back();
      return true;
    });
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      unregister();
    };
  }, [pending, read.error, back]);

  if (read.error) {
    return (
      <ReaderGate
        title="章节加载失败"
        detail={describeLoadFailure(read.error)}
        onBack={back}
        actions={[
          { label: '重试', primary: true, onSelect: read.reload },
          { label: '返回', onSelect: back },
        ]}
      />
    );
  }

  if (!read.data) {
    return (
      <ReaderGate
        title={slow ? '加载得比平时久' : '正在加载章节…'}
        detail={slow ? '网络可能不太稳定，可以再等等，或者先退出去' : undefined}
        busy
        onBack={back}
        actions={
          slow
            ? [
                { label: '重试', primary: true, onSelect: read.reload },
                { label: '返回', onSelect: back },
              ]
            : undefined
        }
      />
    );
  }

  const series = chapter.data ?? [];

  return (
    <ChapterSurface
      key={String(read.data.payload.id)}
      data={read.data.payload}
      /* A removed source cannot answer, so nothing here may reach for the
         network: whatever is on disk is the whole chapter. */
      fetchable={read.data.fetchable && !isSourceGone(origin)}
      series={series}
      reload={read.reload}
      firstScreen={firstScreen}
      heroDone={heroDone}
      origin={origin}
    />
  );
}

/* ------------------------------------------------------------------ */
/* One chapter                                                         */
/* ------------------------------------------------------------------ */

/**
 * The chapter screen before there is a chapter.
 *
 * Loading used to be the word 加载中 on a blank page — no back button, no
 * gesture, no Escape, during a request that is allowed to take 14 seconds. So
 * "it feels stuck" was not an impression: there genuinely was no way out. This
 * renders the reader's own chrome instead, which makes leaving a single tap,
 * and only offers "retry" once waiting has gone on long enough to look frozen.
 */
function ReaderGate({
  title,
  detail,
  busy = false,
  actions,
  onBack,
}: {
  title: string;
  detail?: string;
  /** Animate the placeholder — only while a request is actually in flight. */
  busy?: boolean;
  actions?: Array<{ label: string; primary?: boolean; onSelect: () => void }>;
  onBack: () => void;
}) {
  return (
    <div className="reader">
      <div className="reader__top">
        <button className="iconbtn" onClick={onBack} aria-label="返回（Esc）">
          <Icon name="back" size={22} />
        </button>
        <div className="reader__top-title">{title}</div>
      </div>

      <div className="reader__gate">
        <div
          className={`reader__gate-page${busy ? ' reader__gate-page--live' : ''}`}
          aria-hidden="true"
        />
        <div className="reader__gate-title">{title}</div>
        {detail ? <div className="reader__gate-sub">{detail}</div> : null}
        {actions ? (
          <div className="reader__gate-actions">
            {actions.map((action) => (
              <button
                key={action.label}
                className={`btn${action.primary ? ' btn--primary' : ''}`}
                onClick={action.onSelect}
              >
                {action.label}
              </button>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}

/**
 * Why a chapter could not be opened.
 *
 * With an offline copy the reader never fails at all, so reaching this point
 * means the chapter is not on disk *and* the server could not be reached. That
 * combination is worth spelling out — "offline, and this one was never
 * downloaded" is a different problem from "the server rejected the request".
 */
function describeLoadFailure(error: unknown): string {
  if (error instanceof SourceGoneError) {
    return '这一章所属的图源已被移除。已下载的章节在书架里还能照常打开；这一章没有下载到本机，要在线读需要重新导入同一个图源。';
  }
  const message = String((error as Error)?.message ?? error);
  if (!navigator.onLine) {
    return '当前离线，且这一章没有下载到本机。连上网络后重试，或先下载再离线阅读。';
  }
  return message;
}

function ChapterSurface({
  data,
  fetchable,
  series,
  reload,
  firstScreen,
  heroDone,
  origin,
}: {
  data: ReadPayload;
  /**
   * Whether this chapter may still reach the network.
   *
   * False only when the payload came off disk *and* every page is already
   * there; then there is nothing to fetch — not a missing page, not the next
   * chapter's warm-up. A partial download is true: its payload is local, its
   * gaps are not.
   */
  fetchable: boolean;
  series: ComicSummary[];
  reload: () => void;
  /** The hero page has its bytes; see `HERO_GATE_MS`. */
  firstScreen: boolean;
  heroDone: () => void;
  /** The source this chapter belongs to; keys and page counters are scoped to it. */
  origin: Source;
}) {
  const { toast } = useApp();
  const prefs = usePrefs();
  const albumId = String(data.id);
  /* `payload.id` 是这一话的 id（进度、下载、章节定位都按它），作品 id 在
     `series_id` 里。回到详情页/「作品详情」必须用作品 id：站点源拿章节 id
     查作品也能歪打正着，严格一点的源（MangaDex）只会 404。 */
  const seriesId = data.series_id ? String(data.series_id) : albumId;
  const pages = data.images ?? [];
  const total = pages.length;
  const progressKey = pageKeyOf(origin.id, albumId);
  /* The source this chapter came from is no longer installed: its bytes are
     readable, but nothing can be fetched, so the download sheet offers only
     what is already here. */
  const gone = isSourceGone(origin);

  const scrollerRef = useRef<HTMLDivElement>(null);
  const pageRefs = useRef<Array<HTMLDivElement | null>>([]);
  const trackRef = useRef<HTMLDivElement>(null);
  /* Keyboard paging state; declared up here because `landAt` has to stop a
     turn in flight before jumping somewhere else. */
  const turnRef = useRef<TurnSlot>({ ...TURN_SLOT });
  /* One budget per chapter: the surface is keyed by chapter id, so opening the
     next one starts with a fresh allowance instead of inheriting a spent one. */
  const hedgeBudget = useRef<HedgeBudget>({ tokens: HEDGE_TOKENS_START });
  /* Same lifetime as the budget: a slot is a connection, and connections do not
     carry over into the next chapter. */
  const gateRef = useRef<LoadGate | null>(null);
  if (!gateRef.current) gateRef.current = new LoadGate(PRELOAD_SLOTS);
  const gate = gateRef.current;

  const [current, setCurrent] = useState(0);
  const [progress, setProgress] = useState(0);
  const [uiVisible, setUiVisible] = useState(true);
  const [restored, setRestored] = useState(false);
  /** Which way the reader is moving; decides where the preload budget goes. */
  const [dir, setDir] = useState<'down' | 'up'>('down');
  /** Rendered height of one page box; converts the page-based setting to px. */
  const [pagePx, setPagePx] = useState(PAGE_FALLBACK_PX);
  /** 0..1 while the user drags the bar; null when idle. */
  const [scrub, setScrub] = useState<number | null>(null);
  const [sheet, setSheet] = useState<'chapters' | 'page' | 'download' | 'menu' | null>(null);
  const [pageInput, setPageInput] = useState('');

  /*
   * Zoom is a width multiplier on the page column, not a CSS transform.
   *
   * A transform would scale the pixels while leaving the layout box — and
   * therefore `scrollHeight`, every `offsetTop`, the resume target and the
   * preload window — describing the unzoomed page. Widening the column makes
   * all of that fall out of the browser's own layout for free: pages keep
   * their aspect ratio, so their height follows, and the scroller grows the
   * scrollbar the gesture expects.
   *
   * It is read from prefs once, not subscribed: the value is written back at
   * the end of a gesture, and deriving state from the store it writes to would
   * turn every pinch frame into a round trip.
   */
  const zoomRef = useRef(getPrefs().readerZoom);
  const [zoom, setZoom] = useState(zoomRef.current);
  /** True while two fingers are down; the page observer stands down. */
  const pinchingRef = useRef(false);
  /** Set by the page-height observer, so a pinch can re-measure once it ends. */
  const syncPagePxRef = useRef<() => void>(() => {});

  /* Reaching the bottom of the last page is what arms the next-chapter
     countdown. `autoOff` is the cancel button's memory: scrolling away and
     back must not re-arm a countdown the reader just dismissed. */
  const [atEnd, setAtEnd] = useState(false);
  const [autoLeft, setAutoLeft] = useState<number | null>(null);
  const [autoOff, setAutoOff] = useState(false);

  /* --- offline download state ------------------------------------- */

  const tasks = useDownloadTasks();
  const task = tasks.find((item) => item.albumId === albumId);
  const [saved, setSaved] = useState<OfflineChapter | null>(null);
  /* Which chapters of this series the user downloaded. The chapter sheet is
     where a reader decides whether they can keep reading without a network, so
     "已下载" belongs on the row rather than behind a download screen.
     Read-through copies are excluded — passing through a chapter is not the
     same promise as having it for the flight. */
  const storedStatuses = useOfflineStatuses(origin.id);

  useEffect(() => {
    let dead = false;
    const load = () => {
      void readChapter(albumId, origin.id).then((record) => {
        if (!dead) setSaved(record);
      });
    };
    load();
    /* Fires when a download finishes or is deleted — the chapter record is
       written by the queue, not by this component. */
    const unsubscribe = subscribeChapters(load);
    return () => {
      dead = true;
      unsubscribe();
    };
  }, [albumId, origin.id]);

  /*
   * Read-through cache, page by page.
   *
   * The copy follows the page on screen instead of the chapter: the next
   * `readAhead` pages, which is the same runway the preloader fills, so what
   * gets written is what the reader is about to look at rather than a whole
   * chapter they may stop halfway through. Scrolling moves the window; a
   * window whose pages are already on disk costs no request at all.
   *
   * Behind the hero gate for the same reason the preload window is: nothing
   * speculative may compete with the page the reader is waiting for.
   */
  /* Eviction must not take the chapter being read; the reader owns this id
     for as long as it is on screen. */
  useEffect(() => {
    noteReadingChapter(albumId, origin.id);
    return () => noteReadingChapter(null);
  }, [albumId, origin.id]);

  useEffect(() => {
    if (!fetchable || !firstScreen || total === 0) return;
    const timer = window.setTimeout(() => {
      prefetchWindow(albumId, {
        name: data.name ?? '',
        payload: data,
        source: origin.id,
        from: current + 1,
        count: prefs.readAhead,
      });
    }, CACHE_SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [albumId, current, data, fetchable, firstScreen, prefs.readAhead, total, origin.id]);

  /* Per-chapter "read up to" for the sheet, computed once per open instead of
     reading localStorage inside every row's render. */
  const sheetProgress = useMemo(() => {
    if (sheet !== 'chapters') return {} as Record<string, number>;
    const map: Record<string, number> = {};
    for (const item of series) {
      const value = readPageProgress(origin.id, String(item.id));
      if (value > 0) map[String(item.id)] = value;
    }
    return map;
  }, [sheet, series]);

  const currentIndex = useMemo(
    () => series.findIndex((item) => String(item.id) === albumId),
    [series, albumId],
  );
  const prevChapter = currentIndex > 0 ? series[currentIndex - 1] : undefined;
  const nextChapter =
    currentIndex >= 0 && currentIndex + 1 < series.length ? series[currentIndex + 1] : undefined;

  /*
   * Start pulling the next chapter once the end is in sight. Deferred by a
   * beat so it never competes with the pages the user is actually looking at,
   * and skipped when this chapter came off disk and cannot fetch: that usually
   * means the device is offline, where the request would only fail. A partial
   * download has pages on disk *and* a working network, so it still warms.
   */
  const warmTarget = fetchable && nextChapter ? String(nextChapter.id) : '';
  useEffect(() => {
    if (!warmTarget || total - current > WARM_WINDOW_PAGES) return;
    const timer = window.setTimeout(() => void warmChapter(origin, warmTarget), 600);
    return () => window.clearTimeout(timer);
  }, [warmTarget, current, total]);

  /*
   * Land on a page and *stay* there.
   *
   * A plain `scrollTop = offsetTop` is computed from placeholder heights, and
   * those placeholders are replaced by real ones as the images around the
   * target decode. The pages just above grow or shrink, every offset below
   * them moves, and the view — whose scrollTop did not change — drifts by up
   * to a page. That is the "it jumps, then slides back a bit" the user sees
   * after releasing the scrubber.
   *
   * So: re-read the target's offset for a short window and follow it whenever
   * layout moved it. The correction is driven by the offset changing, not by
   * scrollTop changing, so it never fights a deliberate user scroll.
   */
  const settleRef = useRef(0);
  const landAt = useCallback((index: number) => {
    const el = scrollerRef.current;
    if (!el) return;
    const goal = () => pageRefs.current[index]?.offsetTop ?? null;

    const start = goal();
    if (start == null) return;
    /* A key turn still in flight would keep writing its own scrollTop over
       the jump. */
    cancelAnimationFrame(turnRef.current.raf);
    turnRef.current.raf = 0;
    turnRef.current.target = -1;
    el.scrollTo({ top: start, behavior: 'auto' });

    cancelAnimationFrame(settleRef.current);
    let lastGoal = start;
    const until = performance.now() + 1500;
    const tick = () => {
      const next = goal();
      if (next != null && next !== lastGoal) {
        /* A jump of tens of pixels means the reader moved on their own, not
           the layout — stop correcting instead of dragging them back. */
        if (Math.abs(el.scrollTop - lastGoal) > 40) return;
        el.scrollTo({ top: next, behavior: 'auto' });
        lastGoal = next;
      }
      if (performance.now() < until) settleRef.current = requestAnimationFrame(tick);
    };
    settleRef.current = requestAnimationFrame(tick);
  }, []);

  useEffect(() => () => cancelAnimationFrame(settleRef.current), []);

  /* --- scroll progress ------------------------------------------- */

  /*
   * Direction flips are expensive: they swap the preload margin, which
   * rebuilds one observer per page. So the flip only happens once the reader
   * has committed — 160 px of travel against the current direction — instead
   * of on every tiny reversal during a fling.
   */
  const motionRef = useRef({ dir: 'down' as 'down' | 'up', top: 0, travel: 0 });

  /* Page offsets are in document order, so this is a sorted array and a binary
     search finds the same index as a linear scan in ~9 steps instead of ~300 —
     this runs on every scroll frame, and the keyboard paging reuses it. */
  const indexAtOffset = useCallback((offset: number) => {
    const nodes = pageRefs.current;
    let idx = 0;
    let lo = 0;
    let hi = nodes.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const node = nodes[mid];
      if (!node) {
        hi = mid - 1;
        continue;
      }
      if (node.offsetTop <= offset) {
        idx = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return idx;
  }, []);

  useEffect(() => {
    const el = scrollerRef.current;
    if (!el || total === 0) return;

    let raf = 0;
    const onScroll = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        const motion = motionRef.current;
        const delta = el.scrollTop - motion.top;
        motion.top = el.scrollTop;
        if (delta !== 0) {
          const goingDown = delta > 0;
          if (goingDown !== (motion.dir === 'down')) {
            motion.travel += Math.abs(delta);
            if (motion.travel >= 160) {
              motion.dir = goingDown ? 'down' : 'up';
              motion.travel = 0;
              setDir(motion.dir);
            }
          } else {
            motion.travel = 0;
          }
        }
        const top = el.scrollTop + el.clientHeight * 0.35;
        let idx = indexAtOffset(top);
        const max = el.scrollHeight - el.clientHeight;
        /* The last page is often shorter than the viewport, so the container
           cannot scroll all the way to its top and the lookup above stops one
           page early — it read "199 / 200" while the end-of-chapter block was
           on screen. Bottom of the scroller means the last page, always. */
        if (max > 0 && el.scrollTop >= max - 2) idx = Math.max(idx, total - 1);
        setCurrent(idx);
        setProgress(max > 0 ? Math.min(1, el.scrollTop / max) : 0);
        /* `max > 0` is part of the test, not a detail: a single-page chapter
           that fits on screen sits at the bottom without anybody scrolling,
           and arming there would take the reader away from a page they are
           still looking at. */
        setAtEnd(max > 0 && el.scrollTop >= max - 4);
      });
    };

    el.addEventListener('scroll', onScroll, { passive: true });
    onScroll();
    return () => {
      el.removeEventListener('scroll', onScroll);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [indexAtOffset, total]);

  /* --- remember this chapter in local history -------------------- */

  useEffect(() => {
    if (pages.length === 0) return;
    /* The series id is what every later `/album` check asks for; a one-shot
       album answers with nothing to compare and is dropped by the first check,
       so no special case is needed here. */
    recordRecent({
      id: albumId,
      source: origin.id,
      /* The album this chapter belongs to, so the shelf can de-duplicate its
         own list against the account's history, cards can show progress, and
         the row's cover can be rebuilt from the id instead of storing an image
         URL that goes stale with the mirror. */
      albumId: seriesId,
      name: data.name || '未命名章节',
      page: readPageProgress(origin.id, albumId),
      total: pages.length,
    });
  }, [albumId, data.name, data.series_id, pages, progressKey]);

  /* --- restore position ------------------------------------------ */

  useEffect(() => {
    if (restored || total === 0) return;
    const saved = readPageProgress(origin.id, albumId);
    if (saved > 0 && saved < total) {
      // Wait a frame so the placeholders exist before seeking. `landAt` then
      // keeps the page pinned while the images around it replace their
      // placeholder heights with the real ones.
      requestAnimationFrame(() => landAt(saved));
    }
    setRestored(true);
  }, [progressKey, restored, total, landAt]);

  useEffect(() => {
    if (!restored || total === 0) return;
    const timer = setTimeout(() => {
      writePageProgress(origin.id, albumId, current);
    }, 400);
    return () => clearTimeout(timer);
  }, [current, progressKey, restored, total]);

  /* --- navigation ------------------------------------------------- */

  const toggleUi = useCallback(() => setUiVisible((v) => !v), []);

  const jumpTo = useCallback(
    (index: number) => {
      landAt(Math.max(0, Math.min(total - 1, index)));
    },
    [landAt, total],
  );

  /* --- zoom ------------------------------------------------------- */

  /*
   * Change the zoom and keep whatever was under `anchor` under it.
   *
   * Without this a pinch feels like it is shoving the page away: the layout
   * reflows around the top-left corner, so the point being pinched drifts off
   * screen at higher scales. The anchor is converted to a fraction of the
   * scrollable content before the reflow and back to pixels after it, which
   * survives the fact that both the page height and the total height change.
   *
   * The scroll write is deferred one frame on purpose: it has to read
   * `scrollWidth` *after* React has put the new width on the page column, and
   * reading it before the commit would give the old geometry back.
   */
  const applyZoom = useCallback((next: number, anchor?: { x: number; y: number }) => {
    const el = scrollerRef.current;
    const to = Math.min(ZOOM_MAX, Math.max(1, Math.round(next * 100) / 100));
    if (Math.abs(to - zoomRef.current) < 0.01) return;
    zoomRef.current = to;

    const ax = anchor?.x ?? (el ? el.clientWidth / 2 : 0);
    const ay = anchor?.y ?? (el ? el.clientHeight / 2 : 0);
    const fx = el && el.scrollWidth > 0 ? (el.scrollLeft + ax) / el.scrollWidth : 0;
    const fy = el && el.scrollHeight > 0 ? (el.scrollTop + ay) / el.scrollHeight : 0;

    setZoom(to);

    requestAnimationFrame(() => {
      const node = scrollerRef.current;
      if (!node) return;
      node.scrollLeft = fx * node.scrollWidth - ax;
      node.scrollTop = fy * node.scrollHeight - ay;
    });
  }, []);

  /*
   * Pinch. The viewport meta disables the WebView's own zoom, so two fingers
   * mean nothing to the browser and everything to us — which only works if we
   * claim the gesture: `preventDefault` on the first two-finger touch stops
   * the scroller from panning underneath while the column is being resized.
   */
  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;

    let startDist = 0;
    let startZoom = 1;
    let focal = { x: 0, y: 0 };

    const spread = (touches: TouchList) =>
      Math.hypot(
        touches[0].clientX - touches[1].clientX,
        touches[0].clientY - touches[1].clientY,
      );

    const midpoint = (touches: TouchList) => {
      const rect = el.getBoundingClientRect();
      return {
        x: (touches[0].clientX + touches[1].clientX) / 2 - rect.left,
        y: (touches[0].clientY + touches[1].clientY) / 2 - rect.top,
      };
    };

    const onStart = (event: TouchEvent) => {
      /* Fires again when a second finger lands mid-gesture, which is exactly
         when the baseline has to be taken. */
      if (event.touches.length !== 2) return;
      event.preventDefault();
      pinchingRef.current = true;
      startDist = spread(event.touches) || 1;
      startZoom = zoomRef.current;
      focal = midpoint(event.touches);
    };

    const onMove = (event: TouchEvent) => {
      if (!startDist || event.touches.length !== 2) return;
      event.preventDefault();
      applyZoom(startZoom * (spread(event.touches) / startDist), focal);
    };

    const onEnd = (event: TouchEvent) => {
      if (!startDist) return;
      if (event.touches.length >= 2) return;
      startDist = 0;
      pinchingRef.current = false;
      /* The observer ignored every frame of the gesture, so the page height
         it is holding is the pre-pinch one — and the preload window is
         measured in pages of that height. Re-measure now that the width has
         settled, or a 3× page would be preloaded one third as far ahead. */
      syncPagePxRef.current();
      /* Persisted once, at the end. Writing on every frame would wake every
         `usePrefs` consumer sixty times a second. */
      setPref('readerZoom', zoomRef.current);
    };

    el.addEventListener('touchstart', onStart, { passive: false });
    el.addEventListener('touchmove', onMove, { passive: false });
    el.addEventListener('touchend', onEnd);
    el.addEventListener('touchcancel', onEnd);
    return () => {
      el.removeEventListener('touchstart', onStart);
      el.removeEventListener('touchmove', onMove);
      el.removeEventListener('touchend', onEnd);
      el.removeEventListener('touchcancel', onEnd);
    };
  }, [applyZoom]);

  /*
   * Tapping the page toggles the bars — except when a second tap follows
   * closely, which is the zoom gesture every comic reader has.
   *
   * The first tap of that pair has already toggled the chrome by the time the
   * second one arrives; toggling it again puts it back, so the pair is
   * visually a no-op. The alternative — holding every tap for 300 ms in case
   * a second one comes — would make hiding the bars feel broken, and hiding
   * the bars is the far more common gesture.
   */
  const tapRef = useRef({ at: 0, x: 0, y: 0 });

  const onSurfaceTap = (event: ReactMouseEvent<HTMLDivElement>) => {
    const now = performance.now();
    const last = tapRef.current;
    const sameSpot = Math.abs(event.clientX - last.x) < 44 && Math.abs(event.clientY - last.y) < 44;
    tapRef.current = { at: now, x: event.clientX, y: event.clientY };

    if (now - last.at < 320 && sameSpot) {
      tapRef.current.at = 0;
      toggleUi();
      const rect = scrollerRef.current?.getBoundingClientRect();
      applyZoom(
        zoomRef.current > 1.01 ? 1 : 2,
        rect ? { x: event.clientX - rect.left, y: event.clientY - rect.top } : undefined,
      );
      setPref('readerZoom', zoomRef.current);
      return;
    }
    toggleUi();
  };

  const openChapter = (chapterId: string) => {
    setSheet(null);
    if (chapterId === albumId) return;
    /* Replace rather than push: otherwise the back button walks backwards
       through every chapter the reader has visited instead of returning to the
       detail page it came from.

       The source travels with the id. Without it the next chapter is resolved
       against whichever source is active, so a library opened from a second
       source would jump into the default one at chapter two. */
    navigate({ name: 'reader', id: chapterId, src: srcParam(origin.id) }, true);
  };

  const askPage = () => {
    setPageInput(String(current + 1));
    setSheet('page');
  };

  const submitPage = () => {
    const value = Number(pageInput);
    setSheet(null);
    if (!pageInput.trim() || !Number.isFinite(value)) return;
    jumpTo(Math.round(value) - 1);
  };

  /* --- end of chapter --------------------------------------------- */

  /*
   * The chapter the countdown is running towards.
   *
   * Held in a ref rather than re-derived from `atEnd` and `nextChapter` when
   * the timer expires: both of those flicker while the reader is parked at the
   * bottom (an image finishes decoding and the document grows by a pixel), and
   * a decision that re-checks them on the last tick can miss its own moment.
   * The target is written once, when the countdown starts, and cleared by the
   * same effect's cleanup.
   */
  const autoTargetRef = useRef<string | null>(null);

  /*
   * The countdown is armed by geometry, not by a timer that starts when the
   * chapter opens: it only exists while the reader is parked at the bottom of
   * the last page. Scrolling back up clears it, so "auto next" can never take
   * the page away from someone who is still reading.
   */
  useEffect(() => {
    if (!prefs.autoNext || autoOff || !atEnd || !nextChapter) {
      setAutoLeft(null);
      autoTargetRef.current = null;
      return;
    }
    autoTargetRef.current = String(nextChapter.id);
    setAutoLeft(AUTO_NEXT_SECONDS);
    const timer = window.setInterval(() => {
      setAutoLeft((left) => (left === null ? null : Math.max(0, left - 1)));
    }, 1000);
    return () => {
      window.clearInterval(timer);
      autoTargetRef.current = null;
    };
  }, [atEnd, autoOff, nextChapter, prefs.autoNext]);

  useEffect(() => {
    if (autoLeft !== 0) return;
    const target = autoTargetRef.current;
    if (!target) return;
    autoTargetRef.current = null;
    /* Replaces rather than pushes, exactly like the chapter buttons: the back
       gesture should leave the reader, not walk back through chapters the
       automatic advance visited. Same helper, so the chapter also keeps its
       source. */
    openChapter(target);
  }, [autoLeft]);

  /* --- keyboard paging -------------------------------------------- */

  /*
   * Desktop readers live on the keyboard. Without this, reading a 200-page
   * chapter means dragging the scrollbar, which is the one thing every other
   * comic reader lets you avoid.
   *
   * Left/Up and Right/Down both page, because which axis feels "forward"
   * depends on whether the user is thinking of it as a book or a document;
   * Space and PageDown follow the web convention. Typing in the page-number
   * field must not page, and a focused button keeps its own Space handler.
   *
   * Escape leaves: it closes the sheet if one is open, otherwise it goes back
   * to the album — the same destination as the top-bar arrow.
   *
   * The step is a screen, not a page. Those are the same thing for a normal
   * page (each one is sized to the viewport), but a webtoon strip is several
   * screens tall, and snapping to its edge skipped everything in between.
   * Page boundaries still win when they are about a screen away, so ordinary
   * chapters land exactly on a page instead of half a line into one.
   */
  /*
   * A page above the viewport changed height, so everything below it moved.
   *
   * Placeholder heights are estimates until the bitmap decodes; when a page
   * the reader already scrolled past turns out taller than its placeholder,
   * the comic under their eyes is pushed down in one frame — mid-turn that
   * reads as the page dipping before it goes on up. Shifting the scroll
   * position by the same delta keeps what is on screen still.
   *
   * While a key turn is running its coordinate frame moves with the layout:
   * `shift` tells the animation how far its targets have travelled. Because
   * the whole frame moves together (the reader's view and every page below
   * the grown one), the turn neither snaps back nor loses its destination.
   */
  const shiftAbove = useCallback((delta: number) => {
    const el = scrollerRef.current;
    if (!el || !delta) return;
    const turn = turnRef.current;
    if (turn.raf) {
      turn.shift += delta;
      turn.target += delta;
    }
    el.scrollTop += delta;
  }, []);

  const step = useCallback(
    (direction: 1 | -1) => {
      const el = scrollerRef.current;
      if (!el) return;
      const viewport = el.clientHeight;
      if (viewport <= 0) return;

      const now = performance.now();
      const turn = turnRef.current;
      /* Holding a key repeats faster than the scroll position can follow, so a
         repeat measures from the previous target instead of from wherever the
         animation happens to be. Only while that animation is still running:
         once it lands, scrollTop is the truth and a layout shift under the
         feet may have moved it since `target` was written. */
      const carried = turn.target >= 0 && turn.raf !== 0 && now - turn.at < 600;
      const base = carried ? turn.target : el.scrollTop;

      const index = indexAtOffset(base + viewport * 0.35);
      const nodes = pageRefs.current;

      let edge = direction > 0 ? Math.min(total - 1, index + 1) : index;
      /* Sitting exactly on a page top: "back" means the page above, not a no-op
         against the boundary we are already at. */
      if (direction < 0 && Math.abs((nodes[edge]?.offsetTop ?? 0) - base) < 2) {
        edge = Math.max(0, edge - 1);
      }
      const edgeTop = nodes[edge]?.offsetTop ?? null;

      let target = base + direction * viewport * 0.88;
      let aimsAtEdge = false;
      if (edgeTop != null) {
        const distance = (edgeTop - base) * direction;
        if (distance > 1 && distance <= viewport * 1.2) {
          target = edgeTop;
          aimsAtEdge = true;
        }
      }

      const max = el.scrollHeight - viewport;
      target = Math.max(0, Math.min(max, Math.round(target)));
      if (Math.abs(target - el.scrollTop) < 1 && !carried) return;

      animateTurn(el, turnRef.current, {
        from: el.scrollTop,
        edge: aimsAtEdge ? edge : -1,
        logicalTo: target,
        nodes,
        onDone: () => {
          /* Final guard: if a page settled to a fractional offset while the
             turn landed, pin to it exactly. */
          const settled = aimsAtEdge ? nodes[edge]?.offsetTop : null;
          if (settled != null && Math.abs(el.scrollTop - settled) > 6) {
            el.scrollTop = settled;
          }
        },
      });
    },
    [indexAtOffset, total],
  );

  const leave = useCallback(() => {
    goBack({ name: 'detail', id: seriesId });
  }, [seriesId]);

  /*
   * The reader owns "back" while it is mounted: a sheet is one step away from
   * the pages, and leaving is another. Without this the gesture would finish
   * the activity right on top of the user's chapter.
   */
  useEffect(
    () =>
      registerBackHandler(() => {
        if (sheet) {
          setSheet(null);
          return true;
        }
        leave();
        return true;
      }),
    [leave, sheet],
  );

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;

      /* Escape is handled before every other guard: it has to work while the
         page-number field is focused, and while a sheet covers the reader. */
      if (event.key === 'Escape') {
        event.preventDefault();
        if (sheet) {
          setSheet(null);
          return;
        }
        leave();
        return;
      }

      if (event.defaultPrevented) return;

      const target = event.target as HTMLElement | null;
      const tag = target?.tagName ?? '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (target?.isContentEditable) return;
      /* A sheet covers the reader; its own controls own the keyboard. */
      if (sheet) return;
      if (event.key === ' ' && (tag === 'BUTTON' || tag === 'A')) return;

      let delta: number;
      switch (event.key) {
        case 'ArrowRight':
        case 'ArrowDown':
        case 'PageDown':
        case ' ':
          delta = 1;
          break;
        case 'ArrowLeft':
        case 'ArrowUp':
        case 'PageUp':
          delta = -1;
          break;
        case 'Home':
          delta = 0;
          break;
        case 'End':
          delta = 0;
          break;
        default:
          return;
      }

      event.preventDefault();

      if (event.key === 'Home' || event.key === 'End') {
        const edge = event.key === 'Home' ? 0 : total - 1;
        /* A key turn still in flight would keep writing scrollTop over the
           jump `landAt` is about to make. */
        cancelAnimationFrame(turnRef.current.raf);
        turnRef.current.raf = 0;
        turnRef.current.target = -1;
        jumpTo(edge);
        return;
      }

      step(delta > 0 ? 1 : -1);
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [jumpTo, leave, sheet, step, total]);

  useEffect(() => () => cancelAnimationFrame(turnRef.current.raf), []);

  /* --- preload window --------------------------------------------- */

  /*
   * The setting is in pages; IntersectionObserver only speaks pixels. A page
   * box is `aspect-ratio`-sized off the column width, so its height is what
   * "one page" means here — and it changes with rotation and with the desktop
   * column, hence the observer rather than a one-shot read.
   *
   * Each page's wrapper is a plain div around `.reader__page`, so its height is
   * that page's height whether it is still a placeholder or already painted —
   * the ratio comes from the album's geometry, not from the decoded image.
   */
  useEffect(() => {
    const boxes = pageRefs.current
      .slice(0, PAGE_SAMPLE)
      .filter((el): el is HTMLDivElement => Boolean(el));
    if (boxes.length === 0) return;

    const sync = () => {
      /* Mid-pinch every frame changes the height, and each new value tears
         down one IntersectionObserver per mounted page. The gesture is over
         long before the preload window matters; measure once at the end. */
      if (pinchingRef.current) return;
      const heights = boxes
        .map((el) => Math.round(el.getBoundingClientRect().height))
        .filter((height) => height > 0)
        .sort((a, b) => a - b);
      if (heights.length === 0) return;
      setPagePx(heights[Math.floor(heights.length / 2)]);
    };
    syncPagePxRef.current = sync;
    sync();

    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(sync);
    for (const el of boxes) observer.observe(el);
    return () => observer.disconnect();
  }, [total]);

  /* --- progress bar scrubbing ------------------------------------- */

  const ratioFromEvent = (clientX: number): number => {
    const el = trackRef.current;
    if (!el) return 0;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return 0;
    return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  };

  const shownPage = scrub === null ? current + 1 : Math.round(scrub * (total - 1)) + 1;
  const shownProgress = scrub ?? progress;
  const margin = preloadMargin(dir, pagePx, prefs.readAhead);
  const paintMargin = paintWindowMargin(pagePx);

  const downloadBusy = task?.status === 'running' || task?.status === 'queued';
  const downloadPercent = task && task.total > 0 ? Math.round((task.done / task.total) * 100) : 0;
  /* A background cache run is not a download: it owns four pages ahead, not
     the chapter, and showing it as "正在下载 3 / 44 页" would describe a job the
     user never asked for as if it were nearly finished. */
  const caching = Boolean(downloadBusy && task?.auto);
  /* "Already here, and the user asked for it" — the only state where promising
     offline reading is honest. */
  const downloadDone = saved?.status === 'done' && !saved.auto;
  const downloadStatus = (() => {
    if (caching) {
      if (!task || task.total === 0) return '正在准备缓存后续页面…';
      return `后台缓存后续页面 · 已存 ${task.done} / ${task.total} 页 · ${formatBytes(task.bytes)}`;
    }
    if (downloadBusy) {
      if (!task || task.total === 0) return '正在获取页面列表…';
      return `正在下载 ${task.done} / ${task.total} 页 · ${formatBytes(task.bytes)}`;
    }
    if (downloadDone) return `已下载 · ${saved!.total} 页 · ${formatBytes(saved!.bytes)}`;
    if (saved?.auto) {
      /* The reader's own copy: say so, and how much of it there is. "上次未
        下载完" was wrong — nothing the user started was interrupted. */
      return saved.status === 'done'
        ? `已缓存全章 · ${saved.total} 页 · ${formatBytes(saved.bytes)}（未下载）`
        : `阅读时缓存 · 已存 ${saved.done} / ${saved.total} 页 · ${formatBytes(saved.bytes)}`;
    }
    if (saved) {
      /* A half-finished download has to say how far it got — both the page
         count and the size, so the user can tell what resuming will add. */
      return `上次未下载完 · 已存 ${saved.done} / ${saved.total} 页 · ${formatBytes(saved.bytes)}`;
    }
    if (task?.error) return task.error;
    return `未下载 · 共 ${total} 页`;
  })();

  if (total === 0) {
    return (
      <ReaderGate
        title="本章暂无可读页面"
        detail={data.name}
        onBack={leave}
        actions={[{ label: '重试', primary: true, onSelect: reload }]}
      />
    );
  }

  return (
    <div
      className={`reader reader--paged${uiVisible ? '' : ' reader--bare'}`}
      style={{ '--zoom': zoom } as CSSProperties}
    >
      {/* Three controls, not four: at 390 px the title was already the part
          that lost. Everything secondary moved into the ⋯ sheet, and the dots
          keep the download state the removed button used to carry. */}
      <div className={`reader__top ${uiVisible ? '' : 'reader__top--hidden'}`}>
        <button className="iconbtn" onClick={leave} aria-label="返回（Esc）">
          <Icon name="back" size={22} />
        </button>
        <div className="reader__top-title">{data.name || '阅读'}</div>
        <button
          className="iconbtn"
          onClick={() => setSheet('menu')}
          aria-label="更多"
          aria-haspopup="dialog"
          style={(downloadBusy && !caching) || downloadDone ? { color: 'var(--accent)' } : undefined}
        >
          <Icon name="more" size={22} strokeWidth={2.6} />
        </button>
      </div>

      <div className="reader__scroll" ref={scrollerRef}>
        <div className="reader__pager" onClick={onSurfaceTap}>
          {pages.map((page, index) => (
            <div
              key={`${page.page}-${index}`}
              ref={(node) => {
                pageRefs.current[index] = node;
              }}
            >
              <PageView
                albumId={albumId}
                source={origin.id}
                scrambleId={data.scramble_id}
                page={page.page}
                path={page.image}
                index={index}
                total={total}
                scrollRoot={scrollerRef}
                margin={margin}
                paintMargin={paintMargin}
                hedgeBudget={hedgeBudget}
                gate={gate}
                hero={current}
                open={firstScreen}
                onHeroReady={heroDone}
                onShift={shiftAbove}
              />
            </div>
          ))}

          {/* End of chapter: the only place the reader needs an exit. */}
          {series.length > 1 ? (
            <div className="reader__end" onClick={(e) => e.stopPropagation()}>
              <div className="reader__end-text">
                本章完 · {data.name || '当前章节'}
              </div>
              <div className="reader__end-actions">
                <button
                  className="btn"
                  disabled={!prevChapter}
                  onClick={() => prevChapter && openChapter(String(prevChapter.id))}
                >
                  <Icon name="back" size={16} />
                  上一章
                </button>
                <button
                  className="btn btn--primary"
                  disabled={!nextChapter}
                  onClick={() => nextChapter && openChapter(String(nextChapter.id))}
                >
                  下一章
                  <Icon name="right" size={16} />
                </button>
              </div>
            </div>
          ) : null}
        </div>
      </div>

      <div className={`reader__bar ${uiVisible ? '' : 'reader__bar--hidden'}`}>
        <button className="iconbtn" style={{ color: '#fff', width: 30 }} onClick={() => jumpTo(0)} aria-label="首页">
          <Icon name="home" size={18} />
        </button>

        {/* Only while zoomed: at 1× it would be a button that does nothing, and
            the bar is the tightest row in the app. */}
        {zoom > 1.01 ? (
          <button
            className="reader__zoom"
            aria-label="恢复原始大小"
            title="恢复原始大小"
            onClick={() => {
              applyZoom(1);
              setPref('readerZoom', 1);
            }}
          >
            {zoom.toFixed(1).replace(/\.0$/, '')}×
          </button>
        ) : null}

        <div
          className="reader__progress"
          ref={trackRef}
          role="slider"
          aria-label="阅读进度"
          aria-valuemin={1}
          aria-valuemax={Math.max(1, total)}
          aria-valuenow={shownPage}
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            setScrub(ratioFromEvent(e.clientX));
          }}
          onPointerMove={(e) => {
            if (scrub !== null) setScrub(ratioFromEvent(e.clientX));
          }}
          onPointerUp={(e) => {
            const ratio = ratioFromEvent(e.clientX);
            setScrub(null);
            jumpTo(Math.round(ratio * (total - 1)));
          }}
          onPointerCancel={() => setScrub(null)}
        >
          <div className="reader__track">
            <i style={{ width: `${Math.round(shownProgress * 100)}%` }} />
          </div>
        </div>

        {/* Chapter step, not page step: at the end of a chapter this is the
            one move a serial reader makes, and it used to require scrolling to
            the very bottom first. Disabled at the ends instead of hidden, so
            the bar does not reflow when crossing a chapter boundary. */}
        <button
          className="reader__step"
          onClick={() => prevChapter && openChapter(String(prevChapter.id))}
          disabled={!prevChapter}
          aria-label="上一章"
          title="上一章"
        >
          <Icon name="back" size={17} />
        </button>

        <button
          className={`reader__count ${scrub !== null ? 'reader__count--scrub' : ''}`}
          onClick={askPage}
          aria-label="跳转到指定页"
        >
          {shownPage} / {total}
        </button>

        <button
          className="reader__step"
          onClick={() => nextChapter && openChapter(String(nextChapter.id))}
          disabled={!nextChapter}
          aria-label="下一章"
          title="下一章"
        >
          <Icon name="right" size={17} />
        </button>
      </div>

      {/*
        Floats instead of sitting in the chapter-end card, and that is not
        cosmetic: the card is inside the scroller, so a row appearing in it
        grows `scrollHeight` by its own height — which immediately makes
        "is the reader at the bottom?" false, removes the row, restores the
        height, and repeats every frame. Fixed positioning keeps the countdown
        out of the geometry it is measuring.
      */}
      {autoLeft !== null ? (
        <div className="reader__auto">
          <span className="reader__auto-text">{autoLeft} 秒后进入下一章</span>
          <button className="reader__auto-cancel" onClick={() => setAutoOff(true)}>
            取消
          </button>
          <i
            className="reader__auto-bar"
            style={{ width: `${(autoLeft / AUTO_NEXT_SECONDS) * 100}%` }}
          />
        </div>
      ) : null}

      {sheet === 'chapters' ? (
        <div className="sheet" onClick={() => setSheet(null)}>
          <div className="sheet__panel" onClick={(e) => e.stopPropagation()}>
            <span className="sheet__grabber" aria-hidden="true" />
            <div className="sheet__head">
              共 {series.length} 章
              <span className="small muted" style={{ fontWeight: 400 }}>
                点选切换
              </span>
            </div>
            <div className="sheet__list">
              {series.map((item, i) => {
                const key = String(item.id);
                const active = key === albumId;
                const stored = storedStatuses.has(key);
                const read = sheetProgress[key] ?? 0;
                return (
                  <button
                    key={`${item.id}-${i}`}
                    className={`chapter ${active ? 'chapter--on' : ''}`}
                    onClick={() => openChapter(key)}
                  >
                    <span className="chapter__index">{String(i + 1).padStart(2, '0')}</span>
                    <span className="chapter__name">{item.name || `第 ${i + 1} 章`}</span>
                    {stored ? (
                      <span className="chapter__stored" title="已下载">
                        <Icon name="check" size={13} strokeWidth={2.6} />
                      </span>
                    ) : null}
                    {read > 0 && !active ? (
                      <span className="chapter__progress">{read + 1}P</span>
                    ) : null}
                    {active ? <Icon name="check" size={16} /> : null}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      ) : null}

      {/* The "more" sheet. `download` and `chapters` are separate sheets below
          on purpose — this one is a menu, and picking an item has to hand over
          to the real sheet with its own state, not fake it inline. */}
      <ActionSheet
        open={sheet === 'menu'}
        title={data.name || '阅读'}
        onClose={() => setSheet(null)}
        actions={[
          {
            icon: downloadDone ? 'check' : 'download',
            /* A background cache run is not a download; saying "下载中" next to
               the menu button would describe the app's own bookkeeping as the
               user's job. */
            label: caching ? '阅读缓存中…' : downloadBusy ? '下载中…' : '离线下载',
            detail: downloadStatus,
            onSelect: () => setSheet('download'),
          },
          ...(series.length > 1
            ? [
                {
                  icon: 'list',
                  label: '章节列表',
                  detail: `共 ${series.length} 章`,
                  onSelect: () => setSheet('chapters'),
                },
              ]
            : []),
          {
            icon: 'info',
            label: '作品详情',
            detail: '简介、全部章节、下载整部',
            onSelect: () => navigate({ name: 'detail', id: seriesId, src: srcParam(origin.id) }),
          },
        ]}
      />

      {sheet === 'page' ? (
        <div className="sheet" onClick={() => setSheet(null)}>
          <form
            className="sheet__panel sheet__panel--form"
            onClick={(e) => e.stopPropagation()}
            /* Own clamping beats the WebView's native bubble, which appears in
               the system locale and blocks the submit outright. */
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              submitPage();
            }}
          >
            <span className="sheet__grabber" aria-hidden="true" />
            <div className="sheet__head">跳转到第几页（1 – {total}）</div>
            <div className="sheet__form">
              <input
                type="number"
                inputMode="numeric"
                min={1}
                max={total}
                value={pageInput}
                autoFocus
                onFocus={(e) => e.currentTarget.select()}
                onChange={(e) => setPageInput(e.target.value.replace(/[^\d]/g, ''))}
              />
              <button className="btn btn--primary" type="submit">
                跳转
              </button>
            </div>
          </form>
        </div>
      ) : null}

      {sheet === 'download' ? (
        <div className="sheet" onClick={() => setSheet(null)}>
          <div className="sheet__panel" onClick={(e) => e.stopPropagation()}>
            <span className="sheet__grabber" aria-hidden="true" />
            <div className="sheet__head">离线下载</div>
            <div className="dl">
              <div className="dl__name">{data.name || '当前章节'}</div>
              <div className="dl__meta">{downloadStatus}</div>
              {downloadBusy && !caching ? (
                <div className="dl__bar" aria-hidden="true">
                  <i style={{ width: `${downloadPercent}%` }} />
                </div>
              ) : null}
            </div>
            <div className="dl__actions">
              {!gone && downloadBusy && !caching ? (
                <button className="btn btn--block" onClick={() => cancelDownload(albumId, origin.id)}>
                  暂停下载
                </button>
              ) : gone ? (
                <p className="dl__note">
                  这个图源已被移除，只能阅读已经下载到本机的内容。要在线看，需要重新导入同一个图源。
                </p>
              ) : downloadDone ? (
                /* Everything is already on disk: resuming would skip every page
                   and change nothing, so the only useful action left is a
                   clean re-download. */
                <button
                  className="btn btn--block"
                  onClick={async () => {
                    await restartDownload(albumId, data.name, origin.id);
                    toast('已重新开始下载');
                  }}
                >
                  <Icon name="refresh" size={17} />
                  重新下载
                </button>
              ) : saved?.auto || caching ? (
                /* A cached chapter is a promise the reader did not ask for.
                   Turning it into a download keeps the pages already here and
                   fetches the rest, instead of starting over. */
                <button
                  className="btn btn--primary btn--block"
                  onClick={async () => {
                    await promoteChapter(albumId, origin.id);
                    toast('已转为下载，剩余页面排队中');
                  }}
                >
                  <Icon name="download" size={17} />
                  转为下载（整章）
                </button>
              ) : (
                <button
                  className="btn btn--primary btn--block"
                  onClick={() => {
                    downloadChapter(albumId, data.name, { source: origin.id });
                    toast('已加入下载队列');
                  }}
                >
                  <Icon name="download" size={17} />
                  {saved ? '继续下载' : '下载本章'}
                </button>
              )}

              {!gone && series.length > 1 ? (
                <button
                  className="btn btn--block"
                  disabled={downloadBusy}
                  onClick={async () => {
                    const queued = await downloadSeries(
                      series.map((item) => ({ id: item.id, name: item.name })),
                      data.name,
                      origin.id,
                    );
                    toast(queued > 0 ? `已加入 ${queued} 章` : '全部章节都已下载');
                  }}
                >
                  <Icon name="list" size={17} />
                  下载全部 {series.length} 章
                </button>
              ) : null}
              {saved ? (
                <button
                  className="btn btn--block dl__danger"
                  onClick={async () => {
                    await removeChapter(albumId, origin.id);
                    toast('已删除离线文件');
                    setSheet(null);
                  }}
                >
                  <Icon name="close" size={17} />
                  删除离线文件
                </button>
              ) : null}
            </div>
            <div className="dl__note">
              下载的页面保存在本机，不会上传；删除应用或清除数据后需要重新下载。
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* One page                                                            */
/* ------------------------------------------------------------------ */

/**
 * The placeholder ratio comes from the album's geometry cache rather than a
 * fixed 3:4, so a chapter that was already read lays out at its real height
 * from the first frame — no shift while scrolling, and "resume" lands exactly.
 *
 * Memoised because the reader re-renders on every page change (scroll
 * position) and on every direction flip: without it a 260-page chapter would
 * rebuild 260 subtrees each time the page counter ticks.
 */
const PageView = memo(function PageView({
  albumId,
  source,
  scrambleId,
  page,
  path,
  index,
  total,
  scrollRoot,
  margin,
  paintMargin,
  hedgeBudget,
  gate,
  hero,
  open,
  onHeroReady,
  onShift,
}: {
  albumId: string;
  /** Source the chapter belongs to; disk pages are namespaced by it. */
  source: string;
  scrambleId: string | number | undefined;
  page: number;
  path: string;
  index: number;
  total: number;
  scrollRoot: RefObject<HTMLDivElement | null>;
  margin: string;
  paintMargin: string;
  hedgeBudget: RefBox<HedgeBudget>;
  /** Shared across the chapter: hands out the few concurrent requests. */
  gate: LoadGate;
  /** Index of the page the reader is actually looking at. */
  hero: number;
  /** False while the hero page is still the only thing allowed to load. */
  open: boolean;
  onHeroReady: () => void;
  /** A page above the viewport changed height; see `shiftAbove`. */
  onShift: (delta: number) => void;
}) {
  const holderRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  /* Written by the ref callbacks below (which also stamp `fetchpriority` on
     the node), read when the page is drawn. */
  const imgRef = useRef<HTMLImageElement | null>(null);
  const hedgeImgRef = useRef<HTMLImageElement | null>(null);
  const inView = useInView(holderRef, { root: scrollRoot, rootMargin: margin });
  /* Nearer than `inView`: decides when the page is assembled onto a canvas.
     See `paintWindowMargin` for why the two windows differ. */
  const nearView = useInView(holderRef, { root: scrollRoot, rootMargin: paintMargin });

  const pageKey = useMemo(() => pageKeyFromPath(path, page), [path, page]);
  const [ratio] = useState(() => ratioFor(albumId, pageKey));

  /*
   * Bumped by the retry button. It is what makes a retry a *new* attempt: the
   * mirror list is rebuilt from the current health data, and the <img> is
   * remounted, so the request actually goes out again instead of replaying
   * the failed one from the memory cache.
   *
   * Declared before `sources`, which reads it in its dependency list — a
   * block-scoped `const` read from above is a TDZ crash, not a warning.
   */
  const [attempt, setAttempt] = useState(0);

  /*
   * The candidate list: the page's own address first, then the source's
   * declared image mirrors in health order. A failed candidate hops to the next
   * one, and a silent one gets a spare connection on the next host — with a
   * single URL neither move existed, so one bad handshake or hung mirror simply
   * became a failed page.
   */
  const sources = useMemo(() => pageSources(path, index, source), [path, index, source, attempt]);
  const [sourceIndex, setSourceIndex] = useState(0);

  const scrambled = useMemo(
    () => needsDescramble(albumId, scrambleId, path),
    [albumId, scrambleId, path],
  );

  const [dims, setDims] = useState<{ w: number; h: number } | null>(null);
  const [failed, setFailed] = useState(false);
  /* When the current candidate started downloading; feeds the mirror ranking. */
  const startedAt = useRef(0);
  /**
   * Whether the page was on screen when its request went out.
   *
   * That is what separates a sample that describes the reader's wait from one
   * that describes the preloader — see `ImageSampleKind` in the client.
   */
  const onScreenAtStart = useRef(false);

  /*
   * Line racing.
   *
   * `hedge` is a second request for this same page, on the next mirror down
   * the list, mounted as a real <img> (a detached `new Image()` reports onerror
   * for these CDNs inside the WebView — the same trap the primary <img> exists
   * to avoid). Whichever line delivers first owns the page; the other one is
   * unmounted, which aborts its download.
   *
   * `offset` remembers which candidate was last raced, so a lost race is never
   * retried on the same host and the next one starts further down the list.
   */
  const [hedge, setHedge] = useState<{ src: string; offset: number } | null>(null);
  const [winner, setWinner] = useState<'primary' | 'hedge' | null>(null);
  const hedgeStartedAt = useRef(0);
  const hedgeOffset = useRef(1);
  /* One bitmap per page, whichever line produced it. */
  const settledRef = useRef(false);

  /*
   * A downloaded chapter reads straight from IndexedDB and never touches the
   * network — that is the whole point of downloading, and it also means the
   * blob URL has to exist before the page can be painted. The lookup is gated
   * on the page being near the viewport so a 260-page chapter does not open
   * 260 IndexedDB cursors at once.
   *
   * A page that is not on disk (a half-finished download) falls back to the
   * network, so a partial chapter still shows everything it can.
   */
  const local = useOfflinePageUrl(albumId, index, inView || !!dims, source);
  const online = sources[sourceIndex] ?? '';
  /* Disk first even for a chapter the user never downloaded: `prefetchWindow`
     may have put the page there a minute ago, and re-downloading it because
     the payload arrived over the network would defeat the point. `missing`
     means the lookup finished and there is nothing to use, so the network is
     the only option left. */
  const src = local.url ?? (local.missing ? online : '');
  /* Disk, not the network: a delay here is IndexedDB being read, not a server
     being slow, and timing it would demote a mirror that was never asked. */
  const isLocal = src.startsWith('blob:');

  /*
   * Whether this page is allowed to have a `src` at all.
   *
   * A `src` is a request, and a request cannot be recalled or demoted once it
   * is out — which is why the gate is here and not on the network layer. Until
   * the reader's own page has its bytes, the rest of the preload window stays
   * silent, so the one screen being looked at gets the connection to itself.
   * Pages already on disk are exempt: a blob costs no bandwidth, so there is
   * nothing for them to compete over.
   */
  const eager = index === hero;
  const allowed = isLocal || !!dims || (inView && (open || eager));

  /*
   * Then the queue: being in the window is permission to ask, not permission
   * to send. The hero is exempt on purpose — it is the page under the reader's
   * thumb, and it must never wait behind pages that have not been reached yet.
   */
  const order = useCallback(
    () => (index === hero ? 0 : Math.abs(index - hero) * 2 + (index < hero ? 1 : 0)),
    [index, hero],
  );
  const needsSlot = allowed && !eager && !isLocal && !dims && !failed && !!src;
  const { held: slotHeld, release: releaseSlot } = useLoadSlot(gate, needsSlot, order);
  const allowFetch = allowed && (isLocal || !!dims || eager || slotHeld);

  /*
   * The slot goes back the moment the page has its bytes, is dead, or left the
   * window — not when the component happens to re-render, which it does for
   * unrelated reasons (the hero index moving, a mirror candidate arriving). A
   * re-render is not a reason to let the next page start while this request is
   * still running.
   *
   * Leaving the window counts: that is what removes the `src`, which cancels
   * the request, which frees the connection the slot was accounting for.
   */
  const settled = !!dims || failed || !allowed || !src;
  useEffect(() => {
    if (settled) releaseSlot();
  }, [settled, releaseSlot]);

  /*
   * Tell the read-through cache when the page under the thumb is still blank.
   *
   * The download queue knows how many of its own workers are busy and nothing
   * about the screen, so on a slow link it happily keeps four connections
   * while the reader stares at an empty page — the cache is meant to make the
   * *next* open fast, and it must not do that at the cost of the current one.
   *
   * Only the hero counts. The preload window is speculative: a page nobody is
   * waiting on is exactly what the leftover bandwidth is for, and yielding to
   * it would make the cache useless on the links where it matters most. Pages
   * on disk cost no bandwidth at all, so they are not reported either.
   */
  useEffect(() => {
    if (index !== hero || isLocal || !src || dims || failed || !allowFetch) return;
    noteForegroundWait(1);
    return () => noteForegroundWait(-1);
  }, [allowFetch, dims, failed, hero, index, isLocal, src]);

  /*
   * Tracks whether the canvas currently holds a painted page. Releasing the
   * bitmap clears it, so scrolling back must repaint — without this flag the
   * page would stay blank for the rest of the session.
   */
  const paintedRef = useRef(false);

  useEffect(() => {
    setSourceIndex(0);
  }, [sources]);

  useEffect(() => {
    setDims(null);
    setFailed(false);
    paintedRef.current = false;
    startedAt.current = performance.now();
    /* A new candidate is a new race: nothing from the previous src may leak
       into this one, or a late event would hand the page the wrong bitmap. */
    onScreenAtStart.current = isOnScreen(holderRef.current, scrollRoot.current);
    settledRef.current = false;
    hedgeOffset.current = 1;
    setWinner(null);
    setHedge(null);
  }, [scrollRoot, src]);

  /*
   * Retry is local on purpose.
   *
   * It used to call the parent's chapter reload, which re-fetches the same page
   * list and hands this component the same props — `memo` then drops the render
   * entirely, so `failed` stayed true and the tap looked like it did nothing.
   * Only this component knows whether the request for *this* page is allowed to
   * happen again, so the retry has to reset its own state.
   */
  const retry = useCallback(() => {
    paintedRef.current = false;
    startedAt.current = performance.now();
    settledRef.current = false;
    hedgeOffset.current = 1;
    setFailed(false);
    setDims(null);
    setWinner(null);
    setHedge(null);
    setSourceIndex(0);
    setAttempt((n) => n + 1);
  }, []);

  /*
   * A retry must produce a new request. Remounting the element usually does
   * that, but Chromium can replay an error from the memory cache for the same
   * URL, so http(s) pages get a one-off marker. Blob URLs are left verbatim —
   * a query string would make them unresolvable.
   */
  const requestUrl =
    attempt > 0 && /^https?:/i.test(src)
      ? `${src}${src.includes('?') ? '&' : '?'}_r=${attempt}`
      : src;

  /*
   * Decide what to do when a mirror goes quiet. `onerror` covers a host that
   * refuses the request; this covers the one that accepts it and then never
   * sends the bitmap, which leaves no event to react to.
   *
   * Two answers, in order of preference:
   *
   * 1. A page the reader is looking at, with an untried mirror and budget
   *    left, opens a second connection and keeps the first one running. This
   *    is the case that used to cost two page turns: walk away from a slow
   *    line and you also throw away everything it already downloaded, then
   *    start over on the next host.
   * 2. Otherwise walk the list, as before — the preloaded pages between this
   *    one and the thumb are better off not competing with a duplicate.
   *
   * Downloads are exempt — their `src` is a blob URL, where a delay means
   * IndexedDB is still being read, not that a server is stalling. That test is
   * on the URL, not on the chapter being local: a *partial* download reads from
   * disk where it can and from the network where it cannot, and those fallback
   * pages need the deadline like any other network page. Keying it on the
   * chapter instead left every page missing from a half-finished download with
   * no way out of a request that never answers. Pages outside the preload
   * window are exempt too: their <img> has no src yet, so timing them would
   * demote a mirror that was never asked for anything.
   */
  useEffect(() => {
    if (isLocal || !inView || !allowFetch || !src || dims || failed || hedge) return;
    const candidate = sourceIndex;
    /*
     * A page nobody is looking at cannot be late.
     *
     * The deadline cannot tell a host that accepted the connection and then
     * went quiet from a link that is simply busy, and on a throttled
     * connection a half-downloaded preload page looks exactly like a dead one.
     * Walking to the next mirror throws away everything the first one
     * delivered, so a page that was merely slow gets restarted — and after a
     * couple of those it fails outright, which is what a chapter full of
     * "加载失败" retry buttons is: not broken hosts, just a stopwatch set for a
     * link nobody is sharing fairly.
     *
     * Pages near the viewport keep the tight deadline, since a person is
     * waiting on them; the rest of the window gets several times as long.
     */
    const limit = imageStallMs(sources[candidate]) * (nearView ? 1 : PRELOAD_STALL_FACTOR);
    const timer = window.setTimeout(() => {
      const current = sources[candidate];
      const spare = sources[candidate + hedgeOffset.current];
      const budget = hedgeBudget.current;
      /* 到点还没到：这条线是慢，不是坏。记一笔让排序把它降下去，但不踢出轮换。 */
      if (current) noteImageSlow(current);

      if (spare && isOnScreen(holderRef.current, scrollRoot.current) && budget.tokens >= HEDGE_TOKEN_COST) {
        /* The first line missed its window; it may still arrive. */
        budget.tokens -= HEDGE_TOKEN_COST;
        hedgeStartedAt.current = performance.now();
        setHedge({ src: spare, offset: hedgeOffset.current });
        return;
      }

      if (current && sources[candidate + 1]) {
        setSourceIndex(candidate + 1);
      } else {
        setFailed(true);
      }
    }, limit);
    return () => window.clearTimeout(timer);
  }, [allowFetch, dims, failed, hedge, hedgeBudget, inView, isLocal, nearView, scrollRoot, sourceIndex, sources, src]);

  /*
   * The race itself, when neither line delivers.
   *
   * A hedge that times out is not a failure — the page has not been given up
   * on, it has been handed to a different line. The pair that just missed two
   * windows is abandoned together (both hosts have now had their chance) and
   * the primary restarts past the raced candidate, which is the only move that
   * makes progress in bounded time.
   */
  useEffect(() => {
    if (!hedge || dims || failed) return;
    const raced = hedge;
    const limit = imageStallMs(raced.src);
    const timer = window.setTimeout(() => {
      noteImageSlow(raced.src);
      hedgeOffset.current = raced.offset + 1;
      setHedge(null);
      const next = sourceIndex + raced.offset + 1;
      if (next < sources.length) setSourceIndex(next);
      else setFailed(true);
    }, limit);
    return () => window.clearTimeout(timer);
  }, [dims, failed, hedge, sourceIndex, sources]);

  /*
   * Paint after React commits the canvas. Running this inside `onLoad` fires a
   * render too early — the canvas ref is still null and the page stays blank.
   */
  useEffect(() => {
    if (!dims || !scrambled || !nearView || paintedRef.current) return;
    const canvas = canvasRef.current;
    /* Whichever line delivered owns the bitmap — the primary element is gone
       once a hedge wins, so reading `imgRef` unconditionally would paint from
       a detached node (or from nothing at all). */
    const img = winner === 'hedge' ? hedgeImgRef.current : imgRef.current;
    if (!canvas || !img) return;
    if (!img.complete || !img.naturalWidth) return;

    let cancelled = false;
    /* `decode()` guarantees the bitmap exists; drawImage on a still-decoding
       image silently paints black strips on Android WebView. */
    const paint = async () => {
      try {
        await img.decode();
      } catch {
        /* decode() rejects for already-broken images; draw what we have. */
      }
      if (cancelled || !canvasRef.current || !img.isConnected) return;
      const displayWidth = canvas.parentElement?.clientWidth || img.naturalWidth;
      /*
       * The slicing key is the image *file name* (`00029`), not the page
       * number (`29`). Hashing the page number changes the strip count and
       * leaves the page visibly shredded.
       */
      drawScrambled(canvas, img, segmentCount(albumId, pageKey), displayWidth);
      paintedRef.current = true;
    };
    void paint();

    return () => {
      cancelled = true;
    };
  }, [albumId, dims, nearView, pageKey, scrambled, winner]);

  /*
   * Retire a second line the moment its page leaves the preload window.
   *
   * A race is only worth its bandwidth while the page is near the thumb; once
   * it is a screen away, the line that is already running will do.
   */
  useEffect(() => {
    if (inView) return;
    setHedge(null);
  }, [inView]);

  /*
   * Release the bitmap once the page has been outside the paint window for a
   * moment.
   *
   * "Outside" is `nearView`, not the preload window: a page ten pages away is
   * still fetched, but it has no reason to hold pixels. Coming back is cheap —
   * the <img> is still mounted, so the bytes are in the HTTP cache and
   * `drawScrambled` only has to issue its strips again.
   *
   * The grace period is short because the boundary is already two pages out.
   * It used to be 1200 ms, inherited from when this was tied to the preload
   * window; during a fling that tail is what set the peak, because every page
   * painted in the last 1.2 s was still holding a bitmap.
   */
  useEffect(() => {
    if (nearView) return;
    const timer = window.setTimeout(() => {
      const canvas = canvasRef.current;
      if (!canvas || paintedRef.current === false) return;
      canvas.width = 0;
      canvas.height = 0;
      paintedRef.current = false;
    }, 350);
    return () => window.clearTimeout(timer);
  }, [nearView]);

  /*
   * The page's shape lives in one inline declaration: the desktop stylesheet
   * fixes the width for the whole column and lets this ratio decide the
   * height, so every page in a chapter lines up regardless of whether it is a
   * portrait page or a landscape spread.
   */
  const aspectRatio = dims ? `${dims.w} / ${dims.h}` : `${ratio} / 1`;
  const style = { aspectRatio, width: '100%' } as CSSProperties;

  /*
   * Report a height change caused by this page's own bitmap arriving, so the
   * reader can hold the view still when the page is already behind them.
   *
   * Measuring after the commit rather than in `onLoad` is deliberate: the
   * placeholder-to-real swap is applied by the aspect-ratio style in this
   * exact commit, and reading the box before it would compare the old box
   * with itself. Width is recorded alongside height because a zoom or a window
   * resize changes every page at once — `applyZoom` already keeps the anchor,
   * and treating those as independent deltas would count the same shift once
   * per page above.
   *
   * The scroller turns browser scroll anchoring off (see `.reader__scroll`):
   * the browser's own correction fires when a bitmap lands, and the key-turn
   * animation then writes its next frame from a coordinate system that never
   * heard of that correction — snapping the page backwards by the same delta
   * before continuing. One owner for the correction is what makes it smooth.
   */
  const lastBoxRef = useRef<{ w: number; h: number } | null>(null);
  useLayoutEffect(() => {
    const page = holderRef.current;
    if (!page) return;
    const rect = page.getBoundingClientRect();
    const last = lastBoxRef.current;
    lastBoxRef.current = { w: rect.width, h: rect.height };
    if (!last) return;
    if (Math.abs(rect.width - last.w) > 0.5) return;
    const delta = rect.height - last.h;
    if (Math.abs(delta) < 0.5) return;
    /* The scroller's own ref is attached after its children's layout effects
       on first mount. Reading it before recording the baseline would bail out
       on that first run and leave `last` null, turning every later decode into
       a "first measurement" that never reports a shift. */
    const scroller = scrollRoot.current;
    if (!scroller) return;
    /* A page straddling the top edge owns the anchor: its own top does not
       move when its own height changes. Only a page entirely above it drags
       everything being read along. */
    const pageTop = rect.top - scroller.getBoundingClientRect().top + scroller.scrollTop;
    if (pageTop + last.h > scroller.scrollTop + 0.5) return;
    onShift(delta);
  }, [aspectRatio, scrollRoot, onShift]);

  /*
   * The observed element must be stable across every state. Keeping it as a
   * fixed wrapper means the IntersectionObserver never loses its target when
   * the placeholder is swapped for a canvas, which would otherwise report the
   * page as off-screen and release the bitmap we just painted.
   */
  return (
    <div
      className="reader__page"
      ref={holderRef}
      style={{ ...style, position: 'relative', overflow: 'hidden' }}
    >
      {/* A page that has no bitmap yet used to be an empty black box: on a
          fast fling that reads as "the app froze". This layer breathes *only*
          while the page is inside the preload window — animating 260 off-screen
          boxes would cost more than it explains. */}
      {!failed && !dims ? (
        <span className={`reader__page-wait${inView ? ' reader__page-wait--live' : ''}`} aria-hidden="true">
          {inView ? <span className="reader__page-no">{index + 1}</span> : null}
        </span>
      ) : null}
      {failed ? (
        <div className="reader__page-fail">
          {/* The whole page is the target: a 12px label in the middle of a
              black rectangle is easy to miss with a thumb, and this is the
              only way out of a broken page. */}
          <button
            type="button"
            className="reader__page-retry"
            onClick={(event) => {
              /* The reading surface toggles the bars on any tap; a retry is
                 not that kind of tap. */
              event.stopPropagation();
              retry();
            }}
          >
            <span>第 {index + 1}/{total} 页加载失败</span>
            <span className="reader__page-retry-hint">点此重试</span>
          </button>
        </div>
      ) : (
        <>
          {/*
            A real in-DOM <img> does the loading. A detached `new Image()`
            reports onerror for these CDN URLs inside the WebView even though
            the same URL renders fine in the system browser.

            When the page is scrambled the source stays mounted but invisible
            instead of `display: none`: an unrendered image may never be
            decoded, and `drawImage` then paints black strips.
          */}
          {winner === 'hedge' ? null : (
            <img
              ref={(node) => {
                imgRef.current = node;
                /* React 18 does not know `fetchPriority` — it arrived in 19 —
                   so the hint is written onto the node directly. A ref
                   callback is the right place: it runs in the same commit that
                   sets `src`, before the browser has started the request, and
                   once a request is out its priority cannot be lowered. */
                if (node) node.setAttribute('fetchpriority', eager ? 'high' : 'low');
              }}
              key={requestUrl}
              src={allowFetch ? requestUrl || undefined : undefined}
              alt=""
              /* A hosted web build must not hand the reader's origin to the
                 image CDN as a Referer; native shells never sent one. */
              referrerPolicy="no-referrer"
              decoding="async"
              /* No `loading="lazy"` here on purpose. The engine applies its own
                 distance threshold (1250 px on a fast link), which is silently
                 smaller than the margin below — asking for 2200 px of runway and
                 then getting 1250 makes the asymmetry pointless. The observer
                 already caps how many images get a `src` at all, which was the
                 reason lazy loading was added (a 260-page chapter used to fire
                 every request at once and the WebView reset the handshakes). */
              draggable={false}
              onDragStart={(e) => e.preventDefault()}
              style={
                scrambled
                  ? {
                      position: 'absolute',
                      inset: 0,
                      width: '100%',
                      height: '100%',
                      opacity: 0,
                      pointerEvents: 'none',
                    }
                  : { width: '100%', height: 'auto', display: 'block' }
              }
              onLoad={(e) => {
                /* Whichever line delivered it, the hero has its bytes: that is
                   what opens the preload window for the rest of the chapter.
                   Reported before the race bookkeeping below, which bails out
                   early when the spare line already won. */
                if (eager) onHeroReady();
                /* The spare line already painted this page; this one arriving
                   later is worth nothing — not even a statistic, since the
                   race was decided. */
                if (settledRef.current) return;
                const img = e.currentTarget;
                settledRef.current = true;
                setWinner('primary');
                /* The race is over: drop the spare line so its download is
                   cancelled instead of finishing into an invisible element. */
                setHedge(null);
                /* Teach the album's geometry model before re-rendering. */
                rememberRatio(albumId, pageKey, img.naturalWidth, img.naturalHeight);
                setDims({ w: img.naturalWidth, h: img.naturalHeight });
                /* How long this page took is what the next page's stall
                   budget is derived from. */
                const took = performance.now() - startedAt.current;
                noteImageLoaded(src, took);
                noteImageOk(src, took);
                hedgeBudget.current.tokens = Math.min(
                  HEDGE_TOKENS_MAX,
                  hedgeBudget.current.tokens + HEDGE_TOKEN_PER_PAGE,
                );
              }}
              onError={() => {
                if (settledRef.current) return;
                /* A spare line is already running for this page. It owns the
                   next move: its own deadline walks past this pair, and it may
                   still deliver long before that. */
                if (hedge) return;
                noteImageFail(src);
                /* Try the next mirror before declaring the page dead. */
                if (sourceIndex + 1 < sources.length) {
                  startedAt.current = performance.now();
                  setTimeout(() => setSourceIndex((i) => i + 1), 300);
                } else {
                  setFailed(true);
                }
              }}
            />
          )}

          {hedge ? (
            <img
              ref={(node) => {
                hedgeImgRef.current = node;
                /* A spare line only ever runs for a page on screen, so it is
                   always urgent. */
                if (node) node.setAttribute('fetchpriority', 'high');
              }}
              key={`hedge:${hedge.src}`}
              src={hedge.src}
              alt=""
              referrerPolicy="no-referrer"
              aria-hidden="true"
              data-hedge="1"
              decoding="async"
              draggable={false}
              onDragStart={(e) => e.preventDefault()}
              /* A probe is invisible but present: `display:none` or a detached
                 element would never decode, and this element has to be able to
                 take over the page without a second request. */
              style={
                winner === 'hedge' && !scrambled
                  ? {
                      position: 'absolute',
                      inset: 0,
                      width: '100%',
                      height: '100%',
                      objectFit: 'contain',
                      display: 'block',
                    }
                  : {
                      position: 'absolute',
                      inset: 0,
                      width: '100%',
                      height: '100%',
                      opacity: 0,
                      pointerEvents: 'none',
                    }
              }
              onLoad={(e) => {
                if (eager) onHeroReady();
                if (settledRef.current) return;
                const img = e.currentTarget;
                settledRef.current = true;
                setWinner('hedge');
                rememberRatio(albumId, pageKey, img.naturalWidth, img.naturalHeight);
                setDims({ w: img.naturalWidth, h: img.naturalHeight });
                const took = performance.now() - hedgeStartedAt.current;
                noteImageLoaded(hedge.src, took);
                noteImageOk(hedge.src, took);
                hedgeBudget.current.tokens = Math.min(
                  HEDGE_TOKENS_MAX,
                  hedgeBudget.current.tokens + HEDGE_TOKEN_PER_PAGE,
                );
              }}
              onError={() => {
                if (settledRef.current) return;
                /* The spare line is dead, the first one is still running: the
                   race is over, the page is not. Step past this candidate so a
                   later race does not ask the same host again. */
                noteImageFail(hedge.src);
                hedgeOffset.current = hedge.offset + 1;
                setHedge(null);
              }}
            />
          ) : null}

          {scrambled && dims ? (
            <canvas
              ref={canvasRef}
              style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', display: 'block' }}
            />
          ) : null}
        </>
      )}
    </div>
  );
});

/**
 * Reassemble a sliced page: the source is cut into `num` horizontal strips and
 * stored bottom-up, so each strip is drawn back at its mirrored offset.
 *
 * Rendered at display size rather than natural size: a full-resolution canvas
 * for every page exhausts the WebView bitmap budget and silently turns into a
 * blank canvas. Strip edges overlap by one pixel, otherwise rounding each
 * boundary independently leaves hairlines that read as page breaks.
 */
function drawScrambled(
  canvas: HTMLCanvasElement,
  img: HTMLImageElement,
  num: number,
  displayWidth: number,
): void {
  const w = img.naturalWidth;
  const h = img.naturalHeight;
  if (!w || !h || num < 1) return;

  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const targetW = Math.min(w, Math.round(displayWidth * dpr));
  const scale = targetW / w;

  canvas.width = targetW;
  canvas.height = Math.round(h * scale);

  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  const remainder = h % num;

  for (let i = 0; i < num; i++) {
    let copyH = Math.floor(h / num);
    let py = copyH * i;
    const y = h - copyH * (i + 1) - remainder;

    if (i === 0) {
      copyH += remainder;
    } else {
      py += remainder;
    }

    const dy = Math.round(py * scale);
    const dyNext = Math.round((py + copyH) * scale);
    const dh = dyNext - dy + (i === num - 1 ? 0 : 1);

    ctx.drawImage(img, 0, y, w, copyH, 0, dy, canvas.width, dh);
  }
}
