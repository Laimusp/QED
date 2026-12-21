import { describe, expect, it } from 'vitest';
import { CsvEncodeError, csvField, csvSeparator, encodeCsv, parseCsv, writeCsv } from './sheetcsv';
import { decodeText } from './textcodec';

const edits = (...cells: [number, number, string][]) => {
  const m = new Map<number, Map<number, string>>();
  for (const [r, c, v] of cells) {
    if (!m.has(r)) m.set(r, new Map());
    m.get(r)!.set(c, v);
  }
  return m;
};

/** the demo csv of the mock (ui/mock/server.mjs): a BOM, `;`, LF, a quoted field with `;` */
const MOCK =
  '\uFEFF' +
  ['запрос;без кэша, мс;с кэшем, мс;примечание', ...Array.from({ length: 40 }, (_, i) => `GET /orders?page=${i + 1};${180 + ((i * 37) % 90)};${3 + (i % 4)};${i % 9 === 0 ? '"первый запрос; промах"' : ''}`)].join('\n');

describe('csv: разделитель и разбор', () => {
  it('разделитель — по первой строке: «;» Excel русской Windows, запятая, табуляция, строка sep=', () => {
    expect(csvSeparator('a;b;c\n1,5;2;3')).toBe(';');
    expect(csvSeparator('a,b,c\n1;2')).toBe(',');
    expect(csvSeparator('a\tb\tc,d')).toBe('\t');
    expect(csvSeparator('sep=|\na|b')).toBe('|');
    // «;» в кавычках не в счёт
    expect(csvSeparator('"a;b;c",d,e')).toBe(',');
    expect(csvSeparator('одно поле')).toBe(',');
  });

  it('поле в кавычках держит разделитель, перевод строки и «""»', () => {
    const d = parseCsv('a;"b;c";"d""e"\r\n"много\nстрок";x;\r\n', ';');
    expect(d.rows).toEqual([
      ['a', 'b;c', 'd"e'],
      ['много\nстрок', 'x', ''],
    ]);
    expect(d.eol).toBe('\r\n');
  });

  it('файл мока: 41 строка, «первый запрос; промах» — одна ячейка', () => {
    const dec = decodeText(new TextEncoder().encode(MOCK))!;
    expect(dec.bom).toBe(true);
    const d = parseCsv(dec.text);
    expect(d.sep).toBe(';');
    expect(d.rows).toHaveLength(41);
    expect(d.rows[1]).toEqual(['GET /orders?page=1', '180', '3', 'первый запрос; промах']);
    expect(d.rows[0][1]).toBe('без кэша, мс');
  });

  it('строка sep= остаётся в файле, но не строка таблицы', () => {
    const d = parseCsv('sep=;\na;b\n1;2\n');
    expect(d.head).toBe(1);
    expect(d.rows).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
    expect(writeCsv(d, edits([1, 1, '5']))).toBe('sep=;\na;b\n1;5\n');
  });
});

describe('csv: запись правок', () => {
  it('без правок — тот же текст до байта', () => {
    for (const t of ['a;b\r\nc;d\r\n', 'a;b\nc;d', 'x\n\ny\n', '"a; b";c\n"многострочное\r\nполе";d\r\n']) expect(writeCsv(parseCsv(t), new Map())).toBe(t);
  });

  it('правка меняет только свою запись: кавычки только где нужны, концы строк остаются', () => {
    const t = 'a;b;c\r\n"x;y";2;3\r\nq;w;e\r\n';
    const out = writeCsv(parseCsv(t), edits([0, 1, 'B'], [2, 2, 'с "кавычкой"']));
    expect(out).toBe('a;B;c\r\n"x;y";2;3\r\nq;w;"с ""кавычкой"""\r\n');
  });

  it('значение с разделителем или переводом строки — в кавычках', () => {
    expect(csvField('1;2', ';')).toBe('"1;2"');
    expect(csvField('1,2', ';')).toBe('1,2');
    expect(csvField('a\nb', ',')).toBe('"a\nb"');
    expect(csvField('plain', '\t')).toBe('plain');
  });

  it('новые строки — после конца, концом строки файла; пропуск — пустые строки', () => {
    expect(writeCsv(parseCsv('a;b\r\n1;2\r\n'), edits([3, 1, 'x']))).toBe('a;b\r\n1;2\r\n\r\n;x\r\n');
    // файл без перевода строки в конце — и новый конец без него
    expect(writeCsv(parseCsv('a;b\n1;2'), edits([2, 0, 'x']))).toBe('a;b\n1;2\nx');
  });

  it('новое поле правее конца записи дополняет её; стёртое за концом — не оставляет хвостовых «;»', () => {
    const d = parseCsv('a;b\n1;2\n');
    expect(writeCsv(d, edits([1, 3, 'z']))).toBe('a;b\n1;2;;z\n');
    expect(writeCsv(d, edits([1, 3, '']))).toBe('a;b\n1;2\n');
    // стёртое внутри записи — пустое поле на месте
    expect(writeCsv(d, edits([1, 0, '']))).toBe('a;b\n;2\n');
  });

  it('tsv: табуляция и правка с табуляцией в значении', () => {
    const d = parseCsv('a\tb\n1\t2\n', '\t');
    expect(writeCsv(d, edits([1, 0, 'x\ty']))).toBe('a\tb\n"x\ty"\t2\n');
  });

  it('файл мока с правкой: BOM, «;» и LF остались, остальные строки — те же байты', () => {
    const bytes = new TextEncoder().encode(MOCK);
    const dec = decodeText(bytes)!;
    const out = writeCsv(parseCsv(dec.text), edits([2, 1, '999']));
    const saved = encodeCsv(out, dec);
    expect([...saved.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const back = new TextDecoder('utf-8', { ignoreBOM: true }).decode(saved);
    expect(back.split('\n')).toHaveLength(41);
    const before = MOCK.split('\n');
    const after = back.split('\n');
    expect(after[2]).toBe('GET /orders?page=2;999;4;');
    for (let i = 0; i < before.length; i++) if (i !== 2) expect(after[i]).toBe(before[i]);
  });
});

describe('csv: кодировка', () => {
  it('UTF-8 без BOM и с BOM', () => {
    expect([...encodeCsv('я', { encoding: 'utf-8', bom: false })]).toEqual([0xd1, 0x8f]);
    expect([...encodeCsv('я', { encoding: 'utf-8', bom: true })]).toEqual([0xef, 0xbb, 0xbf, 0xd1, 0x8f]);
  });

  it('Windows-1251 туда и обратно; знак, которого в ней нет, — отказ с его именем', () => {
    const bytes = encodeCsv('Привет;№ 5;ё', { encoding: 'windows-1251', bom: false });
    expect(new TextDecoder('windows-1251').decode(bytes)).toBe('Привет;№ 5;ё');
    expect(bytes.length).toBe('Привет;№ 5;ё'.length);
    expect(() => encodeCsv('漢', { encoding: 'windows-1251', bom: false })).toThrow(CsvEncodeError);
  });
});
