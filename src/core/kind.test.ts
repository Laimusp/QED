import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { ValidationFailure } from '../cli.js';
import { commit, worktreeAdd } from '../shared/git.js';
import { claimsDone } from '../shared/schema.js';
import { readTask, setTaskStatus, taskPath, writeTask } from '../shared/store.js';
import { kindLine, kindProblem, parseKind, setKind } from './kind.js';
import { addTask, isolateHome, makeRepo, read, runCli } from './testkit.js';

let restore: () => void;
beforeAll(() => {
  restore = isolateHome();
});
afterAll(() => restore());

const failure = (fn: () => unknown): string[] => {
  try {
    fn();
  } catch (e) {
    if (e instanceof ValidationFailure) return e.lines;
    throw e;
  }
  throw new Error('ожидался ValidationFailure');
};

const OLD = '2026-10-01T10:00:00+03:00';

describe('parseKind / kindProblem / kindLine', () => {
  it('the machine value in any case and the Russian label; anything else is unknown', () => {
    expect(parseKind('analysis')).toBe('analysis');
    expect(parseKind(' ANALYSIS ')).toBe('analysis');
    expect(parseKind('Task')).toBe('task');
    expect(parseKind('анализ')).toBe('analysis');
    expect(parseKind('Анализ')).toBe('analysis');
    expect(parseKind('РЕАЛИЗАЦИЯ')).toBe('task');
    for (const bad of ['', '  ', 'research', 'исследование', 'analysis task', 'kind']) expect(parseKind(bad)).toBeNull();
  });

  it('texts: the refusal names both kinds with their labels; the line is the task with its title and the kind label', () => {
    expect(kindProblem(' исследование ')).toBe('вид «исследование» — бывает analysis (анализ) или task (реализация)');
    expect(kindLine({ id: 'T-030', title: 'Как делить задачи', kind: 'analysis' })).toBe('T-030 «Как делить задачи»: вид — анализ');
    expect(kindLine({ id: 'T-030', title: 'Как делить задачи' })).toBe('T-030 «Как делить задачи»: вид — реализация');
    expect(claimsDone(kindLine({ id: 'T-030', title: 'x', kind: 'analysis' }))).toBe(false);
  });
});

describe('setKind', () => {
  it('writes the kind with the hand flag: an analysis has the field, an implementation has none', () => {
    const root = makeRepo({ git: false });
    addTask(root, 'Как делить задачи');
    const a = setKind(root, 'T-001', 'analysis');
    expect(a.changed).toBe(true);
    expect(a.task).toMatchObject({ kind: 'analysis', kind_manual: true });
    expect(read(taskPath(root, 'T-001'))).toMatch(/\nupdated: .+\nkind: analysis\nkind_manual: true\nparent: null\n/);
    const t = setKind(root, 'T-001', 'реализация');
    expect(t.changed).toBe(true);
    expect('kind' in t.task).toBe(false);
    expect(t.task.kind_manual).toBe(true);
    const text = read(taskPath(root, 'T-001'));
    expect(text).not.toMatch(/\nkind: /);
    expect(text).toMatch(/\nkind_manual: true\n/);
    expect(readTask(root, 'T-001')).toMatchObject({ kind_manual: true });
    expect(readTask(root, 'T-001').kind).toBeUndefined();
  });

  it('the same kind already chosen by hand: nothing is written; the same kind the search set: the flag is written', () => {
    const root = makeRepo({ git: false });
    const t = addTask(root, 'Как делить задачи');
    writeTask(root, { ...t, kind: 'analysis', kind_manual: true, updated: OLD }, { touch: false });
    const same = setKind(root, 'T-001', 'analysis');
    expect(same.changed).toBe(false);
    expect(same.task.updated).toBe(OLD);
    expect(readTask(root, 'T-001').updated).toBe(OLD);
    // an implementation chosen by hand (no field) and asked again
    writeTask(root, { ...t, kind_manual: true, updated: OLD }, { touch: false });
    expect(setKind(root, 'T-001', 'task').changed).toBe(false);
    expect(readTask(root, 'T-001').updated).toBe(OLD);
    // the link search set the kind (no flag): a person confirms it — the flag goes in, a later search keeps the kind
    writeTask(root, { ...t, kind: 'analysis', updated: OLD }, { touch: false });
    const confirmed = setKind(root, 'T-001', 'analysis');
    expect(confirmed.changed).toBe(true);
    expect(readTask(root, 'T-001')).toMatchObject({ kind: 'analysis', kind_manual: true });
    expect(readTask(root, 'T-001').updated).not.toBe(OLD);
  });

  it('refuses an unknown kind and a closed or cancelled task; a missing task is an environment error', () => {
    const root = makeRepo({ git: false });
    addTask(root, 'Как делить задачи');
    expect(failure(() => setKind(root, 'T-001', 'исследование'))).toEqual(['вид «исследование» — бывает analysis (анализ) или task (реализация)']);
    setTaskStatus(root, 'T-001', 'doing');
    expect(setKind(root, 'T-001', 'analysis').task.status).toBe('doing');
    setTaskStatus(root, 'T-001', 'done');
    expect(failure(() => setKind(root, 'T-001', 'task'))).toEqual(['T-001 «Как делить задачи» готова — вид можно менять, только пока задача в очереди или в работе']);
    expect(readTask(root, 'T-001').kind).toBe('analysis');
    addTask(root, 'Отменённая');
    setTaskStatus(root, 'T-002', 'dropped');
    expect(failure(() => setKind(root, 'T-002', 'analysis'))).toEqual(['T-002 «Отменённая» отменена — вид можно менять, только пока задача в очереди или в работе']);
    expect(() => setKind(root, 'T-009', 'analysis')).toThrow(/не найдена/);
    expect(() => setKind(root, 'T-009', 'analysis')).not.toThrow(ValidationFailure);
  });
});

describe('CLI: qed kind, qed new --kind', () => {
  it('qed kind: one line for a person, the card under --json, a refusal as JSON on stdout too', async () => {
    const root = makeRepo({ git: false });
    addTask(root, 'Как делить задачи');
    const R = ['--repo', root];
    let r = await runCli(['kind', 'T-001', 'анализ', ...R]);
    expect(r.error).toBeNull();
    expect(r.stdout).toBe('T-001 «Как делить задачи»: вид — анализ\n');
    r = await runCli(['kind', 'T-001', 'task', '--json', ...R]);
    expect(r.error).toBeNull();
    const card = JSON.parse(r.stdout);
    expect(card).toMatchObject({ id: 'T-001', kind_manual: true });
    expect('kind' in card).toBe(false);
    r = await runCli(['kind', 'T-001', 'research', '--json', ...R]);
    expect(r.error).toBeInstanceOf(ValidationFailure);
    expect(JSON.parse(r.stdout)).toEqual({ ok: false, violations: ['вид «research» — бывает analysis (анализ) или task (реализация)'] });
    r = await runCli(['kind', 'Т-1', 'analysis', ...R]);
    expect(r.error).toBeInstanceOf(Error);
    expect(r.error).not.toBeInstanceOf(ValidationFailure);
  });

  it('qed kind from the main checkout changes the card of the task worktree (the live one)', async () => {
    const main = makeRepo();
    addTask(main, 'Как делить задачи');
    commit(main, 'card');
    const wt = path.join(main, '.qed', 'wt', 'T-001');
    worktreeAdd(main, wt, 'qed/T-001');
    const r = await runCli(['kind', 'T-001', 'analysis', '--repo', main]);
    expect(r.error).toBeNull();
    expect(readTask(wt, 'T-001')).toMatchObject({ kind: 'analysis', kind_manual: true });
    expect(readTask(main, 'T-001').kind).toBeUndefined();
  });

  it('qed new --kind: the kind with the hand flag, the line «вид: анализ»; an unknown kind is refused before the card', async () => {
    const root = makeRepo({ git: false });
    const R = ['--repo', root];
    let r = await runCli(['new', 'Сравнить способы хранения', '--kind', 'Analysis', '--no-ai', ...R]);
    expect(r.error).toBeNull();
    expect(r.stdout).toBe('создана T-001 «Сравнить способы хранения»\nвид: анализ\nпоиск связей: не запускался (флаг --no-ai)\n');
    expect(readTask(root, 'T-001')).toMatchObject({ kind: 'analysis', kind_manual: true });
    r = await runCli(['new', 'Сделать кэш', '--kind', 'реализация', '--no-ai', '--json', ...R]);
    const card = JSON.parse(r.stdout);
    expect(card).toMatchObject({ id: 'T-002', kind_manual: true });
    expect('kind' in card).toBe(false);
    r = await runCli(['new', 'Без вида', '--no-ai', '--json', ...R]);
    expect(JSON.parse(r.stdout)).not.toHaveProperty('kind_manual');
    r = await runCli(['new', 'Третья', '--kind', 'исследование', '--parent', 'T-077', '--no-ai', ...R]);
    expect((r.error as ValidationFailure).lines).toEqual([
      'входит в: задача T-077 не найдена (флаг --parent)',
      'вид «исследование» — бывает analysis (анализ) или task (реализация) (флаг --kind)',
    ]);
    expect(fs.existsSync(taskPath(root, 'T-004'))).toBe(false);
  });
});
