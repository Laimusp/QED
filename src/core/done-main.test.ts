import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { branchExists, commit, gitOk, worktreeList } from '../shared/git.js';
import { nowIso } from '../shared/schema.js';
import { readTask, taskPath, writeSession, writeTask } from '../shared/store.js';
import { done } from './done.js';
import { start } from './fsm.js';
import { sweepMergedWorktrees } from './merge.js';
import { addTask, isolateHome, makeRepo, putRecord, read, writeFile } from './testkit.js';
import { addWorktree, lines, SLOW } from './done-testkit.js';

let restore: () => void;
beforeAll(() => {
  restore = isolateHome();
});
afterAll(() => restore());

describe('merge with stale copies of QED files in main (SPEC §«Параллельная работа»)', SLOW, () => {
  /** card T-001 created in main, committed or not; `s.txt` has five lines to edit apart */
  function scenario(o: { commitCard: boolean }) {
    const main = makeRepo();
    writeFile(main, 's.txt', 'l1\nl2\nl3\nl4\nl5\n');
    addTask(main, 'Задача в worktree');
    commit(main, 'base', o.commitCard ? undefined : ['s.txt']);
    return { main, wt: addWorktree(main, 'T-001') };
  }

  it('card never committed (untracked in main): merged, main clean, INDEX.md came with the branch', () => {
    const { main, wt } = scenario({ commitCard: false });
    expect(gitOk(['status', '--porcelain', '--untracked-files=all'], main)).toBe('?? .qed/tasks/T-001.md');
    writeFile(wt, 'src/a.ts', 'a\n');
    putRecord(wt, { id: 'D-2026-10-21-T001', task: 'T-001' });
    const r = done(wt, 'T-001');
    expect(r.merge).toMatchObject({ mode: 'ff', worktreeRemoved: true, branchDeleted: true });
    expect(readTask(main, 'T-001')).toMatchObject({ status: 'done', merge: 'none' });
    expect(gitOk(['status', '--porcelain'], main)).toBe('');
    expect(gitOk(['show', 'HEAD:.qed/INDEX.md'], main)).toMatch(/D-2026-10-21-T001/);
    expect(r.lines).toContain('INDEX.md обновлён');
  });

  it('card committed, then changed in main: merged, the main copy gives way', () => {
    const { main, wt } = scenario({ commitCard: true });
    const p = taskPath(main, 'T-001');
    fs.writeFileSync(p, read(p).replace(/^updated: .*$/m, 'updated: 2026-10-22T01:28:35+03:00'), 'utf8');
    writeFile(wt, 'src/a.ts', 'a\n');
    putRecord(wt, { id: 'D-2026-10-21-T001', task: 'T-001' });
    expect(done(wt, 'T-001').merge).toMatchObject({ mode: 'ff' });
    expect(readTask(main, 'T-001').status).toBe('done');
    expect(gitOk(['status', '--porcelain'], main)).toBe('');
  });

  it('a task in main does not commit the cards of tasks in worktrees; the worktree task then merges with a merge commit', () => {
    const main = makeRepo();
    addTask(main, 'Задача в основной папке'); // T-001
    addTask(main, 'Задача в рабочей копии'); // T-002
    start(main, 'T-001');
    const wt = addWorktree(main, 'T-002');
    writeFile(main, 'src/m.ts', 'm\n');
    putRecord(main, { id: 'D-2026-10-21-T001', task: 'T-001' });
    done(main, 'T-001');
    expect(gitOk(['show', '--name-only', '--format=', 'HEAD'], main).split('\n')).not.toContain('.qed/tasks/T-002.md');
    expect(gitOk(['status', '--porcelain'], main)).toBe('?? .qed/tasks/T-002.md');
    writeFile(wt, 'src/w.ts', 'w\n');
    putRecord(wt, { id: 'D-2026-10-21-T002', task: 'T-002' });
    const r = done(wt, 'T-002');
    expect(r.merge).toMatchObject({ mode: 'no-ff', worktreeRemoved: true, branchDeleted: true });
    expect(gitOk(['status', '--porcelain'], main)).toBe('');
    expect(readTask(main, 'T-002').status).toBe('done');
    const index = gitOk(['show', 'HEAD:.qed/INDEX.md'], main);
    expect(index).toMatch(/D-2026-10-21-T001/);
    expect(index).toMatch(/D-2026-10-21-T002/);
  });

  it('an older QED committed the stale card in main: the conflict over the card is resolved in favour of the branch', () => {
    const main = makeRepo();
    addTask(main, 'Задача в основной папке'); // T-001
    addTask(main, 'Задача в рабочей копии'); // T-002
    const wt = addWorktree(main, 'T-002');
    writeFile(main, 'src/m.ts', 'm\n');
    writeTask(main, { ...readTask(main, 'T-002'), merge: 'pending' });
    commit(main, 'T-001: всё подряд, как делал git add -A'); // takes main's copy of the T-002 card
    writeFile(wt, 'src/w.ts', 'w\n');
    putRecord(wt, { id: 'D-2026-10-21-T002', task: 'T-002' });
    const r = done(wt, 'T-002');
    expect(r.merge).toMatchObject({ mode: 'no-ff', worktreeRemoved: true, branchDeleted: true });
    expect(readTask(main, 'T-002')).toMatchObject({ status: 'done', merge: 'none' });
    expect(gitOk(['status', '--porcelain'], main)).toBe('');
    expect(read(path.join(main, 'src', 'w.ts'))).toBe('w\n');
  });

  it('uncommitted changes of the same file in main (another session): nothing touched; after they are committed the retry merges both', () => {
    const { main, wt } = scenario({ commitCard: true });
    writeFile(main, 's.txt', 'L1 main\nl2\nl3\nl4\nl5\n'); // another session's work, not committed
    writeFile(wt, 's.txt', 'l1\nl2\nl3\nl4\nL5 branch\n');
    putRecord(wt, { id: 'D-2026-10-21-T001', task: 'T-001' });
    const r = done(wt, 'T-001');
    expect(r.merge).toMatchObject({ mode: 'pending', reason: 'dirty', state: 'waiting', files: ['s.txt'] });
    expect(readTask(wt, 'T-001').merge).toBe('waiting');
    expect(r.warnings).toEqual([
      'ветка qed/T-001 ждёт очереди на слияние в main: в основной папке есть незакоммиченные правки, которые мешают слиянию: s.txt — доска вольёт её сама, повторять qed done не нужно',
    ]);
    expect(read(path.join(main, 's.txt'))).toBe('L1 main\nl2\nl3\nl4\nl5\n');
    expect(fs.existsSync(path.join(main, '.git', 'MERGE_HEAD'))).toBe(false);
    commit(main, 'другая задача', ['s.txt']);
    const again = done(wt, 'T-001');
    expect(again.merge).toMatchObject({ mode: 'no-ff', worktreeRemoved: true, branchDeleted: true });
    expect(read(path.join(main, 's.txt'))).toBe('L1 main\nl2\nl3\nl4\nL5 branch\n');
    expect(gitOk(['status', '--porcelain'], main)).toBe('');
    expect(readTask(main, 'T-001')).toMatchObject({ status: 'done', merge: 'none' });
  });

  it('a live session in the worktree keeps it after the merge; once the session ends, the next close of any task removes it', () => {
    const { main, wt } = scenario({ commitCard: false });
    const now = nowIso();
    const session = { session_id: 's-live', task: 'T-001', state: 'running' as const, started: now, updated: now, cwd: wt, pid: process.pid };
    writeSession(wt, session);
    writeFile(wt, 'src/a.ts', 'a\n');
    putRecord(wt, { id: 'D-2026-10-21-T001', task: 'T-001' });
    const r = done(wt, 'T-001');
    expect(r.merge).toMatchObject({ mode: 'ff', worktreeRemoved: false, branchDeleted: false });
    expect(r.lines).toContain('слияние: ветка qed/T-001 влита в main; рабочая копия останется, пока открыта сессия задачи');
    expect(worktreeList(main)).toHaveLength(2);
    expect(readTask(main, 'T-001').status).toBe('done');
    expect(lines(() => done(wt, 'T-001'))).toEqual([
      'T-001 «Задача в worktree» уже закрыта, ветка qed/T-001 влита; рабочая копия останется, пока открыта сессия задачи (убрать сразу — закрой терминал задачи и повтори qed done T-001)',
    ]);
    writeSession(wt, { ...session, state: 'ended' });
    addTask(main, 'Другая задача'); // T-002, in the main folder
    start(main, 'T-002');
    writeFile(main, 'src/o.ts', 'o\n');
    putRecord(main, { id: 'D-2026-10-21-T002', task: 'T-002' });
    done(main, 'T-002');
    expect(worktreeList(main)).toHaveLength(1);
    expect(branchExists(main, 'qed/T-001')).toBe(false);
    expect(fs.existsSync(wt)).toBe(false);
  });

  it('the sweep keeps worktrees with unmerged branches, uncommitted work or a task not closed', () => {
    const main = makeRepo();
    addTask(main, 'Не закрыта'); // T-001
    addTask(main, 'Закрыта, ветка не влита'); // T-002
    const w1 = addWorktree(main, 'T-001');
    const w2 = addWorktree(main, 'T-002');
    writeFile(w2, 'src/b.ts', 'b\n');
    putRecord(w2, { id: 'D-2026-10-21-T002', task: 'T-002' });
    done(w2, 'T-002', { merge: false });
    expect(sweepMergedWorktrees(main)).toEqual([]);
    expect(fs.existsSync(w1) && fs.existsSync(w2)).toBe(true);
  });
});
