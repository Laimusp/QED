import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { END_REASON_CHAT_CLOSED, END_REASON_IDLE, END_REASON_TASK_CLOSED } from '@shared/api';
import type { MergeState, MergeWait, ReleaseRun, RepoInfo, ReviewRun, SessionInfo, SessionState, Task, TaskStatus } from '@shared/api';
import {
  ATTENTION_DELAY_MS,
  TOAST_AFTER_HOLD_MS,
  TOAST_MAX,
  TOAST_TTL_MS,
  acceptsInput,
  activateTab,
  addToast,
  applyServer,
  applyState,
  clearAttention,
  closedByChat,
  closedWithTask,
  dismissToast,
  dockDefault,
  escStopsSession,
  getState,
  holdToasts,
  openRecord,
  openTab,
  openTabTask,
  resetStore,
  revived,
  selectTask,
  setDockHeight,
  setDockPlace,
  setView,
  setBoardOnSwitch,
  setGraphVisible,
  setState,
  projectOpened,
  shownSession,
  startDockHeight,
  toggleSessions,
  revealSessions,
  sessionById,
  sessionsByTask,
  liveCount,
  closeTab,
  activateNeighbour,
  tabDropped,
  tabsToOpen,
} from './store';

const session = (state: SessionState, id = 's1'): SessionInfo => ({
  session_id: id,
  task: 'T-012',
  state,
  started: '2026-10-22T18:00:00+03:00',
  updated: '2026-10-22T18:00:00+03:00',
  cwd: 'C:\\repo',
  cols: 120,
  rows: 30,
  worktree: false,
});
const push = (state: SessionState, id = 's1') => applyServer({ type: 'session', session: session(state, id) });
const calls = () => [...getState().attention];

describe('attention: a session that waits for the user calls once the wait holds', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetStore();
  });
  afterEach(() => {
    resetStore();
    vi.useRealTimers();
  });

  it('waiting calls after the delay, not at once', () => {
    push('running');
    push('waiting');
    expect(calls()).toEqual([]);
    vi.advanceTimersByTime(ATTENTION_DELAY_MS - 1);
    expect(calls()).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(calls()).toEqual(['s1']);
  });

  it('a turn that ends as a subagent reports back starts again — the passing «ждёт тебя» never calls', () => {
    push('background');
    push('running');
    push('waiting');
    vi.advanceTimersByTime(300);
    push('running');
    vi.advanceTimersByTime(ATTENTION_DELAY_MS * 2);
    expect(calls()).toEqual([]);
  });

  it('waiting for subagents never calls; needs_input calls at once', () => {
    push('background');
    vi.advanceTimersByTime(ATTENTION_DELAY_MS * 5);
    expect(calls()).toEqual([]);
    push('needs_input', 's2');
    expect(calls()).toEqual(['s2']);
  });

  it('a new wait starts its own delay: the call of a wait that already ended does not fire early', () => {
    push('running');
    push('waiting');
    vi.advanceTimersByTime(1500);
    push('running');
    vi.advanceTimersByTime(100);
    push('waiting'); // a fresh wait at 1.6 s
    vi.advanceTimersByTime(500); // 2.1 s: a timer of the first wait would ring here
    expect(calls()).toEqual([]);
    vi.advanceTimersByTime(ATTENTION_DELAY_MS - 500);
    expect(calls()).toEqual(['s1']);
  });

  it('the user turned to the session before the delay ran out: no call afterwards', () => {
    push('running');
    push('waiting');
    vi.advanceTimersByTime(500);
    clearAttention('s1');
    vi.advanceTimersByTime(ATTENTION_DELAY_MS);
    expect(calls()).toEqual([]);
  });

  it('a full state ends the calls of sessions that no longer wait — after a server restart they are over', () => {
    push('needs_input', 's1');
    push('needs_input', 's2');
    expect(calls()).toEqual(['s1', 's2']);
    const ended = { ...session('ended', 's1'), end_reason: 'server shutdown' };
    applyState({ repo: null, tasks: [], records: [], sessions: [ended, session('needs_input', 's2')], graph: { nodes: [], edges: [] }, recent: [], linking: [], away: [] });
    expect(calls()).toEqual(['s2']);
  });

  it('the call ends when the session moves on; a removed session leaves no call behind', () => {
    push('running');
    push('waiting');
    vi.advanceTimersByTime(ATTENTION_DELAY_MS);
    expect(calls()).toEqual(['s1']);
    push('background');
    expect(calls()).toEqual([]);
    push('waiting');
    applyServer({ type: 'session-removed', id: 's1' });
    vi.advanceTimersByTime(ATTENTION_DELAY_MS);
    expect(calls()).toEqual([]);
  });
});

describe('tabsToOpen: a live session is always on a tab — it comes back by itself (T-080)', () => {
  const chat = (p: Partial<SessionInfo> & Pick<SessionInfo, 'session_id'>): SessionInfo => ({
    ...session('waiting', p.session_id),
    task: null,
    chat: true,
    ...p,
  });
  const task = (p: Partial<SessionInfo> & Pick<SessionInfo, 'session_id' | 'task'>): SessionInfo => ({
    ...session('running', p.session_id),
    chat: undefined,
    ...p,
  });

  it('live chats and task sessions without a tab, oldest first; not ended ones, task-less sessions from outside QED, tabs being closed', () => {
    const sessions = [
      chat({ session_id: 'new', started: '2026-10-22T21:10:00+03:00' }),
      chat({ session_id: 'old', started: '2026-10-22T18:05:00Z', state: 'running' }), // 21:05 at +03:00
      task({ session_id: 'work', task: 'T-012', started: '2026-10-22T18:07:00Z', state: 'background' }),
      task({ session_id: 'took', task: 'T-013', started: '2026-10-22T18:08:00Z', chat: true }), // `/qed-task` in a chat
      chat({ session_id: 'shown' }),
      chat({ session_id: 'gone', state: 'ended' }),
      task({ session_id: 'over', task: 'T-014', state: 'crashed' }),
      task({ session_id: 'closed', task: 'T-015', state: 'ended', end_reason: END_REASON_TASK_CLOSED }),
      chat({ session_id: 'outside', chat: undefined }),
      chat({ session_id: 'closing' }),
    ];
    expect(tabsToOpen(sessions, ['shown'], new Set(['closing']))).toEqual(['old', 'work', 'took', 'new']);
    expect(tabsToOpen(sessions, ['shown', 'old', 'work', 'took', 'new', 'closing'])).toEqual([]);
    expect(tabsToOpen([], [])).toEqual([]);
  });
});

describe('openTabTask: a double click on a tab opens the panel of its task', () => {
  const task = (id: string): Task => ({
    id,
    title: `Задача ${id}`,
    status: 'doing',
    created: '2026-10-22T18:00:00+03:00',
    updated: '2026-10-22T18:00:00+03:00',
    parent: null,
    depends_on: [],
    related: [],
    tags: [],
    files: [],
    decisions: [],
    sessions: [],
    linked: true,
    merge: 'none',
    body: '## Задача\nтекст\n',
    path: '',
  });
  const load = (sessions: SessionInfo[], tasks: Task[]) =>
    applyState({ repo: null, tasks, records: [], sessions, graph: { nodes: [], edges: [] }, recent: [], linking: [], away: [] });

  beforeEach(() => resetStore());
  afterEach(() => resetStore());

  it('the panel of the tab’s task, as a click on its card opens it: the call for attention ends with it', () => {
    load([session('running')], [task('T-012')]);
    push('needs_input');
    expect(calls()).toEqual(['s1']);
    expect(openTabTask('s1')).toBe(true);
    expect(getState().selected).toBe('T-012');
    expect(calls()).toEqual([]);
  });

  it('a chat has no task, a task the board does not know has no card: nothing opens, the open panel stays', () => {
    load([{ ...session('waiting', 'chat'), task: null, chat: true }, session('running', 'lost')], [task('T-001')]);
    selectTask('T-001');
    expect(openTabTask('chat')).toBe(false);
    expect(openTabTask('lost')).toBe(false); // its T-012 is not on the board
    expect(openTabTask('gone')).toBe(false); // no such session
    expect(getState().selected).toBe('T-001');
  });

  it('a record open in the panel gives way to the task', () => {
    load([session('waiting')], [task('T-001'), task('T-012')]);
    selectTask('T-001');
    openRecord('D-2026-10-22-T001');
    expect(openTabTask('s1')).toBe(true);
    expect(getState().selected).toBe('T-012');
    expect(getState().panelRecord).toBe(null);
  });

  it('the number over a phone’s session (T-135): the panel without its entrance while it stays open; closed — the next one has it again', () => {
    load([session('waiting')], [task('T-001'), task('T-012')]);
    expect(openTabTask('s1', true)).toBe(true);
    expect(getState().panelInstant).toBe(true);
    // another task in the open panel: the fade-in must not start on the panel shown
    selectTask('T-001');
    expect(getState().panelInstant).toBe(true);
    selectTask(null);
    expect(getState().panelInstant).toBe(false);
    // a card on the board: the panel comes in as always
    selectTask('T-001');
    expect(getState().panelInstant).toBe(false);
    expect(openTabTask('s1')).toBe(true);
    expect(getState().panelInstant).toBe(false);
  });
});

describe('«Сессии» of the phone’s header (T-135): the session shown last, at once', () => {
  beforeEach(() => resetStore());
  afterEach(() => resetStore());

  it('the active tab comes back on screen and the list closes; no tabs — the list of sessions opens instead', async () => {
    const { openLastSession } = await import('./actions');
    openLastSession();
    expect(getState().pickerOpen).toBe(true);
    expect(getState().dock.open).toBe(true); // the dock's own default: with no tab the phone shows its bar
    openTab('s1');
    openTab('s2');
    activateTab('s1');
    setState((s) => ({ dock: { ...s.dock, open: false } }));
    openLastSession();
    expect(getState().pickerOpen).toBe(false);
    expect(getState().dock).toMatchObject({ open: true, active: 's1' });
  });
});

describe('«Сессии» and the place of the panel (T-108)', () => {
  const task = (id: string): Task => ({
    id,
    title: `Задача ${id}`,
    status: 'doing',
    created: '2026-10-22T18:00:00+03:00',
    updated: '2026-10-22T18:00:00+03:00',
    parent: null,
    depends_on: [],
    related: [],
    tags: [],
    files: [],
    decisions: [],
    sessions: [],
    linked: true,
    merge: 'none',
    body: '## Задача\nтекст\n',
    path: '',
  });
  const of = (id: string, taskId: string | null): SessionInfo => ({ ...session('running', id), task: taskId, ...(taskId ? {} : { chat: true }) });
  const load = (sessions: SessionInfo[], tasks: Task[]) =>
    applyState({ repo: null, tasks, records: [], sessions, graph: { nodes: [], edges: [] }, recent: [], linking: [], away: [] });

  beforeEach(() => {
    resetStore();
    load([of('a', 'T-001'), of('b', 'T-002'), of('c', null)], [task('T-001'), task('T-002')]);
    openTab('a');
    openTab('b', false);
    openTab('c', false);
  });
  afterEach(() => resetStore());

  it('Ctrl+Tab: the board ↔ «Сессии»; from the graph to «Сессии», back to the board', () => {
    toggleSessions();
    expect(getState().view).toBe('sessions');
    toggleSessions();
    expect(getState().view).toBe('board');
    setView('graph');
    toggleSessions();
    expect(getState().view).toBe('sessions');
    toggleSessions();
    expect(getState().view).toBe('board');
  });

  it('in «Сессии» the panel follows the session: its task, none for a chat, back after the panel was closed', () => {
    setView('sessions');
    expect(getState().selected).toBe('T-001');
    activateTab('b');
    expect(getState().selected).toBe('T-002');
    activateTab('c');
    expect(getState().selected).toBe(null);
    activateTab('b');
    selectTask(null);
    activateTab('b');
    expect(getState().selected).toBe('T-002');
    // the active tab closes: the next one's task
    closeTab('b');
    expect(getState().dock.active).toBe('c');
    expect(getState().selected).toBe(null);
  });

  it('on the board the panel stays the person’s', () => {
    selectTask('T-002');
    activateTab('c');
    expect(getState().selected).toBe('T-002');
  });

  it('Ctrl+PgUp / Ctrl+PgDn go round the tabs', () => {
    activateNeighbour(1);
    expect(getState().dock.active).toBe('b');
    activateNeighbour(1);
    activateNeighbour(1);
    expect(getState().dock.active).toBe('a');
    activateNeighbour(-1);
    expect(getState().dock.active).toBe('c');
  });

  it('«Только вкладка»: no session on screen on the board; a session asked for opens «Сессии»', () => {
    expect(shownSession(getState(), false)).toBe('a');
    setDockPlace('tab');
    expect(shownSession(getState(), false)).toBe(null);
    revealSessions();
    expect(getState().view).toBe('sessions');
    expect(shownSession(getState(), false)).toBe('a');
  });

  it('«Снизу» and «Справа»: a session asked for stays on the board', () => {
    setDockPlace('right');
    revealSessions();
    expect(getState().view).toBe('board');
    setDockPlace('bottom');
    revealSessions();
    expect(getState().view).toBe('board');
  });

  it('T-220: Esc in «Сессии» stops the shown session while Claude works; on the board and the phone it stops none', () => {
    // the board: Esc closes the task's panel there, nothing to stop
    expect(escStopsSession(getState(), false)).toBe(null);
    setView('sessions');
    expect(escStopsSession(getState(), false)).toBe('a');
    // the session shown, not the first tab; a chat without a task too
    activateTab('c');
    expect(escStopsSession(getState(), false)).toBe('c');
    // Claude waits: Esc has nothing to stop (the rewind is the chat field's Esc Esc)
    applyServer({ type: 'session', session: { ...of('c', null), state: 'waiting' } });
    expect(escStopsSession(getState(), false)).toBe(null);
    // the phone has no «Сессии»: its board shows
    activateTab('a');
    expect(escStopsSession(getState(), true)).toBe(null);
    // the panel on the right is the shown session's task
    expect(getState().selected).toBe('T-001');
  });
});

describe('a session QED ended after its task got closed: no tab, one green notice', () => {
  const task: Task = {
    id: 'T-012',
    title: 'Кэш ответов API',
    status: 'done',
    created: '2026-10-22T18:00:00+03:00',
    updated: '2026-10-22T18:00:00+03:00',
    parent: null,
    depends_on: [],
    related: [],
    tags: [],
    files: [],
    decisions: [],
    sessions: [],
    linked: true,
    merge: 'none',
    body: '## Задача\nтекст\n',
    path: '',
  };
  const closed = (p: Partial<SessionInfo> = {}): SessionInfo => ({ ...session('ended'), exit_code: 0, end_reason: END_REASON_TASK_CLOSED, ...p });
  const load = (sessions: SessionInfo[]) => applyState({ repo: null, tasks: [task], records: [], sessions, graph: { nodes: [], edges: [] }, recent: [], linking: [], away: [] });
  const toasts = () => getState().toasts.map((t) => ({ level: t.level, message: t.message }));

  beforeEach(() => {
    vi.useFakeTimers();
    resetStore();
  });
  afterEach(() => {
    resetStore();
    vi.useRealTimers();
  });

  it('the end itself says «Задача закрыта: …» once, for 10 s; a repeat of the end, another end, a chat say nothing', () => {
    load([session('waiting')]);
    applyServer({ type: 'session', session: closed() });
    expect(toasts()).toEqual([{ level: 'success', message: 'Задача закрыта: T-012 «Кэш ответов API»' }]);
    // the pty exit after SessionEnd repeats the end (now with its exit code)
    applyServer({ type: 'session', session: closed({ exit_code: 1 }) });
    expect(toasts()).toHaveLength(1);
    // a session that ended by itself keeps its grey tab and says nothing
    push('running', 's2');
    applyServer({ type: 'session', session: { ...session('ended', 's2'), end_reason: 'prompt_input_exit' } });
    push('running', 'chat');
    applyServer({ type: 'session', session: { ...session('ended', 'chat'), task: null, chat: true, end_reason: END_REASON_TASK_CLOSED } });
    expect(toasts()).toHaveLength(1);
    vi.advanceTimersByTime(TOAST_TTL_MS.success - 1);
    expect(getState().toasts[0].leaving).toBeUndefined();
    vi.advanceTimersByTime(1);
    expect(getState().toasts[0].leaving).toBe(true);
  });

  it('a session that ended and runs again under its id is revived: its terminal attaches anew (T-075)', () => {
    expect(revived(session('ended'), session('starting'))).toBe(true);
    expect(revived(session('crashed'), session('waiting'))).toBe(true);
    expect(revived(session('running'), session('waiting'))).toBe(false);
    expect(revived(session('ended'), session('ended'))).toBe(false);
    expect(revived(undefined, session('starting'))).toBe(false); // a new session, no terminal of it yet
  });

  it('only a task session over with that reason has no tab', () => {
    expect(closedWithTask(closed())).toBe(true);
    expect(closedWithTask(closed({ state: 'waiting' }))).toBe(false); // planned, not over yet
    expect(closedWithTask(closed({ end_reason: 'prompt_input_exit' }))).toBe(false);
    expect(closedWithTask(closed({ task: null, chat: true }))).toBe(false);
    expect(closedWithTask(undefined)).toBe(false);
  });

  it('T-335: closedByChat detects agent-closed chats, drops their tabs everywhere, and shows one info toast', () => {
    const chatClosed = (p: Partial<SessionInfo> = {}): SessionInfo => ({
      ...session('ended', 'c1'),
      task: null,
      chat: true,
      chat_title: 'Разбор проблемы',
      exit_code: 0,
      end_reason: END_REASON_CHAT_CLOSED,
      ...p,
    });
    expect(closedByChat(chatClosed())).toBe(true);
    expect(closedByChat(chatClosed({ state: 'waiting' }))).toBe(false);
    expect(closedByChat(chatClosed({ task: 'T-012' }))).toBe(false);
    expect(closedByChat(chatClosed({ end_reason: 'prompt_input_exit' }))).toBe(false);
    expect(closedByChat(undefined)).toBe(false);
    expect(tabDropped(chatClosed(), false)).toBe(true);
    expect(tabDropped(chatClosed(), true)).toBe(true);

    // Local live → chat closed shows info toast once
    load([{ ...session('running', 'c1'), task: null, chat: true, chat_title: 'Разбор проблемы' }]);
    applyServer({ type: 'session', session: chatClosed() });
    expect(toasts()).toEqual([{ level: 'info', message: 'Чат закрыт: «Разбор проблемы»' }]);
    applyServer({ type: 'session', session: chatClosed({ exit_code: 1 }) });
    expect(toasts()).toHaveLength(1);

    // Away live → chat closed shows project + title
    applyServer({
      type: 'away',
      session: {
        ...session('running', 'a1'),
        task: null,
        chat: true,
        chat_title: 'Идея',
        repo: '/other',
        repo_name: 'other',
        title: '',
      },
    });
    applyServer({
      type: 'away',
      session: {
        ...session('ended', 'a1'),
        task: null,
        chat: true,
        chat_title: 'Идея',
        end_reason: END_REASON_CHAT_CLOSED,
        repo: '/other',
        repo_name: 'other',
        title: '',
      },
    });
    expect(toasts().at(-1)).toEqual({ level: 'info', message: 'Чат закрыт: other · «Идея»' });
  });

  it('a board that reconnects after that end drops the tab; a tab of another ended session stays', () => {
    load([session('waiting'), session('running', 's2')]);
    openTab('s1');
    openTab('s2');
    load([closed(), session('ended', 's2')]);
    expect(getState().dock).toMatchObject({ tabs: ['s2'], active: 's2' });
    expect(toasts()).toEqual([]); // the end came while the board was away: old news
  });

  it('the terminal of a session that is over sends nothing; a live one and one the board does not know may', () => {
    expect(acceptsInput([session('waiting')], 's1')).toBe(true);
    expect(acceptsInput([session('starting')], 's1')).toBe(true);
    expect(acceptsInput([session('ended')], 's1')).toBe(false);
    expect(acceptsInput([session('crashed')], 's1')).toBe(false);
    expect(acceptsInput([], 's1')).toBe(true);
  });
});

describe('toasts: their time, the hold, the limit (DESIGN.md §«Правила» п.16)', () => {
  const shown = () => getState().toasts.filter((t) => !t.leaving).map((t) => t.message);

  beforeEach(() => {
    vi.useFakeTimers();
    resetStore();
  });
  afterEach(() => {
    resetStore();
    vi.useRealTimers();
  });

  it('the pointer over them stops the time; off it the toast lives what was left, but not less than the floor', () => {
    addToast('info', 'a');
    vi.advanceTimersByTime(TOAST_TTL_MS.info - 1000);
    holdToasts('hover', true);
    vi.advanceTimersByTime(60_000);
    expect(shown()).toEqual(['a']);
    holdToasts('hover', false);
    vi.advanceTimersByTime(TOAST_AFTER_HOLD_MS - 1); // 1 s was left: the floor gives more to read
    expect(shown()).toEqual(['a']);
    vi.advanceTimersByTime(1);
    expect(shown()).toEqual([]);
    expect(getState().toasts).toHaveLength(1); // fading
    vi.advanceTimersByTime(160);
    expect(getState().toasts).toEqual([]);
  });

  it('time left above the floor is kept as it was', () => {
    addToast('success', 'b');
    vi.advanceTimersByTime(2000);
    holdToasts('hover', true);
    vi.advanceTimersByTime(5000);
    holdToasts('hover', false);
    vi.advanceTimersByTime(TOAST_TTL_MS.success - 2000 - 1);
    expect(shown()).toEqual(['b']);
    vi.advanceTimersByTime(1);
    expect(shown()).toEqual([]);
  });

  it('two reasons: the time runs again when both are gone; a toast that came while the board was out of sight starts with all of it', () => {
    holdToasts('hidden', true);
    addToast('info', 'c');
    holdToasts('hover', true);
    vi.advanceTimersByTime(10_000);
    holdToasts('hidden', false);
    vi.advanceTimersByTime(10_000);
    expect(shown()).toEqual(['c']);
    holdToasts('hover', false);
    holdToasts('hover', false); // a repeat changes nothing
    vi.advanceTimersByTime(TOAST_TTL_MS.info - 1);
    expect(shown()).toEqual(['c']);
    vi.advanceTimersByTime(1);
    expect(shown()).toEqual([]);
  });

  it('an error waits for its cross, whatever the holds; the cross takes it at once', () => {
    addToast('error', 'd');
    holdToasts('hover', true);
    holdToasts('hover', false);
    vi.advanceTimersByTime(600_000);
    expect(shown()).toEqual(['d']);
    dismissToast(getState().toasts[0].id);
    expect(shown()).toEqual([]);
  });

  it('a toast closed under the hold does not come back when the hold ends', () => {
    addToast('info', 'e');
    holdToasts('hover', true);
    dismissToast(getState().toasts[0].id);
    vi.advanceTimersByTime(160);
    holdToasts('hover', false);
    vi.advanceTimersByTime(60_000);
    expect(getState().toasts).toEqual([]);
  });

  it(`beyond ${TOAST_MAX} the oldest goes the way a closed one does — an error last of all`, () => {
    for (const [level, m] of [['error', 'e1'], ['info', 'i1'], ['error', 'e2'], ['info', 'i2'], ['warn', 'w1']] as const) addToast(level, m);
    addToast('success', 's1');
    expect(shown()).toEqual(['e1', 'e2', 'i2', 'w1', 's1']);
    expect(getState().toasts.find((t) => t.message === 'i1')?.leaving).toBe(true);
    for (const m of ['i3', 'i4', 'i5', 'i6']) addToast('info', m);
    expect(shown()).toEqual(['e1', 'e2', 'i4', 'i5', 'i6']);
    // nothing but errors: the oldest error goes
    for (const m of ['e3', 'e4', 'e5', 'e6']) addToast('error', m);
    expect(shown()).toEqual(['e2', 'e3', 'e4', 'e5', 'e6']);
  });

  it('a burst never piles up: the shown ones stay, the fading ones beyond a few go at once', () => {
    for (let i = 0; i < 20; i++) addToast('info', `x${i}`);
    expect(shown()).toEqual(['x15', 'x16', 'x17', 'x18', 'x19']);
    expect(getState().toasts.length).toBeLessThanOrEqual(TOAST_MAX + 4);
    vi.advanceTimersByTime(160);
    expect(getState().toasts.map((t) => t.message)).toEqual(['x15', 'x16', 'x17', 'x18', 'x19']);
  });
});

describe('the dock’s height (T-053: the chat needs room)', () => {
  it('none saved: 45 % of the window, 360–520', () => {
    expect(dockDefault(600)).toBe(360);
    expect(dockDefault(1000)).toBe(450);
    expect(dockDefault(1400)).toBe(520);
    expect(startDockHeight(null, null, 1000)).toEqual({ height: 450, save: false });
    expect(startDockHeight('abc', '2', 1000)).toEqual({ height: 450, save: false });
    expect(startDockHeight('50', null, 1000)).toEqual({ height: 450, save: false });
  });

  it('a low height saved before the chat is raised once; one saved after it — kept; a high one — kept', () => {
    expect(startDockHeight('280', null, 1000)).toEqual({ height: 450, save: true });
    expect(startDockHeight('280', '2', 1000)).toEqual({ height: 280, save: false });
    expect(startDockHeight('400', null, 1000)).toEqual({ height: 400, save: false });
  });

  describe('across starts of the board', () => {
    let mem: Map<string, string>;
    beforeEach(() => {
      mem = new Map();
      vi.stubGlobal('localStorage', {
        getItem: (k: string) => mem.get(k) ?? null,
        setItem: (k: string, v: string) => void mem.set(k, String(v)),
        removeItem: (k: string) => void mem.delete(k),
      });
    });
    afterEach(() => {
      vi.unstubAllGlobals();
      resetStore();
    });

    it('raised once and marked; dragged lower afterwards — that height stays', () => {
      mem.set('qed.dockHeight', '280');
      resetStore();
      // no window in the tests: the default of a window of 0 is the lower bound
      expect(getState().dock.height).toBe(360);
      expect(mem.get('qed.dockHeight')).toBe('360');
      expect(mem.get('qed.dockHeight.v')).toBe('2');
      setDockHeight(300);
      resetStore();
      expect(getState().dock.height).toBe(300);
    });

    it('a first start marks too: a height dragged low later is the person’s', () => {
      resetStore();
      expect(mem.get('qed.dockHeight.v')).toBe('2');
      expect(mem.has('qed.dockHeight')).toBe(false);
      setDockHeight(250);
      resetStore();
      expect(getState().dock.height).toBe(250);
    });
  });
});

describe('a switch of tabs keeps the calls for attention as they are (T-080)', () => {
  beforeEach(() => resetStore());

  it('the same set while the tab shown had no call: the board is not drawn again for nothing; its own call goes', () => {
    applyState({ repo: null, tasks: [], records: [], sessions: [session('running', 'a'), session('running', 'b'), session('running', 'c')], graph: { nodes: [], edges: [] }, recent: [], linking: [], away: [] });
    openTab('a');
    openTab('b', false);
    openTab('c', false);
    applyServer({ type: 'session', session: session('needs_input', 'c') });
    const before = getState().attention;
    expect([...before]).toEqual(['c']);
    activateTab('b');
    activateTab('a');
    openTab('a');
    expect(getState().attention).toBe(before);
    activateTab('c');
    expect([...getState().attention]).toEqual([]);
  });
});

describe('«Смена проекта ведёт на доску» (T-127): a project chosen in the header’s menu leaves «Сессии» for the board', () => {
  const repo = (root: string) => ({ root, name: root, branch: null, config: {} }) as unknown as RepoInfo;
  /** the server took the project `to`; `from` was open at the click */
  const switchTo = (from: string | null, to: string) => {
    setState({ repo: repo(to) });
    projectOpened(from);
  };

  beforeEach(() => {
    resetStore();
    setState({ repo: repo('/repo/a') });
  });
  afterEach(() => resetStore());

  it('off by default: «Сессии» stay after the switch', () => {
    expect(getState().boardOnSwitch).toBe(false);
    setView('sessions');
    switchTo('/repo/a', '/repo/b');
    expect(getState().view).toBe('sessions');
  });

  it('on: another project from «Сессии» opens the board', () => {
    setBoardOnSwitch(true);
    setView('sessions');
    switchTo('/repo/a', '/repo/b');
    expect(getState().view).toBe('board');
  });

  it('on: the first project (none open before) from «Сессии» opens the board too', () => {
    setBoardOnSwitch(true);
    setState({ repo: null });
    setView('sessions');
    switchTo(null, '/repo/b');
    expect(getState().view).toBe('board');
  });

  it('on: the same project again, the graph and the board stay where they are', () => {
    setBoardOnSwitch(true);
    setView('sessions');
    switchTo('/repo/a', '/repo/a');
    expect(getState().view).toBe('sessions');
    setView('graph');
    switchTo('/repo/a', '/repo/b');
    expect(getState().view).toBe('graph');
  });

  it('switched off again: «Сессии» stay', () => {
    setBoardOnSwitch(true);
    setBoardOnSwitch(false);
    setView('sessions');
    switchTo('/repo/a', '/repo/b');
    expect(getState().view).toBe('sessions');
  });
});

describe('«ждёт второе мнение» calls nobody (T-180)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetStore();
  });
  afterEach(() => {
    resetStore();
    vi.useRealTimers();
  });
  const run = (status: 'running' | 'ok' | 'failed', extra: Partial<ReviewRun> = {}): ReviewRun => ({
    task: 'T-012',
    status,
    round: 1,
    kind: 'code',
    started: '2026-10-22T18:00:00+03:00',
    snapshot: 'x',
    base: 'y',
    helpers: [{ id: 'codex', status: status === 'running' ? 'running' : 'ok' }],
    ...extra,
  });
  const review = (r: ReviewRun | null) => applyServer({ type: 'review', task: 'T-012', review: r });

  it('the models look while Claude waits: no call; the answers typed in and the turn over — it calls again', () => {
    review(run('running'));
    push('running');
    push('waiting');
    vi.advanceTimersByTime(ATTENTION_DELAY_MS * 3);
    expect(calls()).toEqual([]);
    review(run('ok', { delivered: '2026-10-22T18:10:00+03:00' }));
    vi.advanceTimersByTime(ATTENTION_DELAY_MS);
    expect(calls()).toEqual(['s1']);
  });

  it('a session already calling stops when the review starts (the press of «Второе мнение»), the review failed — it calls again', () => {
    push('waiting');
    vi.advanceTimersByTime(ATTENTION_DELAY_MS);
    expect(calls()).toEqual(['s1']);
    review(run('running'));
    expect(calls()).toEqual([]);
    review(run('failed'));
    expect(calls()).toEqual([]);
    vi.advanceTimersByTime(ATTENTION_DELAY_MS);
    expect(calls()).toEqual(['s1']);
  });

  it('a real question and a permission call while the models look', () => {
    review(run('running'));
    applyServer({ type: 'session', session: { ...session('waiting'), last_ask: 'Тебе: брать А или Б?' } });
    push('needs_input', 's2');
    expect(calls()).toEqual(['s2']);
    vi.advanceTimersByTime(ATTENTION_DELAY_MS);
    expect(calls().sort()).toEqual(['s1', 's2']);
  });

  it('a full state judges its sessions by its own reviews; another project’s session — by the review it carries', () => {
    push('waiting');
    vi.advanceTimersByTime(ATTENTION_DELAY_MS);
    push('needs_input', 's2');
    applyServer({ type: 'away', session: { ...session('waiting', 's9'), repo: 'C:\sci', repo_name: 'sci', title: '', review: run('running') } });
    vi.advanceTimersByTime(ATTENTION_DELAY_MS);
    expect(calls().sort()).toEqual(['s1', 's2']);
    applyState({ repo: null, tasks: [], records: [], sessions: [session('waiting'), session('needs_input', 's2')], graph: { nodes: [], edges: [] }, recent: [], linking: [], away: [], reviews: [run('running')] });
    expect(calls()).toEqual(['s2']);
  });
});

describe('«ждёт слияния» и «идёт выкладка» без ложного зова (T-365)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetStore();
  });
  afterEach(() => {
    resetStore();
    vi.useRealTimers();
  });

  const taskOf = (status: TaskStatus, merge: MergeState, id = 'T-012'): Task => ({
    id,
    title: 'Задача очереди',
    status,
    created: '2026-12-23T14:00:00+03:00',
    updated: '2026-12-23T14:00:00+03:00',
    parent: null,
    depends_on: [],
    related: [],
    tags: [],
    files: [],
    decisions: [],
    sessions: [],
    linked: true,
    merge,
    body: '',
    path: '',
  });
  const relOf = (status: ReleaseRun['status'], task = 'T-012'): ReleaseRun => ({ task, status, started: '2026-12-23T14:01:00+03:00', base: 'a', head: 'b' });
  const repoOf = (root: string) => ({ root, name: root.split('\\').pop()!, branch: 'main', config: {} }) as unknown as RepoInfo;
  const baseState = (over: Partial<Parameters<typeof applyState>[0]> = {}) => ({
    repo: repoOf('C:\\a'),
    tasks: [],
    records: [],
    sessions: [],
    graph: { nodes: [], edges: [] },
    recent: [],
    linking: [],
    away: [],
    ...over,
  });

  it('переход от закрытия через очередь слияния и выкладку до ухода сессии — тишина в обоих порядках обновлений', () => {
    // order 1: task (done, waiting) arrives BEFORE session (waiting); then release (running) arrives BEFORE task (none)
    applyState(baseState({ tasks: [taskOf('doing', 'none')], sessions: [session('running')] }));
    openTab('s1');
    applyServer({ type: 'task', task: taskOf('done', 'waiting') });
    applyServer({ type: 'session', session: { ...session('waiting'), last_ask: 'Тебе: закрыть задачу — кнопка «Готово» на карточке или фраза «закрой задачу».' } });
    vi.advanceTimersByTime(ATTENTION_DELAY_MS * 3);
    expect(calls()).toEqual([]);

    // release=running arrives before task updates merge to none
    applyServer({ type: 'release', task: 'T-012', release: relOf('running') });
    applyServer({ type: 'task', task: taskOf('done', 'none') });
    vi.advanceTimersByTime(ATTENTION_DELAY_MS * 3);
    expect(calls()).toEqual([]);

    // session closes cleanly with the task: green toast once, no call, and next state drops its tab
    applyServer({ type: 'release', task: 'T-012', release: relOf('ok') });
    const ended = { ...session('ended'), end_reason: END_REASON_TASK_CLOSED };
    applyServer({ type: 'session', session: ended });
    vi.advanceTimersByTime(ATTENTION_DELAY_MS * 2);
    expect(calls()).toEqual([]);
    expect(getState().toasts.map((t) => [t.level, t.message])).toEqual([['success', 'Задача закрыта: T-012 «Задача очереди»']]);
    applyState(baseState({ tasks: [taskOf('done', 'none')], sessions: [ended], releases: [relOf('ok')] }));
    expect(getState().dock.tabs).toEqual([]);
  });

  it('обратный порядок: session(waiting) пришёл раньше task(done, waiting), а task(none) раньше release(running) — таймер отменяется без зова', () => {
    applyState(baseState({ tasks: [taskOf('doing', 'none')], sessions: [session('running')] }));
    push('waiting');
    vi.advanceTimersByTime(500);
    applyServer({ type: 'task', task: taskOf('done', 'waiting') });
    vi.advanceTimersByTime(ATTENTION_DELAY_MS * 2);
    expect(calls()).toEqual([]);

    // task(merge=none) arrives 400 ms before release(running)
    applyServer({ type: 'task', task: taskOf('done', 'none') });
    vi.advanceTimersByTime(400);
    applyServer({ type: 'release', task: 'T-012', release: relOf('running') });
    vi.advanceTimersByTime(ATTENTION_DELAY_MS * 2);
    expect(calls()).toEqual([]);
  });

  it('реальный вопрос, разрешение, препятствие в merge_waits, конфликт слияния и сбой выкладки возвращают зов', () => {
    applyState(baseState({ tasks: [taskOf('done', 'waiting')], sessions: [session('waiting')] }));
    vi.advanceTimersByTime(ATTENTION_DELAY_MS * 2);
    expect(calls()).toEqual([]);

    // blocking obstacle arrives in state (merge_waits)
    const dirty: MergeWait = { task: 'T-012', reason: 'dirty', message: 'незакоммиченные правки' };
    applyState(baseState({ tasks: [taskOf('done', 'waiting')], sessions: [session('waiting')], merge_waits: [dirty] }));
    vi.advanceTimersByTime(ATTENTION_DELAY_MS);
    expect(calls()).toEqual(['s1']);

    // obstacle clears → silence returns
    applyState(baseState({ tasks: [taskOf('done', 'waiting')], sessions: [session('waiting')], merge_waits: [] }));
    expect(calls()).toEqual([]);

    // merge conflict → calls after delay
    applyServer({ type: 'task', task: taskOf('done', 'conflict') });
    vi.advanceTimersByTime(ATTENTION_DELAY_MS);
    expect(calls()).toEqual(['s1']);

    // active release silences, failed release calls again
    applyServer({ type: 'task', task: taskOf('done', 'none') });
    applyServer({ type: 'release', task: 'T-012', release: relOf('running') });
    expect(calls()).toEqual([]);
    applyServer({ type: 'release', task: 'T-012', release: relOf('failed') });
    vi.advanceTimersByTime(ATTENTION_DELAY_MS);
    expect(calls()).toEqual(['s1']);

    // real ask & needs_input always call even with merge=waiting
    applyServer({ type: 'task', task: taskOf('done', 'waiting') });
    applyServer({ type: 'release', task: 'T-012', release: null });
    expect(calls()).toEqual([]);
    applyServer({ type: 'session', session: { ...session('waiting'), last_ask: 'Тебе: выбрать вариант?' } });
    vi.advanceTimersByTime(ATTENTION_DELAY_MS);
    expect(calls()).toEqual(['s1']);
    applyServer({ type: 'session', session: session('needs_input', 's2') });
    expect(calls().sort()).toEqual(['s1', 's2']);
  });

  it('смена проекта и обновление доски: сессия в очереди слияния и как своя, и как away не включает зов', () => {
    const awayMerge = { ...session('waiting', 's9'), repo: 'C:\\b', repo_name: 'b', title: 'В другом проекте', task_status: 'done' as const, merge: 'waiting' as const };
    applyState(baseState({ tasks: [taskOf('done', 'waiting')], sessions: [session('waiting')], away: [awayMerge] }));
    vi.advanceTimersByTime(ATTENTION_DELAY_MS * 2);
    expect(calls()).toEqual([]);

    // switch to project B: s9 becomes local (with its done+waiting card), s1 becomes away (with task_status/merge)
    applyState({
      ...baseState({
        repo: repoOf('C:\\b'),
        tasks: [taskOf('done', 'waiting')],
        sessions: [session('waiting', 's9')],
        away: [{ ...session('waiting', 's1'), repo: 'C:\\a', repo_name: 'a', title: 'Задача очереди', task_status: 'done', merge: 'waiting' }],
      }),
    });
    vi.advanceTimersByTime(ATTENTION_DELAY_MS * 2);
    expect(calls()).toEqual([]);

    // away obstacle arrives via `away` event → calls
    applyServer({
      type: 'away',
      session: {
        ...session('waiting', 's1'),
        repo: 'C:\\a',
        repo_name: 'a',
        title: 'Задача очереди',
        task_status: 'done',
        merge: 'waiting',
        merge_wait: { task: 'T-012', reason: 'trust', message: 'подтверди сборку' },
      },
    });
    vi.advanceTimersByTime(ATTENTION_DELAY_MS);
    expect(calls()).toEqual(['s1']);
  });

  it('T-378: WS `merging` и финал закрывающего хода (`closing: turn/bg`) ведут через слияние → выкладку → галочку без единого ложного зова', () => {
    applyState(baseState({ tasks: [taskOf('doing', 'none')], sessions: [{ ...session('running'), closing: 'turn' }] }));
    openTab('s1');

    // Background qed done starts → merging arrives → task lands → release runs → release ok → waiting with closing='turn'
    applyServer({ type: 'session', session: { ...session('background'), background_kinds: ['shell'], closing: 'bg' } });
    applyServer({ type: 'merging', tasks: [{ task: 'T-012', started: '2026-12-24T15:00:00Z' }] });
    expect(getState().merging.get('T-012')).toBe('2026-12-24T15:00:00Z');
    applyServer({ type: 'task', task: taskOf('done', 'none') });
    applyServer({ type: 'release', task: 'T-012', release: relOf('running') });
    applyServer({ type: 'merging', tasks: [] });
    expect(getState().merging.size).toBe(0);
    applyServer({ type: 'release', task: 'T-012', release: relOf('ok') });
    applyServer({ type: 'session', session: { ...session('running'), closing: 'bg' } });
    applyServer({ type: 'session', session: { ...session('waiting'), closing: 'turn' } });
    vi.advanceTimersByTime(ATTENTION_DELAY_MS * 5);
    expect(calls()).toEqual([]);

    // Active merge on a waiting non-closing session silences; clearing `merging` on conflict resumes calling
    applyServer({ type: 'task', task: taskOf('done', 'conflict') });
    applyServer({ type: 'session', session: session('waiting') });
    applyServer({ type: 'merging', tasks: [{ task: 'T-012', started: '2026-12-24T15:05:00Z' }] });
    vi.advanceTimersByTime(ATTENTION_DELAY_MS * 2);
    expect(calls()).toEqual([]);
    applyServer({ type: 'merging', tasks: [] });
    vi.advanceTimersByTime(ATTENTION_DELAY_MS);
    expect(calls()).toEqual(['s1']);
  });
});

describe('a state that says what the board knows keeps the board’s objects (T-208)', () => {
  const repo = { root: 'C:\\repo', name: 'repo', branch: 'main', config: {} } as RepoInfo;
  const card = (id: string, title: string): Task => ({
    id,
    title,
    status: 'doing',
    created: '2026-10-22T18:00:00+03:00',
    updated: '2026-10-22T18:00:00+03:00',
    parent: null,
    depends_on: [],
    related: [],
    tags: ['кэш'],
    files: [],
    decisions: [],
    sessions: [],
    linked: true,
    merge: 'none',
    body: '## Задача\nтекст\n',
    path: '',
  });
  // as it comes over the WebSocket: new objects every time
  const state = (title2 = 'Второй') =>
    JSON.parse(
      JSON.stringify({
        repo,
        tasks: [card('T-002', title2), card('T-001', 'Первый')],
        records: [],
        sessions: [session('running', 's1'), session('waiting', 's2')],
        graph: { nodes: [{ id: 'T-001' }], edges: [] },
        recent: ['C:\\repo'],
        linking: ['T-001'],
        away: [],
        releases: [],
        reviews: [],
        images: [{ task: 'T-001', files: ['1.png'] }],
      }),
    );

  beforeEach(() => resetStore());
  afterEach(() => resetStore());

  it('the same state again: nothing on the board changes identity — no component draws again', () => {
    applyState(state());
    openTab('s1');
    const before = getState();
    applyState(state());
    const after = getState();
    for (const k of ['repo', 'tasks', 'records', 'sessions', 'graph', 'recent', 'linking', 'images', 'reviews', 'releases', 'dock', 'attention', 'projectOrder', 'projects'] as const)
      expect(after[k], k).toBe(before[k]);
  });

  it('one card changed: a new list, the other card and the sessions as they were', () => {
    applyState(state());
    const before = getState();
    applyState(state('Второй, иначе'));
    const after = getState();
    expect(after.tasks).not.toBe(before.tasks);
    expect(after.tasks.map((t) => t.title)).toEqual(['Первый', 'Второй, иначе']);
    expect(after.tasks[0]).toBe(before.tasks[0]);
    expect(after.tasks[1].tags).toBe(before.tasks[1].tags);
    expect(after.sessions).toBe(before.sessions);
  });
});

describe('live child subagent sessions are isolated in childSessions (T-274)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetStore();
  });
  afterEach(() => {
    resetStore();
    vi.useRealTimers();
  });

  const child = (state: SessionState, id = 'sub-1', parent = 's1'): SessionInfo => ({
    ...session(state, id),
    task: null,
    parent_session: parent,
    subagent_desc: 'Проверить API',
    subagent_depth: 1,
  });

  it('applyState and WS session events put children into childSessions only — never tabs, cards, liveCount or attention', () => {
    applyState({
      repo: null,
      tasks: [],
      records: [],
      sessions: [session('running', 's1')],
      subagents: [child('running', 'sub-1', 's1')],
      graph: { nodes: [], edges: [] },
      recent: [],
      linking: [],
      away: [],
    });
    expect(getState().sessions.map((s) => s.session_id)).toEqual(['s1']);
    expect(getState().childSessions.get('sub-1')).toMatchObject({ parent_session: 's1', state: 'running' });
    expect(sessionById(getState(), 'sub-1')?.subagent_desc).toBe('Проверить API');
    expect(sessionById(getState(), 's1')?.session_id).toBe('s1');
    expect(liveCount(getState().sessions)).toBe(1);
    expect(tabsToOpen(getState().sessions, [])).toEqual(['s1']);
    expect(sessionsByTask(getState().sessions).size).toBe(1);

    // WS updates to a child session update childSessions and never trigger attention or tabs
    applyServer({ type: 'session', session: child('waiting', 'sub-1', 's1') });
    applyServer({ type: 'session', session: child('needs_input', 'sub-2', 's1') });
    vi.advanceTimersByTime(ATTENTION_DELAY_MS * 2);
    expect(getState().sessions.map((s) => s.session_id)).toEqual(['s1']);
    expect(getState().childSessions.get('sub-1')?.state).toBe('waiting');
    expect(getState().childSessions.get('sub-2')?.state).toBe('needs_input');
    expect(calls()).toEqual([]);
    expect(getState().toasts).toEqual([]);

    // session-removed cleans childSessions
    applyServer({ type: 'session-removed', id: 'sub-1' });
    expect(getState().childSessions.has('sub-1')).toBe(false);
    expect(getState().childSessions.has('sub-2')).toBe(true);
  });
});

describe('ended tabs on phone and closed-session sync (T-277)', () => {
  beforeEach(() => resetStore());
  afterEach(() => {
    vi.unstubAllGlobals();
    resetStore();
  });

  const stubPhone = (on: boolean) =>
    vi.stubGlobal('window', {
      matchMedia: () => ({ matches: on }),
    });

  it('tabDropped: drops task-closed and manually killed everywhere; drops any cleanly ended session on phone while keeping crashed', () => {
    expect(tabDropped({ ...session('ended'), end_reason: 'killed' }, false)).toBe(true);
    expect(tabDropped({ ...session('ended'), end_reason: END_REASON_TASK_CLOSED }, false)).toBe(true);
    expect(tabDropped({ ...session('ended'), end_reason: 'prompt_input_exit' }, false)).toBe(false);
    expect(tabDropped({ ...session('crashed'), end_reason: 'exit 1' }, false)).toBe(false);

    // on phone: any cleanly ended session drops; crashed stays so the failure is not lost
    expect(tabDropped(session('ended'), true)).toBe(true);
    expect(tabDropped({ ...session('ended'), end_reason: 'exit' }, true)).toBe(true);
    expect(tabDropped({ ...session('ended'), end_reason: 'server restart' }, true)).toBe(true);
    expect(tabDropped({ ...session('ended'), task: null, chat: true }, true)).toBe(true);
    expect(tabDropped(session('crashed'), true)).toBe(false);
    expect(tabDropped({ ...session('crashed'), end_reason: 'killed' }, true)).toBe(true);
    expect(tabDropped(session('waiting'), true)).toBe(false);
  });

  it('applyState on phone drops ended tabs and folds dock when none remain, keeping live and crashed', () => {
    stubPhone(true);
    const load = (sessions: SessionInfo[]) =>
      applyState({ repo: null, tasks: [], records: [], sessions, graph: { nodes: [], edges: [] }, recent: [], linking: [], away: [] });
    load([session('running', 'live'), session('running', 'fin'), session('running', 'boom')]);
    openTab('live');
    openTab('fin');
    openTab('boom');
    load([session('running', 'live'), { ...session('ended', 'fin'), end_reason: 'prompt_input_exit' }, session('crashed', 'boom')]);
    expect(getState().dock.tabs).toEqual(['live', 'boom']);
    expect(getState().dock.open).toBe(true);

    // all remaining sessions end: tabs empty and dock folds on phone so a future session does not pop up full-screen
    load([session('ended', 'live'), { ...session('ended', 'boom'), end_reason: 'killed' }]);
    expect(getState().dock).toMatchObject({ tabs: [], active: null, open: false });
  });

  it('session-removed prunes tabs saved in projectDocks for other projects', () => {
    const repo = (root: string) => ({ root, name: root, branch: 'main', config: {} }) as unknown as RepoInfo;
    const sA1 = session('running', 'a1');
    const sA2 = session('waiting', 'a2');
    applyState({ repo: repo('C:\\a'), tasks: [], records: [], sessions: [sA1, sA2], graph: { nodes: [], edges: [] }, recent: [], linking: [], away: [] });
    openTab('a1');
    openTab('a2');
    applyState({ repo: repo('C:\\b'), tasks: [], records: [], sessions: [], graph: { nodes: [], edges: [] }, recent: [], linking: [], away: [] });
    applyServer({ type: 'session-removed', id: 'a2' });
    // returning to A even after a restart that reloaded a2 as ended does not resurrect its tab
    applyState({ repo: repo('C:\\a'), tasks: [], records: [], sessions: [sA1, { ...sA2, state: 'ended' }], graph: { nodes: [], edges: [] }, recent: [], linking: [], away: [] });
    expect(getState().dock).toMatchObject({ tabs: ['a1'], active: 'a1' });
  });

  it('T-286: closeTab and applyState on phone stay inside the closed session section (project vs loose)', () => {
    stubPhone(true);
    const repo = { root: 'C:\\a', name: 'a', branch: 'main', config: {} } as unknown as RepoInfo;
    const p1 = session('running', 'p1');
    const l1 = { ...session('waiting', 'l1'), task: null, chat: true, loose: true };
    const p2 = { ...session('waiting', 'p2'), task: null, chat: true };
    const l2 = { ...session('running', 'l2'), task: null, chat: true, loose: true };
    const load = (sessions: SessionInfo[]) =>
      applyState({ repo, tasks: [], records: [], sessions, graph: { nodes: [], edges: [] }, recent: [], linking: [], away: [] });

    load([p1, l1, p2, l2]);
    openTab('p1');
    openTab('l1');
    openTab('p2');
    openTab('l2');

    // closing active project tab skips interleaved loose chat and picks the next project tab
    activateTab('p1');
    closeTab('p1');
    expect(getState().dock.active).toBe('p2');

    // closing active loose tab picks the remaining loose tab instead of a project tab
    activateTab('l1');
    closeTab('l1');
    expect(getState().dock.active).toBe('l2');

    // applyState dropping an ended project tab on phone stays on the remaining project tab, not a loose chat
    load([p1, l1, p2]);
    openTab('p1', false);
    openTab('l1', false);
    openTab('p2');
    load([p1, l1, { ...p2, state: 'ended' }]);
    expect(getState().dock).toMatchObject({ tabs: ['p1', 'l1'], active: 'p1' });
  });

  it('T-312: idle-asleep tabs survive tabDropped on desktop and phone and are opened by tabsToOpen', () => {
    const asleep = { ...session('ended', 'sleep-1'), end_reason: END_REASON_IDLE };
    expect(tabDropped(asleep, false)).toBe(false);
    expect(tabDropped(asleep, true)).toBe(false);
    expect(tabsToOpen([asleep, session('ended', 'fin-1')], [])).toEqual(['sleep-1']);

    // On phone, a sleeping tab stays open while a normal ended tab drops
    stubPhone(true);
    const load = (sessions: SessionInfo[]) =>
      applyState({ repo: null, tasks: [], records: [], sessions, graph: { nodes: [], edges: [] }, recent: [], linking: [], away: [] });
    load([session('waiting', 'sleep-1'), session('waiting', 'fin-1')]);
    openTab('sleep-1');
    openTab('fin-1');
    load([asleep, { ...session('ended', 'fin-1'), end_reason: 'exit' }]);
    expect(getState().dock.tabs).toEqual(['sleep-1']);
  });

  it('T-324: server session_order and WS session-order align dock.tabs, tabsToOpen and projectDocks with optimistic hold', () => {
    const repoA = { root: 'C:\\a', name: 'a', branch: 'main', config: {} } as unknown as RepoInfo;
    const repoB = { root: 'C:\\b', name: 'b', branch: 'main', config: {} } as unknown as RepoInfo;
    const p1 = { ...session('running', 'p1'), started: '2026-12-18T09:00:00Z' };
    const p2 = { ...session('waiting', 'p2'), task: null, chat: true, started: '2026-12-18T10:00:00Z' };
    const l1 = { ...session('waiting', 'l1'), task: null, chat: true, loose: true, started: '2026-12-18T09:30:00Z' };
    const l2 = { ...session('running', 'l2'), task: null, chat: true, loose: true, started: '2026-12-18T10:30:00Z' };

    expect(
      tabsToOpen([p1, l1, p2, l2], [], new Set(), repoA.root, {
        'c:\\a': ['p2', 'p1'],
        loose: ['l2', 'l1'],
      }),
    ).toEqual(['p2', 'p1', 'l2', 'l1']);

    applyState({
      repo: repoA,
      tasks: [],
      records: [],
      sessions: [p1, l1, p2, l2],
      graph: { nodes: [], edges: [] },
      recent: [],
      linking: [],
      away: [],
      session_order: { 'c:\\a': ['p2', 'p1'], loose: ['l2', 'l1'] },
    });
    openTab('p1');
    openTab('l1');
    openTab('p2');
    openTab('l2');
    expect(getState().dock.tabs).toEqual(['p2', 'p1', 'l2', 'l1']);

    // WS session-order delta reorders dock.tabs immediately when not held
    applyServer({ type: 'session-order', order: { 'c:\\a': ['p1', 'p2'], loose: ['l1', 'l2'] } });
    expect(getState().dock.tabs).toEqual(['p1', 'p2', 'l1', 'l2']);

    // While sessionOrderHold > 0, incoming stale state/deltas do not overwrite the optimistic order
    setState({ sessionOrderHold: 1 });
    applyServer({ type: 'session-order', order: { 'c:\\a': ['p2', 'p1'], loose: ['l2', 'l1'] } });
    expect(getState().dock.tabs).toEqual(['p1', 'p2', 'l1', 'l2']);
    setState({ sessionOrderHold: 0 });

    // Switching away and returning to repoA applies updated session_order to restored projectDocks tabs
    applyState({
      repo: repoB,
      tasks: [],
      records: [],
      sessions: [l1, l2],
      graph: { nodes: [], edges: [] },
      recent: [],
      linking: [],
      away: [],
      session_order: { 'c:\\a': ['p2', 'p1'], loose: ['l2', 'l1'] },
    });
    applyState({
      repo: repoA,
      tasks: [],
      records: [],
      sessions: [p1, l1, p2, l2],
      graph: { nodes: [], edges: [] },
      recent: [],
      linking: [],
      away: [],
      session_order: { 'c:\\a': ['p2', 'p1'], loose: ['l2', 'l1'] },
    });
    expect(getState().dock.tabs).toEqual(['p2', 'p1', 'l2', 'l1']);
  });
});

describe('the graph tab belongs to this device', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    resetStore();
  });

  it('keeps an existing graph view, hides it immediately, persists the choice and keeps sessions accessible', () => {
    const data = new Map([['qed.view', 'graph']]);
    vi.stubGlobal('localStorage', { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => data.set(k, v) });
    resetStore();
    expect(getState()).toMatchObject({ graphVisible: true, view: 'graph' });
    setGraphVisible(false);
    expect(getState()).toMatchObject({ graphVisible: false, view: 'board' });
    expect(data.get('qed.view')).toBe('board');
    data.set('qed.view', 'graph');
    resetStore();
    setView('graph');
    expect(getState()).toMatchObject({ graphVisible: false, view: 'board' });
    toggleSessions();
    setGraphVisible(true);
    setGraphVisible(false);
    resetStore();
    expect(getState()).toMatchObject({ graphVisible: false, view: 'sessions' });
    setGraphVisible(true);
    setView('graph');
    expect(getState().view).toBe('graph');
  });

  it('works on a clean installation and with storage denied for the current page', () => {
    vi.stubGlobal('localStorage', { getItem() { throw Error('denied'); }, setItem() { throw Error('denied'); } });
    resetStore();
    expect(getState()).toMatchObject({ graphVisible: true, view: 'board' });
    setView('graph');
    setGraphVisible(false);
    expect(getState()).toMatchObject({ graphVisible: false, view: 'board' });
  });
});
