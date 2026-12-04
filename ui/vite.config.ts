// The build of the web UI. It writes the bundle into client/ui/, the folder that `waystone ui` serves, with fixed file names
// and no source maps, so the same sources always give the same bytes. The bundle must work under the CSP of `waystone ui`
// (default-src 'self'): no inline script or style, no data: URL, nothing remote. src/markdown.ts and markdown-it form their
// own chunk, assets/markdown.js, which the app imports and the root test runs with plain node.
import react from '@vitejs/plugin-react';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import { notices } from './build/notices.ts';

const here = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: here,
  base: '/',
  publicDir: resolve(here, 'public'),
  plugins: [react(), notices({ root: here, out: resolve(here, '..', 'THIRD_PARTY_NOTICES.md') })],
  build: {
    outDir: resolve(here, '..', 'client', 'ui'),
    emptyOutDir: true,
    assetsDir: 'assets',
    assetsInlineLimit: 0,
    sourcemap: false,
    target: 'es2022',
    modulePreload: { polyfill: false },
    reportCompressedSize: false,
    rolldownOptions: {
      input: { app: resolve(here, 'index.html') },
      output: {
        // The Markdown module and markdown-it with its dependencies form one chunk with readable export names.
        minifyInternalExports: false,
        codeSplitting: {
          groups: [{ name: 'markdown', test: /[\\/](src[\\/]markdown\.ts|node_modules[\\/](markdown-it|entities|mdurl|uc\.micro|linkify-it|punycode\.js)[\\/])/ }],
        },
        entryFileNames: 'assets/[name].js',
        chunkFileNames: 'assets/[name].js',
        assetFileNames: 'assets/[name][extname]',
      },
    },
  },
});
