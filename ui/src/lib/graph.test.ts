import { describe, expect, it } from 'vitest';
import { LOOP_TEXT, graphFocus, neighbours, nodeTitle, pairTitle, wrapText, type GraphLink, type TitledPair } from './graph';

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
    expect(nodeTitle({ id: 'T-010', kind: 'task', label: 'Слияние', status: 'done', live: 'merge' })).toBe('T-010 «Слияние» — готова, ждёт слияния');
    expect(nodeTitle({ id: 'T-011', kind: 'task', label: 'Выкладка', status: 'done', live: 'release' })).toBe('T-011 «Выкладка» — готова, идёт выкладка');
  });
});

describe('network labels', () => {
  it('wrap: at spaces, no line wider than the box, «…» closes the last one', () => {
    const m = (text: string, _font: string) => text.length * 7;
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
