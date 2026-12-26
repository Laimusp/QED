import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startWatcher, worktreeFilling, type WatchEvent, type Watcher } from './watcher.js';

const made: string[] = [];
const watchers: Watcher[] = [];
afterEach(async () => {
  for (const w of watchers.splice(0)) await w.close();
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(check: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return true;
    await sleep(50);
  }
  return check();
}

describe('watcher: worktrees of .qed/wt', () => {
  async function startReady(root: string, onEvent: (e: WatchEvent) => void): Promise<Watcher> {
    const ready = Promise.withResolvers<void>();
    const w = startWatcher(root, onEvent, () => {}, () => ready.resolve());
    watchers.push(w);
    await ready.promise;
    return w;
  }

  it('T-150: a worktree let go of (its start refused) gets no late registration — nothing recreates its .qed folders; addCheckout follows it again', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-watch-'));
    made.push(root);
    fs.mkdirSync(path.join(root, '.qed', 'tasks'), { recursive: true });
    const w = await startReady(root, () => {});
    const wt = (id: string) => path.join(root, '.qed', 'wt', id);
    // a fresh worktree as `git worktree add` leaves it: `.qed/` without the folders of sessions and records
    for (const id of ['T-003', 'T-004']) fs.mkdirSync(path.join(wt(id), '.qed'), { recursive: true });
    w.dropCheckout(wt('T-003'));
    // the other one is registered from its addDir: the watcher makes and follows its folders
    expect(await until(() => fs.existsSync(path.join(wt('T-004'), '.qed', 'sessions')), 3000)).toBe(true);
    // several 100 ms poll ticks pass: the one let go of stays untouched
    await sleep(400);
    expect(fs.readdirSync(path.join(wt('T-003'), '.qed'))).toEqual([]);
    // the same task started again: followed as usual
    w.addCheckout(wt('T-003'));
    expect(fs.readdirSync(path.join(wt('T-003'), '.qed')).sort()).toEqual(['decisions', 'sessions', 'tasks']);
    // the main checkout is never let go of
    w.dropCheckout(root);
  }, 15_000);

  it('T-213: a worktree git still fills (its `locked`) is followed once git is over — no add event per card it writes; one worktree event then', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-watch-'));
    made.push(root);
    fs.mkdirSync(path.join(root, '.qed', 'tasks'), { recursive: true });
    const events: WatchEvent[] = [];
    await startReady(root, (e) => void events.push(e));
    // what `git worktree add` leaves while it checks out: `.git` pointing to its folder, `locked` there, `.qed/` early
    const wt = path.join(root, '.qed', 'wt', 'T-007');
    const gitdir = path.join(root, 'git-wt', 'T-007');
    fs.mkdirSync(gitdir, { recursive: true });
    fs.writeFileSync(path.join(gitdir, 'locked'), 'initializing\n');
    fs.mkdirSync(path.join(wt, '.qed', 'tasks'), { recursive: true });
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${gitdir}\n`);
    expect(worktreeFilling(wt)).toBe(true);
    await sleep(250);
    for (let i = 1; i <= 5; i++) fs.writeFileSync(path.join(wt, '.qed', 'tasks', `T-00${i}.md`), `карточка ${i}\n`);
    await sleep(350);
    expect(events.filter((e) => e.kind === 'task')).toEqual([]);
    expect(events.filter((e) => e.kind === 'worktree')).toEqual([]);
    // git is over: followed, one event for the full state
    fs.rmSync(path.join(gitdir, 'locked'));
    expect(worktreeFilling(wt)).toBe(false);
    expect(await until(() => events.some((e) => e.kind === 'worktree'), 3000)).toBe(true);
    expect(events.filter((e) => e.kind === 'worktree')).toEqual([{ kind: 'worktree', event: 'addDir', path: wt, checkout: root }]);
    // from now its cards are followed
    await sleep(200);
    fs.writeFileSync(path.join(wt, '.qed', 'tasks', 'T-001.md'), 'карточка 1 — правка\n');
    expect(await until(() => events.some((e) => e.kind === 'task' && e.checkout === wt), 3000)).toBe(true);
    expect(events.filter((e) => e.kind === 'task').every((e) => e.event === 'change')).toBe(true);
    // a folder that is no worktree of git (no `.git`): not filling
    expect(worktreeFilling(root)).toBe(false);
  }, 15_000);
});
