import { describe, expect, it } from 'vitest';
import type { Task, TaskStatus } from '@shared/api';
import { canDrag, depRef, dropRule, openDeps } from './drop';
import { centerInside, intersect, invert, near, parseTime, parseTranslate, planVerticalFlip, sameSize, type Box, type FlipItemInput } from './motion';

const task = (id: string, status: TaskStatus, depends_on: string[] = []): Task =>
  ({
    id,
    title: id,
    status,
    created: '2026-10-21T10:00:00+03:00',
    updated: '2026-10-21T10:00:00+03:00',
    parent: null,
    depends_on,
    related: [],
    tags: [],
    files: [],
    decisions: [],
    sessions: [],
    linked: true,
    merge: 'none',
    body: '',
    path: '',
  }) as unknown as Task;
const index = (...ts: Task[]) => new Map(ts.map((t) => [t.id, t]));

describe('drop rules', () => {
  it('only live work can be dragged', () => {
    expect(canDrag('backlog')).toBe(true);
    expect(canDrag('doing')).toBe(true);
    expect(canDrag('done')).toBe(false);
    expect(canDrag('dropped')).toBe(false);
  });

  it('maps every column pair to the panel action or a refusal', () => {
    const b = task('T-001', 'backlog');
    const d = task('T-002', 'doing');
    const all = index(b, d);
    expect(dropRule(b, 'backlog', 'doing', all)).toMatchObject({ ok: true, kind: 'start' });
    expect(dropRule(b, 'backlog', 'done', all)).toMatchObject({ ok: false, kind: null });
    expect(dropRule(b, 'backlog', 'dropped', all)).toMatchObject({ ok: true, kind: 'drop' });
    expect(dropRule(d, 'doing', 'backlog', all)).toMatchObject({ ok: true, kind: 'pause' });
    expect(dropRule(d, 'doing', 'done', all)).toMatchObject({ ok: true, kind: 'finish' });
    expect(dropRule(d, 'doing', 'dropped', all)).toMatchObject({ ok: true, kind: 'drop' });
  });

  it('own column and history cards: no action', () => {
    const b = task('T-001', 'backlog');
    expect(dropRule(b, 'backlog', 'backlog', index(b))).toBeNull();
    const done = task('T-003', 'done');
    expect(dropRule(done, 'done', 'doing', index(done))).toBeNull();
    expect(dropRule(done, 'done', 'backlog', index(done))).toBeNull();
    const dropped = task('T-004', 'dropped');
    expect(dropRule(dropped, 'dropped', 'backlog', index(dropped))).toBeNull();
  });

  it('open dependencies block the start like `qed start` does (done/dropped are closed, missing is open)', () => {
    const dep1 = task('T-010', 'doing');
    const dep2 = task('T-011', 'done');
    const dep3 = task('T-012', 'dropped');
    const b = task('T-020', 'backlog', ['T-010', 'T-011', 'T-012', 'T-099']);
    const all = index(dep1, dep2, dep3, b);
    expect(openDeps(b, all)).toEqual(['T-010', 'T-099']);
    const r = dropRule(b, 'backlog', 'doing', all);
    expect(r).toMatchObject({ ok: false, kind: null });
    expect(r?.label).toBe('Ждёт незакрытые задачи: T-010 «T-010», T-099'); // a missing task stays a bare number
    const free = task('T-021', 'backlog', ['T-011', 'T-012']);
    expect(dropRule(free, 'backlog', 'doing', index(dep2, dep3, free))).toMatchObject({ ok: true, kind: 'start' });
  });

  it('an analysis never holds the start, in the queue or in work; a missing task and an implementation still do', () => {
    const queued = { ...task('T-030', 'backlog'), kind: 'analysis' as const };
    const working = { ...task('T-031', 'doing'), kind: 'analysis' as const };
    const impl = task('T-032', 'doing');
    const b = task('T-040', 'backlog', ['T-030', 'T-031', 'T-032', 'T-098']);
    const all = index(queued, working, impl, b);
    expect(openDeps(b, all)).toEqual(['T-032', 'T-098']);
    expect(dropRule(b, 'backlog', 'doing', all)?.label).toBe('Ждёт незакрытые задачи: T-032 «T-032», T-098');
    const onlyAnalyses = task('T-041', 'backlog', ['T-030', 'T-031']);
    expect(openDeps(onlyAnalyses, index(queued, working, onlyAnalyses))).toEqual([]);
    expect(dropRule(onlyAnalyses, 'backlog', 'doing', index(queued, working, onlyAnalyses))).toMatchObject({ ok: true, kind: 'start' });
  });

  it('a closed task whose branch did not merge holds the start again and says why; an analysis still does not', () => {
    const unmerged = { ...task('T-050', 'done'), title: 'Кэш ответов API', merge: 'pending' as const };
    const merged = task('T-051', 'done');
    const analysis = { ...task('T-052', 'done'), kind: 'analysis' as const, merge: 'pending' as const };
    const b = task('T-060', 'backlog', ['T-050', 'T-051', 'T-052']);
    const all = index(unmerged, merged, analysis, b);
    expect(openDeps(b, all)).toEqual(['T-050']);
    expect(depRef('T-050', all)).toBe('T-050 «Кэш ответов API» (ветка не влита)');
    expect(depRef('T-051', all)).toBe('T-051 «T-051»');
    expect(dropRule(b, 'backlog', 'doing', all)?.label).toBe('Ждёт незакрытые задачи: T-050 «Кэш ответов API» (ветка не влита)');
  });
});

describe('FLIP math', () => {
  const box = (left: number, top: number, width = 300, height = 100): Box => ({ left, top, width, height });

  it('invert = where it was seen minus where it rests', () => {
    expect(invert(box(10, 400), box(10, 100))).toEqual({ x: 0, y: 300 });
    expect(invert(box(700, 120), box(20, 140))).toEqual({ x: 680, y: -20 });
  });

  it('near ignores sub-pixel noise only', () => {
    expect(near(box(10, 10), box(10.3, 9.8))).toBe(true);
    expect(near(box(10, 10), box(10, 11))).toBe(false);
  });

  it('a size change is a reflow, not a move', () => {
    expect(sameSize(box(0, 0, 300, 100), box(50, 50, 300.5, 100))).toBe(true);
    expect(sameSize(box(0, 0, 300, 100), box(0, 0, 260, 100))).toBe(false);
    expect(sameSize(box(0, 0, 300, 100), box(0, 0, 300, 124))).toBe(false);
  });

  it('visibility is the centre inside the clip box', () => {
    const clip = box(0, 100, 300, 500);
    expect(centerInside(box(0, 80, 300, 100), clip)).toBe(true); // centre y = 130
    expect(centerInside(box(0, -10, 300, 100), clip)).toBe(false); // centre y = 40
    expect(centerInside(box(0, 560, 300, 100), clip)).toBe(false); // centre y = 610
    expect(centerInside(box(400, 200), clip)).toBe(false);
  });

  it('a clip is the part of the column inside the board: a phone column out of view hides all its cards', () => {
    const board = box(0, 0, 412, 700);
    expect(intersect(box(12, 50, 300, 900), board)).toEqual(box(12, 50, 300, 650));
    const next = intersect(box(412, 48, 412, 600), board);
    expect(next.width).toBe(0);
    expect(centerInside(box(424, 60), next)).toBe(false);
    expect(intersect(box(-200, 48, 412, 600), board)).toEqual(box(0, 48, 212, 600));
  });

  it('parses computed translate', () => {
    expect(parseTranslate('none')).toEqual({ x: 0, y: 0 });
    expect(parseTranslate('12px')).toEqual({ x: 12, y: 0 });
    expect(parseTranslate('12.5px -40px')).toEqual({ x: 12.5, y: -40 });
    expect(parseTranslate('1px 2px 0px')).toEqual({ x: 1, y: 2 });
    expect(parseTranslate('')).toEqual({ x: 0, y: 0 });
    expect(parseTranslate(undefined)).toEqual({ x: 0, y: 0 });
  });

  it('parses motion tokens; reduced motion (0ms) and garbage turn motion off', () => {
    expect(parseTime('200ms')).toBe(200);
    expect(parseTime(' 0.16s ')).toBe(160);
    expect(parseTime('.2s')).toBe(200);
    expect(parseTime('0ms')).toBe(0);
    expect(parseTime('')).toBe(0);
    expect(parseTime('fast')).toBe(0);
    expect(parseTime('-5ms')).toBe(0);
  });
});

describe('planVerticalFlip (T-369): rest-position FLIP without mid-flight inversion', () => {
  const item = (key: string, visualTop: number, over: Partial<FlipItemInput> = {}): FlipItemInput => ({
    key,
    visualTop,
    translateY: 0,
    moving: false,
    visible: true,
    dragged: false,
    ...over,
  });

  it('first mount records rest positions and produces no moves or enters', () => {
    const plan = planVerticalFlip([item('a', 10), item('b', 64)], null, null);
    expect([...plan.rest]).toEqual([['a', 10], ['b', 64]]);
    expect(plan.moves).toEqual([]);
    expect(plan.stops).toEqual([]);
    expect(plan.enters).toEqual([]);
  });

  it('unrelated re-render mid-flight subtracts active translateY and leaves the glide untouched', () => {
    // s1 inserted above b (54px tall): b shifted 100 -> 154, started translateY -54 -> 0
    const p1 = planVerticalFlip([item('s1', 100), item('b', 154)], new Map([['b', 100]]), null);
    expect(p1.enters).toEqual(['s1']);
    expect(p1.moves).toEqual([{ key: 'b', dy: -54 }]);
    expect(p1.rest.get('b')).toBe(154);

    // 40 ms later b is visually at 120 (translateY = -34); unrelated status render must not invert or restart b
    const p2 = planVerticalFlip(
      [item('s1', 100), item('b', 120, { translateY: -34, moving: true })],
      p1.rest,
      null,
    );
    expect(p2.moves).toEqual([]);
    expect(p2.stops).toEqual([]);
    expect(p2.enters).toEqual([]);
    expect(p2.rest.get('b')).toBe(154);
  });

  it('second rapid insertion mid-flight continues smoothly from current visual position with zero reversal', () => {
    const prev = new Map([['s1', 100], ['b', 154]]);
    // s2 inserted while b still has translateY = -24 (visually at 130); b now rests at 208 -> visualTop = 208 - 24 = 184
    const p = planVerticalFlip(
      [item('s1', 100), item('s2', 154), item('b', 184, { translateY: -24, moving: true })],
      prev,
      null,
    );
    expect(p.enters).toEqual(['s2']);
    expect(p.rest.get('b')).toBe(208);
    // 208 + (-78) = 130: exact visual continuity from where b stood on the previous frame
    expect(p.moves).toEqual([{ key: 'b', dy: -78 }]);
  });

  it('stops a running animation when layout lands directly on its current visual spot', () => {
    // b rested at 154 with translateY = -54 (visually at 100); row above disappeared so b now rests at 100 (visualTop 46)
    const p = planVerticalFlip([item('b', 46, { translateY: -54, moving: true })], new Map([['b', 154]]), null);
    expect(p.rest.get('b')).toBe(100);
    expect(p.moves).toEqual([]);
    expect(p.stops).toEqual(['b']);
  });

  it('preserves previous rest coordinates while dragged and settles smoothly from captured positions', () => {
    const prev = new Map([['a', 10], ['b', 64]]);
    const duringDrag = planVerticalFlip(
      [item('a', 90, { dragged: true }), item('b', 10, { dragged: true })],
      prev,
      null,
    );
    expect([...duringDrag.rest]).toEqual([['a', 10], ['b', 64]]);
    expect(duringDrag.moves).toEqual([]);
    expect(duringDrag.enters).toEqual([]);

    // Drop commits: b is now at 10, a at 64; captured visual spots were b=10, a=60 (4px shy of final slot)
    const captured = new Map([['b', 10], ['a', 60]]);
    const settled = planVerticalFlip(
      [item('b', 10, { moving: true }), item('a', 64)],
      duringDrag.rest,
      captured,
    );
    expect(settled.moves).toEqual([{ key: 'a', dy: -4 }]);
    expect(settled.stops).toEqual(['b']);
  });

  it('skips enter animations for off-screen new items', () => {
    const p = planVerticalFlip(
      [item('a', 10), item('off', 900, { visible: false })],
      new Map([['a', 10]]),
      null,
    );
    expect(p.enters).toEqual([]);
    expect(p.rest.get('off')).toBe(900);
  });
});
