import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { commit, gitOk } from '../shared/git.js';
import { initCachedTestRepo } from '../../test/helpers/repo.js';
import type { Task } from '../shared/schema.js';
import { activeMergePath, clearActiveMerge, ensureLayout, newTask, readActiveMerge, readTask, worktreePath, writeActiveMerge, writeTask } from '../shared/store.js';
import { closingRunsIn } from './app.js';
import { MergeQueue } from './mergequeue.js';
import { loadTask, settleTaskLanded } from './state.js';
import { startWatcher, type WatchEvent } from './watcher.js';

const shell = (command: string) => ({ background_tasks: [{ id: 'b1', type: 'shell', status: 'running', command }] });
const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('T-162: a closing left running in the background, as a Stop names it', () => {
  it('qed done / qed merge in any spelling of the command line', () => {
    for (const c of [
      'qed done T-157 --json',
      'qed.cmd done T-1',
      'cd C:/x && qed done T-001',
      'qed --repo "C:\\Users\\dev\\my qed" done T-002',
      'qed --repo C:/x/.qed/wt/T-3 done T-3',
      'qed --json merge T-1 T-2',
      'while true; do qed done T-157 --json; sleep 30; done',
    ])
      expect(closingRunsIn(shell(c)), c).toBe(true);
  });

  it('other commands, other kinds of work, no list — no closing', () => {
    for (const c of ['qed note T-1 --stdin', 'npm test', 'echo done', 'qed release run T-1', 'git merge main']) expect(closingRunsIn(shell(c)), c).toBe(false);
    expect(closingRunsIn({ background_tasks: [{ type: 'subagent', command: 'qed done T-1' }] })).toBe(false);
    expect(closingRunsIn({})).toBe(false);
    expect(closingRunsIn({ background_tasks: 'qed done' })).toBe(false);
  });
});

describe('T-378: active merge marker, copyLanded stability, and MergeQueue release handoff', () => {
  it('writeActiveMerge / readActiveMerge / clearActiveMerge respects pidAlive and clears stale dead PIDs', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-merge-mark-'));
    tmpDirs.push(dir);
    ensureLayout(dir);
    expect(readActiveMerge(dir)).toBeNull();

    const wrote = writeActiveMerge(dir, ['T-001', 'T-002', 'bad'], '2026-12-24T12:00:00Z');
    expect(wrote).toEqual({ tasks: ['T-001', 'T-002'], pid: process.pid, started: '2026-12-24T12:00:00Z' });
    expect(readActiveMerge(dir)).toEqual(wrote);

    // Another PID cannot clear a live process's active merge marker
    clearActiveMerge(dir, process.pid + 99999);
    expect(readActiveMerge(dir)).toEqual(wrote);

    // Dead PID marker is ignored on read and cleared cleanly
    fs.writeFileSync(activeMergePath(dir), JSON.stringify({ tasks: ['T-001'], pid: 999_999_999, started: '2026-12-24T12:00:00Z' }), 'utf8');
    expect(readActiveMerge(dir)).toBeNull();
    clearActiveMerge(dir, process.pid);
    expect(fs.existsSync(activeMergePath(dir))).toBe(false);
  });

  it('startWatcher emits close add/unlink events for .qed/sessions/close/merging.json', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-watch-merge-'));
    tmpDirs.push(dir);
    ensureLayout(dir);
    const seen: WatchEvent[] = [];
    let ready!: () => void;
    const isReady = new Promise<void>((r) => (ready = r));
    const watcher = startWatcher(dir, (e) => seen.push(e), () => {}, ready);
    try {
      await isReady;
      writeActiveMerge(dir, ['T-003'], '2026-12-24T12:00:00Z');
      await vi.waitFor(() => {
        expect(seen.some((e) => e.kind === 'close' && (e.event === 'add' || e.event === 'change') && path.basename(e.path) === 'merging.json')).toBe(true);
      }, { timeout: 5_000 });
      clearActiveMerge(dir);
      await vi.waitFor(() => {
        expect(seen.some((e) => e.kind === 'close' && e.event === 'unlink' && path.basename(e.path) === 'merging.json')).toBe(true);
      }, { timeout: 5_000 });
    } finally {
      await watcher.close();
    }
  });

  it('settleTaskLanded settles copyLanded and keeps merge=none when main advances further', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-landed-'));
    tmpDirs.push(dir);
    initCachedTestRepo(dir);
    ensureLayout(dir);
    const t = newTask(dir, { title: 'Ветка задачи' });
    commit(dir, 'init');

    const wt = worktreePath(dir, t.id);
    gitOk(['worktree', 'add', '-b', `qed/${t.id}`, wt, 'HEAD'], dir);
    writeTask(wt, { ...readTask(wt, t.id), status: 'done', merge: 'none' });
    commit(wt, 'done in wt');

    // Before merge: settled check reports not landed → merge='pending'
    expect(await settleTaskLanded(dir, t.id)).toBe(false);
    expect(loadTask(dir, t.id)?.merge).toBe('pending');

    // Merge into main while worktree directory still exists (e.g. locked on Windows)
    gitOk(['merge', '--ff-only', `qed/${t.id}`], dir);
    expect(await settleTaskLanded(dir, t.id)).toBe(true);
    expect(loadTask(dir, t.id)?.merge).toBe('none');

    // Main moves forward with another unrelated commit while wt tip is unchanged: never flashes merge='pending'
    fs.writeFileSync(path.join(dir, 'other.txt'), 'next commit\n', 'utf8');
    commit(dir, 'unrelated main commit');
    expect(loadTask(dir, t.id)?.merge).toBe('none');
    expect(await settleTaskLanded(dir, t.id)).toBe(true);
    expect(loadTask(dir, t.id)?.merge).toBe('none');
  });

  it('MergeQueue keeps activeIn() populated until after settleTask and release() start, with zero gap', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-mq-handoff-'));
    tmpDirs.push(dir);
    ensureLayout(dir);
    const events: string[] = [];
    let card: Task = {
      id: 'T-010',
      title: 'Волна',
      status: 'done',
      created: '2026-12-24T12:00:00Z',
      updated: '2026-12-24T12:00:00Z',
      parent: null,
      depends_on: [],
      related: [],
      tags: [],
      files: [],
      decisions: [],
      sessions: [],
      linked: true,
      merge: 'waiting',
      body: '',
      path: '',
    };
    const mq = new MergeQueue(
      {
        runner: {
          run: async () => {
            events.push(`run:active=${mq.activeIn(dir).map((x) => x.task).join(',')}`);
            card = { ...card, merge: 'none' };
            return {
              code: 0,
              stdout: JSON.stringify({ task: card, merge: { mode: 'ff' }, release_from: { root: dir, base: 'abc', lock: 'tok' } }),
              stderr: '',
            };
          },
        },
        log: () => {},
        projects: () => [dir],
        tasks: () => [card],
        task: () => card,
        taskCwd: () => dir,
        merging: (_r, _ids, fn) => fn(),
        liveSession: () => null,
        hasSession: () => true,
        type: async () => {},
        openSession: async () => {},
        toast: () => {},
        projectRef: (_r, ref) => ref,
        settleTask: async (_r, id) => {
          events.push(`settle:${id}:active=${mq.activeIn(dir).map((x) => x.task).join(',')}`);
        },
        mergingChanged: () => {
          events.push(`mergingChanged:${mq.activeIn(dir).map((x) => x.task).join(',')}`);
        },
        release: async (_r, id) => {
          // Crucial invariant: active merge is STILL set when release() starts synchronously!
          events.push(`release:${id}:active=${mq.activeIn(dir).map((x) => x.task).join(',')}`);
        },
        broadcastTask: (_r, t) => {
          events.push(`broadcast:${t.id}:${t.merge}:active=${mq.activeIn(dir).map((x) => x.task).join(',')}`);
        },
      },
      0,
    );
    await mq.tick();
    await mq.released(dir);
    expect(events).toEqual([
      'mergingChanged:T-010',
      'run:active=T-010',
      'settle:T-010:active=T-010',
      'release:T-010:active=T-010',
      'mergingChanged:',
      'broadcast:T-010:none:active=',
    ]);
  });
});
