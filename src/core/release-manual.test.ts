import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { ValidationFailure } from '../cli.js';
import { commit, headHash, worktreeAdd } from '../shared/git.js';
import { claimsDone, nowIso } from '../shared/schema.js';
import { readRelease, releaseLogPath, writeRelease, writeSession } from '../shared/store.js';
import { done } from './done.js';
import { start } from './fsm.js';
import { runRelease } from './release.js';
import { addTask, isolateHome, putRecord, runCli, writeFile } from './testkit.js';
import { repoWithScript, seen, setScript, worktreeTask } from './release-testkit.js';

let restore: () => void;
beforeAll(() => {
  restore = isolateHome();
});
afterAll(() => restore());

describe('qed done and qed release: manual release and batch', { timeout: 120_000 }, () => {
  it('«уже залил» → merged, the command does not run, the card says «выложено вручную»; --json carries it', async () => {
    const main = repoWithScript();
    setScript(main);
    const wt = worktreeTask(main);
    const base = headHash(main)!;
    const r = await runCli(['done', 'T-001', '--already-released', '--json', '--repo', wt]);
    expect(r.error).toBeNull();
    const out = JSON.parse(r.stdout);
    expect(out.release).toMatchObject({ status: 'ok', run: { manual: true, base, head: headHash(main) } });
    expect(readRelease(main, 'T-001')).toMatchObject({ status: 'ok', manual: true, base });
    expect(fs.existsSync(path.join(main, 'release.seen'))).toBe(false);
    expect(fs.existsSync(releaseLogPath(main, 'T-001'))).toBe(false);
    // the human output says what happened and nothing in it reads as a claim of closing
    const main2 = repoWithScript();
    setScript(main2);
    const human = await runCli(['done', 'T-001', '--already-released', '--repo', worktreeTask(main2)]);
    expect(human.stdout).toMatch(/\nвыкладка: выложено вручную — так сказали; команда выкладки не запускалась\n/);
    expect(claimsDone(human.stdout.split('\n').filter((l) => l.startsWith('выкладка')).join('\n'))).toBe(false);
  });

  it('«уже залил» and «без выкладки» together → refused before anything is closed', async () => {
    const main = repoWithScript();
    setScript(main);
    const wt = worktreeTask(main);
    const r = await runCli(['done', 'T-001', '--already-released', '--no-release', '--repo', wt]);
    expect((r.error as ValidationFailure).lines).toEqual(['укажи одно: без выкладки (--no-release) или проект уже выложен вручную (--already-released)']);
    expect(readRelease(main, 'T-001')).toBeNull();
  });

  it('«уже залил» of a merge that needs none (an analysis): no release, and no chip of the person\'s words', async () => {
    const main = repoWithScript();
    setScript(main);
    addTask(main, 'Выбрать подход');
    commit(main, 'card');
    const wt = path.join(main, '.qed', 'wt', 'T-001');
    worktreeAdd(main, wt, 'qed/T-001');
    start(wt, 'T-001');
    writeFile(wt, '.qed/analysis/T-001.md', '# T-001 «Выбрать подход» — разбор\n');
    putRecord(wt, { id: 'D-2026-10-21-T001', task: 'T-001' });
    const r = await runCli(['done', 'T-001', '--already-released', '--repo', wt]);
    expect(r.error).toBeNull();
    expect(r.stdout).toMatch(/выкладка: не нужна — изменились только \.qed\//);
    expect(readRelease(main, 'T-001')).toMatchObject({ status: 'skipped' });
    expect(readRelease(main, 'T-001')?.manual).toBeUndefined();
  });

  it('«уже залил» whose branch waits for the queue: the merge that comes later keeps the words; «повтори выкладку» releases', async () => {
    const main = repoWithScript();
    setScript(main);
    const wt = worktreeTask(main);
    const base = headHash(main)!;
    const lockFile = path.join(main, '.git', 'qed-merge.lock');
    fs.writeFileSync(lockFile, `${process.ppid} ${Date.now()} other`);
    const saved = process.env.QED_MERGE_LOCK_WAIT_MS;
    process.env.QED_MERGE_LOCK_WAIT_MS = '0';
    let r: Awaited<ReturnType<typeof runCli>>;
    try {
      r = await runCli(['done', 'T-001', '--already-released', '--json', '--repo', wt]);
    } finally {
      fs.rmSync(lockFile, { force: true });
      if (saved === undefined) delete process.env.QED_MERGE_LOCK_WAIT_MS;
      else process.env.QED_MERGE_LOCK_WAIT_MS = saved;
    }
    expect(r.error).toBeNull();
    const out = JSON.parse(r.stdout);
    expect(out.merge).toMatchObject({ mode: 'pending', state: 'waiting' });
    expect(out.release).toMatchObject({ status: 'ok', run: { manual: true, base: '' } });
    expect(headHash(main)).toBe(base);
    // the board's queue merges it later and runs the release after the merge: the words hold
    const again = JSON.parse((await runCli(['done', 'T-001', '--defer-release', '--json', '--repo', wt])).stdout);
    expect(again.release_from).toEqual({ root: expect.any(String), base });
    const rel = await runCli(['release', 'run', 'T-001', '--merge-base', again.release_from.base, '--json', '--repo', main]);
    expect(rel.error).toBeNull();
    expect(JSON.parse(rel.stdout)).toMatchObject({ status: 'ok', run: { manual: true, base } });
    expect(fs.existsSync(path.join(main, 'release.seen'))).toBe(false);
    // asked for by name — it runs, and the mark goes
    const now = await runCli(['release', 'run', 'T-001', '--repo', main]);
    expect(now.error).toBeNull();
    expect(readRelease(main, 'T-001')).toMatchObject({ status: 'ok' });
    expect(readRelease(main, 'T-001')?.manual).toBeUndefined();
    expect(fs.existsSync(path.join(main, 'release.seen'))).toBe(true);
  });

  it('qed release manual: a closed task whose release stopped or failed — out by hand, the base kept; not closed or going — refused', async () => {
    const main = repoWithScript();
    setScript(main);
    const wt = worktreeTask(main);
    // still in work: the words go with its closing
    const early = await runCli(['release', 'manual', 'T-001', '--repo', main]);
    expect((early.error as ValidationFailure).lines).toEqual([
      'T-001 «Кэш ответов API» ещё не закрыта в основной папке → закрой её с этими словами (qed done T-001 --already-released)',
    ]);
    fs.writeFileSync(path.join(main, 'release.mode'), 'fail');
    const base = headHash(main)!;
    const now = nowIso();
    writeSession(wt, { session_id: 's-live', task: 'T-001', state: 'running', started: now, updated: now, cwd: wt, pid: process.pid });
    await runCli(['done', 'T-001', '--repo', wt]);
    expect(readRelease(main, 'T-001')).toMatchObject({ status: 'failed', base });
    const r = await runCli(['release', 'manual', 'T-001', '--json', '--repo', main]);
    expect(r.error).toBeNull();
    expect(JSON.parse(r.stdout)).toMatchObject({ status: 'ok', run: { manual: true, base, head: headHash(main) } });
    expect(readRelease(main, 'T-001')).toMatchObject({ status: 'ok', manual: true, base });
    // a repeated closing does not release a task that is out
    fs.writeFileSync(path.join(main, 'release.mode'), 'ok');
    fs.rmSync(path.join(main, 'release.seen'), { force: true });
    const repeated = await runCli(['done', 'T-001', '--repo', wt]);
    expect((repeated.error as ValidationFailure).lines[0]).toMatch(/уже закрыта, ветка qed\/T-001 влита/);
    expect(fs.existsSync(path.join(main, 'release.seen'))).toBe(false);
    expect(readRelease(main, 'T-001')).toMatchObject({ status: 'ok', manual: true });
    // the release command got there first: «выложено» stays, with what the script said
    writeRelease(main, { task: 'T-001', status: 'ok', started: nowIso(), ended: nowIso(), base, head: headHash(main)!, code: 0, notes: ['перезапусти сервер'] });
    const first = await runCli(['release', 'manual', 'T-001', '--repo', main]);
    expect(first.error).toBeNull();
    expect(first.stdout).toBe('выкладка: выложено командой выкладки — отмечать не нужно\n');
    expect(readRelease(main, 'T-001')).toMatchObject({ status: 'ok', notes: ['перезапусти сервер'] });
    expect(readRelease(main, 'T-001')?.manual).toBeUndefined();
    // a release going now: wait for it
    writeRelease(main, { task: 'T-001', status: 'running', started: nowIso(), pid: process.pid, base, head: headHash(main)! });
    const going = await runCli(['release', 'manual', 'T-001', '--repo', main]);
    expect((going.error as ValidationFailure).lines).toEqual(['выкладка T-001 «Кэш ответов API» идёт сейчас → дождись её итога']);
  });

  it('a batch: the task said «уже залил» keeps its words, the others are released', async () => {
    const main = repoWithScript();
    setScript(main);
    addTask(main, 'Первая');
    addTask(main, 'Вторая');
    commit(main, 'cards');
    const base = headHash(main)!;
    writeFile(main, 'src/b.ts', 'b\n');
    commit(main, 'two tasks merged');
    writeRelease(main, { task: 'T-002', status: 'ok', started: nowIso(), ended: nowIso(), base: '', head: '', manual: true });
    const out = await runRelease(main, 'T-001', { base, also: ['T-002'] });
    expect(out.status).toBe('ok');
    expect(readRelease(main, 'T-001')?.manual).toBeUndefined();
    expect(readRelease(main, 'T-002')).toMatchObject({ status: 'ok', manual: true, base });
    expect(seen(main).task).toBe('T-001');
  });

  it('qed release run: only for a task closed in the main checkout; a failure is exit 1', async () => {
    const main = repoWithScript();
    setScript(main);
    addTask(main, 'Задача');
    const r = await runCli(['release', 'run', 'T-001', '--repo', main]);
    expect((r.error as ValidationFailure).lines).toEqual(['T-001 «Задача» ещё не закрыта в основной папке → выкладка идёт после закрытия и слияния (/qed-done T-001)']);
    expect(done).toBeTypeOf('function');
  });
});
