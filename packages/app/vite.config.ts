import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';
import { fileURLToPath, URL } from 'node:url';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as {
  version: string;
};

export default defineConfig({
  plugins: [react()],
  /* The browser build has no native shell to ask, and the settings footer used
     to go blank there. Baked in at build time from the same package.json that
     `scripts/sync-version.mjs` treats as the source of truth. */
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  // The bundle is served from the APK's local web root, where absolute paths
  // are fine but relative ones are safer across Capacitor's schemes.
  base: './',
  resolve: {
    alias: {
      '@yohaku/site': fileURLToPath(new URL('../site-api/src/index.ts', import.meta.url)),
      '@yohaku/source': fileURLToPath(new URL('../source/src/index.ts', import.meta.url)),
    },
  },
  build: {
    target: 'es2019',
    outDir: 'dist',
    assetsDir: 'assets',
    cssCodeSplit: false,
    sourcemap: false,
    chunkSizeWarningLimit: 900,
  },
  server: {
    port: 5178,
  },
});
