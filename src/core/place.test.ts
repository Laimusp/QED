import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { ValidationFailure } from '../cli.js';
import { sessionEnvFor } from '../shared/api.js';
import { commit, git, worktreeAdd } from '../shared/git.js';
import { ensureLooseRoot, readSession, readTask, writeSession, writeTask } from '../shared/store.js';
import { start } from './fsm.js';
import { type StartCaller, callerOf, openCommand, strayedText, strayedWork } from './place.js';
import { addTask, isolateHome, makeRepo, runCli, tmpDir } from './testkit.js';

const SID = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const OTHER = '9a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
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

/** A board's chat (no QED_TASK) or a task's terminal, run in `cwd`. */
const boardCaller = (cwd: string, task: string | null = null, session = SID): StartCaller =>
  callerOf({ CLAUDE_CODE_SESSION_ID: session, ...sessionEnvFor(task, session, 4242, cwd) }, cwd);

/** Uncommitted files of the main checkout outside `.qed/`. */
const mainChanges = (root: string) => git(['status', '--porcelain', '--untracked-files=all', '--', '.', ':(exclude).qed'], root).stdout.trim();

describe('T-225: qed start only in the task’s own session', () => {
  it('a chat of the board is refused before any write and told `qed open`; another task’s terminal too', () => {
    const root = makeRepo({ git: false });
    addTask(root, 'Первая');
    addTask(root, 'Вторая');
    expect(refusal(() => start(root, 'T-001', { caller: boardCaller(root) }))).toEqual([
      'T-001 «Первая»: задачу ведёт её сессия доски, а это чат → открой её сессию и работай там, не здесь (qed open T-001; «сразу в работу» — с --now)',
    ]);
    expect(refusal(() => start(root, 'T-001', { caller: boardCaller(root, 'T-002') }))).toEqual([
      'T-001 «Первая»: задачу ведёт её сессия доски, а это сессия T-002 «Вторая» → открой её сессию и работай там, не здесь (qed open T-001; «сразу в работу» — с --now)',
    ]);
    // the same number in another project: another task
    const other = makeRepo({ git: false });
    expect(refusal(() => start(root, 'T-001', { caller: boardCaller(other, 'T-001') }))).toEqual([
      `T-001 «Первая»: задачу ведёт её сессия доски, а это сессия T-001 другого проекта → открой её сессию и работай там, не здесь (qed open T-001 --repo "${root}"; «сразу в работу» — с --now)`,
    ]);
    // nothing written: the card in the queue, no session on it, no session file
    expect(readTask(root, 'T-001')).toMatchObject({ status: 'backlog', sessions: [] });
    expect(readSession(root, SID)).toBeNull();
  });

  it('a chat without a project, or of another project: the hint names the task’s project with --repo', () => {
    const root = makeRepo({ git: false });
    addTask(root, 'Первая');
    const loose = path.join(tmpDir('qed-loose-'), 'chats');
    ensureLooseRoot(loose);
    expect(openCommand('T-001', root, loose)).toBe(`qed open T-001 --repo "${root}"`);
    expect(openCommand('T-001', root, root)).toBe('qed open T-001');
    expect(openCommand('T-001', root, makeRepo({ git: false }))).toBe(`qed open T-001 --repo "${root}"`);
    expect(refusal(() => start(root, 'T-001', { caller: boardCaller(loose) }))[0]).toContain(`а это чат → открой её сессию и работай там, не здесь (qed open T-001 --repo "${root}"; «сразу в работу» — с --now)`);
  });

  it('pass: the task’s own terminal, a session named by --session (the board’s server), no Claude Code session at all', () => {
    const root = makeRepo({ git: false });
    addTask(root, 'Первая');
    addTask(root, 'Вторая');
    addTask(root, 'Третья');
    // the caller says who runs it; the session start() attaches is still the process's own (none in a test)
    expect(start(root, 'T-001', { caller: boardCaller(root, 'T-001') }).task.status).toBe('doing');
    // the server opens the session itself: `--session <id>`, its own env may be any terminal's
    expect(start(root, 'T-002', { session: OTHER, caller: boardCaller(root) }).task).toMatchObject({ status: 'doing', sessions: [OTHER] });
    // the board's drag of a card, a person in a shell: no Claude Code session
    expect(start(root, 'T-003', { caller: callerOf({ QED_SESSION: SID }, root) }).task.status).toBe('doing');
  });

  it('a session outside the task’s worktree is refused when the task has one; inside it passes', () => {
    const main = makeRepo();
    addTask(main, 'Со своей копией');
    commit(main, 'card');
    const wt = path.join(main, '.qed', 'wt', 'T-001');
    worktreeAdd(main, wt, 'qed/T-001');
    // a terminal started by hand in the main checkout (no board)
    const byHand = callerOf({ CLAUDE_CODE_SESSION_ID: SID }, main);
    expect(refusal(() => start(main, 'T-001', { caller: byHand }))).toEqual([
      `T-001 «Со своей копией»: у задачи своя рабочая копия ${wt}, а эта сессия работает в ${main} → открой её сессию и работай там (qed open T-001)`,
    ]);
    // the task's own board terminal pointed at the main checkout: the same
    expect(refusal(() => start(main, 'T-001', { caller: boardCaller(main, 'T-001') }))[0]).toContain('у задачи своя рабочая копия');
    expect(readTask(wt, 'T-001').status).toBe('backlog');
    expect(start(wt, 'T-001', { caller: boardCaller(wt, 'T-001') }).task.status).toBe('doing');
  });
});

describe('T-225: work a session of the task left in the main checkout', () => {
  const S1 = '11111111-1111-4111-8111-111111111111';

  /** The incident's state: a task with its own worktree, a session of it that worked in the main checkout. */
  const scene = () => {
    const main = makeRepo();
    fs.writeFileSync(path.join(main, 'old.txt'), 'было\n', 'utf8');
    addTask(main, 'Задача из чата');
    commit(main, 'card');
    const wt = path.join(main, '.qed', 'wt', 'T-001');
    worktreeAdd(main, wt, 'qed/T-001');
    return { main, wt };
  };

  it('found: the files changed in the main checkout since that session began, `.qed/` and older changes aside', () => {
    const { main, wt } = scene();
    fs.writeFileSync(path.join(main, 'before.txt'), 'чужое, до сессии\n', 'utf8');
    const old = new Date(Date.now() - 3600_000);
    fs.utimesSync(path.join(main, 'before.txt'), old, old);
    writeSession(main, { session_id: S1, task: 'T-001', state: 'ended', started: new Date(Date.now() - 600_000).toISOString(), updated: new Date().toISOString(), cwd: main });
    fs.writeFileSync(path.join(main, 'old.txt'), 'правка задачи\n', 'utf8');
    fs.mkdirSync(path.join(main, 'src'));
    fs.writeFileSync(path.join(main, 'src', 'new.ts'), 'export {};\n', 'utf8');
    const card = { ...readTask(wt, 'T-001'), sessions: [S1] };
    const s = strayedWork(wt, card);
    expect(s).toEqual({ main, sessions: [S1], files: ['old.txt', 'src/new.ts'] });
    expect(strayedText(s!)).toBe(
      `в основной папке ${main} незакоммиченные правки, а сессия задачи работала там: old.txt, src/new.ts → ` +
        'перенеси их в рабочую копию задачи и закоммить в её ветке; из основной папки убрать — с согласия пользователя',
    );
  });

  it('none: no session of the task in the main checkout, a session of another task there, a task whose code is the main checkout', () => {
    const { main, wt } = scene();
    fs.writeFileSync(path.join(main, 'old.txt'), 'правка\n', 'utf8');
    const card = readTask(wt, 'T-001');
    expect(strayedWork(wt, { ...card, sessions: [S1] })).toBeNull(); // no session file
    writeSession(main, { session_id: S1, task: 'T-009', state: 'ended', started: new Date(Date.now() - 600_000).toISOString(), updated: new Date().toISOString(), cwd: main });
    expect(strayedWork(wt, { ...card, sessions: [S1] })).toBeNull(); // another task's
    // a task working in the main checkout itself (no branch, no worktree): its changes there are its code
    const solo = makeRepo();
    addTask(solo, 'В одной папке');
    writeSession(solo, { session_id: S1, task: 'T-001', state: 'running', started: new Date(Date.now() - 600_000).toISOString(), updated: new Date().toISOString(), cwd: solo });
    fs.writeFileSync(path.join(solo, 'code.txt'), 'код\n', 'utf8');
    expect(strayedWork(solo, { ...readTask(solo, 'T-001'), sessions: [S1] })).toBeNull();
  });

  it('`qed start` of its own session names it (stderr), the card is started all the same', async () => {
    const { main, wt } = scene();
    writeSession(main, { session_id: S1, task: 'T-001', state: 'ended', started: new Date(Date.now() - 600_000).toISOString(), updated: new Date().toISOString(), cwd: main });
    writeTask(wt, { ...readTask(wt, 'T-001'), sessions: [S1] });
    fs.writeFileSync(path.join(main, 'old.txt'), 'правка задачи\n', 'utf8');
    const r = await runCli(['start', 'T-001', '--session', SID, '--repo', wt]);
    expect(r.error).toBeNull();
    expect(r.stdout).toContain('T-001 «Задача из чата» → в работе');
    expect(r.stderr).toBe(`в основной папке ${main} незакоммиченные правки, а сессия задачи работала там: old.txt → перенеси их в рабочую копию задачи и закоммить в её ветке; из основной папки убрать — с согласия пользователя\n`);
  });
});

describe('T-225 scenario: «создай задачу и сразу запусти» in a chat without a project', () => {
  it('the task goes to the named project, `qed start` from the chat refuses with `qed open … --repo`, nothing changes in the main checkout', async () => {
    const project = makeRepo();
    const loose = path.join(tmpDir('qed-loose-'), 'chats');
    ensureLooseRoot(loose);
    const saved = { ...process.env };
    // the chat's terminal: the board opened it without a task
    Object.assign(process.env, { CLAUDE_CODE_SESSION_ID: SID, QED_SESSION: SID, QED_REPO: loose });
    delete process.env.QED_TASK;
    delete process.env.QED_PORT;
    try {
      // no project named: the chats' folder holds no tasks
      let r = await runCli(['new', 'Сделать кэш', '--no-ai', '--repo', loose]);
      expect((r.error as ValidationFailure).lines).toEqual([`папка чатов без проекта (${loose}): задач здесь нет → укажи папку проекта (--repo <папка проекта>)`]);
      expect(fs.existsSync(path.join(loose, '.qed', 'tasks'))).toBe(false);
      r = await runCli(['new', 'Сделать кэш', '--no-ai', '--repo', project, '--json']);
      expect(r.error).toBeNull();
      expect(JSON.parse(r.stdout)).toMatchObject({ id: 'T-001', status: 'backlog' });
      // «и сразу запусти» — not here: the task's own session, opened by the board
      r = await runCli(['start', 'T-001', '--now', '--repo', project]);
      expect((r.error as ValidationFailure).lines).toEqual([
        `T-001 «Сделать кэш»: задачу ведёт её сессия доски, а это чат → открой её сессию и работай там, не здесь (qed open T-001 --repo "${project}"; «сразу в работу» — с --now)`,
      ]);
      expect(readTask(project, 'T-001')).toMatchObject({ status: 'backlog', sessions: [] });
      expect(readSession(project, SID)).toBeNull();
      expect(mainChanges(project)).toBe('');
      // the session the board opens for it has its task in its env: its own `/qed-task` → `qed start` passes
      const wt = path.join(project, '.qed', 'wt', 'T-001');
      worktreeAdd(project, wt, 'qed/T-001');
      Object.assign(process.env, sessionEnvFor('T-001', OTHER, 4242, wt), { CLAUDE_CODE_SESSION_ID: OTHER });
      delete process.env.QED_PORT; // no live board in a test
      r = await runCli(['start', 'T-001', '--repo', wt]);
      expect(r.error).toBeNull();
      expect(readTask(wt, 'T-001')).toMatchObject({ status: 'doing', sessions: [OTHER] });
      expect(mainChanges(project)).toBe('');
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
  });
});
