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
  return { ApiError, rest: { createTask: vi.fn(), patchTask: vi.fn(), spawn: vi.fn() } };
});

import { createTask, openSession, startNewTask } from './actions';
import { ApiError, rest } from './api';
import { getState, resetStore, setDockPlace } from './store';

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
const spawned = vi.mocked(rest.spawn);

describe('T-107: a new task into work at once', () => {
  beforeEach(() => {
    resetStore();
    created.mockReset();
    patched.mockReset();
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
});
