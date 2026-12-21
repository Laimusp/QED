import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const here = path.dirname(fileURLToPath(import.meta.url));
// QED_BACKEND_PORT: point the dev proxy at a mock on another port (the real server keeps 4242)
const backendPort = process.env.QED_BACKEND_PORT || '4242';
const backend = `http://127.0.0.1:${backendPort}`;
/** the version this interface is built of (T-184): a board older than its server reloads after an update */
const version = String((JSON.parse(fs.readFileSync(path.resolve(here, '../package.json'), 'utf8')) as { version?: unknown }).version ?? '');

export default defineConfig({
  root: here,
  plugins: [react()],
  define: { __QED_VERSION__: JSON.stringify(version) },
  resolve: {
    alias: { '@shared': path.resolve(here, '../src/shared') },
  },
  build: {
    outDir: path.resolve(here, '../dist/ui'),
    emptyOutDir: true,
    sourcemap: false,
    // Safari 16.0 (an iPhone 8 stays on iOS 16, T-216): syntax it lacks is lowered — class static blocks, and a regex
    // lookbehind becomes `new RegExp` (an error where it runs, not a blank board); the UI's own code has no lookbehind
    // at all (test/safari16.test.ts)
    target: ['es2022', 'safari16'],
  },
  server: {
    port: 5173,
    host: '127.0.0.1',
    proxy: {
      '/api': { target: backend },
      '/hook': { target: backend },
      '/ws': { target: `ws://127.0.0.1:${backendPort}`, ws: true },
    },
    fs: { allow: [path.resolve(here, '..')] },
  },
});
