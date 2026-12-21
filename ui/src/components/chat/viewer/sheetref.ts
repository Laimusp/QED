/**
 * Addresses of a sheet and the words of a formula (T-309, the sheet of the file viewer): «B3» ↔ (row 2, column 1), a
 * formula cut into its tokens with the text of each kept whole (joined back they give the formula letter for letter),
 * a formula moved by rows and columns as Excel moves a copied one (`$` stays put). No DOM, no SheetJS: the evaluator
 * (sheetcalc.ts), the patcher of a workbook (xlsxpatch.ts) and the stage share it.
 */

/** The sheet of Excel: 1 048 576 rows, 16 384 columns (A … XFD). */
export const MAX_ROWS = 1_048_576;
export const MAX_COLS = 16_384;

export interface Cell {
  r: number;
  c: number;
}

export interface Range {
  s: Cell;
  e: Cell;
}

/** A cell as one number (a key of a Map): rows × 16 384 + column. */
export const cellKey = (r: number, c: number): number => r * MAX_COLS + c;
export const keyCell = (k: number): Cell => ({ r: Math.floor(k / MAX_COLS), c: k % MAX_COLS });

/** 0 → «A», 25 → «Z», 26 → «AA». */
export function colName(c: number): string {
  let s = '';
  let n = c + 1;
  while (n > 0) {
    const m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

/** «A» → 0, «xfd» → 16 383; −1 — not a column of a sheet. */
export function colIndex(name: string): number {
  if (!/^[A-Za-z]{1,3}$/.test(name)) return -1;
  let n = 0;
  for (const ch of name.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1 < MAX_COLS ? n - 1 : -1;
}

/** (2, 1) → «B3». */
export const cellName = (r: number, c: number): string => `${colName(c)}${r + 1}`;

const CELL_RE = /^\$?([A-Za-z]{1,3})\$?(\d{1,7})$/;

/** «B3», «$B$3» → (2, 1); null — not an address of a sheet. */
export function parseCell(a1: string): Cell | null {
  const m = CELL_RE.exec(a1);
  if (!m) return null;
  const c = colIndex(m[1]);
  const r = Number(m[2]) - 1;
  if (c < 0 || r < 0 || r >= MAX_ROWS) return null;
  return { r, c };
}

/** «A1:C5» (or one cell «B2») → its corners, top-left first; null — not a range. */
export function parseRange(ref: string): Range | null {
  const [a, b] = ref.split(':');
  const s = parseCell(a);
  const e = b === undefined ? s : parseCell(b);
  if (!s || !e) return null;
  return { s: { r: Math.min(s.r, e.r), c: Math.min(s.c, e.c) }, e: { r: Math.max(s.r, e.r), c: Math.max(s.c, e.c) } };
}

export const rangeName = (g: Range): string => (g.s.r === g.e.r && g.s.c === g.e.c ? cellName(g.s.r, g.s.c) : `${cellName(g.s.r, g.s.c)}:${cellName(g.e.r, g.e.c)}`);

export const inRange = (g: Range, r: number, c: number): boolean => r >= g.s.r && r <= g.e.r && c >= g.s.c && c <= g.e.c;

// ---------- the words of a formula -----------------------------------------------------------------------------

/**
 * A token of a formula (the text after «=»). `text` — exactly as written; the rest — what it means:
 * `ref` — a cell (`$` marks a fixed column or row); `cols` / `rows` — a whole column or row range («A:C», «2:5»);
 * `sheet` — «Отделы!» or «'Мой лист'!» before a reference; `fn` — a function's name (a «(» follows); `name` — a
 * defined name; `str`, `num`, `bool`, `err` — values; `op` — an operator or «( ) , ;»; `ws` — spaces; `other` — what
 * the evaluator does not read (`[…]` of a table, `{…}` of an array constant).
 */
export type Token =
  | { k: 'ref'; text: string; r: number; c: number; absR: boolean; absC: boolean }
  | { k: 'cols'; text: string; c1: number; c2: number; abs1: boolean; abs2: boolean }
  | { k: 'rows'; text: string; r1: number; r2: number; abs1: boolean; abs2: boolean }
  | { k: 'sheet'; text: string; name: string }
  | { k: 'fn'; text: string; name: string }
  | { k: 'name'; text: string }
  | { k: 'str'; text: string; value: string }
  | { k: 'num'; text: string; value: number }
  | { k: 'bool'; text: string; value: boolean }
  | { k: 'err'; text: string }
  | { k: 'op'; text: string }
  | { k: 'ws'; text: string }
  | { k: 'other'; text: string };

const ERRORS_RE = /^#(?:NULL!|DIV\/0!|VALUE!|REF!|NAME\?|NUM!|N\/A|GETTING_DATA|SPILL!|CALC!|FIELD!|BLOCKED!|CONNECT!|BUSY!|UNKNOWN!)/i;
const OPS = ['<=', '>=', '<>', '+', '-', '*', '/', '^', '&', '=', '<', '>', '%', ':', ',', ';', '(', ')', '@'];

/** A letter of a name: Latin, a digit, `_ . $ \`, or any letter past ASCII (Russian names of functions and sheets). */
const nameChar = (ch: string): boolean => /[A-Za-z0-9_.$\\]/.test(ch) || ch.charCodeAt(0) > 127;
const nameStart = (ch: string): boolean => /[A-Za-z_$\\]/.test(ch) || ch.charCodeAt(0) > 127;

/** The end of a bracketed part starting at `i` (`[`/`{`), nested brackets counted; the formula's end if it never closes. */
function closeOf(f: string, i: number, open: string, close: string): number {
  let depth = 0;
  for (let j = i; j < f.length; j++) {
    if (f[j] === open) depth++;
    else if (f[j] === close && --depth === 0) return j + 1;
  }
  return f.length;
}

/** A formula (without «=») → its tokens; joined, their `text` gives the formula back unchanged. */
export function tokenize(f: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < f.length) {
    const ch = f[i];
    const rest = f.slice(i);
    if (ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t') {
      let j = i;
      while (j < f.length && /[ \n\r\t]/.test(f[j])) j++;
      out.push({ k: 'ws', text: f.slice(i, j) });
      i = j;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      let value = '';
      while (j < f.length) {
        if (f[j] === '"') {
          if (f[j + 1] === '"') {
            value += '"';
            j += 2;
            continue;
          }
          j++;
          break;
        }
        value += f[j++];
      }
      out.push({ k: 'str', text: f.slice(i, j), value });
      i = j;
      continue;
    }
    if (ch === "'") {
      // a quoted sheet name: 'Мой лист'!A1 ('' — a quote inside)
      let j = i + 1;
      let name = '';
      while (j < f.length) {
        if (f[j] === "'") {
          if (f[j + 1] === "'") {
            name += "'";
            j += 2;
            continue;
          }
          j++;
          break;
        }
        name += f[j++];
      }
      if (f[j] === '!') {
        out.push({ k: 'sheet', text: f.slice(i, j + 1), name });
        i = j + 1;
      } else {
        out.push({ k: 'other', text: f.slice(i, j) });
        i = j;
      }
      continue;
    }
    if (ch === '#') {
      const m = ERRORS_RE.exec(rest);
      if (m) {
        out.push({ k: 'err', text: m[0] });
        i += m[0].length;
        continue;
      }
    }
    if (ch === '[' || ch === '{') {
      const j = closeOf(f, i, ch, ch === '[' ? ']' : '}');
      out.push({ k: 'other', text: f.slice(i, j) });
      i = j;
      continue;
    }
    // a whole row range «2:5», «$2:$5» (before a number: «2» alone is a number)
    const rows = /^(\$?)(\d{1,7}):(\$?)(\d{1,7})(?![\d.A-Za-z_(])/.exec(rest);
    if (rows && !prevIsValue(out)) {
      const r1 = Number(rows[2]) - 1;
      const r2 = Number(rows[4]) - 1;
      if (r1 >= 0 && r2 >= 0 && r1 < MAX_ROWS && r2 < MAX_ROWS) {
        out.push({ k: 'rows', text: rows[0], r1, r2, abs1: rows[1] === '$', abs2: rows[3] === '$' });
        i += rows[0].length;
        continue;
      }
    }
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(f[i + 1] ?? ''))) {
      const m = /^(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/.exec(rest);
      if (m) {
        out.push({ k: 'num', text: m[0], value: Number(m[0]) });
        i += m[0].length;
        continue;
      }
    }
    if (nameStart(ch)) {
      let j = i;
      while (j < f.length && nameChar(f[j])) j++;
      const word = f.slice(i, j);
      if (f[j] === '!') {
        out.push({ k: 'sheet', text: f.slice(i, j + 1), name: word });
        i = j + 1;
        continue;
      }
      if (f[j] === '(') {
        out.push({ k: 'fn', text: word, name: word });
        i = j;
        continue;
      }
      // a whole column range «A:C», «$A:$A»
      const cols = /^(\$?)([A-Za-z]{1,3}):(\$?)([A-Za-z]{1,3})(?![A-Za-z0-9_.(])/.exec(rest);
      if (cols && /^\$?[A-Za-z]{1,3}$/.test(word)) {
        const c1 = colIndex(cols[2]);
        const c2 = colIndex(cols[4]);
        if (c1 >= 0 && c2 >= 0) {
          out.push({ k: 'cols', text: cols[0], c1, c2, abs1: cols[1] === '$', abs2: cols[3] === '$' });
          i += cols[0].length;
          continue;
        }
      }
      const cm = /^(\$?)([A-Za-z]{1,3})(\$?)(\d{1,7})$/.exec(word);
      const cell = cm ? parseCell(word) : null;
      if (cm && cell) {
        out.push({ k: 'ref', text: word, r: cell.r, c: cell.c, absC: cm[1] === '$', absR: cm[3] === '$' });
      } else if (/^(TRUE|FALSE)$/i.test(word)) {
        out.push({ k: 'bool', text: word, value: word.toUpperCase() === 'TRUE' });
      } else out.push({ k: 'name', text: word });
      i = j;
      continue;
    }
    const op = OPS.find((o) => rest.startsWith(o));
    if (op) {
      out.push({ k: 'op', text: op });
      i += op.length;
      continue;
    }
    out.push({ k: 'other', text: ch });
    i++;
  }
  return out;
}

/** The token before is a value (a number, a reference, «)»): «1:2» after it is no row range. */
function prevIsValue(out: Token[]): boolean {
  for (let j = out.length - 1; j >= 0; j--) {
    const t = out[j];
    if (t.k === 'ws') continue;
    return t.k === 'num' || t.k === 'ref' || t.k === 'str' || (t.k === 'op' && t.text === ')');
  }
  return false;
}

/**
 * A formula moved by `dr` rows and `dc` columns, as Excel moves one copied to another cell: relative parts of the
 * references shift, `$`-fixed ones stay; a reference pushed off the sheet becomes «#REF!». Strings, names of sheets and
 * functions stay as they are.
 */
export function shiftFormula(f: string, dr: number, dc: number): string {
  if (dr === 0 && dc === 0) return f;
  return tokenize(f)
    .map((t) => {
      if (t.k === 'ref') {
        const r = t.absR ? t.r : t.r + dr;
        const c = t.absC ? t.c : t.c + dc;
        if (r < 0 || r >= MAX_ROWS || c < 0 || c >= MAX_COLS) return '#REF!';
        return `${t.absC ? '$' : ''}${colName(c)}${t.absR ? '$' : ''}${r + 1}`;
      }
      if (t.k === 'cols') {
        const c1 = t.abs1 ? t.c1 : t.c1 + dc;
        const c2 = t.abs2 ? t.c2 : t.c2 + dc;
        if (c1 < 0 || c2 < 0 || c1 >= MAX_COLS || c2 >= MAX_COLS) return '#REF!';
        return `${t.abs1 ? '$' : ''}${colName(c1)}:${t.abs2 ? '$' : ''}${colName(c2)}`;
      }
      if (t.k === 'rows') {
        const r1 = t.abs1 ? t.r1 : t.r1 + dr;
        const r2 = t.abs2 ? t.r2 : t.r2 + dr;
        if (r1 < 0 || r2 < 0 || r1 >= MAX_ROWS || r2 >= MAX_ROWS) return '#REF!';
        return `${t.abs1 ? '$' : ''}${r1 + 1}:${t.abs2 ? '$' : ''}${r2 + 1}`;
      }
      return t.text;
    })
    .join('');
}
