import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { commit, headHash, worktreeAdd } from '../shared/git.js';
import { readRelease } from '../shared/store.js';
import { start } from './fsm.js';
import { acquireMergeLock, handOffMergeLock, keepMergeLock, letGoKeptMergeLocks, mergeTaskBranch, ownedPaths, takeOverMergeLock } from './merge.js';
import { setRelease } from './release.js';
import { addTask, isolateHome, makeRepo, putRecord, runCli, writeFile } from './testkit.js';

let restore: () => void;
beforeAll(() => {
  restore = isolateHome();
});
afterAll(() => restore());

const lockOf = (main: string) => path.join(main, '.git', 'qed-merge.lock');
const content = (main: string) => (fs.existsSync(lockOf(main)) ? fs.readFileSync(lockOf(main), 'utf8') : null);

/**
 * Can another closing take the lock right now (no wait, not waiting for announced holds)? A lock this process handed off
 * is no longer its own, so the try here is what another process would get.
 */
function otherTakes(main: string): boolean {
  const r = acquireMergeLock(main, 0, { waitHolds: false });
  r?.();
  return !!r;
}

describe('T-162: the merge lock goes from the merge to its release', () => {
  it('kept: a merge with keepLock leaves the lock taken after it; letting go removes it', () => {
    const main = makeRepo();
    addTask(main, 'Задача');
    commit(main, 'card');
    const wt = path.join(main, '.qed', 'wt', 'T-001');
    worktreeAdd(main, wt, 'qed/T-001');
    writeFile(wt, 'src/a.ts', 'a\n');
    commit(wt, 'work');
    const r = mergeTaskBranch(main, 'qed/T-001', ownedPaths('T-001', []), 'Слияние', { keepLock: true, checks: false });
    expect(r.ok).toBe(true);
    expect(content(main)).toMatch(new RegExp(`^${process.pid} `));
    // re-entered by the release of the same process: its time announced, still ours
    const again = acquireMergeLock(main, 0, { holdMs: 60_000 });
    expect(again).not.toBeNull();
    expect(content(main)!.trim().split(/\s+/)).toHaveLength(4);
    again!();
    expect(content(main)).not.toBeNull();
    letGoKeptMergeLocks();
    expect(content(main)).toBeNull();
  });

  it('a merge that does not go keeps nothing', () => {
    const main = makeRepo();
    const r = mergeTaskBranch(main, 'qed/T-404', [], 'Слияние', { keepLock: true, checks: false });
    expect(r.ok).toBe(false);
    expect(content(main)).toBeNull();
  });

  it('handed off: the file stays marked for the release, another process cannot take it; the token takes it over and lets it go', () => {
    const main = makeRepo();
    const unlock = acquireMergeLock(main, 0)!;
    keepMergeLock(main);
    unlock();
    const token = handOffMergeLock(main)!;
    expect(token).toMatch(/^\w+$/);
    const [, , tok, until, mark] = content(main)!.trim().split(/\s+/);
    expect([tok, mark]).toEqual([token, 'handoff']);
    expect(Number(until)).toBeGreaterThan(Date.now());
    // nothing of it is kept here any more: letting go of kept locks leaves the file to the release
    letGoKeptMergeLocks();
    expect(content(main)).not.toBeNull();
    expect(otherTakes(main)).toBe(false);
    expect(takeOverMergeLock(main, 'wrong', 1000)).toBeNull();
    const release = takeOverMergeLock(main, token, 120_000)!;
    expect(release).not.toBeNull();
    const fields = content(main)!.trim().split(/\s+/);
    expect(Number(fields[0])).toBe(process.pid);
    expect(fields).toHaveLength(4);
    // re-entrant like any lock of the process
    const inner = acquireMergeLock(main, 0)!;
    inner();
    expect(content(main)).not.toBeNull();
    release();
    expect(content(main)).toBeNull();
  });

  it('a hand-off nobody takes runs out: after its window the lock is stale and taken as usual', () => {
    const main = makeRepo();
    fs.writeFileSync(lockOf(main), `999999999 ${Date.now() - 5000} tok ${Date.now() - 1000} handoff`);
    // still marked and nobody broke it: the release that comes late takes it all the same
    const late = takeOverMergeLock(main, 'tok', 1000);
    expect(late).not.toBeNull();
    late!();
    expect(content(main)).toBeNull();
  });

  it('an expired hand-off is broken by the next taker; one still in its window is not, though its process is gone', () => {
    const main = makeRepo();
    fs.writeFileSync(lockOf(main), `999999999 ${Date.now() - 5000} tok ${Date.now() - 1000} handoff`);
    const took = acquireMergeLock(main, 0, { waitHolds: false });
    expect(took).not.toBeNull();
    took!();
    fs.writeFileSync(lockOf(main), `999999999 ${Date.now()} tok ${Date.now() + 60_000} handoff`);
    expect(acquireMergeLock(main, 0, { waitHolds: false })).toBeNull();
  });
});

describe('T-162: the board\'s closing hands the lock to its release', () => {
  /** the release script writes the lock it runs under */
  const SCRIPT = `import fs from 'node:fs';
const lock = process.env.LOCK_FILE;
fs.writeFileSync('lock.seen', fs.existsSync(lock) ? fs.readFileSync(lock, 'utf8') : 'none');
console.log('::step сборка');
`;

  function project(): { main: string; wt: string } {
    const main = makeRepo();
    writeFile(main, 'scripts/release.mjs', SCRIPT);
    fs.appendFileSync(path.join(main, '.gitignore'), 'lock.seen\n');
    commit(main, 'release script');
    setRelease(main, { command: 'node scripts/release.mjs', summary: 'сборка' });
    addTask(main, 'Кэш ответов API');
    commit(main, 'card');
    const wt = path.join(main, '.qed', 'wt', 'T-001');
    worktreeAdd(main, wt, 'qed/T-001');
    start(wt, 'T-001');
    writeFile(wt, 'src/a.ts', 'a\n');
    putRecord(wt, { id: 'D-2026-10-21-T001', task: 'T-001' });
    process.env.LOCK_FILE = lockOf(main);
    return { main, wt };
  }

  // Worktree setup, closing and release handoff took over 30 s under the parallel Windows run (20.11).
  it('--defer-release --keep-lock: release_from.lock; meanwhile no other closing takes the lock; release run --lock runs under it and lets it go', { timeout: 120_000 }, async () => {
    const { main, wt } = project();
    const base = headHash(main);
    const r = await runCli(['done', 'T-001', '--defer-release', '--keep-lock', '--json', '--repo', wt]);
    expect(r.error).toBeNull();
    const out = JSON.parse(r.stdout);
    expect(out.release_from).toEqual({ root: expect.any(String), base, commit: headHash(main), lock: expect.stringMatching(/^\w+$/) });
    expect(content(main)).toMatch(/ handoff$/);
    expect(otherTakes(main)).toBe(false);
    const rel = await runCli(['release', 'run', 'T-001', '--merge-base', base!, '--lock', out.release_from.lock, '--json', '--repo', main]);
    expect(rel.error).toBeNull();
    expect(readRelease(main, 'T-001')?.status).toBe('ok');
    // the script ran under the lock this process took over: ours, the release's time announced, no hand-off mark
    const seen = fs.readFileSync(path.join(main, 'lock.seen'), 'utf8').trim().split(/\s+/);
    expect(Number(seen[0])).toBe(process.pid);
    expect(seen).toHaveLength(4);
    expect(content(main)).toBeNull();
  });

  it('--defer-release alone (an older server): nothing handed off, the lock is free after the closing', { timeout: 120_000 }, async () => {
    const { main, wt } = project();
    const out = JSON.parse((await runCli(['done', 'T-001', '--defer-release', '--json', '--repo', wt])).stdout);
    expect(out.release_from.lock).toBeUndefined();
    expect(content(main)).toBeNull();
  });

  it('a refused release run lets the handed lock go at once', { timeout: 120_000 }, async () => {
    const { main, wt } = project();
    const out = JSON.parse((await runCli(['done', 'T-001', '--defer-release', '--keep-lock', '--json', '--repo', wt])).stdout);
    const rel = await runCli(['release', 'run', 'T-404', '--lock', out.release_from.lock, '--json', '--repo', main]);
    expect(rel.error).not.toBeNull();
    expect(content(main)).toBeNull();
  });

  it('a session\'s closing: the release runs under the lock the merge took, and it is free afterwards', { timeout: 120_000 }, async () => {
    const { main, wt } = project();
    const r = await runCli(['done', 'T-001', '--repo', wt]);
    expect(r.error).toBeNull();
    const seen = fs.readFileSync(path.join(main, 'lock.seen'), 'utf8').trim().split(/\s+/);
    expect(Number(seen[0])).toBe(process.pid);
    expect(seen).toHaveLength(4);
    expect(content(main)).toBeNull();
  });
});
