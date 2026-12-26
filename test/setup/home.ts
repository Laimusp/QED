/**
 * Every test file: isolated disposable QED_HOME, QED_CLAUDE_HOME, CODEX_HOME and disabled agent binary stubs
 * (QED_AGY_ACP_BIN, QED_AGY_BIN, QED_CODEX_BIN, QED_CLAUDE_BIN) so no test can ever read or mutate the owner's live
 * ~/.qed / ~/.claude / ~/.codex or launch real agy/codex/claude (T-263).
 *
 * A test that needs a fake binary sets the corresponding env var itself; manual e2e runs with QED_E2E_CLAUDE=1 keep
 * QED_CLAUDE_BIN untouched so real Claude Code can be probed.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach } from 'vitest';
import { removeTempPathSync } from '../../src/shared/temp.js';
import { recordLeftoverForTeardown } from '../helpers/temp.js';

const CLEANUP_KEY = '__qedTestHomeDirs';
const g = globalThis as Record<string, unknown>;
let tracked = g[CLEANUP_KEY] as Set<string> | undefined;
if (!tracked) {
  tracked = new Set<string>();
  g[CLEANUP_KEY] = tracked;
  process.once('exit', () => {
    for (const d of tracked!) {
      if (!removeTempPathSync(d, { retries: 3, retryDelayMs: 15 })) recordLeftoverForTeardown(d);
    }
  });
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-test-home-'));
tracked.add(root);
// Register upfront so even completely skipped test files (where afterAll never runs) get swept at global teardown.
recordLeftoverForTeardown(root);

const binDir = path.join(root, 'bin');
const defaults: Record<string, string> = {
  QED_HOME: path.join(root, 'qed'),
  QED_CLAUDE_HOME: path.join(root, 'claude'),
  CODEX_HOME: path.join(root, 'codex'),
  QED_AGY_ACP_BIN: path.join(binDir, 'agy-acp.disabled'),
  QED_AGY_BIN: path.join(binDir, 'agy.disabled'),
  QED_CODEX_BIN: path.join(binDir, 'codex.disabled'),
};
if (!process.env.QED_E2E_CLAUDE) defaults.QED_CLAUDE_BIN = path.join(binDir, 'claude.disabled');

delete process.env.CLAUDE_CONFIG_DIR;
for (const [k, v] of Object.entries(defaults)) process.env[k] = v;

// Restore any stub deleted by a previous test's afterEach without clobbering overrides set in beforeAll/beforeEach.
beforeEach(() => {
  delete process.env.CLAUDE_CONFIG_DIR;
  for (const [k, v] of Object.entries(defaults)) {
    if (!process.env[k]) process.env[k] = v;
  }
});

afterAll(() => {
  if (removeTempPathSync(root)) tracked!.delete(root);
  else recordLeftoverForTeardown(root);
});
