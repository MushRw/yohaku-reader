import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type UIEvent } from 'react';
import { navigate, routeToHash, useRoute, lastDirection, type Route } from './lib/router';
import type { SourceCaps } from '@yohaku/source';
import { HomePage } from './pages/home';
import { SearchPage } from './pages/search';
import { LibraryPage } from './pages/library';
import { Icon, StateView } from './components/ui';
import { DesktopFrame } from './components/DesktopFrame';
import { ErrorBoundary } from './components/ErrorBoundary';
import { isDesktopShell } from './lib/native-bridge';
import { useApp } from './lib/store';
import { useDropSource } from './lib/dropSource';
import { recallScroll, rememberScroll } from './lib/scrollMemory';
import { usePullToRefresh } from './lib/usePullToRefresh';
import { useFollowBadge, useFollowSync } from './lib/follows';
import { NO_SOURCE_ID, useActiveSource } from './lib/active';

/*
 * Everything the first screen does not need is a separate chunk.
 *
 * The four tabs are what the app opens on, and they are small. The reader is
 * not: it carries the canvas decode path, the offline store and the paging
 * maths, and it is 40% of the bundle that a phone had to parse before the feed
 * could paint a single card. Detail, settings and section follow the
 * same rule — each is one tap away, and on Android the chunk comes off local
 * disk, so the split costs nothing when it is actually needed.
 *
 * Named exports are why each `import()` is mapped to `default`.
 */
const ReaderPage = lazy(() => import('./pages/reader').then((m) => ({ default: m.ReaderPage })));
const DetailPage = lazy(() => import('./pages/detail').then((m) => ({ default: m.DetailPage })));
const SettingsPage = lazy(() => import('./pages/settings').then((m) => ({ default: m.SettingsPage })));
const SectionPage = lazy(() => import('./pages/section').then((m) => ({ default: m.SectionPage })));
const DiscoverPage = lazy(() => import('./pages/discover').then((m) => ({ default: m.DiscoverPage })));
const AuthorPage = lazy(() => import('./pages/author').then((m) => ({ default: m.AuthorPage })));
const SourcePage = lazy(() => import('./pages/source').then((m) => ({ default: m.SourcePage })));
const SourceSettingsPage = lazy(() =>
  import('./pages/sourceSettings').then((m) => ({ default: m.SourceSettingsPage })),
);

const TABS = [
  { name: 'home', label: '首页', icon: 'home' },
  { name: 'discover', label: '发现', icon: 'sparkle' },
  { name: 'search', label: '搜索', icon: 'search' },
  { name: 'library', label: '书架', icon: 'library' },
  { name: 'settings', label: '设置', icon: 'settings' },
] as const;

export function App() {
  return (
    <>
      {/* The desktop window is frameless, so its caption is ours to draw.
          Web and Android keep the system chrome. */}
      {isDesktopShell ? <DesktopFrame /> : null}
      <AppView />
    </>
  );
}

function AppView() {
  const route = useRoute();
  const routeKey = routeToHash(route);
  const active = useActiveSource();

  /* The drop target is the window, not a screen, so the listener lives here.
     It installs through the same call as the settings button. */
  const { toast } = useApp();
  const dropping = useDropSource(toast);

  /* A tab the new source cannot serve is not a place to leave the user. The
     route survives a switch (the hash is theirs), so the switch is what has to
     move: discover and search are the two screens whose whole purpose depends
     on a capability. */
  useEffect(() => {
    const { caps } = active;
    if (route.name === 'discover' && !(caps.weekly || caps.schedule || (caps.categories && caps.popular))) {
      navigate({ name: 'home' } as Route, true);
    } else if (route.name === 'search' && !caps.search) {
      navigate({ name: 'home' } as Route, true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active.id]);

  /* Chapter checks run once per session, four seconds after the first paint so
     they never compete with the hero image, and again whenever the network
     comes back. The badge lives in `BottomNav`, which is where it is shown. */
  useFollowSync();

  /*
   * The system back gesture on the entry screen shrinks the app instead of
   * quitting it — see `pressHome`. There is no toast to go with it: the task
   * is already on its way out, so anything the app draws is gone before it can
   * be read.
   */

  const bodyRef = useRef<HTMLDivElement | null>(null);
  const appRef = useRef<HTMLDivElement | null>(null);
  const topRef = useRef<HTMLButtonElement | null>(null);
  const keyRef = useRef(routeKey);
  /* Value we last scrolled to ourselves, so the resulting `scroll` event is not
     mistaken for the user taking over. */
  const lastSetRef = useRef(0);
  const userScrolledRef = useRef(false);

  /*
   * Refresh is a remount. The pages own their own requests, and a remount is
   * the one signal every one of them already understands: skeletons, page one,
   * fresh cache — no per-page subscription to keep in sync.
   */
  const [nonce, setNonce] = useState(0);
  const refresh = useCallback(() => {
    setNonce((n) => n + 1);
    const el = bodyRef.current;
    if (el) el.scrollTop = 0;
  }, []);

  /* The scroll container is a real element only after the first render, hence
     the state rather than reaching into the ref. */
  const [bodyEl, setBodyEl] = useState<HTMLDivElement | null>(null);
  const attachBody = useCallback((node: HTMLDivElement | null) => {
    bodyRef.current = node;
    setBodyEl(node);
  }, []);
  usePullToRefresh(bodyEl, refresh);

  /*
   * Chrome that follows the scroll position: the top bar only draws its
   * hairline once content is under it, and the "back to top" pill appears
   * after a screen and a half.
   *
   * Both are written straight to the DOM. Putting them in state would re-render
   * every card in the feed on every frame of a fling — the dataset write costs
   * nothing and the CSS transition does the rest.
   */
  const syncChrome = (el: HTMLDivElement) => {
    const scrolled = el.scrollTop > 4;
    const app = appRef.current;
    if (app && (app.dataset.scrolled === 'true') !== scrolled) {
      app.dataset.scrolled = String(scrolled);
    }
    const top = topRef.current;
    if (top) {
      const show = el.scrollTop > el.clientHeight * 1.5;
      if ((top.dataset.on === 'true') !== show) top.dataset.on = String(show);
    }
  };

  /* A back navigation lands on a page that is already fully formed, so it
     skips the entrance fade instead of flashing black over restored content. */
  const instant = useMemo(() => lastDirection() === 'back', [routeKey]);

  /*
   * The body element is reused across routes and its children are replaced, so
   * `scrollTop` collapses to 0 on every navigation. Remember it per route and
   * put it back — the lists restore from cache synchronously, so the cards that
   * give the page its height are already in the DOM when this runs.
   */
  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    keyRef.current = routeKey;
    userScrolledRef.current = false;
    lastSetRef.current = 0;

    const target = recallScroll(routeKey);
    el.scrollTop = target;
    lastSetRef.current = el.scrollTop;
    syncChrome(el);
    if (target <= 0 || el.scrollTop >= target - 2) return;

    /* Content is not tall enough yet (cold cache, or a feed that had to be
       fetched again). Give it one more shot once the first paint settles,
       unless the user has already started scrolling on their own. */
    const timer = window.setTimeout(() => {
      if (userScrolledRef.current || !el.isConnected) return;
      el.scrollTop = target;
      lastSetRef.current = el.scrollTop;
    }, 320);
    return () => window.clearTimeout(timer);
  }, [routeKey]);

  const onBodyScroll = (event: UIEvent<HTMLDivElement>) => {
    const el = event.currentTarget;
    if (el.scrollTop !== lastSetRef.current) userScrolledRef.current = true;
    rememberScroll(keyRef.current, el.scrollTop);
    syncChrome(el);
  };

  // The reader owns the whole viewport and its own scrolling.
  if (route.name === 'reader') {
    return (
      <ErrorBoundary resetKey={route.id}>
        <Suspense fallback={<div className="reader reader--booting">加载中…</div>}>
          <ReaderPage id={route.id} src={route.src} />
        </Suspense>
      </ErrorBoundary>
    );
  }

  const fullBleed = route.name === 'detail';
  const showNav = route.name !== 'detail';

  return (
    <div className={`app${showNav ? '' : ' app--no-nav'}`} ref={appRef}>
      <OfflineBanner />
      {dropping ? (
        <div className="drop-hint" role="status">
          <Icon name="import" size={16} strokeWidth={2} />
          松手导入 .ysrc 图源
        </div>
      ) : null}
      <div ref={attachBody} onScroll={onBodyScroll} className={`app__body ${fullBleed ? 'app__body--flush' : ''}`}>
        <PullPill />
        {/* Keyed by route so the fade-in also covers detail→detail navigation,
            where the component type does not change; the nonce adds a refresh
            (same route, remounted on purpose). The source id is in the key
            because a switch invalidates every cached page behind this tree —
            the same route must paint different content, and only a remount
            drops the page cache, the observers and the in-flight effects. */}
        <div className={`page${instant ? ' page--instant' : ''}`} key={`${routeKey}#${nonce}#${active.id}`}>
          <ErrorBoundary resetKey={route.name + ('id' in route ? route.id : '') + nonce}>
            {/* No fallback: the chunk is a local read, and painting a spinner
                over it would replace a skeleton the page already draws. */}
            <Suspense fallback={null}>
              {active.id === NO_SOURCE_ID && !ROUTES_WITHOUT_ACTIVE_SOURCE.has(route.name) ? (
                <NoSourcePage />
              ) : (
                renderPage(route)
              )}
            </Suspense>
          </ErrorBoundary>
        </div>
      </div>
      {showNav ? <BottomNav route={route} onRefresh={refresh} caps={active.caps} /> : null}
      {/* Lives outside the scroll container so it does not travel with the
          content. Hidden until a screen and a half has gone by — earlier than
          that, the top of the page is one flick away anyway. */}
      <button
        type="button"
        className="totop"
        ref={topRef}
        data-on="false"
        aria-label="回到顶部"
        onClick={() => {
          const el = bodyRef.current;
          if (!el) return;
          try {
            el.scrollTo({ top: 0, behavior: 'smooth' });
          } catch {
            el.scrollTop = 0;
          }
        }}
      >
        <Icon name="up" size={17} strokeWidth={2.4} />
      </button>
    </div>
  );
}

/**
 * Offline notice.
 *
 * Only downloaded chapters can be read without a network, so the app has to
 * say so before the user walks into an empty screen. The browser's
 * `navigator.onLine` only knows whether a link exists, not whether the CDN is
 * reachable — a captive portal would still read as "online" — so the banner
 * is a hint, not a guarantee.
 */
function OfflineBanner() {
  const { online } = useApp();
  if (online) return null;
  return (
    <div className="offline-banner" role="status">
      <Icon name="wifi" size={15} />
      当前离线 · 仅已下载的章节可读
    </div>
  );
}

/**
 * Nothing to browse.
 *
 * Reachable only if every source is switched off — the settings list refuses to
 * disable the last one — but the shell has to draw *something* for a state it
 * can be put in by a hand-edited storage key, so this is that something.
 */
function NoSourcePage() {
  return (
    <>
      <div className="topbar">
        <div className="topbar__title">Yohaku</div>
      </div>
      <StateView
        icon="library"
        title="还没有可用的图源"
        detail="到设置里启用一个图源，或者添加自己的 OPDS 书库。"
        actionLabel="打开设置"
        actionIcon="settings"
        onAction={() => navigate({ name: 'settings' })}
      />
    </>
  );
}

/**
 * Routes that do not need a source to be active.
 *
 * With nothing enabled every other route is replaced by the notice above, and
 * that notice's only button goes to settings — so settings had better paint,
 * or the app is a locked room whose door opens onto itself. Which is exactly
 * what happened: switch the last source off, and every path, including
 * `#/settings`, drew "还没有可用的图源".
 *
 * `source` and `sourceSettings` belong here too: their id comes from the URL,
 * not from what happens to be active, and a source the user switched off is
 * still registered — reading its settings is how it gets switched back on.
 */
const ROUTES_WITHOUT_ACTIVE_SOURCE = new Set<Route['name']>([
  'settings',
  'source',
  'sourceSettings',
]);

function renderPage(route: Route) {
  switch (route.name) {
    case 'discover':
      return <DiscoverPage />;
    case 'search':
      return <SearchPage initialQuery={route.q} />;
    case 'library':
      return <LibraryPage tab={route.tab} />;
    case 'settings':
      return <SettingsPage />;
    case 'detail':
      return <DetailPage id={route.id} src={route.src} />;
    case 'source':
      return <SourcePage id={route.id} />;
    case 'sourceSettings':
      return <SourceSettingsPage id={route.id} />;
    case 'section':
      return <SectionPage id={route.id} title={route.title} />;
    case 'author':
      return <AuthorPage author={route.author} />;
    default:
      return <HomePage />;
  }
}

/**
 * The pill that follows a pull-to-refresh gesture.
 *
 * It is driven entirely by `--pull` and `data-pull`, which the hook writes on
 * the scroll container: no React state, so dragging does not re-render the feed
 * underneath it.
 */
function PullPill() {
  return (
    <div className="pull" aria-hidden="true">
      <Icon name="down" size={14} strokeWidth={2.6} />
      <span className="pull__hint">下拉刷新</span>
      <span className="pull__ready">松手刷新</span>
      <span className="pull__busy">刷新中</span>
    </div>
  );
}

function BottomNav({
  route,
  onRefresh,
  caps,
}: {
  route: Route;
  onRefresh: () => void;
  caps: SourceCaps;
}) {
  /* Read where it is drawn: the badge is one number, and threading it through
     AppView would re-render the whole shell whenever a chapter check lands. */
  const followBadge = useFollowBadge();
  /* 首页 stays even when the source has neither feed: it is where the app
     opens, and a shell whose first tab is missing is worse than one that
     explains itself. 发现 and 搜索 are the two whose whole purpose is a
     capability, so those go. */
  const tabs = TABS.filter((tab) => {
    if (tab.name === 'discover') return caps.weekly || caps.schedule || (caps.categories && caps.popular);
    if (tab.name === 'search') return caps.search;
    return true;
  });
  return (
    <nav className="nav">
      <div className="nav__brand" aria-hidden="true">
        <span className="brand__mark">
          <Icon name="bolt" size={16} />
        </span>
        <span className="brand__name">Yohaku</span>
      </div>
      {tabs.map((tab) => (
        <button
          key={tab.name}
          aria-current={route.name === tab.name ? 'page' : undefined}
          /* Tabs replace instead of push: hopping 首页 → 搜索 → 书架 used to add
             one history entry per tap, so leaving the app took four presses.
             Re-tapping the tab you are already on refreshes it — the only
             refresh affordance a desktop with no touch has. */
          onClick={() => {
            if (route.name === tab.name) {
              onRefresh();
              return;
            }
            navigate({ name: tab.name } as Route, true);
          }}
        >
          {/* The capsule is anchored to the icon box, not to the button: the
              button is 60px tall and vertically centred, so a fixed `top`
              lands a couple of pixels low and clips the label. */}
          <span className="nav__ico">
            <span className="nav__pill" aria-hidden="true" />
            <Icon name={tab.icon} size={21} />
            {tab.name === 'library' && followBadge > 0 ? (
              <span className="nav__badge" aria-label={`${followBadge} 章待读`}>
                {followBadge > 99 ? '99+' : followBadge}
              </span>
            ) : null}
          </span>
          <span className="nav__label">{tab.label}</span>
        </button>
      ))}
    </nav>
  );
}
