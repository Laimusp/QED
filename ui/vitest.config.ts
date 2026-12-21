// Unit tests for pure UI functions (no DOM). Run: npx vitest run --config ui/vitest.config.ts
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const here = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: here,
  define: { __QED_VERSION__: JSON.stringify('0.0.0-test') },
  resolve: {
    alias: { '@shared': path.resolve(here, '../src/shared') },
  },
  test: {
    environment: 'node',
    setupFiles: [path.resolve(here, '../test/setup/home.ts')],
    include: ['src/**/*.test.ts'],
    testTimeout: 10_000,
  },
});
