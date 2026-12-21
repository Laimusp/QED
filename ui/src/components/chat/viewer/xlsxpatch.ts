/**
 * Saving a workbook the sheet viewer edited (T-309) — by surgery, not by writing the book anew: the archive is opened
 * (JSZip), the sheet's part is found by its name (`xl/workbook.xml` → its relations), and only the edited `<c>` of
 * `<sheetData>` are changed or added — a number in `<v>`, a text in its own `<is>`, a formula in `<f>` without a value,
 * the cell's style `s` kept; rows and cells stay in the order of the standard, `<dimension>` grows to the new cells. The
 * book is asked to count its formulas on opening (`fullCalcOnLoad`); `calcChain.xml` goes when formulas changed (Excel
 * builds it anew). Every other part — styles, charts, pivot tables, macros, pictures — stays byte for byte: so an xlsx
 * of Excel loses nothing but what the person changed. The XML is read by plain string scanning (no DOM): the tests run
 * in node, and a sheet of megabytes is passed once.
 * Also here — the reading of a book's parts the viewer needs and SheetJS does not give: the bold, italics and alignment
 * of a cell, the frozen panes, a protected sheet.
 */
import JSZip from 'jszip';
import type { CellInput } from './sheetfmt';
import { cellKey, cellName, colIndex, inRange, parseCell, parseRange, rangeName, shiftFormula, type Range } from './sheetref';

/** A refusal to save, in words for the person («ячейка B3 — часть формулы массива…»). */
export class XlsxPatchError extends Error {}

export interface XlsxCellEdit {
  /** the sheet's name as the book names it */
  sheet: string;
  r: number;
  c: number;
  value: CellInput;
}

// ---------- XML by hand ----------------------------------------------------------------------------------------------

interface Attr {
  name: string;
  /** as written (escaped) */
  value: string;
  q: string;
}

/** The index right after the `>` of the tag that starts at `i` (quotes of attributes respected). */
function tagEnd(xml: string, i: number): number {
  let q = '';
  for (let j = i + 1; j < xml.length; j++) {
    const ch = xml[j];
    if (q) {
      if (ch === q) q = '';
    } else if (ch === '"' || ch === "'") q = ch;
    else if (ch === '>') return j + 1;
  }
  throw new XlsxPatchError('книга повреждена: тег не закрыт');
}

function parseAttrs(tag: string): Attr[] {
  const out: Attr[] = [];
  const re = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  // skip the tag's own name
  const body = tag.replace(/^<\s*[\w:.-]+/, '');
  for (let m = re.exec(body); m; m = re.exec(body)) out.push({ name: m[1], value: m[2] ?? m[3] ?? '', q: m[2] !== undefined ? '"' : "'" });
  return out;
}

const attr = (attrs: Attr[], name: string): string | undefined => attrs.find((a) => a.name === name)?.value;

function withAttr(attrs: Attr[], name: string, value: string): Attr[] {
  const i = attrs.findIndex((a) => a.name === name);
  if (i < 0) return [...attrs, { name, value, q: '"' }];
  const out = attrs.slice();
  out[i] = { name, value, q: out[i].q === "'" && value.includes("'") ? '"' : out[i].q };
  return out;
}

function buildTag(name: string, attrs: Attr[], self: boolean): string {
  return `<${name}${attrs.map((a) => ` ${a.name}=${a.q}${a.value}${a.q}`).join('')}${self ? '/>' : '>'}`;
}

/** &lt; &amp; &#1047; … → the letters. */
export function unescapeXml(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);/g, (_m, e: string) => {
    if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1)));
    return { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }[e] ?? _m;
  });
}

/** Control characters an XML cannot carry → Excel's own escape `_xHHHH_` (a literal «_x0041_» kept so too). */
const CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;
const hex4 = (ch: string): string => ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0');

/** A text of a cell for `<t>`: & < > escaped, control characters as `_xHHHH_`. */
export function xmlText(s: string): string {
  return s
    .replace(/_(x[0-9A-Fa-f]{4}_)/g, '_x005F_$1')
    .replace(/[&<>]/g, (ch) => (ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : '&gt;'))
    .replace(CONTROL_RE, (ch) => `_x${hex4(ch)}_`);
}

/** A formula for `<f>`: & < > escaped, control characters dropped (a formula has none). */
const xmlFormula = (s: string): string => s.replace(CONTROL_RE, '').replace(/[&<>]/g, (ch) => (ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : '&gt;'));

/** Finds `<{p}name` followed by a space, `>` or `/` from `from` (not a longer name such as `<cols` for `<c`). */
function findTag(xml: string, open: string, from: number, to: number): number {
  let i = xml.indexOf(open, from);
  while (i >= 0 && i < to) {
    const ch = xml[i + open.length];
    if (ch === ' ' || ch === '>' || ch === '/' || ch === '\t' || ch === '\n' || ch === '\r') return i;
    i = xml.indexOf(open, i + 1);
  }
  return -1;
}

// ---------- the parts of a package -----------------------------------------------------------------------------------

interface Rel {
  id: string;
  type: string;
  target: string;
  /** the part it points to, from the root of the package, without a leading «/» */
  path: string;
  external: boolean;
  /** the element as written */
  xml: string;
}

const dirOf = (p: string): string => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');

/** A relation's target from the folder `base` → the part's path from the root («../a/b.xml», «/xl/c.xml»). */
function resolvePart(base: string, target: string): string {
  const t = target.replace(/\\/g, '/');
  const parts = (t.startsWith('/') ? t.slice(1) : base ? `${base}/${t}` : t).split('/');
  const out: string[] = [];
  for (const s of parts) {
    if (s === '' || s === '.') continue;
    if (s === '..') out.pop();
    else out.push(s);
  }
  return out.join('/');
}

/** The relations file of a part: `xl/workbook.xml` → `xl/_rels/workbook.xml.rels`. */
const relsOf = (part: string): string => `${dirOf(part) ? `${dirOf(part)}/` : ''}_rels/${part.slice(part.lastIndexOf('/') + 1)}.rels`;

function parseRels(xml: string, part: string): Rel[] {
  const out: Rel[] = [];
  const re = /<(?:[\w.-]+:)?Relationship\b[^>]*?(?:\/>|>\s*<\/(?:[\w.-]+:)?Relationship>)/g;
  for (let m = re.exec(xml); m; m = re.exec(xml)) {
    const a = parseAttrs(m[0]);
    const target = unescapeXml(attr(a, 'Target') ?? '');
    const external = attr(a, 'TargetMode') === 'External';
    out.push({ id: attr(a, 'Id') ?? '', type: attr(a, 'Type') ?? '', target, path: external ? target : resolvePart(dirOf(part), target), external, xml: m[0] });
  }
  return out;
}

async function readPart(zip: JSZip, path: string): Promise<string | null> {
  const f = zip.file(path);
  if (!f) return null;
  const s = await f.async('string');
  // read as UTF-8, a part in UTF-16 has a zero byte between its letters
  if (s.slice(0, 64).includes('\u0000')) throw new XlsxPatchError('часть книги записана в UTF-16 — правь эту книгу в Excel');
  return s;
}

export interface XlsxSheetPart {
  name: string;
  /** the worksheet's part (`xl/worksheets/sheet1.xml`); null — a chart sheet or a missing part */
  path: string | null;
}

export interface XlsxPackage {
  zip: JSZip;
  workbook: string;
  sheets: XlsxSheetPart[];
}

/** Opens a workbook's archive: its main part and its sheets by name. */
export async function openXlsx(bytes: Uint8Array | ArrayBuffer): Promise<XlsxPackage> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(bytes);
  } catch {
    throw new XlsxPatchError('это не книга xlsx (архив не читается) — возможно, она защищена паролем');
  }
  const rootRels = await readPart(zip, '_rels/.rels');
  const main = rootRels ? parseRels(rootRels, '').find((r) => /\/officeDocument$/.test(r.type)) : undefined;
  const workbook = main?.path ?? 'xl/workbook.xml';
  const wb = await readPart(zip, workbook);
  if (!wb) throw new XlsxPatchError('в архиве нет книги (xl/workbook.xml)');
  const rels = parseRels((await readPart(zip, relsOf(workbook))) ?? '', workbook);
  const sheets: XlsxSheetPart[] = [];
  const re = /<(?:[\w.-]+:)?sheet\b[^>]*>/g;
  for (let m = re.exec(wb); m; m = re.exec(wb)) {
    const a = parseAttrs(m[0]);
    const name = unescapeXml(attr(a, 'name') ?? '');
    const rid = a.find((x) => /:id$/.test(x.name))?.value;
    const rel = rels.find((r) => r.id === rid);
    sheets.push({ name, path: rel && /\/worksheet$/.test(rel.type) && zip.file(rel.path) ? rel.path : null });
  }
  return { zip, workbook, sheets };
}

// ---------- a sheet's cells ------------------------------------------------------------------------------------------

interface Span {
  /** the `<` of the element */
  start: number;
  /** after its end */
  end: number;
  /** after its start tag */
  tagEnd: number;
  /** before its closing tag (= tagEnd when self-closing) */
  innerEnd: number;
  self: boolean;
  tag: string;
  /** 0-based index (row or column); `has` — written in its `r` */
  at: number;
  has: boolean;
}

function scanSpans(xml: string, p: string, local: string, from: number, to: number, indexOf: (r: string) => number): Span[] {
  const out: Span[] = [];
  const open = `<${p}${local}`;
  const close = `</${p}${local}>`;
  let prev = -1;
  for (let i = findTag(xml, open, from, to); i >= 0; i = findTag(xml, open, i + 1, to)) {
    const te = tagEnd(xml, i);
    const tag = xml.slice(i, te);
    const self = tag.endsWith('/>');
    const innerEnd = self ? te : xml.indexOf(close, te);
    if (innerEnd < 0 || innerEnd > to) throw new XlsxPatchError(`книга повреждена: не закрыт <${local}>`);
    const end = self ? te : innerEnd + close.length;
    const r = attr(parseAttrs(tag), 'r');
    const idx = r !== undefined ? indexOf(r) : prev + 1;
    if (r !== undefined && idx < 0) throw new XlsxPatchError(`книга повреждена: адрес «${r}»`);
    out.push({ start: i, end, tagEnd: te, innerEnd, self, tag, at: idx, has: r !== undefined });
    prev = idx;
    i = end - 1;
  }
  return out;
}

const rowIndex = (r: string): number => (/^\d+$/.test(r) ? Number(r) - 1 : -1);
const colOfRef = (r: string): number => parseCell(r)?.c ?? -1;

/** The `<f …>…</f>` of a cell's inner XML: its attributes and its (escaped) text; null — no formula. */
function formulaOf(inner: string): { attrs: Attr[]; text: string; xml: string } | null {
  const m = /<([\w.-]+:)?f\b[^>]*?(?:\/>|>([\s\S]*?)<\/(?:[\w.-]+:)?f>)/.exec(inner);
  if (!m) return null;
  const head = /^<[^>]*>/.exec(m[0])?.[0] ?? m[0];
  return { attrs: parseAttrs(head), text: m[2] ?? '', xml: m[0] };
}

/** What a cell gets: the person's value, or a shared formula handed over to it (`promote` — its new `<f>`). */
type Op = { value: CellInput } | { promote: string };

export interface SheetPatch {
  xml: string;
  /** formulas were written, removed or moved: `calcChain.xml` no longer holds */
  formulas: boolean;
}

/** The longest text of a cell and formula Excel takes. */
const TEXT_MAX = 32_767;
const FORMULA_MAX = 8_192;

/**
 * A sheet's XML with `edits` written into its cells (see the head of the file). Refuses (XlsxPatchError) a cell inside
 * an array formula or a data table of more than one cell — Excel keeps those whole.
 */
export function patchSheetXml(xml: string, edits: readonly { r: number; c: number; value: CellInput }[]): SheetPatch {
  const sd = /<([\w.-]+:)?sheetData\b[^>]*?(\/?)>/.exec(xml);
  if (!sd) throw new XlsxPatchError('в листе нет ячеек (sheetData) — это лист диаграммы?');
  const p = sd[1] ?? '';
  const from = sd.index + sd[0].length;
  const to = sd[2] ? from : xml.indexOf(`</${p}sheetData>`, from);
  if (to < 0) throw new XlsxPatchError('книга повреждена: не закрыт <sheetData>');
  const rows = scanSpans(xml, p, 'row', from, to, rowIndex);
  const rowAt = new Map(rows.map((r) => [r.at, r]));
  const cellsCache = new Map<number, Span[]>();
  const cellsOf = (row: Span): Span[] => {
    let c = cellsCache.get(row.at);
    if (!c) cellsCache.set(row.at, (c = row.self ? [] : scanSpans(xml, p, 'c', row.tagEnd, row.innerEnd, colOfRef)));
    return c;
  };
  const content = xml.slice(from, to);

  // a cell of an array formula or of a data table: Excel keeps them whole
  const blocks: Range[] = [];
  const blockRe = /<(?:[\w.-]+:)?f\b[^>]*\bt\s*=\s*["'](array|dataTable)["'][^>]*>/g;
  for (let m = blockRe.exec(content); m; m = blockRe.exec(content)) {
    const ref = attr(parseAttrs(m[0]), 'ref');
    const g = ref ? parseRange(ref) : null;
    if (g && (g.s.r !== g.e.r || g.s.c !== g.e.c)) blocks.push(g);
  }
  for (const e of edits) {
    if (blocks.some((g) => inRange(g, e.r, e.c))) throw new XlsxPatchError(`ячейка ${cellName(e.r, e.c)} — часть формулы массива: такие правят в Excel`);
    if (e.value.k === 'str' && e.value.v.length > TEXT_MAX) throw new XlsxPatchError(`в ячейке ${cellName(e.r, e.c)} больше 32 767 знаков — столько Excel не держит`);
    if (e.value.k === 'formula' && e.value.f.length > FORMULA_MAX) throw new XlsxPatchError(`формула в ${cellName(e.r, e.c)} длиннее 8 192 знаков — столько Excel не держит`);
    if (e.value.k === 'num' && !Number.isFinite(e.value.v)) throw new XlsxPatchError(`в ${cellName(e.r, e.c)} не число`);
  }

  const ops = new Map<number, Map<number, Op>>();
  const put = (r: number, c: number, op: Op) => {
    let m = ops.get(r);
    if (!m) ops.set(r, (m = new Map()));
    m.set(c, op);
  };
  for (const e of edits) put(e.r, e.c, { value: e.value });
  const edited = new Set(edits.map((e) => cellKey(e.r, e.c)));

  // formulas touched: an edit writes one, or replaces a cell that had one
  let formulas = edits.some((e) => e.value.k === 'formula');
  /** shared formulas whose master cell is edited: its group, the master's place and text (escaped) */
  const masters = new Map<string, { r: number; c: number; text: string }>();
  for (const e of edits) {
    const row = rowAt.get(e.r);
    const cell = row ? cellsOf(row).find((x) => x.at === e.c) : undefined;
    if (!cell || cell.self) continue;
    const f = formulaOf(xml.slice(cell.tagEnd, cell.innerEnd));
    if (!f) continue;
    formulas = true;
    const si = attr(f.attrs, 'si');
    if (attr(f.attrs, 't') === 'shared' && si !== undefined && attr(f.attrs, 'ref') !== undefined && f.text !== '') masters.set(si, { r: e.r, c: e.c, text: f.text });
  }

  // a shared formula's master edited: the first of its other cells becomes the master, the formula moved to it
  if (masters.size) {
    const children = new Map<string, { r: number; c: number }[]>();
    for (const row of rows) {
      for (const cell of cellsOf(row)) {
        if (cell.self || edited.has(cellKey(row.at, cell.at))) continue;
        const inner = xml.slice(cell.tagEnd, cell.innerEnd);
        if (!inner.includes('si')) continue;
        const f = formulaOf(inner);
        const si = f && attr(f.attrs, 't') === 'shared' ? attr(f.attrs, 'si') : undefined;
        if (si === undefined || !masters.has(si) || f!.text !== '') continue;
        let list = children.get(si);
        if (!list) children.set(si, (list = []));
        list.push({ r: row.at, c: cell.at });
      }
    }
    for (const [si, m] of masters) {
      const list = children.get(si);
      if (!list?.length) continue;
      const next = list[0];
      const box: Range = { s: { ...next }, e: { ...next } };
      for (const x of list) {
        box.s.r = Math.min(box.s.r, x.r);
        box.s.c = Math.min(box.s.c, x.c);
        box.e.r = Math.max(box.e.r, x.r);
        box.e.c = Math.max(box.e.c, x.c);
      }
      const moved = shiftFormula(unescapeXml(m.text), next.r - m.r, next.c - m.c);
      put(next.r, next.c, { promote: `<${p}f t="shared" ref="${rangeName(box)}" si="${si}">${xmlFormula(moved)}</${p}f>` });
    }
  }

  const colStyles = columnStyles(xml.slice(0, sd.index), p);
  const newRows = [...ops.keys()].filter((r) => !rowAt.has(r)).sort((a, b) => a - b);
  const rowRefs = newRows.length > 0 && rows.some((r) => !r.has);

  let out = sd[2] ? `${xml.slice(0, sd.index)}<${p}sheetData>` : xml.slice(0, from);
  let pos = from;
  let ni = 0;
  const emitNew = (r: number) => {
    const cells = [...ops.get(r)!.entries()].sort((a, b) => a[0] - b[0]);
    let s = '';
    for (const [c, op] of cells) if ('value' in op) s += newCell(p, r, c, op.value, colStyles.get(c)) ?? '';
    // only cleared cells of a row that is not there: no row
    return s ? `<${p}row r="${r + 1}">${s}</${p}row>` : '';
  };
  for (const row of rows) {
    while (ni < newRows.length && newRows[ni] < row.at) out += emitNew(newRows[ni++]);
    out += xml.slice(pos, row.start);
    const rowOps = ops.get(row.at);
    if (rowOps) out += patchRow(xml, p, row, cellsOf(row), rowOps, colStyles);
    else if (rowRefs && !row.has) out += `<${p}row r="${row.at + 1}"${xml.slice(row.start + p.length + 4, row.end)}`;
    else out += xml.slice(row.start, row.end);
    pos = row.end;
  }
  while (ni < newRows.length) out += emitNew(newRows[ni++]);
  out += sd[2] ? `</${p}sheetData>` : '';
  out += xml.slice(pos);
  return { xml: growDimension(out, p, edits), formulas: formulas || masters.size > 0 };
}

/** The style of a whole column (`<col min max style>`), by column. */
function columnStyles(head: string, p: string): Map<number, string> {
  const out = new Map<number, string>();
  const re = new RegExp(`<${p}col\\b[^>]*>`, 'g');
  for (let m = re.exec(head); m; m = re.exec(head)) {
    const a = parseAttrs(m[0]);
    const style = attr(a, 'style');
    if (!style || style === '0') continue;
    const lo = Number(attr(a, 'min'));
    const hi = Math.min(Number(attr(a, 'max')), lo + 16_384);
    for (let c = lo; c <= hi; c++) out.set(c - 1, style);
  }
  return out;
}

/** The inner XML of a cell holding `v`, and its type (`t`); null — no value. */
function valueXml(p: string, v: CellInput): { t?: string; inner: string } | null {
  switch (v.k) {
    case 'empty':
      return null;
    case 'num':
      return { inner: `<${p}v>${Object.is(v.v, -0) ? '0' : String(v.v)}</${p}v>` };
    case 'bool':
      return { t: 'b', inner: `<${p}v>${v.v ? 1 : 0}</${p}v>` };
    case 'str':
      return { t: 'inlineStr', inner: `<${p}is><${p}t xml:space="preserve">${xmlText(v.v)}</${p}t></${p}is>` };
    case 'formula':
      return { inner: `<${p}f>${xmlFormula(v.f)}</${p}f>` };
  }
}

/** A new cell: its address, the style of its row (`customFormat`) or column, the value. */
function newCell(p: string, r: number, c: number, v: CellInput, style: string | undefined): string | null {
  const val = valueXml(p, v);
  if (!val && !style) return null;
  const attrs: Attr[] = [{ name: 'r', value: cellName(r, c), q: '"' }];
  if (style) attrs.push({ name: 's', value: style, q: '"' });
  if (val?.t) attrs.push({ name: 't', value: val.t, q: '"' });
  return val ? `${buildTag(`${p}c`, attrs, false)}${val.inner}</${p}c>` : buildTag(`${p}c`, attrs, true);
}

/** An existing cell with a new value: its address and style kept, its type and value metadata (`cm`, `vm`) anew. */
function replaceCell(xml: string, p: string, r: number, cell: Span, op: Op): string {
  if ('promote' in op) {
    const inner = xml.slice(cell.tagEnd, cell.innerEnd);
    const f = formulaOf(inner);
    const tag = cell.self ? `${cell.tag.slice(0, -2)}>` : cell.tag;
    return `${tag}${f ? inner.replace(f.xml, op.promote) : op.promote + inner}</${p}c>`;
  }
  let attrs = parseAttrs(cell.tag).filter((a) => a.name !== 't' && a.name !== 'cm' && a.name !== 'vm');
  attrs = withAttr(attrs, 'r', cellName(r, cell.at));
  const val = valueXml(p, op.value);
  if (!val) return attrs.length > 1 ? buildTag(`${p}c`, attrs, true) : '';
  if (val.t) attrs = withAttr(attrs, 't', val.t);
  return `${buildTag(`${p}c`, attrs, false)}${val.inner}</${p}c>`;
}

/** A row with its cells changed and added in the order of their columns; `spans` (a hint) goes when cells are added. */
function patchRow(xml: string, p: string, row: Span, cells: Span[], ops: Map<number, Op>, colStyles: Map<number, string>): string {
  let attrs = parseAttrs(row.tag);
  const adds = [...ops.entries()].filter(([c, op]) => 'value' in op && !cells.some((x) => x.at === c)).sort((a, b) => a[0] - b[0]);
  if (adds.length) attrs = attrs.filter((a) => a.name !== 'spans');
  if (!row.has) attrs = withAttr(attrs, 'r', String(row.at + 1));
  const custom = attr(attrs, 'customFormat');
  const rowStyle = custom === '1' || custom === 'true' ? attr(attrs, 's') : undefined;
  const add = (c: number, op: Op) => ('value' in op ? newCell(p, row.at, c, op.value, rowStyle ?? colStyles.get(c)) ?? '' : '');
  const cellRefs = cells.some((x) => !x.has);
  let out = buildTag(`${p}row`, attrs, false);
  let pos = row.tagEnd;
  let ai = 0;
  for (const cell of cells) {
    while (ai < adds.length && adds[ai][0] < cell.at) out += add(adds[ai][0], adds[ai++][1]);
    out += xml.slice(pos, cell.start);
    const op = ops.get(cell.at);
    if (op) out += replaceCell(xml, p, row.at, cell, op);
    else if (cellRefs && !cell.has) out += `<${p}c r="${cellName(row.at, cell.at)}"${xml.slice(cell.start + p.length + 2, cell.end)}`;
    else out += xml.slice(cell.start, cell.end);
    pos = cell.end;
  }
  while (ai < adds.length) out += add(adds[ai][0], adds[ai++][1]);
  out += row.self ? '' : xml.slice(pos, row.innerEnd);
  return `${out}</${p}row>`;
}

/** `<dimension ref>` grown to hold the edited cells (none in the sheet — none added). */
function growDimension(xml: string, p: string, edits: readonly { r: number; c: number }[]): string {
  const m = new RegExp(`<${p}dimension\\b[^>]*>`).exec(xml);
  if (!m || !edits.length) return xml;
  const a = parseAttrs(m[0]);
  const g = parseRange(attr(a, 'ref') ?? '') ?? { s: { r: edits[0].r, c: edits[0].c }, e: { r: edits[0].r, c: edits[0].c } };
  const box: Range = { s: { ...g.s }, e: { ...g.e } };
  for (const e of edits) {
    box.s.r = Math.min(box.s.r, e.r);
    box.s.c = Math.min(box.s.c, e.c);
    box.e.r = Math.max(box.e.r, e.r);
    box.e.c = Math.max(box.e.c, e.c);
  }
  const ref = rangeName(box);
  if (ref === attr(a, 'ref')) return xml;
  return xml.slice(0, m.index) + buildTag(`${p}dimension`, withAttr(a, 'ref', ref), m[0].endsWith('/>')) + xml.slice(m.index + m[0].length);
}

// ---------- the book ------------------------------------------------------------------------------------------------

/** `<calcPr fullCalcOnLoad="1">` in the workbook's XML: Excel counts every formula on opening. */
export function setFullCalc(wb: string): string {
  const root = /<([\w.-]+:)?workbook\b/.exec(wb);
  const p = root?.[1] ?? '';
  const calc = new RegExp(`<${p}calcPr\\b[^>]*>`).exec(wb);
  if (calc) {
    const a = parseAttrs(calc[0]);
    if (attr(a, 'fullCalcOnLoad') === '1' || attr(a, 'fullCalcOnLoad') === 'true') return wb;
    return wb.slice(0, calc.index) + buildTag(`${p}calcPr`, withAttr(a, 'fullCalcOnLoad', '1'), calc[0].endsWith('/>')) + wb.slice(calc.index + calc[0].length);
  }
  // CT_Workbook: … sheets, functionGroups?, externalReferences?, definedNames?, calcPr? … — after the last of those present
  for (const el of ['definedNames', 'externalReferences', 'functionGroups', 'sheets']) {
    const open = new RegExp(`<${p}${el}\\b[^>]*?(/?)>`).exec(wb);
    if (!open) continue;
    const end = open[1] ? open.index + open[0].length : wb.indexOf(`</${p}${el}>`, open.index) + `</${p}${el}>`.length;
    if (end < open.index) continue;
    return `${wb.slice(0, end)}<${p}calcPr fullCalcOnLoad="1"/>${wb.slice(end)}`;
  }
  throw new XlsxPatchError('книга повреждена: в ней нет списка листов');
}

/** Removes `calcChain.xml`, its relation and its content type: Excel builds the chain anew. */
async function dropCalcChain(zip: JSZip, workbook: string): Promise<void> {
  const relsPath = relsOf(workbook);
  const relsXml = await readPart(zip, relsPath);
  let chain: string | null = null;
  if (relsXml) {
    const rel = parseRels(relsXml, workbook).find((r) => /\/calcChain$/.test(r.type));
    if (rel) {
      chain = rel.path;
      zip.file(relsPath, relsXml.replace(rel.xml, ''), { createFolders: false });
    }
  }
  chain ??= zip.file(`${dirOf(workbook)}/calcChain.xml`) ? `${dirOf(workbook)}/calcChain.xml` : null;
  if (!chain) return;
  zip.remove(chain);
  const types = await readPart(zip, '[Content_Types].xml');
  if (types) {
    const re = /<(?:[\w.-]+:)?Override\b[^>]*?(?:\/>|>\s*<\/(?:[\w.-]+:)?Override>)/g;
    const next = types.replace(re, (m) => (unescapeXml(attr(parseAttrs(m), 'PartName') ?? '').replace(/^\//, '') === chain ? '' : m));
    if (next !== types) zip.file('[Content_Types].xml', next, { createFolders: false });
  }
}

/** The header rows of the tables («умные таблицы») of a sheet: Excel keeps their words equal to the columns' names. */
async function tableHeads(zip: JSZip, sheet: string): Promise<Range[]> {
  const relsXml = await readPart(zip, relsOf(sheet));
  if (!relsXml) return [];
  const out: Range[] = [];
  for (const rel of parseRels(relsXml, sheet).filter((r) => /\/table$/.test(r.type) && !r.external)) {
    const t = await readPart(zip, rel.path);
    const head = t ? /<(?:[\w.-]+:)?table\b[^>]*>/.exec(t) : null;
    if (!head) continue;
    const a = parseAttrs(head[0]);
    const g = parseRange(attr(a, 'ref') ?? '');
    const n = Number(attr(a, 'headerRowCount') ?? '1');
    if (g && n > 0) out.push({ s: g.s, e: { r: g.s.r + n - 1, c: g.e.c } });
  }
  return out;
}

/** A protected sheet (`<sheetProtection sheet="1">`): Excel lets nobody change its locked cells. */
export const sheetProtected = (xml: string): boolean => /<(?:[\w.-]+:)?sheetProtection\b[^>]*\bsheet\s*=\s*["'](1|true)["']/.test(xml);

/**
 * The workbook `bytes` with `edits` written into its sheets (see the head of the file) → the bytes of the new file.
 * XlsxPatchError — the edit cannot be written so (why, for the person); nothing is changed then.
 */
export async function patchXlsx(bytes: Uint8Array | ArrayBuffer, edits: readonly XlsxCellEdit[]): Promise<Uint8Array> {
  const pkg = await openXlsx(bytes);
  const bySheet = new Map<string, XlsxCellEdit[]>();
  for (const e of edits) {
    let list = bySheet.get(e.sheet);
    if (!list) bySheet.set(e.sheet, (list = []));
    list.push(e);
  }
  let formulas = false;
  for (const [name, list] of bySheet) {
    const part = pkg.sheets.find((s) => s.name === name);
    if (!part?.path) throw new XlsxPatchError(`в книге нет листа «${name}» с ячейками`);
    const xml = await readPart(pkg.zip, part.path);
    if (xml === null) throw new XlsxPatchError(`лист «${name}» не читается`);
    if (sheetProtected(xml)) throw new XlsxPatchError(`лист «${name}» защищён — его правят в Excel`);
    const heads = await tableHeads(pkg.zip, part.path);
    for (const e of list) {
      if (heads.some((g) => inRange(g, e.r, e.c))) throw new XlsxPatchError(`ячейка ${cellName(e.r, e.c)} — заголовок таблицы: столбец переименовывают в Excel`);
    }
    // the last edit of a cell wins
    const last = new Map<number, XlsxCellEdit>();
    for (const e of list) last.set(cellKey(e.r, e.c), e);
    const res = patchSheetXml(xml, [...last.values()]);
    formulas ||= res.formulas;
    pkg.zip.file(part.path, res.xml, { createFolders: false });
  }
  if (edits.length) {
    const wb = (await readPart(pkg.zip, pkg.workbook)) ?? '';
    const next = setFullCalc(wb);
    if (next !== wb) pkg.zip.file(pkg.workbook, next, { createFolders: false });
  }
  if (formulas) await dropCalcChain(pkg.zip, pkg.workbook);
  return pkg.zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE', compressionOptions: { level: 6 } });
}

// ---------- what the viewer reads from the parts ---------------------------------------------------------------------

/** How a style of cells looks: bold, italics, underline, strike, alignment, wrapping. */
export interface CellLook {
  b?: boolean;
  i?: boolean;
  u?: boolean;
  strike?: boolean;
  /** left, center, right, fill, justify, centerContinuous, distributed */
  h?: string;
  /** top, center, bottom */
  v?: string;
  wrap?: boolean;
  indent?: number;
}

const on = (inner: string, el: string): boolean => {
  const m = new RegExp(`<(?:[\\w.-]+:)?${el}\\b([^>]*)/?>`).exec(inner);
  if (!m) return false;
  const v = /\bval\s*=\s*["']([^"']*)["']/.exec(m[1])?.[1];
  return v === undefined || (v !== '0' && v !== 'false' && v !== 'none');
};

/** `xl/styles.xml` → the look of each cell style (`s` of a cell is its index). */
export function scanStyles(xml: string): CellLook[] {
  const section = (name: string): string => {
    const m = new RegExp(`<(?:[\\w.-]+:)?${name}\\b[^>]*>([\\s\\S]*?)</(?:[\\w.-]+:)?${name}>`).exec(xml);
    return m ? m[1] : '';
  };
  const fonts: CellLook[] = [];
  const fontRe = /<(?:[\w.-]+:)?font\b[^>]*?(?:\/>|>([\s\S]*?)<\/(?:[\w.-]+:)?font>)/g;
  const fs = section('fonts');
  for (let m = fontRe.exec(fs); m; m = fontRe.exec(fs)) {
    const inner = m[1] ?? '';
    fonts.push({ b: on(inner, 'b') || undefined, i: on(inner, 'i') || undefined, u: on(inner, 'u') || undefined, strike: on(inner, 'strike') || undefined });
  }
  const out: CellLook[] = [];
  const xfRe = /<(?:[\w.-]+:)?xf\b[^>]*?(?:\/>|>([\s\S]*?)<\/(?:[\w.-]+:)?xf>)/g;
  const xs = section('cellXfs');
  for (let m = xfRe.exec(xs); m; m = xfRe.exec(xs)) {
    const a = parseAttrs(/^<[^>]*>/.exec(m[0])?.[0] ?? '');
    const look: CellLook = { ...(fonts[Number(attr(a, 'fontId') ?? 0)] ?? {}) };
    const al = /<(?:[\w.-]+:)?alignment\b[^>]*>/.exec(m[1] ?? '');
    if (al) {
      const aa = parseAttrs(al[0]);
      const h = attr(aa, 'horizontal');
      const v = attr(aa, 'vertical');
      if (h && h !== 'general') look.h = h;
      if (v) look.v = v;
      const wrap = attr(aa, 'wrapText');
      if (wrap === '1' || wrap === 'true') look.wrap = true;
      const ind = Number(attr(aa, 'indent') ?? 0);
      if (ind > 0) look.indent = ind;
    }
    out.push(look);
  }
  return out;
}

export interface SheetScan {
  /** the style of each styled cell, by `cellKey` */
  styles: Map<number, number>;
  /** frozen rows and columns at the top and the left */
  frozen: { rows: number; cols: number };
  protected: boolean;
  /** `<sheetFormatPr>`: the height of a row in points, the width of a column in characters */
  defaultRowPt?: number;
  defaultColChars?: number;
}

/** A sheet's XML → what SheetJS does not give: the style of each cell, the frozen panes, protection, default sizes. */
export function scanSheet(xml: string): SheetScan {
  const styles = new Map<number, number>();
  const re = /<(?:[\w.-]+:)?c\b([^>]*)>/g;
  for (let m = re.exec(xml); m; m = re.exec(xml)) {
    const s = /\bs\s*=\s*["'](\d+)["']/.exec(m[1]);
    if (!s || s[1] === '0') continue;
    const r = /\br\s*=\s*["']([A-Za-z]{1,3})(\d+)["']/.exec(m[1]);
    if (!r) continue;
    const c = colIndex(r[1]);
    if (c >= 0) styles.set(cellKey(Number(r[2]) - 1, c), Number(s[1]));
  }
  const frozen = { rows: 0, cols: 0 };
  const pane = /<(?:[\w.-]+:)?pane\b[^>]*>/.exec(xml);
  if (pane) {
    const a = parseAttrs(pane[0]);
    const state = attr(a, 'state');
    if (state === 'frozen' || state === 'frozenSplit') {
      frozen.rows = Math.max(0, Math.floor(Number(attr(a, 'ySplit') ?? 0)) || 0);
      frozen.cols = Math.max(0, Math.floor(Number(attr(a, 'xSplit') ?? 0)) || 0);
    }
  }
  const fmt = /<(?:[\w.-]+:)?sheetFormatPr\b[^>]*>/.exec(xml);
  const fa = fmt ? parseAttrs(fmt[0]) : [];
  const rowPt = Number(attr(fa, 'defaultRowHeight'));
  const colChars = Number(attr(fa, 'defaultColWidth') ?? attr(fa, 'baseColWidth'));
  return {
    styles,
    frozen,
    protected: sheetProtected(xml),
    defaultRowPt: Number.isFinite(rowPt) && rowPt > 0 ? rowPt : undefined,
    defaultColChars: Number.isFinite(colChars) && colChars > 0 ? colChars : undefined,
  };
}

/** The parts of a book the viewer reads besides SheetJS: the looks of the styles and each sheet's XML on demand. */
export interface XlsxExtras {
  looks: CellLook[];
  sheets: XlsxSheetPart[];
  /** a sheet's scan (null — no part: a chart sheet) */
  scan(name: string): Promise<SheetScan | null>;
}

export async function readXlsxExtras(bytes: Uint8Array | ArrayBuffer): Promise<XlsxExtras> {
  const pkg = await openXlsx(bytes);
  const rels = parseRels((await readPart(pkg.zip, relsOf(pkg.workbook))) ?? '', pkg.workbook);
  const stylesRel = rels.find((r) => /\/styles$/.test(r.type));
  const stylesXml = stylesRel ? await readPart(pkg.zip, stylesRel.path) : null;
  return {
    looks: stylesXml ? scanStyles(stylesXml) : [],
    sheets: pkg.sheets,
    scan: async (name) => {
      const part = pkg.sheets.find((s) => s.name === name);
      if (!part?.path) return null;
      const xml = await readPart(pkg.zip, part.path);
      return xml === null ? null : scanSheet(xml);
    },
  };
}
