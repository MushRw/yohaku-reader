/**
 * The shell side of the local library.
 *
 * `LocalSource` does not care where the shelf lives; this file hides the two
 * very different shells behind the same `LocalLibrary`:
 *
 *  - Desktop (Tauri): a real folder path remembered in localStorage, chosen
 *    with the Tauri dialog, scanned by Rust, bytes served from the shell's
 *    loopback server.
 *  - Android: a Storage Access Framework tree URI remembered in localStorage,
 *    chosen through `LocalLibraryPlugin`, scanned with DocumentFile, bytes
 *    served by the same plugin at the app origin (`https://localhost/...`).
 *
 * Everywhere else (browser, iOS without a plugin) this is a no-op: the folder
 * is never set, `supportsLocalLibrary()` is false and the settings screen says
 * so instead of offering a button that cannot work.
 */

import { Capacitor, registerPlugin } from '@capacitor/core';
import type { LocalBook, LocalLibrary } from '@yecomic/source';
import { BRIDGE_KEY, bridgeBase, invokeCommand, isDesktopShell } from './native-bridge';

const ROOT_KEY = 'yecomic.localRoot';

interface AndroidLocalPlugin {
  pickFolder(): Promise<{ path?: string } | void>;
  scan(options: { root: string }): Promise<{ base?: string; books?: LocalBook[] } | void>;
  clearFolder(): Promise<void>;
}

/* Registered native plugin on Android; null on every other platform. The
   native side is LocalLibraryPlugin.java, installed by MainActivity. */
const androidPlugin: AndroidLocalPlugin | null =
  Capacitor.getPlatform() === 'android' && Capacitor.isPluginAvailable('LocalLibrary')
    ? registerPlugin<AndroidLocalPlugin>('LocalLibrary')
    : null;

/** Base URL of the native image server, known once a scan has succeeded. */
let androidBase = '';

/** Whether this build/shell can actually pick and read a local folder. */
export function supportsLocalLibrary(): boolean {
  return isDesktopShell || androidPlugin !== null;
}

export function readLocalRoot(): string | null {
  try {
    const value = localStorage.getItem(ROOT_KEY);
    return value && value.trim() ? value : null;
  } catch {
    return null;
  }
}

export function writeLocalRoot(root: string | null): void {
  try {
    if (root) localStorage.setItem(ROOT_KEY, root);
    else localStorage.removeItem(ROOT_KEY);
  } catch {
    /* storage disabled: the choice holds for this session only */
  }
  if (!root) {
    androidBase = '';
    void androidPlugin?.clearFolder().catch(() => undefined);
  }
}

/** Turn a stored root into something readable in the settings row. */
export function localRootLabel(root: string): string {
  if (!root.startsWith('content://')) return root;
  const tree = root.split('/tree/')[1] ?? root;
  let text = tree;
  try {
    text = decodeURIComponent(tree);
  } catch {
    /* keep encoded if the provider emitted something odd */
  }
  const colon = text.indexOf(':');
  if (colon < 0) return text;
  const volume = text.slice(0, colon);
  const rest = text.slice(colon + 1);
  const name = volume === 'primary' ? '内部存储' : volume;
  return rest ? `${name} / ${rest}` : name;
}

/**
 * Ask the OS for a folder.
 *
 * The Tauri plugin is imported lazily: the browser build must not pull a Tauri
 * IPC caller into its main chunk. On Android the native plugin owns the SAF
 * picker and keeps the persisted read grant.
 */
export async function pickFolder(): Promise<string | null> {
  if (androidPlugin) {
    const picked = await androidPlugin.pickFolder();
    return picked && typeof picked.path === 'string' && picked.path ? picked.path : null;
  }
  if (!isDesktopShell || !bridgeBase()) return null;
  try {
    const { open } = await import('@tauri-apps/plugin-dialog');
    const picked = await open({
      directory: true,
      multiple: false,
      title: '选择漫画文件夹',
    });
    return typeof picked === 'string' && picked ? picked : null;
  } catch {
    return null;
  }
}

/** Scan a folder; Rust on desktop, LocalLibraryPlugin on Android. */
export async function scanFolder(root: string): Promise<LocalBook[]> {
  if (androidPlugin) {
    androidBase = '';
    const result = await androidPlugin.scan({ root });
    androidBase = result && typeof result.base === 'string' ? result.base : '';
    return result && Array.isArray(result.books) ? result.books : [];
  }
  return invokeCommand<LocalBook[]>('yecomic_local_scan', { root });
}

export const localLibrary: LocalLibrary = {
  root: readLocalRoot,
  scan: scanFolder,
  pageUrl: (path: string): string => {
    if (androidPlugin) {
      if (!androidBase) return '';
      /* Same origin as the app; LocalWebViewClient answers under this prefix
         and only for paths the last scan registered. */
      return `${androidBase}/${path.split('/').map(encodeURIComponent).join('/')}`;
    }
    const base = bridgeBase();
    if (!base) return '';
    /* The key is a real check in the Rust handler: a page elsewhere on this
       machine can reach 127.0.0.1, but it cannot know the secret, and the
       handler refuses a path outside the granted folders anyway. */
    return `${base}/__yecomic/file?k=${BRIDGE_KEY}&path=${encodeURIComponent(path)}`;
  },
};
