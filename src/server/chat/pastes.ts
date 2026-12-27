/**
 * Long pasted texts attached as TXT files to chat messages (T-406):
 * - Saved under `<cwd>/.qed/sessions/pastes/<session>/paste-<stamp>-<tag>-<n>.txt` with its own `.gitignore` (`*`)
 *   so all three harnesses (Claude Code, Codex, Antigravity) can read them inside the session's workspace sandbox
 *   while git ignores them cleanly.
 * - Single-pass placeholder expansion replaces each `[Файл N]` token in place with either the backtick-quoted path
 *   (mode `'file'`, avoiding Claude Code's ` C:\` / ` /` paste split) or the full pasted text (mode `'inline'`),
 *   cleanly composable with profile `layout_switch` and `send_mode: 'file'` (T-328).
 */
import { randomBytes } from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  CHAT_PASTES_BYTES_MAX,
  CHAT_PASTES_MAX,
  CHAT_PASTE_BYTES_MAX,
  DRAFT_PASTES_CHARS_MAX,
  type ChatPasteInput,
  type DraftPaste,
} from '../../shared/api.js';
import { QED_DIR, SESSIONS_DIR } from '../../shared/store.js';
import { ChatRefusal } from './asks.js';
import { ruToEnLayout, type StoredUserFile } from './delivery.js';

export const PASTES_SUBDIR = 'pastes';
/** How long saved pasted TXT files are kept before lazy pruning. */
export const PASTE_FILE_KEEP_MS = 7 * 86_400_000;
/** Old pasted TXT files in a root folder are pruned at most this often. */
export const PASTE_FILE_PRUNE_EVERY_MS = 3_600_000;
export const PASTE_TOKEN_MAX = 64;
export const PASTE_NAME_MAX = 80;

const MB = 1024 * 1024;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const UNSAFE_NAME_RE = /[\x00-\x1f\x7f<>:"/\\|?*`%]+/g;
const WIN_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

/** Safe per-session folder name: letters, digits, `-` and `_` only. */
export function safePasteSessionName(session: string): string {
  return session.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 128) || '_';
}

/** Root folder for saved long-paste TXT files inside `cwd` (sandbox-accessible, git-ignored); falls back to tmpdir. */
export function pasteFilesRoot(cwd: string): string {
  const base = cwd && cwd.trim() ? cwd : path.join(os.tmpdir(), 'qed-pastes');
  return path.join(base, QED_DIR, SESSIONS_DIR, PASTES_SUBDIR);
}

/** Per-session folder for saved long-paste TXT files inside `cwd`. */
export function pasteFilesSessionDir(cwd: string, session: string): string {
  return path.join(pasteFilesRoot(cwd), safePasteSessionName(session));
}

/** Sanitizes a display filename for a pasted TXT attachment and ensures a `.txt` extension. */
export function sanitizePasteDisplayName(raw: string, fallbackIndex: number): string {
  const base = raw.split(/[\\/]/).pop() ?? '';
  let clean = base.replace(UNSAFE_NAME_RE, '_').replace(/\s+/g, ' ').trim();
  clean = clean.replace(/[. ]+$/, '').replace(/^ +/, '');
  if (!clean || clean === '.' || clean === '..') clean = `файл-${fallbackIndex}.txt`;
  if (WIN_RESERVED_RE.test(clean)) clean = `_${clean}`;
  if (!/\.txt$/i.test(clean)) clean = `${clean}.txt`;
  if (clean.length > PASTE_NAME_MAX) {
    const ext = clean.slice(-4);
    const stem = clean.slice(0, Math.max(1, PASTE_NAME_MAX - ext.length)).replace(/[. ]+$/, '') || `файл-${fallbackIndex}`;
    clean = `${stem}${ext}`;
  }
  return clean;
}

/** Validates `ChatSendRequest.pastes` (`[{ token, name, text }]`); throws `ChatRefusal(400)` on invalid input. */
export function decodePastes(v: unknown, fix = 'уменьши число или размер вставок'): ChatPasteInput[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new ChatRefusal(400, 'вставки: нужен список объектов {token, name, text} (поле pastes)');
  if (v.length > CHAT_PASTES_MAX) throw new ChatRefusal(400, `текстовых вставок больше ${CHAT_PASTES_MAX} — ${fix}`);
  let totalBytes = 0;
  const seenTokens = new Set<string>();
  const out: ChatPasteInput[] = [];
  for (let i = 0; i < v.length; i++) {
    const item = v[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new ChatRefusal(400, `вставка ${i + 1}: нужен объект с полями token, name и text`);
    }
    const o = item as Record<string, unknown>;
    if (typeof o.token !== 'string' || !o.token.trim() || o.token.length > PASTE_TOKEN_MAX || CONTROL_CHAR_RE.test(o.token)) {
      throw new ChatRefusal(400, `вставка ${i + 1}: некорректная заглушка (поле token)`);
    }
    if (seenTokens.has(o.token)) {
      throw new ChatRefusal(400, `вставка ${i + 1}: повторяется заглушка ${o.token}`);
    }
    if (typeof o.name !== 'string' || !o.name.trim() || o.name.length > 120) {
      throw new ChatRefusal(400, `вставка ${i + 1}: не указано имя файла (поле name)`);
    }
    if (typeof o.text !== 'string' || !o.text.length) {
      throw new ChatRefusal(400, `вставка ${i + 1}: текст пустой (поле text)`);
    }
    const bytes = Buffer.byteLength(o.text, 'utf8');
    if (bytes > CHAT_PASTE_BYTES_MAX) {
      throw new ChatRefusal(400, `вставка ${i + 1} больше ${Math.round(CHAT_PASTE_BYTES_MAX / MB)} МБ — ${fix}`);
    }
    totalBytes += bytes;
    if (totalBytes > CHAT_PASTES_BYTES_MAX) {
      throw new ChatRefusal(400, `текстовые вставки вместе больше ${Math.round(CHAT_PASTES_BYTES_MAX / MB)} МБ — ${fix}`);
    }
    seenTokens.add(o.token);
    out.push({
      token: o.token,
      name: sanitizePasteDisplayName(o.name, i + 1),
      text: o.text,
    });
  }
  return out;
}

/** Validates optional `pastes` of a WS `draft` message; returns normalized list or a Russian error string. */
export function decodeDraftPastes(v: unknown, draftTextLen = 0): DraftPaste[] | string {
  if (v === undefined) return [];
  if (!Array.isArray(v)) return 'черновик: поле pastes должно быть списком';
  if (v.length > CHAT_PASTES_MAX) return `черновик: текстовых вставок больше ${CHAT_PASTES_MAX}`;
  let chars = draftTextLen;
  const seenTokens = new Set<string>();
  const out: DraftPaste[] = [];
  for (let i = 0; i < v.length; i++) {
    const item = v[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) return 'черновик: некорректный элемент pastes';
    const o = item as Record<string, unknown>;
    if (typeof o.id !== 'string' || !o.id.trim() || o.id.length > 64 || CONTROL_CHAR_RE.test(o.id)) {
      return 'черновик: некорректный id вставки';
    }
    if (typeof o.index !== 'number' || !Number.isInteger(o.index) || o.index < 1 || o.index > 10_000) {
      return 'черновик: некорректный номер вставки';
    }
    if (typeof o.token !== 'string' || !o.token.trim() || o.token.length > PASTE_TOKEN_MAX || CONTROL_CHAR_RE.test(o.token)) {
      return 'черновик: некорректная заглушка вставки';
    }
    if (seenTokens.has(o.token)) return 'черновик: повторяется заглушка вставки';
    if (typeof o.name !== 'string' || !o.name.trim() || o.name.length > 120) {
      return 'черновик: некорректное имя файла вставки';
    }
    if (typeof o.text !== 'string' || !o.text.length) {
      return 'черновик: пустой текст вставки';
    }
    chars += o.text.length;
    if (chars > DRAFT_PASTES_CHARS_MAX) return `черновик со вставками длиннее ${DRAFT_PASTES_CHARS_MAX} символов`;
    seenTokens.add(o.token);
    out.push({
      id: o.id,
      index: o.index,
      token: o.token,
      name: sanitizePasteDisplayName(o.name, o.index),
      text: o.text,
    });
  }
  return out;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Single-pass replacement of placeholder tokens in `text`: avoids cascading substitutions when one paste's content
 * happens to contain another paste's token, and optionally transforms ONLY the literal text outside tokens (e.g.
 * `ruToEnLayout` without corrupting Cyrillic folder names in file paths).
 */
export function expandPastePlaceholders(
  text: string,
  replacements: ReadonlyMap<string, string>,
  transformLiteral?: (segment: string) => string,
): string {
  const literal = transformLiteral ?? ((s: string) => s);
  if (!replacements.size) return literal(text);
  const tokens = [...replacements.keys()].sort((a, b) => b.length - a.length);
  const re = new RegExp(tokens.map(escapeRegExp).join('|'), 'g');
  let out = '';
  let last = 0;
  for (const m of text.matchAll(re)) {
    const at = m.index ?? 0;
    if (at > last) out += literal(text.slice(last, at));
    out += replacements.get(m[0])!;
    last = at + m[0].length;
  }
  if (last < text.length) out += literal(text.slice(last));
  return out;
}

export interface SavedPasteFile {
  token: string;
  /** File recorded for the chat feed viewer (always holds the user's original UTF-8 text). */
  viewerFile: StoredUserFile;
  /** Path passed to the agent in `'file'` mode (equals `viewerFile.path`, or a separate `-en.txt` copy when `layoutSwitch` changed text). */
  agentPath: string;
  /** All disk paths written for this paste (used for rollback on delivery failure). */
  writtenPaths: string[];
  /** Original UTF-8 text of the paste. */
  text: string;
}

/** Writes and lazily prunes long-paste TXT files under `<cwd>/.qed/sessions/pastes/<session>/`. */
export class ChatPasteFiles {
  private chain: Promise<unknown> = Promise.resolve();
  private readonly prunedAt = new Map<string, number>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly log: (line: string) => void = () => {},
  ) {}

  save(
    cwd: string,
    session: string,
    pastes: readonly ChatPasteInput[],
    opts: { layoutSwitch?: boolean } = {},
  ): Promise<SavedPasteFile[]> {
    if (!pastes.length) return Promise.resolve([]);
    const run = this.chain.then(() => this.write(cwd, session, pastes, opts));
    this.chain = run.catch(() => undefined);
    return run;
  }

  async remove(paths: readonly string[]): Promise<void> {
    for (const p of paths) {
      await fsp.rm(p, { force: true }).catch(() => undefined);
    }
  }

  private async write(
    cwd: string,
    session: string,
    pastes: readonly ChatPasteInput[],
    opts: { layoutSwitch?: boolean },
  ): Promise<SavedPasteFile[]> {
    const root = pasteFilesRoot(cwd);
    const lastPrune = this.prunedAt.get(root) ?? -Infinity;
    if (this.now() - lastPrune >= PASTE_FILE_PRUNE_EVERY_MS) {
      this.prunedAt.set(root, this.now());
      await this.prune(root);
    }
    const folder = path.join(root, safePasteSessionName(session));
    await fsp.mkdir(folder, { recursive: true });
    // Self-ignoring `.gitignore` (`*`): keeps paste files out of git even if root `.gitignore` lacks `.qed/sessions/`.
    const ignore = path.join(root, '.gitignore');
    await fsp.writeFile(ignore, '*\n', { encoding: 'utf8', flag: 'wx' }).catch(() => undefined);
    const stamp = new Date(this.now()).toISOString().replace(/[-:]/g, '').replace(/\..*$/, '');
    const tag = randomBytes(3).toString('hex');
    const out: SavedPasteFile[] = [];
    const writtenAll: string[] = [];
    try {
      for (let i = 0; i < pastes.length; i++) {
        const p = pastes[i];
        const filePath = path.join(folder, `paste-${stamp}-${tag}-${i + 1}.txt`);
        const bytes = Buffer.from(p.text, 'utf8');
        await fsp.writeFile(filePath, bytes);
        writtenAll.push(filePath);
        const realPath = await fsp.realpath(filePath);
        const writtenPaths = [filePath];
        let agentPath = filePath;
        if (opts.layoutSwitch) {
          const translated = ruToEnLayout(p.text);
          if (translated !== p.text) {
            const enPath = path.join(folder, `paste-${stamp}-${tag}-${i + 1}-en.txt`);
            await fsp.writeFile(enPath, translated, 'utf8');
            writtenAll.push(enPath);
            writtenPaths.push(enPath);
            agentPath = enPath;
          }
        }
        out.push({
          token: p.token,
          viewerFile: {
            path: filePath,
            realPath,
            name: sanitizePasteDisplayName(p.name, i + 1),
            size: bytes.length,
            kind: 'file',
            token: p.token,
          },
          agentPath,
          writtenPaths,
          text: p.text,
        });
      }
      return out;
    } catch (e) {
      await this.remove(writtenAll);
      throw e;
    }
  }

  private async prune(root: string): Promise<void> {
    const edge = this.now() - PASTE_FILE_KEEP_MS;
    let gone = 0;
    for (const d of await fsp.readdir(root, { withFileTypes: true }).catch(() => [])) {
      if (!d.isDirectory()) continue;
      const folder = path.join(root, d.name);
      const names = await fsp.readdir(folder).catch(() => null);
      if (!names) continue;
      let left = names.length;
      for (const name of names) {
        const file = path.join(folder, name);
        const st = await fsp.stat(file).catch(() => null);
        if (!st || !st.isFile() || st.mtimeMs >= edge) continue;
        if (await fsp.rm(file, { force: true }).then(() => true, () => false)) {
          left--;
          gone++;
        }
      }
      if (left === 0) await fsp.rmdir(folder).catch(() => undefined);
    }
    if (gone) this.log(`чат: убраны файлы длинных вставок старше ${PASTE_FILE_KEEP_MS / 86_400_000} дней — ${gone}`);
  }
}
