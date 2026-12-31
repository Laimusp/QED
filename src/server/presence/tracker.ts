/**
 * Smart real-work activity tracker (T-316) — unified source of truth for Discord Rich Presence, Settings UI, and
 * future external status outputs (e.g. Telegram).
 *
 * Core invariants:
 * 1. Human-only activation: ONLY live human actions (chat send, terminal input, voice, answer, trusted UI actions)
 *    can start or extend active status. Agents, hooks, subagents, crons, deferred tasks, ReviewService/MergeQueue
 *    injections, `<task-notification>` / `<SYSTEM_MESSAGE>`, and limit-sleep auto-wakes NEVER activate or extend it.
 * 2. Human-anchored agent turns: a turn anchored by a live human action holds status up to 12 min without screen
 *    confirmation and up to 30 min with confirmed screen presence; after the agent finishes, holds a 6–10 min
 *    reading tail (8 min confirmed / 6 min unconfirmed).
 * 3. Session continuity & clean daily time: gaps < 15 min preserve `session_started_at` (`startTimestamp`). Clean
 *    daily time commits confirmed intervals immediately and holds passive tails in `unconfirmedTailMs` — committed
 *    only if the human confirms before going idle, otherwise trimmed! Persists atomically across restarts.
 * 4. Multi-device presence: PC `GetLastInputInfo` idle time affects ONLY PC confirmation and NEVER dampens work
 *    from paired Android/Mac devices.
 * 5. Foreground game priority: hysteresis enter ~20 s / exit ~40 s. During a game, status clears (`mode: 'game'`),
 *    work time pauses, and a single phone/remote message does NOT override the game status.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { DiscordIconStatus, DiscordRpcStatus, HookEvent, PresenceClientKind, SessionState, WorkPresenceMode, WorkPresenceSnapshot } from '../../shared/api.js';
import { BACKGROUND_SERVER, BACKGROUND_WAKEUP, BACKGROUND_WATCH } from '../../shared/labels.js';
import { isPeerMessagePayload, isSystemWakePayload } from '../../shared/schema.js';
import { writeFileAtomic } from '../../shared/store.js';
import type { GameDetectionResult, OsSample } from './win32.js';

/** Direct active input keeps «Пишет в QED» for this long before transitioning to reading/idle. */
export const WRITING_WINDOW_MS = 45_000;
/** Standalone board interaction (no running session turn) stays active this long. */
export const BOARD_ACTIVE_TAIL_MS = 5 * 60_000;
/** Max wait for a human-anchored agent turn WITHOUT confirmed screen presence (12 min). */
export const AGENT_WAIT_UNCONFIRMED_MS = 12 * 60_000;
/** Max wait for a human-anchored agent turn WITH confirmed screen presence (30 min). */
export const AGENT_WAIT_CONFIRMED_MS = 30 * 60_000;
/** Reading tail after an agent finishes with confirmed presence (8 min, within 6–10 min). */
export const READING_TAIL_CONFIRMED_MS = 8 * 60_000;
/** Reading tail after an agent finishes without confirmed presence (6 min; trimmed if never confirmed). */
export const READING_TAIL_UNCONFIRMED_MS = 6 * 60_000;
/** Break shorter than 15 min preserves `session_started_at` (Discord `startTimestamp`). */
export const SESSION_GAP_MAX_MS = 15 * 60_000;
/** Direct human actions immediately credit up to 2 min as confirmed; passive intervals accumulate as unconfirmed tail. */
export const CONFIRMED_CREDIT_WINDOW_MS = 2 * 60_000;
/** PC `GetLastInputInfo` idle below this counts as user actively at PC. */
export const PC_INPUT_FRESH_MS = 2 * 60_000;
/** Trusted UI interaction pulse stays fresh for this long. */
export const UI_PULSE_FRESH_MS = 2 * 60_000;
/** Game foreground enter hysteresis (20 s, within 15–30 s). */
export const GAME_ENTER_HYSTERESIS_MS = 20_000;
/** Game foreground exit hysteresis (40 s, within 30–60 s). */
export const GAME_EXIT_HYSTERESIS_MS = 40_000;
/** Single tick clamp so PC sleep/hibernation never inflates daily active time. */
export const MAX_TICK_STEP_MS = 2 * 60_000;
/** Suppression window after server-injected system input (`ReviewService`, `MergeQueue`, `timer: true`). */
export const SYSTEM_SUPPRESS_MS = 15_000;
/** Minimum interval between periodic disk flushes of persisted daily state. */
const PERSIST_THROTTLE_MS = 30_000;

/** Non-awaited or cron background kinds that must NOT hold active agent-waiting status. */
const NON_WORK_BACKGROUND_KINDS: ReadonlySet<string> = new Set([BACKGROUND_SERVER, BACKGROUND_WATCH, BACKGROUND_WAKEUP]);

export type HumanActionKind = 'chat' | 'terminal' | 'voice' | 'answer' | 'board' | 'draft';

export interface HumanActionInput {
  kind: HumanActionKind;
  device: PresenceClientKind;
  sessionId?: string | null;
  repoRoot?: string | null;
  /** True when this action starts/resumes an agent turn (chat send, terminal Enter, question answer, human session open with prompt). */
  anchorSession?: boolean;
  now?: number;
}

export interface BoardPresenceInput {
  connId: string;
  device: PresenceClientKind;
  visible: boolean;
  focused?: boolean;
  /** True ONLY on trusted DOM input events (click/pointer/keydown/wheel/scroll/input) while visible. */
  active?: boolean;
  repoRoot?: string | null;
  now?: number;
}

export interface SessionHookInput {
  sessionId: string;
  event: HookEvent;
  state: SessionState;
  isSubagent?: boolean;
  isTaskNotification?: boolean;
  isSystemMessage?: boolean;
  hasSessionCrons?: boolean;
  backgroundKinds?: readonly string[];
  repoRoot?: string | null;
  now?: number;
}

export interface SessionStateInput {
  sessionId: string;
  state: SessionState;
  isSubagent?: boolean;
  isAsleep?: boolean;
  hasSchedule?: boolean;
  backgroundKinds?: readonly string[];
  repoRoot?: string | null;
  now?: number;
}

export interface ActiveCounts {
  chats: number;
  agents: number;
}

interface AnchoredTurn {
  sessionId: string;
  anchoredAt: number;
  lastConfirmedAt: number;
  working: boolean;
  finishedAt: number | null;
  repoRoot: string | null;
  device: PresenceClientKind;
}

interface BoardConn {
  device: PresenceClientKind;
  visible: boolean;
  focused: boolean;
  lastActiveAt: number | null;
  repoRoot: string | null;
}

interface PersistedPresenceState {
  version: 1;
  day: string;
  committed_ms: number;
  session_started_at: number | null;
  last_active_at: number | null;
}

export interface WorkTrackerOptions {
  /** Path to `~/.qed/presence-state.json` (null disables persistence in pure unit tests). */
  stateFile?: string | null;
  now?: () => number;
  log?: (line: string) => void;
  /** Resolves whitelisted project display name for a repoRoot; null hides project name (privacy by default). */
  resolveWhitelistedProject?: (repoRoot: string | null) => string | null;
  /** Computes active chat/agent counts from server's live sessions. */
  counts?: (anchoredSessionIds: ReadonlySet<string>) => ActiveCounts;
  /** Timing overrides for deterministic tests. */
  gameEnterMs?: number;
  gameExitMs?: number;
}

/** Local calendar day key (`YYYY-MM-DD`). */
export function localDayKey(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** Epoch ms of local midnight (00:00:00.000) of the day containing `ms`. */
function localMidnightMs(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

export function presenceStatePath(settingsFile: string): string {
  return path.join(path.dirname(settingsFile), 'presence-state.json');
}

/** True when `kinds` includes non-cron, non-daemon awaited work (subagent, shell, monitor, workflow, etc.). */
export function hasNonCronAwaitedWork(kinds?: readonly string[] | null): boolean {
  if (!Array.isArray(kinds) || !kinds.length) return false;
  return kinds.some((k) => typeof k === 'string' && k !== '' && !NON_WORK_BACKGROUND_KINDS.has(k));
}

/** Detects autonomous/system prompt envelopes (`<task-notification>`, `<SYSTEM_MESSAGE>`, `scheduled_task_fire`, etc.). */
export function isSystemPromptPayload(payload: Record<string, unknown>): boolean {
  if (isSystemWakePayload(payload) || isPeerMessagePayload(payload)) return true;
  const source = typeof payload.source === 'string' ? payload.source.toLowerCase() : '';
  const trigger = typeof payload.trigger === 'string' ? payload.trigger.toLowerCase() : '';
  if (source === 'scheduled_task_fire' || trigger === 'scheduled_task_fire' || source === 'cron' || trigger === 'cron') return true;
  if (payload.scheduled_task_fire === true || payload.system === true) return true;
  const prompt = typeof payload.prompt === 'string' ? payload.prompt.trimStart() : '';
  if (!prompt) return false;
  return (
    prompt.startsWith('<task-notification>') ||
    prompt.startsWith('<SYSTEM_MESSAGE>') ||
    prompt.startsWith('<scheduled-task') ||
    prompt.startsWith('[Scheduled Task]') ||
    prompt.includes('<SYSTEM_MESSAGE>')
  );
}

/** True when raw terminal bytes are live human input (filters focus reports and terminal query auto-responses). */
export function isHumanTerminalInput(data: string): boolean {
  if (!data) return false;
  // xterm focus reports
  if (data === '\x1b[I' || data === '\x1b[O') return false;
  // Bracketed paste IS human input
  if (data.startsWith('\x1b[200~')) return true;
  // Terminal auto-responses: DA1/DA2 (`\x1b[?...c`, `\x1b[>...c`), CPR (`\x1b[12;34R`), DECRPM (`\x1b[?...$y`), OSC color reports (`\x1b]10;...`)
  if (/^\x1b\[[?>=][\d;]*c$/.test(data)) return false;
  if (/^\x1b\[\d+;\d+R$/.test(data)) return false;
  if (/^\x1b\[\??[\d;]*\$y$/.test(data)) return false;
  if (/^\x1b\]\d+;/.test(data)) return false;
  return true;
}

export class WorkTracker {
  private readonly stateFile: string | null;
  private readonly nowFn: () => number;
  private readonly log: (line: string) => void;
  private readonly resolveProject: (repoRoot: string | null) => string | null;
  private readonly countsFn: (anchoredIds: ReadonlySet<string>) => ActiveCounts;
  private readonly gameEnterMs: number;
  private readonly gameExitMs: number;

  private enabled = false;
  private discordStatus: DiscordRpcStatus = 'off';
  private discordError: string | null = null;
  private discordIcon: DiscordIconStatus = 'unknown';

  private todayDay: string;
  private committedTodayMs = 0;
  private unconfirmedTailMs = 0;
  private sessionStartedAt: number | null = null;
  private lastActiveEndedAt: number | null = null;
  private lastTickAt: number | null = null;
  private currentMode: WorkPresenceMode = 'idle';

  private lastHumanActionAt: number | null = null;
  private lastConfirmedActionAt: number | null = null;
  private lastWritingActionAt: number | null = null;
  private lastPcUiActiveAt: number | null = null;
  private lastRemoteActionAt: number | null = null;
  private activeDevice: PresenceClientKind | null = null;
  private activeRepoRoot: string | null = null;

  private readonly anchored = new Map<string, AnchoredTurn>();
  private readonly boards = new Map<string, BoardConn>();
  /** sessionId → expiry epoch ms for server-injected system inputs (`ReviewService`, `MergeQueue`, `timer: true`). */
  private readonly systemSuppress = new Map<string, number>();

  // Windows OS sample & game hysteresis
  private lastPcIdleMs: number | null = null;
  private lastOsSampleAt: number | null = null;
  private inGame = false;
  private gameName: string | null = null;
  private gameCandidateSince: number | null = null;
  private gameCandidateName: string | null = null;
  private gameAbsentSince: number | null = null;

  private dirtyPersist = false;
  private lastPersistedAt = 0;

  constructor(opts: WorkTrackerOptions = {}) {
    this.stateFile = opts.stateFile ?? null;
    this.nowFn = opts.now ?? Date.now;
    this.log = opts.log ?? (() => {});
    this.resolveProject = opts.resolveWhitelistedProject ?? (() => null);
    this.countsFn =
      opts.counts ??
      ((ids) => {
        let working = 0;
        for (const id of ids) if (this.anchored.get(id)?.working) working++;
        return { chats: ids.size, agents: working };
      });
    this.gameEnterMs = opts.gameEnterMs ?? GAME_ENTER_HYSTERESIS_MS;
    this.gameExitMs = opts.gameExitMs ?? GAME_EXIT_HYSTERESIS_MS;
    this.todayDay = localDayKey(this.nowFn());
    this.loadPersisted();
  }

  /** Switches tracking on or off; disabling resets volatile game/active state and flushes clean daily totals. */
  setEnabled(on: boolean, now = this.nowFn()): void {
    this.advanceTime(now);
    if (this.enabled === on) return;
    this.enabled = on;
    if (!on) {
      this.unconfirmedTailMs = 0;
      this.inGame = false;
      this.gameName = null;
      this.gameCandidateSince = null;
      this.gameCandidateName = null;
      this.gameAbsentSince = null;
      this.lastPcIdleMs = null;
      this.lastOsSampleAt = null;
      this.currentMode = 'idle';
      this.discordStatus = 'off';
      this.discordError = null;
      this.discordIcon = 'unknown';
      this.persist(now, true);
    } else {
      this.lastTickAt = now;
      this.recompute(now);
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setDiscordStatus(status: DiscordRpcStatus, error: string | null = null): void {
    this.discordStatus = status;
    this.discordError = error;
  }

  setDiscordIcon(status: DiscordIconStatus): void {
    this.discordIcon = status;
  }

  /** Records explicit server-injected system input (`ReviewService`, `MergeQueue`, `timer: true`). Never activates status. */
  markSystemInput(sessionId: string, now = this.nowFn()): void {
    this.systemSuppress.set(sessionId, now + SYSTEM_SUPPRESS_MS);
    const turn = this.anchored.get(sessionId);
    if (turn && !turn.working) {
      // A finished human turn receiving automated review/merge input must not reopen as waiting_agents
      this.anchored.delete(sessionId);
    }
  }

  private isSystemSuppressed(sessionId: string, now: number): boolean {
    const until = this.systemSuppress.get(sessionId);
    if (until === undefined) return false;
    if (now > until) {
      this.systemSuppress.delete(sessionId);
      return false;
    }
    return true;
  }

  /** Records a live human action (chat send, terminal typing, voice, answer, board action, draft). */
  recordHumanAction(input: HumanActionInput): WorkPresenceSnapshot {
    const now = input.now ?? this.nowFn();
    this.advanceTime(now);

    if (input.device !== 'pc') this.lastRemoteActionAt = now;
    else this.lastPcUiActiveAt = now;

    // A single remote message while actively playing a game on PC must NOT override game status (T-316).
    if (this.inGame) {
      if (input.anchorSession && input.sessionId) {
        this.anchored.set(input.sessionId, {
          sessionId: input.sessionId,
          anchoredAt: now,
          lastConfirmedAt: now,
          working: true,
          finishedAt: null,
          repoRoot: input.repoRoot ?? null,
          device: input.device,
        });
      }
      // Keep track of PC action so once exit hysteresis completes, status returns cleanly; do NOT break inGame now.
      if (input.device === 'pc') {
        this.lastHumanActionAt = now;
        this.lastConfirmedActionAt = now;
        this.activeDevice = input.device;
        if (input.repoRoot !== undefined) this.activeRepoRoot = input.repoRoot;
        if (!input.anchorSession || input.kind === 'draft' || input.kind === 'terminal' || input.kind === 'voice') {
          this.lastWritingActionAt = now;
        }
      }
      return this.snapshot(now);
    }

    // Human confirmed → commit any pending passive tail into clean daily time
    this.commitTail(now);
    this.lastHumanActionAt = now;
    this.lastConfirmedActionAt = now;
    this.activeDevice = input.device;
    if (input.repoRoot !== undefined && input.repoRoot !== null) this.activeRepoRoot = input.repoRoot;

    // Refresh confirmation clock on currently running human-anchored turns
    for (const turn of this.anchored.values()) {
      if (turn.working) turn.lastConfirmedAt = now;
    }

    if (input.anchorSession && input.sessionId) {
      this.systemSuppress.delete(input.sessionId);
      this.anchored.set(input.sessionId, {
        sessionId: input.sessionId,
        anchoredAt: now,
        lastConfirmedAt: now,
        working: true,
        finishedAt: null,
        repoRoot: input.repoRoot ?? this.activeRepoRoot,
        device: input.device,
      });
    }

    // Direct writing/typing/voice/draft/board actions show «Пишет в QED» unless anchoring a chat/answer turn directly
    if (!input.anchorSession || input.kind === 'terminal' || input.kind === 'voice' || input.kind === 'draft') {
      this.lastWritingActionAt = now;
    }

    this.recompute(now);
    return this.snapshot(now);
  }

  /** Records UI board visibility/focus/trusted-activity pulse from PC or paired device WebSocket. */
  recordBoardPresence(input: BoardPresenceInput): WorkPresenceSnapshot {
    const now = input.now ?? this.nowFn();
    this.advanceTime(now);

    const prev = this.boards.get(input.connId);
    const conn: BoardConn = {
      device: input.device,
      visible: input.visible,
      focused: input.focused ?? (input.visible ? (prev?.focused ?? true) : false),
      lastActiveAt: input.visible && input.active ? now : (prev?.lastActiveAt ?? null),
      repoRoot: input.repoRoot !== undefined ? input.repoRoot : (prev?.repoRoot ?? null),
    };
    this.boards.set(input.connId, conn);

    if (input.visible && input.active) {
      if (input.device === 'pc') this.lastPcUiActiveAt = now;
      else this.lastRemoteActionAt = now;

      if (!this.inGame) {
        this.commitTail(now);
        this.lastHumanActionAt = now;
        this.lastConfirmedActionAt = now;
        this.activeDevice = input.device;
        if (conn.repoRoot) this.activeRepoRoot = conn.repoRoot;
        for (const turn of this.anchored.values()) {
          if (turn.working) turn.lastConfirmedAt = now;
          else if (turn.finishedAt !== null) turn.finishedAt = now;
        }
      } else if (input.device === 'pc') {
        // User already minimized the game and interacts with QED on PC; keep inGame until exit hysteresis finishes,
        // then smoothly restore work status.
        this.lastHumanActionAt = now;
        this.lastConfirmedActionAt = now;
        this.activeDevice = 'pc';
        if (conn.repoRoot) this.activeRepoRoot = conn.repoRoot;
      }
    }

    this.recompute(now);
    return this.snapshot(now);
  }

  /** Removes a closed WebSocket board connection. */
  removeBoardConnection(connId: string, now = this.nowFn()): void {
    if (!this.boards.delete(connId)) return;
    this.advanceTime(now);
    this.recompute(now);
  }

  /**
   * Processes a Claude Code hook event.
   * NEVER activates status or anchors a new turn — strictly updates already human-anchored turns.
   */
  onSessionHook(input: SessionHookInput): void {
    const now = input.now ?? this.nowFn();
    this.advanceTime(now);

    if (input.isSubagent) return;
    const turn = this.anchored.get(input.sessionId);
    if (!turn) return;

    if (input.repoRoot) turn.repoRoot = input.repoRoot;

    if (input.event === 'session-end' || input.state === 'ended' || input.state === 'crashed' || input.state === 'limit') {
      if (turn.working) {
        turn.working = false;
        turn.finishedAt = now;
      }
      this.recompute(now);
      return;
    }

    if (input.event === 'stop' || input.event === 'stop-failure') {
      if (!turn.working) return;
      const keepWaiting = input.state === 'background' && hasNonCronAwaitedWork(input.backgroundKinds);
      if (!keepWaiting) {
        turn.working = false;
        turn.finishedAt = now;
        this.recompute(now);
      }
      return;
    }

    if (input.event === 'notification' && input.state === 'needs_input') {
      if (turn.working) {
        turn.working = false;
        turn.finishedAt = now;
      }
      this.recompute(now);
      return;
    }

    if (input.event === 'user-prompt-submit') {
      if (input.isTaskNotification || input.isSystemMessage || input.hasSessionCrons || this.isSystemSuppressed(input.sessionId, now)) {
        // Autonomous / cron / system turn: never re-arm a finished turn
        return;
      }
    }
  }

  /**
   * Processes driven-agent (Codex / Antigravity) or server session state transitions.
   * NEVER activates status or re-arms a finished turn.
   */
  onSessionStateChanged(input: SessionStateInput): void {
    const now = input.now ?? this.nowFn();
    this.advanceTime(now);

    if (input.isSubagent) return;
    const turn = this.anchored.get(input.sessionId);
    if (!turn) return;

    if (input.repoRoot) turn.repoRoot = input.repoRoot;

    if (input.isAsleep || input.state === 'limit' || input.state === 'ended' || input.state === 'crashed') {
      if (turn.working) {
        turn.working = false;
        turn.finishedAt = now;
      }
      this.recompute(now);
      return;
    }

    if (input.state === 'waiting' || input.state === 'needs_input') {
      if (turn.working) {
        turn.working = false;
        turn.finishedAt = now;
      }
      this.recompute(now);
      return;
    }

    if (input.state === 'background') {
      const keepWaiting = hasNonCronAwaitedWork(input.backgroundKinds);
      if (!keepWaiting && turn.working) {
        turn.working = false;
        turn.finishedAt = now;
        this.recompute(now);
      }
      return;
    }
    // `running` / `starting`: never re-arms `working` from false → true (prevents autonomous self-turns / limit auto-wakes)
  }

  /** Removes session anchor when session is killed or deleted. */
  onSessionEnded(sessionId: string, now = this.nowFn()): void {
    this.systemSuppress.delete(sessionId);
    const turn = this.anchored.get(sessionId);
    if (!turn) return;
    this.advanceTime(now);
    if (turn.working) {
      turn.working = false;
      turn.finishedAt = now;
    }
    this.recompute(now);
  }

  /** LimitSleepGate automatic wake on quota reset (`why === 'reset'`): never activates or extends status. */
  onAutoWakeFromLimit(now = this.nowFn()): void {
    this.advanceTime(now);
    // Ensure sleeping turns stay disarmed (never suddenly resume waiting_agents at 4 AM)
    for (const turn of this.anchored.values()) {
      if (turn.working) {
        turn.working = false;
        turn.finishedAt ??= now;
      }
    }
    this.recompute(now);
  }

  /** Feeds a Windows OS poll sample and foreground game classification result. */
  onOsSample(sample: OsSample, game: GameDetectionResult): WorkPresenceSnapshot {
    const now = sample.at;
    this.advanceTime(now);
    this.lastPcIdleMs = sample.idleMs;
    this.lastOsSampleAt = now;

    if (game.isGame) {
      this.gameAbsentSince = null;
      if (this.gameCandidateSince === null) {
        this.gameCandidateSince = now;
      }
      this.gameCandidateName = game.name;
      if (!this.inGame && now - this.gameCandidateSince >= this.gameEnterMs) {
        this.inGame = true;
        this.gameName = game.name;
        // Trim any unconfirmed passive tail on game entry
        this.unconfirmedTailMs = 0;
        if (this.isActiveMode(this.currentMode)) {
          this.lastActiveEndedAt = now;
        }
        this.persist(now, true);
      } else if (this.inGame && game.name) {
        this.gameName = game.name;
      }
    } else {
      this.gameCandidateSince = null;
      this.gameCandidateName = null;
      if (this.inGame) {
        if (this.gameAbsentSince === null) {
          this.gameAbsentSince = now;
        }
        if (now - this.gameAbsentSince >= this.gameExitMs) {
          this.inGame = false;
          this.gameName = null;
          this.gameAbsentSince = null;
        }
      }
    }

    this.recompute(now);
    return this.snapshot(now);
  }

  /** Periodic evaluation tick (keeps timers, expirations, daily rollovers and disk persistence accurate). */
  tick(now = this.nowFn()): WorkPresenceSnapshot {
    this.advanceTime(now);
    this.recompute(now);
    this.persist(now, false);
    return this.snapshot(now);
  }

  /** Flushes persisted daily state to disk (called on server shutdown). */
  flush(now = this.nowFn()): void {
    this.advanceTime(now);
    this.persist(now, true);
  }

  /** Returns the current unified `WorkPresenceSnapshot`. */
  snapshot(now = this.nowFn()): WorkPresenceSnapshot {
    const mode = this.enabled ? this.currentMode : 'idle';
    const active = this.isActiveMode(mode);
    const liveIds = new Set<string>();
    for (const [id, t] of this.anchored) {
      if (t.working || t.finishedAt !== null) liveIds.add(id);
    }
    const counts = active ? this.countsFn(liveIds) : { chats: 0, agents: 0 };
    const repo = active ? this.pickActiveRepoRoot() : null;
    const project = active ? this.resolveProject(repo) : null;
    const todayActive = this.committedTodayMs + (active ? this.unconfirmedTailMs : 0);

    return {
      enabled: this.enabled,
      mode,
      device: active ? (this.activeDevice ?? 'pc') : null,
      active_chats: active ? counts.chats : 0,
      active_agents: active ? counts.agents : 0,
      project,
      session_started_at: active ? this.sessionStartedAt : null,
      today_active_ms: todayActive,
      today_committed_ms: this.committedTodayMs,
      game_name: mode === 'game' ? this.gameName : null,
      discord_status: this.enabled ? this.discordStatus : 'off',
      discord_error: this.enabled ? this.discordError : null,
      discord_icon: this.enabled ? this.discordIcon : 'unknown',
      updated_at: new Date(now).toISOString(),
    };
  }

  private isActiveMode(mode: WorkPresenceMode): boolean {
    return mode === 'writing' || mode === 'waiting_agents' || mode === 'reviewing';
  }

  /** True when a PC user is actively present at the QED screen (gated by GetLastInputInfo when OS samples exist). */
  private isPcPresenceConfirmed(now: number): boolean {
    let pcVisible = false;
    let pcRecentPulse = false;
    for (const b of this.boards.values()) {
      if (b.device !== 'pc') continue;
      if (b.visible) pcVisible = true;
      if (b.visible && b.lastActiveAt !== null && now - b.lastActiveAt < UI_PULSE_FRESH_MS) pcRecentPulse = true;
    }
    const osFresh = this.lastOsSampleAt !== null && now - this.lastOsSampleAt < 30_000 && this.lastPcIdleMs !== null;
    if (osFresh) {
      // OS GetLastInputInfo says user stepped away from PC → PC is NOT confirmed even if tab stays visible
      if (this.lastPcIdleMs! >= PC_INPUT_FRESH_MS) return false;
      return pcVisible || pcRecentPulse;
    }
    return pcRecentPulse || (pcVisible && this.lastPcUiActiveAt !== null && now - this.lastPcUiActiveAt < UI_PULSE_FRESH_MS);
  }

  /** True when a paired Android/Mac/remote user is actively present (completely independent of PC idle!). */
  private isRemotePresenceConfirmed(now: number): boolean {
    for (const b of this.boards.values()) {
      if (b.device === 'pc') continue;
      if (b.visible && b.lastActiveAt !== null && now - b.lastActiveAt < UI_PULSE_FRESH_MS) return true;
      if (b.visible && this.lastRemoteActionAt !== null && now - this.lastRemoteActionAt < UI_PULSE_FRESH_MS) return true;
    }
    return this.lastRemoteActionAt !== null && now - this.lastRemoteActionAt < UI_PULSE_FRESH_MS;
  }

  private isAnyPresenceConfirmed(now: number): boolean {
    return this.isPcPresenceConfirmed(now) || this.isRemotePresenceConfirmed(now);
  }

  private commitTail(now: number): void {
    if (this.unconfirmedTailMs > 0) {
      this.committedTodayMs += this.unconfirmedTailMs;
      this.unconfirmedTailMs = 0;
      this.dirtyPersist = true;
      this.persist(now, false);
    }
  }

  private advanceTime(now: number): void {
    // Handle local calendar day rollover
    const day = localDayKey(now);
    if (day !== this.todayDay) {
      // If active across midnight, credit only the part after midnight to the new day
      const prevActive = this.enabled && this.isActiveMode(this.currentMode);
      const midnight = localMidnightMs(now);
      const prevTick = this.lastTickAt;
      this.todayDay = day;
      this.committedTodayMs = 0;
      this.unconfirmedTailMs = 0;
      this.dirtyPersist = true;
      if (prevActive && prevTick !== null && now > midnight) {
        const afterMidnight = Math.min(now - midnight, MAX_TICK_STEP_MS);
        if (afterMidnight > 0) this.creditDelta(afterMidnight, now);
      }
      this.lastTickAt = now;
      this.persist(now, true);
      return;
    }

    if (this.lastTickAt === null) {
      this.lastTickAt = now;
      return;
    }
    const rawDt = now - this.lastTickAt;
    this.lastTickAt = now;
    if (rawDt <= 0) return;

    if (!this.enabled || !this.isActiveMode(this.currentMode)) return;

    // Protect against system sleep / hibernation jumps
    if (rawDt > MAX_TICK_STEP_MS) {
      this.unconfirmedTailMs = 0;
      return;
    }
    this.creditDelta(rawDt, now);
  }

  private creditDelta(dt: number, now: number): void {
    const confirmed =
      (this.lastConfirmedActionAt !== null && now - this.lastConfirmedActionAt <= CONFIRMED_CREDIT_WINDOW_MS) ||
      this.isAnyPresenceConfirmed(now);
    if (confirmed) {
      if (this.unconfirmedTailMs > 0) {
        this.committedTodayMs += this.unconfirmedTailMs;
        this.unconfirmedTailMs = 0;
      }
      this.committedTodayMs += dt;
      this.dirtyPersist = true;
    } else {
      this.unconfirmedTailMs += dt;
    }
  }

  private recompute(now: number): void {
    const prevMode = this.currentMode;

    if (!this.enabled) {
      this.currentMode = 'idle';
      return;
    }

    if (this.inGame) {
      this.currentMode = 'game';
      if (this.isActiveMode(prevMode)) {
        this.unconfirmedTailMs = 0;
        this.lastActiveEndedAt = now;
        this.persist(now, true);
      }
      return;
    }

    const pcConfirmed = this.isPcPresenceConfirmed(now);
    const remoteConfirmed = this.isRemotePresenceConfirmed(now);
    const confirmed = pcConfirmed || remoteConfirmed;

    // Refresh confirmation clock on running human-anchored turns while user is confirmed at screen
    if (confirmed) {
      for (const turn of this.anchored.values()) {
        if (turn.working) turn.lastConfirmedAt = now;
      }
    }

    // Evaluate & prune human-anchored turns
    let workingCount = 0;
    let readingCount = 0;
    let latestWorkingAnchorAt = -Infinity;

    for (const [id, turn] of [...this.anchored.entries()]) {
      if (turn.working) {
        const sinceConfirm = now - turn.lastConfirmedAt;
        const sinceAnchor = now - turn.anchoredAt;
        if (sinceConfirm > AGENT_WAIT_UNCONFIRMED_MS || sinceAnchor > AGENT_WAIT_CONFIRMED_MS) {
          // Wait ceiling reached without finishing → drop without adding a reading tail on top
          this.anchored.delete(id);
          continue;
        }
        workingCount++;
        if (turn.anchoredAt > latestWorkingAnchorAt) latestWorkingAnchorAt = turn.anchoredAt;
      } else {
        const tailBase = turn.finishedAt ?? turn.anchoredAt;
        const tailMax = confirmed ? READING_TAIL_CONFIRMED_MS : READING_TAIL_UNCONFIRMED_MS;
        if (now - tailBase > tailMax) {
          this.anchored.delete(id);
          continue;
        }
        readingCount++;
      }
    }

    const recentWriting = this.lastWritingActionAt !== null && now - this.lastWritingActionAt <= WRITING_WINDOW_MS;
    const recentBoard = this.lastHumanActionAt !== null && now - this.lastHumanActionAt <= BOARD_ACTIVE_TAIL_MS;

    let nextMode: WorkPresenceMode = 'idle';
    if (recentWriting && (workingCount === 0 || (this.lastWritingActionAt ?? 0) > latestWorkingAnchorAt)) {
      nextMode = 'writing';
    } else if (workingCount > 0) {
      nextMode = 'waiting_agents';
    } else if (readingCount > 0) {
      nextMode = 'reviewing';
    } else if (recentBoard) {
      nextMode = this.lastHumanActionAt !== null && now - this.lastHumanActionAt <= WRITING_WINDOW_MS ? 'writing' : 'reviewing';
    }

    const wasActive = this.isActiveMode(prevMode);
    const nowActive = this.isActiveMode(nextMode);

    if (!wasActive && nowActive) {
      // Session continuity: gap < 15 min preserves `sessionStartedAt`
      if (this.sessionStartedAt === null || this.lastActiveEndedAt === null || now - this.lastActiveEndedAt >= SESSION_GAP_MAX_MS) {
        this.sessionStartedAt = now;
      }
      this.dirtyPersist = true;
    } else if (wasActive && !nowActive) {
      // Timed out to idle without user returning → trim unconfirmed passive tail!
      this.unconfirmedTailMs = 0;
      this.lastActiveEndedAt = now;
      this.dirtyPersist = true;
      this.persist(now, true);
    }

    this.currentMode = nextMode;
  }

  private pickActiveRepoRoot(): string | null {
    // Prefer the most recently anchored turn's repo, else last human action's repo
    let newest: AnchoredTurn | null = null;
    for (const t of this.anchored.values()) {
      if (!t.repoRoot) continue;
      if (!newest || t.anchoredAt > newest.anchoredAt) newest = t;
    }
    return newest?.repoRoot ?? this.activeRepoRoot;
  }

  private loadPersisted(): void {
    if (!this.stateFile) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.stateFile, 'utf8')) as Partial<PersistedPresenceState>;
      if (!raw || raw.version !== 1 || typeof raw.day !== 'string') return;
      const now = this.nowFn();
      const today = localDayKey(now);
      if (raw.day === today && typeof raw.committed_ms === 'number' && Number.isFinite(raw.committed_ms) && raw.committed_ms >= 0) {
        this.committedTodayMs = raw.committed_ms;
      }
      const last = typeof raw.last_active_at === 'number' && Number.isFinite(raw.last_active_at) ? raw.last_active_at : null;
      const started = typeof raw.session_started_at === 'number' && Number.isFinite(raw.session_started_at) ? raw.session_started_at : null;
      if (started !== null && last !== null && now - last < SESSION_GAP_MAX_MS && now >= last) {
        this.sessionStartedAt = started;
        this.lastActiveEndedAt = last;
      }
    } catch {
      /* missing or unreadable — start clean */
    }
  }

  private persist(now: number, force: boolean): void {
    if (!this.stateFile || !this.dirtyPersist) return;
    if (!force && now - this.lastPersistedAt < PERSIST_THROTTLE_MS) return;
    this.dirtyPersist = false;
    this.lastPersistedAt = now;
    const data: PersistedPresenceState = {
      version: 1,
      day: this.todayDay,
      committed_ms: Math.round(this.committedTodayMs),
      session_started_at: this.sessionStartedAt,
      last_active_at: this.isActiveMode(this.currentMode) ? now : this.lastActiveEndedAt,
    };
    try {
      writeFileAtomic(this.stateFile, JSON.stringify(data, null, 2) + '\n');
    } catch (e) {
      this.log(`статус Discord: состояние трекера не записано — ${(e as Error).message}`);
    }
  }
}
