import { describe, expect, it } from 'vitest';
import { Evaluator, Unsupported, formulaProblem, formulaWords, normalizeFormula, parseFormula, type CalcSource, type Scalar } from './sheetcalc';
import { parseCell } from './sheetref';

/** A book of plain values: sheet → «A1» → value; the first sheet is the one a reference without a sheet reads. */
function book(sheets: Record<string, Record<string, Scalar>>): CalcSource {
  const first = Object.keys(sheets)[0];
  const at = (name: string | null) => sheets[name ?? first] ?? Object.entries(sheets).find(([k]) => k.toLowerCase() === name?.toLowerCase())?.[1];
  return {
    value(sheet, r, c) {
      const s = at(sheet);
      if (!s) return { error: '#REF!' };
      for (const [a1, v] of Object.entries(s)) {
        const p = parseCell(a1)!;
        if (p.r === r && p.c === c) return v;
      }
      return null;
    },
    extent(sheet) {
      const s = at(sheet);
      if (!s) return null;
      let rows = 0;
      let cols = 0;
      for (const a1 of Object.keys(s)) {
        const p = parseCell(a1)!;
        rows = Math.max(rows, p.r + 1);
        cols = Math.max(cols, p.c + 1);
      }
      return { rows, cols };
    },
    today: () => 46000,
  };
}

const B = book({
  Замеры: { A1: 'запрос', B1: 180, C1: 3, B2: 200, C2: 5, B3: 'н/д', C3: true, D1: 0, E1: '10', A4: 'ab' },
  Отделы: { C2: 1250000, C3: 990000 },
});
const calc = (f: string, src = B) => new Evaluator(src).run(parseFormula(f), null);

describe('формулы: счёт', () => {
  it('арифметика и порядок действий Excel', () => {
    expect(calc('B1-C1')).toBe(177);
    expect(calc('1+2*3^2')).toBe(19);
    expect(calc('-2^2')).toBe(4);
    expect(calc('(1+2)*3')).toBe(9);
    expect(calc('50%')).toBe(0.5);
    expect(calc('E1*2')).toBe(20);
    expect(calc('"a"&1&TRUE')).toBe('a1TRUE');
    expect(calc('B1>C1')).toBe(true);
    expect(calc('"Б"="б"')).toBe(true);
  });

  it('ошибки: деление на ноль, текст в счёте, неизвестный лист', () => {
    expect(calc('B1/D1')).toEqual({ error: '#DIV/0!' });
    expect(calc('B3+1')).toEqual({ error: '#VALUE!' });
    expect(calc('Нет!A1')).toEqual({ error: '#REF!' });
    expect(calc('IFERROR(B1/D1,"—")')).toBe('—');
  });

  it('диапазоны, другие листы, функции', () => {
    expect(calc('SUM(B1:C2)')).toBe(388);
    // текст и ИСТИНА в диапазоне SUM пропускает
    expect(calc('SUM(B1:C3)')).toBe(388);
    expect(calc('SUM(Отделы!C2:C3)')).toBe(2240000);
    expect(calc("SUM('Отделы'!C:C)")).toBe(2240000);
    expect(calc('AVERAGE(B1:B2)')).toBe(190);
    expect(calc('MAX(B1:C2)')).toBe(200);
    expect(calc('COUNT(B1:B3)')).toBe(2);
    expect(calc('COUNTA(B1:B3)')).toBe(3);
    expect(calc('ROUND(2.345,2)')).toBe(2.35);
    expect(calc('IF(B1>100,"много","мало")')).toBe('много');
    expect(calc('SUMIF(B1:B3,">190")')).toBe(200);
    expect(calc('COUNTIF(A1:A4,"a*")')).toBe(1);
    expect(calc('LEN(A1)&UPPER(A4)')).toBe('6AB');
    expect(calc('TODAY()')).toBe(46000);
  });

  it('незнакомая функция — Unsupported (ячейка покажет сохранённое значение)', () => {
    expect(() => calc('XLOOKUP(1,A1:A2,B1:B2)')).toThrow(Unsupported);
  });
});

describe('формула, набранная по-русски', () => {
  it('русские имена функций, «;» и десятичная запятая → как в файле', () => {
    expect(normalizeFormula('СУММ(B1:B2;1,5)')).toBe('SUM(B1:B2,1.5)');
    expect(normalizeFormula('ЕСЛИ(a1>0;"да; нет";ЛОЖЬ)')).toBe('IF(A1>0,"да; нет",FALSE)');
    // английская запись — как есть, запятая — разделитель
    expect(normalizeFormula('sum(a1,1)')).toBe('SUM(A1,1)');
    // новые функции — с приставкой _xlfn. файла; в строке формул — без неё
    expect(normalizeFormula('CONCAT(A1;B1)')).toBe('_xlfn.CONCAT(A1,B1)');
    expect(formulaWords('_xlfn.CONCAT(A1,B1)')).toBe('CONCAT(A1,B1)');
    // имя листа не трогается
    expect(normalizeFormula("СУММ('Лист 1'!a1;Отделы!c2)")).toBe("SUM('Лист 1'!A1,Отделы!C2)");
  });

  it('что Excel не примет: скобки, кавычки, оборванный конец', () => {
    expect(formulaProblem('SUM(A1')).toBe('не хватает «)»');
    expect(formulaProblem('A1)')).toBe('лишняя «)»');
    expect(formulaProblem('A1+')).toBe('формула обрывается на «+»');
    expect(formulaProblem('"abc')).toBe('не закрыта кавычка');
    expect(formulaProblem('SUM(A1:A3)*2')).toBeNull();
    expect(formulaProblem('A1%')).toBeNull();
    expect(formulaProblem('НЕИЗВЕСТНАЯ(1)')).toBeNull();
  });
});

describe('диапазон — как назван, а не до последней занятой строки', () => {
  // заполнена только строка 1: лист «знает» одну строку и один столбец
  const ONE = book({ Лист: { A1: 'шапка' } });
  const c1 = (f: string) => calc(f, ONE);

  it('COUNTBLANK считает площадь диапазона минус непустые', () => {
    expect(c1('COUNTBLANK(A2:A101)')).toBe(100);
    expect(c1('COUNTBLANK(A1:A101)')).toBe(100);
    expect(c1('COUNTBLANK(A1:B3)')).toBe(5);
    expect(c1('COUNTBLANK(A:A)')).toBe(1_048_575);
    expect(calc('COUNTBLANK(A1:A5)')).toBe(3);
  });

  it('COUNTA, COUNT, AVERAGE, SUM пустых не считают', () => {
    expect(c1('COUNTA(A1:A100)')).toBe(1);
    expect(c1('COUNT(A1:A100)')).toBe(0);
    expect(c1('AVERAGE(B1:B100)')).toEqual({ error: '#DIV/0!' });
    expect(c1('SUM(A2:A100)')).toBe(0);
  });

  it('ROWS и COLUMNS — размер названного диапазона (ЧСТРОК, ЧИСЛСТОЛБ)', () => {
    expect(c1('ROWS(A2:A101)')).toBe(100);
    expect(c1('COLUMNS(A1:C1)')).toBe(3);
    expect(c1('ROWS(A:A)')).toBe(1_048_576);
    expect(c1('COLUMNS(1:1)')).toBe(16_384);
    expect(c1('ROWS(B5)')).toBe(1);
    expect(calc('ROWS(Нет!A1:A3)')).toEqual({ error: '#REF!' });
    expect(normalizeFormula('ЧСТРОК(a1:a3)+ЧИСЛСТОЛБ(A1:C1)')).toBe('ROWS(A1:A3)+COLUMNS(A1:C1)');
  });

  it('COUNTIF с условием, которому подходит пустая ячейка, считает и пустые за занятой частью', () => {
    expect(c1('COUNTIF(A1:A10,"")')).toBe(9);
    expect(c1('COUNTIF(A1:A10,"<>шапка")')).toBe(9);
    expect(c1('COUNTIF(A1:A10,"шапка")')).toBe(1);
    expect(c1('COUNTIF(A1:A10,">0")')).toBe(0);
  });

  it('AVERAGEIF усредняет только числа: пустая и текстовая ячейка — не ноль', () => {
    const src = book({ Л: { A1: 'a', A2: 'a', A3: 'a', B1: 10, B2: 'текст' } });
    expect(calc('AVERAGEIF(A1:A3,"a",B1:B3)', src)).toBe(10);
    expect(calc('SUMIF(A1:A3,"a",B1:B3)', src)).toBe(10);
    expect(calc('AVERAGEIF(A1:A3,"b",B1:B3)', src)).toEqual({ error: '#DIV/0!' });
  });
});
