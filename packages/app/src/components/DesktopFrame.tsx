/**
 * Window chrome for the desktop shell.
 *
 * The Tauri window is declared `decorations: false`, so Windows draws no
 * caption at all: no title, no drag strip, no minimise/maximise/close, and no
 * resize border either. Everything the OS would normally give us is here.
 *
 * Rendered only when `isDesktopShell` is true — the web build and the Android
 * app keep the system chrome, where none of this exists.
 *
 * Two details worth knowing:
 *
 *  - Dragging goes through `startDragging()`, which on Windows issues
 *    `WM_NCLBUTTONDOWN`/`HTCAPTION`. The *system* therefore handles the drag,
 *    which is why Aero Snap (drag to a screen edge) and double-click-to-
 *    maximise keep working. Nothing here reimplements them.
 *  - Resizing is the same idea with `startResizeDragging()`. A frameless window
 *    has no non-client border to grab, so each edge and corner gets an
 *    invisible 3px/10px strip that starts the OS resize loop on press.
 */
import { useEffect, useState } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { Icon } from './ui';

type Handle = ReturnType<typeof getCurrentWindow>;

/** Mirrors the (unexported) union `startResizeDragging` accepts. */
type ResizeDirection =
  | 'North'
  | 'South'
  | 'East'
  | 'West'
  | 'NorthEast'
  | 'NorthWest'
  | 'SouthEast'
  | 'SouthWest';

/*
 * `getCurrentWindow()` builds a fresh handle on every call and reads
 * `__TAURI_INTERNALS__` while doing it, so it must not run at module scope —
 * this module is imported by the web build too, where there is no Tauri
 * runtime to read.
 */
let handle: Handle | null = null;
const desktopWindow = (): Handle => (handle ??= getCurrentWindow());

const EDGES: Array<[ResizeDirection, string]> = [
  ['North', 'rz--n'],
  ['South', 'rz--s'],
  ['West', 'rz--w'],
  ['East', 'rz--e'],
  ['NorthWest', 'rz--nw'],
  ['NorthEast', 'rz--ne'],
  ['SouthWest', 'rz--sw'],
  ['SouthEast', 'rz--se'],
];

export function DesktopFrame() {
  const win = desktopWindow();
  const [maximized, setMaximized] = useState(false);
  /* Assume frameless: that is what the shell ships with, and guessing the other
     way would flash a native caption plus ours for a frame. The check below
     corrects it if the config is ever flipped back to `decorations: true`. */
  const [frameless, setFrameless] = useState(true);

  useEffect(() => {
    let alive = true;
    let stop: (() => void) | undefined;

    void (async () => {
      try {
        setFrameless(!(await win.isDecorated()));
        setMaximized(await win.isMaximized());
        stop = await win.onResized(async () => {
          /* The OS can maximise the window without telling us — snapping it to
             the top edge is handled entirely by Windows — so the icon has to
             follow the window rather than the button. */
          const now = await win.isMaximized();
          if (alive) setMaximized(now);
        });
      } catch {
        /* Chrome is decoration; it must never take the app down with it. */
      }
    })();

    return () => {
      alive = false;
      stop?.();
    };
  }, [win]);

  /* Switching the window back to decorated removes our caption and gives the
     space back to the shell — without this the app would sit 32px low. */
  useEffect(() => {
    if (!frameless) document.documentElement.classList.remove('desktop-shell');
  }, [frameless]);

  if (!frameless) return null;

  return (
    <>
      <div
        className="titlebar"
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          /* The buttons stop propagation themselves; this guards the case where
             the pointer lands on the glyph inside one. */
          if ((event.target as HTMLElement).closest('button')) return;
          void win.startDragging().catch(() => undefined);
        }}
      >
        <span className="titlebar__mark" aria-hidden="true">
          <Icon name="bolt" size={12} />
        </span>
        <span className="titlebar__name">YeComic</span>
        <div className="titlebar__btns">
          <button
            type="button"
            className="titlebar__btn"
            onClick={() => void win.minimize()}
            aria-label="最小化"
            title="最小化"
          >
            <Icon name="minimize" size={13} strokeWidth={1.4} />
          </button>
          <button
            type="button"
            className="titlebar__btn"
            onClick={() => void win.toggleMaximize()}
            aria-label={maximized ? '还原' : '最大化'}
            title={maximized ? '还原' : '最大化'}
          >
            <Icon name={maximized ? 'restore' : 'maximize'} size={12} strokeWidth={1.4} />
          </button>
          <button
            type="button"
            className="titlebar__btn titlebar__btn--close"
            onClick={() => void win.close()}
            aria-label="关闭"
            title="关闭"
          >
            <Icon name="close" size={13} strokeWidth={1.4} />
          </button>
        </div>
      </div>

      {/* A maximised window has no edges to grab. */}
      {maximized
        ? null
        : EDGES.map(([direction, cls]) => (
            <div
              key={direction}
              className={`rz ${cls}`}
              onPointerDown={(event) => {
                if (event.button !== 0) return;
                void win.startResizeDragging(direction).catch(() => undefined);
              }}
            />
          ))}
    </>
  );
}
