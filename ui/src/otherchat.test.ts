// T-214: Ctrl+W — a new chat of the other kind than Ctrl+Q and «+»: what the board asks the server for.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoardSettings, RepoInfo, SessionInfo, SettingsResponse } from '@shared/api';

vi.mock('./terminals', () => ({ terminals: { dims: () => ({ cols: 100, rows: 30 }), open: vi.fn(), claimFor: vi.fn(), has: () => false } }));
vi.mock('./api', () => {
  class ApiError extends Error {
    constructor(
      public readonly status: number,
      message: string,
      public readonly lines: string[] = [],
    ) {
      super(message);
    }
  }
  return { ApiError, rest: { spawn: vi.fn() } };
});

import { openChat, openOtherChat } from './actions';
import { ApiError, rest } from './api';
import { getState, resetStore, setState } from './store';

const ROOT = 'C:/repo';
const repo = { root: ROOT, name: 'repo', branch: 'main', config: {} } as unknown as RepoInfo;
const settings = (chat_loose: boolean): SettingsResponse => ({ settings: { chat_loose } as BoardSettings, inherited_effort: null }) as unknown as SettingsResponse;
const chat = (id: string, loose = false): SessionInfo => ({
  session_id: id,
  task: null,
  state: 'starting',
  started: '2026-11-09T10:00:01+03:00',
  updated: '2026-11-09T10:00:01+03:00',
  cwd: loose ? 'C:/Users/dev/.qed/chats' : ROOT,
  cols: 100,
  rows: 30,
  worktree: false,
  ...(loose ? { loose: true } : {}),
});

const spawned = vi.mocked(rest.spawn);

describe('T-214: Ctrl+W — the other kind of a new chat', () => {
  beforeEach(() => {
    resetStore();
    spawned.mockReset();
    setState({ repo });
  });

  it('Ctrl+Q opens chats without a project: Ctrl+Q leaves the place to the server, Ctrl+W asks for the open project', async () => {
    setState({ settings: settings(true) });
    spawned.mockResolvedValueOnce({ session: chat('s-1', true), created: true });
    await openChat();
    expect(spawned).toHaveBeenLastCalledWith({ task: null, cols: 100, rows: 30, repo: ROOT });
    spawned.mockResolvedValueOnce({ session: chat('s-2'), created: true });
    await openOtherChat();
    expect(spawned).toHaveBeenLastCalledWith({ task: null, cols: 100, rows: 30, loose: false, repo: ROOT });
    expect(getState().dock.active).toBe('s-2');
  });

  it('Ctrl+Q opens chats in the project: Ctrl+W asks for a chat without a project', async () => {
    setState({ settings: settings(false) });
    spawned.mockResolvedValueOnce({ session: chat('s-1', true), created: true });
    await openOtherChat();
    expect(spawned).toHaveBeenLastCalledWith({ task: null, cols: 100, rows: 30, loose: true, repo: ROOT });
  });

  it('settings not read yet count as «в проекте» — as the hint of «+» says', async () => {
    expect(getState().settings).toBe(null);
    spawned.mockResolvedValueOnce({ session: chat('s-1', true), created: true });
    await openOtherChat();
    expect(spawned).toHaveBeenLastCalledWith(expect.objectContaining({ loose: true }));
  });

  it('a chat with its first message stays in the project whatever is asked', async () => {
    spawned.mockResolvedValueOnce({ session: chat('s-1'), created: true });
    await openChat('/qed-release', true);
    expect(spawned).toHaveBeenLastCalledWith({ task: null, cols: 100, rows: 30, prompt: '/qed-release', loose: false, repo: ROOT });
  });

  it('no open project: the server’s refusal comes as a notice, nothing opens', async () => {
    setState({ repo: null, settings: settings(true) });
    spawned.mockRejectedValueOnce(new ApiError(400, 'проект не выбран — открой папку проекта'));
    await openOtherChat();
    expect(spawned).toHaveBeenLastCalledWith({ task: null, cols: 100, rows: 30, loose: false });
    expect(getState().toasts.at(-1)?.message).toContain('чат не открылся');
    expect(getState().dock.active).toBe(null);
  });

  it('T-304: explicit agent from right-click menu forwards agent to the server and opens its tab', async () => {
    setState({ settings: settings(false) });
    spawned.mockResolvedValueOnce({ session: { ...chat('s-3'), agent: 'codex' }, created: true });
    await openChat(undefined, undefined, 'codex');
    expect(spawned).toHaveBeenLastCalledWith({ task: null, cols: 100, rows: 30, agent: 'codex', repo: ROOT });
    expect(getState().dock.active).toBe('s-3');

    spawned.mockRejectedValueOnce(new ApiError(409, 'Antigravity недоступен для запуска на этом компьютере'));
    await openChat(undefined, undefined, 'antigravity');
    expect(spawned).toHaveBeenLastCalledWith({ task: null, cols: 100, rows: 30, agent: 'antigravity', repo: ROOT });
    expect(getState().toasts.at(-1)?.message).toContain('чат не открылся');
    expect(getState().dock.active).toBe('s-3');
  });
});
