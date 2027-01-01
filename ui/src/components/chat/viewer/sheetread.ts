/**
 * A table file → the book the sheet viewer shows (T-309): a workbook (xlsx, xlsm, xlsb, xls, ods) read by SheetJS — its
 * cells as SheetJS gives them (a value, its format, a formula, a fill), the widths of columns, the heights of rows, the
 * merged cells; an xlsx/xlsm besides — the bold and the alignment of its cells, the frozen panes, a protected sheet
 * (xlsxpatch.ts reads those parts, sheet by sheet when one is first shown). A csv or tsv — its records as text cells.
 * SheetJS and JSZip are loaded here when a workbook is opened, so a csv never loads them.
 */
import { importWithRetry } from './lazyStage';
import type { CsvDoc } from './sheetcsv';
import type { Ssf } from './sheetfmt';
import { MAX_COLS, MAX_ROWS, parseRange, type Range } from './sheetref';
import type { CellLook, XlsxExtras } from './xlsxpatch';

/** A cell as SheetJS gives it (and a csv's as one): `t` — n number, s text, b true/false, e error, z empty, d date. */
export interface SheetCell {
  t: 'n' | 's' | 'b' | 'e' | 'z' | 'd';
  v?: string | number | boolean | Date;
  w?: string;
  /** a formula, without «=» */
  f?: string;
  /** the range of the array formula the cell is part of */
  F?: string;
  /** its number format */
  z?: string;
  /** its fill (SheetJS: `patternType`, `fgColor.rgb`) */
  s?: { patternType?: string; fgColor?: { rgb?: string } };
  /** the index of its look in `Book.looks` (xlsx) */
  L?: number;
  /** a csv's field that reads as a number: right-aligned */
  num?: boolean;
  /** its words laid out once (the Russian way): the view keeps them on the cell */
  W?: string;
}

export interface Sheet {
  name: string;
  /** a sheet the book hides: no tab */
  hidden: boolean;
  /** a chart sheet: no cells */
  chart: boolean;
  /** the cell at row `r`, column `c` (0-based) */
  get(r: number, c: number): SheetCell | undefined;
  /** Iterate stored cells without visiting the rectangular extent of a sparse sheet. */
  visit?(fn: (r: number, c: number) => void): void;
  /** rows and columns the cells take */
  rows: number;
  cols: number;
  /** a column's width and a row's height, px at 100 % (0 — hidden); undefined — the default */
  colPx: (number | undefined)[];
  rowPx: (number | undefined)[];
  defaultColPx: number;
  defaultRowPx: number;
  merges: Range[];
  frozen: { rows: number; cols: number };
  /** the sheet is protected: Excel lets no one change it */
  protected: boolean;
  /** the parts SheetJS does not give were read (xlsx) */
  scanned: boolean;
}

export type BookKind = 'xlsx' | 'csv' | 'book';

export interface Book {
  /** `xlsx` — saved by surgery (xlsxpatch.ts), `csv` — written anew record by record, `book` — read only */
  kind: BookKind;
  sheets: Sheet[];
  /** the sheet Excel shows first */
  first: number;
  /** the book asks to count its formulas on opening (`fullCalcOnLoad`): its kept values may be old or none */
  recalc: boolean;
  date1904: boolean;
  ssf: Ssf | null;
  looks: CellLook[];
  /** an xlsx's own parts (read lazily, sheet by sheet) */
  extras: XlsxExtras | null;
  /** a csv: its records, separator, line ends */
  csv: CsvDoc | null;
}

/** A default column of Excel: 8.43 characters of 7 px and its 5 px of margins → 64 px. */
const COL_PX = 64;
/** A row at least this high: 13 px of text and room above and below it. */
const ROW_PX = 22;

/** Excel's width in characters → px (a digit of 7 px, 5 px of margins). */
export const charsPx = (w: number): number => Math.round(w * 7 + 5);

// ---------- a csv ------------------------------------------------------------------------------------------------

const NUMERIC_RE = /^[-+]?(\d{1,3}([ \u00a0]\d{3})+|\d+)?([.,]\d+)?([eE][-+]?\d+)?%?$/;

export function columnWidth(text: string) {
  let width = 0;
  for (const ch of text.slice(0, 100)) width += /[А-ЯЁW]/.test(ch) ? 10 : /[а-яё]/.test(ch) ? 8.5 : /[^\u0000-\u04ff]/.test(ch) ? 14 : 7.5;
  return Math.max(COL_PX, Math.min(420, Math.ceil(width) + 18));
}

export function csvBook(doc: CsvDoc): Book {
  let cols = 0;
  for (const r of doc.rows) if (r.length > cols) cols = r.length;
  const get = (r: number, c: number): SheetCell | undefined => {
    const v = doc.rows[r]?.[c];
    if (v === undefined || v === '') return undefined;
    return { t: 's', v, num: /\d/.test(v) && NUMERIC_RE.test(v.trim()) };
  };
  // a column as wide as its longest field among the first rows (Excel opens a csv at 64 px — a narrow phone column)
  const colPx: number[] = [];
  const sample = doc.rows.slice(0, 200);
  for (let c = 0; c < Math.min(cols, 200); c++) {
    colPx[c] = sample.reduce((width, row) => Math.max(width, columnWidth(row[c] ?? '')), COL_PX);
  }
  return {
    kind: 'csv',
    sheets: [
      {
        name: 'csv',
        hidden: false,
        chart: false,
        get,
        visit: (fn) =>
          doc.rows.forEach((row, r) =>
            row.forEach((s, c) => {
              if (s) fn(r, c);
            }),
          ),
        rows: doc.rows.length,
        cols,
        colPx,
        rowPx: [],
        defaultColPx: COL_PX,
        defaultRowPx: ROW_PX,
        merges: [],
        frozen: { rows: doc.rows.length ? 1 : 0, cols: 0 },
        protected: false,
        scanned: true,
      },
    ],
    first: 0,
    recalc: false,
    date1904: false,
    ssf: null,
    looks: [],
    extras: null,
    csv: doc,
  };
}

// ---------- a workbook -------------------------------------------------------------------------------------------

/** Why SheetJS did not read a file, in words for the person. */
function readError(e: unknown): Error {
  const msg = e instanceof Error ? e.message : String(e);
  if (/password|encrypt/i.test(msg)) return new Error('книга защищена паролем — открой её в Excel');
  if (/unsupported|zip|corrupt|invalid|signature/i.test(msg)) return new Error('книга повреждена или записана в неизвестном виде');
  return new Error(`книга не прочиталась: ${msg.slice(0, 120)}`);
}

/** The part of a cell that counts for the sheet's size: a value, a formula or a fill (not an empty styled stub). */
const counts = (c: SheetCell | undefined): boolean => !!c && (c.t !== 'z' || !!c.f || (c.s?.patternType !== undefined && c.s.patternType !== 'none'));

/**
 * A workbook's bytes (`ext` — its extension) → its book. An xlsx/xlsm also gets its own parts read (the looks of its
 * styles; its sheets' panes are read by `scanSheet` as each is shown). Throws an Error with words for the person.
 */
export async function workbookBook(bytes: ArrayBuffer, ext: string): Promise<Book> {
  const XLSX = await importWithRetry(() => import('xlsx'));
  let wb: import('xlsx').WorkBook;
  try {
    wb = XLSX.read(new Uint8Array(bytes), { type: 'array', dense: true, cellStyles: true, cellNF: true, cellHTML: false, cellDates: false, sheetStubs: true });
  } catch (e) {
    throw readError(e);
  }
  const zipped = ext === 'xlsx' || ext === 'xlsm';
  let extras: XlsxExtras | null = null;
  if (zipped) {
    try {
      extras = await (await importWithRetry(() => import('./xlsxpatch'))).readXlsxExtras(bytes);
    } catch {
      // the looks are a nicety: SheetJS read the cells, the sheet is shown without them (and not saved: patchXlsx would fail the same)
      extras = null;
    }
  }
  const meta = wb.Workbook?.Sheets ?? [];
  const sheets = wb.SheetNames.map((name, i): Sheet => {
    const ws = wb.Sheets[name] as import('xlsx').WorkSheet & { '!data'?: (SheetCell | undefined)[][]; '!type'?: string };
    const data = ws['!data'] ?? [];
    let rows = 0;
    let cols = 0;
    for (let r = 0; r < data.length && r < MAX_ROWS; r++) {
      const row = data[r];
      if (!row) continue;
      for (let c = row.length - 1; c >= 0; c--) {
        if (counts(row[c])) {
          rows = r + 1;
          if (c + 1 > cols) cols = c + 1;
          break;
        }
      }
    }
    const merges = (ws['!merges'] ?? []).map((m) => ({ s: { ...m.s }, e: { ...m.e } }));
    for (const m of merges) {
      rows = Math.max(rows, m.e.r + 1);
      cols = Math.max(cols, m.e.c + 1);
    }
    const colPx: (number | undefined)[] = [];
    (ws['!cols'] ?? []).forEach((ci, c) => {
      if (!ci) return;
      if (ci.hidden) colPx[c] = 0;
      else if (typeof ci.width === 'number' && ci.width > 0) colPx[c] = charsPx(ci.width);
      else if (typeof ci.wch === 'number') colPx[c] = charsPx(ci.wch);
      else if (typeof ci.wpx === 'number') colPx[c] = ci.wpx;
    });
    const rowPx: (number | undefined)[] = [];
    (ws['!rows'] ?? []).forEach((ri, r) => {
      if (!ri) return;
      if (ri.hidden) rowPx[r] = 0;
      else if (typeof ri.hpx === 'number') rowPx[r] = Math.round(ri.hpx);
      else if (typeof ri.hpt === 'number') rowPx[r] = Math.round((ri.hpt * 4) / 3);
    });
    return {
      name,
      hidden: (meta[i]?.Hidden ?? 0) !== 0,
      chart: ws['!type'] === 'chart',
      get: (r, c) => data[r]?.[c],
      visit: (fn) =>
        data.forEach((row, r) =>
          row?.forEach((cell, c) => {
            if (counts(cell as SheetCell)) fn(r, c);
          }),
        ),
      rows: Math.min(rows, MAX_ROWS),
      cols: Math.min(cols, MAX_COLS),
      colPx,
      rowPx,
      defaultColPx: COL_PX,
      defaultRowPx: ROW_PX,
      merges,
      frozen: { rows: 0, cols: 0 },
      protected: false,
      scanned: !zipped || !extras,
    };
  });
  const calc = (wb.Workbook as { CalcPr?: Record<string, unknown> } | undefined)?.CalcPr ?? {};
  const full = String(calc.fullCalcOnLoad ?? calc.fullcalconload ?? '');
  const views = (wb.Workbook as { WBView?: { activeTab?: number }[] } | undefined)?.WBView;
  const active = Number(views?.[0]?.activeTab ?? 0);
  const visible = (i: number) => sheets[i] && !sheets[i].hidden;
  const first = visible(active)
    ? active
    : Math.max(
        0,
        sheets.findIndex((s) => !s.hidden),
      );
  return {
    // an xlsm is patched as an xlsx: xlsxpatch keeps its vbaProject.bin and content type (a book with macros stays one)
    kind: zipped && extras ? 'xlsx' : 'book',
    sheets,
    first,
    recalc: full === '1' || full === 'true',
    date1904: !!wb.Workbook?.WBProps?.date1904,
    ssf: XLSX.SSF as Ssf,
    looks: extras?.looks ?? [],
    extras,
    csv: null,
  };
}

/**
 * Reads the parts of sheet `i` SheetJS does not give (xlsx): the look of each cell, the frozen panes, protection, the
 * default sizes. Once per sheet; false — nothing new (read already, or not an xlsx).
 */
export async function scanBookSheet(book: Book, i: number): Promise<boolean> {
  const sheet = book.sheets[i];
  if (!sheet || sheet.scanned || !book.extras) return false;
  sheet.scanned = true;
  let scan;
  try {
    scan = await book.extras.scan(sheet.name);
  } catch {
    return false;
  }
  if (!scan) return false;
  for (const [key, s] of scan.styles) {
    const r = Math.floor(key / MAX_COLS);
    const cell = sheet.get(r, key % MAX_COLS);
    if (cell) cell.L = s;
  }
  sheet.frozen = { rows: Math.min(scan.frozen.rows, 50), cols: Math.min(scan.frozen.cols, 20) };
  sheet.protected = scan.protected;
  if (scan.defaultRowPt) sheet.defaultRowPx = Math.max(ROW_PX, Math.round((scan.defaultRowPt * 4) / 3));
  if (scan.defaultColChars) sheet.defaultColPx = charsPx(scan.defaultColChars + 0.43);
  return true;
}

/** The range of an array formula a cell is part of, when it is more than the cell itself (such a cell is not edited). */
export function arrayRange(cell: SheetCell | undefined): Range | null {
  if (!cell?.F) return null;
  const g = parseRange(cell.F);
  return g && (g.s.r !== g.e.r || g.s.c !== g.e.c) ? g : null;
}
