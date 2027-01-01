import { csvField } from './sheetcsv';
import { shiftFormula, tokenize, type Cell, type Range } from './sheetref';

export const bounds = (a: Cell, b: Cell): Range => ({
  s: { r: Math.min(a.r, b.r), c: Math.min(a.c, b.c) },
  e: { r: Math.max(a.r, b.r), c: Math.max(a.c, b.c) },
});
export const areaOf = ({ s, e }: Range) => (e.r - s.r + 1) * (e.c - s.c + 1);
export function* cellsOf({ s, e }: Range) {
  for (let r = s.r; r <= e.r; r++) for (let c = s.c; c <= e.c; c++) yield { r, c };
}

export interface ColumnView {
  column: number;
  order?: 1 | -1;
  contains: string;
  excluded: Set<string>;
}
const collator = new Intl.Collator('ru', { numeric: true, sensitivity: 'base' });

/** Mapping is only between screen and workbook. The evaluator and edit history always see physical rows. */
export function mapRows(count: number, fixed: number, rule: ColumnView, read: (r: number) => string) {
  const head: number[] = [];
  const body: { r: number; value: string }[] = [];
  const needle = rule.contains.trim().toLowerCase();
  for (let r = 0; r < count; r++) {
    if (r < fixed) {
      head.push(r);
      continue;
    }
    const value = read(r);
    if ((!needle || value.toLowerCase().includes(needle)) && !rule.excluded.has(value)) body.push({ r, value });
  }
  if (rule.order) body.sort((a, b) => (!a.value || !b.value ? Number(!a.value) - Number(!b.value) : rule.order! * collator.compare(a.value, b.value)));
  return head.concat(body.map((x) => x.r));
}

export function selectionStats(values: Iterable<{ text: string; number?: number }> | ((add: (cell: { text: string; number?: number }) => void) => void)) {
  let count = 0,
    numbers = 0,
    sum = 0,
    min = Infinity,
    max = -Infinity;
  const add = (cell: { text: string; number?: number }) => {
    if (cell.text !== '') count++;
    const n = cell.number;
    if (n === undefined || !Number.isFinite(n)) return;
    numbers++;
    sum += n;
    min = Math.min(min, n);
    max = Math.max(max, n);
  };
  if (typeof values === 'function') values(add);
  else for (const cell of values) add(cell);
  return { count, sum, mean: numbers ? sum / numbers : null, min: numbers ? min : null, max: numbers ? max : null };
}

export interface ClipCell extends Cell {
  text: string;
  raw: string;
  formula: boolean;
}

export function clipTable(range: Range, read: (r: number, c: number) => ClipCell) {
  const data: ClipCell[][] = [];
  for (const { r, c } of cellsOf(range)) {
    if (c === range.s.c) data.push([]);
    data[data.length - 1].push(read(r, c));
  }
  const tsv = data.map((row) => row.map((x) => csvField(x.text, '\t')).join('\t')).join('\r\n');
  const escape = (s: string) =>
    s
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/\r\n?|\n/g, '<br>');
  const html = '<table>' + data.map((row) => '<tr>' + row.map((x) => '<td>' + escape(x.text) + '</td>').join('') + '</tr>').join('') + '</table>';
  return { tsv, html, data };
}

export function movedCell(x: ClipCell, r: number, c: number, values = false) {
  if (values) return x.text;
  return x.formula ? shiftFormula(x.raw, r - x.r, c - x.c) : x.raw;
}

export function formulaRanges(text: string) {
  const ranges: Range[] = [];
  if (!text.startsWith('=')) return ranges;
  const tokens = tokenize(text);
  for (let i = 0; i < tokens.length; i++) {
    const a = tokens[i],
      b = tokens[i + 2];
    if (a.k !== 'ref') continue;
    if (tokens[i + 1]?.text === ':' && b?.k === 'ref') {
      ranges.push(bounds(a, b));
      i += 2;
    } else ranges.push(bounds(a, a));
  }
  return ranges;
}
