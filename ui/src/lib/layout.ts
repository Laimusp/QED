/** Domain model of the task network. Geometry lives in network.ts and needs no task bodies or titles. */
import type { GraphEdgeKind, TaskStatus } from '@shared/api';
import { settledConflicts } from '@shared/basis';

export type EdgeKind = GraphEdgeKind | 'builds_on' | 'conflict';

export interface LayoutTask {
  id: string;
  status: TaskStatus;
  parent: string | null;
  depends_on: readonly string[];
  related: readonly string[];
  builds_on?: readonly { decision: string }[];
  link_conflicts?: readonly { decision: string }[];
}

export interface LayoutRecord {
  id: string;
  task: string;
  status?: string;
  supersedes?: readonly string[];
  revises?: readonly string[];
}

export interface LayoutInput {
  tasks: readonly LayoutTask[];
  /** «решения»: the task’s own records and the ones it uses */
  records?: readonly LayoutRecord[];
  /** closed and dropped tasks too */
  showClosed?: boolean;
  /** always visible together with its «входит в» chain: the selected task */
  keep?: string | null;
}

export interface Pair {
  /** `a|b`, a before b by id */
  key: string;
  /** base and continuation: the direction of the strongest structural kind (a drawn-only pair: as first listed) */
  up: string;
  down: string;
  /** kinds the `down` card owns (subtask, waiting task, record, the card listing «связана с»), in KIND_ORDER */
  kinds: EdgeKind[];
  /** kinds the `up` card owns — the pair seen from the other side: a parent waiting for its subtask, «связана с» both ways */
  back: EdgeKind[];
  /** parent / depends_on / decision: shapes the layout */
  structural: boolean;
  /** the task that waits here for a task still open (both open — it holds the start, SPEC §«Карточка задачи»): the arrow's end */
  wait: string | null;
  /** the same structural kind both ways, or a back edge in a cycle: drawn as «по кругу» */
  loop: boolean;
}

export interface Pt {
  x: number;
  y: number;
}

/** Kinds of one pair in the order of «Связи» (src/context/common.ts KIND_ORDER), then the record ones. */
export const KIND_ORDER: readonly EdgeKind[] = ['parent', 'depends_on', 'related', 'decision', 'supersedes', 'conflict', 'builds_on'];
const STRENGTH: Partial<Record<EdgeKind, number>> = { parent: 0, depends_on: 1, decision: 2 };
export const isOpen = (s: TaskStatus): boolean => s === 'doing' || s === 'backlog';

/** Ids in reading order: T-9 before T-10; anything else as plain strings. */
export function cmpId(a: string, b: string): number {
  const ma = /^([A-Za-z]+)-(\d+)$/.exec(a);
  const mb = /^([A-Za-z]+)-(\d+)$/.exec(b);
  if (ma && mb && ma[1] === mb[1]) {
    const d = Number(ma[2]) - Number(mb[2]);
    if (d) return d;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

export const pairKey = (a: string, b: string): string => (cmpId(a, b) <= 0 ? `${a}|${b}` : `${b}|${a}`);

function push<K, V>(m: Map<K, V[]>, k: K, v: V): void {
  const arr = m.get(k);
  if (arr) arr.push(v);
  else m.set(k, [v]);
}

/** In the open view include the parent chains and immediate dependencies; `keep` is shown with its «входит в» chain whatever its status. */
export function visibleTasks(tasks: readonly LayoutTask[], showClosed: boolean, keep?: string | null): Set<string> {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  if (showClosed) return new Set(byId.keys());
  const out = new Set<string>();
  // tasks whose whole «входит в» chain is in `out` already: a walk up stops there, so a long chain costs O(n), not
  // O(n²) (T-150: 5000 in a row took 1.5 s). Not `out` itself: a task added as a dependency has its chain not walked
  const chained = new Set<string>();
  const chain = (id: string) => {
    // `seen` stops a «входит в» cycle of hand-edited cards
    const seen = new Set<string>();
    for (let p: string | null = id; p !== null && byId.has(p) && !seen.has(p) && !chained.has(p); p = byId.get(p)!.parent ?? null) {
      seen.add(p);
      out.add(p);
    }
    for (const p of seen) chained.add(p);
  };
  for (const t of byId.values()) {
    if (!isOpen(t.status)) continue;
    chain(t.id);
    for (const d of t.depends_on) if (byId.has(d)) out.add(d);
  }
  if (keep && byId.has(keep)) chain(keep);
  return out;
}

export function taskNetwork(input: LayoutInput) {
  const byId = new Map(input.tasks.map((t) => [t.id, t]));
  const tasks = [...byId.values()].sort((a, b) => cmpId(a.id, b.id));
  const visible = visibleTasks(tasks, input.showClosed ?? true, input.keep);
  const records = new Map((input.records ?? []).filter((r) => byId.has(r.task) && !byId.has(r.id)).map((r) => [
    r.id, { id: r.id, task: r.task, status: r.status ?? 'accepted', supersedes: r.supersedes ?? [], revises: r.revises ?? [] },
  ]));
  for (const r of records.values()) if (visible.has(r.task)) visible.add(r.id);
  // ---- pairs: every link with the card that owns it (`target` ← `owner`)
  interface Entry {
    kind: EdgeKind;
    owner: string;
    target: string;
  }
  const entries = new Map<string, Entry[]>();
  const add = (target: string, owner: string, kind: EdgeKind) => {
    if (target === owner || !visible.has(target) || !visible.has(owner)) return;
    const key = pairKey(target, owner);
    if (entries.get(key)?.some((e) => e.kind === kind && e.owner === owner)) return;
    push(entries, key, { kind, owner, target });
  };
  // task links point to tasks only: a record number in a card is a hand edit, not a link
  for (const t of tasks) {
    if (t.parent && byId.has(t.parent)) add(t.parent, t.id, 'parent');
    for (const d of t.depends_on) if (byId.has(d)) add(d, t.id, 'depends_on');
  }
  for (const t of tasks) for (const r of t.related) if (byId.has(r)) add(r, t.id, 'related');

  if (records.size) {
    for (const t of tasks) {
      if (!visible.has(t.id)) continue;
      const settled = settledConflicts(t, records);
      for (const b of t.builds_on ?? []) {
        if (!records.has(b.decision)) continue;
        visible.add(b.decision);
        add(b.decision, t.id, 'builds_on');
      }
      for (const c of t.link_conflicts ?? []) {
        if (!records.has(c.decision) || Object.hasOwn(settled, c.decision)) continue;
        visible.add(c.decision);
        add(c.decision, t.id, 'conflict');
      }
    }
    for (const id of [...records.keys()].sort(cmpId)) {
      const r = records.get(id)!;
      add(r.task, id, 'decision');
      for (const old of r.supersedes) if (records.has(old)) add(old, id, 'supersedes');
    }
  }

  const pairs: Pair[] = [];
  for (const [key, es] of entries) {
    // the strongest structural kind sets the direction; a drawn-only pair keeps the first one listed
    let lead = es[0];
    for (const e of es) {
      const s = STRENGTH[e.kind];
      const top = STRENGTH[lead.kind];
      if (s !== undefined && (top === undefined || s < top)) lead = e;
    }
    const up = lead.target;
    const down = lead.owner;
    const fwd = new Set(es.filter((e) => e.owner === down).map((e) => e.kind));
    const back = new Set(es.filter((e) => e.owner === up).map((e) => e.kind));
    const loop = [...fwd].some((k) => STRENGTH[k] !== undefined && back.has(k));
    // «зависит от» between two open tasks: the waiting one gets the arrow
    const waits = es.filter((e) => e.kind === 'depends_on' && isOpen(byId.get(e.owner)!.status) && isOpen(byId.get(e.target)!.status));
    pairs.push({
      key,
      up,
      down,
      kinds: KIND_ORDER.filter((k) => fwd.has(k)),
      back: KIND_ORDER.filter((k) => back.has(k)),
      structural: es.some((e) => STRENGTH[e.kind] !== undefined),
      wait: !loop && waits.length === 1 ? waits[0].owner : null,
      loop,
    });
  }

  // Records follow the tasks, even if their identifiers sort first. They have no influence on the task layout.
  const ids = [...visible].sort((a, b) => Number(records.has(a)) - Number(records.has(b)) || cmpId(a, b));
  markCycles(ids, pairs);
  const index = new Map(ids.map((id, i) => [id, i]));
  const degree = ids.map(() => 0);
  const edges = pairs.map((p) => {
    const a = index.get(p.up)!;
    const b = index.get(p.down)!;
    degree[a]++;
    degree[b]++;
    return { a, b, pair: p };
  });
  // Status, live sessions, task text and search never reheat the layout.
  const taskCount = ids.filter((id) => !records.has(id)).length;
  const owners = ids.slice(taskCount).map((id) => index.get(records.get(id)!.task));
  const links = [];
  for (const { a, b, pair } of edges) {
    if (a < taskCount && b < taskCount) links.push([a, b, pair.structural]);
    // The open filter may hide the owner of a referenced decision. Keep it with a task using it.
    if (a >= taskCount && b < taskCount) owners[a - taskCount] ??= b;
  }
  const key = JSON.stringify({ ids, links, owners });
  return { ids, index, degree, edges, key, taskCount };
}

export type TaskNetwork = ReturnType<typeof taskNetwork>;

/** Iterative DFS, including components without a root and very deep chains. */
function markCycles(order: string[], pairs: Pair[]) {
  const outs = new Map(order.map((id) => [id, [] as Pair[]]));
  const incoming = new Set<string>();
  for (const p of pairs) {
    if (!p.structural) continue;
    outs.get(p.up)!.push(p);
    incoming.add(p.down);
  }
  for (const ls of outs.values()) ls.sort((a, b) => cmpId(a.down, b.down));
  const state = new Map<string, 1 | 2>();
  const dfs = (start: string) => {
    state.set(start, 1);
    const stack: { v: string; i: number }[] = [{ v: start, i: 0 }];
    while (stack.length) {
      const top = stack[stack.length - 1];
      const ls = outs.get(top.v)!;
      if (top.i < ls.length) {
        const l = ls[top.i++];
        const s = state.get(l.down);
        if (s === 1) {
          l.loop = true;
          l.wait = null;
        } else if (s === undefined) {
          state.set(l.down, 1);
          stack.push({ v: l.down, i: 0 });
        }
      } else {
        state.set(top.v, 2);
        stack.pop();
      }
    }
  };
  for (const v of order) if (!incoming.has(v) && !state.has(v)) dfs(v);
  for (const v of order) if (!state.has(v)) dfs(v);
}
