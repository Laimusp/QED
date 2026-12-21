import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { branchExists, commit, findCommitByMessage, gitOk, worktreeList } from '../shared/git.js';
import { readTask, recordPath, writeSession, writeTask } from '../shared/store.js';
import { done } from './done.js';
import { isolateHome, putRecord, read, writeFile } from './testkit.js';
import { lines, SLOW, worktreeScenario } from './done-testkit.js';

let restore: () => void;
beforeAll(() => {
  restore = isolateHome();
});
afterAll(() => restore());

describe('closing and keeping a task worktree', SLOW, () => {
  it('merges the branch, removes the worktree and branch, reindexes main', () => {
    const { main, wt } = worktreeScenario();
    writeFile(wt, 'src/a.ts', 'a\n');
    commit(wt, 'work in progress'); // committed on the branch: still part of the task diff
    writeFile(wt, 'src/b.ts', 'b\n');
    putRecord(wt, { id: 'D-2026-10-21-T001', task: 'T-001' });
    const r = done(wt, 'T-001');
    expect(r.merge).toEqual({ mode: 'ff', branch: 'qed/T-001', mainRoot: expect.any(String), worktreeRemoved: true, branchDeleted: true });
    expect(r.task.files).toEqual(['src/a.ts', 'src/b.ts']);
    expect(fs.existsSync(wt)).toBe(false);
    expect(branchExists(main, 'qed/T-001')).toBe(false);
    expect(worktreeList(main)).toHaveLength(1);
    expect(readTask(main, 'T-001')).toMatchObject({ status: 'done', merge: 'none', decisions: ['D-2026-10-21-T001'] });
    expect(fs.existsSync(recordPath(main, 'D-2026-10-21-T001'))).toBe(true);
    expect(fs.existsSync(path.join(main, 'src', 'b.ts'))).toBe(true);
    expect(r.index).toBe(path.join(main, '.qed', 'INDEX.md'));
    expect(read(r.index!)).toMatch(/D-2026-10-21-T001/);
    expect(r.lines.find((l) => l.startsWith('слияние:'))).toBe('слияние: ветка qed/T-001 влита в main, рабочая копия и ветка удалены');
    expect(r.lines).toContain('INDEX.md обновлён');
    // fast-forward: no merge commit, main's HEAD is the task commit
    expect(gitOk(['log', '-1', '--format=%s'], main)).toBe('T-001: Задача в worktree [D-2026-10-21-T001]');
  });

  it('T-225: work a session of the task left uncommitted in the main checkout is named at the closing; the merge goes on', () => {
    const { main, wt } = worktreeScenario();
    const S1 = '11111111-1111-4111-8111-111111111111';
    writeSession(main, { session_id: S1, task: 'T-001', state: 'ended', started: new Date(Date.now() - 600_000).toISOString(), updated: new Date().toISOString(), cwd: main });
    writeTask(wt, { ...readTask(wt, 'T-001'), sessions: [S1] });
    writeFile(main, 'left.ts', 'правка мимо копии\n');
    writeFile(wt, 'src/a.ts', 'a\n');
    putRecord(wt, { id: 'D-2026-10-21-T001', task: 'T-001' });
    const r = done(wt, 'T-001');
    expect(r.warnings).toContain(
      `T-001 «Задача в worktree»: в основной папке ${main} незакоммиченные правки, а сессия задачи работала там: left.ts → перенеси их в рабочую копию задачи и закоммить в её ветке; из основной папки убрать — с согласия пользователя`,
    );
    expect(r.merge).toMatchObject({ mode: 'ff', branch: 'qed/T-001' });
    expect(fs.readFileSync(path.join(main, 'left.ts'), 'utf8')).toBe('правка мимо копии\n');
  });

  it('no-ff merge when main moved on without conflict; the merge commit names the branch and the task', () => {
    const { main, wt } = worktreeScenario();
    writeFile(main, 'other.txt', 'x\n');
    commit(main, 'main moved on');
    writeFile(wt, 'src/a.ts', 'a\n');
    putRecord(wt, { id: 'D-2026-10-21-T001', task: 'T-001' });
    const r = done(wt, 'T-001');
    expect(r.merge.mode).toBe('no-ff');
    expect(readTask(main, 'T-001').status).toBe('done');
    expect(fs.existsSync(path.join(main, 'src', 'a.ts'))).toBe(true);
    expect(gitOk(['log', '-1', '--format=%s'], main)).toBe('Слияние ветки qed/T-001: «Задача в worktree»');
    expect(gitOk(['log', '-1', '--format=%P'], main).split(' ')).toHaveLength(2);
    // the task commit keeps its `[D-…]` format: records find it by the id
    expect(findCommitByMessage(main, '[D-2026-10-21-T001]')).toBe(r.commit?.hash);
    expect(r.lines.find((l) => l.startsWith('слияние:'))).toBe('слияние: ветка qed/T-001 влита в main, рабочая копия и ветка удалены');
  });

  it('the conflict resolved in the worktree keeping both sides: a repeated closing merges it and the card flag goes', () => {
    const { main, wt } = worktreeScenario();
    writeFile(main, 'c.txt', 'main version\n');
    commit(main, 'main edits c.txt');
    writeFile(wt, 'c.txt', 'branch version\n');
    putRecord(wt, { id: 'D-2026-10-21-T001', task: 'T-001' });
    expect(done(wt, 'T-001').merge).toMatchObject({ mode: 'pending', reason: 'conflict', files: ['c.txt'] });
    // what Claude does by the skill: both changes kept, the merge QED opened committed
    writeFile(wt, 'c.txt', 'main version\nbranch version\n');
    gitOk(['add', '-A'], wt);
    gitOk(['commit', '--no-edit', '-q'], wt);
    const again = done(wt, 'T-001');
    expect(again.merge).toMatchObject({ mode: 'no-ff', worktreeRemoved: true, branchDeleted: true });
    expect(read(path.join(main, 'c.txt'))).toBe('main version\nbranch version\n');
    expect(readTask(main, 'T-001')).toMatchObject({ status: 'done', merge: 'none' });
    expect(gitOk(['status', '--porcelain'], main)).toBe('');
  });

  it('from the main checkout, task-scoped commands are redirected into the live worktree', async () => {
    const { rootForTask } = await import('./common.js');
    const { main, wt } = worktreeScenario();
    expect(path.resolve(rootForTask(main, 'T-001')).toLowerCase()).toBe(path.resolve(wt).toLowerCase());
    expect(rootForTask(main, 'T-002')).toBe(main);
    writeFile(wt, 'src/a.ts', 'a\n');
    putRecord(wt, { id: 'D-2026-10-21-T001', task: 'T-001' });
    const r = done(rootForTask(main, 'T-001'), 'T-001');
    expect(r.merge.mode).toBe('ff');
    expect(readTask(main, 'T-001').status).toBe('done');
  });

  it('--no-merge keeps the worktree', () => {
    const { main, wt } = worktreeScenario();
    writeFile(wt, 'src/a.ts', 'a\n');
    putRecord(wt, { id: 'D-2026-10-21-T001', task: 'T-001' });
    const r = done(wt, 'T-001', { merge: false });
    expect(r.merge).toEqual({ mode: 'skipped', reason: '--no-merge' });
    expect(r.commit).not.toBeNull();
    expect(fs.existsSync(wt)).toBe(true);
    expect(readTask(main, 'T-001').status).toBe('backlog');
    expect(r.lines).toContain('слияние: пропущено (флаг --no-merge) — ветка qed/T-001 не влита');
    expect(r.lines).toContain('INDEX.md не обновлён — ветка не влита');
    // repeated `qed done` merges what is left, always with a merge commit (INDEX.md is rebuilt in it)
    const again = done(wt, 'T-001');
    expect(again.merge).toMatchObject({ mode: 'no-ff', worktreeRemoved: true, branchDeleted: true });
    expect(again.commit).toBeNull();
    expect(again.lines).toEqual([
      'задача закрыта раньше: T-001 «Задача в worktree»',
      'слияние: ветка qed/T-001 влита в main, рабочая копия и ветка удалены',
      'INDEX.md обновлён',
    ]);
    expect(gitOk(['log', '-1', '--format=%s'], main)).toBe('Слияние ветки qed/T-001: «Задача в worktree»');
    expect(gitOk(['show', 'HEAD:.qed/INDEX.md'], main)).toMatch(/D-2026-10-21-T001/);
    expect(gitOk(['status', '--porcelain'], main)).toBe('');
    expect(readTask(main, 'T-001')).toMatchObject({ status: 'done', merge: 'none' });
  });

  it('a branch merged by hand: a repeated done only removes the worktree and the branch', () => {
    const { main, wt } = worktreeScenario();
    writeFile(wt, 'src/a.ts', 'a\n');
    putRecord(wt, { id: 'D-2026-10-21-T001', task: 'T-001' });
    done(wt, 'T-001', { merge: false });
    gitOk(['merge', '--ff-only', 'qed/T-001'], main);
    const r = done(wt, 'T-001');
    expect(r.lines).toEqual(['рабочая копия и ветка удалены: T-001 «Задача в worktree» закрыта раньше, ветка qed/T-001 влита']);
    expect(worktreeList(main)).toHaveLength(1);
    expect(branchExists(main, 'qed/T-001')).toBe(false);
    expect(lines(() => done(main, 'T-001'))).toEqual(['T-001 «Задача в worktree» уже закрыта — повторять не нужно']);
  });
});
