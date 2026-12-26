import { afterEach, describe, expect, it } from 'vitest';
import type { AppState, HelperInfo, SessionInfo } from '@shared/api';
import { applyServer, applyState, getState, resetStore, setHelperLimits, upsertHelper } from './store';

const base: AppState = { repo: null, tasks: [], records: [], sessions: [], graph: { nodes: [], edges: [] }, recent: [], linking: [], away: [] };
const codex = (state: HelperInfo['state'], extra: Partial<HelperInfo> = {}): HelperInfo => ({
  id: 'codex',
  state,
  enabled: true,
  version: '0.154.0',
  plan: 'plus',
  account: '',
  checked_at: null,
  ...extra,
});
const sess = (extra: Partial<SessionInfo> = {}): SessionInfo => ({
  session_id: 's1',
  task: 'T-006',
  state: 'running',
  started: '2026-12-26T12:00:00Z',
  updated: '2026-12-26T12:00:00Z',
  cwd: 'C:\\a',
  cols: 120,
  rows: 30,
  worktree: true,
  ...extra,
});

describe('the store keeps the other models and session review state (T-072, T-395)', () => {
  afterEach(() => resetStore());

  it('an older server sends no helpers: helpers stay null', () => {
    applyState(base);
    expect(getState().helpers).toBeNull();
  });

  it('session updates carry live review status (queued / running / cleared)', () => {
    applyState({ ...base, helpers: [codex('ready')], sessions: [sess({ review: { state: 'queued', agents: ['codex'] } })] });
    expect(getState().helpers?.map((h) => h.state)).toEqual(['ready']);
    expect(getState().sessions.find((s) => s.session_id === 's1')?.review).toEqual({ state: 'queued', agents: ['codex'] });
    applyServer({ type: 'session', session: sess({ state: 'background', review: { state: 'running', agents: ['codex', 'claude'] } }) });
    expect(getState().sessions.find((s) => s.session_id === 's1')?.review).toEqual({ state: 'running', agents: ['codex', 'claude'] });
    applyServer({ type: 'session', session: sess({ state: 'waiting' }) });
    expect(getState().sessions.find((s) => s.session_id === 's1')?.review).toBeUndefined();
  });

  it('WS `helpers` replaces the models; an answer of a REST call puts its model in place at once', () => {
    applyState({ ...base, helpers: [codex('off', { enabled: false })] });
    upsertHelper(codex('checking'));
    expect(getState().helpers?.[0].state).toBe('checking');
    applyServer({ type: 'helpers', helpers: [codex('ready'), { ...codex('off', { enabled: false }), id: 'antigravity' }] });
    expect(getState().helpers?.map((h) => `${h.id}:${h.state}`)).toEqual(['codex:ready', 'antigravity:off']);
  });

  it('limits: a push is fresh numbers; a failed read keeps the last ones and marks them old', () => {
    const limits = { helpers: [{ id: 'codex' as const, windows: [], fetched_at: null }] };
    applyServer({ type: 'helper-limits', limits });
    expect(getState().helperLimits).toBe(limits);
    expect(getState().helperLimitsDown).toBe(false);
    expect(getState().helperLimitsAt).toBeGreaterThan(0);
    setHelperLimits(null);
    expect(getState().helperLimits).toBe(limits);
    expect(getState().helperLimitsDown).toBe(true);
  });
});
