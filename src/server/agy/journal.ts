/**
 * The journal of a board's session on Antigravity (T-250): every JSON-RPC message between `agy acp` and its clients, in
 * the order the host (`qed agy-host`, host.ts) saw them, one JSON line each. The host is its only writer: it writes a
 * line before it passes the message on, so whatever the server got over the WebSocket is already in the file.
 *
 * Why a journal: ACP tells the conversation only as it goes (`session/update` notifications) and the person's own
 * messages not at all (they are the client's `session/prompt`); the chat of the board has to show a conversation the
 * server did not see (it restarted while the host ran on, T-173/T-246) or of a session that ended. The journal is that
 * record — the chat is built from it the same way live and later (chat.ts), the session's state after a restart too.
 *
 * A line (`AgyEntry`): `s` — its number (1, 2…; a session gone on with in the same file goes on counting), `t` — ms,
 * `d` — who sent it: `a` agy, `c` the server (a client), `h` the host itself (its own requests to agy: closing and loading
 * the conversation around the terminal, its answers to agy's requests), `e` — an event of the host (`AgyHostEvent`), `m`
 * — the message (or the event).
 *
 * QED's words for the model (the context of its hooks, the block of a Stop, a note): a text part of the person's
 * `session/prompt` wrapped in `<qed-context>` — ACP has no message the model reads and the chat does not show
 * (Codex's `thread/inject_items`), so the chat takes such parts out (`stripQedContext`).
 */
import fs from 'node:fs';
import path from 'node:path';
import { agyMainHome } from '../../shared/agypaths.js';

export type AgyDir = 'a' | 'c' | 'h' | 'e';
/** A second writer was refused. This is never an invitation to start a replacement conversation. */
export const CONVERSATION_BUSY = -32009;

export interface AgyEntry {
  s: number;
  t: number;
  d: AgyDir;
  m: Record<string, unknown>;
}

/** Byte span of one journal entry in its file (T-329: on-demand read of embedded prompt/chunk images). */
export interface AgyEntryLoc {
  offset: number;
  length: number;
}

/** What the host tells besides the messages (`d: 'e'`). */
export type AgyHostEvent =
  /** the host started (its agy too): `pid` of agy */
  | { ev: 'start'; pid?: number }
  /** the terminal of Antigravity opened on the conversation (the chat waits) / closed (the server takes it back) */
  | { ev: 'tui'; open: boolean; code?: number }
  /** a message written by the native terminal; ACP will supply the complete conversation on return */
  | { ev: 'tui-message'; role: 'user' | 'assistant'; text: string; at?: number; images?: number }
  | { ev: 'tui-ready'; ok: boolean; error?: string }
  /** agy exited: the session is over */
  | { ev: 'exit'; code: number | null; why?: string }
  /** a line of the server for the chat that stays (the rewind's files that stayed, or a stale-reload error) */
  | { ev: 'note'; text: string; level?: 'error'; keep?: boolean; stale?: boolean }
  /** a word of the server about a prompt (journal `mark`: the answer to a question, a prompt of QED alone) */
  | { ev: 'mark'; prompt: string; ask?: string; answers?: Record<string, string>; hidden?: boolean; goOn?: boolean }
  /** a request of the server the host answered itself (the terminal is open): `id` — the request's */
  | { ev: 'refused'; id: unknown; why: string };

/** The journal of QED session `id`: `<QED_HOME>/agy-main/journal/<id>.jsonl` — next to the profile, kept as long as it. */
export function journalDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(agyMainHome(env), 'journal');
}

export function journalPath(id: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(journalDir(env), `${id}.jsonl`);
}

/** A journal bigger than this starts anew when a host starts on it: the conversation comes back with its `session/load`. */
export const JOURNAL_MAX_BYTES = 64 * 1024 * 1024;

export function isEntry(v: unknown): v is AgyEntry {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return typeof o.s === 'number' && Number.isInteger(o.s) && o.s > 0 && typeof o.t === 'number' && (o.d === 'a' || o.d === 'c' || o.d === 'h' || o.d === 'e') && !!o.m && typeof o.m === 'object';
}

/** The lines of a journal text: whole lines only (a line being written — the last one without its `\n` — waits). */
export function parseEntries(text: string): { entries: AgyEntry[]; rest: string } {
  const entries: AgyEntry[] = [];
  let start = 0;
  for (;;) {
    const nl = text.indexOf('\n', start);
    if (nl < 0) break;
    const line = text.slice(start, nl).trim();
    start = nl + 1;
    if (!line) continue;
    try {
      const v = JSON.parse(line) as unknown;
      if (isEntry(v)) entries.push(v);
    } catch {
      /* a broken line (a crash mid-write): skipped */
    }
  }
  return { entries, rest: text.slice(start) };
}

/**
 * Reads the journal from byte `from`: its whole lines, their byte spans (`locs`), and where the next read starts (the
 * end of the last whole line). A file that is not there — nothing; a file shorter than `from` (started anew) — read
 * from its start, `reset`.
 */
export function readJournal(file: string, from = 0): { entries: AgyEntry[]; locs: AgyEntryLoc[]; next: number; reset: boolean } {
  let fd: number;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return { entries: [], locs: [], next: from, reset: false };
  }
  try {
    const size = fs.fstatSync(fd).size;
    let reset = false;
    if (size < from) {
      from = 0;
      reset = true;
    }
    if (size === from) return { entries: [], locs: [], next: from, reset };
    const buf = Buffer.alloc(size - from);
    let got = 0;
    while (got < buf.length) {
      const n = fs.readSync(fd, buf, got, buf.length - got, from + got);
      if (n <= 0) break;
      got += n;
    }
    const entries: AgyEntry[] = [];
    const locs: AgyEntryLoc[] = [];
    let start = 0;
    for (;;) {
      const nl = buf.indexOf(10, start);
      if (nl < 0 || nl >= got) break;
      const lineLen = nl - start;
      const line = buf.subarray(start, nl).toString('utf8').trim();
      const lineOffset = from + start;
      start = nl + 1;
      if (!line) continue;
      try {
        const v = JSON.parse(line) as unknown;
        if (isEntry(v)) {
          entries.push(v);
          locs.push({ offset: lineOffset, length: lineLen });
        }
      } catch {
        /* a broken line (a crash mid-write): skipped */
      }
    }
    return { entries, locs, next: from + start, reset };
  } finally {
    fs.closeSync(fd);
  }
}

/** Under the holder's lock, separate a torn tail from the next start and continue the last valid sequence. */
export function resumeJournal(file: string): number {
  let fd: number;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return 0;
  }
  try {
    const size = fs.fstatSync(fd).size;
    // the last lines are enough: a line is at most a few MB (a long output)
    const len = Math.min(size, 8 * 1024 * 1024);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    if (len && buf[len - 1] !== 10) fs.appendFileSync(file, '\n');
    const lines = buf.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const l = lines[i].trim();
      if (!l) continue;
      try {
        const v = JSON.parse(l) as unknown;
        if (isEntry(v)) return v.s;
      } catch {
        /* the first line of the window is cut, or a broken one */
      }
    }
    return 0;
  } finally {
    fs.closeSync(fd);
  }
}

// ---------- QED's words inside a prompt ------------------------------------------------------------------------

export const QED_CTX_OPEN = '<qed-context>';
export const QED_CTX_CLOSE = '</qed-context>';

/** A text part of a prompt the model reads and the chat does not show. */
export function qedContextPart(text: string): { type: 'text'; text: string } {
  return { type: 'text', text: `${QED_CTX_OPEN}\n${text.trim()}\n${QED_CTX_CLOSE}` };
}

const CTX_RE = /<qed-context>[\s\S]*?(?:<\/qed-context>|$)/g;

/** The person's text without QED's parts (a replayed message of the history carries them joined in). */
export function stripQedContext(text: string): string {
  return text.includes(QED_CTX_OPEN) ? text.replace(CTX_RE, '').trim() : text;
}

/** The part is QED's own (wholly a `<qed-context>`). */
export function isQedContext(text: string): boolean {
  const t = text.trim();
  return t.startsWith(QED_CTX_OPEN) && stripQedContext(t) === '';
}
