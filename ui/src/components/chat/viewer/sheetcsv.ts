/**
 * A csv or tsv as a sheet of the file viewer (T-309) and back: its records and fields (RFC 4180: a field in quotes holds
 * the separator, a line break and «""» for a quote), and the file written again with only the edited records laid out
 * anew — every other record keeps its own text and line end, so a save changes no more than the person changed. The
 * separator, the BOM, the line ends and the encoding (UTF-8 or Windows-1251 of an old Russian Excel) stay the file's.
 */

export interface CsvDoc {
  /** the separator of the fields: `;` (Excel of a Russian Windows), `,`, or a tab */
  sep: string;
  /** the records shown, their fields */
  rows: string[][];
  /** each record's own text (without its line end) — written back as it is unless edited */
  raw: string[];
  /** each record's line end; '' — the last record of a file without one at its end */
  ends: string[];
  /** the line end a new record takes: the file's own (most of its line ends) */
  eol: string;
  /** records before the shown ones: Excel's «sep=;» line, kept in the file and not shown as a row */
  head: number;
}

/**
 * The separator of a csv: Excel's «sep=X» first line; else the sign its first line has most of among `;` `,` and a
 * tab (`;` — Excel of a Russian Windows); a tie — `,`.
 */
export function csvSeparator(text: string): string {
  const nl = text.search(/\r|\n/);
  const first = nl < 0 ? text : text.slice(0, nl);
  const directive = /^sep=(.)$/i.exec(first);
  if (directive) return directive[1];
  // signs inside quotes are part of a field, not separators
  const plain = first.replace(/"[^"]*"/g, '');
  const count = (c: string) => plain.split(c).length - 1;
  const semi = count(';');
  const comma = count(',');
  const tab = count('\t');
  if (tab > semi && tab > comma) return '\t';
  return semi > comma ? ';' : ',';
}

/** The fields of one record's text. */
function fieldsOf(rec: string, sep: string): string[] {
  if (rec === '') return [];
  const out: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < rec.length; i++) {
    const c = rec[i];
    if (quoted) {
      if (c === '"') {
        if (rec[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
      continue;
    }
    if (c === '"' && field === '') quoted = true;
    else if (c === sep) {
      out.push(field);
      field = '';
    } else field += c;
  }
  out.push(field);
  return out;
}

/** A csv's text (without its BOM) → its records; `sep` — the separator (`csvSeparator` when not given). */
export function parseCsv(text: string, sep = csvSeparator(text)): CsvDoc {
  const raw: string[] = [];
  const ends: string[] = [];
  let start = 0;
  let quoted = false;
  let crlf = 0;
  let lf = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      // a quote opens a quoted field only at the field's start; "" inside one is a quote and keeps it open
      if (quoted) {
        if (text[i + 1] === '"') i++;
        else quoted = false;
      } else if (i === start || text[i - 1] === sep) quoted = true;
      continue;
    }
    if (quoted || (c !== '\n' && c !== '\r')) continue;
    const end = c === '\r' && text[i + 1] === '\n' ? '\r\n' : c;
    if (end === '\r\n') crlf++;
    else lf++;
    raw.push(text.slice(start, i));
    ends.push(end);
    i += end.length - 1;
    start = i + 1;
  }
  // the text after the last line end is a record unless empty (a file ending with a line end)
  if (start < text.length) {
    raw.push(text.slice(start));
    ends.push('');
  }
  const head = raw.length > 0 && /^sep=.$/i.test(raw[0]) ? 1 : 0;
  return { sep, rows: raw.slice(head).map((r) => fieldsOf(r, sep)), raw, ends, eol: crlf > lf ? '\r\n' : '\n', head };
}

/** A field as a csv writes it: in quotes (a quote doubled) when it holds the separator, a quote or a line break. */
export function csvField(v: string, sep: string): string {
  return v.includes(sep) || v.includes('"') || v.includes('\n') || v.includes('\r') ? `"${v.replace(/"/g, '""')}"` : v;
}

/**
 * The csv's text with the edits (`edits`: shown row → column → its new text): an edited record is laid out anew (its
 * fields, the separator, quotes only where needed), the others keep their own text; records past the end are added
 * with the file's line end, a gap — empty lines.
 */
export function writeCsv(doc: CsvDoc, edits: ReadonlyMap<number, ReadonlyMap<number, string>>): string {
  const raw = doc.raw.slice();
  const ends = doc.ends.slice();
  const endedWithEol = ends.length === 0 || ends[ends.length - 1] !== '';
  for (const [r, cells] of edits) {
    if (cells.size === 0) continue;
    const i = r + doc.head;
    const base = doc.rows[r] ?? [];
    const fields = base.slice();
    for (const [c, v] of cells) {
      while (fields.length <= c) fields.push('');
      fields[c] = v;
    }
    // cleared cells past the record's own fields leave no trailing separators
    while (fields.length > base.length && fields[fields.length - 1] === '') fields.pop();
    while (raw.length <= i) {
      raw.push('');
      ends.push('');
    }
    raw[i] = fields.map((f) => csvField(f, doc.sep)).join(doc.sep);
  }
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const isLast = i === raw.length - 1;
    let end = ends[i];
    // a record that was the last one without a line end and now has records after it gets one
    if (!isLast && end === '') end = doc.eol;
    if (isLast && i > doc.raw.length - 1) end = endedWithEol ? doc.eol : '';
    out += raw[i] + end;
  }
  return out;
}

// ---------- bytes ------------------------------------------------------------------------------------------------

/** A sign the file's encoding has no byte for: the save is refused with it named. */
export class CsvEncodeError extends Error {}

let cp1251: Map<string, number> | null = null;

/** Windows-1251: the byte of each letter past ASCII, read from the browser's own decoder. */
function cp1251Table(): Map<string, number> {
  if (cp1251) return cp1251;
  const dec = new TextDecoder('windows-1251');
  const t = new Map<string, number>();
  for (let b = 0x80; b <= 0xff; b++) t.set(dec.decode(new Uint8Array([b])), b);
  cp1251 = t;
  return t;
}

/** A text → the bytes of a file of `encoding`, a BOM ahead when the file had one. */
export function encodeCsv(text: string, how: { encoding: 'utf-8' | 'windows-1251' | 'utf-16le' | 'utf-16be'; bom: boolean }): Uint8Array {
  if (how.encoding === 'utf-8') {
    const body = new TextEncoder().encode(text);
    if (!how.bom) return body;
    const out = new Uint8Array(body.length + 3);
    out.set([0xef, 0xbb, 0xbf]);
    out.set(body, 3);
    return out;
  }
  if (how.encoding === 'utf-16le' || how.encoding === 'utf-16be') {
    const le = how.encoding === 'utf-16le';
    const offset = how.bom ? 2 : 0;
    const out = new Uint8Array(offset + text.length * 2);
    if (how.bom) out.set(le ? [0xff, 0xfe] : [0xfe, 0xff]);
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      const pos = offset + i * 2;
      out[pos] = le ? code & 0xff : (code >> 8) & 0xff;
      out[pos + 1] = le ? (code >> 8) & 0xff : code & 0xff;
    }
    return out;
  }
  const table = cp1251Table();
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) out[i] = code;
    else {
      const b = table.get(text[i]);
      if (b === undefined) {
        const cp = text.codePointAt(i) ?? code;
        throw new CsvEncodeError(`знака «${String.fromCodePoint(cp)}» нет в кодировке файла (Windows-1251) — убери его из правки`);
      }
      out[i] = b;
    }
  }
  return out;
}
