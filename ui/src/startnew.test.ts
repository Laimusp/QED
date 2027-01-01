// T-107: «В работу» of a new task — the card made, then started and its terminal opened, as a drag to «В работе» does.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CreateTaskResponse, SessionInfo, Task } from '@shared/api';

vi.mock('./terminals', () => ({ terminals: { dims: () => ({ cols: 100, rows: 30 }), open: vi.fn(), claimFor: vi.fn() } }));
vi.mock('./api', () => {
  class ApiError extends Error {
    constructor(
      public readonly status: number,
      message: string,
      public readonly lines: string[] = [],
      public readonly body: unknown = null,
    ) {
      super(message);
    }
  }
  return { ApiError, rest: { createTask: vi.fn(), patchTask: vi.fn(), deleteTask: vi.fn(), link: vi.fn(), spawn: vi.fn() } };
});

import { acceptRecord, createTask, deleteTask, exclusive, openSession, patchTask, setKind, startNewTask, startTask, undefer, unuseRecord } from './actions';
import { ApiError, rest } from './api';
import { applyState, getState, resetStore, setDockPlace } from './store';
import { DEFAULT_CONFIG } from '@shared/schema';
import type { AppState } from '@shared/api';

const task = (id: string, title: string, over: Partial<Task> = {}): Task => ({
  id,
  title,
  status: 'backlog',
  created: '2026-10-29T10:00:00+03:00',
  updated: '2026-10-29T10:00:00+03:00',
  parent: null,
  depends_on: [],
  related: [],
  tags: [],
  files: [],
  decisions: [],
  sessions: [],
  linked: false,
  merge: 'none',
  body: `## Задача\n${title}\n`,
  path: '',
  ...over,
});
const session = (id: string, taskId: string): SessionInfo => ({
  session_id: id,
  task: taskId,
  state: 'starting',
  started: '2026-10-29T10:00:01+03:00',
  updated: '2026-10-29T10:00:01+03:00',
  cwd: 'C:/repo/.qed/wt/' + taskId,
  cols: 100,
  rows: 30,
  worktree: true,
});

const created = vi.mocked(rest.createTask);
const patched = vi.mocked(rest.patchTask);
const deleted = vi.mocked(rest.deleteTask);
const spawned = vi.mocked(rest.spawn);

describe('T-107: a new task into work at once', () => {
  beforeEach(() => {
    resetStore();
    created.mockReset();
    patched.mockReset();
    deleted.mockReset();
    spawned.mockReset();
  });

  it('the card made while its links are searched, then `start` and the session — its tab in front', async () => {
    created.mockResolvedValueOnce({ task: task('T-107', 'Сразу в работу') } satisfies CreateTaskResponse);
    patched.mockResolvedValueOnce({ task: task('T-107', 'Сразу в работу', { status: 'doing' }), messages: [] });
    spawned.mockResolvedValueOnce({ session: session('s-1', 'T-107'), created: true });
    const id = await createTask('Сразу в работу');
    expect(id).toBe('T-107');
    expect(getState().linking.has('T-107')).toBe(true);
    await startNewTask(id!);
    expect(patched).toHaveBeenCalledWith('T-107', { action: 'start' });
    expect(spawned).toHaveBeenCalledWith({ task: 'T-107', cols: 100, rows: 30, background: true });
    expect(getState().tasks.find((t) => t.id === 'T-107')?.status).toBe('doing');
    expect(getState().dock).toMatchObject({ active: 's-1', open: true });
    expect(getState().busy.has('T-107')).toBe(false);
  });

  it('a start refused: the card stays in the queue, a notice says why, no session', async () => {
    created.mockResolvedValueOnce({ task: task('T-108', 'Ждёт другую') } satisfies CreateTaskResponse);
    patched.mockRejectedValueOnce(new ApiError(409, 'T-108 «Ждёт другую» ждёт незакрытые задачи'));
    const id = await createTask('Ждёт другую');
    await startNewTask(id!);
    expect(spawned).not.toHaveBeenCalled();
    expect(getState().tasks.find((t) => t.id === 'T-108')?.status).toBe('backlog');
    expect(getState().toasts.map((t) => t.message).join('\n')).toContain('старт отклонён');
  });

  it('one explicit menu launch: the server receives the selected agent and starts the card itself', async () => {
    created.mockResolvedValueOnce({ task: task('T-257', 'Выбрать агента') });
    spawned.mockResolvedValueOnce({ session: { ...session('s-2', 'T-257'), agent: 'codex' }, created: true });
    const id = await createTask('Выбрать агента');
    await openSession(id!, true, 'codex');
    expect(spawned).toHaveBeenCalledWith({ task: 'T-257', cols: 100, rows: 30, background: true, agent: 'codex' });
    expect(patched).not.toHaveBeenCalled();
    expect(getState().dock.active).toBe('s-2');
  });

  it('T-289: right-click on «В работу» creates the card and starts it in the chosen agent while keeping board view', async () => {
    setDockPlace('tab');
    created.mockResolvedValueOnce({ task: task('T-289', 'Выбор агента при создании') });
    spawned.mockResolvedValueOnce({ session: { ...session('s-3', 'T-289'), agent: 'antigravity' }, created: true });
    const id = await createTask('Выбор агента при создании');
    await startNewTask(id!, 'antigravity');
    expect(patched).not.toHaveBeenCalled();
    expect(spawned).toHaveBeenCalledWith({ task: 'T-289', cols: 100, rows: 30, background: true, agent: 'antigravity' });
    expect(getState().dock).toMatchObject({ active: 's-3', open: true });
    expect(getState().view).toBe('board');
    expect(getState().busy.has('T-289')).toBe(false);
  });

  it('T-289: unavailable chosen agent leaves the newly created card in the queue and reports why', async () => {
    created.mockResolvedValueOnce({ task: task('T-290', 'Агент недоступен') });
    spawned.mockRejectedValueOnce(new ApiError(409, 'Codex не установлен на этом компьютере'));
    const id = await createTask('Агент недоступен');
    await startNewTask(id!, 'codex');
    expect(patched).not.toHaveBeenCalled();
    expect(getState().tasks.find((t) => t.id === 'T-290')?.status).toBe('backlog');
    expect(getState().dock.active).toBe(null);
    expect(getState().toasts.map((t) => t.message).join('\n')).toContain('старт отклонён');
    expect(getState().busy.has('T-290')).toBe(false);
  });

  it('T-427: ignores createTask response and skips startNewTask when active repo switches A -> B mid-request', async () => {
    const repoA = 'C:/work/repo-a';
    const repoB = 'C:/work/repo-b';
    const stateFor = (root: string, tasks: Task[]): AppState => ({
      repo: { root, name: root.split('/').pop()!, branch: 'main', config: DEFAULT_CONFIG, trust: { pending: [], waiting: false } },
      tasks,
      records: [],
      sessions: [],
      graph: { nodes: [], edges: [] },
      recent: [root],
      linking: [],
      away: [],
      images: [],
    });

    applyState(stateFor(repoA, []));

    let resolveCreate!: (res: CreateTaskResponse) => void;
    created.mockImplementationOnce(
      () =>
        new Promise<CreateTaskResponse>((resolve) => {
          resolveCreate = resolve;
        }),
    );

    const creating = createTask('Новая задача в A', undefined, ['iVBORw0KGgo=']);

    // User switches the board to repoB (which already has its own T-001) while `qed new` for repoA is in flight
    applyState(stateFor(repoB, [task('T-001', 'Чужая задача в B', { linked: true })]));

    resolveCreate({ task: task('T-001', 'Новая задача в A'), images: ['01.png'] });
    const id = await creating;

    // Response from repoA must not pollute repoB's store or return an id to launch in repoB
    expect(id).toBeNull();
    expect(getState().tasks.map((t) => `${t.id}:${t.title}`)).toEqual(['T-001:Чужая задача в B']);
    expect(getState().linking.has('T-001')).toBe(false);
    expect(getState().images.get('T-001')).toBeUndefined();

    // Guard in startNewTask also prevents launching a task from repoA once repoB is active
    await startNewTask('T-001', undefined, repoA);
    await startNewTask('T-001', 'codex', repoA);
    expect(patched).not.toHaveBeenCalled();
    expect(spawned).not.toHaveBeenCalled();

    // Same-repo startNewTask still launches normally when the project did not change
    patched.mockResolvedValueOnce({ task: task('T-001', 'Чужая задача в B', { status: 'doing' }), messages: [] });
    spawned.mockResolvedValueOnce({ session: session('s-b1', 'T-001'), created: true });
    await startNewTask('T-001', undefined, repoB);
    expect(patched).toHaveBeenCalledWith('T-001', { action: 'start' });
    expect(spawned).toHaveBeenCalledWith({ task: 'T-001', cols: 100, rows: 30, background: true, repo: repoB });
  });

  it('T-427: ignores delayed PATCH start response and skips openSession when repo switches A -> B mid-startTask', async () => {
    const repoA = 'C:/work/repo-a';
    const repoB = 'C:/work/repo-b';
    const stateFor = (root: string, tasks: Task[]): AppState => ({
      repo: { root, name: root.split('/').pop()!, branch: 'main', config: DEFAULT_CONFIG, trust: { pending: [], waiting: false } },
      tasks,
      records: [],
      sessions: [],
      graph: { nodes: [], edges: [] },
      recent: [root],
      linking: [],
      away: [],
      images: [],
    });

    applyState(stateFor(repoA, [task('T-001', 'Задача A', { status: 'backlog' })]));

    let resolveStart!: (res: { task: Task; messages: string[] }) => void;
    patched.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStart = resolve;
        }),
    );

    const starting = startTask('T-001');

    // Switch to repoB while `PATCH start` for repoA is in flight
    applyState(stateFor(repoB, [task('T-001', 'Чужая задача B', { status: 'backlog' })]));

    resolveStart({ task: task('T-001', 'Задача A', { status: 'doing' }), messages: [] });
    expect(await starting).toBe(false);
    expect(getState().tasks.map((t) => `${t.id}:${t.title}:${t.status}`)).toEqual(['T-001:Чужая задача B:backlog']);
    expect(spawned).not.toHaveBeenCalled();
  });

  it('T-427: card actions (patchTask, deleteTask, acceptRecord, setKind, undefer, unuseRecord) never overwrite or remove repoB cards after switching A -> B', async () => {
    const repoA = 'C:/work/repo-a';
    const repoB = 'C:/work/repo-b';
    const stateFor = (root: string, tasks: Task[]): AppState => ({
      repo: { root, name: root.split('/').pop()!, branch: 'main', config: DEFAULT_CONFIG, trust: { pending: [], waiting: false } },
      tasks,
      records: [],
      sessions: [],
      graph: { nodes: [], edges: [] },
      recent: [root],
      linking: [],
      away: [],
      images: [],
    });
    const cardB = () => task('T-001', 'Чужая задача B', { status: 'backlog', kind: 'task', start_at: '2026-12-31T23:59:00+03:00' });
    const assertBIntact = () => {
      const t = getState().tasks.find((x) => x.id === 'T-001');
      expect(t?.title).toBe('Чужая задача B');
      expect(t?.status).toBe('backlog');
      expect(t?.kind).toBe('task');
      expect(t?.start_at).toBe('2026-12-31T23:59:00+03:00');
      expect(getState().doneErrors.get('T-001')).toBeUndefined();
    };

    const runMidSwitch = async <T,>(
      mockFn: { mockImplementationOnce: (fn: () => Promise<T>) => unknown },
      invoke: () => Promise<unknown>,
      settle: (resolve: (v: T) => void, reject: (e: unknown) => void) => void,
    ) => {
      applyState(stateFor(repoA, [task('T-001', 'Задача A', { status: 'doing' })]));
      let res!: (v: T) => void;
      let rej!: (e: unknown) => void;
      mockFn.mockImplementationOnce(
        () =>
          new Promise<T>((r, j) => {
            res = r;
            rej = j;
          }),
      );
      const p = invoke();
      applyState(stateFor(repoB, [cardB()]));
      settle(res, rej);
      await p;
      assertBIntact();
    };

    await runMidSwitch(patched, () => patchTask('T-001', 'pause'), (r) => r({ task: task('T-001', 'Задача A', { status: 'backlog' }), messages: [] }));
    await runMidSwitch(patched, () => patchTask('T-001', 'done'), (_r, j) => j(new ApiError(409, 'не закрыта', ['ошибка A'])));
    await runMidSwitch(deleted, () => deleteTask('T-001'), (r) => r({ id: 'T-001', messages: ['удалена'] }));
    await runMidSwitch(patched, () => acceptRecord('T-001', 'D-2026-12-31-T001'), (r) => r({ task: task('T-001', 'Задача A', { status: 'done' }), messages: ['ok'] }));
    await runMidSwitch(patched, () => setKind('T-001', 'analysis'), (r) => r({ task: task('T-001', 'Задача A', { kind: 'analysis' }), messages: [] }));
    await runMidSwitch(patched, () => undefer('T-001'), (r) => r({ task: task('T-001', 'Задача A', { start_at: undefined }), messages: [] }));
    await runMidSwitch(patched, () => unuseRecord('T-001', 'D-2026-12-31-T001'), (r) => r({ task: task('T-001', 'Задача A'), messages: [] }));
  });

  it('T-427: late finally of exclusive() in repoA never unlocks busy for the same task id in repoB (or after switching A -> B -> A)', async () => {
    const repoA = 'C:/work/repo-a';
    const repoB = 'C:/work/repo-b';
    const stateFor = (root: string): AppState => ({
      repo: { root, name: root.split('/').pop()!, branch: 'main', config: DEFAULT_CONFIG, trust: { pending: [], waiting: false } },
      tasks: [task('T-001', `Задача ${root}`)],
      records: [],
      sessions: [],
      graph: { nodes: [], edges: [] },
      recent: [root],
      linking: [],
      away: [],
      images: [],
    });

    // 1) A -> B: stale finally from A must NOT clear B's busy lock on T-001
    applyState(stateFor(repoA));
    let finishA!: () => void;
    const opA = exclusive('T-001', () => new Promise<void>((r) => { finishA = r; }));
    expect(getState().busy.has('T-001')).toBe(true);

    applyState(stateFor(repoB));
    expect(getState().busy.has('T-001')).toBe(false);
    let finishB!: () => void;
    const opB = exclusive('T-001', () => new Promise<void>((r) => { finishB = r; }));
    expect(getState().busy.has('T-001')).toBe(true);

    finishA();
    await opA;
    // B's lock must still hold and block a second concurrent action in B
    expect(getState().busy.has('T-001')).toBe(true);
    let dupRan = false;
    await exclusive('T-001', async () => {
      dupRan = true;
    });
    expect(dupRan).toBe(false);

    finishB();
    await opB;
    expect(getState().busy.has('T-001')).toBe(false);

    // 2) A -> B -> A: stale finally from first A op must NOT clear a newer A op's lock either (token mismatch)
    applyState(stateFor(repoA));
    let finishA1!: () => void;
    const opA1 = exclusive('T-001', () => new Promise<void>((r) => { finishA1 = r; }));
    applyState(stateFor(repoB));
    applyState(stateFor(repoA));
    let finishA2!: () => void;
    const opA2 = exclusive('T-001', () => new Promise<void>((r) => { finishA2 = r; }));
    expect(getState().busy.has('T-001')).toBe(true);

    finishA1();
    await opA1;
    expect(getState().busy.has('T-001')).toBe(true);

    finishA2();
    await opA2;
    expect(getState().busy.has('T-001')).toBe(false);
  });
});
