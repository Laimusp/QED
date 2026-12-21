import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { commit, headHash, worktreeAdd } from '../shared/git.js';
import { nowIso } from '../shared/schema.js';
import { readRelease, writeSession } from '../shared/store.js';
import { start } from './fsm.js';
import { addTask, isolateHome, putRecord, runCli, writeFile } from './testkit.js';
import { repoWithScript, seen, setScript, worktreeTask } from './release-testkit.js';

let restore: () => void;
beforeAll(() => {
  restore = isolateHome();
});
afterAll(() => restore());

// closings through a worktree with the release script: «failed with the session live…» runs three of them — 10 s alone,
// 34 s at the merge check of T-207 (07.11, the whole run under load of other sessions): the 30 s default had no margin,
// as for the merges of done.test.ts
describe('qed done runs the release after the merge', { timeout: 120_000 }, () => {
  it('merge, then the release over what the merge brought; the lines say so', async () => {
    const main = repoWithScript();
    setScript(main);
    const wt = worktreeTask(main);
    const base = headHash(main)!;
    const r = await runCli(['done', 'T-001', '--repo', wt]);
    expect(r.error).toBeNull();
    expect(r.stdout).toMatch(/слияние: ветка qed\/T-001 влита в main/);
    expect(r.stdout).toMatch(/выкладка: сборка и установка\nвыкладка, шаг: сборка\nвыкладка, шаг: установка\nвыкладка: выложено за \d+ с\nвыкладка: перезапусти сервер — он менялся\n/);
    expect(seen(main)).toEqual({ task: 'T-001', base, head: headHash(main) });
    expect(readRelease(main, 'T-001')?.status).toBe('ok');
  });

  it('«закрой без выкладки» → merged, skipped with the reason; --json carries the release', async () => {
    const main = repoWithScript();
    setScript(main);
    const wt = worktreeTask(main);
    const r = await runCli(['done', 'T-001', '--no-release', '--json', '--repo', wt]);
    expect(r.error).toBeNull();
    const out = JSON.parse(r.stdout);
    expect(out.release).toMatchObject({ status: 'skipped', run: { step: 'закрыто без выкладки — так сказали', asked: true } });
    expect(readRelease(main, 'T-001')).toMatchObject({ status: 'skipped', asked: true });
    expect(out.release_from).toEqual({ root: expect.any(String), base: expect.stringMatching(/^[0-9a-f]{40}$/) });
    expect(fs.existsSync(path.join(main, 'release.seen'))).toBe(false);
  });

  it('the board defers it: done only says where from', async () => {
    const main = repoWithScript();
    setScript(main);
    const wt = worktreeTask(main);
    const r = await runCli(['done', 'T-001', '--defer-release', '--json', '--repo', wt]);
    const out = JSON.parse(r.stdout);
    expect(out.release).toBeNull();
    expect(out.release_from.base).toMatch(/^[0-9a-f]{40}$/);
    expect(readRelease(main, 'T-001')).toBeNull();
  });

  it('failed with the session live: a fix committed in the worktree and a repeated done merge it and release from the first base', async () => {
    const main = repoWithScript();
    setScript(main);
    const wt = worktreeTask(main);
    const base = headHash(main)!;
    const now = nowIso();
    writeSession(wt, { session_id: 's-live', task: 'T-001', state: 'running', started: now, updated: now, cwd: wt, pid: process.pid });
    fs.writeFileSync(path.join(main, 'release.mode'), 'fail');
    const r = await runCli(['done', 'T-001', '--repo', wt]);
    expect(r.error).toBeNull();
    expect(r.stdout).toMatch(/выкладка: не выложено — шаг «сборка»/);
    expect(r.stderr).toMatch(/ветка влита, но проект не выложен/);
    expect(readRelease(main, 'T-001')?.status).toBe('failed');
    // the fix: on the branch, then the same closing again
    fs.writeFileSync(path.join(main, 'release.mode'), 'ok');
    writeFile(wt, 'src/a.ts', 'a fixed\n');
    commit(wt, 'fix');
    const again = await runCli(['done', 'T-001', '--repo', wt]);
    expect(again.error).toBeNull();
    expect(again.stdout).toMatch(/задача закрыта раньше/);
    expect(readRelease(main, 'T-001')?.status).toBe('ok');
    expect(seen(main).base).toBe(base);
    // nothing new on the branch: done again only releases again after a failure
    fs.writeFileSync(path.join(main, 'release.mode'), 'fail');
    await runCli(['release', 'run', 'T-001', '--repo', main]);
    expect(readRelease(main, 'T-001')?.status).toBe('failed');
    fs.writeFileSync(path.join(main, 'release.mode'), 'ok');
    const third = await runCli(['done', 'T-001', '--repo', wt]);
    expect(third.error).toBeNull();
    expect(third.stdout).toMatch(/выкладка заново/);
    expect(readRelease(main, 'T-001')?.status).toBe('ok');
  });

  it('«закрой без выкладки» of a merge that needs none (an analysis): no release, and no chip of the person\'s words', async () => {
    const main = repoWithScript();
    setScript(main);
    addTask(main, 'Выбрать подход');
    commit(main, 'card');
    const wt = path.join(main, '.qed', 'wt', 'T-001');
    worktreeAdd(main, wt, 'qed/T-001');
    start(wt, 'T-001');
    writeFile(wt, '.qed/analysis/T-001.md', '# T-001 «Выбрать подход» — разбор\n');
    putRecord(wt, { id: 'D-2026-10-21-T001', task: 'T-001' });
    const r = await runCli(['done', 'T-001', '--no-release', '--repo', wt]);
    expect(r.error).toBeNull();
    expect(r.stdout).toMatch(/выкладка: не нужна — изменились только \.qed\//);
    expect(readRelease(main, 'T-001')).toMatchObject({ status: 'skipped' });
    expect(readRelease(main, 'T-001')?.asked).toBeUndefined();
    expect(fs.existsSync(path.join(main, 'release.seen'))).toBe(false);
  });

  it('«закрой без выкладки» whose branch waits for the queue: the merge that comes later keeps the words; «повтори выкладку» releases', async () => {
    const main = repoWithScript();
    setScript(main);
    const wt = worktreeTask(main);
    const base = headHash(main)!;
    // another live process holds the merge lock: the branch goes into the board's queue
    const lockFile = path.join(main, '.git', 'qed-merge.lock');
    fs.writeFileSync(lockFile, `${process.ppid} ${Date.now()} other`);
    const saved = process.env.QED_MERGE_LOCK_WAIT_MS;
    process.env.QED_MERGE_LOCK_WAIT_MS = '0';
    let r: Awaited<ReturnType<typeof runCli>>;
    try {
      r = await runCli(['done', 'T-001', '--no-release', '--json', '--repo', wt]);
    } finally {
      fs.rmSync(lockFile, { force: true });
      if (saved === undefined) delete process.env.QED_MERGE_LOCK_WAIT_MS;
      else process.env.QED_MERGE_LOCK_WAIT_MS = saved;
    }
    expect(r.error).toBeNull();
    const out = JSON.parse(r.stdout);
    expect(out.merge).toMatchObject({ mode: 'pending', state: 'waiting' });
    expect(out.release_from).toBeNull();
    expect(out.release).toMatchObject({ status: 'skipped', run: { asked: true, base: '' } });
    expect(headHash(main)).toBe(base);
    // the board's queue merges it later and runs the release after the merge in the background
    const again = JSON.parse((await runCli(['done', 'T-001', '--defer-release', '--json', '--repo', wt])).stdout);
    expect(again.release_from).toEqual({ root: expect.any(String), base });
    const rel = await runCli(['release', 'run', 'T-001', '--merge-base', again.release_from.base, '--json', '--repo', main]);
    expect(rel.error).toBeNull();
    expect(JSON.parse(rel.stdout)).toMatchObject({ status: 'skipped', run: { asked: true, base, step: 'закрыто без выкладки — так сказали' } });
    expect(fs.existsSync(path.join(main, 'release.seen'))).toBe(false);
    // asked for by name — it runs
    const now = await runCli(['release', 'run', 'T-001', '--repo', main]);
    expect(now.error).toBeNull();
    expect(readRelease(main, 'T-001')).toMatchObject({ status: 'ok' });
    expect(readRelease(main, 'T-001')?.asked).toBeUndefined();
    expect(fs.existsSync(path.join(main, 'release.seen'))).toBe(true);
  });
});
