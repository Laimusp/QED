/**
 * Shared test helper: lazy template cache for temporary git repos.
 * When `QED_TEST_TPL_DIR` is set by `test/setup/merge-cli.ts`, templates are built at most once per Vitest run across
 * all workers (published atomically via rename) and copied with `fs.cpSync`, replacing ~9 git spawns per test with one
 * filesystem copy. Without it, falls back to a per-worker cache cleaned on worker exit.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initTestRepo } from '../../src/shared/git.js';
import { removeTempPathSync } from '../../src/shared/temp.js';
import { _sharedTplDir, recordLeftoverForTeardown, untrackTemp } from './temp.js';

const INITIAL_SHARED_TPL_DIR = _sharedTplDir() ?? process.env.QED_TEST_TPL_DIR;

const CACHE_KEY = '__qedRepoTemplates';
const OWNED_KEY = '__qedRepoTemplatesOwned';
const g = globalThis as Record<string, unknown>;

let cache = g[CACHE_KEY] as Map<string, string> | undefined;
let owned = g[OWNED_KEY] as Set<string> | undefined;
if (!cache) {
  cache = new Map<string, string>();
  owned = new Set<string>();
  g[CACHE_KEY] = cache;
  g[OWNED_KEY] = owned;
  process.once('exit', () => {
    for (const dir of owned!) {
      if (!removeTempPathSync(dir, { retries: 3, retryDelayMs: 15 })) recordLeftoverForTeardown(dir);
    }
  });
}

function getTemplate(key: string, build: (dir: string) => void): string {
  const hit = cache!.get(key);
  if (hit && fs.existsSync(hit)) return hit;

  const sharedRoot = process.env.QED_TEST_TPL_DIR || INITIAL_SHARED_TPL_DIR;
  if (sharedRoot && fs.existsSync(sharedRoot)) {
    const id = createHash('sha1').update(key).digest('hex').slice(0, 16);
    const shared = path.join(sharedRoot, id);
    if (fs.existsSync(shared)) {
      cache!.set(key, shared);
      return shared;
    }
    const staging = fs.mkdtempSync(path.join(sharedRoot, '.tmp-'));
    try {
      build(staging);
    } catch (e) {
      removeTempPathSync(staging);
      throw e;
    }
    try {
      fs.renameSync(staging, shared);
      cache!.set(key, shared);
      return shared;
    } catch {
      // Another worker won the race (EEXIST/EPERM/ENOTEMPTY on Windows): use the published template if present.
      if (fs.existsSync(shared)) {
        removeTempPathSync(staging);
        cache!.set(key, shared);
        return shared;
      }
      // Otherwise keep our built staging dir for this worker; globalSetup teardown removes sharedRoot.
      cache!.set(key, staging);
      return staging;
    }
  }

  const tpl = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-tpl-'));
  untrackTemp(tpl);
  try {
    build(tpl);
  } catch (e) {
    removeTempPathSync(tpl);
    throw e;
  }
  cache!.set(key, tpl);
  owned!.add(tpl);
  return tpl;
}

/**
 * Copies a lazily built template repo identified by `key` into `dest` and returns `dest`.
 * `build` runs at most once per run (or per worker without `QED_TEST_TPL_DIR`) for each `key`;
 * templates must not contain worktrees (git worktree metadata embeds absolute paths).
 */
export function copyCachedRepo(key: string, build: (dir: string) => void, dest: string): string {
  const tpl = getTemplate(key, build);
  fs.cpSync(tpl, dest, { recursive: true });
  return dest;
}

/** Copies an initialized empty `.git` directory (with test identity and config) into `dir`. */
export function initCachedTestRepo(dir: string, branch = 'main'): void {
  const tpl = getTemplate(`empty-git:${branch}`, (d) => initTestRepo(d, branch));
  fs.mkdirSync(dir, { recursive: true });
  fs.cpSync(path.join(tpl, '.git'), path.join(dir, '.git'), { recursive: true });
}
