/**
 * The desktop side of the local library.
 *
 * Three small pieces the `LocalSource` cannot own:
 *
 *  - where the shelf folder is remembered (one localStorage key, read
 *    synchronously so the source can answer `configured` during a render);
 *  - asking the OS for a folder, which is a Tauri dialog — a webview file
 *    input never hands back a real path;
 *  - turning an absolute path into something an `<img>` will load. The webview
 *    refuses `file://` from an `http://` page, so page bytes come from the
 *    shell's loopback server, which only serves paths under a folder the user
 *    picked.
 *
 * Everything here is a no-op in the browser and on Android: `isDesktopShell`
 * is false, the folder is never set, and the source simply has nothing.
 */

import type { LocalBook, LocalLibrary } from '@yohaku/source';
import { BRIDGE_KEY, bridgeBase, invokeCommand, isDesktopShell } from './native-bridge';

const ROOT_KEY = 'yohaku.localRoot';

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
}

/**
 * Ask the OS for a folder.
 *
 * The plugin is imported lazily: the browser build must not pull a Tauri IPC
 * caller into its main chunk, and on Android the import would succeed and then
 * fail at invoke time, which is a worse error than "no picker here".
 */
export async function pickFolder(): Promise<string | null> {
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

/** Scan a folder; the command is the Rust half of this file. */
export async function scanFolder(root: string): Promise<LocalBook[]> {
  return invokeCommand<LocalBook[]>('yohaku_local_scan', { root });
}

export const localLibrary: LocalLibrary = {
  root: readLocalRoot,
  scan: scanFolder,
  pageUrl: (path: string): string => {
    const base = bridgeBase();
    if (!base) return '';
    /* The key is a real check in the Rust handler: a page elsewhere on this
       machine can reach 127.0.0.1, but it cannot know the secret, and the
       handler refuses a path outside the granted folders anyway. */
    return `${base}/__yohaku/file?k=${BRIDGE_KEY}&path=${encodeURIComponent(path)}`;
  },
};
