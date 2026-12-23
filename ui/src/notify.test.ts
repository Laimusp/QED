import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionInfo, SessionState, Task } from '@shared/api';
import { appBadge, startNotifications, windowTitle } from './notify';
import { applyServer, applyState, ATTENTION_DELAY_MS, markServerStopped, resetStore } from './store';

const tick = () => new Promise((r) => setTimeout(r, 0));
const api = () => ({ setAppBadge: vi.fn(async (_n?: number) => {}), clearAppBadge: vi.fn(async () => {}) });

describe('windowTitle: «(N) QED · <проект>»', () => {
  it('the project names the window; N in front while sessions call; no project — «QED»', () => {
    expect(windowTitle(0, 'qed')).toBe('QED · qed');
    expect(windowTitle(2, 'shop-api')).toBe('(2) QED · shop-api');
    expect(windowTitle(0, null)).toBe('QED');
    expect(windowTitle(1, undefined)).toBe('(1) QED');
  });
});

describe('appBadge: the number on the taskbar button', () => {
  it('only on change; 0 clears it', () => {
    const a = api();
    const badge = appBadge(a);
    badge(0);
    badge(0);
    badge(2);
    badge(2);
    badge(3);
    badge(0);
    expect(a.clearAppBadge).toHaveBeenCalledTimes(2);
    expect(a.setAppBadge.mock.calls).toEqual([[2], [3]]);
  });

  // an unhandled rejection fails the whole run (vitest reports it as an error); plain functions, not vi.fn — a mock
  // subscribes to the promise it returns (`settledResults`), and the rejection would count as handled
  it('a browser without the API — nothing; a refusal (not an installed app) is swallowed and not retried', async () => {
    expect(() => appBadge(undefined)(3)).not.toThrow();
    expect(() => appBadge({})(3)).not.toThrow();
    const calls: string[] = [];
    const refusing = {
      setAppBadge: (n?: number) => (calls.push(`set ${n}`), Promise.reject(new DOMException('not allowed', 'NotAllowedError'))),
      clearAppBadge: () => (calls.push('clear'), Promise.reject(new Error('no'))),
    };
    const badge = appBadge(refusing);
    badge(1);
    badge(1);
    badge(0);
    await tick();
    expect(calls).toEqual(['set 1', 'clear']);
    const throwing = {
      setAppBadge: vi.fn(() => {
        throw new TypeError('Illegal invocation');
      }),
      clearAppBadge: vi.fn(async () => {}),
    };
    expect(() => appBadge(throwing)(1)).not.toThrow();
    await tick();
  });
});

describe('startNotifications: the badge follows «Ждут тебя · N»', () => {
  const session = (id: string, state: SessionState, task: string | null = 'T-001', chat?: boolean): SessionInfo => ({
    session_id: id,
    task,
    state,
    started: '2026-10-23T18:00:00+03:00',
    updated: '2026-10-23T18:00:00+03:00',
    cwd: 'C:\\repo',
    cols: 120,
    rows: 30,
    worktree: false,
    ...(chat ? { chat } : {}),
  });
  const push = (s: SessionInfo) => applyServer({ type: 'session', session: s });
  let badge: ReturnType<typeof api>;
  let stop: () => void;

  beforeEach(() => {
    vi.useFakeTimers();
    resetStore();
    badge = api();
    vi.stubGlobal('document', { title: '' });
    vi.stubGlobal('navigator', badge);
    stop = startNotifications();
  });
  afterEach(() => {
    stop();
    resetStore();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('waiting and needs_input sessions of tasks and board chats count, at once (no 2 s delay); others do not', () => {
    expect(badge.clearAppBadge).toHaveBeenCalledTimes(1); // the start syncs a badge left from before a reload
    push(session('a', 'running'));
    push(session('b', 'background'));
    expect(badge.setAppBadge).not.toHaveBeenCalled();
    push(session('a', 'waiting'));
    expect(badge.setAppBadge).toHaveBeenLastCalledWith(1);
    push(session('c', 'needs_input', 'T-002'));
    push(session('chat', 'waiting', null, true));
    push(session('outside', 'waiting', null)); // started outside QED: no tab on the board, no row in «Ждут тебя»
    expect(badge.setAppBadge.mock.calls).toEqual([[1], [2], [3]]);
    push(session('a', 'running'));
    push(session('c', 'ended', 'T-002'));
    push(session('chat', 'running', null, true));
    expect(badge.setAppBadge.mock.calls).toEqual([[1], [2], [3], [2], [1]]);
    expect(badge.clearAppBadge).toHaveBeenCalledTimes(2);
  });

  it('the server switched off from the board: no number on the button and none in the title', () => {
    push(session('a', 'needs_input'));
    expect(badge.setAppBadge).toHaveBeenLastCalledWith(1);
    expect(document.title).toBe('(1) QED');
    markServerStopped();
    expect(badge.clearAppBadge).toHaveBeenCalledTimes(2);
    expect(document.title).toBe('QED');
  });

  it('T-365: ожидание слияния и активная выкладка (и в других проектах) не ставят счётчик на кнопке и в заголовке окна', () => {
    const task: Task = {
      id: 'T-001',
      title: 'Очередь',
      status: 'done',
      created: '',
      updated: '',
      parent: null,
      depends_on: [],
      related: [],
      tags: [],
      files: [],
      decisions: [],
      sessions: [],
      linked: true,
      merge: 'waiting',
      body: '',
      path: '',
    };
    applyState({
      repo: null,
      tasks: [task],
      records: [],
      sessions: [session('a', 'waiting', 'T-001')],
      graph: { nodes: [], edges: [] },
      recent: [],
      linking: [],
      away: [{ ...session('b', 'waiting', 'T-002'), repo: 'C:\\other', repo_name: 'other', title: 'Другая', task_status: 'done', merge: 'waiting' }],
    });
    expect(badge.setAppBadge).not.toHaveBeenCalled();
    expect(document.title).toBe('QED');

    // active release stays silent (release before task avoids a flicker); failed release raises count to 1
    applyServer({ type: 'release', task: 'T-001', release: { task: 'T-001', status: 'running', started: '', base: 'a', head: 'b' } });
    applyServer({ type: 'task', task: { ...task, merge: 'none' } });
    expect(badge.setAppBadge).not.toHaveBeenCalled();
    expect(document.title).toBe('QED');

    applyServer({ type: 'release', task: 'T-001', release: { task: 'T-001', status: 'failed', started: '', base: 'a', head: 'b', reason: 'сбой' } });
    expect(badge.setAppBadge).toHaveBeenLastCalledWith(1);
    vi.advanceTimersByTime(ATTENTION_DELAY_MS);
    expect(document.title).toBe('(1) QED');
  });
});
