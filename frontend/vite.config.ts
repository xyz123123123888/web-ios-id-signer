import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const frontendDir = dirname(fileURLToPath(import.meta.url));
const repoRootDir = resolve(frontendDir, '..');

export default defineConfig({
  // GitHub Pages serves project sites from /<repo>/, so the workflow sets
  // PAGES_BASE. The extension build keeps the default absolute root.
  base: process.env['PAGES_BASE'] ?? '/',
  plugins: [react(), tailwindcss()],
  server: {
    fs: {
      allow: [repoRootDir],
    },
    proxy: {
      '/wisp': { target: 'ws://localhost:8787', ws: true },
    },
  },
  resolve: {
    alias: {
      webmuxd: resolve(frontendDir, 'src/webmuxd-browser.js'),
    },
  },
  optimizeDeps: {
    include: ['jszip', 'node-forge', 'fflate'],
    exclude: [
      '@lbr77/anisette-js',
      '@lbr77/anisette-js/browser',
      '@lbr77/zsign-wasm-resigner-wrapper',
    ],
  },
  build: {
    commonjsOptions: {
      include: [/node_modules/],
    },
  },
});
