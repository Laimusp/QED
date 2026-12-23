/**
 * Several projects on one board (T-030): what the store does when the board goes to another project — what is reset,
 * whose tabs come back — and the sessions of the other projects (`away`): kept while live, calling for attention by the
 * same rules; a row of another project leads there first, then to the task and the terminal (`goToSession`).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { END_REASON_TASK_CLOSED } from '@shared/api';
import type { AppState, AwaySession, QedConfig, SessionInfo, SessionState, Task } from '@shared/api';

vi.mock('./terminals', () => ({ terminals: { open: vi.fn(), claimFor: vi.fn(), close: vi.fn(), has: vi.fn(() => false), dims: vi.fn(() => null) } }));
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
  return { ApiError, rest: { openRepo: vi.fn(), state: vi.fn(), spawn: vi.fn() } };
});

import { SWITCH_STATE_WAIT_MS, goToSession, openRepo, openSession, openedRoot, restoreTabs, showSession } from './actions';
import { rest } from './api';
import { projectKey } from './lib/projects';
import {
  ATTENTION_DELAY_MS,
  FRESH_MS,
  applyServer,
  applyState,
  askDrop,
  getState,
  openRecord,
  openTab,
  resetStore,
  selectTask,
  setDockOpen,
  setConn,
  setDoneErrors,
  setSearch,
  setView,
  subscribe,
  upsertSession,
} from './store';

const A = 'C:\\Users\\dev\\qed';
const B = 'C:\\Users\\dev\\shop-api';

const task = (id: string, title: string): Task => ({
  id,
  title,
  status: 'doing',
  created: '2026-10-24T10:00:00+03:00',
  updated: '2026-10-24T10:00:00+03:00',
  parent: null,
  depends_on: [],
  related: [],
  tags: [],
  files: [],
  decisions: [],
  sessions: [],
  linked: true,
  merge: 'none',
  body: `## Задача\n${title}\n`,
  path: '',
});
const session = (id: string, taskId: string | null, state: SessionState, extra: Partial<SessionInfo> = {}): SessionInfo => ({
  session_id: id,
  task: taskId,
  state,
  started: '2026-10-24T10:00:00+03:00',
  updated: '2026-10-24T10:00:00+03:00',
  cwd: A,
  cols: 120,
  rows: 30,
  worktree: false,
  ...extra,
});
const away = (s: SessionInfo, repo: string, title = ''): AwaySession => ({ ...s, repo, repo_name: repo.split('\\').pop()!, title });
const project = (root: string, tasks: Task[], sessions: SessionInfo[] = [], awayList: AwaySession[] = []): AppState => ({
  repo: { root, name: root.split('\\').pop()!, branch: 'main', config: {} as QedConfig },
  tasks,
  records: [],
  sessions,
  graph: { nodes: [], edges: [] },
  recent: [A, B],
  linking: [],
  away: awayList,
});

// both projects have a T-002: another task in each
const A_TASKS = [task('T-002', 'Кэш ответов API'), task('T-004', 'Экспорт графа')];
const B_TASKS = [task('T-002', 'Разбор PDF'), task('T-004', 'Импорт статей')];

beforeEach(() => {
  vi.useFakeTimers();
  resetStore();
  vi.mocked(rest.openRepo).mockReset();
  vi.mocked(rest.state).mockReset();
  vi.mocked(rest.spawn).mockReset();
});
afterEach(() => {
  resetStore();
  vi.useRealTimers();
});

describe('the board goes to another project', () => {
  it('the chosen task, the open record, the cancel row, the errors by number and the search go; the same project keeps them', () => {
    applyState(project(A, A_TASKS));
    selectTask('T-002');
    openRecord('D-2026-10-24-T002');
    setDoneErrors('T-002', ['нет записи решения']);
    applyServer({ type: 'link-result', task: 'T-004', ok: false, error: 'Claude не ответил' });
    setSearch('кэш');
    askDrop('T-004');
    // the same project again (a reconnect, a new task): nothing is lost
    applyState(project(A, A_TASKS));
    let s = getState();
    expect([s.selected, s.dropAsk, s.search, s.doneErrors.size, s.linkErrors.size]).toEqual(['T-004', 'T-004', 'кэш', 1, 1]);
    // B has a T-004 too — another task: none of it may stay
    applyState(project(B, B_TASKS));
    s = getState();
    expect([s.selected, s.panelRecord, s.dropAsk, s.search, s.doneErrors.size, s.linkErrors.size]).toEqual([null, null, null, '', 0, 0]);
  });

  it('each project keeps its tabs: they come back with it, the active one too; a session gone meanwhile loses its tab', () => {
    const a1 = session('a1', 'T-002', 'running');
    const a2 = session('a2', 'T-004', 'waiting');
    const b1 = session('b1', 'T-004', 'running', { cwd: B });
    const C = 'C:\\Users\\dev\\empty-proj';
    applyState(project(A, A_TASKS, [a1, a2]));
    openTab('a1');
    openTab('a2');
    openTab('a1');
    expect(getState().dock).toMatchObject({ tabs: ['a1', 'a2'], active: 'a1' });
    // switching to a project with live sessions restores its live tabs atomically on the same commit (T-369)
    applyState(project(B, B_TASKS, [b1], [away(a1, A), away(a2, A)]));
    expect(getState().dock).toMatchObject({ tabs: ['b1'], active: 'b1' });
    // switching to a project with no live sessions has an empty dock
    applyState(project(C, [], [], [away(a1, A), away(a2, A), away(b1, B)]));
    expect(getState().dock).toMatchObject({ tabs: [], active: null });
    // back in A: a2 ended there meanwhile with its task closed — QED took it away
    const a2closed = { ...a2, state: 'ended' as const, end_reason: END_REASON_TASK_CLOSED };
    applyState(project(A, A_TASKS, [a1, a2closed], [away(b1, B)]));
    expect(getState().dock).toMatchObject({ tabs: ['a1'], active: 'a1' });
    applyState(project(B, B_TASKS, [b1], [away(a1, A)]));
    expect(getState().dock).toMatchObject({ tabs: ['b1'], active: 'b1' });
    expect([...getState().projectDocks.keys()].sort()).toEqual([projectKey(A), projectKey(C)].sort());
  });

  it('a project opened anew, a reload: every live session of it gets its tab back — behind the shown one, the dock as it was (T-080)', () => {
    const b1 = session('b1', 'T-004', 'running', { cwd: B, started: '2026-10-24T09:00:00+03:00' });
    const b2 = session('b2', 'T-002', 'needs_input', { cwd: B });
    const bOver = session('b3', 'T-002', 'ended', { cwd: B });
    // a phone: the board is on screen, its terminals stand as plates under it
    setDockOpen(false);
    applyState(project(A, A_TASKS));
    // the board's handler of a `state` (boot.ts) after the switch
    const to = project(B, B_TASKS, [bOver, b2, b1]);
    applyState(to);
    restoreTabs(to.sessions);
    expect(getState().dock).toMatchObject({ tabs: ['b1', 'b2'], active: 'b1', open: false });
    // a session started on another device: its tab comes as well, the shown one stays
    const b4 = session('b4', 'T-004', 'starting', { cwd: B, started: '2026-10-24T11:00:00+03:00' });
    applyServer({ type: 'session', session: b4 });
    restoreTabs([b4]);
    expect(getState().dock).toMatchObject({ tabs: ['b1', 'b2', 'b4'], active: 'b1', open: false });
  });
});

describe('sessions of the other projects (`away`)', () => {
  const calls = () => [...getState().attention];

  it('live — kept, over — dropped, `session-removed` serves both lists; «Открытые» follows', () => {
    applyState(project(A, A_TASKS, [session('a1', 'T-002', 'running')]));
    const b1 = away(session('b1', 'T-004', 'running', { cwd: B }), B, 'Импорт статей');
    applyServer({ type: 'away', session: b1 });
    expect(getState().away.map((x) => x.session_id)).toEqual(['b1']);
    expect(getState().projectOrder).toEqual([projectKey(A), projectKey(B)]);
    applyServer({ type: 'away', session: { ...b1, state: 'crashed', exit_code: 1 } });
    expect(getState().away).toEqual([]);
    expect(getState().projectOrder).toEqual([projectKey(A)]);
    applyServer({ type: 'away', session: b1 });
    applyServer({ type: 'session-removed', id: 'b1' });
    expect(getState().away).toEqual([]);
    // an older server sends no `away` in its state
    const old = project(A, A_TASKS) as Partial<AppState>;
    delete old.away;
    applyState(old as AppState);
    expect(getState().away).toEqual([]);
  });

  it('they call for attention by the same rules: «нужен твой ответ» at once, «ждёт тебя» after the delay, «ждёт субагентов» never', () => {
    applyState(project(A, A_TASKS));
    const b = (state: SessionState, id = 'b1') => applyServer({ type: 'away', session: away(session(id, 'T-004', state, { cwd: B }), B, 'Импорт статей') });
    b('needs_input');
    expect(calls()).toEqual(['b1']);
    b('running');
    expect(calls()).toEqual([]);
    b('waiting');
    vi.advanceTimersByTime(ATTENTION_DELAY_MS - 1);
    expect(calls()).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(calls()).toEqual(['b1']);
    b('background', 'b2');
    vi.advanceTimersByTime(10_000);
    expect(calls()).toEqual(['b1']);
  });

  it('the call outlives the switch either way while the session waits; a task closed in another project says so with its name', () => {
    const a1 = session('a1', 'T-002', 'needs_input');
    applyState(project(A, A_TASKS, [{ ...a1, state: 'running' }]));
    applyServer({ type: 'session', session: a1 });
    expect(calls()).toEqual(['a1']);
    // to B: a1 is away now and still waits
    applyState(project(B, B_TASKS, [], [away(a1, A, 'Кэш ответов API')]));
    expect(calls()).toEqual(['a1']);
    // its task gets closed there: the tab-less notice names the project
    const live = away({ ...a1, state: 'running' }, A, 'Кэш ответов API');
    applyServer({ type: 'away', session: live });
    applyServer({ type: 'away', session: { ...live, state: 'ended', end_reason: END_REASON_TASK_CLOSED } });
    expect(getState().toasts.map((t) => [t.level, t.message])).toEqual([['success', 'Задача закрыта: qed · T-002 «Кэш ответов API»']]);
    expect(calls()).toEqual([]);
  });
});

describe('goToSession: a row of «Ждут тебя», a notification', () => {
  it('another project’s session: the board goes there first, the task is chosen after the switch, then its terminal', async () => {
    const b1 = session('b1', 'T-004', 'waiting', { cwd: B });
    applyState(project(A, A_TASKS, [], [away(b1, B, 'Импорт статей')]));
    let switched!: () => void;
    vi.mocked(rest.openRepo).mockReturnValue(new Promise((r) => (switched = () => r({ recent: [B, A], current: B }))));
    vi.mocked(rest.state).mockResolvedValue(project(B, B_TASKS, [b1]));
    const going = goToSession('b1', true);
    expect(rest.openRepo).toHaveBeenCalledWith(B, false);
    // A has a T-004 of its own: nothing is chosen before the switch
    expect(getState().selected).toBeNull();
    switched();
    expect(await going).toBe(true);
    const s = getState();
    expect(s.repo?.root).toBe(B);
    expect(s.selected).toBe('T-004');
    expect(s.tasks.find((t) => t.id === s.selected)?.title).toBe('Импорт статей');
    expect(s.dock).toMatchObject({ tabs: ['b1'], active: 'b1', open: true });
  });

  it('the open project’s session — at once, without a switch; a session nobody knows — a notice', async () => {
    applyState(project(A, A_TASKS, [session('a1', 'T-002', 'waiting')]));
    expect(await goToSession('a1', true)).toBe(true);
    expect(rest.openRepo).not.toHaveBeenCalled();
    expect(getState()).toMatchObject({ selected: 'T-002', dock: { active: 'a1' } });
    expect(await goToSession('nope')).toBe(false);
    expect(getState().toasts.at(-1)?.message).toBe('Эта сессия уже закрыта.');
  });

  it('T-369: switching to a non-first away session sets tabs, active, task and loose chats in one commit without flashing another tab', async () => {
    setConn('open');
    setView('sessions');
    const a1 = session('a1', 'T-002', 'running');
    const l1 = session('l1', null, 'waiting', { chat: true, loose: true, cwd: 'C:\\Users\\dev\\.qed\\chats' });
    const b1 = session('b1', 'T-002', 'running', { cwd: B, started: '2026-10-24T09:00:00+03:00' });
    const b2 = session('b2', 'T-004', 'waiting', { cwd: B, started: '2026-10-24T10:00:00+03:00' });
    applyState(project(A, A_TASKS, [a1, l1], [away(b1, B, 'Разбор PDF'), away(b2, B, 'Импорт статей')]));
    expect(getState().dock).toMatchObject({ tabs: ['a1', 'l1'], active: 'a1' });

    const seen: Array<{ repo: string | null; active: string | null; selected: string | null; tabs: string[] }> = [];
    const off = subscribe(() => {
      const s = getState();
      seen.push({ repo: s.repo?.root ?? null, active: s.dock.active, selected: s.selected, tabs: [...s.dock.tabs] });
    });
    try {
      vi.mocked(rest.openRepo).mockImplementation(async () => {
        // Server broadcasts WS state before answering POST /api/repos
        applyServer({ type: 'state', state: project(B, B_TASKS, [b1, b2, l1], [away(a1, A, 'Кэш ответов API')]) });
        return { recent: [B, A], current: B };
      });
      expect(await goToSession('b2', true)).toBe(true);
    } finally {
      off();
    }
    // Single atomic transition: never flashed b1, never dropped loose chat l1 or sibling b1
    expect(seen).toEqual([{ repo: B, active: 'b2', selected: 'T-004', tabs: ['b1', 'b2', 'l1'] }]);
  });

  it('T-369: HTTP fallback in goToSession restores all sibling live sessions and loose chats of the target project', async () => {
    const a1 = session('a1', 'T-002', 'running');
    const l1 = session('l1', null, 'waiting', { chat: true, loose: true, cwd: 'C:\\Users\\dev\\.qed\\chats' });
    const b1 = session('b1', 'T-002', 'running', { cwd: B, started: '2026-10-24T09:00:00+03:00' });
    const b2 = session('b2', 'T-004', 'waiting', { cwd: B, started: '2026-10-24T10:00:00+03:00' });
    applyState(project(A, A_TASKS, [a1, l1], [away(b1, B, 'Разбор PDF'), away(b2, B, 'Импорт статей')]));
    // WS is closed -> openRepo falls back to rest.state()
    vi.mocked(rest.openRepo).mockResolvedValue({ recent: [B, A], current: B });
    vi.mocked(rest.state).mockResolvedValue(project(B, B_TASKS, [b1, b2, l1], [away(a1, A, 'Кэш ответов API')]));
    expect(await goToSession('b2', true)).toBe(true);
    expect(getState().dock).toMatchObject({ tabs: ['b1', 'b2', 'l1'], active: 'b2', open: true });
    expect(getState().selected).toBe('T-004');
  });
});

describe('a switch takes the state the WebSocket brings (T-208)', () => {
  const C = 'C:\\Users\\dev\\book-reader';

  it('the state of the new project came over the WebSocket: the switch ends with it, no second copy over HTTP', async () => {
    setConn('open');
    applyState(project(A, A_TASKS));
    let answer!: () => void;
    vi.mocked(rest.openRepo).mockReturnValue(new Promise((r) => (answer = () => r({ recent: [B, A], current: B }))));
    let done = false;
    const going = openRepo(B).then((r) => {
      done = true;
      return r;
    });
    answer();
    await vi.advanceTimersByTimeAsync(10);
    // the server answered, its state is still on the way — and a state of the old project sent before the switch
    applyServer({ type: 'state', state: project(A, A_TASKS) });
    await vi.advanceTimersByTimeAsync(10);
    expect(done).toBe(false);
    applyServer({ type: 'state', state: project(B, B_TASKS) });
    expect(await going).toBe('ok');
    expect(rest.state).not.toHaveBeenCalled();
    expect(getState().repo?.root).toBe(B);
  });

  it('the state came before the answer: the switch ends at once; another board went on to a third project: that one stays', async () => {
    setConn('open');
    applyState(project(A, A_TASKS));
    vi.mocked(rest.openRepo).mockImplementation(async () => {
      applyServer({ type: 'state', state: project(B, B_TASKS) });
      return { recent: [B, A], current: B };
    });
    expect(await openRepo(B)).toBe('ok');
    vi.mocked(rest.openRepo).mockResolvedValue({ recent: [A, B], current: A });
    const going = openRepo(A);
    await vi.advanceTimersByTimeAsync(10);
    applyServer({ type: 'state', state: project(C, []) });
    expect(await going).toBe('ok');
    expect(getState().repo?.root).toBe(C);
    expect(rest.state).not.toHaveBeenCalled();
  });

  it('the WebSocket is down, drops meanwhile or brings nothing in time: the state is asked over HTTP, as before', async () => {
    applyState(project(A, A_TASKS));
    vi.mocked(rest.openRepo).mockResolvedValue({ recent: [B, A], current: B });
    vi.mocked(rest.state).mockResolvedValue(project(B, B_TASKS));
    // not connected
    expect(await openRepo(B)).toBe('ok');
    expect(rest.state).toHaveBeenCalledTimes(1);

    setConn('open');
    vi.mocked(rest.openRepo).mockResolvedValue({ recent: [A, B], current: A });
    vi.mocked(rest.state).mockResolvedValue(project(A, A_TASKS));
    let going = openRepo(A);
    await vi.advanceTimersByTimeAsync(SWITCH_STATE_WAIT_MS - 10);
    expect(rest.state).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(20);
    expect(await going).toBe('ok');
    expect(rest.state).toHaveBeenCalledTimes(2);
    expect(getState().repo?.root).toBe(A);

    vi.mocked(rest.openRepo).mockResolvedValue({ recent: [B, A], current: B });
    vi.mocked(rest.state).mockResolvedValue(project(B, B_TASKS));
    going = openRepo(B);
    await vi.advanceTimersByTimeAsync(10);
    setConn('closed');
    expect(await going).toBe('ok');
    expect(rest.state).toHaveBeenCalledTimes(3);
    expect(getState().repo?.root).toBe(B);
  });

  it('the opened root from either answer: the server’s `current`, the mock’s `repo.root`', () => {
    expect(openedRoot({ recent: [B], current: B })).toBe(B);
    expect(openedRoot({ repo: { root: B }, inited: false })).toBe(B);
    expect(openedRoot(null)).toBeNull();
    expect(openedRoot({ current: null })).toBeNull();
  });
});

describe('a session this board just opened and a state built before it (T-123)', () => {
  const old = session('s-old', 'T-002', 'running');
  const made = session('s-new', 'T-004', 'starting', { started: '2026-10-24T11:00:00+03:00' });
  /** the tail of `openSession` («В работу», «Открыть сессию»): the server's answer to the spawn */
  const answered = (): void => {
    upsertSession(made, A);
    showSession(made.session_id, false);
  };

  beforeEach(() => {
    applyState(project(A, A_TASKS, [old]));
    openTab(old.session_id);
  });

  it('the answer comes before a state built without the session: the new one stays on screen, its own message settles it', () => {
    answered();
    // built before the spawn (a worktree made), delivered after its answer
    applyState(project(A, A_TASKS, [old]));
    expect(getState().dock).toMatchObject({ tabs: ['s-old', 's-new'], active: 's-new', open: true });
    expect(getState().sessions.map((x) => x.session_id)).toEqual(['s-old', 's-new']);
    // its message over the WebSocket: a state after it was built after the session — one without it means it is gone
    applyServer({ type: 'session', session: { ...made, state: 'running' } });
    applyState(project(A, A_TASKS, [old]));
    expect(getState().dock).toMatchObject({ tabs: ['s-old'], active: 's-old' });
  });

  it('its message before the answer (the usual order): a later state is the server’s word', () => {
    applyServer({ type: 'session', session: made });
    answered();
    applyState(project(A, A_TASKS, [old]));
    expect(getState().dock.tabs).toEqual(['s-old']);
  });

  it('a state that has it settles it as well', () => {
    answered();
    applyState(project(A, A_TASKS, [old, made]));
    applyState(project(A, A_TASKS, [old]));
    expect(getState().dock.tabs).toEqual(['s-old']);
  });

  it('never settled — kept FRESH_MS only; another project lets it go at once', () => {
    answered();
    vi.advanceTimersByTime(FRESH_MS);
    applyState(project(A, A_TASKS, [old]));
    expect(getState().dock).toMatchObject({ tabs: ['s-old'], active: 's-old' });

    answered();
    applyState(project(B, B_TASKS));
    applyState(project(A, A_TASKS, [old]));
    expect(getState().dock).toMatchObject({ tabs: ['s-old'], active: 's-old' });
    expect(getState().sessions.map((x) => x.session_id)).toEqual(['s-old']);
  });
});

describe('the answer to a launch after the board went to another project (T-167)', () => {
  const made = session('s-new', 'T-004', 'starting', { started: '2026-10-24T11:00:00+03:00' });

  it('the session is not taken among the new project’s tabs: its row comes as another project’s, the task stays its own', async () => {
    applyState(project(A, A_TASKS));
    // «В работу» in A; while git and `qed start` run, the person opens B (a row of «Ждут тебя», another board)
    vi.mocked(rest.spawn).mockImplementation(async () => {
      applyState(project(B, B_TASKS));
      applyServer({ type: 'away', session: away(made, A, 'Экспорт графа') });
      return { session: made, created: true };
    });
    await openSession('T-004', false);
    // the request names the project it was made in: the server opens A’s T-004, not B’s
    expect(vi.mocked(rest.spawn).mock.calls[0][0]).toMatchObject({ task: 'T-004', repo: A });
    const s = getState();
    expect(s.sessions).toEqual([]);
    expect(s.dock.tabs).toEqual([]);
    expect(s.away.map((x) => [x.session_id, x.repo_name])).toEqual([['s-new', 'qed']]);
    // its later message goes to `away`: nothing «запускается» is left in B
    applyServer({ type: 'away', session: away({ ...made, state: 'running' }, A, 'Экспорт графа') });
    expect(getState().sessions).toEqual([]);
    // back in A: the server’s state has it, the tab comes back as for any live session
    applyState(project(A, A_TASKS, [{ ...made, state: 'running' }]));
    restoreTabs(getState().sessions);
    expect(getState().dock.tabs).toEqual(['s-new']);
  });

  it('the same project all along: taken and shown as before', async () => {
    applyState(project(A, A_TASKS));
    vi.mocked(rest.spawn).mockResolvedValue({ session: made, created: true });
    await openSession('T-004', true);
    expect(getState().sessions.map((x) => x.session_id)).toEqual(['s-new']);
    expect(getState().dock).toMatchObject({ tabs: ['s-new'], active: 's-new' });
  });

  it('upsertSession of another project’s answer is refused outright', () => {
    applyState(project(B, B_TASKS));
    expect(upsertSession(made, A)).toBe(false);
    expect(getState().sessions).toEqual([]);
    expect(upsertSession({ ...made, cwd: B }, B)).toBe(true);
    expect(getState().sessions.map((x) => x.session_id)).toEqual(['s-new']);
  });
});
