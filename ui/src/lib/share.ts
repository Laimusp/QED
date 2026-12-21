/**
 * Structural sharing of the server's data (T-208): a full state comes often — after every batch of file events (T-080),
 * on each connection — and mostly says what the board knows already. Taken as it is, every card, session and record is
 * a new object: every component that shows one draws again, the whole board on each state (~50 ms of a phone's frame
 * at CPU ×4, a terminal repainted). `share` keeps the board's own object wherever the new one is equal, so a state that
 * changes one card redraws that card.
 */

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The key an item of a list is matched by: a card, a record, a session, a node of the graph; null — by place. */
function keyOf(v: unknown): string | null {
  if (!isObject(v)) return null;
  if (typeof v.session_id === 'string') return `s:${v.session_id}`;
  if (typeof v.id === 'string') return `i:${v.id}`;
  return null;
}

/**
 * `next` with every part equal to the same part of `prev` taken from `prev` (JSON values: objects, arrays, strings,
 * numbers, booleans, null); `prev` itself when all of it is equal. Items of a list are matched by their id (`id`,
 * `session_id`) when they have one — a card added in the middle keeps the cards after it — else by place.
 */
export function share<T>(prev: T, next: T): T {
  if (Object.is(prev, next)) return prev;
  if (Array.isArray(prev) && Array.isArray(next)) return shareList(prev, next) as T;
  if (isObject(prev) && isObject(next)) return shareObject(prev, next) as T;
  return next;
}

function shareList(prev: readonly unknown[], next: readonly unknown[]): readonly unknown[] {
  let byKey: Map<string, unknown> | null = null;
  let same = prev.length === next.length;
  const out = new Array<unknown>(next.length);
  for (let i = 0; i < next.length; i++) {
    const n = next[i];
    const k = keyOf(n);
    let p: unknown = prev[i];
    if (k !== null && keyOf(p) !== k) {
      byKey ??= new Map(prev.map((x) => [keyOf(x) ?? '', x]));
      p = byKey.get(k);
    }
    const v = p === undefined ? n : share(p, n);
    out[i] = v;
    if (v !== prev[i]) same = false;
  }
  return same ? prev : out;
}

function shareObject(prev: Record<string, unknown>, next: Record<string, unknown>): Record<string, unknown> {
  const keys = Object.keys(next);
  let same = keys.length === Object.keys(prev).length;
  const out: Record<string, unknown> = {};
  for (const k of keys) {
    const v = Object.hasOwn(prev, k) ? share(prev[k], next[k]) : next[k];
    out[k] = v;
    if (v !== prev[k] || !Object.hasOwn(prev, k)) same = false;
  }
  return same ? prev : out;
}

/** The same members: `prev` kept. */
export function shareSet<T>(prev: ReadonlySet<T>, next: ReadonlySet<T>): ReadonlySet<T> {
  if (prev.size !== next.size) return next;
  for (const x of next) if (!prev.has(x)) return next;
  return prev;
}

/** The same keys with equal values: `prev` kept; otherwise `next` with each value equal to the old one taken from `prev`. */
export function shareMap<K, V>(prev: ReadonlyMap<K, V>, next: ReadonlyMap<K, V>): ReadonlyMap<K, V> {
  let same = prev.size === next.size;
  const out = new Map<K, V>();
  for (const [k, v] of next) {
    const old = prev.get(k);
    const kept = prev.has(k) ? share(old as V, v) : v;
    out.set(k, kept);
    if (kept !== old || !prev.has(k)) same = false;
  }
  return same ? prev : out;
}
