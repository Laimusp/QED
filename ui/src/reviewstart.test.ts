// T-114: «Второе мнение» shows the review starting from the press on — the server's answer takes seconds.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppState, HelperInfo, ReviewRun, Task } from '@shared/api';

vi.mock('./terminals', () => ({ terminals: { dims: () => ({ cols: 100, rows: 30 }), open: vi.fn(), claimFor: vi.fn() } }));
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
  return { ApiError, rest: { review: vi.fn() } };
});

import { startReview } from './actions';
import { ApiError, rest } from './api';
import { applyServer, applyState, getState, resetStore } from './store';

const task: Task = {
  id: 'T-006',
  title: 'Кэш ответов API',
  status: 'doing',
  created: '2026-10-30T10:00:00+03:00',
  updated: '2026-10-30T10:00:00+03:00',
  parent: null,
  depends_on: [],
  related: [],
  tags: [],
  files: [],
  decisions: [],
  sessions: [],
  linked: true,
  merge: 'none',
  body: '## Задача\nКэш ответов API\n',
  path: '',
};
const helper = (id: HelperInfo['id'], state: HelperInfo['state']): HelperInfo => ({ id, state, enabled: true, version: '1', plan: '', account: '', checked_at: null });
const base: AppState = { repo: null, tasks: [task], records: [], sessions: [], graph: { nodes: [], edges: [] }, recent: [], linking: [], away: [], helpers: [helper('codex', 'ready'), helper('antigravity', 'ready')] };
const first = (over: Partial<ReviewRun> = {}): ReviewRun => ({
  task: 'T-006',
  status: 'running',
  round: 1,
  kind: 'code',
  started: '2026-10-30T12:00:00+03:00',
  snapshot: '',
  base: '',
  helpers: [
    { id: 'codex', status: 'waiting' },
    { id: 'antigravity', status: 'waiting' },
  ],
  ...over,
});

/** A promise the test settles itself: what the server answers, and when. */
function answer<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const p = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  return { p, resolve, reject };
}

describe('«Второе мнение» answers the press at once (T-114)', () => {
  beforeEach(() => {
    resetStore();
    vi.mocked(rest.review).mockReset();
    applyState(base);
  });

  it('the review is starting before the server answers; its first state takes the place', async () => {
    const a = answer<ReviewRun>();
    vi.mocked(rest.review).mockReturnValue(a.p);
    const going = startReview('T-006');
    const shown = getState().reviews.get('T-006');
    expect(shown).toMatchObject({ status: 'running', snapshot: '', helpers: [{ id: 'codex', status: 'waiting' }, { id: 'antigravity', status: 'waiting' }] });
    a.resolve(first());
    expect(await going).toBe(true);
    expect(getState().reviews.get('T-006')?.started).toBe('2026-10-30T12:00:00+03:00');
  });

  it('a refusal brings back the review that was there, with the server’s lines in a toast', async () => {
    const old = first({ status: 'ok', snapshot: 's', ended: '2026-10-30T11:00:00+03:00', started: '2026-10-30T10:50:00+03:00' });
    applyServer({ type: 'review', task: 'T-006', review: old });
    vi.mocked(rest.review).mockRejectedValue(new ApiError(409, 'нет правок', ['T-006 «Кэш ответов API»: второе мнение не запущено — нет правок']));
    expect(await startReview('T-006')).toBe(false);
    expect(getState().reviews.get('T-006')).toBe(old);
    expect(getState().toasts.at(-1)?.message).toMatch(/нет правок/);
  });

  it('no review before and a refusal — none after', async () => {
    vi.mocked(rest.review).mockRejectedValue(new ApiError(409, 'нет моделей'));
    expect(await startReview('T-006')).toBe(false);
    expect(getState().reviews.has('T-006')).toBe(false);
  });

  it('the server’s states over WS while the press waits are never overwritten by the answer', async () => {
    const a = answer<ReviewRun>();
    vi.mocked(rest.review).mockReturnValue(a.p);
    const going = startReview('T-006');
    const further = first({ snapshot: 's', helpers: [{ id: 'codex', status: 'running', started: '2026-10-30T12:00:05+03:00' }, { id: 'antigravity', status: 'running', started: '2026-10-30T12:00:05+03:00' }] });
    applyServer({ type: 'review', task: 'T-006', review: further });
    a.resolve(first());
    await going;
    expect(getState().reviews.get('T-006')).toBe(further);
  });

  it('a refusal after the server’s state came over WS leaves that state', async () => {
    const a = answer<ReviewRun>();
    vi.mocked(rest.review).mockReturnValue(a.p);
    const going = startReview('T-006');
    const failed = first({ status: 'failed', reason: 'снимок правок не снят' });
    applyServer({ type: 'review', task: 'T-006', review: failed });
    a.reject(new ApiError(500, 'снимок правок не снят'));
    expect(await going).toBe(false);
    expect(getState().reviews.get('T-006')).toBe(failed);
  });

  it('T-203: pressed while Claude works — the order is shown at once; the board asks the server for after the work', async () => {
    const running = { session_id: 's-1', task: 'T-006', state: 'running' as const, started: '2026-10-30T12:00:00+03:00', updated: '2026-10-30T12:00:00+03:00', cwd: '', cols: 100, rows: 30, worktree: false };
    applyState({ ...base, sessions: [running] });
    const a = answer<ReviewRun>();
    vi.mocked(rest.review).mockReturnValue(a.p);
    const going = startReview('T-006');
    expect(getState().reviews.get('T-006')).toMatchObject({ status: 'queued', helpers: [{ id: 'codex', status: 'waiting' }, { id: 'antigravity', status: 'waiting' }] });
    expect(vi.mocked(rest.review).mock.calls[0]).toEqual(['T-006', undefined, true]);
    a.resolve(first({ status: 'queued' }));
    expect(await going).toBe(true);
    expect(getState().reviews.get('T-006')?.started).toBe('2026-10-30T12:00:00+03:00');
    // Claude offered to close the task: a press starts it now
    vi.mocked(rest.review).mockReset();
    resetStore();
    applyState({ ...base, sessions: [{ ...running, state: 'waiting', last_ask: 'Тебе: закрыть задачу — кнопка «Готово» на карточке или фраза «закрой задачу».' }] });
    const b = answer<ReviewRun>();
    vi.mocked(rest.review).mockReturnValue(b.p);
    const now = startReview('T-006');
    expect(getState().reviews.get('T-006')?.status).toBe('running');
    b.resolve(first());
    await now;
  });

  it('no model the board knows as usable — nothing is shown before the server says why', async () => {
    applyState({ ...base, helpers: [helper('codex', 'no-login')] });
    const a = answer<ReviewRun>();
    vi.mocked(rest.review).mockReturnValue(a.p);
    const going = startReview('T-006');
    expect(getState().reviews.has('T-006')).toBe(false);
    a.reject(new ApiError(409, 'нет моделей, готовых к работе'));
    await going;
  });
});
