import { describe, expect, it } from 'vitest';
import { Axis, plural, scrollToShow, visibleSpan } from './sheetlayout';

describe('ось строк или столбцов', () => {
  const ax = new Axis(5, (i) => [10, 20, 0, 30, 40][i]);

  it('начала — суммы размеров; скрытый — ноль', () => {
    expect([0, 1, 2, 3, 4, 5].map((i) => ax.start(i))).toEqual([0, 10, 30, 30, 60, 100]);
    expect(ax.size(2)).toBe(0);
    expect(ax.total).toBe(100);
  });

  it('элемент под точкой: последний, начатый до неё; за краями — крайние', () => {
    expect(ax.at(0)).toBe(0);
    expect(ax.at(9.9)).toBe(0);
    expect(ax.at(10)).toBe(1);
    // скрытая 2 и 3 начинаются в 30: точка 30 — у 3 (последняя из начатых)
    expect(ax.at(30)).toBe(3);
    expect(ax.at(99)).toBe(4);
    expect(ax.at(1e9)).toBe(4);
    expect(ax.at(-5)).toBe(0);
    expect(new Axis(0, () => 1).at(5)).toBe(0);
  });

  it('миллион строк считается быстро', () => {
    const t = performance.now();
    const big = new Axis(1_048_576, (i) => (i % 7 === 0 ? 30 : 20));
    expect(big.at(big.start(777_777))).toBe(777_777);
    expect(performance.now() - t).toBeLessThan(2000);
  });
});

describe('что рисовать на экране', () => {
  const rows = new Axis(1000, () => 20);

  it('окно без закреплённых: видимые плюс запас, шагами по 8', () => {
    // прокрутка 0, высота 200, шапка 24: видно строки 0 … 8
    const s = visibleSpan(rows, 0, 0, 200, 24, 1, 2);
    expect(s.from).toBe(0);
    expect(s.to).toBeGreaterThanOrEqual(11);
    expect(s.to % 8).toBe(0);
    // прокрутили на 2000 px — строка 100 сверху
    const t = visibleSpan(rows, 0, 2000, 200, 24, 1, 0);
    expect(t.from).toBeLessThanOrEqual(100);
    expect(t.to).toBeGreaterThanOrEqual(109);
    expect(t.to - t.from).toBeLessThan(30);
  });

  it('закреплённые строки не в окне; масштаб ×2 — вдвое меньше строк', () => {
    const s = visibleSpan(rows, 3, 0, 400, 24, 1, 0);
    expect(s.from).toBe(3);
    const z1 = visibleSpan(rows, 0, 4000, 400, 24, 1, 0);
    const z2 = visibleSpan(rows, 0, 8000, 400, 24, 2, 0);
    expect(z2.to - z2.from).toBeLessThanOrEqual(z1.to - z1.from);
    expect(z2.from).toBeLessThanOrEqual(200);
  });

  it('конец листа не превышается', () => {
    const s = visibleSpan(new Axis(5, () => 20), 0, 0, 2000, 24, 1, 10);
    expect(s).toEqual({ from: 0, to: 5 });
    expect(visibleSpan(new Axis(2, () => 20), 2, 0, 100, 24, 1, 1)).toEqual({ from: 2, to: 2 });
  });
});

describe('прокрутка к выбранной ячейке', () => {
  const rows = new Axis(100, () => 20);

  it('видна — прокрутка та же; ниже экрана — ровно до низа; выше — до шапки и закреплённых', () => {
    // экран 200 px, шапка 24: строки до 8 видны
    expect(scrollToShow(rows, 0, 5, 0, 200, 24, 1)).toBe(0);
    // строка 20: низ на 24 + 420 = 444 → прокрутка 244
    expect(scrollToShow(rows, 0, 20, 0, 200, 24, 1)).toBe(244);
    // с закреплённой строкой 0 (20 px) строка 10 сверху уходит под неё
    expect(scrollToShow(rows, 1, 10, 400, 200, 24, 1)).toBe(180);
    expect(scrollToShow(rows, 1, 0, 400, 200, 24, 1)).toBe(400);
  });

  it('ячейка выше экрана, чем он сам, — её верх у шапки', () => {
    const tall = new Axis(3, (i) => (i === 1 ? 1000 : 20));
    expect(scrollToShow(tall, 0, 1, 0, 200, 24, 1)).toBe(20);
  });
});

describe('числительные', () => {
  it('1 ячейка, 2 ячейки, 5 ячеек, 11 ячеек, 21 ячейка', () => {
    const w = (n: number) => plural(n, 'ячейка', 'ячейки', 'ячеек');
    expect([1, 2, 4, 5, 11, 12, 14, 21, 22, 25, 111, 101].map(w)).toEqual(['ячейка', 'ячейки', 'ячейки', 'ячеек', 'ячеек', 'ячеек', 'ячеек', 'ячейка', 'ячейки', 'ячеек', 'ячеек', 'ячейка']);
  });
});
