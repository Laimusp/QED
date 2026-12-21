import JSZip from 'jszip';
import * as XLSX from 'xlsx';
import { describe, expect, it } from 'vitest';
import type { CellInput } from './sheetfmt';
import { XlsxPatchError, openXlsx, patchSheetXml, patchXlsx, scanSheet, scanStyles, setFullCalc, xmlText } from './xlsxpatch';

// node:fs without @types/node in the UI's tsconfig: the module name is not a literal the checker resolves
const readFile = async (rel: string): Promise<Uint8Array> => {
  const fs = (await import(/* @vite-ignore */ ['node', 'fs'].join(':'))) as { readFileSync(p: URL): Uint8Array };
  return new Uint8Array(fs.readFileSync(new URL(rel, import.meta.url)));
};
const SAMPLE = '../../../../mock/files/Замеры кэша.xlsx';

const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PKG = 'http://schemas.openxmlformats.org/package/2006/relationships';
const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

interface BookParts {
  sheet: string;
  workbookExtra?: string;
  relsExtra?: string;
  typesExtra?: string;
  main?: string;
  parts?: Record<string, string | Uint8Array>;
}

/** A small workbook of one sheet «Лист1» built by hand: its parts are exactly what a test needs. */
async function book(o: BookParts): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${o.main ?? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml'}"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>${o.typesExtra ?? ''}</Types>`,
  );
  zip.file('_rels/.rels', `${HEAD}<Relationships xmlns="${PKG}"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
  zip.file('xl/workbook.xml', `${HEAD}<workbook xmlns="${MAIN}" xmlns:r="${REL}"><sheets><sheet name="Лист1" sheetId="1" r:id="rId1"/></sheets>${o.workbookExtra ?? ''}</workbook>`);
  zip.file('xl/_rels/workbook.xml.rels', `${HEAD}<Relationships xmlns="${PKG}"><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/>${o.relsExtra ?? ''}</Relationships>`);
  zip.file('xl/worksheets/sheet1.xml', o.sheet);
  for (const [k, v] of Object.entries(o.parts ?? {})) zip.file(k, v);
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
}

const sheetXml = (data: string, head = '<dimension ref="A1:C3"/>'): string => `${HEAD}<worksheet xmlns="${MAIN}">${head}<sheetData>${data}</sheetData></worksheet>`;

const num = (v: number): CellInput => ({ k: 'num', v });
const str = (v: string): CellInput => ({ k: 'str', v });
const fx = (f: string): CellInput => ({ k: 'formula', f });

async function part(bytes: Uint8Array, path: string): Promise<string> {
  return (await JSZip.loadAsync(bytes)).file(path)!.async('string');
}

/** Every part but `except`, decompressed: what must come out byte for byte. */
async function partsBytes(bytes: Uint8Array, except: string[]): Promise<Record<string, Uint8Array>> {
  const zip = await JSZip.loadAsync(bytes);
  const out: Record<string, Uint8Array> = {};
  for (const name of Object.keys(zip.files).sort()) if (!except.includes(name) && !zip.files[name].dir) out[name] = await zip.files[name].async('uint8array');
  return out;
}

const read = (bytes: Uint8Array) => XLSX.read(bytes, { type: 'array', cellNF: true, sheetStubs: true });

describe('patchXlsx: the sample of the mock (openpyxl: styles, formulas, a merge, a frozen row, two sheets)', () => {
  it('a number, a text with <>&" and Cyrillic, a formula — written; the rest of the archive byte for byte; SheetJS reads it', async () => {
    const src = await readFile(SAMPLE);
    const out = await patchXlsx(src, [
      { sheet: 'Отделы', r: 1, c: 1, value: num(99.5) },
      { sheet: 'Отделы', r: 2, c: 0, value: str('Склад <б> & "К"\nвторая строка') },
      { sheet: 'Замеры', r: 1, c: 3, value: fx('B2*2') },
    ]);
    const wb = read(out);
    const otd = wb.Sheets['Отделы'];
    expect(otd.B2.v).toBe(99.5);
    expect(otd.A3.v).toBe('Склад <б> & "К"\nвторая строка');
    // the style of the next cell (a format «#,##0 ₽») stays
    expect(otd.C2.z).toBe('#,##0 ₽');
    expect(wb.Sheets['Замеры'].D2.f).toBe('B2*2');
    // the merge and the other cells of «Замеры» are where they were
    expect(wb.Sheets['Замеры']['!merges']).toEqual([{ s: { r: 0, c: 6 }, e: { r: 0, c: 8 } }]);
    expect(wb.Sheets['Замеры'].A62.v).toBe('Итого');
    const sheet2 = await part(out, 'xl/worksheets/sheet2.xml');
    expect(sheet2).toContain('<c r="A3" t="inlineStr"><is><t xml:space="preserve">Склад &lt;б&gt; &amp; "К"\nвторая строка</t></is></c>');
    expect(sheet2).toContain('<c r="B2"><v>99.5</v></c>');
    expect(sheet2).toContain('<c r="C2" s="5" t="n"><v>1200000</v></c>');
    const sheet1 = await part(out, 'xl/worksheets/sheet1.xml');
    expect(sheet1).toContain('<c r="D2"><f>B2*2</f></c>');
    // the frozen row of «Замеры» is untouched
    expect(scanSheet(sheet1).frozen).toEqual({ rows: 1, cols: 0 });
    // workbook.xml already asks to count on opening (openpyxl): unchanged, as every part but the two sheets
    expect(await partsBytes(out, ['xl/worksheets/sheet1.xml', 'xl/worksheets/sheet2.xml'])).toEqual(await partsBytes(src, ['xl/worksheets/sheet1.xml', 'xl/worksheets/sheet2.xml']));
  });

  it('a new cell at the end of an existing row and a new row past the last one', async () => {
    const out = await patchXlsx(await readFile(SAMPLE), [
      { sheet: 'Отделы', r: 1, c: 4, value: str('новый') },
      { sheet: 'Отделы', r: 9, c: 1, value: num(7) },
    ]);
    const xml = await part(out, 'xl/worksheets/sheet2.xml');
    expect(xml).toMatch(/<c r="C2" s="5" t="n"><v>1200000<\/v><\/c><c r="E2" t="inlineStr">/);
    expect(xml).toMatch(/<\/row><row r="10"><c r="B10"><v>7<\/v><\/c><\/row><\/sheetData>/);
    expect(xml).toContain('<dimension ref="A1:E10"/>');
    const ws = read(out).Sheets['Отделы'];
    expect([ws.E2.v, ws.B10.v, ws['!ref']]).toEqual(['новый', 7, 'A1:E10']);
  });
});

describe('patchSheetXml: the cells of a sheet', () => {
  const rows = '<row r="1" spans="1:3"><c r="A1" s="2"><v>1</v></c><c r="C1" t="s"><v>0</v></c></row><row r="5"><c r="A5"><v>5</v></c></row>';

  it('a cell between two of a row goes between them; `spans` (a hint) goes; a shared string becomes the cell’s own text', () => {
    const { xml } = patchSheetXml(sheetXml(rows), [
      { r: 0, c: 1, value: num(2) },
      { r: 0, c: 2, value: str('своё') },
    ]);
    expect(xml).toContain('<row r="1"><c r="A1" s="2"><v>1</v></c><c r="B1"><v>2</v></c><c r="C1" t="inlineStr"><is><t xml:space="preserve">своё</t></is></c></row>');
  });

  it('a new row between two goes between them in order; a cell before the first row — before it', () => {
    const { xml } = patchSheetXml(sheetXml(rows, ''), [
      { r: 2, c: 0, value: num(3) },
      { r: 0, c: 0, value: num(-0) },
      { r: 6, c: 0, value: { k: 'bool', v: true } },
    ]);
    expect(xml).toContain('<sheetData><row r="1" spans="1:3"><c r="A1" s="2"><v>0</v></c>');
    expect(xml).toMatch(/<\/row><row r="3"><c r="A3"><v>3<\/v><\/c><\/row><row r="5">/);
    expect(xml).toMatch(/<row r="7"><c r="A7" t="b"><v>1<\/v><\/c><\/row><\/sheetData>/);
  });

  it('a cleared cell: with a style it stays empty (the style kept), without one it goes; its formula goes too', () => {
    const { xml, formulas } = patchSheetXml(sheetXml('<row r="1"><c r="A1" s="3"><f>B1+1</f><v>2</v></c><c r="B1"><v>1</v></c></row>'), [
      { r: 0, c: 0, value: { k: 'empty' } },
      { r: 0, c: 1, value: { k: 'empty' } },
    ]);
    expect(xml).toContain('<row r="1"><c r="A1" s="3"/></row>');
    expect(formulas).toBe(true);
  });

  it('a formula is written without a value; a cell of a typed value loses its old type and metadata', () => {
    const { xml, formulas } = patchSheetXml(sheetXml('<row r="1"><c r="A1" t="e" vm="1"><v>#N/A</v></c></row>'), [{ r: 0, c: 0, value: fx('SUM(B1:B3)&"<>"') }]);
    expect(xml).toContain('<c r="A1"><f>SUM(B1:B3)&amp;"&lt;&gt;"</f></c>');
    expect(formulas).toBe(true);
  });

  it('an empty sheet (<sheetData/>) gets its rows', () => {
    const { xml } = patchSheetXml(`<worksheet xmlns="${MAIN}"><dimension ref="A1"/><sheetData/></worksheet>`, [{ r: 1, c: 1, value: str('x') }]);
    expect(xml).toBe(`<worksheet xmlns="${MAIN}"><dimension ref="A1:B2"/><sheetData><row r="2"><c r="B2" t="inlineStr"><is><t xml:space="preserve">x</t></is></c></row></sheetData></worksheet>`);
  });

  it('a sheet written with a prefix (x:) keeps it in the new elements', () => {
    const src = `<x:worksheet xmlns:x="${MAIN}"><x:sheetData><x:row r="1"><x:c r="A1"><x:v>1</x:v></x:c></x:row></x:sheetData></x:worksheet>`;
    const { xml } = patchSheetXml(src, [
      { r: 0, c: 1, value: str('a') },
      { r: 1, c: 0, value: num(2) },
    ]);
    expect(xml).toBe(`<x:worksheet xmlns:x="${MAIN}"><x:sheetData><x:row r="1"><x:c r="A1"><x:v>1</x:v></x:c><x:c r="B1" t="inlineStr"><x:is><x:t xml:space="preserve">a</x:t></x:is></x:c></x:row><x:row r="2"><x:c r="A2"><x:v>2</x:v></x:c></x:row></x:sheetData></x:worksheet>`);
  });

  it('rows and cells without `r` (allowed by the standard): counted in order, given their `r` where the edit needs it', () => {
    const src = sheetXml('<row><c><v>1</v></c><c><v>2</v></c></row><row><c><v>3</v></c></row>', '');
    const { xml } = patchSheetXml(src, [
      { r: 0, c: 1, value: num(20) },
      { r: 3, c: 0, value: num(4) },
    ]);
    expect(xml).toContain('<row r="1"><c r="A1"><v>1</v></c><c r="B1"><v>20</v></c></row><row r="2"><c><v>3</v></c></row><row r="4"><c r="A4"><v>4</v></c></row>');
  });

  it('a new cell takes the style of its row (customFormat) or of its column', () => {
    const src = sheetXml('<row r="1" s="7" customFormat="1"><c r="A1"><v>1</v></c></row>', '<cols><col min="2" max="3" width="9" style="4"/></cols>');
    const { xml } = patchSheetXml(src, [
      { r: 0, c: 2, value: num(3) },
      { r: 1, c: 1, value: num(4) },
    ]);
    expect(xml).toContain('<c r="C1" s="7"><v>3</v></c>');
    expect(xml).toContain('<row r="2"><c r="B2" s="4"><v>4</v></c></row>');
  });

  it('the master of a shared formula edited: the next cell of the group takes the formula, moved to it', () => {
    const src = sheetXml(
      '<row r="1"><c r="A1"><v>1</v></c><c r="C1"><f t="shared" ref="C1:C3" si="0">A1*2</f><v>2</v></c></row>' +
        '<row r="2"><c r="A2"><v>2</v></c><c r="C2"><f t="shared" si="0"/><v>4</v></c></row>' +
        '<row r="3"><c r="A3"><v>3</v></c><c r="C3"><f t="shared" si="0"/><v>6</v></c></row>',
    );
    const { xml, formulas } = patchSheetXml(src, [{ r: 0, c: 2, value: num(100) }]);
    expect(formulas).toBe(true);
    expect(xml).toContain('<c r="C1"><v>100</v></c>');
    expect(xml).toContain('<c r="C2"><f t="shared" ref="C2:C3" si="0">A2*2</f><v>4</v></c>');
    expect(xml).toContain('<c r="C3"><f t="shared" si="0"/><v>6</v></c>');
  });

  it('a cell inside a shared formula (not its master) — only it changes', () => {
    const src = sheetXml('<row r="1"><c r="C1"><f t="shared" ref="C1:C3" si="0">A1*2</f></c></row><row r="2"><c r="C2"><f t="shared" si="0"/></c></row><row r="3"><c r="C3"><f t="shared" si="0"/></c></row>');
    const { xml } = patchSheetXml(src, [{ r: 1, c: 2, value: str('руками') }]);
    expect(xml).toContain('<c r="C1"><f t="shared" ref="C1:C3" si="0">A1*2</f></c>');
    expect(xml).toContain('<c r="C2" t="inlineStr"><is><t xml:space="preserve">руками</t></is></c>');
    expect(xml).toContain('<c r="C3"><f t="shared" si="0"/></c>');
  });

  it('a cell of an array formula of several cells is refused, the array kept whole', () => {
    const src = sheetXml('<row r="1"><c r="A1"><f t="array" ref="A1:A2">B1:B2*2</f><v>2</v></c></row><row r="2"><c r="A2"><v>4</v></c></row>');
    expect(() => patchSheetXml(src, [{ r: 1, c: 0, value: num(1) }])).toThrow(XlsxPatchError);
    expect(() => patchSheetXml(src, [{ r: 1, c: 0, value: num(1) }])).toThrow(/A2 — часть формулы массива/);
    // a single-cell array formula (Ctrl+Shift+Enter of one cell) is just a cell
    const one = sheetXml('<row r="1"><c r="A1"><f t="array" ref="A1">SUM(B1:B2*2)</f><v>2</v></c></row>');
    expect(patchSheetXml(one, [{ r: 0, c: 0, value: num(1) }]).xml).toContain('<c r="A1"><v>1</v></c>');
  });

  it('too long a text or a formula is refused in words', () => {
    expect(() => patchSheetXml(sheetXml(''), [{ r: 0, c: 0, value: str('я'.repeat(32_768)) }])).toThrow(/32 767/);
    expect(() => patchSheetXml(sheetXml(''), [{ r: 0, c: 0, value: fx('1+'.repeat(4100) + '1') }])).toThrow(/8 192/);
  });

  it('a text’s control characters and a literal «_x0041_» survive as Excel escapes them', () => {
    expect(xmlText('a\u0001b _x0041_ <')).toBe('a_x0001_b _x005F_x0041_ &lt;');
  });
});

describe('the book around the sheets', () => {
  it('setFullCalc: calcPr gets fullCalcOnLoad; without one it is put after definedNames / sheets, in the order of the standard', () => {
    expect(setFullCalc('<workbook><sheets><sheet/></sheets><calcPr calcId="191029"/></workbook>')).toBe('<workbook><sheets><sheet/></sheets><calcPr calcId="191029" fullCalcOnLoad="1"/></workbook>');
    expect(setFullCalc('<workbook><sheets><sheet/></sheets><calcPr fullCalcOnLoad="0"></calcPr></workbook>')).toBe('<workbook><sheets><sheet/></sheets><calcPr fullCalcOnLoad="1"></calcPr></workbook>');
    expect(setFullCalc('<workbook><bookViews><workbookView><extLst/></workbookView></bookViews><sheets><sheet/></sheets><definedNames><definedName name="a">Лист1!$A$1</definedName></definedNames><extLst/></workbook>')).toBe(
      '<workbook><bookViews><workbookView><extLst/></workbookView></bookViews><sheets><sheet/></sheets><definedNames><definedName name="a">Лист1!$A$1</definedName></definedNames><calcPr fullCalcOnLoad="1"/><extLst/></workbook>',
    );
    expect(setFullCalc('<x:workbook xmlns:x="m"><x:sheets/><x:extLst/></x:workbook>')).toBe('<x:workbook xmlns:x="m"><x:sheets/><x:calcPr fullCalcOnLoad="1"/><x:extLst/></x:workbook>');
  });

  it('a formula changed: calcChain.xml, its relation and its content type go; pictures, charts, other parts — byte for byte', async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3, 255]);
    const src = await book({
      sheet: sheetXml('<row r="1"><c r="A1"><v>1</v></c><c r="B1"><f>A1*2</f><v>2</v></c></row>', '<dimension ref="A1:B1"/>'),
      workbookExtra: '<calcPr calcId="191029"/>',
      relsExtra: `<Relationship Id="rId9" Type="${REL}/calcChain" Target="calcChain.xml"/>`,
      typesExtra: '<Override PartName="/xl/calcChain.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.calcChain+xml"/>',
      parts: { 'xl/calcChain.xml': `<calcChain xmlns="${MAIN}"><c r="B1" i="1"/></calcChain>`, 'xl/media/image1.png': png, 'xl/charts/chart1.xml': '<c:chartSpace xmlns:c="x">график</c:chartSpace>' },
    });
    const out = await patchXlsx(src, [{ sheet: 'Лист1', r: 0, c: 1, value: num(5) }]);
    const zip = await JSZip.loadAsync(out);
    expect(zip.file('xl/calcChain.xml')).toBeNull();
    expect(await part(out, 'xl/_rels/workbook.xml.rels')).not.toContain('calcChain');
    expect(await part(out, '[Content_Types].xml')).not.toContain('calcChain');
    expect(await part(out, 'xl/workbook.xml')).toContain('<calcPr calcId="191029" fullCalcOnLoad="1"/>');
    const keep = ['xl/worksheets/sheet1.xml', 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels', '[Content_Types].xml', 'xl/calcChain.xml'];
    expect(await partsBytes(out, keep)).toEqual(await partsBytes(src, keep));
    expect(read(out).Sheets['Лист1'].B1.v).toBe(5);
  });

  it('a value changed where no formula was: calcChain stays (its formulas are all there)', async () => {
    const src = await book({
      sheet: sheetXml('<row r="1"><c r="A1"><v>1</v></c><c r="B1"><f>A1*2</f><v>2</v></c></row>'),
      relsExtra: `<Relationship Id="rId9" Type="${REL}/calcChain" Target="calcChain.xml"/>`,
      parts: { 'xl/calcChain.xml': `<calcChain xmlns="${MAIN}"><c r="B1" i="1"/></calcChain>` },
    });
    const out = await patchXlsx(src, [{ sheet: 'Лист1', r: 0, c: 0, value: num(3) }]);
    expect((await JSZip.loadAsync(out)).file('xl/calcChain.xml')).not.toBeNull();
    expect(await part(out, 'xl/workbook.xml')).toContain('<calcPr fullCalcOnLoad="1"/>');
  });

  it('a book with macros (xlsm) stays one: its content type and vbaProject.bin untouched', async () => {
    const vba = new Uint8Array(Array.from({ length: 300 }, (_, i) => (i * 7) % 256));
    const macro = 'application/vnd.ms-excel.sheet.macroEnabled.main+xml';
    const src = await book({ sheet: sheetXml('<row r="1"><c r="A1"><v>1</v></c></row>'), main: macro, parts: { 'xl/vbaProject.bin': vba }, relsExtra: `<Relationship Id="rId5" Type="http://schemas.microsoft.com/office/2006/relationships/vbaProject" Target="vbaProject.bin"/>` });
    const out = await patchXlsx(src, [{ sheet: 'Лист1', r: 0, c: 0, value: num(2) }]);
    const zip = await JSZip.loadAsync(out);
    expect(await zip.file('xl/vbaProject.bin')!.async('uint8array')).toEqual(vba);
    expect(await part(out, '[Content_Types].xml')).toContain(macro);
    expect(read(out).Sheets['Лист1'].A1.v).toBe(2);
  });

  it('a header of a table («умная таблица») and a protected sheet are refused: Excel keeps them so', async () => {
    const tbl = await book({
      sheet: sheetXml('<row r="1"><c r="A1" t="inlineStr"><is><t>Имя</t></is></c></row><row r="2"><c r="A2"><v>1</v></c></row>'),
      parts: {
        'xl/worksheets/_rels/sheet1.xml.rels': `<Relationships xmlns="${PKG}"><Relationship Id="rId1" Type="${REL}/table" Target="../tables/table1.xml"/></Relationships>`,
        'xl/tables/table1.xml': `<table xmlns="${MAIN}" id="1" name="T" displayName="T" ref="A1:A2"><tableColumns count="1"><tableColumn id="1" name="Имя"/></tableColumns></table>`,
      },
    });
    await expect(patchXlsx(tbl, [{ sheet: 'Лист1', r: 0, c: 0, value: str('Новое') }])).rejects.toThrow(/A1 — заголовок таблицы/);
    expect(read(await patchXlsx(tbl, [{ sheet: 'Лист1', r: 1, c: 0, value: num(5) }])).Sheets['Лист1'].A2.v).toBe(5);
    const locked = await book({ sheet: `<worksheet xmlns="${MAIN}"><sheetData/><sheetProtection sheet="1" objects="1"/></worksheet>` });
    await expect(patchXlsx(locked, [{ sheet: 'Лист1', r: 0, c: 0, value: num(1) }])).rejects.toThrow(/защищён/);
  });

  it('not an xlsx, a missing sheet — refused in words', async () => {
    await expect(patchXlsx(new TextEncoder().encode('a;b\n1;2'), [{ sheet: 'x', r: 0, c: 0, value: num(1) }])).rejects.toThrow(XlsxPatchError);
    await expect(patchXlsx(await book({ sheet: sheetXml('') }), [{ sheet: 'Нет', r: 0, c: 0, value: num(1) }])).rejects.toThrow(/нет листа «Нет»/);
  });

  it('openXlsx: sheets by name, a relative and an absolute target alike', async () => {
    const pkg = await openXlsx(await readFile(SAMPLE));
    expect(pkg.sheets).toEqual([
      { name: 'Замеры', path: 'xl/worksheets/sheet1.xml' },
      { name: 'Отделы', path: 'xl/worksheets/sheet2.xml' },
    ]);
    const rel = await openXlsx(await book({ sheet: sheetXml('') }));
    expect(rel.sheets).toEqual([{ name: 'Лист1', path: 'xl/worksheets/sheet1.xml' }]);
  });
});

describe('what the viewer reads besides SheetJS', () => {
  it('scanStyles: bold, italics, alignment, wrapping by the index of a style', async () => {
    const xml = await part(await readFile(SAMPLE), 'xl/styles.xml');
    const looks = scanStyles(xml);
    expect(looks).toHaveLength(6);
    expect(looks[1]).toMatchObject({ b: true });
    expect(looks[2]).toMatchObject({ h: 'center' });
    expect(looks[4]).toMatchObject({ b: true });
    expect(looks[0].b).toBeUndefined();
    expect(scanStyles('<styleSheet><fonts><font><b val="0"/><i/></font></fonts><cellXfs><xf fontId="0"><alignment wrapText="1" vertical="top" indent="2"/></xf></cellXfs></styleSheet>')[0]).toEqual({ i: true, wrap: true, v: 'top', indent: 2 });
  });

  it('scanSheet: the style of each cell, the frozen pane, protection, the default height', async () => {
    const s = scanSheet(await part(await readFile(SAMPLE), 'xl/worksheets/sheet1.xml'));
    expect(s.frozen).toEqual({ rows: 1, cols: 0 });
    expect(s.styles.get(0)).toBe(1);
    expect(s.protected).toBe(false);
    expect(s.defaultRowPt).toBe(15);
  });
});
