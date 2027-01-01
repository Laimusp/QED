import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { ValidationFailure } from '../cli.js';
import { addTold, planPath, readPlan, readTold, toldPath, writePlan } from '../shared/coord.js';
import { commit, currentTree, git, worktreeAdd } from '../shared/git.js';
import { newTask, readSession, readTask, readTaskStart, sessionPath, setTaskStatus, taskPath, taskStartPath, writeTask } from '../shared/store.js';
import { startBases, startedNow } from '../shared/schema.js';
import { appendNote } from './common.js';
import { accept, dependencyLabel, drop, forcedText, openDependencies, pause, start } from './fsm.js';
import { setKind } from './kind.js';
import { addTask, isolateHome, makeRepo, putRecord, runCli } from './testkit.js';

const SID = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
let restore: () => void;
beforeAll(() => {
  restore = isolateHome();
});
afterAll(() => restore());

const refusal = (fn: () => unknown): string[] => {
  try {
    fn();
  } catch (e) {
    if (e instanceof ValidationFailure) return e.lines;
    throw e;
  }
  throw new Error('expected ValidationFailure');
};

describe('appendNote', () => {
  it('appends into «Заметки» at the end, in the middle, or creates the section', () => {
    expect(appendNote('## Задача\nx\n\n## Заметки\n', 'n1')).toBe('## Задача\nx\n\n## Заметки\nn1\n');
    expect(appendNote('## Заметки\nold\n\n## Другое\ny\n', 'n2')).toBe('## Заметки\nold\nn2\n\n## Другое\ny\n');
    expect(appendNote('## Задача\r\nx\r\n', 'n3')).toBe('## Задача\nx\n\n## Заметки\nn3\n');
    expect(appendNote('', 'n4')).toBe('## Заметки\nn4\n');
  });
});

describe('start / pause / drop / accept', () => {
  it('start: backlog → doing, session recorded once, session file written', () => {
    const root = makeRepo({ git: false });
    addTask(root, 'Первая');
    const r = start(root, 'T-001', { session: SID });
    expect(r.task.status).toBe('doing');
    expect(r.task.sessions).toEqual([SID]);
    expect(r.session).toBe(SID);
    const s = readSession(root, SID);
    expect(s).toMatchObject({ session_id: SID, task: 'T-001', state: 'running', cwd: root });
    // repeated start: idempotent, no duplicate session
    expect(start(root, 'T-001', { session: SID }).task.sessions).toEqual([SID]);
    // session from env
    process.env.CLAUDE_CODE_SESSION_ID = '2a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
    try {
      expect(start(root, 'T-001').task.sessions).toHaveLength(2);
    } finally {
      delete process.env.CLAUDE_CODE_SESSION_ID;
    }
    expect(fs.existsSync(sessionPath(root, '2a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d'))).toBe(true);
    expect(() => start(root, 'T-001', { session: 'nope' })).toThrow('идентификатор сессии «nope» — не UUID');
  });

  it('start: open depends_on blocks with names and statuses, --force writes a stamped note once', () => {
    const root = makeRepo({ git: false });
    addTask(root, 'База');
    addTask(root, 'Зависимая', { depends_on: ['T-001', 'T-009'] });
    expect(openDependencies(root, readTask(root, 'T-002'))).toEqual([
      { id: 'T-001', title: 'База', status: 'backlog' },
      { id: 'T-009', title: null, status: null },
    ]);
    expect(refusal(() => start(root, 'T-002'))).toEqual([
      'T-002 «Зависимая» ждёт незакрытые задачи: T-001 «База» (в очереди), T-009 (не найдена) (начать всё равно — флаг --force)',
    ]);
    const r = start(root, 'T-002', { force: true });
    expect(r.task.status).toBe('doing');
    expect(r.forced.map((d) => dependencyLabel(d))).toEqual(['T-001 «База» (в очереди)', 'T-009 (не найдена)']);
    expect(forcedText(r.forced, true)).toBe('начата, хотя не закрыты: T-001 «База» (в очереди), T-009 (не найдена)');
    const body = readTask(root, 'T-002').body;
    expect(body).toMatch(/## Заметки\n\d\d\.\d\d\.\d{4} \d\d:\d\d — начата, хотя не закрыты: T-001 «База», T-009 \(не найдена\)\n$/);
    // already in work: a repeated start (new session, /qed-task again) neither refuses nor repeats the note
    expect(start(root, 'T-002').task.status).toBe('doing');
    expect(start(root, 'T-002', { force: true }).forced).toEqual([]);
    expect(readTask(root, 'T-002').body).toBe(body);
    // done dependency does not block
    start(root, 'T-001');
    drop(root, 'T-001', 'x');
    addTask(root, 'Третья', { depends_on: ['T-001'] });
    expect(start(root, 'T-003').task.status).toBe('doing');
  });

  it('start --now (T-207): past open dependencies, one note «сразу в работу…» with them; --base — «зависит от» and the fact; refusals', () => {
    const root = makeRepo({ git: false });
    addTask(root, 'База');
    addTask(root, 'Сразу', { depends_on: ['T-001'] });
    const r = start(root, 'T-002', { now: true });
    expect(r.task.status).toBe('doing');
    expect(r.forced.map((d) => d.id)).toEqual(['T-001']);
    const body = readTask(root, 'T-002').body;
    expect(body).toMatch(/## Заметки\n\d\d\.\d\d\.\d{4} \d\d:\d\d — сразу в работу по слову пользователя; начата, хотя не закрыта: T-001 «База»\n$/);
    expect(startedNow(readTask(root, 'T-002'))).toBe(true);
    // backward compatibility: older cards with «: на старте без вопросов» still match `startedNow`
    expect(startedNow({ body: '## Заметки\n07.11.2026 16:10 — сразу в работу по слову пользователя: на старте без вопросов\n' })).toBe(true);
    expect(startBases(readTask(root, 'T-002'))).toEqual([]);
    // already in work: a repeated start writes nothing more
    start(root, 'T-002', { now: true });
    expect(readTask(root, 'T-002').body).toBe(body);

    // the worktree began on T-001's branch: T-001 goes into «зависит от», the fact into «Заметки»
    addTask(root, 'Надстройка');
    const b = start(root, 'T-003', { now: true, base: 'T-001' });
    expect(b.task.depends_on).toEqual(['T-001']);
    expect(b.task.body).toMatch(/— сразу в работу по слову пользователя; начата с правок T-001 «База»\n$/);
    expect(startBases(readTask(root, 'T-003'))).toEqual(['T-001']);
    // --base alone: the fact without «сразу в работу»
    addTask(root, 'Отдельно');
    const c = start(root, 'T-004', { base: 'T-001' });
    expect(c.task.body).toMatch(/\d\d:\d\d — начата с правок T-001 «База»\n$/);
    expect(startedNow(c.task)).toBe(false);

    addTask(root, 'Ещё');
    expect(refusal(() => start(root, 'T-005', { base: 'T-005' }))).toEqual(['T-005 «Ещё» не может начаться со своих же правок → убери флаг --base']);
    expect(refusal(() => start(root, 'T-005', { base: 'T-099' }))).toEqual(['задачи T-099 нет → проверь номер в флаге --base']);
    expect(refusal(() => start(root, 'T-005', { base: 'х' }))).toEqual(['--base «х» — не номер задачи → укажи номер вида T-001']);
    addTask(root, 'Выбрать подход');
    setKind(root, 'T-006', 'analysis');
    expect(refusal(() => start(root, 'T-005', { base: 'T-006' }))).toEqual([
      'T-006 «Выбрать подход» — анализ: его выводы придут записью при закрытии → убери флаг --base',
    ]);
    drop(root, 'T-002', 'не нужна');
    expect(refusal(() => start(root, 'T-005', { base: 'T-002' }))).toEqual(['T-002 «Сразу» отменена → убери флаг --base']);
    expect(readTask(root, 'T-005').status).toBe('backlog');
    // the base it depends on is open by design: no refusal, named once
    const d = addTask(root, 'На основе', { depends_on: ['T-001'] });
    expect(start(root, d.id, { base: 'T-001' }).task.body).toMatch(/\d\d:\d\d — начата с правок T-001 «База»\n$/);
  });

  it('start: an analysis it depends on never holds it — no refusal, no --force, no note; an implementation still does', async () => {
    const root = makeRepo({ git: false });
    const R = ['--repo', root];
    addTask(root, 'База');
    addTask(root, 'Выбрать формат кэша');
    // the review scenario: a dependency made an analysis by hand after the link
    await runCli(['new', 'Кэш по выбранному формату', '--depends', 'T-002', '--no-ai', ...R]);
    let r = await runCli(['kind', 'T-002', 'analysis', ...R]);
    expect(r.error).toBeNull();
    r = await runCli(['start', 'T-003', ...R]);
    expect(r.error).toBeNull();
    expect(r.stdout).toBe('T-003 «Кэш по выбранному формату» → в работе\n');
    expect(readTask(root, 'T-003').body).not.toMatch(/начата, хотя/);
    // an analysis next to an implementation: only the implementation is waited for and named
    newTask(root, { title: 'Сравнить хранилища', kind: 'analysis' });
    addTask(root, 'Логи промахов', { depends_on: ['T-004', 'T-001'] });
    expect(openDependencies(root, readTask(root, 'T-005'))).toEqual([{ id: 'T-001', title: 'База', status: 'backlog' }]);
    expect(refusal(() => start(root, 'T-005'))).toEqual([
      'T-005 «Логи промахов» ждёт незакрытую задачу: T-001 «База» (в очереди) (начать всё равно — флаг --force)',
    ]);
    const forced = start(root, 'T-005', { force: true });
    expect(forced.forced.map((d) => d.id)).toEqual(['T-001']);
    expect(readTask(root, 'T-005').body).toMatch(/— начата, хотя не закрыта: T-001 «База»\n$/);
    // made an implementation again by hand: it holds the start as before
    setKind(root, 'T-002', 'task');
    addTask(root, 'Ещё одна по формату', { depends_on: ['T-002'] });
    expect(refusal(() => start(root, 'T-006'))).toEqual([
      'T-006 «Ещё одна по формату» ждёт незакрытую задачу: T-002 «Выбрать формат кэша» (в очереди) (начать всё равно — флаг --force)',
    ]);
  });

  it('start: dependencies are read where their cards are live — from a worktree, the main checkout, not the snapshots of HEAD', () => {
    const main = makeRepo();
    addTask(main, 'База');
    addTask(main, 'Выбрать формат кэша');
    addTask(main, 'Зависимая', { depends_on: ['T-001', 'T-002'] });
    commit(main, 'cards');
    const wt = path.join(main, '.qed', 'wt', 'T-003');
    worktreeAdd(main, wt, 'qed/T-003');
    // after the worktree was made: T-001 closed in main, T-002 made an analysis there; the worktree holds HEAD's copies
    setTaskStatus(main, 'T-001', 'doing');
    setTaskStatus(main, 'T-001', 'done');
    setKind(main, 'T-002', 'analysis');
    expect(readTask(wt, 'T-001').status).toBe('backlog');
    expect(readTask(wt, 'T-002').kind).toBeUndefined();
    expect(openDependencies(wt, readTask(wt, 'T-003'))).toEqual([]);
    const r = start(wt, 'T-003');
    expect(r.task.status).toBe('doing');
    expect(r.forced).toEqual([]);
    // a card made after the worktree is only in the main checkout: named with its title and status, not «не найдена»
    addTask(main, 'Новая');
    expect(openDependencies(wt, { ...readTask(wt, 'T-003'), depends_on: ['T-004'] })).toEqual([{ id: 'T-004', title: 'Новая', status: 'backlog' }]);
  });

  it('start / pause / drop from another task’s worktree change the live card — the main checkout or its own worktree, not the snapshot', () => {
    const main = makeRepo();
    addTask(main, 'Анализ');
    addTask(main, 'Без своей копии');
    addTask(main, 'Со своей копией');
    commit(main, 'cards');
    const wt1 = path.join(main, '.qed', 'wt', 'T-001');
    const wt3 = path.join(main, '.qed', 'wt', 'T-003');
    worktreeAdd(main, wt1, 'qed/T-001');
    worktreeAdd(main, wt3, 'qed/T-003');
    const snapshot = (id: string) => fs.readFileSync(taskPath(wt1, id), 'utf8');
    const before = { 'T-002': snapshot('T-002'), 'T-003': snapshot('T-003') };

    const r = start(wt1, 'T-002', { session: SID });
    expect(r.task.path).toBe(taskPath(main, 'T-002'));
    expect(readTask(main, 'T-002')).toMatchObject({ status: 'doing', sessions: [SID] });
    // the session file stays where the calling session works
    expect(readSession(wt1, SID)).toMatchObject({ task: 'T-002', cwd: wt1 });
    expect(pause(wt1, 'T-002').path).toBe(taskPath(main, 'T-002'));
    expect(readTask(main, 'T-002').status).toBe('backlog');
    expect(drop(wt1, 'T-002', 'вошла в T-001').path).toBe(taskPath(main, 'T-002'));
    expect(readTask(main, 'T-002').body).toMatch(/— отменена: вошла в T-001\n$/);
    // a task with its own worktree: the card there is the live one; the main copy is not the board's
    expect(drop(wt1, 'T-003', 'вошла в T-001').path).toBe(taskPath(wt3, 'T-003'));
    expect(readTask(wt3, 'T-003').status).toBe('dropped');
    expect(readTask(main, 'T-003').status).toBe('backlog');
    // the caller's snapshots stay as HEAD: its `qed done` has no stale card to carry into the merge
    expect({ 'T-002': snapshot('T-002'), 'T-003': snapshot('T-003') }).toEqual(before);
    expect(git(['status', '--porcelain', '--', '.qed/tasks'], wt1).stdout.trim()).toBe('');
  });

  it('start: a dependency closed in its worktree with the branch not merged still holds it — «ветка не влита», also in the --force note', () => {
    const main = makeRepo();
    addTask(main, 'База');
    addTask(main, 'Зависимая', { depends_on: ['T-001'] });
    addTask(main, 'Вторая зависимая', { depends_on: ['T-001'] });
    commit(main, 'cards');
    const wt = path.join(main, '.qed', 'wt', 'T-001');
    worktreeAdd(main, wt, 'qed/T-001');
    // what a closing with a conflict leaves: the worktree card is done, its branch waits
    writeTask(wt, { ...readTask(wt, 'T-001'), status: 'done', merge: 'pending' });
    expect(openDependencies(main, readTask(main, 'T-002'))).toEqual([{ id: 'T-001', title: 'База', status: 'done', pending: true }]);
    expect(refusal(() => start(main, 'T-002'))).toEqual([
      'T-002 «Зависимая» ждёт незакрытую задачу: T-001 «База» (ветка не влита) (начать всё равно — флаг --force)',
    ]);
    start(main, 'T-003', { force: true });
    expect(readTask(main, 'T-003').body).toMatch(/— начата, хотя не закрыта: T-001 «База» \(ветка не влита\)\n$/);
    // the branch merged (the card of the kept worktree says so): the start goes through
    writeTask(wt, { ...readTask(wt, 'T-001'), merge: 'none' });
    expect(openDependencies(main, readTask(main, 'T-002'))).toEqual([]);
    expect(start(main, 'T-002').forced).toEqual([]);
    // an analysis with its branch not merged holds nothing either
    addTask(main, 'Анализ');
    addTask(main, 'По анализу', { depends_on: ['T-004'] });
    writeTask(main, { ...readTask(main, 'T-004'), kind: 'analysis', status: 'done', merge: 'pending' });
    expect(openDependencies(main, readTask(main, 'T-005'))).toEqual([]);
  });

  it('start: one open dependency is named in the singular', () => {
    const root = makeRepo({ git: false });
    addTask(root, 'Кэш ответов API');
    addTask(root, 'Логи промахов', { depends_on: ['T-001'] });
    expect(refusal(() => start(root, 'T-002'))).toEqual([
      'T-002 «Логи промахов» ждёт незакрытую задачу: T-001 «Кэш ответов API» (в очереди) (начать всё равно — флаг --force)',
    ]);
    start(root, 'T-002', { force: true });
    expect(readTask(root, 'T-002').body).toMatch(/\d\d:\d\d — начата, хотя не закрыта: T-001 «Кэш ответов API»\n$/);
  });

  it('pause and drop transitions, drop reason in notes, illegal transitions refused', () => {
    const root = makeRepo({ git: false });
    addTask(root, 'A');
    expect(pause(root, 'T-001').status).toBe('backlog'); // already backlog: no-op
    start(root, 'T-001');
    expect(pause(root, 'T-001').status).toBe('backlog');
    const d = drop(root, 'T-001', 'не нужно');
    expect(d.status).toBe('dropped');
    expect(d.body).toMatch(/## Заметки\n\d\d\.\d\d\.\d{4} \d\d:\d\d — отменена: не нужно\n$/);
    expect(refusal(() => start(root, 'T-001'))).toEqual(['T-001 «A» отменена — начать можно только задачу из очереди']);
    expect(refusal(() => pause(root, 'T-001'))).toEqual(['T-001 «A» отменена — на паузу ставится только задача в работе']);
    expect(drop(root, 'T-001', 'again').status).toBe('dropped');
  });

  it('drop: a multi-line reason stays one line and cannot split the card', () => {
    const root = makeRepo({ git: false });
    addTask(root, 'B');
    const d = drop(root, 'T-001', 'дубль\n## Задача\n```');
    expect(d.body).toMatch(/— отменена: дубль ## Задача ```\n$/);
    expect(d.body.match(/^## /gm)).toHaveLength(4); // Задача, Связи, Критерии готовности, Заметки
    expect(drop(root, 'T-001', 'again').body).toBe(d.body);
    addTask(root, 'C');
    expect(drop(root, 'T-002', '   ').body).toMatch(/— отменена: причина не указана\n$/);
  });

  it('accept sets human_reviewed', () => {
    const root = makeRepo({ git: false });
    addTask(root, 'A');
    putRecord(root, { id: 'D-2026-10-21-T001', task: 'T-001' });
    expect(accept(root, 'D-2026-10-21-T001').human_reviewed).toBe(true);
    expect(accept(root, 'D-2026-10-21-T001').human_reviewed).toBe(true);
    expect(() => accept(root, 'D-2026-10-21-T009')).toThrow(/не найдена/);
  });
});

describe('T-115: the main checkout at the first session of a task working there', () => {
  const S1 = '11111111-1111-4111-8111-111111111111';
  const S2 = '22222222-2222-4222-8222-222222222222';

  it('its first session records the folder (uncommitted work of others too); a later one keeps that record', () => {
    const root = makeRepo();
    addTask(root, 'Задача в основной папке');
    fs.writeFileSync(path.join(root, 'foreign.txt'), 'чужое\n', 'utf8');
    start(root, 'T-001'); // the board's own start of a dragged card: no session yet
    expect(readTaskStart(root, 'T-001')).toBeNull();
    start(root, 'T-001', { session: S1 });
    const first = readTaskStart(root, 'T-001')!;
    expect(first.tree).toBe(currentTree(root));
    expect(first.head).toBe(git(['rev-parse', 'HEAD'], root).stdout.trim());
    expect(git(['show', `${first.tree}:foreign.txt`], root).stdout).toBe('чужое\n');
    fs.writeFileSync(path.join(root, 'mine.txt'), 'задача\n', 'utf8');
    pause(root, 'T-001');
    start(root, 'T-001', { session: S2 });
    expect(readTaskStart(root, 'T-001')).toEqual(first);
  });

  it('a task with an earlier session (started before T-115) gets no record: its own changes would count as not its', () => {
    const root = makeRepo();
    addTask(root, 'Старая задача');
    start(root, 'T-001', { session: S1 });
    fs.rmSync(taskStartPath(root, 'T-001'));
    start(root, 'T-001', { session: S2 });
    expect(readTaskStart(root, 'T-001')).toBeNull();
  });

  it('in its own worktree nothing is recorded: the fork point of its branch says where its work starts', () => {
    const root = makeRepo();
    addTask(root, 'Задача в копии');
    commit(root, 'card');
    const wt = path.join(root, '.qed', 'wt', 'T-001');
    worktreeAdd(root, wt, 'qed/T-001');
    start(wt, 'T-001', { session: S1 });
    expect(readTaskStart(root, 'T-001')).toBeNull();
    expect(readTaskStart(wt, 'T-001')).toBeNull();
  });
});

describe('T-292: pause and drop remove plans and told files of the task', () => {
  it('removes plans/<id>.json and told/<id>.json on pause and drop without touching other tasks', () => {
    const main = makeRepo();
    addTask(main, 'Первая');
    addTask(main, 'Вторая');
    addTask(main, 'Третья');
    commit(main, 'cards');
    const wt1 = path.join(main, '.qed', 'wt', 'T-001');
    const wt2 = path.join(main, '.qed', 'wt', 'T-002');
    worktreeAdd(main, wt1, 'qed/T-001');
    worktreeAdd(main, wt2, 'qed/T-002');
    start(wt1, 'T-001');
    start(wt2, 'T-002');
    start(main, 'T-003');
    for (const id of ['T-001', 'T-002', 'T-003']) {
      writePlan(main, { task: id, text: `план ${id}`, files: ['src/a.ts'], at: new Date().toISOString() });
      addTold(main, id, [`behind:abc:${id}`]);
    }
    pause(wt1, 'T-001');
    expect(fs.existsSync(planPath(main, 'T-001'))).toBe(false);
    expect(fs.existsSync(toldPath(main, 'T-001'))).toBe(false);
    expect(readPlan(main, 'T-002')).not.toBeNull();
    expect(readTold(main, 'T-002').size).toBe(1);

    drop(wt2, 'T-002', 'не нужна');
    expect(fs.existsSync(planPath(main, 'T-002'))).toBe(false);
    expect(fs.existsSync(toldPath(main, 'T-002'))).toBe(false);
    expect(readPlan(main, 'T-003')).not.toBeNull();
    expect(readTold(main, 'T-003').size).toBe(1);
  });
});
