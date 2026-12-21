import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { commit, headHash } from '../shared/git.js';
import { readTask } from '../shared/store.js';
import { done, joinsQueue, mergeWaiting, waitingBranches } from './done.js';
import { addTask, isolateHome, putRecord, writeFile } from './testkit.js';
import { addWorktree, SLOW, waitingProject, withEnv } from './batch-testkit.js';

let restore: () => void;
beforeAll(() => {
  restore = isolateHome();
});
afterAll(() => restore());

describe('a closing that finds branches waiting joins their batch (T-161)', SLOW, () => {
  function oneWaiting() {
    const { main, wts } = waitingProject({ files: { 'T-001': { 'a.txt': 'a\n' } } });
    // T-002 and T-003 merge now; T-001 alone waits
    withEnv({ QED_MERGE_JOIN: '0' }, () => {
      mergeWaiting(main, ['T-002', 'T-003']);
    });
    addTask(main, 'Четвёртая');
    commit(main, 'card T-004');
    const wt4 = addWorktree(main, 'T-004');
    writeFile(wt4, 'e.txt', 'e\n');
    putRecord(wt4, { id: 'D-2026-10-21-T004', task: 'T-004' });
    return { main, wt1: wts['T-001'], wt4 };
  }

  it('in a session of the board: the branch waits with the others — no overtaking between the queue\'s merges', () => {
    const { main, wt4 } = oneWaiting();
    const head = headHash(main);
    const r = withEnv({ QED_PORT: '4242', QED_MERGE_JOIN: undefined }, () => done(wt4, 'T-004'));
    expect(r.merge).toMatchObject({ mode: 'pending', reason: 'queued', state: 'waiting' });
    expect(r.lines).toContain('слияние: ждёт очереди — ветка qed/T-004 вольётся пачкой с другими ждущими');
    expect(r.warnings[0]).toBe('ветка qed/T-004 ждёт очереди на слияние в main: ждут и другие ветки — T-001 «Первая» — доска вольёт их пачкой, с одной проверкой');
    expect(headHash(main)).toBe(head);
    expect(readTask(wt4, 'T-004')).toMatchObject({ status: 'done', merge: 'waiting' });
    expect(waitingBranches(main).map((t) => t.id)).toEqual(['T-001', 'T-004']);
  });

  it('no board (a terminal of its own) or the queue itself: merges by itself, as before', () => {
    const { main, wt4 } = oneWaiting();
    const r = withEnv({ QED_PORT: '4242', QED_MERGE_JOIN: '0' }, () => done(wt4, 'T-004'));
    expect(r.merge).toMatchObject({ mode: 'ff', worktreeRemoved: true });
    expect(fs.existsSync(path.join(main, 'e.txt'))).toBe(true);
  });

  it('who joins: QED_MERGE_JOIN wins, else a session the board started', () => {
    expect(joinsQueue({})).toBe(false);
    expect(joinsQueue({ QED_PORT: '4242' })).toBe(true);
    expect(joinsQueue({ QED_PORT: 'x' })).toBe(false);
    expect(joinsQueue({ QED_PORT: '4242', QED_MERGE_JOIN: '0' })).toBe(false);
    expect(joinsQueue({ QED_MERGE_JOIN: '1' })).toBe(true);
  });
});
