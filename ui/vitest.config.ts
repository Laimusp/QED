// Unit tests for pure UI functions (no DOM). Run: npx vitest run --config ui/vitest.config.ts
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const here = path.dirname(fileURLToPath(import.meta.url));

// 8 isolated worker threads (D-2026-12-25-T386): cuts RSS ~2.5x vs default forks while keeping full per-file
// isolation (non-isolated multi-worker UI hangs Vitest v5 in cold junctioned merge-check worktrees).
export default defineConfig({
  root: here,
  define: { __QED_VERSION__: JSON.stringify('0.0.0-test') },
  resolve: {
    alias: { '@shared': path.resolve(here, '../src/shared') },
  },
  test: {
    environment: 'node',
    pool: 'threads',
    maxWorkers: 8,
    setupFiles: [path.resolve(here, '../test/setup/home.ts')],
    include: ['src/**/*.test.ts'],
    testTimeout: 10_000,
  },
});
