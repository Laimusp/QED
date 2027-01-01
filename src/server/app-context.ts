/**
 * Narrow shared runtime context (`AppContext`), options (`AppOptions`), PTY restart metadata (`PtyMeta`),
 * and pure helpers shared across `App` and its extracted domain services (T-427).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AppState,
  DraftPaste,
  ServerMessage,
  SessionInfo,
} from '../shared/api.js';
import { listFixMarks, listPlans, readOverlaps } from '../shared/coord.js';
import { CHAT_REF, LOOSE_REF } from '../shared/labels.js';
import {
  DEFAULT_CONFIG,
  SchemaError,
  TASK_ID_RE,
  type DecisionRecord,
  type QedConfig,
  type ReleaseRun,
  type SessionFile,
  type Task,
} from '../shared/schema.js';
import { PACKAGE_ROOT } from '../shared/self.js';
import { qedHome } from '../shared/settings.js';
import {
  ensureLooseRoot,
  listTaskImages,
  readSession,
  worktreePath,
  writeSession,
} from '../shared/store.js';
import type { AgyModelsService } from './agy/models.js';
import type { CreateJournalChat } from './chat/types.js';
import type { ChatTitles } from './chats.js';
import type { CodexModelsService } from './codex/models.js';
import { isCodexSandbox, type CodexSandbox } from './codex/policy.js';
import type { DraftStore } from './drafts.js';
import type { HelperRegistry } from './helpers/registry.js';
import { HttpError } from './http-error.js';
import type { LimitsService } from './limits.js';
import type { ModelsService } from './models.js';
import type { FolderPicker } from './picker.js';
import type { DiscordAppIconResolver } from './presence/appicon.js';
import type { DiscordDetectableCache } from './presence/detectable.js';
import type { DiscordIpcClient } from './presence/ipc.js';
import type { OsMonitor, OsSample } from './presence/win32.js';
import { processName } from './proc.js';
import type { ProjectPrefsStore } from './projects.js';
import type { ProvidersService } from './providers/service.js';
import type { PtyBackend } from './pty.js';
import type { PushNotice } from './remote/notifier.js';
import { KeyedOrder, Mutex, parseJsonOut, type Runner } from './runner.js';
import type { SessionOrderStore } from './sessionorder.js';
import type { CommandsService } from './slash.js';
import { rootKey, sameRoot, sessionFileOver, type SessionRegistry } from './state.js';
import type { StatsPaths } from './stats/indexer.js';
import type { StatsService } from './stats/service.js';
import { isKeptSubagent, type KeptSubagent } from './subagent.js';
import type { UpdateService } from './update/service.js';
import type { VoiceService } from './voice/service.js';
import { worktreeExists } from './worktree.js';

export interface AppOptions {
  /** port the UI/hooks reach us on (QED_PORT for sessions); serve sets it after listen */
  port: number;
  runner?: Runner;
  /** the terminals: default — in this process; `qed serve` — the terminal holder (ptyclient.ts, T-173) */
  pty?: PtyBackend;
  recentFile?: string;
  /**
   * the pinned projects and own names (T-076; default — next to `recentFile`: `~/.qed/projects.json`, and for a test's
   * `<x>-recent.json` its own `<x>-projects.json`)
   */
  projectsFile?: string;
  /** manual order of sessions per group (T-324; default — next to `recentFile`: `~/.qed/session-order.json`) */
  sessionOrderFile?: string;
  /** board settings (default `~/.qed/settings.json`, settings.ts); tests pass a temp file */
  settingsFile?: string;
  /** override ~/.claude for built-in skill sync (tests) */
  claudeHome?: string;
  log?: (line: string) => void;
  /** chokidar watcher on `.qed/` (default true) */
  watch?: boolean;
  /** native folder dialog (default: PowerShell on Windows); tests inject a fake */
  picker?: FolderPicker;
  /** Claude subscription limits (GET /api/limits); tests inject one with a fake fetch and login */
  limits?: LimitsService;
  /** the models Claude Code offers (GET /api/models); tests inject one with a fake read */
  models?: ModelsService;
  /** the models Codex offers (T-229, GET /api/codex/models); tests inject one with a fake read */
  codexModels?: CodexModelsService;
  /** the models Antigravity offers (T-251, GET /api/agy/models); tests inject one with a fake read */
  agyModels?: AgyModelsService;
  /** what Claude Code takes after «/» in a session's folder (T-078, GET /api/sessions/:id/commands); tests inject a fake read */
  commands?: CommandsService;
  /** Codex and Antigravity: their own login and limits (T-072, helpers/registry.ts); tests inject one with fakes */
  helpers?: HelperRegistry;
  /** the voice input of the chat through OpenRouter (T-105, voice/service.ts); tests inject one with a local OpenRouter */
  voice?: VoiceService;
  /** the model providers (T-134, providers/service.ts); tests inject one with a local key store and a fake documentation run */
  providers?: ProvidersService;
  /** the journal side of the chat of a session (T-053, chat/journal.ts); tests inject a fake */
  createJournal?: CreateJournalChat;
  /** where the chat keeps the pictures it pastes into Claude Code (T-064; default: a folder of the system's temp) */
  imageDir?: string;
  /** how often the merges waiting for the main checkout are tried again (T-117; default 30 s, 0 — never: tests) */
  mergeRetryMs?: number;
  /** how long Claude waits before a chat's move that waited for it goes (T-205; default MOVE_SETTLE_MS — tests shorten it) */
  moveSettleMs?: number;
  /** how long an ended/crashed pty keeps its scrollback before release() frees buffers and host metadata (default ENDED_PTY_RELEASE_MS) */
  endedPtyReleaseMs?: number;
  /** `qed serve --dev`: pages of vite (`DEV_UI_PORT`) may call the API too (T-185) */
  dev?: boolean;
  /** the update of QED itself (T-184, update/service.ts); tests inject one with a fake GitHub and a temp folder */
  update?: UpdateService;
  /** idle sleep test overrides (T-312, T-408): sweep interval, subagent timeout, `/exit` fallback grace, clock, Claude wake readiness cap */
  idleSweepMs?: number;
  idleSubagentMs?: number;
  idleExitGraceMs?: number;
  idleNow?: () => number;
  claudeWakeReadyMs?: number;
  /** work presence & Discord Rich Presence test overrides (T-316) */
  presenceNow?: () => number;
  presenceTickMs?: number;
  presenceOsMonitor?: (onSample: (s: OsSample) => void) => OsMonitor;
  presenceIpc?: DiscordIpcClient;
  presenceDetectable?: DiscordDetectableCache;
  presenceAppIcon?: DiscordAppIconResolver;
  /** background cleanup of orphaned QED temp folders/files test overrides (T-392) */
  tempCleanDir?: string;
  tempCleanStateFile?: string;
  tempCleanIntervalMs?: number;
  tempCleanMaxAgeMs?: number;
  tempCleanStartupDelayMs?: number;
  tempCleanPollMs?: number;
  tempCleanPauseMs?: number;
  tempCleanNow?: () => number;
  /** usage statistics service / path overrides (T-401) */
  stats?: StatsService;
  statsPaths?: StatsPaths;
  /** build watch overrides for tests (T-437) */
  buildCodeRoot?: string;
  buildPackages?: string;
  buildEveryMs?: number;
}

/** `qed notify` while «Сообщения агента на телефон» is off (T-201, T-300, T-385): what to do, for Claude to tell the person. */
export const NOTIFY_OFF_ERROR = 'сообщения на телефон выключены в настройках → включить: Настройки → Чаты и лимиты → «Сообщения агента на телефон»';

/** How long the old Claude Code of a session whose profile changes may take to exit before the change is given up. */
export const RESTART_EXIT_MS = 10_000;
/** How long an exited/crashed pty keeps its frozen screen and ring before release() frees it (and its ptyhost entry). */
export const ENDED_PTY_RELEASE_MS = 5 * 60_000;
/** Maximum exited/crashed ptys retained simultaneously before the oldest is released immediately. */
export const ENDED_PTY_KEEP = 20;
export const UNRESUMABLE_MAX = 500;

/** A stale pass that changed more flags than this tells the boards with one `state`, not a `record` each. */
export const STALE_RECORDS_ONE_BY_ONE = 3;

/** `scheduleState`: a full state this long after the last ask of a burst, at most STATE_MAX_WAIT_MS after the first. */
export const STATE_SETTLE_MS = 150;
export const STATE_MAX_WAIT_MS = 1000;
/** A worktree appeared or went: the state waits for git to fill the folder (its `.qed/` comes over a few ms). */
export const WORKTREE_SETTLE_MS = 500;

/** Safety TTL for the watcher-backed disk snapshot cache in `RepoStateService.stateOf` (T-282). */
export const DISK_CACHE_TTL_MS = 10_000;

/**
 * `turnStartStatus` of a turn that began with the task closed and its release going or failed (T-067), or its branch
 * held for its session — a conflict, failed checks, git refusing (T-117).
 */
export const RELEASE_TURN = 'release';

/**
 * How long a board's button that commits in the main checkout (`qed delete`, `qed accept`) waits for the merge lock: a
 * merge holds it through its checks for minutes, and the button holds the project's queue of CLI calls while it waits.
 */
export const BOARD_LOCK_WAIT_MS = 3_000;

/**
 * `qed done` (or `qed merge`) of a Bash command Claude left running in the background, as the Stop's `background_tasks`
 * name it: a closing whose merge — and its result — is still to come (T-162). Options before the subcommand
 * (`qed --repo "…" done`) count too.
 */
export const CLOSING_COMMAND_RE = /\bqed(?:\.cmd)?(?:\s+--?[\w-]+(?:(?:\s+|=)(?:"[^"]*"|'[^']*'|(?!done\b|merge\b)[^\s-]\S*))?)*\s+(?:done|merge)\b/i;

export const TOAST_LOG_LABEL: Record<'info' | 'warn' | 'error', string> = {
  info: 'уведомление',
  warn: 'предупреждение',
  error: 'ошибка',
};

export interface DiskStateCache {
  root: string;
  at: number;
  tasks: Task[];
  briefTasks: Task[];
  records: DecisionRecord[];
  releases: ReleaseRun[];
  images: ReturnType<typeof listTaskImages>;
  plans: ReturnType<typeof listPlans>;
  overlaps: ReturnType<typeof readOverlaps>;
  fixing: ReturnType<typeof listFixMarks>;
}

/** What the terminal holder keeps next to a pty for the next server (T-173): `App.ptyMeta`, `App.adoptPtys`. */
export interface PtyMeta {
  v: 1;
  child?: KeptSubagent;
  /** If the board overlaid a child wait, the work the parent itself awaited (null = none). */
  heldBackground?: string[] | null;
  /** the main checkout of the session's project ('' — none) */
  root: string;
  info: SessionInfo | null;
  /** the journal the chat follows (after /clear — the conversation the terminal is in now) */
  transcript?: string;
  /** a chat opened with no message, its Claude Code not started yet (`markIdleChat`) */
  idle?: boolean;
  /** a conversation gone on with, its SessionStart not come yet (`noteResuming`) */
  resuming?: boolean;
  /** A closing turn kept with the terminal over a server restart. A later viewing of an old card has no such turn. */
  closing?: 'turn' | 'stopped';
  /** a session of a driven agent (T-249): the port of its host — the next server connects there */
  agent_port?: number;
  /** a session on Codex (T-229): the same, as a server before T-249 reads it */
  codex_port?: number;
  /** trusted sandbox policy of a live Codex session kept in ptyhost RAM across server restarts (T-348) */
  agent_sandbox?: CodexSandbox;
  /** ms timestamp of the last real activity on this session, preserved across restarts for idle sleep (T-312) */
  last_active?: number;
  /** true when Claude Code reported active `session_crons` at the last Stop (T-312) */
  has_crons?: boolean;
}

/** The meta of an adopted pty, checked; null — not one a server of this version wrote. */
export function parsePtyMeta(v: unknown): (Omit<PtyMeta, 'v' | 'info'> & { info: SessionInfo }) | null {
  if (!v || typeof v !== 'object') return null;
  const m = v as Record<string, unknown>;
  const info = m.info as SessionInfo | null | undefined;
  if (m.v !== 1 || !info || typeof info !== 'object' || typeof info.session_id !== 'string' || typeof info.cwd !== 'string' || !info.cwd) return null;
  if (typeof info.state !== 'string' || typeof info.started !== 'string') return null;
  const out: Omit<PtyMeta, 'v' | 'info'> & { info: SessionInfo } = { root: typeof m.root === 'string' ? m.root : '', info };
  if (info.parent_session && isKeptSubagent(m.child)) out.child = m.child;
  if (m.heldBackground === null || (Array.isArray(m.heldBackground) && m.heldBackground.every((k) => typeof k === 'string'))) out.heldBackground = m.heldBackground;
  if (typeof m.transcript === 'string' && m.transcript) out.transcript = m.transcript;
  if (m.idle === true) out.idle = true;
  if (m.resuming === true) out.resuming = true;
  if (m.closing === 'turn' || m.closing === 'stopped') out.closing = m.closing;
  const port = (val: unknown): val is number => typeof val === 'number' && Number.isInteger(val) && val > 0 && val < 65536;
  if (port(m.agent_port)) out.agent_port = m.agent_port;
  if (port(m.codex_port)) out.codex_port = m.codex_port;
  if (isCodexSandbox(m.agent_sandbox)) out.agent_sandbox = m.agent_sandbox;
  if (typeof m.last_active === 'number' && Number.isFinite(m.last_active) && m.last_active > 0) out.last_active = m.last_active;
  if (m.has_crons === true) out.has_crons = true;
  return out;
}

function isInsideDir(target: string, dir: string): boolean {
  const norm = (p: string) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  const rel = path.relative(norm(dir), norm(target));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Fail fast when a Vitest test creates an App touching the owner's live ~/.qed (T-263). */
export function assertIsolatedTestHome(recentFile: string, settingsFile: string): void {
  const liveHome = path.resolve(os.homedir(), '.qed');
  const home = qedHome();
  const bad: string[] = [];
  if (isInsideDir(recentFile, liveHome)) bad.push(`recentFile=${recentFile}`);
  if (isInsideDir(settingsFile, liveHome)) bad.push(`settingsFile=${settingsFile}`);
  if (isInsideDir(home, liveHome)) bad.push(`QED_HOME=${home}`);
  if (bad.length) {
    throw new Error(`App в тесте (VITEST) обращается к живому ~/.qed: ${bad.join(', ')} — передай временные recentFile, settingsFile и QED_HOME`);
  }
}

/**
 * A card as the full state carries it (T-227): a closed one whose links are in its fields keeps no body — the board reads
 * nothing of it until the card is opened (`GET /api/tasks/:id`). A card with its links only in the old «Связи» lines of
 * the body keeps it: the panels of other tasks read their reasons there (ui lib/links.ts `legacyLinks`).
 */
export function briefTask(t: Task): Task {
  if ((t.status !== 'done' && t.status !== 'dropped') || !t.link_reasons || !t.body) return t;
  return { ...t, body: '', body_cut: true };
}

/** First line of a summary, clipped to `max` characters (hover tooltip on closed records in `?slim=1` WS state, T-282). */
function firstLineClip(text: string, max: number): string {
  if (!text) return '';
  const nl = text.indexOf('\n');
  const line = (nl >= 0 ? text.slice(0, nl) : text).trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/**
 * Slims a full `AppState` for live WebSocket clients (`?slim=1`, T-282):
 * - drops `graph` (the UI builds task layout locally and loads `?records=1` via REST only when «записи» is enabled in Graph);
 * - trims heavy closed-card (`body_cut`) fields never shown until the panel loads `GET /api/tasks/:id`: `files`, `builds_on[].reason`,
 *   and closed→closed `link_reasons` (keeping entries pointing to open tasks for reverse link tooltips);
 * - trims `records` fields loaded on demand by `RecordView` / Graph `?records=1` (`files`, `tags`, multi-line `summary` → 1 line ≤ 120 chars);
 * - omits unshown `skipped` releases (where `!asked`) and unused `base`/`head` hashes.
 */
export function slimState(state: AppState): AppState {
  const openIds = new Set<string>();
  for (const t of state.tasks) if (t.status !== 'done' && t.status !== 'dropped') openIds.add(t.id);
  const tasks = state.tasks.map((t) => {
    if (!t.body_cut) return t;
    let linkReasons = t.link_reasons;
    if (linkReasons) {
      const kept: Record<string, string> = {};
      for (const [k, v] of Object.entries(linkReasons)) if (openIds.has(k)) kept[k] = v;
      linkReasons = kept;
    }
    const buildsOn = t.builds_on?.length ? t.builds_on.map((b) => ({ decision: b.decision, reason: '' })) : t.builds_on;
    return {
      ...t,
      files: [],
      ...(linkReasons !== undefined ? { link_reasons: linkReasons } : {}),
      ...(buildsOn !== undefined ? { builds_on: buildsOn } : {}),
    };
  });
  const records = state.records.map((r) => ({
    ...r,
    files: [],
    tags: [],
    summary: firstLineClip(r.summary, 120),
  }));
  const releases = state.releases
    ?.filter((r) => r.status !== 'skipped' || r.asked === true)
    .map((r) => ({ ...r, base: '', head: '' }));
  return {
    ...state,
    tasks,
    records,
    graph: { nodes: [], edges: [] },
    ...(releases !== undefined ? { releases } : {}),
  };
}

/**
 * The title of a message of Claude on the phone (T-201): who sent it, as short as it goes — the body is the message
 * alone. «T-201» (the number without the title: the title took the notification over), «Чат без задачи»; a session
 * without a task or one the server does not know — «QED»; another project's name in front: «shop-api · T-004».
 */
export function notifyTitle(info: Pick<SessionInfo, 'task' | 'chat'> | null, project: string): string {
  const who = info?.task ? info.task : info?.chat ? CHAT_REF.charAt(0).toUpperCase() + CHAT_REF.slice(1) : '';
  if (project) return who ? `${project} · ${who}` : project;
  return who || 'QED';
}

/** The Stop payload leaves a closing running in the background (`CLOSING_COMMAND_RE` in a shell of `background_tasks`). */
export function closingRunsIn(payload: Record<string, unknown>): boolean {
  const tasks = Array.isArray(payload.background_tasks) ? payload.background_tasks : [];
  return tasks.some((t) => {
    if (!t || typeof t !== 'object') return false;
    const { type, command } = t as { type?: unknown; command?: unknown };
    return (type === undefined || type === 'shell') && typeof command === 'string' && CLOSING_COMMAND_RE.test(command);
  });
}

/**
 * The pid of QED.exe when it runs this server (its parent): the update (T-184) starts a new one once it is gone; 0 —
 * the server runs without it (`qed serve` in a console, a test).
 */
export function launcherPid(): number {
  const p = process.ppid;
  if (process.platform !== 'win32' || !p) return 0;
  return /^qed\.exe$/i.test(processName(p) ?? '') ? p : 0;
}

let versionCache: string | null = null;
/** package.json version of this server ('' when unreadable). */
export function packageVersion(): string {
  if (versionCache !== null) return versionCache;
  try {
    versionCache = String((JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8')) as { version?: unknown }).version ?? '');
  } catch {
    versionCache = '';
  }
  return versionCache;
}

/**
 * The server's write of a session file: memory (`infoToFile`) over the file on disk, whose hook-only fields stay
 * (`sessionFileOver`). The file is read right before the write; only a hook of another process landing in between
 * (a moment of a millisecond) could still lose its fields.
 */
export function writeSessionFile(checkout: string, info: SessionInfo): SessionFile {
  return writeSession(checkout, sessionFileOver(info, readSession(checkout, info.session_id)));
}

/** Pause between Claude's last word in a closed task and `/exit`: the summary renders first (env QED_EXIT_DELAY_MS — for tests). */
export function closedSessionExitDelayMs(): number {
  const v = Number(process.env.QED_EXIT_DELAY_MS);
  return process.env.QED_EXIT_DELAY_MS && Number.isFinite(v) && v >= 0 ? v : 3000;
}

export function firstLine(s: string): string {
  return (s.split(/\r?\n/)[0] ?? '').trim();
}

/** `SchemaError` puts `<abs path>: ` in front of its message; a text for a person names the file at the end instead. */
export function stripFileHead(message: string, file: string | undefined): string {
  return file && message.startsWith(`${file}: `) ? message.slice(file.length + 2) : message;
}

/** First line of an error without the file head (YAML errors carry a multi-line code frame after «…, column 1:»). */
export function errorCause(e: unknown): string {
  const msg = String((e as Error)?.message ?? e);
  return firstLine(stripFileHead(msg, e instanceof SchemaError ? e.file : undefined)).replace(/:$/, '');
}

/** id from `qed new --json` output: {id} | {task:{id}} | {task:"T-…"} | first T-NNN in text. */
export function extractTaskId(stdout: string, stderr = ''): string | null {
  const j = parseJsonOut({ code: 0, stdout, stderr }) as Record<string, unknown> | null;
  if (j && typeof j === 'object') {
    if (typeof j.id === 'string' && TASK_ID_RE.test(j.id)) return j.id;
    const t = j.task;
    if (typeof t === 'string' && TASK_ID_RE.test(t)) return t;
    if (t && typeof t === 'object' && typeof (t as { id?: unknown }).id === 'string' && TASK_ID_RE.test((t as { id: string }).id)) return (t as { id: string }).id;
  }
  const m = /\bT-\d{3,}\b/.exec(`${stdout}\n${stderr}`);
  return m ? m[0] : null;
}

/** The checkout of a task in `root`: its worktree when it has one, else `root` (`App.taskCwd` of a given repo). */
export function taskCwdIn(root: string, taskId: string): string {
  return worktreeExists(root, taskId) ? worktreePath(root, taskId) : root;
}

/** A card across projects (task numbers repeat in them): the key of `AppContext.cardOrder`. */
export function cardKey(root: string, id: string): string {
  return `${rootKey(root)}\u0000${id}`;
}

/** Project-scoped key for link jobs, pending releases, opening coalescing and card title caches. */
export function linkKey(root: string, id: string): string {
  return `${rootKey(root)}\u0000${id}`;
}

export interface AppContextInit {
  port: number;
  dev: boolean;
  runner: Runner;
  pty: PtyBackend;
  sessions: SessionRegistry;
  log: (line: string) => void;
  recentFile: string;
  settingsFile: string;
  claudeHome?: string;
  looseRoot: string;
  projects: ProjectPrefsStore;
  sessionOrder: SessionOrderStore;
  chatTitles: ChatTitles;
  drafts: DraftStore;
  emitMessage: (msg: ServerMessage) => void;
  emitNotice: (n: PushNotice) => void;
  emitPtyRestart: (id: string) => void;
  emitDraft: (session: string, text: string, from: unknown, pastes?: readonly DraftPaste[]) => void;
}

/**
 * Shared narrow runtime context passed into `App`'s extracted domain services so they share the active repo,
 * config, event broadcasting, per-project locks, and core singletons without importing `App` or duplicating dozens
 * of host callbacks (T-427).
 */
export class AppContext {
  root: string | null = null;
  config: QedConfig = DEFAULT_CONFIG;
  port: number;
  readonly dev: boolean;
  /** `shutdown()` runs: held questions are let go, the sessions' states are the exit's */
  stopping = false;
  readonly runner: Runner;
  readonly pty: PtyBackend;
  readonly sessions: SessionRegistry;
  readonly log: (line: string) => void;
  readonly recentFile: string;
  readonly settingsFile: string;
  readonly claudeHome?: string;
  readonly looseRoot: string;
  readonly projects: ProjectPrefsStore;
  readonly sessionOrder: SessionOrderStore;
  readonly chatTitles: ChatTitles;
  readonly drafts: DraftStore;

  /**
   * The queue of mutating CLI calls, one per project (`rootKey`): two `qed new` of one project would take the same
   * number, while a long call of one project must not hold «В работу» of another. Merges go in `mergeMutexes` (T-170).
   */
  private readonly mutexes = new Map<string, Mutex>();
  /**
   * The queue of merges the server runs, one per project (T-170): «Закрыть без сессии», «Влить ветку», the merge queue's
   * batches and retries. Out of `mutexes`: their checks run for minutes, and the board's buttons must not wait for them;
   * the merge lock (`.git/qed-merge.lock`) orders them with the CLI calls that change git of the main checkout.
   */
  private readonly mergeMutexes = new Map<string, Mutex>();
  /** the order of actions on one card across both queues (`cardKey`): a card's actions keep the order they were asked in */
  private readonly cardOrder = new KeyedOrder();
  private readonly _emitMessage: (msg: ServerMessage) => void;
  private readonly _emitNotice: (n: PushNotice) => void;
  private readonly _emitPtyRestart: (id: string) => void;
  private readonly _emitDraft: (session: string, text: string, from: unknown, pastes?: readonly DraftPaste[]) => void;
  private onInvalidateDiskCache: (() => void) | null = null;

  constructor(init: AppContextInit) {
    this.port = init.port;
    this.dev = init.dev;
    this.runner = init.runner;
    this.pty = init.pty;
    this.sessions = init.sessions;
    this.log = init.log;
    this.recentFile = init.recentFile;
    this.settingsFile = init.settingsFile;
    this.claudeHome = init.claudeHome;
    this.looseRoot = init.looseRoot;
    this.projects = init.projects;
    this.sessionOrder = init.sessionOrder;
    this.chatTitles = init.chatTitles;
    this.drafts = init.drafts;
    this._emitMessage = init.emitMessage;
    this._emitNotice = init.emitNotice;
    this._emitPtyRestart = init.emitPtyRestart;
    this._emitDraft = init.emitDraft;
  }

  setOnInvalidateDiskCache(fn: () => void): void {
    this.onInvalidateDiskCache = fn;
  }

  broadcast(msg: ServerMessage): void {
    if (
      msg.type === 'task' ||
      msg.type === 'task-removed' ||
      msg.type === 'record' ||
      msg.type === 'release' ||
      msg.type === 'task-images' ||
      msg.type === 'link-result'
    ) {
      this.onInvalidateDiskCache?.();
    }
    this._emitMessage(msg);
  }

  emitNotice(n: PushNotice): void {
    this._emitNotice(n);
  }

  emitPtyRestart(id: string): void {
    this._emitPtyRestart(id);
  }

  emitDraft(session: string, text: string, from: unknown, pastes?: readonly DraftPaste[]): void {
    this._emitDraft(session, text, from, pastes);
  }

  toast(level: 'info' | 'warn' | 'error', message: string): void {
    this.log(`${TOAST_LOG_LABEL[level]}: ${message}`);
    this.broadcast({ type: 'toast', level, message });
  }

  requireRoot(): string {
    if (!this.root) throw new HttpError(400, { error: 'проект не выбран — открой папку проекта' });
    return this.root;
  }

  /** «shop-api · T-004 «…»» for a project the board does not show; the open project's — as it is. */
  projectRef(root: string, ref: string): string {
    if (this.sessions.isLoose(root)) return `${LOOSE_REF} · ${ref}`;
    return sameRoot(root, this.root) ? ref : `${this.projects.name(root)} · ${ref}`;
  }

  /**
   * The folder of the chats without a project, made a root `qed hook` finds (T-200, `ensureLooseRoot`): where such a
   * chat starts. Throws 500 when the disk refuses.
   */
  ensureLoose(): string {
    try {
      ensureLooseRoot(this.looseRoot);
    } catch (e) {
      throw new HttpError(500, { error: `папка чатов без проекта не создана (${this.looseRoot}): ${(e as Error).message}` });
    }
    return this.looseRoot;
  }

  /** The chat never costs the board its sessions: a failure of it is a line in the journal. */
  withChat(what: string, fn: () => void): void {
    try {
      fn();
    } catch (e) {
      this.log(`чат (${what}): ${(e as Error).message}`);
    }
  }

  /** The queue of mutating CLI calls of the project `root` (`mutexes`). */
  mutexFor(root: string): Mutex {
    const key = rootKey(root);
    let m = this.mutexes.get(key);
    if (!m) {
      m = new Mutex();
      this.mutexes.set(key, m);
    }
    return m;
  }

  /** The queue of merges the server runs in the project `root` (`mergeMutexes`). */
  mergeMutexFor(root: string): Mutex {
    const key = rootKey(root);
    let m = this.mergeMutexes.get(key);
    if (!m) {
      m = new Mutex();
      this.mergeMutexes.set(key, m);
    }
    return m;
  }

  /**
   * A CLI call that changes the card `id` of `root`: after the actions on that card asked for earlier (a merge of it the
   * server runs among them), in the project's queue of CLI calls. Another card's merge is not waited for (T-170).
   */
  runForTask<T>(root: string, id: string, fn: () => Promise<T>): Promise<T> {
    return this.cardOrder.run([cardKey(root, id)], () => this.mutexFor(root).run(fn));
  }

  /** A merge the server runs (`ids` — the cards it takes): after their earlier actions, in the project's queue of merges. */
  runMerge<T>(root: string, ids: readonly string[], fn: () => Promise<T>): Promise<T> {
    return this.cardOrder.run(
      ids.map((id) => cardKey(root, id)),
      () => this.mergeMutexFor(root).run(fn),
    );
  }

  cardOrderBusy(): string[] {
    return this.cardOrder.busy();
  }
}

/** Narrow read-only dependency context for `SessionHooksService` (no mutable access to `root`, `config`, `port`, T-427). */
export type SessionHooksContext = Readonly<
  Pick<AppContext, 'root' | 'stopping' | 'sessions' | 'pty' | 'runner' | 'log' | 'broadcast' | 'withChat'>
>;

/** Narrow read-only dependency context for `TasksService` (no mutable access to `root`, `config`, `port`, T-427). */
export type TasksServiceContext = Readonly<
  Pick<
    AppContext,
    | 'root'
    | 'config'
    | 'stopping'
    | 'runner'
    | 'pty'
    | 'sessions'
    | 'log'
    | 'broadcast'
    | 'toast'
    | 'requireRoot'
    | 'projectRef'
    | 'mutexFor'
    | 'runForTask'
    | 'runMerge'
  >
>;

/** Narrow read-only dependency context for `SessionLifecycleService` (no mutable access to `root`, `config`, `port`, T-427). */
export type SessionLifecycleContext = Readonly<
  Pick<
    AppContext,
    | 'root'
    | 'stopping'
    | 'runner'
    | 'pty'
    | 'sessions'
    | 'log'
    | 'settingsFile'
    | 'looseRoot'
    | 'drafts'
    | 'broadcast'
    | 'emitPtyRestart'
    | 'toast'
    | 'requireRoot'
    | 'projectRef'
    | 'ensureLoose'
    | 'withChat'
  >
>;

/** Narrow dependency context for `RepoStateService` (owns `root`/`config`; `port`/`stopping` stay read-only, T-427). */
export type RepoStateContext = Pick<AppContext, 'root' | 'config'> &
  Readonly<
    Pick<
      AppContext,
      | 'port'
      | 'dev'
      | 'stopping'
      | 'runner'
      | 'sessions'
      | 'log'
      | 'recentFile'
      | 'settingsFile'
      | 'looseRoot'
      | 'projects'
      | 'sessionOrder'
      | 'broadcast'
      | 'toast'
      | 'requireRoot'
      | 'mutexFor'
      | 'setOnInvalidateDiskCache'
    >
  >;
