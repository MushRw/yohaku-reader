/**
 * Dropping a `.ysrc` on the window installs it.
 *
 * It calls the same `installScriptSource` the settings button calls, so a
 * dropped file and a picked file cannot disagree about what an import is.
 *
 * The desktop shell has to hand drag-and-drop to the web view for this to fire
 * (`dragDropEnabled: false` in `tauri.conf.json`): Tauri otherwise swallows the
 * drop and offers filesystem paths, which would need a plugin and a second code
 * path. In a browser and on Android the DOM event is the only mechanism anyway,
 * so one listener covers all three — which is the point of putting it here
 * rather than behind a platform check.
 */

import { useEffect, useRef, useState } from 'react';
import { activateImportedSource } from './active';
import { navigate } from './router';
import { installNotice, installScriptSource } from './sources';

/** Extension first: the MIME type for a `.ysrc` is whatever the OS guessed. */
function isPackage(file: File): boolean {
  return file.name.toLowerCase().endsWith('.ysrc') || file.type === 'application/zip';
}

export function useDropSource(notify: (message: string) => void): boolean {
  const [dropping, setDropping] = useState(false);

  /* The toast comes from the app store and may be a fresh function each render;
     keeping it in a ref means the listeners are attached once, not on every
     paint. */
  const notifyRef = useRef(notify);
  notifyRef.current = notify;

  useEffect(() => {
    /* dragenter/dragleave fire for every child element, so a plain boolean
       flickers as the pointer crosses the card under the cursor. Counting
       entries is what makes the hint hold still. */
    let depth = 0;

    const carriesFiles = (event: DragEvent) =>
      Array.from(event.dataTransfer?.types ?? []).includes('Files');

    const onEnter = (event: DragEvent) => {
      if (!carriesFiles(event)) return;
      depth += 1;
      setDropping(true);
    };

    const onOver = (event: DragEvent) => {
      if (!carriesFiles(event)) return;
      /* Cancelling dragover is what tells the browser this is a drop target.
         Without it the drop navigates and the app is replaced by the file. */
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    };

    const onLeave = (event: DragEvent) => {
      if (!carriesFiles(event)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) setDropping(false);
    };

    const onDrop = (event: DragEvent) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      depth = 0;
      setDropping(false);

      const files = Array.from(event.dataTransfer?.files ?? []);
      /* One gesture installs one source. Installing every package in a dropped
         batch would be a surprise, and the second one would silently replace
         the first if they shared an id. */
      const file = files.find((item) => isPackage(item));
      if (!file) {
        notifyRef.current(files.length > 0 ? '只认 .ysrc 图源包' : '没有拿到文件');
        return;
      }
      void installScriptSource(file)
        .then((outcome) => {
          /* Dropping a package on the window is a request to read it, not just
             to file it away: switch over and land on its home screen, so the
             drop visibly did something. */
          activateImportedSource(outcome.record.id);
          navigate({ name: 'home' }, true);
          notifyRef.current(installNotice(outcome));
        })
        .catch((error: unknown) =>
          notifyRef.current(error instanceof Error ? error.message : '这个文件读不了'),
        );
    };

    window.addEventListener('dragenter', onEnter);
    window.addEventListener('dragover', onOver);
    window.addEventListener('dragleave', onLeave);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragenter', onEnter);
      window.removeEventListener('dragover', onOver);
      window.removeEventListener('dragleave', onLeave);
      window.removeEventListener('drop', onDrop);
    };
  }, []);

  return dropping;
}
