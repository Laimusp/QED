/**
 * Outgoing user message transforms for model profiles (T-328):
 * - Russian → English QWERTY layout translation (`ruToEnLayout`): translates only the 33 Russian letters (lower and
 *   upper case, including ё/Ё), leaving digits, Latin text, commands and punctuation untouched;
 * - file delivery (`ChatMessageFiles`): saves the outgoing message (after layout translation if enabled) to a
 *   temporary file under `<cwd>/.qed/sessions/messages/<session>/` with its own `.gitignore` (`*`), inside the agent's
 *   workspace sandbox and invisible to git, and sends a short prompt referencing that file;
 * - original message store (`MessageOriginals`): persists `{ sentKey, original, at }` per session next to QED's board
 *   settings (`~/.qed/chat-originals/<session>.jsonl`) so the chat feed always displays the person's original text across
 *   journal echoes, page reloads, mobile clients, rewinds and server restarts.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ChatFile, ChatItem, ChatUserItem } from '../../shared/api.js';
import { qedHome } from '../../shared/settings.js';
import { QED_DIR, SESSIONS_DIR, writeFileAtomic } from '../../shared/store.js';
import { messageKey } from './input.js';

/** Standard Russian ЙЦУКЕН → English QWERTY keyboard layout mapping for Russian letters only (66 chars). */
const RU_TO_EN: Readonly<Record<string, string>> = {
  й: 'q', ц: 'w', у: 'e', к: 'r', е: 't', н: 'y', г: 'u', ш: 'i', щ: 'o', з: 'p', х: '[', ъ: ']',
  ф: 'a', ы: 's', в: 'd', а: 'f', п: 'g', р: 'h', о: 'j', л: 'k', д: 'l', ж: ';', э: "'",
  я: 'z', ч: 'x', с: 'c', м: 'v', и: 'b', т: 'n', ь: 'm', б: ',', ю: '.', ё: '`',
  Й: 'Q', Ц: 'W', У: 'E', К: 'R', Е: 'T', Н: 'Y', Г: 'U', Ш: 'I', Щ: 'O', З: 'P', Х: '{', Ъ: '}',
  Ф: 'A', Ы: 'S', В: 'D', А: 'F', П: 'G', Р: 'H', О: 'J', Л: 'K', Д: 'L', Ж: ':', Э: '"',
  Я: 'Z', Ч: 'X', С: 'C', М: 'V', И: 'B', Т: 'N', Ь: 'M', Б: '<', Ю: '>', Ё: '~',
};

const RU_LETTER_RE = /[А-Яа-яЁё]/g;

/**
 * Translates Russian letters in `text` to the English QWERTY keyboard layout (привет → ghbdtn).
 * Digits, Latin letters, punctuation, whitespace and all other characters stay intact.
 */
export function ruToEnLayout(text: string): string {
  return text.replace(RU_LETTER_RE, (ch) => RU_TO_EN[ch] ?? ch);
}

/**
 * True when `text` is an agent slash command (`/compact`, `/model opus`, `/qed-task T-328`, `/ns:cmd`) or a shell
 * bang command (`!git status`): neither layout translation nor file wrapping should break CLI commands.
 * A plain path like `/src/app.ts посмотри` is not a command (has a second `/` before whitespace).
 */
export function isChatCommand(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  return t.startsWith('!') || /^\/[A-Za-z0-9][\w:.-]*(?:\s|$)/.test(t);
}

/**
 * Short prompt sent to the agent when `send_mode === 'file'`.
 * The path is wrapped in backticks so there is never a space directly before `C:\` or `/` (Claude Code paste split,
 * input.ts), and kept in plain ASCII so layout-switched sessions do not leak Cyrillic into the chat transport.
 */
export function fileReferencePrompt(filePath: string): string {
  return `User message is in \`${filePath}\`. Read it and respond.`;
}

// ---------- temporary message files inside `<cwd>/.qed/sessions/messages/` ------------------------------------------

export const MESSAGES_SUBDIR = 'messages';
/** How long saved outgoing message files are kept before pruning. */
export const MESSAGE_FILE_KEEP_MS = 7 * 86_400_000;
/** Old message files in a folder are pruned at most this often. */
export const MESSAGE_FILE_PRUNE_EVERY_MS = 3_600_000;

/** Safe per-session folder/file name: letters, digits, `-` and `_` only. */
function safeSessionName(session: string): string {
  return session.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 128) || '_';
}

/** Service folder for outgoing file-mode messages inside the session's working directory (sandbox-accessible, git-ignored). */
export function messageFilesRoot(cwd: string): string {
  const base = cwd && cwd.trim() ? cwd : path.join(os.tmpdir(), 'qed-messages');
  return path.join(base, QED_DIR, SESSIONS_DIR, MESSAGES_SUBDIR);
}

/** Writes temporary outgoing message files under `<cwd>/.qed/sessions/messages/<session>/` with `.gitignore` `*`. */
export class ChatMessageFiles {
  private chain: Promise<unknown> = Promise.resolve();
  private readonly prunedAt = new Map<string, number>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly log: (line: string) => void = () => {},
  ) {}

  /** Saves `content` to a temporary file inside `cwd`'s QED service folder and returns its absolute path. */
  save(cwd: string, session: string, content: string): Promise<string> {
    const run = this.chain.then(() => this.write(cwd, session, content));
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** Removes a saved temporary message file (best-effort rollback when delivery fails). */
  async remove(filePath: string): Promise<void> {
    await fsp.rm(filePath, { force: true }).catch(() => undefined);
  }

  private async write(cwd: string, session: string, content: string): Promise<string> {
    const root = messageFilesRoot(cwd);
    const lastPrune = this.prunedAt.get(root) ?? -Infinity;
    if (this.now() - lastPrune >= MESSAGE_FILE_PRUNE_EVERY_MS) {
      this.prunedAt.set(root, this.now());
      await this.prune(root);
    }
    const folder = path.join(root, safeSessionName(session));
    await fsp.mkdir(folder, { recursive: true });
    // Self-ignoring `.gitignore` (`*`): keeps files out of git even in repos whose root `.gitignore` lacks `.qed/sessions/`
    const ignore = path.join(root, '.gitignore');
    await fsp.writeFile(ignore, '*\n', { encoding: 'utf8', flag: 'wx' }).catch(() => undefined);
    const stamp = new Date(this.now()).toISOString().replace(/[-:]/g, '').replace(/\..*$/, '');
    const tag = randomBytes(3).toString('hex');
    const file = path.join(folder, `msg-${stamp}-${tag}.txt`);
    await fsp.writeFile(file, content, 'utf8');
    return file;
  }

  private async prune(root: string): Promise<void> {
    const edge = this.now() - MESSAGE_FILE_KEEP_MS;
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
    if (gone) this.log(`чат: убраны временные файлы сообщений старше ${MESSAGE_FILE_KEEP_MS / 86_400_000} дней — ${gone}`);
  }
}

// ---------- persistent per-session store of original user message texts ----------------------------------------------

export const ORIGINALS_DIR = 'chat-originals';
/** Maximum tolerated clock skew between QED server send time and agent journal timestamps (matches UI `CLOCK_SKEW_MS`). */
export const ORIGINAL_CLOCK_SKEW_MS = 120_000;
/** Maximum cached sessions in memory. */
const CACHE_MAX = 500;
/** Maximum DP matrix size per identical `sentKey` group before falling back to greedy matching. */
const DP_MAX_CELLS = 10_000;

/** Saved user-attached file (e.g. pasted TXT file, T-406) kept alongside a message's original text. */
export interface StoredUserFile extends ChatFile {
  /** Canonical realpath recorded when saved; re-verified on serve to defeat TOCTOU swaps. */
  realPath: string;
  /** Original placeholder token in `original` (e.g. `[Файл 1]`), used to restore attachments on rewind. */
  token?: string;
}

export interface OriginalMessageRecord {
  id: string;
  sentKey: string;
  original: string;
  at: string;
  file?: string;
  files?: StoredUserFile[];
}

export interface ResolvedUserDisplay {
  text: string;
  files?: ChatFile[];
}

export function originalsDir(boardDir: string = qedHome()): string {
  return path.join(boardDir, ORIGINALS_DIR);
}

/**
 * Persistent sidecar store of original user messages per session (`<boardDir>/chat-originals/<session>.jsonl`).
 * Written only when a profile actually transforms an outgoing message (`sent !== original`); plain profiles incur zero
 * disk writes and an O(1) cache hit on every chat snapshot/update.
 */
export class MessageOriginals {
  private readonly dir: string;
  private readonly cache = new Map<string, OriginalMessageRecord[]>();

  constructor(boardDir: string = qedHome(), private readonly log: (line: string) => void = () => {}) {
    this.dir = originalsDir(boardDir);
  }

  fileOf(session: string): string {
    return path.join(this.dir, `${safeSessionName(session)}.jsonl`);
  }

  /** Appends a transformed message's original text (and optional saved user files) to the session's sidecar file. */
  record(
    session: string,
    sentText: string,
    original: string,
    at: string = new Date().toISOString(),
    file?: string,
    files?: readonly StoredUserFile[],
  ): OriginalMessageRecord {
    const rec: OriginalMessageRecord = {
      id: randomBytes(6).toString('hex'),
      sentKey: messageKey(sentText),
      original,
      at,
      ...(file ? { file } : {}),
      ...(files?.length ? { files: files.map((f) => ({ ...f })) } : {}),
    };
    const list = this.load(session);
    const next = [...list, rec];
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.appendFileSync(this.fileOf(session), `${JSON.stringify(rec)}\n`, 'utf8');
    } catch (e) {
      this.log(`чат: исходный текст сообщения не сохранён (${session}): ${(e as Error).message}`);
    }
    this.remember(session, next);
    return rec;
  }

  /** Removes a previously recorded entry (rollback when delivery to the agent fails before reaching the journal). */
  drop(session: string, id: string): void {
    const list = this.load(session);
    const next = list.filter((r) => r.id !== id);
    if (next.length === list.length) return;
    const file = this.fileOf(session);
    try {
      if (next.length) writeFileAtomic(file, `${next.map((r) => JSON.stringify(r)).join('\n')}\n`);
      else fs.rmSync(file, { force: true });
    } catch (e) {
      this.log(`чат: откат записи исходного текста не удался (${session}): ${(e as Error).message}`);
    }
    this.remember(session, next);
  }

  /** All stored original records for `session`, oldest first. */
  list(session: string): readonly OriginalMessageRecord[] {
    return this.load(session);
  }

  /**
   * Resolves a raw journal/hook prompt text to its stored original text (used for chat titles / first-message naming).
   * Returns `rawText` unchanged when no transformed record matches.
   */
  resolveRawText(session: string, rawText: string, atIso?: string): string {
    const records = this.load(session);
    if (!records.length || !rawText) return rawText;
    const key = messageKey(rawText);
    if (!key) return rawText;
    const hits = records.filter((r) => r.sentKey === key);
    if (!hits.length) return rawText;
    const targetMs = atIso ? Date.parse(atIso) : NaN;
    if (Number.isFinite(targetMs)) {
      let best: OriginalMessageRecord | null = null;
      let bestDist = Infinity;
      for (const r of hits) {
        const rMs = Date.parse(r.at);
        if (Number.isFinite(rMs) && targetMs < rMs - ORIGINAL_CLOCK_SKEW_MS) continue;
        const dist = Number.isFinite(rMs) ? Math.abs(targetMs - rMs) : Infinity;
        if (dist <= bestDist) {
          bestDist = dist;
          best = r;
        }
      }
      if (best) return best.original;
      return rawText;
    }
    return hits[hits.length - 1]!.original;
  }

  /**
   * Resolves a possibly truncated chat title (`shorten(..., 80)` ending in `…`) back to the stored original text
   * (used for past chats / fallback titles without altering `JournalMeta`'s shape).
   */
  resolveTitle(session: string, rawTitle: string): string {
    const exact = this.resolveRawText(session, rawTitle);
    if (exact !== rawTitle || !rawTitle.endsWith('…')) return exact;
    const records = this.load(session);
    if (!records.length) return rawTitle;
    const prefix = messageKey(rawTitle.slice(0, -1));
    if (prefix.length < 8) return rawTitle;
    for (let i = records.length - 1; i >= 0; i--) {
      if (records[i]!.sentKey.startsWith(prefix)) return records[i]!.original;
    }
    return rawTitle;
  }

  /**
   * Matches `ChatUserItem`s of `session` (oldest first) 1-to-1 against stored original records and returns a map
   * `item.id → { text, files? }` for items whose text was transformed or carried pasted TXT attachments.
   */
  resolveUserDisplay(session: string, items: readonly ChatItem[]): Map<string, ResolvedUserDisplay> {
    const out = new Map<string, ResolvedUserDisplay>();
    const matched = this.matchUserRecords(session, items);
    for (const [id, rec] of matched) {
      const files = rec.files?.length ? rec.files.map(({ path: p, name, size, kind }) => ({ path: p, name, size, kind })) : undefined;
      out.set(id, { text: rec.original, ...(files ? { files } : {}) });
    }
    return out;
  }

  /**
   * Matches `ChatUserItem`s of `session` (oldest first) 1-to-1 against stored original records and returns a map
   * `item.id → originalText` for items whose text was transformed.
   */
  resolveItems(session: string, items: readonly ChatItem[]): Map<string, string> {
    const out = new Map<string, string>();
    for (const [id, rec] of this.matchUserRecords(session, items)) out.set(id, rec.original);
    return out;
  }

  /** Looks up stored user-attached file metadata (including canonical `realPath`) by `(session, filePath)`. */
  findUserFile(session: string, filePath: string): StoredUserFile | undefined {
    const records = this.load(session);
    for (let i = records.length - 1; i >= 0; i--) {
      const f = records[i]!.files?.find((x) => x.path === filePath);
      if (f) return f;
    }
    return undefined;
  }

  /** Returns stored user-attached files bound to a specific journal `ChatUserItem` (used to restore pastes on rewind). */
  filesForItem(session: string, items: readonly ChatItem[], itemId: string): StoredUserFile[] | undefined {
    const rec = this.matchUserRecords(session, items).get(itemId);
    return rec?.files?.length ? rec.files.map((f) => ({ ...f })) : undefined;
  }

  private matchUserRecords(session: string, items: readonly ChatItem[]): Map<string, OriginalMessageRecord> {
    const out = new Map<string, OriginalMessageRecord>();
    const records = this.load(session);
    if (!records.length) return out;
    const byKey = new Map<string, OriginalMessageRecord[]>();
    for (const r of records) {
      if (!r.sentKey) continue;
      let arr = byKey.get(r.sentKey);
      if (!arr) {
        arr = [];
        byKey.set(r.sentKey, arr);
      }
      arr.push(r);
    }
    if (!byKey.size) return out;
    const usersByKey = new Map<string, ChatUserItem[]>();
    for (const it of items) {
      if (it.kind !== 'user' || !it.text) continue;
      const k = messageKey(it.text);
      if (!byKey.has(k)) continue;
      let arr = usersByKey.get(k);
      if (!arr) {
        arr = [];
        usersByKey.set(k, arr);
      }
      arr.push(it);
    }
    for (const [k, users] of usersByKey) {
      const recs = byKey.get(k)!;
      matchGroup(users, recs, out);
    }
    return out;
  }

  private load(session: string): OriginalMessageRecord[] {
    const hit = this.cache.get(session);
    if (hit) return hit;
    const file = this.fileOf(session);
    const out: OriginalMessageRecord[] = [];
    let raw: string;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch {
      this.remember(session, out);
      return out;
    }
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const v = JSON.parse(line) as Partial<OriginalMessageRecord>;
        if (typeof v.id === 'string' && typeof v.sentKey === 'string' && typeof v.original === 'string' && typeof v.at === 'string') {
          const files = parseStoredUserFiles(v.files);
          out.push({
            id: v.id,
            sentKey: v.sentKey,
            original: v.original,
            at: v.at,
            ...(typeof v.file === 'string' ? { file: v.file } : {}),
            ...(files?.length ? { files } : {}),
          });
        }
      } catch {
        /* skip a truncated/corrupt line */
      }
    }
    this.remember(session, out);
    return out;
  }

  private remember(session: string, records: OriginalMessageRecord[]): void {
    this.cache.delete(session);
    this.cache.set(session, records);
    if (this.cache.size > CACHE_MAX) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
  }
}

function parseStoredUserFiles(raw: unknown): StoredUserFile[] | undefined {
  if (!Array.isArray(raw) || !raw.length) return undefined;
  const out: StoredUserFile[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const f = item as Partial<StoredUserFile>;
    if (typeof f.path !== 'string' || typeof f.realPath !== 'string' || typeof f.name !== 'string' || typeof f.size !== 'number' || typeof f.kind !== 'string') {
      continue;
    }
    out.push({
      path: f.path,
      realPath: f.realPath,
      name: f.name,
      size: f.size,
      kind: f.kind,
      ...(typeof f.token === 'string' && f.token ? { token: f.token } : {}),
    });
  }
  return out.length ? out : undefined;
}

/**
 * Optimal order-preserving 1-to-1 matching between chronological `users` and `recs` sharing the same `sentKey`.
 * Maximizes matched pairs respecting `u.at >= r.at - ORIGINAL_CLOCK_SKEW_MS`, breaking ties by minimum total
 * timestamp distance so an earlier plain message or a rewound/orphaned record never steals a later transformed send.
 */
function matchGroup(users: readonly ChatUserItem[], recs: readonly OriginalMessageRecord[], out: Map<string, OriginalMessageRecord>): void {
  const n = users.length;
  const m = recs.length;
  if (!n || !m) return;
  const uTimes = users.map((u) => Date.parse(u.at));
  const rTimes = recs.map((r) => Date.parse(r.at));
  const compatible = (i: number, j: number): boolean => {
    const ut = uTimes[i]!;
    const rt = rTimes[j]!;
    return !Number.isFinite(ut) || !Number.isFinite(rt) || ut >= rt - ORIGINAL_CLOCK_SKEW_MS;
  };
  const dist = (i: number, j: number): number => {
    const ut = uTimes[i]!;
    const rt = rTimes[j]!;
    return Number.isFinite(ut) && Number.isFinite(rt) ? Math.abs(ut - rt) : 0;
  };

  if (n * m > DP_MAX_CELLS) {
    let j = 0;
    for (let i = 0; i < n && j < m; i++) {
      if (!compatible(i, j)) continue;
      out.set(users[i]!.id, recs[j]!);
      j++;
    }
    return;
  }

  // dpCount[i][j]: max pairs using users[i..] and recs[j..]; dpCost[i][j]: min sum of |u.at - r.at| for dpCount[i][j]
  const stride = m + 1;
  const dpCount = new Int32Array((n + 1) * stride);
  const dpCost = new Float64Array((n + 1) * stride);
  // choice: 0 = skip user i, 1 = skip rec j, 2 = match (i, j)
  const choice = new Uint8Array((n + 1) * stride);

  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      const idx = i * stride + j;
      // option 0: skip user i
      let bestC = dpCount[(i + 1) * stride + j]!;
      let bestW = dpCost[(i + 1) * stride + j]!;
      let pick = 0;
      // option 1: skip rec j
      const c1 = dpCount[i * stride + (j + 1)]!;
      const w1 = dpCost[i * stride + (j + 1)]!;
      if (c1 > bestC || (c1 === bestC && w1 < bestW)) {
        bestC = c1;
        bestW = w1;
        pick = 1;
      }
      // option 2: match (i, j)
      if (compatible(i, j)) {
        const c2 = 1 + dpCount[(i + 1) * stride + (j + 1)]!;
        const w2 = dist(i, j) + dpCost[(i + 1) * stride + (j + 1)]!;
        if (c2 > bestC || (c2 === bestC && w2 < bestW)) {
          bestC = c2;
          bestW = w2;
          pick = 2;
        }
      }
      dpCount[idx] = bestC;
      dpCost[idx] = bestW;
      choice[idx] = pick;
    }
  }

  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    const pick = choice[i * stride + j]!;
    if (pick === 2) {
      out.set(users[i]!.id, recs[j]!);
      i++;
      j++;
    } else if (pick === 1) {
      j++;
    } else {
      i++;
    }
  }
}
