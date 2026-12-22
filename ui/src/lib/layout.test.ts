import { describe, expect, it } from 'vitest';
import { cmpId, taskNetwork, pairKey, visibleTasks, type LayoutTask } from './layout';
import { arrange } from './network';
import { captions, type ScreenNode } from './graph';
import { frameGroup, home, pick, project, zoomAt } from './graphCanvas';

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

describe('task network', () => {
  it('starts with the whole project, including closed components and unrelated tasks', () => {
    expect(taskNetwork({ tasks: REAL }).taskCount).toBe(26);
    expect(taskNetwork({ tasks: REAL, showClosed: false }).taskCount).toBe(13);
    const closed = [task({ id: 'T-001', status: 'done' }), task({ id: 'T-002', status: 'dropped' })];
    const net = taskNetwork({ tasks: closed });
    expect(net.degree).toEqual([0, 0]);
    expect(arrange(net.key)[0]).not.toEqual(arrange(net.key)[1]);
    expect(arrange(taskNetwork({ tasks: [] }).key)).toEqual([]);
  });

  it('one edge per pair, no dangling, duplicate or wrong-kind links, correct ownership and arrow', () => {
    const tasks = [
      task({ id: 'T-010', status: 'backlog', depends_on: ['T-011', 'T-011', 'T-010'], related: ['T-011', 'T-404'] }),
      task({ id: 'T-011', status: 'doing', parent: 'T-010', related: ['T-010', 'D-1'] }),
    ];
    const net = taskNetwork({ tasks, records: [{ id: 'D-1', task: 'T-010' }, { id: 'D-orphan', task: 'T-404' }] });
    expect(net.degree).toEqual([2, 1, 1]);
    expect(net.edges[0].pair).toEqual({
      key: 'T-010|T-011', up: 'T-010', down: 'T-011', kinds: ['parent', 'related'], back: ['depends_on', 'related'],
      structural: true, wait: 'T-010', loop: false,
    });
    tasks[0].status = 'done';
    expect(taskNetwork({ tasks }).edges[0].pair.wait).toBeNull();
  });

  it('does not draw a blocking arrow on a loop', () => {
    const tasks = ['T-003', 'T-001', 'T-002', 'T-005', 'T-004'].map((other, i) =>
      task({ id: 'T-00' + (i + 1), status: 'doing', depends_on: [other] }));
    const pairs = taskNetwork({ tasks }).edges.map((e) => e.pair);
    expect(pairs.filter((p) => p.loop).map((p) => p.key)).toEqual([pairKey('T-001', 'T-003'), pairKey('T-004', 'T-005')]);
    expect(pairs.filter((p) => p.loop).every((p) => !p.wait)).toBe(true);
    expect(pairs.find((p) => p.up === 'T-001')?.wait).toBe('T-002');
  });

  it('decisions follow their owners without moving tasks, include foundations, and omit settled conflicts', () => {
    const tasks = [
      task({ id: 'T-001', status: 'done' }),
      task({ id: 'T-002', status: 'doing', builds_on: [{ decision: 'D-2' }], link_conflicts: [{ decision: 'D-1' }, { decision: 'D-3' }] }),
    ];
    const records = ['D-1', 'D-2', 'D-3'].map((id) => ({ id, task: 'T-001', supersedes: id === 'D-2' ? ['D-1'] : [] }));
    const net = taskNetwork({ tasks, records });
    expect(arrange(net.key).slice(0, 2)).toEqual(arrange(taskNetwork({ tasks }).key));
    expect(net.edges.map((e) => e.pair.kinds[0]).sort()).toEqual(['builds_on', 'conflict', 'decision', 'decision', 'decision', 'supersedes']);
    const open = taskNetwork({ tasks, records, showClosed: false });
    expect(open.ids).toEqual(['T-002', 'D-2', 'D-3']);
    expect(arrange(open.key)).toHaveLength(3);
  });

  it('same topology after a reorder or status update, finite, separated positions on a dense board', () => {
    const tasks = generated(354);
    const net = taskNetwork({ tasks });
    const moved = taskNetwork({ tasks: tasks.reverse().map((t) => ({ ...t, status: 'doing' })) });
    expect(moved.key).toBe(net.key);
    const points = arrange(net.key);
    expect(points).toEqual(arrange(net.key));
    let min = Infinity;
    for (const [i, p] of points.entries()) for (let j = 0; j < i; j++)
      min = Math.min(min, Math.hypot(p.x - points[j].x, p.y - points[j].y));
    expect(min).toBeGreaterThanOrEqual(0.99999);
    for (const [w, h] of [[1440, 244], [390, 612], [1200, 710]]) {
      const fit = project(points, w, h);
      expect(fit.points.every((p) => Math.abs(p.x) < w / 2 && Math.abs(p.y) < h / 2)).toBe(true);
    }
  });

  it('walks deep chains and large stars without recursion', () => {
    for (const star of [false, true]) {
      const tasks = Array.from({ length: star ? 3000 : 5000 }, (_, i) =>
        task({ id: 'T-' + (i + 1), status: 'backlog', parent: i ? 'T-' + (star ? 1 : i) : null }));
      const net = taskNetwork({ tasks, showClosed: false });
      expect(net.edges.length).toBe(tasks.length - 1);
      expect(arrange(net.key).every((p) => Number.isFinite(p.x) && Number.isFinite(p.y))).toBe(true);
    }
  });
});

describe('network interaction', () => {
  it('zoom is anchored on the cursor and clamped', () => {
    const point = { x: 0.3, y: -0.5 };
    const c = zoomAt(home(), 2, point);
    expect(c).toEqual({ x: -0.3, y: 0.5, k: 2 });
    expect(zoomAt(c, 0.5, point)).toEqual(home());
    expect(zoomAt(c, 1000, point).k).toBe(24);
    expect(zoomAt(c, 0, point).k).toBeGreaterThan(0);
  });

  it('frames both incoming and outgoing neighbours without zooming onto an isolated task', () => {
    const net = taskNetwork({ tasks: [
      task({ id: 'T-001', status: 'doing', related: ['T-003'] }),
      task({ id: 'T-002', status: 'done', parent: 'T-001' }),
      task({ id: 'T-003', status: 'done' }),
      task({ id: 'T-004', status: 'done' }),
    ] });
    const w = 390, h = 610;
    const layout = project([{ x: 0, y: 0 }, { x: 2, y: 0 }, { x: 1, y: 4 }, { x: 10, y: 30 }], w, h);
    const c = frameGroup(layout, net, 'T-001', w, h);
    expect(c.k).toBeGreaterThan(1);
    for (const p of layout.points.slice(0, 3)) {
      expect(Math.abs(c.x * w + p.x * c.k)).toBeLessThan(w / 2);
      expect(Math.abs(c.y * h + p.y * c.k)).toBeLessThan(h / 2);
    }
    expect(frameGroup(layout, net, 'T-004', w, h)).toEqual(home());
  });

  it('leads a dense overview label to the margin without covering a tooltip', () => {
    const nodes = Array.from({ length: 25 }, (_, i) => ({
      id: String(i), x: 155 + i % 5 * 16, y: 112 + Math.floor(i / 5) * 16,
      r: 7, priority: i === 12 ? 5000 : 0, faded: false,
    }));
    const obstacle = { x0: 115, y0: 0, x1: 265, y1: 42 };
    const labels = captions(nodes, 390, 580, 1, (id) => ({ width: 90, lines: [id] }), obstacle);
    expect(labels[0]).toMatchObject({ id: '12', leader: { x: 187, y: 144 } });
    expect(labels.every((b) => b.x1 <= obstacle.x0 || b.x0 >= obstacle.x1 || b.y0 >= obstacle.y1)).toBe(true);
  });

  it('keeps captions on screen, prefers focus, drops collisions and supports picking the label and the link', () => {
    const nodes: ScreenNode[] = [
      { id: 'T-001', x: 20, y: 85, r: 7, priority: 1, faded: false },
      { id: 'T-002', x: 190, y: 85, r: 7, priority: 5000, faded: false },
      { id: 'T-003', x: 189, y: 86, r: 5, priority: 5, faded: true },
    ];
    const labels = captions(nodes, 220, 100, 1, (id) => ({ width: 110, lines: [id] }));
    expect(labels[0].id).toBe('T-002');
    expect(labels.every((b) => b.x0 >= 0 && b.y0 >= 0 && b.y1 <= 100 && b.x1 <= 220)).toBe(true);
    expect(labels.some((b) => b.id === 'T-003')).toBe(false);
    const { x0, y0 } = labels[0];
    const net = taskNetwork({ tasks: [task({ id: 'T-001', status: 'doing' }), task({ id: 'T-002', status: 'doing', parent: 'T-001' })] });
    expect(pick(nodes, labels, net.edges, { x: x0 + 1, y: y0 + 1 }, false)).toEqual({ node: 1 });
    expect(pick(nodes, labels, net.edges, { x: 100, y: 85 }, false)).toEqual({ edge: net.edges[0] });
    expect(pick(nodes, labels, net.edges, { x: 1, y: 85 }, true)).toEqual({ node: 0 });
    expect(pick(nodes, labels, net.edges, { x: 1, y: 1 }, false)).toBeNull();
  });
});
