import { describe, expect, it } from 'vitest';
import { cardActions, type CardActionState } from './cardactions';

const base: CardActionState = { status: 'doing', linked: true, linking: false, mergePending: false, helpers: true, reviewGoing: false };

describe('menu of the right mouse button on a card', () => {
  it('in work: the panel row first, then pause and kind, close without a session; cancel and delete last and apart', () => {
    expect(cardActions(base)).toEqual(['open', 'review', 'done', 'sep', 'pause', 'kind', 'close', 'sep', 'drop', 'delete']);
  });

  it('in the queue: the session and «В работу» under it (T-213), then the text and the kind; no «Готово», no review, no pause', () => {
    expect(cardActions({ ...base, status: 'backlog' })).toEqual(['open', 'start', 'sep', 'edit', 'kind', 'sep', 'drop', 'delete']);
    expect(cardActions(base)).not.toContain('start');
  });

  it('no model connected: no «Второе мнение»', () => {
    expect(cardActions({ ...base, helpers: false })).toEqual(['open', 'done', 'sep', 'pause', 'kind', 'close', 'sep', 'drop', 'delete']);
  });

  it('offers each installed session agent in the queue; resumed cards also have the automatic open action', () => {
    const queued: CardActionState = { ...base, status: 'backlog', helpers: false, launchAgents: ['claude', 'codex'] };
    expect(cardActions(queued).slice(0, 4)).toEqual(['claude', 'codex', 'start', 'sep']);
    expect(cardActions({ ...queued, defaultAgent: 'codex' }).slice(0, 2)).toEqual(['codex', 'claude']);
    expect(cardActions({ ...queued, history: true }).slice(0, 5)).toEqual(['open', 'claude', 'codex', 'start', 'sep']);
    expect(cardActions({ ...queued, launchAgents: ['antigravity'] })[0]).toBe('antigravity');
    expect(cardActions({ ...queued, status: 'doing' })).not.toContain('codex');
  });

  it('the models look: «Остановить» in place of «Второе мнение» — in the queue too, as the review line of the panel', () => {
    expect(cardActions({ ...base, reviewGoing: true }).slice(0, 3)).toEqual(['open', 'stop-review', 'done']);
    expect(cardActions({ ...base, status: 'backlog', reviewGoing: true }).slice(0, 3)).toEqual(['open', 'start', 'stop-review']);
  });

  it('not linked and not searching: «Привязать»; a branch that did not merge: «Влить ветку» — in the order of ⋮', () => {
    expect(cardActions({ ...base, linked: false, mergePending: true })).toEqual(['open', 'review', 'done', 'sep', 'pause', 'link', 'merge', 'kind', 'close', 'sep', 'drop', 'delete']);
    expect(cardActions({ ...base, linked: false, linking: true })).not.toContain('link');
  });

  it('a deferred task in the queue: «Не запускать по времени» after the kind; in work it waits for no time (T-202)', () => {
    expect(cardActions({ ...base, status: 'backlog', deferred: true })).toEqual(['open', 'start', 'sep', 'edit', 'kind', 'undefer', 'sep', 'drop', 'delete']);
    expect(cardActions({ ...base, deferred: true })).not.toContain('undefer');
  });

  it('a closed or cancelled task has no menu', () => {
    expect(cardActions({ ...base, status: 'done' })).toEqual([]);
    expect(cardActions({ ...base, status: 'dropped', mergePending: true })).toEqual([]);
  });
});
