/**
 * Files Claude names in its text (T-206, SPEC §«Сессии, обработчики, живое состояние» «Чат сессии» «Файлы в ответе»):
 * a path in the words of an answer that is a file on the disk, of a kind a person opens — a picture, a video, a table, a
 * document — becomes a button under the text (`ChatTextItem.files`). Nothing else in the journal tells which files a
 * turn made: a Write call is one way of making a file, a script run by Bash (a chart, a video, a workbook) shows none —
 * while in its answer Claude names what it made or what the person asked to see.
 *
 * Only a file the chat names is given (`GET /api/sessions/:id/file?path=`, `namedFile`): the board reaches no other path
 * through it. Source files, notes and logs are never buttons (no kind here): Claude names them all the time in work.
 *
 * A file Claude sends with its tool SendUserFile (T-221) is a button under that call's row (`ChatToolItem.files`, `sentFiles`):
 * there Claude says plainly the person should get it, so a file of any kind counts — one of no kind here is `file`, a download.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHAT_FILES_MAX, type ChatFile, type ChatFileKind, type ChatItem } from '../../shared/api.js';

export interface FileType {
  kind: ChatFileKind;
  /** `Content-Type` of the answer */
  mime: string;
}

const t = (kind: ChatFileKind, mime: string): FileType => ({ kind, mime });
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
const HTML = 'text/html; charset=utf-8';

/** The kinds of files that become buttons, by the extension (lower case, without the dot). */
export const FILE_TYPES: Readonly<Record<string, FileType>> = {
  png: t('image', 'image/png'),
  jpg: t('image', 'image/jpeg'),
  jpeg: t('image', 'image/jpeg'),
  gif: t('image', 'image/gif'),
  webp: t('image', 'image/webp'),
  avif: t('image', 'image/avif'),
  bmp: t('image', 'image/bmp'),
  svg: t('image', 'image/svg+xml'),
  mp4: t('video', 'video/mp4'),
  m4v: t('video', 'video/mp4'),
  webm: t('video', 'video/webm'),
  mov: t('video', 'video/quicktime'),
  ogv: t('video', 'video/ogg'),
  mp3: t('audio', 'audio/mpeg'),
  wav: t('audio', 'audio/wav'),
  ogg: t('audio', 'audio/ogg'),
  oga: t('audio', 'audio/ogg'),
  opus: t('audio', 'audio/ogg'),
  m4a: t('audio', 'audio/mp4'),
  aac: t('audio', 'audio/aac'),
  flac: t('audio', 'audio/flac'),
  csv: t('table', 'text/csv; charset=utf-8'),
  tsv: t('table', 'text/tab-separated-values; charset=utf-8'),
  xlsx: t('table', XLSX),
  xls: t('table', 'application/vnd.ms-excel'),
  ods: t('table', 'application/vnd.oasis.opendocument.spreadsheet'),
  docx: t('doc', DOCX),
  doc: t('doc', 'application/msword'),
  odt: t('doc', 'application/vnd.oasis.opendocument.text'),
  rtf: t('doc', 'application/rtf'),
  pptx: t('doc', PPTX),
  ppt: t('doc', 'application/vnd.ms-powerpoint'),
  odp: t('doc', 'application/vnd.oasis.opendocument.presentation'),
  pdf: t('pdf', 'application/pdf'),
  html: t('page', HTML),
  htm: t('page', HTML),
};

const EXT_GROUP = Object.keys(FILE_TYPES).join('|');

/**
 * Some extension of a kind somewhere in the text: most answers name none, and the whole text is looked through once
 * instead of word by word (a journal of 200 МБ is read with every text of Claude in it).
 */
const ANY_KIND_RE = new RegExp(String.raw`\.(?:${EXT_GROUP})(?![\p{L}\p{N}])`, 'iu');
/** Each extension of a kind inside a line, used to find explicit paths with spaces up to that extension (T-327). */
const EXT_MATCH_RE = new RegExp(String.raw`\.(?:${EXT_GROUP})(?![\p{L}\p{N}])`, 'giu');
/** Another kind extension followed by whitespace or list punctuation inside a candidate stem (multiple files on one line). */
const INNER_EXT_RE = new RegExp(String.raw`\.(?:${EXT_GROUP})(?:[\s,;]|[\])"'»]\s)`, 'iu');

/** The type of a file by its extension; undefined — not a kind the chat opens. */
export function fileType(file: string): FileType | undefined {
  const m = /\.([A-Za-z0-9]{2,5})$/.exec(file);
  return m ? FILE_TYPES[m[1].toLowerCase()] : undefined;
}

/** Any other file Claude sent (T-221, kind `file`): bytes the browser saves, never shows or runs. */
export const OTHER_FILE: FileType = t('file', 'application/octet-stream');

/** The type a file of the chat is served with: its kind's; a sent file of no kind — OTHER_FILE; undefined — none (404). */
export function servedType(f: ChatFile): FileType | undefined {
  return fileType(f.path) ?? (f.kind === 'file' ? OTHER_FILE : undefined);
}

/**
 * Whether the answer may run the file's scripts only shut off from the board (`Content-Security-Policy: sandbox`): a
 * page, and a picture that can hold a script (svg) once opened by itself — not inside an `<img>`.
 */
export function needsSandbox(file: string): boolean {
  return fileType(file)?.kind === 'page' || /\.svg$/i.test(file);
}

/** A path in prose holds none of these: spaces, quotes, brackets, the marks of markdown around it. */
const TOKEN_RE = /[^\s`'"<>|*?()[\]{}«»„“”,;]+/gu;
/** Code in a line: a path with spaces is whole only there, in a link, on its own line or as an explicit path. */
const CODE_RE = /`([^`\n]+)`/g;
/** The target of a markdown link `[name](target)`, `[name](<a b.png>)`, `[name](a.png "title")`. */
const LINK_RE = /\]\(\s*(?:<([^>\n]+)>|([^)\s]+))(?:\s+"[^"\n]*")?\s*\)/g;
/** Non-empty lines of a text, keeping their start offset. */
const LINE_RE = /[^\r\n]+/g;
/** Optional markdown quote/list prefix on a standalone path line (`- path`, `• path`, `> path`). */
const LINE_PREFIX_RE = /^(?:>\s+)*(?:[-*•]\s+)?/;
/** Matching outer quotes or markdown emphasis around a standalone path line. */
const LINE_WRAPPERS: readonly [string, string][] = [
  ['**', '**'],
  ['__', '__'],
  ['*', '*'],
  ['_', '_'],
  ['"', '"'],
  ["'", "'"],
  ['«', '»'],
  ['“', '”'],
  ['„', '“'],
];
/**
 * Start of an explicit path inside a line (T-327): `file://…`, Windows drive `C:\…`/`C:/…`, home `~/…`/`~\…`,
 * or POSIX absolute `/…` (never `//…` network share; on win32 includes Git Bash `/c/…`).
 */
const EXPLICIT_START_RE = /(?:^|[\s"'`([{<«„“*]|(?:^|\s)_)(file:\/\/|[A-Za-z]:[\\/]|~[\\/]|\/(?!\/))/gi;
/** Characters that never belong inside a bare unquoted path candidate. */
const BAD_RAW_RE = /[`<>|*?"\t]/;
/** An embedded explicit path start after whitespace: a single path candidate should not span prose before a path. */
const EMBEDDED_EXPLICIT_RE = /\s(?:\/(?!\/)|~[\\/]|file:\/\/|[A-Za-z]:[\\/])/i;
/** An address of the web (`https://…/a.png`): no file of this disk. */
const URL_RE = /^[a-z][a-z0-9+.-]+:\/\//i;
/** Candidates with a kind's extension checked against the disk per text, at most: a list of 500 names costs no time. */
const LOOKS_MAX = 32;

export interface FindOptions {
  /** the home folder for `~/…` (default `os.homedir()`) */
  home?: string;
  /** the platform the paths are of (default `process.platform`): `/c/Users/dev/…` of Git Bash is `C:\Users\dev\…` on win32 */
  platform?: NodeJS.Platform;
  /** a file's size, undefined — no such file (tests); default `fs.statSync` */
  size?: (file: string) => number | undefined;
}

function diskSize(file: string): number | undefined {
  try {
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    return st && !st.isSymbolicLink() && st.isFile() ? st.size : undefined;
  } catch {
    return undefined; // a name the OS refuses (too long, a device name)
  }
}

/** A word of the text → a path to look for: line numbers, the end of a sentence and a `file://` taken off; '' — none. */
function cleanMention(raw: string, link: boolean): string {
  let s = raw.trim();
  if (/^file:\/\//i.test(s)) {
    try {
      s = fileURLToPath(s);
    } catch {
      return '';
    }
  } else if (URL_RE.test(s)) return '';
  else if (link) {
    try {
      s = decodeURI(s);
    } catch {
      // a `%` of the name itself
    }
  }
  // `_name.png_` — italics of markdown around the name; then the end of a sentence: no name of a kind ends so
  const italic = /^_(.+\.[A-Za-z0-9]{2,5})_[.,:;!?…]*$/u.exec(s);
  if (italic) s = italic[1];
  s = s.replace(/[.,:;!?…_~]+$/u, '');
  s = s.replace(/#L\d+(?:-L?\d+)?$/i, '').replace(/(?::\d+){1,2}$/, '');
  return s.replace(/[.,:;!?…_~]+$/u, '');
}

/** The absolute path a mention means; null — none worth asking the disk about (no folder for a relative one, a network share). */
function resolveMention(p: string, cwd: string, home: string, platform: NodeJS.Platform): string | null {
  const lib = platform === 'win32' ? path.win32 : path.posix;
  // a share of another machine: asking the disk about it may hold the event loop for the network's timeout
  if (/^(?:\\\\|\/\/)/.test(p)) return null;
  if (/^~[\\/]/.test(p)) return lib.resolve(home, p.slice(2));
  if (platform === 'win32') {
    const bash = /^\/([a-zA-Z])(?:\/(.*))?$/.exec(p);
    if (bash) return lib.resolve(`${bash[1].toUpperCase()}:\\`, bash[2] ?? '');
  }
  if (lib.isAbsolute(p)) return lib.resolve(p);
  return cwd ? lib.resolve(cwd, p) : null;
}

interface MentionCandidate {
  at: number;
  end: number;
  raw: string;
  link: boolean;
  /** true for bare line / explicit-path candidates that must pass path-plausibility guards */
  check?: boolean;
}

/** Rejects prose fragments and multi-file lists for unquoted line / inline-explicit candidates (T-327). */
function isPlausibleMention(mention: string, platform: NodeJS.Platform): boolean {
  if (BAD_RAW_RE.test(mention) || mention.includes('](') || EMBEDDED_EXPLICIT_RE.test(mention)) return false;
  if (platform === 'win32') {
    const from = /^[A-Za-z]:[\\/]/.test(mention) ? 2 : 0;
    if (mention.indexOf(':', from) !== -1) return false;
  } else if (/(?::\s|\s:|\s[A-Za-z]:[\\/])/.test(mention)) {
    return false;
  }
  const dot = mention.lastIndexOf('.');
  return dot <= 0 || !INNER_EXT_RE.test(mention.slice(0, dot));
}

/** Standalone line candidate after trimming whitespace, optional quote/bullet prefix and matching outer quotes/emphasis. */
function standaloneCandidate(line: string, lineStart: number): MentionCandidate | null {
  let start = 0;
  let end = line.length;
  while (start < end && /\s/.test(line[start])) start++;
  while (end > start && /\s/.test(line[end - 1])) end--;
  if (start === end) return null;

  const prefix = LINE_PREFIX_RE.exec(line.slice(start, end));
  if (prefix && prefix[0].length > 0) start += prefix[0].length;
  if (start >= end) return null;

  let raw = line.slice(start, end);
  const noTrail = raw.replace(/[.,:;!?…]+$/u, '');
  for (const [open, close] of LINE_WRAPPERS) {
    if (noTrail.length > open.length + close.length && noTrail.startsWith(open) && noTrail.endsWith(close)) {
      const inner = noTrail.slice(open.length, noTrail.length - close.length);
      if (!inner.includes(close)) {
        start += open.length;
        end = start + inner.length;
        raw = inner;
        break;
      }
    }
  }
  if (BAD_RAW_RE.test(raw) || raw.includes('](')) return null;
  return { at: lineStart + start, end: lineStart + end, raw, link: false, check: true };
}

/**
 * The files a text of Claude names, in the order it names them: a path (absolute, `~/…`, relative to the session's
 * folder `cwd`, `file://…`, in code, a link, on its own line or as an explicit path — with spaces too) with the
 * extension of a kind of `FILE_TYPES` that is a file on the disk now. At most CHAT_FILES_MAX; each once.
 */
export function findFiles(text: string, cwd: string, o: FindOptions = {}): ChatFile[] {
  if (!text || !ANY_KIND_RE.test(text)) return [];
  const home = o.home ?? os.homedir();
  const platform = o.platform ?? process.platform;
  const size = o.size ?? diskSize;
  const found: MentionCandidate[] = [];
  for (const m of text.matchAll(CODE_RE)) found.push({ at: m.index, end: m.index + m[0].length, raw: m[1], link: false });
  for (const m of text.matchAll(LINK_RE)) found.push({ at: m.index, end: m.index + m[0].length, raw: m[1] ?? m[2], link: true });
  for (const lm of text.matchAll(LINE_RE)) {
    const line = lm[0];
    if (!ANY_KIND_RE.test(line)) continue;
    const lineStart = lm.index;
    const whole = standaloneCandidate(line, lineStart);
    if (whole) found.push(whole);

    const starts: number[] = [];
    for (const sm of line.matchAll(EXPLICIT_START_RE)) {
      starts.push(sm.index + (sm[0].length - sm[1].length));
    }
    if (starts.length > 0) {
      let windowFrom = 0;
      let si = 0;
      for (const em of line.matchAll(EXT_MATCH_RE)) {
        const extEnd = em.index + em[0].length;
        while (si + 1 < starts.length && starts[si + 1] < em.index) si++;
        const st = starts[si];
        if (st >= windowFrom && st < em.index) {
          const raw = line.slice(st, extEnd);
          if (!BAD_RAW_RE.test(raw) && !raw.includes('](')) {
            found.push({ at: lineStart + st, end: lineStart + extEnd, raw, link: false, check: true });
          }
        }
        const next = line[extEnd];
        if (!next || !/[./\\]/.test(next)) windowFrom = extEnd;
      }
    }
  }
  for (const m of text.matchAll(TOKEN_RE)) found.push({ at: m.index, end: m.index + m[0].length, raw: m[0], link: false });
  found.sort((a, b) => a.at - b.at || b.end - a.end);

  const files: ChatFile[] = [];
  const seen = new Set<string>();
  const confirmed = new Set<string>();
  let looks = 0;
  let coveredEnd = 0;
  for (const f of found) {
    if (f.at < coveredEnd) continue;
    const mention = cleanMention(f.raw, f.link);
    const type = mention && fileType(mention);
    if (!type) continue;
    if (f.check && !isPlausibleMention(mention, platform)) continue;
    const abs = resolveMention(mention, cwd, home, platform);
    if (!abs) continue;
    const key = platform === 'win32' || platform === 'darwin' ? abs.toLowerCase() : abs;
    if (seen.has(key)) {
      if (confirmed.has(key)) coveredEnd = Math.max(coveredEnd, f.end);
      continue;
    }
    seen.add(key);
    if (++looks > LOOKS_MAX) break;
    const bytes = size(abs);
    if (bytes === undefined) continue;
    confirmed.add(key);
    coveredEnd = Math.max(coveredEnd, f.end);
    const lib = platform === 'win32' ? path.win32 : path.posix;
    files.push({ path: abs, name: lib.basename(abs), size: bytes, kind: type.kind });
    if (files.length >= CHAT_FILES_MAX) break;
  }
  return files;
}

/**
 * The files Claude sent with SendUserFile (T-221, its `files`): each path (absolute, `~/…`, `file://…`, Git Bash `/c/…`
 * on win32, else from the session's folder `cwd`) that is a file on the disk now, of any kind — one of no kind of
 * FILE_TYPES is `file`. Claude sends what the person should see, so no name is filtered out; at most CHAT_FILES_MAX,
 * each once, in the order sent.
 */
export function sentFiles(paths: unknown, cwd: string, o: FindOptions = {}): ChatFile[] {
  if (!Array.isArray(paths)) return [];
  const home = o.home ?? os.homedir();
  const platform = o.platform ?? process.platform;
  const size = o.size ?? diskSize;
  const lib = platform === 'win32' ? path.win32 : path.posix;
  const files: ChatFile[] = [];
  const seen = new Set<string>();
  for (const raw of paths.slice(0, LOOKS_MAX)) {
    if (typeof raw !== 'string') continue;
    let p = raw.trim();
    if (/^file:\/\//i.test(p)) {
      try {
        p = fileURLToPath(p);
      } catch {
        continue;
      }
    }
    if (!p || URL_RE.test(p)) continue;
    const abs = resolveMention(p, cwd, home, platform);
    if (!abs) continue;
    const key = platform === 'win32' || platform === 'darwin' ? abs.toLowerCase() : abs;
    if (seen.has(key)) continue;
    seen.add(key);
    const bytes = size(abs);
    if (bytes === undefined) continue;
    files.push({ path: abs, name: lib.basename(abs), size: bytes, kind: fileType(abs)?.kind ?? 'file' });
    if (files.length >= CHAT_FILES_MAX) break;
  }
  return files;
}

export interface NamedFileHit {
  file: ChatFile;
  item: Extract<ChatItem, { kind: 'user' | 'text' | 'tool' | 'agent' }>;
}

/**
 * Resolves all chat items authorizing `file` (a `ChatFile.path` as the board sends it back), newest first:
 * a person's message with uploaded or pasted files (T-405, T-406), a settled text naming a known file type, a confirmed non-error
 * SendUserFile / attach_file / ImageGeneration tool call, or a finished child agent result (`ChatAgentItem.files`).
 * When `itemId` is given, only that exact item is accepted.
 */
export function namedFileEntries(items: readonly ChatItem[], file: string, itemId?: string): NamedFileHit[] {
  if (!file) return [];
  const out: NamedFileHit[] = [];
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (itemId && it.id !== itemId) continue;
    if (it.kind === 'user') {
      if (!it.files) continue;
      const f = it.files.find((x) => x.path === file);
      if (f) out.push({ file: f, item: it });
    } else if (it.kind === 'text') {
      if (it.live || !it.files) continue;
      const f = it.files.find((x) => x.path === file);
      if (f) out.push({ file: f, item: it });
    } else if (it.kind === 'tool') {
      if (!it.files || it.status === 'error') continue;
      if ((it.name === 'mcp__qed__attach_file' || it.name === 'ImageGeneration') && it.status !== 'ok') continue;
      const f = it.files.find((x) => x.path === file);
      if (f) out.push({ file: f, item: it });
    } else if (it.kind === 'agent') {
      if (!it.files || it.status !== 'ok') continue;
      const f = it.files.find((x) => x.path === file);
      if (f) out.push({ file: f, item: it });
    }
  }
  return out;
}

/**
 * Resolves `file` (a `ChatFile.path` as the board sends it back) together with the newest chat item authorizing it.
 * When `itemId` is given, only that exact item is accepted.
 */
export function namedFileEntry(items: readonly ChatItem[], file: string, itemId?: string): NamedFileHit | undefined {
  return namedFileEntries(items, file, itemId)[0];
}

/**
 * The file `file` (a `ChatFile.path` as the board sends it back) a text of the conversation names, a SendUserFile /
 * attach_file call sent, or an allowed finished child agent attached; undefined — none does.
 */
export function namedFile(items: readonly ChatItem[], file: string, itemId?: string): ChatFile | undefined {
  return namedFileEntry(items, file, itemId)?.file;
}

/** The bytes a `Range` asks for (inclusive). */
export interface ByteRange {
  start: number;
  end: number;
}

/**
 * The `Range` of a request against a file of `size` bytes (RFC 9110 §14): one range of bytes → the bytes;
 * none, several, or one that does not parse → null (the whole file, 200); one that starts past the end → 'unsatisfiable'
 * (416). A video on a phone asks `bytes=0-` first, then the part it seeks to.
 */
export function askedRange(header: string | undefined, size: number): ByteRange | null | 'unsatisfiable' {
  if (!header) return null;
  const m = /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(header);
  if (!m || (!m[1] && !m[2])) return null;
  if (!m[1]) {
    const n = Number(m[2]);
    return n > 0 && size > 0 ? { start: Math.max(0, size - n), end: size - 1 } : 'unsatisfiable';
  }
  const start = Number(m[1]);
  // a last byte before the first is no range of bytes at all (ignored); an open end is the file's
  if (m[2] && Number(m[2]) < start) return null;
  if (start >= size) return 'unsatisfiable';
  return { start, end: m[2] ? Math.min(Number(m[2]), size - 1) : size - 1 };
}

/**
 * The `ETag` of a file of the chat by its size and time of change in nanoseconds (the same for `GET` and the `If-Match`
 * of a save, T-309): weak — the bytes are not hashed, a file of gigabytes costs no reading. Nanoseconds (NTFS keeps
 * 100 ns, ext4 and APFS 1 ns): two saves within one millisecond would share a tag of milliseconds.
 */
export function fileEtag(st: Pick<fs.BigIntStats, 'size' | 'mtimeNs'>): string {
  return `W/"${st.size.toString(36)}-${st.mtimeNs.toString(36)}"`;
}

export type SaveResult = { ok: true; etag: string; size: number } | { ok: false; status: number; code?: 'changed' | 'busy' | 'gone'; error: string };

/** The saves going on, by the real path of their file: a second save of one file waits for the first (saveFileBytes). */
const saving = new Map<string, Promise<unknown>>();

const CHANGED: SaveResult = { ok: false, status: 409, code: 'changed', error: 'файл изменился на диске, пока ты его правил — открой его заново' };
const GONE: SaveResult = { ok: false, status: 404, code: 'gone', error: 'файла уже нет на диске' };

/**
 * Saves the new bytes of a file of the chat the board edited (T-309, `PUT …/file`): only while the file on the disk is
 * the one the board read (`ifMatch` — its `ETag`; `*` or none — 428; another — 409 `changed`: Claude, a program or the
 * board on another device changed it meanwhile). The file of a link (symlink) is saved where it lies — the link stays,
 * as its bytes were read through it. Saves of one file go one by one (the PC and the phone with one version: the second
 * gets 409, not a silent overwrite of the first). Written whole to a file beside it first, with the file's own rights
 * (a private `.env` stays private, a script stays runnable), the version checked once more, then put in its place by one
 * rename: a cut-off write never leaves half a file. A file a program holds (Excel keeps its workbook locked on Windows)
 * or one closed for writing — 409 `busy`, the old bytes stay. A program writing the file between the last check and the
 * rename is not seen (no lock of files across programs) — the window is that one step.
 */
export async function saveFileBytes(file: string, bytes: Buffer, ifMatch: string | undefined): Promise<SaveResult> {
  const want = ifMatch?.trim();
  if (!want || want === '*') return { ok: false, status: 428, error: 'нужен If-Match: ETag файла, каким его прочитали' };
  let real: string;
  try {
    real = await fs.promises.realpath(file);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return GONE;
    throw e;
  }
  const key = process.platform === 'win32' ? real.toLowerCase() : real;
  const before = saving.get(key) ?? Promise.resolve();
  const mine = before.catch(() => undefined).then(() => saveOne(real, bytes, want));
  saving.set(key, mine);
  try {
    return await mine;
  } finally {
    if (saving.get(key) === mine) saving.delete(key);
  }
}

async function versionOf(real: string): Promise<{ st: fs.BigIntStats } | SaveResult> {
  try {
    const st = await fs.promises.stat(real, { bigint: true });
    return st.isFile() ? { st } : GONE;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return GONE;
    throw e;
  }
}

async function saveOne(real: string, bytes: Buffer, want: string): Promise<SaveResult> {
  const v = await versionOf(real);
  if (!('st' in v)) return v;
  if (want !== fileEtag(v.st)) return CHANGED;
  try {
    await fs.promises.access(real, fs.constants.W_OK);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') return { ok: false, status: 409, code: 'busy', error: 'файл закрыт для записи — сними запрет в его свойствах и сохрани снова' };
    throw e;
  }
  const mode = Number(v.st.mode) & 0o7777;
  const tmp = path.join(path.dirname(real), `.${path.basename(real)}.qed-${process.pid}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}.tmp`);
  try {
    // private while it is written; the file's own rights before it takes its place
    await fs.promises.writeFile(tmp, bytes, { flag: 'wx', mode: 0o600 });
    await fs.promises.chmod(tmp, mode);
  } catch (e) {
    await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') return { ok: false, status: 409, code: 'busy', error: 'папка файла закрыта для записи' };
    if (code === 'ENOSPC') return { ok: false, status: 409, code: 'busy', error: 'на диске нет места — освободи и сохрани снова' };
    throw e;
  }
  // the version once more: Claude or a program may have written it while the new bytes were written
  const again = await versionOf(real);
  if (!('st' in again) || want !== fileEtag(again.st)) {
    await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
    return 'st' in again ? CHANGED : again;
  }
  try {
    await fs.promises.rename(tmp, real);
  } catch (e) {
    await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES')
      return { ok: false, status: 409, code: 'busy', error: 'файл занят другой программой (например, открыт в Excel) или закрыт для записи — закрой её и сохрани снова' };
    throw e;
  }
  const now = await fs.promises.stat(real, { bigint: true });
  return { ok: true, etag: fileEtag(now), size: Number(now.size) };
}

/** `Content-Disposition` of a file named `name`: inline (or a download), the name in ASCII and whole in UTF-8 (RFC 6266). */
export function contentDisposition(name: string, download: boolean): string {
  const ascii = name.replace(/[^\x20-\x7e]|["\\%]/g, '_');
  const utf8 = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${download ? 'attachment' : 'inline'}; filename="${ascii}"; filename*=UTF-8''${utf8}`;
}

/**
 * Opens a file of the chat in its program on this PC (`POST /api/sessions/:id/file/open`): Windows — `start` of a hidden
 * cmd (as the board's window opens, window.ts: the program's window shows), the path in quotes inside one quoted
 * command (`/s`), so `&`, `^`, `(` of a name stay letters; a `%` cmd would expand in any quotes — refused. macOS — `open`,
 * the rest — `xdg-open`. env QED_OPEN_DRY=1 (tests): nothing starts. → null — started; else why not, for a person.
 */
export function openInProgram(file: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | null {
  if (platform === 'win32' && /[%"\r\n]/.test(file)) return 'в имени файла есть знак % — открой его через «Скачать»';
  if (env.QED_OPEN_DRY === '1') return null;
  try {
    const child =
      platform === 'win32'
        ? spawn('cmd.exe', ['/d', '/s', '/c', `"start "" "${file}""`], { windowsHide: true, windowsVerbatimArguments: true, detached: true, stdio: 'ignore' })
        : spawn(platform === 'darwin' ? 'open' : 'xdg-open', [file], { detached: true, stdio: 'ignore' });
    child.on('error', () => undefined);
    child.unref();
    return null;
  } catch (e) {
    return `не открылся: ${(e as Error).message}`;
  }
}
