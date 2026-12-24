/**
 * T-239: the sessions of one project see each other's plans and overlaps — the plan note (`qed plan`), the board's pass
 * over the branches in work (`qed overlaps`: two branches changing one place, the main branch moved over a task's
 * files), the «чиню» mark (`qed fixing`) and what the sessions hear of them (the start context, the user's prompt, the Stop).
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fixKey, readFixMark, readOverlaps, readPlan, readTold } from '../shared/coord.js';
import { commit, git, gitOk } from '../shared/git.js';
import { newTask, readTask, writeTask } from '../shared/store.js';
import { CoordRefusal, computeOverlaps, fixTask, pendingAlerts, planTask, renderPlan } from './coord.js';
import { runHook } from './hook.js';
import { fixtureRepo, hookPayload, taskWorktree } from './_helpers.test.js';

for (const k of Object.keys(process.env)) if (k.startsWith('QED_')) delete process.env[k];

const APP = Array.from({ length: 12 }, (_, i) => `export const v${i} = ${i};`).join('\n') + '\n';

/** Lines of src/app.ts with line `n` (0-based) replaced. */
const appWith = (n: number, line: string) => APP.split('\n').map((l, i) => (i === n ? line : l)).join('\n');

/**
 * A project with two tasks in work, each in its own worktree: T-002 «Кэш ответов API» and T-003 «Инвалидация кэша по
 * вебхуку», both from the commit with src/app.ts and src/app.test.ts.
 */
function project(): { main: string; wt2: string; wt3: string } {
  const main = fixtureRepo();
  fs.mkdirSync(path.join(main, 'src'), { recursive: true });
  fs.writeFileSync(path.join(main, 'src', 'app.ts'), APP);
  fs.writeFileSync(path.join(main, 'src', 'app.test.ts'), 'test\n');
  writeTask(main, { ...readTask(main, 'T-003'), status: 'doing' });
  commit(main, 'init: код и две задачи в работе');
  return { main, wt2: taskWorktree(main, 'T-002'), wt3: taskWorktree(main, 'T-003') };
}

const commitIn = (dir: string, message: string) => {
  gitOk(['add', '-A'], dir);
  gitOk(['commit', '--quiet', '--no-verify', '-m', message], dir);
};

const hook = (event: string, dir: string, task: string, patch: Record<string, unknown> = {}) =>
  runHook(event, hookPayload(event, { cwd: dir, ...patch }), { QED_TASK: task } as NodeJS.ProcessEnv);
const context = (stdout: string): string => (stdout ? ((JSON.parse(stdout).hookSpecificOutput?.additionalContext as string) ?? '') : '');

describe('T-239: the plan note', () => {
  it('is kept in the main checkout for every worktree, and names the neighbour whose plan touches the same files', () => {
    const { main, wt2, wt3 } = project();
    const a = planTask(wt2, 'T-002', 'Кэш: срок жизни из config.yaml', ['src/app.ts', 'src\\config.ts']);
    expect(a.overlaps).toEqual([]);
    expect(readPlan(main, 'T-002')?.files).toEqual(['src/app.ts', 'src/config.ts']);
    expect(renderPlan(a)).toContain('с планами и правками соседей не пересекается');

    const b = planTask(wt3, 'T-003', 'Вебхук сбрасывает кэш', ['src']);
    expect(b.overlaps.map((o) => o.task)).toEqual(['T-002']);
    const said = renderPlan(b).join('\n');
    expect(said).toMatch(/пересекается с T-002 «Кэш ответов API»: src — её план: Кэш: срок жизни из config\.yaml/);
    expect(said).toContain('git merge qed/T-002');
    expect(said).not.toMatch(/готово|сделано|заверш/i);
  });

  it('refuses a task not in work and an empty or long text', () => {
    const { wt2 } = project();
    expect(() => planTask(wt2, 'T-001', 'что-то', ['a.ts'])).toThrow(CoordRefusal);
    expect(() => planTask(wt2, 'T-002', '   ', ['a.ts'])).toThrow(/пуста/);
    expect(() => planTask(wt2, 'T-002', 'я'.repeat(400), null)).toThrow(/длиннее/);
  });

  it('a new session sees the plans of the live neighbours and the shared files in its start context', async () => {
    const { wt2, wt3 } = project();
    planTask(wt2, 'T-002', 'Кэш: срок жизни из config.yaml', ['src/app.ts']);
    planTask(wt3, 'T-003', 'Вебхук сбрасывает кэш', ['src/app.ts']);
    const ctx = context((await hook('session-start', wt3, 'T-003')).stdout);
    expect(ctx).toContain('# Планы соседей');
    expect(ctx).toMatch(/- T-002 «Кэш ответов API» · план \d\d:\d\d: Кэш: срок жизни из config\.yaml/);
    expect(ctx).toContain('с тобой: общие файлы src/app.ts');
    expect(ctx).toContain('qed plan');
    // its own plan is no neighbour
    expect(ctx).not.toMatch(/T-003 «[^»]*» · план/);
  });
});

describe('T-239: the pass over the branches in work', () => {
  it('two branches changing one place get a warning before «Готово» — the uncommitted change counts; each hears it once', { timeout: 120_000 }, async () => {
    const { main, wt2, wt3 } = project();
    fs.writeFileSync(path.join(wt2, 'src', 'app.ts'), appWith(5, 'export const v5 = 50;'));
    commitIn(wt2, 'cache: v5');
    // T-003 has not committed yet: its worktree as it is now
    fs.writeFileSync(path.join(wt3, 'src', 'app.ts'), appWith(5, 'export const v5 = 500;'));
    const before = git(['status', '--porcelain'], wt3).stdout;

    const r = computeOverlaps(main);
    expect(git(['status', '--porcelain'], wt3).stdout).toBe(before); // the folder is not touched
    const t2 = r.state.tasks.find((t) => t.task === 'T-002')!;
    const t3 = r.state.tasks.find((t) => t.task === 'T-003')!;
    expect(t2.files).toEqual(['src/app.ts']);
    expect(t3.alerts).toEqual([expect.objectContaining({ kind: 'conflict', with: 'T-002', files: ['src/app.ts'] })]);
    expect(t2.alerts).toEqual([expect.objectContaining({ kind: 'conflict', with: 'T-003', files: ['src/app.ts'] })]);
    expect(r.fresh).toHaveLength(2);
    expect(readOverlaps(main)?.tasks).toHaveLength(2);

    // the session of T-002 hears it with the next prompt, once
    const first = context((await hook('user-prompt-submit', wt2, 'T-002', { prompt: 'дальше' })).stdout);
    expect(first).toMatch(/QED: ты и T-003 «Инвалидация кэша по вебхуку» правите одно место в src\/app\.ts — ветки столкнутся при слиянии/);
    expect(first).toContain('git merge qed/T-003');
    expect(context((await hook('user-prompt-submit', wt2, 'T-002', { prompt: 'ещё' })).stdout)).not.toContain('правите одно место');

    // the session of T-003 works on without a prompt: its Stop is held once with the same line
    const stop = await hook('stop', wt3, 'T-003');
    expect(JSON.parse(stop.stdout)).toEqual({ decision: 'block', reason: expect.stringContaining('ты и T-002 «Кэш ответов API» правите одно место в src/app.ts') });
    expect((await hook('stop', wt3, 'T-003')).stdout).toBe('');
    expect(readTold(main, 'T-003').size).toBe(1);

    // another pass: the same overlap is no news
    expect(computeOverlaps(main).fresh).toEqual([]);
  });

  it('three clean pairs with two best bases; the same working-copy edit still conflicts', { timeout: 90_000 }, () => {
    const { main, wt2, wt3 } = project();
    const edit = (wt: string, n: number, value: number) => {
      const file = path.join(wt, 'src', 'app.ts');
      const lines = fs.readFileSync(file, 'utf8').split('\n');
      lines[n] = `export const v${n} = ${value};`;
      fs.writeFileSync(file, lines.join('\n'));
    };
    edit(wt2, 2, 20);
    commitIn(wt2, 'первая основа');
    const a = gitOk(['rev-parse', 'HEAD'], wt2);
    edit(wt3, 9, 90);
    commitIn(wt3, 'вторая основа');
    const b = gitOk(['rev-parse', 'HEAD'], wt3);
    gitOk(['merge', '-m', 'одна встреча', b], wt2);
    gitOk(['merge', '-m', 'другая встреча', a], wt3);
    const more = [readTask(main, 'T-001'), newTask(main, { title: 'Возврат', text: 'Возврат' })].map((card) => {
      writeTask(main, { ...card, status: 'doing' });
      const wt = taskWorktree(main, card.id);
      gitOk(['merge', '--ff-only', 'qed/T-002'], wt);
      writeTask(wt, { ...card, status: 'doing' });
      return wt;
    });
    for (const wt of [wt2, ...more]) { edit(wt, 2, 200); commitIn(wt, 'левая правка'); }
    edit(wt3, 9, 900);
    commitIn(wt3, 'правая правка');
    const right = gitOk(['rev-parse', 'HEAD'], wt3);
    for (const wt of [wt2, ...more]) {
      const left = gitOk(['rev-parse', 'HEAD'], wt);
      expect(new Set(gitOk(['merge-base', '--all', left, right], main).split(/\s+/))).toEqual(new Set([a, b]));
      for (const base of [a, b]) expect(git(['merge-tree', '--write-tree', '--merge-base=' + base, left, right], main).code).toBe(1);
    }
    expect(computeOverlaps(main).state.tasks.flatMap((t) => t.alerts.filter((a) => a.kind === 'conflict'))).toEqual([]);
    edit(wt2, 0, 100);
    edit(wt3, 0, 101);
    gitOk(['add', 'src/app.ts'], wt2);
    const before = gitOk(['write-tree'], wt2);
    const pass = computeOverlaps(main);
    const conflicts = pass.state.tasks.flatMap((t) => t.alerts.filter((a) => a.kind === 'conflict'));
    expect(conflicts).toHaveLength(2);
    expect(conflicts.map((a) => a.files)).toEqual([['src/app.ts'], ['src/app.ts']]);
    expect(gitOk(['write-tree'], wt2)).toBe(before);
  });

  it('a task closed since the last pass hears none of its alerts', () => {
    const { main, wt2, wt3 } = project();
    fs.writeFileSync(path.join(wt2, 'src', 'app.ts'), appWith(5, 'export const v5 = 50;'));
    fs.writeFileSync(path.join(wt3, 'src', 'app.ts'), appWith(5, 'export const v5 = 500;'));
    computeOverlaps(main);
    expect(pendingAlerts(wt2, 'T-002')).toHaveLength(1);
    writeTask(wt2, { ...readTask(wt2, 'T-002'), status: 'done' });
    expect(pendingAlerts(wt2, 'T-002')).toEqual([]);
  });

  it('the same file changed in different places is no conflict', () => {
    const { main, wt2, wt3 } = project();
    fs.writeFileSync(path.join(wt2, 'src', 'app.ts'), appWith(1, 'export const v1 = 10;'));
    fs.writeFileSync(path.join(wt3, 'src', 'app.ts'), appWith(10, 'export const v10 = 100;'));
    const r = computeOverlaps(main);
    expect(r.state.tasks.flatMap((t) => t.alerts)).toEqual([]);
  });

  it('a merge into the main branch over a task’s files tells it «влей основную ветку» with the task merged', { timeout: 120_000 }, async () => {
    const { main, wt2 } = project();
    fs.writeFileSync(path.join(wt2, 'src', 'app.ts'), appWith(2, 'export const v2 = 20;'));
    fs.writeFileSync(path.join(main, 'src', 'app.ts'), appWith(8, 'export const v8 = 80;'));
    commit(main, 'Слияние ветки qed/T-001: «Хранилище задач и решений в репо»');
    const r = computeOverlaps(main);
    const a = r.state.tasks.find((t) => t.task === 'T-002')!.alerts;
    expect(a).toEqual([expect.objectContaining({ kind: 'behind', files: ['src/app.ts'], by: ['T-001'] })]);
    const said = context((await hook('user-prompt-submit', wt2, 'T-002', { prompt: 'дальше' })).stdout);
    expect(said).toMatch(/основная ветка ушла вперёд и задела твои файлы: src\/app\.ts \(влиты T-001 «Хранилище задач и решений в репо»\) → влей её сейчас/);
    expect(said).toContain('git merge main');
    // merged it: nothing more to tell
    gitOk(['add', '-A'], wt2);
    gitOk(['commit', '--quiet', '--no-verify', '-m', 'cache: v2'], wt2);
    gitOk(['merge', '--quiet', '--no-edit', 'main'], wt2);
    expect(computeOverlaps(main).state.tasks.find((t) => t.task === 'T-002')!.alerts).toEqual([]);
  });

  it('notes of a task no longer in work go away with the next pass', () => {
    const { main, wt2 } = project();
    planTask(wt2, 'T-002', 'Кэш', ['src/app.ts']);
    writeTask(wt2, { ...readTask(wt2, 'T-002'), status: 'done' });
    const r = computeOverlaps(main);
    expect(r.pruned).toBeGreaterThan(0);
    expect(readPlan(main, 'T-002')).toBeNull();
  });
});

describe('T-239: one fix of a shared failure', () => {
  it('the first session takes «чиню», the second is refused and gets the fix when it is committed', () => {
    const { main, wt2, wt3 } = project();
    const took = fixTask(wt2, 'T-002', 'src/app.test.ts');
    expect(took.did).toBe('took');
    // the same test named another way is the same mark
    expect(() => fixTask(wt3, 'T-003', '.\\src\\app.test.ts')).toThrow(/src\/app\.test\.ts уже чинит T-002 «Кэш ответов API» .* → не чини сам/);
    expect(readFixMark(main, fixKey('src/app.test.ts'))?.waiters).toEqual(['T-003']);
    expect(pendingAlerts(wt3, 'T-003')).toEqual([]);

    fs.writeFileSync(path.join(wt2, 'src', 'app.test.ts'), 'test fixed\n');
    commitIn(wt2, 'test: плавающий тест «app» — причина');
    const fixed = fixTask(wt2, 'T-002', 'src/app.test.ts', { fixed: true });
    const sha = gitOk(['rev-parse', 'HEAD'], wt2);
    expect(fixed.mark?.fixed?.commit).toBe(sha);

    // the waiting task hears of the fix once, and a new try is pointed at the commit
    const heard = pendingAlerts(wt3, 'T-003');
    expect(heard.map((p) => p.text)).toEqual([expect.stringContaining(`починила T-002 «Кэш ответов API»: коммит ${sha.slice(0, 10)}`)]);
    expect(heard[0].text).toContain(`git cherry-pick ${sha.slice(0, 10)}`);
    expect(() => fixTask(wt3, 'T-003', 'src/app.test.ts')).toThrow(/уже починила T-002.*git cherry-pick/);
    // the fix commit goes into the other branch cleanly
    gitOk(['cherry-pick', sha], wt3);
    expect(fs.readFileSync(path.join(wt3, 'src', 'app.test.ts'), 'utf8')).toBe('test fixed\n');
  });

  it('a test the main branch changed since the task began: merge the main branch instead of fixing it', () => {
    const { main, wt3 } = project();
    fs.writeFileSync(path.join(main, 'src', 'app.test.ts'), 'fixed in main\n');
    commit(main, 'test: плавающий тест «app» (T-001)');
    expect(() => fixTask(wt3, 'T-003', 'src/app.test.ts')).toThrow(/менялся в основной ветке после начала задачи.* → влей основную ветку \(git merge main\)/);
    expect(fixTask(wt3, 'T-003', 'src/app.test.ts', { force: true }).did).toBe('took');
  });

  it('a failed merge can claim its repair after closing; another session gets the fix until it reaches main', () => {
    const { main, wt2, wt3 } = project();
    const test = 'src/app.test.ts';
    writeTask(wt2, { ...readTask(wt2, 'T-002'), status: 'done', merge: 'failed' });
    expect(fixTask(wt2, 'T-002', test).did).toBe('took');
    expect(() => fixTask(wt3, 'T-003', test)).toThrow(/уже чинит T-002/);
    fs.writeFileSync(path.join(wt2, test), 'fixed after closing\n');
    commitIn(wt2, 'test: починка после проверки слияния');
    const repair = fixTask(wt2, 'T-002', test, { fixed: true }).mark!.fixed!.commit;
    expect(() => fixTask(wt3, 'T-003', test)).toThrow(/уже починила T-002/);
    gitOk(['merge', '--quiet', '--no-edit', repair], main);
    expect(() => fixTask(wt3, 'T-003', test)).toThrow(/менялся в основной ветке/);
    writeTask(wt2, { ...readTask(wt2, 'T-002'), merge: 'none' });
    expect(() => fixTask(wt2, 'T-002', 'other.test.ts')).toThrow(/не в работе/);
  });

  it('a mark whose time ran out, or of a task no longer in work, is taken by the next one', () => {
    const { wt2, wt3 } = project();
    fixTask(wt2, 'T-002', 'src/app.test.ts', { minutes: 1, now: new Date(Date.now() - 5 * 60_000) });
    expect(fixTask(wt3, 'T-003', 'src/app.test.ts').mark?.task).toBe('T-003');
    writeTask(wt3, { ...readTask(wt3, 'T-003'), status: 'dropped' });
    expect(fixTask(wt2, 'T-002', 'src/app.test.ts').mark?.task).toBe('T-002');
  });

  it('the start context lists the marks of other tasks', { timeout: 120_000 }, async () => {
    const { wt2, wt3 } = project();
    fixTask(wt2, 'T-002', 'src/app.test.ts');
    const ctx = context((await hook('session-start', wt3, 'T-003')).stdout);
    expect(ctx).toContain('# Чинят сейчас');
    // the mark's end gets «dd.mm» when it falls on another day: a run half an hour before midnight crosses it
    expect(ctx).toMatch(/- src\/app\.test\.ts — чинит T-002 «Кэш ответов API» до (\d\d\.\d\d )?\d\d:\d\d/);
  });
});
