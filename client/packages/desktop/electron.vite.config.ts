import { resolve } from 'node:path';
import { defineConfig } from 'electron-vite';

// electron-vite already externalizes `electron`, but only on a Vite it
// supports. Desktop 0.4.1 was built on Vite 8, which inlined the electron npm
// package; its index.js then relaunched the app in an endless chain. Keep the
// runtime module external here too. scripts/verify-bundle.mjs checks both.
const electronExternal = ['electron', /^electron\/.+/];

export default defineConfig({
  main: {
    build: {
      outDir: 'out/main',
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/main/index.ts') },
        external: electronExternal,
      },
    },
  },
  preload: {
    build: {
      outDir: 'out/preload',
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/preload/index.ts'),
          updateBox: resolve(__dirname, 'src/preload/updateBox.ts'),
        },
        external: electronExternal,
        output: { format: 'cjs', entryFileNames: '[name].js' },
      },
    },
  },
  // Renderer is intentionally minimal — @meza/web's pre-built output is copied
  // into out/renderer/ after this build. emptyOutDir is disabled to prevent
  // electron-vite from wiping the renderer directory if build ordering changes.
  renderer: {
    build: {
      emptyOutDir: false,
    },
  },
});
