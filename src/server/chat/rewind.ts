/**
 * The rewind of a session's conversation from the chat (T-078, T-210, T-212): to before the person's message, or to any
 * item of Claude's — what came after it leaves the conversation, in the chat and in Claude Code alike, and stays gone
 * after any later start of Claude Code. Two ways, the fast one first:
 *
 * By keys (T-078) — to the person's message, ~1 s: Claude Code's own rewind driven in its terminal — a double Esc on its
 * empty input opens the list of the person's messages (the cursor on «(current)» at the bottom), ↑ walks up, Enter
 * picks one, a digit picks «Restore conversation» (or «Restore code and conversation»): the message and all after it
 * leave the conversation, its text goes back into Claude Code's input. Read in 2.1.312 and checked live (T-078):
 * - nothing of it reaches the journal or a hook (2.1.319 too), and on exit the process names the old branch the one to go
 *   on with: the board writes the rewind's line itself (chat/rewindmark.ts, T-210) and keeps it the last word;
 * - the list shows a message in one line cut to the width («…»), a command as `/name args`, a skill as `Skill(name)`,
 *   a `!` command as `! text`, an empty one as `((empty message))`;
 * - the confirmation numbers its choices by what changed (with files changed — «1. Restore code and conversation»,
 *   «2. Restore conversation»…; without — «1. Restore conversation»): the digit is read off the screen; a digit of
 *   «Summarize…» compacts the conversation at once — only a «Restore …» digit is ever pressed;
 * - with checkpoints off, Enter on a message rewinds at once, without the confirmation.
 * So every key waits for the screen (the server's mirror of the terminal) to show what it should; a screen not as
 * expected stops the rewind, and Esc closes the window again. Claude Code's words read off the screen are English and
 * may change with a version: they are all here.
 *
 * By a new start (T-212) — to an item of Claude's (the list has the person's messages only, `--resume-session-at` works
 * with `-p` alone, 2.1.319), and to the person's message when the keys did not go: what Claude Code does for its own
 * rewind over stream-json (`rewind_conversation`) — its Claude Code stopped, the rewind's line (chat/rewindmark.ts:
 * `last-prompt` with `explicit` and `rewound`) names the line the conversation goes on from, and `claude --resume`
 * loads the chain up to that line and nothing after it (null — an empty conversation, the same id); a few seconds, its
 * background work stops. The files Claude changed go back then with `claude --resume <id> --rewind-files <the person's
 * message>` — Claude Code's own checkpoints of the files, kept per message of the person; the run takes no model call
 * (~1.5 s live) and needs the SDK's switch of checkpoints in a run without a terminal. A place before a compaction is out
 * of `--resume`'s reach (it reads a journal from its last compaction on): the journal is cut there (chat/journalcut.ts).
 *
 * The chat reads the rewind's line (parse.ts `CutRec`) and drops what left — live and on every read anew.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import type { ChatItem } from '../../shared/api.js';
import { oneLine } from '../../shared/labels.js';
import { killChild } from '../../shared/kill.js';
import { claudeLaunch } from '../proc.js';
import { CLEAR_INPUT, CLEAR_PAUSE_MS, CLEAR_WRITES, ENTER, ESC, messageKey } from './input.js';

/** Why the server does not start a rewind: «что не так → что сделать». */
export const REWIND_RUNNING = 'Claude сейчас работает → дождись конца хода или останови его';
export const REWIND_STARTING = 'Claude Code ещё запускается → попробуй через несколько секунд';
export const REWIND_BUSY = 'сообщение или откат ещё идут в Claude Code → попробуй через пару секунд';
export const REWIND_GONE = 'этого сообщения уже нет в разговоре → выбери другое';
export const REWIND_NOT_HERE = 'сюда не откатить: это середина шага Claude или разговор до /clear → выбери сообщение рядом';
export const REWIND_FILES_CLAUDE = 'файлы возвращаются только к сообщению человека → откати без файлов';

/** How long `--rewind-files` may take: it resumes the conversation from the journal, no model call. */
export const REWIND_FILES_MS = 60_000;
/** Claude Code's switch of file checkpoints in a run without a terminal (`--rewind-files` is one). */
export const REWIND_FILES_ENV = { CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING: 'true' } as const;

export type FilesOutcome = { ok: true } | { ok: false; why: string };

export interface RewindFilesOptions {
  /** the session's folder */
  cwd: string;
  /** the conversation (`--resume` id) */
  conv: string;
  /** the person's message (its line's uuid): the files go back to their state before it */
  message: string;
  /** the environment of the run (the session's); REWIND_FILES_ENV goes over it */
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * Brings the files Claude changed after the person's message back (`claude --resume … --rewind-files …`): Claude Code
 * restores them from its checkpoints and exits. Never rejects; a failure says why in plain words.
 */
export function rewindFiles(o: RewindFilesOptions): Promise<FilesOutcome> {
  if (o.signal?.aborted) return Promise.resolve({ ok: false, why: 'откат отменён' });
  const timeoutMs = o.timeoutMs ?? REWIND_FILES_MS;
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = { ...(o.env ?? process.env), ...REWIND_FILES_ENV, QED_HOOK_SKIP: '1' };
    for (const k of ['CLAUDECODE', 'QED_PORT', 'QED_TASK', 'QED_SESSION']) delete env[k];
    let child: ChildProcess;
    try {
      const l = claudeLaunch(['--resume', o.conv, '--rewind-files', o.message], env);
      child = spawn(l.file, l.args, { cwd: o.cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ ok: false, why: `Claude Code не запустился: ${(e as Error)?.message ?? e}` });
      return;
    }
    let said = '';
    const take = (d: Buffer | string) => {
      said = (said + d.toString()).slice(-2000);
    };
    child.stdout?.on('data', take);
    child.stderr?.on('data', take);
    let done = false;
    const onAbort = () => {
      killChild(child);
      finish({ ok: false, why: 'откат отменён' });
    };
    const finish = (r: FilesOutcome) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      o.signal?.removeEventListener('abort', onAbort);
      resolve(r);
    };
    o.signal?.addEventListener('abort', onAbort, { once: true });
    if (o.signal?.aborted) {
      onAbort();
      return;
    }
    const timer = setTimeout(() => {
      killChild(child);
      finish({ ok: false, why: `Claude Code не вернул файлы за ${Math.max(1, Math.round(timeoutMs / 1000))} с` });
    }, timeoutMs);
    timer.unref?.();
    child.on('error', (e) => finish({ ok: false, why: `Claude Code не запустился: ${e.message}` }));
    child.on('close', (code) => {
      if (code === 0) finish({ ok: true });
      else finish({ ok: false, why: filesWhy(said) });
    });
  });
}

/** What Claude Code said when the files did not go back → in plain words. */
export function filesWhy(said: string): string {
  const s = oneLine(said.replace(/^Error:\s*/im, '')).slice(0, 200);
  if (/No file checkpoint found/i.test(s)) return 'Claude Code не хранит снимок файлов к этому сообщению';
  if (/not enabled/i.test(s)) return 'в Claude Code выключены снимки файлов';
  if (/is not a user message/i.test(s)) return 'Claude Code не нашёл этого сообщения в разговоре';
  return s ? `Claude Code: ${s}` : 'Claude Code вышел с ошибкой без объяснения';
}

// ---------- by keys (T-078) ----------

/** The list is open: its line under «Rewind» (with checkpoints — «the code and/or conversation»). */
export const LIST_RE = /Restore the .*to the point before/;
/** Nothing to go back to: the list opens with this alone. */
export const NOTHING_RE = /Nothing to rewind to yet/;
/** The confirmation after Enter on a message. */
export const CONFIRM_RE = /Confirm you want to restore/;
/** A numbered choice of the confirmation: `❯ 1. Restore conversation`. */
const CHOICE_RE = /^\s*(?:❯\s*)?(\d)\.\s+(.+?)\s*$/;
/** The row the cursor is on. */
const SELECTED_RE = /^\s*❯\s+(.*?)\s*$/;
export const CHOICE_CONVERSATION = 'Restore conversation';
export const CHOICE_BOTH = 'Restore code and conversation';

export const UP = '\x1b[A';
/** Two Esc on the idle prompt within Claude Code's 800 ms: the pause between them (50–700 ms opened it live). */
export const OPEN_GAP_MS = 120;
/** How long a key may take to show on the screen. */
export const SHOW_MS = 2_000;
/** How long ↑ may take to move the cursor: nothing moved by then — the top of the list. */
export const MOVE_MS = 800;
/** How long the window may take to close after the choice (the files restored: up to ~1.5 s live). */
export const CLOSE_MS = 4_000;
const POLL_MS = 40;
/** ↑ beyond the messages the chat counts (Claude Code may list a few the chat shows otherwise). */
const EXTRA_STEPS = 20;

/** The message to go back to, as the walk up the list finds it. */
export interface RewindTarget {
  /** its text as the chat has it (a command — `/name args`) */
  text: string;
  /** messages after it that read the same: the walk passes this many such rows first */
  same: number;
  /** messages from it to the end, it included: about the ↑ it takes */
  steps: number;
}

export type RewindOutcome = { ok: true; code: boolean } | { ok: false; why: string };

/** What the chat counts as rows of Claude Code's list: the person's messages, commands too, not those still queued. */
function rewindable(i: ChatItem): i is Extract<ChatItem, { kind: 'user' }> {
  return i.kind === 'user' && !i.queued;
}

/** The message `id` of the conversation as a target of the walk; undefined — not a message of the person there. */
export function rewindTarget(items: readonly ChatItem[], id: string): RewindTarget | undefined {
  const rows = items.filter(rewindable);
  const at = rows.findIndex((i) => i.id === id);
  if (at < 0) return undefined;
  const text = rows[at].text;
  const key = messageKey(text);
  const same = rows.slice(at + 1).filter((r) => messageKey(r.text) === key).length;
  return { text, same, steps: rows.length - at };
}

/**
 * The row the cursor is on is this message: the same text, or its start where Claude Code cut it («…», or a long one
 * at the edge); `Skill(name)` for a skill run as `/name …`; `! text` for a `!` command.
 */
export function sameRow(row: string, text: string): boolean {
  const cut = /…$/.test(row);
  const r = messageKey(row.replace(/…$/, ''));
  if (!r) return false;
  const whole = messageKey(text);
  const first = messageKey(text.split(/\r?\n/).find((l) => l.trim()) ?? '');
  const skill = /^Skill\(([^)]+)\)$/.exec(r);
  if (skill) return new RegExp(`^/${skill[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\s|$)`).test(whole);
  const bang = (s: string) => s.replace(/^!\s*/, '! ');
  for (const t of [whole, first].map(bang)) {
    if (t === bang(r)) return true;
    if ((cut || r.length >= 40) && t.startsWith(bang(r))) return true;
  }
  return false;
}

/** The text of the row the cursor is on, below the window's head; null — no such row on the screen. */
export function selectedRow(lines: readonly string[]): string | null {
  const head = lastIndex(lines, (l) => l.trim() === 'Rewind');
  const from = head >= 0 ? head : Math.max(0, lastIndex(lines, (l) => LIST_RE.test(l)) - 1);
  for (let i = lines.length - 1; i > from; i--) {
    const m = SELECTED_RE.exec(lines[i]);
    if (m) return m[1];
  }
  return null;
}

/** The numbered choices of the confirmation: label → digit. */
export function choices(lines: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  const from = lastIndex(lines, (l) => CONFIRM_RE.test(l));
  if (from < 0) return out;
  for (const l of lines.slice(from + 1)) {
    const m = CHOICE_RE.exec(l);
    if (m && !out.has(m[2])) out.set(m[2], m[1]);
  }
  return out;
}

function lastIndex(lines: readonly string[], ok: (l: string) => boolean): number {
  for (let i = lines.length - 1; i >= 0; i--) if (ok(lines[i])) return i;
  return -1;
}

const windowOpen = (text: string) => LIST_RE.test(text) || CONFIRM_RE.test(text) || NOTHING_RE.test(text);
/** The part of the screen under the window's head: it changes when the cursor moves, even between rows that read the same. */
const panel = (lines: readonly string[]) => lines.slice(Math.max(0, lastIndex(lines, (l) => l.trim() === 'Rewind'))).join('\n');

export interface RewindIo {
  /** keys into the session's terminal; false — the process is gone */
  write(data: string): boolean;
  /** the visible lines of its screen now; null — not readable */
  screen(): Promise<string[] | null>;
  /** null — the session takes keys now; else why not (asked before the first key) */
  check(): string | null;
  sleep?(ms: number): Promise<void>;
}

/**
 * Rewinds Claude Code's conversation to before `target`; with `files` the files Claude changed since go back too
 * (when there is anything to restore). Never throws; a failure says why in plain words, after Esc closed the window.
 */
export async function rewindInTerminal(io: RewindIo, target: RewindTarget, files: boolean): Promise<RewindOutcome> {
  const sleep = io.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const read = async () => (await io.screen()) ?? null;
  /** polls the screen until `ok` holds or `ms` pass; the last lines read (null — unreadable) */
  const wait = async (ok: (lines: string[]) => boolean, ms: number): Promise<{ lines: string[] | null; ok: boolean }> => {
    const until = Date.now() + ms;
    for (;;) {
      const lines = await read();
      if (lines && ok(lines)) return { lines, ok: true };
      if (!lines || Date.now() >= until) return { lines, ok: false };
      await sleep(POLL_MS);
    }
  };
  const key = (data: string) => {
    if (!io.write(data)) throw new Gone();
  };
  /** Esc until the window is gone (a confirmation goes back to the list, the list closes) */
  const close = async () => {
    for (let i = 0; i < 3; i++) {
      const lines = await read();
      if (!lines || !windowOpen(lines.join('\n'))) return;
      if (!io.write(ESC)) return;
      await wait((l) => !windowOpen(l.join('\n')), 600);
    }
  };
  const fail = async (why: string): Promise<RewindOutcome> => {
    await close();
    return { ok: false, why };
  };

  try {
    const start = await read();
    if (!start) return { ok: false, why: 'экран терминала Claude Code не читается → открой терминал и откати там (Esc Esc)' };
    const refused = io.check();
    if (refused) return { ok: false, why: refused };
    // the window left open in the terminal (its cursor anywhere): closed first, the walk starts from «(current)»
    if (windowOpen(start.join('\n'))) await close();
    // its input may hold text (a message put back, a draft typed in the terminal): two Esc would only clear it
    for (let i = 0; i < CLEAR_WRITES; i++) {
      key(CLEAR_INPUT);
      await sleep(CLEAR_PAUSE_MS);
    }
    key(ESC);
    await sleep(OPEN_GAP_MS);
    key(ESC);
    const opened = await wait((l) => LIST_RE.test(l.join('\n')) || NOTHING_RE.test(l.join('\n')), SHOW_MS);
    if (!opened.ok || !opened.lines) return await fail('окно отката Claude Code не открылось → открой терминал и откати там (Esc Esc)');
    if (NOTHING_RE.test(opened.lines.join('\n'))) return await fail('Claude Code пока нечего откатывать');

    // up the list, row by row, until the message (and as many rows reading the same after it) is passed
    let lines = (await read()) ?? [];
    let seen = 0;
    let found = false;
    for (let step = 0; step < target.steps + EXTRA_STEPS; step++) {
      const before = panel(lines);
      key(UP);
      const moved = await wait((l) => panel(l) !== before, MOVE_MS);
      if (!moved.ok || !moved.lines) break; // the top of the list
      lines = moved.lines;
      const row = selectedRow(lines);
      if (row !== null && sameRow(row, target.text)) {
        if (seen === target.same) {
          found = true;
          break;
        }
        seen++;
      }
    }
    if (!found) return await fail('сообщения нет в списке отката Claude Code → открой терминал и откати там (Esc Esc)');

    key(ENTER);
    const next = await wait((l) => CONFIRM_RE.test(l.join('\n')) || !windowOpen(l.join('\n')), SHOW_MS);
    if (!next.ok || !next.lines) return await fail('Claude Code не показал, что делать с сообщением → открой терминал и посмотри');
    // checkpoints off: Enter rewound at once
    if (!CONFIRM_RE.test(next.lines.join('\n'))) return { ok: true, code: false };
    const options = choices(next.lines);
    const both = files ? options.get(CHOICE_BOTH) : undefined;
    const digit = both ?? options.get(CHOICE_CONVERSATION);
    if (!digit) return await fail('у Claude Code нет выбора «Restore conversation» → открой терминал и откати там');
    key(digit);
    const done = await wait((l) => !windowOpen(l.join('\n')), CLOSE_MS);
    if (!done.ok) return await fail('Claude Code не закрыл окно отката → открой терминал и посмотри');
    return { ok: true, code: both !== undefined };
  } catch (e) {
    if (e instanceof Gone) return { ok: false, why: 'процесс Claude не запущен или уже вышел' };
    return await fail(`откат не прошёл: ${(e as Error)?.message ?? e}`);
  }
}

class Gone extends Error {}
