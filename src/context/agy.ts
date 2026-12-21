/**
 * One-answer runs on Antigravity (T-253): `qed link`, `qed chat-title` and `qed chat-notes` when the board gives that
 * work to Antigravity (`BoardSettings.link_agent`, else the main agent `chat_agent`), and `qed recover` of a session
 * that ran on Antigravity. The counterpart of `claude -p` (claude.ts) and `codex exec` (codex.ts): agy's print mode.
 *
 * Checked on agy 1.5.14 with a Google login through the Credential Manager:
 * - `agy -p= --input-format stream-json --output-format stream-json` reads one NDJSON line from stdin —
 *   `{"event":"user","message":{"content":"…"}}` — runs one turn and exits after its `{"event":"result","result":{…}}`
 *   line: the prompt (Cyrillic, any length) never goes on the command line. (`-p` with a separate value would take the
 *   next flag as its prompt, hence `-p=`.) `--input-format stream-json` needs `--output-format stream-json`.
 * - `--json-schema` takes the schema as a string or a file; the result carries `structured_output` (agy asks the model
 *   again when the first answer does not fit). A map (`additionalProperties` of a schema) passes as it is.
 * - `--gemini-dir` / `--app-data-dir` are `agy acp`'s only («flags provided but not defined: -gemini-dir»): a print run
 *   finds its profile through USERPROFILE (Windows) / HOME — `<home>/.gemini/antigravity-cli`. A fresh folder logs in
 *   all the same (the Credential Manager's record is the machine's) and answers in ~13 s with gemini-3.8-flash.
 * - the language server runs inside agy.exe (its log: «Starting language server process with pid <agy's own>»); its
 *   one child is conhost.exe: killing agy.exe at the time limit leaves nothing running.
 *
 * So the run goes in a folder of its own, removed after it: an empty working folder and a profile of its own (HOME and
 * USERPROFILE), so no conversation is left in the user's agy profile or in the main sessions' one; self-update is off
 * (`AGY_CLI_DISABLE_AUTO_UPDATE=true`). Program lookup is shared with the board and reviews.
 */
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agyMainHome } from '../shared/agypaths.js';
import { qedHome, readSettings, settingsPath } from '../shared/settings.js';
import { cmdSafeLine, helperCommand } from '../shared/self.js';
import { childEnv, type ClaudeRun, type HeadlessResult } from './claude.js';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

export interface AgyProgram {
  file: string;
  /** arguments before agy's own (the script of a .mjs fake) */
  pre: string[];
  /** An explicitly configured batch wrapper needs checked arguments. */
  shell: boolean;
}

export function agyProgram(env: NodeJS.ProcessEnv = process.env): AgyProgram {
  const h = helperCommand('antigravity', env);
  if (!h.cmd) throw new Error('Antigravity не найден → укажи полный путь к программе (QED_AGY_BIN)');
  return { file: h.cmd, pre: h.pre, shell: h.shell };
}

/** agy's own print limit: a little below ours, so it ends the turn itself and says why before we kill it. */
export function agyPrintTimeoutSec(timeoutMs: number): number {
  return Math.max(10, Math.floor(timeoutMs / 1000) - 10);
}

/**
 * The marks of a calling Antigravity session (a `qed link` from the shell of a session on agy): its language server's
 * address and token, its conversation [гипотеза: a print run would not take them, dropped to be sure].
 */
const AGY_SESSION_VARS = ['ANTIGRAVITY_LS_ADDRESS', 'ANTIGRAVITY_CSRF_TOKEN', 'ANTIGRAVITY_CONVERSATION_ID', 'ANTIGRAVITY_PROJECT_ID'];

/**
 * The environment of an agy print run: a background `claude`'s (`childEnv`: no QED_* of the calling session, hooks
 * off) without the marks of a calling agy session, self-update off, agy's profile in `home` — USERPROFILE (what agy
 * reads on Windows) and HOME (elsewhere). `keepHome` — HOME stays the person's own on Windows: the commands the agent
 * runs (git, ssh) see the real profile; agy reads only USERPROFILE there.
 */
export function agyEnv(home: string, env?: NodeJS.ProcessEnv, o: { keepHome?: boolean } = {}): NodeJS.ProcessEnv {
  const e = childEnv(undefined, [], env ?? process.env);
  for (const k of AGY_SESSION_VARS) delete e[k];
  e.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
  e.USERPROFILE = home;
  if (!(o.keepHome && process.platform === 'win32')) e.HOME = home;
  return e;
}

/** The one line agy's `--input-format stream-json` takes for a turn. */
export function agyInputLine(text: string): string {
  return JSON.stringify({ event: 'user', message: { content: text } }) + '\n';
}

/** The common flags of a print run: the prompt from stdin, the answer as NDJSON, agy's own time limit. */
function printArgs(timeoutMs: number): string[] {
  return ['-p=', '--input-format', 'stream-json', '--output-format', 'stream-json', '--print-timeout', `${agyPrintTimeoutSec(timeoutMs)}s`];
}

/** `--model <family>` and `--effort <level>`: agy takes them apart (`--model gemini-3.8-flash --effort low`). */
function modelArgs(model: string, effort: string): string[] {
  return [...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : [])];
}

/** The arguments of a one-answer run: read-only plan mode + sandbox (T-279 H3; note `--disable-slash-commands` disables plan mode on agy), schema from its file. */
export function agyAnswerArgs(o: { schemaFile: string; model: string; effort: string; timeoutMs: number }): string[] {
  return [...printArgs(o.timeoutMs), '--mode', 'plan', '--sandbox', ...modelArgs(o.model, o.effort), '--json-schema', o.schemaFile];
}

/**
 * The whole message of a one-answer run: agy's print mode has no flag for a system prompt, so the instructions go first
 * in the one message, the material after them.
 */
export function agyAnswerText(system: string, prompt: string): string {
  return `<instructions>\n${system.trim()}\nОтвечай сразу по этому сообщению, без инструментов: всё нужное в нём.\n</instructions>\n\n${prompt}`;
}

export interface AgyAnswerOptions {
  timeoutMs: number;
  /** the material; through stdin */
  prompt: string;
  /** the JSON schema of the answer, as for `claude -p --json-schema` */
  schema: unknown;
  /** the instructions: first in the message */
  system: string;
  /** `--model` — a family of agy's list (`gemini-3.8-flash`); '' — agy's own default */
  model: string;
  /** `--effort`; '' — the model's own */
  effort: string;
  env?: NodeJS.ProcessEnv;
}

export type AgyRun = ClaudeRun;
export type AgyAnswerRunner = (o: AgyAnswerOptions) => AgyRun;

/** `ClaudeRun` of a finished `spawnSync`. */
function toRun(r: SpawnSyncReturns<string>): AgyRun {
  const err = r.error as NodeJS.ErrnoException | undefined;
  const timedOut = err?.code === 'ETIMEDOUT' || (r.status === null && r.signal === 'SIGTERM');
  const stdinClosed = r.status !== null && (err?.code === 'EPIPE' || err?.code === 'EOF');
  return {
    code: r.status,
    stdout: String(r.stdout ?? ''),
    stderr: String(r.stderr ?? ''),
    timedOut,
    spawnError: err && !timedOut && !stdinClosed ? `${err.code ?? ''} ${err.message}`.trim() : undefined,
  };
}

/** Spawns agy synchronously; at `timeoutMs` the process spawned — agy.exe itself, never a shell around it — is killed. */
export function spawnAgy(args: readonly string[], o: { cwd: string; timeoutMs: number; input: string; env: NodeJS.ProcessEnv }): SpawnSyncReturns<string> {
  const prog = agyProgram(o.env);
  const base = { cwd: o.cwd, encoding: 'utf8' as const, windowsHide: true, timeout: o.timeoutMs, maxBuffer: 64 * 1024 * 1024, env: o.env, input: o.input };
  if (prog.shell) return spawnSync(cmdSafeLine(prog.file, [...prog.pre, ...args], 'agy'), { ...base, shell: true });
  return spawnSync(prog.file, [...prog.pre, ...args], base);
}

/** Removes the run's folder; agy just killed may hold a file a moment longer (Windows) — tried again, then left in TEMP. */
function removeDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* only TEMP keeps it: the regular profiles never had it */
  }
}

/** Writes restrictive profile settings into the ephemeral home of a one-answer run (T-279 H3). */
function writeRestrictedAgyProfile(home: string): void {
  const dataDir = path.join(home, '.gemini', 'antigravity-cli');
  const configDir = path.join(home, '.gemini', 'config');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ allowNonWorkspaceAccess: false }, null, 2), 'utf8');
  fs.writeFileSync(
    path.join(configDir, 'config.json'),
    JSON.stringify(
      {
        userSettings: {
          permissionPreset: 'AGENT_PERMISSION_PRESET_REQUEST_REVIEW',
          autoExecutionPolicy: 'CASCADE_COMMANDS_AUTO_EXECUTION_OFF',
          nonWorkspaceFileAccessPolicy: 'AGENT_SETTING_POLICY_DENY',
          enableTerminalSandbox: true,
        },
      },
      null,
      2,
    ),
    'utf8',
  );
}

/** One answer of Antigravity in a folder of its own (profile and working folder), removed after it. */
export const runAgyAnswer: AgyAnswerRunner = (o) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-agy-answer-'));
  try {
    const home = path.join(dir, 'home');
    const work = path.join(dir, 'work');
    fs.mkdirSync(home);
    fs.mkdirSync(work);
    writeRestrictedAgyProfile(home);
    const schemaFile = path.join(dir, 'schema.json');
    fs.writeFileSync(schemaFile, JSON.stringify(o.schema), 'utf8');
    const args = agyAnswerArgs({ schemaFile, model: o.model, effort: o.effort, timeoutMs: o.timeoutMs });
    try {
      return toRun(spawnAgy(args, { cwd: work, timeoutMs: o.timeoutMs, input: agyInputLine(agyAnswerText(o.system, o.prompt)), env: agyEnv(home, o.env) }));
    } catch (e) {
      return { code: null, stdout: '', stderr: '', timedOut: false, spawnError: (e as Error).message };
    }
  } finally {
    removeDir(dir);
  }
};

// ---------- the answer --------------------------------------------------------------------------------

export interface AgyResult {
  /** SUCCESS, ERROR …; '' — not told */
  status: string;
  /** the model's text of the turn */
  response: string;
  /** `structured_output`: the answer to `--json-schema`; undefined — none */
  structured: unknown;
  /** what went wrong as agy tells it */
  error: string;
  /** why the turn ended (`finished_reason`: print_timeout …); '' — not told */
  finished: string;
  /** agy's conversation of the run */
  conversation: string;
}

/** The `result` event of agy's `--output-format stream-json` (the last one); null — none (the run died before it). */
export function parseAgyStream(stdout: string): AgyResult | null {
  const lines = stdout.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i].trim();
    if (!l.startsWith('{') || !l.includes('"result"')) continue;
    let v: unknown;
    try {
      v = JSON.parse(l);
    } catch {
      continue;
    }
    if (!isObj(v) || v.event !== 'result' || !isObj(v.result)) continue;
    const r = v.result;
    return {
      status: str(r.status),
      response: str(r.response),
      structured: 'structured_output' in r ? r.structured_output : undefined,
      error: typeof r.error === 'string' ? r.error : isObj(r.error) ? str(r.error.message) || JSON.stringify(r.error) : '',
      finished: str(r.finished_reason),
      conversation: str(r.conversation_id),
    };
  }
  return null;
}

/**
 * What agy said went wrong on stderr: `short_error` of its last `AGY_ERROR: {…}` line (1.5.3+), else its last line
 * starting with `error:` (1.5.14: «error: invalid model selection (…): …» — the list of models after it is left out),
 * else its last line that says «error»; '' — nothing.
 */
export function agyErrorText(stderr: string): string {
  const m = [...stderr.matchAll(/^AGY_ERROR:\s*(\{.*\})\s*$/gm)].pop();
  if (m) {
    try {
      const j = JSON.parse(m[1]) as Obj;
      const t = str(j.short_error) || str(j.error) || str(j.status);
      if (t) return t.split(/\r?\n/)[0].trim();
    } catch {
      /* the lines as they are below */
    }
  }
  const lines = stderr.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const head = lines.filter((l) => /^error:/i.test(l)).pop();
  if (head) return head.replace(/^error:\s*/i, '');
  return lines.filter((l) => /error|ошибк|not logged/i.test(l)).pop() ?? '';
}

/** The last JSON object of a text: a fenced block or a line of its own (the answer when agy gave no `structured_output`). */
function lastJson(text: string): unknown {
  const tries = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)\n```/g)].map((m) => m[1]);
  tries.push(...text.split(/\r?\n/).filter((l) => l.trim().startsWith('{')));
  tries.push(text);
  for (let i = tries.length - 1; i >= 0; i--) {
    try {
      const v = JSON.parse(tries[i].trim()) as unknown;
      if (isObj(v)) return v;
    } catch {
      /* the one before */
    }
  }
  return null;
}

/**
 * The answer as `parseHeadless` gives Claude's: `structured` — the answer to the schema; a turn that failed — an error
 * with agy's words (agy exits 0 on many of them: the status of its result says it); null — nothing to read.
 */
export function parseAgyAnswer(r: AgyRun): HeadlessResult | null {
  const res = parseAgyStream(r.stdout);
  if (!res) {
    const text = agyErrorText(r.stderr);
    return text ? { raw: {}, structured: null, text, isError: true } : null;
  }
  const raw = res as unknown as Record<string, unknown>;
  if (res.status && res.status !== 'SUCCESS') {
    const text = res.error || agyErrorText(r.stderr) || res.finished || res.status;
    return { raw, structured: null, text, isError: true };
  }
  const structured = res.structured !== undefined && res.structured !== null ? res.structured : lastJson(res.response);
  const text = res.response.trim() || (structured ? JSON.stringify(structured) : '');
  if (!text) return null;
  return { raw, structured: structured ?? null, text, isError: false };
}

/**
 * agy refusing the level (1.5.14): `--model gemini-3.8-flash-medium conflicts with --effort=low` (the model carries its
 * level), `gemini-3.8-flash has no "xhigh" effort (available: low, medium, high)`.
 */
export const AGY_EFFORT_REFUSED_RE = /conflicts with --effort|has no "[^"]*" effort/i;

/** agy refusing the model (1.5.14): `model X is not recognized as a known model or custom model in settings`. */
export const AGY_MODEL_REFUSED_RE = /is not recognized as a known model|unknown model|invalid model selection/i;

// ---------- recovery of a session on Antigravity (`qed recover`) -----------------------------------------

export interface AgyResumeOptions {
  cwd: string;
  /** agy's conversation the session went on with (`SessionFile.agy_session`) */
  conversation: string;
  prompt: string;
  timeoutMs: number;
  model: string;
  effort: string;
  env?: NodeJS.ProcessEnv;
}

export type AgyResumeRunner = (o: AgyResumeOptions) => AgyRun;

/** Only an explicit full-access setting may bypass permission requests on recovery. */
export function agyResumeArgs(o: { conversation: string; model: string; effort: string; timeoutMs: number; fullAccess?: boolean }): string[] {
  return [...printArgs(o.timeoutMs), '--conversation', o.conversation, o.fullAccess ? '--dangerously-skip-permissions' : '--sandbox', ...modelArgs(o.model, o.effort)];
}

/**
 * The conversation of a main session lives in the main sessions' profile (`agyMainHome`, src/shared/agypaths.ts): the
 * run gets that folder as its USERPROFILE; HOME stays the person's (Windows) and QED_HOME is pinned, so `qed draft`
 * and git inside the run see the real ones.
 */
export const runAgyResume: AgyResumeRunner = (o) => {
  const base = o.env ?? process.env;
  const env = { ...agyEnv(agyMainHome(base), base, { keepHome: true }), QED_HOME: qedHome(base) };
  const args = agyResumeArgs({ ...o, fullAccess: readSettings(settingsPath(base)).agent_permissions === 'full' });
  try {
    return toRun(spawnAgy(args, { cwd: o.cwd, timeoutMs: o.timeoutMs, input: agyInputLine(o.prompt), env }));
  } catch (e) {
    return { code: null, stdout: '', stderr: '', timedOut: false, spawnError: (e as Error).message };
  }
};
