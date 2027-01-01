/**
 * The list of an archive in the viewer (T-309): its entries as a tree of folders, the rows a person sees with the
 * folders they opened, the line «12 файлов · 3,4 МБ», what a press on a file inside does. No DOM.
 */
import type { ZipEntryInfo } from './zipIndex';

/** A file inside is unpacked into the page up to this size (a larger one — «скачай архив целиком»). */
export const ZIP_OPEN_BYTES = 20 * 1024 * 1024;
/** Rows drawn at most; the rest — one line with their number. */
export const ZIP_ROWS_MAX = 2000;

export interface ZipFileNode {
  kind: 'file';
  name: string;
  /** the full path in the archive */
  path: string;
  depth: number;
  entry: ZipEntryInfo;
}

export interface ZipDirNode {
  kind: 'dir';
  name: string;
  path: string;
  depth: number;
  children: ZipNode[];
  /** files under it at any depth */
  files: number;
  /** their unpacked bytes */
  size: number;
  /** the folder's own entry (its date), if the archive has one */
  entry: ZipEntryInfo | null;
}

export type ZipNode = ZipFileNode | ZipDirNode;

// 'en': digits, then Latin, then Cyrillic — as the Explorer of Windows lists a folder
const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

/**
 * The entries as a tree: folders named by a path only («отчёт/данные/x.csv» without «отчёт/» of its own) appear too;
 * folders first, then files, each by name as a person sorts («файл 2» before «файл 10»). Empty parts of a path (`a//b`,
 * a leading `/`) and `.` are skipped; `..` stays a name (the viewer writes nothing to a disk).
 */
export function buildZipTree(entries: readonly ZipEntryInfo[]): ZipDirNode {
  const root: ZipDirNode = { kind: 'dir', name: '', path: '', depth: -1, children: [], files: 0, size: 0, entry: null };
  const dirs = new Map<string, ZipDirNode>([['', root]]);
  const dirOf = (parts: string[]): ZipDirNode => {
    let cur = root;
    let p = '';
    for (const part of parts) {
      p = p ? `${p}/${part}` : part;
      let d = dirs.get(p);
      if (!d) {
        d = { kind: 'dir', name: part, path: p, depth: cur.depth + 1, children: [], files: 0, size: 0, entry: null };
        dirs.set(p, d);
        cur.children.push(d);
      }
      cur = d;
    }
    return cur;
  };
  for (const e of entries) {
    const parts = e.path.split('/').filter((s) => s !== '' && s !== '.');
    if (parts.length === 0) continue;
    if (e.dir) {
      dirOf(parts).entry = e;
      continue;
    }
    const name = parts.pop() as string;
    const parent = dirOf(parts);
    parent.children.push({ kind: 'file', name, path: parts.length ? `${parts.join('/')}/${name}` : name, depth: parent.depth + 1, entry: e });
  }
  const finish = (d: ZipDirNode): void => {
    for (const c of d.children) {
      if (c.kind === 'dir') {
        finish(c);
        d.files += c.files;
        d.size += c.size;
      } else {
        d.files += 1;
        d.size += c.entry.size;
      }
    }
    d.children.sort((a, b) => (a.kind !== b.kind ? (a.kind === 'dir' ? -1 : 1) : collator.compare(a.name, b.name)));
  };
  finish(root);
  return root;
}

/** The folders open at first: all of them in a small archive, else the first level (and a lone top folder's content). */
export function initialOpen(root: ZipDirNode, smallFiles = 200): Set<string> {
  const open = new Set<string>();
  const all = (d: ZipDirNode) => {
    for (const c of d.children)
      if (c.kind === 'dir') {
        open.add(c.path);
        all(c);
      }
  };
  if (root.files <= smallFiles) {
    all(root);
    return open;
  }
  // one folder holds everything (an archive of a folder): open it, its folders stay closed
  let d = root;
  while (d.children.length === 1 && d.children[0].kind === 'dir') {
    d = d.children[0];
    open.add(d.path);
  }
  return open;
}

export type ZipSort = 'name' | 'size' | 'packed' | 'mtime';

export function zipListing(root: ZipDirNode, open: ReadonlySet<string>, query: string, sort: ZipSort, desc: boolean, max = ZIP_ROWS_MAX) {
  const rows: ZipNode[] = [];
  const files: ZipFileNode[] = [];
  const needle = query.trim().toLowerCase();
  let more = 0;
  const number = (n: ZipNode) => (sort === 'size' && n.kind === 'dir' ? n.size : Number(n.entry?.[sort] ?? 0));
  const walk = (dir: ZipDirNode, expanded: boolean) => {
    const children = [...dir.children].sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
      const diff = sort === 'name' ? 0 : number(a) - number(b);
      return (diff || collator.compare(a.name, b.name)) * (desc ? -1 : 1);
    });
    for (const n of children) {
      const match = !needle || n.path.toLowerCase().includes(needle);
      if (needle ? match && n.kind === 'file' : expanded) {
        if (rows.length < max) rows.push(n);
        else more++;
      }
      if (n.kind === 'dir') walk(n, expanded && open.has(n.path));
      else if (match && !cannotOpen(n.entry) && innerView(n.entry) !== 'none') files.push(n);
    }
  };
  walk(root, true);
  return { rows, more, files };
}

/** The rows of the list: each folder followed by its content when it is open. At most `max` rows. */
export function visibleRows(root: ZipDirNode, open: ReadonlySet<string>, max = ZIP_ROWS_MAX): { rows: ZipNode[]; more: number } {
  const { rows, more } = zipListing(root, open, '', 'name', false, max);
  return { rows, more };
}

/** «1 файл», «3 файла», «12 файлов». */
export function filesWord(n: number): string {
  const m10 = n % 10;
  const m100 = n % 100;
  const w = m10 === 1 && m100 !== 11 ? 'файл' : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? 'файла' : 'файлов';
  return `${n} ${w}`;
}

/** «512 Б», «24 КБ», «3,4 МБ», «1,2 ГБ» (as the button of a file says it). */
export function bytesWord(bytes: number): string {
  const KB = 1024;
  const MB = KB * 1024;
  const GB = MB * 1024;
  const one = (n: number) => n.toFixed(1).replace('.', ',').replace(/,0$/, '');
  if (bytes < KB) return `${bytes} Б`;
  if (bytes < MB) return `${Math.max(1, Math.round(bytes / KB))} КБ`;
  if (bytes < GB) return `${one(bytes / MB)} МБ`;
  return `${one(bytes / GB)} ГБ`;
}

/** The line over the list: «12 файлов · 3,4 МБ» (unpacked), «· под паролем» when some are. */
export function zipSummary(root: ZipDirNode, entries: readonly ZipEntryInfo[]): string {
  const parts = [filesWord(root.files), bytesWord(root.size)];
  const locked = entries.filter((e) => !e.dir && e.encrypted).length;
  if (locked > 0) parts.push(locked === root.files ? 'все под паролем' : `${locked} под паролем`);
  return parts.join(' · ');
}

/** «09.12.2026 14:05»; '' — no date. */
export function zipDate(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '';
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** How a file inside opens on a press. */
export type ZipInnerView = 'image' | 'text' | 'pdf' | 'docx' | 'pptx' | 'audio' | 'video' | 'html' | 'sheet' | 'none';

const IMAGE_EXT: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  avif: 'image/avif',
  ico: 'image/x-icon',
};

const TEXT_EXT = new Set(
  'txt md markdown mdx out err json jsonl geojson xml yaml yml toml ini cfg conf log sql py js mjs cjs ts tsx jsx css scss less sh bash zsh ps1 bat cmd c h cpp hpp cs java kt go rs rb php swift lua r pl gradle properties env gitignore editorconfig dockerfile makefile tex rst srt vtt'.split(
    ' ',
  ),
);

/** A file's extension in lower case ('' — none); a name like `.env` or `Makefile` counts by itself. */
export function extOf(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot < 0) return name.toLowerCase();
  return name.slice(dot + 1).toLowerCase();
}

/** What a press on a file inside does: a picture, a text, a PDF, a Word document, slides — shown; else a download. */
export function innerView(e: Pick<ZipEntryInfo, 'path'>): ZipInnerView {
  const name = e.path.slice(e.path.lastIndexOf('/') + 1);
  const ext = extOf(name);
  if (Object.hasOwn(IMAGE_EXT, ext)) return 'image';
  if (['htm', 'html'].includes(ext)) return 'html';
  if (['xlsx', 'xlsm', 'xlsb', 'xls', 'ods', 'csv', 'tsv'].includes(ext)) return 'sheet';
  if (['mp4', 'm4v', 'mov', 'webm', 'ogv', 'mkv'].includes(ext)) return 'video';
  if (['mp3', 'm4a', 'aac', 'ogg', 'wav', 'flac', 'opus'].includes(ext)) return 'audio';
  if (ext === 'pdf') return 'pdf';
  if (ext === 'docx' || ext === 'docm' || ext === 'dotx') return 'docx';
  if (ext === 'pptx' || ext === 'ppsx' || ext === 'potx') return 'pptx';
  if (TEXT_EXT.has(ext)) return 'text';
  return 'none';
}

/** Why a file inside cannot be unpacked here; null — it can. */
export function cannotOpen(e: Pick<ZipEntryInfo, 'encrypted' | 'method' | 'size'>, limit = ZIP_OPEN_BYTES): string | null {
  if (e.encrypted) return 'файл под паролем: его откроет программа на компьютере';
  if (e.method !== 0 && e.method !== 8) return 'файл сжат способом, который браузер не распаковывает';
  if (e.size > limit) return `файл больше ${bytesWord(limit)}: скачай архив целиком`;
  return null;
}

/** The name of a file inside without its folders (a download saves it so). */
export function baseName(path: string): string {
  const i = path.lastIndexOf('/');
  return i < 0 ? path : path.slice(i + 1);
}
