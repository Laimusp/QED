// T-277: closing an ended tab forgets it on the server so other devices drop it too; dropped sessions cannot be reopened.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RepoInfo, SessionInfo } from '@shared/api';

vi.mock('./terminals', () => ({
  terminals: {
    dims: () => ({ cols: 100, rows: 30 }),
    open: vi.fn(),
    close: vi.fn(),
    claimFor: vi.fn(),
    has: () => false,
  },
}));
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
  return { ApiError, rest: { kill: vi.fn() }, ws: { send: vi.fn(() => false) } };
});

import { closeSessionTab, closeTabAsking, goToSession } from './actions';
import { ApiError, rest } from './api';
import { drafts } from './chat/store';
import { applyState, getState, openTab, resetStore } from './store';
import { terminals } from './terminals';

const repo = { root: 'C:/repo', name: 'repo', branch: 'main', config: {} } as unknown as RepoInfo;
const session = (id: string, state: SessionInfo['state'], extra: Partial<SessionInfo> = {}): SessionInfo => ({
  session_id: id,
  task: 'T-277',
  state,
  started: '2026-11-24T04:00:00+03:00',
  updated: '2026-11-24T04:05:00+03:00',
  cwd: 'C:/repo',
  cols: 120,
  rows: 30,
  worktree: false,
  ...extra,
});

const killed = vi.mocked(rest.kill);
const termClosed = vi.mocked(terminals.close);

describe('T-277: closeSessionTab & goToSession', () => {
  beforeEach(() => {
    resetStore();
    killed.mockReset();
    termClosed.mockReset();
  });

  it('closing an ended tab closes locally right away and tells the server to forget it', async () => {
    const s = session('s-ended', 'ended', { end_reason: 'prompt_input_exit' });
    applyState({ repo, tasks: [], records: [], sessions: [s], graph: { nodes: [], edges: [] }, recent: [], linking: [], away: [] });
    openTab('s-ended');
    killed.mockResolvedValueOnce({ session: s });
    await closeSessionTab('s-ended', false);
    expect(getState().dock.tabs).toEqual([]);
    expect(termClosed).toHaveBeenCalledWith('s-ended');
    expect(killed).toHaveBeenCalledWith('s-ended');
    expect(getState().toasts).toEqual([]);
  });

  it('closing an ended tab ignores 404 from the server silently (already forgotten)', async () => {
    const s = session('s-gone', 'crashed', { end_reason: 'exit 1' });
    applyState({ repo, tasks: [], records: [], sessions: [s], graph: { nodes: [], edges: [] }, recent: [], linking: [], away: [] });
    openTab('s-gone');
    killed.mockRejectedValueOnce(new ApiError(404, 'сессия не найдена — возможно, уже закрыта'));
    await closeSessionTab('s-gone', false);
    expect(getState().dock.tabs).toEqual([]);
    expect(termClosed).toHaveBeenCalledWith('s-gone');
    expect(getState().toasts).toEqual([]);
  });

  it('goToSession refuses a session that was killed instead of reopening a dead tab', async () => {
    const s = session('s-killed', 'ended', { end_reason: 'killed' });
    applyState({ repo, tasks: [], records: [], sessions: [s], graph: { nodes: [], edges: [] }, recent: [], linking: [], away: [] });
    expect(await goToSession('s-killed')).toBe(false);
    expect(getState().dock.tabs).toEqual([]);
    expect(getState().toasts.at(-1)?.message).toContain('уже закрыта');
  });

  it('T-281: closeTabAsking names the session agent (Codex / Antigravity / Claude Code) and forgets drafts', async () => {
    const prompts: string[] = [];
    vi.stubGlobal('window', { confirm: (msg: string) => { prompts.push(msg); return true; } });
    try {
      const codex = session('s-codex', 'waiting', { agent: 'codex', task: null });
      const agy = session('s-agy', 'running', { agent: 'antigravity', task: 'T-281' });
      const claude = session('s-claude', 'waiting', { task: 'T-281' });
      applyState({ repo, tasks: [], records: [], sessions: [codex, agy, claude], graph: { nodes: [], edges: [] }, recent: [], linking: [], away: [] });
      drafts.edit('s-codex', 'неотправленный черновик');
      killed.mockResolvedValue({ session: codex });
      await closeTabAsking('s-codex');
      await closeTabAsking('s-agy');
      await closeTabAsking('s-claude');
      expect(prompts).toEqual([
        'Остановить чат? Процесс Codex будет остановлен.',
        'Остановить сессию T-281? Процесс Antigravity будет остановлен.',
        'Остановить сессию T-281? Процесс Claude Code будет остановлен.',
      ]);
      expect(drafts.text('s-codex')).toBe('');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
