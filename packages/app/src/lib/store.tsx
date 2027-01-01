/**
 * App-wide singletons: the theme and a tiny toast queue.
 *
 * There is no API client here any more: the app talks to a source, and which
 * source that is belongs to `active.ts`. A screen that needs data asks the
 * registry, not a module that was captured at boot.
 */

/* Side effect only: registers the built-in source and the ones the user added,
   before any screen can ask the registry for one. Imported here because every
   screen already depends on this module, so the order is guaranteed. */
import './sources';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';

const THEME_KEY = 'yecomic.theme';
export type ThemeMode = 'dark' | 'light';

function readTheme(): ThemeMode {
  const stored = localStorage.getItem(THEME_KEY);
  return stored === 'light' ? 'light' : 'dark';
}

interface AppContextValue {
  theme: ThemeMode;
  toggleTheme: () => void;
  toast: (message: string) => void;
  online: boolean;
}

const AppContext = createContext<AppContextValue | null>(null);

export function AppProvider({ children }: { children: ReactNode }) {
  const [theme, setTheme] = useState<ThemeMode>(readTheme);
  const [toasts, setToasts] = useState<Array<{ id: number; message: string }>>([]);
  const [online, setOnline] = useState(() => navigator.onLine);
  const nextId = useRef(1);
  const themeTimer = useRef(0);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem(THEME_KEY, theme);
    const meta = document.querySelector('meta[name="theme-color"]');
    meta?.setAttribute('content', theme === 'dark' ? '#0b0c10' : '#f7f7f9');
  }, [theme]);

  /*
   * `navigator.onLine` reports whether a network interface exists, not
   * whether the server can be reached — a captive portal or a blocked DNS
   * both still read as "online". A failed request is the honest signal, so
   * the API client reports network errors and the banner follows those.
   *
   * The banner has to be able to come back on its own too: once the network
   * returns, the next successful request clears it.
   */
  useEffect(() => {
    /* Two signals, and both have to exist: the interface going away, and a
       request that actually failed. The first one recovers on its own when the
       OS rejoins a network; the second clears on the next request a source
       makes successfully, which is what keeps a captive portal from looking
       like a working connection. There is nothing to poll any more — a source
       is the only thing that knows what an endpoint would be. */
    const offline = () => setOnline(false);
    const online = () => setOnline(true);

    window.addEventListener('yecomic:offline', offline);
    window.addEventListener('yecomic:online', online);
    window.addEventListener('offline', offline);
    window.addEventListener('online', online);

    return () => {
      window.removeEventListener('yecomic:offline', offline);
      window.removeEventListener('yecomic:online', online);
      window.removeEventListener('offline', offline);
      window.removeEventListener('online', online);
    };
  }, []);

  const toast = useCallback((message: string) => {
    const id = nextId.current++;
    setToasts((prev) => [...prev, { id, message }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 2600);
  }, []);

  const toggleTheme = useCallback(() => {
    /*
     * Cross-fade the palette instead of swapping twenty CSS variables on a
     * single frame. The class lives for 280 ms and is then removed: a permanent
     * `* { transition }` would also soften every hover, press and sheet in the
     * app, which is not what a theme switch should cost.
     */
    const root = document.documentElement;
    root.classList.add('theme-fade');
    window.clearTimeout(themeTimer.current);
    themeTimer.current = window.setTimeout(() => root.classList.remove('theme-fade'), 280);
    setTheme((t) => (t === 'dark' ? 'light' : 'dark'));
  }, []);

  const value = useMemo(
    () => ({ theme, toggleTheme, toast, online }),
    [theme, toggleTheme, toast, online],
  );

  return (
    <AppContext.Provider value={value}>
      {children}
      {toasts.length > 0 ? (
        <div className="toasts" role="status" aria-live="polite">
          {toasts.map((t) => (
            <div className="toast" key={t.id}>
              {t.message}
            </div>
          ))}
        </div>
      ) : null}
    </AppContext.Provider>
  );
}

export function useApp(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error('useApp must be used inside AppProvider');
  return ctx;
}
