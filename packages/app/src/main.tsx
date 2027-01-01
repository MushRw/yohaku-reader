// Must stay first: copies legacy `yohaku.*` storage keys before the modules
// that read them at load time (prefs, theme) initialise. No network here.
import './lib/legacyStorage';
// Must stay before any request runs: installs the desktop HTTP bridge.
import './lib/native-bridge';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';
import { App } from './app';
import { AppProvider } from './lib/store';
import { installBackButton } from './lib/backButton';
import { installSideScroll } from './lib/sideScroll';
import { bootScriptSources } from './lib/sources';
import { isDesktopShell } from './lib/native-bridge';

const container = document.getElementById('root');
if (!container) throw new Error('root element missing');

/* The frameless desktop window puts a 32px caption above the app, so the shell
   stops being a full-height block and becomes a column: caption, then content.
   Set on <html> because the shell mounts a frame after this runs. */
if (isDesktopShell) document.documentElement.classList.add('desktop-shell');

/* Before the first render: the gesture can arrive while the tree is mounting,
   and an unhandled press finishes the activity. */
installBackButton();

/* Wheel and press-drag for the sideways rows (rails, chip strips); touch
   devices already scroll these natively and never deliver a wheel. */
installSideScroll();

/* Installed source packages live in IndexedDB, so they register a beat after
   boot and announce themselves; nothing waits on them. */
void bootScriptSources();

createRoot(container).render(
  <StrictMode>
    <AppProvider>
      <App />
    </AppProvider>
  </StrictMode>,
);
