/**
 * The server's side of a board's session on Antigravity (T-250, the design: SPEC §«Сессии, обработчики, живое состояние» «Сессия на Antigravity»). The pty
 * runs `qed agy-host` (host.ts): the session's server or legacy ACP process and the journal. Here the board
 * connects to the host (client.ts) and
 * - starts the conversation (`initialize`, `session/new` with QED's added system prompt) or takes up the one the session
 *   goes on with (`session/load` — its history replayed into the journal: the chat shows it);
 * - sends the person's messages (`session/prompt`; while a turn runs — another `session/prompt`: agy takes it into that
 *   turn, the first answers `end_turn` at once — checked live 22.11), Esc (`session/cancel`), another model or level
 *   for the next turns (`session/set_config_option`, `syncModel`);
 * - runs QED's hooks itself (agent/hooks.ts) on the events of the journal: SessionStart, UserPromptSubmit, Stop with its
 *   block (a turn without the person's words — `goOn`), StopFailure, SessionEnd — the same command Claude Code runs. What
 *   a hook adds for the model goes with the next prompt as a `<qed-context>` part (journal.ts): ACP has no message the
 *   model reads and the chat does not show;
 * - the host handles permission requests. The session declines other unknown requests from agy;
 * - answers a live question through the holder on 1.6, or with another prompt for the older ACP client.
 * The session's id stays QED's own (the pty, the card, `.qed/sessions/<id>.json`); the conversation is its attribute
 * (`SessionInfo.agy_session`).
 *
 * After a restart of the server (the host ran on, T-173) the session connects again and reads the journal from its
 * start: what it says rebuilds the state (a turn under way, a question waiting), no hook runs for the past; a turn that
 * ended while no server listened gets its Stop once, as Codex's (T-229).
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AgyEffort, AgyModel, HookEvent, SessionAgyRequest, SessionInfo, SubagentAccessLevel } from '../../shared/api.js';
import { agyMainData } from '../../shared/agypaths.js';
import { AGY_EFFORT_LABEL, oneLine, shorten } from '../../shared/labels.js';
import { LIMITS, awaitedWork, nowIso, stopAsk } from '../../shared/schema.js';
import type { AgentHost, DriverSendOptions, SystemWakeResult } from '../agent/driver.js';
import { hookPayload, type HookOutput } from '../agent/hooks.js';
import { ChatRefusal } from '../chat/asks.js';
import { SEND_NOT_LIVE } from '../chat/input.js';
import { hasAttachedFiles } from '../chat/uploads.js';
import { agyBridgeFamily } from '../providers/agy.js';
import { AgyLs, agyLsToken } from './ls.js';
import { AgyBackground } from './background.js';
import { agyCommand } from './bin.js';
import { AgySubagentReader, CHILD_LINK_MS } from './subagents.js';
import type { AgyChat } from './chat.js';
import { ModelState } from './chat.js';
import { AgyClient, AgyRpcError, CONNECT_TIMEOUT_MS, type Attached } from './client.js';
import { agyFailure, failureWords, type AgyFailure } from './failure.js';
import type { AgyHostStartStatus } from './host.js';
import { quotaOrCountry } from './limits.js';
import { AgyLimitWait } from './limitwait.js';
import { isObj, str } from './items.js';
import { CONVERSATION_BUSY, qedContextPart, type AgyEntry } from './journal.js';
import { agyModelCommand, agyModelOf, agyTurnConfig, applyAgyChange, parseAgyModelList, splitAgyLevel } from './models.js';

/** The host answers its WebSocket within this after the pty started (agy itself starts in ~1 s; a loaded PC — more). */
export const READY_WAIT_MS = 60_000;
const READY_POLL_MS = 200;
const MAX_CONNECT_TRANSPORT_RETRIES = 4;
const WS_FATAL_AUTH_RE = /\b401\b|\b403\b|Unauthorized|Forbidden/i;

export type AgyStartFailureKind =
  | 'cancelled'
  | 'early-exit'
  | 'auth'
  | 'network-timeout'
  | 'proxy'
  | 'blocked'
  | 'eligibility'
  | 'timeout'
  | 'transport';

export class AgyStartError extends Error {
  constructor(
    readonly kind: AgyStartFailureKind,
    message: string,
    readonly retryable = false,
  ) {
    super(message);
    this.name = 'AgyStartError';
  }
}

export function startErrorFromStatus(status: AgyHostStartStatus): AgyStartError {
  const fallback = 'держатель Antigravity не запустился';
  const msg = status.message || fallback;
  switch (status.code) {
    case 'auth':
      return new AgyStartError('auth', msg);
    case 'network-timeout':
      return new AgyStartError('network-timeout', msg, status.retryable === true);
    case 'startup-timeout':
      return new AgyStartError('timeout', msg);
    case 'proxy':
      return new AgyStartError('proxy', msg);
    case 'blocked':
      return new AgyStartError('blocked', msg);
    case 'eligibility':
      return new AgyStartError('eligibility', msg);
    case 'exit':
    default:
      return new AgyStartError('early-exit', msg);
  }
}
/** agy's files of the subagents are looked at this often while one works (T-271). */
const AGENT_POLL_MS = 1_000;

/** A turn agy began itself (a background task or subagent reported back) ends once its text pauses for this long. */
export const SELF_TURN_SETTLE_MS = 3_000;
/** Fallback settle while agy thinks or runs a tool inside a self-turn (live Neon pauses reached ~65 s between tool updates). */
export const SELF_TURN_IDLE_MS = 90_000;
/** The model reads it before the turn that goes on after a Stop's block or a sleep, when no other words go. */
export const GO_ON_NOTE = 'QED: продолжай работу с того места, где остановился.';

/** Streamable HTTP MCP server entry passed to Antigravity ACP `session/new` / `session/load` (T-307). */
export interface AgyMcpServer {
  type: 'http';
  name: string;
  url: string;
  headers: Array<{ name: string; value: string }>;
}

/** What a conversation is started or taken up with (`session/new`, `session/load`). */
export interface AgySessionParams {
  cwd: string;
  /** QED's words added to agy's system prompt: the style of answers, the project's rules, what `<qed-context>` is */
  systemPrompt?: string;
  /** Read-only child sessions enforce this in the isolated profile, independently of ACP mode. */
  readOnly?: boolean;
  /** T-393: three-level subagent access level (`full`, `read-only`, `sandbox`). */
  accessLevel?: SubagentAccessLevel;
  /** T-307: per-session MCP servers (QED built-in HTTP MCP bridge `/mcp?session=<id>`) */
  mcpServers?: readonly AgyMcpServer[];
}

export interface AgyTurnOutcome {
  status: 'completed' | 'interrupted' | 'failed';
  answer: string;
  error?: string;
}

/** What the session needs of the App beyond every driven agent's (`AgentHost`). */
export interface AgyApp extends AgentHost {
  settingsFile?: string;
  /** the env of the session's `qed hook` runs */
  hookEnv(info: SessionInfo): NodeJS.ProcessEnv;
  /** what a conversation of the session starts with now (launch.ts `sessionParams`) */
  sessionParams(info: SessionInfo, readOnly?: boolean, accessLevel?: SubagentAccessLevel): AgySessionParams;
  /** agy named the conversation (its `session_info_update`): the chat's name is QED's to decide (T-253) */
  titled?(id: string, title: string): void;
  /** main turn finished (T-275): lets live subagent waiters collect the final answer, interruption or failure */
  onTurnEnded?(id: string, outcome: AgyTurnOutcome): void;
  /** T-303: QED provider models reachable by Antigravity (for `/model` in chat) */
  providerModels?(): AgyModel[];
  /** T-363: human-readable name of an Antigravity model family/id from the global list, when known */
  agyModelName?(id: string): string | undefined;
  /** T-363: called when a session learns or refreshes its `availableModels` (lets global list catch up without plan change) */
  onAgySessionModels?(ids: readonly string[]): void;
  /** T-367: resolves transformed subagent/user texts back to their recorded readable original */
  resolveOriginalText?(id: string, raw: string, atIso?: string): string;
}

/** A picture of the person's message → an ACP image part (`data` base64); null — not a picture agy takes. */
export function imagePart(file: string): Record<string, unknown> | null {
  const ext = path.extname(file).toLowerCase();
  const mime = ext === '.png' ? 'image/png' : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif' : '';
  if (!mime) return null;
  try {
    return { type: 'image', mimeType: mime, data: fs.readFileSync(file).toString('base64') };
  } catch {
    return null;
  }
}

/** `session/new` / `session/load` params: the folder, per-session MCP servers (QED bridge), QED's system prompt. */
export function sessionRequest(params: AgySessionParams, sessionId?: string): Record<string, unknown> {
  return {
    ...(sessionId ? { sessionId } : {}),
    cwd: params.cwd,
    mcpServers: params.mcpServers ? [...params.mcpServers] : [],
    ...(params.systemPrompt ? { _meta: { antigravity: { systemPrompt: { append: params.systemPrompt } } } } : {}),
  };
}

/** The end of a turn as the session sees it. */
interface TurnEnd {
  status: 'completed' | 'interrupted' | 'failed';
  error?: unknown;
  stopReason?: string;
}

interface QueuedSend {
  cancelled: boolean;
  abort(err: Error): void;
}

interface TuiWaiter {
  resolve(): void;
  reject(err: Error): void;
}

export class AgySession {
  readonly id: string;
  private _port: number;
  private readonly resolvePort?: () => number | null;
  private readonly readStatus?: () => AgyHostStartStatus | null;
  private readonly onPort?: (port: number) => void;
  client: AgyClient | null = null;
  /** Pre-connected working socket opened by `waitReady()` and reused directly by `connect()` without probe disconnect. */
  private readyClient: AgyClient | null = null;
  private lastStartFailure: AgyStartError | null = null;
  private closeFailure: AgyStartError | null = null;
  /** agy's conversation (= `SessionInfo.agy_session`) */
  sessionId: string | null = null;
  private chatRef: AgyChat | null = null;
  /** the last line of the journal seen: a connection again reads from after it */
  private seq = 0;
  /** prompts sent and not answered (any connection's: read from the journal) */
  private readonly pending = new Set<string>();
  /** prompts QED sent that go on after a Stop's block: their Stop never blocks again (`stop_hook_active`) */
  private readonly goingOn = new Set<string>();
  /** prompts QED sent as hidden subagent system wakes: never set `stop_hook_active` and never clear open `this.ask` (T-391) */
  private readonly systemWakes = new Set<string>();
  /** the prompts of the turn under way and the newest one's id */
  private turnHasGoOn = false;
  /** the model's words since the last call of the turn: the Stop's `last_assistant_message` */
  private answerText = '';
  private lastAnswer = '';
  /** last answer saved while a child Antigravity waits on its own background tasks/subagents before resolving `onTurnEnded` */
  private pendingAnswer = '';
  /** the error of the newest prompt of the turn, the stopReason */
  private turnError: unknown = null;
  private turnStop = '';
  /** true when an explicit `session/cancel` was sent during the current turn */
  private cancelSent = false;
  /** what QED's hooks added and no prompt carried yet: it goes with the next one */
  private readonly context: string[] = [];
  /** the open question (agy's `ask_question`): its toolCallId and question text */
  private ask: { callId: string; question: string } | null = null;
  /** ACP load/resume can acknowledge without echoing the requested conversation id. */
  private readonly requests = new Map<string, { method: string; sessionId: string }>();
  readonly models = new ModelState();
  /** the agy process was initialized (a line of the journal says so): a connection again does not repeat it */
  private initialized = false;
  /** Between a load request and its answer, ACP updates are history, even on a live socket. */
  private historyLoad: string | null = null;
  private historyLoadUpdates = 0;
  private lastHistoryLoadUpdates = 0;
  private tui = false;
  private serverPort?: number;
  /** True when the current host process runs `agy server run` (`CascadeEngine`), known during replay too via `{ ev: 'start', shared: true }`. */
  private sharedHost = false;
  private readonly pendingStops = new Map<number, {
    end: TurnEnd; answer: string; goesOn: boolean; handled: boolean; selfTurn?: boolean;
  }>();
  private flushingStops = false;
  private lastPrompt = 0;
  private answerStep?: number;
  private sharedTurn = false;
  private replayedTerminalModel = false;
  private reloading = false;
  private returnFailed = false;
  private rewinding = false;
  /** true when `reloadAround`'s `session/load` failed after a rewind and the conversation is still unloaded */
  private needReload = false;
  /** incremented on each rewind or `/new` so stale queued `answer()` callbacks never deliver to a changed conversation */
  private rewindGen = 0;
  /** queued question answers not yet handed to `deliver` */
  private pendingAnswers = 0;
  /** per-prompt acceptance waiters settled by `prompt-accepted` (shared server) or host journal write (legacy ACP), T-390 */
  private readonly promptWaits = new Map<string, { resolve: (res: { accepted: boolean; error?: string }) => void; timer: NodeJS.Timeout | null }>();
  /** a board has the terminal tab open and wants TUI launched once ready and idle */
  private wantTerminal = false;
  /** startup / rejoin gate: queued sends wait until the conversation is ready (or fail on startup failure) */
  private readyResolved = false;
  private readyError: string | null = null;
  private resolveReady!: () => void;
  private rejectReady!: (err: Error) => void;
  private readonly readyPromise: Promise<void>;
  /** messages waiting in the startup / handoff queue (Esc cancels them; close/failStart rejects them) */
  private readonly pendingSends: QueuedSend[] = [];
  /** waiters for the conversation to return from TUI (`ev: 'tui-ready'`) */
  private readonly tuiWaiters: TuiWaiter[] = [];
  private queue: Promise<unknown> = Promise.resolve();
  private reconnecting: Promise<void> | null = null;
  private closed = false;
  /** the newest title agy gave the conversation */
  title = '';
  /** active background commands, subagents, schedules and workflows tracked from the journal */
  private readonly bg: AgyBackground;
  /** agy's files of the subagents (T-271): a spawn ends at once in ACP, its subagent's end is only there */
  private readonly subs: AgySubagentReader | null;
  private agentTimer: NodeJS.Timeout | null = null;
  private readonly agentPollMs: number;
  /** a turn agy began itself is under way (legacy ACP settles on a pause; shared server follows `CascadeEngine`) */
  private selfTurnOn = false;
  /** True once `CascadeEngine` explicitly confirmed a shared-server self-turn is running (no silence timer runs). */
  private sharedSelfRunning = false;
  /** Generation counter incremented whenever a self-turn starts, ends, or is superseded so stale queued Stops skip. */
  private selfTurnGen = 0;
  private selfTimer: NodeJS.Timeout | null = null;
  private readonly selfTurnSettleMs: number;
  private readonly selfTurnIdleMs: number;
  /** timestamp of the newest update outside a pending prompt (rejoin distinguishes a fresh wake-up from a settled one) */
  private lastBgUpdateMs = 0;
  /** replay already saw an update after the last prompt ended (discards the prior turn's answer once) */
  private replaySelf = false;
  /** a prompt was seen in the journal (a turn whose end a restart may have missed) */
  private turnSeen = false;
  /** the pid of `agy.exe acp` (the host's start line) */
  private pid: number | null = null;
  /** the turns that wait at the sleep at Antigravity's limit (T-252, limitwait.ts) */
  private readonly wait: AgyLimitWait;
  private readonly token: string;
  /** T-303: per-session token `agy` sends as `X-Goog-Api-Key` to QED's local Gemini bridge */
  readonly bridgeToken: string;
  /** T-303: last ACP auth mode sent to `agy` (`unknown` = agy's startup default Google OAuth) */
  private authState: 'unknown' | 'oauth' | 'provider' = 'unknown';
  /** T-363: single-flight in-session model refresh (`qed/refresh_models`) */
  private modelRefreshInflight: Promise<{ ok: true } | { ok: false; error: string }> | null = null;
  private readonly readOnly: boolean;
  private readonly accessLevel: SubagentAccessLevel;

  constructor(
    private readonly app: AgyApp,
    id: string,
    port: number,
    opts: {
      token: string;
      bridgeToken?: string;
      readOnly?: boolean;
      accessLevel?: SubagentAccessLevel;
      selfTurnSettleMs?: number;
      selfTurnIdleMs?: number;
      agyData?: string | null;
      agentPollMs?: number;
      resolvePort?: () => number | null;
      readStatus?: () => AgyHostStartStatus | null;
      onPort?: (port: number) => void;
    },
  ) {
    this.id = id;
    this._port = port;
    this.resolvePort = opts.resolvePort;
    this.readStatus = opts.readStatus;
    this.onPort = opts.onPort;
    this.token = opts.token;
    this.bridgeToken = opts.bridgeToken ?? '';
    this.accessLevel = opts.accessLevel ?? (opts.readOnly ? 'sandbox' : 'full');
    this.readOnly = this.accessLevel !== 'full';
    this.selfTurnSettleMs = opts.selfTurnSettleMs ?? SELF_TURN_SETTLE_MS;
    this.selfTurnIdleMs = opts.selfTurnIdleMs ?? SELF_TURN_IDLE_MS;
    const data = opts.agyData === undefined ? agyMainData() : opts.agyData;
    this.subs = data ? new AgySubagentReader({ data, cwd: '' }) : null;
    this.bg = new AgyBackground({ followAgents: !!this.subs });
    this.agentPollMs = opts.agentPollMs ?? AGENT_POLL_MS;
    this.readyPromise = new Promise<void>((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    // startup may fail with no queued messages awaiting it
    this.readyPromise.catch(() => undefined);
    this.wait = new AgyLimitWait({
      id,
      hold: (sid, respond) => this.app.sleepHold(sid, respond),
      hit: () => this.app.limitHit(),
      active: () => this.isWorking(),
      putRow: (item) => this.chatRef?.putItem(item),
      dropRow: (row, back) => this.chatRef?.dropItem(row, back),
      deliver: async (payload, note) => {
        const p = payload as { parts: ReadonlyArray<Record<string, unknown>>; context?: ReadonlyArray<string> };
        await this.deliver(p.parts, note, undefined, p.context);
      },
      goOn: (note) => this.goOn(note),
      stopped: async () => {
        await this.hook('stop', { last_assistant_message: '', stop_hook_active: true, background_tasks: [] });
      },
      // «кончился лимит» → «Antigravity работает»: no prompt hook runs for a turn without input
      resumed: () => {
        const info = this.app.info(this.id);
        if (info && info.state === 'limit') {
          info.state = 'running';
          this.app.changed(info);
        }
      },
      run: (fn, kind = 'auto') => {
        if (kind === 'user') {
          // Parked user messages are real user sends (like pendingSends) and must not be silently dropped by rewindGen (В15).
          this.lifecycle(async () => {
            if (this.closed) return;
            await fn();
          });
          return;
        }
        // Bind automatic limit-wake continuations (`goOn`) to the current rewind generation and conversation so a wake
        // firing during or just before a rewind never relaunches the dropped turn (В12).
        const gen = this.rewindGen;
        const conv = this.sessionId;
        const duringRewind = this.rewinding;
        this.lifecycle(async () => {
          if (this.closed || duringRewind || this.rewinding || this.rewindGen !== gen || this.sessionId !== conv) return;
          await fn();
        });
      },
      onDeliverFailed: (why) => {
        void this.noteError(why);
        void this.hook('stop', { last_assistant_message: '', stop_hook_active: true, background_tasks: [] });
      },
      onWakeIdle: () => this.notifyParentIdleIfReady(),
      log: (line) => this.app.log(line),
    });
  }

  get port(): number {
    return this._port;
  }

  get url(): string {
    return `ws://127.0.0.1:${this._port}`;
  }

  private refreshPort(): number {
    if (this._port > 0) return this._port;
    const resolved = this.resolvePort?.() ?? null;
    if (resolved && resolved > 0) {
      this._port = resolved;
      this.onPort?.(resolved);
    }
    return this._port;
  }

  bindChat(chat: AgyChat | null): void {
    this.chatRef = chat;
    chat?.poke();
  }

  chat(): AgyChat | null {
    return this.chatRef;
  }

  isWorking(): boolean {
    return this.pending.size > 0 || this.selfTurnOn;
  }

  private isShared(): boolean {
    return Boolean(this.serverPort || this.sharedHost);
  }

  /** Something waits to go: startup/handoff sends, queued question answers, or an active sleep hold at Antigravity's limit (T-252, T-259, T-326). */
  hasPendingInput(): boolean {
    return this.pendingSends.length > 0 || this.pendingAnswers > 0 || this.wait.held;
  }

  /** True when an interactive question card is still waiting for the person's answer. */
  hasOpenAsk(): boolean {
    return Boolean(this.ask || this.chatRef?.conversation().openAsk());
  }

  /** The gate of Antigravity's limit fell asleep (the driver): a turn that failed on the limit before waits for its reset. */
  sleepBegan(): void {
    this.wait.sleepBegan();
  }

  terminalOpen(): boolean {
    return this.tui;
  }

  /** True while the session is starting (early messages queue behind `begin`) or connected with an open conversation. */
  acceptsInput(): boolean {
    if (this.closed) return false;
    if (this.readyError !== null) return !!this.client?.isOpen() && !!this.sessionId;
    return !this.readyResolved || !!this.sessionId || this.inTerminal();
  }

  private markReady(): void {
    if (this.readyResolved) return;
    this.readyResolved = true;
    this.resolveReady();
  }

  /** Startup or host failed: any message waiting in the queue transitions to failed so the person can retry. */
  failStart(why: string): void {
    const msg = why.trim() || SEND_NOT_LIVE;
    if (this.readyError === null) this.readyError = msg;
    const err = new ChatRefusal(409, msg);
    if (!this.readyResolved) {
      this.readyResolved = true;
      this.rejectReady(err);
    }
    this.rejectQueued(err);
    this.settleTuiWaiters(err);
  }

  private rejectQueued(err: Error): void {
    for (const q of this.pendingSends.splice(0)) {
      q.cancelled = true;
      q.abort(err);
    }
  }

  private settleTuiWaiters(err: Error | null): void {
    for (const w of this.tuiWaiters.splice(0)) {
      if (err) w.reject(err);
      else w.resolve();
    }
  }

  get startFailure(): AgyStartError | null {
    return this.lastStartFailure ?? this.closeFailure;
  }

  /** Reads a host startup failure from its atomic status file, if published. */
  readStartFailure(): AgyStartError | null {
    const st = this.readStatus?.() ?? null;
    return st?.state === 'failed' ? startErrorFromStatus(st) : null;
  }

  private checkStartupStop(): AgyStartError | null {
    if (this.closeFailure) return this.closeFailure;
    if (this.closed) return new AgyStartError('cancelled', SEND_NOT_LIVE);
    const st = this.readStatus?.() ?? null;
    if (st?.state === 'failed') return startErrorFromStatus(st);
    if (st?.state === 'ready' && st.port && st.port > 0 && this._port <= 0) {
      this._port = st.port;
      this.onPort?.(st.port);
    }
    if (!this.app.live(this.id)) {
      const finalStatus = this.readStatus?.() ?? null;
      if (finalStatus?.state === 'failed') return startErrorFromStatus(finalStatus);
      return new AgyStartError('early-exit', 'процесс держателя Antigravity завершился до готовности');
    }
    return null;
  }

  /** Waits for the host port and opens one working WebSocket (reused by `connect()` without a probe disconnect). */
  private async awaitClient(deadline: number, defaultTimeoutMsg: string): Promise<AgyClient> {
    if (this.readyClient?.isOpen()) return this.readyClient;
    this.readyClient = null;
    let transportTries = 0;
    let lastTransportErr = '';
    while (Date.now() < deadline) {
      const stop = this.checkStartupStop();
      if (stop) throw stop;
      if (this.refreshPort() > 0) {
        const left = Math.max(200, deadline - Date.now());
        try {
          const c = await AgyClient.connect(this.url, this.token, Math.min(2_500, left));
          if (this.closed) {
            c.close();
            throw this.closeFailure ?? new AgyStartError('cancelled', SEND_NOT_LIVE);
          }
          this.readyClient = c;
          return c;
        } catch (e) {
          const msg = (e as Error).message || 'ошибка подключения';
          const stopAfter = this.checkStartupStop();
          if (stopAfter) throw stopAfter;
          if (WS_FATAL_AUTH_RE.test(msg)) throw new AgyStartError('transport', msg);
          lastTransportErr = msg;
          transportTries++;
          const delayMs = Math.min(READY_POLL_MS * Math.min(transportTries, 4), Math.max(1, deadline - Date.now()));
          await new Promise((r) => setTimeout(r, delayMs));
        }
      } else {
        const delayMs = Math.min(50, Math.max(1, deadline - Date.now()));
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
    const finalStop = this.checkStartupStop();
    if (finalStop) throw finalStop;
    if (lastTransportErr && this._port > 0) throw new AgyStartError('transport', lastTransportErr);
    throw new AgyStartError('timeout', defaultTimeoutMsg);
  }

  /**
   * The host's WebSocket answers; false — cancelled, exited early, login/host error, or timed out
   * (exact cause available on `startFailure`). Opens the working socket directly so `connect()` reuses it.
   */
  async waitReady(timeoutMs = READY_WAIT_MS): Promise<boolean> {
    try {
      await this.awaitClient(Date.now() + timeoutMs, 'держатель Antigravity не ответил вовремя');
      this.lastStartFailure = null;
      return true;
    } catch (e) {
      this.lastStartFailure = e instanceof AgyStartError ? e : new AgyStartError('transport', (e as Error).message || 'держатель Antigravity не ответил');
      return false;
    }
  }

  /** Connects to the host and reads the journal after what was seen: the past rebuilds the state, then live. */
  async connect(opts: { timeoutMs?: number; deadline?: number; maxTransportRetries?: number } = {}): Promise<Attached> {
    const deadline = opts.deadline ?? Date.now() + (opts.timeoutMs ?? CONNECT_TIMEOUT_MS);
    const maxAttempts = 1 + (opts.maxTransportRetries ?? MAX_CONNECT_TRANSPORT_RETRIES);
    let lastErr: Error | null = null;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (this.closeFailure) throw this.closeFailure;
      if (this.closed) throw new AgyStartError('cancelled', SEND_NOT_LIVE);
      if (!(this.refreshPort() > 0)) {
        const stop = this.checkStartupStop();
        if (stop) throw stop;
        throw new Error('держатель Antigravity не сообщил порт');
      }
      let client = this.readyClient;
      this.readyClient = null;
      if (client && !client.isOpen()) {
        client.close();
        client = null;
      }
      const left = Math.max(500, deadline - Date.now());
      try {
        client ??= await AgyClient.connect(this.url, this.token, Math.min(CONNECT_TIMEOUT_MS, left));
        if (this.closed) {
          client.close();
          throw this.closeFailure ?? new AgyStartError('cancelled', SEND_NOT_LIVE);
        }
        const onEntry = (e: AgyEntry, live: boolean) => this.onEntry(e, live);
        const onAccepted = (id: string) => this.settlePromptWait(id, { accepted: true });
        client.on('entry', onEntry);
        client.on('prompt-accepted', onAccepted);
        let a: Attached;
        try {
          a = await client.attach(this.seq, Math.min(CONNECT_TIMEOUT_MS, Math.max(500, deadline - Date.now())));
        } catch (err) {
          client.off('entry', onEntry);
          client.off('prompt-accepted', onAccepted);
          client.close();
          throw err;
        }
        if (this.closed) {
          client.close();
          throw this.closeFailure ?? new AgyStartError('cancelled', SEND_NOT_LIVE);
        }
        this.client = client;
        client.on('close', (why) => {
          if (this.client !== client) return;
          this.client = null;
          this.settleAllPromptWaits({ accepted: false, error: `соединение с Antigravity прервалось (${why})` });
          if (this.closed) return;
          this.app.log(`сессия ${this.id}: связь с Antigravity прервалась (${why}) — подключаюсь снова`);
          this.reconnect();
        });
        this.serverPort = a.serverPort;
        if (this.serverPort) {
          this.sharedHost = true;
          this.authState = a.provider ? 'provider' : 'oauth';
          if (this.replayedTerminalModel) this.terminalModel(!!a.provider);
          this.replayedTerminalModel = false;
          if (a.busy && this.pending.size === 0) {
            if (!this.selfTurnOn) this.selfTurnGen++;
            this.selfTurnOn = true;
            this.sharedSelfRunning = true;
            if (this.selfTimer) {
              clearTimeout(this.selfTimer);
              this.selfTimer = null;
            }
          } else if (!a.busy && this.sharedSelfRunning) {
            this.stopSelfTurn();
          }
        }
        if (!this.serverPort && this.pendingSends.length) this.terminalDetached();
        this.tui = a.tui;
        this.reloading = a.reloading;
        if (a.session && !this.sessionId) this.sessionId = a.session;
        if (a.pid !== null) this.pid = a.pid;
        if (!this.tui && !this.reloading) this.settleTuiWaiters(null);
        this.lastStartFailure = null;
        return a;
      } catch (e) {
        if (e instanceof AgyStartError && e.kind !== 'transport') throw e;
        const stop = this.checkStartupStop();
        if (stop) throw stop;
        const err = e instanceof Error ? e : new Error(String(e));
        lastErr = err;
        if (WS_FATAL_AUTH_RE.test(err.message)) throw new AgyStartError('transport', err.message);
        if (attempt + 1 >= maxAttempts || Date.now() >= deadline) break;
        const backoff = Math.min(100 * 2 ** attempt, 1_000, Math.max(1, deadline - Date.now()));
        await new Promise((r) => setTimeout(r, backoff));
      }
    }
    throw new AgyStartError('transport', lastErr?.message || 'держатель Antigravity оборвал соединение');
  }

  /** Unified wait + WebSocket attach in one connection with bounded pre-RPC transport retry and one budget. */
  async connectWhenReady(opts: { timeoutMs?: number; deadline?: number; timeoutMessage?: string } = {}): Promise<Attached> {
    const deadline = opts.deadline ?? Date.now() + (opts.timeoutMs ?? READY_WAIT_MS);
    const timeoutMsg = opts.timeoutMessage ?? 'держатель Antigravity не ответил вовремя';
    try {
      await this.awaitClient(deadline, timeoutMsg);
      const attached = await this.connect({ deadline, maxTransportRetries: MAX_CONNECT_TRANSPORT_RETRIES });
      this.lastStartFailure = null;
      return attached;
    } catch (e) {
      const err = e instanceof AgyStartError ? e : new AgyStartError('transport', (e as Error).message || timeoutMsg);
      this.lastStartFailure = err;
      throw err;
    }
  }

  private reconnect(): void {
    if (this.reconnecting || this.closed) return;
    this.reconnecting = (async () => {
      for (let attempt = 1; attempt <= 5 && !this.closed && this.app.live(this.id); attempt++) {
        await new Promise((r) => setTimeout(r, Math.min(500 * 2 ** (attempt - 1), 5_000)));
        if (this.closed || !this.app.live(this.id)) return;
        try {
          const wasBusy = this.isWorking();
          const wasBg = this.bg.hasAwaited();
          const prevSeq = this.seq;
          await this.connect({ maxTransportRetries: 1 });
          this.settleAgents(false);
          // a turn that ended while the connection was down: its end came with the journal's lines just read
          if (this.serverPort) this.restoreShared();
          if (!this.serverPort && wasBusy && !this.isWorking()) this.scheduleTurnEnd(this.endOfTurn());
          else if (!this.pendingStops.size && wasBg && !this.isWorking() && !this.bg.hasAwaited() && this.seq > prevSeq) this.reconcileBackground();
          this.notifyParentIdleIfReady();
          this.app.log(`сессия ${this.id}: связь с Antigravity восстановлена`);
          return;
        } catch (e) {
          if (!this.closed) this.app.log(`сессия ${this.id}: держатель Antigravity не отвечает (${(e as Error).message})`);
        }
      }
    })().finally(() => {
      this.reconnecting = null;
    });
  }

  /** The hooks of the turns run one after another, in the queue of the messages. */
  private lifecycle(fn: () => Promise<unknown>): void {
    const run = this.queue.then(fn);
    this.queue = run.catch((e: unknown) => this.app.log(`сессия ${this.id}: обработчик Antigravity: ${(e as Error).message}`));
  }

  private async initialize(): Promise<void> {
    if (this.initialized) return;
    const c = this.need();
    await c.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'qed', title: 'QED', version: this.app.version },
    });
    this.initialized = true;
  }

  private need(): AgyClient {
    const c = this.client;
    if (!c || !c.isOpen()) throw new ChatRefusal(409, 'Antigravity ещё не готов — подожди, пока запустится, и отправь снова');
    return c;
  }

  /** Starts the host connection and the conversation: early messages wait on `readyPromise` behind it. */
  async launch(params: AgySessionParams, opts: { conversation?: string; prompt?: string; displayPrompt?: string; onPromptFailed?: () => Promise<void>; timeoutMs?: number; deadline?: number }): Promise<void> {
    const deadline = opts.deadline ?? Date.now() + (opts.timeoutMs ?? READY_WAIT_MS);
    try {
      await this.connectWhenReady({ deadline, timeoutMessage: 'держатель Antigravity не ответил вовремя' });
    } catch (e) {
      await opts.onPromptFailed?.().catch(() => undefined);
      const failure = e instanceof AgyStartError ? e : undefined;
      this.close((e as Error).message || 'разговор Antigravity не начат', failure);
      throw e;
    }
    await this.begin(params, opts);
  }

  /** Reconnects to a kept host over a server restart: early messages wait on `readyPromise` behind it. */
  async attach(timeoutMs = 10_000): Promise<void> {
    try {
      await this.connectWhenReady({ timeoutMs, timeoutMessage: 'держатель Antigravity сессии не отвечает' });
      await this.rejoin();
    } catch (e) {
      this.failStart((e as Error).message || 'связь с Antigravity не восстановлена');
      throw e;
    }
  }

  /**
   * A new conversation or the one to go on with: started / taken up, its hooks run (SessionStart: the card, the rules —
   * as context for the first prompt), then the first message, if any.
   */
  async begin(params: AgySessionParams, opts: { conversation?: string; prompt?: string; displayPrompt?: string; onPromptFailed?: () => Promise<void> }): Promise<void> {
    let promptSent = false;
    try {
      await this.initialize();
      await this.syncAuth();
      const c = this.need();
      const start = this.serverPort ? { qedStart: true } : {};
      let resumed = false;
      if (opts.conversation) {
        try {
          const r = await c.request<Record<string, unknown>>('session/load', { ...sessionRequest(params, opts.conversation), ...start });
          this.models.fromSession(isObj(r) ? r : {});
          this.setSession(opts.conversation);
          resumed = true;
        } catch (e) {
          if (this.serverPort ? !(e instanceof AgyRpcError && e.code === -32004)
            : e instanceof AgyRpcError && e.code === CONVERSATION_BUSY) throw e;
          // the conversation cannot be gone on with: a new one, as Claude Code's session that could not resume
          this.app.log(`сессия ${this.id}: разговор Antigravity ${opts.conversation} не продолжить (${(e as Error).message}) — начат новый`);
        }
      }
      if (!resumed) {
        let r = await c.request<Record<string, unknown>>('session/new', { ...sessionRequest(params), ...start });
        let sid = isObj(r) ? str(r.sessionId) : '';
        if (!sid) throw new Error('Antigravity не назвал разговор');
        this.models.fromSession(r);
        // Transient network hiccup on burst starts: agy may return session/new with empty models list (live 24.11)
        if (!this.models.id() && !this.models.available().length && !agyCommand().fake) {
          await c.request('session/close', { sessionId: sid }, 5_000).catch(() => undefined);
          await new Promise((res) => setTimeout(res, 1_500));
          if (this.closed) throw new Error(SEND_NOT_LIVE);
          r = await c.request<Record<string, unknown>>('session/new', { ...sessionRequest(params), ...start });
          sid = isObj(r) ? str(r.sessionId) : '';
          if (!sid) throw new Error('Antigravity не назвал разговор');
          this.models.fromSession(r);
          if (!this.models.id() && !this.models.available().length) {
            throw new Error('Antigravity не загрузил список моделей → проверь подключение к сети и вход');
          }
        }
        this.setSession(sid);
      }
      if (this.readOnly || params.readOnly) await this.syncPlanMode();
      this.notifySessionModels();
      // Best-effort at startup without a redundant refresh right after initialize/session/new (T-363).
      await this.syncModel({ strict: false, skipRefresh: true });
      if (this.serverPort) this.maybeOpenTerminal();
      const prompt = opts.prompt ?? (!resumed && opts.conversation ? this.lostPrompt() : undefined);
      if (!prompt && !this.hasPendingInput() && !this.isWorking()) this.app.markIdle(this.id);
      const h = await this.hook('session-start', { source: resumed ? 'resume' : 'startup', idle: !prompt });
      await this.restyle(h.context, 'start');
      if (prompt) {
        try {
          await this.sendNow(prompt, []);
          promptSent = true;
        } catch (e) {
          if (opts.prompt && prompt === opts.prompt) await opts.onPromptFailed?.().catch(() => undefined);
          if (e instanceof ChatRefusal && e.code === 'agy-model-unavailable' && !this.app.info(this.id)?.parent_session) {
            this.app.markIdle(this.id);
            const shown = opts.displayPrompt ?? prompt;
            await this.noteError(`${e.message} Стартовое сообщение «${shorten(oneLine(shown), 120)}» не отправлено.`);
          } else {
            throw e;
          }
        }
      }
      this.markReady();
      this.maybeOpenTerminal();
      if (!prompt) this.notifyParentIdleIfReady();
    } catch (e) {
      if (!promptSent && opts.prompt) await opts.onPromptFailed?.().catch(() => undefined);
      const why = (e as Error).message || 'разговор Antigravity не начат';
      this.failStart(why);
      if (!this.closed && !this.sessionId) {
        // Reject queued messages immediately, but record the cause before the driver stops the empty host.
        const text = `Не удалось открыть разговор Antigravity: ${why}`;
        const written = await this.client?.writeNote(text, { level: 'error' });
        if (!written?.ok) this.chatRef?.putNote(text, 'error', false);
        this.close();
      }
      throw e;
    }
  }

  /** The server restarted while the pty ran on (T-173): the state from the journal; a turn that ended unheard — its Stop. */
  async rejoin(): Promise<void> {
    this.markReady();
    // subagents that ended while the server was away: not awaited any more (no wake — what agy did is in the journal)
    this.settleAgents(false);
    if (this.serverPort) {
      this.restoreShared();
      this.maybeOpenTerminal();
      // The adopting server can disconnect again immediately after attach returns.
      if (this.pendingStops.size) { await this.queue; return; }
    }
    if (this.isWorking()) return;
    const info = this.app.info(this.id);
    if (this.sessionId && info && this.turnSeen) {
      // The old board may still show an approval that was answered just before disconnect.
      // Only a settled journal with no pending approval can take its place.
      const missedApproval = info.parent_session && info.state === 'needs_input' && !this.ask;
      if (!this.serverPort && (info.state === 'running' || info.state === 'starting' || missedApproval)) this.scheduleTurnEnd(this.endOfTurn());
      else if (
        (info.state === 'background' || (this.serverPort && info.state === 'running' && this.replaySelf)) &&
        !this.bg.hasAwaited() &&
        !this.app.hasRunningSubagents?.(this.id)
      ) {
        this.reconcileBackground();
      } else if (info.state === 'waiting' && this.bg.hasAwaited()) this.lifecycle(() => this.finishSelfTurn());
    }
    this.maybeOpenTerminal();
    this.notifyParentIdleIfReady();
  }

  private lostPrompt(): string | undefined {
    const info = this.app.info(this.id);
    if (info?.parent_session) return undefined;
    return info?.task ? `/qed-task ${info.task}` : undefined;
  }

  private setSession(sid: string): void {
    this.sessionId = sid;
    const info = this.app.info(this.id);
    if (info && info.agy_session !== sid) {
      info.agy_session = sid;
      if (!info.task && !info.parent_session) delete info.chat_title;
      this.app.changed(info);
    }
  }

  close(why = SEND_NOT_LIVE, failure?: AgyStartError): void {
    if (failure && !this.closeFailure) this.closeFailure = failure;
    else if (!this.closeFailure && !this.sessionId) this.closeFailure = this.readStartFailure();
    const reason = this.closeFailure?.message || why;
    this.closed = true;
    this.wait.close();
    this.wantTerminal = false;
    this.stopSelfTurn();
    this.stopAgentTimer();
    this.settleAllPromptWaits({ accepted: false, error: reason });
    this.failStart(reason);
    this.readyClient?.close();
    this.readyClient = null;
    this.client?.close();
    this.client = null;
  }

  private settlePromptWait(id: string, res: { accepted: boolean; error?: string }): void {
    const w = this.promptWaits.get(id);
    if (!w) return;
    this.promptWaits.delete(id);
    if (w.timer) clearTimeout(w.timer);
    w.resolve(res);
  }

  private settleAllPromptWaits(res: { accepted: boolean; error?: string }): void {
    for (const [id, w] of [...this.promptWaits]) {
      this.promptWaits.delete(id);
      if (w.timer) clearTimeout(w.timer);
      w.resolve(res);
    }
  }

  // ---------- the person's input --------------------------------------------------------------------------

  /**
   * A message of the person (or of the board): waits for startup or TUI handoff if needed, runs its prompt hook, then
   * sends the prompt — strictly in order, never losing messages or rejecting with «ещё запускается» / «открыт терминал».
   */
  send(text: string, images: readonly string[], opts?: DriverSendOptions): Promise<void> {
    if (!this.acceptsInput()) return Promise.reject(new ChatRefusal(409, this.readyError ?? SEND_NOT_LIVE));
    // a message from the chat takes the conversation back from the terminal right away
    if ((this.readyResolved || this.initialized) && !this.serverPort) this.terminalDetached();
    let abortFn!: (err: Error) => void;
    const cancelled = new Promise<never>((_resolve, reject) => {
      abortFn = reject;
    });
    const entry: QueuedSend = { cancelled: false, abort: abortFn };
    this.pendingSends.push(entry);
    const dropEntry = () => {
      const i = this.pendingSends.indexOf(entry);
      if (i >= 0) this.pendingSends.splice(i, 1);
    };
    const run = this.queue.then(async () => {
      try {
        if (entry.cancelled) return;
        await this.waitReadyForSend(cancelled);
        if (entry.cancelled) return;
        if (this.closed) throw new ChatRefusal(409, SEND_NOT_LIVE);
        await this.sendNow(text, images, opts);
      } finally {
        dropEntry();
        this.maybeOpenTerminal();
      }
    });
    this.queue = run.catch(() => undefined);
    // race against Esc / startup failure so a waiting HTTP request settles at once without hanging
    const out = Promise.race([run, cancelled]);
    out.catch(() => undefined);
    return out;
  }

  private async waitReadyForSend(cancelled: Promise<never>): Promise<void> {
    if (!this.readyResolved) await Promise.race([this.readyPromise, cancelled]);
    if (this.closed) throw new ChatRefusal(409, SEND_NOT_LIVE);
    if (!this.client?.isOpen() && this.reconnecting) await Promise.race([this.reconnecting, cancelled]);
    const handoff = this.ensureChatMode();
    if (handoff) await Promise.race([handoff, cancelled]);
  }

  /** Requests returning the conversation from TUI to chat and waits until reload finishes. */
  private ensureChatMode(): Promise<void> | null {
    if (this.serverPort || (!this.tui && !this.reloading && !this.returnFailed)) return null;
    if (this.tui || this.returnFailed) this.client?.closeTerminal();
    return new Promise<void>((resolve, reject) => {
      this.tuiWaiters.push({ resolve, reject });
    });
  }

  private notifyParentIdleIfReady(): void {
    if (this.closed || !this.sessionId || !this.client?.isOpen()) return;
    if (!this.readyResolved && !this.serverPort) return;
    if (this.rewinding || this.reloading || this.needReload) return;
    if (!this.serverPort && (this.tui || this.wantTerminal || this.returnFailed)) return;
    if (this.isWorking() || this.pendingSends.length > 0 || this.pendingAnswers > 0 || this.wait.hasParked) return;
    if (this.hasOpenAsk() || this.wait.waiting || this.wait.held) return;
    this.app.onParentIdleForWake?.(this.id);
  }

  /**
   * Delivers a hidden QED system wake (subagent mailbox batch) into an idle Antigravity session (T-391):
   * - Supports both shared server (`agy server run`) and legacy ACP modes without creating fake user messages live or on reload.
   * - Never sets `goOn: true` (preserves real Stop hooks / never sets `stop_hook_active`).
   * - Never interrupts an active turn, queued human input, open `ask_question`, rewind, legacy open TUI, or limit sleep.
   */
  deliverSystemWake(payload: string): Promise<SystemWakeResult> {
    const text = payload.trim();
    if (!text) return Promise.resolve({ status: 'delivered' });
    const run = this.queue.then(() => this.deliverSystemWakeNow(text));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async deliverSystemWakeNow(payload: string): Promise<SystemWakeResult> {
    if (this.closed || !this.sessionId || !this.client?.isOpen() || (!this.readyResolved && !this.serverPort)) {
      return { status: 'deferred', reason: 'not_ready' };
    }
    if (this.rewinding || this.reloading || this.needReload) {
      return { status: 'deferred', reason: 'rewinding' };
    }
    if (!this.serverPort && (this.tui || this.wantTerminal || this.returnFailed)) {
      return { status: 'deferred', reason: 'tui_open' };
    }
    if (this.hasOpenAsk()) {
      return { status: 'deferred', reason: 'open_ask' };
    }
    if (this.isWorking() || this.pendingSends.length > 0 || this.pendingAnswers > 0 || this.wait.hasParked) {
      return { status: 'deferred', reason: 'busy' };
    }
    if (this.wait.waiting || this.wait.held || this.wait.park()) {
      this.wait.parkSystemWake();
      return { status: 'deferred', reason: 'limit_sleep' };
    }
    try {
      const promptId = await this.deliver([], payload, { hidden: true, systemWake: true }, [], { strictDelivery: true });
      if (!promptId) return { status: 'deferred', reason: 'not_ready' };
      this.markRunning();
      this.app.onSystemWakeStarted?.(this.id);
      return { status: 'delivered', turnId: promptId, threadId: this.sessionId };
    } catch (e) {
      return { status: 'failed', error: (e as Error).message || 'не удалось доставить пробуждение Antigravity' };
    }
  }

  private async sendNow(text: string, images: readonly string[], opts?: DriverSendOptions): Promise<void> {
    this.need();
    if (!this.sessionId) throw new ChatRefusal(409, 'Antigravity ещё не готов — подожди, пока запустится, и отправь снова');
    const handoff = this.ensureChatMode();
    if (handoff) await handoff;
    if (this.needReload && !(this.serverPort && this.isWorking())) await this.reloadConversation();
    const trimmed = text.trim();
    if (trimmed.startsWith('/') && !images.length && !hasAttachedFiles(trimmed) && (await this.command(trimmed))) {
      opts?.onWakeSkipped?.();
      return;
    }
    if (this.serverPort && this.ask) {
      if (images.length || hasAttachedFiles(text)) throw new ChatRefusal(409, 'Antigravity ждёт ответ → отправь вложения после ответа');
      if (!trimmed) return;
      opts?.onWakeSkipped?.();
      await this.answerShared(this.ask.callId, { [this.ask.question]: text });
      return;
    }
    const parts: Array<Record<string, unknown>> = [];
    if (text.trim()) parts.push({ type: 'text', text });
    for (const p of images) {
      const part = imagePart(p);
      if (part) parts.push(part);
    }
    if (!parts.length) return;
    // Verify and select the chosen Antigravity model BEFORE parking at limit or running user-prompt-submit (T-363).
    // Never alter an already-running turn (steering keeps the running turn's model).
    if (!this.isWorking()) await this.syncModel({ strict: true });
    // asleep at Antigravity's limit with no turn to take it in (T-252): its prompt hook runs now, as Claude Code's does
    // next to the gate (the state, the context), and the message waits as a queued row until they wake
    const asleep = !this.isWorking() && this.wait.park();
    const h = await this.hook('user-prompt-submit', { prompt: text });
    const msgCtx = h.context.trim() ? [h.context] : [];
    // Keep per-message hook context on the parked message itself (not in shared `this.context`) so Esc drops it cleanly (В13).
    if (asleep && this.wait.holdMessage(text, { parts, context: msgCtx }, images.length)) {
      opts?.onWakeSkipped?.();
      return;
    }
    if (opts?.systemWakeContext?.trim()) {
      if (this.isWorking()) {
        opts.onWakeSkipped?.();
      } else {
        msgCtx.push(opts.systemWakeContext.trim());
      }
    }
    await this.deliver(parts, null, undefined, msgCtx, opts);
  }

  /**
   * A prompt with the person's parts: QED's words that wait go first (`<qed-context>`), `note` before them. While a turn
   * runs it goes into that turn (agy takes the second prompt in).
   */
  async deliver(
    parts: ReadonlyArray<Record<string, unknown>>,
    note: string | null,
    mark?: Record<string, unknown>,
    extraContext: ReadonlyArray<string> = [],
    opts?: DriverSendOptions,
  ): Promise<string | null> {
    const pendingCtx = [...this.context];
    const ctx = [...(note ? [note] : []), ...pendingCtx, ...extraContext];
    const prompt = [...ctx.filter((t) => t.trim()).map((t) => qedContextPart(t)), ...parts];
    if (!prompt.length) return null;
    return this.prompt(
      prompt,
      mark,
      () => {
        if (pendingCtx.length) this.context.splice(0, pendingCtx.length);
      },
      opts,
    );
  }

  /** A turn without the person's words (a Stop's block, a sleep's end): only QED's words. */
  async goOn(note: string | null): Promise<void> {
    await this.deliver([], note ?? GO_ON_NOTE, { hidden: true, goOn: true });
  }

  private async prompt(
    prompt: ReadonlyArray<Record<string, unknown>>,
    mark?: Record<string, unknown>,
    onBeforeSend?: () => void,
    opts?: DriverSendOptions,
  ): Promise<string | null> {
    const c = this.need();
    const sid = this.sessionId;
    if (!sid) return null;
    if (!this.isWorking()) await this.syncModel({ strict: true });
    onBeforeSend?.();
    const id = c.nextId();
    if (mark) c.mark({ ...mark, prompt: id });
    if (mark?.goOn) this.goingOn.add(id);
    if (mark?.systemWake) this.systemWakes.add(id);
    const waitAcceptance = !!opts?.onAccepted || !!opts?.strictDelivery;
    const acceptTimeoutMs = mark?.systemWake ? 10_000 : 30_000;
    let acceptPromise: Promise<{ accepted: boolean; error?: string }> | null = null;
    if (waitAcceptance) {
      acceptPromise = new Promise<{ accepted: boolean; error?: string }>((resolve) => {
        const timer = setTimeout(() => {
          this.promptWaits.delete(id);
          resolve({ accepted: false, error: 'Antigravity не подтвердил принятие сообщения вовремя' });
        }, acceptTimeoutMs);
        timer.unref?.();
        this.promptWaits.set(id, { resolve, timer });
      });
    }
    // the answer is the turn's end: it comes as a line of the journal (onEntry); a failed one too
    c.requestAs(id, 'session/prompt', { sessionId: sid, prompt, ...(this.serverPort ? { shared: true } : {}) }, 0).catch((e: unknown) => {
      this.settlePromptWait(id, { accepted: false, error: (e as Error)?.message || 'Antigravity не принял сообщение' });
    });
    if (acceptPromise) {
      const outcome = await acceptPromise;
      if (outcome.accepted) opts?.onAccepted?.();
      else if (opts?.strictDelivery) throw new ChatRefusal(409, outcome.error || 'Antigravity не принял сообщение');
    }
    return id;
  }

  /** Esc of the chat: cancels queued messages waiting for startup/handoff or Antigravity's limit, and stops any turn under way. */
  async interrupt(): Promise<void> {
    if (this.pendingSends.length) this.rejectQueued(new ChatRefusal(409, 'отправка отменена'));
    if (this.wait.interrupt()) return;
    if (!this.isWorking() || !this.sessionId) return;
    const selfOnly = this.pending.size === 0 && this.selfTurnOn;
    const sharedSelf = selfOnly && this.sharedSelfRunning;
    this.client?.notify('session/cancel', { sessionId: this.sessionId });
    if (selfOnly && !sharedSelf) {
      this.stopSelfTurn();
      this.bg.clear();
      const gen = this.selfTurnGen;
      this.lifecycle(async () => {
        if (this.closed) return;
        if (this.selfTurnGen !== gen || this.isWorking()) {
          if (this.isWorking() && !this.ask) this.markRunning();
          return;
        }
        await this.hook('stop', { last_assistant_message: '', stop_hook_active: true, background_tasks: [] });
        if (this.closed) return;
        if (this.ask) this.askChanged();
        else if (this.isWorking()) this.markRunning();
        if (!this.isWorking()) {
          this.pendingAnswer = '';
          this.app.onTurnEnded?.(this.id, { status: 'interrupted', answer: '' });
        }
      });
    }
  }

  /** Open Antigravity on the current conversation. Only the legacy ACP host needs to wait for idle. */
  openTerminal(): void {
    this.client?.openTerminal();
  }

  /** A board switched to the «Терминал» tab: open TUI automatically now, or as soon as startup/turn finishes. */
  terminalAttached(): void {
    this.wantTerminal = true;
    this.maybeOpenTerminal();
  }

  /** No board views the terminal anymore. The shared server continues independently of the TUI. */
  terminalDetached(): void {
    this.wantTerminal = false;
    // The host may already be releasing ACP before its 'tui' event has reached this socket.
    this.client?.closeTerminal();
  }

  private maybeOpenTerminal(): void {
    if (!this.wantTerminal || this.closed || (!this.readyResolved && !this.serverPort) || this.readyError !== null) return;
    if (!this.serverPort && (this.reloading || this.rewinding || this.isWorking() || this.hasPendingInput())) return;
    if (!this.client?.isOpen() || !this.sessionId) return;
    this.wantTerminal = false;
    this.client.openTerminal();
  }

  /**
   * A slash command typed in the chat that QED does itself; false — anything else: it goes to agy as typed (agy runs its
   * own commands and skills named so: `/compact`, `/qed-task T-NNN`…).
   */
  private async command(text: string): Promise<boolean> {
    const [name, ...rest] = text.slice(1).split(/\s+/);
    const arg = rest.join(' ').trim();
    switch (name.toLowerCase()) {
      case 'new':
      case 'clear':
        if (this.isWorking()) throw new ChatRefusal(409, 'Antigravity работает → новый разговор — когда он закончит, или останови его');
        await this.fresh();
        return true;
      case 'model': {
        // T-251, T-303, T-363: «/model <модель> [глубина]» — agy's own models or QED provider models; refresh session list once on miss
        const parse = () => agyModelCommand(arg, [...this.offered(), ...(this.app.providerModels?.() ?? [])]);
        let change: SessionAgyRequest;
        try {
          change = parse();
        } catch (e) {
          if (!this.serverPort || !this.sessionId || !arg.trim()) throw new ChatRefusal(400, (e as Error).message);
          const refreshed = await this.refreshSessionModels(this.need(), this.sessionId);
          if (!refreshed.ok) throw new ChatRefusal(400, (e as Error).message);
          try {
            change = parse();
          } catch (e2) {
            throw new ChatRefusal(400, (e2 as Error).message);
          }
        }
        const info = this.app.info(this.id);
        if (info) {
          await this.changeSelection(info, change);
          this.app.changed(info);
        }
        return true;
      }
      case 'terminal':
        this.openTerminal();
        return true;
      default:
        return false;
    }
  }

  /** `/new` in the chat: a new conversation in the same session (as /clear of Claude Code). */
  async fresh(): Promise<void> {
    const c = this.need();
    const info = this.app.info(this.id);
    if (!info) return;
    const r = await c.request<Record<string, unknown>>('session/new', { ...sessionRequest(this.app.sessionParams(info, this.readOnly, this.accessLevel)), ...(this.serverPort ? { qedStart: true } : {}) });
    const sid = isObj(r) ? str(r.sessionId) : '';
    if (!sid) return;
    this.models.fromSession(r);
    this.setSession(sid);
    this.needReload = false;
    this.rewindGen++;
    this.wait.reset();
    this.context.splice(0);
    this.ask = null;
    this.bg.clear();
    this.stopSelfTurn();
    if (this.readOnly) await this.syncPlanMode();
    this.notifySessionModels();
    await this.syncModel({ strict: false, skipRefresh: true });
    await this.chatRef?.readNow();
    this.askChanged();
    this.app.markIdle(this.id);
    const h = await this.hook('session-start', { source: 'clear' });
    await this.restyle(h.context, 'start');
  }

  /** Only interactive sessions can approve a plan. Setting this option injects /plan into agy's prompt. */
  private async syncPlanMode(): Promise<void> {
    if (this.app.info(this.id)?.parent_session) return;
    const c = this.client;
    const sid = this.sessionId;
    if (!c || !sid) return;
    try {
      await c.request('session/set_config_option', { sessionId: sid, configId: 'mode', value: 'plan' }, 30_000);
    } catch (e) {
      this.app.log(`сессия ${this.id}: режим только чтения Antigravity (plan) не задан: ${(e as Error).message}`);
    }
  }

  /** The model, provider and level of the next turns (`null` — agy's own; undefined — kept): the next prompt takes them. */
  private terminalModel(provider: boolean): void {
    const current = this.models.parts();
    const info = this.app.info(this.id);
    if (!info || !!info.agy_provider !== provider) return;
    if ((provider || info.agy_model === current.family) && (info.agy_effort ?? '') === current.level) return;
    this.setModel(provider ? undefined : current.family, (current.level || null) as AgyEffort | null);
  }

  async changeSelection(info: SessionInfo, change: SessionAgyRequest, profile?: { id?: string; note: string }): Promise<void> {
    // A terminal can submit the very next turn without going through prompt(). Switch the holder now.
    if (!this.serverPort) {
      if (profile) await this.restyle(profile.note);
      return applyAgyChange(info, change);
    }
    if ((info.agy_provider || change.provider) && this.isWorking())
      throw new ChatRefusal(409, 'Antigravity работает → смени провайдера или его модель между ходами');
    this.need();
    try {
      await this.syncAuth(!!(change.provider === undefined ? info.agy_provider : change.provider));
      if (profile) await this.restyle(profile.note, 'profile', { profile: profile.id });
    } catch (e) {
      await this.syncAuth().catch(err => this.log((err as Error).message));
      throw new ChatRefusal(409, (e as Error).message);
    }
    applyAgyChange(info, change);
    // Do not alter a running turn's model; when idle, try switching immediately (with 1-time refresh if needed) while preserving choice.
    if (!this.isWorking()) await this.syncModel({ strict: false });
  }

  setModel(model: string | null | undefined, effort: AgyEffort | null | undefined, provider?: string | null): SessionInfo | undefined {
    const info = this.app.info(this.id);
    if (!info) return undefined;
    applyAgyChange(info, { model, effort, provider });
    this.app.changed(info);
    return info;
  }

  /**
   * Aligns `agy acp`'s active auth mode with `SessionInfo.agy_provider` (T-303):
   * - provider chosen → in-band `authenticate({ methodId: 'gemini-api-key', _meta: { apiKey: bridgeToken } })` so
   *   requests go to QED's local Gemini bridge (`GOOGLE_GEMINI_BASE_URL`) without ever putting a key in env/disk;
   * - back to Antigravity's own model after a provider → `authenticate({ methodId: 'oauth-personal' })`;
   * - started on Antigravity's own model (`authState === 'unknown'`) → no call (keeps agy's default Google login).
   */
  private async syncAuth(provider?: boolean): Promise<void> {
    const c = this.client;
    const info = this.app.info(this.id);
    if (!c || !info) return;
    const wantProvider = provider ?? !!info.agy_provider;
    if (wantProvider && this.authState !== 'provider') {
      if (!this.bridgeToken) throw new Error('нет токена переходника для провайдера Antigravity');
      await c.request('authenticate', { methodId: 'gemini-api-key', ...(!this.serverPort ? { _meta: { apiKey: this.bridgeToken } } : {}) }, 30_000);
      this.authState = 'provider';
    } else if (!wantProvider && this.authState === 'provider') {
      await c.request('authenticate', { methodId: 'oauth-personal' }, 30_000);
      this.authState = 'oauth';
    }
  }

  /** The families agy offers this conversation (T-251: `availableModels` of `session/new`, as `agy models` lists them); [] — not told. */
  private offered(): AgyModel[] {
    return parseAgyModelList(this.models.available().join('\n')).models;
  }

  /** Public view of the families currently offered by this live session (T-363). */
  offeredModels(): AgyModel[] {
    return this.offered();
  }

  private notifySessionModels(): void {
    const ids = this.models.available();
    if (ids.length) this.app.onAgySessionModels?.(ids);
  }

  /** Target family/level derived from `info.agy_model` / `info.agy_effort` against what this session currently offers. */
  private selectionTarget(info: Pick<SessionInfo, 'agy_model' | 'agy_effort'>): {
    family: string;
    level: string;
    whole: string;
    listed: boolean;
  } {
    const model = info.agy_model!;
    const rawAvailable = this.models.available();
    const offered = this.offered();
    const m = offered.length ? agyModelOf(model, offered, null) : undefined;
    if (m) {
      const want = agyTurnConfig(model, info.agy_effort ?? null, offered);
      const family = want.model || m.id;
      const level = want.effort || '';
      const whole = level ? `${family}-${level}` : family;
      return { family, level, whole, listed: true };
    }
    const familyIds = rawAvailable.filter((id) => id === model || splitAgyLevel(id)?.base === model);
    if (familyIds.length === 1) {
      const only = familyIds[0];
      const split = splitAgyLevel(only);
      const family = split ? split.base : only;
      const level = split ? split.level : '';
      return { family, level, whole: only, listed: true };
    }
    const split = splitAgyLevel(model);
    const family = split ? split.base : model;
    const level = info.agy_effort ?? split?.level ?? '';
    const whole = level ? `${family}-${level}` : family;
    return { family, level, whole, listed: !rawAvailable.length || familyIds.length > 0 };
  }

  /** True when `this.models` currently runs the requested family and effective level. */
  private matchesActive(target: { family: string; level: string }): boolean {
    const now = this.models.parts();
    const curId = this.models.id();
    const curFamily = now.family || splitAgyLevel(curId)?.base || curId;
    if (curFamily !== target.family) return false;
    if (!target.level) return true;
    const curLevel = now.level || splitAgyLevel(curId)?.level || '';
    return curLevel === target.level;
  }

  /** One attempt to apply the selected Antigravity model and level to the live session. */
  private async applySelectedModel(
    c: AgyClient,
    sid: string,
    info: Pick<SessionInfo, 'agy_model' | 'agy_effort'>,
  ): Promise<{ ok: true } | { ok: false; error?: string }> {
    const target = this.selectionTarget(info);
    const now = this.models.parts();
    let lastErr = '';
    const listedId = this.models.has(target.whole) ? target.whole : !target.level && this.models.has(target.family) ? target.family : '';
    if (listedId) {
      try {
        await c.request('session/set_model', { sessionId: sid, modelId: listedId }, 60_000);
        this.models.chosen(target.family, target.level, listedId);
        if (this.matchesActive(target)) return { ok: true };
      } catch (e) {
        lastErr = (e as Error).message;
        this.app.log(`сессия ${this.id}: Antigravity не взял модель ${listedId}: ${lastErr}`);
      }
    }
    const set = async (configId: string, value: string): Promise<boolean> => {
      try {
        const r = await c.request<Record<string, unknown>>('session/set_config_option', { sessionId: sid, configId, value }, 60_000);
        this.models.fromOptions(isObj(r) ? r.configOptions : undefined);
        return true;
      } catch (e) {
        lastErr = (e as Error).message;
        this.app.log(`сессия ${this.id}: Antigravity не взял ${configId} = ${value}: ${lastErr}`);
        return false;
      }
    };
    const curFamily = now.family || splitAgyLevel(this.models.id())?.base || this.models.id();
    let familyOk = curFamily === target.family;
    if (!familyOk) familyOk = await set('model', target.family);
    // Never mutate thought_level on a different (substituted) model if switching the family failed.
    const afterFamily = this.models.parts();
    const activeFamily = afterFamily.family || splitAgyLevel(this.models.id())?.base || this.models.id();
    if (familyOk && activeFamily === target.family && target.level && target.level !== afterFamily.level) {
      await set('thought_level', target.level);
    }
    if (this.matchesActive(target)) return { ok: true };
    return { ok: false, ...(lastErr ? { error: lastErr } : {}) };
  }

  /** Re-reads available models directly in this session's server (`GetCascadeModelConfigData`), single-flight (T-363). */
  private refreshSessionModels(c: AgyClient, sid: string): Promise<{ ok: true } | { ok: false; error: string }> {
    if (!this.serverPort) return Promise.resolve({ ok: false, error: '' });
    if (this.modelRefreshInflight) return this.modelRefreshInflight;
    const run = (async (): Promise<{ ok: true } | { ok: false; error: string }> => {
      try {
        const r = await c.request<Record<string, unknown>>('qed/refresh_models', { sessionId: sid }, 30_000);
        if (isObj(r)) {
          this.models.fromSession(r);
          this.notifySessionModels();
        }
        return { ok: true };
      } catch (e) {
        const msg = (e as Error).message || 'ошибка проверки списка моделей';
        this.app.log(`сессия ${this.id}: не удалось перепроверить доступ к моделям в сессии: ${msg}`);
        return { ok: false, error: msg };
      }
    })().finally(() => {
      if (this.modelRefreshInflight === run) this.modelRefreshInflight = null;
    });
    this.modelRefreshInflight = run;
    return run;
  }

  /** Plain Russian warning when the chosen Antigravity model cannot be used without silently substituting another. */
  private modelUnavailableMessage(
    info: Pick<SessionInfo, 'agy_model' | 'agy_effort'>,
    detail: string,
    refreshError: string,
  ): string {
    const raw = info.agy_model ?? '';
    const knownName = this.app.agyModelName?.(raw);
    const name = knownName || raw;
    if (refreshError) {
      const reason = shorten(oneLine(refreshError), 160);
      return `не удалось проверить доступ к модели ${name} в Antigravity (${reason}) — запрос не отправлен, чтобы не подменить модель → повтори отправку или выбери другую модель`;
    }
    const target = this.selectionTarget(info);
    if (target.listed && info.agy_effort) {
      return `Antigravity не принял модель ${name} (${AGY_EFFORT_LABEL[info.agy_effort]}) — запрос не отправлен, чтобы не подменить модель → повтори отправку или выбери другую модель`;
    }
    if (detail && target.listed) {
      const reason = shorten(oneLine(detail), 160);
      return `Antigravity не принял модель ${name} (${reason}) — запрос не отправлен, чтобы не подменить модель → повтори отправку или выбери другую модель`;
    }
    return `модель ${name} сейчас недоступна в этой сессии Antigravity — запрос не отправлен, чтобы не подменить модель → повтори отправку или выбери другую модель`;
  }

  /**
   * agy's model and level to the session's (`agy_model`, `agy_effort`, `agy_provider`), where they differ; none set —
   * agy's own. On a QED provider (T-303), switches ACP auth to `gemini-api-key` and runs agy on `AGY_BRIDGE_FAMILY`
   * (`gemini-4-neon`, 1M window + thoughts) while the QED bridge routes to the real provider model and effort.
   * For an explicit Antigravity model (T-363), refreshes access once in this session on mismatch/refusal and throws
   * `ChatRefusal(409, ..., 'agy-model-unavailable')` in strict mode instead of silently sending on another model.
   */
  async syncModel(opts?: { strict?: boolean; skipRefresh?: boolean }): Promise<void> {
    const c = this.client;
    const sid = this.sessionId;
    const info = this.app.info(this.id);
    if (!c || !sid || !info) return;
    await this.syncAuth();
    if (info.agy_provider) {
      // agy routes Gemini Developer API calls to our local bridge; select gemini-4-neon so agy enables thoughts & 1M window
      const bridgeLevel = info.agy_effort === 'max' ? 'xhigh' : (info.agy_effort ?? 'high');
      const family = agyBridgeFamily(this.app.settingsFile);
      const whole = `${family}-${bridgeLevel}`;
      const now = this.models.parts();
      if (now.family === family && now.level === bridgeLevel) return;
      const target = this.models.has(whole) ? whole : this.models.has(`${family}-high`) ? `${family}-high` : '';
      if (target) {
        try {
          await c.request('session/set_model', { sessionId: sid, modelId: target }, 60_000);
          this.models.chosen(family, target.endsWith('-high') ? 'high' : bridgeLevel, target);
        } catch (e) {
          this.app.log(`сессия ${this.id}: Antigravity не взял модель ${target} для провайдера: ${(e as Error).message}`);
        }
      }
      return;
    }
    if (!info.agy_model && !info.agy_effort) return;
    // Standard auto-selection («Как решит Antigravity») with only effort chosen: keep existing best-effort behavior.
    if (!info.agy_model) {
      const now = this.models.parts();
      const offered = this.offered();
      const want = agyTurnConfig(now.family || null, info.agy_effort ?? null, offered.length ? offered : null);
      const family = want.model || now.family;
      const level = want.effort || now.level;
      if (!family || !level || level === now.level) return;
      const whole = `${family}-${level}`;
      if (this.models.has(whole)) {
        try {
          await c.request('session/set_model', { sessionId: sid, modelId: whole }, 60_000);
          this.models.chosen(family, level, whole);
          return;
        } catch (e) {
          this.app.log(`сессия ${this.id}: Antigravity не взял модель ${whole}: ${(e as Error).message}`);
        }
      }
      try {
        const r = await c.request<Record<string, unknown>>('session/set_config_option', { sessionId: sid, configId: 'thought_level', value: level }, 60_000);
        this.models.fromOptions(isObj(r) ? r.configOptions : undefined);
      } catch (e) {
        this.app.log(`сессия ${this.id}: Antigravity не взял thought_level = ${level}: ${(e as Error).message}`);
      }
      return;
    }

    const strict = opts?.strict !== false;
    let target = this.selectionTarget(info);
    // Already running on the requested model and level (and listed when shared server reports availableModels).
    if (this.matchesActive(target) && (!this.serverPort || target.listed)) return;

    let detail = '';
    let refreshError = '';
    let attemptedApply = false;
    if (target.listed) {
      attemptedApply = true;
      const first = await this.applySelectedModel(c, sid, info);
      if (first.ok) return;
      detail = first.error ?? '';
    }

    if (!opts?.skipRefresh) {
      if (this.serverPort) {
        const refreshed = await this.refreshSessionModels(c, sid);
        if (refreshed.ok) {
          target = this.selectionTarget(info);
          if (this.matchesActive(target) && target.listed) return;
          if (target.listed) {
            const second = await this.applySelectedModel(c, sid, info);
            if (second.ok) return;
            detail = second.error ?? detail;
          }
        } else {
          refreshError = refreshed.error;
        }
      } else if (!attemptedApply) {
        // Legacy ACP has no separate refresh RPC: try applying directly once instead of trusting stale availableModels.
        const direct = await this.applySelectedModel(c, sid, info);
        if (direct.ok) return;
        detail = direct.error ?? detail;
      }
    }

    if (!strict) return;
    throw new ChatRefusal(409, this.modelUnavailableMessage(info, detail, refreshError), 'agy-model-unavailable');
  }

  /** Another style of answers in the conversation going on: the next prompt carries the new rules. */
  async restyle(text: string, slot: 'style' | 'profile' | 'start' = 'style', next?: Partial<SessionInfo>): Promise<void> {
    if (this.serverPort && this.sessionId) {
      const info = this.app.info(this.id);
      const system = next && info ? this.app.sessionParams({ ...info, ...next }, this.readOnly, this.accessLevel).systemPrompt : undefined;
      await this.need().request('qed/context', {
        sessionId: this.sessionId, slot, system,
        text: text.trim() && system === undefined ? qedContextPart(text).text : '',
      });
    } else if (text.trim()) this.context.push(text);
  }

  get conversation(): string | null {
    return this.sessionId;
  }

  get cwd(): string {
    return this.app.info(this.id)?.cwd ?? process.cwd();
  }

  busy(): boolean {
    return this.isWorking() || (!this.rewinding && (this.pendingSends.length > 0 || this.pendingAnswers > 0 || this.wait.hasParked));
  }

  /** True while Antigravity is starting, working, handing off TUI, or holds any awaited work / schedule / daemon cron (T-312). */
  holdsIdle(): boolean {
    return (
      !this.readyResolved ||
      this.isWorking() ||
      this.hasPendingInput() ||
      this.terminalOpen() || this.inTerminal() ||
      this.isRewinding() ||
      this.reconnecting !== null ||
      this.bg.hasAwaited() ||
      this.bg.hasSchedule()
    );
  }

  inTerminal(): boolean {
    return !this.serverPort && (this.tui || this.reloading || this.returnFailed);
  }

  sharedServer(): AgyLs | undefined {
    return this.serverPort ? new AgyLs(this.serverPort, agyLsToken(this.id)) : undefined;
  }

  isRewinding(): boolean {
    return this.rewinding;
  }

  /** Reclaims the conversation from the terminal if open/opening/reloading/failed and refreshes the chat (T-290). */
  async ensureChat(): Promise<void> {
    if (this.closed) throw new ChatRefusal(409, SEND_NOT_LIVE);
    if (!this.client?.isOpen() && this.reconnecting) await this.reconnecting;
    if (!this.serverPort) this.terminalDetached();
    const handoff = this.ensureChatMode();
    if (handoff) await handoff;
    if (this.needReload) await this.reloadConversation();
    await this.chatRef?.readNow();
  }

  /** Re-runs `session/load` after an earlier failed reload so prompts never go into a closed conversation (T-326). */
  private async reloadConversation(): Promise<void> {
    const c = this.need();
    const sid = this.sessionId;
    const info = this.app.info(this.id);
    if (!sid || !info) throw new ChatRefusal(409, 'разговор Antigravity ещё не начат');
    try {
      await this.chatRef?.readNow();
      const loadsBefore = this.chatRef?.loadCount() ?? 0;
      const r = await c.request<Record<string, unknown>>('session/load', sessionRequest(this.app.sessionParams(info, this.readOnly, this.accessLevel), sid));
      this.models.fromSession(isObj(r) ? r : {});
      if (this.readOnly) await this.syncPlanMode();
      this.notifySessionModels();
      await this.syncModel({ strict: false, skipRefresh: true });
      await this.chatRef?.readNow();
      const chatDesynced =
        this.chatRef !== null &&
        (this.chatRef.loadCount() === loadsBefore || this.chatRef.lastLoadUpdates() !== this.lastHistoryLoadUpdates);
      if (chatDesynced) {
        const msg = 'журнал сессии не записал загруженную историю на диск';
        this.log(`перезагрузка разговора: ${msg}`);
        this.chatRef!.invalidateCurrent(msg);
        throw new Error(msg);
      }
      this.needReload = false;
      this.syncAfterRewind();
    } catch (e) {
      throw new ChatRefusal(409, `Antigravity не загрузил разговор заново: ${(e as Error).message} → перезапусти сессию`);
    }
  }

  /** Runs a rewind exclusively on the session queue: refuses concurrent rewinds and holds off terminal auto-open. */
  runRewind<T>(fn: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new ChatRefusal(409, SEND_NOT_LIVE));
    if (this.rewinding) return Promise.reject(new ChatRefusal(409, 'откат уже идёт → подожди пару секунд'));
    if (this.busy()) {
      return Promise.reject(new ChatRefusal(409, 'Antigravity работает → останови его или дождись конца, потом откатывай'));
    }
    if (this.hasOpenAsk()) {
      return Promise.reject(new ChatRefusal(409, 'Antigravity ждёт ответ на вопрос → ответь на вопрос или останови ход, потом откатывай'));
    }
    this.rewinding = true;
    this.rewindGen++;
    if (!this.serverPort) this.wantTerminal = false;
    const run = this.queue.then(fn).finally(() => {
      this.rewinding = false;
      this.maybeOpenTerminal();
      this.notifyParentIdleIfReady();
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** The pid of the session's agy process, null until its start line. */
  agyPid(): number | null {
    return this.pid;
  }

  /** the chat's rows now */
  items(): readonly import('../../shared/api.js').ChatItem[] {
    return this.chatRef?.items() ?? [];
  }

  log(line: string): void {
    this.app.log(`сессия ${this.id}: ${line}`);
  }

  /** An error line of the chat that stays in the journal (falls back to in-memory note on disk error). */
  private async noteError(text: string): Promise<void> {
    const res = this.client?.isOpen() ? await this.client.writeNote(text, { level: 'error', keep: true }) : { ok: false, error: 'соединение с Antigravity закрыто' };
    if (res.ok) {
      await this.chatRef?.readNow();
    } else {
      this.log(`предупреждение не записано в журнал (${res.error || 'ошибка'}) — показано в памяти чата`);
      this.chatRef?.putNote(text, 'error', true);
    }
  }

  /** A line of the chat that stays (written to journal with ack and read into the chat; falls back to in-memory note on disk error, В8). */
  async note(text: string): Promise<void> {
    const res = this.client?.isOpen() ? await this.client.writeNote(text, { keep: true }) : { ok: false, error: 'соединение с Antigravity закрыто' };
    if (res.ok) {
      await this.chatRef?.readNow();
    } else {
      this.log(`заметка не записана в журнал (${res.error || 'ошибка'}) — показана в памяти чата`);
      this.chatRef?.putNote(text, 'info', true);
    }
  }

  /** Drops stale pre-rewind chat rows when `session/load` fails after a confirmed conversation cut (К4/В8). */
  async invalidateAfterRewind(text: string): Promise<void> {
    this.ask = null;
    this.bg.clear();
    this.answerText = '';
    this.lastAnswer = '';
    this.pendingAnswer = '';
    this.wait.rewound();
    const res = this.client?.isOpen() ? await this.client.writeNote(text, { level: 'error', stale: true }) : { ok: false, error: 'соединение с Antigravity закрыто' };
    if (res.ok) {
      await this.chatRef?.readNow();
    } else {
      this.log(`сброс устаревшей ленты не записан в журнал (${res.error || 'ошибка'}) — лента очищена в памяти чата`);
      this.chatRef?.invalidateCurrent(text);
    }
    this.syncAfterRewind(true);
  }

  /**
   * `fn` while agy holds no conversation (`session/close` before, `session/load` after — its history replayed, the chat
   * built anew from it): what changes the conversation under agy (the rewind's revert) must not run while it is open.
   * A failed `fn` — the conversation is taken back all the same, the error thrown.
   */
  async reloadAround<T>(fn: () => Promise<T>): Promise<T> {
    const c = this.need();
    const sid = this.sessionId;
    const info = this.app.info(this.id);
    if (!sid || !info) throw new ChatRefusal(409, 'разговор Antigravity ещё не начат');
    if (!this.serverPort && (this.tui || this.reloading)) throw new ChatRefusal(409, 'разговор сейчас в терминале Antigravity → подожди возврата в чат');
    if (this.isWorking()) throw new ChatRefusal(409, 'Antigravity работает → останови его или дождись конца');
    const owned = !this.rewinding;
    if (owned) {
      this.rewinding = true;
      this.rewindGen++;
    }
    try {
      await c.request('session/close', { sessionId: sid });
      let out!: T;
      let fnErr: unknown;
      let hasFnErr = false;
      try {
        out = await fn();
      } catch (e) {
        fnErr = e;
        hasFnErr = true;
      }
      let loadErr: unknown = null;
      await this.chatRef?.readNow();
      const loadsBefore = this.chatRef?.loadCount() ?? 0;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const r = await c.request<Record<string, unknown>>('session/load', sessionRequest(this.app.sessionParams(info, this.readOnly, this.accessLevel), sid));
          this.models.fromSession(isObj(r) ? r : {});
          if (this.readOnly) await this.syncPlanMode();
          this.notifySessionModels();
          await this.syncModel({ strict: false, skipRefresh: true });
          this.needReload = false;
          loadErr = null;
          break;
        } catch (e) {
          loadErr = e;
          if (attempt === 0) await new Promise((r) => setTimeout(r, 150));
        }
      }
      if (loadErr) {
        this.needReload = true;
        if (hasFnErr) throw fnErr;
        throw loadErr;
      }
      // Always synchronize chat and session summary with the reloaded history even when `fn()` threw (К4).
      await this.chatRef?.readNow();
      const chatDesynced =
        this.chatRef !== null &&
        (this.chatRef.loadCount() === loadsBefore || this.chatRef.lastLoadUpdates() !== this.lastHistoryLoadUpdates);
      this.syncAfterRewind(!hasFnErr);
      if (chatDesynced) {
        // Journal append failed (e.g. ENOSPC) during `session/load`: never leave stale pre-rewind rows visible (В16).
        const msg = 'журнал сессии не записал загруженную историю на диск';
        this.log(`перезагрузка разговора: ${msg}`);
        this.needReload = true;
        this.chatRef!.invalidateCurrent(msg);
        if (hasFnErr) throw fnErr;
        throw new Error(msg);
      }
      if (hasFnErr) throw fnErr;
      return out;
    } finally {
      if (owned) {
        this.rewinding = false;
        this.maybeOpenTerminal();
        this.notifyParentIdleIfReady();
      }
    }
  }

  /** Updates session summary fields (`last_ask`, `last_message`, `state`) from the replayed conversation after a rewind. */
  private syncAfterRewind(rewound = true): void {
    if (rewound) this.wait.rewound();
    const info = this.app.info(this.id);
    if (!info) return;
    let dirty = false;
    if ((info.state === 'background' && !this.bg.hasAwaited() && !this.app.hasRunningSubagents?.(this.id)) || (rewound && info.state === 'limit')) {
      info.state = 'waiting';
      delete info.background_kinds;
      dirty = true;
    }
    const answer = (this.answerText.trim() ? this.answerText : this.lastAnswer).trim();
    const ask = this.ask ? shorten(this.ask.question, 200) : answer ? stopAsk({ last_assistant_message: answer }) : undefined;
    if (ask) {
      if (info.last_ask !== ask) {
        info.last_ask = ask;
        dirty = true;
      }
    } else if (info.last_ask) {
      delete info.last_ask;
      dirty = true;
    }
    if (answer) {
      const clipped = answer.slice(0, LIMITS.lastMessageChars);
      if (info.last_message !== clipped) {
        info.last_message = clipped;
        dirty = true;
      }
    } else if (info.last_message) {
      delete info.last_message;
      dirty = true;
    }
    if (dirty) this.app.changed(info);
  }

  // ---------- the model's questions ------------------------------------------------------------------------

  /** The board answered the question (`ChatAnswerRequest`): true — it was this session's. */
  answer(ask: string, answers: Record<string, unknown> | undefined): boolean | Promise<boolean> {
    if (this.rewinding || this.closed) return false;
    const open = this.chatRef?.conversation().openAsk();
    if (!open || open.ask !== ask) return false;
    if (answers !== undefined && (typeof answers !== 'object' || answers === null || Object.values(answers).some((v) => typeof v !== 'string'))) {
      throw new ChatRefusal(400, 'ответ: по вопросу — строка');
    }
    const given = (answers ?? {}) as Record<string, string>;
    if (this.serverPort) {
      if (this.ask?.callId !== open.id) return false;
      return this.answerShared(open.id, given);
    }
    const lines = open.questions.map((q) => `«${q.question}» — ${given[q.question]?.trim() || 'без ответа'}`);
    const text = lines.length === 1 ? `Мой ответ на вопрос ${lines[0]}` : `Мои ответы на вопросы:\n${lines.join('\n')}`;
    const gen = this.rewindGen;
    const conv = this.sessionId;
    this.ask = null;
    this.pendingAnswers++;
    this.lifecycle(async () => {
      try {
        if (this.closed || this.rewinding || this.rewindGen !== gen || this.sessionId !== conv) return;
        await this.deliver([{ type: 'text', text }], null, { ask, answers: given });
      } finally {
        this.pendingAnswers--;
      }
    });
    this.askChanged();
    return true;
  }

  /** The question waits for the board only (the terminal gets no form of it): nothing to let go. */
  private async answerShared(call: string, answers: Record<string, string>): Promise<boolean> {
    if (this.pendingAnswers) throw new ChatRefusal(409, 'Ответ уже отправляется → подожди пару секунд');
    this.pendingAnswers++;
    try {
      await this.need().request('qed/answer', { sessionId: this.sessionId, ask: 'agy-ask:' + call, answers });
      if (this.ask?.callId === call) {
        this.ask = null;
        this.askChanged();
      }
      return true;
    } catch (e) {
      throw new ChatRefusal(409, `Ответ не передан: ${(e as Error).message} → повтори или открой терминал`);
    } finally {
      this.pendingAnswers--;
    }
  }

  toTerminal(ask: string): boolean {
    const open = this.chatRef?.conversation().openAsk();
    return !!this.serverPort && !!this.client?.isOpen() && !!open && open.ask === ask && this.ask?.callId === open.id;
  }

  heldQuestion(): string | null {
    return this.ask?.question ?? null;
  }

  private askChanged(): void {
    const info = this.app.info(this.id);
    if (!info) return;
    if (this.ask) {
      if (!this.bg.hasAwaited()) {
        info.state = 'waiting';
        delete info.background_kinds;
      }
      info.last_ask = shorten(this.ask.question, 200);
    } else {
      delete info.last_ask;
      if (this.serverPort && this.isWorking() && info.state === 'waiting') info.state = 'running';
    }
    this.app.changed(info);
    if (!this.ask) this.notifyParentIdleIfReady();
  }

  private markRunning(): void {
    const info = this.app.info(this.id);
    if (!info || info.state === 'running') return;
    info.state = 'running';
    delete info.background_kinds;
    this.app.changed(info);
  }

  // ---------- the journal --------------------------------------------------------------------------------

  /** A load replaces the current turn's projection, but can still belong to the same process. */
  private clearTurn(): void {
    this.bg.clear();
    this.stopAgentTimer();
    this.stopSelfTurn();
    this.replaySelf = false;
    this.lastBgUpdateMs = 0;
    this.answerStep = undefined;
    this.answerText = '';
    this.lastAnswer = '';
    this.pendingAnswer = '';
    this.turnError = null;
    this.turnStop = '';
    this.cancelSent = false;
    this.turnHasGoOn = false;
    this.ask = null;
  }

  /** A journal spans many processes. A forced stop need not have left an exit record. */
  private resetProcess(): void {
    this.initialized = false;
    this.sessionId = null;
    this.title = '';
    this.requests.clear();
    this.pending.clear();
    this.pendingStops.clear();
    this.goingOn.clear();
    this.systemWakes.clear();
    this.models.reset();
    this.authState = 'unknown';
    this.replayedTerminalModel = false;
    this.historyLoad = null;
    this.historyLoadUpdates = this.lastHistoryLoadUpdates = 0;
    this.sharedHost = false;
    this.sharedTurn = false;
    this.turnSeen = false;
    this.lastPrompt = 0;
    this.needReload = false;
    this.returnFailed = false;
    this.clearTurn();
  }

  /** A line of the journal (the past at a connection, then live): the state; hooks only for live lines. */
  private onEntry(e: AgyEntry, live: boolean): void {
    if (e.s <= this.seq) return;
    this.seq = e.s;
    this.chatRef?.poke();
    const m = e.m;
    if (e.d === 'e') {
      if (m.ev === 'mark' && m.goOn && str(m.prompt)) this.goingOn.add(str(m.prompt));
      if (m.ev === 'mark' && m.systemWake && str(m.prompt)) this.systemWakes.add(str(m.prompt));
      if (m.ev === 'mark' && typeof m.handledStop === 'number') this.pendingStops.delete(m.handledStop);
      if (m.ev === 'tui') {
        const open = m.open === true;
        this.tui = open;
        this.reloading = !open && !m.shared;
      }
      if (m.ev === 'tui-ready') {
        this.reloading = false;
        this.returnFailed = m.ok === false && !this.tui;
        if (m.ok === false) {
          this.historyLoad = null;
          const err = str(m.error) || 'разговор не вернулся из терминала Antigravity';
          this.settleTuiWaiters(new ChatRefusal(409, err));
        } else {
          this.tui = false;
          this.settleTuiWaiters(null);
          if (live) {
            this.maybeOpenTerminal();
            this.notifyParentIdleIfReady();
          }
        }
      }
      if (m.ev === 'start' || m.ev === 'exit') {
        this.resetProcess();
        this.sharedHost = m.ev === 'start' && m.shared === true;
        this.pid = m.ev === 'start' && typeof m.pid === 'number' ? m.pid : null;
        this.tui = false;
        // Only a terminal handoff (including a retry) starts ACP on a live socket. Wait for tui-ready.
        this.reloading = live && m.ev === 'start' && !m.shared;
        if (live && m.ev === 'exit') {
          const why = str(m.why);
          this.failStart(why ? `Antigravity остановился: ${why}` : SEND_NOT_LIVE);
        }
      } else if (m.ev === 'tui' && m.open === true && !m.shared) {
        this.historyLoad = null;
        this.bg.clear();
        this.stopSelfTurn();
        this.replaySelf = false;
      }
      return;
    }
    const method = str(m.method);
    const id = m.id === undefined || m.id === null ? '' : String(m.id);
    if (method === 'session/cancel' && (e.d === 'c' || e.d === 'h')) {
      this.cancelSent = true;
      if (!id) return;
    }
    if (method && id && (e.d === 'c' || e.d === 'h')) {
      const p = isObj(m.params) ? m.params : {};
      this.requests.set(id, { method, sessionId: str(p.sessionId) });
      if (this.requests.size > 2_000) this.requests.delete(this.requests.keys().next().value!);
      if (method === 'authenticate' && !this.serverPort) {
        const mid = str(p.methodId);
        if (mid === 'gemini-api-key') this.authState = 'provider';
        else if (mid === 'oauth-personal' || mid === 'oauth-business') this.authState = 'oauth';
      }
      if (method === 'session/new' || method === 'session/load') {
        this.replayedTerminalModel = false;
      }
      if (method === 'session/load') {
        this.historyLoad = id;
        this.historyLoadUpdates = 0;
        this.clearTurn();
      }
      if (method === 'session/prompt') {
        this.lastPrompt = e.s;
        this.sharedTurn = !!p.shared;
        if (live && e.d === 'c' && !this.isShared()) this.settlePromptWait(id, { accepted: true });
        if (live && p.terminal) {
          this.markRunning();
          this.app.onTerminalUserInput?.(this.id);
        }
        const fresh = this.pending.size === 0;
        this.wait.turnStarted();
        this.stopSelfTurn();
        this.replaySelf = false;
        this.pending.add(id);
        this.turnSeen = true;
        if (fresh) {
          this.turnHasGoOn = false;
          this.answerStep = undefined;
          this.answerText = '';
          this.lastAnswer = '';
          this.turnError = null;
          this.turnStop = '';
          this.cancelSent = false;
        }
        if (this.goingOn.delete(id)) this.turnHasGoOn = true;
        const isSystemWake = this.systemWakes.delete(id);
        // the person's words answer the open question (the board's card, or typed instead); hidden wakes never clear open `this.ask` (T-391)
        if (this.ask && !p.shared && !isSystemWake) {
          this.ask = null;
          if (live) this.askChanged();
        }
      }
      return;
    }
    if (method && id && e.d === 'a') {
      if (live) this.agyRequest(id, method);
      return;
    }
    if (method === 'session/update' && e.d === 'a') {
      if (this.historyLoad) this.historyLoadUpdates++;
      this.update(isObj(m.params) ? m.params : {}, live, e.t, e.s);
      return;
    }
    if (!method && id && (m.result !== undefined || m.error !== undefined)) {
      const request = this.requests.get(id);
      const was = request?.method;
      this.requests.delete(id);
      if (!m.error && (was === 'session/load' || was === 'session/resume') && request?.sessionId) {
        this.sessionId = request.sessionId;
      }
      if (id === this.historyLoad) {
        this.lastHistoryLoadUpdates = this.historyLoadUpdates;
        this.historyLoad = null;
        if (m.error) this.bg.clear();
        else this.settleAgents(false);
      }
      const result = isObj(m.result) ? m.result : {};
      if (was === 'initialize' && !m.error) this.initialized = true;
      if (was === 'session/new' && !m.error) {
        this.returnFailed = false;
        this.needReload = false;
        this.ask = null;
        this.bg.clear();
        this.stopSelfTurn();
        this.replaySelf = false;
        if (str(result.sessionId)) this.sessionId = str(result.sessionId);
      }
      if (was === 'session/load' && !m.error) this.needReload = false;
      if ((was === 'session/new' || was === 'session/load' || was === 'session/resume' || was === 'qed/refresh_models') && !m.error) this.models.fromSession(result);
      if (was === 'session/load' && !m.error && live && this.pending.size === 0 && !this.rewinding) {
        const info = this.app.info(this.id);
        if (
          info &&
          ((info.state === 'background' && !this.bg.hasAwaited() && !this.app.hasRunningSubagents?.(this.id)) ||
            (info.state === 'waiting' && this.bg.hasAwaited()))
        ) {
          this.lifecycle(() => this.finishSelfTurn());
        }
      }
      if (was === 'session/set_config_option' && !m.error) this.models.fromOptions(result.configOptions);
      if (was === 'session/prompt') {
        if (m.error) this.settlePromptWait(id, { accepted: false, error: agyFailure(m.error).text });
        else this.settlePromptWait(id, { accepted: true });
      }
      if (was !== 'session/prompt' || !this.pending.has(id)) return;
      this.pending.delete(id);
      if (m.error) {
        if (!this.sharedTurn || !this.pending.size) this.turnError = m.error;
      } else this.turnStop = str(result.stopReason);
      if (this.pending.size) return;
      const end = this.endOfTurn();
      const hadCancel = this.cancelSent;
      this.cancelSent = false;
      // Antigravity cancels its background tasks and subagents on explicit `session/cancel` (`killBackgroundTasks: true`);
      // in shared-server mode, an interrupted stopReason without `session/cancel` must not wipe still-running commands in `this.bg`.
      if (end.status === 'interrupted' && (!this.sharedTurn || hadCancel)) this.bg.clear();
      if (this.sharedTurn) {
        this.pendingStops.set(e.s, {
          end, answer: this.answerText.trim() ? this.answerText : this.lastAnswer, goesOn: this.turnHasGoOn, handled: false,
        });
        if (live) this.flushStops();
      } else if (live) this.scheduleTurnEnd(end);
    }
  }

  private endOfTurn(): TurnEnd {
    if (this.turnError) return { status: 'failed', error: this.turnError };
    if (this.turnStop === 'cancelled') return { status: 'interrupted' };
    return { status: 'completed', stopReason: this.turnStop };
  }

  private update(p: Obj, live: boolean, atMs: number, seq: number): void {
    const u = isObj(p.update) ? p.update : {};
    const kind = str(u.sessionUpdate);
    const sid = str(p.sessionId);
    const active = this.historyLoad ? this.requests.get(this.historyLoad)?.sessionId : this.sessionId;
    if (sid && active && sid !== active) return;
    const shared = this.isShared();
    const outsidePrompt = this.pending.size === 0;
    if (kind === 'self_turn_start') {
      if (this.historyLoad || !outsidePrompt) return;
      this.lastBgUpdateMs = atMs;
      this.sharedSelfRunning = true;
      if (this.selfTimer) {
        clearTimeout(this.selfTimer);
        this.selfTimer = null;
      }
      if (live) {
        if (!this.selfTurnOn) this.startSelfTurn();
        else if (!this.ask) this.markRunning();
      } else if (!this.replaySelf) {
        this.replaySelf = true;
        this.answerStep = undefined;
        this.answerText = '';
        this.lastAnswer = '';
        this.cancelSent = false;
      }
      return;
    }
    const tool = kind === 'tool_call' || kind === 'tool_call_update';
    const childTool = tool && !!this.app.info(this.id)?.parent_session;
    const cancelled = childTool && (u.status === 'cancelled' || u.status === 'canceled');
    const bgChange = tool ? this.bg.onUpdate(u, atMs) : null;
    if (bgChange?.tracked) this.followAgents();
    if (u.late && !(bgChange?.wasAwaited && !this.bg.hasAwaited())) return;
    const wakesTurn =
      !this.historyLoad && outsidePrompt &&
      (kind === 'agent_message_chunk' ||
        kind === 'agent_thought_chunk' ||
        kind === 'tool_call' ||
        (kind === 'tool_call_update' && (this.selfTurnOn || (bgChange?.wasAwaited === true && !this.bg.hasAwaited()))));
    if (wakesTurn) {
      this.lastBgUpdateMs = atMs;
      if (shared && !u.late) {
        this.sharedSelfRunning = true;
        if (this.selfTimer) {
          clearTimeout(this.selfTimer);
          this.selfTimer = null;
        }
      }
      if (live && !this.selfTurnOn) this.startSelfTurn();
      else if (!live && !this.replaySelf) {
        // replay: a self-turn began after the previous prompt ended — discard that turn's old text once
        this.replaySelf = true;
        this.answerStep = undefined;
        this.answerText = '';
        this.lastAnswer = '';
        this.cancelSent = false;
      }
    }
    switch (kind) {
      case 'user_message_chunk':
        if (this.historyLoad) {
          this.answerText = '';
          this.lastAnswer = '';
          this.ask = null;
        }
        break;
      case 'agent_message_chunk': {
        const c = isObj(u.content) ? u.content : {};
        if (typeof u.stepIndex === 'number') {
          if (this.answerStep !== undefined && u.stepIndex < this.answerStep) break;
          if (this.answerStep !== u.stepIndex) this.answerText = '';
          this.answerStep = u.stepIndex;
        }
        if (c.type === 'text') this.answerText = u.replace || u.continuation === false ? str(c.text) : this.answerText + str(c.text);
        break;
      }
      case 'tool_call':
      case 'tool_call_update': {
        if (childTool && (u.status === 'failed' || cancelled)) {
          // A preamble before the failed batch is not its result. Allow the model to recover and answer.
          this.lastAnswer = '';
          this.pendingAnswer = '';
        } else if (this.answerText.trim()) this.lastAnswer = this.answerText;
        this.answerText = '';
        const cid = str(u.toolCallId);
        const status = str(u.status);
        const isTerminal = status === 'completed' || status === 'failed' || status === 'cancelled' || status === 'canceled';
        if (str(u.name) === 'ask_question') {
          if (isTerminal) {
            if (this.ask?.callId === cid) {
              this.ask = null;
              if (live) this.askChanged();
            }
          } else if (kind === 'tool_call') {
            const args = isObj(u.rawInput) ? u.rawInput : isObj(u.args) ? u.args : {};
            const q = Array.isArray(args.questions) ? args.questions.find(isObj) : undefined;
            const question = q ? str(q.question) : '';
            if (question && cid) {
              this.ask = { callId: cid, question };
              if (live && this.serverPort && !this.historyLoad) this.askChanged();
            }
          }
        } else if (kind === 'tool_call_update' && cid && this.ask?.callId === cid && isTerminal) {
          // `tool_call_update` often omits `name`: close `this.ask` by matching `toolCallId` (В10).
          this.ask = null;
          if (live) this.askChanged();
        } else if (this.historyLoad && kind === 'tool_call' && this.ask) {
          this.ask = null;
        }
        break;
      }
      case 'config_option_update':
        // agy's word on its model (after a set_model of the server or of the host): one notification each, in order
        this.models.fromOptions(u.configOptions);
        this.replayedTerminalModel = !live && !!u.terminal;
        if (u.terminal && live) this.terminalModel(!!u.provider);
        return;
      case 'session_info_update': {
        const t = str(u.title);
        if (!t) return;
        // agy's own title of the conversation: kept here only — the chat's name is QED's (T-245, T-253 «названия»:
        // the background model's name, a manual one first), so it never jumps back to agy's
        this.title = t;
        if (live) this.app.titled?.(this.id, t);
        return;
      }
      default:
        break;
    }
    // Keep status in `running` if an active self-turn receives updates after a racing Stop flipped it to `waiting`.
    if (live && wakesTurn && this.selfTurnOn && !this.ask) this.markRunning();
    // Shared-server mode: CascadeEngine emits `usage_update` once at real CASCADE_RUN_STATUS_IDLE when `!ids.length`.
    if (kind === 'usage_update' && !this.historyLoad && outsidePrompt && (shared || u.shared === true)) {
      const stopReason = str(u.stopReason);
      const error = str(u.error);
      const end: TurnEnd =
        stopReason === 'cancelled'
          ? { status: 'interrupted' }
          : error
            ? { status: 'failed', error: { message: error } }
            : { status: 'completed', stopReason: stopReason || 'end_turn' };
      const hadCancel = this.cancelSent;
      this.cancelSent = false;
      if (end.status === 'interrupted' && hadCancel) this.bg.clear();
      const own = this.answerText.trim() ? this.answerText : this.lastAnswer;
      const answer = end.status === 'interrupted' ? '' : (own || this.pendingAnswer);
      this.stopSelfTurn();
      this.replaySelf = false;
      this.lastBgUpdateMs = 0;
      this.answerStep = undefined;
      this.answerText = '';
      this.lastAnswer = '';
      this.pendingStops.set(seq, { end, answer, goesOn: true, handled: false, selfTurn: true });
      if (live) this.flushStops();
      return;
    }
    // agy's own turn (legacy ACP, or pre-RUNNING shared-server safety wait after a late background completion): its end gets a Stop
    if (
      live &&
      outsidePrompt &&
      this.selfTurnOn &&
      (!shared || !this.sharedSelfRunning) &&
      (kind === 'agent_message_chunk' ||
        kind === 'agent_thought_chunk' ||
        kind === 'tool_call' ||
        kind === 'tool_call_update' ||
        kind === 'usage_update')
    ) {
      this.scheduleSelfTurnEnd();
    }
  }

  /** A request of agy the host left to the server: none is done by QED's chat. */
  private agyRequest(id: string, method: string): void {
    if (method === 'session/request_permission') return; // the host answered it
    this.app.log(`сессия ${this.id}: Antigravity просит ${method} — в чате доски не выполнить, отклонено`);
    this.client?.fail(id, `QED не выполняет ${method}`);
  }

  private restoreShared(): void {
    this.flushStops();
    if (this.ask || this.isWorking()) this.askChanged();
    if (!this.ask && this.isWorking()) this.markRunning();
  }

  /** Replay all terminal turns in journal order. Only acknowledge after the hook has run.
   * Keep the result across transport failures so retrying the ack never reruns a hook. */
  private flushStops(): void {
    if (this.flushingStops || !this.pendingStops.size) return;
    this.flushingStops = true;
    this.lifecycle(async () => {
      try {
        for (const [seq, turn] of this.pendingStops) {
          if (this.closed || !this.client?.isOpen()) return;
          if (!turn.handled) {
            if (turn.selfTurn && turn.end.status !== 'failed' && this.isWorking()) {
              // A newer turn is already running while this self-turn's Stop waited in the queue: skip the stale Stop.
            } else if (this.lastPrompt > seq) {
              if (turn.end.status === 'failed') await this.hook('stop-failure', { error: 'unknown', error_details: agyFailure(turn.end.error).text });
              else await this.hook('stop', {
                last_assistant_message: turn.end.status === 'completed' ? turn.answer : '', stop_hook_active: true, background_tasks: [],
              });
            } else await this.turnEnded(turn.end, turn.answer, turn.goesOn);
            turn.handled = true;
            if (this.ask) this.askChanged();
            else if (this.isWorking()) this.markRunning();
          }
          const ack = await this.client?.finishStop(seq);
          if (!ack?.ok) {
            if (ack?.error) this.app.log(`сессия ${this.id}: ${ack.error}`);
            return;
          }
          this.pendingStops.delete(seq);
        }
      } finally {
        this.flushingStops = false;
        if (this.pendingStops.size && !this.closed && this.client?.isOpen()) setTimeout(() => this.flushStops(), 1_000).unref();
      }
    });
  }

  private scheduleTurnEnd(end: TurnEnd): void {
    const answer = this.answerText.trim() ? this.answerText : this.lastAnswer;
    const goesOn = this.turnHasGoOn;
    this.lifecycle(() => this.turnEnded(end, answer, goesOn));
  }

  private async turnEnded(end: TurnEnd, answer: string, goesOn: boolean): Promise<void> {
    if (end.status === 'failed') {
      const f = await this.turnFailed(end.error);
      if (this.closed) return;
      if (this.ask) this.askChanged();
      else if (this.isWorking()) this.markRunning();
      if (!this.isWorking()) {
        this.pendingAnswer = '';
        this.app.onTurnEnded?.(this.id, { status: 'failed', answer: '', error: f.text });
        this.notifyParentIdleIfReady();
      }
      this.maybeOpenTerminal();
      return;
    }
    const last = end.status === 'interrupted' ? '' : answer;
    this.settleAgents(false);
    const entries = this.bg.entries();
    const awaited = this.bg.hasAwaited();
    const h = await this.hook('stop', { last_assistant_message: last, stop_hook_active: goesOn || end.status === 'interrupted', background_tasks: entries });
    if (this.closed) return;
    if (this.ask) this.askChanged();
    else if (this.isWorking()) this.markRunning();
    if (h.block && end.status === 'completed' && !goesOn && !this.isWorking()) {
      // asleep at Antigravity's limit (T-252): the going on waits for the reset, with the block's words
      if (this.wait.parkGoOn(h.block)) return;
      await this.goOn(h.block).catch((e: unknown) => this.app.log(`сессия ${this.id}: ход после блока не начат: ${(e as Error).message}`));
      return;
    }
    if (this.isWorking()) {
      this.maybeOpenTerminal();
      return;
    }
    if (end.status === 'interrupted') {
      this.pendingAnswer = '';
      this.app.onTurnEnded?.(this.id, { status: 'interrupted', answer: '' });
    } else if (/^\s*⚠\s*failed to construct executor\b/i.test(last)) {
      this.pendingAnswer = '';
      this.app.onTurnEnded?.(this.id, {
        status: 'failed',
        answer: '',
        error: 'Ошибка Antigravity: не удалось запустить модель → проверь подключение к сети и выбор модели',
      });
    } else if (end.stopReason && end.stopReason !== 'end_turn' && (end.stopReason === 'refusal' || !last.trim())) {
      this.pendingAnswer = '';
      this.app.onTurnEnded?.(this.id, { status: 'failed', answer: '', error: agyFailure({ stopReason: end.stopReason }).text });
    } else if (!awaited) {
      this.pendingAnswer = '';
      this.reportAnswer(last);
    } else {
      this.pendingAnswer = last;
    }
    this.maybeOpenTerminal();
    this.notifyParentIdleIfReady();
  }

  /** agy 1.6 also returns end_turn after a whole batch was cancelled, without a model answer. */
  private reportAnswer(answer: string): void {
    if (this.app.info(this.id)?.parent_session && !answer.trim()) {
      this.app.onTurnEnded?.(this.id, {
        status: 'failed', answer: '',
        error: 'Antigravity не вернул ответ → проверь ошибки и отменённые шаги в чате субагента.',
      });
    } else this.app.onTurnEnded?.(this.id, { status: 'completed', answer });
  }

  /** A turn that failed: the chat's note is the journal's; the StopFailure hook with its kind. */
  private async turnFailed(raw: unknown): Promise<AgyFailure> {
    const info = this.app.info(this.id);
    const isChild = !!info?.parent_session;
    const onProvider = !!info?.agy_provider;
    let f: AgyFailure;
    if (onProvider) {
      // T-303: failure came from a QED provider, not Google's Antigravity quota/country check — show its own words and never trigger Antigravity's sleep gate
      const rawObj = raw instanceof AgyRpcError ? { code: raw.code, message: raw.message, data: raw.data } : raw;
      const msg = isObj(rawObj) ? str(rawObj.message) : '';
      const words = failureWords(rawObj);
      const detail = shorten(oneLine(msg || words), 300) || 'ход оборвался';
      f = { kind: 'other', stop: 'unknown', text: `Ошибка провайдера в Antigravity: ${detail}` };
    } else {
      f = agyFailure(raw instanceof AgyRpcError ? { code: raw.code, message: raw.message, data: raw.data } : raw);
      // T-252: Google said «quota» — the numbers are read now; fresh ones that show the quota left mean a refusal by country
      if (f.kind === 'quota') {
        const hit = this.app.limitHit().catch(() => undefined);
        if (!isChild) {
          await hit;
          const told = quotaOrCountry(f, this.app.quotaOf?.(info?.agy_model) ?? null);
          if (told !== f) {
            f = told;
            // the chat's line of the failure says «quota» (the journal's words): this line after it tells what it is
            this.client?.note(f.text, 'error');
          }
        }
      }
    }
    await this.hook('stop-failure', { error: f.stop, error_details: f.text, last_assistant_message: f.text });
    // the sleep at Antigravity's limit (T-252): asleep on the numbers — the turn goes on by itself after the reset
    if (!onProvider && f.stop === 'rate_limit' && !isChild) await this.wait.limitStopped();
    return f;
  }

  private startSelfTurn(): void {
    this.selfTurnOn = true;
    this.selfTurnGen++;
    this.answerStep = undefined;
    // a turn of its own: its words, not the ones of the turn before
    this.answerText = '';
    this.lastAnswer = '';
    this.cancelSent = false;
    this.markRunning();
  }

  private stopSelfTurn(): void {
    if (this.selfTimer) clearTimeout(this.selfTimer);
    this.selfTimer = null;
    this.selfTurnOn = false;
    this.sharedSelfRunning = false;
    this.selfTurnGen++;
  }

  /** Schedules the end of a turn agy began itself: short pause once answer text arrived (legacy ACP), longer while thinking/running tools. */
  private scheduleSelfTurnEnd(): void {
    if (this.selfTimer) clearTimeout(this.selfTimer);
    const delay = !this.isShared() && this.answerText.trim() ? this.selfTurnSettleMs : this.selfTurnIdleMs;
    const gen = this.selfTurnGen;
    this.selfTimer = setTimeout(() => {
      this.selfTimer = null;
      if (this.pending.size > 0 || !this.selfTurnOn || this.sharedSelfRunning || this.selfTurnGen !== gen) return;
      this.selfTurnOn = false;
      this.lifecycle(() => this.finishSelfTurn(gen));
    }, delay);
    this.selfTimer.unref?.();
  }

  private async finishSelfTurn(expectedGen?: number): Promise<void> {
    if (this.closed) return;
    if ((expectedGen !== undefined && expectedGen !== this.selfTurnGen) || this.isWorking()) {
      if (this.isWorking() && !this.ask) this.markRunning();
      return;
    }
    this.settleAgents(false);
    const own = this.answerText.trim() ? this.answerText : this.lastAnswer;
    const answer = own || this.pendingAnswer;
    const awaited = this.bg.hasAwaited();
    await this.hook('stop', { last_assistant_message: answer, stop_hook_active: true, background_tasks: this.bg.entries() });
    if (this.closed) return;
    if (this.ask) this.askChanged();
    else if (this.isWorking()) this.markRunning();
    if (!awaited && !this.isWorking()) {
      this.pendingAnswer = '';
      this.reportAnswer(answer);
    }
    this.maybeOpenTerminal();
    this.notifyParentIdleIfReady();
  }

  /** Subagents work past their spawn: agy's files of them are looked at every `agentPollMs` while there are some. */
  private followAgents(): void {
    if (!this.subs || this.closed || this.agentTimer || !this.bg.spawned().length) return;
    this.agentTimer = setInterval(() => {
      if (this.closed || !this.bg.spawned().length) {
        this.stopAgentTimer();
        return;
      }
      this.settleAgents(true);
    }, this.agentPollMs);
    this.agentTimer.unref?.();
  }

  private stopAgentTimer(): void {
    if (this.agentTimer) clearInterval(this.agentTimer);
    this.agentTimer = null;
  }

  /**
   * The spawned subagents agy's files tell ended (subagents.ts) are not awaited any more: each by the spawn's call its
   * child names, else in the order they started; a spawn with no child in `CHILD_LINK_MS` — ended (agy keeps its files
   * elsewhere). `wake` (live): the last awaited one ended while the session waits for it — Antigravity goes on with
   * their answers (it starts a turn of its own on a report, live 23.11), so the session is «работает» until that turn
   * ends, or a quiet `selfTurnIdleMs` gives its Stop.
   */
  private settleAgents(wake: boolean): void {
    // While ACP replays, an old agent report may precede work the session is still waiting for.
    if (this.historyLoad) return;
    const spawned = this.bg.spawned();
    if (!this.subs || !this.sessionId || !spawned.length) return;
    let kids: ReturnType<AgySubagentReader['read']>;
    try {
      kids = this.subs.read(this.sessionId);
    } catch (e) {
      this.app.log(`сессия ${this.id}: файлы субагентов Antigravity не прочитаны: ${(e as Error).message}`);
      return;
    }
    const now = Date.now();
    // only children whose inbox did not name a spawn call may fall back to an unlinked spawn
    const free = kids.filter((k) => !k.call);
    const ended: string[] = [];
    for (const sp of spawned) {
      const kid = kids.find((k) => k.call === sp.id) ?? free.shift();
      if (kid ? kid.state !== 'running' : now - sp.atMs >= CHILD_LINK_MS) ended.push(sp.id);
    }
    if (!ended.length) return;
    const change = this.bg.agentsEnded(ended);
    if (!wake || !change.wasAwaited || this.bg.hasAwaited() || this.pending.size > 0 || this.closed) return;
    const info = this.app.info(this.id);
    if (info?.state !== 'background') return;
    this.lastBgUpdateMs = now;
    if (!this.selfTurnOn) this.startSelfTurn();
    if (!this.sharedSelfRunning) this.scheduleSelfTurnEnd();
  }

  /** After a restart or reconnect while in `background`, no awaited task remains: settle now or wait for a fresh wake-up. */
  private reconcileBackground(): void {
    const fresh = !this.answerText.trim() && this.lastBgUpdateMs > 0 && Date.now() - this.lastBgUpdateMs < this.selfTurnIdleMs;
    if (fresh) {
      this.selfTurnOn = true;
      this.selfTurnGen++;
      this.markRunning();
      this.scheduleSelfTurnEnd();
      return;
    }
    this.lifecycle(() => this.finishSelfTurn());
  }

  // ---------- QED's hooks ------------------------------------------------------------------------------------

  /** Runs `qed hook <event>` for the session; child subagents update state directly without task hooks (T-275). */
  async hook(event: HookEvent, extra: Record<string, unknown>): Promise<HookOutput> {
    const info = this.app.info(this.id);
    if (!info) return { context: '', block: null };
    if (info.parent_session) {
      const now = nowIso();
      switch (event) {
        case 'session-start':
          info.state = extra.idle === true ? 'waiting' : 'running';
          break;
        case 'user-prompt-submit':
          info.state = 'running';
          delete info.background_kinds;
          delete info.last_ask;
          break;
        case 'stop': {
          const kinds = awaitedWork({ background_tasks: extra.background_tasks });
          const bg = kinds.length > 0;
          info.state = this.isWorking() ? 'running' : bg ? 'background' : 'waiting';
          if (bg && info.state === 'background') info.background_kinds = kinds;
          else delete info.background_kinds;
          if (typeof extra.last_assistant_message === 'string' && extra.last_assistant_message) {
            info.last_message = extra.last_assistant_message.slice(0, LIMITS.lastMessageChars);
          }
          break;
        }
        case 'stop-failure':
          info.state = extra.error === 'rate_limit' ? 'limit' : 'waiting';
          delete info.background_kinds;
          if (typeof extra.last_assistant_message === 'string' && extra.last_assistant_message) {
            info.last_message = extra.last_assistant_message.slice(0, LIMITS.lastMessageChars);
          }
          break;
        case 'session-end':
          info.state = 'ended';
          info.ended = now;
          if (typeof extra.reason === 'string' && extra.reason) info.end_reason = extra.reason;
          delete info.background_kinds;
          break;
        default:
          break;
      }
      info.updated = now;
      this.app.changed(info);
      return { context: '', block: null };
    }
    return this.app.runHook(event, hookPayload(event, this.id, info.cwd, extra), this.app.hookEnv(info), info.cwd);
  }

  /** agy's commands and skills for the chat's «/» (its `available_commands_update`). */
  slashCommands(): ReadonlyArray<{ name: string; description: string; hint: string }> {
    return this.chatRef?.conversation().slashCommands() ?? [];
  }

  /** A fresh id for tests and marks. */
  static rowId(): string {
    return randomUUID();
  }
}

type Obj = Record<string, unknown>;
