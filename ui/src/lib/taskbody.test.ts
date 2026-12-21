import { describe, expect, it } from 'vitest';
import type { Task } from '@shared/api';
import { share } from './share';
import { BodyCache, keepBodies, withBody } from './taskbody';

const card = (id: string, o: Partial<Task> = {}): Task =>
  ({
    id,
    title: `Задача ${id}`,
    status: 'done',
    created: '2026-11-01T10:00:00+03:00',
    updated: '2026-11-02T10:00:00+03:00',
    parent: null,
    depends_on: [],
    related: [],
    tags: [],
    files: [],
    decisions: [],
    sessions: [],
    linked: true,
    merge: 'none',
    link_reasons: {},
    body: `## Задача\nтекст ${id}\n`,
    path: `/r/.qed/tasks/${id}.md`,
    ...o,
  }) as Task;
const cut = (t: Task): Task => ({ ...t, body: '', body_cut: true });

describe('T-227: bodies of closed cards', () => {
  it('withBody: the card whole, no body_cut left', () => {
    const t = withBody(cut(card('T-001')), 'тело');
    expect(t.body).toBe('тело');
    expect('body_cut' in t).toBe(false);
  });

  it('keepBodies: a card the board has whole of the same version stays whole and equal — share keeps the object', () => {
    const had = [card('T-001'), card('T-002')];
    const next = keepBodies(had, [cut(card('T-001')), cut(card('T-002', { updated: '2026-11-03T10:00:00+03:00' })), cut(card('T-003'))]);
    expect(next[0]).toEqual(had[0]);
    // a newer version: the state's cut card; one the board never had: cut
    expect(next[1].body_cut).toBe(true);
    expect(next[2].body_cut).toBe(true);
    const shared = share(had, next);
    expect(shared[0]).toBe(had[0]);
  });

  it('keepBodies: a state with no cut card is taken as it is; a cut card the board had cut stays cut', () => {
    const next = [card('T-001', { status: 'doing' })];
    expect(keepBodies([], next)).toBe(next);
    const c = cut(card('T-001'));
    expect(keepBodies([c], [cut(card('T-001'))])[0].body_cut).toBe(true);
  });

  it('BodyCache: the body of its project and version or a later one; the oldest go past the limit', () => {
    const cache = new BodyCache(2);
    cache.put('T-001', { root: '/r', updated: '2026-11-02T10:00:00+03:00', body: 'один' });
    expect(cache.take('/r', { id: 'T-001', updated: '2026-11-02T10:00:00+03:00' })).toBe('один');
    // the same moment written with another offset
    expect(cache.take('/r', { id: 'T-001', updated: '2026-11-02T07:00:00Z' })).toBe('один');
    expect(cache.take('/r', { id: 'T-001', updated: '2026-11-01T10:00:00+03:00' })).toBe('один');
    expect(cache.take('/r', { id: 'T-001', updated: '2026-11-03T10:00:00+03:00' })).toBeUndefined();
    expect(cache.take('/другой', { id: 'T-001', updated: '2026-11-02T10:00:00+03:00' })).toBeUndefined();
    cache.put('T-002', { root: '/r', updated: 'x', body: 'два' });
    cache.put('T-003', { root: '/r', updated: 'x', body: 'три' });
    expect(cache.take('/r', { id: 'T-001', updated: '2026-11-02T10:00:00+03:00' })).toBeUndefined();
    expect(cache.take('/r', { id: 'T-003', updated: 'x' })).toBe('три');
    expect(cache.take('/r', { id: 'T-003', updated: 'y' })).toBeUndefined();
  });

  it('T-282: withBody, keepBodies, and BodyCache.takeFull restore slimmed closed-card fields (files, link_reasons, builds_on)', () => {
    const full = card('T-001', {
      files: ['src/a.ts'],
      link_reasons: { 'T-002': 'причина' },
      builds_on: [{ decision: 'D-1', reason: 'опора' }],
    });
    const slimmed = cut({ ...full, files: [], link_reasons: {}, builds_on: [{ decision: 'D-1', reason: '' }] });
    const cache = new BodyCache();
    cache.put('T-001', {
      root: '/r',
      updated: full.updated,
      body: full.body,
      files: full.files,
      link_reasons: full.link_reasons,
      builds_on: full.builds_on,
    });
    const loaded = cache.takeFull('/r', slimmed)!;
    expect(withBody(slimmed, loaded)).toEqual(full);
    expect(keepBodies([full], [slimmed])[0]).toEqual(full);
  });
});
