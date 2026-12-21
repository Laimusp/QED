/**
 * Layout of the task graph «ветками» (SPEC §«Интерфейс», ui/DESIGN.md §«Раскладка и компоненты» `Graph`). Pure functions, no DOM.
 *
 * - Visible: open tasks and the closed ones an open task stands on — its «входит в» chain up and the tasks it waits
 *   for. A visible parent with hidden closed subtasks gets a stand-in plate («ещё N закрытых подзадач»).
 * - Pairs: one link per pair of plates, each kind with the card that owns it. The strongest structural kind (parent >
 *   depends_on > decision) gives the direction base → continuation: parent → subtask, the awaited task → the waiting
 *   one, a task → its record. «Связана с» and «заменяет» never shape the layout — they are only drawn.
 * - Branch = connected component by structural links, laid out left to right: column = longest path from the sources
 *   (cycles broken by a DFS in id order); rows by contours of a spanning tree where every plate hangs on its strongest
 *   link (the Reingold–Tilford idea, per column). Branches stack top to bottom — the ones with a task in work first —
 *   and tasks without a branch fill a grid of fixed width below them.
 * - Order is by id everywhere and nothing is kept between runs: the same cards give the same picture. A new task in
 *   the queue without links goes to the end of the grid and moves nothing (with closed tasks shown, their rows may go
 *   one row down); a new subtask in a branch moves only that branch and pushes the branches below it down. A single
 *   task that gets its first subtask becomes a branch, branches join, a status changes, a hidden task gets selected —
 *   those rearrange plates, and the view flies them over.
 * - Iterative walks only: a chain of thousands of tasks does not overflow the stack.
 */
import type { GraphEdgeKind, TaskStatus } from '@shared/api';

export const PLATE = {
  /** task plate, scene px */
  w: 240,
  h: 64,
  /** a record plate and the stand-in for hidden closed subtasks */
  smallH: 32,
  /** between columns: room for the curves */
  colGap: 72,
  /** between plates of one column */
  rowGap: 12,
  /** between branches */
  branchGap: 40,
  /** last branch → grid of single tasks */
  zoneGap: 48,
  /** between grid cells */
  cellGap: 16,
  /** grid width in plates: fixed, so a new task or a wider branch never reflows the grid */
  cols: 6,
  /** a long tree link's lane through the columns it crosses */
  lane: 4,
  /** a cross link keeps this far from plates and lanes in the columns it crosses */
  clearance: 6,
} as const;

export interface LayoutTask {
  id: string;
  status: TaskStatus;
  parent: string | null;
  depends_on: readonly string[];
  related: readonly string[];
}

export interface LayoutRecord {
  id: string;
  task: string;
}

export interface LayoutInput {
  tasks: readonly LayoutTask[];
  /** «решения»: record plates, each hangs on its task */
  records?: readonly LayoutRecord[];
  /** «заменяет» between records: new → old */
  supersedes?: readonly { from: string; to: string }[];
  /** closed and dropped tasks too */
  showClosed?: boolean;
  /** always visible together with its «входит в» chain: the selected task */
  keep?: string | null;
}

/** `more` — the stand-in plate for a parent's hidden closed subtasks. */
export type PlateKind = 'task' | 'record' | 'more';

export interface Plate {
  id: string;
  kind: PlateKind;
  /** top-left corner and size, scene px */
  x: number;
  y: number;
  w: number;
  h: number;
  /** `more`: whose subtasks it stands for, and their ids */
  of?: string;
  hidden?: string[];
}

export interface Pair {
  /** `a|b`, a before b by id */
  key: string;
  /** base and continuation: the direction of the strongest structural kind (a drawn-only pair: as first listed) */
  up: string;
  down: string;
  /** kinds the `down` card owns (subtask, waiting task, record, the card listing «связана с»), in KIND_ORDER */
  kinds: GraphEdgeKind[];
  /** kinds the `up` card owns — the pair seen from the other side: a parent waiting for its subtask, «связана с» both ways */
  back: GraphEdgeKind[];
  /** parent / depends_on / decision: shapes the layout */
  structural: boolean;
  /** the task that waits here for a task still open (both open — it holds the start, SPEC §«Карточка задачи»): the arrow's end */
  wait: string | null;
  /** the same structural kind both ways, or a link turned over to break a cycle: drawn as «по кругу» */
  loop: boolean;
}

export interface Pt {
  x: number;
  y: number;
}

/**
 * The way of a link from plate `from` to plate `to`, scene px.
 * - `h`: `points` = [out, (in, out) for every column crossed, in]; curves with horizontal tangents between columns,
 *   straight runs inside the crossed ones;
 * - `v`: one curve from the bottom of one plate to the top of the other (the same column, nothing in between);
 * - `side`: one curve bulging to the right of both plates (the same column, plates in between).
 */
export interface Route {
  from: string;
  to: string;
  shape: 'h' | 'v' | 'side';
  points: Pt[];
}

export interface GraphLayout {
  plates: Map<string, Plate>;
  pairs: Pair[];
  /** ways of the structural pairs, by pair key; the others are routed by `routeBetween` when drawn */
  routes: Map<string, Route>;
  /** closed tasks the filter hides (the button «закрытые · N»); 0 — nothing to show */
  hiddenClosed: number;
  width: number;
  height: number;
}

/** Kinds of one pair in the order of «Связи» (src/context/common.ts KIND_ORDER), then the record ones. */
export const KIND_ORDER: readonly GraphEdgeKind[] = ['parent', 'depends_on', 'related', 'decision', 'supersedes'];
const STRENGTH: Partial<Record<GraphEdgeKind, number>> = { parent: 0, depends_on: 1, decision: 2 };
const STATUS_RANK: Record<TaskStatus, number> = { doing: 0, backlog: 1, done: 2, dropped: 3 };
const KIND_RANK: Record<PlateKind, number> = { task: 0, more: 1, record: 2 };

export const isOpen = (s: TaskStatus): boolean => s === 'doing' || s === 'backlog';
export const moreId = (parent: string): string => `${parent}#more`;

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

/** What the filter shows (see the file header); `keep` is shown with its «входит в» chain whatever its status. */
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

/** Tasks linked to `id` (any kind, either direction) that have no plate — told in words, not drawn. */
export function hiddenLinks(tasks: readonly LayoutTask[], plates: ReadonlyMap<string, Plate>, id: string): number {
  const ids = new Set(tasks.map((t) => t.id));
  const other = new Set<string>();
  for (const t of tasks) {
    if (t.id === id) {
      if (t.parent) other.add(t.parent);
      for (const x of [...t.depends_on, ...t.related]) other.add(x);
    } else if (t.parent === id || t.depends_on.includes(id) || t.related.includes(id)) other.add(t.id);
  }
  let n = 0;
  for (const o of other) if (o !== id && ids.has(o) && !plates.has(o)) n++;
  return n;
}

interface Node {
  id: string;
  kind: PlateKind;
  h: number;
  /** status rank of the task (of the owner for records and stand-ins) */
  rank: number;
  of?: string;
  hidden?: string[];
}

interface Link {
  key: string;
  up: string;
  down: string;
  strength: number;
}

export function layoutGraph(input: LayoutInput): GraphLayout {
  const byId = new Map(input.tasks.map((t) => [t.id, t]));
  const tasks = [...byId.values()].sort((a, b) => cmpId(a.id, b.id));
  const showClosed = input.showClosed ?? false;
  const vis = visibleTasks(tasks, showClosed, input.keep);
  const hiddenClosed = byId.size - visibleTasks(tasks, false).size;

  // ---- plates
  const nodes = new Map<string, Node>();
  for (const t of tasks) if (vis.has(t.id)) nodes.set(t.id, { id: t.id, kind: 'task', h: PLATE.h, rank: STATUS_RANK[t.status] ?? 3 });
  if (!showClosed) {
    const hidden = new Map<string, string[]>();
    for (const t of tasks) if (t.parent && t.parent !== t.id && vis.has(t.parent) && !vis.has(t.id)) push(hidden, t.parent, t.id);
    for (const [p, ids] of hidden) nodes.set(moreId(p), { id: moreId(p), kind: 'more', h: PLATE.smallH, rank: nodes.get(p)!.rank, of: p, hidden: ids });
  }
  const records = [...(input.records ?? [])].sort((a, b) => cmpId(a.id, b.id));
  for (const r of records) {
    const owner = nodes.get(r.task);
    if (owner?.kind === 'task' && !nodes.has(r.id)) nodes.set(r.id, { id: r.id, kind: 'record', h: PLATE.smallH, rank: owner.rank });
  }

  // ---- pairs: every link with the card that owns it (`target` ← `owner`)
  interface Entry {
    kind: GraphEdgeKind;
    owner: string;
    target: string;
  }
  const entries = new Map<string, Entry[]>();
  const add = (target: string, owner: string, kind: GraphEdgeKind) => {
    if (target === owner || !nodes.has(target) || !nodes.has(owner)) return;
    const key = pairKey(target, owner);
    if (entries.get(key)?.some((e) => e.kind === kind && e.owner === owner)) return;
    push(entries, key, { kind, owner, target });
  };
  // task links point to tasks only: a record number in a card is a hand edit, not a link
  for (const t of tasks) {
    if (t.parent && byId.has(t.parent)) add(t.parent, t.id, 'parent');
    for (const d of t.depends_on) if (byId.has(d)) add(d, t.id, 'depends_on');
  }
  for (const n of nodes.values()) if (n.kind === 'more') add(n.of!, n.id, 'parent');
  for (const r of records) if (nodes.get(r.id)?.kind === 'record') add(r.task, r.id, 'decision');
  for (const t of tasks) for (const r of t.related) if (byId.has(r)) add(r, t.id, 'related');
  const isRecord = (id: string) => nodes.get(id)?.kind === 'record';
  const sup = [...(input.supersedes ?? [])].sort((a, b) => cmpId(a.from, b.from) || cmpId(a.to, b.to));
  for (const s of sup) if (isRecord(s.from) && isRecord(s.to)) add(s.to, s.from, 'supersedes');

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

  // ---- branches: components by structural pairs (union-find)
  const root = new Map<string, string>();
  for (const id of nodes.keys()) root.set(id, id);
  const find = (x: string): string => {
    let r = x;
    while (root.get(r) !== r) r = root.get(r)!;
    while (root.get(x) !== r) {
      const next = root.get(x)!;
      root.set(x, r);
      x = next;
    }
    return r;
  };
  const links: Link[] = [];
  for (const p of pairs) {
    if (!p.structural) continue;
    const strength = Math.min(...[...p.kinds, ...p.back].map((k) => STRENGTH[k] ?? Infinity));
    links.push({ key: p.key, up: p.up, down: p.down, strength });
    const a = find(p.up);
    const b = find(p.down);
    if (a !== b) root.set(a, b);
  }
  const comps = new Map<string, string[]>();
  for (const id of [...nodes.keys()].sort(cmpId)) push(comps, find(id), id);
  const linksOf = new Map<string, Link[]>();
  for (const l of links) push(linksOf, find(l.up), l);

  interface Branch {
    rank: number;
    /** the smallest task number: branches of one status go by it */
    first: string;
    at: Map<string, Pt>;
    routes: Map<string, Route>;
    reversed: Set<string>;
    height: number;
  }
  const branches: Branch[] = [];
  const singles: string[] = [];
  for (const [r, ids] of comps) {
    if (ids.length === 1) {
      singles.push(ids[0]);
      continue;
    }
    let rank = Infinity;
    let first: string | null = null;
    for (const id of ids) {
      const n = nodes.get(id)!;
      if (n.kind !== 'task') continue;
      rank = Math.min(rank, n.rank);
      if (first === null || cmpId(id, first) < 0) first = id;
    }
    branches.push({ rank, first: first ?? ids[0], ...layoutBranch(ids, nodes, linksOf.get(r) ?? []) });
  }
  branches.sort((a, b) => a.rank - b.rank || cmpId(a.first, b.first));
  // a link turned over to break a cycle is drawn as «по кругу»
  const byKey = new Map(pairs.map((p) => [p.key, p]));
  for (const b of branches) {
    for (const key of b.reversed) {
      const p = byKey.get(key)!;
      p.loop = true;
      p.wait = null;
    }
  }
  singles.sort((a, b) => nodes.get(a)!.rank - nodes.get(b)!.rank || cmpId(a, b));

  // ---- the canvas: branches in a column, single tasks in a grid below
  const plates = new Map<string, Plate>();
  const routes = new Map<string, Route>();
  const place = (id: string, x: number, y: number) => {
    const n = nodes.get(id)!;
    plates.set(id, { id, kind: n.kind, x, y, w: PLATE.w, h: n.h, ...(n.kind === 'more' ? { of: n.of, hidden: n.hidden } : {}) });
  };
  let top = 0;
  for (const b of branches) {
    for (const [id, p] of b.at) place(id, p.x, p.y + top);
    for (const [key, r] of b.routes) routes.set(key, { ...r, points: r.points.map((p) => ({ x: p.x, y: p.y + top })) });
    top += b.height + PLATE.branchGap;
  }
  const cell = PLATE.w + PLATE.cellGap;
  let gy = branches.length ? top - PLATE.branchGap + PLATE.zoneGap : 0;
  let col = 0;
  let prevOpen: boolean | null = null;
  for (const id of singles) {
    const open = nodes.get(id)!.rank <= STATUS_RANK.backlog;
    // closed ones start a row of their own
    if (prevOpen && !open && col > 0) {
      col = 0;
      gy += PLATE.h + PLATE.cellGap;
    }
    prevOpen = open;
    place(id, col * cell, gy);
    if (++col >= PLATE.cols) {
      col = 0;
      gy += PLATE.h + PLATE.cellGap;
    }
  }
  let width = 0;
  let height = 0;
  for (const p of plates.values()) {
    width = Math.max(width, p.x + p.w);
    height = Math.max(height, p.y + p.h);
  }
  return { plates, pairs, routes, hiddenClosed, width, height };
}

/** A min-heap of numbers (positions in a sorted list): the next ready plate in id order without re-sorting. */
class MinHeap {
  private a: number[] = [];
  get size(): number {
    return this.a.length;
  }
  push(v: number): void {
    const a = this.a;
    a.push(v);
    for (let c = a.length - 1; c > 0; ) {
      const p = (c - 1) >> 1;
      if (a[p] <= a[c]) break;
      [a[p], a[c]] = [a[c], a[p]];
      c = p;
    }
  }
  pop(): number {
    const a = this.a;
    const top = a[0];
    const last = a.pop()!;
    if (a.length) {
      a[0] = last;
      for (let p = 0; ; ) {
        const l = 2 * p + 1;
        const r = l + 1;
        let m = p;
        if (l < a.length && a[l] < a[m]) m = l;
        if (r < a.length && a[r] < a[m]) m = r;
        if (m === p) break;
        [a[p], a[m]] = [a[m], a[p]];
        p = m;
      }
    }
    return top;
  }
}

/** One branch, its own coordinates from (0, 0): columns, rows and the ways of its links (see the file header). */
function layoutBranch(
  ids: string[],
  node: ReadonlyMap<string, Node>,
  links: Link[],
): { at: Map<string, Pt>; routes: Map<string, Route>; reversed: Set<string>; height: number } {
  const order = [...ids].sort(cmpId);
  const index = new Map(order.map((id, i) => [id, i]));
  const h = (id: string) => node.get(id)!.h;
  const outs = new Map(order.map((id) => [id, [] as Link[]]));
  const ins = new Map(order.map((id) => [id, [] as Link[]]));
  for (const l of links) {
    outs.get(l.up)!.push(l);
    ins.get(l.down)!.push(l);
  }
  for (const ls of outs.values()) ls.sort((a, b) => cmpId(a.down, b.down));

  // 1. cycles: a DFS from the sources, then from the rest, in id order; a link back into the current path turns over
  const state = new Map<string, 1 | 2>();
  const reversed = new Set<string>();
  const dfs = (start: string) => {
    state.set(start, 1);
    const stack: { v: string; i: number }[] = [{ v: start, i: 0 }];
    while (stack.length) {
      const top = stack[stack.length - 1];
      const ls = outs.get(top.v)!;
      if (top.i < ls.length) {
        const l = ls[top.i++];
        const s = state.get(l.down);
        if (s === 1) reversed.add(l.key);
        else if (s === undefined) {
          state.set(l.down, 1);
          stack.push({ v: l.down, i: 0 });
        }
      } else {
        state.set(top.v, 2);
        stack.pop();
      }
    }
  };
  for (const v of order) if (!ins.get(v)!.length && !state.has(v)) dfs(v);
  for (const v of order) if (!state.has(v)) dfs(v);
  const from = (l: Link) => (reversed.has(l.key) ? l.down : l.up);
  const to = (l: Link) => (reversed.has(l.key) ? l.up : l.down);
  const succ = new Map(order.map((id) => [id, [] as Link[]]));
  const pred = new Map(order.map((id) => [id, [] as Link[]]));
  for (const l of links) {
    succ.get(from(l))!.push(l);
    pred.get(to(l))!.push(l);
  }

  // 2. columns: the longest path from the sources (Kahn, in id order); a source moves right next to its nearest
  //    continuation, so a long-closed base does not stretch the branch
  const col = new Map<string, number>();
  const indeg = new Map(order.map((id) => [id, pred.get(id)!.length]));
  const ready = new MinHeap();
  order.forEach((id, i) => indeg.get(id) === 0 && ready.push(i));
  const topo: string[] = [];
  while (ready.size) {
    const v = order[ready.pop()];
    topo.push(v);
    let c = 0;
    for (const l of pred.get(v)!) c = Math.max(c, col.get(from(l))! + 1);
    col.set(v, c);
    for (const l of succ.get(v)!) {
      const w = to(l);
      indeg.set(w, indeg.get(w)! - 1);
      if (indeg.get(w) === 0) ready.push(index.get(w)!);
    }
  }
  for (let i = topo.length - 1; i >= 0; i--) {
    const v = topo[i];
    if (pred.get(v)!.length || !succ.get(v)!.length) continue;
    let c = Infinity;
    for (const l of succ.get(v)!) c = Math.min(c, col.get(to(l))!);
    col.set(v, c - 1);
  }
  let minCol = Infinity;
  for (const c of col.values()) minCol = Math.min(minCol, c);
  if (minCol) for (const [id, c] of col) col.set(id, c - minCol);

  // 3. spanning tree: a plate hangs on its strongest incoming link that was not turned over, then on the smaller id
  const tree = new Map<string, string>();
  for (const v of order) {
    let best: Link | null = null;
    for (const l of pred.get(v)!) {
      if (reversed.has(l.key)) continue;
      if (!best || l.strength < best.strength || (l.strength === best.strength && cmpId(l.up, best.up) < 0)) best = l;
    }
    if (best) tree.set(v, best.up);
  }
  const kids = new Map(order.map((id) => [id, [] as string[]]));
  for (const v of order) {
    const p = tree.get(v);
    if (p) kids.get(p)!.push(v);
  }
  for (const ks of kids.values()) ks.sort((a, b) => KIND_RANK[node.get(a)!.kind] - KIND_RANK[node.get(b)!.kind] || cmpId(a, b));
  const roots = order.filter((v) => !tree.has(v));

  // 4. rows: subtrees stacked top to bottom, each as close to the ones above as their contours (column → [top, bottom])
  //    allow; a parent sits in the middle of its first and last child. Post-order without recursion; a subtree's `y`
  //    is in its own frame, `off` places that frame in the parent's one — resolved top-down at the end
  type Contour = Map<number, [number, number]>;
  const y = new Map<string, number>();
  const off = new Map<string, number>();
  const contour = new Map<string, Contour>();
  const widen = (c: Contour, q: number, t: number, b: number) => {
    const was = c.get(q);
    c.set(q, was ? [Math.min(was[0], t), Math.max(was[1], b)] : [t, b]);
  };
  const merge = (into: Contour, c: Contour, o: number) => {
    for (const [q, [t, b]] of c) widen(into, q, t + o, b + o);
  };
  const below = (above: Contour, c: Contour): number => {
    let o = -Infinity;
    for (const [q, [t]] of c) {
      const a = above.get(q);
      if (a) o = Math.max(o, a[1] + PLATE.rowGap - t);
    }
    if (o > -Infinity) return o;
    // no shared column: keep reading order — the subtree starts no higher than the tops above it
    let topAbove = -Infinity;
    let topC = Infinity;
    for (const [t] of above.values()) topAbove = Math.max(topAbove, t);
    for (const [t] of c.values()) topC = Math.min(topC, t);
    return topAbove - topC;
  };
  const mid = (id: string) => y.get(id)! + h(id) / 2;
  const placeTree = (v: string) => {
    let c: Contour | null = null;
    const ks = kids.get(v)!;
    for (const k of ks) {
      const ck = contour.get(k)!;
      contour.delete(k);
      // the tree link v → k crosses the columns between them at k's middle: that lane is taken
      const lane = mid(k);
      for (let q = col.get(v)! + 1; q < col.get(k)!; q++) widen(ck, q, lane - PLATE.lane / 2, lane + PLATE.lane / 2);
      const o = c ? below(c, ck) : 0;
      off.set(k, o);
      // the first child's contour becomes the parent's: a long chain costs O(1) per plate
      if (c) merge(c, ck, o);
      else c = ck;
    }
    c ??= new Map();
    const first = ks[0];
    const last = ks[ks.length - 1];
    y.set(v, ks.length ? (off.get(first)! + mid(first) + off.get(last)! + mid(last)) / 2 - h(v) / 2 : 0);
    widen(c, col.get(v)!, y.get(v)!, y.get(v)! + h(v));
    contour.set(v, c);
  };
  const all: Contour = new Map();
  for (const r of roots) {
    const stack: { v: string; i: number }[] = [{ v: r, i: 0 }];
    while (stack.length) {
      const top = stack[stack.length - 1];
      const ks = kids.get(top.v)!;
      if (top.i < ks.length) stack.push({ v: ks[top.i++], i: 0 });
      else {
        stack.pop();
        placeTree(top.v);
      }
    }
    const cr = contour.get(r)!;
    const o = all.size ? below(all, cr) : 0;
    off.set(r, o);
    merge(all, cr, o);
  }
  const abs = new Map<string, number>();
  const todo: [string, number][] = roots.map((r) => [r, off.get(r)!]);
  while (todo.length) {
    const [v, origin] = todo.pop()!;
    abs.set(v, origin + y.get(v)!);
    for (const k of kids.get(v)!) todo.push([k, origin + off.get(k)!]);
  }

  const step = PLATE.w + PLATE.colGap;
  let minY = Infinity;
  for (const v of order) minY = Math.min(minY, abs.get(v)!);
  const at = new Map<string, Pt>();
  let height = 0;
  for (const v of order) {
    const p = { x: col.get(v)! * step, y: abs.get(v)! - minY };
    at.set(v, p);
    height = Math.max(height, p.y + h(v));
  }

  // 5. ways: a tree link runs in its lane; any other link takes the gap nearest to the straight line in every column
  //    it crosses, clear of plates and lanes (merged into sorted blocks per column, found by binary search)
  const isTree = (l: Link) => !reversed.has(l.key) && tree.get(l.down) === l.up;
  const centre = (id: string) => at.get(id)!.y + h(id) / 2;
  const busy = new Map<number, [number, number][]>();
  for (const v of order) push(busy, col.get(v)!, [at.get(v)!.y - PLATE.clearance, at.get(v)!.y + h(v) + PLATE.clearance]);
  for (const l of links) {
    if (!isTree(l)) continue;
    const lane = centre(l.down);
    for (let q = col.get(l.up)! + 1; q < col.get(l.down)!; q++) push(busy, q, [lane - PLATE.lane / 2 - PLATE.clearance, lane + PLATE.lane / 2 + PLATE.clearance]);
  }
  const blocks = new Map<number, [number, number][]>();
  for (const [q, ivs] of busy) {
    ivs.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const merged: [number, number][] = [];
    for (const [a, b] of ivs) {
      const last = merged[merged.length - 1];
      // overlapping intervals join; touching ones stay apart — their common edge is a free line
      if (last && a < last[1]) last[1] = Math.max(last[1], b);
      else merged.push([a, b]);
    }
    blocks.set(q, merged);
  }
  const gapNear = (q: number, want: number): number => {
    const bs = blocks.get(q);
    if (!bs) return want;
    let lo = 0;
    let hi = bs.length - 1;
    let at = -1;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      if (bs[m][0] < want) {
        at = m;
        lo = m + 1;
      } else hi = m - 1;
    }
    if (at < 0 || want >= bs[at][1]) return want;
    const [a, b] = bs[at];
    return want - a <= b - want ? a : b;
  };
  const routes = new Map<string, Route>();
  for (const l of links) {
    const a = from(l);
    const b = to(l);
    const ya = centre(a);
    const yb = centre(b);
    const ca = col.get(a)!;
    const cb = col.get(b)!;
    const points: Pt[] = [{ x: at.get(a)!.x + PLATE.w, y: ya }];
    for (let q = ca + 1; q < cb; q++) {
      const yy = isTree(l) ? yb : gapNear(q, ya + ((yb - ya) * (q - ca)) / (cb - ca));
      points.push({ x: q * step, y: yy }, { x: q * step + PLATE.w, y: yy });
    }
    points.push({ x: at.get(b)!.x, y: yb });
    routes.set(l.key, { from: a, to: b, shape: 'h', points });
  }
  // a way around the top or bottom plate belongs to the branch too: the canvas and «по центру» cover it
  let lo = 0;
  let hi = height;
  for (const r of routes.values()) {
    for (const q of r.points) {
      lo = Math.min(lo, q.y);
      hi = Math.max(hi, q.y);
    }
  }
  if (lo < 0) {
    for (const p of at.values()) p.y -= lo;
    for (const r of routes.values()) for (const q of r.points) q.y -= lo;
  }
  return { at, routes, reversed, height: hi - lo };
}

/** Plates side by side closer than this are joined over the top or bottom, not over the sides. */
const SIDE_MIN = 8;

/** The way of a link that does not shape the layout («связана с», «заменяет»): straight between the plates' sides. */
export function routeBetween(a: Plate, b: Plate, plates: Iterable<Plate> = []): Route {
  const ay = a.y + a.h / 2;
  const by = b.y + b.h / 2;
  if (b.x >= a.x + a.w + SIDE_MIN) return { from: a.id, to: b.id, shape: 'h', points: [{ x: a.x + a.w, y: ay }, { x: b.x, y: by }] };
  if (a.x >= b.x + b.w + SIDE_MIN) return { from: a.id, to: b.id, shape: 'h', points: [{ x: a.x, y: ay }, { x: b.x + b.w, y: by }] };
  // one column: straight down or up when nothing is in between, else around the right side
  const [hi, lo] = a.y <= b.y ? [a, b] : [b, a];
  const x0 = Math.max(a.x, b.x);
  const x1 = Math.min(a.x + a.w, b.x + b.w);
  for (const p of plates) {
    if (p.id === a.id || p.id === b.id) continue;
    if (p.x < x1 && x0 < p.x + p.w && p.y < lo.y && hi.y + hi.h < p.y + p.h) {
      return { from: a.id, to: b.id, shape: 'side', points: [{ x: a.x + a.w, y: ay }, { x: b.x + b.w, y: by }] };
    }
  }
  const down = a === hi;
  return {
    from: a.id,
    to: b.id,
    shape: 'v',
    points: [
      { x: a.x + a.w / 2, y: down ? a.y + a.h : a.y },
      { x: b.x + b.w / 2, y: down ? b.y : b.y + b.h },
    ],
  };
}

/** How far a `side` way bulges to the right of the plates, screen px. */
export const SIDE_BULGE = 28;
/** Arrow tip length, screen px (smaller when the plates are tiny). */
export const ARROW = 8;

const f = (n: number) => Math.round(n * 10) / 10;

/**
 * SVG path of a route on screen (`map`: scene → screen px) and, for `arrow`, a tip `size` px long at that end — the
 * line stops under the tip's base.
 */
export function routePath(r: Route, map: (p: Pt) => Pt, arrow: 'start' | 'end' | null = null, size = ARROW): { d: string; tip: string | null } {
  const p = r.points.map(map);
  const n = p.length;
  if (n < 2) return { d: '', tip: null };
  const ctrl = (a: Pt, b: Pt): [Pt, Pt] => {
    if (r.shape === 'v') {
      const dy = (b.y - a.y) / 2;
      return [{ x: a.x, y: a.y + dy }, { x: b.x, y: b.y - dy }];
    }
    if (r.shape === 'side') {
      const x = Math.max(a.x, b.x) + SIDE_BULGE;
      return [{ x, y: a.y }, { x, y: b.y }];
    }
    const dx = (b.x - a.x) / 2;
    return [{ x: a.x + dx, y: a.y }, { x: b.x - dx, y: b.y }];
  };
  let tip: string | null = null;
  // the tip points from the curve's control point to the end; the line is pulled back under the tip's base
  const pull = (end: Pt, c: Pt): Pt => {
    const len = Math.hypot(end.x - c.x, end.y - c.y) || 1;
    const ux = (end.x - c.x) / len;
    const uy = (end.y - c.y) / len;
    const half = size * 0.5625;
    const bx = end.x - ux * size;
    const by = end.y - uy * size;
    tip = `M${f(end.x)} ${f(end.y)}L${f(bx - uy * half)} ${f(by + ux * half)}L${f(bx + uy * half)} ${f(by - ux * half)}Z`;
    return { x: end.x - ux * (size - 1), y: end.y - uy * (size - 1) };
  };
  if (arrow === 'end') p[n - 1] = pull(p[n - 1], ctrl(p[n - 2], p[n - 1])[1]);
  if (arrow === 'start') p[0] = pull(p[0], ctrl(p[0], p[1])[0]);
  let d = `M${f(p[0].x)} ${f(p[0].y)}`;
  for (let i = 0; i + 1 < n; i++) {
    const a = p[i];
    const b = p[i + 1];
    // inside a crossed column the way runs straight
    if (r.shape === 'h' && i % 2 === 1) d += `L${f(b.x)} ${f(b.y)}`;
    else {
      const [c1, c2] = ctrl(a, b);
      d += `C${f(c1.x)} ${f(c1.y)} ${f(c2.x)} ${f(c2.y)} ${f(b.x)} ${f(b.y)}`;
    }
  }
  return { d, tip };
}
