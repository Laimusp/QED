import { expect, it } from 'vitest';
import { bounds, clipTable, formulaRanges, mapRows, movedCell, selectionStats } from './sheetselection';
import { csvBook } from './sheetread';
import { parseCsv } from './sheetcsv';

it('copies a reversed rectangle with embedded quotes, line breaks and tabs, escaping HTML', () => {
  const values = [
    ['<item>', 'a"b'],
    ['a\tb', 'c\nd'],
  ];
  const range = bounds({ r: 1, c: 1 }, { r: 0, c: 0 });
  const clip = clipTable(range, (r, c) => ({ r, c, raw: '=A1+$B$2', text: values[r][c], formula: true }));
  expect(parseCsv(clip.tsv, '\t').rows).toEqual(values);
  expect(clip.html).toContain('<td>&lt;item&gt;</td>');
  expect(movedCell(clip.data[1][1], 2, 4)).toBe('=D2+$B$2');
  expect(movedCell(clip.data[1][1], 2, 4, true)).toBe('c\nd');
  expect(formulaRanges('=SUM(B2:A1)')).toEqual([range]);
});
it('keeps the first CSV row and original indices under natural sorting and Cyrillic filtering', () => {
  const sheet = csvBook(parseCsv('имя\nТест 11\nтест 2\nЧай\nПорт')).sheets[0];
  expect(sheet.frozen.rows).toBe(1);
  const map = mapRows(sheet.rows, 1, { column: 0, order: 1, contains: 'ТЕ', excluded: new Set() }, (r) => String(sheet.get(r, 0)?.v));
  expect(map).toEqual([0, 2, 1]);
  expect(sheet.get(1, 0)?.v).toBe('Тест 11');
});
it('counts non-empty cells but computes aggregates from numbers only', () => {
  expect(selectionStats([{ text: '—' }, { text: '' }, { text: '-3', number: -3 }, { text: '0', number: 0 }])).toEqual({
    count: 3,
    sum: -3,
    mean: -1.5,
    min: -3,
    max: 0,
  });
});
