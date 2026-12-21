/**
 * One-answer runs on Codex (T-243): `qed link` and `qed chat-notes` when the board gives that work to Codex
 * (`BoardSettings.link_agent`, else the main agent `chat_agent`), and `qed recover` of a session that ran on Codex.
 * The counterpart of `claude -p` (claude.ts): `codex exec` with the prompt on stdin, its last message into a file.
 *
 * Contract for codex-cli 0.170.0:
 * - `--output-schema` goes to OpenAI as a strict schema: every object needs `additionalProperties: false` and all its
 *   keys in `required` — a map (`additionalProperties: {type: string}`) is refused with 400 «'additionalProperties' is
 *   required to be supplied and to be false when strict is true». The schema is made strict here (`strictSchema`) and
 *   the answer brought back to the shape of the original (`fromStrict`): a map travels as `[{key, value}]`.
 * - `-c model_instructions_file=<file>` replaces Codex's own instructions (~4 000 tokens less a run): the run answers
 *   from the prompt alone, as `claude -p --system-prompt` does. Cyrillic passes stdin untouched.
 * - an unknown model: exit 1, «ERROR: The '<model>' model is not supported when using Codex with a ChatGPT account.».
 *
 * The run works in an empty folder of its own (`-C`), read-only, without the MCP servers of Codex's config and without a
 * session file (`--ephemeral`); the environment is the one of a background `claude` (`childEnv`: no QED_* of the
 * calling session, hooks off).
 */
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { codexMcpNames, codexProgram } from '../shared/codexbin.js';
import { cmdSafeLine } from '../shared/self.js';
import { readSettings, settingsPath } from '../shared/settings.js';
import { childEnv, type ClaudeRun, type HeadlessResult } from './claude.js';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

/** An object schema that is a map (`additionalProperties` is a schema, no `properties`): it travels as `[{key, value}]`. */
function mapValue(s: Obj): unknown | null {
  return !isObj(s.properties) && isObj(s.additionalProperties) ? s.additionalProperties : null;
}

/**
 * The schema as OpenAI's strict mode takes it: every object closed (`additionalProperties: false`) with all its keys
 * required — a key the original does not require may be null —; a map — an array of `{key, value}`.
 */
export function strictSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(strictSchema);
  if (!isObj(schema)) return schema;
  const map = mapValue(schema);
  if (map !== null) {
    return {
      type: 'array',
      items: { type: 'object', properties: { key: { type: 'string' }, value: strictSchema(map) }, required: ['key', 'value'], additionalProperties: false },
    };
  }
  const out: Obj = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === 'properties' && isObj(v)) {
      const required = new Set(Array.isArray(schema.required) ? (schema.required as unknown[]) : []);
      out.properties = Object.fromEntries(Object.entries(v).map(([p, ps]) => [p, required.has(p) ? strictSchema(ps) : { anyOf: [strictSchema(ps), { type: 'null' }] }]));
    } else if (k === 'items' || k === 'anyOf' || k === 'oneOf') out[k] = strictSchema(v);
    else if (k !== 'required' && k !== 'additionalProperties') out[k] = v;
  }
  if (isObj(out.properties)) {
    out.required = Object.keys(out.properties);
    out.additionalProperties = false;
  }
  return out;
}

/** An answer to `strictSchema(schema)` in the shape of `schema`: maps back from `[{key, value}]`, a null of an optional key dropped. */
export function fromStrict(schema: unknown, value: unknown): unknown {
  if (!isObj(schema)) return value;
  const map = mapValue(schema);
  if (map !== null) {
    if (!Array.isArray(value)) return value;
    const out: Obj = {};
    for (const e of value) if (isObj(e) && typeof e.key === 'string') out[e.key] = fromStrict(map, e.value);
    return out;
  }
  if (isObj(schema.properties) && isObj(value)) {
    const required = new Set(Array.isArray(schema.required) ? (schema.required as unknown[]) : []);
    const out: Obj = {};
    for (const [k, v] of Object.entries(value)) {
      const ps = schema.properties[k];
      if (v === null && !required.has(k) && ps !== undefined) continue;
      out[k] = ps === undefined ? v : fromStrict(ps, v);
    }
    return out;
  }
  if (isObj(schema.items) && Array.isArray(value)) return value.map((x) => fromStrict(schema.items, x));
  return value;
}

export interface CodexAnswerOptions {
  timeoutMs: number;
  /** the whole input; through stdin */
  prompt: string;
  /** the JSON schema of the answer, as for `claude -p --json-schema` (made strict here) */
  schema: unknown;
  /** replaces Codex's own instructions */
  system: string;
  /** `-m`; '' — Codex's own (its config.toml, else its default) */
  model: string;
  /** `model_reasoning_effort`; '' — the model's own */
  effort: string;
  env?: NodeJS.ProcessEnv;
}

export interface CodexRun extends ClaudeRun {
  /** the last message of the run (its `-o` file); null — none was written */
  answer: string | null;
}

export type CodexAnswerRunner = (o: CodexAnswerOptions) => CodexRun;

/** The arguments of a one-answer `codex exec` (paths in the run's own folder; the prompt is `-` — stdin). */
export function codexAnswerArgs(o: { dir: string; schemaFile: string; outFile: string; systemFile: string; model: string; effort: string; mcp: readonly string[] }): string[] {
  return [
    'exec',
    '--skip-git-repo-check',
    '--ephemeral',
    '--color',
    'never',
    '-s',
    'read-only',
    '-c',
    'approval_policy=never',
    '-c',
    `model_instructions_file=${o.systemFile}`,
    ...o.mcp.flatMap((n) => ['-c', `mcp_servers.${n}.enabled=false`]),
    ...(o.model ? ['-m', o.model] : []),
    ...(o.effort ? ['-c', `model_reasoning_effort=${o.effort}`] : []),
    '-C',
    o.dir,
    '--output-schema',
    o.schemaFile,
    '-o',
    o.outFile,
    '-',
  ];
}

/**
 * The environment of a Codex run: a background `claude`'s (`childEnv`) without the marks of a calling Codex session
 * (a `qed link` from the shell of a session on Codex) [гипотеза: harmless to keep, dropped to be sure], plus what
 * npm's wrapper would put there.
 */
export function codexEnv(extra: Record<string, string>, env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const e = childEnv(env);
  for (const k of ['CODEX_THREAD_ID', 'CODEX_SANDBOX', 'CODEX_SANDBOX_NETWORK_DISABLED']) delete e[k];
  return { ...e, ...extra };
}

/** `ClaudeRun` of a finished `spawnSync`. */
function toRun(r: SpawnSyncReturns<string>, answer: string | null): CodexRun {
  const err = r.error as NodeJS.ErrnoException | undefined;
  const timedOut = err?.code === 'ETIMEDOUT' || (r.status === null && r.signal === 'SIGTERM');
  const stdinClosed = r.status !== null && (err?.code === 'EPIPE' || err?.code === 'EOF');
  return {
    code: r.status,
    stdout: String(r.stdout ?? ''),
    stderr: String(r.stderr ?? ''),
    timedOut,
    spawnError: err && !timedOut && !stdinClosed ? `${err.code ?? ''} ${err.message}`.trim() : undefined,
    answer,
  };
}

/** Spawns Codex synchronously with `args`; a shim QED could not see through — validated via `cmdSafeLine` before `shell: true` (T-279 H4). */
export function spawnCodex(args: readonly string[], o: { cwd: string; timeoutMs: number; input: string; env?: NodeJS.ProcessEnv }): SpawnSyncReturns<string> {
  const prog = codexProgram(o.env ?? process.env);
  const base = { cwd: o.cwd, encoding: 'utf8' as const, windowsHide: true, timeout: o.timeoutMs, maxBuffer: 64 * 1024 * 1024, env: codexEnv(prog.env, o.env), input: o.input };
  if (prog.shell) return spawnSync(cmdSafeLine(prog.file, [...prog.pre, ...args], 'codex'), { ...base, shell: true });
  return spawnSync(prog.file, [...prog.pre, ...args], base);
}

/** One answer of Codex in a folder of its own, removed after it. */
export const runCodexAnswer: CodexAnswerRunner = (o) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-codex-answer-'));
  try {
    const schemaFile = path.join(dir, 'schema.json');
    const outFile = path.join(dir, 'answer.json');
    const systemFile = path.join(dir, 'instructions.md');
    fs.writeFileSync(schemaFile, JSON.stringify(strictSchema(o.schema)), 'utf8');
    fs.writeFileSync(systemFile, o.system, 'utf8');
    const args = codexAnswerArgs({ dir, schemaFile, outFile, systemFile, model: o.model, effort: o.effort, mcp: codexMcpNames(o.env ?? process.env) });
    let r: SpawnSyncReturns<string>;
    try {
      r = spawnCodex(args, { cwd: dir, timeoutMs: o.timeoutMs, input: o.prompt, env: o.env });
    } catch (e) {
      return { code: null, stdout: '', stderr: '', timedOut: false, spawnError: (e as Error).message, answer: null };
    }
    let answer: string | null = null;
    try {
      answer = fs.readFileSync(outFile, 'utf8');
    } catch {
      answer = null;
    }
    return toRun(r, answer);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

/**
 * What Codex said went wrong: the last `ERROR:` line of its stderr (an API error's JSON → its `message`); '' — none.
 * Codex prints the error twice — the last one is taken.
 */
export function codexError(stderr: string): string {
  const lines = stderr.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^ERROR:/.test(l));
  const last = lines.pop()?.replace(/^ERROR:\s*/, '') ?? '';
  if (!last.startsWith('{')) return last;
  try {
    const v = JSON.parse(last) as { error?: { message?: unknown }; message?: unknown };
    const m = v.error?.message ?? v.message;
    return typeof m === 'string' ? m : last;
  } catch {
    return last;
  }
}

/** Codex refusing the model: «The 'X' model is not supported when using Codex with a ChatGPT account.» (0.170). */
export const CODEX_MODEL_REFUSED_RE = /model is not supported|model[^.]*does not exist|unknown model/i;

/**
 * The answer as `parseHeadless` gives Claude's: `structured` — the JSON of the last message in the shape of `schema`;
 * an exit not 0 — an error with Codex's words; null — the run gave nothing to read.
 */
export function parseCodexAnswer(r: CodexRun, schema: unknown): HeadlessResult | null {
  if (r.code !== 0) {
    const text = codexError(r.stderr);
    return text ? { raw: {}, structured: null, text, isError: true } : null;
  }
  const text = (r.answer ?? '').trim();
  if (!text) return null;
  let structured: unknown = null;
  try {
    structured = fromStrict(schema, JSON.parse(text));
  } catch {
    structured = null;
  }
  return { raw: {}, structured, text, isError: false };
}

// ---------- recovery of a session on Codex (`qed recover`) --------------------------------------------

export interface CodexResumeOptions {
  cwd: string;
  /** the thread the session went on with (`SessionFile.codex_thread`) */
  thread: string;
  prompt: string;
  timeoutMs: number;
  model: string;
  effort: string;
  env?: NodeJS.ProcessEnv;
}

export type CodexResumeRunner = (o: CodexResumeOptions) => CodexRun;

/**
 * Background recovery may write a decision in the task's workspace. Only the local board can grant wider access.
 */
export function codexResumeArgs(o: { thread: string; model: string; effort: string; mcp: readonly string[]; fullAccess?: boolean }): string[] {
  return [
    'exec',
    'resume',
    '--skip-git-repo-check',
    ...(o.fullAccess ? ['--dangerously-bypass-approvals-and-sandbox'] : ['-c', 'sandbox_mode="workspace-write"']),
    ...o.mcp.flatMap((n) => ['-c', `mcp_servers.${n}.enabled=false`]),
    ...(o.model ? ['-m', o.model] : []),
    ...(o.effort ? ['-c', `model_reasoning_effort=${o.effort}`] : []),
    o.thread,
    '-',
  ];
}

export const runCodexResume: CodexResumeRunner = (o) => {
  const env = o.env ?? process.env;
  const policy = readSettings(settingsPath(env));
  const args = codexResumeArgs({
    thread: o.thread, model: o.model, effort: o.effort, fullAccess: policy.agent_permissions === 'full',
    mcp: codexMcpNames(env).filter((name) => policy.blocked_mcps?.includes(name)),
  });
  try {
    return toRun(spawnCodex(args, { cwd: o.cwd, timeoutMs: o.timeoutMs, input: o.prompt, env: o.env }), null);
  } catch (e) {
    return { code: null, stdout: '', stderr: '', timedOut: false, spawnError: (e as Error).message, answer: null };
  }
};
