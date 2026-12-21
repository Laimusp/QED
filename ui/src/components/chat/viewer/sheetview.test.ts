import { describe, expect, it } from 'vitest';
import { parseCsv } from './sheetcsv';
import { partsSerial, parseInput } from './sheetfmt';
import { csvBook, scanBookSheet, workbookBook, type Book } from './sheetread';
import { cellKey, parseCell } from './sheetref';
import { BookView, baseText, editsProblem, inputProblem } from './sheetview';
import { patchXlsx } from './xlsxpatch';

const NB = '\u00a0';

/** the sample of the mock (openpyxl): «Замеры» A1:I62 — formulas without kept values, dates, a merge, a frozen row; «Отделы» with ₽ */
async function sample(): Promise<ArrayBuffer> {
  const fs = (await import(/* @vite-ignore */ ['node', 'fs'].join(':'))) as { readFileSync(p: URL): Uint8Array };
  const b = fs.readFileSync(new URL('../../../../mock/files/Замеры кэша.xlsx', import.meta.url));
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
}

async function open(bytes: ArrayBuffer): Promise<Book> {
  const book = await workbookBook(bytes, 'xlsx');
  for (let i = 0; i < book.sheets.length; i++) await scanBookSheet(book, i);
  return book;
}

const at = (a1: string) => parseCell(a1)!;
const edits = (sheet: string, cells: Record<string, string>) => new Map([[sheet, new Map(Object.entries(cells).map(([a1, v]) => [cellKey(at(a1).r, at(a1).c), v]))]]);

describe('книга мока: что показывает лист', () => {
  it('листы, размер, ширины, объединение, закреплённая строка, жирная шапка', async () => {
    const book = await open(await sample());
    expect(book.kind).toBe('xlsx');
    expect(book.sheets.map((s) => s.name)).toEqual(['Замеры', 'Отделы']);
    const s = book.sheets[0];
    expect([s.rows, s.cols]).toEqual([62, 9]);
    expect(s.frozen).toEqual({ rows: 1, cols: 0 });
    expect(s.merges).toEqual([{ s: { r: 0, c: 6 }, e: { r: 0, c: 8 } }]);
    // A — 24 знака, E — 12
    expect(s.colPx[0]).toBe(173);
    expect(s.colPx[4]).toBe(89);
    expect(s.protected).toBe(false);
    const view = new BookView(book, new Map());
    const head = view.show(0, 0, 0);
    expect(head.look?.b).toBe(true);
    expect(head.fill).toBe('#4F6D8F');
  });

  it('формулы без сохранённых значений посчитаны; даты и ₽ — по-русски', async () => {
    const book = await open(await sample());
    expect(book.recalc).toBe(true);
    const view = new BookView(book, new Map());
    const s = book.sheets[0];
    const b2 = s.get(1, 1)!.v as number;
    const c2 = s.get(1, 2)!.v as number;
    expect(view.show(0, 1, 3).text).toBe(String(b2 - c2));
    expect(view.show(0, 1, 3).align).toBe('right');
    expect(view.text(0, 1, 3)).toBe('=B2-C2');
    // E — даты «DD.MM.YYYY»
    expect(view.show(0, 1, 4).text).toMatch(/^\d\d\.\d\d\.\d{4}$/);
    expect(view.text(0, 1, 4)).toMatch(/^\d\d\.\d\d\.\d{4}$/);
    // итог SUM в строке 62
    let sum = 0;
    for (let r = 1; r <= 60; r++) sum += s.get(r, 1)!.v as number;
    expect(view.text(0, 61, 1)).toMatch(/^=SUM\(B2:B61\)$/i);
    expect(view.show(0, 61, 1).text.replace(/\s/g, '')).toBe(String(sum));
    // «Отделы»: «#,##0 ₽»
    expect(view.show(1, 1, 2).text).toMatch(new RegExp(`^\\d{1,3}(${NB}\\d{3})* ₽$`));
  });

  it('правка исходной ячейки пересчитывает зависящие, правленая подсвечена', async () => {
    const book = await open(await sample());
    const view = new BookView(book, edits('Замеры', { B2: '1000', C2: '1' }));
    expect(view.show(0, 1, 3).text).toBe('999');
    expect(view.show(0, 1, 1).edited).toBe(true);
    expect(view.show(0, 1, 3).edited).toBe(false);
    // правка — формулой по-русски
    const v2 = new BookView(book, edits('Замеры', { D2: '=СУММ(1;2,5)' }));
    expect(v2.show(0, 1, 3).text).toBe('3,5');
    expect(v2.text(0, 1, 3)).toBe('=СУММ(1;2,5)');
  });

  it('ссылка по кругу не вешает счёт', async () => {
    const book = await open(await sample());
    const view = new BookView(book, edits('Замеры', { H5: '=H6', H6: '=H5+1' }));
    expect(() => view.show(0, 4, 7)).not.toThrow();
  });

  it('сохранение правок хирургией и новое чтение: значения, формула, дата', async () => {
    const bytes = await sample();
    const before = await open(bytes);
    const date = partsSerial(2026, 12, 8)!;
    const list = [
      { sheet: 'Замеры', r: 1, c: 1, value: parseInput('777') },
      { sheet: 'Замеры', r: 1, c: 4, value: parseInput('08.12.2026', before.sheets[0].get(1, 4)?.z) },
      { sheet: 'Отделы', r: 5, c: 0, value: parseInput('Новый отдел') },
      { sheet: 'Отделы', r: 5, c: 2, value: parseInput('=C2*2') },
    ];
    expect(list[1].value).toEqual({ k: 'num', v: date });
    const saved = await patchXlsx(bytes, list);
    const after = await open(saved.slice().buffer as ArrayBuffer);
    const view = new BookView(after, new Map());
    expect(after.sheets[0].get(1, 1)?.v).toBe(777);
    expect(view.show(0, 1, 4).text).toBe('08.12.2026');
    expect(view.show(1, 5, 0).text).toBe('Новый отдел');
    expect(baseText(after, 1, 5, 2)).toBe('=C2*2');
    // новая ячейка без стиля — General, как у Excel
    expect(view.show(1, 5, 2).text).toBe(String((after.sheets[1].get(1, 2)!.v as number) * 2));
    // зависящая формула D2 = B2 − C2 считана заново
    expect(view.show(0, 1, 3).text).toBe(String(777 - (after.sheets[0].get(1, 2)!.v as number)));
  });
});

describe('csv как лист', () => {
  it('ячейки — текст как в файле, числа вправо; правка видна, равная файлу — не правка', () => {
    const book = csvBook(parseCsv('запрос;мс\nGET /a;180\nGET /b;1 200,5\n'));
    expect(book.kind).toBe('csv');
    const s = book.sheets[0];
    expect([s.rows, s.cols]).toEqual([3, 2]);
    const view = new BookView(book, new Map());
    expect(view.show(0, 1, 1)).toMatchObject({ text: '180', align: 'right' });
    expect(view.show(0, 2, 1)).toMatchObject({ text: '1 200,5', align: 'right' });
    expect(view.show(0, 1, 0)).toMatchObject({ text: 'GET /a', align: 'left' });
    const v2 = new BookView(book, edits('csv', { B2: '=1+1' }));
    // в csv формула — просто текст
    expect(v2.show(0, 1, 1)).toMatchObject({ text: '=1+1', edited: true });
    expect(baseText(book, 0, 1, 1)).toBe('180');
  });
});

describe('правки, которые Excel не примет: проверка перед сохранением', () => {
  const two = (a: Record<string, string>, b: Record<string, string>) => new Map([...edits('Замеры', a), ...edits('Отделы', b)]);

  it('сломанная формула из вставки или черновика — первая по листам и строкам, с адресом', async () => {
    const book = await open(await sample());
    expect(editsProblem(book, edits('Замеры', { C3: '5', B7: '=SUM(', A9: '=1+' }), 0)).toEqual({ sheet: 0, r: 6, c: 1, text: 'Формула в B7 не принята: не хватает «)»' });
    // на другом листе — с его именем
    const p = editsProblem(book, two({ C3: '5' }, { B4: '="abc' }), 0);
    expect(p).toMatchObject({ sheet: 1, r: 3, c: 1 });
    expect(p?.text).toBe('Формула в B4 на листе «Отделы» не принята: не закрыта кавычка');
  });

  it('годные правки — без замечаний: числа, текст, русская формула, «=» один, апостроф', async () => {
    const book = await open(await sample());
    expect(editsProblem(book, edits('Замеры', { B2: '1 000,5', A3: 'текст', D2: '=СУММ(B2:C2;1,5)', F2: '=', F3: "'=SUM(" }), 0)).toBeNull();
    expect(editsProblem(book, new Map(), 0)).toBeNull();
  });

  it('ячейка текстового формата держит «=SUM(» текстом; текст длиннее 32 767 — отказ', async () => {
    const book = await open(await sample());
    book.sheets[0].get(1, 0)!.z = '@';
    expect(inputProblem(book, 0, 1, 0, '=SUM(')).toBeNull();
    expect(inputProblem(book, 0, 2, 0, 'я'.repeat(32_768))).toBe('В ячейке A3 больше 32 767 знаков — столько Excel не держит');
    expect(inputProblem(book, 0, 2, 0, '=' + 'A1+'.repeat(3000) + '1')).toMatch(/^Формула в A3 не принята: длиннее 8 192 знаков/);
  });

  it('csv принимает любой текст: «=SUM(» — просто текст', () => {
    const book = csvBook(parseCsv('a;b\n1;2\n'));
    expect(editsProblem(book, edits('csv', { A2: '=SUM(' }), 0)).toBeNull();
  });
});
