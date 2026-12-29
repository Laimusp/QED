/**
 * The models Claude Code offers (SPEC §«HTTP/WS API», GET /api/models) — the list of its own `/model` picker with the effort levels
 * of each, for the settings window (the model of linking). Asked from Claude Code itself: started as
 * `claude -p --input-format stream-json --output-format stream-json`, it answers an `initialize` control request with
 * `models` before any prompt — no model call, no tokens, ~1 s (checked on 2.1.309: 13 models, `default` first).
 *
 * One read serves every board: the list is kept; after MODELS_TTL_MS the next request gets the kept list at once and
 * starts a new read in the background (the list changes only with a Claude Code update or another login). A failed
 * read keeps the last list and is not repeated sooner than MODELS_RETRY_MS.
 * [гипотеза] A project's own `.claude/settings.json` could narrow the list (`availableModels`); the read runs in the
 * open project, but the kept list is not per project.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EFFORT_LEVELS, MODELS_RETRY_MS, MODELS_TTL_MS, isModelValue, type EffortLevel, type ModelOption, type ModelsProblem, type ModelsResponse } from '../shared/api.js';
import { oneLine } from '../shared/labels.js';
import { claudeLaunch, killChild } from './proc.js';

/** How long Claude Code may take to start and answer (a cold start after an update is the slow case). */
export const MODELS_TIMEOUT_MS = 20_000;
/** After the answer Claude Code gets EOF and exits by itself (~1 s); still alive after this — killed. */
export const MODELS_EXIT_GRACE_MS = 5_000;

/**
 * No MCP servers, no skills, no hooks, no transcript: the run only starts and answers. Hooks off as in `qed link`: a
 * `-p` run trusts the folder, so the user's and the project's SessionStart hooks would run on every read.
 */
export const MODELS_ARGS = [
  '-p',
  '--input-format',
  'stream-json',
  '--output-format',
  'stream-json',
  '--verbose',
  '--strict-mcp-config',
  '--disable-slash-commands',
  '--settings',
  JSON.stringify({ disableAllHooks: true }),
  '--no-session-persistence',
];

const REQUEST_ID = 'qed-models';
export const INITIALIZE_REQUEST = JSON.stringify({ type: 'control_request', request_id: REQUEST_ID, request: { subtype: 'initialize' } });

/** Why a read gave nothing: the reason for the board and a line for the server's journal. */
export type ReadProblem = { problem: ModelsProblem; detail: string };
export type ModelsOutcome = { models: ModelOption[] } | ReadProblem;
/** The `initialize` answer as it came (`control_response.response`), or why there is none. */
export type InitOutcome = { response: unknown } | ReadProblem;

/**
 * `models` of the `initialize` answer → the list; null when it is not a list. Per entry: `value` (what `--model`
 * takes), `displayName`, `resolvedModel`, `supportedEffortLevels` (`supportsEffort: false` or neither field — Haiku 4.5 —
 * no effort; levels this version does not know are dropped). Malformed and repeated entries are skipped.
 */
export function parseModels(raw: unknown): ModelOption[] | null {
  if (!Array.isArray(raw)) return null;
  const out: ModelOption[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    const value = o.value;
    if (!isModelValue(value) || out.some((m) => m.value === value)) continue;
    const name = typeof o.displayName === 'string' && oneLine(o.displayName) ? oneLine(o.displayName).slice(0, 60) : value;
    const resolved = isModelValue(o.resolvedModel) ? o.resolvedModel : '';
    const listed = Array.isArray(o.supportedEffortLevels) ? (o.supportedEffortLevels as unknown[]) : null;
    let efforts: EffortLevel[] = [];
    if (o.supportsEffort !== false) {
      if (listed) efforts = EFFORT_LEVELS.filter((l) => listed.includes(l));
      else if (o.supportsEffort === true) efforts = [...EFFORT_LEVELS];
    }
    out.push({ value, name, resolved, efforts });
  }
  return out;
}

/** The `initialize` answer (`control_response.response`) → the outcome. */
export function outcomeOfInit(response: unknown): ModelsOutcome {
  const r = (response && typeof response === 'object' ? response : {}) as Record<string, unknown>;
  if (r.subtype === 'error') return { problem: 'failed', detail: `Claude Code отказал: ${oneLine(String(r.error ?? '')).slice(0, 200) || 'без объяснения'}` };
  const body = (r.response && typeof r.response === 'object' ? r.response : {}) as Record<string, unknown>;
  const models = parseModels(body.models);
  if (!models) return { problem: 'old-claude', detail: 'в ответе Claude Code нет списка моделей' };
  if (!models.length) return { problem: 'failed', detail: 'список моделей Claude Code пуст' };
  return { models };
}

function spawnProblem(e: NodeJS.ErrnoException): ReadProblem {
  return e.code === 'ENOENT' ? { problem: 'no-claude', detail: 'программа claude не найдена' } : { problem: 'failed', detail: `Claude Code не запустился: ${e.message}` };
}

export interface ReadModelsOptions {
  cwd: string;
  timeoutMs?: number;
  /** over the base */
  env?: NodeJS.ProcessEnv;
  /** the base instead of the server's own environment: what it lacks the run lacks too (`qed agent` drops the caller's provider) */
  baseEnv?: NodeJS.ProcessEnv;
}

/** Starts Claude Code in an empty temp folder (never the project's cwd — T-279 H2), sends `initialize`, takes `models`. Never rejects. */
export function readClaudeModels(o: ReadModelsOptions): Promise<ModelsOutcome> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-claude-models-'));
  return readInitialize({
    ...o,
    cwd: dir,
    args: MODELS_ARGS,
    onExit: () => {
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        /* OS sweeps temp folder */
      }
    },
  }).then((r) => ('response' in r ? outcomeOfInit(r.response) : r));
}

/**
 * Starts Claude Code with `args` (a `-p` run over stream-json), sends `initialize`, gives its answer and lets it exit
 * (the slash commands of a folder, T-078, take the same answer). Never rejects.
 */
export function readInitialize(o: ReadModelsOptions & { args: readonly string[]; onExit?: () => void }): Promise<InitOutcome> {
  const timeoutMs = o.timeoutMs ?? MODELS_TIMEOUT_MS;
  return new Promise((resolve) => {
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      o.onExit?.();
    };
    const env: NodeJS.ProcessEnv = { ...(o.baseEnv ?? process.env), ...o.env, QED_HOOK_SKIP: '1' };
    // the nested-session guard keys on CLAUDECODE; QED_* of a task session must not reach the user's hooks
    for (const k of ['CLAUDECODE', 'QED_PORT', 'QED_TASK', 'QED_SESSION']) delete env[k];
    // a project folder renamed or unplugged meanwhile: spawn would say ENOENT, as if Claude Code were missing
    const cwd = fs.existsSync(o.cwd) ? o.cwd : os.homedir();
    let child: ChildProcess;
    try {
      const l = claudeLaunch(o.args, env);
      child = spawn(l.file, l.args, { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) {
      cleanup();
      resolve(spawnProblem(e as NodeJS.ErrnoException));
      return;
    }
    let done = false;
    let out = '';
    let err = '';
    const finish = (r: InitOutcome, kill = false) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (kill) killChild(child);
      else {
        child.stdin?.end();
        setTimeout(() => {
          killChild(child);
        }, MODELS_EXIT_GRACE_MS).unref();
      }
      resolve(r);
    };
    const timer = setTimeout(() => finish({ problem: 'timeout', detail: `Claude Code не ответил за ${Math.round(timeoutMs / 1000)} с` }, true), timeoutMs);
    child.on('error', (e) => {
      cleanup();
      finish(spawnProblem(e));
    });
    child.on('close', (code) => {
      cleanup();
      const said = oneLine(err).slice(0, 200);
      finish({ problem: 'failed', detail: `Claude Code вышел с кодом ${code ?? '—'} до ответа${said ? `: ${said}` : ''}` });
    });
    child.stdin?.on('error', () => {
      /* EPIPE: it is gone — `close` tells why */
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (d: string) => {
      err = (err + d).slice(-2000);
    });
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (d: string) => {
      out += d;
      let nl: number;
      while ((nl = out.indexOf('\n')) >= 0) {
        const line = out.slice(0, nl).trim();
        out = out.slice(nl + 1);
        if (!line.startsWith('{')) continue;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        const resp = msg.response as Record<string, unknown> | undefined;
        if (msg.type === 'control_response' && resp?.request_id === REQUEST_ID) {
          finish({ response: resp });
          return;
        }
      }
    });
    child.stdin?.write(INITIALIZE_REQUEST + '\n');
  });
}

export interface ModelsOptions {
  /** reads the list; tests inject a fake */
  read?: (cwd: string) => Promise<ModelsOutcome>;
  /** where to start Claude Code: the open project, else the home folder */
  cwd: () => string;
  /** optional env overlay (e.g. active Claude account `CLAUDE_CONFIG_DIR`, T-418) */
  env?: () => NodeJS.ProcessEnv | undefined;
  now?: () => number;
  ttlMs?: number;
  retryMs?: number;
  log?: (line: string) => void;
}

export class ModelsService {
  private readonly read: (cwd: string) => Promise<ModelsOutcome>;
  private readonly cwd: () => string;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly retryMs: number;
  private readonly log: (line: string) => void;
  private models: ModelOption[] = [];
  private fetchedAt: number | null = null;
  private problem: ModelsProblem | undefined;
  /** when the last read (successful or not) started; null = never */
  private triedAt: number | null = null;
  private inflight: Promise<ModelsResponse> | null = null;

  constructor(opts: ModelsOptions) {
    this.read = opts.read ?? ((cwd) => readClaudeModels({ cwd, ...(opts.env ? { env: opts.env() } : {}) }));
    this.cwd = opts.cwd;
    this.now = opts.now ?? Date.now;
    this.ttlMs = opts.ttlMs ?? MODELS_TTL_MS;
    this.retryMs = opts.retryMs ?? MODELS_RETRY_MS;
    this.log = opts.log ?? (() => {});
  }

  /** Resets the TTL cache (e.g. after switching active Claude account, T-418). */
  invalidate(): void {
    this.triedAt = null;
    this.fetchedAt = null;
    this.problem = undefined;
  }

  /** The list read last, without asking Claude Code; null = none read yet. */
  known(): ModelOption[] | null {
    return this.fetchedAt == null ? null : this.models;
  }

  /**
   * The list: the kept one at once (a read starts in the background when it is due); with none kept — waits for the
   * read, one shared by all callers.
   */
  get(): Promise<ModelsResponse> {
    const age = this.triedAt == null ? Infinity : this.now() - this.triedAt;
    // a clock set back would otherwise hold the old list (or the old failure) for that long
    const due = age < 0 || age >= (this.problem ? this.retryMs : this.ttlMs);
    if (due && !this.inflight) this.start();
    if (this.fetchedAt == null && this.inflight) return this.inflight;
    return Promise.resolve(this.snapshot());
  }

  private start(): void {
    this.triedAt = this.now();
    const p = this.read(this.cwd())
      .catch((e: unknown): ModelsOutcome => ({ problem: 'failed', detail: (e as Error)?.message ?? String(e) }))
      .then((o) => this.apply(o))
      .finally(() => {
        this.inflight = null;
      });
    this.inflight = p;
  }

  private snapshot(): ModelsResponse {
    const r: ModelsResponse = { models: this.models, fetched_at: this.fetchedAt == null ? null : new Date(this.fetchedAt).toISOString() };
    if (this.problem) r.problem = this.problem;
    return r;
  }

  private apply(o: ModelsOutcome): ModelsResponse {
    if ('models' in o) {
      if (this.problem || this.fetchedAt == null) this.log(`модели Claude Code: в списке ${o.models.length}`);
      this.models = o.models;
      this.fetchedAt = this.now();
      this.problem = undefined;
    } else {
      if (o.problem !== this.problem) this.log(`модели Claude Code: список не получен — ${o.detail}`);
      this.problem = o.problem;
    }
    return this.snapshot();
  }
}
