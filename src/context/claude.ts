/**
 * Headless `claude -p` runner used by `link` and `recover`.
 * Binary via `claudeCommand()` (env QED_CLAUDE_BIN → fake in tests). Synchronous, utf8, windowsHide.
 */
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentKind } from '../shared/api.js';
import { withoutCallerProvider } from '../shared/callerenv.js';
import { claudeSpawn, quoteWin as sharedQuoteWin } from '../shared/self.js';

export interface ClaudeRun {
  /** exit status; null when killed (timeout) or not started */
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** spawn-level failure (binary missing etc.) */
  spawnError?: string;
}

export interface ClaudeRunOptions {
  cwd: string;
  timeoutMs: number;
  /** prompt for `-p`; travels through stdin, never on the command line (`runClaude`) */
  prompt: string;
  /** extra CLI args after `-p` */
  args: string[];
  env?: NodeJS.ProcessEnv;
  /** removed from the environment before `env` is added: a provider's launch drops the variables that would win over it (T-211) */
  unset?: readonly string[];
  /** true for runs needing no project files (T-279 H2): executes in a fresh empty temp folder so repo `.claude/` is never read */
  isolatedCwd?: boolean;
}

export type ClaudeRunner = (o: ClaudeRunOptions) => ClaudeRun;

/** `"…"` with inner quotes escaped — survives cmd.exe → .cmd shim (%*) → node's argv parser. */
export const quoteWin = sharedQuoteWin;

/**
 * The environment of a background `claude` (`runClaude`): the caller's, without its provider (T-224) — run from the Bash
 * of a session on a provider, the run would go to that provider's address without its key command (401) or to its model
 * for `--model opus`; it goes to Claude by the person's own login instead. A provider chosen for the run
 * (`link_profile`, `qed model-launch`) comes back in `extra` with its key command in `--settings`.
 */
export function childEnv(extra?: NodeJS.ProcessEnv, unset: readonly string[] = [], base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = withoutCallerProvider(base);
  for (const k of unset) delete env[k];
  Object.assign(env, extra);
  // `qed new`/`qed link` may run from inside a Claude Code session; the nested-session guard keys on this var.
  delete env.CLAUDECODE;
  // A headless run is not a task session: its hooks must not create session files or phantom
  // sessions on the server (SPEC §«Сессии, обработчики, живое состояние»). `qed hook` exits immediately when QED_HOOK_SKIP is set.
  env.QED_HOOK_SKIP = '1';
  delete env.QED_PORT;
  delete env.QED_TASK;
  delete env.QED_SESSION;
  return env;
}

const SPAWN_ERROR_TEXT: Record<string, (bin: string) => string> = {
  ENOENT: (bin) => `программа ${bin} не найдена`,
  EACCES: (bin) => `нет прав на запуск ${bin}`,
  EINVAL: (bin) => `${bin} не запускается этой командой`,
};

/**
 * `ClaudeRun.spawnError` for people: the common codes in words, the code itself in parentheses; others as is. `agent` —
 * whose program it was (T-243: a run on Codex says `codex`).
 */
export function spawnErrorText(spawnError: string, agent: AgentKind = 'claude'): string {
  const code = /^[A-Z]+\b/.exec(spawnError)?.[0] ?? '';
  const text = SPAWN_ERROR_TEXT[code];
  return text ? `${text(AGENT_BIN[agent])} (${code})` : spawnError;
}

/** The program of each agent as a command names it (T-249: Antigravity's is `agy`). */
const AGENT_BIN: Record<AgentKind, string> = { claude: 'claude', codex: 'codex', antigravity: 'agy' };

/**
 * Writing stdin failed because the process exited before reading all of it — a flag it refused, a failed start (EPIPE;
 * EOF on Windows, checked on Node 24): it did run, its exit code and output say why.
 */
const STDIN_CLOSED = new Set(['EPIPE', 'EOF']);

function toResult(r: SpawnSyncReturns<string>): ClaudeRun {
  const err = r.error as NodeJS.ErrnoException | undefined;
  const timedOut = err?.code === 'ETIMEDOUT' || (r.status === null && r.signal === 'SIGTERM');
  const stdinClosed = r.status !== null && STDIN_CLOSED.has(err?.code ?? '');
  return {
    code: r.status,
    stdout: String(r.stdout ?? ''),
    stderr: String(r.stderr ?? ''),
    timedOut,
    spawnError: err && !timedOut && !stdinClosed ? `${err.code ?? ''} ${err.message}`.trim() : undefined,
  };
}

/**
 * Runs `claude -p …args` with the prompt on stdin. On the command line a long prompt never starts: a Windows command
 * line holds 32 767 chars (ENAMETOOLONG — the link prompt of a board with ~35 tasks is past it), Linux takes 128 KiB
 * per argument; Claude Code reads up to 10 MB of stdin (https://code.claude.com/docs/en/headless).
 * `claude` comes from PATH only; an npm `claude.cmd` is started as its own program, never through cmd.exe, unless
 * its kind is unknown — then the arguments cmd.exe would act on are refused (`claudeSpawn`, T-185).
 */
export const runClaude: ClaudeRunner = (o) => {
  const tempDir = o.isolatedCwd ? fs.mkdtempSync(path.join(os.tmpdir(), 'qed-claude-isolated-')) : null;
  try {
    const base = {
      cwd: tempDir ?? o.cwd,
      encoding: 'utf8' as const,
      windowsHide: true,
      timeout: o.timeoutMs,
      maxBuffer: 64 * 1024 * 1024,
      env: childEnv(o.env, o.unset),
      input: o.prompt,
    };
    let spec: ReturnType<typeof claudeSpawn>;
    try {
      spec = claudeSpawn(['-p', ...o.args], base.env);
    } catch (e) {
      return { code: null, stdout: '', stderr: '', timedOut: false, spawnError: (e as Error).message };
    }
    return toResult(spawnSync(spec.file, spec.args, { ...base, shell: spec.shell }));
  } finally {
    if (tempDir) {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        /* OS sweeps temp folder */
      }
    }
  }
};

/**
 * Flags and env of a one-answer `claude -p` run whose whole input is the prompt (`qed link`, `qed chat-notes`): JSON by
 * `schema`; no tools, MCP servers, skills, CLAUDE.md, auto memory, output style or hooks (env + `--settings`; not
 * `--setting-sources`, which shows a one-time question that writes into ~/.claude.json); no transcript in
 * ~/.claude/projects. With access to the repo the model went reading files: minutes past the limit (`linkArgs`).
 * The effort goes in `CLAUDE_CODE_EFFORT_LEVEL` as well as `--effort`: Claude Code ranks the variable above the flag,
 * so an inherited value of max (2.1.309) with `--effort medium` → max.
 * On a profile or a provider's model (T-211, api.ts `ModelLaunch`): `keyHelper` — `apiKeyHelper` of `--settings` (the
 * provider's key by `qed provider-key`, never in the environment), `promptFile` — the profile's instructions after the
 * system prompt (`--append-system-prompt-file` goes with `--system-prompt` — checked on 2.1.319).
 */
export function headlessArgs(o: { schema: unknown; system: string; model: string; effort: string; keyHelper?: string | null; promptFile?: string | null }): { args: string[]; env: NodeJS.ProcessEnv } {
  return {
    args: [
      '--output-format',
      'json',
      '--json-schema',
      JSON.stringify(o.schema),
      ...(o.model ? ['--model', o.model] : []),
      ...(o.effort ? ['--effort', o.effort] : []),
      '--tools',
      '',
      '--strict-mcp-config',
      '--disable-slash-commands',
      '--system-prompt',
      o.system,
      ...(o.promptFile ? ['--append-system-prompt-file', o.promptFile] : []),
      '--settings',
      JSON.stringify({ outputStyle: 'default', disableAllHooks: true, ...(o.keyHelper ? { apiKeyHelper: o.keyHelper } : {}) }),
      '--no-session-persistence',
    ],
    env: { ...(o.effort ? { CLAUDE_CODE_EFFORT_LEVEL: o.effort } : {}), CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' },
  };
}

export interface HeadlessResult {
  raw: Record<string, unknown>;
  /** `structured_output`, else `result` parsed as JSON, else null */
  structured: unknown;
  text: string;
  isError: boolean;
}

/** Parses the JSON printed by `claude -p --output-format json` (last JSON object line wins). */
export function parseHeadless(stdout: string): HeadlessResult | null {
  const candidates: string[] = [];
  const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) if (lines[i].startsWith('{')) candidates.push(lines[i]);
  candidates.push(stdout.trim());
  for (const c of candidates) {
    let raw: unknown;
    try {
      raw = JSON.parse(c);
    } catch {
      continue;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const obj = raw as Record<string, unknown>;
    const text = typeof obj.result === 'string' ? obj.result : '';
    let structured: unknown = obj.structured_output ?? null;
    if (structured == null && text) {
      try {
        structured = JSON.parse(text);
      } catch {
        structured = null;
      }
    }
    return { raw: obj, structured, text, isError: obj.is_error === true };
  }
  return null;
}
