/**
 * Every test file: isolated disposable QED_HOME, QED_CLAUDE_HOME, CODEX_HOME and disabled agent binary stubs
 * (QED_AGY_ACP_BIN, QED_AGY_BIN, QED_CODEX_BIN, QED_CLAUDE_BIN) so no test can ever read or mutate the owner's live
 * ~/.qed / ~/.claude / ~/.codex or launch real agy/codex/claude (T-263).
 *
 * Designed for worker reuse (`isolate: false`): one disposable worker root lives until worker exit; its `qed`,
 * `claude` and `codex` subdirectories and env defaults are reset between test files so files never leak state.
 * A test that needs a fake binary sets the corresponding env var itself; manual e2e runs with QED_E2E_CLAUDE=1 keep
 * QED_CLAUDE_BIN untouched so real Claude Code can be probed.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach } from 'vitest';
import { removeTempPathSync } from '../../src/shared/temp.js';
import { recordLeftoverForTeardown } from '../helpers/temp.js';

interface WorkerHome {
  root: string;
  defaults: Record<string, string>;
  subdirs: readonly string[];
}

const WORKER_HOME_KEY = '__qedTestWorkerHome';
const g = globalThis as Record<string, unknown>;

function ensureWorkerHome(): WorkerHome {
  let state = g[WORKER_HOME_KEY] as WorkerHome | undefined;
  if (!state) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-test-home-'));
    // Register upfront so even completely skipped test files get swept at global teardown.
    recordLeftoverForTeardown(root);
    const binDir = path.join(root, 'bin');
    const qed = path.join(root, 'qed');
    const claude = path.join(root, 'claude');
    const codex = path.join(root, 'codex');
    const defaults: Record<string, string> = {
      QED_HOME: qed,
      QED_CLAUDE_HOME: claude,
      CODEX_HOME: codex,
      QED_AGY_ACP_BIN: path.join(binDir, 'agy-acp.disabled'),
      QED_AGY_BIN: path.join(binDir, 'agy.disabled'),
      QED_CODEX_BIN: path.join(binDir, 'codex.disabled'),
    };
    if (!process.env.QED_E2E_CLAUDE) defaults.QED_CLAUDE_BIN = path.join(binDir, 'claude.disabled');
    state = { root, defaults, subdirs: [qed, claude, codex] };
    g[WORKER_HOME_KEY] = state;
    process.once('exit', () => {
      if (!removeTempPathSync(root, { retries: 3, retryDelayMs: 15 })) recordLeftoverForTeardown(root);
    });
  }
  return state;
}

const home = ensureWorkerHome();

function applyDefaults(force: boolean): void {
  delete process.env.CLAUDE_CONFIG_DIR;
  for (const [k, v] of Object.entries(home.defaults)) {
    if (force || !process.env[k]) process.env[k] = v;
  }
}

function cleanSubdirs(): void {
  for (const d of home.subdirs) removeTempPathSync(d, { retries: 3, retryDelayMs: 15 });
}

applyDefaults(true);

beforeAll(() => {
  cleanSubdirs();
  applyDefaults(true);
});

// Restore any stub deleted by a previous test's afterEach without clobbering overrides set in beforeAll/beforeEach.
beforeEach(() => {
  applyDefaults(false);
});

afterAll(() => {
  applyDefaults(true);
  cleanSubdirs();
});
