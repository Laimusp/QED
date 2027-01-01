/**
 * Files Claude named in the chat (T-206, T-309, ui/design/chat-files.md): what a press on a file's button does, how the
 * viewer shows it (`fileFormat`), the words of the button, a csv or tsv read into rows. The view — Files.tsx, the stages
 * of the formats — viewer/*.
 */
import { CHAT_TEXT_EXTS, chatFileExt, type ChatFile } from '@shared/api';

/**
 * What a press on a file does: `view` — it opens over the chat in the viewer of its format (`fileFormat`); `tab` — a new
 * tab of the browser (a page too big for the viewer — with a short-lived single-file ticket on a device so isolated PWAs
 * keep access, T-299); `program` — the PC opens it in its own program (an old .doc, .ppt the viewer does not draw, or a
 * file too big for it); `download` — a device saves it (its own programs open it from there), and any device saves a file
 * the viewer cannot show.
 */
export type FileAction = 'view' | 'tab' | 'program' | 'download';

/**
 * How the viewer shows a file (T-309): `image` — zoomed and moved by the fingers, the wheel, a double tap; `video`,
 * `audio` — the QED player; `pdf` — its pages (pdf.js); `docx` — a Word document laid out as pages; `pptx` — the
 * slides; `sheet` — a workbook or a csv/tsv as a sheet of cells (edited); `html` — the page in a sandbox; `text` — a text
 * or code (edited), `markdown` — a note drawn or as text; `sqlite` — the tables of a base and a query; `zip` — what an
 * archive holds; `unknown` — a file of no known kind: shown as text when it is one, else «Скачать».
 */
export type FileFormat = 'image' | 'video' | 'audio' | 'pdf' | 'docx' | 'pptx' | 'sheet' | 'html' | 'text' | 'markdown' | 'sqlite' | 'zip' | 'unknown';

/** A workbook, a csv or tsv larger than this is not read into a sheet on the page: the phone would hold it all in memory. */
export const TABLE_VIEW_BYTES = 30 * 1024 * 1024;
/** An HTML page larger than this opens in a tab instead of reading the full source into srcDoc in memory (T-299). */
export const PAGE_VIEW_BYTES = 10 * 1024 * 1024;
/** A file up to this size on a paired device is downloaded via same-origin fetch → Blob so isolated PWAs never drop the cookie (T-299). */
export const BLOB_DOWNLOAD_BYTES = 25 * 1024 * 1024;
/** Rows of a table shown over the chat; the rest — a line with their number. */
export const TABLE_ROWS_MAX = 1000;

/** The largest file of each format the viewer reads into the page (a phone holds it in memory); larger — the old way. */
export const VIEW_BYTES: Readonly<Record<FileFormat, number>> = {
  image: Infinity,
  video: Infinity,
  audio: Infinity,
  // pdf.js reads a large PDF by parts (Range), page by page
  pdf: 500 * 1024 * 1024,
  docx: 40 * 1024 * 1024,
  pptx: 60 * 1024 * 1024,
  sheet: TABLE_VIEW_BYTES,
  html: PAGE_VIEW_BYTES,
  // a longer text is shown by its start, read only
  text: Infinity,
  markdown: Infinity,
  // the PC reads the base, a page of rows at a time
  sqlite: Infinity,
  zip: 200 * 1024 * 1024,
  unknown: Infinity,
};

const FORMAT_BY_EXT: Readonly<Record<string, FileFormat>> = {
  pdf: 'pdf',
  docx: 'docx',
  docm: 'docx',
  dotx: 'docx',
  pptx: 'pptx',
  ppsx: 'pptx',
  potx: 'pptx',
  xlsx: 'sheet',
  xlsm: 'sheet',
  xlsb: 'sheet',
  xls: 'sheet',
  ods: 'sheet',
  csv: 'sheet',
  tsv: 'sheet',
  html: 'html',
  htm: 'html',
  md: 'markdown',
  markdown: 'markdown',
  mdx: 'markdown',
  db: 'sqlite',
  sqlite: 'sqlite',
  sqlite3: 'sqlite',
  db3: 'sqlite',
  s3db: 'sqlite',
  sl3: 'sqlite',
  zip: 'zip',
};

/** The format the viewer shows a file in; null — none (an old .doc, .ppt, .rtf: its program on the PC, a download elsewhere). */
export function fileFormat(f: Pick<ChatFile, 'kind' | 'name'>): FileFormat | null {
  if (f.kind === 'image' || f.kind === 'video' || f.kind === 'audio') return f.kind;
  const ext = chatFileExt(f.name);
  const known = FORMAT_BY_EXT[ext];
  if (known) return known;
  if (CHAT_TEXT_EXTS.has(ext)) return 'text';
  if (f.kind === 'page') return 'html';
  // a document, a workbook or a PDF of a kind the viewer does not draw (.doc, .ppt, .odt, .rtf…)
  if (f.kind !== 'file') return null;
  return 'unknown';
}

/**
 * A PDF larger than this is not read into the page of a paired device: pdf.js keeps the whole file in one buffer even
 * when it reads it by parts, and a phone unloads a tab of hundreds of МБ — such a PDF opens in the phone's own viewer.
 */
export const PDF_DEVICE_BYTES = 100 * 1024 * 1024;

export function fileAction(f: ChatFile, device: boolean): FileAction {
  const format = fileFormat(f);
  if (format && f.size <= (format === 'pdf' && device ? PDF_DEVICE_BYTES : VIEW_BYTES[format])) return 'view';
  switch (f.kind) {
    case 'table':
    case 'doc':
    case 'pdf':
      return device ? (f.kind === 'pdf' ? 'tab' : 'download') : f.kind === 'pdf' ? 'tab' : 'program';
    case 'page':
      return 'tab';
    default:
      return 'download';
  }
}

/** The PC can also open documents and playable media in their associated program. */
export function opensInProgram(f: Pick<ChatFile, 'kind'>, device: boolean): boolean {
  return !device && (f.kind === 'table' || f.kind === 'doc' || f.kind === 'video' || f.kind === 'audio');
}

/** On a paired device, save small-to-medium files via same-origin fetch → Blob so isolated PWAs keep their cookie (T-299). */
export function shouldBlobDownload(f: ChatFile, device: boolean): boolean {
  return device && f.size <= BLOB_DOWNLOAD_BYTES;
}

/** The hint of a file's button: what a press does. */
export const FILE_ACTION_HINT: Record<FileAction, string> = {
  view: 'Открыть',
  tab: 'Открыть в новой вкладке',
  program: 'Открыть на компьютере',
  download: 'Скачать',
};

/** A name as its button shows it: the ellipsis takes the stem, the extension stays seen («очень-длинный-отч….xlsx»). */
export function nameParts(name: string): { stem: string; ext: string } {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? { stem: name.slice(0, dot), ext: name.slice(dot) } : { stem: name, ext: '' };
}

/** «512 Б», «24 КБ», «3,4 МБ», «1,2 ГБ». */
export function fileSizeWords(bytes: number): string {
  const KB = 1024;
  const MB = KB * 1024;
  const GB = MB * 1024;
  const one = (n: number) => n.toFixed(1).replace('.', ',').replace(/,0$/, '');
  if (bytes < KB) return `${bytes} Б`;
  if (bytes < MB) return `${Math.round(bytes / KB)} КБ`;
  if (bytes < GB) return `${one(bytes / MB)} МБ`;
  return `${one(bytes / GB)} ГБ`;
}

/** The separator of a csv: `;` when its first line has more of them than of `,` (Excel of a Russian Windows saves so). */
function csvSeparator(text: string): string {
  const nl = text.indexOf('\n');
  const first = nl < 0 ? text : text.slice(0, nl);
  const count = (c: string) => first.split(c).length - 1;
  return count(';') > count(',') ? ';' : ',';
}

/**
 * A csv or tsv → its rows (RFC 4180: a field in quotes may hold the separator, a line break and `""` for a quote), the
 * first `max` of them, and how many rows there are in all. A BOM and the empty line at the end are not rows.
 */
export function parseTable(text: string, tsv: boolean, max = TABLE_ROWS_MAX): { rows: string[][]; total: number } {
  const s = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const sep = tsv ? '\t' : csvSeparator(s);
  const rows: string[][] = [];
  let total = 0;
  let row: string[] = [];
  let field = '';
  let quoted = false;
  /** the line has something: a field, a separator, a quote — an empty line between rows is no row */
  let any = false;
  const endRow = () => {
    if (any) {
      row.push(field);
      if (total < max) rows.push(row);
      total++;
    }
    row = [];
    field = '';
    any = false;
  };
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"') {
        if (s[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
      continue;
    }
    if (c === '"' && field === '') {
      quoted = true;
      any = true;
    } else if (c === sep) {
      row.push(field);
      field = '';
      any = true;
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      endRow();
    } else {
      field += c;
      any = true;
    }
  }
  endRow();
  return { rows, total };
}
