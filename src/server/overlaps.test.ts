/**
 * T-239: the board's pass over the branches in work — `qed overlaps --json` per project with a task in work, a toast
 * once per conflict of two tasks, the boards' state on a pass; a failing command — one line of the journal.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { addTold, listPlans, readOverlaps, toldTasks, writeFixMark, writeOverlaps, writePlan } from '../shared/coord.js';
import type { RunSelfResult } from '../shared/self.js';
import type { Task } from '../shared/schema.js';
import { OverlapWatch, type OverlapsHost } from './overlaps.js';

const card = (id: string, title: string, status: Task['status']): Task => ({ id, title, status }) as Task;

function host(answer: (args: string[]) => RunSelfResult, tasks: Task[]) {
  const calls: string[][] = [];
  const toasts: string[] = [];
  const logs: string[] = [];
  const changed: string[] = [];
  const h: OverlapsHost = {
    runner: { run: async (args) => (calls.push(args), answer(args)) },
    log: (l) => logs.push(l),
    projects: () => ['C:\\p\\a', 'C:\\p\\b'],
    tasks: (root) => (root.endsWith('a') ? tasks : [card('T-009', 'Другое', 'backlog')]),
    toast: (_level, m) => toasts.push(m),
    projectRef: (_root, ref) => ref,
    changed: (root) => changed.push(root),
  };
  return { h, calls, toasts, logs, changed };
}

const conflict = (task: string, other: string) => ({ task, alert: { key: `conflict:${other}:src/app.ts`, kind: 'conflict', files: ['src/app.ts'], with: other } });
const ok = (fresh: unknown[]): RunSelfResult => ({ code: 0, stdout: JSON.stringify({ ok: true, fresh, skipped: [], tasks: [] }), stderr: '' });

describe('T-239: OverlapWatch', () => {
  it('runs qed overlaps only in projects with a task in work and tells a conflict of two tasks once', async () => {
    const tasks = [card('T-002', 'Кэш ответов API', 'doing'), card('T-003', 'Инвалидация кэша по вебхуку', 'doing')];
    const t = host(() => ok([conflict('T-002', 'T-003'), conflict('T-003', 'T-002')]), tasks);
    const w = new OverlapWatch(t.h, 60_000);
    await w.tick();
    expect(t.calls).toEqual([['overlaps', '--json', '--repo', 'C:\\p\\a']]);
    expect(t.toasts).toEqual(['T-002 «Кэш ответов API» и T-003 «Инвалидация кэша по вебхуку» правят одно место в src/app.ts — их сессиям сказано']);
    expect(t.changed).toEqual(['C:\\p\\a']);
    await w.tick();
    expect(t.toasts).toHaveLength(1);
    expect(t.toasts.join('\n')).not.toMatch(/готово|сделано|заверш/i);
  });

  it('a behind alert is the session’s, not a toast; a failing pass is one line of the journal', async () => {
    const tasks = [card('T-002', 'Кэш ответов API', 'doing')];
    let fail = false;
    const t = host(
      () =>
        fail
          ? { code: 2, stdout: '', stderr: 'git сломался' }
          : ok([{ task: 'T-002', alert: { key: 'behind:abc:src/app.ts', kind: 'behind', files: ['src/app.ts'], by: ['T-001'] } }]),
      tasks,
    );
    const w = new OverlapWatch(t.h, 60_000);
    await w.tick();
    expect(t.toasts).toEqual([]);
    fail = true;
    await w.tick();
    await w.tick();
    expect(t.logs).toEqual([expect.stringContaining('сверка веток')]);
    expect(t.logs[0]).toContain('git сломался');
  });

  it('T-292: prunes leftover coord files (plans, told, overlaps, stale fixing) when 0 tasks are in work, then stays idle', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-overlaps-'));
    try {
      const doneCard = card('T-002', 'Закрытая задача', 'done');
      writePlan(root, { task: 'T-002', text: 'старый план', files: ['src/app.ts'], at: new Date().toISOString() });
      addTold(root, 'T-002', ['conflict:T-003:src/app.ts']);
      writeOverlaps(root, {
        at: new Date().toISOString(),
        main: 'abc',
        branch: 'main',
        tasks: [{ task: 'T-002', head: 'abc', files: ['src/app.ts'], alerts: [] }],
      });
      const calls: string[][] = [];
      const changed: string[] = [];
      const h: OverlapsHost = {
        runner: {
          run: async (args) => {
            calls.push(args);
            // Simulate `qed overlaps` pruning leftovers when 0 tasks are in doing
            fs.rmSync(path.join(root, '.qed', 'sessions', 'coord', 'plans', 'T-002.json'), { force: true });
            fs.rmSync(path.join(root, '.qed', 'sessions', 'coord', 'told', 'T-002.json'), { force: true });
            writeOverlaps(root, { at: new Date().toISOString(), main: 'abc', branch: 'main', tasks: [] });
            return { code: 0, stdout: JSON.stringify({ ok: true, fresh: [], skipped: [], tasks: [], pruned: 2 }), stderr: '' };
          },
        },
        log: () => {},
        projects: () => [root],
        tasks: () => [doneCard],
        toast: () => {},
        projectRef: (_r, ref) => ref,
        changed: (r) => changed.push(r),
      };
      const w = new OverlapWatch(h, 60_000);
      await w.tick();
      expect(calls).toEqual([['overlaps', '--json', '--repo', root]]);
      expect(changed).toEqual([root]);
      expect(listPlans(root)).toEqual([]);
      expect(toldTasks(root)).toEqual([]);
      expect(readOverlaps(root)?.tasks).toEqual([]);

      // Next pass: no tasks in work and no leftover coord files -> does not run `qed overlaps`
      await w.tick();
      expect(calls).toHaveLength(1);

      // Active fixing mark on a done:failed task does not trigger repeated passes
      const failedCard = { ...doneCard, merge: 'failed' } as Task;
      h.tasks = () => [failedCard];
      writeFixMark(root, {
        key: '0123456789abcdef',
        what: 'src/a.test.ts',
        task: 'T-002',
        at: new Date().toISOString(),
        until: new Date(Date.now() + 60_000).toISOString(),
      });
      await w.tick();
      expect(calls).toHaveLength(1);

      // Expired fixing mark triggers pruning pass
      writeFixMark(root, {
        key: '0123456789abcdef',
        what: 'src/a.test.ts',
        task: 'T-002',
        at: new Date(Date.now() - 120_000).toISOString(),
        until: new Date(Date.now() - 60_000).toISOString(),
      });
      await w.tick();
      expect(calls).toHaveLength(2);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
