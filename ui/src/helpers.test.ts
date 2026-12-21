import { afterEach, describe, expect, it } from 'vitest';
import type { AppState, HelperInfo, ReviewRun } from '@shared/api';
import { applyServer, applyState, getState, resetStore, setHelperLimits, upsertHelper } from './store';

const base: AppState = { repo: null, tasks: [], records: [], sessions: [], graph: { nodes: [], edges: [] }, recent: [], linking: [], away: [] };
const codex = (state: HelperInfo['state'], extra: Partial<HelperInfo> = {}): HelperInfo => ({ id: 'codex', state, enabled: true, version: '0.154.0', plan: 'plus', account: '', checked_at: null, ...extra });
const run = (task: string, status: ReviewRun['status']): ReviewRun => ({ task, status, round: 1, kind: 'code', started: '2026-10-26T12:00:00+03:00', snapshot: '', base: '', helpers: [] });

describe('the store keeps the second opinion and the other models (T-072)', () => {
  afterEach(() => resetStore());

  it('an older server sends neither: no models (the section and the button stay hidden), no reviews', () => {
    applyState(base);
    expect(getState().helpers).toBeNull();
    expect(getState().reviews.size).toBe(0);
  });

  it('the state brings the models and the reviews; a message changes or removes a review', () => {
    applyState({ ...base, helpers: [codex('ready')], reviews: [run('T-006', 'running')] });
    expect(getState().helpers?.map((h) => h.state)).toEqual(['ready']);
    expect(getState().reviews.get('T-006')?.status).toBe('running');
    applyServer({ type: 'review', task: 'T-006', review: run('T-006', 'ok') });
    applyServer({ type: 'review', task: 'T-002', review: run('T-002', 'running') });
    expect(getState().reviews.get('T-006')?.status).toBe('ok');
    applyServer({ type: 'review', task: 'T-006', review: null });
    expect([...getState().reviews.keys()]).toEqual(['T-002']);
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

  it('another project: its own reviews (task numbers repeat across projects)', () => {
    applyState({ ...base, repo: { root: 'C:\\a', name: 'a', branch: 'main', config: {} as never }, reviews: [run('T-006', 'running')] });
    applyState({ ...base, repo: { root: 'C:\\b', name: 'b', branch: 'main', config: {} as never } });
    expect(getState().reviews.size).toBe(0);
  });
});
