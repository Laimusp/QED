import { defineConfig } from 'vitest/config';
import fs from 'node:fs';
import os from 'node:os';
import { BalancedSequencer } from './test/setup/sequencer.js';

// Windows can give the runner an 8.3 profile path. Git reports the long one, so make
// the fixtures, their subprocesses and the merge checks agree before workers start.
if (process.platform === 'win32') {
  const tmp = fs.realpathSync.native(os.tmpdir());
  process.env.TEMP = tmp;
  process.env.TMP = tmp;
}

// disposable QED_HOME/QED_CLAUDE_HOME/CODEX_HOME and disabled agent stubs: tests never touch live ~/.qed or real agents (T-263)
// a server on a free port never gets one that fetch refuses (T-150): Windows may hand out 5060, 6000, 6666…
// `qed serve` in a test starts no terminal holder (T-173) and never asks GitHub for a newer release (T-184)
// and no test takes the Claude Code session or the board's terminal it runs in (T-225)
// and every run has the merge check's language, a session's and the board's alike (T-238)
// and every test cleans up its temp folders/files safely including read-only .git/objects on Windows (T-392)
const SETUP_FILES = [
  'test/setup/home.ts',
  'test/setup/temp.ts',
  'test/setup/ports.ts',
  'test/setup/ptyhost.ts',
  'test/setup/update.ts',
  'test/setup/session.ts',
  'test/setup/locale.ts',
];

// Files that mutate process-global module mocks (`vi.mock`, `vi.resetModules`) or `process.chdir`.
const ISOLATED_TESTS = [
  'src/server/pty.kill.test.ts',
  'src/shared/exe.test.ts',
];

export default defineConfig({
  test: {
    testTimeout: 30_000,
    hookTimeout: 30_000,
    globalSetup: ['test/setup/merge-cli.ts'],
    sequence: {
      sequencer: BalancedSequencer,
    },
    projects: [
      {
        extends: true,
        test: {
          name: 'backend',
          pool: 'forks',
          isolate: false,
          include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
          exclude: ['ui/**', 'node_modules/**', 'dist/**', ...ISOLATED_TESTS],
          setupFiles: SETUP_FILES,
        },
      },
      {
        extends: true,
        test: {
          name: 'backend-isolated',
          pool: 'forks',
          isolate: true,
          include: ISOLATED_TESTS,
          setupFiles: SETUP_FILES,
        },
      },
    ],
  },
});
