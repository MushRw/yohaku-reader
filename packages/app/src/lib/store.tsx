/**
 * App-wide singletons: the API client, the theme and a tiny toast queue.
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
import { api } from './api';

/**
 * Re-exported so the screens that still say `import { api } from '../lib/store'`
 * keep working. The split into `api.ts` was about boot order — `sources.ts`
 * has to construct the built-in source before any screen reads the registry,
 * and it cannot import a module that imports it — not about making thirty call
 * sites spell the path differently.
 */
export { api, siteSource } from './api';

const THEME_KEY = 'yohaku.theme';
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
    let probe: number | undefined;

    const markOffline = () => {
      setOnline(false);
      /* Keep checking: without this the banner would stay up forever after
         the network came back, since the link state never changed. */
      window.clearInterval(probe);
      probe = window.setInterval(() => {
        void api
          .healthcheck()
          .then(() => {
            setOnline(true);
            window.clearInterval(probe);
            probe = undefined;
          })
          .catch(() => {
            /* still down; try again later */
          });
      }, 8_000);
    };

    const markOnline = () => {
      setOnline(true);
      window.clearInterval(probe);
      probe = undefined;
    };

    const offline = () => markOffline();
    const down = () => markOffline();
    const ok = () => markOnline();
    window.addEventListener('yohaku:offline', offline);
    window.addEventListener('yohaku:online', ok);
    window.addEventListener('offline', down);
    window.addEventListener('online', markOnline);

    return () => {
      window.removeEventListener('yohaku:offline', offline);
      window.removeEventListener('yohaku:online', ok);
      window.removeEventListener('offline', down);
      window.removeEventListener('online', markOnline);
      window.clearInterval(probe);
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
