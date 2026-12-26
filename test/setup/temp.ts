/**
 * Every test worker (T-392):
 * 1. Forces `QED_TEMP_CLEAN=off` unconditionally so any `qed serve` spawned by tests never sweeps the owner's real
 *    `os.tmpdir()`, even if `QED_TEMP_CLEAN=on` was set in the outer shell.
 * 2. Hooks `beforeEach` / `afterEach` / `afterAll` to asynchronously remove temp folders/files registered via
 *    `test/helpers/temp.ts` (`makeTempDir` / `trackTemp`) as well as direct `fs.mkdtempSync(path.join(os.tmpdir(), 'qed...'))`
 *    calls using `removeTempPath` (read-only safe for `.git/objects` on Windows, symlink/junction safe, non-blocking).
 *
 * Note: Vitest runs setup `afterEach`/`afterAll` after normal test-file `afterEach`/`afterAll` hooks in sequential tests
 * (stack order). Tests that use `beforeEach` cleanup callbacks or concurrent tests should prefer explicit `rmTemp`.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach } from 'vitest';
import { _beginTestTempScope, _endFileTempScopeAsync, _endTestTempScopeAsync, _rawMkdtempSync, _sharedTplDir, trackTemp } from '../helpers/temp.js';

// Force off unconditionally in test workers; tests of TempCleanService pass an explicit isolated `tmpDir` and `env: {}`.
process.env.QED_TEMP_CLEAN = 'off';
const initialTplDir = _sharedTplDir() ?? process.env.QED_TEST_TPL_DIR;

const PATCHED_KEY = '__qedTempMkdtempPatched';
const g = globalThis as Record<string, unknown>;

function sameDir(a: string, b: string): boolean {
  const na = path.resolve(a);
  const nb = path.resolve(b);
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function shouldAutoTrack(created: string): boolean {
  if (typeof created !== 'string' || !created) return false;
  if (!sameDir(path.dirname(created), os.tmpdir())) return false;
  const base = path.basename(created);
  return base.startsWith('qed-') || base.startsWith('qed ') || base.startsWith('claude-home-');
}

if (!g[PATCHED_KEY]) {
  g[PATCHED_KEY] = true;
  const origSync = _rawMkdtempSync();
  const wrappedSync = ((prefix: fs.PathLike, options?: fs.EncodingOption) => {
    const out = options === undefined ? origSync(prefix) : origSync(prefix, options as never);
    if (typeof out === 'string' && shouldAutoTrack(out)) trackTemp(out);
    return out;
  }) as typeof fs.mkdtempSync;
  fs.mkdtempSync = wrappedSync;

  const origAsync = fsp.mkdtemp.bind(fsp);
  const wrappedAsync = (async (prefix: fs.PathLike, options?: fs.EncodingOption) => {
    const out = options === undefined ? await origAsync(prefix) : await origAsync(prefix, options as never);
    if (typeof out === 'string' && shouldAutoTrack(out)) trackTemp(out);
    return out;
  }) as typeof fsp.mkdtemp;
  fsp.mkdtemp = wrappedAsync;
}

beforeEach(() => {
  process.env.QED_TEMP_CLEAN = 'off';
  if (!process.env.QED_TEST_TPL_DIR && initialTplDir) process.env.QED_TEST_TPL_DIR = initialTplDir;
  _beginTestTempScope();
});

afterEach(async () => {
  await _endTestTempScopeAsync();
});

afterAll(async () => {
  await _endFileTempScopeAsync();
});
