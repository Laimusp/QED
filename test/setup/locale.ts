/**
 * Every test worker: one language for the tests, whoever runs `npm test` (T-238). A session in Git Bash has
 * LANG=ru_RU.UTF-8, the board's server (its merge check) none — and under ru_RU bash's `[[ x =~ ^[a-z]+$ ]]` takes
 * capitals: on 05.11 a branch green in the board's merge check turned main red in every session. The value is the merge
 * check's (`CHECK_LOCALE` of src/core/mergecheck.ts, which cannot import this; src/core/mergecheck.test.ts holds the two
 * equal). A test of another locale gives it to its own child (remote.test.ts: vps.sh under en_US and ru_RU).
 *
 * Also acts as the last setup file in `vitest.config.ts`: snapshots the clean worker `process.env` once and restores
 * it (plus spies/env-stubs/timers) after each test file so `isolate: false` worker reuse stays hermetic.
 */
import { afterAll, beforeAll, vi } from 'vitest';
import { readSettings } from '../../src/shared/settings.js';
import { setStartAtTimeZoneReader } from '../../src/shared/startat.js';

export const TEST_LOCALE = 'C.UTF-8';

function applyLocale(): void {
  // LANG, LANGUAGE (gettext reads it before LC_ALL) and every LC_*: LC_ALL alone below
  for (const k of Object.keys(process.env)) if (/^(LANG|LANGUAGE|LC_[A-Z]+)$/i.test(k)) delete process.env[k];
  process.env.LANG = TEST_LOCALE;
  process.env.LC_ALL = TEST_LOCALE;
}

applyLocale();

const BASELINE_ENV_KEY = '__qedTestBaselineEnv';
const g = globalThis as Record<string, unknown>;
let baseline = g[BASELINE_ENV_KEY] as Record<string, string | undefined> | undefined;
if (!baseline) {
  baseline = { ...process.env };
  g[BASELINE_ENV_KEY] = baseline;
}

function restoreBaselineEnv(): void {
  if (!baseline) return;
  for (const k of Object.keys(process.env)) {
    if (!(k in baseline)) delete process.env[k];
  }
  for (const [k, v] of Object.entries(baseline)) {
    if (v === undefined) delete process.env[k];
    else if (process.env[k] !== v) process.env[k] = v;
  }
  applyLocale();
}

beforeAll(() => {
  applyLocale();
});

afterAll(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  restoreBaselineEnv();
  setStartAtTimeZoneReader(() => readSettings().time_zone);
});
