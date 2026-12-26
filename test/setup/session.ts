/**
 * Every test worker: no trace of the Claude Code session or the board's terminal the tests run in (T-225). `npm test`
 * runs in a task's session too, and `qed start` in a test would take that session — and since T-225 refuse a task that
 * is not the terminal's own. The merge check runs the tests from the board's server, which has none of these: here as
 * there. A test that needs one sets it itself.
 *
 * Strips every `QED_*` env var except the test harness's own isolation/config vars so live session vars
 * (`QED_SESSION`, `QED_TASK`, `QED_REPO`, `QED_CWD`, `QED_PORT`, `QED_MODEL`, `QED_OWNER_HOME`, etc.) never leak.
 */
import { beforeAll } from 'vitest';

const HARNESS_QED_ENV = new Set([
  'QED_HOME',
  'QED_CLAUDE_HOME',
  'QED_AGY_ACP_BIN',
  'QED_AGY_BIN',
  'QED_CODEX_BIN',
  'QED_CLAUDE_BIN',
  'QED_E2E_CLAUDE',
  'QED_TEMP_CLEAN',
  'QED_TEST_TPL_DIR',
  'QED_PTY_HOST',
  'QED_UPDATE_CHECK',
  'QED_MERGE_CHECK',
  'QED_MERGE_SUITE',
  'QED_MERGE_BASE',
  'QED_MERGE_HEAD',
]);

export function clearSessionEnv(): void {
  delete process.env.CLAUDE_CODE_SESSION_ID;
  for (const k of Object.keys(process.env)) {
    if (k.startsWith('QED_') && !HARNESS_QED_ENV.has(k)) delete process.env[k];
  }
}

clearSessionEnv();

beforeAll(() => {
  clearSessionEnv();
});
