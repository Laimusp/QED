import { describe, expect, it } from 'vitest';
import type { Task } from '@shared/api';
import { COLUMN_ORDERS, DEFAULT_ORDERS, ORDER_DEFAULT, orderTitle, parseOrders, sortColumn, taskNumber, type ColumnOrder } from './order';

function task(id: string, updated: string): Task {
  return {
    id,
    title: `Задача ${id}`,
    status: 'backlog',
    created: '2026-10-20T10:00:00+03:00',
    updated,
    parent: null,
    depends_on: [],
    related: [],
    tags: [],
    files: [],
    decisions: [],
    sessions: [],
    linked: true,
    merge: 'none',
    body: '## Задача\nтекст\n',
    path: '',
  };
}

const ids = (list: Task[]) => list.map((t) => t.id);
const sorted = (list: Task[], order: ColumnOrder, moving: (t: Task) => boolean = () => false) => ids(sortColumn(list, order, moving));

// T-012 changed last, T-100 first; numbers on purpose not in the order of their changes
const column = [
  task('T-007', '2026-10-23T12:00:00+03:00'),
  task('T-100', '2026-10-21T09:00:00+03:00'),
  task('T-012', '2026-10-23T18:30:00+03:00'),
  task('T-099', '2026-10-22T15:00:00+03:00'),
];

describe('column order', () => {
  it('by default the latest change first — the board as it was before the choice', () => {
    expect(ORDER_DEFAULT).toBe('new');
    expect(sorted(column, ORDER_DEFAULT)).toEqual(['T-012', 'T-007', 'T-099', 'T-100']);
  });

  it('by time the other way: the oldest change first', () => {
    expect(sorted(column, 'old')).toEqual(['T-100', 'T-099', 'T-007', 'T-012']);
  });

  it('by number as numbers, not as text: T-1000 is larger than T-999', () => {
    const list = [...column, task('T-1000', '2026-10-20T10:00:00+03:00'), task('T-999', '2026-10-20T10:00:00+03:00')];
    expect(sorted(list, 'num-desc')).toEqual(['T-1000', 'T-999', 'T-100', 'T-099', 'T-012', 'T-007']);
    expect(sorted(list, 'num-asc')).toEqual(['T-007', 'T-012', 'T-099', 'T-100', 'T-999', 'T-1000']);
  });

  it('times in other time zones compare as moments, not as text', () => {
    // 10:00+03:00 is 07:00 UTC — earlier than 08:00Z, though its text is «larger»
    const list = [task('T-001', '2026-10-23T10:00:00+03:00'), task('T-002', '2026-10-23T08:00:00Z')];
    expect(sorted(list, 'new')).toEqual(['T-002', 'T-001']);
    expect(sorted(list, 'old')).toEqual(['T-001', 'T-002']);
  });

  it('cards changed in the same second: by number the same way round', () => {
    const same = '2026-10-23T18:00:00+03:00';
    const list = [task('T-033', same), task('T-035', same), task('T-034', same)];
    expect(sorted(list, 'new')).toEqual(['T-035', 'T-034', 'T-033']);
    expect(sorted(list, 'old')).toEqual(['T-033', 'T-034', 'T-035']);
  });

  it('a time that does not parse and an id not of the form T-NNN go last either way round', () => {
    const list = [task('T-002', 'вчера'), task('T-001', '2026-10-21T10:00:00+03:00'), task('T-003', '2026-10-22T10:00:00+03:00'), task('X-9', '2026-10-23T10:00:00+03:00')];
    expect(sorted(list, 'new')).toEqual(['X-9', 'T-003', 'T-001', 'T-002']);
    expect(sorted(list, 'old')).toEqual(['T-001', 'T-003', 'X-9', 'T-002']);
    expect(sorted(list, 'num-desc')).toEqual(['T-003', 'T-002', 'T-001', 'X-9']);
    expect(sorted(list, 'num-asc')).toEqual(['T-001', 'T-002', 'T-003', 'X-9']);
  });

  it('a dropped card waiting for the server already stands where its move will put it', () => {
    const moving = (t: Task) => t.id === 'T-100';
    expect(sorted(column, 'new', moving)[0]).toBe('T-100'); // the move is the latest change
    expect(sorted(column, 'old', moving).at(-1)).toBe('T-100');
    expect(sorted(column, 'num-desc', moving)).toEqual(['T-100', 'T-099', 'T-012', 'T-007']); // the number does not move
    expect(sorted(column, 'num-asc', moving)).toEqual(['T-007', 'T-012', 'T-099', 'T-100']);
  });

  it('leaves the given list as it was', () => {
    const before = ids(column);
    sortColumn(column, 'num-asc');
    expect(ids(column)).toEqual(before);
  });

  it('task numbers', () => {
    expect(taskNumber('T-036')).toBe(36);
    expect(taskNumber('T-1000')).toBe(1000);
    expect(taskNumber('T-')).toBeNull();
    expect(taskNumber('D-2026-10-23-T020')).toBeNull();
  });
});

describe('column orders kept by the browser', () => {
  it('nothing kept, broken or foreign — every column in the default order', () => {
    for (const raw of [null, '', '{', '[]', '"new"', 'null', '42']) expect(parseOrders(raw)).toEqual(DEFAULT_ORDERS);
  });

  it('known choices taken, unknown values and keys dropped', () => {
    expect(parseOrders('{"done":"num-desc","doing":"old","backlog":"by-title","dropped":7,"__proto__":"num-asc","extra":"new"}')).toEqual({
      backlog: 'new',
      doing: 'old',
      done: 'num-desc',
      dropped: 'new',
    });
  });

  it('every order survives the round trip', () => {
    for (const o of COLUMN_ORDERS) {
      const all = { backlog: o, doing: o, done: o, dropped: o };
      expect(parseOrders(JSON.stringify(all))).toEqual(all);
    }
  });
});

describe('order names', () => {
  it('the head button says by what and which cards come first', () => {
    expect(orderTitle('new')).toBe('Порядок карточек: по времени изменения, сначала новые');
    expect(orderTitle('num-asc')).toBe('Порядок карточек: по номеру задачи, сначала меньшие');
  });
});
