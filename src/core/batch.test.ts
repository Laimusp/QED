import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { branchExists, gitOk, headHash, isDirty } from '../shared/git.js';
import { claimsDone } from '../shared/schema.js';
import { readTask } from '../shared/store.js';
import { done, mergeWaiting, waitingBranches } from './done.js';
import { isolateHome, read } from './testkit.js';
import { SLOW, waitingProject, withEnv } from './batch-testkit.js';

let restore: () => void;
beforeAll(() => {
  restore = isolateHome();
});
afterAll(() => restore());

describe('the waiting branches go as one batch (T-161)', SLOW, () => {
  it('three waiting branches: one run of the checks, all three in main, worktrees and branches gone, one release base', () => {
    const { main, wts, ids, ranges } = waitingProject();
    const base = headHash(main);
    expect(waitingBranches(main).map((t) => t.id)).toEqual(ids);
    const r = mergeWaiting(main, ids);
    expect(r).toMatchObject({ ok: true, ids, left: [], checked: ['node check.mjs'], releaseFrom: { root: main, base } });
    // HEAD is the index commit immediately after moving main to the checked top of all three branches.
    expect(ranges()).toEqual([[base, gitOk(['rev-parse', 'HEAD^'], main)]]);
    for (const f of ['a.txt', 'b.txt', 'd.txt']) expect(fs.existsSync(path.join(main, f))).toBe(true);
    for (const id of ids) {
      expect(fs.existsSync(wts[id])).toBe(false);
      expect(branchExists(main, `qed/${id}`)).toBe(false);
      expect(readTask(main, id)).toMatchObject({ status: 'done', merge: 'none' });
    }
    expect(isDirty(main)).toBe(false);
    // a merge commit each, INDEX.md once after them with every record
    expect(gitOk(['log', '--first-parent', '--format=%s', `${base}..HEAD`], main).split('\n')).toEqual([
      'INDEX.md после слияния веток qed/T-001, qed/T-002, qed/T-003',
      'Слияние ветки qed/T-003: «Третья»',
      'Слияние ветки qed/T-002: «Вторая»',
      'Слияние ветки qed/T-001: «Первая»',
    ]);
    for (const n of [1, 2, 3]) expect(read(path.join(main, '.qed', 'INDEX.md'))).toContain(`D-2026-10-21-T00${n}`);
    expect(r.lines[0]).toBe('пачка: влиты ветки T-001 «Первая», T-002 «Вторая», T-003 «Третья» — одной проверкой: node check.mjs');
    for (const l of r.lines) expect(claimsDone(l)).toBe(false);
  });

  // Runs 1 batch check + 3 sequential branch merges/checks; exceeds 120 s under heavy Windows load.
  it('the batch fails its check: main untouched; one by one — only the guilty branch gets «не прошло проверку»', { timeout: 240_000 }, () => {
    const { main, wts, ids, ranges, runs } = waitingProject({ files: { 'T-001': { 'a.txt': 'a\n' }, 'T-002': { 'bad.txt': 'b\n' }, 'T-003': { 'd.txt': 'd\n' } } });
    const base = headHash(main);
    const r = mergeWaiting(main, ids);
    expect(r).toMatchObject({ ok: false, reason: 'checks', ids, releaseFrom: null });
    expect(r.lines[0]).toBe('пачка: проверка не прошла — ветки вольются по одной: проверка «node check.mjs» не прошла (код выхода 1)');
    expect(r.details).toContain('bad.txt ломает проект');
    expect(headHash(main)).toBe(base);
    expect(runs()).toBe(1);
    // the board's queue goes one by one, oldest first: the guilty one alone fails
    const states = withEnv({ QED_MERGE_JOIN: '0' }, () => ids.map((id) => done(wts[id], id).merge));
    expect(states[0]).toMatchObject({ mode: 'no-ff' });
    expect(states[1]).toMatchObject({ mode: 'pending', reason: 'checks', state: 'failed' });
    expect(states[2]).toMatchObject({ mode: 'no-ff' });
    expect(readTask(wts['T-002'], 'T-002').merge).toBe('failed');
    expect(readTask(main, 'T-001').merge).toBe('none');
    expect(readTask(main, 'T-003').merge).toBe('none');
    expect(fs.existsSync(path.join(main, 'bad.txt'))).toBe(false);
    expect(runs()).toBe(4);
    const [before, candidate] = ranges()[1]; // the first single retry starts again from the original main
    expect(before).toBe(base);
    expect(gitOk(['rev-parse', `${candidate}^1`], main)).toBe(base);
    expect(gitOk(['show', `${candidate}:a.txt`], main)).toBe('a');
  });

  it('a branch that conflicts with one before it stays out of the batch: the rest go with one check, it goes alone to its conflict', () => {
    const { main, wts, ids, runs } = waitingProject({ files: { 'T-001': { 'c.txt': 'value = 2\n' }, 'T-002': { 'c.txt': 'value = 3\n' }, 'T-003': { 'd.txt': 'd\n' } } });
    const r = mergeWaiting(main, ids);
    expect(r).toMatchObject({ ok: true, ids: ['T-001', 'T-003'], left: [{ id: 'T-002', reason: 'conflict' }] });
    expect(r.lines).toContain('не вошла в пачку: T-002 «Вторая» — конфликт с основной веткой или с веткой пачки — вольётся по одной');
    expect(runs()).toBe(1);
    expect(read(path.join(main, 'c.txt'))).toBe('value = 2\n');
    expect(readTask(wts['T-002'], 'T-002').merge).toBe('waiting');
    const alone = withEnv({ QED_MERGE_JOIN: '0' }, () => done(wts['T-002'], 'T-002'));
    expect(alone.merge).toMatchObject({ mode: 'pending', reason: 'conflict', state: 'conflict', conflicts: ['c.txt'] });
  });
});
