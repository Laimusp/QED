import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppState, SessionInfo } from '@shared/api';

// the board's own «show this terminal» (the tab and its xterm): xterm needs a DOM — the tab part is enough here
vi.mock('../actions', async () => {
  const store = await import('../store');
  return { showSession: vi.fn((id: string) => store.openTab(id)) };
});

import { showSession } from '../actions';
import { applyState, getState, resetStore, setSettingsOpen } from '../store';
import { openParam, openTarget, requestOpen, withoutOpen } from './open';

const session = (id: string): SessionInfo => ({
  session_id: id,
  task: 'T-001',
  state: 'waiting',
  started: '2026-10-23T18:00:00+03:00',
  updated: '2026-10-23T18:00:00+03:00',
  cwd: 'C:\\repo',
  cols: 120,
  rows: 30,
  worktree: false,
});
const app = (sessions: SessionInfo[]): AppState => ({ repo: null, tasks: [], records: [], sessions, graph: { nodes: [], edges: [] }, recent: [], linking: [], away: [] });
const ID = 'dddddddd-0000-4000-8000-000000500098';

describe('?open=<session> of a notification click', () => {
  it('the id of the address; anything that is not an id — null', () => {
    expect(openParam(`?open=${ID}`)).toBe(ID);
    expect(openParam(`?x=1&open=${ID}`)).toBe(ID);
    expect(openParam('?open=')).toBe(null);
    expect(openParam('?open=..%2F..%2Fetc')).toBe(null);
    expect(openParam('?open=<script>')).toBe(null);
    expect(openParam('')).toBe(null);
  });
  it('the address loses open= and keeps the rest', () => {
    expect(withoutOpen(`https://qed.example.com/?open=${ID}`)).toBe('/');
    expect(withoutOpen(`https://qed.example.com/?usage=high&open=${ID}#x`)).toBe('/?usage=high#x');
  });
  it('a session the server knows opens; one it forgot or that ended/closed is gone', () => {
    expect(openTarget(ID, [session(ID)])).toBe('open');
    expect(openTarget(ID, [session('other')])).toBe('missing');
    expect(openTarget(ID, [{ ...session(ID), state: 'ended', end_reason: 'killed' }])).toBe('missing');
    // a terminal of another project (T-030): the board goes to its project first
    expect(openTarget(ID, [session('other')], [session(ID)])).toBe('away');
  });
});

describe('opening it once the board has its state', () => {
  beforeEach(() => {
    resetStore();
    vi.mocked(showSession).mockClear();
  });
  afterEach(() => resetStore());

  it('asked before the state came — opens the terminal when it comes; the settings window gives way', () => {
    setSettingsOpen(true);
    requestOpen(ID);
    expect(showSession).not.toHaveBeenCalled();
    applyState(app([session(ID)]));
    expect(showSession).toHaveBeenCalledWith(ID);
    expect(getState().dock.tabs).toEqual([ID]);
    expect(getState().dock.active).toBe(ID);
    expect(getState().dock.open).toBe(true);
    expect(getState().settingsOpen).toBe(false);
  });

  it('the state is there already — at once, once', () => {
    applyState(app([session(ID)]));
    requestOpen(ID);
    applyState(app([session(ID)])); // a later state does not open it again
    expect(showSession).toHaveBeenCalledTimes(1);
  });

  it('a session the server no longer knows — a notice, no terminal', () => {
    applyState(app([session('other')]));
    requestOpen(ID);
    expect(showSession).not.toHaveBeenCalled();
    expect(getState().toasts.map((t) => t.message)).toEqual(['Эта сессия уже закрыта.']);
  });
});
