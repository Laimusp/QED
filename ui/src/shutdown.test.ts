import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppState, SessionInfo, SessionState } from '@shared/api';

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
  return { ApiError, rest: { health: vi.fn(), shutdown: vi.fn() } };
});

import { ApiError, rest } from './api';
import { OLD_SERVER_STOP, liveToClose, stopQuestion, stopServer } from './shutdown';
import { applyState, getState, resetStore, setConn, setSettingsOpen } from './store';

const health = vi.mocked(rest.health);
const shutdown = vi.mocked(rest.shutdown);
const session = (id: string, state: SessionState): SessionInfo => ({
  session_id: id,
  task: 'T-001',
  state,
  started: '2026-10-23T18:00:00+03:00',
  updated: '2026-10-23T18:00:00+03:00',
  cwd: 'C:\\repo',
  cols: 120,
  rows: 30,
  worktree: false,
});
const app = (sessions: SessionInfo[] = []): AppState => ({ repo: null, tasks: [], records: [], sessions, graph: { nodes: [], edges: [] }, recent: [], linking: [], away: [] });

describe('«Выключить сервер»', () => {
  beforeEach(() => {
    resetStore();
    health.mockReset();
    shutdown.mockReset();
  });
  afterEach(() => resetStore());

  it('the question names how many sessions close; none — no question', () => {
    expect(stopQuestion(0)).toBe(null);
    expect(stopQuestion(1)).toBe('Выключить сервер QED? 1 живая сессия закроется.');
    expect(stopQuestion(3)).toBe('Выключить сервер QED? 3 живые сессии закроются.');
    expect(stopQuestion(11)).toBe('Выключить сервер QED? 11 живых сессий закроются.');
    expect(stopQuestion(21)).toBe('Выключить сервер QED? 21 живая сессия закроется.');
  });

  it('the count is the server’s (every project); a server that cannot be asked — the board’s own (this project)', async () => {
    applyState(app([session('a', 'running'), session('b', 'waiting'), session('c', 'ended')]));
    health.mockResolvedValueOnce({ app: 'qed', version: '0.1.0', pid: 1, live: 5, waiting: 1 });
    expect(await liveToClose()).toBe(5);
    health.mockRejectedValueOnce(new ApiError(404, 'маршрут GET /api/health не найден'));
    expect(await liveToClose()).toBe(2);
    health.mockResolvedValueOnce({} as never); // an answer without the count
    expect(await liveToClose()).toBe(2);
  });

  it('accepted: the board gives way to «Сервер QED выключен», the settings window closes, no toast', async () => {
    setSettingsOpen(true);
    shutdown.mockResolvedValueOnce({ ok: true, live: 2 });
    expect(await stopServer()).toBe(null);
    expect(getState()).toMatchObject({ serverStopped: true, settingsOpen: false, toasts: [] });
  });

  it('409 — the server is stopping already (the tray, another board): the same outcome', async () => {
    shutdown.mockRejectedValueOnce(new ApiError(409, 'сервер уже выключается'));
    expect(await stopServer()).toBe(null);
    expect(getState().serverStopped).toBe(true);
  });

  it('an older server (404) and a server out of reach: the reason for the row and a toast that stays; the board stays', async () => {
    setSettingsOpen(true);
    shutdown.mockRejectedValueOnce(new ApiError(404, 'маршрут POST /api/shutdown не найден'));
    expect(await stopServer()).toBe(OLD_SERVER_STOP);
    shutdown.mockRejectedValueOnce(new ApiError(0, 'сервер недоступен (Failed to fetch)'));
    expect(await stopServer()).toBe('сервер недоступен (Failed to fetch)');
    const s = getState();
    expect(s.serverStopped).toBe(false);
    expect(s.settingsOpen).toBe(true);
    expect(s.toasts.map((t) => [t.level, t.message])).toEqual([
      ['error', `Сервер QED не выключен: ${OLD_SERVER_STOP}`],
      ['error', 'Сервер QED не выключен: сервер недоступен (Failed to fetch)'],
    ]);
  });
});

describe('the board comes back with the server', () => {
  beforeEach(() => resetStore());
  afterEach(() => resetStore());

  it('a `state` over the connection the stop went through keeps «выключен»; one over a later connection ends it', async () => {
    setConn('open');
    applyState(app([session('a', 'running')]));
    shutdown.mockResolvedValueOnce({ ok: true, live: 1 });
    await stopServer();
    applyState(app([session('a', 'ended')])); // the server still closing its sessions
    expect(getState().serverStopped).toBe(true);
    setConn('closed');
    setConn('connecting');
    expect(getState().serverStopped).toBe(true);
    setConn('open'); // the server started again
    expect(getState().serverStopped).toBe(true); // not before its first `state`
    applyState(app([session('a', 'ended')]));
    expect(getState().serverStopped).toBe(false);
  });

  it('asked while the connection was down: the first `state` of the next connection brings the board back', async () => {
    setConn('open');
    setConn('closed');
    shutdown.mockResolvedValueOnce({ ok: true, live: 0 });
    await stopServer();
    setConn('open');
    applyState(app());
    expect(getState().serverStopped).toBe(false);
  });
});
