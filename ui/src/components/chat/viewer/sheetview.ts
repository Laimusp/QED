/**
 * What each cell of the sheet viewer shows (T-309): its words the Russian way, their alignment, bold and fill, and the
 * text the formula bar and the editor start from — the book (sheetread.ts) with the person's edits over it. Formulas
 * are counted (sheetcalc.ts) where the book keeps no value, where it asks to be counted on opening, or where an edit
 * changes what they read; elsewhere the value Excel saved stands. A new view per change of the edits: its counted
 * values are kept in it.
 */
import { Evaluator, Unsupported, formulaProblem, formulaWords, isError, parseFormula, type CalcSource, type Scalar } from './sheetcalc';
import { boolWord, formatNumber, isDateFormat, numberInputText, parseInput, partsSerial, type CellInput } from './sheetfmt';
import type { Book, SheetCell } from './sheetread';
import { MAX_COLS, cellKey, cellName, keyCell } from './sheetref';
import type { CellLook } from './xlsxpatch';

/** The person's edits: sheet name → cell (`cellKey`) → the text typed. */
export type Edits = ReadonlyMap<string, ReadonlyMap<number, string>>;

export interface Shown {
  number?: number;
  text: string;
  align: 'left' | 'center' | 'right';
  look?: CellLook;
  /** the fill of the cell, a css colour of the file */
  fill?: string;
  edited: boolean;
  /** an error value (#DIV/0!) */
  error: boolean;
}

/** A formula's value a cell counted, and whether it read an edited cell (then it is shown over the file's own). */
interface Result {
  v: Scalar;
  dirty: boolean;
}

const EMPTY: Shown = { text: '', align: 'left', edited: false, error: false };

/** A date of a cell (SheetJS gives one for some ods/xls) → an Excel serial. */
function dateSerial(d: Date, date1904: boolean): number {
  const s = partsSerial(d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds(), date1904);
  return s ?? 0;
}

export class BookView implements CalcSource {
  private readonly memo = new Map<string, Result>();
  private readonly busy = new Set<string>();
  private readonly trees = new Map<string, ReturnType<typeof parseFormula> | null>();
  private readonly ev = new Evaluator(this);
  /** the formula being counted read an edited cell */
  private dirty = false;
  readonly edited: boolean;

  constructor(
    readonly book: Book,
    readonly edits: Edits,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.edited = [...edits.values()].some((m) => m.size > 0);
  }

  private sheetIndex(name: string | null, own: number): number {
    if (name === null) return own;
    const lower = name.toLowerCase();
    return this.book.sheets.findIndex((s) => s.name.toLowerCase() === lower);
  }

  // ---- CalcSource: what a formula reads -----------------------------------------------------------------------

  /** the sheet being counted (a reference without a sheet reads it) */
  private current = 0;

  value(sheet: string | null, r: number, c: number): Scalar {
    const si = this.sheetIndex(sheet, this.current);
    if (si < 0) return { error: '#REF!' };
    const res = this.result(si, r, c);
    if (res.dirty) this.dirty = true;
    return res.v;
  }

  extent(sheet: string | null): { rows: number; cols: number } | null {
    const si = this.sheetIndex(sheet, this.current);
    const s = this.book.sheets[si];
    if (!s) return null;
    let rows = s.rows;
    let cols = s.cols;
    for (const k of this.edits.get(s.name)?.keys() ?? []) {
      rows = Math.max(rows, Math.floor(k / MAX_COLS) + 1);
      cols = Math.max(cols, (k % MAX_COLS) + 1);
    }
    return { rows, cols };
  }

  today(): number {
    const d = this.now();
    return partsSerial(d.getFullYear(), d.getMonth() + 1, d.getDate(), 0, 0, 0, this.book.date1904) ?? 0;
  }

  // ---- values -------------------------------------------------------------------------------------------------

  /** The value the file keeps for a cell; undefined — none (a formula without its value). */
  private kept(cell: SheetCell): Scalar | undefined {
    switch (cell.t) {
      case 'n':
        return typeof cell.v === 'number' ? cell.v : undefined;
      case 's':
        return typeof cell.v === 'string' ? cell.v : String(cell.v ?? '');
      case 'b':
        return !!cell.v;
      case 'e':
        return { error: cell.w ?? '#VALUE!' };
      case 'd':
        return cell.v instanceof Date ? dateSerial(cell.v, this.book.date1904) : undefined;
      case 'z':
        return cell.f ? undefined : null;
    }
  }

  /** The person's input of a cell, as its value is taken (the format of the cell decides a date). */
  input(si: number, r: number, c: number): CellInput | null {
    const sheet = this.book.sheets[si];
    const raw = this.edits.get(sheet.name)?.get(cellKey(r, c));
    if (raw === undefined) return null;
    if (this.book.kind === 'csv') return raw === '' ? { k: 'empty' } : { k: 'str', v: raw };
    return parseInput(raw, sheet.get(r, c)?.z, this.book.date1904);
  }

  /** A formula counted on sheet `si`; Unsupported — the evaluator does not know it. */
  private count(f: string, si: number): Result {
    let tree = this.trees.get(f);
    if (tree === undefined) {
      try {
        tree = parseFormula(f);
      } catch {
        tree = null;
      }
      this.trees.set(f, tree);
    }
    if (!tree) throw new Unsupported(f);
    const saveDirty = this.dirty;
    const saveSheet = this.current;
    this.dirty = false;
    this.current = si;
    try {
      const v = this.ev.run(tree, null);
      return { v, dirty: this.dirty };
    } finally {
      // the caller learns the inner formula's dirtiness from its result (`value`), not from here
      this.dirty = saveDirty;
      this.current = saveSheet;
    }
  }

  /** The value of a cell: an edit's, a formula's counted, or the file's kept one. */
  result(si: number, r: number, c: number): Result {
    const sheet = this.book.sheets[si];
    if (!sheet) return { v: null, dirty: false };
    const key = `${si}:${cellKey(r, c)}`;
    const known = this.memo.get(key);
    if (known) return known;
    if (this.busy.has(key)) throw new Unsupported('ссылка по кругу');
    this.busy.add(key);
    let res: Result;
    try {
      res = this.resultOf(si, r, c);
    } finally {
      this.busy.delete(key);
    }
    this.memo.set(key, res);
    return res;
  }

  private resultOf(si: number, r: number, c: number): Result {
    const sheet = this.book.sheets[si];
    const input = this.input(si, r, c);
    if (input) {
      switch (input.k) {
        case 'empty':
          return { v: null, dirty: true };
        case 'num':
        case 'str':
        case 'bool':
          return { v: input.v, dirty: true };
        case 'formula':
          try {
            return { ...this.count(input.f, si), dirty: true };
          } catch (e) {
            if (e instanceof Unsupported) return { v: null, dirty: true };
            throw e;
          }
      }
    }
    const cell = sheet.get(r, c);
    if (!cell) return { v: null, dirty: false };
    if (this.book.kind === 'csv') return { v: typeof cell.v === 'string' ? cell.v : null, dirty: false };
    const kept = this.kept(cell);
    if (!cell.f) return { v: kept ?? null, dirty: false };
    // a book counted on opening, a formula without its value, or edits it may read: count it
    if (!this.book.recalc && !this.edited && kept !== undefined) return { v: kept, dirty: false };
    try {
      const res = this.count(cell.f, si);
      if (!this.book.recalc && kept !== undefined && !res.dirty) return { v: kept, dirty: false };
      return res;
    } catch (e) {
      if (e instanceof Unsupported) return { v: kept ?? null, dirty: false };
      throw e;
    }
  }

  // ---- what a cell shows ------------------------------------------------------------------------------------------

  /** The words of a value in the cell's format. */
  private words(v: Scalar, z: string | undefined): string {
    if (v === null) return '';
    if (typeof v === 'number') return formatNumber(v, z, { ssf: this.book.ssf, date1904: this.book.date1904 });
    if (typeof v === 'boolean') return boolWord(v);
    if (isError(v)) return v.error;
    return v;
  }

  /** What cell (r, c) of sheet `si` shows. */
  show(si: number, r: number, c: number): Shown {
    const sheet = this.book.sheets[si];
    if (!sheet) return EMPTY;
    const cell = sheet.get(r, c);
    const edited = this.edits.get(sheet.name)?.has(cellKey(r, c)) ?? false;
    if (!cell && !edited) return EMPTY;
    const look = cell?.L !== undefined ? this.book.looks[cell.L] : undefined;
    const fill = fillOf(cell);
    if (this.book.kind === 'csv') {
      const text = edited ? this.edits.get(sheet.name)!.get(cellKey(r, c))! : typeof cell?.v === 'string' ? cell.v : '';
      const num = edited ? /^[-+]?[\d\s\u00a0]*[.,]?\d+%?$/.test(text.trim()) : !!cell?.num;
      const number = num ? Number(text.replace(/\s/g, '').replace(',', '.').replace(/%$/, '')) / (text.endsWith('%') ? 100 : 1) : undefined;
      return { text, number, align: num ? 'right' : 'left', edited, error: false };
    }
    let v: Scalar;
    let text: string;
    if (!edited && cell && !cell.f && cell.W !== undefined) {
      // laid out before: a plain value never changes
      v = this.kept(cell) ?? null;
      text = cell.W;
    } else {
      try {
        v = this.result(si, r, c).v;
      } catch (e) {
        if (!(e instanceof Unsupported)) throw e;
        v = cell ? (this.kept(cell) ?? null) : null;
      }
      text = this.words(v, cell?.z);
      if (!edited && cell && !cell.f) cell.W = text;
    }
    const kind = typeof v === 'number' ? 'right' : typeof v === 'boolean' || isError(v) ? 'center' : 'left';
    const h = look?.h;
    const align = h === 'center' || h === 'centerContinuous' ? 'center' : h === 'right' ? 'right' : h ? 'left' : kind;
    return { text, number: typeof v === 'number' ? v : undefined, align, look, fill, edited, error: isError(v) };
  }

  /** The text of a cell for the formula bar and the editor: a formula with «=», a number the Russian way, a date. */
  text(si: number, r: number, c: number): string {
    const sheet = this.book.sheets[si];
    if (!sheet) return '';
    const raw = this.edits.get(sheet.name)?.get(cellKey(r, c));
    if (raw !== undefined) return raw;
    return baseText(this.book, si, r, c);
  }
}

/** The text of a cell as the file has it (no edits): what an edit equal to it changes nothing of. */
export function baseText(book: Book, si: number, r: number, c: number): string {
  const cell = book.sheets[si]?.get(r, c);
  if (!cell) return '';
  if (book.kind === 'csv') return typeof cell.v === 'string' ? cell.v : '';
  if (cell.f) return `=${formulaWords(cell.f)}`;
  switch (cell.t) {
    case 'n':
      return typeof cell.v === 'number' ? numberInputText(cell.v, cell.z, book.date1904) : '';
    case 'd':
      return cell.v instanceof Date ? numberInputText(dateSerial(cell.v, book.date1904), cell.z ?? 'dd.mm.yyyy', book.date1904) : String(cell.v ?? '');
    case 's':
      return typeof cell.v === 'string' ? cell.v : String(cell.v ?? '');
    case 'b':
      return boolWord(!!cell.v);
    case 'e':
      return cell.w ?? '';
    default:
      return '';
  }
}

/** A cell's fill as a css colour («#4F6D8F»); none for no fill. */
export function fillOf(cell: SheetCell | undefined): string | undefined {
  const s = cell?.s;
  if (!s || !s.patternType || s.patternType === 'none' || s.patternType === 'gray125') return undefined;
  const rgb = s.fgColor?.rgb;
  if (!rgb || !/^[0-9A-Fa-f]{6,8}$/.test(rgb)) return undefined;
  return `#${rgb.slice(-6)}`;
}

/** A cell the formula bar marks: a date format, so «01.12.2026» is what an edit types. */
export const isDateCell = (cell: SheetCell | undefined): boolean => !!cell && isDateFormat(cell.z);

/**
 * Why Excel would not take the text typed into cell (r, c) of sheet `si` of a workbook — words for the person with the
 * cell named («Формула в B7 не принята: не хватает «)»»); null — it takes it. A formula is checked as the file would
 * keep it (`parseInput`: a cell of the text format keeps «=…» a text); a csv takes any text. `sheetWord` — name the
 * sheet too (the problem is on another sheet than the one shown).
 */
export function inputProblem(book: Book, si: number, r: number, c: number, raw: string, sheetWord = false): string | null {
  if (book.kind !== 'xlsx') return null;
  const sheet = book.sheets[si];
  if (!sheet) return null;
  const v = parseInput(raw, sheet.get(r, c)?.z, book.date1904);
  const where = `${cellName(r, c)}${sheetWord ? ` на листе «${sheet.name}»` : ''}`;
  if (v.k === 'formula') {
    const p = formulaProblem(v.f);
    if (p) return `Формула в ${where} не принята: ${p}`;
    if (v.f.length > 8192) return `Формула в ${where} не принята: длиннее 8 192 знаков — столько Excel не держит`;
  }
  if (v.k === 'str' && v.v.length > 32_767) return `В ячейке ${where} больше 32 767 знаков — столько Excel не держит`;
  return null;
}

export interface EditProblem {
  /** the sheet (its index), the row and the column of the cell */
  sheet: number;
  r: number;
  c: number;
  text: string;
}

/**
 * The first edit Excel would not take, sheet by sheet, row by row — whatever brought it in (the editor, a paste, a
 * draft kept from before): a save writes none of them. `shown` — the sheet on the screen (a problem elsewhere names its
 * sheet).
 */
export function editsProblem(book: Book, edits: Edits, shown = -1): EditProblem | null {
  for (let si = 0; si < book.sheets.length; si++) {
    const cells = edits.get(book.sheets[si].name);
    if (!cells) continue;
    for (const key of [...cells.keys()].sort((a, b) => a - b)) {
      const { r, c } = keyCell(key);
      const text = inputProblem(book, si, r, c, cells.get(key)!, si !== shown);
      if (text) return { sheet: si, r, c, text };
    }
  }
  return null;
}
