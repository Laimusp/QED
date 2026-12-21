import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { commit, git, gitOk } from '../shared/git.js';
import { nowIso } from '../shared/schema.js';
import { readRecord, readTask, writeSession, writeTask } from '../shared/store.js';
import { done } from './done.js';
import { acceptShared, start } from './fsm.js';
import { mainBusyReason, mergeTaskBranch, ownedPaths, sweepMergedWorktrees } from './merge.js';
import { addTask, isolateHome, makeRepo, putRecord, read, runCli, writeFile } from './testkit.js';
import { addWorktree, busyScenario, lines, lockWaitSafe, SLOW, withShortLockWait } from './done-testkit.js';

let restore: () => void;
beforeAll(() => {
  restore = isolateHome();
});
afterAll(() => restore());

describe('the main checkout is not ours to break: locks, accept, sweep (SPEC §«Параллельная работа»)', SLOW, () => {
  it('the lock held by another QED command: a closing in a worktree commits on its branch and its merge waits', () => {
    const { main, wt } = busyScenario();
    fs.writeFileSync(path.join(main, '.git', 'qed-merge.lock'), `${process.pid} ${Date.now()}`);
    const r = withShortLockWait(() => done(wt, 'T-001'));
    expect(r.merge).toMatchObject({ mode: 'pending', reason: 'busy' });
    expect(r.warnings[0]).toContain('основную папку сейчас меняет другая команда QED');
    expect(readTask(wt, 'T-001').status).toBe('done');
  });

  it('the lock held by another QED command: a closing in the main checkout refuses before writing anything', () => {
    const main = makeRepo();
    addTask(main, 'Задача в основной папке');
    start(main, 'T-001');
    putRecord(main, { id: 'D-2026-10-21-T001', task: 'T-001' });
    fs.writeFileSync(path.join(main, '.git', 'qed-merge.lock'), `${process.pid} ${Date.now()}`);
    expect(lockWaitSafe(() => done(main, 'T-001'))).toEqual([
      'T-001 «Задача в основной папке» не закрыта: основную папку сейчас меняет другая команда QED — повтори через минуту (qed done T-001)',
    ]);
    expect(readTask(main, 'T-001').status).toBe('doing');
  });

  it('«Принять» on a closed task whose branch did not merge is committed on the branch: «Влить ветку» then works', () => {
    const { main, wt } = busyScenario();
    git(['merge', 'other'], main); // main busy → the branch waits
    expect(done(wt, 'T-001').merge).toMatchObject({ mode: 'pending', reason: 'busy' });
    expect(acceptShared(wt, 'D-2026-10-21-T001')).toMatchObject({ committed: 'branch' });
    gitOk(['merge', '--abort'], main);
    const again = done(wt, 'T-001');
    expect(again.merge).toMatchObject({ mode: 'no-ff', worktreeRemoved: true });
    expect(readRecord(main, 'D-2026-10-21-T001').human_reviewed).toBe(true);
  });

  it('«Принять» in a busy main checkout refuses and leaves the record as it was', () => {
    const main = makeRepo();
    addTask(main, 'Задача');
    putRecord(main, { id: 'D-2026-10-21-T001', task: 'T-001' });
    commit(main, 'record in main');
    gitOk(['checkout', '-q', '--detach'], main);
    expect(lines(() => acceptShared(main, 'D-2026-10-21-T001'))).toEqual([
      'D-2026-10-21-T001 «Map с TTL внутри процесса вместо Redis»: отметка не поставлена — основная папка не на ветке (отсоединённый HEAD) (повторить позже — qed accept D-2026-10-21-T001)',
    ]);
    expect(readRecord(main, 'D-2026-10-21-T001').human_reviewed).toBe(false);
  });

  it('after `qed new` in a worktree the same session finds the new card for describe and start', async () => {
    const main = makeRepo();
    addTask(main, 'Задача в worktree');
    const wt = addWorktree(main, 'T-001');
    expect((await runCli(['new', 'Подзадача', '--no-ai', '--repo', wt])).error).toBeNull();
    const d = await runCli(['describe', 'T-002', '--text', 'Что сделать в подзадаче', '--repo', wt]);
    expect(d.error).toBeNull();
    expect(readTask(main, 'T-002').body).toContain('Что сделать в подзадаче');
  });

  it('an empty lock file is a lock being written (live) while young, stale when old', () => {
    const { main, wt } = busyScenario();
    done(wt, 'T-001', { merge: false });
    const lock = path.join(main, '.git', 'qed-merge.lock');
    const owned = ownedPaths('T-001', ['D-2026-10-21-T001']);
    fs.writeFileSync(lock, '');
    expect(mergeTaskBranch(main, 'qed/T-001', owned, 'Слияние', { lockWaitMs: 300 })).toMatchObject({ ok: false, reason: 'busy' });
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lock, old, old);
    expect(mergeTaskBranch(main, 'qed/T-001', owned, 'Слияние', { lockWaitMs: 300 })).toMatchObject({ ok: true });
  });

  it('bisect in main is named as bisect, not as a detached HEAD', () => {
    const { main } = busyScenario();
    gitOk(['bisect', 'start', 'HEAD', 'HEAD~2'], main);
    try {
      expect(mainBusyReason(main)).toBe('в основной папке идёт поиск коммита (bisect)');
    } finally {
      gitOk(['bisect', 'reset'], main);
    }
  });

  it('a merge of the same branch started by a person is never undone; one left by a killed qed done (its mark) is', () => {
    const { main, wt } = busyScenario();
    done(wt, 'T-001', { merge: false });
    // a person merges the branch by hand and resolves things — «Влить ветку» must not wipe that
    expect(git(['merge', '--no-ff', '--no-commit', 'qed/T-001'], main).code).toBe(0);
    writeFile(main, 'src/a.ts', 'resolved by a person\n');
    gitOk(['add', 'src/a.ts'], main);
    expect(done(wt, 'T-001').merge).toMatchObject({ mode: 'pending', reason: 'busy' });
    expect(read(path.join(main, 'src', 'a.ts'))).toBe('resolved by a person\n');
    expect(fs.existsSync(path.join(main, '.git', 'MERGE_HEAD'))).toBe(true);
    // the same merge with QED's mark of a dead process: a killed qed done left it — undone and merged again
    const tip = gitOk(['rev-parse', 'qed/T-001'], main);
    fs.writeFileSync(path.join(main, '.git', 'qed-merging'), `${tip} 2147483`);
    const again = done(wt, 'T-001');
    expect(again.merge).toMatchObject({ mode: 'no-ff', worktreeRemoved: true });
    expect(fs.existsSync(path.join(main, '.git', 'MERGE_HEAD'))).toBe(false);
    expect(fs.existsSync(path.join(main, '.git', 'qed-merging'))).toBe(false);
  });

  it('a note added to the card after closing is work left: the sweep keeps the worktree', () => {
    const main = makeRepo();
    addTask(main, 'Задача в worktree');
    const wt = addWorktree(main, 'T-001');
    const now = nowIso();
    const session = { session_id: 's-live', task: 'T-001', state: 'running' as const, started: now, updated: now, cwd: wt, pid: process.pid };
    writeSession(wt, session);
    writeFile(wt, 'src/a.ts', 'a\n');
    putRecord(wt, { id: 'D-2026-10-21-T001', task: 'T-001' });
    done(wt, 'T-001');
    const t = readTask(wt, 'T-001');
    writeTask(wt, { ...t, body: `${t.body}\nЗаметка после закрытия\n` });
    writeSession(wt, { ...session, state: 'ended' });
    expect(sweepMergedWorktrees(main)).toEqual([]);
  });

  it('the sweep does not count the session list of the card as work left in a kept worktree', () => {
    const main = makeRepo();
    addTask(main, 'Задача в worktree');
    const wt = addWorktree(main, 'T-001');
    const now = nowIso();
    const session = { session_id: 's-live', task: 'T-001', state: 'running' as const, started: now, updated: now, cwd: wt, pid: process.pid };
    writeSession(wt, session);
    writeFile(wt, 'src/a.ts', 'a\n');
    putRecord(wt, { id: 'D-2026-10-21-T001', task: 'T-001' });
    expect(done(wt, 'T-001').merge).toMatchObject({ worktreeRemoved: false });
    writeTask(wt, { ...readTask(wt, 'T-001'), sessions: [...readTask(wt, 'T-001').sessions, 's-2'] }); // a /clear in the kept session
    writeSession(wt, { ...session, state: 'ended' });
    expect(sweepMergedWorktrees(main)).toEqual(['T-001']);
  });
});
