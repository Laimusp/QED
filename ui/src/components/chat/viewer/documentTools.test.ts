import { describe, expect, it } from 'vitest';
import { matches } from './documentText';
import { headingLevel, wordFeatures } from './officeDocx';
import { showIndex, slideStep, slideSwipe } from './officeFit';
import { currentPage, rotateSizes, savedAnchor } from './pdflayout';
import { PdfSearch, type Progress } from './pdfsearch';

describe('поиск по страницам', () => {
  it('сохраняет смещения кириллицы и пробелов, ищет знаки буквально', () => {
    expect([...matches('Я [а] \n (б) ! [А] (Б)', '[А] (б)')]).toEqual([{ start: 2, end: 11 }, { start: 14, end: 21 }]);
    expect([...matches('text', '  ')]).toEqual([]);
    expect([...matches('a.*b a-b', '.*')]).toEqual([{ start: 1, end: 3 }]);
  });

  it('доходит до несмонтированной страницы и пропускает повреждённую', async () => {
    const search = new PdfSearch('слово');
    const updates: Progress[] = [];
    await search.scan(86, async (i) => {
      if (i === 6) throw new Error('недоступно');
      return i === 85 ? 'СЛОВО слово' : i === 1 ? 'слово' : '';
    }, new AbortController().signal, (p) => updates.push(p));
    expect(updates.at(-1)).toEqual({ scanned: 86, total: 3, skipped: 1 });
    expect(search.at(0)).toEqual({ page: 1, index: 0 });
    expect(search.at(2)).toEqual({ page: 85, index: 1 });
    expect(search.at(3)).toBeNull();
  });

  it('после отмены не обновляет результаты и не читает следующую страницу', async () => {
    const ctl = new AbortController();
    const search = new PdfSearch('тест');
    const read: number[] = [];
    await search.scan(80, async (i) => {
      read.push(i);
      if (i === 1) ctl.abort();
      return 'тест';
    }, ctl.signal, (p) => expect(p.scanned).toBe(1));
    expect(read).toEqual([0, 1]);
    expect(search.at(1)).toBeNull();
  });

  it('отбрасывает повреждённую позицию и учитывает поворот поверх исходной ориентации', () => {
    const sizes = [{ w: 600, h: 800 }, { w: 800, h: 600 }];
    expect(rotateSizes(sizes, 270)).toEqual([sizes[1], sizes[0]]);
    expect(rotateSizes(sizes, 180)).toBe(sizes);
    expect(currentPage([{ top: 8, h: 264 }, { top: 280, h: 265 }], 8, 730, 1500)).toBe(0);
    expect(savedAnchor('{"page":1,"frac":0.2}', 2)).toEqual({ page: 1, frac: 0.2 });
    for (const bad of [null, '{', '{"page":1,"frac":4}', '{"page":2,"frac":0}', '{"page":0.9,"frac":0}']) {
      expect(savedAnchor(bad, 2)).toBeNull();
    }
  });
});

it('Word распознаёт уровень абзаца, комментарии и вложенные изменения', () => {
  const f = wordFeatures({
    documentPart: { body: { type: 'document', children: [{ type: 'inserted' }, { type: 'paragraph',
      children: [{ type: 'deleted', children: [{ type: 'deletedText' }] }] }] } },
    commentsPart: { comments: [{}] },
    stylesPart: { styles: [{ id: 'Other', paragraphProps: { outlineLevel: 1 } }, { id: 'Top', name: 'heading 1' }] },
  });
  expect([f.comments, f.changes]).toEqual([1, 2]);
  expect([...f.headings]).toEqual([['other', 2], ['top', 1]]);
  expect(['Заголовок 3', 'Heading-1', 'h2', 'Heading4'].map(headingLevel)).toEqual([3, 1, 2, 0]);
});

describe('показ слайдов', () => {
  const slides = [true, false, true, true, false, true].map((hidden) => ({ hidden }));
  it('пропускает скрытые только при показе, не зацикливается', () => {
    expect(showIndex(slides, 0)).toBe(1);
    expect(showIndex(slides, 5)).toBe(4);
    expect(showIndex([{ hidden: true }], 0)).toBe(-1);
    expect(slideStep(slides, 1, 1, false)).toBe(2);
    expect(slideStep(slides, 1, 1, true)).toBe(4);
    expect(slideStep(slides, 4, -1, true)).toBe(1);
    expect(slideStep(slides, 4, 1, true)).toBe(4);
  });
  it('оставляет системный жест от края и вертикальную прокрутку', () => {
    expect(slideSwipe(24, 120, 0)).toBe(0);
    expect(slideSwipe(88, 55, 60)).toBe(0);
    expect(slideSwipe(25, 82, 5)).toBe(-1);
    expect(slideSwipe(270, -95, 10)).toBe(1);
  });
});
