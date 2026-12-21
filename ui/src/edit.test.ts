import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppState, PatchTaskResponse, QedConfig, SessionInfo, Task } from '@shared/api';

vi.mock('./terminals', () => ({ terminals: {} }));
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
  return { ApiError, rest: { patchTask: vi.fn() } };
});

import { editTask } from './actions';
import { ApiError, rest } from './api';
import { applyServer, applyState, getState, resetStore, setEditing } from './store';

const task = (id: string, title: string, extra: Partial<Task> = {}): Task => ({
  id,
  title,
  status: 'backlog',
  created: '2026-10-23T10:00:00+03:00',
  updated: '2026-10-23T10:00:00+03:00',
  parent: null,
  depends_on: [],
  related: [],
  tags: [],
  files: [],
  decisions: [],
  sessions: [],
  linked: true,
  merge: 'none',
  body: `## Задача\n${title}\n\n## Связи\n- связей нет\n`,
  path: '',
  ...extra,
});
const session = (taskId: string, state: SessionInfo['state']): SessionInfo => ({
  session_id: `s-${taskId}`,
  task: taskId,
  state,
  started: '2026-10-23T10:00:00+03:00',
  updated: '2026-10-23T10:00:00+03:00',
  cwd: 'C:\\repo',
  cols: 120,
  rows: 30,
  worktree: false,
});
const app = (root: string, tasks: Task[], sessions: SessionInfo[] = []): AppState => ({
  repo: { root, name: 'repo', branch: 'main', config: {} as QedConfig },
  tasks,
  records: [],
  sessions,
  graph: { nodes: [], edges: [] },
  recent: [],
  linking: [],
  away: [],
});
const patch = vi.mocked(rest.patchTask);
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}
const T20 = task('T-020', 'Редактировать задачи в очереди');
/** what the window started from: the «Задача» of T20 as the server reads it */
const BASE = 'Редактировать задачи в очереди';
const edited = task('T-020', 'Править текст задач из очереди', { linked: false, body: '## Задача\nПравить текст задач из очереди\n\n## Связи\n- связей нет\n' });
const toasts = () => getState().toasts.map((t) => `${t.level}: ${t.message}`);

describe('«Сохранить» in the edit window', () => {
  beforeEach(() => {
    resetStore();
    patch.mockReset();
    applyState(app('C:\\repo', [T20]));
  });

  it('saved: the card from the answer, «ищу связи…» at once, an old link error gone, no toast without a session', async () => {
    applyServer({ type: 'link-result', task: 'T-020', ok: false, error: 'Claude не ответил за 90 с' });
    patch.mockResolvedValueOnce({ task: edited, messages: ['T-020 «Править текст задач из очереди»: текст изменён'] });
    setEditing('T-020');
    expect(await editTask('T-020', 'Править текст задач из очереди', BASE)).toBeNull();
    expect(patch).toHaveBeenCalledWith('T-020', { action: 'edit', text: 'Править текст задач из очереди', base: BASE });
    expect(getState().tasks.find((t) => t.id === 'T-020')).toEqual(edited);
    expect(getState().linking.has('T-020')).toBe(true);
    expect(getState().linkErrors.has('T-020')).toBe(false);
    expect(toasts()).toEqual([]);
  });

  it('a live session of the task (a paused one) does not learn the text by itself: a toast says so, with the new title', async () => {
    applyState(app('C:\\repo', [T20], [session('T-020', 'waiting')]));
    patch.mockResolvedValueOnce({ task: edited, messages: [] });
    await editTask('T-020', 'Править текст задач из очереди', BASE);
    expect(toasts()).toEqual(['info: T-020 «Править текст задач из очереди»: текст изменён — Claude в открытой сессии об этом не знает']);
  });

  it('refused while the window is open: the server lines go back to it, the card stays, no toast', async () => {
    const lines = ['строка «## Почему»: заголовок уровня 1–2 разобьёт карточку на секции — используй ### или список'];
    patch.mockRejectedValueOnce(new ApiError(409, lines[0], lines));
    setEditing('T-020');
    expect(await editTask('T-020', 'текст\n## Почему', BASE)).toEqual(lines);
    expect(getState().tasks.find((t) => t.id === 'T-020')).toEqual(T20);
    expect(getState().linking.has('T-020')).toBe(false);
    expect(toasts()).toEqual([]);
  });

  it('refused after the window was closed: the refusal does not vanish — an error toast, the task named once', async () => {
    patch.mockRejectedValueOnce(new ApiError(409, 'x', ['T-020 «Редактировать задачи в очереди» в работе — текст меняют, только пока задача в очереди']));
    expect(await editTask('T-020', 'новый текст', BASE)).toHaveLength(1);
    patch.mockRejectedValueOnce(new ApiError(0, 'сервер недоступен (Failed to fetch)'));
    await editTask('T-020', 'новый текст', BASE);
    expect(toasts()).toEqual([
      'error: T-020 «Редактировать задачи в очереди» в работе — текст меняют, только пока задача в очереди',
      'error: T-020 «Редактировать задачи в очереди» · правка текста: сервер недоступен (Failed to fetch)',
    ]);
  });

  it('saved after the window was closed («Отмена» does not take a sent save back): a toast says it went through', async () => {
    patch.mockResolvedValueOnce({ task: edited, messages: [] });
    await editTask('T-020', 'Править текст задач из очереди', BASE);
    expect(toasts()).toEqual(['info: T-020 «Править текст задач из очереди»: текст изменён']);
  });

  it('another project opened while the request ran: its board gets nothing of the answer but the word, under the old name', async () => {
    const answer = deferred<PatchTaskResponse>();
    patch.mockReturnValueOnce(answer.promise);
    setEditing('T-020');
    const saving = editTask('T-020', 'Править текст задач из очереди', BASE);
    const theirs = task('T-020', 'Чужая задача с тем же номером');
    applyState(app('C:\\other', [theirs]));
    expect(getState().editing).toBeNull();
    answer.resolve({ task: edited, messages: [] });
    expect(await saving).toBeNull();
    expect(getState().tasks).toEqual([theirs]);
    expect(getState().linking.has('T-020')).toBe(false);
    expect(toasts()).toEqual(['info: T-020 «Редактировать задачи в очереди»: текст изменён']);
  });

  it('the search ended before the answer came (a fast failure): the board keeps the newer card and the error', async () => {
    const answer = deferred<PatchTaskResponse>();
    patch.mockReturnValueOnce(answer.promise);
    setEditing('T-020');
    const saving = editTask('T-020', 'Править текст задач из очереди', BASE);
    const after = { ...edited, updated: '2026-10-23T10:05:00+03:00' };
    applyServer({ type: 'task', task: after });
    applyServer({ type: 'link-result', task: 'T-020', ok: false, error: 'поиск связей упал (код выхода 2)' });
    answer.resolve({ task: edited, messages: [] });
    expect(await saving).toBeNull();
    expect(getState().tasks.find((t) => t.id === 'T-020')).toEqual(after);
    expect(getState().linking.has('T-020')).toBe(false);
    expect(getState().linkErrors.get('T-020')).toBe('поиск связей упал (код выхода 2)');
  });
});

describe('the edit window closes with its task', () => {
  beforeEach(() => {
    resetStore();
    applyState(app('C:\\repo', [T20, task('T-021', 'Другая')]));
    setEditing('T-020');
  });

  it('a fresh state of the same project keeps it while the task is there', () => {
    applyState(app('C:\\repo', [T20]));
    expect(getState().editing).toBe('T-020');
    applyState(app('C:\\repo', [task('T-021', 'Другая')]));
    expect(getState().editing).toBeNull();
  });

  it('another project: its T-020 is another task — the window closes', () => {
    applyState(app('C:\\other', [T20]));
    expect(getState().editing).toBeNull();
  });

  it('the task removed; another task removed — no matter', () => {
    applyServer({ type: 'task-removed', id: 'T-021' });
    expect(getState().editing).toBe('T-020');
    applyServer({ type: 'task-removed', id: 'T-020' });
    expect(getState().editing).toBeNull();
  });
});
