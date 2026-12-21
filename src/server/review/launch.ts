/**
 * Second opinion (T-072): running Codex, Antigravity and Claude on the snapshot, each with its time limit
 * (REVIEW_TIMEOUT_MS) — then its process tree is killed.
 *
 * Codex: `codex exec --json -o <ответ> --skip-git-repo-check -s read-only -c approval_policy=never
 *   -c mcp_servers.<имя>.enabled=false … -` in the snapshot folder, the task through stdin. Read-only by default (T-185):
 *   Codex 0.154 reads files in its Windows sandbox and is refused writes (checked 04.11.2026 with `codex sandbox`; on
 *   26.10 it read nothing — D-2026-10-26-T070); `-s danger-full-access` only when the person switched it on
 *   (`helpers.codex.full_access`). The snapshot is no git and has no way back into the project but an absolute path —
 *   the run is checked afterwards (`projectSignature`). The owner's MCP
 *   servers are switched off one by one (`codex mcp list --json`: a `mcp_servers={}` override only merges into the
 *   config, measured 26.10 on 0.154): a review must not call other models. Model and effort — its own config.toml.
 * Antigravity: `agy -p "<короткий ASCII>" --mode plan --model <явно> --output-format json --print-timeout <с>` in the
 *   snapshot folder with a profile folder of its own (USERPROFILE/HOME = ~/.qed/agy-profile, as the owner's MCP wrapper:
 *   no fight for the lock of an interactive agy); plan mode reads files, and in print mode a command or a write is
 *   soft-denied and the run ends with no answer (measured on 1.4.7: `denied_actions`) — the request says «file tools
 *   only»; `--disable-slash-commands` must not be passed — it turns plan mode off.
 *   The JSON line on stdout carries `response` (1.4.7 through a pipe and the shell: 2 of 2); a failed run exits 0 as
 *   well, with `status: "ERROR"`, `error` and `finished_reason` there and `AGY_ERROR: {…}` on stderr (1.5.3, T-218).
 *   `--log-file` (in the folder next to the snapshot) is agy's own log: its retries of a request Google refused for
 *   want of capacity (503) are read from it while it runs (`watchAgyLog`).
 * Claude (T-241): `claude -p --output-format json --permission-mode default --disallowedTools Bash,Edit,Write,…
 *   --strict-mcp-config [--model <m>]` in the snapshot folder, the task through stdin — a clean Claude Code that sees
 *   only the snapshot: it reads and searches files, and is refused commands and writes by Claude Code itself (a denied
 *   tool stays denied in any permission mode, the owner's bypass included); no MCP server of the owner (a review must not
 *   call other models); QED's hooks off (`QED_HOOK_SKIP`): the run is no session of the task. The answer — `result` of
 *   the JSON object it prints at the end.
 * On Windows the bare names go through the shell (`codex.cmd`, the owner's `agy.bat` with its proxy): the command line
 * is built here from short ASCII words only (Node joins `shell: true` arguments unquoted); the long text — stdin or the
 * task file. The env carries no QED_* (a `qed` the models might run would take the task for its own) and no Claude Code
 * session variables.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { HelperId } from '../../shared/api.js';
import { REVIEW_TIMEOUT_MS } from '../../shared/api.js';
import { qedHome } from '../../shared/settings.js';
import { claudeSpawn, helperCommand } from '../../shared/self.js';
import { agyRunEnv } from '../agy/env.js';
import { killChild } from '../proc.js';
import { CAPACITY_RE } from './answer.js';

export interface ProcResult {
  /** exit code; null — killed or never started */
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** the program did not start (ENOENT …) */
  spawnError?: string;
  /** stopped by `signal` before it ended (its tree killed) */
  aborted?: boolean;
  ms: number;
}

export interface ProcOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  input?: string;
  timeoutMs: number;
  /** the pid as soon as it runs (the state file shows it) */
  onPid?: (pid: number) => void;
  /** every line of stdout as it comes (Codex's events go to the log file) */
  onLine?: (line: string) => void;
  /** how much of stdout/stderr is kept in memory (the tail) */
  keepChars?: number;
  /** aborted — the program's tree is killed and the result says `aborted` (agy with no capacity at Google, T-218) */
  signal?: AbortSignal;
}

const KEEP_CHARS = 512 * 1024;

/**
 * The models' processes running now: `qed review --run` stopped by a signal (POSIX `--stop`) takes them along. The
 * processes, not their pids: one Node has seen exit is killed no more — its pid may name another process (T-198).
 */
const live = new Set<ChildProcess>();

/** Kills the trees of every model process this one started (they run in groups of their own on POSIX). */
export function killHelperProcesses(): void {
  for (const c of live) killChild(c);
  live.clear();
}

/** The env of a model's program: no QED_* and no variables of a Claude Code session. */
export function helperEnv(base: NodeJS.ProcessEnv = process.env, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (/^QED_/i.test(k) || /^CLAUDE_?CODE/i.test(k) || /^CLAUDECODE$/i.test(k)) continue;
    env[k] = v;
  }
  return { ...env, ...extra };
}

/** A word for the shell's command line: short ASCII with no quotes or shell characters; with spaces — in quotes. */
const SAFE_WORD_RE = /^[A-Za-z0-9_.,:;=/\\@+'-]+$/;
const SAFE_PHRASE_RE = /^[A-Za-z0-9 _.,:;=/\\@+'()-]+$/;
export function shellWord(s: string): string {
  if (SAFE_WORD_RE.test(s)) return s;
  if (SAFE_PHRASE_RE.test(s)) return `"${s}"`;
  throw new Error(`аргумент для оболочки с недопустимыми знаками: ${s.slice(0, 60)}`);
}

/** A program path for the shell: quoted when it has spaces; quotes and shell characters refused. */
function shellProgram(cmd: string): string {
  if (/["%!^&|<>]/.test(cmd)) throw new Error(`путь к программе с недопустимыми знаками: ${cmd}`);
  return /\s/.test(cmd) ? `"${cmd}"` : cmd;
}

/** Runs `id`'s program (helperCommand) with `args`; never rejects. */
export function runHelperProcess(id: HelperId, args: string[], o: ProcOptions): Promise<ProcResult> {
  const { cmd, pre, shell } = helperCommand(id);
  const t0 = Date.now();
  const keep = o.keepChars ?? KEEP_CHARS;
  return new Promise<ProcResult>((resolve) => {
    let stdout = '';
    let stderr = '';
    let rest = '';
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let child: ReturnType<typeof spawn>;
    const onAbort = () => {
      if (settled || timedOut) return;
      aborted = true;
      if (child) killChild(child);
    };
    const finish = (code: number | null, spawnError?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      o.signal?.removeEventListener('abort', onAbort);
      if (child) live.delete(child);
      if (rest && o.onLine) o.onLine(rest);
      resolve({ code, stdout, stderr, timedOut, ms: Date.now() - t0, ...(spawnError ? { spawnError } : {}), ...(aborted ? { aborted } : {}) });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killChild(child);
    }, o.timeoutMs);
    try {
      const common = { cwd: o.cwd, env: o.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32' };
      if (shell && id === 'claude') {
        const l = claudeSpawn(args, o.env);
        child = spawn(l.file, l.args, { ...common, shell: l.shell });
      } else {
        child = shell ? spawn([shellProgram(cmd), ...pre.map(shellWord), ...args.map(shellWord)].join(' '), { ...common, shell: true }) : spawn(cmd, [...pre, ...args], common);
      }
    } catch (e) {
      finish(null, (e as Error).message);
      return;
    }
    const pid = child.pid;
    if (pid) {
      live.add(child);
      o.onPid?.(pid);
    }
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (d: string) => {
      stdout = (stdout + d).slice(-keep);
      if (!o.onLine) return;
      const parts = (rest + d).split('\n');
      rest = parts.pop() ?? '';
      for (const p of parts) o.onLine(p.replace(/\r$/, ''));
    });
    child.stderr?.on('data', (d: string) => {
      stderr = (stderr + d).slice(-keep);
    });
    child.stdin?.on('error', () => undefined); // the program exited before reading all of it: its exit tells why
    child.on('error', (e) => finish(null, e.message));
    child.on('close', (code) => finish(timedOut || aborted ? null : code));
    child.stdin?.end(o.input ?? '');
    if (o.signal?.aborted) onAbort();
    else o.signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// ---------- Codex ----------------------------------------------------------------------------

/** Names of the MCP servers in Codex's config (`codex mcp list --json`); [] when it cannot tell. Only bare TOML keys. */
export function codexMcpServers(env: NodeJS.ProcessEnv = helperEnv()): string[] {
  const { cmd, pre, shell } = helperCommand('codex');
  const args = [...pre, 'mcp', 'list', '--json'];
  const r = shell
    ? spawnSync([shellProgram(cmd), ...args.map(shellWord)].join(' '), { shell: true, env, encoding: 'utf8', windowsHide: true, timeout: 20_000 })
    : spawnSync(cmd, args, { env, encoding: 'utf8', windowsHide: true, timeout: 20_000 });
  if (r.status !== 0) return [];
  try {
    const list = JSON.parse(String(r.stdout ?? '')) as unknown;
    if (!Array.isArray(list)) return [];
    return list
      .map((x) => (x && typeof x === 'object' ? (x as { name?: unknown }).name : null))
      .filter((n): n is string => typeof n === 'string' && /^[A-Za-z0-9_-]+$/.test(n));
  } catch {
    return [];
  }
}

/**
 * The arguments of `codex exec`; `answerRel` — the last message's file relative to the snapshot (ASCII). `fullAccess` —
 * the person's choice in «Настройки» → «Второе мнение» (`helpers.codex.full_access`); else Codex only reads (T-185, N8).
 */
export function codexArgs(answerRel: string, mcp: readonly string[], fullAccess = false, pick: { model?: string | null; effort?: string | null } = {}): string[] {
  return [
    'exec',
    '--json',
    '-o',
    answerRel,
    '--skip-git-repo-check',
    '-s',
    fullAccess ? 'danger-full-access' : 'read-only',
    '-c',
    'approval_policy=never',
    ...mcp.flatMap((n) => ['-c', `mcp_servers.${n}.enabled=false`]),
    // the model and the level chosen in «Второе мнение» (T-243); none — Codex's config.toml decides
    ...(pick.model ? ['-m', pick.model] : []),
    ...(pick.effort ? ['-c', `model_reasoning_effort=${pick.effort}`] : []),
    '-',
  ];
}

// ---------- Claude (T-241) ----------------------------------------------------------------------

/** The strict read-only tool allowlist for Claude in the second opinion (T-279 K3). */
export const CLAUDE_REVIEW_TOOLS = 'Read,Glob,Grep';
/** Disables repo/user hooks and custom output styles during the review run (T-279 K3). */
export const CLAUDE_REVIEW_SETTINGS = JSON.stringify({ disableAllHooks: true, outputStyle: 'default' });

/**
 * The arguments of `claude -p` of the review; `model` — `helpers.claude.model` (null — Claude Code's default), `effort` —
 * `helpers.claude.effort` (T-243; null — Claude Code's own; the run's environment carries it too, `claudeReviewEnv`).
 */
export function claudeReviewArgs(model: string | null, effort: string | null = null): string[] {
  return [
    '-p',
    '--output-format',
    'json',
    '--permission-mode',
    'default',
    '--tools',
    CLAUDE_REVIEW_TOOLS,
    '--allowedTools',
    CLAUDE_REVIEW_TOOLS,
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--settings',
    CLAUDE_REVIEW_SETTINGS,
    '--no-session-persistence',
    ...(effort ? ['--effort', effort] : []),
    ...(model ? ['--model', model] : []),
  ];
}

/**
 * The level in the environment as well (T-243): Claude Code ranks `CLAUDE_CODE_EFFORT_LEVEL` above `--effort`, and the
 * owner's Windows pins it to max (checked on 2.1.309, `qed link`) — a flag alone would lose to it.
 */
export function claudeReviewEnv(effort: string | null): Record<string, string> {
  return effort ? { CLAUDE_CODE_EFFORT_LEVEL: effort } : {};
}

export interface ClaudeOutput {
  /** the model's text; '' — none */
  result: string;
  /** Claude Code says the run failed (`is_error`): `result` is its error then */
  isError: boolean;
}

/** The JSON object `claude -p --output-format json` prints at the end (`type: "result"`); null — none. */
export function parseClaudeOutput(stdout: string): ClaudeOutput | null {
  const pick = (v: unknown): ClaudeOutput | null => {
    if (!v || typeof v !== 'object' || Array.isArray(v) || (v as { type?: unknown }).type !== 'result') return null;
    const o = v as { result?: unknown; is_error?: unknown };
    return { result: typeof o.result === 'string' ? o.result : '', isError: o.is_error === true };
  };
  const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith('{'));
  for (const l of lines.reverse()) {
    try {
      const r = pick(JSON.parse(l));
      if (r) return r;
    } catch {
      /* not the result line */
    }
  }
  try {
    return pick(JSON.parse(stdout.trim()));
  } catch {
    return null;
  }
}

// ---------- Antigravity ------------------------------------------------------------------------

/**
 * The short request on agy's command line: the task is in the file at the root of the snapshot. «File tools only»: in
 * print mode agy soft-denies a terminal command (it needs a confirmation nobody can give) and ends the run with an
 * empty answer — measured 26.10 on 1.4.7: the request without these words gave nothing twice, with them a full answer.
 */
export const AGY_PROMPT =
  "Read the file .qed-review.md in this folder (UTF-8): it is your whole task. Use only your file tools (view a file, search, list a folder): terminal commands are blocked here and end the session. Reply with the answer itself in the format the file sets - in Russian, as text. Do not make a plan, answer right away. Do not change any file.";
/** The second try after an empty answer (a command was denied) or a plan instead of findings. */
export const AGY_PROMPT_AGAIN =
  "Read the file .qed-review.md in this folder (UTF-8) and reply right now with the findings in its format, ending with the verdict line the file asks for. Never run a terminal command: it is blocked and ends the session with no answer - read files with your file tools only. A plan is not an answer: give the findings. Do not change any file.";

/** agy's own print limit: below ours, so it returns what it has before the tree is killed. */
export function agyPrintTimeoutSec(limitMs: number = REVIEW_TIMEOUT_MS.antigravity): number {
  return Math.max(30, Math.floor(limitMs / 1000) - 60);
}

/** `logFile` — agy's own log (`--log-file`, relative to the snapshot: short ASCII): its retries are read as they come. */
export function agyArgs(prompt: string, model: string | undefined, limitMs: number, logFile?: string): string[] {
  return [
    '-p',
    prompt,
    '--mode',
    'plan',
    ...(model ? ['--model', model] : []),
    '--output-format',
    'json',
    '--print-timeout',
    `${agyPrintTimeoutSec(limitMs)}s`,
    ...(logFile ? ['--log-file', logFile] : []),
  ];
}

/** An agy that knows no `--log-file` (older than 1.5.3, where it is checked): it is run again without it. */
export const AGY_NO_LOG_FLAG_RE = /flag provided but not defined:\s*-+log-file|unknown (?:flag|option):?\s*-+log-file/i;

/** `~/.qed/agy-profile`: agy's home for QED's runs (its own lock and state; the login is the system's). */
export function agyProfileDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(qedHome(env), 'agy-profile');
}

/** env of an agy run of the review: its own profile, no self-update and the way to Google of the user (agy/env.ts `agyRunEnv`). */
export function agyEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const profile = agyProfileDir(env);
  fs.mkdirSync(profile, { recursive: true });
  return helperEnv(agyRunEnv(env), { USERPROFILE: profile, HOME: profile });
}

export interface AgyOutput {
  /** the model's text; '' — none */
  response: string;
  /** `status` of the JSON line (SUCCESS, ERROR …); '' — no JSON line */
  status: string;
  /** what agy denied in plan mode (a write, a command) */
  denied: string[];
  /** agy's print limit fired: the text may be cut off */
  partial: boolean;
  /** what went wrong as agy tells it: `error` of the JSON line, else `short_error` of AGY_ERROR; '' — nothing */
  error: string;
  /** why the turn ended: `finished_reason` of the JSON line, else `reason` of AGY_ERROR (print_timeout, error …); '' — not told */
  finished: string;
  /** `status` of AGY_ERROR (UNAVAILABLE, DEADLINE_EXCEEDED …); '' — none */
  errorStatus: string;
  /** `error_code` of AGY_ERROR (503 …); null — none */
  errorCode: number | null;
}

const str = (v: unknown) => (typeof v === 'string' ? v : '');

/**
 * agy's last line on stderr when a run fails (1.5.3): `AGY_ERROR: {"short_error":…,"status":"UNAVAILABLE",
 * "error_code":503,"retryable":true}` or `{…,"status":"DEADLINE_EXCEEDED","reason":"print_timeout"}`; null — none.
 */
function agyErrorLine(stderr: string): Record<string, unknown> | null {
  const m = /^AGY_ERROR:\s*(\{.*\})\s*$/m.exec(stderr);
  if (!m) return null;
  try {
    const j = JSON.parse(m[1]) as unknown;
    return j && typeof j === 'object' && !Array.isArray(j) ? (j as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * agy's `--output-format json` line; no JSON — the plain text of stdout as the answer. A failed run exits 0 too
 * (1.5.3: `status: "ERROR"`, `response: ""`, `error`, `finished_reason`) — the error is in `error` and `finished`.
 */
export function parseAgyOutput(stdout: string, stderr: string): AgyOutput {
  const ae = agyErrorLine(stderr);
  const fromStderr = {
    error: str(ae?.short_error),
    finished: str(ae?.reason),
    errorStatus: str(ae?.status),
    errorCode: typeof ae?.error_code === 'number' ? ae.error_code : null,
  };
  const timeoutWords = /print timeout after|timeout waiting for response|print mode: timed out after/i.test(stderr);
  const lines = stdout.split(/\r?\n/).filter((l) => l.trim());
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i].trim();
    if (!l.startsWith('{')) continue;
    try {
      const j = JSON.parse(l) as { response?: unknown; status?: unknown; denied_actions?: unknown; error?: unknown; finished_reason?: unknown };
      if (j && typeof j === 'object' && ('response' in j || 'status' in j)) {
        const denied = Array.isArray(j.denied_actions) ? j.denied_actions.map((d) => String((d as { action?: unknown })?.action ?? '')).filter(Boolean) : [];
        const finished = str(j.finished_reason) || fromStderr.finished;
        return {
          response: str(j.response),
          status: str(j.status),
          denied,
          partial: timeoutWords || finished === 'print_timeout',
          ...fromStderr,
          error: str(j.error) || fromStderr.error,
          finished,
        };
      }
    } catch {
      /* not the result line */
    }
  }
  return { response: stdout.trim(), status: '', denied: [], partial: timeoutWords || fromStderr.finished === 'print_timeout', ...fromStderr };
}

// ---------- agy's own log: its retries as they come (T-218) ------------------------------------

/** A refused request agy tries again: `Run: attempt 5 failed (UNAVAILABLE (code 503): No capacity …), retrying in 29.6s`. */
const AGY_ATTEMPT_RE = /Run: attempt (\d+) failed \((.*)\), retrying in/;
/** The lines of agy's log worth keeping next to the answer: its tries and how the print mode went. */
const AGY_LOG_KEEP_RE = /Run: attempt \d+ failed|Print mode: (?:starting|run ended|print timeout)|print timeout after/;
/** At most this many of them (a long run of retries — its start and its end). */
const AGY_LOG_KEEP_MAX = 60;

export interface AgyLogSeen {
  /** failed tries for want of capacity at Google (503) */
  busy: number;
  /** the try number of the last of them (agy counts anew for each request) */
  attempt: number;
  /** the kept lines (AGY_LOG_KEEP_RE) */
  lines: string[];
}

export interface AgyLogWatch {
  /** the last read and the end of the watch */
  stop(): AgyLogSeen;
}

/**
 * Reads agy's `--log-file` while it runs (every `everyMs`): the failed tries of a request for want of capacity at
 * Google. The try `busyAt` of one request in a row → `onBusy` (once): agy would go on for ~3 min, up to 9 tries.
 */
export function watchAgyLog(file: string, o: { busyAt: number; onBusy: () => void; everyMs?: number }): AgyLogWatch {
  const seen: AgyLogSeen = { busy: 0, attempt: 0, lines: [] };
  let offset = 0;
  let rest = '';
  let fired = false;
  let dropped = 0;
  const take = (line: string) => {
    if (AGY_LOG_KEEP_RE.test(line)) {
      if (seen.lines.length < AGY_LOG_KEEP_MAX) seen.lines.push(line);
      else {
        // the start is kept, the rest is a window of the latest
        seen.lines.splice(AGY_LOG_KEEP_MAX / 2, 1);
        seen.lines.push(line);
        dropped++;
      }
    }
    const m = AGY_ATTEMPT_RE.exec(line);
    if (!m || !CAPACITY_RE.test(m[2])) return;
    seen.busy++;
    seen.attempt = Number(m[1]);
    if (!fired && seen.attempt >= o.busyAt) {
      fired = true;
      o.onBusy();
    }
  };
  const read = () => {
    let fd: number;
    try {
      fd = fs.openSync(file, 'r');
    } catch {
      return; // agy has not made it yet
    }
    try {
      const buf = Buffer.alloc(64 * 1024);
      for (;;) {
        const n = fs.readSync(fd, buf, 0, buf.length, offset);
        if (n <= 0) break;
        offset += n;
        const parts = (rest + buf.toString('utf8', 0, n)).split('\n');
        rest = parts.pop() ?? '';
        for (const p of parts) take(p.replace(/\r$/, ''));
      }
    } catch {
      /* the next read */
    } finally {
      fs.closeSync(fd);
    }
  };
  const timer = setInterval(read, o.everyMs ?? 2_000);
  return {
    stop() {
      clearInterval(timer);
      read();
      if (rest) take(rest);
      rest = '';
      if (dropped) seen.lines.splice(AGY_LOG_KEEP_MAX / 2, 0, `… ещё ${dropped} строк журнала agy пропущено`);
      dropped = 0;
      return seen;
    },
  };
}

// ---------- Codex events ------------------------------------------------------------------------

export interface CodexEvents {
  /** the last agent message (when `-o` wrote nothing) */
  lastMessage: string;
  /** the last error the events told */
  error: string;
  completed: boolean;
}

export function codexEventsReader(): { take(line: string): void; result(): CodexEvents } {
  const r: CodexEvents = { lastMessage: '', error: '', completed: false };
  return {
    take(line: string) {
      const l = line.trim();
      if (!l.startsWith('{')) return;
      let e: Record<string, unknown>;
      try {
        e = JSON.parse(l) as Record<string, unknown>;
      } catch {
        return;
      }
      const type = String(e.type ?? '');
      if (type === 'item.completed') {
        const item = e.item as { type?: unknown; text?: unknown } | undefined;
        if (item?.type === 'agent_message' && typeof item.text === 'string') r.lastMessage = item.text;
      } else if (type === 'error') r.error = String(e.message ?? '');
      else if (type === 'turn.failed') r.error = String((e.error as { message?: unknown } | undefined)?.message ?? 'turn failed');
      else if (type === 'turn.completed') r.completed = true;
    },
    result: () => r,
  };
}
