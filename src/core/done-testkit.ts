import fs from 'node:fs';
import path from 'node:path';
import { ValidationFailure } from '../cli.js';
import { commit, gitOk, worktreeAdd } from '../shared/git.js';
import { taskPath } from '../shared/store.js';
import { copyCachedRepo } from '../../test/helpers/repo.js';
import { rmTemp, trackTemp } from '../../test/helpers/temp.js';
import { start } from './fsm.js';
import { mergeCheckDir } from './mergecheck.js';
import { addTask, makeRepo, putRecord, tmpDir, writeFile } from './testkit.js';

export const lines = (fn: () => unknown): string[] => {
  try {
    fn();
  } catch (e) {
    if (e instanceof ValidationFailure) return e.lines;
    throw e;
  }
  throw new Error('expected ValidationFailure');
};

/** A worktree as the server makes it (`ensureWorktree`): from HEAD, with the card copied from the main folder. */
export function addWorktree(main: string, id: string): string {
  const wt = path.join(main, '.qed', 'wt', id);
  worktreeAdd(main, wt, `qed/${id}`);
  fs.mkdirSync(path.dirname(taskPath(wt, id)), { recursive: true });
  fs.copyFileSync(taskPath(main, id), taskPath(wt, id));
  start(wt, id);
  return wt;
}

// merges through worktrees: 3–6 s per test alone on Windows, ten times that when other full runs load the PC at the
// same time (30.2 s for «a resolution joining two edits of one line…» at the merge check of T-201, 06.11, with the
// merge check of T-198 and other sessions' runs alongside; alone — 3.0 s): the 30 s default had no margin
export const SLOW = { timeout: 120_000 };

/** repo + task T-001 in doing + changed src/a.ts */
export function scenario(o: { git?: boolean; commit?: boolean } = {}) {
  const root = makeRepo(o);
  addTask(root, 'Кэш ответов API', { tags: ['cache'] });
  start(root, 'T-001');
  writeFile(root, 'src/a.ts', 'export const a = 1;\n');
  return root;
}

export function worktreeScenario() {
  const main = copyCachedRepo(
    'done-worktree-base',
    (dir) => {
      const seed = makeRepo();
      try {
        fs.cpSync(seed, dir, { recursive: true });
      } finally {
        rmTemp(seed);
      }
      writeFile(dir, 'c.txt', 'base\n');
      addTask(dir, 'Задача в worktree');
      commit(dir, 'task card + c.txt');
    },
    tmpDir(),
  );
  trackTemp(mergeCheckDir(main));
  const wt = path.join(main, '.qed', 'wt', 'T-001');
  worktreeAdd(main, wt, 'qed/T-001');
  start(wt, 'T-001');
  return { main, wt };
}

/** `done` waits for a held lock up to a minute; tests hold it with a live pid, so keep the wait short. */
export function withShortLockWait<T>(fn: () => T): T {
  const saved = process.env.QED_MERGE_LOCK_WAIT_MS;
  process.env.QED_MERGE_LOCK_WAIT_MS = '300';
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env.QED_MERGE_LOCK_WAIT_MS;
    else process.env.QED_MERGE_LOCK_WAIT_MS = saved;
  }
}

export function lockWaitSafe(fn: () => unknown): string[] {
  return withShortLockWait(() => lines(fn));
}

/** x.txt edited on `main` and on `other`; T-001 works in its worktree with a record */
export function busyScenario() {
  const main = copyCachedRepo(
    'done-busy-base',
    (dir) => {
      const seed = makeRepo();
      try {
        fs.cpSync(seed, dir, { recursive: true });
      } finally {
        rmTemp(seed);
      }
      writeFile(dir, 'x.txt', 'base\n');
      addTask(dir, 'Задача в worktree');
      commit(dir, 'base');
      gitOk(['checkout', '-q', '-b', 'other'], dir);
      writeFile(dir, 'x.txt', 'other\n');
      commit(dir, 'other edits x');
      gitOk(['checkout', '-q', 'main'], dir);
      writeFile(dir, 'x.txt', 'main\n');
      commit(dir, 'main edits x');
    },
    tmpDir(),
  );
  trackTemp(mergeCheckDir(main));
  const wt = addWorktree(main, 'T-001');
  writeFile(wt, 'src/a.ts', 'a\n');
  putRecord(wt, { id: 'D-2026-10-21-T001', task: 'T-001' });
  return { main, wt };
}
