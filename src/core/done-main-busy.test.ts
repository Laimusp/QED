import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { branchExists, commit, git, gitOk, worktreeAdd, worktreeList } from '../shared/git.js';
import { nowIso } from '../shared/schema.js';
import { readRecord, readTask, recordPath, taskPath, writeSession, writeTask } from '../shared/store.js';
import { done } from './done.js';
import { acceptShared, start } from './fsm.js';
import { mergeTaskBranch, ownedPaths } from './merge.js';
import { addTask, isolateHome, makeRepo, putRecord, read, runCli, writeFile } from './testkit.js';
import { trackTemp } from '../../test/helpers/temp.js';
import { addWorktree, busyScenario, lines, SLOW } from './done-testkit.js';

let restore: () => void;
beforeAll(() => {
  restore = isolateHome();
});
afterAll(() => restore());

describe('the main checkout is not ours to break: busy states and foreign work (SPEC §«Параллельная работа»)', SLOW, () => {
  it('a merge of somebody else with a conflict in main: left exactly as it is, the branch waits', () => {
    const { main, wt } = busyScenario();
    expect(git(['merge', 'other'], main).code).not.toBe(0); // conflict in x.txt
    const r = done(wt, 'T-001');
    expect(r.merge).toMatchObject({ mode: 'pending', reason: 'busy', state: 'waiting' });
    expect(r.warnings[0]).toBe('ветка qed/T-001 ждёт очереди на слияние в main: в основной папке не закончено другое слияние — доска вольёт её сама, повторять qed done не нужно');
    expect(fs.existsSync(path.join(main, '.git', 'MERGE_HEAD'))).toBe(true);
    expect(read(path.join(main, 'x.txt'))).toMatch(/^<<<<<<< /m);
  });

  it('a merge of somebody else resolved and staged: not committed under the name of the task', () => {
    const { main, wt } = busyScenario();
    git(['merge', 'other'], main);
    writeFile(main, 'x.txt', 'resolved\n');
    gitOk(['add', 'x.txt'], main);
    expect(done(wt, 'T-001').merge).toMatchObject({ mode: 'pending', reason: 'busy' });
    expect(gitOk(['log', '-1', '--format=%s'], main)).toBe('main edits x');
    expect(fs.existsSync(path.join(main, '.git', 'MERGE_HEAD'))).toBe(true);
  });

  it('main on a detached HEAD: nothing merged, the branch stays', () => {
    const { main, wt } = busyScenario();
    gitOk(['checkout', '-q', '--detach'], main);
    const r = done(wt, 'T-001');
    expect(r.merge).toMatchObject({ mode: 'pending', reason: 'busy' });
    expect(r.warnings[0]).toContain('основная папка не на ветке');
    expect(branchExists(main, 'qed/T-001')).toBe(true);
  });

  it('two closings at once take turns: a live holder of the merge lock makes the other wait, a dead one does not', () => {
    const { main, wt } = busyScenario();
    done(wt, 'T-001', { merge: false });
    const lock = path.join(main, '.git', 'qed-merge.lock');
    const owned = ownedPaths('T-001', ['D-2026-10-21-T001']);
    fs.writeFileSync(lock, `${process.pid} ${Date.now()}`);
    expect(mergeTaskBranch(main, 'qed/T-001', owned, 'Слияние', { lockWaitMs: 300 })).toMatchObject({ ok: false, reason: 'busy' });
    fs.writeFileSync(lock, `2147483 ${Date.now()}`); // no such process
    expect(mergeTaskBranch(main, 'qed/T-001', owned, 'Слияние', { lockWaitMs: 300 })).toMatchObject({ ok: true, mode: 'ff' });
    expect(fs.existsSync(lock)).toBe(false);
  });

  it('a record of the task that differs in main is the work of somebody: kept, the merge names it', () => {
    const { main, wt } = busyScenario();
    putRecord(main, { id: 'D-2026-10-21-T001', task: 'T-001', title: 'Своя версия записи в основной папке' });
    const before = read(recordPath(main, 'D-2026-10-21-T001'));
    const r = done(wt, 'T-001');
    expect(r.merge).toMatchObject({ mode: 'pending', reason: 'dirty', files: ['.qed/decisions/D-2026-10-21-T001.md'] });
    expect(read(recordPath(main, 'D-2026-10-21-T001'))).toBe(before);
  });

  it('a card added to the index and changed again (AM) in main does not block the merge', () => {
    const main = makeRepo();
    addTask(main, 'Задача в worktree');
    const wt = addWorktree(main, 'T-001');
    gitOk(['add', '.qed/tasks/T-001.md'], main);
    writeTask(main, { ...readTask(main, 'T-001'), merge: 'pending' });
    expect(gitOk(['status', '--porcelain', '--', '.qed/tasks/T-001.md'], main)).toBe('AM .qed/tasks/T-001.md');
    writeFile(wt, 'src/a.ts', 'a\n');
    putRecord(wt, { id: 'D-2026-10-21-T001', task: 'T-001' });
    expect(done(wt, 'T-001').merge).toMatchObject({ mode: 'ff' });
    expect(gitOk(['status', '--porcelain'], main)).toBe('');
  });

  it('a branch merged by hand while the main card still says pending: the flag goes', () => {
    const main = makeRepo();
    addTask(main, 'Задача в worktree');
    commit(main, 'card');
    const wt = addWorktree(main, 'T-001');
    writeFile(wt, 'src/a.ts', 'a\n');
    putRecord(wt, { id: 'D-2026-10-21-T001', task: 'T-001' });
    done(wt, 'T-001', { merge: false });
    gitOk(['merge', '--ff-only', 'qed/T-001'], main);
    writeTask(main, { ...readTask(main, 'T-001'), merge: 'pending' });
    done(wt, 'T-001');
    expect(readTask(main, 'T-001').merge).toBe('none');
    expect(gitOk(['status', '--porcelain'], main)).toBe('');
  });

  it('a worktree made by hand (not .qed/wt/T-NNN): the task closes there, nothing is merged or removed', () => {
    const main = makeRepo();
    addTask(main, 'Задача в чужой копии');
    commit(main, 'card');
    const other = trackTemp(`${main}-feature`);
    worktreeAdd(main, other, 'feature');
    start(other, 'T-001');
    writeFile(other, 'src/a.ts', 'a\n');
    putRecord(other, { id: 'D-2026-10-21-T001', task: 'T-001' });
    const r = done(other, 'T-001');
    expect(r.merge).toEqual({ mode: 'skipped', reason: 'не рабочая копия задачи' });
    expect(fs.existsSync(path.join(main, 'src', 'a.ts'))).toBe(false);
    expect(worktreeList(main)).toHaveLength(2);
  });

  it('«Принять» for a merged record from a kept worktree marks it in main and commits it; a draft in main is only marked', () => {
    const main = makeRepo();
    addTask(main, 'Задача в worktree');
    const wt = addWorktree(main, 'T-001');
    const now = nowIso();
    writeSession(wt, { session_id: 's-live', task: 'T-001', state: 'running', started: now, updated: now, cwd: wt, pid: process.pid });
    writeFile(wt, 'src/a.ts', 'a\n');
    putRecord(wt, { id: 'D-2026-10-21-T001', task: 'T-001' });
    done(wt, 'T-001'); // merged, the worktree kept by the live session
    const r = acceptShared(wt, 'D-2026-10-21-T001');
    expect(r).toMatchObject({ committed: 'main', record: { human_reviewed: true } });
    expect(readRecord(main, 'D-2026-10-21-T001').human_reviewed).toBe(true);
    expect(readRecord(wt, 'D-2026-10-21-T001').human_reviewed).toBe(false);
    expect(gitOk(['status', '--porcelain'], main)).toBe('');
    expect(gitOk(['log', '-1', '--format=%s'], main)).toBe('D-2026-10-21-T001: отметка «проверено тобой»');
    putRecord(main, { id: 'D-2026-10-22-T002', task: 'T-002' });
    expect(acceptShared(main, 'D-2026-10-22-T002')).toMatchObject({ committed: null, record: { human_reviewed: true } });
  });

  it('`qed new` from a session in a worktree puts the card into the main checkout', async () => {
    const main = makeRepo();
    addTask(main, 'Задача в worktree');
    const wt = addWorktree(main, 'T-001');
    const run = await runCli(['new', 'Подзадача из рабочей копии', '--no-ai', '--repo', wt]);
    expect(run.error).toBeNull();
    expect(readTask(main, 'T-002').title).toBe('Подзадача из рабочей копии');
    expect(fs.existsSync(taskPath(wt, 'T-002'))).toBe(false);
  });

  it('a closing in the main checkout amid somebody else’s merge refuses before writing anything', () => {
    const { main } = busyScenario();
    addTask(main, 'Задача в основной папке'); // T-002
    start(main, 'T-002');
    putRecord(main, { id: 'D-2026-10-22-T002', task: 'T-002' });
    expect(git(['merge', 'other'], main).code).not.toBe(0);
    expect(lines(() => done(main, 'T-002'))).toEqual([
      'T-002 «Задача в основной папке» не закрыта: в основной папке не закончено другое слияние — сначала закончи там начатое (повторить — qed done T-002)',
    ]);
    expect(readTask(main, 'T-002').status).toBe('doing');
    expect(gitOk(['log', '-1', '--format=%s'], main)).toBe('main edits x');
  });
});
