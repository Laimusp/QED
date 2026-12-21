/**
 * Where Claude Code keeps the journal of a session (T-053): `<Claude folder>/projects/<folder key>/<session id>.jsonl`.
 * The Claude folder: QED_CLAUDE_HOME → CLAUDE_CONFIG_DIR → ~/.claude (the limits read their login from there too). The
 * key of a folder is Claude Code's own (2.1.310, read from its code): the absolute path with every character outside
 * [A-Za-z0-9] turned into `-` (`C:\Users\dev\qed\.qed\wt\T-053` → `C--Users-dev-qed--qed-wt-T-053`); a key longer
 * than 200 characters keeps its first 200 and gets `-<hash of the path, base 36>`. This is a first guess only: every
 * hook of the session brings `transcript_path`, and that one wins (server/chat/hub.ts).
 * Shared since T-176: the server opens chats by it, `qed chat-notes` reads the journal of an ended chat.
 * A chat on Codex (T-234) has Codex's file of its thread instead (`codexRollout` below): the server picks the chats
 * that owe their conclusions by it, `qed chat-notes` reads it.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** Claude Code's own folder: QED_CLAUDE_HOME (tests) → CLAUDE_CONFIG_DIR → ~/.claude. */
export function claudeHome(env: NodeJS.ProcessEnv = process.env): string {
  return path.resolve(env.QED_CLAUDE_HOME || env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'));
}

/** Longer keys are cut and get a hash (Claude Code's limit). */
export const PROJECT_KEY_MAX = 200;

/** Claude Code's hash of a string for long keys: `h = h * 31 + code unit`, 32-bit (Java's `String.hashCode`). */
export function stringHash(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  return h;
}

/** The folder of a working folder's sessions under `projects/`. */
export function projectKey(cwd: string): string {
  const abs = path.resolve(cwd);
  const key = abs.replace(/[^a-zA-Z0-9]/g, '-');
  if (key.length <= PROJECT_KEY_MAX) return key;
  return `${key.slice(0, PROJECT_KEY_MAX)}-${Math.abs(stringHash(abs)).toString(36)}`;
}

/** The journal Claude Code writes for session `sessionId` started in `cwd`. */
export function journalFile(cwd: string, sessionId: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(claudeHome(env), 'projects', projectKey(cwd), `${sessionId}.jsonl`);
}

// ---------- Codex (T-229, T-234) ----------------------------------------------------------------

/** Codex's own folder: CODEX_HOME → ~/.codex. */
export function codexHome(env: NodeJS.ProcessEnv = process.env): string {
  return path.resolve(env.CODEX_HOME || path.join(os.homedir(), '.codex'));
}

const THREAD_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY_MS = 24 * 3600_000;

/** `rollout-<time>-<thread>.jsonl`, or `rollout-<time>-<parent>_<thread>.jsonl` (a thread forked off another one). */
function rolloutIn(dir: string, thread: string): string | null {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  const ends = [`-${thread}.jsonl`, `_${thread}.jsonl`];
  const name = names.find((n) => n.startsWith('rollout-') && ends.some((e) => n.toLowerCase().endsWith(e)));
  return name ? path.join(dir, name) : null;
}

/** Every folder under `dir` down to `depth` levels, `dir` first; unreadable ones skipped. */
function foldersUnder(dir: string, depth: number): string[] {
  const out = [dir];
  if (depth <= 0) return out;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) if (e.isDirectory()) out.push(...foldersUnder(path.join(dir, e.name), depth - 1));
  return out;
}

/** Strips Windows extended-length prefixes (`\\?\C:\...` → `C:\...`, `\\?\UNC\host\share` → `\\host\share`). */
export function stripWinExtended(p: string): string {
  if (process.platform !== 'win32') return p;
  if (/^\\\\\?\\UNC\\/i.test(p)) return `\\\\${p.slice(8)}`;
  return p.startsWith('\\\\?\\') ? p.slice(4) : p;
}

/** Finds the highest-numbered Codex SQLite DB (`state_<N>.sqlite`, `thread_history_<N>.sqlite`) in `home`. */
export function findCodexStateDb(home: string, prefix = 'state'): string | null {
  let entries: string[];
  try {
    entries = fs.readdirSync(home);
  } catch {
    return null;
  }
  const re = new RegExp(`^${prefix}_(\\d+)\\.sqlite$`, 'i');
  let best: { n: number; file: string } | null = null;
  for (const name of entries) {
    const m = re.exec(name);
    if (!m) continue;
    const n = Number(m[1]);
    if (!best || n > best.n) best = { n, file: path.join(home, name) };
  }
  return best?.file ?? null;
}

/**
 * Reads the active `threads.rollout_path` for `thread` from Codex's `state_<N>.sqlite`:
 * - `string`: verified existing active rollout path;
 * - `null`: no `state_*.sqlite` exists or this thread has no row (safe to use filesystem lookup);
 * - `undefined`: SQLite error OR DB points to a missing rollout file (Z1 — caller MUST NOT fall back to a stale root file!).
 */
function codexActiveRolloutFromDb(home: string, thread: string): string | null | undefined {
  const dbPath = findCodexStateDb(home, 'state');
  if (!dbPath) return null;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 2000');
    const row = (db.prepare('SELECT rollout_path FROM threads WHERE id = ?').get(thread) ??
      db.prepare('SELECT rollout_path FROM threads WHERE id = ?').get(thread.toLowerCase())) as { rollout_path?: unknown } | undefined;
    if (!row) return null;
    if (typeof row.rollout_path !== 'string' || !row.rollout_path) return undefined;
    const clean = stripWinExtended(row.rollout_path);
    return fs.existsSync(clean) ? clean : undefined;
  } catch {
    return undefined;
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }
}

/** Reads `session_meta.payload.id` from the first line of a rollout file (bounded read); '' when unreadable. */
function rolloutMetaThreadId(file: string): string {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.allocUnsafe(64 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    if (n <= 0) return '';
    const nl = buf.indexOf(0x0a, 0);
    const slice = nl >= 0 && nl < n ? buf.subarray(0, nl) : buf.subarray(0, n);
    const rec = JSON.parse(slice.toString('utf8').trim()) as { type?: unknown; payload?: { id?: unknown } };
    return rec.type === 'session_meta' && typeof rec.payload?.id === 'string' ? rec.payload.id.toLowerCase() : '';
  } catch {
    return '';
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

/** True when `dir` holds a revert/cut branch file (`rollout-...-<thread>_<branch>.jsonl`) belonging to the SAME `thread` (not a forked thread). */
function hasSameThreadBranchIn(dir: string, thread: string): boolean {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return false;
  }
  const lowId = thread.toLowerCase();
  const markers = [`-${lowId}_`, `_${lowId}_`];
  for (const name of names) {
    const low = name.toLowerCase();
    if (!low.startsWith('rollout-') || !low.endsWith('.jsonl') || !markers.some((m) => low.includes(m))) continue;
    if (rolloutMetaThreadId(path.join(dir, name)) === lowId) return true;
  }
  return false;
}

/** True when ANY date folder under `<home>/sessions/` or `<home>/archived_sessions/` holds a branch file of `thread` (Ж1). */
function hasCodexBranches(home: string, thread: string): boolean {
  for (const dir of [...foldersUnder(path.join(home, 'sessions'), 3), ...foldersUnder(path.join(home, 'archived_sessions'), 3)]) {
    if (hasSameThreadBranchIn(dir, thread)) return true;
  }
  return false;
}

/**
 * Finds the exact physical rollout segment file for `segmentId` (`-<id>.jsonl` or `_<id>.jsonl`) under `sessions/` or
 * `archived_sessions/`, without consulting `state_*.sqlite`. Use this when walking `history_base` chains so a parent
 * segment lookup never loops back to the active rewound branch (T-326).
 */
export function codexRolloutSegment(segmentId: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!THREAD_ID_RE.test(segmentId)) return null;
  const home = codexHome(env);
  const id = segmentId.toLowerCase();
  const sessions = path.join(home, 'sessions');
  const ms = parseInt(segmentId.replace(/-/g, '').slice(0, 12), 16);
  if (Number.isFinite(ms) && ms > Date.UTC(2020, 0, 1) && ms < Date.UTC(2200, 0, 1)) {
    for (const d of [ms, ms - DAY_MS, ms + DAY_MS]) {
      const t = new Date(d);
      const day = path.join(sessions, String(t.getFullYear()), String(t.getMonth() + 1).padStart(2, '0'), String(t.getDate()).padStart(2, '0'));
      const hit = rolloutIn(day, id);
      if (hit) return hit;
    }
  }
  for (const dir of [...foldersUnder(sessions, 3), ...foldersUnder(path.join(home, 'archived_sessions'), 3)]) {
    const hit = rolloutIn(dir, id);
    if (hit) return hit;
  }
  return null;
}

/**
 * The active rollout file of Codex thread `thread` (codex-cli 0.154–0.177+, T-234, T-326, Z1):
 * checks Codex's `state_<N>.sqlite` (`threads.rollout_path`) first so reverted/rewound paginated branches
 * (`rollout-...-<thread>_<branch>.jsonl`) win over the original pre-rewind root file; refuses to fall back to a stale
 * root file when SQLite errors, points to a missing branch, or same-thread branch files exist without a DB row.
 */
export function codexRollout(thread: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!THREAD_ID_RE.test(thread)) return null;
  const home = codexHome(env);
  const active = codexActiveRolloutFromDb(home, thread);
  if (active === undefined) return null;
  if (typeof active === 'string') return active;
  const seg = codexRolloutSegment(thread, env);
  if (!seg) return null;
  if (hasCodexBranches(home, thread)) return null;
  return seg;
}
