/**
 * Shared presentational pieces.
 *
 * Images fade in only after decode, cards keep a fixed aspect ratio so the
 * grid never reflows, and skeletons reuse the exact same geometry as the real
 * cards — that is what keeps scrolling from stuttering.
 */

import { memo, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import type { ComicSummary } from '@yecomic/source';
import { coverFor, coverKey, sourceFor, useCoverTick } from '../lib/source';
import { navigate, srcParam } from '../lib/router';
import { categoryName, formatCount, timeAgo } from '../lib/format';
import { albumProgress } from '../lib/recent';
import { noteImageFail, noteImageOk } from '../lib/imageMirrors';

/* ------------------------------------------------------------------ */
/* Icons                                                               */
/* ------------------------------------------------------------------ */

const PATHS: Record<string, string> = {
  home: 'M3 10.5 12 3l9 7.5V21H3z',
  search: 'M11 4a7 7 0 1 1 0 14 7 7 0 0 1 0-14Zm5.5 12.5L21 21',
  library: 'M4 5h6v14H4zM14 5h6v14h-6z',
  settings: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM19 12a7 7 0 0 0-.1-1l2-1.5-2-3.4-2.3 1a7 7 0 0 0-1.7-1l-.3-2.5h-4l-.3 2.5a7 7 0 0 0-1.7 1l-2.3-1-2 3.4L6.1 11a7 7 0 0 0 0 2l-2 1.5 2 3.4 2.3-1a7 7 0 0 0 1.7 1l.3 2.5h4l.3-2.5a7 7 0 0 0 1.7-1l2.3 1 2-3.4-2-1.5c.06-.33.1-.66.1-1Z',
  back: 'M15 5 8 12l7 7',
  right: 'M9 5l7 7-7 7',
  up: 'M12 19V6M5.5 12.5 12 6l6.5 6.5',
  down: 'M12 5v13M5.5 11.5 12 18l6.5-6.5',
  play: 'M8 5.5v13l11-6.5z',
  /* Two 5.5-radius lobes meeting at a shallow notch and closing on a single
     point. The earlier shape was a pair of 4-radius arcs squeezed into a
     14-unit width — at 20 px it read as a narrow teardrop, and filled it had a
     pinched waist. Lobes sit at x = 12 ± 8.84 so the glyph is symmetric. */
  heart:
    'M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z',
  refresh: 'M20 12a8 8 0 1 1-2.3-5.6M20 4v5h-5',
  wifi: 'M2 8.5a16 16 0 0 1 20 0M5.5 12a11 11 0 0 1 13 0M9 15.5a6 6 0 0 1 6 0M12 19h.01',
  close: 'M6 6l12 12M18 6 6 18',
  moon: 'M20 14a8 8 0 1 1-9.5-9.7A7 7 0 0 0 20 14Z',
  sun: 'M12 4V2M12 22v-2M4 12H2M22 12h-2M6 6 4.5 4.5M19.5 19.5 18 18M18 6l1.5-1.5M4.5 19.5 6 18M12 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10Z',
  bolt: 'M13 2 4 14h6l-1 8 9-12h-6z',
  download: 'M12 3v12M7 11l5 5 5-5M4 21h16',
  more: 'M12 6h.01M12 12h.01M12 18h.01',
  list: 'M4 6h16M4 12h16M4 17h11',
  check: 'M4 12.5 9.5 18 20 6.5',
  clock: 'M12 7v5l3.5 2M12 21a9 9 0 1 1 0-18 9 9 0 0 1 0 18Z',
  trash: 'M4 7h16M9.5 7V4.5h5V7M6.5 7l1 12.5h9L17.5 7M10 11v5M14 11v5',
  sparkle: 'M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z',
  /* Window controls. Drawn on the same 24-unit grid as everything else, but
     sized to ~7px of ink at `size={13}` so they read as a 10px glyph, which is
     what the Windows caption buttons use. */
  minimize: 'M5 12h14',
  minus: 'M5 12h14',
  plus: 'M12 5v14M5 12h14',
  import: 'M12 3v10m0 0 3.5-3.5M12 13 8.5 9.5M4 15v3a3 3 0 0 0 3 3h10a3 3 0 0 0 3-3v-3',
  info: 'M12 21a9 9 0 1 1 0-18 9 9 0 0 1 0 18ZM12 11v5M12 8.2h.01',
  maximize: 'M5.5 5.5h13v13h-13z',
  restore: 'M8.5 8.5h10v10h-10zM5.5 15.5v-10h10',
  cloud: 'M7 18h10a4 4 0 0 0 .5-7.97A6 6 0 0 0 6 8.5 4.75 4.75 0 0 0 7 18Z',
  upload: 'M12 21V11m0 0 3.5 3.5M12 11 8.5 14.5M4 15v3a3 3 0 0 0 3 3h10a3 3 0 0 0 3-3v-3',
};

export function Icon({
  name,
  size = 22,
  strokeWidth = 1.8,
}: {
  name: keyof typeof PATHS | string;
  size?: number;
  strokeWidth?: number;
}) {
  const d = PATHS[name];
  if (!d) return null;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={d} />
    </svg>
  );
}

/* ------------------------------------------------------------------ */
/* Segmented control                                                   */
/* ------------------------------------------------------------------ */

/**
 * Two or three mutually exclusive views.
 *
 * The selection is drawn as a single pill that slides between the buttons
 * rather than a background swap per button: one moving element reads as one
 * control, and it costs a single transform instead of a repaint per label.
 */
export function Segmented<T extends string>({
  items,
  value,
  onChange,
}: {
  items: ReadonlyArray<{ value: T; label: string }>;
  value: T;
  onChange: (value: T) => void;
}) {
  const index = Math.max(
    0,
    items.findIndex((item) => item.value === value),
  );

  return (
    <div
      className="segmented"
      role="tablist"
      style={{ ['--i' as string]: index, ['--n' as string]: items.length } as CSSProperties}
    >
      <span className="segmented__pill" aria-hidden="true" />
      {items.map((item) => (
        <button
          key={item.value}
          type="button"
          role="tab"
          aria-selected={item.value === value}
          onClick={() => onChange(item.value)}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Stepper                                                             */
/* ------------------------------------------------------------------ */

/**
 * A − value + control for a small bounded number.
 *
 * Replaced a segmented control that drew one button per option. That worked at
 * six choices and stopped working at ten: the labels no longer fit a phone, and
 * every change to the bound meant re-laying-out the row. Stepping also states
 * the value as a number instead of as "the highlighted third of seven".
 */
export function Stepper({
  value,
  min,
  max,
  suffix,
  label = '数值',
  onChange,
}: {
  value: number;
  min: number;
  max: number;
  suffix?: string;
  /** Read out by a screen reader in place of the visible row label. */
  label?: string;
  onChange: (value: number) => void;
}) {
  const step = (delta: number) => {
    const next = Math.min(max, Math.max(min, value + delta));
    if (next !== value) onChange(next);
  };

  return (
    <div
      className="stepper"
      role="spinbutton"
      aria-valuenow={value}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-label={label}
    >
      <button
        type="button"
        className="stepper__btn"
        onClick={() => step(-1)}
        disabled={value <= min}
        aria-label="减少"
      >
        <Icon name="minus" size={16} strokeWidth={2.4} />
      </button>
      <span className="stepper__value">
        {value}
        {suffix ? <i>{suffix}</i> : null}
      </span>
      <button
        type="button"
        className="stepper__btn"
        onClick={() => step(1)}
        disabled={value >= max}
        aria-label="增加"
      >
        <Icon name="plus" size={16} strokeWidth={2.4} />
      </button>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Action sheet                                                        */
/* ------------------------------------------------------------------ */

export interface SheetAction {
  icon?: string;
  label: string;
  /** One line under the label, e.g. the download state of a chapter. */
  detail?: string;
  danger?: boolean;
  disabled?: boolean;
  onSelect: () => void;
}

/**
 * The bottom sheet used for "more" menus.
 *
 * Buttons cannot nest, and a row of icons at 390 px is already at its limit —
 * so anything beyond the primary action lives here. Closing always happens
 * before the chosen action runs: if the action navigates, the sheet must not
 * be left mounted over the next screen.
 *
 * Rendered through a portal rather than in place. `.page` carries a CSS
 * animation on opacity, which gives it a stacking context, so a `z-index: 70`
 * sheet inside it loses to the bottom nav's `z-index: 30` and the nav paints
 * over the last row of the sheet. Hoisting to `body` puts both in the same
 * context, where 70 actually wins.
 *
 * Back-button and Escape handling stay with the caller, because the reader
 * already owns both while it is mounted and would otherwise fight this.
 */
export function ActionSheet({
  open,
  title,
  actions,
  onClose,
}: {
  open: boolean;
  title: string;
  actions: SheetAction[];
  onClose: () => void;
}) {
  if (!open) return null;

  return createPortal(
    <div className="sheet" onClick={onClose} role="dialog" aria-modal="true" aria-label={title}>
      <div className="sheet__panel" onClick={(event) => event.stopPropagation()}>
        <span className="sheet__grabber" aria-hidden="true" />
        <div className="sheet__head">
          {/* Album names run to two lines on a phone; three would push the
              actions below the fold on a short screen. */}
          <span className="sheet__head-text">{title}</span>
        </div>
        <div className="sheet__list">
          {actions.map((action) => (
            <button
              key={action.label}
              type="button"
              className={`sheet__act${action.danger ? ' sheet__act--danger' : ''}`}
              disabled={action.disabled}
              onClick={() => {
                onClose();
                action.onSelect();
              }}
            >
              {action.icon ? <Icon name={action.icon} size={18} /> : null}
              <span className="sheet__act-label">
                <span>{action.label}</span>
                {action.detail ? <span className="sheet__act-sub">{action.detail}</span> : null}
              </span>
            </button>
          ))}
        </div>
      </div>
    </div>,
    document.body,
  );
}

/* ------------------------------------------------------------------ */
/* Lazy image                                                          */
/* ------------------------------------------------------------------ */

/**
 * First meaningful character of a title, for the no-cover placeholder.
 *
 * The site has stopped sending `image` in its list payloads, so a great many
 * cards have no cover at all. A flat grey rectangle tells the reader nothing
 * and looks like a failed request; a letter at least says which book this is.
 * Titles here often open with a scanlation-group tag in brackets or with
 * punctuation, neither of which says anything about the work.
 */
function coverInitial(text: string | undefined): string {
  if (!text) return '';
  const stripped = text
    .replace(/^[\s[(【（「『《][^)\]】）」』》]{0,40}[)\]】）」』》]/, '')
    .replace(/^[\s\p{P}\p{S}]+/u, '')
    .trim();
  return [...stripped][0] ?? '';
}

export function LazyImage({
  src,
  sources,
  alt,
  className = '',
  eager = false,
  onReady,
}: {
  src?: string;
  sources?: string[];
  alt?: string;
  className?: string;
  eager?: boolean;
  onReady?: () => void;
}) {
  /*
   * One image can live on several mirror hosts. The WebView occasionally drops
   * the TLS handshake for a single host name, so failover across the list is
   * what turns a blank cover into a visible one.
   */
  const list = useMemo(() => {
    const raw = sources && sources.length > 0 ? sources : src ? [src] : [];
    return [...new Set(raw.filter(Boolean))];
  }, [src, sources]);
  const first = list[0] ?? '';

  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [index, setIndex] = useState(0);
  const ref = useRef<HTMLImageElement>(null);
  /* When this candidate started downloading, so the client can rank mirrors
     by how long they actually take instead of only by failure count. */
  const startedAt = useRef(0);
  /* The pending "try the next mirror" hop. */
  const hopTimer = useRef(0);

  useEffect(() => {
    /* A hop scheduled for the previous image would otherwise advance the
       counter of the new one — skipping a mirror that was never tried. */
    window.clearTimeout(hopTimer.current);
    setState('loading');
    setIndex(0);
    startedAt.current = performance.now();
    return () => window.clearTimeout(hopTimer.current);
  }, [first]);

  // A cached image can finish before React attaches onLoad.
  useEffect(() => {
    const img = ref.current;
    if (img?.complete && img.naturalWidth > 0) {
      setState('ready');
      onReady?.();
    }
  }, [onReady, first, index, state]);

  if (list.length === 0) {
    const initial = coverInitial(alt);
    return (
      <div className={`${className} img-fallback`} aria-hidden="true">
        {initial ? <span className="img-fallback__initial">{initial}</span> : null}
      </div>
    );
  }

  if (state === 'error') {
    return (
      <div className={`${className} img-fallback`} aria-hidden="true">
        <Icon name="library" size={18} />
      </div>
    );
  }

  const current = list[Math.min(index, list.length - 1)];
  const last = index >= list.length - 1;

  return (
    <img
      ref={ref}
      key={`${first}-${index}`}
      src={current}
      alt={alt ?? ''}
      referrerPolicy="no-referrer"
      className={className}
      loading={eager ? 'eager' : 'lazy'}
      decoding="async"
      draggable={false}
      onLoad={() => {
        noteImageOk(current, performance.now() - startedAt.current);
        setState('ready');
        onReady?.();
      }}
      onError={() => {
        noteImageFail(current);
        if (last) {
          setState('error');
          return;
        }
        /* Give the mirror a moment; a fling can fire several errors at once. */
        startedAt.current = performance.now();
        hopTimer.current = window.setTimeout(() => setIndex((i) => i + 1), 220);
      }}
    />
  );
}

/* ------------------------------------------------------------------ */
/* Cards                                                               */
/* ------------------------------------------------------------------ */

export const ComicCard = memo(function ComicCard({
  item,
  eager = false,
  rank,
}: {
  item: ComicSummary;
  eager?: boolean;
  /** 1-based position for a chart; drawn as a corner badge. */
  rank?: number;
}) {
  /*
   * `coverSources` allocates a five-entry mirror list. Appending a page to a
   * list re-renders every card, so memoise it per item version instead of
   * rebuilding it on each pass.
   *
   * The album id doubles as the mirror slot: ids are dense, so a grid ends up
   * spread evenly across the mirrors and each one gets its own connection.
   */
  /* A script source answers with an empty list first and fills its cache
     later; `useCoverTick` is what makes this card ask again when that
     happens, without re-rendering the grid around it. */
  const coverTick = useCoverTick(coverKey(sourceFor(item), item));
  const cover = useMemo(
    () => coverFor(item, Number(item.id) || 0),
    [item.id, item.update_at, item.addtime, coverTick],
  );
  const sub = categoryName(item);
  /* "You are 43 % into this one" is the single most useful thing a card can say
     to someone who reads serials; the local history already knows it. */
  const progress = useMemo(() => albumProgress(String(item.id), sourceFor(item).id), [item.id]);

  return (
    <button
      className="card"
      onClick={() =>
        navigate({
          name: 'detail',
          id: String(item.id),
          /* Carry the origin: the same id in two sources is two albums, and a
             card is the only place that still knows which one was tapped. */
          src: srcParam(sourceFor(item).id),
        })
      }
    >
      <div className="card__thumb">
        <LazyImage sources={cover} alt={item.name} className="card__img" eager={eager} />
        {rank ? (
          <span className="card__rank" data-top={rank <= 3 ? 'true' : undefined} aria-label={`第 ${rank} 名`}>
            {rank}
          </span>
        ) : null}
        {item.total_photos ? <span className="card__badge">{item.total_photos}P</span> : null}
        {progress && progress.percent > 0 && progress.percent < 99 ? (
          <span className="card__read">读到 {progress.percent}%</span>
        ) : null}
      </div>
      <div className="card__title">{item.name}</div>
      <div className="card__meta">
        {sub}
        {item.update_at ? ` · ${timeAgo(item.update_at)}` : ''}
      </div>
    </button>
  );
});

export const ComicRow = memo(function ComicRow({ item }: { item: ComicSummary }) {
  const coverTick = useCoverTick(coverKey(sourceFor(item), item));
  const cover = useMemo(
    () => coverFor(item, Number(item.id) || 0),
    [item.id, item.update_at, item.addtime, coverTick],
  );
  return (
    <button
      className="hcard"
      onClick={() =>
        navigate({
          name: 'detail',
          id: String(item.id),
          src: srcParam(sourceFor(item).id),
        })
      }
    >
      <div className="hcard__thumb">
        <LazyImage sources={cover} alt={item.name} className="card__img" />
      </div>
      <div className="hcard__body">
        <div className="hcard__title">{item.name}</div>
        <div className="hcard__meta">
          {categoryName(item) ? <span>{categoryName(item)}</span> : null}
          {item.total_photos ? <span>{item.total_photos}P</span> : null}
          {item.likes ? <span>{formatCount(item.likes)} 赞</span> : null}
        </div>
      </div>
      <Icon name="right" size={18} strokeWidth={2} />
    </button>
  );
});

/* ------------------------------------------------------------------ */
/* Skeletons and states                                                */
/* ------------------------------------------------------------------ */

/**
 * Grid placeholder.
 *
 * The column count is *not* passed in any more. `.grid` is three columns on a
 * phone and `auto-fill minmax(172px)` on a desktop, so a fixed `--cols: 3`
 * meant a 1240 px window drew three giant cards and then reflowed to six when
 * the data landed — two layout changes for one load. Letting the grid rule
 * decide keeps the skeleton and the result at the same size.
 *
 * The count follows "one screen, two rows": six on a phone, twelve on a
 * desktop. The card body is two lines, like the real one, so nothing jumps
 * vertically either.
 */
export function GridSkeleton({ count = 12 }: { count?: number }) {
  return (
    <div className="grid" aria-hidden="true">
      {Array.from({ length: count }, (_, i) => (
        <div key={i}>
          <div className="skeleton sk-card" />
          <div className="skeleton sk-line" />
          <div className="skeleton sk-line sk-line--short" />
        </div>
      ))}
    </div>
  );
}

/** The home banner's ghost: cover on the left, three lines and a pill. */
export function BannerSkeleton() {
  return (
    <div className="featured featured--ghost" aria-hidden="true">
      <span className="featured__cover">
        <span className="skeleton" style={{ width: '100%', height: '100%', borderRadius: 0 }} />
      </span>
      <span className="featured__body" style={{ flex: 1 }}>
        <span className="skeleton" style={{ width: 62, height: 10, borderRadius: 5 }} />
        <span className="skeleton" style={{ width: '74%', height: 18, borderRadius: 6 }} />
        <span className="skeleton" style={{ width: '46%', height: 11, borderRadius: 5 }} />
        <span className="skeleton" style={{ width: 92, height: 26, borderRadius: 999, marginTop: 4 }} />
      </span>
    </div>
  );
}

/**
 * Chip-shaped placeholders.
 *
 * The hot-tag row used to render `<GridSkeleton count={0} />` while loading,
 * i.e. an empty `div`: the section looked broken for as long as the request
 * took, and nothing said "loading" rather than "no tags".
 */
export function ChipSkeleton({ count = 9 }: { count?: number }) {
  return (
    <div className="chips" aria-hidden="true">
      {Array.from({ length: count }, (_, i) => (
        <span key={i} className="skeleton sk-chip" style={{ width: 52 + ((i * 17) % 38) }} />
      ))}
    </div>
  );
}

/** Three dots for a wait that has no shape to draw (see `.dots`). */
export function Dots({ label = '加载中' }: { label?: string }) {
  return (
    <span className="dots" role="status" aria-label={label}>
      <i />
      <i />
      <i />
    </span>
  );
}

export function RailSkeleton({ count = 5 }: { count?: number }) {
  return (
    <div className="rail" aria-hidden="true">
      {Array.from({ length: count }, (_, i) => (
        <div key={i} style={{ width: 108, flex: 'none' }}>
          <div className="skeleton sk-card" />
          <div className="skeleton sk-line" />
          <div className="skeleton sk-line sk-line--short" />
        </div>
      ))}
    </div>
  );
}

/**
 * The tail of a paged list.
 *
 * One row, three states: still fetching, that fetch failed, or nothing more to
 * fetch. The failure state is the one that earns this component — a failed
 * "load more" used to render nothing at all, which is indistinguishable from
 * the end of the list, so a flaky moment at the bottom of a feed silently
 * capped it at whatever had already arrived.
 *
 * The empty case keeps the same height as the dots so the row does not jump
 * when a request starts.
 */
export function ListFoot({
  loading,
  error,
  done,
  onRetry,
}: {
  loading: boolean;
  error: Error | null;
  done: boolean;
  onRetry: () => void;
}) {
  if (error) {
    return (
      <button className="listfoot listfoot--error" onClick={onRetry}>
        <Icon name="refresh" size={14} />
        加载更多失败 · 点此重试
      </button>
    );
  }
  if (loading) {
    return (
      <div className="listfoot">
        <Dots />
      </div>
    );
  }
  return done ? <div className="feed-end" aria-hidden="true" /> : <div className="listfoot" />;
}

/**
 * Two-way confirmation.
 *
 * Destructive rows ("clear reading history", "delete offline files") used to
 * act on the first tap. This is the same centred card on desktop and bottom
 * sheet on mobile as the reader's own sheets, so it does not look like a
 * different app.
 *
 * Portalled to `<body>` for the same reason `ActionSheet` is: a page that is
 * still playing its entry animation is a stacking context, and the embedded
 * version lost to the bottom nav's z-index — the scrim stopped short and the
 * nav stayed tappable underneath it.
 */
export function ConfirmDialog({
  title,
  detail,
  confirmLabel = '确定',
  danger = false,
  onConfirm,
  onCancel,
}: {
  title: string;
  detail?: string;
  confirmLabel?: string;
  danger?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return createPortal(
    <div className="sheet sheet--confirm" role="dialog" aria-modal="true" aria-label={title} onClick={onCancel}>
      <div className="confirm" onClick={(e) => e.stopPropagation()}>
        <div className="confirm__title">{title}</div>
        {detail ? <div className="confirm__text">{detail}</div> : null}
        <div className="confirm__actions">
          <button className="btn" onClick={onCancel}>
            取消
          </button>
          <button className={`btn ${danger ? 'btn--danger' : 'btn--primary'}`} onClick={onConfirm}>
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

export function StateView({
  icon = 'wifi',
  title,
  detail,
  actionLabel,
  actionIcon = 'refresh',
  onAction,
}: {
  icon?: string;
  title: string;
  detail?: string;
  actionLabel?: string;
  actionIcon?: string;
  onAction?: () => void;
}) {
  return (
    <div className="state">
      <div className="state__icon">
        <Icon name={icon} size={22} />
      </div>
      <div className="state__title">{title}</div>
      {detail ? <div className="small">{detail}</div> : null}
      {actionLabel ? (
        <button className="btn" onClick={onAction} style={{ marginTop: 6 }}>
          <Icon name={actionIcon} size={16} />
          {actionLabel}
        </button>
      ) : null}
    </div>
  );
}
