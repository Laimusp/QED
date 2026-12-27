/**
 * General (non-image) files attached to a message from the chat (T-405):
 * - Saved under `<cwd>/.qed/sessions/uploads/<session>/<batch>/<safeName>` (with its own `.gitignore` «*») so all three
 *   harnesses (Claude Code, Codex, Antigravity) can read them inside the session's workspace sandbox even when full
 *   access is off (`enforceWorkspaceValidation: true` in Antigravity, `workspace-write`/`read-only` in Codex, `default`
 *   mode in Claude Code), while git ignores them cleanly.
 * - Absolute paths are appended to the outgoing message in a compact `<qed-files>` block with backtick-quoted paths
 *   (no bare space before `C:\` or `/`, avoiding Claude Code's paste split, input.ts).
 * - All three chat parsers strip that trailing block into `ChatUserItem.files` so the feed renders clickable viewer
 *   cards (`ChatFiles` / `FileViewer`) instead of raw paths, while `App.chatFile` strictly scopes serving to this
 *   session's own upload directory with symlink/traversal checks.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  CHAT_ATTACHMENTS_BYTES_MAX,
  CHAT_ATTACHMENTS_MAX,
  chatFileKind,
  type ChatFile,
} from '../../shared/api.js';
import { QED_DIR, SESSIONS_DIR } from '../../shared/store.js';
import { ChatRefusal } from './asks.js';

export const UPLOADS_SUBDIR = 'uploads';
/** How long uploaded chat files are kept before lazy pruning. */
export const UPLOAD_KEEP_MS = 7 * 86_400_000;
/** Old uploaded files in a root folder are looked for at most this often. */
export const UPLOAD_PRUNE_EVERY_MS = 3_600_000;
/** Maximum safe basename length written to disk (preserves extension and leaves room under Windows MAX_PATH). */
export const UPLOAD_NAME_MAX = 80;
const MAX_EXT_LEN = 16;

const MB = 1024 * 1024;
const WIN_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
// Characters unsafe on Windows/POSIX paths, cmd `start` (`%`), markdown/backtick quoting, or control bytes.
const UNSAFE_NAME_RE = /[\x00-\x1f\x7f<>:"/\\|?*`%]+/g;

export interface DecodedUploadFile {
  name: string;
  mime?: string;
  bytes: Buffer;
}

/** A folder name of a session id: letters, digits, `-` and `_` only. */
function folderOf(session: string): string {
  return session.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 128) || '_';
}

/** Root folder for uploaded chat files inside `cwd` (sandbox-accessible, git-ignored); falls back to tmpdir if no cwd. */
export function chatUploadsRoot(cwd: string): string {
  const base = cwd && cwd.trim() ? cwd : path.join(os.tmpdir(), 'qed-uploads');
  return path.join(base, QED_DIR, SESSIONS_DIR, UPLOADS_SUBDIR);
}

/** Per-session folder for uploaded chat files inside `cwd`. */
export function chatUploadsSessionDir(cwd: string, session: string): string {
  return path.join(chatUploadsRoot(cwd), folderOf(session));
}

/**
 * Sanitizes an untrusted original filename into a safe single basename: keeps Unicode letters and extension readable,
 * removes path separators, control/illegal characters, `%`, backticks, trailing dots/spaces, and guards Windows
 * reserved device names (`CON`, `NUL`, `COM1`…).
 */
export function sanitizeUploadName(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? '';
  let clean = base.replace(UNSAFE_NAME_RE, '_').replace(/\s+/g, ' ').trim();
  // Windows silently strips trailing dots and spaces from filenames.
  clean = clean.replace(/[. ]+$/, '').replace(/^ +/, '');
  if (!clean || clean === '.' || clean === '..') clean = 'file';
  if (WIN_RESERVED_RE.test(clean)) clean = `_${clean}`;
  if (clean.length > UPLOAD_NAME_MAX) {
    const dot = clean.lastIndexOf('.');
    if (dot > 0 && clean.length - dot <= MAX_EXT_LEN) {
      const ext = clean.slice(dot);
      const stem = clean.slice(0, Math.max(1, UPLOAD_NAME_MAX - ext.length)).replace(/[. ]+$/, '') || 'file';
      clean = `${stem}${ext}`;
    } else {
      clean = clean.slice(0, UPLOAD_NAME_MAX).replace(/[. ]+$/, '') || 'file';
    }
    if (WIN_RESERVED_RE.test(clean)) clean = `_${clean.slice(0, UPLOAD_NAME_MAX - 1)}`;
  }
  return clean;
}

/** Produces a batch-unique filename (`report.html`, `report-2.html`, …) respecting case-insensitive filesystems. */
function uniqueBatchName(raw: string, used: Set<string>): string {
  const base = sanitizeUploadName(raw);
  const key = base.toLowerCase();
  if (!used.has(key)) {
    used.add(key);
    return base;
  }
  const dot = base.lastIndexOf('.');
  const hasExt = dot > 0 && base.length - dot <= MAX_EXT_LEN;
  const stem = hasExt ? base.slice(0, dot) : base;
  const ext = hasExt ? base.slice(dot) : '';
  for (let n = 2; n < 1000; n++) {
    const suffix = `-${n}`;
    const maxStem = Math.max(1, UPLOAD_NAME_MAX - ext.length - suffix.length);
    const cand = `${stem.slice(0, maxStem).replace(/[. ]+$/, '') || 'file'}${suffix}${ext}`;
    const ck = cand.toLowerCase();
    if (!used.has(ck)) {
      used.add(ck);
      return cand;
    }
  }
  const fallback = `${randomBytes(4).toString('hex')}${ext}`;
  used.add(fallback.toLowerCase());
  return fallback;
}

/** Estimates decoded byte length of a base64 string without allocating the Buffer first. */
function approxBase64Bytes(s: string): number {
  const trimmed = s.trim();
  if (!trimmed) return 0;
  return Math.floor((trimmed.length * 3) / 4) - (trimmed.endsWith('==') ? 2 : trimmed.endsWith('=') ? 1 : 0);
}

/**
 * Decodes `ChatSendRequest.files` and validates combined attachment count (≤ `CHAT_ATTACHMENTS_MAX`) and combined raw
 * byte size (≤ `CHAT_ATTACHMENTS_BYTES_MAX`, counting already-decoded `images`). Throws `ChatRefusal(400)` on violations.
 */
export function decodeUploadFiles(
  v: unknown,
  existingImagesCount = 0,
  existingImagesBytes = 0,
  fix = 'отправь их частями',
): DecodedUploadFile[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new ChatRefusal(400, 'файлы: нужен список объектов {name, data} (поле files)');
  if (v.length > CHAT_ATTACHMENTS_MAX || existingImagesCount + v.length > CHAT_ATTACHMENTS_MAX) {
    throw new ChatRefusal(400, `вложений больше ${CHAT_ATTACHMENTS_MAX} — ${fix}`);
  }
  let total = existingImagesBytes;
  const maxMb = Math.round(CHAT_ATTACHMENTS_BYTES_MAX / MB);
  const out: DecodedUploadFile[] = [];
  for (let i = 0; i < v.length; i++) {
    const item = v[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new ChatRefusal(400, `файл ${i + 1}: нужен объект с полями name и data`);
    }
    const o = item as Record<string, unknown>;
    if (typeof o.name !== 'string' || !o.name.trim()) {
      throw new ChatRefusal(400, `файл ${i + 1}: не указано имя (поле name)`);
    }
    if (typeof o.data !== 'string') {
      throw new ChatRefusal(400, `файл ${i + 1}: содержимое должно быть строкой base64 (поле data)`);
    }
    if (o.mime !== undefined && typeof o.mime !== 'string') {
      throw new ChatRefusal(400, `файл ${i + 1}: поле mime должно быть строкой`);
    }
    if (total + approxBase64Bytes(o.data) > CHAT_ATTACHMENTS_BYTES_MAX) {
      throw new ChatRefusal(400, `вложения вместе больше ${maxMb} МБ — ${fix}`);
    }
    const bytes = Buffer.from(o.data, 'base64');
    total += bytes.length;
    if (total > CHAT_ATTACHMENTS_BYTES_MAX) {
      throw new ChatRefusal(400, `вложения вместе больше ${maxMb} МБ — ${fix}`);
    }
    out.push({
      name: o.name,
      ...(typeof o.mime === 'string' && o.mime.trim() ? { mime: o.mime.trim() } : {}),
      bytes,
    });
  }
  return out;
}

/** Saves and prunes uploaded non-image files for chat messages under `<cwd>/.qed/sessions/uploads/<session>/`. */
export class ChatUploads {
  private chain: Promise<unknown> = Promise.resolve();
  private readonly prunedAt = new Map<string, number>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly log: (line: string) => void = () => {},
  ) {}

  /** Saves `files` into a unique batch folder inside `session`'s upload dir and returns `ChatFile[]` metadata. */
  save(cwd: string, session: string, files: readonly DecodedUploadFile[]): Promise<ChatFile[]> {
    if (!files.length) return Promise.resolve([]);
    const run = this.chain.then(() => this.write(cwd, session, files));
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** Best-effort rollback removing saved files (and their empty batch folder) when delivery fails before acceptance. */
  async remove(paths: readonly string[]): Promise<void> {
    if (!paths.length) return;
    const dirs = new Set<string>();
    for (const p of paths) {
      dirs.add(path.dirname(p));
      await fsp.rm(p, { force: true }).catch(() => undefined);
    }
    for (const d of dirs) {
      await fsp.rmdir(d).catch(() => undefined);
    }
  }

  private async write(cwd: string, session: string, files: readonly DecodedUploadFile[]): Promise<ChatFile[]> {
    const root = chatUploadsRoot(cwd);
    const lastPrune = this.prunedAt.get(root) ?? -Infinity;
    if (this.now() - lastPrune >= UPLOAD_PRUNE_EVERY_MS) {
      this.prunedAt.set(root, this.now());
      await this.prune(root);
    }
    const stamp = new Date(this.now()).toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').slice(2);
    const tag = randomBytes(3).toString('hex');
    const batchDir = path.join(root, folderOf(session), `${stamp}-${tag}`);
    await fsp.mkdir(batchDir, { recursive: true });
    // Self-ignoring `.gitignore` (`*`) keeps uploaded files out of git even if root `.gitignore` lacks `.qed/sessions/`.
    const ignore = path.join(root, '.gitignore');
    await fsp.writeFile(ignore, '*\n', { encoding: 'utf8', flag: 'wx' }).catch(() => undefined);
    const used = new Set<string>();
    const out: ChatFile[] = [];
    for (const f of files) {
      const name = uniqueBatchName(f.name, used);
      const filePath = path.join(batchDir, name);
      await fsp.writeFile(filePath, f.bytes);
      out.push({ path: filePath, name, size: f.bytes.length, kind: chatFileKind(name) });
    }
    return out;
  }

  private async prune(root: string): Promise<void> {
    const edge = this.now() - UPLOAD_KEEP_MS;
    let gone = 0;
    for (const sEntry of await fsp.readdir(root, { withFileTypes: true }).catch(() => [])) {
      if (!sEntry.isDirectory()) continue;
      const sessDir = path.join(root, sEntry.name);
      const entries = await fsp.readdir(sessDir, { withFileTypes: true }).catch(() => null);
      if (!entries) continue;
      let sessLeft = entries.length;
      for (const entry of entries) {
        const entryPath = path.join(sessDir, entry.name);
        if (entry.isDirectory()) {
          const names = await fsp.readdir(entryPath).catch(() => null);
          if (!names) continue;
          let batchLeft = names.length;
          for (const name of names) {
            const file = path.join(entryPath, name);
            const st = await fsp.stat(file).catch(() => null);
            if (!st || !st.isFile() || st.mtimeMs >= edge) continue;
            if (await fsp.rm(file, { force: true }).then(() => true, () => false)) {
              batchLeft--;
              gone++;
            }
          }
          if (batchLeft === 0) {
            if (await fsp.rmdir(entryPath).then(() => true, () => false)) sessLeft--;
          }
        } else if (entry.isFile()) {
          const st = await fsp.stat(entryPath).catch(() => null);
          if (!st || st.mtimeMs >= edge) continue;
          if (await fsp.rm(entryPath, { force: true }).then(() => true, () => false)) {
            sessLeft--;
            gone++;
          }
        }
      }
      if (sessLeft === 0) await fsp.rmdir(sessDir).catch(() => undefined);
    }
    if (gone) this.log(`чат: убраны прикреплённые файлы старше ${UPLOAD_KEEP_MS / 86_400_000} дней — ${gone}`);
  }
}

// ---------- `<qed-files>` prompt envelope formatting & extraction ---------------------------------------------------

export const ATTACHED_FILES_OPEN = '<qed-files>';
export const ATTACHED_FILES_CLOSE = '</qed-files>';

const TRAILING_ATTACHED_FILES_RE = /(?:^|(?:\r?\n)+)<qed-files>\r?\n([\s\S]*?)\r?\n<\/qed-files>\s*$/;
const QUOTED_LINE_RE = /^`([^`\r\n]+)`$/;

/** True when `p` looks like an absolute path inside a QED chat uploads folder with no traversal segments. */
function isUploadBlockPath(p: string): boolean {
  if (!p || /[\x00-\x1f\x7f]/.test(p)) return false;
  if (/^(?:\\\\|\/\/)/.test(p)) return false;
  const winAbs = /^[A-Za-z]:[\\/]/.test(p);
  const posixAbs = p.startsWith('/');
  if (!winAbs && !posixAbs) return false;
  const norm = p.replace(/\\/g, '/');
  const segs = norm.split('/').filter(Boolean);
  if (segs.some((s) => s === '..' || s === '.')) return false;
  const low = norm.toLowerCase();
  return low.includes('/.qed/sessions/uploads/') || low.includes('/qed-uploads/');
}

function diskRegularSize(file: string): number | undefined {
  try {
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    return st && !st.isSymbolicLink() && st.isFile() ? st.size : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Appends saved non-image file paths to an outgoing prompt in a `<qed-files>` block with backtick-quoted absolute
 * paths (preventing Claude Code's ` C:\`/` /` paste split and surviving profile transforms untouched).
 */
export function appendAttachedFiles(text: string, paths: readonly string[]): string {
  if (!paths.length) return text;
  const body = paths.map((p) => `\`${p}\``).join('\n');
  const block = `${ATTACHED_FILES_OPEN}\n${body}\n${ATTACHED_FILES_CLOSE}`;
  const trimmed = text.trimEnd();
  return trimmed ? `${trimmed}\n\n${block}` : block;
}

/**
 * Strips a valid trailing `<qed-files>` block from a user message and returns the clean user text plus `ChatFile[]`
 * descriptors for clickable viewer cards. Arbitrary prose mentioning `<qed-files>` or non-upload paths is left intact.
 */
export function extractAttachedFiles(
  text: string,
  opts: { size?: (file: string) => number | undefined } = {},
): { text: string; files: ChatFile[] } {
  if (!text || !text.includes(ATTACHED_FILES_OPEN)) return { text, files: [] };
  const m = TRAILING_ATTACHED_FILES_RE.exec(text);
  if (!m) return { text, files: [] };
  const rawLines = m[1].split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!rawLines.length || rawLines.length > CHAT_ATTACHMENTS_MAX) return { text, files: [] };
  const sizeOf = opts.size ?? diskRegularSize;
  const files: ChatFile[] = [];
  const seen = new Set<string>();
  for (const line of rawLines) {
    const q = QUOTED_LINE_RE.exec(line);
    if (!q) return { text, files: [] };
    const abs = q[1];
    if (!isUploadBlockPath(abs)) return { text, files: [] };
    const win = /^[A-Za-z]:[\\/]/.test(abs);
    const key = win ? abs.toLowerCase() : abs;
    if (seen.has(key)) continue;
    seen.add(key);
    const lib = win ? path.win32 : path.posix;
    const name = lib.basename(abs);
    files.push({
      path: abs,
      name,
      size: sizeOf(abs) ?? 0,
      kind: chatFileKind(name),
    });
  }
  if (!files.length) return { text, files: [] };
  return { text: text.slice(0, m.index).trimEnd(), files };
}

/** Strips a valid trailing `<qed-files>` block without touching disk (for delivery confirmation & key comparison). */
export function stripAttachedFiles(text: string): string {
  if (!text || !text.includes(ATTACHED_FILES_OPEN)) return text;
  const m = TRAILING_ATTACHED_FILES_RE.exec(text);
  if (!m) return text;
  const rawLines = m[1].split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!rawLines.length || rawLines.length > CHAT_ATTACHMENTS_MAX) return text;
  for (const line of rawLines) {
    const q = QUOTED_LINE_RE.exec(line);
    if (!q || !isUploadBlockPath(q[1])) return text;
  }
  return text.slice(0, m.index).trimEnd();
}

/** True when `text` ends with a valid QED `<qed-files>` attachment block. */
export function hasAttachedFiles(text: string): boolean {
  return stripAttachedFiles(text) !== text;
}
