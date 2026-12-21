import { describe, expect, it } from 'vitest';
import {
  LABEL,
  LOOP_TEXT,
  estimateWidth,
  graphFocus,
  labelRole,
  neighbours,
  nodeTitle,
  pairTitle,
  placeLabels,
  plateLines,
  wrapText,
  type Box,
  type GraphLink,
  type LabelNode,
  type LabelRole,
  type NodeRole,
  type PlacedLabel,
  type TitledPair,
} from './graph';

const E: GraphLink[] = [
  { from: 'T-003', to: 'T-002', kind: 'depends_on' },
  { from: 'T-002', to: 'T-001', kind: 'parent' },
  { from: 'T-004', to: 'T-002', kind: 'related' },
  { from: 'T-005', to: 'T-006', kind: 'related' },
  { from: 'D-2026-10-18-T002', to: 'T-002', kind: 'decision' },
];

describe('focus', () => {
  it('neighbours: both directions, no self', () => {
    expect([...neighbours(E, 'T-002')].sort()).toEqual(['D-2026-10-18-T002', 'T-001', 'T-003', 'T-004']);
    expect([...neighbours(E, 'T-006')]).toEqual(['T-005']);
    expect(neighbours(E, 'T-404').size).toBe(0);
    expect(neighbours([{ from: 'T-001', to: 'T-001', kind: 'related' }], 'T-001').size).toBe(0);
  });

  it('nothing selected and no search → nothing dimmed', () => {
    const f = graphFocus(E, null, null);
    expect(['T-001', 'T-005'].map((id) => f.nodeFaded(id))).toEqual([false, false]);
    expect(E.map((e) => f.edgeFaded(e))).toEqual([false, false, false, false, false]);
  });

  it('selected → it, its neighbours and the edges that touch it', () => {
    const f = graphFocus(E, 'T-003', null);
    expect(f.id).toBe('T-003');
    expect(['T-003', 'T-002', 'T-001', 'T-004', 'T-005'].map((id) => f.nodeFaded(id))).toEqual([false, false, true, true, true]);
    // T-002 → T-001 joins a neighbour to a stranger: dimmed
    expect(E.map((e) => f.edgeFaded(e))).toEqual([false, true, true, true, true]);
  });

  it('search → the matches and their edges; search with a selection → the union', () => {
    const isMatch = (id: string) => id === 'T-005';
    const s = graphFocus(E, null, isMatch);
    expect(['T-005', 'T-006', 'T-002'].map((id) => s.nodeFaded(id))).toEqual([false, true, true]);
    expect(E.map((e) => s.edgeFaded(e))).toEqual([true, true, true, false, true]);
    const u = graphFocus(E, 'T-003', isMatch);
    expect(['T-003', 'T-002', 'T-005', 'T-001'].map((id) => u.nodeFaded(id))).toEqual([false, false, false, true]);
    expect(E.map((e) => u.edgeFaded(e))).toEqual([false, true, true, false, true]);
  });
});

describe('tooltips', () => {
  const titles: Record<string, string> = {
    'T-001': 'Хранилище задач',
    'T-002': 'Кэш ответов API',
    'T-003': 'Логи кэша',
    'T-004': 'Сброс кэша',
    'D-2026-10-18-T002': 'Кэш в памяти процесса',
  };
  const ref = (id: string) => (titles[id] ? `${id} «${titles[id]}»` : id);
  const reasons: Record<string, Record<string, string>> = {
    'T-003': { 'T-002': 'логировать нечего, пока нет кэша' },
    'T-002': { 'T-004': 'сброс по ключу даёт промахи' },
  };
  const reasonsOf = (id: string) => reasons[id];
  // one link as a pair: `from` owns it
  const one = (e: GraphLink): TitledPair => ({ down: e.from, up: e.to, kinds: [e.kind] });

  it('pair title: «кто» + виды связи + «с кем»: причина с карточки, которой принадлежит связь', () => {
    expect(pairTitle(one(E[0]), ref, reasonsOf)).toBe('T-003 «Логи кэша» зависит от T-002 «Кэш ответов API»: логировать нечего, пока нет кэша');
    expect(pairTitle(one(E[1]), ref, reasonsOf)).toBe('T-002 «Кэш ответов API» входит в T-001 «Хранилище задач»');
    expect(pairTitle(one(E[2]), ref, () => ({ 'T-002': '  две\nстроки ' }))).toBe('T-004 «Сброс кэша» связана с T-002 «Кэш ответов API»: две строки');
    expect(pairTitle(one(E[2]), ref, () => ({ 'T-002': '   ' }))).toBe('T-004 «Сброс кэша» связана с T-002 «Кэш ответов API»');
    expect(pairTitle(one(E[4]), ref, reasonsOf)).toBe('D-2026-10-18-T002 «Кэш в памяти процесса» — решение задачи T-002 «Кэш ответов API»');
    expect(pairTitle({ down: 'D-2', up: 'D-1', kinds: ['supersedes'] }, ref)).toBe('D-2 заменяет D-1');
    // every kind one card owns in one line, in the order of «Связи»; a loop says so on a line of its own
    expect(pairTitle({ down: 'T-003', up: 'T-002', kinds: ['parent', 'depends_on', 'related'] }, ref, reasonsOf)).toBe(
      'T-003 «Логи кэша» входит в и зависит от и связана с T-002 «Кэш ответов API»: логировать нечего, пока нет кэша',
    );
    expect(pairTitle({ down: 'T-003', up: 'T-002', kinds: ['depends_on'], loop: true }, ref)).toBe(`T-003 «Логи кэша» зависит от T-002 «Кэш ответов API»\n${LOOP_TEXT}`);
  });

  it('pair title: the other card\'s kinds — a line of their own, with that card\'s reason', () => {
    // T-003 is a part of T-002, and T-002 waits for it: two lines, each with its own owner and reason
    const p: TitledPair = { down: 'T-003', up: 'T-002', kinds: ['parent'], back: ['depends_on'] };
    const own: Record<string, Record<string, string>> = { 'T-003': { 'T-002': 'часть кэша' }, 'T-002': { 'T-003': 'без логов не выпустить' } };
    const why = (id: string) => own[id];
    expect(pairTitle(p, ref, why)).toBe('T-003 «Логи кэша» входит в T-002 «Кэш ответов API»: часть кэша\nT-002 «Кэш ответов API» зависит от T-003 «Логи кэша»: без логов не выпустить');
    // «связана с» listed by both cards
    expect(pairTitle({ down: 'T-004', up: 'T-002', kinds: ['related'], back: ['related'] }, ref, reasonsOf)).toBe(
      'T-004 «Сброс кэша» связана с T-002 «Кэш ответов API»\nT-002 «Кэш ответов API» связана с T-004 «Сброс кэша»: сброс по ключу даёт промахи',
    );
  });

  it('node title: number with the title, status and session in words', () => {
    expect(nodeTitle({ id: 'T-002', kind: 'task', label: 'Кэш ответов API', status: 'doing', live: 'waiting' })).toBe('T-002 «Кэш ответов API» — в работе, ждёт тебя');
    expect(nodeTitle({ id: 'T-001', kind: 'task', label: 'Хранилище задач', status: 'backlog', live: null })).toBe('T-001 «Хранилище задач» — в очереди');
    expect(nodeTitle({ id: 'D-1', kind: 'record', label: 'Кэш в памяти', status: 'accepted' })).toBe('D-1 «Кэш в памяти» — действует');
    expect(nodeTitle({ id: 'T-009', kind: 'task', label: '', status: 'done' })).toBe('T-009 — готова');
  });
});

const node = (p: Partial<LabelNode> & Pick<LabelNode, 'id' | 'x' | 'y'>): LabelNode => ({ kind: 'task', title: '', role: 'other', faded: false, ext: 13, ...p });
const ids = (ls: PlacedLabel[]) => ls.map((l) => l.id).sort();
const texts = (ls: PlacedLabel[], id: string) => ls.find((l) => l.id === id)?.lines.map((l) => l.text);
const lineY = (ls: PlacedLabel[], id: string) => ls.find((l) => l.id === id)!.lines[0].y;
const overlap = (a: Box, b: Box) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
const covers = (b: Box, n: LabelNode) => {
  const dx = Math.max(b.x0, Math.min(n.x, b.x1)) - n.x;
  const dy = Math.max(b.y0, Math.min(n.y, b.y1)) - n.y;
  return dx * dx + dy * dy < n.ext * n.ext;
};

describe('labels', () => {
  it('role: the strongest reason wins', () => {
    const focus = graphFocus(E, 'T-003', null);
    const c = (waiting = false, isMatch: ((id: string) => boolean) | null = null) => ({ focus, isMatch, waiting });
    expect(labelRole('T-003', c(true, () => true))).toBe('focus');
    expect(labelRole('T-002', c(true, () => true))).toBe('near');
    expect(labelRole('T-005', c(true, (id) => id === 'T-005'))).toBe('match');
    expect(labelRole('T-005', c(true))).toBe('waiting');
    expect(labelRole('T-005', c())).toBe('other');
  });

  it('number: everywhere from k = 0.6; below that only where it matters', () => {
    const ns = [
      node({ id: 'T-001', x: 0, y: 0 }),
      node({ id: 'T-002', x: 300, y: 0, role: 'waiting' }),
      node({ id: 'T-003', x: 600, y: 0, role: 'near', title: 'Логи кэша' }),
      node({ id: 'T-004', x: 900, y: 0, title: 'Под курсором' }),
    ];
    expect(ids(placeLabels(ns, 1))).toEqual(['T-001', 'T-002', 'T-003', 'T-004']);
    expect(ids(placeLabels(ns, LABEL.idMinK))).toEqual(['T-001', 'T-002', 'T-003', 'T-004']);
    expect(ids(placeLabels(ns, 0.5))).toEqual(['T-002', 'T-003']);
    expect(ids(placeLabels(ns, 0.5, { hover: 'T-004' }))).toEqual(['T-002', 'T-003', 'T-004']);
  });

  it('title only for the hovered, the selected, neighbours and search matches', () => {
    const roles: NodeRole[] = ['other', 'focus', 'near', 'match', 'waiting', 'other'];
    const ns = roles.map((role, i) => node({ id: `T-00${i + 1}`, x: i * 400, y: 0, role, title: 'Кэш ответов API' }));
    const ls = placeLabels(ns, 1, { hover: 'T-001' });
    expect(roles.map((_, i) => texts(ls, `T-00${i + 1}`))).toEqual([
      ['T-001', 'Кэш ответов API'],
      ['T-002', 'Кэш ответов API'],
      ['T-003', 'Кэш ответов API'],
      ['T-004', 'Кэш ответов API'],
      ['T-005'],
      ['T-006'],
    ]);
    expect(ls.find((l) => l.id === 'T-001')!.role).toBe('hover');
    // a node without a title: just the number
    expect(texts(placeLabels([node({ id: 'T-007', x: 0, y: 0, role: 'focus', title: '  ' })], 1), 'T-007')).toEqual(['T-007']);
  });

  it('a long title is cut at a word', () => {
    const ls = placeLabels([node({ id: 'T-001', x: 0, y: 0, role: 'focus', title: 'Очень длинное название задачи, которое не влезает в подпись графа' })], 1);
    const t = texts(ls, 'T-001')![1];
    expect(t.length).toBeLessThanOrEqual(LABEL.titleChars);
    expect(t).toBe('Очень длинное название задачи…');
  });

  it('records: never a number; the title zoomed in (k ≥ 1.2) or when it matters', () => {
    const r = node({ id: 'D-2026-10-18-T002', kind: 'record', x: 0, y: 0, title: 'Кэш в памяти процесса' });
    expect(placeLabels([r], 1)).toEqual([]);
    expect(texts(placeLabels([r], LABEL.recordTitleMinK), r.id)).toEqual(['Кэш в памяти процесса']);
    expect(texts(placeLabels([{ ...r, role: 'near' }], 0.3), r.id)).toEqual(['Кэш в памяти процесса']);
    expect(texts(placeLabels([r], 0.3, { hover: r.id }), r.id)).toEqual(['Кэш в памяти процесса']);
  });

  it('geometry: under the node `gap` px clear of its outer radius, lines 16 px apart; level with it on the sides', () => {
    const { gap, pad, ascent, lineH } = LABEL;
    const [l] = placeLabels([node({ id: 'T-001', x: 100, y: 100, ext: 20, role: 'focus', title: 'Кэш' })], 1);
    expect([l.side, l.x, l.anchor]).toEqual(['below', 100, 'middle']);
    expect(l.box.y0).toBe(100 + 20 + gap);
    expect(l.lines.map((x) => x.y)).toEqual([100 + 20 + gap + pad + ascent, 100 + 20 + gap + pad + ascent + lineH]);
    // blocked below and above → to the right, text starting `gap + pad` from the node, centred on it
    const right = placeLabels([node({ id: 'T-001', x: 0, y: 0, ext: 10 }), node({ id: 'T-002', x: 0, y: 30, ext: 8 }), node({ id: 'T-003', x: 0, y: -30, ext: 8 })], 1);
    const r = right.find((x) => x.id === 'T-001')!;
    expect([r.side, r.anchor, r.x, r.box.x0]).toEqual(['right', 'start', 10 + gap + pad, 10 + gap]);
    expect(r.lines[0].y).toBe(-lineH / 2 + ascent);
    // and to the left when the right is taken too
    const left = placeLabels(
      [node({ id: 'T-001', x: 0, y: 0, ext: 10 }), node({ id: 'T-002', x: 0, y: 30, ext: 8 }), node({ id: 'T-003', x: 0, y: -30, ext: 8 }), node({ id: 'T-004', x: 30, y: 0, ext: 8 })],
      1,
    );
    const lf = left.find((x) => x.id === 'T-001')!;
    expect([lf.side, lf.anchor, lf.x, lf.box.x1]).toEqual(['left', 'end', -10 - gap - pad, -10 - gap]);
  });

  it('a crowded neighbour moves above its node', () => {
    const sel = node({ id: 'T-001', x: 0, y: 0, role: 'focus', title: 'Кэш ответов API для поиска' });
    const near = node({ id: 'T-002', x: 40, y: 0, role: 'near', title: 'Логи кэша' });
    const ls = placeLabels([near, sel], 1);
    expect(ls.map((l) => [l.id, l.side])).toEqual([
      ['T-002', 'above'],
      ['T-001', 'below'],
    ]);
    expect(texts(ls, 'T-002')).toEqual(['T-002', 'Логи кэша']);
    expect(lineY(ls, 'T-002')).toBeLessThan(0);
  });

  it('no room for the title on any side → the neighbour keeps only its number', () => {
    // the selected label below spans both nodes, a node right above blocks the top; one line fits on the right
    const sel = node({ id: 'T-001', x: 0, y: 0, ext: 10, role: 'focus', title: 'Очень длинное название' });
    const near = node({ id: 'T-002', x: 60, y: 0, ext: 10, role: 'near', title: 'Ещё одно длинное название' });
    const top = node({ id: 'T-003', x: 60, y: -40, ext: 10 });
    const ls = placeLabels([near, sel, top], 1);
    expect(texts(ls, 'T-002')).toEqual(['T-002']);
    expect(ls.find((l) => l.id === 'T-002')!.side).toBe('right');
  });

  it('the selected label is shown even with no free spot (below, painted last)', () => {
    const sel = node({ id: 'T-001', x: 0, y: 0, ext: 10, role: 'focus', title: 'Кэш' });
    const around = [
      node({ id: 'T-002', x: 0, y: 25, ext: 10 }),
      node({ id: 'T-003', x: 0, y: -25, ext: 10 }),
      node({ id: 'T-004', x: 30, y: 0, ext: 10 }),
      node({ id: 'T-005', x: -30, y: 0, ext: 10 }),
    ];
    const ls = placeLabels([sel, ...around], 1);
    expect(texts(ls, 'T-001')).toEqual(['T-001', 'Кэш']);
    expect(ls.at(-1)).toMatchObject({ id: 'T-001', side: 'below' });
    // T-002 is boxed in by the selected label; the others find a free side
    expect(ids(ls)).toEqual(['T-001', 'T-003', 'T-004', 'T-005']);
    // hovering the selected node keeps its label as it is
    const hov = placeLabels([sel, ...around], 1, { hover: 'T-001' });
    expect(hov).toEqual(ls);
  });

  it('hovering adds the title in place and moves nothing else', () => {
    const ns = [node({ id: 'T-001', x: 0, y: 0, title: 'Кэш ответов API' }), node({ id: 'T-002', x: 90, y: 0 }), node({ id: 'T-003', x: -10, y: 80 })];
    const others = (ls: PlacedLabel[]) => ls.filter((l) => l.id !== 'T-001');
    const base = placeLabels(ns, 1);
    const hov = placeLabels(ns, 1, { hover: 'T-001' });
    expect(others(hov)).toEqual(others(base));
    const a = base.find((l) => l.id === 'T-001')!;
    const b = hov.at(-1)!;
    expect([b.id, b.role, b.side, b.faded]).toEqual(['T-001', 'hover', a.side, false]);
    expect(b.lines.map((l) => l.text)).toEqual(['T-001', 'Кэш ответов API']);
    expect(b.lines[0].y).toBe(a.lines[0].y); // the number stays put, the title appears under it
    // boxed in: the hovered label covers its neighbours' labels, they stay where they were
    const crowd = [node({ id: 'T-001', x: 0, y: 0, title: 'Кэш ответов API' }), node({ id: 'T-002', x: 0, y: 40 }), node({ id: 'T-003', x: 0, y: -40 }), node({ id: 'T-004', x: 45, y: 0 }), node({ id: 'T-005', x: -45, y: 0 })];
    const c0 = placeLabels(crowd, 1);
    const c1 = placeLabels(crowd, 1, { hover: 'T-001' });
    expect(others(c1)).toEqual(others(c0));
    expect(c1.at(-1)).toMatchObject({ id: 'T-001', role: 'hover' });
    // a dimmed node under the cursor gets a bright label
    expect(placeLabels([node({ id: 'T-009', x: 0, y: 0, faded: true })], 1, { hover: 'T-009' })[0]).toMatchObject({ role: 'hover', faded: false });
  });

  it('a bright label may cover a dimmed node; a dimmed label never covers a bright one', () => {
    const lit = node({ id: 'T-001', x: 0, y: 0, ext: 10, role: 'near', title: 'Кэш ответов' });
    const dim = node({ id: 'T-002', x: 0, y: 30, ext: 6, faded: true });
    expect(lineY(placeLabels([lit, dim], 1), 'T-001')).toBeGreaterThan(0);
    const dim2 = node({ id: 'T-003', x: 0, y: 0, ext: 6, faded: true });
    const lit2 = node({ id: 'T-004', x: 0, y: 25, ext: 6 });
    const ls = placeLabels([dim2, lit2], 1);
    expect(lineY(ls, 'T-003')).toBeLessThan(0);
    expect(ls.find((l) => l.id === 'T-003')!.faded).toBe(true);
  });

  it('invariants on a dense graph: no overlaps but the hovered one, important labels present, paint order', () => {
    let seed = 7;
    const rnd = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const roles: NodeRole[] = ['near', 'match', 'waiting', 'other', 'other', 'other'];
    const ns: LabelNode[] = Array.from({ length: 120 }, (_, i) =>
      node({
        id: `T-${String(i).padStart(3, '0')}`,
        kind: i % 9 === 0 ? 'record' : 'task',
        x: rnd() * 900,
        y: rnd() * 600,
        ext: 6 + rnd() * 12,
        role: roles[i % roles.length],
        title: `Название задачи номер ${i}`,
        faded: i % 7 === 0,
      }),
    );
    ns[4] = { ...ns[4], role: 'focus', faded: false };
    for (const k of [0.4, 1, 2]) {
      const ls = placeLabels(ns, k, { hover: 'T-011' });
      for (let i = 0; i < ls.length; i++)
        for (let j = i + 1; j < ls.length; j++) if (overlap(ls[i].box, ls[j].box)) expect([ls[i].id, ls[j].id].includes('T-011')).toBe(true);
      for (const l of ls) {
        if (l.role === 'hover' || l.role === 'focus') continue;
        for (const o of ns) if (o.id !== l.id && (!o.faded || l.faded)) expect(covers(l.box, o)).toBe(false);
      }
      expect(ids(ls)).toEqual(expect.arrayContaining(['T-004', 'T-011']));
      const rank: LabelRole[] = ['hover', 'focus', 'near', 'match', 'waiting', 'other'];
      const r = ls.map((l) => rank.indexOf(l.role));
      expect(r).toEqual([...r].sort((a, b) => b - a));
      expect(ls.length).toBeGreaterThan(15);
    }
  });
});

describe('plates', () => {
  const plate = (p: Partial<LabelNode> & Pick<LabelNode, 'id' | 'x' | 'y'>): LabelNode => node({ ext: 0, hw: 60, hh: 16, ...p });

  it('a label goes around the plate, not a disc; a plate showing its own text is only an obstacle', () => {
    const a = plate({ id: 'T-001', x: 100, y: 100, role: 'focus', title: 'Хранилище задач' });
    const [only] = placeLabels([a], 0.3);
    expect(only.side).toBe('below');
    expect(only.box.y0).toBeGreaterThanOrEqual(100 + 16);
    // the place below is taken by a plate: the label goes above; the plate with its own text gets no label
    const b = plate({ id: 'T-002', x: 100, y: 140, role: 'near', title: 'Кэш', skip: true });
    const ls = placeLabels([a, b], 0.3);
    expect(ids(ls)).toEqual(['T-001']);
    expect(ls[0].side).toBe('above');
    expect(overlap(ls[0].box, { x0: 40, x1: 160, y0: 124, y1: 156 })).toBe(false);
    // hovering a plate that shows its own text adds nothing
    expect(ids(placeLabels([a, b], 0.3, { hover: 'T-002' }))).toEqual(['T-001']);
  });

  it('lines by zoom: 16 px each, 8 px of air', () => {
    expect([0.3, 0.375, 0.5, 0.625, 0.7, 0.875, 1, 2].map((k) => plateLines(64, k))).toEqual([0, 1, 1, 2, 2, 3, 3, 7]);
    expect(plateLines(32, 1)).toBe(1);
    expect(plateLines(32, 0.7)).toBe(0);
  });

  it('wrap: at spaces, no line wider than the box, «…» closes the last one', () => {
    const m = estimateWidth;
    const ten = m('абвгдежзий', 'sans');
    expect(wrapText('один два три четыре', ten, 3, 'sans', m)).toEqual(['один два', 'три четыре']);
    expect(wrapText('один два три четыре', ten, 1, 'sans', m)).toEqual(['один два…']);
    // a word longer than a line is cut and goes on
    expect(wrapText('абвгдежзийклмн', ten, 2, 'sans', m)).toEqual(['абвгдежзий', 'клмн']);
    const title = 'Сделать граф задач более читаемым для человека';
    for (const w of [60, 120, 220]) for (const line of wrapText(title, w, 2, 'sans-medium', m)) expect(m(line, 'sans-medium')).toBeLessThanOrEqual(w);
    expect(wrapText(title, 2000, 2, 'sans', m)).toEqual([title]);
    expect(wrapText('', 100, 2, 'sans', m)).toEqual([]);
    expect(wrapText('текст', 100, 0, 'sans', m)).toEqual([]);
    // a cut never splits a character made of two UTF-16 units
    for (const line of [...wrapText('🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀', 30, 2, 'sans', m), ...wrapText('аааааааа🚀🚀 бб', ten * 0.9, 2, 'sans', m)]) {
      expect(line).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    }
  });
});
