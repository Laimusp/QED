/**
 * `qed agy-host --spec <file>` (T-250, hidden): what runs in the pty of a board's session on Antigravity. It starts the
 * session's own `agy server run` (T-331) or `agy acp` (legacy, children) and exposes a local WebSocket —
 * so the conversation lives as long as the pty, and the terminal holder keeps it over a restart of the server (T-173,
 * T-246): the server connects again on the same port (`AgyHostSpec.port`, in the pty's metadata).
 *
 * The host writes the session's journal (journal.ts): every message between agy and the server, before it passes it on.
 * A server that connects says from which line it needs the journal (`{qed:'attach', since}`): the host sends the lines
 * after it from the file, then `{qed:'attached', …}` and from then on every new line — one stream in order, nothing lost
 * between the file and the live lines. The server's requests keep their own ids (a new connection takes new ones), so the
 * answers to a connection that is gone stay in the journal and reach no one.
 *
 * What the host answers itself:
 * - session/request_permission: decline by default, grant only read-only calls in plan mode, or explicit full access.
 * - any other request of agy while no server is connected: «not supported» (nothing may wait on QED).
 *
 * With a shared server, CascadeEngine owns the stream and `agy --server` is a disposable client in the pty.
 * Only on legacy ACP: agy refuses a second process on a conversation another one holds (`presence/<id>.lock`),
 * so the terminal takes the conversation by turns. The screen of the pty says how; Enter there (or the server's
 * `{qed:'tui'}`) — when no turn runs — closes the conversation in agy acp (`session/close`), runs
 * `agy --conversation <id>` in the pty, and after it exits takes the conversation back (`session/load`, its history
 * replayed — the turns of the terminal come into the chat). If the server sends a request while the terminal is open
 * (T-258), the host holds it, closes the terminal itself, brings the conversation back to agy acp, and runs the held
 * requests in order. Never two writers at once.
 *
 * One process tree per session: agy and its terminal are children of this process; a closed pty ends them all (the
 * host kills agy.exe itself, not a wrapper — T-243).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer, type WebSocket } from 'ws';
import { killChild } from '../proc.js';
import { takeSessionLock } from '../session-lock.js';
import { isReadOnlyAgyPermission } from '../readonly-policy.js';
import { AGY_APP_DATA_DIR, agyMainHome } from '../../shared/agypaths.js';
import { CONVERSATION_BUSY, JOURNAL_MAX_BYTES, readJournal, resumeJournal, type AgyDir, type AgyEntry } from './journal.js';
import { AGY_LS_TOKEN_ENV, cascadeBusy } from './ls.js';
import { followTerminalMessages, TerminalInputLog } from './terminal-messages.js';
import { CascadeEngine, SERVER_READY_TIMEOUT_MS, serverReady } from './cascade.js';
import { CascadeRoute } from './cascade-route.js';
import { agyBridgeToken } from '../providers/agy.js';
import { ProxyError } from '../voice/proxy.js';
import { qedHome } from '../../shared/settings.js';
import { QED_OWNER_HOME_ENV, realUserHome } from '../../shared/homeguard.js';
import { writeFileAtomic } from '../../shared/store.js';
import { dropServerProfile, prepareTerminalHome } from './profile.js';

export type AgyStartErrorCode =
  | 'auth'
  | 'network-timeout'
  | 'startup-timeout'
  | 'proxy'
  | 'blocked'
  | 'eligibility'
  | 'exit'
  | 'other';

export interface AgyHostStartStatus {
  state: 'starting' | 'ready' | 'failed';
  tokenHash: string;
  port?: number;
  attempt?: number;
  code?: AgyStartErrorCode;
  message?: string;
  retryable?: boolean;
  exitCode?: number | null;
  updatedAt: number;
}

export interface AgyHostSpec {
  /** Present only for interactive, writable sessions on 1.6+. */
  server?: {
    home: string;
    args: string[];
    provider: boolean;
    /** Per-attempt wait for cli-server.json (ms); defaults to SERVER_READY_TIMEOUT_MS. */
    readyTimeoutMs?: number;
    /** Total startup budget across attempts (ms); defaults to SERVER_START_BUDGET_MS. */
    startBudgetMs?: number;
    /** Max auto-retries on definite transient network timeout before port publication (0 or 1, default 1). */
    startRetries?: number;
  };
  /** 0 lets the host bind an ephemeral port directly on 127.0.0.1 (no freePort TOCTOU race). */
  port: number;
  /** Optional path where the host atomically publishes `{ port, tokenHash }` once listening. */
  portFile?: string;
  /** Optional path where the host atomically publishes startup state/diagnostics before WS opens. */
  statusFile?: string;
  /** per-session 32-byte auth token required in `Authorization: Bearer <token>` (T-279 K2) */
  token: string;
  /** the session's journal */
  journal: string;
  /** Known on resume: reserve the conversation before spawning agy acp. */
  conversation?: string;
  /** agy's own stderr (it must not reach the screen) */
  log: string;
  /** the session's folder */
  cwd: string;
  /** `agy acp …` — the program and all its arguments */
  acp: { file: string; args: string[] };
  /** the terminal: the program and its arguments before `--conversation <id>`, its own variables (agy's profile) */
  tui: { file: string; args: string[]; env: Record<string, string> } | null;
  /** true for restricted (`read-only` / `sandbox`) subagents (T-279 H1, T-306, T-393): allow only permitted reads/commands, reject writes with `reject_once` */
  readOnly?: boolean;
  /** T-393: restricted level when `readOnly` is true (`read-only` vs `sandbox`); absent defaults to `sandbox` (fail-closed). */
  accessLevel?: 'read-only' | 'sandbox';
  /** T-349: true only when owner enabled `agent_permissions === 'full'` at launch so permitted shell commands may auto-execute */
  readAutoExec?: boolean;
  fullAccess?: boolean;
}

/** agy's stderr log is cut at this size. */
const LOG_MAX_BYTES = 4 * 1024 * 1024;
/** A request of the host to agy (closing and loading the conversation around the terminal) gives up after this. */
const HOST_REQUEST_MS = 60_000;
/** The biggest frame of the server. */
const MAX_FRAME = 64 * 1024 * 1024;
/** Total startup budget for `agy server run` inside the holder (fits cleanly inside `READY_WAIT_MS`). */
export const SERVER_START_BUDGET_MS = 55_000;
/** Pause before one automatic retry of `agy server run` after a definite transient network timeout. */
export const SERVER_RETRY_DELAY_MS = 500;
/** Short grace after an interactive auth prompt is detected so adjacent error lines flush and EOF exit completes. */
const AUTH_PROMPT_GRACE_MS = 200;
/** Bounded RAM buffer for classifying startup stdout/stderr (never persisted to statusFile or sent over WS). */
const STARTUP_OUTPUT_MAX = 32 * 1024;

const STARTUP_NETWORK_TIMEOUT_RE =
  /context deadline exceeded|client\.timeout(?: exceeded)?|tls handshake timeout|i\/o timeout|timeout awaiting response headers|connection timed out|\bETIMEDOUT\b|dial tcp[^\n]*timeout|gateway timeout|(?:http(?:\/\d(?:\.\d)?)?\s+|(?:http[\s_-]*)?(?:status(?:[\s_-]*code)?|code)\s*[:=\s]\s*)504\b|переходник antigravity не дождался ответа вовремя/i;
const STARTUP_BLOCKED_RE =
  /UNSUPPORTED_LOCATION|not available in your (?:country|region|location)|location is not supported/i;
const STARTUP_ELIGIBILITY_RE =
  /eligibility check failed|not eligible for antigravity|verifying your account|eligibility verdict/i;
const STARTUP_PROXY_RE =
  /proxyconnect|bad gateway|\b502\b|connection refused|actively refused|no connection could be made|\bECONNREFUSED\b|\bECONNRESET\b|no such host|\bENOTFOUND\b|\bEAI_AGAIN\b|x509:|certificate|remote error: tls:/i;
const STARTUP_INTERACTIVE_AUTH_RE =
  /enter (?:the )?authorization code|paste (?:the )?authorization code|(?:please )?(?:visit|open) the following url[^\n]*accounts\.google\.com|accounts\.google\.com\/o\/oauth2/i;
const STARTUP_AUTH_RE =
  /enter (?:the )?authorization code|paste (?:the )?authorization code|accounts\.google\.com\/o\/oauth2|invalid_grant|token (?:has been )?(?:expired|revoked)|failed to refresh (?:oauth )?token|not logged in|please log ?in|login required|run[^\n]*agy login|no credentials|unauthori[sz]ed|\b401\b/i;

export interface AgyStartupDiagnostic {
  code: AgyStartErrorCode;
  message: string;
  retryable: boolean;
}

/**
 * Classifies `agy server run` startup output into a fixed, safe Russian diagnostic reason.
 * Never returns raw stdout/stderr, OAuth URLs, tokens or credentials.
 */
export function classifyAgyStartupFailure(
  output: string,
  opts: { timedOut?: boolean; exitCode?: number | null } = {},
): AgyStartupDiagnostic {
  if (STARTUP_BLOCKED_RE.test(output)) {
    return {
      code: 'blocked',
      retryable: false,
      message: 'Google ограничил доступ к Antigravity → проверь доступность сервиса и настройки сети',
    };
  }
  if (STARTUP_ELIGIBILITY_RE.test(output)) {
    return {
      code: 'eligibility',
      retryable: false,
      message: 'Google ещё проверяет аккаунт Antigravity → повтори через минуту или проверь вход',
    };
  }
  if (STARTUP_NETWORK_TIMEOUT_RE.test(output)) {
    return {
      code: 'network-timeout',
      retryable: true,
      message: 'локальный сервер Antigravity не дождался ответа сети → проверь прокси и повтори запуск',
    };
  }
  if (STARTUP_PROXY_RE.test(output)) {
    return {
      code: 'proxy',
      retryable: false,
      message: 'локальный сервер Antigravity не достучался до сети → проверь интернет и настройки прокси',
    };
  }
  if (STARTUP_AUTH_RE.test(output)) {
    return {
      code: 'auth',
      retryable: false,
      message: 'Antigravity требует вход в аккаунт → запусти agy login в терминале и начни сессию снова',
    };
  }
  if (opts.timedOut) {
    return {
      code: 'startup-timeout',
      retryable: false,
      message: 'локальный сервер Antigravity не запустился вовремя → проверь сеть, вход через agy login и версию agy',
    };
  }
  return {
    code: 'exit',
    retryable: false,
    message: 'не запустил локальный сервер → проверь вход через agy login и версию agy',
  };
}

class StartupFailure extends Error {
  constructor(
    readonly code: AgyStartErrorCode,
    message: string,
    readonly exitCode: number | null = 1,
  ) {
    super(message);
    this.name = 'StartupFailure';
  }
}

/** Strips URLs/query strings from arbitrary exception messages before writing to statusFile. */
function safeHostError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  const clean = raw.replace(/https?:\/\/\S+/gi, '[url]').replace(/\s+/g, ' ').trim();
  return clean ? clean.slice(0, 240) : 'локальный сервер Antigravity не запустился';
}

interface StartupHooks {
  onChunk: (chunk: Buffer) => void;
  onExit: (code: number | null) => void;
  onError: (err: Error) => void;
}

/** SHA-256 hex digest of a host session token (published next to the bound port so stale files never match). */
export function hostTokenHash(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function tokenMatches(expected: string, actual: string): boolean {
  if (!expected || !actual) return false;
  const a = createHash('sha256').update(expected, 'utf8').digest();
  const b = createHash('sha256').update(actual, 'utf8').digest();
  return timingSafeEqual(a, b) && expected.length === actual.length;
}

export function readSpec(file: string): AgyHostSpec {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<AgyHostSpec>;
  if (typeof raw.port !== 'number' || !Number.isInteger(raw.port) || raw.port < 0 || raw.port > 65535) throw new Error('нет порта');
  if (typeof raw.token !== 'string' || !raw.token.trim()) throw new Error('нет токена');
  if (typeof raw.journal !== 'string' || !raw.journal) throw new Error('нет журнала');
  if (!raw.acp || typeof raw.acp.file !== 'string' || !Array.isArray(raw.acp.args)) throw new Error('нет команды agy');
  const tui = raw.tui && typeof raw.tui.file === 'string' && Array.isArray(raw.tui.args) ? { file: raw.tui.file, args: raw.tui.args.map(String), env: raw.tui.env && typeof raw.tui.env === 'object' ? Object.fromEntries(Object.entries(raw.tui.env).map(([k, v]) => [k, String(v)])) : {} } : null;
  if (raw.server && (typeof raw.server.home !== 'string' || !raw.server.home || !Array.isArray(raw.server.args) || !tui || raw.readOnly))
    throw new Error('неверные настройки локального сервера Antigravity');
  return {
    port: raw.port,
    ...(typeof raw.portFile === 'string' && raw.portFile ? { portFile: raw.portFile } : {}),
    ...(typeof raw.statusFile === 'string' && raw.statusFile ? { statusFile: raw.statusFile } : {}),
    token: raw.token.trim(),
    journal: raw.journal,
    ...(typeof raw.conversation === 'string' && raw.conversation ? { conversation: raw.conversation } : {}),
    log: typeof raw.log === 'string' && raw.log ? raw.log : `${raw.journal}.agy.log`,
    cwd: typeof raw.cwd === 'string' && raw.cwd ? raw.cwd : process.cwd(),
    acp: { file: raw.acp.file, args: raw.acp.args.map(String) },
    ...(raw.server
      ? {
          server: {
            home: raw.server.home,
            args: raw.server.args.map(String),
            provider: raw.server.provider === true,
            ...(typeof raw.server.readyTimeoutMs === 'number' && Number.isFinite(raw.server.readyTimeoutMs) && raw.server.readyTimeoutMs > 0
              ? { readyTimeoutMs: Math.floor(raw.server.readyTimeoutMs) }
              : {}),
            ...(typeof raw.server.startBudgetMs === 'number' && Number.isFinite(raw.server.startBudgetMs) && raw.server.startBudgetMs > 0
              ? { startBudgetMs: Math.floor(raw.server.startBudgetMs) }
              : {}),
            ...(typeof raw.server.startRetries === 'number' && Number.isInteger(raw.server.startRetries) && raw.server.startRetries >= 0
              ? { startRetries: Math.min(raw.server.startRetries, 1) }
              : {}),
          },
        }
      : {}),
    tui,
    ...(raw.fullAccess === true && !raw.readOnly ? { fullAccess: true } : {}),
    ...(raw.readOnly === true ? { readOnly: true, ...(raw.accessLevel === 'read-only' ? { accessLevel: 'read-only' as const } : raw.accessLevel === 'sandbox' ? { accessLevel: 'sandbox' as const } : {}) } : {}),
    ...(raw.readOnly === true && raw.readAutoExec === true ? { readAutoExec: true } : {}),
  };
}

/** A copy of a message for the journal: the pictures' data left out (a few MB each), their size kept. */
export function journalCopy(m: Record<string, unknown>): Record<string, unknown> {
  const strip = (part: unknown): unknown => {
    if (!part || typeof part !== 'object' || Array.isArray(part)) return part;
    const p = part as Record<string, unknown>;
    if (p.type === 'image' && typeof p.data === 'string') return { ...p, data: '', bytes: Math.floor((p.data.length * 3) / 4) };
    return part;
  };
  const params = m.params && typeof m.params === 'object' && !Array.isArray(m.params) ? (m.params as Record<string, unknown>) : null;
  if (!params) return m;
  if (m.method === 'authenticate') {
    const meta = params._meta && typeof params._meta === 'object' && !Array.isArray(params._meta) ? (params._meta as Record<string, unknown>) : null;
    if (meta && typeof meta.apiKey === 'string') {
      return { ...m, params: { ...params, _meta: { ...meta, apiKey: '[redacted]' } } };
    }
  }
  if (m.method === 'session/prompt' && Array.isArray(params.prompt) && params.prompt.some((p) => (p as { type?: unknown })?.type === 'image')) {
    return { ...m, params: { ...params, prompt: params.prompt.map(strip) } };
  }
  const u = params.update && typeof params.update === 'object' ? (params.update as Record<string, unknown>) : null;
  if (m.method === 'session/update' && u && u.sessionUpdate === 'user_message_chunk' && (u.content as { type?: unknown } | undefined)?.type === 'image') {
    return { ...m, params: { ...params, update: { ...u, content: strip(u.content) } } };
  }
  return m;
}

/** The terminal on the chat's model: the family and the level (agy refuses `--model x-low --effort low` and a whole id alone). */
export function tuiModelArgs(m: { id: string; family: string; level: string }): string[] {
  // the terminal knows no whole id with its level (`gemini-3.8-flash-low` «is not recognized», live 22.11): the family and `--effort`
  const whole = /^(.+)-(low|medium|high|xhigh|max)$/.exec(m.id);
  if (whole) return ['--model', whole[1], '--effort', whole[2]];
  if (m.id) return ['--model', m.id];
  return [...(m.family ? ['--model', m.family] : []), ...(m.level ? ['--effort', m.level] : [])];
}

const TERMINAL_WAIT = 'Терминал Antigravity откроется после запуска и окончания текущего хода.';
const TERMINAL_EXIT = 'Enter — снова открыть терминал Antigravity.';

/** How often the host checks whether a busy TUI finished its turn before returning to chat. */
const TUI_BUSY_POLL_MS = 500;
/** Methods that touch the active conversation (or its auth mode) and must wait until TUI returns to chat. */
const SESSION_METHODS_RE = /^(?:authenticate|session\/(prompt|new|load|resume|set_model|set_config_option))$/;

interface TerminalClose {
  stopping: boolean;
  unconfirmedSince?: number;
}

export interface AgyHostOptions {
  /** Whether the host owns a real interactive pty (clears/resets screen); false in tests. */
  interactive?: boolean;
  /** Whether the TUI process `pid` is currently running a turn on `sessionId`; defaults to agy's language server. */
  isTuiBusy?: (pid: number, sessionId: string) => Promise<boolean | null>;
  /** Poll interval while waiting for a running TUI turn to finish. */
  tuiPollMs?: number;
}

function say(line: string): void {
  process.stdout.write(`${line}\r\n`);
}

export class AgyHost {
  private cascade?: CascadeEngine;
  private route?: CascadeRoute;
  private readonly lifetime = new AbortController();
  private readonly spec: AgyHostSpec;
  private readonly interactive: boolean;
  private readonly isTuiBusy: (pid: number, sessionId: string) => Promise<boolean | null>;
  private readonly tuiPollMs: number;
  private seq = 0;
  private readonly conversations = new Map<string, { release: () => void; opened: boolean; loading: number }>();
  private unlockJournal?: () => void;
  private agy: ChildProcess | null = null;
  private tui: ChildProcess | null = null;
  private serverEnv?: NodeJS.ProcessEnv;
  private lastHandledStop = 0;
  private refreshModel = false;
  private tuiInput: TerminalInputLog | null = null;
  private client: WebSocket | null = null;
  /** authenticated sockets connected before `{ qed: 'attach' }` (e.g. waitReady probes): never disturb `this.client` */
  private readonly pending = new Set<WebSocket>();
  private live = false;
  private wss: WebSocketServer | null = null;
  private boundPort: number;
  private buf = '';
  /** the conversation agy holds now (its `sessionId`) and how the server opened it */
  sessionId: string | null = null;
  private sessionParams: Record<string, unknown> = {};
  /** `session/close` is in flight before spawning the terminal */
  private openingTui = false;
  /** returning the conversation from the terminal back to chat (waits if TUI is mid-turn) */
  private closingTui: TerminalClose | null = null;
  /** the conversation is coming back from the terminal: the server's messages wait in `held` */
  private reloading = false;
  /** A failed load has no conversation to write to. Retry it on the next use. */
  private retryLoad = false;
  /** a board asked to open the terminal while reloading — open once reload finishes */
  private wantTui = false;
  private tuiCheckTimer: NodeJS.Timeout | null = null;
  private readonly held: Array<Record<string, unknown>> = [];
  /** how the server initialized agy: a new agy (after the terminal) is initialized the same way */
  private initParams: Record<string, unknown> = { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'qed', version: '0' } };
  /** the model the server set last: a whole id (`set_model`) or a family and a level (`set_config_option`) */
  private model: { id: string; family: string; level: string } = { id: '', family: '', level: '' };
  /** T-303: in-band ACP auth kept in RAM only (never written to disk) so TUI and post-TUI restarts preserve QED provider mode */
  private authMode: 'oauth' | 'gemini-api-key' | null = null;
  private authApiKey: string | null = null;
  /** requests of the server whose kind matters to the host: their answers name the conversation */
  private readonly asked = new Map<string, { method: string; load?: { sessionId: string; params: Record<string, unknown> } }>();
  /** prompts sent, not answered */
  private readonly prompts = new Set<string>();
  private hostN = 0;
  private readonly hostWait = new Map<string, (m: Record<string, unknown>) => void>();
  private logged = 0;
  private log: fs.WriteStream | null = null;
  private done: ((code: number) => void) | null = null;
  private exiting = false;
  private agyExit: Promise<void> = Promise.resolve();
  private tuiExit: Promise<void> = Promise.resolve();
  private finished: Promise<number> | null = null;
  private startupPublished = false;
  private startupHooks: StartupHooks | null = null;

  constructor(spec: AgyHostSpec, opts: AgyHostOptions = {}) {
    this.spec = spec;
    this.boundPort = spec.port;
    this.interactive = opts.interactive === true;
    this.isTuiBusy = opts.isTuiBusy ?? ((pid, sid) => cascadeBusy(pid, process.env[AGY_LS_TOKEN_ENV] ?? '', sid));
    this.tuiPollMs = opts.tuiPollMs ?? TUI_BUSY_POLL_MS;
  }

  /** Actual bound local WebSocket port (0 until listening when `spec.port === 0`). */
  get port(): number {
    return this.boundPort;
  }

  /** A line of the journal, then to the server if it listens. */
  write(d: AgyDir, m: Record<string, unknown>): AgyEntry {
    return this.writeChecked(d, m, true).entry;
  }

  /** Appends one entry to the journal and reports disk errors explicitly (`sendOnError` false skips WS broadcast on failure). */
  private writeChecked(d: AgyDir, m: Record<string, unknown>, sendOnError: boolean): { entry: AgyEntry; error?: string } {
    const e: AgyEntry = { s: ++this.seq, t: Date.now(), d, m: d === 'e' ? m : journalCopy(m) };
    let error: string | undefined;
    try {
      fs.appendFileSync(this.spec.journal, `${JSON.stringify(e)}\n`);
    } catch (err) {
      error = (err as Error).message;
      say(`QED: журнал сессии не записан: ${error}`);
    }
    if ((!error || sendOnError) && this.live && this.client) {
      try {
        this.client.send(JSON.stringify(e));
      } catch {
        /* the close drops it */
      }
    }
    return error ? { entry: e, error } : { entry: e };
  }

  get tuiOpen(): boolean {
    return this.tui !== null;
  }

  busy(): boolean {
    return this.prompts.size > 0 || !!this.cascade?.busy;
  }

  /** Runs agy and the WebSocket; resolves with the exit code once agy (or the host) is done. */
  run(): Promise<number> {
    return this.finished ??= this.runLocked();
  }

  private reserveConversation(id: string) {
    const key = id.toLowerCase();
    const existing = this.conversations.get(key);
    if (existing) return existing;
    const name = createHash('sha256').update(key).digest('hex');
    const release = takeSessionLock(path.join(agyMainHome(), 'conversation-locks', name));
    if (!release) throw new Error('разговор Antigravity уже открыт другой сессией');
    const claim = { release, opened: false, loading: 0 };
    this.conversations.set(key, claim);
    return claim;
  }

  /** A reservation made before accepting a load is released if no request actually opened it. */
  private finishLoad(id: string, opened: boolean): void {
    const key = id.toLowerCase();
    const claim = this.conversations.get(key)!;
    claim.loading--;
    if (opened) claim.opened = true;
    if (!claim.opened && !claim.loading) {
      this.conversations.delete(key);
      claim.release();
    }
  }

  private publishStatus(patch: Omit<AgyHostStartStatus, 'tokenHash' | 'updatedAt'>): void {
    if (!this.spec.statusFile) return;
    const payload: AgyHostStartStatus = {
      ...patch,
      tokenHash: hostTokenHash(this.spec.token),
      updatedAt: Date.now(),
    };
    try {
      fs.mkdirSync(path.dirname(this.spec.statusFile), { recursive: true });
      writeFileAtomic(this.spec.statusFile, JSON.stringify(payload), { mode: 0o600 });
    } catch {
      /* best effort: never crash a healthy host because statusFile failed */
    }
  }

  private async runLocked(): Promise<number> {
    const { journal, conversation } = this.spec;
    try {
      this.publishStatus({ state: 'starting', attempt: 1 });
      const release = takeSessionLock(journal + '.lock');
      if (!release) throw new Error('журнал Antigravity уже открыт другой сессией');
      this.unlockJournal = release;
      if (conversation) this.reserveConversation(conversation);
      if ((fs.statSync(journal, { throwIfNoEntry: false })?.size ?? 0) > JOURNAL_MAX_BYTES) fs.writeFileSync(journal, '');
      this.seq = resumeJournal(journal);
      const stopped = new Promise<number>((resolve) => {
        this.done = resolve;
      });
      if (this.spec.server && !this.spec.readOnly) await this.startServer(this.spec.server);
      else this.startAgy();
      if (this.exiting) return await stopped;
      this.listen();
      return await stopped;
    } catch (e) {
      const code = e instanceof StartupFailure ? e.code : e instanceof ProxyError ? 'proxy' : 'other';
      const message = e instanceof StartupFailure || e instanceof ProxyError ? e.message : safeHostError(e);
      const exitCode = e instanceof StartupFailure && typeof e.exitCode === 'number' ? e.exitCode : 1;
      if (!this.startupPublished) {
        this.publishStatus({ state: 'failed', code, message, retryable: false, exitCode });
      }
      if (!this.exiting) say(`QED: Antigravity не запущен — ${message}`);
      this.stop(exitCode || 1);
      return exitCode || 1;
    } finally {
      await Promise.all([this.agyExit, this.tuiExit]);
      if (this.spec.server && this.unlockJournal) dropServerProfile(this.spec.server.home);
      for (const claim of this.conversations.values()) claim.release();
      this.unlockJournal?.();
    }
  }

  private async startServer(server: NonNullable<AgyHostSpec['server']>): Promise<void> {
    const token = process.env[AGY_LS_TOKEN_ENV];
    if (!token) throw new Error('Нет ключа локального сервера Antigravity');
    this.route = new CascadeRoute(process.env, agyBridgeToken(this.spec.token),
      (id, index) => this.cascade?.context(id, index) ?? Promise.resolve(''), server.provider,
      id => this.cascade?.owns(id) === true);
    const cloud = await this.route.listen();
    if (this.exiting) { this.route.close(); return; }
    const ownerHome = realUserHome(process.env);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      QED_HOME: qedHome(),
      QED_CWD: this.spec.cwd,
      [QED_OWNER_HOME_ENV]: ownerHome,
      USERPROFILE: server.home,
      CLOUD_CODE_URL: cloud,
      ...(process.platform !== 'win32' ? { HOME: server.home } : {}),
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    };
    delete env.GEMINI_API_KEY;
    delete env.GOOGLE_API_KEY;
    this.serverEnv = env;

    const budgetMs = server.startBudgetMs ?? SERVER_START_BUDGET_MS;
    const perAttemptMs = server.readyTimeoutMs ?? SERVER_READY_TIMEOUT_MS;
    const maxRetries = server.startRetries ?? 1;
    const deadline = Date.now() + budgetMs;
    const minRetryMs = Math.min(3_000, Math.floor(budgetMs * 0.25));
    const descriptorFile = path.join(server.home, '.gemini', AGY_APP_DATA_DIR, 'daemon', 'cli-server.json');

    for (let attempt = 0; ; attempt++) {
      if (this.exiting) return;
      if (attempt > 0) {
        try { fs.rmSync(descriptorFile, { force: true }); } catch { /* absent */ }
        this.publishStatus({ state: 'starting', attempt: attempt + 1 });
        const waitMs = Math.min(SERVER_RETRY_DELAY_MS, Math.max(0, deadline - Date.now()));
        if (waitMs > 0) {
          try { await delay(waitMs, null, { signal: this.lifetime.signal }); }
          catch { return; }
        }
        if (this.exiting) return;
      }

      let startupOut = '';
      let exitCode: number | null | undefined = undefined;
      let spawnErr: Error | null = null;
      let interactiveAuth = false;
      let authGraceTimer: NodeJS.Timeout | null = null;
      const attemptAbort = new AbortController();
      const onLifetimeAbort = () => attemptAbort.abort(this.lifetime.signal.reason);
      this.lifetime.signal.addEventListener('abort', onLifetimeAbort, { once: true });

      const hooks: StartupHooks = {
        onChunk: (chunk) => {
          if (startupOut.length < STARTUP_OUTPUT_MAX) {
            startupOut += chunk.toString('utf8').slice(0, STARTUP_OUTPUT_MAX - startupOut.length);
          }
          if (!interactiveAuth && STARTUP_INTERACTIVE_AUTH_RE.test(startupOut)) {
            interactiveAuth = true;
            authGraceTimer = setTimeout(() => attemptAbort.abort(new Error('interactive-auth')), AUTH_PROMPT_GRACE_MS);
            authGraceTimer.unref?.();
          }
        },
        onExit: (code) => {
          exitCode = code ?? 1;
          attemptAbort.abort(new Error('child-exited'));
        },
        onError: (err) => {
          spawnErr = err;
          attemptAbort.abort(err);
        },
      };
      this.startupHooks = hooks;

      const child = this.startAgy(server.args, env);
      if (!child.pid) {
        this.startupHooks = null;
        this.lifetime.signal.removeEventListener('abort', onLifetimeAbort);
        if (authGraceTimer) clearTimeout(authGraceTimer);
        throw new StartupFailure('exit', 'Не запустился локальный сервер Antigravity', 1);
      }

      try {
        const remainingMs = Math.max(50, Math.min(perAttemptMs, deadline - Date.now()));
        const { ls, descriptor } = await serverReady(server.home, child.pid, token, attemptAbort.signal, remainingMs);
        if (authGraceTimer) clearTimeout(authGraceTimer);
        this.lifetime.signal.removeEventListener('abort', onLifetimeAbort);
        if (this.exiting) return;
        if (this.spec.tui) {
          const port = this.route.terminal(ls.port, token, () => this.cascade!.beforeTerminalSend());
          const home = prepareTerminalHome(server.home, descriptor, port);
          this.spec.tui.env = { ...this.spec.tui.env, USERPROFILE: home, ...(process.platform !== 'win32' ? { HOME: home } : {}) };
        }
        this.cascade = new CascadeEngine(ls, this.spec.cwd, this.route, {
          message: m => this.fromAgyMessage(m),
          request: m => this.write('h', m),
          note: text => this.write('e', { ev: 'note', text, level: 'error' }),
          log: line => this.log?.write(line + '\n'),
          model: (id, fromBoard) => {
            if (fromBoard && this.tui && this.model.id !== id) this.refreshModel = true;
            this.model = { id, family: '', level: '' };
            if (!this.cascade?.busy) this.refreshTuiModel();
          },
          idle: () => this.refreshTuiModel(),
          accepted: id => this.sendPromptAccepted(id),
        }, this.spec.fullAccess === true);
        this.startupHooks = null;
        if (child.exitCode !== null || child.signalCode !== null) {
          this.agyGone(child.exitCode, child.exitCode === 0 ? '' : `вышел с кодом ${child.exitCode}`);
        }
        return;
      } catch {
        if (authGraceTimer) clearTimeout(authGraceTimer);
        this.lifetime.signal.removeEventListener('abort', onLifetimeAbort);
        if (this.exiting) {
          this.startupHooks = null;
          return;
        }
        if (child.exitCode === null && child.signalCode === null) killChild(child);
        // Drain final stdout/stderr chunks flushed right before exit (e.g. context deadline exceeded).
        await Promise.race([this.agyExit, delay(200).catch(() => undefined)]);
        this.startupHooks = null;
        if (this.exiting) return;
        if (spawnErr) {
          const msg = `не запустился: ${(spawnErr as Error).message}`;
          this.write('e', { ev: 'exit', code: null, why: msg });
          throw new StartupFailure('exit', msg, 1);
        }
        const timedOut = exitCode === undefined && !interactiveAuth;
        const diag = classifyAgyStartupFailure(startupOut, { timedOut, exitCode });
        const remaining = deadline - Date.now();
        if (diag.retryable && attempt < maxRetries && remaining >= minRetryMs) {
          say('QED: локальный сервер Antigravity не дождался ответа сети — повторяю запуск…');
          this.log?.write('QED: повтор запуска локального сервера Antigravity после временного сетевого сбоя\n');
          this.agy = null;
          continue;
        }
        const code = exitCode ?? 1;
        this.write('e', { ev: 'exit', code, why: diag.message });
        throw new StartupFailure(diag.code, diag.message, code);
      }
    }
  }

  private refreshTuiModel(): void {
    if (!this.refreshModel) return;
    this.refreshModel = false;
    if (!this.tui || this.closingTui || this.exiting) return;
    this.wantTui = true;
    this.requestCloseTui();
  }

  private startAgy(args = this.spec.acp.args, env = process.env): ChildProcess {
    const { file } = this.spec.acp;
    fs.mkdirSync(path.dirname(this.spec.log), { recursive: true });
    try {
      this.logged = fs.statSync(this.spec.log).size;
    } catch {
      this.logged = 0;
    }
    const fresh = this.logged > LOG_MAX_BYTES;
    if (fresh) this.logged = 0;
    this.log?.end();
    this.log = fs.createWriteStream(this.spec.log, { flags: fresh ? 'w' : 'a' });
    const childEnv: NodeJS.ProcessEnv = { ...env, QED_CWD: this.spec.cwd };
    // Close stdin for `agy server run` so an auth/network timeout cannot block 60s waiting for `Enter the authorization code:`.
    const isSharedServer = Boolean(this.spec.server && !this.spec.readOnly);
    const stdio: ['ignore' | 'pipe', 'pipe', 'pipe'] = isSharedServer ? ['ignore', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'];
    const agy = spawn(file, args, { cwd: this.spec.cwd, stdio, windowsHide: true, env: childEnv });
    this.agy = agy;
    this.agyExit = new Promise<void>((resolve) => {
      agy.once('close', () => resolve());
    });
    const logChunk = (d: Buffer) => {
      if (this.agy === agy) this.startupHooks?.onChunk(d);
      const room = LOG_MAX_BYTES - this.logged;
      if (room <= 0) return;
      this.logged += Math.min(room, d.length);
      this.log?.write(d.subarray(0, room));
    };
    if (isSharedServer) agy.stdout?.on('data', logChunk);
    else agy.stdout?.setEncoding('utf8').on('data', (d: string) => this.fromAgy(d));
    agy.stderr?.on('data', logChunk);
    agy.stdin?.on('error', () => undefined);
    // the exit of an agy the host replaced itself (after the terminal) is no end of the session
    agy.on('error', (e) => {
      if (this.agy !== agy) return;
      if (this.startupHooks) this.startupHooks.onError(e);
      else this.agyGone(null, `не запустился: ${e.message}`);
    });
    agy.on('exit', (code) => {
      if (this.agy !== agy) return;
      if (this.startupHooks) {
        this.startupHooks.onExit(code);
        return;
      }
      if (isSharedServer && !this.cascade) {
        this.agyGone(code || 1, 'не запустил локальный сервер → проверь вход через agy login и версию agy');
      } else this.agyGone(code, code === 0 ? '' : `вышел с кодом ${code}`);
    });
    this.write('e', { ev: 'start', ...(agy.pid ? { pid: agy.pid } : {}), ...(isSharedServer ? { shared: true } : {}) });
    return agy;
  }

  private agyGone(code: number | null, why: string): void {
    if (this.exiting) return;
    if (!this.startupPublished) {
      this.publishStatus({
        state: 'failed',
        code: 'exit',
        message: why ? safeHostError(new Error(why)) : 'Antigravity завершился при запуске',
        retryable: false,
        exitCode: code,
      });
    }
    this.exiting = true;
    this.write('e', { ev: 'exit', code, ...(why ? { why } : {}) });
    if (why) say(`QED: Antigravity ${why} — подробности в ${this.spec.log}`);
    this.stop(code ?? 1);
  }

  /** agy's stdout: one JSON-RPC message per line. */
  private fromAgy(d: string): void {
    this.buf += d;
    for (;;) {
      const nl = this.buf.indexOf('\n');
      if (nl < 0) break;
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (!line) continue;
      let m: Record<string, unknown>;
      try {
        const v = JSON.parse(line) as unknown;
        if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
        m = v as Record<string, unknown>;
      } catch {
        continue;
      }
      this.fromAgyMessage(m);
    }
  }

  private fromAgyMessage(m: Record<string, unknown>): void {
    const id = m.id === undefined || m.id === null ? null : String(m.id);
    const method = typeof m.method === 'string' ? m.method : '';
    const request = !method && id ? this.asked.get(id) : undefined;
    if (request?.load) {
      const { sessionId, params } = request.load;
      this.finishLoad(sessionId, !m.error);
      if (!m.error) {
        this.sessionId = sessionId;
        this.sessionParams = params;
      }
    }
    if (request?.method === 'session/new') {
      const result = m.result as { sessionId?: unknown } | undefined;
      if (typeof result?.sessionId === 'string') {
        try {
          this.reserveConversation(result.sessionId).opened = true;
        } catch (e) {
          this.write('h', { jsonrpc: '2.0', id: m.id, error: { code: CONVERSATION_BUSY, message: (e as Error).message } });
          this.stop(1);
          return;
        }
      }
    }
    // an answer to the host's own request: journal it, the host goes on
    if (!method && id && this.hostWait.has(id)) {
      this.write('a', m);
      const w = this.hostWait.get(id)!;
      this.hostWait.delete(id);
      w(m);
      return;
    }
    this.write('a', m);
    if (!method && id) {
      // an answer to the server's request: what it opened, a prompt that ended
      const kind = request?.method;
      this.asked.delete(id);
      this.prompts.delete(id);
      const result = m.result && typeof m.result === 'object' ? (m.result as Record<string, unknown>) : null;
      if (kind === 'session/new' && result && typeof result.sessionId === 'string') {
        this.sessionId = result.sessionId;
        if (this.cascade && this.tui) {
          this.wantTui = true;
          this.requestCloseTui();
        }
      }
      if (kind) this.openWantedTui();
      return;
    }
    if (method && id !== null) this.agyRequest(m, method);
  }

  /** A request of agy to its client. */
  private agyRequest(m: Record<string, unknown>, method: string): void {
    if (method === 'session/request_permission') {
      const params = m.params && typeof m.params === 'object' ? (m.params as Record<string, unknown>) : {};
      const options = Array.isArray(params.options) ? (params.options as Array<Record<string, unknown>>) : [];
      const full = !this.spec.readOnly && this.spec.fullAccess === true;
      const read =
        this.spec.readOnly === true &&
        isReadOnlyAgyPermission(params, {
          cwd: this.spec.cwd,
          allowShell: this.spec.readAutoExec === true,
          accessLevel: this.spec.accessLevel === 'read-only' ? 'read-only' : 'sandbox',
        });
      const option = full || read
        ? options.find(o => o?.kind === 'allow_once') ?? (full ? options.find(o => o?.kind === 'allow_always') : undefined)
        : options.find(o => o?.kind === 'reject_once');
      const outcome = option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' };
      this.toAgy('h', { jsonrpc: '2.0', id: m.id, result: { outcome } });
      return;
    }
    if (this.live && this.client) return; // the server answers it (it got the line)
    this.toAgy('h', { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `QED не выполняет ${method}` } });
  }

  private sendPromptAccepted(id: string): void {
    if (!id || !this.live || !this.client) return;
    try {
      this.client.send(JSON.stringify({ qed: 'prompt-accepted', id }));
    } catch {
      /* the close drops it */
    }
  }

  private toAgy(d: AgyDir, m: Record<string, unknown>): void {
    this.write(d, m);
    if (this.cascade) {
      this.cascade.accept(m);
      return;
    }
    try {
      if (this.agy?.stdin && !this.agy.stdin.destroyed) {
        this.agy.stdin.write(`${JSON.stringify(m)}\n`);
        if (d === 'c' && m.method === 'session/prompt' && m.id !== undefined && m.id !== null) {
          this.sendPromptAccepted(String(m.id));
        }
      }
    } catch {
      /* agy is gone: its exit ends the host */
    }
  }

  /** A request of the host itself to agy. */
  private hostRequest(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = `qedhost:${++this.hostN}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.hostWait.delete(id);
        resolve({ error: { code: -32000, message: `agy не ответил на ${method}` } });
      }, HOST_REQUEST_MS);
      this.hostWait.set(id, (m) => {
        clearTimeout(timer);
        resolve(m);
      });
      this.toAgy('h', { jsonrpc: '2.0', id, method, params });
    });
  }

  // ---------- the server's connection --------------------------------------------------------------------------

  private listen(): void {
    const wss = new WebSocketServer({
      host: '127.0.0.1',
      port: this.spec.port,
      maxPayload: MAX_FRAME,
      verifyClient: ({ req }, done) => {
        // Any browser WebSocket sends an Origin header (including `null`); reject all browser cross-origin attempts (T-279 K2)
        if (req.headers.origin !== undefined) {
          done(false, 403, 'Forbidden');
          return;
        }
        const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
        const m = /^Bearer\s+(\S+)$/i.exec(auth.trim());
        if (!m || !tokenMatches(this.spec.token, m[1])) {
          done(false, 401, 'Unauthorized');
          return;
        }
        done(true);
      },
    });
    this.wss = wss;
    wss.on('listening', () => {
      if (this.exiting) return;
      const addr = wss.address();
      const actual = addr && typeof addr === 'object' ? addr.port : 0;
      if (actual > 0) this.boundPort = actual;
      if (this.spec.portFile && actual > 0) {
        try {
          writeFileAtomic(this.spec.portFile, JSON.stringify({ port: actual, tokenHash: hostTokenHash(this.spec.token) }), { mode: 0o600 });
        } catch (e) {
          const msg = `порт Antigravity не записан: ${(e as Error).message}`;
          if (!this.startupPublished) this.publishStatus({ state: 'failed', code: 'other', message: safeHostError(new Error(msg)), retryable: false, exitCode: 1 });
          say(`QED: ${msg}`);
          this.stop(1);
          return;
        }
      }
      this.startupPublished = true;
      if (actual > 0) this.publishStatus({ state: 'ready', port: actual });
    });
    wss.on('error', (e) => {
      const msg = `порт ${this.spec.port} для сервера QED не открыт: ${e.message}`;
      if (!this.startupPublished) this.publishStatus({ state: 'failed', code: 'other', message: safeHostError(new Error(msg)), retryable: false, exitCode: 1 });
      say(`QED: ${msg}`);
      this.stop(1);
    });
    wss.on('connection', (ws) => {
      // Do not replace the active client until this authenticated socket explicitly sends `{ qed: 'attach' }` (T-279 K2)
      this.pending.add(ws);
      ws.on('message', (data) => this.fromClient(ws, String(data)));
      ws.on('close', () => {
        this.pending.delete(ws);
        if (this.client !== ws) return;
        this.client = null;
        this.live = false;
        this.cascade?.disconnected();
      });
      ws.on('error', () => undefined);
    });
  }

  private fromClient(ws: WebSocket, text: string): void {
    let m: Record<string, unknown>;
    try {
      const v = JSON.parse(text) as unknown;
      if (!v || typeof v !== 'object' || Array.isArray(v)) return;
      m = v as Record<string, unknown>;
    } catch {
      return;
    }
    if (m.qed === 'attach') {
      this.pending.delete(ws);
      if (this.client !== ws) {
        const old = this.client;
        this.client = ws;
        this.live = false;
        if (old) {
          try {
            old.close();
          } catch {
            /* gone */
          }
        }
      }
      this.control(ws, m);
      return;
    }
    if (ws !== this.client) return;
    if (typeof m.qed === 'string') {
      this.control(ws, m);
      return;
    }
    if ((m.method === 'session/load' || m.method === 'session/resume') && m.id != null) {
      const sid = (m.params as { sessionId?: unknown } | null)?.sessionId;
      if (typeof sid === 'string') {
        try { this.reserveConversation(sid).loading++; }
        catch (e) {
          this.write('h', { jsonrpc: '2.0', id: m.id, error: { code: CONVERSATION_BUSY, message: (e as Error).message } });
          return;
        }
      }
    }
    // the conversation is in the terminal or coming back from it: hold server messages and return conversation to chat
    if (!this.cascade && (this.reloading || this.openingTui || this.tuiOpen)) {
      this.held.push(m);
      if (this.openingTui || this.tuiOpen) {
        this.wantTui = false;
        this.requestCloseTui();
      }
      return;
    }
    if (this.retryLoad && this.sessionId) {
      this.held.push(m);
      void this.returnFromTui(this.sessionId);
      return;
    }
    this.toAgyFromClient(m);
  }

  private toAgyFromClient(m: Record<string, unknown>): void {
    const method = typeof m.method === 'string' ? m.method : '';
    const id = m.id === undefined || m.id === null ? null : String(m.id);
    if (method && id !== null) {
      if (!this.cascade && (this.tuiOpen || this.openingTui) && SESSION_METHODS_RE.test(method)) {
        this.wantTui = false;
        this.held.push(m);
        this.requestCloseTui();
        return;
      }
      if (method === 'initialize') this.initParams = m.params && typeof m.params === 'object' ? (m.params as Record<string, unknown>) : {};
      if (!this.cascade && method === 'authenticate') {
        const params = m.params && typeof m.params === 'object' ? (m.params as Record<string, unknown>) : {};
        const mid = typeof params.methodId === 'string' ? params.methodId : '';
        if (mid === 'gemini-api-key') {
          const meta = params._meta && typeof params._meta === 'object' && !Array.isArray(params._meta) ? (params._meta as Record<string, unknown>) : null;
          this.authMode = 'gemini-api-key';
          this.authApiKey = typeof meta?.apiKey === 'string' && meta.apiKey ? meta.apiKey : null;
        } else if (mid === 'oauth-personal' || mid === 'oauth-business') {
          this.authMode = 'oauth';
          this.authApiKey = null;
        }
      }
      if (method === 'session/prompt') this.prompts.add(id);
      const params = m.params && typeof m.params === 'object' ? (m.params as Record<string, unknown>) : {};
      const load = (method === 'session/load' || method === 'session/resume') && typeof params.sessionId === 'string'
        ? { sessionId: params.sessionId, params } : undefined;
      this.asked.set(id, { method, load });
      if (method === 'session/new') this.sessionParams = params;
      // the model the chat runs on: the terminal opens on the same (`--model <whole id>`)
      if (!this.cascade && method === 'session/set_model' && typeof params.modelId === 'string') this.model = { id: params.modelId, family: '', level: '' };
      if (!this.cascade && method === 'session/set_config_option' && typeof params.value === 'string') {
        if (params.configId === 'model') this.model = { id: '', family: params.value, level: this.model.level };
        if (params.configId === 'thought_level') this.model = { id: '', family: this.model.family, level: params.value };
      }
    }
    this.toAgy('c', m);
  }

  private control(ws: WebSocket, m: Record<string, unknown>): void {
    switch (m.qed) {
      case 'attach': {
        const since = typeof m.since === 'number' && m.since >= 0 ? m.since : 0;
        // the lines after `since` from the file, then the live ones: one stream, in order (all in this one tick)
        const { entries } = readJournal(this.spec.journal, 0);
        for (const e of entries) if (e.s > since) ws.send(JSON.stringify(e));
        ws.send(
          JSON.stringify({
            qed: 'attached',
            seq: this.seq,
            tui: this.tuiOpen || this.openingTui,
            reloading: this.reloading,
            busy: this.busy(),
            session: this.sessionId,
            pid: this.agy?.pid ?? null,
            ...(this.cascade ? { serverPort: this.cascade.port, provider: this.route?.provider } : {}),
          }),
        );
        this.live = true;
        return;
      }
      case 'mark':
      case 'note': {
        let seq = this.seq;
        let ok = true;
        let error: string | undefined;
        if (m.qed === 'mark') {
          if (!m.mark || typeof m.mark !== 'object' || Array.isArray(m.mark)) return;
          const mark = m.mark as Record<string, unknown>;
          const stop = mark.handledStop;
          if (typeof stop !== 'number' || stop > this.lastHandledStop) {
            const r = this.writeChecked('e', { ...mark, ev: 'mark' }, stop === undefined);
            seq = r.entry.s;
            error = r.error;
            ok = !error;
            if (ok && typeof stop === 'number') this.lastHandledStop = stop;
          }
        } else if (typeof m.text === 'string' && m.text.trim()) {
          const r = this.writeChecked(
            'e',
            {
              ev: 'note',
              text: m.text,
              ...(m.level === 'error' ? { level: 'error' } : {}),
              ...(m.keep === true ? { keep: true } : {}),
              ...(m.stale === true ? { stale: true } : {}),
            },
            false,
          );
          seq = r.entry.s;
          if (r.error) {
            ok = false;
            error = r.error;
          }
        }
        if (typeof m.ack === 'string' && m.ack) {
          try {
            ws.send(JSON.stringify({ qed: 'ack', ack: m.ack, ok, seq, ...(error ? { error } : {}) }));
          } catch {
            /* closing anyway */
          }
        }
        return;
      }
      case 'tui':
        this.wantTui = true;
        if (this.reloading || this.closingTui?.stopping || this.held.length) return;
        this.closingTui = null;
        this.clearTuiTimer();
        if (this.retryLoad && this.sessionId) void this.returnFromTui(this.sessionId);
        else this.openWantedTui();
        return;
      case 'close-tui':
        this.wantTui = false;
        if (this.retryLoad && !this.reloading && this.sessionId) void this.returnFromTui(this.sessionId);
        else this.requestCloseTui();
        return;
      default:
        return;
    }
  }

  // ---------- the terminal ------------------------------------------------------------------------------------

  private openWantedTui(): void {
    if (!this.wantTui || this.openingTui || (!this.cascade && this.busy()) || this.reloading || this.exiting || !this.sessionId || this.closingTui) return;
    this.wantTui = false;
    void this.openTui(true);
  }

  /** Why the terminal cannot open now; null — it can. */
  tuiProblem(): string | null {
    if (!this.spec.tui) return 'терминал Antigravity для этой сессии не настроен';
    if (this.openingTui || this.tuiOpen) return 'терминал уже открыт';
    if (this.reloading) return 'разговор ещё возвращается из терминала — подожди пару секунд';
    if (!this.sessionId) return 'разговор ещё не начат — подожди, пока Antigravity запустится';
    if (!this.cascade && this.busy()) return 'Antigravity сейчас работает — дождись конца хода или останови его в чате (Esc)';
    return null;
  }

  private clearTuiTimer(): void {
    if (this.tuiCheckTimer) clearTimeout(this.tuiCheckTimer);
    this.tuiCheckTimer = null;
  }

  /** Returns the conversation from the terminal to chat: waits if a TUI turn is running, then closes the idle TUI. */
  requestCloseTui(): void {
    if (this.closingTui || this.exiting) return;
    if (!this.tuiOpen && !this.openingTui) return;
    if (this.cascade && this.tui) {
      this.closingTui = { stopping: true };
      killChild(this.tui);
      return;
    }
    this.closingTui = { stopping: false };
    if (this.tuiOpen) void this.tryCloseTui(this.closingTui);
  }

  private async tryCloseTui(close: TerminalClose, wasIdle = false): Promise<void> {
    const tui = this.tui;
    const input = this.tuiInput;
    const sid = this.sessionId;
    if (this.closingTui !== close || !tui || this.exiting) return;
    const cascade = tui.pid && sid ? await this.isTuiBusy(tui.pid, sid).catch(() => null) : null;
    const submitting = cascade === false && input ? await input.submitting() : null;
    if (this.closingTui !== close || this.tui !== tui || this.exiting) return;
    const idle = cascade === false && submitting === false;
    if (idle || cascade === true) delete close.unconfirmedSince;
    else close.unconfirmedSince ??= Date.now();
    if (close.unconfirmedSince !== undefined && Date.now() - close.unconfirmedSince >= HOST_REQUEST_MS) {
      const error = 'Не удалось проверить, принял ли терминал ввод. Повтори отправку из чата.';
      this.closingTui = null;
      this.write('e', { ev: 'tui-ready', ok: false, error });
      this.flushHeld(error);
      return;
    }
    // Enter can precede the first language-server step. Leave the writer alone until two idle observations
    // span a poll interval with no native input still being submitted.
    if (!idle || !wasIdle) {
      this.tuiCheckTimer = setTimeout(() => void this.tryCloseTui(close, idle), this.tuiPollMs);
      this.tuiCheckTimer.unref();
      return;
    }
    close.stopping = true;
    if (tui.exitCode === null && !tui.killed) killChild(tui);
  }

  /** Restores terminal modes that a force-closed TUI could leave enabled (alt screen, mouse, hidden cursor). */
  private resetScreen(line: string): void {
    if (this.interactive) process.stdout.write(`\x1b[?1049l\x1b[?2004l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?25h\x1b[0m\x1b[H\x1b[2J${line}\r\n`);
  }

  private flushHeld(error?: string): void {
    for (const m of this.held.splice(0)) {
      if (!error) {
        this.toAgyFromClient(m);
        continue;
      }
      if (m.id == null) continue;
      const sid = (m.params as { sessionId?: unknown } | undefined)?.sessionId;
      if ((m.method === 'session/load' || m.method === 'session/resume') && typeof sid === 'string') {
        this.finishLoad(sid, false);
      }
      this.write('h', { jsonrpc: '2.0', id: m.id, error: { code: -32000, message: error } });
    }
  }

  /** Lets the conversation go, runs the terminal on it, takes it back after. */
  async openTui(quiet = false): Promise<void> {
    if (this.tuiOpen || this.openingTui) return;
    const why = this.tuiProblem();
    if (why) {
      if (!quiet) say(`QED: ${why}`);
      return;
    }
    const spec = this.spec.tui!;
    const id = this.sessionId!;
    this.openingTui = true;
    if (this.cascade) {
      await this.runTerminal(id, spec, null);
      return;
    }
    const closed = await this.hostRequest('session/close', { sessionId: id });
    if (this.exiting) {
      this.openingTui = false;
      return;
    }
    if (closed.error) {
      this.openingTui = false;
      this.closingTui = null;
      const msg = (closed.error as { message?: unknown }).message;
      say(`QED: разговор не отпущен для терминала: ${typeof msg === 'string' ? msg : 'ошибка'}`);
      this.write('e', { ev: 'tui-ready', ok: true });
      if (!this.exiting) this.flushHeld();
      return;
    }
    // chat reclaimed the conversation while session/close was in flight: skip launching TUI and reload back into chat
    if (this.closingTui) {
      this.openingTui = false;
      this.closingTui = null;
      // No native terminal wrote to disk. The same ACP can take its conversation back.
      await this.returnFromTui(id, false);
      return;
    }
    let input: TerminalInputLog;
    try {
      // The journal lock covers this scratch file too. A forced host exit leaves at most one file per session.
      input = new TerminalInputLog(`${this.spec.journal}.tui`);
    } catch (e) {
      this.openingTui = false;
      say(`QED: терминал Antigravity не открыт: ${(e as Error).message}`);
      await this.returnFromTui(id, false);
      return;
    }
    await this.runTerminal(id, spec, input);
  }

  private async runTerminal(id: string, spec: NonNullable<AgyHostSpec['tui']>, input: TerminalInputLog | null): Promise<void> {
    this.tuiInput = input;
    this.stopKeys();
    this.write('e', { ev: 'tui', open: true, shared: !!this.cascade });
    const finishTranscript = input && followTerminalMessages(id, (message) => {
      if (!this.exiting) this.write('e', { ev: 'tui-message', ...message });
    });
    const providerArgs = this.authMode === 'gemini-api-key' && this.authApiKey ? ['--settings', '{"modelProvider":"gemini"}'] : [];
    const providerEnv = this.authMode === 'gemini-api-key' && this.authApiKey ? { GEMINI_API_KEY: this.authApiKey } : {};
    const mode = input ? ['--log-file', input.file] : ['--server'];
    const tui = spawn(spec.file, [...spec.args, ...providerArgs, ...tuiModelArgs(this.model), ...mode, '--conversation', id], { cwd: this.spec.cwd, stdio: 'inherit', windowsHide: true, env: { ...(this.serverEnv ?? process.env), QED_CWD: this.spec.cwd, ...spec.env, ...providerEnv } });
    this.tui = tui;
    this.tuiExit = new Promise<void>((resolve) => tui.once('close', () => resolve())).then(async () => {
      if (input && finishTranscript) await Promise.all([finishTranscript(), input.close()]);
    });
    this.openingTui = false;
    let launchError = '';
    const code = await new Promise<number>((resolve) => {
      let settled = false;
      const finish = (c: number) => {
        if (settled) return;
        settled = true;
        resolve(c);
      };
      tui.on('error', (e) => {
        launchError = `Терминал Antigravity не запустился: ${e.message}`;
        finish(1);
      });
      tui.on('exit', (c) => finish(c ?? 1));
    });
    if (this.cascade) await this.tuiExit;
    this.tui = null;
    this.tuiInput = null;
    const automatic = this.closingTui?.stopping === true;
    this.closingTui = null;
    this.clearTuiTimer();
    this.reloading = !this.cascade;
    if (!this.cascade) await this.tuiExit;
    if (this.exiting) return;
    this.write('e', { ev: 'tui', open: false, code, shared: !!this.cascade });
    const error = launchError || (!automatic && code !== 0 ? `Терминал Antigravity вышел с кодом ${code}.` : '');
    this.resetScreen(error ? `${error} ${TERMINAL_EXIT}` : automatic && !this.cascade ? TERMINAL_WAIT : TERMINAL_EXIT);
    if (this.cascade) {
      if (!this.wantTui) this.keys();
      this.openWantedTui();
      return;
    }
    await this.returnFromTui(id);
    if (this.exiting) return;
    this.keys();
  }

  /** Restarts agy acp after the terminal, reloads the conversation with the terminal's turns, and flushes held requests. */
  private async returnFromTui(id: string, restart = true): Promise<void> {
    this.reloading = true;
    // the conversation back to agy acp: its history (with the terminal's turns) is replayed into the journal
    const params = { ...this.sessionParams, sessionId: id, cwd: typeof this.sessionParams.cwd === 'string' ? this.sessionParams.cwd : this.spec.cwd, mcpServers: Array.isArray(this.sessionParams.mcpServers) ? this.sessionParams.mcpServers : [] };
    // agy acp keeps the conversation it held in memory: a load there would go on from it, without the terminal's turns,
    // and write over them (live 22.11, agy 1.5.14). A new agy reads it from the disk.
    let loadErr = '';
    try {
      if (restart) await this.restartAgy();
      if (this.exiting) return;
      const back = await this.hostRequest('session/load', params);
      if (back.error) {
        const msg = (back.error as { message?: unknown }).message;
        loadErr = typeof msg === 'string' && msg ? msg : 'ошибка';
        say(`QED: разговор не вернулся в чат: ${loadErr} — повтори отправку`);
      } else await this.restoreModel(id);
    } catch (e) {
      loadErr = (e as Error).message || 'ошибка';
      say(`QED: разговор не вернулся в чат: ${loadErr}`);
    } finally {
      this.reloading = false;
      this.retryLoad = !!loadErr;
      if (!this.exiting) {
        this.write('e', { ev: 'tui-ready', ok: !loadErr, ...(loadErr ? { error: loadErr } : {}) });
        this.flushHeld(loadErr);
        if (!loadErr) this.openWantedTui();
      }
    }
  }

  /**
   * The new agy loads the conversation on its own default model: the one the server set last goes to it again before the
   * server's messages (live 22.11: a prompt right after the terminal ran on Gemini 4 Neon High instead of Flash Low).
   */
  private async restoreModel(sessionId: string): Promise<void> {
    const m = this.model;
    if (m.id) {
      await this.hostRequest('session/set_model', { sessionId, modelId: m.id });
      return;
    }
    if (m.family) await this.hostRequest('session/set_config_option', { sessionId, configId: 'model', value: m.family });
    if (m.level) await this.hostRequest('session/set_config_option', { sessionId, configId: 'thought_level', value: m.level });
  }

  /** Replaces agy acp with a new one (the old one killed first), initialized as the server did it. */
  private async restartAgy(): Promise<void> {
    const old = this.agy;
    this.agy = null;
    if (old && old.exitCode === null && old.signalCode === null) {
      killChild(old);
      await this.agyExit;
    }
    if (this.exiting) return;
    this.buf = '';
    for (const [id, w] of this.hostWait) {
      this.hostWait.delete(id);
      w({ error: { code: -32000, message: 'agy перезапущен' } });
    }
    this.log?.end();
    this.startAgy();
    const init = await this.hostRequest('initialize', this.initParams);
    if (init.error) throw new Error('Antigravity не принял подключение к чату. Повтори отправку.');
    if (this.authMode === 'gemini-api-key' && this.authApiKey) {
      await this.hostRequest('authenticate', { methodId: 'gemini-api-key', _meta: { apiKey: this.authApiKey } });
    }
  }

  private onKey = (d: Buffer | string): void => {
    const s = typeof d === 'string' ? d : d.toString('utf8');
    if (s.includes('\r') || s.includes('\n')) void this.openTui();
  };

  /** The keys of the pty: Enter opens the terminal, everything else is dropped (it must not reach agy's terminal later). */
  keys(): void {
    const stdin = process.stdin;
    if (!stdin.isTTY) return;
    try {
      stdin.setRawMode(true);
    } catch {
      /* not a console */
    }
    stdin.on('data', this.onKey);
    stdin.resume();
  }

  private stopKeys(): void {
    const stdin = process.stdin;
    stdin.off('data', this.onKey);
    if (!stdin.isTTY) return;
    try {
      stdin.setRawMode(false);
    } catch {
      /* not a console */
    }
    stdin.pause();
  }

  /** Resolves once agy has exited (after `stop`: its files are free). */
  exited(): Promise<void> {
    return (this.finished ?? Promise.resolve()).then(() => undefined);
  }

  /** Ends everything: agy, its terminal, the WebSocket. */
  stop(code: number): void {
    this.exiting = true;
    this.lifetime.abort();
    this.cascade?.close();
    this.route?.close();
    this.wantTui = false;
    this.closingTui = null;
    this.clearTuiTimer();
    this.stopKeys();
    for (const c of [this.tui, this.agy]) if (c && c.exitCode === null && !c.killed) killChild(c);
    for (const ws of this.pending) {
      try {
        ws.close();
      } catch {
        /* gone */
      }
    }
    this.pending.clear();
    try {
      this.client?.close();
    } catch {
      /* gone */
    }
    this.wss?.close();
    this.log?.end();
    const done = this.done;
    this.done = null;
    done?.(code);
  }
}

export async function runAgyHost(specFile: string): Promise<void> {
  let spec: AgyHostSpec;
  try {
    spec = readSpec(specFile);
  } catch (e) {
    say(`QED: Antigravity не запущен — описание запуска не прочитано: ${(e as Error).message}`);
    process.exitCode = 2;
    return;
  }
  // Ctrl+C on the screen: agy must not be left without its host
  process.on('SIGINT', () => undefined);
  const host = new AgyHost(spec, { interactive: true });
  const end = () => host.stop(1);
  for (const sig of ['SIGTERM', 'SIGHUP', 'SIGBREAK'] as const) process.on(sig, end);
  process.on('exit', () => host.stop(process.exitCode === undefined ? 0 : Number(process.exitCode)));
  say(spec.server ? 'Подключаюсь к серверу Antigravity…' : TERMINAL_WAIT);
  host.keys();
  process.exitCode = await host.run();
}
