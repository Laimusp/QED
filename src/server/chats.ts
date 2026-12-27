/**
 * Past chats without a task (T-060): which ones the open project has, and what each is called.
 * A chat is a session file with no task in the main checkout (`.qed/sessions` keeps it after its tab closed and the
 * registry forgot the session) whose journal holds a word of the person. The board uses manual names ahead of its
 * generated name. Without a board title, Claude Code's `ai-title` or its first user message and Codex's old thread
 * names are fallbacks.
 * A chat on Antigravity (T-253): agy names every conversation itself (its titles sit in SQLite with nothing that tells
 * a person's `/rename` of its terminal from its own) — so its own title counts as an automatic one, and a manual name is
 * the one QED keeps for the conversation (`ChatTitles.saveManual`); then the board's generated name, then the person's
 * first words of the transcript.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CHAT_HISTORY_MAX, type PastChat, type SessionInfo } from '../shared/api.js';
import { agyTranscript } from '../shared/agypaths.js';
import { shorten } from '../shared/labels.js';
import { qedHome } from '../shared/settings.js';
import { listSessions, writeFileAtomic } from '../shared/store.js';
import { parseLine } from './chat/parse.js';
import { journalFile, samePath } from './chat/paths.js';
import { isLiveState } from './graph.js';

/** The journal's end read first; no name in it — a longer end (the metadata of a long turn pushed it up). */
export const TITLE_TAIL_BYTES = 64 * 1024;
export const TITLE_TAIL_MAX_BYTES = 1024 * 1024;
/** The journal's start: the person's first message (a chat's session-start note comes before it, a few KB). */
export const TITLE_HEAD_BYTES = 64 * 1024;
/** A name as the board shows it: one line. */
export const CHAT_TITLE_MAX = 80;
/** Reserve a new Codex thread's native title before opening its terminal, so its automatic writer leaves it alone. */
export const CODEX_CHAT_UNNAMED = 'Чат · QED';

/** What a chat's journal says of it. `title` — '' when none; `words` — the person wrote in it. */
export interface JournalMeta {
  title: string;
  words: boolean;
  manual?: boolean;
}

/** Session ids are Claude Code's UUIDs: nothing else names a journal (a path in the id would leave the folder). */
export const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CUSTOM_HEAD = '{"type":"custom-title"';
const AI_HEAD = '{"type":"ai-title"';
const PROMPT_HEAD = '{"type":"last-prompt"';

async function readAt(fh: fs.promises.FileHandle, start: number, length: number): Promise<string> {
  const buf = Buffer.alloc(length);
  const { bytesRead } = await fh.read(buf, 0, length, start);
  return buf.toString('utf8', 0, bytesRead);
}

/** The whole lines of a piece of the journal: a piece from the middle loses its cut first line, one up to the end its cut last. */
function wholeLines(text: string, fromStart: boolean, toEnd: boolean): string[] {
  const lines = text.split('\n');
  if (!fromStart) lines.shift();
  if (!toEnd) lines.pop();
  return lines;
}

function field(line: string, key: string): string {
  try {
    const o = JSON.parse(line) as Record<string, unknown>;
    return typeof o[key] === 'string' ? (o[key] as string).trim() : '';
  } catch {
    return '';
  }
}

/** The last names in `lines` and whether the person's last prompt is among them (Claude Code writes it with the names). */
function namesIn(lines: readonly string[]): { custom: string; ai: string; prompt: boolean } {
  let custom = '';
  let ai = '';
  let prompt = false;
  for (const l of lines) {
    if (l.startsWith(CUSTOM_HEAD)) custom = field(l, 'customTitle') || custom;
    else if (l.startsWith(AI_HEAD)) ai = field(l, 'aiTitle') || ai;
    else if (!prompt && l.startsWith(PROMPT_HEAD)) prompt = !!field(l, 'lastPrompt');
  }
  return { custom, ai, prompt };
}

/** The person's first message in `lines` (a slash command is no name: `/model` says nothing of the chat); '' — none. */
function firstMessage(lines: readonly string[]): { text: string; any: boolean } {
  let any = false;
  for (const l of lines) {
    if (!l.startsWith('{"parentUuid"') && !l.startsWith('{"type":"user"')) continue;
    const rec = parseLine(l);
    if (!rec || rec.r !== 'msg' || !rec.person || rec.side) continue;
    for (const ev of rec.evs) {
      if (ev.e !== 'user') continue;
      any = true;
      if (!ev.command && ev.text.trim()) return { text: ev.text, any };
      if (!ev.command && ev.files?.length) return { text: ev.files.map((f) => f.name).join(', '), any };
    }
  }
  return { text: '', any };
}

/** Reads what the journal `file` says of its chat; null — no journal (a chat nobody wrote in, or another folder's). */
export async function readJournalMeta(file: string): Promise<JournalMeta | null> {
  let fh: fs.promises.FileHandle;
  try {
    fh = await fs.promises.open(file, 'r');
  } catch {
    return null;
  }
  try {
    const size = (await fh.stat()).size;
    if (!size) return null;
    let names = { custom: '', ai: '', prompt: false };
    for (const want of [TITLE_TAIL_BYTES, TITLE_TAIL_MAX_BYTES]) {
      const len = Math.min(size, want);
      names = namesIn(wholeLines(await readAt(fh, size - len, len), len === size, true));
      if (names.custom || len === size) break;
    }
    const name = names.custom || names.ai;
    if (name) return { title: shorten(name, CHAT_TITLE_MAX), words: true, ...(names.custom ? { manual: true } : {}) };
    const len = Math.min(size, TITLE_HEAD_BYTES);
    const first = firstMessage(wholeLines(await readAt(fh, 0, len), true, len === size));
    return { title: first.text ? shorten(first.text, CHAT_TITLE_MAX) : '', words: first.any || names.prompt };
  } finally {
    await fh.close().catch(() => undefined);
  }
}

/**
 * Names of the journals already read, by file: read again only when the file changed (its size or time), so a list of
 * a hundred chats costs a stat each. Concurrent reads of one file share one.
 */
export class ChatTitles {
  private readonly known = new Map<string, { size: number; mtime: number; meta: JournalMeta | null }>();
  private readonly reading = new Map<string, Promise<{ meta: JournalMeta | null; used: number } | null>>();

  constructor(private readonly boardDir = qedHome()) {}

  saved(conversation: string): string {
    try {
      return fs.readFileSync(this.titleFile(conversation), 'utf8').trim();
    } catch {
      return '';
    }
  }

  save(conversation: string, title: string): void {
    const file = this.titleFile(conversation);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeFileAtomic(file, title);
  }

  /**
   * The name a person gave the conversation, kept by QED (T-253: Antigravity's own title cannot tell a person's name
   * from its automatic one); '' — none. Ahead of `saved`, which is the board's generated one.
   */
  manual(conversation: string): string {
    try {
      return fs.readFileSync(this.titleFile(conversation, '.manual'), 'utf8').trim();
    } catch {
      return '';
    }
  }

  /** Keeps a person's name of the conversation; '' — forgets it (the generated name shows again). */
  saveManual(conversation: string, title: string): void {
    const file = this.titleFile(conversation, '.manual');
    const t = shorten(title.replace(/\s+/g, ' ').trim(), CHAT_TITLE_MAX);
    if (!t) {
      fs.rmSync(file, { force: true });
      return;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeFileAtomic(file, t);
  }

  private titleFile(conversation: string, kind = ''): string {
    if (!SESSION_ID_RE.test(conversation)) throw new Error('Неверный номер разговора');
    return path.join(this.boardDir, 'chat-titles', `${conversation.toLowerCase()}${kind}.txt`);
  }

  /** The journal's meta and its last change (ms); null — no journal. */
  read(file: string): Promise<{ meta: JournalMeta | null; used: number } | null> {
    const inflight = this.reading.get(file);
    if (inflight) return inflight;
    const p = this.readNow(file).finally(() => this.reading.delete(file));
    this.reading.set(file, p);
    return p;
  }

  /** The name known without reading ('' — none yet, or no journal). */
  cached(file: string): string {
    return this.known.get(file)?.meta?.title ?? '';
  }

  private async readNow(file: string): Promise<{ meta: JournalMeta | null; used: number } | null> {
    let st: fs.Stats;
    try {
      st = await fs.promises.stat(file);
    } catch {
      this.known.delete(file);
      return null;
    }
    const had = this.known.get(file);
    if (had && had.size === st.size && had.mtime === st.mtimeMs) return { meta: had.meta, used: st.mtimeMs };
    const meta = await readJournalMeta(file);
    this.known.set(file, { size: st.size, mtime: st.mtimeMs, meta });
    return { meta, used: st.mtimeMs };
  }
}

/** What the list asks of the server's registry about a session. */
export interface ChatRegistry {
  /** the registry's session (aliases resolved), if it keeps one */
  get(id: string): SessionInfo | undefined;
  /** its pty runs on this server */
  isOwned(id: string): boolean;
}

/**
 * The past chats of the project `root`, the last used first (`GET /api/chats`). Skipped: a session of a task (one bound
 * to a task later too), one in a worktree, one live in a Claude Code the server did not start (the person's own
 * terminal: a second Claude Code on the same journal would interleave them), one with no journal or no word of the
 * person. `env` — where Claude Code keeps its journals (tests).
 */
/** Codex's names of its threads (`~/.codex/session_index.jsonl`, append-only: the last line of an id wins), kept by the file's size. */
let codexNames: { file: string; size: number; names: Map<string, string> } | null = null;

/** The name Codex gave thread `id` (or the person, by /rename); '' — none. */
export function codexThreadName(id: string, env: NodeJS.ProcessEnv = process.env): string {
  const file = path.join(env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'session_index.jsonl');
  let size = -1;
  try {
    size = fs.statSync(file).size;
  } catch {
    return '';
  }
  if (!codexNames || codexNames.file !== file || codexNames.size !== size) {
    const names = new Map<string, string>();
    try {
      for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const v = JSON.parse(line) as { id?: unknown; thread_name?: unknown };
          if (typeof v.id === 'string' && typeof v.thread_name === 'string' && v.thread_name.trim()) names.set(v.id, v.thread_name.trim());
        } catch {
          /* a broken line */
        }
      }
    } catch {
      return '';
    }
    codexNames = { file, size, names };
  }
  return codexNames.names.get(id) ?? '';
}

export function shownCodexTitle(native: string, generated: string): string {
  return (native === CODEX_CHAT_UNNAMED ? '' : native) || generated;
}

/**
 * The conversation an agent other than Claude Code keeps the chat in (T-253): Codex — its thread, Antigravity — agy's
 * conversation; undefined — a chat of Claude Code (its journal names it) or none started yet.
 */
export function drivenConversation(s: Pick<SessionInfo, 'agent' | 'codex_thread' | 'agy_session'>): string | undefined {
  if (s.agent === 'codex') return s.codex_thread;
  if (s.agent === 'antigravity') return s.agy_session;
  return undefined;
}

/** The person's first words in an agy transcript (`USER_INPUT` steps, the request without QED's context); '' — none. */
function agyFirstWords(lines: readonly string[]): { text: string; any: boolean } {
  let any = false;
  for (const l of lines) {
    if (!l.includes('"USER_INPUT"')) continue;
    let content = '';
    try {
      const o = JSON.parse(l) as { type?: unknown; content?: unknown };
      if (o.type !== 'USER_INPUT' || typeof o.content !== 'string') continue;
      content = o.content;
    } catch {
      continue;
    }
    const asked = [...content.matchAll(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/g)].map((m) => m[1]).join('\n') || content;
    const said = asked.replace(/<qed[\w-]*>[\s\S]*?<\/qed[\w-]*>/g, ' ').trim();
    if (!said) continue;
    any = true;
    if (!said.startsWith('/')) return { text: said.replace(/\s+/g, ' '), any };
  }
  return { text: '', any };
}

/** What agy's transcript of a conversation says of the chat: the person's first words; null — no transcript. */
export async function readAgyTranscriptMeta(file: string): Promise<JournalMeta | null> {
  let fh: fs.promises.FileHandle;
  try {
    fh = await fs.promises.open(file, 'r');
  } catch {
    return null;
  }
  try {
    const size = (await fh.stat()).size;
    if (!size) return null;
    const len = Math.min(size, TITLE_HEAD_BYTES);
    const first = agyFirstWords(wholeLines(await readAt(fh, 0, len), true, len === size));
    return { title: first.text ? shorten(first.text, CHAT_TITLE_MAX) : '', words: first.any };
  } finally {
    await fh.close().catch(() => undefined);
  }
}

/** The name of a chat on Antigravity: the person's (kept by QED), else the board's generated one, else `fallback`. */
export function shownAgyTitle(conversation: string, titles: Pick<ChatTitles, 'manual' | 'saved'>, fallback = ''): string {
  return titles.manual(conversation) || titles.saved(conversation) || fallback;
}

export async function pastChats(
  root: string,
  sessions: ChatRegistry,
  titles: ChatTitles,
  env: NodeJS.ProcessEnv = process.env,
  resolveOriginal?: (sessionId: string, rawText: string) => string,
): Promise<PastChat[]> {
  const resolveMetaTitle = (sessionId: string, meta: JournalMeta | null | undefined): string => {
    if (!meta?.title) return '';
    if (resolveOriginal) {
      const orig = resolveOriginal(sessionId, meta.title);
      if (orig !== meta.title) return shorten(orig, CHAT_TITLE_MAX);
    }
    return meta.title;
  };
  const files = listSessions(root).filter((f) => !f.task && !f.parent_session && SESSION_ID_RE.test(f.session_id) && !!f.cwd && samePath(f.cwd, root));
  const rows = await Promise.all(
    files.map(async (f): Promise<PastChat | null> => {
      const info = sessions.get(f.session_id);
      if (info?.task || info?.parent_session) return null;
      if (info && isLiveState(info.state) && !sessions.isOwned(info.session_id)) return null;
      // a chat on Codex (T-229): no journal of Claude Code — its file names the thread, Codex keeps the thread's name
      if (f.agent === 'codex') {
        if (!f.codex_thread) return null;
        // Codex names a thread after its first message: a name is a word of the person too
        const native = codexThreadName(f.codex_thread, env);
        const resolvedNative = native && native !== CODEX_CHAT_UNNAMED && resolveOriginal ? shorten(resolveOriginal(f.session_id, native), CHAT_TITLE_MAX) : native;
        const title = shownCodexTitle(resolvedNative, titles.saved(f.codex_thread)) || info?.chat_title || '';
        if (!(f.last_message || f.last_ask || title)) return null;
        return {
          session_id: f.session_id,
          title,
          started: f.started,
          used: f.updated || f.started,
          state: info?.state ?? 'ended',
        };
      }
      // a chat on Antigravity (T-253): agy's transcript of its conversation in the main sessions' profile
      if (f.agent === 'antigravity') {
        const file = f.agy_session ? agyTranscript(f.agy_session, env) : null;
        if (!f.agy_session || !file) return null;
        const meta = await readAgyTranscriptMeta(file);
        const fallback = resolveMetaTitle(f.session_id, meta);
        const title = shownAgyTitle(f.agy_session, titles, fallback || info?.chat_title || '');
        if (!(meta?.words || f.last_message || f.last_ask)) return null;
        let used = f.updated || f.started;
        try {
          used = new Date((await fs.promises.stat(file)).mtimeMs).toISOString();
        } catch {
          /* the session file's time */
        }
        return { session_id: f.session_id, title, started: f.started, used, state: info?.state ?? 'ended' };
      }
      const r = await titles.read(journalFile(root, f.session_id, env));
      if (!r?.meta?.words) return null;
      return {
        session_id: f.session_id,
        title: r.meta.manual ? r.meta.title : titles.saved(f.session_id) || resolveMetaTitle(f.session_id, r.meta),
        started: f.started,
        used: new Date(r.used).toISOString(),
        // the registry forgot a session whose tab was closed: it ended then
        state: info?.state ?? 'ended',
      };
    }),
  );
  return rows
    .filter((c): c is PastChat => c !== null)
    .sort((a, b) => (a.used < b.used ? 1 : a.used > b.used ? -1 : 0))
    .slice(0, CHAT_HISTORY_MAX);
}
