import { describe, expect, it } from 'vitest';
import {
  CANVAS_BUDGET,
  CANVAS_DESK,
  CANVAS_TOUCH,
  CSS_PER_PT,
  FIT_MAX_NATURAL,
  KEEP_AROUND,
  MOUNT_ALL_MAX,
  MOUNT_AROUND,
  SPACING_DESK,
  SPACING_TOUCH,
  anchorAt,
  canvasDensity,
  canvasSize,
  currentPage,
  drawOrder,
  fitScale,
  keepsCanvas,
  layoutPages,
  mountRange,
  overBudget,
  parsePageInput,
  scrollForAnchor,
  scrollToPage,
  visibleRange,
  widthZoom,
} from './pdflayout';

const LETTER = { w: 612, h: 792 };
const A4 = { w: 595.28, h: 841.89 };

describe('масштаб «по ширине» (зум 1)', () => {
  it('телефон: страница во всю ширину минус поля', () => {
    const s = fitScale(LETTER.w, 390, SPACING_TOUCH.pad);
    expect(s).toBeCloseTo((390 - 16) / 612, 6);
    expect(Math.round(LETTER.w * s)).toBe(374);
  });

  it('ПК: не крупнее 1,25 натуральной величины, хотя места больше', () => {
    const s = fitScale(LETTER.w, 1400, SPACING_DESK.pad);
    expect(s).toBeCloseTo(CSS_PER_PT * FIT_MAX_NATURAL, 6);
    expect(Math.round(LETTER.w * s)).toBe(1020);
  });

  it('зум «по ширине» на ПК больше 1, на телефоне ровно 1', () => {
    // the page and its padding, both scaled, fill the window: 1400 / (1020 + 32)
    expect(widthZoom(LETTER.w, 1400, SPACING_DESK.pad)).toBeCloseTo(1400 / 1052, 6);
    const l = layoutPages([LETTER], widthZoom(LETTER.w, 1400, SPACING_DESK.pad), 1400, SPACING_DESK);
    expect(l.width).toBe(1400);
    expect(widthZoom(LETTER.w, 390, SPACING_TOUCH.pad)).toBeCloseTo(1, 9);
  });

  it('пустые и злые входы не дают ни нуля, ни NaN', () => {
    for (const [ref, view] of [
      [0, 390],
      [-5, 390],
      [Number.NaN, 390],
      [612, 0],
      [612, -10],
      [612, Number.NaN],
    ]) {
      const s = fitScale(ref, view, 8);
      expect(Number.isFinite(s) && s > 0, `${ref} ${view}`).toBe(true);
      expect(Number.isFinite(widthZoom(ref, view, 8))).toBe(true);
    }
  });
});

describe('страницы столбиком', () => {
  it('телефон: целые px, по центру, зазоры и поля', () => {
    const l = layoutPages([LETTER, LETTER, LETTER], 1, 390, SPACING_TOUCH);
    expect(l.width).toBe(390);
    expect(l.pages.map((p) => p.top)).toEqual([8, 8 + 484 + 8, 8 + 2 * (484 + 8)]);
    for (const p of l.pages) {
      expect(p).toMatchObject({ left: 8, w: 374, h: 484 });
      expect(p.scale).toBeCloseTo(374 / 612, 9);
      for (const v of [p.top, p.left, p.w, p.h]) expect(Number.isInteger(v)).toBe(true);
    }
    expect(l.height).toBe(8 + 3 * 484 + 2 * 8 + 8);
  });

  it('ПК: страница 1,25 натуральной величины, содержимое по ней (окно шире — его центрует CSS)', () => {
    const l = layoutPages([LETTER], 1, 1400, SPACING_DESK);
    expect(l.pages[0]).toMatchObject({ w: 1020, h: 1320, left: 16, top: 16 });
    expect(l.width).toBe(1052);
  });

  it('альбомная страница среди книжных — во всю ширину, не шире экрана', () => {
    const l = layoutPages([A4, { w: A4.h, h: A4.w }, A4], 1, 390, SPACING_TOUCH);
    expect(l.width).toBe(390);
    expect(l.pages[1].w).toBe(374);
    expect(l.pages[1].scale).toBeLessThan(l.pages[0].scale);
    expect(l.pages[1].h).toBe(Math.round((374 * A4.w) / A4.h));
    // a narrower page keeps the first page's scale (not blown up)
    const n = layoutPages([A4, { w: A4.w / 2, h: A4.h / 2 }], 1, 390, SPACING_TOUCH);
    expect(n.pages[1].scale).toBeCloseTo(n.pages[0].scale, 9);
    expect(Math.abs(n.pages[1].left - (390 - n.pages[1].w) / 2)).toBeLessThanOrEqual(1);
  });

  it('зум масштабирует всё целиком: страницы, зазоры, поля', () => {
    const sizes = Array.from({ length: 200 }, (_, i) => (i % 7 === 3 ? { w: A4.h, h: A4.w } : A4));
    const one = layoutPages(sizes, 1, 390, SPACING_TOUCH);
    for (const z of [0.25, 0.67, 1.1, 2.5, 5]) {
      const l = layoutPages(sizes, z, 390, SPACING_TOUCH);
      // every edge stays within a pixel of the layout at 1 scaled by z: the anchor of useDocZoom holds on page 200
      for (const i of [0, 1, 99, 199]) {
        expect(Math.abs(l.pages[i].top - one.pages[i].top * z)).toBeLessThanOrEqual(0.5 + 0.5 * z);
        expect(Math.abs(l.pages[i].left - one.pages[i].left * z)).toBeLessThanOrEqual(0.5 + 0.5 * z);
        expect(l.pages[i].scale).toBeCloseTo(one.pages[i].scale * z, 9);
      }
      expect(Math.abs(l.height - one.height * z)).toBeLessThanOrEqual(1 + z);
      // 390 × z whole px (1.1 → 429, not the 430 of the float 429.00000000000006); narrower than the window too
      expect(l.width).toBe(Math.ceil(Math.round(390 * z * 1e6) / 1e6));
    }
  });

  it('края округлены на месте: страница не уезжает от округления верхних', () => {
    const odd = { w: 612, h: 792.3 };
    const l = layoutPages(Array.from({ length: 500 }, () => odd), 1, 390, SPACING_TOUCH);
    const s = l.pages[0].scale;
    const exactTop = 8 + 499 * (792.3 * s + 8);
    expect(Math.abs(l.pages[499].top - exactTop)).toBeLessThanOrEqual(0.5);
    for (let i = 1; i < 500; i++) expect(l.pages[i].top).toBeGreaterThanOrEqual(l.pages[i - 1].top + l.pages[i - 1].h);
  });

  it('пустой документ, битый размер, злой зум', () => {
    expect(layoutPages([], 1, 390, SPACING_TOUCH)).toMatchObject({ pages: [], width: 16, height: 16 });
    const l = layoutPages([{ w: Number.NaN, h: 0 }], 1, 390, SPACING_TOUCH);
    expect(l.pages[0]).toMatchObject({ w: 374, h: Math.round((374 * 792) / 612) });
    for (const z of [Number.NaN, 0, -1]) expect(layoutPages([LETTER], z, 390, SPACING_TOUCH).pages[0].w).toBe(374);
    const unmeasured = layoutPages([LETTER], 1, 0, SPACING_TOUCH);
    expect(unmeasured.pages[0].w).toBeGreaterThanOrEqual(1);
  });
});

describe('бюджет пикселей холстов', () => {
  it('сверх бюджета уходят дальние, нарисованные сейчас — никогда', () => {
    const P = CANVAS_TOUCH.pixels;
    // seen 10..10; held 7..13 at the cap each (a phone at 500 %)
    const held = [7, 8, 9, 10, 11, 12, 13].map((i) => ({ i, px: P }));
    const out = overBudget(held, 10, 10, CANVAS_BUDGET * P);
    // 7 and 13 are 3 away, 8 is 2 away (the upper one first of equals): 9…12 stay, 4 × the cap
    expect(out.sort((a, b) => a - b)).toEqual([7, 8, 13]);
    // in budget: nothing
    expect(overBudget(held.slice(2, 5), 10, 10, CANVAS_BUDGET * P)).toEqual([]);
    // never the seen ones and their neighbours, even far over the budget
    expect(overBudget([9, 10, 11].map((i) => ({ i, px: 10 * P })), 10, 10, P)).toEqual([]);
    expect(overBudget([], 0, 0, 0)).toEqual([]);
  });
});

describe('какие страницы видны и какая текущая', () => {
  // three pages of 100 at 10, 120, 230 (gap 10), content 340
  const pages = [
    { top: 10, left: 0, w: 50, h: 100 },
    { top: 120, left: 0, w: 50, h: 100 },
    { top: 230, left: 0, w: 50, h: 100 },
  ];

  it('диапазон видимых, граница не считается', () => {
    expect(visibleRange(pages, 0, 50)).toEqual({ first: 0, last: 0 });
    expect(visibleRange(pages, 0, 111)).toEqual({ first: 0, last: 0 });
    expect(visibleRange(pages, 0, 121)).toEqual({ first: 0, last: 1 });
    expect(visibleRange(pages, 105, 20)).toEqual({ first: 0, last: 1 });
    expect(visibleRange(pages, 110, 9)).toBeNull(); // only the gap
    expect(visibleRange(pages, 0, 1000)).toEqual({ first: 0, last: 2 });
    expect(visibleRange([], 0, 100)).toBeNull();
    expect(visibleRange(pages, 0, 0)).toBeNull();
  });

  it('текущая — та, что занимает больше окна; при равенстве — верхняя', () => {
    expect(currentPage(pages, 0, 100, 340)).toBe(0);
    expect(currentPage(pages, 80, 100, 340)).toBe(1); // 30 of page 1, 60 of page 2
    expect(currentPage(pages, 65, 110, 340)).toBe(1); // 45 of page 1 (65…110), 55 of page 2 (120…175)
    expect(currentPage(pages, 60, 110, 340)).toBe(0); // 50 and 50: the upper one
  });

  it('прокрутка до конца — последняя страница, даже короткая', () => {
    const tall = [
      { top: 10, left: 0, w: 50, h: 300 },
      { top: 320, left: 0, w: 50, h: 40 },
    ];
    expect(currentPage(tall, 120, 250, 370)).toBe(1);
    expect(currentPage(tall, 0, 370, 370)).toBe(0); // the whole document seen, not scrolled
  });

  it('окно в зазоре — страница над ним', () => {
    expect(currentPage(pages, 111, 5, 340)).toBe(0);
    expect(currentPage([], 0, 100, 0)).toBe(0);
  });
});

describe('переход к странице и якорь прокрутки', () => {
  it('переход ставит верх страницы под верх окна с половиной зазора', () => {
    const l = layoutPages([LETTER, LETTER, LETTER], 1, 400, SPACING_DESK);
    expect(scrollToPage(l, 0)).toBe(8);
    expect(scrollToPage(l, 2)).toBe(l.pages[2].top - 8);
    expect(scrollToPage(l, 99)).toBe(l.pages[2].top - 8);
    expect(scrollToPage(layoutPages([LETTER, LETTER], 3, 400, SPACING_DESK), 1)).toBe(layoutPages([LETTER, LETTER], 3, 400, SPACING_DESK).pages[1].top - 24);
    expect(scrollToPage(layoutPages([], 1, 400, SPACING_DESK), 0)).toBe(0);
  });

  it('новая раскладка возвращает то же место страницы под верх окна', () => {
    const a = layoutPages([LETTER, LETTER, LETTER], 1, 400, SPACING_DESK);
    const top = a.pages[1].top + a.pages[1].h * 0.25;
    const anchor = anchorAt(a.pages, top)!;
    expect(anchor.page).toBe(1);
    expect(anchor.frac).toBeCloseTo(0.25, 9);
    // the first page turned out landscape (shorter): the second moves up, the anchor follows it
    const b = layoutPages([{ w: 792, h: 612 }, LETTER, LETTER], 1, 400, SPACING_DESK);
    expect(b.pages[1].top).toBeLessThan(a.pages[1].top);
    expect(scrollForAnchor(b.pages, anchor)).toBe(Math.round(b.pages[1].top + b.pages[1].h * 0.25));
    expect(anchorAt([], 10)).toBeNull();
  });

  it('якорь в поле над первой страницей — отрицательная доля', () => {
    const a = layoutPages([LETTER], 1, 400, SPACING_DESK);
    const anchor = anchorAt(a.pages, 0)!;
    expect(anchor.page).toBe(0);
    expect(anchor.frac).toBeLessThan(0);
    expect(scrollForAnchor(a.pages, anchor)).toBe(0);
  });
});

describe('плотность холста под потолок пикселей', () => {
  it('обычный размер — плотность экрана', () => {
    expect(canvasDensity(374, 484, 2, CANVAS_TOUCH)).toBe(2);
    expect(canvasDensity(1020, 1320, 1.25, CANVAS_DESK)).toBe(1.25);
  });

  it('большой зум на телефоне: холст не больше 5 МП, плотность падает', () => {
    const w = 374 * 5;
    const h = 484 * 5;
    const d = canvasDensity(w, h, 2, CANVAS_TOUCH);
    expect(d).toBeLessThan(2);
    const { cw, ch } = canvasSize(w, h, d);
    expect(cw * ch).toBeLessThanOrEqual(CANVAS_TOUCH.pixels);
    expect(cw * ch).toBeGreaterThan(CANVAS_TOUCH.pixels * 0.99);
  });

  it('очень длинная страница: сторона не больше потолка', () => {
    const d = canvasDensity(300, 40_000, 2, CANVAS_TOUCH);
    const { cw, ch } = canvasSize(300, 40_000, d);
    expect(ch).toBeLessThanOrEqual(CANVAS_TOUCH.side);
    expect(cw * ch).toBeLessThanOrEqual(CANVAS_TOUCH.pixels);
  });

  it('злые входы: плотность конечна, холст хотя бы 1 px', () => {
    expect(canvasDensity(100, 100, Number.NaN, CANVAS_DESK)).toBe(1);
    expect(canvasDensity(100, 100, 0, CANVAS_DESK)).toBe(1);
    expect(canvasDensity(0, 100, 2, CANVAS_DESK)).toBe(2);
    expect(canvasSize(0.2, 0.2, 1)).toEqual({ cw: 1, ch: 1 });
  });
});

describe('какие страницы рисуются, держат холст и стоят в DOM', () => {
  it('сначала видимые сверху вниз, потом соседние: ниже, затем выше', () => {
    expect(drawOrder(3, 4, 10)).toEqual([3, 4, 5, 2]);
    expect(drawOrder(0, 0, 10, 2)).toEqual([0, 1, 2]);
    expect(drawOrder(9, 9, 10)).toEqual([9, 8]);
    expect(drawOrder(0, 0, 0)).toEqual([]);
    expect(drawOrder(5, 2, 10, 0)).toEqual([5]); // a broken range: no page twice, none out of the document
    expect(drawOrder(20, 30, 10, 0)).toEqual([9]);
  });

  it('холст держат видимые и по KEEP_AROUND с каждой стороны', () => {
    expect(keepsCanvas(10 - KEEP_AROUND, 10, 12)).toBe(true);
    expect(keepsCanvas(10 - KEEP_AROUND - 1, 10, 12)).toBe(false);
    expect(keepsCanvas(12 + KEEP_AROUND, 10, 12)).toBe(true);
    expect(keepsCanvas(12 + KEEP_AROUND + 1, 10, 12)).toBe(false);
  });

  it('короткий документ — весь в DOM, длинный — окно вокруг видимых', () => {
    expect(mountRange(3, 4, MOUNT_ALL_MAX)).toEqual({ lo: 0, hi: MOUNT_ALL_MAX - 1 });
    expect(mountRange(50, 51, 500)).toEqual({ lo: 50 - MOUNT_AROUND, hi: 51 + MOUNT_AROUND });
    expect(mountRange(0, 1, 500)).toEqual({ lo: 0, hi: 1 + MOUNT_AROUND });
    expect(mountRange(499, 499, 500)).toEqual({ lo: 499 - MOUNT_AROUND, hi: 499 });
    expect(mountRange(0, 0, 0)).toEqual({ lo: 0, hi: -1 });
  });
});

describe('номер страницы в поле', () => {
  it('принимает 1…N, остальное — нет', () => {
    expect(parsePageInput('3', 12)).toBe(3);
    expect(parsePageInput(' 12 ', 12)).toBe(12);
    for (const t of ['', '0', '13', '-1', '2.5', '1e2', 'abc', '٣', '99999999']) expect(parsePageInput(t, 12), t).toBeNull();
  });
});
