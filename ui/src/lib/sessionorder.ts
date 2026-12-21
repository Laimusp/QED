/**
 * Pure helpers for the server-backed manual session order (T-324, `~/.qed/session-order.json`):
 * parses `AppState.session_order`, resolves a group's id list, sorts sessions/tabs with unmentioned
 * items appended in ascending `started` order, and computes optimistic updates while PATCH is in flight.
 */
import { SESSION_ORDER_LOOSE, type SessionInfo, type SessionOrder, type SessionOrderUpdate } from '@shared/api';

/** Leaf-module copy of `projectKey` (projects.ts) so sessionorder.ts has zero circular imports. */
function normKey(root: string | null | undefined): string {
  if (!root) return '';
  const p = root.replace(/[\\/]+$/, '');
  return /^[A-Za-z]:|\\/.test(root) ? p.replace(/\//g, '\\').toLowerCase() : p;
}

export const NO_SESSION_ORDER: SessionOrder = {};

/** Defensive read of `AppState.session_order` (older servers omit it). */
export function sessionOrderOf(v: unknown): SessionOrder {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return NO_SESSION_ORDER;
  const out: SessionOrder = {};
  for (const [k, raw] of Object.entries(v as Record<string, unknown>)) {
    if (!k || !Array.isArray(raw)) continue;
    const seen = new Set<string>();
    const ids: string[] = [];
    for (const x of raw) {
      if (typeof x !== 'string' || !x || seen.has(x)) continue;
      seen.add(x);
      ids.push(x);
    }
    if (ids.length) out[k] = ids;
  }
  return out;
}

/** Group key matching the server's `session-order.json`: `'loose'` for «Без проекта», `projectKey(root)` for a project. */
export function orderGroupKey(root: string | null | undefined): string {
  if (root === null) return SESSION_ORDER_LOOSE;
  return normKey(root);
}

/** Saved id order for a group (`null` — «Без проекта», string — project root); empty when none saved. */
export function orderListFor(order: SessionOrder | undefined, root: string | null | undefined): readonly string[] {
  if (!order) return [];
  if (root === null) return order[SESSION_ORDER_LOOSE] ?? [];
  const k = normKey(root);
  if (!k) return [];
  if (order[k]) return order[k];
  for (const [key, ids] of Object.entries(order)) {
    if (key !== SESSION_ORDER_LOOSE && normKey(key) === k) return ids;
  }
  return [];
}

/**
 * Sorts `items` by `saved` (mentioned ids first in `saved` order), then unmentioned items in ascending `started`
 * order (ties preserve original order).
 */
export function sortByOrder<T>(
  items: readonly T[],
  getId: (item: T) => string,
  getStarted: (item: T) => string | undefined,
  saved: readonly string[],
): T[] {
  if (items.length <= 1) return items.slice();
  const rank = new Map<string, number>();
  for (let i = 0; i < saved.length; i++) if (!rank.has(saved[i])) rank.set(saved[i], i);
  const indexed = items.map((item, idx) => ({
    item,
    idx,
    rank: rank.get(getId(item)),
    at: Date.parse(getStarted(item) ?? '') || 0,
  }));
  indexed.sort((a, b) => {
    if (a.rank !== undefined && b.rank !== undefined) return a.rank - b.rank;
    if (a.rank !== undefined) return -1;
    if (b.rank !== undefined) return 1;
    if (a.at !== b.at) return a.at - b.at;
    return a.idx - b.idx;
  });
  return indexed.map((x) => x.item);
}

/**
 * Optimistic `SessionOrder` update matching the server's `applySessionOrderUpdate`: places `u.ids` first
 * (deduplicated) and keeps any previously saved unmentioned ids at the end.
 */
export function applyOrderUpdate(prev: SessionOrder, u: SessionOrderUpdate): SessionOrder {
  const key = u.group === null ? SESSION_ORDER_LOOSE : normKey(u.group);
  if (!key) return prev;
  const existing = orderListFor(prev, u.group);
  const seen = new Set<string>();
  const nextIds: string[] = [];
  for (const id of [...u.ids, ...existing]) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    nextIds.push(id);
  }
  const out: SessionOrder = {};
  for (const [k, v] of Object.entries(prev)) {
    const same = key === SESSION_ORDER_LOOSE ? k === SESSION_ORDER_LOOSE : k !== SESSION_ORDER_LOOSE && normKey(k) === key;
    if (!same) out[k] = v;
  }
  if (nextIds.length) out[key] = nextIds;
  return out;
}

/**
 * Orders `dock.tabs` according to the server `SessionOrder`:
 * project tabs first (ordered by `order[repoRoot]`), then loose chat tabs (ordered by `order['loose']`).
 * When a section has no saved order, preserves its existing order among unmentioned tabs so interactive tab opens stay stable;
 * when a section has a saved order, mentioned ids come in saved order and unmentioned ids follow in ascending `started` order.
 */
export function orderTabs(
  tabs: readonly string[],
  byId: ReadonlyMap<string, Pick<SessionInfo, 'loose' | 'started'>>,
  repoRoot: string | null | undefined,
  order: SessionOrder | undefined,
): string[] {
  if (tabs.length <= 1) return tabs.slice();
  const savedProj = orderListFor(order, repoRoot);
  const savedLoose = orderListFor(order, null);
  const hasLoose = tabs.some((id) => byId.get(id)?.loose === true);
  // nothing saved for either group and no loose/project mixing to separate: keep existing tab order untouched
  if (!savedProj.length && !savedLoose.length && !hasLoose) return tabs.slice();
  const proj: string[] = [];
  const loose: string[] = [];
  for (const id of tabs) {
    if (byId.get(id)?.loose === true) loose.push(id);
    else proj.push(id);
  }
  const sortSection = (ids: string[], saved: readonly string[]): string[] =>
    saved.length ? sortByOrder(ids, (id) => id, (id) => byId.get(id)?.started, saved) : ids;
  return [...sortSection(proj, savedProj), ...sortSection(loose, savedLoose)];
}
