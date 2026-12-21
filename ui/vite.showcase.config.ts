/**
 * Builds the design-system showcase (ui/showcase.html) separately from the app:
 *   npx vite build ui --config ui/vite.showcase.config.ts
 * Output: dist/ui-showcase. The app build (vite.config.ts) only picks up index.html, so the showcase never ships.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, mergeConfig } from 'vite';
import base from './vite.config.ts';

const here = path.dirname(fileURLToPath(import.meta.url));

export default mergeConfig(
  base,
  defineConfig({
    build: {
      outDir: path.resolve(here, '../dist/ui-showcase'),
      emptyOutDir: true,
      rollupOptions: { input: path.resolve(here, 'showcase.html') },
    },
  }),
);
