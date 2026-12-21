/**
 * T-238: `qed log` in the worktree of a closed task whose branch is in main already (a live session kept the worktree
 * after the merge) writes into the main checkout — a line written on that branch never reached main and kept the
 * worktree from being swept.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { commit, git, gitOk, worktreeAdd } from '../shared/git.js';
import { readTask, taskPath, writeTask } from '../shared/store.js';
import { start } from './fsm.js';
import { addLog, logRootOf } from './log.js';
import { addTask, isolateHome, makeRepo, read } from './testkit.js';

let restore: () => void;
beforeAll(() => {
  restore = isolateHome();
});
afterAll(() => restore());

const SLOW = { timeout: 120_000 };

function worktree(main: string, id: string): string {
  const wt = path.join(main, '.qed', 'wt', id);
  worktreeAdd(main, wt, `qed/${id}`);
  fs.mkdirSync(path.dirname(taskPath(wt, id)), { recursive: true });
  fs.copyFileSync(taskPath(main, id), taskPath(wt, id));
  start(wt, id);
  return wt;
}

describe('qed log from the worktree of a merged task (T-238)', SLOW, () => {
  it('the branch is in main: the line goes into the main checkout, committed there; the worktree stays clean', () => {
    const main = makeRepo();
    addTask(main, 'Задача');
    commit(main, 'base');
    const wt = worktree(main, 'T-001');
    writeTask(wt, { ...readTask(wt, 'T-001'), status: 'done' });
    commit(wt, 'T-001: закрыта');
    gitOk(['merge', '-q', '--ff-only', 'qed/T-001'], main);
    expect(logRootOf(wt)).toBe(main);
    const r = addLog(wt, 'починил плавающий тест после слияния');
    expect(path.resolve(r.path)).toBe(path.resolve(main, '.qed', 'log.md'));
    expect(read(path.join(main, '.qed', 'log.md'))).toContain('починил плавающий тест после слияния');
    expect(git(['status', '--porcelain'], main).stdout.trim()).toBe('');
    expect(git(['status', '--porcelain'], wt).stdout.trim()).toBe('');
    expect(fs.existsSync(path.join(wt, '.qed', 'log.md'))).toBe(false);
  });

  it('a task still in work, or closed with its branch not merged: the line stays on its branch', () => {
    const main = makeRepo();
    addTask(main, 'Задача');
    commit(main, 'base');
    const wt = worktree(main, 'T-001');
    expect(logRootOf(wt)).toBe(wt);
    writeTask(wt, { ...readTask(wt, 'T-001'), status: 'done' });
    commit(wt, 'T-001: закрыта');
    expect(logRootOf(wt)).toBe(wt);
    expect(logRootOf(main)).toBe(main);
  });
});
