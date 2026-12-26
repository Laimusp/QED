import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { commit, git, gitOk, headHash, isDirty, worktreeAdd, worktreeList } from '../shared/git.js';
import { analysisFileOf } from '../shared/schema.js';
import { newTask, readRecord, readTask, recordPath, removeLeftoverWorktreeDirs, taskPath } from '../shared/store.js';
import { done } from './done.js';
import { draft } from './draft.js';
import { start } from './fsm.js';
import { addTask, bodyFor, isolateHome, makeRepo, putRecord, read, writeFile } from './testkit.js';
import { validateTargets } from './validate.js';
import { addWorktree, lines, scenario, SLOW, worktreeScenario } from './done-testkit.js';

let restore: () => void;
beforeAll(() => {
  restore = isolateHome();
});
afterAll(() => restore());

describe('closing and keeping a task worktree: no-commit and Windows holder', SLOW, () => {
  it('--no-commit in a worktree: the merge is skipped, a repeated done points at the uncommitted work', () => {
    const { wt } = worktreeScenario();
    writeFile(wt, 'src/a.ts', 'a\n');
    putRecord(wt, { id: 'D-2026-10-21-T001', task: 'T-001' });
    const r = done(wt, 'T-001', { commit: false });
    expect(r.commit).toBeNull();
    expect(r.lines).toContain('коммит: пропущен (флаг --no-commit)');
    expect(r.lines).toContain('слияние: пропущено (флаг --no-commit) — ветка qed/T-001 не влита');
    expect(lines(() => done(wt, 'T-001'))).toEqual([
      'T-001 «Задача в worktree» уже закрыта, но в рабочей копии не закоммичены изменения (.qed/tasks/T-001.md, .qed/decisions/D-2026-10-21-T001.md, src/a.ts) — закоммить их и повтори qed done T-001',
    ]);
  });

  it.runIf(process.platform === 'win32')('Windows: a process (not a session) inside the worktree: git drops the worktree, its empty folder goes later', async () => {
    const { main, wt } = worktreeScenario();
    writeFile(wt, 'src/a.ts', 'a\n');
    putRecord(wt, { id: 'D-2026-10-21-T001', task: 'T-001' });
    const holder = spawn(process.execPath, ['-e', "process.stdout.write('READY\\n'); setTimeout(() => {}, 30000)"], { cwd: wt, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const exited = new Promise<void>((resolve) => holder.once('close', () => resolve()));
    try {
      await new Promise<void>((resolve, reject) => {
        let out = '';
        holder.stdout!.on('data', (chunk: Buffer) => {
          out += chunk.toString('utf8');
          if (out.includes('READY')) resolve();
        });
        holder.once('error', reject);
        holder.once('exit', (code) => {
          if (!out.includes('READY')) reject(new Error(`holder exited early (${code})`));
        });
      });
      const r = done(wt, 'T-001');
      expect(r.merge).toMatchObject({ mode: 'ff', worktreeRemoved: true, branchDeleted: true });
      expect(r.lines).toContain('слияние: ветка qed/T-001 влита в main, рабочая копия и ветка удалены');
      expect(r.warnings).toEqual([]);
      expect(worktreeList(main)).toHaveLength(1);
      expect(fs.readdirSync(wt)).toEqual([]); // the holder keeps the empty folder
      expect(readTask(main, 'T-001').status).toBe('done');
    } finally {
      if (holder.exitCode === null && holder.signalCode === null) holder.kill();
      await exited;
    }
    expect(removeLeftoverWorktreeDirs(main)).toEqual(['T-001']);
    expect(fs.existsSync(wt)).toBe(false);
  });
});

describe('«Пересматривает» → «Пересмотрено» in the older record (T-059)', SLOW, () => {
  const revises = (id: string, text: string) => `${bodyFor(0)}\n## Пересматривает\n- ${id}: ${text}\n`;

  it('main checkout: qed done writes «Пересмотрено» into the older record within the task\'s commit; the index marks it', () => {
    const root = scenario();
    addTask(root, 'Старая'); // T-002
    putRecord(root, { id: 'D-2026-10-10-T002', task: 'T-002', title: 'Ключ по URL' });
    commit(root, 'the old record');
    putRecord(root, { id: 'D-2026-10-21-T001', task: 'T-001', title: 'Ключ с заголовком', body: revises('D-2026-10-10-T002', 'ключ теперь с заголовком') });
    const r = done(root, 'T-001');
    expect(r.warnings).toEqual([]);
    expect(r.lines).toContain('в запись D-2026-10-10-T002 «Ключ по URL» дописано «Пересмотрено»');
    expect(read(recordPath(root, 'D-2026-10-10-T002'))).toMatch(/\n## Пересмотрено\n- 21\.10\.2026 D-2026-10-21-T001 «Ключ с заголовком»: ключ теперь с заголовком\n$/);
    expect(isDirty(root)).toBe(false);
    expect(git(['show', '--name-only', '--format=', 'HEAD'], root).stdout).toContain('.qed/decisions/D-2026-10-10-T002.md');
    expect(read(r.index!)).toMatch(/ · D-2026-10-10-T002 «Ключ по URL» — .* · пункт пересмотрен в D-2026-10-21-T001\n/);
  });

  it('two worktrees revise one record: the merge takes the branch\'s copy, the rebuild after it writes both lines back', () => {
    const main = makeRepo();
    addTask(main, 'Первая'); // T-001
    addTask(main, 'Вторая'); // T-002
    addTask(main, 'Старая'); // T-003
    putRecord(main, { id: 'D-2026-10-10-T003', task: 'T-003', title: 'Ключ по URL' });
    commit(main, 'cards and the old record');
    const wt1 = addWorktree(main, 'T-001');
    const wt2 = addWorktree(main, 'T-002');
    writeFile(wt1, 'src/one.ts', '1\n');
    putRecord(wt1, { id: 'D-2026-10-21-T001', task: 'T-001', title: 'Первый пересмотр', body: revises('D-2026-10-10-T003', 'первое') });
    writeFile(wt2, 'src/two.ts', '2\n');
    putRecord(wt2, { id: 'D-2026-10-22-T002', task: 'T-002', title: 'Второй пересмотр', body: revises('D-2026-10-10-T003', 'второе') });
    const r1 = done(wt1, 'T-001');
    expect(r1.merge.mode).toBe('ff');
    const r2 = done(wt2, 'T-002');
    expect(r2.merge.mode).toBe('no-ff');
    expect(r2.warnings).toEqual([]);
    expect(read(recordPath(main, 'D-2026-10-10-T003'))).toMatch(
      /\n## Пересмотрено\n- 21\.10\.2026 D-2026-10-21-T001 «Первый пересмотр»: первое\n- 22\.10\.2026 D-2026-10-22-T002 «Второй пересмотр»: второе\n$/,
    );
    expect(read(path.join(main, '.qed', 'INDEX.md'))).toMatch(/ · D-2026-10-10-T003 «Ключ по URL» — .* · пункт пересмотрен в D-2026-10-21-T001, D-2026-10-22-T002\n/);
    expect(isDirty(main)).toBe(false);
  });
});

describe('an analysis closes with its write-up and a record (SPEC §«Карточка задачи»)', SLOW, () => {
  const ANALYSIS_RECORD = [
    '## Проблема\nНепонятно, как делить задачу на анализ и реализацию.\n',
    '## Альтернативы\n### Пара карточек\nотвергнута: тяжёлая связь, анализ без реализации в неё не ложится.\nопровергло бы: каждый анализ ведёт ровно к одной реализации.\n\n### Этапы в одной карточке\nотвергнута: второй жизненный цикл внутри статусов.\nопровергло бы: анализы короче часа.\n',
    '## Решение\nАнализ — своя карточка, закрывается записью; реализация — только по просьбе.\nРазбор — .qed/analysis/T-001.md\n',
    '## На чём стоит\n- вкус: анализ — своя карточка\n',
    '## Что опровергнет решение\nПосле каждого анализа сразу просят задачу реализации.\n',
    '## Доказательства\ndoc: .qed/analysis/T-001.md — выбор: самостоятельный анализ\ntest: node -e "process.exit(0)" → exit 0\n',
    '## Не проверено\nнет\n',
    '## Опирался на\nнет\n',
  ].join('\n');

  it('worktree: only the write-up changed, no implementation task — closed, merged, the project code untouched', () => {
    const main = makeRepo();
    writeFile(main, 'src/app.ts', 'export const app = 1;\n');
    newTask(main, { title: 'Как делить задачи на анализ и реализацию', kind: 'analysis' });
    commit(main, 'code + the analysis card');
    const wt = addWorktree(main, 'T-001');
    writeFile(wt, '.qed/analysis/T-001.md', '## Суть\n- выбор: самостоятельный анализ\n');
    // qed draft puts the write-up into `files`; Claude fills the record by the skill, qed validate --run passes
    const d = draft(wt, 'T-001', { class: 1 });
    expect(d.record.files).toEqual(['.qed/analysis/T-001.md']);
    putRecord(wt, { id: d.record.id, task: 'T-001', cls: 1, title: 'Анализ — своя карточка, реализация по просьбе', files: d.record.files, body: ANALYSIS_RECORD });
    expect(validateTargets(wt, 'T-001', true)).toEqual([{ id: d.record.id, path: expect.any(String), violations: [], warnings: [] }]);

    const r = done(wt, 'T-001');
    expect(r.task).toMatchObject({ status: 'done', kind: 'analysis', kind_manual: true, files: [], decisions: [d.record.id], merge: 'none' });
    expect(r.class).toEqual({ records: 1, detected: 0, triggers: [] });
    expect(r.records).toEqual([{ id: d.record.id, status: 'accepted', class: 1 }]);
    expect(r.merge).toMatchObject({ mode: 'ff', worktreeRemoved: true, branchDeleted: true });
    expect(r.lines[0]).toBe('задача закрыта: T-001 «Как делить задачи на анализ и реализацию»');
    expect(r.lines).toContain('класс: у записи 1, по изменениям 0');
    // in main: the write-up and the record came with the branch, nothing outside .qed/ changed
    expect(read(path.join(main, '.qed', 'analysis', 'T-001.md'))).toBe('## Суть\n- выбор: самостоятельный анализ\n');
    expect(analysisFileOf(readRecord(main, d.record.id).files)).toBe('.qed/analysis/T-001.md');
    const changed = gitOk(['diff', '--name-only', 'HEAD~1', 'HEAD'], main).split('\n');
    expect(changed).toEqual(expect.arrayContaining(['.qed/analysis/T-001.md', `.qed/decisions/${d.record.id}.md`, '.qed/tasks/T-001.md']));
    expect(changed.every((f) => f.startsWith('.qed/'))).toBe(true);
    expect(read(path.join(main, 'src', 'app.ts'))).toBe('export const app = 1;\n');
    expect(gitOk(['status', '--porcelain'], main)).toBe('');
    expect(readTask(main, 'T-001')).toMatchObject({ status: 'done', kind: 'analysis', merge: 'none' });
    expect(fs.existsSync(wt)).toBe(false);
  });
});

describe('T-207: a task begun on another task\'s branch closes after it', SLOW, () => {
  it('refuses before any write while the base work is not in main; a dependency from main is no hold; after the base — merges', () => {
    const main = makeRepo();
    writeFile(main, 'c.txt', 'base\n');
    addTask(main, 'Основа');
    addTask(main, 'Надстройка');
    addTask(main, 'Рядом', { depends_on: ['T-001'] });
    commit(main, 'cards');
    const baseWt = addWorktree(main, 'T-001');
    writeFile(baseWt, 'src/a.ts', 'a\n');
    commit(baseWt, 'основа: начало');
    // the server's `qed open T-002 --now --base T-001`: the new branch on T-001's, then `qed start --now --base`
    const wt = path.join(main, '.qed', 'wt', 'T-002');
    worktreeAdd(main, wt, 'qed/T-002', 'qed/T-001');
    fs.mkdirSync(path.dirname(taskPath(wt, 'T-002')), { recursive: true });
    fs.copyFileSync(taskPath(main, 'T-002'), taskPath(wt, 'T-002'));
    start(wt, 'T-002', { now: true, base: 'T-001' });
    writeFile(wt, 'src/b.ts', 'b\n');
    putRecord(wt, { id: 'D-2026-10-21-T002', task: 'T-002' });
    const head = headHash(wt);
    expect(done(wt, 'T-002').merge).toMatchObject({ mode: 'waiting', reason: 'base', tasks: ['T-001'] });
    expect(readTask(wt, 'T-002').status).toBe('doing');
    expect(headHash(wt)).toBe(head);

    // depends on T-001 too, but began on the main branch: nothing of T-001 in it
    const near = path.join(main, '.qed', 'wt', 'T-003');
    worktreeAdd(main, near, 'qed/T-003');
    fs.mkdirSync(path.dirname(taskPath(near, 'T-003')), { recursive: true });
    fs.copyFileSync(taskPath(main, 'T-003'), taskPath(near, 'T-003'));
    start(near, 'T-003', { force: true });
    writeFile(near, 'src/c.ts', 'c\n');
    putRecord(near, { id: 'D-2026-10-21-T003', task: 'T-003' });
    expect(done(near, 'T-003').merge).toMatchObject({ worktreeRemoved: true });

    putRecord(baseWt, { id: 'D-2026-10-21-T001', task: 'T-001' });
    expect(done(baseWt, 'T-001').merge).toMatchObject({ worktreeRemoved: true });
    const r = done(wt, 'T-002');
    expect(r.merge).toMatchObject({ worktreeRemoved: true, branchDeleted: true });
    expect(fs.existsSync(path.join(main, 'src', 'b.ts'))).toBe(true);
    expect(readTask(main, 'T-002').status).toBe('done');
  });
});
