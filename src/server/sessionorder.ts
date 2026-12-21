/**
 * `~/.qed/session-order.json` — the person's manual order of sessions per group (T-324, api.ts `SessionOrder`):
 * one set for every board of this server (PC, Mac, phone), next to `recent.json`. Written by the server only; a
 * missing, broken or hand-edited file never stops the board — what does not parse reads as an empty order.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  SESSION_ORDER_GROUP_MAX,
  SESSION_ORDER_LOOSE,
  type SessionOrder,
  type SessionOrderUpdate,
} from '../shared/api.js';
import { writeFileAtomic } from '../shared/store.js';
import { rootKey } from './state.js';

/** At most this many project groups stay in the file (`loose` is always kept). */
export const SESSION_ORDER_GROUPS_MAX = 100;

const empty = (): SessionOrder => ({});

/** The file next to the recent list: `recent.json` → `session-order.json`, a test's `<x>-recent.json` → `<x>-session-order.json`. */
export function sessionOrderNextTo(recentFile: string): string {
  const base = path.basename(recentFile, '.json');
  return path.join(
    path.dirname(recentFile),
    `${base.endsWith('recent') ? base.slice(0, -'recent'.length) : `${base}-`}session-order.json`,
  );
}

function absolute(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t && path.isAbsolute(t) ? path.resolve(t) : null;
}

/** Group key in `session-order.json`: `'loose'` for «Без проекта», `rootKey(root)` for a project. */
export function sessionGroupKey(group: string | null): string {
  return group === null ? SESSION_ORDER_LOOSE : rootKey(group);
}

function dedupeIds(list: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of list) {
    if (out.length >= SESSION_ORDER_GROUP_MAX) break;
    if (typeof v !== 'string') continue;
    const id = v.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/** Keeps `'loose'` and at most `SESSION_ORDER_GROUPS_MAX` project groups (most recently updated win). */
function trimGroups(entries: Array<[string, string[]]>): SessionOrder {
  const loose = entries.find(([k]) => k === SESSION_ORDER_LOOSE);
  const rest = entries.filter(([k]) => k !== SESSION_ORDER_LOOSE).slice(-SESSION_ORDER_GROUPS_MAX);
  const out: SessionOrder = {};
  for (const [k, ids] of rest) if (ids.length) out[k] = ids;
  if (loose && loose[1].length) out[SESSION_ORDER_LOOSE] = loose[1];
  return out;
}

/** The file's JSON as a `SessionOrder`: unknown keys, odd values, relative paths and duplicate ids skipped. */
export function orderFromRaw(raw: unknown): SessionOrder {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const merged = new Map<string, string[]>();
  for (const [k, v] of Object.entries(o)) {
    if (!Array.isArray(v)) continue;
    const key = k === SESSION_ORDER_LOOSE ? SESSION_ORDER_LOOSE : (() => {
      const p = absolute(k);
      return p ? rootKey(p) : null;
    })();
    if (!key) continue;
    const prev = merged.get(key) ?? [];
    const ids = dedupeIds([...prev, ...v]);
    if (ids.length) merged.set(key, ids);
  }
  return trimGroups([...merged.entries()]);
}

export function readSessionOrder(file: string): SessionOrder {
  try {
    return orderFromRaw(JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')));
  } catch {
    return empty();
  }
}

/** PATCH /api/session-order body checked: a refusal as a line for the person (→ 400), else what to apply. */
export function parseSessionOrderUpdate(body: unknown): SessionOrderUpdate | string {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'ожидался объект { group, ids }';
  const b = body as Record<string, unknown>;
  let group: string | null;
  if (b.group === null) {
    group = null;
  } else {
    const p = absolute(b.group);
    if (!p) return 'group — полный путь к папке проекта или null (без проекта)';
    group = p;
  }
  if (!Array.isArray(b.ids)) return 'ids — список номеров сессий';
  if (b.ids.length > SESSION_ORDER_GROUP_MAX) return `в группе не больше ${SESSION_ORDER_GROUP_MAX} сессий`;
  const ids: string[] = [];
  for (const v of b.ids) {
    if (typeof v !== 'string' || !v.trim()) return 'ids — непустые строки с номерами сессий';
    ids.push(v.trim());
  }
  return { group, ids };
}

/** Optional `index` / `order` fields of `POST /api/sessions/:id/move` (T-324): refusal string (→ 400), else parsed opts. */
export function parseMovePosition(body: Record<string, unknown>): { index?: number; order?: string[] } | string {
  const out: { index?: number; order?: string[] } = {};
  if (body.index !== undefined) {
    if (typeof body.index !== 'number' || !Number.isInteger(body.index) || body.index < 0 || body.index > SESSION_ORDER_GROUP_MAX) {
      return `index — целое число от 0 до ${SESSION_ORDER_GROUP_MAX}`;
    }
    out.index = body.index;
  }
  if (body.order !== undefined) {
    if (!Array.isArray(body.order)) return 'order — список номеров сессий';
    if (body.order.length > SESSION_ORDER_GROUP_MAX) return `в группе не больше ${SESSION_ORDER_GROUP_MAX} сессий`;
    const list: string[] = [];
    for (const v of body.order) {
      if (typeof v !== 'string' || !v.trim()) return 'order — непустые строки с номерами сессий';
      list.push(v.trim());
    }
    out.order = list;
  }
  return out;
}

/**
 * Replaces the order of `groupKey` with `ids`, keeping any unmentioned ids previously saved for `groupKey` at the end
 * so reordering visible sessions of an away project never drops its hidden idle-asleep sessions (T-312).
 */
export function applySessionOrderUpdate(prev: SessionOrder, groupKey: string, ids: readonly string[]): SessionOrder {
  const existing = prev[groupKey] ?? [];
  const nextIds = dedupeIds([...ids, ...existing]);
  const entries = Object.entries(prev).filter(([k]) => k !== groupKey);
  if (nextIds.length) entries.push([groupKey, nextIds]);
  return trimGroups(entries);
}

export interface MoveOrderOptions {
  index?: number;
  order?: readonly string[];
  /** existing visible/known ids in `toKey` in ascending `started` order, used when `order` is omitted */
  existingTo?: readonly string[];
  /** additional group key to strip `id` from (e.g. a superseded pending `info.move` target) */
  alsoFromKey?: string;
}

/**
 * Updates `SessionOrder` when chat `id` moves from `fromKey` to `toKey` (or repositions within a group):
 * removes `id` from `fromKey` (and optional `alsoFromKey`), then inserts `id` into `toKey` at `opts.order` / `opts.index`
 * (or appends at the end when omitted), preserving any unmentioned ids previously saved in `toKey`.
 */
export function applySessionMove(prev: SessionOrder, id: string, fromKey: string, toKey: string, opts: MoveOrderOptions = {}): SessionOrder {
  const entries = new Map<string, string[]>();
  for (const [k, list] of Object.entries(prev)) entries.set(k, list.slice());

  const strip = (key: string | undefined) => {
    if (!key || key === toKey) return;
    const list = entries.get(key);
    if (!list) return;
    const next = list.filter((x) => x !== id);
    if (next.length) entries.set(key, next);
    else entries.delete(key);
  };
  strip(fromKey);
  strip(opts.alsoFromKey);

  const prevTo = (entries.get(toKey) ?? []).filter((x) => x !== id);
  let target: string[];
  if (opts.order !== undefined) {
    const clean = dedupeIds(opts.order);
    if (!clean.includes(id)) {
      const at = opts.index !== undefined ? Math.max(0, Math.min(clean.length, opts.index)) : clean.length;
      clean.splice(at, 0, id);
    }
    target = dedupeIds([...clean, ...prevTo]);
  } else {
    const base = dedupeIds([...prevTo, ...(opts.existingTo ?? []).filter((x) => x !== id)]);
    const at = opts.index !== undefined ? Math.max(0, Math.min(base.length, opts.index)) : base.length;
    base.splice(at, 0, id);
    target = dedupeIds(base);
  }
  entries.delete(toKey);
  if (target.length) entries.set(toKey, target);
  return trimGroups([...entries.entries()]);
}

/** Removes `id` from every group that contains it (when a session is killed or closed with its task). */
export function removeFromSessionOrder(prev: SessionOrder, id: string): { next: SessionOrder; changed: boolean } {
  let changed = false;
  const out: SessionOrder = {};
  for (const [k, list] of Object.entries(prev)) {
    const filtered = list.filter((x) => x !== id);
    if (filtered.length !== list.length) changed = true;
    if (filtered.length) out[k] = filtered;
  }
  return { next: changed ? out : prev, changed };
}

/**
 * Drops long-gone session ids from one loaded group (`groupKey`), keeping every id in `keep` (live, idle-asleep,
 * recent tabs, pending moves into this group). Other groups are left untouched.
 */
export function pruneSessionOrderGroup(prev: SessionOrder, groupKey: string, keep: ReadonlySet<string>): { next: SessionOrder; changed: boolean } {
  const list = prev[groupKey];
  if (!list) return { next: prev, changed: false };
  const filtered = list.filter((id) => keep.has(id));
  if (filtered.length === list.length) return { next: prev, changed: false };
  const out: SessionOrder = {};
  for (const [k, v] of Object.entries(prev)) {
    if (k === groupKey) {
      if (filtered.length) out[k] = filtered;
    } else {
      out[k] = v;
    }
  }
  return { next: out, changed: true };
}

/**
 * `~/.qed/session-order.json` with an in-memory cache refreshed on mtime/size change (as `ProjectPrefsStore`).
 */
export class SessionOrderStore {
  private cache: { mtime: number; size: number; order: SessionOrder } | null = null;

  constructor(readonly file: string) {}

  get(): SessionOrder {
    let st: fs.Stats;
    try {
      st = fs.statSync(this.file);
    } catch {
      this.cache = null;
      return empty();
    }
    if (this.cache && this.cache.mtime === st.mtimeMs && this.cache.size === st.size) return this.cache.order;
    const order = readSessionOrder(this.file);
    this.cache = { mtime: st.mtimeMs, size: st.size, order };
    return order;
  }

  private write(next: SessionOrder): SessionOrder {
    writeFileAtomic(this.file, JSON.stringify(next, null, 2) + '\n');
    try {
      const st = fs.statSync(this.file);
      this.cache = { mtime: st.mtimeMs, size: st.size, order: next };
    } catch {
      this.cache = null;
    }
    return next;
  }

  update(groupKey: string, ids: readonly string[]): SessionOrder {
    return this.write(applySessionOrderUpdate(this.get(), groupKey, ids));
  }

  move(id: string, fromKey: string, toKey: string, opts?: MoveOrderOptions): SessionOrder {
    return this.write(applySessionMove(this.get(), id, fromKey, toKey, opts));
  }

  remove(id: string): { order: SessionOrder; changed: boolean } {
    const cur = this.get();
    const { next, changed } = removeFromSessionOrder(cur, id);
    if (!changed) return { order: cur, changed: false };
    return { order: this.write(next), changed: true };
  }

  pruneGroup(groupKey: string, keep: ReadonlySet<string>): { order: SessionOrder; changed: boolean } {
    const cur = this.get();
    const { next, changed } = pruneSessionOrderGroup(cur, groupKey, keep);
    if (!changed) return { order: cur, changed: false };
    return { order: this.write(next), changed: true };
  }
}
