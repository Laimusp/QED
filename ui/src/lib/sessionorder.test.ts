import { describe, expect, it } from 'vitest';
import { SESSION_ORDER_LOOSE, type SessionInfo, type SessionOrder } from '@shared/api';
import { NO_SESSION_ORDER, applyOrderUpdate, orderGroupKey, orderListFor, orderTabs, sessionOrderOf, sortByOrder } from './sessionorder';

const A = 'C:\\Users\\dev\\qed';
const B = 'C:\\Users\\dev\\shop-api';

const sess = (id: string, started: string, loose = false): Pick<SessionInfo, 'loose' | 'started'> => ({
  started,
  ...(loose ? { loose: true } : {}),
});

describe('sessionorder.ts (T-324): server order parsing, sorting and tab alignment', () => {
  it('sessionOrderOf defensively filters malformed payloads and duplicates', () => {
    expect(sessionOrderOf(undefined)).toBe(NO_SESSION_ORDER);
    expect(sessionOrderOf(null)).toBe(NO_SESSION_ORDER);
    expect(sessionOrderOf([])).toBe(NO_SESSION_ORDER);
    expect(sessionOrderOf({ loose: ['a', '', 1, 'a', 'b'], '': ['x'], bad: 'no', empty: [] })).toEqual({
      loose: ['a', 'b'],
    });
  });

  it('orderListFor resolves loose and case-blind Windows project keys', () => {
    const order: SessionOrder = {
      [SESSION_ORDER_LOOSE]: ['l2', 'l1'],
      'c:\\users\\dev\\qed': ['a2', 'a1'],
    };
    expect(orderGroupKey(null)).toBe(SESSION_ORDER_LOOSE);
    expect(orderListFor(order, null)).toEqual(['l2', 'l1']);
    expect(orderListFor(order, A)).toEqual(['a2', 'a1']);
    expect(orderListFor(order, 'C:/Users/DEV/qed/')).toEqual(['a2', 'a1']);
    expect(orderListFor(order, B)).toEqual([]);
  });

  it('sortByOrder puts mentioned ids in saved order and appends unmentioned in ascending started order', () => {
    const items = [
      { id: 'new2', started: '2026-12-18T12:00:00Z' },
      { id: 's1', started: '2026-12-18T09:00:00Z' },
      { id: 'new1', started: '2026-12-18T11:00:00Z' },
      { id: 's2', started: '2026-12-18T10:00:00Z' },
    ];
    expect(sortByOrder(items, (x) => x.id, (x) => x.started, ['s2', 's1']).map((x) => x.id)).toEqual(['s2', 's1', 'new1', 'new2']);
    expect(sortByOrder(items, (x) => x.id, (x) => x.started, []).map((x) => x.id)).toEqual(['s1', 's2', 'new1', 'new2']);
  });

  it('applyOrderUpdate replaces visible order while keeping previously saved hidden ids at the end', () => {
    const prev: SessionOrder = { 'c:\\users\\dev\\qed': ['a1', 'a-sleep', 'a2'], [SESSION_ORDER_LOOSE]: ['l1'] };
    const next = applyOrderUpdate(prev, { group: A, ids: ['a2', 'a1'] });
    expect(next['c:\\users\\dev\\qed']).toEqual(['a2', 'a1', 'a-sleep']);
    expect(next[SESSION_ORDER_LOOSE]).toEqual(['l1']);
  });

  it('orderTabs puts project tabs first and loose tabs second, each sorted by server order', () => {
    const byId = new Map<string, Pick<SessionInfo, 'loose' | 'started'>>([
      ['p1', sess('p1', '2026-12-18T09:00:00Z')],
      ['p2', sess('p2', '2026-12-18T10:00:00Z')],
      ['p3', sess('p3', '2026-12-18T11:00:00Z')],
      ['l1', sess('l1', '2026-12-18T09:30:00Z', true)],
      ['l2', sess('l2', '2026-12-18T10:30:00Z', true)],
    ]);
    const order: SessionOrder = {
      'c:\\users\\dev\\qed': ['p2', 'p1'],
      [SESSION_ORDER_LOOSE]: ['l2', 'l1'],
    };
    expect(orderTabs(['p1', 'l1', 'p3', 'p2', 'l2'], byId, A, order)).toEqual(['p2', 'p1', 'p3', 'l2', 'l1']);
    // without saved order and without loose chats, preserves existing tab order
    expect(orderTabs(['p2', 'p1'], byId, A, {})).toEqual(['p2', 'p1']);
  });
});
