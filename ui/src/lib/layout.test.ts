import { describe, expect, it } from 'vitest';
import { PLATE, cmpId, hiddenLinks, layoutGraph, moreId, pairKey, routeBetween, routePath, visibleTasks, type GraphLayout, type LayoutTask, type Plate } from './layout';

type Spec = Partial<LayoutTask> & Pick<LayoutTask, 'id' | 'status'>;
const task = (t: Spec): LayoutTask => ({ parent: null, depends_on: [], related: [], ...t });

/** Links of the QED project itself on 23.10.2026: 26 cards, 17 of them closed. */
const REAL: LayoutTask[] = (
  [
    { id: 'T-001', status: 'dropped' },
    { id: 'T-002', status: 'dropped' },
    { id: 'T-003', status: 'dropped' },
    { id: 'T-004', status: 'dropped' },
    { id: 'T-005', status: 'done' },
    { id: 'T-006', status: 'done', related: ['T-001'] },
    { id: 'T-007', status: 'done', parent: 'T-006', depends_on: ['T-006'] },
    { id: 'T-008', status: 'backlog', parent: 'T-006', related: ['T-007'] },
    { id: 'T-009', status: 'done', related: ['T-007'] },
    { id: 'T-010', status: 'backlog', related: ['T-009', 'T-008'] },
    { id: 'T-011', status: 'done', related: ['T-005'] },
    { id: 'T-012', status: 'done', related: ['T-002'] },
    { id: 'T-013', status: 'backlog', related: ['T-012', 'T-005'] },
    { id: 'T-014', status: 'done', related: ['T-009'] },
    { id: 'T-015', status: 'done', related: ['T-013'] },
    { id: 'T-016', status: 'backlog', related: ['T-003', 'T-013'] },
    { id: 'T-017', status: 'backlog', parent: 'T-005', depends_on: ['T-005'], related: ['T-018', 'T-014', 'T-011'] },
    { id: 'T-018', status: 'backlog', related: ['T-011', 'T-005', 'T-016'] },
    { id: 'T-019', status: 'done', related: ['T-016', 'T-009', 'T-014'] },
    { id: 'T-020', status: 'backlog', related: ['T-015'] },
    { id: 'T-021', status: 'done', parent: 'T-006', related: ['T-007', 'T-008'] },
    { id: 'T-022', status: 'done' },
    { id: 'T-023', status: 'done', related: ['T-019', 'T-016'] },
    { id: 'T-024', status: 'done', parent: 'T-015', depends_on: ['T-015'], related: ['T-015', 'T-025', 'T-022'] },
    { id: 'T-025', status: 'doing', parent: 'T-015', depends_on: ['T-015', 'T-024'], related: ['T-015', 'T-022', 'T-021'] },
    { id: 'T-026', status: 'doing', related: ['T-022', 'T-025', 'T-021'] },
  ] satisfies Spec[]
).map(task);

/** A seeded project: subtasks and dependencies point to earlier tasks, up to 3 «связана с» each. */
function generated(n: number, seed = 7): LayoutTask[] {
  let s = seed >>> 0;
  const rnd = () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  const id = (i: number) => `T-${String(i).padStart(3, '0')}`;
  const earlier = (i: number) => id(1 + Math.floor(rnd() * (i - 1)));
  const statuses = ['backlog', 'backlog', 'doing', 'done', 'done', 'dropped'] as const;
  const out: LayoutTask[] = [];
  for (let i = 1; i <= n; i++) {
    const t = task({ id: id(i), status: statuses[Math.floor(rnd() * statuses.length)] });
    if (i > 1 && rnd() < 0.6) t.parent = earlier(i);
    if (i > 2 && rnd() < 0.25) t.depends_on = [earlier(i)];
    if (i > 1) t.related = Array.from({ length: Math.floor(rnd() * 4) }, () => earlier(i)).filter((r, j, a) => a.indexOf(r) === j);
    out.push(t);
  }
  return out;
}

const plates = (l: GraphLayout) => [...l.plates.values()];
const bottom = (p: Plate) => p.y + p.h;
function overlaps(l: GraphLayout): string[] {
  const out: string[] = [];
  const ps = plates(l);
  for (let i = 0; i < ps.length; i++) {
    for (let j = i + 1; j < ps.length; j++) {
      const a = ps[i];
      const b = ps[j];
      if (a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h) out.push(`${a.id}/${b.id}`);
    }
  }
  return out;
}
/** Runs of the ways inside crossed columns that go through a plate. */
function runsThroughPlates(l: GraphLayout): string[] {
  const out: string[] = [];
  for (const [key, r] of l.routes) {
    for (let i = 1; i + 1 < r.points.length - 1; i += 2) {
      const a = r.points[i];
      const b = r.points[i + 1];
      for (const p of l.plates.values()) if (p.x < b.x && a.x < p.x + p.w && a.y > p.y && a.y < p.y + p.h) out.push(`${key} through ${p.id}`);
    }
  }
  return out;
}
const shuffle = <T,>(arr: readonly T[], seed: number): T[] => {
  let s = seed;
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    const j = s % (i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};

describe('layout: what is visible', () => {
  it('ids in reading order', () => {
    expect(['T-10', 'T-9', 'T-100', 'D-2026-10-22-T009', 'D-2026-10-21-T010'].sort(cmpId)).toEqual(['D-2026-10-21-T010', 'D-2026-10-22-T009', 'T-9', 'T-10', 'T-100']);
    expect(pairKey('T-10', 'T-9')).toBe('T-9|T-10');
  });

  it('open tasks and the closed ones they stand on: the «входит в» chain up and what they wait for', () => {
    expect([...visibleTasks(REAL, false)].sort(cmpId)).toEqual(['T-005', 'T-006', 'T-008', 'T-010', 'T-013', 'T-015', 'T-016', 'T-017', 'T-018', 'T-020', 'T-024', 'T-025', 'T-026']);
    expect(visibleTasks(REAL, true).size).toBe(26);
    // the selected closed task shows with its chain
    expect(visibleTasks(REAL, false, 'T-021').has('T-021')).toBe(true);
    expect(visibleTasks(REAL, false, 'T-404').size).toBe(13);
    // a «входит в» cycle of hand-edited cards does not hang the walk
    const loop = [task({ id: 'T-001', status: 'doing', parent: 'T-002' }), task({ id: 'T-002', status: 'done', parent: 'T-001' })];
    expect([...visibleTasks(loop, false)].sort(cmpId)).toEqual(['T-001', 'T-002']);
    // shown as what T-001 waits for, T-003 has no chain of its own; T-004 inside it still brings T-003's parent T-005
    const via = [
      task({ id: 'T-001', status: 'doing', depends_on: ['T-003'] }),
      task({ id: 'T-003', status: 'done', parent: 'T-005' }),
      task({ id: 'T-004', status: 'backlog', parent: 'T-003' }),
      task({ id: 'T-005', status: 'done' }),
    ];
    expect([...visibleTasks(via, false)].sort(cmpId)).toEqual(['T-001', 'T-003', 'T-004', 'T-005']);
    expect([...visibleTasks(via.filter((t) => t.id !== 'T-004'), false)].sort(cmpId)).toEqual(['T-001', 'T-003']);
  });
});

describe('layout: the real project', () => {
  const l = layoutGraph({ tasks: REAL });

  it('13 tasks: 3 branches and 6 single tasks; the hidden closed subtasks of T-006 as one plate', () => {
    expect(l.hiddenClosed).toBe(13);
    expect(plates(l).filter((p) => p.kind === 'task')).toHaveLength(13);
    expect(l.plates.get(moreId('T-006'))).toMatchObject({ kind: 'more', of: 'T-006', hidden: ['T-007', 'T-021'] });
    expect(overlaps(l)).toEqual([]);
    expect(runsThroughPlates(l)).toEqual([]);
  });

  it('one link per pair, its kinds in the order of «Связи»; the base on the left, the continuation on the right', () => {
    const pair = (a: string, b: string) => l.pairs.find((p) => p.key === pairKey(a, b))!;
    expect(pair('T-015', 'T-024')).toMatchObject({ up: 'T-015', down: 'T-024', kinds: ['parent', 'depends_on', 'related'], back: [], structural: true, wait: null, loop: false });
    // T-025 waits for T-024 (closed — no arrow), and T-024 lists T-025 as «связана с»: each kind with its own card
    expect(pair('T-024', 'T-025')).toMatchObject({ up: 'T-024', down: 'T-025', kinds: ['depends_on'], back: ['related'], structural: true, wait: null });
    expect(pair('T-010', 'T-008')).toMatchObject({ up: 'T-008', down: 'T-010', kinds: ['related'], back: [], structural: false });
    expect(l.pairs.filter((p) => p.structural)).toHaveLength(6); // 5 links of tasks + the stand-in
    const x = (id: string) => l.plates.get(id)!.x;
    const step = PLATE.w + PLATE.colGap;
    // T-025 waits for T-024, which is a part of T-015: three columns
    expect([x('T-015'), x('T-024'), x('T-025')]).toEqual([0, step, 2 * step]);
    expect([x('T-005'), x('T-017'), x('T-006'), x('T-008'), x(moreId('T-006'))]).toEqual([0, step, 0, step, step]);
    // the tree link T-015 → T-025 runs in its own lane past T-024
    const r = l.routes.get(pairKey('T-015', 'T-025'))!;
    expect(r.points).toHaveLength(4);
    expect(r.points[1].y).toBe(r.points[3].y);
  });

  it('branches: the one with a task in work first; single tasks in a grid of 6 below — in work, then by number', () => {
    const y = (id: string) => l.plates.get(id)!.y;
    const branch = (ids: string[]) => ({ top: Math.min(...ids.map(y)), bottom: Math.max(...ids.map((id) => bottom(l.plates.get(id)!))) });
    const b1 = branch(['T-015', 'T-024', 'T-025']);
    const b2 = branch(['T-005', 'T-017']);
    const b3 = branch(['T-006', 'T-008', moreId('T-006')]);
    expect(b1.bottom).toBeLessThan(b2.top);
    expect(b2.bottom).toBeLessThan(b3.top);
    const grid = ['T-026', 'T-010', 'T-013', 'T-016', 'T-018', 'T-020'].map((id) => l.plates.get(id)!);
    for (const p of grid) expect(p.y).toBeGreaterThan(b3.bottom);
    const cell = PLATE.w + PLATE.cellGap;
    expect(grid.map((p) => [p.x / cell, p.y === grid[0].y ? 0 : 1])).toEqual([
      [0, 0],
      [1, 0],
      [2, 0],
      [3, 0],
      [4, 0],
      [5, 0],
    ]);
  });

  it('«закрытые»: all 26, no stand-in; closed single tasks start their own row', () => {
    const all = layoutGraph({ tasks: REAL, showClosed: true });
    expect(plates(all)).toHaveLength(26);
    expect(all.hiddenClosed).toBe(13);
    expect(overlaps(all)).toEqual([]);
    const lastOpen = Math.max(...['T-026', 'T-010', 'T-013', 'T-016', 'T-018', 'T-020'].map((id) => all.plates.get(id)!.y));
    for (const id of ['T-001', 'T-009', 'T-022']) expect(all.plates.get(id)!.y).toBeGreaterThan(lastOpen);
  });

  it('links to hidden tasks are counted for the selected one', () => {
    expect(hiddenLinks(REAL, l.plates, 'T-026')).toBe(2); // T-021 and T-022 are closed and hidden
    expect(hiddenLinks(REAL, l.plates, 'T-020')).toBe(0); // T-015 is on the graph
  });
});

describe('layout: properties', () => {
  it('the same cards in any order give the same picture', () => {
    const a = layoutGraph({ tasks: generated(120) });
    const shuffled = shuffle(generated(120), 3).map((t) => ({ ...t, related: [...t.related].reverse() }));
    const b = layoutGraph({ tasks: shuffled });
    expect([...b.plates.entries()].sort()).toEqual([...a.plates.entries()].sort());
    expect([...b.routes.entries()].sort()).toEqual([...a.routes.entries()].sort());
  });

  it('200 tasks: no plate over another, no way through a plate, quick', () => {
    const tasks = generated(200);
    const t0 = performance.now();
    const l = layoutGraph({ tasks, showClosed: true });
    const ms = performance.now() - t0;
    expect(overlaps(l)).toEqual([]);
    expect(runsThroughPlates(l)).toEqual([]);
    expect(overlaps(layoutGraph({ tasks }))).toEqual([]);
    expect(ms).toBeLessThan(500);
    for (const p of l.plates.values()) expect(Number.isFinite(p.x) && Number.isFinite(p.y)).toBe(true);
  });

  it('a new single task moves nothing; a new subtask moves only its branch and pushes the ones below down', () => {
    const before = layoutGraph({ tasks: REAL });
    const single = layoutGraph({ tasks: [...REAL, task({ id: 'T-027', status: 'backlog' })] });
    for (const [id, p] of before.plates) expect(single.plates.get(id)).toEqual(p);

    const sub = layoutGraph({ tasks: [...REAL, task({ id: 'T-027', status: 'backlog', parent: 'T-005' })] });
    expect(overlaps(sub)).toEqual([]);
    // the branch above stays, everything below moves straight down by one and the same step
    for (const id of ['T-015', 'T-024', 'T-025']) expect(sub.plates.get(id)).toEqual(before.plates.get(id));
    const below = ['T-006', 'T-008', moreId('T-006'), 'T-026', 'T-010', 'T-020'];
    const dy = sub.plates.get('T-006')!.y - before.plates.get('T-006')!.y;
    expect(dy).toBeGreaterThan(0);
    for (const id of below) {
      expect(sub.plates.get(id)!.x).toBe(before.plates.get(id)!.x);
      expect(sub.plates.get(id)!.y - before.plates.get(id)!.y).toBe(dy);
    }
  });

  it('cycles: one link of each turns over and is marked «по кругу»; the picture stays finite', () => {
    const tasks = [
      task({ id: 'T-001', status: 'doing', depends_on: ['T-003'] }),
      task({ id: 'T-002', status: 'backlog', depends_on: ['T-001'] }),
      task({ id: 'T-003', status: 'backlog', depends_on: ['T-002'] }),
      // two cards that wait for each other
      task({ id: 'T-006', status: 'backlog', depends_on: ['T-007'] }),
      task({ id: 'T-007', status: 'backlog', depends_on: ['T-006'] }),
    ];
    const l = layoutGraph({ tasks });
    const pair = (a: string, b: string) => l.pairs.find((p) => p.key === pairKey(a, b))!;
    expect(l.pairs.filter((p) => p.loop).map((p) => p.key)).toEqual([pairKey('T-001', 'T-003'), pairKey('T-006', 'T-007')]);
    expect(overlaps(l)).toEqual([]);
    for (const p of l.plates.values()) expect(Number.isFinite(p.x) && Number.isFinite(p.y)).toBe(true);
    // the open task each one waits for: an arrow at the waiting one; none on a loop
    expect(pair('T-001', 'T-002').wait).toBe('T-002');
    expect(pair('T-001', 'T-003').wait).toBeNull();
    expect(pair('T-006', 'T-007').wait).toBeNull();
  });

  it('a parent waiting for its subtask is no loop: each kind keeps its card, the arrow points at the parent', () => {
    const l = layoutGraph({ tasks: [task({ id: 'T-010', status: 'backlog', depends_on: ['T-011'] }), task({ id: 'T-011', status: 'doing', parent: 'T-010' })] });
    expect(l.pairs).toEqual([{ key: 'T-010|T-011', up: 'T-010', down: 'T-011', kinds: ['parent'], back: ['depends_on'], structural: true, wait: 'T-010', loop: false }]);
    expect(l.plates.get('T-010')!.x).toBeLessThan(l.plates.get('T-011')!.x);
  });

  it('a closed task waiting for an open one gets no arrow', () => {
    const l = layoutGraph({ tasks: [task({ id: 'T-001', status: 'backlog' }), task({ id: 'T-002', status: 'dropped', depends_on: ['T-001'] })], showClosed: true });
    expect(l.pairs[0]).toMatchObject({ structural: true, wait: null });
  });

  it('a record number in a card\'s links is not a link (hand edit): no crash, no pair', () => {
    const tasks = [
      task({ id: 'T-001', status: 'doing' }),
      task({ id: 'T-002', status: 'backlog', parent: 'D-2026-10-20-T001', depends_on: ['D-2026-10-20-T001'], related: ['D-2026-10-20-T001'] }),
    ];
    const l = layoutGraph({ tasks, records: [{ id: 'D-2026-10-20-T001', task: 'T-001' }] });
    expect(l.pairs.map((p) => p.key)).toEqual([pairKey('T-001', 'D-2026-10-20-T001')]);
  });

  it('with records, branches of one status still go by the smallest task number', () => {
    const tasks = [task({ id: 'T-001', status: 'backlog' }), task({ id: 'T-002', status: 'backlog', parent: 'T-001' }), task({ id: 'T-005', status: 'backlog' })];
    const records = [
      { id: 'D-2026-10-25-T001', task: 'T-001' },
      { id: 'D-2026-10-20-T005', task: 'T-005' },
    ];
    const l = layoutGraph({ tasks, records });
    expect(l.plates.get('T-001')!.y).toBeLessThan(l.plates.get('T-005')!.y);
  });

  it('long chains and wide stars: no stack overflow, quick', () => {
    const id = (i: number) => `T-${i}`;
    const chain = Array.from({ length: 5000 }, (_, i) => task({ id: id(i + 1), status: 'backlog', ...(i ? { parent: id(i) } : {}) }));
    let t0 = performance.now();
    const c = layoutGraph({ tasks: chain });
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(c.plates.get(id(5000))!.x).toBe(4999 * (PLATE.w + PLATE.colGap));
    const star = Array.from({ length: 3000 }, (_, i) => task({ id: id(i + 1), status: 'backlog', ...(i ? { parent: id(1) } : {}) }));
    t0 = performance.now();
    const s = layoutGraph({ tasks: star });
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(overlaps(s)).toEqual([]);
  });

  it('records hang right of their task; «заменяет» only links them', () => {
    const tasks = [task({ id: 'T-001', status: 'doing' }), task({ id: 'T-002', status: 'done' })];
    const records = [
      { id: 'D-2026-10-20-T001', task: 'T-001' },
      { id: 'D-2026-10-21-T001', task: 'T-001' },
      { id: 'D-2026-10-21-T002', task: 'T-002' }, // its task is hidden
    ];
    const l = layoutGraph({ tasks, records, supersedes: [{ from: 'D-2026-10-21-T001', to: 'D-2026-10-20-T001' }] });
    expect(plates(l).map((p) => p.id).sort(cmpId)).toEqual(['D-2026-10-20-T001', 'D-2026-10-21-T001', 'T-001']);
    for (const id of ['D-2026-10-20-T001', 'D-2026-10-21-T001']) expect(l.plates.get(id)).toMatchObject({ kind: 'record', x: PLATE.w + PLATE.colGap, h: PLATE.smallH });
    const sup = l.pairs.find((p) => p.kinds.includes('supersedes'))!;
    expect(sup).toMatchObject({ up: 'D-2026-10-20-T001', down: 'D-2026-10-21-T001', structural: false });
  });

  it('nothing to show: no tasks; every task closed', () => {
    expect(layoutGraph({ tasks: [] })).toMatchObject({ width: 0, height: 0, hiddenClosed: 0 });
    const closed = layoutGraph({ tasks: [task({ id: 'T-001', status: 'done' }), task({ id: 'T-002', status: 'dropped' })] });
    expect(closed.plates.size).toBe(0);
    expect(closed.hiddenClosed).toBe(2);
  });
});

describe('layout: drawn ways', () => {
  const p = (id: string, x: number, y: number, h = PLATE.h): Plate => ({ id, kind: 'task', x, y, w: PLATE.w, h });

  it('side by side — over the sides; one above the other — straight down; with a plate in between — around it', () => {
    expect(routeBetween(p('a', 0, 0), p('b', 400, 100)).shape).toBe('h');
    expect(routeBetween(p('a', 400, 0), p('b', 0, 0)).points).toEqual([
      { x: 400, y: 32 },
      { x: 240, y: 32 },
    ]);
    const a = p('a', 0, 0);
    const b = p('b', 0, 160);
    expect(routeBetween(a, b, [a, b]).shape).toBe('v');
    expect(routeBetween(a, b, [a, b, p('c', 0, 80)]).shape).toBe('side');
  });

  it('path: curves between columns, straight inside them; the arrow tip sits on the end', () => {
    const r = { from: 'a', to: 'b', shape: 'h' as const, points: [{ x: 240, y: 32 }, { x: 312, y: 100 }, { x: 552, y: 100 }, { x: 624, y: 100 }] };
    const { d, tip } = routePath(r, (q) => q);
    expect(d).toBe('M240 32C276 32 276 100 312 100L552 100C588 100 588 100 624 100');
    expect(tip).toBeNull();
    const withTip = routePath(r, (q) => q, 'end');
    expect(withTip.tip).toBe('M624 100L616 104.5L616 95.5Z');
    expect(withTip.d.endsWith('617 100')).toBe(true);
  });
});
