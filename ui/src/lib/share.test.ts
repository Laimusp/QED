/** Structural sharing of the server's data (T-208, lib/share.ts): what equals the board's own stays the board's own. */
import { describe, expect, it } from 'vitest';
import { share, shareMap, shareSet } from './share';

const card = (id: string, title: string, tags: string[] = []) => ({ id, title, tags, merge: 'none', parent: null as string | null });

describe('share', () => {
  it('all equal — the old value itself, however deep', () => {
    const prev = { tasks: [card('T-001', 'а', ['x']), card('T-002', 'б')], n: 1, s: 'q', none: null };
    const next = JSON.parse(JSON.stringify(prev)) as typeof prev;
    expect(share(prev, next)).toBe(prev);
  });

  it('one card changed — a new list with the other cards as they were', () => {
    const prev = [card('T-001', 'а'), card('T-002', 'б'), card('T-003', 'в', ['x'])];
    const next = [card('T-001', 'а'), card('T-002', 'б2'), card('T-003', 'в', ['x'])];
    const out = share(prev, next);
    expect(out).not.toBe(prev);
    expect(out).toEqual(next);
    expect(out[0]).toBe(prev[0]);
    expect(out[1]).not.toBe(prev[1]);
    expect(out[2]).toBe(prev[2]);
    // inside the changed one, the equal parts are kept too
    expect(out[1].tags).toBe(prev[1].tags);
  });

  it('a card added in the middle or the order changed: matched by id, not by place', () => {
    const prev = [card('T-001', 'а'), card('T-003', 'в')];
    const next = [card('T-001', 'а'), card('T-002', 'б'), card('T-003', 'в')];
    const out = share(prev, next);
    expect(out[0]).toBe(prev[0]);
    expect(out[1]).toBe(next[1]);
    expect(out[2]).toBe(prev[1]);
    const swapped = share(prev, [card('T-003', 'в'), card('T-001', 'а')]);
    expect(swapped).not.toBe(prev);
    expect(swapped[0]).toBe(prev[1]);
    expect(swapped[1]).toBe(prev[0]);
  });

  it('sessions by session_id; a field gone or come — a new object; lists of plain values by place', () => {
    const s1 = { session_id: 'a', state: 'running', last_message: 'x' };
    const s2 = { session_id: 'b', state: 'waiting' };
    const out = share([s1, s2], [{ session_id: 'b', state: 'waiting' }, { session_id: 'a', state: 'running' }]);
    expect(out[0]).toBe(s2);
    expect(out[1]).not.toBe(s1);
    expect(out[1]).toEqual({ session_id: 'a', state: 'running' });
    expect(share(['a', 'b'], ['a', 'b'])).toEqual(['a', 'b']);
    const ab = ['a', 'b'];
    expect(share(ab, ['a', 'b'])).toBe(ab);
    expect(share(ab, ['a'])).toEqual(['a']);
    expect(share({ a: 1 }, { a: 1, b: undefined } as { a: number; b?: undefined })).toEqual({ a: 1, b: undefined });
    expect(share(null as null | { a: number }, { a: 1 })).toEqual({ a: 1 });
    expect(share({ a: 1 } as { a: number } | null, null)).toBeNull();
  });

  it('sets and maps: the same members — the old one; a map keeps its equal values', () => {
    const set = new Set(['T-001', 'T-002']);
    expect(shareSet(set, new Set(['T-002', 'T-001']))).toBe(set);
    expect(shareSet(set, new Set(['T-001']))).not.toBe(set);
    const r1 = { task: 'T-001', status: 'ok' };
    const map = new Map([['T-001', r1]]);
    expect(shareMap(map, new Map([['T-001', { task: 'T-001', status: 'ok' }]]))).toBe(map);
    const grown = shareMap(map, new Map([['T-001', { task: 'T-001', status: 'ok' }], ['T-002', { task: 'T-002', status: 'failed' }]]));
    expect(grown).not.toBe(map);
    expect(grown.get('T-001')).toBe(r1);
  });
});
