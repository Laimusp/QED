/**
 * server: the conclusions of ended chats (T-176). A chat without a task that ended — its tab closed, Claude Code exited,
 * it ended while the server was down — owes `qed chat-notes`: the command writes what the chat found out into the
 * memory of the project it concerns (src/context/chatnotes.ts). The server only picks such chats and runs the command,
 * one at a time: soon after a chat ends, at start, and every NOTES_SWEEP_MS — the same pass retries a write that
 * failed (a merge going in that project) and asks again about a chat continued since.
 * Which chat owes: a session file without a task (`.qed/sessions/<id>.json`), ended or crashed in the last
 * NOTES_WINDOW_MS, not live, with a journal; its state file (`.qed/sessions/notes/<id>.json`) missing, owing a write,
 * or behind the journal; fewer than NOTES_TRIES_MAX failed runs in a row, the next one NOTES_RETRY_MS × tries after
 * the last. The window keeps the first run after an update from asking about every past chat.
 * A chat on Codex (T-234): its journal is Codex's rollout of the session's thread (`codexRollout`); after «new
 * conversation» the thread and so the file change, and the state's `upto` (bytes of another file) no longer counts.
 * A chat on Antigravity (T-253): agy's transcript of the session's conversation (`agyTranscript`) — the same way.
 */
import fs from 'node:fs';
import path from 'node:path';
import { END_REASON_IDLE } from '../shared/api.js';
import { oneLine } from '../shared/labels.js';
import type { ChatNotesState, SessionFile } from '../shared/schema.js';
import { agyTranscript } from '../shared/agypaths.js';
import { codexRollout } from '../shared/journal.js';
import { chatNotesPath, listSessions } from '../shared/store.js';
import { journalFile, samePath } from './chat/paths.js';
import type { Runner } from './runner.js';

export const NOTES_WINDOW_MS = 24 * 3600_000;
export const NOTES_TRIES_MAX = 3;
export const NOTES_RETRY_MS = 10 * 60_000;
export const NOTES_SWEEP_MS = 15 * 60_000;
/** After a chat ends: Claude Code has written its last lines, the board has taken the tab away. */
export const NOTES_AFTER_END_MS = 5_000;
/** The first pass after the server starts: the board and the sessions it takes back come first. */
export const NOTES_FIRST_MS = 60_000;
/** One `qed chat-notes`: Claude reads the chat (up to 10 min), then the writes (a lock of a merge — up to minutes). */
export const NOTES_RUN_TIMEOUT_MS = 20 * 60_000;

export interface NotesCandidate {
  root: string;
  session: string;
  journal: string;
}

type StateView = Pick<ChatNotesState, 'upto' | 'pending' | 'tries' | 'at' | 'journal'>;

function readState(root: string, id: string): StateView | null {
  try {
    const o = JSON.parse(fs.readFileSync(chatNotesPath(root, id), 'utf8')) as Partial<ChatNotesState>;
    return {
      upto: typeof o.upto === 'number' ? o.upto : 0,
      ...(typeof o.journal === 'string' && o.journal ? { journal: o.journal } : {}),
      pending: Array.isArray(o.pending) ? o.pending : [],
      tries: typeof o.tries === 'number' ? o.tries : 0,
      at: typeof o.at === 'string' ? o.at : '',
    };
  } catch {
    return null;
  }
}

/** A chat without a task that ended in the window: the part of the rule that needs no journal. */
export function endedLately(s: SessionFile, now: number): boolean {
  if (s.task) return false;
  if (s.state !== 'ended' && s.state !== 'crashed') return false;
  if (s.end_reason === END_REASON_IDLE) return false;
  const ended = Date.parse(s.ended ?? s.updated ?? '');
  return Number.isFinite(ended) && now - ended <= NOTES_WINDOW_MS;
}

/**
 * The rule above for one chat: `size` — its journal's bytes, null when there is none; `journal` — that file: a state
 * that counted bytes of another one (a chat on Codex in a new thread) is behind it whatever its `upto`.
 */
export function owesNotes(s: SessionFile, state: StateView | null, size: number | null, now: number, journal?: string): boolean {
  if (!endedLately(s, now)) return false;
  if (!size) return false;
  if (!state) return true;
  const same = !state.journal || !journal || samePath(state.journal, journal);
  if (!state.pending.length && same && size <= state.upto) return false;
  if (state.tries >= NOTES_TRIES_MAX) return false;
  const last = Date.parse(state.at);
  return !(state.tries > 0 && Number.isFinite(last) && now - last < NOTES_RETRY_MS * state.tries);
}

/**
 * The file of a chat's conversation: Codex — the rollout of its thread, Antigravity — the transcript of its conversation
 * (T-253), Claude Code — its journal; null — none written.
 */
export function conversationFile(root: string, s: SessionFile, env?: NodeJS.ProcessEnv): string | null {
  if (s.agent === 'codex') return s.codex_thread ? codexRollout(s.codex_thread, env) : null;
  if (s.agent === 'antigravity') return s.agy_session ? agyTranscript(s.agy_session, env) : null;
  return journalFile(s.cwd || root, s.session_id, env);
}

/** The chats of `root` that owe their conclusions, the oldest end first. */
export function chatsOwingNotes(root: string, o: { now: number; live: (id: string) => boolean; env?: NodeJS.ProcessEnv }): NotesCandidate[] {
  const out: { c: NotesCandidate; ended: string }[] = [];
  for (const s of listSessions(root)) {
    if (s.task || o.live(s.session_id)) continue;
    // before looking for the file: finding a Codex thread's may read the folders of every day
    if (!endedLately(s, o.now)) continue;
    const journal = conversationFile(root, s, o.env);
    if (!journal) continue;
    let size: number | null = null;
    try {
      size = fs.statSync(journal).size;
    } catch {
      size = null;
    }
    if (owesNotes(s, readState(root, s.session_id), size, o.now, journal)) out.push({ c: { root, session: s.session_id, journal }, ended: s.ended ?? s.updated ?? '' });
  }
  return out.sort((a, b) => (a.ended < b.ended ? -1 : a.ended > b.ended ? 1 : 0)).map((x) => x.c);
}

/** What one run reports (`qed chat-notes --json`). */
export interface NotesReport {
  root: string;
  session: string;
  title: string;
  /** per project: the lines written */
  saved: { root: string; name: string; lines: string[] }[];
  /** the run failed or owes a write — why, in words */
  error?: string;
  /** it failed for the last time: no more tries for this chat (the board says so once) */
  final?: boolean;
}

/** The JSON line of `qed chat-notes --json`; null — the run printed none (it fell before its answer). */
export function parseReport(c: NotesCandidate, stdout: string): NotesReport | null {
  for (const line of stdout.split(/\r?\n/).reverse()) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try {
      const o = JSON.parse(t) as { ok?: boolean; title?: unknown; saved?: unknown; pending?: unknown; error?: unknown };
      const saved = Array.isArray(o.saved)
        ? (o.saved as Array<Record<string, unknown>>)
            .filter((s) => typeof s?.root === 'string' && Array.isArray(s.lines))
            .map((s) => ({ root: s.root as string, name: typeof s.name === 'string' ? s.name : path.basename(s.root as string), lines: (s.lines as unknown[]).filter((l): l is string => typeof l === 'string') }))
        : [];
      const pending = Array.isArray(o.pending) ? (o.pending as Array<Record<string, unknown>>).map((p) => `${String(p?.name ?? '')}: ${String(p?.error ?? '')}`) : [];
      const error = o.ok === false ? String(o.error ?? 'не удалось') : pending.length ? `не записано — ${pending.join('; ')}` : undefined;
      return { root: c.root, session: c.session, title: typeof o.title === 'string' ? o.title : '', saved, ...(error ? { error } : {}) };
    } catch {
      continue;
    }
  }
  return null;
}

export interface ChatNotesQueueOptions {
  runner: Runner;
  /** the projects to look in: the open one, the recent ones, those of the sessions this server runs */
  roots: () => string[];
  /** a session the server runs right now (its file may still say ended — a chat continued a moment ago) */
  live: (id: string) => boolean;
  log: (line: string) => void;
  /** a run that wrote lines or failed */
  told: (r: NotesReport) => void;
  /** the board sleeps at the Claude limit (T-101): no run now — it would fail and use up a try */
  paused?: () => boolean;
  title?: (candidate: NotesCandidate) => Promise<string>;
  runEnv?: () => NodeJS.ProcessEnv;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
}

/** Runs `qed chat-notes` for the chats that owe it, one at a time; nothing until `start()` (tests, `qed serve` starts it). */
export class ChatNotesQueue {
  private timer: NodeJS.Timeout | null = null;
  private interval: NodeJS.Timeout | null = null;
  private running = false;
  private again = false;
  private on = false;
  /** failed runs that left no state file (a broken config, a crash before the answer): counted here instead */
  private readonly failures = new Map<string, number>();

  constructor(private readonly o: ChatNotesQueueOptions) {}

  get started(): boolean {
    return this.on;
  }

  start(sweepMs = NOTES_SWEEP_MS, firstMs = NOTES_FIRST_MS): void {
    if (this.on) return;
    this.on = true;
    this.interval = setInterval(() => this.soon(0), sweepMs);
    this.interval.unref?.();
    this.soon(firstMs);
  }

  /** A pass in `ms` (a chat just ended); one already planned sooner stays. */
  soon(ms = NOTES_AFTER_END_MS): void {
    if (!this.on) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.sweep();
    }, ms);
    this.timer.unref?.();
  }

  stop(): void {
    this.on = false;
    if (this.timer) clearTimeout(this.timer);
    if (this.interval) clearInterval(this.interval);
    this.timer = null;
    this.interval = null;
  }

  /** One pass over every project; a pass asked for while one runs follows it. */
  async sweep(): Promise<void> {
    if (this.running) {
      this.again = true;
      return;
    }
    if (this.o.paused?.()) return; // the next pass (a chat ending, the interval) looks again
    this.running = true;
    try {
      const roots: string[] = [];
      for (const r of this.o.roots()) if (r && !roots.some((x) => samePath(x, r)) && fs.existsSync(r)) roots.push(r);
      for (const root of roots) {
        let list: NotesCandidate[] = [];
        try {
          list = chatsOwingNotes(root, { now: (this.o.now ?? Date.now)(), live: this.o.live, env: this.o.env });
        } catch (e) {
          this.o.log(`выводы чатов ${path.basename(root)}: чаты не прочитаны — ${(e as Error).message}`);
          continue;
        }
        for (const c of list) {
          if (!this.on) return;
          // the session may have come back to life between the listing and now (a chat continued)
          if (this.o.live(c.session) || this.o.paused?.()) continue;
          if ((this.failures.get(c.session) ?? 0) >= NOTES_TRIES_MAX) continue;
          const title = await this.o.title?.(c);
          if (this.o.live(c.session) || this.o.paused?.()) continue;
          const r = await this.o.runner.run(['chat-notes', c.session, '--repo', c.root, '--journal', c.journal, '--json', ...(title ? [`--title=${title}`] : [])], { cwd: c.root, timeoutMs: NOTES_RUN_TIMEOUT_MS, env: this.o.runEnv?.() });
          const report = parseReport(c, r.stdout) ?? { root: c.root, session: c.session, title: '', saved: [], error: oneLine(r.stderr || r.stdout).slice(-300) || `код выхода ${r.code}` };
          if (r.code !== 0 && !report.error) report.error = oneLine(r.stderr).slice(-300) || `код выхода ${r.code}`;
          if (report.error) {
            const st = readState(c.root, c.session);
            const n = st ? st.tries : (this.failures.get(c.session) ?? 0) + 1;
            if (!st) this.failures.set(c.session, n);
            report.final = n >= NOTES_TRIES_MAX;
          } else this.failures.delete(c.session);
          const lines = report.saved.reduce((n, s) => n + s.lines.length, 0);
          if (report.error) this.o.log(`выводы чата ${c.session} (${path.basename(c.root)}): ${report.error}`);
          else this.o.log(`выводы чата ${c.session} (${path.basename(c.root)}): ${lines ? `строк записано: ${lines}` : 'важного нет'}`);
          if (lines || report.error) this.o.told(report);
        }
      }
    } catch (e) {
      this.o.log(`выводы чатов: проход упал — ${(e as Error).message}`);
    } finally {
      this.running = false;
      if (this.again && this.on) {
        this.again = false;
        this.soon();
      }
    }
  }
}
