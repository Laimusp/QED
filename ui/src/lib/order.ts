/**
 * Order of the cards in a board column (ui/design/card-order.md): by the time of the card's last change (`updated` — the time a
 * card shows while no session of it is live) or by the task number, either way round. One choice per column, kept by
 * the browser (`localStorage`, store.ts) and nowhere else: it is how this board shows the tasks, not a fact about them.
 */
import type { Task, TaskStatus } from '@shared/api';

export type ColumnOrder = 'new' | 'old' | 'num-desc' | 'num-asc';
export type OrderBy = 'time' | 'number';
export type ColumnOrders = Record<TaskStatus, ColumnOrder>;

/** Menu order. */
export const COLUMN_ORDERS: readonly ColumnOrder[] = ['new', 'old', 'num-desc', 'num-asc'];
/** The board's order before there was a choice: the latest change first. */
export const ORDER_DEFAULT: ColumnOrder = 'new';
export const DEFAULT_ORDERS: ColumnOrders = { backlog: ORDER_DEFAULT, doing: ORDER_DEFAULT, done: ORDER_DEFAULT, dropped: ORDER_DEFAULT };

export const ORDER_BY: Record<ColumnOrder, OrderBy> = { new: 'time', old: 'time', 'num-desc': 'number', 'num-asc': 'number' };
/** Descending: the newest change, the largest number first. */
export const ORDER_DESC: Record<ColumnOrder, boolean> = { new: true, old: false, 'num-desc': true, 'num-asc': false };

/** Menu groups: what the column is sorted by. */
export const ORDER_GROUP_LABEL: Record<OrderBy, string> = { time: 'По времени изменения', number: 'По номеру задачи' };
/** Menu items: which cards come first (the group says by what). */
export const ORDER_LABEL: Record<ColumnOrder, string> = {
  new: 'Сначала новые',
  old: 'Сначала старые',
  'num-desc': 'Сначала большие',
  'num-asc': 'Сначала меньшие',
};

/** The head button's name and tooltip: «Порядок карточек: по времени изменения, сначала новые». */
export function orderTitle(order: ColumnOrder): string {
  return `Порядок карточек: ${ORDER_GROUP_LABEL[ORDER_BY[order]].toLowerCase()}, ${ORDER_LABEL[order].toLowerCase()}`;
}

/** What the browser keeps (JSON `{status: order}`) back as the choices; anything else — the default, never a throw. */
export function parseOrders(raw: string | null): ColumnOrders {
  const out: ColumnOrders = { ...DEFAULT_ORDERS };
  if (!raw) return out;
  let saved: unknown;
  try {
    saved = JSON.parse(raw);
  } catch {
    return out;
  }
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return out;
  for (const status of Object.keys(out) as TaskStatus[]) {
    const o = (saved as Record<string, unknown>)[status];
    if (typeof o === 'string' && (COLUMN_ORDERS as readonly string[]).includes(o)) out[status] = o as ColumnOrder;
  }
  return out;
}

/** T-036 → 36; an id not of the form T-NNN → null. */
export function taskNumber(id: string): number | null {
  const m = /^T-(\d+)$/.exec(id);
  return m ? Number(m[1]) : null;
}

/**
 * A column's cards in `order` (a new array). `moving` — a card dropped into this column whose move the server has not
 * confirmed yet: the move will be its latest change, so the card already stands where that puts it (on top of «сначала
 * новые», at the bottom of «сначала старые») and does not jump again when the answer comes. A time that does not parse
 * and an id not of the form T-NNN go last whichever way round. Ties: by number the same way round (two cards changed
 * within one second — the newer task first in «сначала новые»), then by id.
 */
export function sortColumn(tasks: readonly Task[], order: ColumnOrder, moving: (t: Task) => boolean = () => false): Task[] {
  const desc = ORDER_DESC[order];
  const byTime = ORDER_BY[order] === 'time';
  return tasks
    .map((t) => ({ t, time: byTime ? (moving(t) ? Infinity : timeOf(t.updated)) : null, num: taskNumber(t.id) }))
    .sort((a, b) => compare(a.time, b.time, desc) || compare(a.num, b.num, desc) || (a.t.id < b.t.id ? -1 : a.t.id > b.t.id ? 1 : 0))
    .map((k) => k.t);
}

function timeOf(iso: string | undefined): number | null {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? t : null;
}

/** Known values before unknown ones whichever way round; then ascending or descending. */
function compare(a: number | null, b: number | null, desc: boolean): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return desc ? b - a : a - b;
}
