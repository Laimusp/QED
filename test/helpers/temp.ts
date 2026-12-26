/**
 * Unified temporary file/directory helper for QED tests (T-392).
 *
 * - `makeTempDir(prefix)` creates a temp folder under `os.tmpdir()` and registers it for guaranteed cleanup via
 *   `removeTempPath` / `removeTempPathSync` (clears read-only attributes including `.git/objects/*` on Windows,
 *   never follows symlinks or junctions, retries transient Windows locks).
 * - `trackTemp(p)` registers any temp path (e.g. `mergeCheckDir(repo)` or `snapshotsDir(repo)`) for the same cleanup.
 * - `rmTemp(p)` removes a path immediately using `removeTempPathSync` and drops it from tracking if removed.
 *
 * Cleanup scope (driven by `test/setup/temp.ts` registered in `vitest.config.ts`):
 * - `afterEach` / `afterAll` run asynchronously (`removeTempPath`) so Vitest worker event loops never stall on
 *   `Atomics.wait` while async close handlers release Windows handles.
 * - Sibling state files (`<dir>-recent.json`, `<dir>-projects.json`, `<dir>-session-order.json`, `<dir>-settings.json`)
 *   placed next to temp dirs directly under `os.tmpdir()` are unlinked only if they exist as regular files.
 * - Anything still locked by an OS handle until worker exit is retried on worker `process.once('exit')` and handed off
 *   to `test/setup/merge-cli.ts` global teardown (which strictly validates each path before removal).
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isOrphanQedTempName, removeTempPath, removeTempPathSync } from '../../src/shared/temp.js';

export const LEFTOVERS_FILENAME = '.leftovers';

const SIBLING_SUFFIXES = [
  '-recent.json',
  '-projects.json',
  '-session-order.json',
  '-settings.json',
] as const;

const STATE_KEY = '__qedTestTempState';
const g = globalThis as Record<string, unknown>;

interface TempState {
  activeTests: number;
  testTracked: Set<string>;
  fileTracked: Set<string>;
  /** Paths created during the current test file so `afterAll` sweeps anything re-created during server shutdown. */
  fileSeen: Set<string>;
  exitTracked: Set<string>;
  rawMkdtempSync: typeof fs.mkdtempSync;
  sharedTplDir: string | undefined;
}

function getState(): TempState {
  let state = g[STATE_KEY] as TempState | undefined;
  if (!state) {
    state = {
      activeTests: 0,
      testTracked: new Set<string>(),
      fileTracked: new Set<string>(),
      fileSeen: new Set<string>(),
      exitTracked: new Set<string>(),
      rawMkdtempSync: fs.mkdtempSync.bind(fs),
      sharedTplDir: process.env.QED_TEST_TPL_DIR,
    };
    g[STATE_KEY] = state;
    process.once('exit', () => {
      const all = new Set<string>([...state!.testTracked, ...state!.fileTracked, ...state!.fileSeen, ...state!.exitTracked]);
      state!.testTracked.clear();
      state!.fileTracked.clear();
      state!.fileSeen.clear();
      state!.exitTracked.clear();
      for (const p of all) {
        if (!removeWithSiblingsSync(p, { retries: 2, retryDelayMs: 15 })) recordLeftoverForTeardown(p);
      }
    });
  } else if (!state.sharedTplDir && process.env.QED_TEST_TPL_DIR) {
    state.sharedTplDir = process.env.QED_TEST_TPL_DIR;
  }
  return state;
}

function normPath(p: string): string {
  const r = path.resolve(p);
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

function sameDir(a: string, b: string): boolean {
  return normPath(a) === normPath(b);
}

function siblingPathsFor(target: string): string[] {
  if (!sameDir(path.dirname(target), os.tmpdir())) return [];
  const base = path.basename(target);
  if (!base.startsWith('qed-')) return [];
  return SIBLING_SUFFIXES.map((s) => `${target}${s}`);
}

/** Unlinks a sibling file only when it exists as a regular file (never recursively deletes a directory or symlink). */
function removeSiblingFileSync(file: string, opts?: { retries?: number; retryDelayMs?: number }): boolean {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT';
  }
  if (!st.isFile()) return true;
  return removeTempPathSync(file, opts);
}

async function removeSiblingFileAsync(file: string, opts?: { retries?: number; retryDelayMs?: number }): Promise<boolean> {
  let st: fs.Stats;
  try {
    st = await fsp.lstat(file);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT';
  }
  if (!st.isFile()) return true;
  return removeTempPath(file, opts);
}

function removeWithSiblingsSync(target: string, opts?: { retries?: number; retryDelayMs?: number }): boolean {
  let ok = removeTempPathSync(target, opts);
  for (const sib of siblingPathsFor(target)) {
    if (!removeSiblingFileSync(sib, opts)) ok = false;
  }
  return ok;
}

async function removeWithSiblingsAsync(target: string, opts?: { retries?: number; retryDelayMs?: number }): Promise<boolean> {
  let ok = await removeTempPath(target, opts);
  for (const sib of siblingPathsFor(target)) {
    if (!(await removeSiblingFileAsync(sib, opts))) ok = false;
  }
  return ok;
}

/**
 * Validates that a path recorded in `.leftovers` is strictly inside `os.tmpdir()` and belongs to QED's known test
 * artifacts (either a known orphan test dir/file directly in `os.tmpdir()`, or a per-project hash subfolder under
 * `os.tmpdir()/qed-merge/` or `os.tmpdir()/qed-review/`). Prevents global teardown from ever deleting arbitrary paths.
 */
export function isAllowedTeardownTempPath(target: string, tmpRoot = os.tmpdir()): boolean {
  if (!target) return false;
  const resolved = path.resolve(target);
  const root = path.resolve(tmpRoot);
  const rel = path.relative(normPath(root), normPath(resolved));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  const parts = rel.split(path.sep);
  const top = path.basename(parts.length === 1 ? resolved : path.join(root, parts[0]));
  if (parts.length === 1) {
    return isOrphanQedTempName(top, true) || isOrphanQedTempName(top, false);
  }
  // Allow per-test hashed subdirectories strictly inside qed-merge/<16hex> or qed-review/<16hex>
  if (parts.length === 2 && (parts[0] === 'qed-merge' || parts[0] === 'qed-review') && /^[0-9a-f]{16}$/i.test(parts[1])) {
    return true;
  }
  return false;
}

/** Records a path that stayed locked while a worker ran so `globalSetup` teardown removes it after all workers exit. */
export function recordLeftoverForTeardown(target: string): void {
  if (!target || !isAllowedTeardownTempPath(target)) return;
  const dir = getState().sharedTplDir || process.env.QED_TEST_TPL_DIR;
  if (!dir) return;
  try {
    if (fs.existsSync(dir)) {
      const candidates = [target, ...siblingPathsFor(target)].filter((p) => isAllowedTeardownTempPath(p));
      if (candidates.length) fs.appendFileSync(path.join(dir, LEFTOVERS_FILENAME), candidates.join('\n') + '\n', 'utf8');
    }
  } catch {
    /* best effort */
  }
}

/** Registers a temporary file or folder for automatic cleanup at the end of the current test (or file for `beforeAll`). */
export function trackTemp(target: string): string {
  if (!target) return target;
  const st = getState();
  st.fileSeen.add(target);
  if (st.activeTests > 0) st.testTracked.add(target);
  else st.fileTracked.add(target);
  return target;
}

/** Removes `target` from automatic tracking (for helpers that manage their own lifetime, e.g. repo template cache). */
export function untrackTemp(target: string): void {
  const st = getState();
  st.testTracked.delete(target);
  st.fileTracked.delete(target);
  st.fileSeen.delete(target);
  st.exitTracked.delete(target);
}

/** Creates a temp directory under `os.tmpdir()` and registers it for automatic cleanup in `afterEach`/`afterAll`. */
export function makeTempDir(prefix = 'qed-test-'): string {
  const st = getState();
  const dir = st.rawMkdtempSync(path.join(os.tmpdir(), prefix));
  return trackTemp(dir);
}

/** Immediately removes a temporary file/folder safely (read-only + junction safe). Returns true if gone. */
export function rmTemp(target: string): boolean {
  const gone = removeWithSiblingsSync(target);
  if (gone) untrackTemp(target);
  return gone;
}

/** @internal Called by `test/setup/temp.ts` in `beforeEach`. */
export function _beginTestTempScope(): void {
  getState().activeTests++;
}

async function mapConcurrent<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  if (!items.length) return;
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const item = items[i++];
      await fn(item);
    }
  });
  await Promise.all(workers);
}

/** @internal Called by `test/setup/temp.ts` in `afterEach` (async, non-blocking, bounded concurrency). */
export async function _endTestTempScopeAsync(): Promise<void> {
  const st = getState();
  st.activeTests = Math.max(0, st.activeTests - 1);
  // Concurrent tests share `testTracked`; wait until no sibling test is still active before sweeping.
  if (st.activeTests > 0) return;
  const batch = [...st.testTracked];
  st.testTracked.clear();
  await mapConcurrent(batch, 8, async (p) => {
    if (!(await removeWithSiblingsAsync(p))) st.fileTracked.add(p);
  });
}

/** @internal Called by `test/setup/temp.ts` in `afterAll` (async, non-blocking, bounded concurrency). */
export async function _endFileTempScopeAsync(): Promise<void> {
  const st = getState();
  st.activeTests = 0;
  const batch = new Set<string>([...st.testTracked, ...st.fileTracked]);
  // Re-check any previously deleted path from this file only if it reappeared during afterAll shutdown (e.g. persistSession).
  for (const p of st.fileSeen) {
    if (!batch.has(p) && fs.existsSync(p)) batch.add(p);
  }
  st.testTracked.clear();
  st.fileTracked.clear();
  st.fileSeen.clear();
  await mapConcurrent([...batch], 8, async (p) => {
    if (!(await removeWithSiblingsAsync(p))) {
      st.exitTracked.add(p);
      recordLeftoverForTeardown(p);
    }
  });
}

/** @internal Original unwrapped `fs.mkdtempSync` saved before `test/setup/temp.ts` installs tracking. */
export function _rawMkdtempSync(): typeof fs.mkdtempSync {
  return getState().rawMkdtempSync;
}

/** @internal Captured initial `QED_TEST_TPL_DIR` from globalSetup before any test mutates `process.env`. */
export function _sharedTplDir(): string | undefined {
  return getState().sharedTplDir;
}
