/**
 * What the Word and PowerPoint stages check before a library reads a file (T-309), and the guard on docx-preview's
 * styles: no DOM here.
 */

import { unpackRefusal } from './officeMedia';
import { ZipError, readZipIndex } from './zipIndex';

/** A ZIP container (docx, pptx, xlsx are ZIP): «PK\3\4» (or an empty archive «PK\5\6»). */
export function isZip(b: Uint8Array): boolean {
  return b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && (b[2] === 3 || b[2] === 5) && (b[3] === 4 || b[3] === 6);
}

/** An OLE compound file: an old .doc / .ppt under a new name, or a modern file under a password (Office wraps it so). */
export function isOle(b: Uint8Array): boolean {
  const sig = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
  return b.length >= 8 && sig.every((x, i) => b[i] === x);
}

/** Why a file of this kind is not opened here; null — it looks right. `word` — a Word document, else slides. */
export function officeRefusal(b: Uint8Array, kind: 'word' | 'slides'): string | null {
  if (b.length === 0) return 'файл пустой';
  if (isOle(b))
    return kind === 'word'
      ? 'это старый формат Word (.doc) или документ под паролем — его откроет программа на компьютере'
      : 'это старый формат PowerPoint (.ppt) или презентация под паролем — её откроет программа на компьютере';
  if (!isZip(b)) return kind === 'word' ? 'файл повреждён или это не документ Word' : 'файл повреждён или это не презентация PowerPoint';
  return null;
}

/**
 * Everything checked before a library unpacks a Word or PowerPoint file: its kind by the first bytes, then its table of
 * contents (read by zipIndex.ts, nothing unpacked) — a compact file whose parts unpack past 300 МБ in all, or past 150 МБ
 * in one, is refused (a «ZIP bomb»). null — it may be opened. The sizes are the archive's own words: a file lying about
 * them is caught only by the size a library then unpacks (residual risk).
 */
export function officeCheck(b: Uint8Array, kind: 'word' | 'slides'): string | null {
  const why = officeRefusal(b.subarray(0, Math.min(8, b.length)), kind);
  if (why) return why;
  try {
    const index = readZipIndex(b);
    return unpackRefusal(
      index.entries.filter((e) => !e.dir).map((e) => e.size),
      kind,
    );
  } catch (e) {
    if (e instanceof ZipError) return kind === 'word' ? 'файл повреждён: документ не читается' : 'файл повреждён: презентация не читается';
    throw e;
  }
}

/** An error of a library while it read the file → words for a person (its own text is English and technical). */
export function readFailure(e: unknown, kind: 'word' | 'slides'): string {
  const msg = e instanceof Error ? e.message : String(e);
  if (/dynamically imported module|Importing a module script failed|Loading chunk/i.test(msg)) return 'просмотр этого вида не загрузился — обнови доску';
  if (/end of central directory|corrupted zip|Can't find|is this a zip|invalid|Corrupted/i.test(msg))
    return kind === 'word' ? 'файл повреждён: документ не читается' : 'файл повреждён: презентация не читается';
  if (/Encrypted/i.test(msg)) return 'файл под паролем — его откроет программа на компьютере';
  return kind === 'word' ? 'документ не разобрался — его откроет программа на компьютере' : 'презентация не разобралась — её откроет программа на компьютере';
}

/** A failure to fetch the file's bytes → words: the server's own (Russian) reason as it is, a lost connection said so. */
export function loadFailure(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  if (/^ответ \d/.test(msg) || /^[а-яё]/i.test(msg)) return msg;
  return 'файл не загрузился — проверь связь с компьютером';
}

/** The board's own fonts: a document's embedded font of the same name would redraw the whole board while it is open. */
const BOARD_FONTS = /^(?:qed line|golos text|segoe ui(?: variable)?(?: text| display)?|cascadia mono(?: web)?|inter|system-ui|jetbrains mono|consolas)$/i;

/**
 * A document's stylesheet with the `@font-face` rules that would replace a font of the board removed (docx-preview
 * puts a document's embedded fonts in global `@font-face` rules; every other rule of it is scoped by its class).
 */
export function stripBoardFonts(cssText: string): string {
  return cssText.replace(/@font-face\s*\{[^}]*\}/g, (rule) => {
    const m = /font-family\s*:\s*(['"]?)([^;'"}]+)\1/i.exec(rule);
    return m && BOARD_FONTS.test(m[2].trim()) ? '' : rule;
  });
}

/** The Blob URLs a stylesheet names (fonts of a document): they are freed when the document closes. */
export function blobUrlsIn(cssText: string): string[] {
  return cssText.match(/blob:[^)"'\s]+/g) ?? [];
}

/**
 * Word's «single» line is the font's own line (ascent + descent + gap: Calibri 1.22, Cambria 1.17, Times and Arial 1.15
 * of the size); docx-preview writes a «multiple» spacing as a bare CSS factor of the size (`line-height: 1.00`), a line
 * tighter than Word's. The factor times a typical font's line puts it back.
 */
export const WORD_SINGLE_LINE = 1.17;

/** A bare `line-height` factor (no unit) → the same in Word's lines; lengths and percents stay. */
export function wordLineHeight(value: string): string | null {
  const m = /^\s*(\d+(?:\.\d+)?)\s*$/.exec(value);
  if (!m) return null;
  return String(Math.round(Number(m[1]) * WORD_SINGLE_LINE * 1000) / 1000);
}

/** Every bare `line-height` factor of a stylesheet → Word's lines. */
export function wordLineHeights(cssText: string): string {
  return cssText.replace(/line-height\s*:\s*(\d+(?:\.\d+)?)\s*(?=[;}!])/g, (_m, v: string) => `line-height: ${wordLineHeight(v) ?? v}`);
}

/** docx-preview has already decoded comments.xml and w:ins / w:del. No second ZIP or XML tree. */
interface WordNode {
  type: string;
  children?: WordNode[];
}
interface ParsedWord {
  documentPart: { body: WordNode };
  commentsPart?: { comments?: unknown[] };
  stylesPart?: { styles: { id?: string; name?: string; paragraphProps?: { outlineLevel?: number } }[] };
}
export function wordFeatures(doc: ParsedWord) {
  const comments = doc.commentsPart?.comments?.length ?? 0;
  let changes = 0;
  const stack = [doc.documentPart.body];
  while (stack.length) {
    const node = stack.pop()!;
    if (node.type === 'inserted' || node.type === 'deleted') changes++;
    for (const child of node.children ?? []) stack.push(child);
  }
  const headings = new Map<string, number>();
  for (const style of doc.stylesPart?.styles ?? []) {
    if (!style.id) continue;
    const level = style.paragraphProps?.outlineLevel;
    const depth = level === undefined ? headingLevel(style.name ?? style.id) : level + 1;
    if (depth && depth <= 3) headings.set(style.id.replace(/[ .]+/g, '-').replace(/&+/g, 'and').toLowerCase(), depth);
  }
  return { comments, changes, headings };
}

export function headingLevel(name: string) {
  return Number(/^(?:heading|заголовок|h)[\s_-]*([1-3])$/i.exec(name)?.[1] ?? 0);
}
