import { describe, expect, it } from 'vitest';
import { cellKey, cellName, colIndex, colName, inRange, keyCell, parseCell, parseRange, rangeName, shiftFormula, tokenize } from './sheetref';

describe('адреса ячеек', () => {
  it('буквы столбцов и обратно', () => {
    expect([0, 25, 26, 51, 52, 701, 702, 16383].map(colName)).toEqual(['A', 'Z', 'AA', 'AZ', 'BA', 'ZZ', 'AAA', 'XFD']);
    for (const c of [0, 25, 26, 701, 702, 16383]) expect(colIndex(colName(c))).toBe(c);
    expect(colIndex('XFE')).toBe(-1);
    expect(colIndex('1')).toBe(-1);
  });

  it('A1, $B$2, диапазоны (углы по порядку)', () => {
    expect(parseCell('A1')).toEqual({ r: 0, c: 0 });
    expect(parseCell('$B$2')).toEqual({ r: 1, c: 1 });
    expect(parseCell('A0')).toBeNull();
    expect(parseCell('A1048577')).toBeNull();
    expect(parseRange('C3:A1')).toEqual({ s: { r: 0, c: 0 }, e: { r: 2, c: 2 } });
    expect(rangeName(parseRange('B2')!)).toBe('B2');
    expect(cellName(61, 8)).toBe('I62');
    expect(inRange(parseRange('G1:I1')!, 0, 7)).toBe(true);
    expect(inRange(parseRange('G1:I1')!, 1, 7)).toBe(false);
  });

  it('ключ ячейки обратим и упорядочен по строкам', () => {
    expect(keyCell(cellKey(1048575, 16383))).toEqual({ r: 1048575, c: 16383 });
    expect(cellKey(1, 0)).toBeGreaterThan(cellKey(0, 16383));
  });
});

describe('разбор формулы на части', () => {
  const kinds = (f: string) => tokenize(f).map((t) => t.k);

  it('без потерь: части вместе — та же строка', () => {
    for (const f of ['SUM(B2:B61)', "'Лист 1'!A1+Отделы!$C$2*2", 'IF(A1>=0,"да ""нет""",#N/A)', 'A:A+1:3', '{1,2;3,4}+_xlfn.CONCAT(A1, " ")', 'СУММ(A1;B1)'])
      expect(
        tokenize(f)
          .map((t) => t.text)
          .join(''),
      ).toBe(f);
  });

  it('виды частей: ссылка, лист, функция, строка, число, ошибка', () => {
    expect(kinds('SUM(B2:B61)')).toEqual(['fn', 'op', 'ref', 'op', 'ref', 'op']);
    expect(kinds("'Лист 1'!A1")).toEqual(['sheet', 'ref']);
    expect(kinds('Отделы!C2')).toEqual(['sheet', 'ref']);
    expect(kinds('"a"&1.5E3')).toEqual(['str', 'op', 'num']);
    expect(kinds('#DIV/0!')).toEqual(['err']);
    expect(kinds('A:C')).toEqual(['cols']);
    expect(kinds('2:5')).toEqual(['rows']);
    expect(kinds('TRUE')).toEqual(['bool']);
  });
});

describe('сдвиг формулы (общая формула Excel)', () => {
  it('относительные части сдвигаются, абсолютные нет', () => {
    expect(shiftFormula('B2-C2', 1, 0)).toBe('B3-C3');
    expect(shiftFormula('$B2+B$2+$B$2', 2, 1)).toBe('$B4+C$2+$B$2');
    expect(shiftFormula('SUM(A:A)', 0, 2)).toBe('SUM(C:C)');
    expect(shiftFormula('SUM(1:3)', 2, 0)).toBe('SUM(3:5)');
  });

  it('строки и имена листов не трогаются; вышло за край — #REF!', () => {
    expect(shiftFormula('"B2"&B2', 1, 0)).toBe('"B2"&B3');
    expect(shiftFormula("'B2'!B2", 1, 0)).toBe("'B2'!B3");
    expect(shiftFormula('A1', -1, 0)).toBe('#REF!');
  });
});
