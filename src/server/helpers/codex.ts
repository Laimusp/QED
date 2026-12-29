/**
 * Codex through its own `codex app-server` (T-072): JSON-RPC over stdio, a JSON object per line, no `jsonrpc` field
 * (protocol of Codex CLI 0.154, `codex app-server generate-ts`): `initialize` {clientInfo, capabilities} → the
 * notification `initialized` → requests. Used here: `account/read` (the kind of login and the plan, ~10 ms),
 * `account/rateLimits/read` (5 h and the week, ~0.9 s), `account/login/start` / `account/login/cancel` and the
 * notification `account/login/completed` (the login from the board). Checked live 26.10: initialize 0.33 s, the server
 * exits by itself ~10 ms after its stdin closes.
 *
 * The process is started on demand and closed after IDLE_MS without requests (a login in progress holds it open: the
 * browser login answers to its own local address); `close()` ends stdin, then kills the tree if it is still alive.
 * Requests of the server to the client (approvals, attestation…) never come without threads; any that does is answered
 * with an error at once, so nothing waits on QED.
 */
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import type { HelperLimitWindow } from '../../shared/api.js';
import { killChild } from '../proc.js';
import { spawnHelper } from './proc.js';

/** Closed after this long without a request (and without a login going). */
export const CODEX_IDLE_MS = 60_000;
/** `initialize` of a cold start (the first run after an update reads its config and plugins). */
export const CODEX_START_TIMEOUT_MS = 20_000;
/** One request; `account/rateLimits/read` asks OpenAI (~1 s). */
export const CODEX_REQUEST_TIMEOUT_MS = 15_000;
/** After stdin closed the server exits by itself; still alive after this — its tree is killed. */
export const CODEX_EXIT_GRACE_MS = 2_000;

export class CodexRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
    this.name = 'CodexRpcError';
  }
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

export interface CodexServerOptions {
  log?: (line: string) => void;
  idleMs?: number;
  startTimeoutMs?: number;
  requestTimeoutMs?: number;
  /** QED's version for `clientInfo` (Codex puts it into its User-Agent: `qed/<codex> (…) (qed; <version>)`) */
  version?: string;
  /** Optional process env override (static or dynamic getter for active account `CODEX_HOME`, T-418) */
  env?: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv | undefined);
  /** Optional extra CLI arguments appended to `codex app-server` (e.g. `-c cli_auth_credentials_store="file"`) */
  extraArgs?: readonly string[] | (() => readonly string[]);
}

export interface CodexServer {
  on(event: 'notification', listener: (method: string, params: unknown) => void): this;
  on(event: 'exit', listener: () => void): this;
  emit(event: 'notification', method: string, params: unknown): boolean;
  emit(event: 'exit'): boolean;
}

export class CodexServer extends EventEmitter {
  private child: ChildProcess | null = null;
  private ready: Promise<void> | null = null;
  private readonly pending = new Map<number, Pending>();
  private nextId = 0;
  private buf = '';
  private idleTimer: NodeJS.Timeout | null = null;
  private holds = 0;
  private closed = false;
  private readonly log: (line: string) => void;
  private readonly idleMs: number;
  private readonly startTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly version: string;
  private readonly env?: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv | undefined);
  private readonly extraArgs?: readonly string[] | (() => readonly string[]);

  constructor(opts: CodexServerOptions = {}) {
    super();
    this.log = opts.log ?? (() => {});
    this.idleMs = opts.idleMs ?? CODEX_IDLE_MS;
    this.startTimeoutMs = opts.startTimeoutMs ?? CODEX_START_TIMEOUT_MS;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? CODEX_REQUEST_TIMEOUT_MS;
    this.version = opts.version ?? '0.0.0';
    this.env = opts.env;
    this.extraArgs = opts.extraArgs;
  }

  /** The process is up (tests: dispose closes it). */
  running(): boolean {
    return this.child !== null;
  }

  pid(): number | undefined {
    return this.child?.pid;
  }

  /** Sends a request, starting the server first when needed; rejects on an error answer, a timeout or the exit. */
  async request<T = unknown>(method: string, params?: unknown, timeoutMs = this.requestTimeoutMs): Promise<T> {
    if (this.closed) throw new Error('сервер QED останавливается');
    this.clearIdle();
    this.holds++;
    try {
      await this.start();
      return (await this.send(method, params, timeoutMs)) as T;
    } finally {
      this.holds--;
      this.armIdle();
    }
  }

  /** Keeps the process open while `true` was given more times than `false` (a login in progress). */
  hold(on: boolean): void {
    this.holds += on ? 1 : -1;
    if (this.holds < 0) this.holds = 0;
    if (on) this.clearIdle();
    else this.armIdle();
  }

  /** Ends the process: stdin closes (it exits by itself), the tree is killed after the grace. `final` — no restart. */
  close(final = false): void {
    if (final) this.closed = true;
    this.clearIdle();
    const child = this.child;
    if (!child) return;
    this.detach(child, 'остановлен');
    try {
      child.stdin?.end();
    } catch {
      /* already closed */
    }
    const t = setTimeout(() => {
      killChild(child);
    }, CODEX_EXIT_GRACE_MS);
    t.unref?.();
    child.once('exit', () => clearTimeout(t));
  }

  private clearIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private armIdle(): void {
    this.clearIdle();
    if (!this.child || this.holds > 0) return;
    this.idleTimer = setTimeout(() => this.close(), this.idleMs);
    this.idleTimer.unref?.();
  }

  private start(): Promise<void> {
    if (this.ready) return this.ready;
    const env = typeof this.env === 'function' ? this.env() : this.env;
    const extra = typeof this.extraArgs === 'function' ? this.extraArgs() : (this.extraArgs ?? []);
    const child = spawnHelper('codex', ['app-server', ...extra], env ? { env } : {});
    this.child = child;
    this.buf = '';
    let stderr = '';
    child.stdout?.on('data', (d: string) => this.onData(d));
    child.stderr?.on('data', (d: string) => {
      if (stderr.length < 8192) stderr += d;
    });
    child.stdin?.on('error', () => undefined);
    child.on('error', (e) => {
      this.log(`Codex: app-server не запустился: ${e.message}`);
      this.detach(child, `не запустился: ${e.message}`);
    });
    child.on('exit', (code) => {
      if (this.child === child && code !== 0) this.log(`Codex: app-server вышел с кодом ${code}${stderr.trim() ? `: ${stderr.trim().split(/\r?\n/)[0]}` : ''}`);
      this.detach(child, `вышел с кодом ${code}`);
    });
    const ready = this.send(
      'initialize',
      { clientInfo: { name: 'qed', title: 'QED', version: this.version }, capabilities: { experimentalApi: false, requestAttestation: false } },
      this.startTimeoutMs,
    ).then(() => {
      this.write({ method: 'initialized' });
    });
    this.ready = ready;
    ready.catch(() => {
      // a failed handshake: the next request starts a new process
      if (this.child === child) this.close();
    });
    return ready;
  }

  /** Forgets `child` (exit, error, close): its requests fail, the next request starts a new one. */
  private detach(child: ChildProcess, why: string): void {
    if (this.child !== child) return;
    this.child = null;
    this.ready = null;
    this.clearIdle();
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error(`Codex app-server ${why}`));
      this.pending.delete(id);
    }
    this.emit('exit');
  }

  private write(msg: unknown): void {
    try {
      this.child?.stdin?.write(JSON.stringify(msg) + '\n');
    } catch {
      /* closing: the exit rejects the pending requests */
    }
  }

  private send(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    const child = this.child;
    if (!child) return Promise.reject(new Error('Codex app-server не запущен'));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex не ответил на ${method} за ${Math.round(timeoutMs / 1000)} с`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.write(params === undefined ? { id, method } : { id, method, params });
    });
  }

  private onData(d: string): void {
    this.buf += d;
    if (this.buf.length > 16 * 1024 * 1024) this.buf = ''; // a runaway line: dropped, its request times out
    let n: number;
    while ((n = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, n).trim();
      this.buf = this.buf.slice(n + 1);
      if (line) this.onLine(line);
    }
  }

  private onLine(line: string): void {
    let m: Record<string, unknown>;
    try {
      const v = JSON.parse(line) as unknown;
      if (!v || typeof v !== 'object' || Array.isArray(v)) return;
      m = v as Record<string, unknown>;
    } catch {
      return; // a log line on stdout: not ours
    }
    const id = m.id;
    if (typeof m.method === 'string') {
      // a request of the server to the client: none is expected without threads — answered at once, nothing waits
      if (typeof id === 'number' || typeof id === 'string') this.write({ id, error: { code: -32601, message: 'QED не выполняет запросы Codex' } });
      else this.emit('notification', m.method, m.params);
      return;
    }
    if (typeof id !== 'number') return;
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    clearTimeout(p.timer);
    const err = m.error as { code?: unknown; message?: unknown } | undefined;
    if (err && typeof err === 'object') p.reject(new CodexRpcError(typeof err.code === 'number' ? err.code : -1, typeof err.message === 'string' ? err.message : 'ошибка без текста'));
    else p.resolve(m.result);
  }
}

// ---------- answers ------------------------------------------------------------------------------

/** `account/read` → the login: ChatGPT with its plan and e-mail, an API key (Bedrock — the same for QED: pays per request), none. */
export type CodexAccount = { kind: 'chatgpt'; plan: string; email: string } | { kind: 'api-key' } | { kind: 'none' };

export function parseCodexAccount(result: unknown): CodexAccount | null {
  if (!result || typeof result !== 'object') return null;
  const r = result as { account?: unknown };
  if (!('account' in r)) return null;
  if (r.account == null) return { kind: 'none' };
  if (typeof r.account !== 'object') return null;
  const a = r.account as { type?: unknown; email?: unknown; planType?: unknown };
  if (a.type === 'chatgpt') {
    const plan = typeof a.planType === 'string' && a.planType !== 'unknown' ? a.planType : '';
    return { kind: 'chatgpt', plan, email: typeof a.email === 'string' ? a.email : '' };
  }
  if (a.type === 'apiKey' || a.type === 'amazonBedrock') return { kind: 'api-key' };
  return null;
}

/** unix seconds → ISO rounded to the minute; null when absent. */
function resetIso(sec: unknown): string | null {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec <= 0) return null;
  return new Date(Math.round((sec * 1000) / 60_000) * 60_000).toISOString();
}

export interface CodexLimits {
  windows: HelperLimitWindow[];
  plan: string;
  /** OpenAI said the included usage is used up (`ordinaryUsageAllowed: false` or `rateLimitReachedType`) */
  reached: boolean;
}

/**
 * `account/rateLimits/read` → windows: the `codex` bucket of `rateLimitsByLimitId` (else the single `rateLimits`),
 * `primary` / `secondary` by their length — up to a day is the 5 hours, longer the week (by position when the length is
 * not told). null — no window in the answer.
 */
export function parseCodexLimits(result: unknown): CodexLimits | null {
  if (!result || typeof result !== 'object') return null;
  const r = result as { rateLimits?: unknown; rateLimitsByLimitId?: unknown; ordinaryUsageAllowed?: unknown };
  const by = r.rateLimitsByLimitId && typeof r.rateLimitsByLimitId === 'object' ? (r.rateLimitsByLimitId as Record<string, unknown>) : {};
  const snap = (by.codex ?? r.rateLimits) as Record<string, unknown> | null | undefined;
  if (!snap || typeof snap !== 'object') return null;
  const windows: HelperLimitWindow[] = [];
  const add = (w: unknown, fallback: HelperLimitWindow['kind']) => {
    if (!w || typeof w !== 'object') return;
    const { usedPercent, windowDurationMins, resetsAt } = w as Record<string, unknown>;
    if (typeof usedPercent !== 'number' || !Number.isFinite(usedPercent)) return;
    const kind = typeof windowDurationMins === 'number' && windowDurationMins > 0 ? (windowDurationMins <= 24 * 60 ? 'five_hour' : 'seven_day') : fallback;
    if (windows.some((x) => x.kind === kind)) return;
    windows.push({ kind, group: '', used: Math.min(100, Math.max(0, usedPercent)), resets_at: resetIso(resetsAt) });
  };
  add(snap.primary, 'five_hour');
  add(snap.secondary, 'seven_day');
  if (!windows.length) return null;
  windows.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'five_hour' ? -1 : 1));
  const plan = typeof snap.planType === 'string' && snap.planType !== 'unknown' ? snap.planType : '';
  const reached = r.ordinaryUsageAllowed === false || (typeof snap.rateLimitReachedType === 'string' && !!snap.rateLimitReachedType);
  return { windows, plan, reached };
}
