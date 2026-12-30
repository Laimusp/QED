/**
 * The seam between the App and an agent the server drives itself (T-249; `DrivenAgent` — Codex since T-229, Antigravity):
 * everything app.ts and sessions.ts ask of such a session goes through `AgentDriver`, found by the session's agent in
 * the `AgentRegistry` — no `=== 'codex'` there. A driver owns its sessions' connections (Codex's app-server, agy's ACP)
 * and their chat; the App keeps the board's side: the session registry, the pty, the hub, the HTTP refusals.
 *
 * A new agent is a driver registered in the App's constructor (`agents.register(…)`) and a row of `AGENT_CAPS`.
 * Methods take the session's id: the driver finds its live session itself; a session it does not know (ended, not
 * connected yet) — `ready` false, a call refuses with `ChatRefusal` or answers nothing, as Codex did.
 */
import type { AgentKind, AgyEffort, AnswerStyle, CodexEffort, CommandsResponse, DrivenAgent, HookEvent, SessionInfo, SubagentAccessLevel } from '../../shared/api.js';
import { sessionProgramInstalled } from './programs.js';
import type { SessionFile } from '../../shared/schema.js';
import type { App } from '../app.js';
import type { JournalChat, JournalChatOptions } from '../chat/types.js';
import type { CodexSandbox } from '../codex/policy.js';
import type { HookRun } from './hooks.js';

/**
 * What every driven agent's session needs of the App (`App.agentHost(agent)`): a driver takes it at its construction and
 * adds what is its own (Codex: `threadParams`, `hookEnv`, `limitsUpdated` — codex/session.ts `CodexApp`).
 */
export interface AgentHost {
  log(line: string): void;
  /** QED's version (the client name of the agent's protocol) */
  readonly version: string;
  info(id: string): SessionInfo | undefined;
  /** the session changed: its file and the boards */
  changed(info: SessionInfo): void;
  /** the pty of the session still runs */
  live(id: string): boolean;
  /** a chat opened with no message: its first SessionStart leaves it waiting (App.markIdleChat) */
  markIdle(id: string): void;
  /** runs `qed hook <event>` (agent/hooks.ts), its journal lines named by the agent */
  runHook: HookRun;
  /** the port of this server (QED_PORT of the hooks and the agent's session) */
  port(): number;
  /**
   * The sleep at the agent's own limit (`App.registerSleep`): asleep — the session's turn waits, `respond` is called once
   * they wake; awake, or no sleep registered for the agent — null, `respond` is never called.
   */
  sleepHold(id: string, respond: () => void): { drop(): void } | null;
  /** a turn failed on the agent's limit: its numbers are read past the cache (the registered limits' `hit`); resolves once they are */
  limitHit(): Promise<void>;
  /**
   * Whether the quota `model` spends is used up by fresh numbers of the agent's registered limits (T-252, `quotaOf`):
   * `spent`, `left`, null — not known. A refusal read as the quota while it is left is told otherwise (agy/limits.ts).
   */
  quotaOf?(model?: string): 'spent' | 'left' | null;
  /** True when the session currently has actively running QED child subagents (`SubagentManager.runningCount`, T-337). */
  hasRunningSubagents?(id: string): boolean;
  /** User submitted a message directly in the native terminal (outside board `sendChat`), T-390. */
  onTerminalUserInput?(id: string): void;
  /** Parent session became idle and eligible to receive queued subagent mailbox wake events (T-391). */
  onParentIdleForWake?(id: string): void;
  /** Hidden system wake turn started on this session (T-391: never treat as human action). */
  onSystemWakeStarted?(id: string): void;
}

/** Result of attempting to deliver a hidden system wake into an idle driven session (T-391). */
export type SystemWakeResult =
  | { status: 'delivered'; turnId?: string; threadId?: string }
  | { status: 'deferred'; reason: 'busy' | 'open_ask' | 'limit_sleep' | 'tui_open' | 'not_ready' | 'rewinding' }
  | { status: 'failed'; error: string };

/** Optional delivery callbacks for `AgentDriver.send` (T-390, T-391). */
export interface DriverSendOptions {
  /** Called once the harness explicitly confirmed accepting the message (without waiting for turn end). */
  onAccepted?: () => void;
  /** Reject the promise if delivery was explicitly refused or failed instead of resolving silently. */
  strictDelivery?: boolean;
  /** Hidden QED system wake payload piggybacked onto this human turn (bypasses prepareOutgoing and chat UI, T-391). */
  systemWakeContext?: string;
  /** Called if `systemWakeContext` could not be piggybacked (e.g. `turn/steer` or transient inject error) so the mailbox rolls it back without blocking human input. */
  onWakeSkipped?: () => void;
}

/**
 * One-shot launch override for a driven agent session (`POST /api/sessions` with `model` / `provider` / `effort`, T-419):
 * explicit fields replace board defaults and resumed metadata without silent fallback (`null` explicitly clears a field).
 */
export interface DrivenLaunchOverride {
  profileId?: string | null;
  model?: string;
  provider?: string | null;
  effort?: CodexEffort | AgyEffort | null;
}

/** What a conversation of a driven agent is started or gone on with (`AgentDriver.spawn`). */
export interface DrivenLaunch {
  /** the agent's conversation to go on with (Codex's thread, agy's conversation); absent — a new one */
  conversation?: string;
  /** the first message (a task's `/qed-task T-NNN`, the prompt of a request) */
  prompt?: string;
  /** what the conversation was going on with (its session, its file): its model and level are kept */
  was?: Partial<SessionInfo> | SessionFile | null;
  /** one-shot model/profile/provider/effort override validated before spawn (T-419) */
  override?: DrivenLaunchOverride;
  /** a session made in the background (T-213) closed by the person meanwhile: nothing is started */
  gone?: () => boolean;
  /** live child subagent (T-274): run headless without spawning a TUI */
  headless?: boolean;
  /** sandbox override for subagents (e.g. `read-only` for Level 2 `read-only` and Level 3 `sandbox` / legacy `plan`) */
  sandbox?: 'danger-full-access' | 'read-only';
  /** T-393: three-level subagent access level (`full`, `read-only`, `sandbox`) */
  accessLevel?: SubagentAccessLevel;
  /** skip profile custom instructions when launching a subagent with `--no-prompt` (T-283) */
  noPrompt?: boolean;
}

/** The rewind of a conversation of a driven agent (`AgentDriver.rewind`): its files went back; the ones changed since stay. */
export interface DrivenRewind {
  files: boolean;
  kept: string[];
  /** non-fatal warning when the conversation was cut, e.g. the chat feed failed to refresh (ВР1) */
  warning?: string;
}

export interface AgentDriver {
  readonly agent: DrivenAgent;

  // ---- launch (sessions.ts) ----
  /**
   * Starts the pty of `info` in `root`: the agent's host and its terminal, then the conversation (new or `conversation`)
   * once the host answers. Registers the session (`app.sessions.register`), opens its chat, writes its file; a failed
   * spawn makes it crashed, says so and throws `HttpError` 500. false — `gone` said no; nothing started.
   */
  spawn(app: App, root: string, info: SessionInfo, opts: DrivenLaunch, who: string): Promise<boolean>;
  /** The agent's conversation a session goes on with (its info or file): Codex's thread, agy's conversation; absent — none yet. */
  conversation(s: Partial<SessionInfo> | SessionFile | null | undefined): string | undefined;

  // ---- the chat (the hub) ----
  /** The «file» the hub opens the chat of `id` with: `<agent>:<id>` — no journal of Claude Code, the driver tells it. */
  chatFile(id: string): string;
  /** The hub opens a channel (`createJournal`): this driver's chat for its own file; null — not its file. */
  chatFor(o: JournalChatOptions, info: (id: string) => SessionInfo | undefined): JournalChat | null;

  // ---- the live session ----
  /** The driver has a live session `id` (its pty runs or is being started). */
  has(id: string): boolean;
  /** Connected to its agent now: takes messages, answers, rewinds. */
  ready(id: string): boolean;
  /** Accepts `send` while starting or handing off and queues it until ready (no immediate 409). */
  queuesInput?(id: string): boolean;
  /** A board opened the terminal tab for `id`. */
  terminalAttached?(id: string): void;
  /** No board shows the terminal tab for `id` any more. */
  terminalDetached?(id: string): void;
  /** The port of its host (the next server connects there after a restart: `PtyMeta.agent_port`); null — none. */
  port(id: string): number | null;
  /** Port published on disk by a dynamically bound host when `PtyMeta.agent_port` was not written yet (0 = still starting); null — no spec. */
  savedPort?(id: string): number | null;
  /** The trusted sandbox policy of a live Codex session (kept in `PtyMeta.agent_sandbox` across restarts, T-348). */
  sandbox?(id: string): CodexSandbox | null;
  /** A turn runs, or a message waits to go (the restart of the server waits for it: `restartBusy`). */
  busy(id: string): boolean;
  /** True while the session holds active work, subagents, schedules/crons or open TUI and must not idle-sleep (T-312). */
  holdsIdle?(id: string): boolean;
  /** True when the session currently holds an open interactive question waiting for the person's answer (T-337). */
  hasOpenAsk?(id: string): boolean;
  /** Waits until a newly started/resumed session is ready to accept `send` (for wake-on-message on non-queuing drivers, T-312). */
  waitReady?(id: string, timeoutMs?: number): Promise<void>;
  /** A message of the person (`images` — paths of saved pictures): a turn, or into the turn running. */
  send(id: string, text: string, images: readonly string[], opts?: DriverSendOptions): Promise<void>;
  /** Delivers a hidden system wake payload (subagent mailbox events) without creating a fake user message or triggering `stop_hook_active` (T-391). */
  deliverSystemWake?(id: string, payload: string): Promise<SystemWakeResult>;
  /** Esc: the turn running stops. */
  interrupt(id: string): Promise<void>;
  /** The answer to its question `ask` from the chat; false — it waits for it no more. */
  answer(id: string, ask: string, answers: Record<string, unknown> | undefined): boolean | Promise<boolean>;
  /** The board's decision on a held permission request `ask` (`approve: true | false`, T-348); false — not held. */
  permit?(id: string, ask: string, approve: boolean, feedback?: string): boolean | Promise<boolean>;
  /** The chat lets question or permission `ask` go to the terminal; false — it waits for it no more. */
  toTerminal(id: string, ask: string): boolean;
  /** Immediately enforces live owner permission tightening across active sessions of this driver (T-348). */
  tightenPolicies?(): void;
  /** The rewind group of chat item `itemId` (for user messages merged when whole turns go together); null — not known. */
  turnOf(id: string, itemId: string): string | null;
  /** Rewinds the conversation to `itemId` (before a person's message, or keeping an agent item and dropping all after it, T-326); `files` — reverts agent edits strictly after `itemId`. */
  rewind(id: string, itemId: string, files: boolean): Promise<DrivenRewind>;
  /** The conversation goes on in another style of answers (T-223). */
  restyle(id: string, style: AnswerStyle): Promise<void>;
  /** What its chat takes after «/» (T-078). */
  commands(id: string): Promise<CommandsResponse>;
  /** Runs QED's hook `event` for the session (`AGENT_CAPS.server_hooks`); nothing when the driver does not know it. */
  hook(id: string, event: HookEvent, extra: Record<string, unknown>): Promise<void>;

  // ---- the server's life ----
  /**
   * A pty the terminal holder kept over a restart of the server (T-173): the session again, `openChat` (the App opens
   * its chat, which binds to it), then connect to its host on `port` and follow its conversation; a failure — a line of
   * `log` (the App puts who in front).
   */
  adopt(id: string, port: number, info: SessionInfo, o: { log: (line: string) => void; openChat: () => void; sandbox?: CodexSandbox; accessLevel?: SubagentAccessLevel; onPort?: () => void }): void;
  /** Its pty exited: close the driver session and drop host files (`App.onPtyExit` records the exit state and writes the session file). */
  ended(id: string): void;
  /** Disconnect intentionally before stopping the host; `App.onPtyExit` still records the exit state and reason. */
  prepareClose?(id: string): void;
  /** The sleep at the agent's limit began (`App.registerSleep`): a session whose turn failed on the limit waits for the reset. */
  sleepBegan(): void;
  /** The server stops: the connections close (the hosts run on in the kept ptys, or go with them). */
  dispose(): void;
}

/** The drivers of the server, by agent (T-249). */
export class AgentRegistry {
  private readonly map = new Map<DrivenAgent, AgentDriver>();

  register(driver: AgentDriver): void {
    this.map.set(driver.agent, driver);
  }

  /** The driver of `agent`; undefined — Claude Code (none), or an agent this server has no driver of. */
  get(agent: unknown): AgentDriver | undefined {
    return typeof agent === 'string' ? this.map.get(agent as DrivenAgent) : undefined;
  }

  /** The driver of a session's agent (`SessionInfo.agent`); undefined — Claude Code or no driver. */
  of(s: { agent?: unknown } | null | undefined): AgentDriver | undefined {
    return this.get(s?.agent);
  }

  /** The agent has a driver here (Claude Code always: it needs none). */
  ready(agent: unknown): boolean {
    return agent === 'claude' || this.map.has(agent as DrivenAgent);
  }

  available(agent: AgentKind): boolean {
    return this.ready(agent) && sessionProgramInstalled(agent);
  }

  all(): AgentDriver[] {
    return [...this.map.values()];
  }

  /** The hub opens a channel: the chat of the driver whose file it is; null — Claude Code's journal. */
  chatFor(o: JournalChatOptions, info: (id: string) => SessionInfo | undefined): JournalChat | null {
    for (const d of this.map.values()) {
      const chat = d.chatFor(o, info);
      if (chat) return chat;
    }
    return null;
  }
}
