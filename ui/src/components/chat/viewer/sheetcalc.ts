/**
 * Formulas of the sheet viewer (T-309): a small evaluator of what workbooks hold most — arithmetic, comparisons, «&»,
 * references and ranges (of other sheets too), SUM, AVERAGE, IF, ROUND… — so a formula the person typed, or one a
 * program wrote without its value (openpyxl), shows a number; and the words of a formula as a Russian Excel takes them
 * («=СУММ(A1:A3;1,5)») turned into the file's own («SUM(A1:A3,1.5)»). What it does not know throws `Unsupported`: the
 * viewer then shows the value the file keeps, and Excel counts it on opening (the saved book asks it to).
 */
import { MAX_COLS, MAX_ROWS, tokenize, type Token } from './sheetref';

/** An error value of a cell: «#DIV/0!», «#VALUE!»… */
export interface ErrorValue {
  error: string;
}
/** What a cell holds: a number, a text, true/false, an error, or nothing. */
export type Scalar = number | string | boolean | ErrorValue | null;
/**
 * A range read: rows of values — only the part the sheet uses (a whole column of a sheet of 60 rows reads 60 cells);
 * `h` × `w` — the range as the formula names it, its cells past the read part are empty (COUNTBLANK, COUNTIF("") count
 * them, ROWS and COLUMNS give its size).
 */
export interface Area {
  rows: Scalar[][];
  h: number;
  w: number;
}

/** The empty cells of a range past the part that was read. */
const unread = (a: Area): number => a.h * a.w - a.rows.reduce((k, row) => k + row.length, 0);
type Value = Scalar | Area;

export const isError = (v: unknown): v is ErrorValue => typeof v === 'object' && v !== null && 'error' in v;
const isArea = (v: Value): v is Area => typeof v === 'object' && v !== null && 'rows' in v;
const err = (e: string): ErrorValue => ({ error: e });

/** The formula uses what the evaluator does not know: show the file's own value. */
export class Unsupported extends Error {}

/** What a formula reads: a cell of a sheet (null — its own sheet), and how big a sheet is (ranges «A:A» stop there). */
export interface CalcSource {
  value(sheet: string | null, r: number, c: number): Scalar;
  /** the rows and columns a sheet uses; null — no such sheet */
  extent(sheet: string | null): { rows: number; cols: number } | null;
  /** today as Excel counts days (TODAY()); a test fixes it */
  today?(): number;
}

// ---------- the tree of a formula --------------------------------------------------------------------------------

type Node =
  | { t: 'v'; v: Scalar }
  | { t: 'ref'; sheet: string | null; r: number; c: number }
  | { t: 'area'; sheet: string | null; r1: number; c1: number; r2: number; c2: number }
  | { t: 'fn'; name: string; args: Node[] }
  | { t: 'un'; op: string; a: Node }
  | { t: 'pct'; a: Node }
  | { t: 'bin'; op: string; a: Node; b: Node };

class Parser {
  private i = 0;
  constructor(private readonly toks: Token[]) {}
  private peek(): Token | undefined {
    return this.toks[this.i];
  }
  private next(): Token {
    const t = this.toks[this.i++];
    if (!t) throw new Unsupported('формула оборвалась');
    return t;
  }
  private isOp(...ops: string[]): string | null {
    const t = this.peek();
    return t && t.k === 'op' && ops.includes(t.text) ? t.text : null;
  }
  parse(): Node {
    const n = this.compare();
    if (this.i < this.toks.length) throw new Unsupported(`лишнее: ${this.toks[this.i].text}`);
    return n;
  }
  private compare(): Node {
    let a = this.concat();
    for (let op = this.isOp('=', '<>', '<', '>', '<=', '>='); op; op = this.isOp('=', '<>', '<', '>', '<=', '>=')) {
      this.i++;
      a = { t: 'bin', op, a, b: this.concat() };
    }
    return a;
  }
  private concat(): Node {
    let a = this.add();
    while (this.isOp('&')) {
      this.i++;
      a = { t: 'bin', op: '&', a, b: this.add() };
    }
    return a;
  }
  private add(): Node {
    let a = this.mul();
    for (let op = this.isOp('+', '-'); op; op = this.isOp('+', '-')) {
      this.i++;
      a = { t: 'bin', op, a, b: this.mul() };
    }
    return a;
  }
  private mul(): Node {
    let a = this.pow();
    for (let op = this.isOp('*', '/'); op; op = this.isOp('*', '/')) {
      this.i++;
      a = { t: 'bin', op, a, b: this.pow() };
    }
    return a;
  }
  private pow(): Node {
    let a = this.unary();
    while (this.isOp('^')) {
      this.i++;
      a = { t: 'bin', op: '^', a, b: this.unary() };
    }
    return a;
  }
  private unary(): Node {
    const op = this.isOp('-', '+');
    if (op) {
      this.i++;
      return { t: 'un', op, a: this.unary() };
    }
    let a = this.primary();
    while (this.isOp('%')) {
      this.i++;
      a = { t: 'pct', a };
    }
    return a;
  }
  private primary(): Node {
    const t = this.next();
    switch (t.k) {
      case 'num':
        return { t: 'v', v: t.value };
      case 'str':
        return { t: 'v', v: t.value };
      case 'bool':
        return { t: 'v', v: t.value };
      case 'err':
        return { t: 'v', v: err(t.text.toUpperCase()) };
      case 'sheet':
        return this.reference(t.name);
      case 'ref':
      case 'cols':
      case 'rows':
        this.i--;
        return this.reference(null);
      case 'fn': {
        this.next(); // «(»
        const args: Node[] = [];
        if (this.isOp(')')) {
          this.i++;
          return { t: 'fn', name: t.name.toUpperCase(), args };
        }
        for (;;) {
          // an empty argument: «IF(A1,,2)»
          if (this.isOp(',', ')')) args.push({ t: 'v', v: null });
          else args.push(this.compare());
          const sep = this.next();
          if (sep.k === 'op' && sep.text === ')') break;
          if (!(sep.k === 'op' && sep.text === ',')) throw new Unsupported(`ожидалась «,» или «)», а не ${sep.text}`);
        }
        return { t: 'fn', name: t.name.toUpperCase(), args };
      }
      case 'op':
        if (t.text === '(') {
          const n = this.compare();
          const close = this.next();
          if (!(close.k === 'op' && close.text === ')')) throw new Unsupported('нет «)»');
          return n;
        }
        throw new Unsupported(`неожиданное «${t.text}»`);
      case 'ws':
        return this.primary();
      default:
        throw new Unsupported(`не понимаю «${t.text}»`);
    }
  }
  /** A reference after an optional sheet: a cell, a range «A1:B5», a column «A:C» or a row «2:5». */
  private reference(sheet: string | null): Node {
    const t = this.next();
    if (t.k === 'cols') return { t: 'area', sheet, r1: 0, c1: Math.min(t.c1, t.c2), r2: MAX_ROWS - 1, c2: Math.max(t.c1, t.c2) };
    if (t.k === 'rows') return { t: 'area', sheet, r1: Math.min(t.r1, t.r2), c1: 0, r2: Math.max(t.r1, t.r2), c2: MAX_COLS - 1 };
    if (t.k !== 'ref') throw new Unsupported(`после листа нет ссылки: ${t.text}`);
    if (this.isOp(':')) {
      const save = this.i;
      this.i++;
      const u = this.peek();
      // «Лист!A1:Лист!B5» is rare; «A1:B5» — the usual
      if (u && u.k === 'ref') {
        this.i++;
        return { t: 'area', sheet, r1: Math.min(t.r, u.r), c1: Math.min(t.c, u.c), r2: Math.max(t.r, u.r), c2: Math.max(t.c, u.c) };
      }
      this.i = save;
    }
    return { t: 'ref', sheet, r: t.r, c: t.c };
  }
}

/** A formula (without «=») → its tree; throws Unsupported on what it cannot read. */
export function parseFormula(f: string): Node {
  return new Parser(tokenize(f).filter((t) => t.k !== 'ws')).parse();
}

// ---------- values ----------------------------------------------------------------------------------------------

/** A value as a number (a text of digits counts, true is 1, nothing is 0); an error — as it is. */
function num(v: Scalar): number | ErrorValue {
  if (v === null) return 0;
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (isError(v)) return v;
  const s = v.trim().replace(/[\u00a0\u202f ]/g, '').replace(',', '.');
  if (s === '') return err('#VALUE!');
  const n = Number(s);
  return Number.isFinite(n) ? n : err('#VALUE!');
}

function text(v: Scalar): string | ErrorValue {
  if (v === null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (isError(v)) return v;
  return numberText(v);
}

/** A number as a text of a formula's result («&», LEN): 15 digits at most, as Excel keeps them. */
export function numberText(n: number): string {
  if (Number.isInteger(n) && Math.abs(n) < 1e15) return String(n);
  const s = Number(n.toPrecision(15)).toString();
  return s.includes('e') ? s.toUpperCase() : s;
}

function bool(v: Scalar): boolean | ErrorValue {
  if (v === null) return false;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (isError(v)) return v;
  const u = v.trim().toUpperCase();
  if (u === 'TRUE' || u === 'ИСТИНА') return true;
  if (u === 'FALSE' || u === 'ЛОЖЬ') return false;
  return err('#VALUE!');
}

/** A single value of a node: a range in a single cell's place gives its first cell (Excel would intersect; rare). */
function scalar(v: Value): Scalar {
  if (!isArea(v)) return v;
  return v.rows[0]?.[0] ?? null;
}

/** Excel's order of kinds when two values are compared: numbers < texts < true/false; texts without case. */
function compare(a: Scalar, b: Scalar): number {
  const rank = (v: Scalar) => (typeof v === 'number' || v === null ? 0 : typeof v === 'string' ? 1 : 2);
  let x = a;
  let y = b;
  if (x === null) x = typeof y === 'string' ? '' : typeof y === 'boolean' ? false : 0;
  if (y === null) y = typeof x === 'string' ? '' : typeof x === 'boolean' ? false : 0;
  const rx = rank(x);
  const ry = rank(y);
  if (rx !== ry) return rx - ry;
  if (typeof x === 'string' && typeof y === 'string') {
    const p = x.toLowerCase();
    const q = y.toLowerCase();
    return p < q ? -1 : p > q ? 1 : 0;
  }
  const p = Number(x);
  const q = Number(y);
  return p < q ? -1 : p > q ? 1 : 0;
}

/** Rounds as Excel's ROUND: half away from zero, the noise of binary fractions off. */
function roundTo(x: number, digits: number, mode: 'near' | 'up' | 'down'): number {
  const f = 10 ** Math.trunc(digits);
  const scaled = Number((Math.abs(x) * f).toPrecision(15));
  const r = mode === 'near' ? Math.round(scaled) : mode === 'up' ? Math.ceil(scaled) : Math.floor(scaled);
  return (Math.sign(x) * r) / f;
}

// ---------- evaluation ------------------------------------------------------------------------------------------

/** The values of the arguments flattened (ranges cell by cell); `direct` — the arguments given as such, not from a range. */
function* flat(vals: Value[]): Generator<{ v: Scalar; direct: boolean }> {
  for (const v of vals) {
    if (isArea(v)) {
      for (const row of v.rows) for (const x of row) yield { v: x, direct: false };
    } else yield { v, direct: true };
  }
}

/** The numbers of SUM, AVERAGE, MIN…: from a range only numbers count; a given text of digits and true count too. */
function numbers(vals: Value[]): number[] | ErrorValue {
  const out: number[] = [];
  for (const { v, direct } of flat(vals)) {
    if (isError(v)) return v;
    if (typeof v === 'number') out.push(v);
    else if (direct && v !== null) {
      const n = num(v);
      if (isError(n)) return n;
      out.push(n);
    }
  }
  return out;
}

/** A criterion of SUMIF / COUNTIF: «>5», «<>да», «текст», a number. */
function criterion(c: Scalar): (v: Scalar) => boolean {
  if (typeof c === 'number' || typeof c === 'boolean') return (v) => v !== null && compare(v, c) === 0;
  const s = c === null ? '' : isError(c) ? c.error : c;
  const m = /^(<=|>=|<>|<|>|=)?(.*)$/s.exec(s);
  const op = m?.[1] ?? '';
  const rest = m?.[2] ?? '';
  const n = rest.trim() === '' ? NaN : Number(rest.replace(',', '.'));
  const target: Scalar = Number.isFinite(n) ? n : rest;
  const wild = typeof target === 'string' && /[*?]/.test(target);
  const re = wild ? new RegExp(`^${(target as string).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i') : null;
  const eq = (v: Scalar) => (re ? typeof v === 'string' && re.test(v) : target === '' ? v === null || v === '' : v !== null && compare(v, target) === 0 && typeof v === typeof target);
  switch (op) {
    case '<>':
      return (v) => !eq(v);
    case '<':
      return (v) => v !== null && typeof v === typeof target && compare(v, target) < 0;
    case '>':
      return (v) => v !== null && typeof v === typeof target && compare(v, target) > 0;
    case '<=':
      return (v) => v !== null && typeof v === typeof target && compare(v, target) <= 0;
    case '>=':
      return (v) => v !== null && typeof v === typeof target && compare(v, target) >= 0;
    default:
      return eq;
  }
}

/** The largest range a formula may read (a whole column of a huge sheet would freeze the page). */
const AREA_MAX = 2_000_000;

export class Evaluator {
  constructor(private readonly src: CalcSource) {}

  /** The value of a formula (its tree from `parseFormula`) on sheet `sheet`. */
  run(node: Node, sheet: string | null): Scalar {
    const v = this.ev(node, sheet);
    if (isArea(v)) {
      // a formula that is a range alone («=A1:A3») shows its first cell, as a cell of Excel before dynamic arrays
      return v.rows[0]?.[0] ?? null;
    }
    return v;
  }

  private area(n: Extract<Node, { t: 'area' }>, sheet: string | null): Area | ErrorValue {
    const sh = n.sheet ?? sheet;
    const ext = this.src.extent(sh);
    if (!ext) return err('#REF!');
    // whole columns and rows stop at what the sheet uses
    const r2 = Math.min(n.r2, ext.rows - 1);
    const c2 = Math.min(n.c2, ext.cols - 1);
    if ((r2 - n.r1 + 1) * (c2 - n.c1 + 1) > AREA_MAX) throw new Unsupported('слишком большой диапазон');
    const rows: Scalar[][] = [];
    for (let r = n.r1; r <= r2; r++) {
      const row: Scalar[] = [];
      for (let c = n.c1; c <= c2; c++) row.push(this.src.value(sh, r, c));
      rows.push(row);
    }
    return { rows, h: n.r2 - n.r1 + 1, w: n.c2 - n.c1 + 1 };
  }

  private ev(n: Node, sheet: string | null): Value {
    switch (n.t) {
      case 'v':
        return n.v;
      case 'ref': {
        const sh = n.sheet ?? sheet;
        if (!this.src.extent(sh)) return err('#REF!');
        return this.src.value(sh, n.r, n.c);
      }
      case 'area':
        return this.area(n, sheet);
      case 'un': {
        const v = num(scalar(this.ev(n.a, sheet)));
        if (isError(v)) return v;
        return n.op === '-' ? -v : v;
      }
      case 'pct': {
        const v = num(scalar(this.ev(n.a, sheet)));
        return isError(v) ? v : v / 100;
      }
      case 'bin':
        return this.bin(n.op, scalar(this.ev(n.a, sheet)), scalar(this.ev(n.b, sheet)));
      case 'fn':
        return this.fn(n.name, n.args, sheet);
    }
  }

  private bin(op: string, a: Scalar, b: Scalar): Scalar {
    if (isError(a)) return a;
    if (isError(b)) return b;
    if (op === '&') {
      const x = text(a);
      const y = text(b);
      if (isError(x)) return x;
      if (isError(y)) return y;
      return x + y;
    }
    if (op === '=' || op === '<>' || op === '<' || op === '>' || op === '<=' || op === '>=') {
      const c = compare(a, b);
      return op === '=' ? c === 0 : op === '<>' ? c !== 0 : op === '<' ? c < 0 : op === '>' ? c > 0 : op === '<=' ? c <= 0 : c >= 0;
    }
    const x = num(a);
    const y = num(b);
    if (isError(x)) return x;
    if (isError(y)) return y;
    switch (op) {
      case '+':
        return x + y;
      case '-':
        return x - y;
      case '*':
        return x * y;
      case '/':
        return y === 0 ? err('#DIV/0!') : x / y;
      case '^': {
        const p = x ** y;
        return Number.isFinite(p) ? p : err('#NUM!');
      }
    }
    throw new Unsupported(op);
  }

  private fn(name: string, args: Node[], sheet: string | null): Value {
    const fname = name.replace(/^_xlfn\./, '');
    // lazy ones first: IF and IFERROR read only the branch they take
    if (fname === 'IF') {
      if (args.length < 2 || args.length > 3) return err('#VALUE!');
      const c = bool(scalar(this.ev(args[0], sheet)));
      if (isError(c)) return c;
      if (c) return this.ev(args[1], sheet);
      return args.length === 3 ? this.ev(args[2], sheet) : false;
    }
    if (fname === 'IFERROR') {
      if (args.length !== 2) return err('#VALUE!');
      const v = this.ev(args[0], sheet);
      return isError(scalar(v)) ? this.ev(args[1], sheet) : v;
    }
    const vals = args.map((a) => this.ev(a, sheet));
    const one = (i: number): Scalar => scalar(vals[i] ?? null);
    const n1 = (i: number): number | ErrorValue => num(one(i));
    const t1 = (i: number): string | ErrorValue => text(one(i));
    switch (fname) {
      case 'SUM': {
        const ns = numbers(vals);
        return isError(ns) ? ns : ns.reduce((s, x) => s + x, 0);
      }
      case 'PRODUCT': {
        const ns = numbers(vals);
        return isError(ns) ? ns : ns.reduce((s, x) => s * x, 1);
      }
      case 'AVERAGE': {
        const ns = numbers(vals);
        if (isError(ns)) return ns;
        return ns.length ? ns.reduce((s, x) => s + x, 0) / ns.length : err('#DIV/0!');
      }
      case 'MIN':
      case 'MAX': {
        const ns = numbers(vals);
        if (isError(ns)) return ns;
        return ns.length ? (fname === 'MIN' ? Math.min(...ns) : Math.max(...ns)) : 0;
      }
      case 'COUNT': {
        let k = 0;
        for (const { v, direct } of flat(vals)) if (typeof v === 'number' || (direct && v !== null && !isError(num(v)))) k++;
        return k;
      }
      case 'COUNTA': {
        let k = 0;
        for (const { v } of flat(vals)) if (v !== null && v !== '') k++;
        return k;
      }
      case 'COUNTBLANK': {
        // the cells of the range as named, not as far as the sheet goes: an empty column of 100 rows is 100 blanks
        let k = 0;
        for (const { v } of flat(vals)) if (v === null || v === '') k++;
        for (const v of vals) if (isArea(v)) k += unread(v);
        return k;
      }
      case 'ROWS':
      case 'COLUMNS': {
        const a = vals[0];
        if (args.length !== 1) return err('#VALUE!');
        if (isArea(a)) return fname === 'ROWS' ? a.h : a.w;
        // a reference is one cell whatever it holds (an error in it too); a value's error is passed on
        if (args[0].t !== 'ref' && isError(a)) return a;
        return 1;
      }
      case 'ROUND':
      case 'ROUNDUP':
      case 'ROUNDDOWN': {
        const x = n1(0);
        const d = args.length > 1 ? n1(1) : 0;
        if (isError(x)) return x;
        if (isError(d)) return d;
        return roundTo(x, d, fname === 'ROUND' ? 'near' : fname === 'ROUNDUP' ? 'up' : 'down');
      }
      case 'INT': {
        const x = n1(0);
        return isError(x) ? x : Math.floor(x);
      }
      case 'ABS': {
        const x = n1(0);
        return isError(x) ? x : Math.abs(x);
      }
      case 'SQRT': {
        const x = n1(0);
        return isError(x) ? x : x < 0 ? err('#NUM!') : Math.sqrt(x);
      }
      case 'MOD': {
        const x = n1(0);
        const y = n1(1);
        if (isError(x)) return x;
        if (isError(y)) return y;
        return y === 0 ? err('#DIV/0!') : x - y * Math.floor(x / y);
      }
      case 'POWER': {
        const x = n1(0);
        const y = n1(1);
        if (isError(x)) return x;
        if (isError(y)) return y;
        const p = x ** y;
        return Number.isFinite(p) ? p : err('#NUM!');
      }
      case 'AND':
      case 'OR': {
        let any = false;
        let all = true;
        let seen = false;
        for (const { v } of flat(vals)) {
          if (v === null) continue;
          const b = bool(v);
          if (isError(b)) {
            if (typeof v === 'string') continue;
            return b;
          }
          seen = true;
          any = any || b;
          all = all && b;
        }
        if (!seen) return err('#VALUE!');
        return fname === 'AND' ? all : any;
      }
      case 'NOT': {
        const b = bool(one(0));
        return isError(b) ? b : !b;
      }
      case 'TRUE':
        return true;
      case 'FALSE':
        return false;
      case 'CONCATENATE':
      case 'CONCAT': {
        let s = '';
        for (const { v } of fname === 'CONCAT' ? flat(vals) : flat(vals.map((v) => scalar(v)))) {
          const x = text(v);
          if (isError(x)) return x;
          s += x;
        }
        return s;
      }
      case 'LEN': {
        const s = t1(0);
        return isError(s) ? s : s.length;
      }
      case 'UPPER':
      case 'LOWER':
      case 'TRIM': {
        const s = t1(0);
        if (isError(s)) return s;
        return fname === 'UPPER' ? s.toUpperCase() : fname === 'LOWER' ? s.toLowerCase() : s.trim().replace(/ {2,}/g, ' ');
      }
      case 'LEFT':
      case 'RIGHT': {
        const s = t1(0);
        const k = args.length > 1 ? n1(1) : 1;
        if (isError(s)) return s;
        if (isError(k)) return k;
        if (k < 0) return err('#VALUE!');
        return fname === 'LEFT' ? s.slice(0, Math.floor(k)) : Math.floor(k) === 0 ? '' : s.slice(-Math.floor(k));
      }
      case 'MID': {
        const s = t1(0);
        const from = n1(1);
        const k = n1(2);
        if (isError(s)) return s;
        if (isError(from)) return from;
        if (isError(k)) return k;
        if (from < 1 || k < 0) return err('#VALUE!');
        return s.substr(Math.floor(from) - 1, Math.floor(k));
      }
      case 'VALUE': {
        const v = one(0);
        if (typeof v === 'number') return v;
        return num(v === null ? '' : v);
      }
      case 'SUMIF':
      case 'COUNTIF':
      case 'AVERAGEIF': {
        const range = vals[0];
        if (!isArea(range)) return err('#VALUE!');
        const test = criterion(one(1));
        const sums = fname === 'COUNTIF' ? null : isArea(vals[2] ?? null) ? (vals[2] as Area) : range;
        // k — the cells that meet the criterion (COUNTIF); n — of them, those whose cell to add up holds a number
        // (AVERAGEIF averages only numbers, as Excel: an empty or a text cell of the average range is no zero)
        let k = 0;
        let n = 0;
        let s = 0;
        range.rows.forEach((row, i) =>
          row.forEach((v, j) => {
            if (!test(v)) return;
            k++;
            const x = sums ? sums.rows[i]?.[j] : null;
            if (typeof x === 'number') {
              s += x;
              n++;
            }
          }),
        );
        // the cells of the range past the part the sheet uses are empty: a criterion that takes an empty cell counts them
        if (fname === 'COUNTIF' && test(null)) k += unread(range);
        if (fname === 'COUNTIF') return k;
        if (fname === 'SUMIF') return s;
        return n ? s / n : err('#DIV/0!');
      }
      case 'TODAY': {
        const t = this.src.today?.();
        if (t === undefined) throw new Unsupported('TODAY');
        return t;
      }
    }
    throw new Unsupported(`функция ${fname}`);
  }
}

// ---------- the words of a Russian Excel → the file's own ---------------------------------------------------------

/** Russian names of the common functions (as a Russian Excel shows them) → the names a file keeps. */
const RU_FUNCTIONS: Readonly<Record<string, string>> = {
  СУММ: 'SUM',
  СРЗНАЧ: 'AVERAGE',
  МИН: 'MIN',
  МАКС: 'MAX',
  СЧЁТ: 'COUNT',
  СЧЕТ: 'COUNT',
  СЧЁТЗ: 'COUNTA',
  СЧЕТЗ: 'COUNTA',
  СЧИТАТЬПУСТОТЫ: 'COUNTBLANK',
  ЧСТРОК: 'ROWS',
  ЧИСЛСТОЛБ: 'COLUMNS',
  ПРОИЗВЕД: 'PRODUCT',
  ОКРУГЛ: 'ROUND',
  ОКРУГЛВВЕРХ: 'ROUNDUP',
  ОКРУГЛВНИЗ: 'ROUNDDOWN',
  ЦЕЛОЕ: 'INT',
  ABS: 'ABS',
  КОРЕНЬ: 'SQRT',
  ОСТАТ: 'MOD',
  СТЕПЕНЬ: 'POWER',
  ЕСЛИ: 'IF',
  ЕСЛИОШИБКА: 'IFERROR',
  И: 'AND',
  ИЛИ: 'OR',
  НЕ: 'NOT',
  ИСТИНА: 'TRUE',
  ЛОЖЬ: 'FALSE',
  СЦЕПИТЬ: 'CONCATENATE',
  СЦЕП: 'CONCAT',
  ДЛСТР: 'LEN',
  ПРОПИСН: 'UPPER',
  СТРОЧН: 'LOWER',
  СЖПРОБЕЛЫ: 'TRIM',
  ЛЕВСИМВ: 'LEFT',
  ПРАВСИМВ: 'RIGHT',
  ПСТР: 'MID',
  ЗНАЧЕН: 'VALUE',
  СУММЕСЛИ: 'SUMIF',
  СЧЁТЕСЛИ: 'COUNTIF',
  СЧЕТЕСЛИ: 'COUNTIF',
  СРЗНАЧЕСЛИ: 'AVERAGEIF',
  СЕГОДНЯ: 'TODAY',
  ТДАТА: 'NOW',
  ТЕКСТ: 'TEXT',
  ВПР: 'VLOOKUP',
  ГПР: 'HLOOKUP',
  ИНДЕКС: 'INDEX',
  ПОИСКПОЗ: 'MATCH',
  ПРОСМОТРX: 'XLOOKUP',
  ГОД: 'YEAR',
  МЕСЯЦ: 'MONTH',
  ДЕНЬ: 'DAY',
  ДАТА: 'DATE',
  СУММПРОИЗВ: 'SUMPRODUCT',
  СУММЕСЛИМН: 'SUMIFS',
  СЧЁТЕСЛИМН: 'COUNTIFS',
  СЧЕТЕСЛИМН: 'COUNTIFS',
  ЕПУСТО: 'ISBLANK',
  ЕЧИСЛО: 'ISNUMBER',
  ЕОШИБКА: 'ISERROR',
};

/** Functions newer than Excel 2007: a file names them with `_xlfn.`, or Excel shows #NAME? until they are typed again. */
const XLFN = new Set(['CONCAT', 'TEXTJOIN', 'IFS', 'SWITCH', 'MAXIFS', 'MINIFS', 'XLOOKUP', 'XMATCH', 'IFNA', 'STDEV.S', 'STDEV.P', 'VAR.S', 'VAR.P', 'DAYS', 'ISOWEEKNUM']);

/**
 * A formula as the person typed it (without «=») → as the file keeps it: Russian names of functions → English,
 * names and references in capitals, `_xlfn.` before the newer functions; written the Russian way («;» between the
 * arguments — or a Russian name) — «;» → «,» and a decimal comma «1,5» → «1.5».
 */
export function normalizeFormula(input: string): string {
  const toks = tokenize(input);
  const ru = toks.some((t) => (t.k === 'op' && t.text === ';') || (t.k === 'fn' && /[А-Яа-яЁё]/.test(t.name)));
  const out: string[] = [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.k === 'fn') {
      const up = t.name.toUpperCase();
      const en = RU_FUNCTIONS[up] ?? up;
      out.push(XLFN.has(en) ? `_xlfn.${en}` : en);
    } else if (t.k === 'ref' || t.k === 'cols') out.push(t.text.toUpperCase());
    else if (t.k === 'bool') out.push(t.text.toUpperCase());
    else if (t.k === 'name' && /^(ИСТИНА|ЛОЖЬ)$/i.test(t.text)) out.push(t.text.toUpperCase() === 'ИСТИНА' ? 'TRUE' : 'FALSE');
    else if (ru && t.k === 'op' && t.text === ';') out.push(',');
    else if (ru && t.k === 'op' && t.text === ',' && toks[i - 1]?.k === 'num' && toks[i + 1]?.k === 'num') out.push('.');
    else out.push(t.text);
  }
  return out.join('');
}

/** A formula as the formula bar shows it: without the `_xlfn.` the file keeps before the newer functions. */
export const formulaWords = (f: string): string => f.replace(/_xlfn\./gi, '');

/**
 * What would make Excel refuse a formula the person typed (it repairs the book then and drops the formula): brackets
 * that do not close, a quote left open, an operator at the end. null — none of those (a function the viewer does not
 * count is no problem: Excel counts it).
 */
export function formulaProblem(f: string): string | null {
  const toks = tokenize(f);
  let depth = 0;
  for (const t of toks) {
    if (t.k === 'str' && (t.text.split('"').length - 1) % 2 === 1) return 'не закрыта кавычка';
    if (t.k === 'op' && t.text === '(') depth++;
    if (t.k === 'op' && t.text === ')' && --depth < 0) return 'лишняя «)»';
  }
  if (depth > 0) return 'не хватает «)»';
  const last = toks.filter((t) => t.k !== 'ws').at(-1);
  if (!last) return 'формула пустая';
  if (last.k === 'op' && last.text !== ')' && last.text !== '%') return `формула обрывается на «${last.text}»`;
  return null;
}
