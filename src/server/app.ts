/**
 * App: the server's in-memory model — active repo, config, session registry, pty manager, AI-link jobs,
 * watcher → WS deltas. HTTP (http.ts) and WS (ws.ts) are thin layers over this class.
 */
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AGY_BOARD_SUBAGENT_DENY_REASON,
  BOARD_SUBAGENT_DEPTH_DENY_REASON,
  CHAT_HISTORY_MAX,
  CHAT_PASTE_BYTES_MAX,
  CHAT_SEND_MAX,
  CLAUDE_BOARD_SUBAGENT_DENY_REASON,
  END_REASON_CHAT_CLOSED,
  END_REASON_IDLE,
  END_REASON_TASK_CLOSED,
  LAUNCH_AGENT_SETTINGS,
  LINK_WAIT_MAX_SEC,
  MODELS_RETRY_MS,
  SESSION_ORDER_LOOSE,
  SUBAGENT_DEPTH_MAX,
  SUBAGENT_PROMPT_MAX,
  TASK_IMAGE_NAME_RE,
  TASK_TEXT_MAX,
  PROFILE_ID_RE,
  agentOf,
  capsOf,
  isAgentKind,
  isAgyBuiltinSubagentException,
  isAgyEffort,
  isClaudeBuiltinSubagentException,
  isCodexEffort,
  isDrivenAgent,
  isIdleAsleep,
  isLongPasteMode,
  profileAgent,
  profileCodexEffort,
  profileLayoutSwitch,
  profileSendMode,
  profileUsesBackgroundPrompt,
  type AgentKind,
  type DrivenAgent,
  type ModelProfile,
  isModelValue,
  type ActiveMergeEntry,
  type AgentsIngest,
  type AgyEffort,
  type AgyModelsResponse,
  type AppState,
  type AwaySession,
  type BoardSettings,
  type ChatFile,
  type ChatFileDbResponse,
  type ChatFileSaveResponse,
  type ChatPasteInput,
  CHAT_DB_ROWS_MAX,
  chatFileEditable,
  type ChatRewindResponse,
  type CloseChatResponse,
  type CodexEffort,
  type CodexModelsResponse,
  type CommandsResponse,
  type CreateSessionRequest,
  type CreateTaskRequest,
  type CreateTaskResponse,
  type DeleteTaskResponse,
  type DraftPaste,
  type ErrorResponse,
  type HealthResponse,
  type HookIngest,
  type LimitSleep,
  type LiveLimitsIngest,
  type LinkWaitResponse,
  type LongPasteMode,
  type MergeWait,
  type NotifyRequest,
  type NotifyResponse,
  type PastChat,
  type PatchTaskRequest,
  type PatchTaskResponse,
  type TaskResponse,
  type PickRepoResponse,
  type ProjectCommand,
  type ProjectPrefs,
  type ProjectTrust,
  type ProjectsUpdate,
  type RecordSummary,
  type ServerMessage,
  type SessionAgyRequest,
  type SessionClosing,
  type RoleRulesRequest,
  type RoleRulesResponse,
  type SessionInfo,
  type SubagentAccessLevel,
  type SessionOrder,
  type SessionOrderUpdate,
  type SubagentCallDeliveryRequest,
  type SubagentCallDeliveryResponse,
  type TrustRequest,
  type TrustResponse,
} from '../shared/api.js';
import { isDeferredTrusted } from '../shared/deferred-trust.js';
import { asksPerson } from '../shared/asks.js';
import {
  buildHomeGuardContext,
  checkClaudeToolWrite,
  isHomeGuardEnabled,
  resolveStorageDirs,
  type HomeGuardContext,
  type ResolvedStorageDirs,
} from '../shared/homeguard.js';
import { git, headHash, isRepo, refusedRepo, trustArgs, trustableRepo } from '../shared/git.js';
import { needsRelease } from '../shared/glob.js';
import { acquireMergeLock } from '../shared/mainlock.js';
import { claudeHomeDir, syncClaudeSkills } from '../shared/skills.js';
import { TRUST_STEP, commandWords, projectCommands, trustCommands, untrustedCommands } from '../shared/trust.js';
import { AGENT_LABEL, AGENT_WHO, BACKGROUND_PEER, CHAT_REF, CHAT_UNTITLED, LOOSE_REF, REVIEWED_LABEL, TASK_ACTION_LABEL, TASK_STATUS_LABEL, idleSleepDuration, oneLine, plural, shorten, taskRef, unsupportedModelEffortError } from '../shared/labels.js';
import {
  DEFAULT_CONFIG,
  LIMIT_ERROR,
  RECORD_ID_RE,
  RELEASE_TIMEOUT_SEC,
  SchemaError,
  TASK_ID_RE,
  awaitedWork,
  findSection,
  hasSessionCrons,
  inputOriginOf,
  isTaskKind,
  isTaskNotification,
  nowIso,
  parseSections,
  withNotesOf,
  type DecisionRecord,
  type MergeState,
  type ReleaseMode,
  type ReleaseRun,
  type QedConfig,
  type SessionFile,
  type Task,
  type TaskKind,
  type TaskStatus,
} from '../shared/schema.js';
import { PACKAGE_ROOT } from '../shared/self.js';
import {
  ACTIVE_MERGE_FILE,
  addTaskImages,
  configPath,
  ensureLooseRoot,
  findRepoRoot,
  listReleases,
  listSessions,
  listTaskImages,
  loadConfig,
  looseChatsRoot,
  readActiveMerge,
  readRelease,
  readSession,
  readTask,
  sessionsDir,
  sessionsForTask,
  taskImagesDir,
  taskPath,
  textSha,
  worktreePath,
  writeSession,
  writeTask,
} from '../shared/store.js';
import { profileFile, profilesDir, providerNameOf, qedHome, readProfiles, readProviderModelProfiles, readRoles } from '../shared/settings.js';
import { rolesContext, type SessionChoice } from '../shared/roles.js';
import { isCodexQuestionReplyText } from '../shared/quick-reply.js';
import { DEV_UI_PORT } from './origin.js';
import { AgentRows } from './agents.js';
import { ChatRefusal, LET_GO, heldAskLine, parseAskInput, parsePermissionInput, parsePlanPermission, permissionAllowedBody, type HookAnswer } from './chat/asks.js';
import { REWIND_BUSY, REWIND_FILES_CLAUDE, REWIND_GONE, REWIND_NOT_HERE, REWIND_RUNNING, REWIND_STARTING, rewindFiles, rewindInTerminal, rewindTarget } from './chat/rewind.js';
import { ChatHub, parseDisplayInput } from './chat/hub.js';
import { namedFileEntries, openInProgram, saveFileBytes } from './chat/files.js';
import { AttachmentStore, MCP_ATTACH_FILE_TOOL, codexGeneratedImageDirs, isAllowedUserUploadPath, isCodexGeneratedImageExt, verifyServingPath, type AttachSecurityContext } from './chat/attachments.js';
import { readDb } from './chat/sqlite.js';
import { ChatImages, decodeImages, imageExt } from './chat/images.js';
import { ChatUploads, appendAttachedFiles, chatUploadsRoot, chatUploadsSessionDir, decodeUploadFiles, type DecodedUploadFile } from './chat/uploads.js';
import { ChatMessageFiles, MessageOriginals, fileReferencePrompt, isChatCommand, messageFilesRoot, ruToEnLayout, type StoredUserFile } from './chat/delivery.js';
import { ChatPasteFiles, PASTES_SUBDIR, decodePastes, expandPastePlaceholders, pasteFilesRoot, pasteFilesSessionDir, safePasteSessionName, type SavedPasteFile } from './chat/pastes.js';
import { ChatInput, SEND_NOT_LIVE, SEND_WINDOW_OPEN, pasteText, type ChatDeliveryOutcome, type Pictures } from './chat/input.js';
import { isKeptSubagent, SubagentManager, type KeptSubagent } from './subagent.js';
import { canAutoAllowReadOnlyClaudePermission, isReadOnlyClaudeTool } from './readonly-policy.js';
import { QedMcpBridge, type UserInputTicket } from './mcp/server.js';
import { ESC_SETTLE_MS, createJournalChat } from './chat/journal.js';
import { journalFile, samePath } from './chat/paths.js';
import { agyTranscript, agyMainHome } from '../shared/agypaths.js';
import { agyHostDir, readHostSpec as readAgyHostSpec } from './agy/launch.js';
import { codexHostDir } from './codex/session.js';
import { keepRewindMark, rewindMark, writeRewindMark } from './chat/rewindmark.js';
import { compactionAfter, planCut } from './chat/journalcut.js';
import type { CreateJournalChat, UserImageBytes } from './chat/types.js';
import { WindowWatch } from './chat/window.js';
import { ChatTitles, SESSION_ID_RE, codexThreadName, drivenConversation, pastChats, readAgyTranscriptMeta, shownAgyTitle, shownCodexTitle } from './chats.js';
import { gitAsync } from './gitasync.js';
import { GitHeadCache } from './gitcache.js';
import { ChatNotesQueue, type NotesReport } from './chatnotes.js';
import { buildGraph, isLiveState } from './graph.js';
import { HelperRegistry } from './helpers/registry.js';
import { isCompaction } from './hooks.js';
import { CODEX_RENEW_TIMEOUT_MS, VoiceService } from './voice/service.js';
import { ProvidersService } from './providers/service.js';
import { Bridge } from './providers/bridge/server.js';
import { loadOrCreateBridgeSecret } from './providers/bridge-token.js';
import { bridgeBase } from './providers/launch.js';
import { agyEffortsOf, agyTarget, providerAgyModels } from './providers/agy.js';
import { codexTarget, providerCodexModels } from './providers/codex.js';
import { OverlapWatch } from './overlaps.js';
import { listFixMarks, listPlans, readOverlaps } from '../shared/coord.js';
import { serviceById } from './providers/services.js';
import { readProviders } from './providers/store.js';
import { LimitsService, readClaudeLogin } from './limits.js';
import { AccountManager } from './accounts/service.js';
import { codexAuthFile } from './voice/codex.js';
import { BuildWatch } from './build.js';
import { DeferredStarts } from './deferred.js';
import { TempCleanService } from './tempclean.js';
import { StatsService, defaultStatsPaths } from './stats/service.js';
import type { StatsPaths } from './stats/indexer.js';
import { DONE_TIMEOUT_MS, MERGE_CALLS_FILE, MERGE_RETRY_MS, MergeQueue, editorAt, type ReleaseFrom } from './mergequeue.js';
import { ModelsService } from './models.js';
import { CommandsService } from './slash.js';
import { powershellPicker, type FolderPicker, type PickResult } from './picker.js';
import { PtyManager, type PtyBackend } from './pty.js';
import { PTY_HOST_PROTOCOL } from './ptyhost.js';
import { pidLooksLikeSession, processName } from './proc.js';
import { takeSessionLock, takeSessionLockAsync, taskOpenLock } from './session-lock.js';
import { checkRestartBuild } from './relaunch.js';
import { ServerRestart, chatRestart } from './restart.js';
import { restartFiles, saveRestartProject, type RestartArgs } from './restart-files.js';
import { UpdateService } from './update/service.js';
import { StaleService, toSummary } from './records.js';
import type { RemoteService } from './remote/service.js';
import { ProjectPrefsStore, projectsNextTo } from './projects.js';
import { SessionOrderStore, sessionGroupKey, sessionOrderNextTo, type MoveOrderOptions } from './sessionorder.js';
import { isProject, recentPath, pushRecent, usableRecent } from './repos.js';
import type { PushNotice } from './remote/notifier.js';
import { ReviewService } from './review-service.js';
import { PeerChatManager } from './peer-chat.js';
import { KeyedOrder, Mutex, cliRunner, outputLines, parseJsonOut, type Runner } from './runner.js';
import { MOVE_SETTLE_MS, alreadyOpen, goMove, moveChat, openSession, relaunchSession, scrubEnv, switchProfile, switchStyle, wakeIdleSession, type OpenedSession } from './sessions.js';
import { parseSessionLaunchInput } from './model-selection.js';
import { IdleSleepService, SUBAGENT_IDLE_SLEEP_MINUTES } from './idlesleep.js';
import { PresenceService } from './presence/service.js';
import type { DiscordAppIconResolver } from './presence/appicon.js';
import type { DiscordDetectableCache } from './presence/detectable.js';
import type { DiscordIpcClient } from './presence/ipc.js';
import type { OsMonitor, OsSample } from './presence/win32.js';
import { readSettings, settingsPath } from './settings.js';
import { subagentAnswer, subagentStartType } from './subagents.js';
import { DraftStore } from './drafts.js';
import { CodexLimits } from './codex/limits.js';
import { AgyLimits } from './agy/limits.js';
import { CodexModelsService } from './codex/models.js';
import { AgyModelsService, agyChoiceProblem, agyModelOf, agySessionChange, agySplitChoice, applyAgyChange } from './agy/models.js';
import { agyCommand } from './agy/bin.js';
import { cloudCodeUrl, geoProblem } from './agy/env.js';
import { CodexSessions } from './codex/registry.js';
import { CodexDriver, codexProfileText } from './codex/driver.js';
import { AgyDriver, agyProfileText } from './agy/driver.js';
import { clearProfileCache, dropSubagentProfile, pruneDisabledAgySkills, pruneServerProfiles, pruneSubagentProfiles } from './agy/profile.js';
import type { AgyTurnOutcome } from './agy/session.js';
import { runQedHook } from './agent/hooks.js';
import { AgentRegistry, type AgentHost, type DriverSendOptions, type SystemWakeResult } from './agent/driver.js';
import { writeProviderCatalog } from './codex/catalog.js';
import { hostEnv, threadParams } from './codex/launch.js';
import { isWindowsWithoutWsl, warmupWslCheck } from './codex/wsl.js';
import { allowedCodexSandbox, isCodexSandbox, reconcileAdoptedSandbox, type CodexSandbox } from './codex/policy.js';
import { codexSkillRoots, type CodexApp } from './codex/session.js';
import { LimitSleepGate, sleepNoticeText, wakeNoticeText, type SleepHold, type SleepHost, type SleepLoad, type WakeReason } from './sleep.js';
import {
  CONTINUING_END_REASONS,
  END_REASON_KILLED,
  END_REASON_SHUTDOWN,
  END_REASON_RESTART,
  SessionRegistry,
  askText,
  isLandedCheckPending,
  loadRecord,
  loadRecords,
  loadTask,
  loadTasks,
  infoToFile,
  mainRootOf,
  rootKey,
  sameRoot,
  sessionFileOver,
  settleTaskLanded,
  worktreeRoots,
  type Problem,
} from './state.js';
import { startWatcher, type WatchEvent, type Watcher } from './watcher.js';
import { mergeLinkFields, worktreeExists } from './worktree.js';

export class HttpError extends Error {
  constructor(public readonly status: number, public readonly body: unknown) {
    super(bodyMessage(body));
    this.name = 'HttpError';
  }
}
function bodyMessage(body: unknown): string {
  if (body && typeof body === 'object' && 'error' in body) return String((body as { error: unknown }).error);
  return `HTTP ${JSON.stringify(body).slice(0, 200)}`;
}

function isInsideDir(target: string, dir: string): boolean {
  const norm = (p: string) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  const rel = path.relative(norm(dir), norm(target));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Fail fast when a Vitest test creates an App touching the owner's live ~/.qed (T-263). */
function assertIsolatedTestHome(recentFile: string, settingsFile: string): void {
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
}

export interface App {
  on(event: 'message', listener: (msg: ServerMessage) => void): this;
  off(event: 'message', listener: (msg: ServerMessage) => void): this;
  emit(event: 'message', msg: ServerMessage): boolean;
  /** a call for attention that is no session's state (T-072: the second opinion's answers wait): the phone gets it */
  on(event: 'notice', listener: (n: PushNotice) => void): this;
  off(event: 'notice', listener: (n: PushNotice) => void): this;
  emit(event: 'notice', n: PushNotice): boolean;
  /** a new Claude Code took the pty of `id` (T-081, `restartPty`): terminals attached to it get its screen from scratch */
  on(event: 'pty-restart', listener: (id: string) => void): this;
  off(event: 'pty-restart', listener: (id: string) => void): this;
  emit(event: 'pty-restart', id: string): boolean;
  /** a board changed the draft of `session` (T-148, `setDraft`): every WS listener tells its other boards; `from` — the sender */
  on(event: 'draft', listener: (session: string, text: string, from: unknown, pastes?: readonly DraftPaste[]) => void): this;
  off(event: 'draft', listener: (session: string, text: string, from: unknown, pastes?: readonly DraftPaste[]) => void): this;
  emit(event: 'draft', session: string, text: string, from: unknown, pastes?: readonly DraftPaste[]): boolean;
}

/** The phone's notice of the sleep at the limit (T-101): its wake-up replaces it. */
export const LIMIT_SLEEP_TAG = 'limit-sleep';
/** …and of the sleep at Codex's own limit (T-232): its own notice, Claude's stays as it is. */
export const CODEX_LIMIT_SLEEP_TAG = 'codex-limit-sleep';
/** …and at Antigravity's (T-249). */
export const AGY_LIMIT_SLEEP_TAG = 'agy-limit-sleep';
/** `qed notify` while «Сообщения агента на телефон» is off (T-201, T-300, T-385): what to do, for Claude to tell the person. */
export const NOTIFY_OFF_ERROR = 'сообщения на телефон выключены в настройках → включить: Настройки → Чаты и лимиты → «Сообщения агента на телефон»';

/**
 * The title of a message of Claude on the phone (T-201): who sent it, as short as it goes — the body is the message
 * alone. «T-201» (the number without the title: the title took the notification over), «Чат без задачи»; a session
 * without a task or one the server does not know — «QED»; another project's name in front: «shop-api · T-004».
 */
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

/** Safety TTL for the watcher-backed disk snapshot cache in `App.stateOf` (T-282). */
const DISK_CACHE_TTL_MS = 10_000;

interface DiskStateCache {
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

export function notifyTitle(info: Pick<SessionInfo, 'task' | 'chat'> | null, project: string): string {
  const who = info?.task ? info.task : info?.chat ? CHAT_REF.charAt(0).toUpperCase() + CHAT_REF.slice(1) : '';
  if (project) return who ? `${project} · ${who}` : project;
  return who || 'QED';
}

/** How long the old Claude Code of a session whose profile changes may take to exit before the change is given up. */
export const RESTART_EXIT_MS = 10_000;
/** How long an exited/crashed pty keeps its frozen screen and ring before release() frees it (and its ptyhost entry). */
export const ENDED_PTY_RELEASE_MS = 5 * 60_000;
/** Maximum exited/crashed ptys retained simultaneously before the oldest is released immediately. */
export const ENDED_PTY_KEEP = 20;
const UNRESUMABLE_MAX = 500;
const AGY_TITLES_MAX = 500;
/**
 * After the chat's Esc (T-106) the journal is looked at this long for a turn Claude Code began with a message from its
 * queue (its `dequeue` comes ~10 ms after the Esc, T-085, T-099) before the session is shown stopped.
 */
export const ESC_TURN_LOOK_MS = 80;

type OpenResult = OpenedSession;

export class App extends EventEmitter {
  root: string | null = null;
  config: QedConfig = DEFAULT_CONFIG;
  port: number;
  /** `qed serve --dev`: vite's pages are let in (`originPorts`) */
  readonly dev: boolean;
  readonly runner: Runner;
  readonly pty: PtyBackend;
  readonly sessions = new SessionRegistry();
  readonly log: (line: string) => void;
  readonly recentFile: string;
  /** the pinned projects and own names of the project menu (T-076) */
  readonly projects: ProjectPrefsStore;
  /** manual order of sessions per group (T-324, ~/.qed/session-order.json) */
  readonly sessionOrder: SessionOrderStore;
  readonly settingsFile: string;
  readonly claudeHome?: string;
  /** the folder of the chats without a project (T-200, `looseChatsRoot`); made at the first such chat (`ensureLoose`) */
  readonly looseRoot: string;
  readonly picker: FolderPicker;
  readonly limits: LimitsService;
  /** the sleep at the limit (T-101): `serve` starts it — an App of a test reads no limits by itself */
  readonly sleep: LimitSleepGate;
  /** Codex's own limits (T-232): read through the app-server of a session on Codex */
  readonly codexLimits: CodexLimits;
  /** Antigravity's own quota for the sleep of its sessions (T-252): the registry's read of Google, shared with the main gauge */
  readonly agyLimits: AgyLimits;
  /**
   * the sleep at each driven agent's own limit (T-232 Codex, T-249 by agent, `registerSleep`): its numbers and its gate
   * — the sessions on that agent start no turn until its reset; `serve` starts them (`sleepGates`)
   */
  private readonly agentSleeps = new Map<DrivenAgent, { limits: SleepLimits; gate: LimitSleepGate }>();
  /** the conclusions of ended chats into project memory (T-176): `serve` starts it — an App of a test runs none */
  readonly chatNotes: ChatNotesQueue;
  readonly models: ModelsService;
  readonly commands: CommandsService;
  /** Codex and Antigravity for the second opinion (T-072): found programs, their own login, their limits */
  readonly helpers: HelperRegistry;
  /** the voice input of the chat (T-105): the key, the model and the proxy of OpenRouter, the recordings to words */
  readonly voice: VoiceService;
  /** the model providers (T-134): other services' models in the sessions through a profile */
  readonly providers: ProvidersService;
  /** the translator of the sessions on the OpenAI formats (T-139): `/llm/<provider>` of http.ts */
  readonly bridge: Bridge;
  /** the drafts of the chat field shared by every board (T-148): on while `draft_sync` is */
  readonly drafts: DraftStore;
  /** the update of QED itself (T-184): a newer release on GitHub, «Обновить до X»; `serve` starts its asks */
  readonly update: UpdateService;
  serverRestart: ServerRestart | null = null;
  private activeCommands = 0;
  private activeRequests = 0;
  private readonly pendingClosedExits = new Set<string>();
  private readonly closedExitTimers = new Map<string, NodeJS.Timeout>();
  private readonly profileDropTimers = new Map<string, NodeJS.Timeout>();
  private readonly endedPtyTimers = new Map<string, NodeJS.Timeout>();
  private readonly endedPtyReleaseMs: number;
  private readonly stoppedClosingTurns = new Map<string, symbol>();
  private readonly externalFiles = new Map<string, { root: string; checkout: string }>();
  private readonly sessionTimer: NodeJS.Timeout;
  private readonly openingWithoutPid = new Map<string, () => void>();
  private readonly removedWorktreeSessions = new Map<string, { root: string; info: SessionInfo }>();
  /** the access from other devices (T-034): `qed serve` sets it, tests run without it (null) */
  remote: RemoteService | null = null;
  /**
   * session (owner) → where the person typed last (`device`, T-314, `noteOrigin`) and where the message Claude works on
   * came from (`msg`: fixed when its hook read it — a permission answered later from another device moves nothing)
   */
  private readonly origins = new Map<string, { device: string | null; told: boolean; msg?: string | null }>();
  private readonly watchEnabled: boolean;
  /** a folder dialog is on screen (one at a time) */
  private pickingDialog = false;
  private stale: StaleService | null = null;
  /** the «устарела» service of every project opened in this server run (`rootKey`): `stale` is the open one's */
  private readonly staleByRoot = new Map<string, StaleService>();
  private heads: GitHeadCache | null = null;
  private watcher: Watcher | null = null;
  /** a full state asked by file and git events, coming at `stateDue` (`scheduleState`); `stateFirst` — the first ask */
  private stateTimer: ReturnType<typeof setTimeout> | null = null;
  private stateDue = 0;
  private stateFirst = 0;
  /** Watcher-backed cache of disk-read state (tasks/records/releases/images/plans/overlaps/fixing) for `?slim=1` WS connects (T-282). */
  private diskStateCache: DiskStateCache | null = null;
  private readonly lastTaskJson = new Map<string, string>();
  /** each card as the boards were last told it — the last full state or `task` (`broadcastTask`) */
  private readonly toldTaskJson = new Map<string, string>();
  /** the summary of each record as the boards were last told it (`broadcastRecord`) */
  private readonly lastRecordJson = new Map<string, string>();
  /** last broadcast `merging` payload for the open project (T-378) */
  private lastMergingJson = '';
  /** active manual merges started via `PATCH /api/tasks/:id` (`action: 'done'`, T-378), keyed by `linkKey(root, id)` */
  private readonly manualMerges = new Map<string, { root: string; entry: ActiveMergeEntry }>();
  /**
   * synthetic `status: 'running'` releases emitted synchronously in `releaseInBackground` once verified that a release
   * command will actually run (T-378), closing the 1-2 s handoff gap before `qed release run` writes `.qed/release/<id>.json`
   */
  private readonly pendingReleases = new Map<string, ReleaseRun>();
  /** cached `release.mode` by `rootKey` (mtime-validated) for fast `awayOf` and `sessionReleaseMode` lookups (T-378) */
  private readonly releaseModes = new Map<string, { mtimeMs: number; mode: ReleaseMode }>();
  /** lightweight poll for away projects with an actively closing/merging/releasing session (T-378) */
  private awayCloseTimer: ReturnType<typeof setInterval> | null = null;
  private readonly awayCloseSig = new Map<string, string>();
  private readonly reported = new Set<string>();
  /** running `qed link` jobs, keyed by repo root + task id (ids repeat across repos); an edit holds its key from before its CLI call */
  private readonly linkJobs = new Set<string>();
  /** the keys of `linkJobs` whose `qed link` subprocess has started (an edit's key before that is only held) */
  private readonly linkRunning = new Set<string>();
  /** `GET /api/tasks/:id/link?wait=` held per job key (`linkKey`): each hears when the key is let go (`releaseLink`, T-107) */
  private readonly linkWaiters = new Map<string, Set<() => void>>();
  /**
   * `POST /api/sessions` in flight per project and task (`linkKey`: task ids repeat across projects): a parallel request
   * for the same task joins it instead of spawning twice
   */
  private readonly opening = new Map<string, { promise: Promise<OpenResult>; sig: string }>();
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
  /**
   * New tasks being made, by project and text (`createKey`): the same text sent again meanwhile — the board reloaded
   * while «Создаю…», another device — gets the same card, not a second one (T-170)
   */
  private readonly creating = new Map<string, Promise<CreateTaskResponse>>();
  /** the check that git works in each project (`trustGit`, per `rootKey`): once per server run, a failed one again */
  private readonly gitTrust = new Map<string, Promise<void>>();
  /**
   * Titles and kinds of the tasks of sessions, per project and task (`linkKey`): what `AppState.away` names them by (and
   * marks an analysis by, T-180) without reading every card of another project on each message. `sig` — the card's
   * copies as they were when it was read (`cardSig`): one written since (the link search, `qed kind`, `qed describe` in
   * that project) and the next look reads the card again (T-196) — a kept kind used to stay «task» until the person
   * opened the session. Written where a card is read anyway — a person's message, a Stop (`sessionTask`), the switch to
   * another project (the project left behind, once)
   */
  private readonly titles = new Map<string, { title: string; kind: TaskKind; status?: TaskStatus; merge?: MergeState; sig: string | null }>();
  /** tab session id → status of its task when the person's last message arrived: tells «closed in this turn» */
  private readonly turnStartStatus = new Map<string, string>();
  /**
   * sessions whose last Stop left a closing running in the background (`qed done` among `background_tasks`): the session
   * is not ended under it — its result comes back to the session as a task notification (T-157, T-162)
   */
  private readonly closingInBackground = new Set<string>();
  /** chats opened without a first message: their SessionStart means Claude Code waits at its prompt, not that it works */
  private readonly idleChats = new Set<string>();
  /** a task's conversation gone on with whose Claude Code has not started yet (no SessionStart) — T-075 */
  private readonly resuming = new Set<string>();
  /**
   * conversations Claude Code did not go on with in this server run (its process left before its SessionStart: a broken
   * or unknown journal): the task opens a new one instead of failing the same way on each open (T-075)
   */
  private readonly unresumable = new Set<string>();
  /** ptys whose Claude Code is being replaced (T-081, `restartPty`): what starts the new one once the old one exited */
  private readonly restarts = new Map<string, { timer: NodeJS.Timeout; run: () => Promise<void> }>();
  /** the same replacements as promises: a message of the chat sent meanwhile waits for the new Claude Code (T-152) */
  private readonly restartWaits = new Map<string, Promise<void>>();
  /**
   * task sessions answered before they were made (T-213, `CreateSessionRequest.background`): their worktree, `qed start`
   * and Claude Code are on their way. No pty and no session file yet — the folder may not be there; a terminal of a
   * board may attach (it gets the screen once Claude Code runs), a message of the chat waits for it (`restartWaits`)
   */
  private readonly starting = new Set<string>();
  /** sessions whose «Терминал» tab was opened while still starting (before driver.spawn): forwarded on spawn */
  private readonly terminalWanted = new Set<string>();
  /** per-session chain preserving submission order for driven agents across async startup / image saves */
  private readonly drivenQueue = new Map<string, Promise<unknown>>();
  /** cancel hooks for messages waiting on `restartWaits` (Esc during background startup) */
  private readonly startingCancels = new Map<string, Set<() => void>>();
  /** chats whose move waits for Claude (T-205, `SessionInfo.move`) and has it waiting now: the timer that moves them */
  private readonly moveTimers = new Map<string, NodeJS.Timeout>();
  private readonly moveSettleMs: number;
  /** regular chats requested to close by the agent once the current turn finishes (T-335) */
  private readonly pendingChatCloses = new Map<string, { timer: NodeJS.Timeout | null; graceTimer: NodeJS.Timeout | null; exiting: boolean }>();
  /**
   * ptys whose Claude Code got a message of the chat since it was started (T-152): while it starts, the message sits in
   * its input (Claude Code takes what was typed before it is ready) and is in no journal yet — a new launch would lose it
   */
  private readonly chatWritten = new Set<string>();
  /** rows of Claude Code's agents panel of each live pty (`qed hook agents`) and their silence timers */
  private readonly agentRows = new AgentRows(
    (id, rows) => this.onAgentRows(id, rows),
    undefined,
    (_id, running) => {
      if (running > 0) this.sleep.checkLoad();
    },
  );
  /** the chat of each session a board looks at (T-053): its journal, the hooks' text and asks, numbered changes */
  readonly chat: ChatHub;
  /** live inter-environment child subagents (T-274): Claude Code and Codex sessions projected into their parent's chat */
  readonly subagents: SubagentManager;
  /** built-in stateless Streamable HTTP MCP bridge (`/mcp?session=<id>`, T-307) over `subagents` */
  readonly mcp: QedMcpBridge;
  /** the sessions on Codex (T-229, codex/registry.ts): their app-server connections and chats; its driver is in `agents` */
  readonly codex: CodexSessions;
  /**
   * the drivers of the agents the server drives itself (T-249, agent/driver.ts): every call of a session not on Claude
   * Code goes through its agent's driver
   */
  readonly agents: AgentRegistry;
  /** the models Codex offers (T-229, GET /api/codex/models) */
  readonly codexModels: CodexModelsService;
  /** the models Antigravity offers (T-251, GET /api/agy/models): families with their levels */
  readonly agyModels: AgyModelsService;
  /** messages of the chat typed into Claude Code's input, one after another per session */
  readonly input: ChatInput;
  /** the files of the pictures the chat pastes into Claude Code's input (T-064) */
  readonly images: ChatImages;
  /** general (non-image) files attached from the chat, stored inside `<cwd>/.qed/sessions/uploads/<session>/` (T-405) */
  readonly uploads: ChatUploads;
  /** per-session original user messages when a profile transforms outgoing text (T-328) */
  readonly originals: MessageOriginals;
  /** temporary files for profile file-mode outgoing messages inside `<cwd>/.qed/sessions/messages/` (T-328) */
  readonly messageFiles: ChatMessageFiles;
  /** temporary files for long pasted texts inside `<cwd>/.qed/sessions/pastes/` (T-406) */
  readonly pasteFiles: ChatPasteFiles;
  /** persisted server-verified explicit `attach_file` grants per session (T-350) */
  readonly attachments: AttachmentStore;
  /** live-subagent «Ревью» (T-395) */
  readonly reviews: ReviewService;
  /** native peer-to-peer chat communication & night dispatcher (T-429) */
  readonly peerChat: PeerChatManager;
  /** the merges waiting for the main checkout, tried again by the server; a conflict goes to the task's session (T-117) */
  readonly merges: MergeQueue;
  /** the starts of deferred tasks at their time (T-202): `serve` starts it — an App of a test starts no task by itself */
  readonly deferred: DeferredStarts;
  /** automatic idle sleep of free board sessions and finished subagents (T-312, T-408): `serve` starts it, tests drive `tick()` directly */
  readonly idleSleep: IdleSleepService;
  private readonly idleSubagentMs?: number;
  /** smart work presence tracker & optional Discord Rich Presence (T-316): off by default, never depends on IdleSleepService */
  readonly presence: PresenceService;
  /** T-239: the pass over the branches of the tasks in work (`qed overlaps`) */
  readonly overlaps: OverlapWatch;
  /** the build of QED on disk against the code this server runs (T-193): started by `qed serve`, tests leave it off */
  readonly build: BuildWatch;
  /** background cleanup of orphaned QED test temp folders/files older than 24h (T-392): `qed serve` starts it, tests leave it off */
  readonly tempClean: TempCleanService;
  /** unified usage statistics across Claude Code, Codex and Antigravity (T-401): WAL SQLite in dedicated worker process */
  readonly stats: StatsService;
  /** Official harness multi-account manager & login wizards (T-418) */
  readonly accounts: AccountManager;
  /** Per-account secondary limit-sleep gates keyed by `${agent}:${accountId}` (T-418) */
  private readonly accountSleeps = new Map<string, LimitSleepGate>();
  /**
   * `last_ask` the chat gave a session while a question or the plan waits in it (`onChatAsks`): the session is
   * «ждёт тебя» then — Claude Code shows no window, so no Notification says it
   */
  private readonly chatWaits = new Map<string, string>();
  /** `shutdown()` runs: held questions are let go, the sessions' states are the exit's */
  private stopping = false;
  /** when the last turn or conversation of each session began (its UserPromptSubmit, SessionStart), ms */
  private readonly turnAt = new Map<string, number>();
  /** sessions the person stopped (Esc) while the chat held a question: when it is closed they wait, not work */
  private readonly stoppedHeld = new Set<string>();
  /** sessions the chat shows a permission of (`SessionInfo.permission`, T-095): once none is held it goes */
  private readonly permWaits = new Set<string>();
  /**
   * since when each session is `needs_input`, ms: a step of its journal after that means its window was answered in
   * the terminal (T-095). A session seen in that state only now (the server started) — from the first step seen
   */
  private readonly needsSince = new Map<string, number>();
  /**
   * the state each session had before its window (`needs_input`) and what it waited for then: a window of an agent
   * while Claude waits for its background work, answered, leaves it waiting, not working (T-126)
   */
  private readonly needsFrom = new Map<string, Pick<SessionInfo, 'state' | 'background_kinds'>>();
  /** the state each session was told to the boards with last (`publish`): where a window came from */
  private readonly shownState = new Map<string, Pick<SessionInfo, 'state' | 'background_kinds'>>();
  /** engine-reported background kinds of each parent session without QED live child subagent overlay (T-337) */
  private readonly ownBackground = new Map<string, string[]>();
  /** parent sessions currently held in `background` (or overlaid with `'subagent'`) due to running QED child subagents (T-337) */
  private readonly subagentHeldBg = new Set<string>();
  /** the sessions whose window is open (`needs_input`): its close is read off the terminal's screen (T-126) */
  private readonly windows: WindowWatch;
  /** the names of the chats without a task, read from their journals (T-060) */
  readonly chatTitles: ChatTitles;
  /** a name looked for again a while after the person's message: Claude Code names a chat during its first turn */
  private readonly titleTimers = new Map<string, NodeJS.Timeout>();
  private readonly namingChats = new Set<string>();
  /** Claude Code sessions whose last Stop reported active `session_crons` (survives Esc / StopFailure, T-312) */
  private readonly sessionCrons = new Set<string>();
  /** in-flight wakes of idle-asleep sessions coalesced per owner id (T-312) */
  private readonly waking = new Map<string, Promise<SessionInfo>>();
  /** waiters for a waking Claude Code process to emit SessionStart or bracketed paste enable (T-312) */
  private readonly claudeReadyWaits = new Map<string, Set<{ resolve(): void; reject(err: Error): void }>>();
  private readonly claudeReadySeen = new Set<string>();
  private readonly claudeWakeReadyMs: number;

  private backgroundAsleep(): boolean {
    const settings = readSettings(this.settingsFile);
    return !!this.sleepOf(settings.link_agent ?? settings.chat_agent)?.current();
  }

  /** The sleep at Codex's limit (T-232): its gate (`sleepOf('codex')`). */
  get codexSleep(): LimitSleepGate {
    return this.agentSleeps.get('codex')!.gate;
  }

  /**
   * The sleep at the own limit of `agent` (T-249; Codex's since T-232): a gate on `limits` and the same setting
   * `limit_sleep` as Claude's. The boards learn it by WS (`agentSleepEvent`) and in the state (`AGENT_SLEEP_STATE`), the
   * phone by its own notice (`AGENT_SLEEP_TAG`); when it begins, the agent's driver hears it (`sleepBegan`). A session's
   * turn waits at it (`agentHost(agent).sleepHold`); `limits.hit` reads the numbers past the cache after a turn failed
   * on the limit (`agentHost(agent).limitHit`). Registered again — the new one replaces the old.
   */
  registerSleep(agent: DrivenAgent, limits: SleepLimits): LimitSleepGate {
    const gate = new LimitSleepGate({
      agent,
      limits,
      enabled: () => readSettings(this.settingsFile).limit_sleep,
      load: () => this.sleepLoad(agent),
      changed: (s, prev, why) => this.onAgentSleepChanged(agent, s, prev, why),
      held: (id, until) => this.onSessionHeld(id, until),
      log: this.log,
    });
    this.agentSleeps.get(agent)?.gate.stop();
    this.agentSleeps.set(agent, { limits, gate });
    return gate;
  }

  /** The gate of the sleep at the limit of `agent`: Claude Code's (`sleep`), a driven agent's; null — none registered. */
  sleepOf(agent: AgentKind): LimitSleepGate | null {
    return agent === 'claude' ? this.sleep : (this.agentSleeps.get(agent)?.gate ?? null);
  }

  /** Per-account limit sleep gate (T-418): active/default account uses the primary gate; secondary accounts isolate in `accountSleeps`. */
  sleepGateFor(agent: AgentKind, accountId?: string | null): LimitSleepGate | null {
    const activeId = this.accounts?.store.activeId(agent) ?? null;
    if (!accountId || !activeId || accountId === activeId) return this.sleepOf(agent);
    const acc = this.accounts.store.get(agent, accountId);
    if (acc && acc.auth_kind !== 'subscription') return null;
    const key = `${agent}:${accountId}`;
    let gate = this.accountSleeps.get(key);
    if (!gate) {
      if (agent === 'antigravity') return this.sleepOf('antigravity');
      const limits = agent === 'claude' ? this.accounts.claudeLimitsFor(accountId) : this.accounts.codexLimitsFor(accountId);
      gate = new LimitSleepGate({
        agent,
        limits,
        enabled: () => readSettings(this.settingsFile).limit_sleep,
        load: () => this.sleepLoad(agent, accountId),
        changed: () => undefined,
        held: (id, until) => this.onSessionHeld(id, until),
        log: this.log,
      });
      gate.start();
      this.accountSleeps.set(key, gate);
    }
    return gate;
  }

  /** Every gate of the sleep at the limit: Claude's first, then the driven agents' (start, stop, the setting changed). */
  sleepGates(): LimitSleepGate[] {
    return [this.sleep, ...[...this.agentSleeps.values()].map((s) => s.gate), ...this.accountSleeps.values()];
  }

  /** The sleeps of the driven agents in the state (`AppState.codex_limit_sleep`, `agy_limit_sleep`): each registered one. */
  private agentSleepState(): Pick<AppState, 'codex_limit_sleep' | 'agy_limit_sleep'> {
    const out: Pick<AppState, 'codex_limit_sleep' | 'agy_limit_sleep'> = {};
    for (const [agent, s] of this.agentSleeps) out[AGENT_SLEEP_STATE[agent]] = s.gate.current();
    return out;
  }

  constructor(opts: AppOptions) {
    super();
    this.port = opts.port;
    this.dev = opts.dev === true;
    this.moveSettleMs = opts.moveSettleMs ?? MOVE_SETTLE_MS;
    this.endedPtyReleaseMs = opts.endedPtyReleaseMs ?? ENDED_PTY_RELEASE_MS;
    this.claudeWakeReadyMs = opts.claudeWakeReadyMs ?? 15_000;
    this.idleSubagentMs = opts.idleSubagentMs;
    const runner = opts.runner ?? cliRunner();
    this.runner = {
      run: async (args, options) => {
        if (this.serverRestart?.stopping()) return { code: -1, stdout: '', stderr: 'сервер QED перезапускается' };
        this.activeCommands++;
        try {
          return await runner.run(args, options);
        } finally {
          this.activeCommands--;
        }
      },
      shutdown: () => runner.shutdown?.(),
    };
    this.pty = opts.pty ?? new PtyManager();
    this.recentFile = opts.recentFile ?? recentPath();
    this.settingsFile = opts.settingsFile ?? settingsPath();
    this.claudeHome = opts.claudeHome;
    if (process.env.VITEST) assertIsolatedTestHome(this.recentFile, this.settingsFile);
    this.projects = new ProjectPrefsStore(opts.projectsFile ?? projectsNextTo(this.recentFile));
    this.sessionOrder = new SessionOrderStore(opts.sessionOrderFile ?? sessionOrderNextTo(this.recentFile));
    this.chatTitles = new ChatTitles(path.dirname(this.settingsFile));
    // the chats without a project live next to the settings (T-200): ~/.qed/chats, a temporary folder in tests
    this.looseRoot = looseChatsRoot(path.dirname(this.settingsFile));
    this.sessions.setLoose(this.looseRoot);
    this.log = opts.log ?? ((l) => console.error(l));
    this.picker = opts.picker ?? powershellPicker();
    this.accounts = new AccountManager({
      qedHomeDir: path.dirname(this.settingsFile),
      settingsFile: this.settingsFile,
      log: this.log,
      broadcast: (m) => this.broadcast(m),
      liveSessionsCount: (agent, accountId) => {
        const activeId = this.accounts?.store.activeId(agent) ?? null;
        let count = 0;
        for (const s of this.sessions.liveEverywhere()) {
          if (agentOf(s) !== agent || !this.pty.isLive(s.session_id)) continue;
          const sidAcc = s.account_id ?? activeId;
          if (sidAcc === accountId) count++;
        }
        return count;
      },
      isAccountAsleep: (agent, accountId) => !!this.sleepGateFor(agent, accountId)?.current(),
      codexSessionLimitsRequest: (accountId) => this.codex?.limitsRequest(accountId) ?? null,
      onAccountChanged: (agent, _activeId, reason) => {
        if (agent === 'claude') {
          this.models?.invalidate();
          if (reason === 'switch' || reason === 'auto-switch') void this.limits?.get(true).catch(() => undefined);
        } else if (agent === 'codex') {
          this.codexModels?.invalidate();
        } else {
          this.agyModels?.invalidate();
        }
        const homes = this.accounts.statsHomes();
        this.stats?.updateAccountHomes(homes.claudeHomes, homes.codexHomes);
        if (reason === 'switch' || reason === 'auto-switch') {
          this.helpers?.onAccountSwitch(agent);
        }
      },
      onAutoSwitched: (agent, from, to) => {
        this.toast('info', `${AGENT_LABEL[agent]}: аккаунт «${from.label}» достиг лимита → новые запуски переведены на «${to.label}»`);
      },
    });
    this.limits =
      opts.limits ??
      new LimitsService({
        log: this.log,
        readLogin: () => {
          const activeId = this.accounts.store.activeId('claude');
          const acc = activeId ? this.accounts.store.get('claude', activeId) : null;
          if (acc && acc.auth_kind !== 'subscription') return null;
          const overlay = this.accounts.envForSync('claude');
          return readClaudeLogin({ ...process.env, ...overlay });
        },
      });
    this.limits.onRead((r) => this.accounts.noteClaudeLimits(null, r));
    this.chatNotes = new ChatNotesQueue({
      runner: this.runner,
      roots: () => [...(this.root ? [this.root] : []), ...usableRecent(this.recentFile)],
      live: (id) => {
        const info = this.sessions.get(id);
        return this.pty.isLive(id) || (!!info && isLiveState(info.state));
      },
      log: this.log,
      told: (r) => this.onChatNotes(r),
      paused: () => this.backgroundAsleep(),
      runEnv: () => this.backgroundEnv(),
      title: async ({ root, session, journal }) => {
        const file = readSession(root, session);
        if (file?.agent === 'codex' && file.codex_thread) return shownCodexTitle(codexThreadName(file.codex_thread), this.chatTitles.saved(file.codex_thread));
        // a chat on Antigravity (T-253): no name of QED's nor of agy's — the command takes the person's first words of its transcript
        if (file?.agent === 'antigravity' && file.agy_session) return shownAgyTitle(file.agy_session, this.chatTitles, this.agyTitles.get(file.agy_session) ?? '');
        const meta = (await this.chatTitles.read(journal))?.meta;
        return meta?.manual ? meta.title : this.chatTitles.saved(session);
      },
    });
    this.sleep = new LimitSleepGate({
      limits: this.limits,
      enabled: () => readSettings(this.settingsFile).limit_sleep,
      load: () => this.sleepLoad('claude'),
      changed: (s, prev, why) => this.onSleepChanged(s, prev, why),
      held: (id, until) => this.onSessionHeld(id, until),
      log: this.log,
    });
    // the sessions on Codex spend Codex's login (T-232): a gate of their own, the same setting
    this.codexLimits = new CodexLimits({ request: () => this.codex?.limitsRequest(this.accounts.store.activeId('codex')) ?? null, log: this.log });
    this.registerSleep('codex', this.codexLimits);
    // the sleep at Antigravity's limit (T-252) registers once the models' registry is there: its numbers are the registry's
    // in the open project: its own .claude/settings.json may narrow the list, and linking runs there too
    this.models = opts.models ?? new ModelsService({ cwd: () => this.root ?? os.homedir(), env: () => this.accounts.envForSync('claude'), log: this.log });
    this.commands = opts.commands ?? new CommandsService({ log: this.log });
    this.helpers =
      opts.helpers ??
      new HelperRegistry({
        log: this.log,
        broadcast: (m) => this.broadcast(m),
        settingsFile: this.settingsFile,
        // T-241, T-261: active non-Claude agents' limits are read beside the second opinion, with Claude alongside them
        mainAgent: () => readSettings(this.settingsFile).chat_agent,
        wantedAgents: () => this.limitAgents(),
        claudeLimits: this.limits,
        readClaudeLogin: () => {
          const activeId = this.accounts.store.activeId('claude');
          const acc = activeId ? this.accounts.store.get('claude', activeId) : null;
          if (acc && acc.auth_kind !== 'subscription') return null;
          return readClaudeLogin({ ...process.env, ...this.accounts.envForSync('claude') });
        },
        codexAccountEnv: () => {
          const ov = this.accounts.envForSync('codex');
          return ov.CODEX_HOME ? { env: { ...process.env, ...ov }, extraArgs: ['-c', 'cli_auth_credentials_store="file"'] } : {};
        },
        sleepThreshold: (id) => this.sleepOf(id)?.thresholdInfo() ?? null,
        // T-251: its `agy models` is the board's list of Antigravity's models too — one run serves both
        onAgyModels: (out) => this.agyModels?.offer(out),
        // T-363: plan changed in limits and automatic refresh failed — invalidate 30-min cache so next read retries sooner
        onAgyPlanModelsFailed: () => this.agyModels?.invalidate(),
      });
    // the numbers the sessions on Codex read for their sleep are the main gauge's too (T-241): no second request
    this.codexLimits.onRead((r) => {
      this.helpers.noteCodexLimits(r);
      this.accounts.noteCodexLimits(null, r);
    });
    this.helpers.onAgyLimits((l) => {
      const plan = this.helpers.list().find((h) => h.id === 'antigravity')?.plan || undefined;
      this.accounts.noteAgyLimits(null, l, plan);
    });
    // the sessions on Antigravity spend Google's quota of their login (T-252): the gate reads it through the registry —
    // one read for the main gauge, the second opinion and the sleep — while Antigravity is active on the board or runs a session
    this.agyLimits = new AgyLimits({
      source: { read: (mode) => this.helpers.agyLimitsFor(mode), onRead: (fn) => this.helpers.onAgyLimits(fn) },
      wanted: () =>
        this.limitAgents().has('antigravity') ||
        this.sessions.list().some((i) => i.agent === 'antigravity' && this.pty.isLive(i.session_id)),
      log: this.log,
    });
    this.registerSleep('antigravity', this.agyLimits);
    this.voice =
      opts.voice ??
      new VoiceService({
        settingsFile: this.settingsFile,
        log: this.log,
        codexFile: () => codexAuthFile({ ...process.env, ...this.accounts.envForSync('codex') }),
        // T-169, T-418: a lapsed or refused token of the `codex` engine — active Codex account renews its own login
        codexRenew: async () => {
          const activeCodex = this.accounts.store.activeId('codex');
          const srv = activeCodex && this.accounts.envForSync('codex', activeCodex).CODEX_HOME
            ? this.accounts.codexServerFor(activeCodex)
            : this.helpers.codex;
          const r = await srv.request<{ authToken?: unknown }>('getAuthStatus', { includeToken: true, refreshToken: true }, CODEX_RENEW_TIMEOUT_MS);
          return typeof r?.authToken === 'string' && r.authToken ? r.authToken : null;
        },
      });
    loadOrCreateBridgeSecret(this.settingsFile);
    this.providers =
      opts.providers ??
      new ProvidersService({
        settingsFile: this.settingsFile,
        log: this.log,
        // «Пояснить нейронке» ended (T-143) / key pool alerts (T-417): toast on every board + phone notice
        notify: (level, text, tag) => {
          this.toast(level, text);
          this.emit('notice', { tag, body: text, url: '/' });
        },
        onKeyChange: (id) => this.bridge?.agy.invalidateKey(id),
      });
    this.bridge = new Bridge({ settingsFile: this.settingsFile, log: this.log, pool: this.providers.pool });
    // sessions on the OpenAI formats go through this server's translator: its port is known once it listens
    this.providers.useBridge(() => (this.port > 0 ? bridgeBase(this.port) : null));
    this.drafts = new DraftStore(readSettings(this.settingsFile).draft_sync);
    this.update =
      opts.update ??
      new UpdateService({
        settingsFile: this.settingsFile,
        log: this.log,
        changed: (update) => this.broadcast({ type: 'update', update }),
        version: () => packageVersion(),
        live: () => this.pty.liveIds().length,
        keeps: () => this.pty.keepsSessions === true,
        running: () => ({ port: this.port, pid: process.pid, launcherPid: launcherPid(), protocol: PTY_HOST_PROTOCOL, project: this.root ?? '' }),
      });
    this.watchEnabled = opts.watch !== false;
    this.codex = new CodexSessions(this.codexApp());
    this.agents = new AgentRegistry();
    this.agents.register(new CodexDriver(this.codex, this.settingsFile));
    // agy names its conversations itself (T-253): its title is only a fallback of the chat's name (`agyChatTitle`); the
    // driver hands its host on to the sessions (`AgyApp.titled`)
    const agyDriver = new AgyDriver(
      Object.assign(this.agentHost('antigravity'), {
        settingsFile: this.settingsFile,
        titled: (id: string, title: string) => this.agyTitled(id, title),
        onTurnEnded: (id: string, outcome: AgyTurnOutcome) => {
          if (outcome.status === 'interrupted' || outcome.status === 'failed') this.cancelChatClose(id);
          this.subagents.onAgyTurnEnded(id, outcome);
          this.maybeFireQueuedReview(id, outcome.status === 'completed');
          const info = this.sessions.get(id);
          if (info && !info.parent_session) {
            this.peerChat.onTargetTurnEnded(id, outcome);
            this.peerChat.onWatcherIdleForWake(id);
          }
        },
        profilePrompt: (info: SessionInfo) => this.profilePromptOf(info),
        rolesPrompt: (info: SessionInfo) => this.rolesPromptOf(info),
        providerModels: () => providerAgyModels(readProviders(this.settingsFile)),
        agyModelName: (id: string) => agyModelOf(id, this.agyModels.known() ?? [], null)?.name,
        onAgySessionModels: (ids: readonly string[]) => this.noteAgySessionModels(ids),
        resolveOriginalText: (id: string, raw: string, atIso?: string) => this.resolveOriginalText(id, raw, atIso),
      }),
    );
    this.agents.register(agyDriver);
    // T-303: wire Antigravity's local Gemini bridge (`/llm/agy/<sessionId>`) to the live session's token & chosen provider/model
    this.bridge.agy.setResolver((sid) => {
      const s = agyDriver.sessions.get(sid);
      const info = this.sessions.get(sid);
      if (!s || !s.bridgeToken || !info || info.agent !== 'antigravity') return null;
      return { token: s.bridgeToken, provider: info.agy_provider ?? null, model: info.agy_model ?? null, effort: info.agy_effort ?? null };
    });
    this.codexModels =
      opts.codexModels ??
      new CodexModelsService({
        log: this.log,
        version: packageVersion(),
        accountEnv: () => {
          const id = this.accounts.store.activeId('codex') ?? '';
          const ov = this.accounts.envForSync('codex');
          return {
            key: id,
            ...(ov.CODEX_HOME ? { env: { ...process.env, ...ov }, extraArgs: ['-c', 'cli_auth_credentials_store="file"'] } : {}),
          };
        },
      });
    this.agyModels = opts.agyModels ?? new AgyModelsService({ log: this.log });
    // T-363: push updated Antigravity model lists to every open board and keep HelperRegistry in sync
    this.agyModels.onUpdate((own, list) => {
      if (list.ids.length && list.models.length) this.helpers.noteAgyModels(list.ids, list.models);
      this.broadcastAgyModels(own);
    });
    this.originals = new MessageOriginals(path.dirname(this.settingsFile), this.log);
    this.messageFiles = new ChatMessageFiles(undefined, this.log);
    this.pasteFiles = new ChatPasteFiles(undefined, this.log);
    this.attachments = new AttachmentStore(this.settingsFile, this.log);
    const journal = opts.createJournal ?? createJournalChat;
    // a session of a driven agent (T-229, T-249): its chat is told by its driver, not by a journal of Claude Code
    this.chat = new ChatHub({
      createJournal: (o) => this.agents.chatFor(o, (id) => this.sessionInfoForChat(id)) ?? journal(o),
      log: this.log,
      onLiveAgentBind: (parent, childId, toolUse) => this.subagents.onAgentBound(parent, childId, toolUse),
      resolveUserDisplay: (session, items) => this.originals.resolveUserDisplay(session, items),
      resolvePeerUserItem: (session, item) => this.peerChat.projectUserItem(session, item),
      resolveOriginalText: (session, raw, atIso) => this.resolveOriginalText(session, raw, atIso),
      resolveToolFiles: (session, item) => this.attachments.resolveForToolItem(session, item),
    });
    this.subagents = new SubagentManager(this);
    this.peerChat = new PeerChatManager({
      settingsFile: this.settingsFile,
      log: this.log,
      toast: (level, message) => this.toast(level, message),
      root: () => this.root,
      projectName: (root) => this.projects.name(root),
      resolveSession: (id) => this.sessions.resolve(id),
      getSession: (id) => this.sessions.get(id),
      sessionRoot: (id) => this.sessions.rootOf(id),
      listSessionsEverywhere: () => {
        const out: Array<{ info: SessionInfo; root: string | null }> = [];
        const seen = new Set<string>();
        for (const info of this.sessions.list()) {
          seen.add(info.session_id);
          out.push({ info, root: this.sessions.rootOf(info.session_id) ?? this.root });
        }
        for (const { info, root } of this.sessions.away()) {
          if (seen.has(info.session_id)) continue;
          seen.add(info.session_id);
          out.push({ info, root });
        }
        return out;
      },
      findTaskSession: (root, taskId, includeEnded = false) => {
        const live = this.taskReviewSession(root, taskId);
        if (live) return live;
        if (!includeEnded) return null;
        const all = this.sessions.listAllIn(root).filter((s) => s.task === taskId && !s.parent_session);
        all.sort((a, b) => b.updated.localeCompare(a.updated));
        return all[0] ?? null;
      },
      effectiveTask: (root, taskId) => (TASK_ID_RE.test(taskId) ? loadTask(root, taskId, worktreeRoots(root)) : null),
      taskCwd: (root, taskId) => taskCwdIn(root, taskId),
      isLive: (id) => this.pty.isLive(id),
      isSessionBusy: (info) =>
        info.state === 'starting' ||
        info.state === 'running' ||
        info.state === 'background' ||
        info.state === 'limit' ||
        info.state === 'needs_input' ||
        this.agents.of(info)?.busy(info.session_id) === true ||
        this.input.busy(info.session_id),
      // Exclude `background` so the peer-watch overlay itself never deadlocks silent wake delivery (T-429).
      isWatcherBusyForWake: (info) =>
        info.state === 'starting' ||
        info.state === 'running' ||
        info.state === 'limit' ||
        info.state === 'needs_input' ||
        this.agents.of(info)?.busy(info.session_id) === true ||
        this.input.busy(info.session_id),
      hasOpenAsk: (info) => this.hasOpenInteractiveAsk(info) || this.chatWaits.has(info.session_id) || this.permWaits.has(info.session_id),
      isReadOnly: (id) => this.subagents.isReadOnly(id),
      hasActiveReview: (root, taskId) => this.reviews.hasActiveOrQueued(root, taskId),
      hasWatchedReview: (watcherId) => this.reviews.hasWatchedReview(watcherId),
      wakeIdleSession: (id) => this.wakeIdleSession(id, { waitReady: true }),
      openChatHistory: (id) => {
        this.openChat(id);
      },
      chatItems: (id) => this.chat.composedItems(id),
      deliverPeerMessage: (targetId, envelope) => this.deliverPeerMessage(targetId, envelope),
      requestTaskClose: (root, taskId, flags, prompt) => this.merges.requestClose(root, taskId, flags, prompt),
      deliverSystemWake: (watcherId, envelope) => this.deliverSystemWake(watcherId, envelope),
      deliverClaudePeerWake: (watcherId, envelope) => this.deliverClaudePeerWake(watcherId, envelope),
      syncSessionOverlay: (sessionId) => this.syncParentSubagentState(sessionId),
      noteActivity: (sessionId) => this.noteActivity(sessionId),
      isClosing: () => this.stopping,
    });
    this.mcp = new QedMcpBridge(this);
    this.chat.on('asks', (id) => this.withChat('вопрос', () => this.onChatAsks(id)));
    this.chat.on('interrupted', (id, at) => this.withChat('остановка хода', () => this.onChatInterrupted(id, at)));
    this.chat.on('progress', (id, at) => this.withChat('ход после окна', () => this.onChatProgress(id, at)));
    // Esc before Claude answered: the message went back into Claude Code's input — no note, no hook says Claude stopped
    this.chat.on('returned', (id, at) => this.withChat('остановка хода', () => this.onChatInterrupted(id, at)));
    this.input = new ChatInput((id, data) => this.pty.write(id, data), undefined, this.log);
    this.images = new ChatImages(opts.imageDir, undefined, this.log);
    this.uploads = new ChatUploads(undefined, this.log);
    this.reviews = new ReviewService({
      log: this.log,
      root: () => this.root,
      effectiveTask: (id) => this.effectiveTask(id),
      taskIn: (root, id) => (TASK_ID_RE.test(id) ? loadTask(root, id, worktreeRoots(root)) : null),
      taskCwd: (root, id) => taskCwdIn(root, id),
      defaultAgents: () => this.helpers.defaultReviewAgents(),
      checkAgent: (id) => this.helpers.reviewCheck(id),
      sessionForTask: (root, task) => this.taskReviewSession(root, task),
      isSessionBusy: (info) =>
        info.state === 'starting' ||
        info.state === 'running' ||
        info.state === 'background' ||
        info.state === 'limit' ||
        info.state === 'needs_input' ||
        this.agents.of(info)?.busy(info.session_id) === true ||
        this.input.busy(info.session_id),
      wakeOrResumeSession: async (root, task) => {
        const asleep = this.sessions.listAllIn(root).find((s) => s.task === task && isIdleAsleep(s));
        if (asleep) return this.wakeIdleSession(asleep.session_id, { waitReady: true });
        if (!this.existingTaskSession(root, task)) return null;
        const opened = await this.openSession({ task, repo: root } as CreateSessionRequest);
        return opened.session;
      },
      startSubagent: (raw) => this.subagents.start(raw),
      waitSubagent: (childId, timeoutMs, parentId) => this.subagents.wait(childId, timeoutMs, undefined, parentId),
      cancelSubagent: (childId, reason) => {
        this.subagents.cancel(childId, reason);
      },
      typeInto: (session, text) => this.typeInto(session, text, { system: true }),
      publishTaskSession: (root, task) => {
        const s = this.taskReviewSession(root, task);
        if (s) this.publish(s);
      },
      resolveAutoWatcher: (root, task, callerSession) =>
        this.peerChat.isWatchingTask(callerSession, root, task)
          ? { watcherSession: this.sessions.resolve(callerSession), deliverToTask: false }
          : null,
      onCompleted: (root, task, outcome, meta) => {
        this.peerChat.onReviewCompleted(root, task, outcome, meta);
      },
      onWatcherStateChanged: (watcherSession) => {
        this.syncParentSubagentState(watcherSession);
      },
      toast: (level, message) => this.toast(level, message),
      notice: (n) => this.emit('notice', n),
    });
    this.merges = new MergeQueue(
      {
        runner: this.runner,
        log: this.log,
        projects: () => this.knownProjects(),
        tasks: (root) => loadTasks(root).tasks,
        task: (root, id) => (TASK_ID_RE.test(id) ? loadTask(root, id) : null),
        taskCwd: (root, id) => taskCwdIn(root, id),
        merging: (root, ids, fn) => this.runMerge(root, ids, fn),
        liveSession: (root, task) => {
          const s = this.sessions.liveForIn(root, task);
          if (!s || s.state === 'starting' || s.state === 'running' || s.state === 'needs_input' || s.state === 'limit') return null;
          return !this.chatInputBlock(s.session_id) && !this.agents.of(s)?.busy(s.session_id) && !this.input.busy(s.session_id) ? s.session_id : null;
        },
        liveSessions: (root, task) => this.sessions.listAllIn(root).filter((s) => s.task === task && isLiveState(s.state)).map((s) => s.session_id),
        hasSession: (root, task) => !!this.existingTaskSession(root, task) || !!this.sessions.liveForIn(root, task),
        type: (session, text) => this.typeInto(session, text, { system: true }),
        openSession: (root, task, prompt) =>
          this.openSession({ task, prompt, repo: root } as CreateSessionRequest).then((r) => {
            this.presence.markSystemInput(r.session.session_id);
            return r;
          }),
        toast: (level, message) => this.toast(level, message),
        projectRef: (root, ref) => this.projectRef(root, ref),
        release: (root, id, from, also) => this.releaseInBackground(root, id, from, also),
        broadcastTask: (root, t) => {
          if (sameRoot(root, this.root)) this.broadcastTask(t);
          else this.awayTaskChanged(root, t.id);
        },
        trustChanged: (root) => {
          if (sameRoot(root, this.root)) this.scheduleState();
          else this.awayProjectChanged(root);
        },
        waitsChanged: (root) => {
          if (sameRoot(root, this.root)) this.scheduleState();
          else this.awayProjectChanged(root);
        },
        settleTask: (root, id) => settleTaskLanded(root, id),
        mergingChanged: (root) => this.broadcastMerging(root),
        notice: (n) => this.emit('notice', n),
        // the QED home, as the chats without a project: a test's settings file keeps its calls next to it
        callsFile: path.join(path.dirname(this.settingsFile), MERGE_CALLS_FILE),
        editorOf: (root, edited) =>
          editorAt(listSessions(root), edited, (s) =>
            s.task ? `сессия ${taskRef(s.task, (TASK_ID_RE.test(s.task) ? loadTask(root, s.task) : null)?.title)}` : `чат «${this.sessions.get(s.session_id)?.chat_title || this.chatTitles.cached(journalFile(root, s.session_id)) || CHAT_UNTITLED}»`,
          ),
        resolveClosePrompt: (root, id, sessionId) => this.peerChat.prepareClosePrompt(root, id, sessionId),
        onCloseDelivered: (root, id) => this.peerChat.clearPendingClose(root, id),
      },
      opts.mergeRetryMs || MERGE_RETRY_MS,
    );
    if (opts.mergeRetryMs !== 0) this.merges.start();
    this.deferred = new DeferredStarts({
      log: this.log,
      projects: () => this.knownProjects(),
      tasks: (root) => loadTasks(root).tasks,
      hasSession: (root, task) => !!this.sessions.liveForIn(root, task),
      trusted: (root, task, at) => isDeferredTrusted(root, task, at),
      openSession: (root, task) =>
        this.openSession({ task, repo: root, timer: true }).then((r) => {
          this.presence.markSystemInput(r.session.session_id);
          return r.status === 201;
        }),
      toast: (level, message) => this.toast(level, message),
      projectRef: (root, ref) => this.projectRef(root, ref),
      notice: (n) => this.emit('notice', n),
    });
    this.idleSleep = new IdleSleepService({
      settings: () => readSettings(this.settingsFile),
      candidates: () =>
        this.sessions
          .liveEverywhere()
          .filter((s) => this.sessions.isOwned(s.session_id) && this.pty.isLive(s.session_id))
          .sort((a, b) => (b.subagent_depth ?? (b.parent_session ? 1 : 0)) - (a.subagent_depth ?? (a.parent_session ? 1 : 0))),
      protectReason: (info) => this.idleProtectReason(info),
      timeoutMs: (info, cfg) => {
        if (info.parent_session) {
          const pState = this.subagentParentState(info.session_id);
          if (pState === 'dead' || pState === 'asleep') return 0;
          if (!cfg.idle_sleep) return null;
          const mainMs = Math.max(1, cfg.idle_sleep_minutes) * 60_000;
          const subMs = this.idleSubagentMs ?? SUBAGENT_IDLE_SLEEP_MINUTES * 60_000;
          return Math.min(subMs, mainMs);
        }
        if (!cfg.idle_sleep) return null;
        return Math.max(1, cfg.idle_sleep_minutes) * 60_000;
      },
      sleep: (info, idleMinutes) => this.sleepIdleSession(info, idleMinutes),
      forceKill: (id) => {
        const info = this.sessions.get(id);
        if (info?.parent_session) this.subagents.prepareIdleSleep(id);
        this.agents.of(info)?.prepareClose?.(id);
        this.pty.kill(id);
      },
      isLive: (id) => this.pty.isLive(id),
      keepRunning: (id) => this.sessions.keepRunning(id),
      log: this.log,
      now: opts.idleNow,
      sweepMs: opts.idleSweepMs,
      exitGraceMs: opts.idleExitGraceMs,
    });
    this.presence = new PresenceService({
      settings: () => readSettings(this.settingsFile),
      settingsFile: this.settingsFile,
      projectName: (root) => this.projects.name(root),
      deviceMeta: (id) => {
        const d = this.remote?.devices.get(id);
        return d ? { name: d.name, os: d.agent?.os } : null;
      },
      counts: (anchoredIds) => {
        let chats = 0;
        let agents = 0;
        for (const id of anchoredIds) {
          const s = this.sessions.get(id);
          if (!s || s.parent_session || !isLiveState(s.state)) continue;
          chats++;
          if (s.state === 'running') agents++;
          agents += this.sessions.childrenOf(id).filter((c) => this.pty.isLive(c.session_id) && isLiveState(c.state)).length;
          const kind = agentOf(s);
          if (kind === 'claude') agents += this.agentRows.running(id);
          else if (kind === 'codex') agents += this.codex.runningAgentCount(id);
        }
        return { chats, agents };
      },
      log: this.log,
      now: opts.presenceNow,
      tickMs: opts.presenceTickMs,
      osMonitor: opts.presenceOsMonitor,
      ipc: opts.presenceIpc,
      detectable: opts.presenceDetectable,
      appIcon: opts.presenceAppIcon,
    });
    this.build = new BuildWatch({ log: this.log, changed: () => this.scheduleState() });
    this.tempClean = new TempCleanService({
      settingsFile: this.settingsFile,
      tmpDir: opts.tempCleanDir,
      stateFile: opts.tempCleanStateFile,
      intervalMs: opts.tempCleanIntervalMs,
      maxAgeMs: opts.tempCleanMaxAgeMs,
      startupDelayMs: opts.tempCleanStartupDelayMs,
      pollMs: opts.tempCleanPollMs,
      pauseMs: opts.tempCleanPauseMs,
      now: opts.tempCleanNow,
      log: this.log,
    });
    this.stats =
      opts.stats ??
      new StatsService({
        paths: opts.statsPaths ?? defaultStatsPaths(path.dirname(this.settingsFile)),
        timeZone: () => readSettings(this.settingsFile).time_zone ?? undefined,
        log: this.log,
      });
    // T-239: the branches of the tasks in work compared every few minutes; a conflict found — a toast, the sessions hear it from the files
    this.overlaps = new OverlapWatch({
      runner: this.runner,
      log: this.log,
      projects: () => this.knownProjects(),
      tasks: (root) => loadTasks(root).tasks,
      toast: (level, message) => this.toast(level, message),
      projectRef: (root, ref) => this.projectRef(root, ref),
      changed: (root) => {
        if (sameRoot(root, this.root)) this.scheduleState();
      },
    });
    // a message of the chat reached Claude Code: its line in the journal (UserPromptSubmit tells it too, `ingestHook`)
    this.chat.on('user', (id, text) => this.input.delivered(id, text));
    this.windows = new WindowWatch({
      screen: (id) => this.pty.screen(id),
      closed: (id, at) => this.withChat('окно закрыто', () => this.onWindowClosed(id, at)),
    });
    // a window of Claude Code closing redraws its screen: the session waiting on one is looked at
    this.pty.on('data', (id: string, chunk: Buffer) => {
      this.windows.poke(id);
      this.onPtyDataReady(id, chunk);
    });
    this.pty.on('exit', (id, code) => this.onPtyExit(id, code));
    this.pty.on('pid', (id, pid) => this.onPtyPid(id, pid));
    this.pty.on('spawn-error', (id, message) => this.onPtySpawnError(id, message));
    this.sessionTimer = setInterval(() => this.checkSessions(), 20_000);
    this.sessionTimer.unref();
    warmupWslCheck();
    const initialSettings = readSettings(this.settingsFile);
    if (initialSettings.disabled_skills?.length) this.syncBuiltinSkills(initialSettings);
  }

  // ---------- messaging ------------------------------------------------------------------------

  private invalidateDiskCache(): void {
    this.diskStateCache = null;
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
      this.invalidateDiskCache();
    }
    this.emit('message', msg);
  }

  /**
   * A board's draft of a session's chat field (T-148, WS `draft`): kept and told to the other boards — the event `draft`
   * (session, text, from): each WS listener sends it to its clients but `from`. Off, a session the server does not know,
   * a text too long or the same — nothing. True when taken.
   */
  setDraft(session: string, text: string, from: unknown, pastes?: readonly DraftPaste[]): boolean {
    const id = this.sessions.resolve(session);
    const list = pastes?.length ? pastes : [];
    if (!this.sessions.get(id) || !this.drafts.set(id, text, list)) return false;
    this.emit('draft', id, text, from, list.length ? list : undefined);
    return true;
  }

  /** `draft_sync` switched (PATCH /api/settings): every board learns it with the drafts there are (none after off). */
  setDraftSync(on: boolean): void {
    if (!this.drafts.setEnabled(on)) return;
    this.broadcast({ type: 'drafts', ...this.drafts.snapshot() });
  }

  /**
   * `disabled_skills` changed (PATCH /api/settings, T-351): syncs `~/.claude/skills/<name>` + `qed-sdvg.md` (when
   * Claude Code has QED installed), drops the cached slash-command list, clears Antigravity's profile cache, and
   * updates Codex's staged skills directory so every new session sees only enabled skills without deleting `skills/`.
   */
  syncBuiltinSkills(settings: BoardSettings): void {
    const disabled = settings.disabled_skills ?? [];
    clearProfileCache();
    this.commands.clear();
    const stageDir = path.join(path.dirname(this.settingsFile), 'codex-skills');
    if (disabled.length) {
      try {
        codexSkillRoots(disabled, { stageDir });
      } catch (e) {
        this.log(`встроенные навыки Codex не синхронизированы: ${(e as Error).message}`);
      }
    }
    try {
      pruneDisabledAgySkills(disabled, { ...process.env, QED_HOME: path.dirname(this.settingsFile) });
    } catch (e) {
      this.log(`встроенные навыки Antigravity не синхронизированы: ${(e as Error).message}`);
    }
    const targetClaudeHome = this.claudeHome ?? (process.env.VITEST ? process.env.QED_CLAUDE_HOME : claudeHomeDir());
    if (targetClaudeHome) {
      try {
        const res = syncClaudeSkills({ claudeHome: targetClaudeHome, disabledSkills: disabled, onlyIfInstalled: true });
        if (res.keptFiles.length) {
          this.log(`встроенные навыки Claude Code: изменённые вручную файлы оставлены как есть (${res.keptFiles.join(', ')})`);
        }
      } catch (e) {
        this.log(`встроенные навыки Claude Code не синхронизированы: ${(e as Error).message}`);
      }
    }
  }

  /** The phone's notifier listens here for calls that are no session's state (T-072, remote/notifier.ts); returns the unsubscribe. */
  onNotice(listener: (n: PushNotice) => void): () => void {
    this.on('notice', listener);
    return () => this.off('notice', listener);
  }

  /**
   * POST /api/notify (T-201, `qed notify`): Claude sends the person a message on the phone, as they asked. Off in the
   * settings (`claude_notify`) → 409. The text is the whole body — the gist at once, nothing to unfold; who sent it
   * goes short into the title (`notifyTitle`): the task's number without its title. A click opens the session's
   * terminal. Every message a tag of its own: none replaces another.
   */
  async claudeMessage(req: NotifyRequest): Promise<NotifyResponse> {
    const text = oneLine(req.text);
    if (!readSettings(this.settingsFile).claude_notify) throw new HttpError(409, { error: NOTIFY_OFF_ERROR } satisfies ErrorResponse);
    if (!this.remote) throw new HttpError(409, { error: 'вход с других устройств не настроен → на ПК: Настройки → Устройства' });
    const id = req.session ? this.sessions.resolve(req.session) : '';
    const info = id ? this.sessions.get(id) : undefined;
    const root = info ? (this.sessions.rootOf(id) ?? '') : (req.repo ?? '');
    const project = root && !sameRoot(root, this.root) ? this.projects.name(root) : '';
    const title = notifyTitle(info ?? null, project);
    const body = text.charAt(0).toUpperCase() + text.slice(1);
    const url = info && this.sessions.isOwned(id) ? `/?open=${encodeURIComponent(id)}` : '/';
    const r = await this.remote.message({ title, body, tag: `msg-${randomUUID()}`, url });
    return { sent: r.sent, devices: r.devices, title, body: r.body, cut: r.cut };
  }

  toast(level: 'info' | 'warn' | 'error', message: string): void {
    this.log(`${TOAST_LOG_LABEL[level]}: ${message}`);
    this.broadcast({ type: 'toast', level, message });
  }

  /** «T-002 «Кэш ответов API»» for texts a person reads; a dangling id stays a bare number. */
  taskRef(id: string): string {
    return taskRef(id, this.effectiveTask(id)?.title);
  }

  broadcastTask(task: Task, force = false): void {
    const json = JSON.stringify(task);
    if (!force && this.lastTaskJson.get(task.id) === json) return;
    this.lastTaskJson.set(task.id, json);
    // the boards have it so from the last full state (T-208): a worktree being filled brings an event per card copy — a
    // whole card each, ~200 of them to every board, the phone's among them
    if (!force && this.toldTaskJson.get(task.id) === json) return;
    this.toldTaskJson.set(task.id, json);
    this.broadcast({ type: 'task', task });
  }

  /**
   * A record's summary to every board — unless the boards have it so already (the last full state or `record`): a
   * worktree being filled brings an event per record copy, the effective record is the main checkout's and the same,
   * and every `record` makes the board load its graph of records again (T-208). `force` — told anyway (an answer to a click).
   */
  broadcastRecord(summary: RecordSummary, force = false): void {
    const json = JSON.stringify(summary);
    if (!force && this.lastRecordJson.get(summary.id) === json) return;
    this.lastRecordJson.set(summary.id, json);
    this.broadcast({ type: 'record', record: summary });
  }

  /** Full state; the WS layer rebuilds it with record nodes for clients that asked for them (`?records=1`). */
  broadcastState(): void {
    // the state now carries whatever a pending one was asked for
    this.cancelScheduledState();
    this.invalidateDiskCache();
    const { state, tasks } = this.stateOf(false);
    // what every board has now: a `task` or `record` of the same card or summary would tell them nothing — the whole
    // card, the body the state cut too (T-227): an event of an unchanged closed card sends no `task` with its body
    this.toldTaskJson.clear();
    for (const t of tasks) this.toldTaskJson.set(t.id, JSON.stringify(t));
    this.lastRecordJson.clear();
    for (const r of state.records) this.lastRecordJson.set(r.id, JSON.stringify(r));
    this.broadcast({ type: 'state', state });
  }

  /**
   * A full state soon, one for a burst of asks (T-080): `STATE_SETTLE_MS` after the last ask, never later than
   * `STATE_MAX_WAIT_MS` after the first. The end of `qed done` deletes the task's worktree — a hundred cards and records
   * in 0.1–0.2 s, a file event each: a state per event was 65 states of 0.6 MB to every board, the server stood ~0.7 s
   * and a phone parsed 40 MB. `afterMs` — not before this much from now (a worktree being filled by git).
   */
  scheduleState(afterMs = STATE_SETTLE_MS): void {
    this.invalidateDiskCache();
    const now = Date.now();
    if (!this.stateTimer) this.stateFirst = now;
    const due = Math.min(Math.max(now + afterMs, this.stateDue), this.stateFirst + Math.max(STATE_MAX_WAIT_MS, afterMs));
    if (this.stateTimer && due === this.stateDue) return;
    if (this.stateTimer) clearTimeout(this.stateTimer);
    this.stateDue = due;
    this.stateTimer = setTimeout(() => {
      this.stateTimer = null;
      try {
        this.broadcastState();
      } catch (e) {
        this.log(`состояние не разослано: ${(e as Error).message}`);
      }
    }, Math.max(0, due - now));
    this.stateTimer.unref?.();
  }

  private cancelScheduledState(): void {
    if (this.stateTimer) clearTimeout(this.stateTimer);
    this.stateTimer = null;
    this.stateDue = 0;
  }

  /**
   * A session changed: the open project's goes as `session`, a terminal of another project as `away` (T-030) — the board
   * counts it in «Ждут тебя» and «(N) QED» without mixing it into its cards (task ids repeat across projects). A session
   * of another project the server did not open (none is kept: `dropUnowned`) goes nowhere.
   */
  publish(info: SessionInfo): void {
    const id = info.session_id;
    if (info.parent_session) {
      this.trackNeeds(info);
      this.subagents.onSessionChanged(info);
      if (this.sessions.belongs(id)) this.broadcast({ type: 'session', session: this.subagents.sessionView(info) });
      if (info.state === 'running' || info.state === 'background') this.sleepOf(agentOf(info))?.checkLoad();
      return;
    }
    const wasBg = info.state === 'background';
    if (this.applySubagentOverlay(info) && this.sessions.isOwned(id)) this.persistSession(info);
    if (info.state !== 'background' && info.background_kinds) delete info.background_kinds;
    this.syncClosing(info);
    this.syncReview(info);
    this.trackNeeds(info);
    if (this.sessions.belongs(id)) this.broadcast({ type: 'session', session: info });
    else if (this.sessions.isOwned(id)) {
      const root = this.sessions.rootOf(id);
      if (root) {
        this.broadcast({ type: 'away', session: this.awayOf(info, root) });
        this.ensureAwayClosePoll();
      }
    }
    if (wasBg && info.state === 'waiting' && info.task) {
      const root = this.sessions.rootOf(id) ?? this.root;
      if (root) this.reviews.onTurnEnded(root, info.task, id, info, true);
    }
    if (wasBg && info.state === 'waiting' && !info.parent_session) {
      this.peerChat.onTargetTurnEnded(id, { status: 'completed', answer: info.last_message });
      this.peerChat.onWatcherIdleForWake(id);
    }
    if (!info.parent_session && info.state === 'needs_input') {
      this.peerChat.onTargetNeedsInput(id, info.permission?.title || info.last_ask);
    } else if (!info.parent_session && info.state === 'limit') {
      this.peerChat.onTargetLimitSleep(id, info.asleep);
    }
    if (info.move || this.moveTimers.has(id)) this.pokeMove(id);
    if (this.pendingChatCloses.has(id)) this.pokeChatClose(id);
    if (info.state === 'running' || info.state === 'background') this.sleepOf(agentOf(info))?.checkLoad();
    this.presence.onSessionStateChanged({
      info,
      repoRoot: this.sessions.rootOf(id) ?? null,
      hasSchedule: this.sessionCrons.has(id),
    });
    this.helpers.mainAgentChanged(true);
  }

  private hasOpenInteractiveAsk(info: SessionInfo): boolean {
    const id = info.session_id;
    return this.chat.asks.ofSession(id).length > 0 || this.agents.of(info)?.hasOpenAsk?.(id) === true;
  }

  private recordOwnBackground(info: SessionInfo): void {
    const id = info.session_id;
    if (info.parent_session) return;
    if (info.state === 'background') this.ownBackground.set(id, info.background_kinds?.length ? [...info.background_kinds] : []);
    else this.ownBackground.delete(id);
  }

  /**
   * Overlays running QED child subagents and pending event-driven mailbox wakes onto a parent session's `waiting`/`background` state (T-337, T-391):
   * keeps the parent in `background` («ждёт субагентов») while any direct QED child subagent is running OR a wake batch
   * is queued/delivering (eliminates false «ждёт тебя» pushes and early second-opinion starts in the gap before wake),
   * and restores its own state once done.
   */
  private applySubagentOverlay(info: SessionInfo): boolean {
    const id = info.session_id;
    if (info.parent_session) return false;
    const subagentRunning = !this.stopping && (this.subagents.runningCount(id) > 0 || this.subagents.hasPendingWake(id));
    const peerWaiting =
      !this.stopping &&
      (this.peerChat.hasPendingWake(id) || (this.peerChat.activeWatchCount(id) > 0 && !asksPerson(info.last_ask)));
    const childNeeds = !this.stopping && this.subagents.needsInputCount(id) > 0;
    const interactive = this.hasOpenInteractiveAsk(info);
    if ((subagentRunning || peerWaiting) && !childNeeds && !interactive && (info.state === 'waiting' || info.state === 'background')) {
      const own = this.ownBackground.get(id);
      const next = own?.length ? [...own] : [];
      if (subagentRunning && !next.includes('subagent')) next.push('subagent');
      if (peerWaiting && !next.includes(BACKGROUND_PEER)) next.push(BACKGROUND_PEER);
      const changed =
        info.state !== 'background' ||
        !info.background_kinds ||
        info.background_kinds.length !== next.length ||
        info.background_kinds.some((k, i) => k !== next[i]);
      this.subagentHeldBg.add(id);
      info.state = 'background';
      info.background_kinds = next;
      return changed;
    }
    if (this.subagentHeldBg.has(id)) {
      this.subagentHeldBg.delete(id);
      if (info.state === 'background') {
        if (this.ownBackground.has(id)) {
          const own = this.ownBackground.get(id)!;
          const prev = info.background_kinds ?? [];
          const changed = prev.length !== own.length || prev.some((k, i) => k !== own[i]);
          if (own.length) info.background_kinds = [...own];
          else delete info.background_kinds;
          return changed;
        }
        info.state = 'waiting';
        delete info.background_kinds;
        return true;
      }
    }
    return false;
  }

  /** Reconciles a parent session's `waiting` ↔ `background` state when its QED child subagents start or end (T-337). */
  syncParentSubagentState(parentId: string): void {
    const owner = this.sessions.resolve(parentId);
    const info = this.sessions.get(owner);
    if (!info || this.stopping || !isLiveState(info.state)) return;
    if (info.parent_session) {
      if (info.state === 'waiting' && this.sessions.belongs(owner)) this.broadcast({ type: 'session', session: this.subagents.sessionView(info) });
      return;
    }
    if (this.sessions.isOwned(owner) && (info.exit_code !== undefined || !this.pty.isLive(owner))) return;
    const changed = this.applySubagentOverlay(info);
    if (!changed) return;
    if (this.sessions.isOwned(owner)) this.persistSession(info);
    this.publish(info);
  }

  /** Active sessions and running subagents spending `agent`'s subscription limit across all projects (T-273, per-account T-418). */
  sleepLoad(agent: AgentKind, accountId?: string | null): SleepLoad {
    const activeId = this.accounts?.store.activeId(agent) ?? null;
    const targetAcc = accountId ?? activeId;
    let sessions = 0;
    let subagents = 0;
    for (const s of this.sessions.liveEverywhere()) {
      if (agentOf(s) !== agent) continue;
      if (targetAcc && s.account_id && s.account_id !== targetAcc) continue;
      if (agent === 'claude' && this.onProvider(s.session_id)) continue;
      if (agent === 'codex' && s.codex_provider) continue;
      if (agent === 'antigravity' && this.agyLimits.spends(s) === false) continue;
      if (s.state === 'running') sessions++;
      const ownKinds = this.subagentHeldBg.has(s.session_id) ? this.ownBackground.get(s.session_id) : s.background_kinds;
      if (agent === 'claude') {
        let sub = this.agentRows.running(s.session_id);
        if (sub === 0 && s.state === 'background' && hasAgentBackground(ownKinds)) sub = 1;
        subagents += sub;
      } else if (agent === 'codex') {
        subagents += this.codex.runningAgentCount(s.session_id);
      } else if (s.state === 'background' && hasAgentBackground(ownKinds)) {
        subagents += 1;
      }
    }
    return { sessions, subagents };
  }

  /** Agents whose limits the board may show in the header or beside it (T-261): main, launch rules, fixed header, live sessions. */
  private limitAgents(): Set<AgentKind> {
    const s = readSettings(this.settingsFile);
    const out = new Set<AgentKind>([s.chat_agent]);
    for (const key of LAUNCH_AGENT_SETTINGS) if (s[key]) out.add(s[key]);
    if (!s.limits_dynamic && s.limits_agent) out.add(s.limits_agent);
    for (const x of this.sessions.list()) if (isLiveState(x.state)) out.add(agentOf(x));
    for (const { info } of this.sessions.away()) if (isLiveState(info.state)) out.add(agentOf(info));
    return out;
  }

  /**
   * A chat whose move waits for Claude (`SessionInfo.move`, T-205) changed: ended — it moves at once; waits for the
   * person (or starts) — it goes over once that lasted MOVE_SETTLE_MS (`goMove` checks again that nothing holds it);
   * works, asks, waits for the background work — it waits on, and the wait starts anew at the next stop.
   */
  pokeMove(id: string): void {
    const info = this.sessions.get(id);
    const sid = info?.session_id ?? id;
    const st = info?.state;
    const settles = st === 'waiting' || st === 'limit' || st === 'starting';
    const at = !info?.move ? null : !isLiveState(st!) ? 0 : settles ? this.moveSettleMs : null;
    const timer = this.moveTimers.get(sid);
    if (at === null || (timer && at > 0)) {
      if (at === null && timer) {
        clearTimeout(timer);
        this.moveTimers.delete(sid);
      }
      return;
    }
    if (timer) clearTimeout(timer);
    const t = setTimeout(() => {
      if (this.moveTimers.get(sid) !== t) return;
      this.moveTimers.delete(sid);
      try {
        goMove(this, sid);
      } catch (e) {
        this.log(`чат ${sid}: перенос не удался — ${(e as Error).message}`);
      }
    }, at);
    t.unref?.();
    this.moveTimers.set(sid, t);
  }

  /** The Claude Code of the pty `id` is being replaced now (`restartPty`): the old one closing, or the new one not started yet. */
  restarting(id: string): boolean {
    return this.restarts.has(id) || this.restartWaits.has(id);
  }

  /**
   * Since when the session is `needs_input` (`needsSince`) and what it was before (`needsFrom`): set when it gets
   * there, gone when it leaves; its screen is watched for the window to close meanwhile (`windows`).
   */
  private trackNeeds(info: SessionInfo): void {
    const id = info.session_id;
    // how long it is in its state (T-180): from the first message of the state on; one never sent — `updated`
    if (this.shownState.get(id)?.state !== info.state || !info.state_since) info.state_since = nowIso();
    if (info.state !== 'needs_input') {
      this.needsSince.delete(id);
      this.needsFrom.delete(id);
      this.windows.forget(id);
    } else if (!this.needsSince.has(id)) {
      this.needsSince.set(id, Date.now());
      const before = this.shownState.get(id);
      if (before) this.needsFrom.set(id, before);
      if (this.sessions.isOwned(id) && !isDrivenAgent(info.agent)) this.windows.watch(id);
    }
    this.shownState.set(id, { state: info.state, ...(info.background_kinds && { background_kinds: [...info.background_kinds] }) });
  }

  /**
   * The state of a session whose window was answered (T-126): it waited for its background work or for the person
   * before the window (an agent's window, Claude idle) — it waits so again; otherwise Claude works on.
   */
  private afterWindow(info: SessionInfo): void {
    const from = this.needsFrom.get(info.session_id);
    if (from?.state === 'background' || from?.state === 'waiting') {
      info.state = from.state;
      if (from.background_kinds?.length) info.background_kinds = [...from.background_kinds];
    } else info.state = 'running';
  }

  /** The other projects' live terminals with their project and task title (`AppState.away`), oldest first. */
  awayList(): AwaySession[] {
    return this.sessions.away().map(({ info, root }) => this.awayOf(info, root));
  }

  /** Runtime-only closing-turn state for `SessionInfo.closing` (T-378); never persisted to disk. */
  private closingOf(info: Pick<SessionInfo, 'session_id' | 'task' | 'parent_session'>): SessionClosing | undefined {
    if (info.parent_session || !info.task) return undefined;
    const id = info.session_id;
    if (this.closingInBackground.has(id)) return 'bg';
    if (this.stoppedClosingTurns.has(id)) return 'turn';
    const start = this.turnStartStatus.get(id);
    if (start === 'doing' || start === RELEASE_TURN) return 'turn';
    return undefined;
  }

  private syncClosing(info: SessionInfo): void {
    const closing = this.closingOf(info);
    if (closing) info.closing = closing;
    else delete info.closing;
  }

  /** Combined active merges for `root`: external CLI `merging.json` + in-memory `MergeQueue` + manual `patchTask('done')` (T-378). */
  activeMergesOf(root: string): ActiveMergeEntry[] {
    const byTask = new Map<string, string>();
    const add = (task: string, started: string) => {
      const cur = byTask.get(task);
      if (!cur || started < cur) byTask.set(task, started);
    };
    const file = readActiveMerge(root);
    if (file) for (const t of file.tasks) add(t, file.started);
    for (const e of this.merges.activeIn(root)) add(e.task, e.started);
    const key = rootKey(root);
    for (const m of this.manualMerges.values()) if (rootKey(m.root) === key) add(m.entry.task, m.entry.started);
    return [...byTask.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([task, started]) => ({ task, started }));
  }

  private broadcastMerging(root: string): void {
    if (this.stopping) return;
    if (sameRoot(root, this.root)) {
      const tasks = this.activeMergesOf(root);
      const json = JSON.stringify(tasks);
      if (json === this.lastMergingJson) return;
      this.lastMergingJson = json;
      this.broadcast({ type: 'merging', tasks });
    } else {
      this.awayProjectChanged(root);
      this.ensureAwayClosePoll();
    }
  }

  private setManualMerge(root: string, id: string, active: boolean): void {
    const key = this.linkKey(root, id);
    if (active) {
      if (!this.manualMerges.has(key)) this.manualMerges.set(key, { root, entry: { task: id, started: nowIso() } });
    } else if (!this.manualMerges.delete(key)) return;
    this.broadcastMerging(root);
  }

  /** Latest release for `(root, task)` merging synchronous `pendingReleases` with `.qed/release/<task>.json` (T-378). */
  private effectiveRelease(root: string, task: string): ReleaseRun | null {
    const key = this.linkKey(root, task);
    const pending = this.pendingReleases.get(key);
    const disk = TASK_ID_RE.test(task) ? readRelease(root, task) : null;
    if (pending) {
      if (disk && (disk.status === 'running' || (disk.started && disk.started >= pending.started))) {
        if (disk.status !== 'running') this.pendingReleases.delete(key);
        return disk;
      }
      return pending;
    }
    return disk;
  }

  /** Cached `release.mode` of `root`'s `.qed/config.yaml` (mtime-validated, T-378). */
  private releaseModeOf(root: string): ReleaseMode {
    if (sameRoot(root, this.root)) return this.config.release.mode;
    const key = rootKey(root);
    let mtimeMs = -1;
    try {
      mtimeMs = fs.statSync(configPath(root)).mtimeMs;
    } catch {
      /* missing config → unset */
    }
    const cached = this.releaseModes.get(key);
    if (cached && cached.mtimeMs === mtimeMs) return cached.mode;
    let mode: ReleaseMode = 'unset';
    try {
      mode = loadConfig(root).release.mode;
    } catch {
      /* invalid config → unset */
    }
    this.releaseModes.set(key, { mtimeMs, mode });
    return mode;
  }

  private taskReviewSession(root: string, task: string): SessionInfo | null {
    return this.sessions.liveForIn(root, task) ?? this.sessions.listAllIn(root).find((s) => s.task === task && isIdleAsleep(s)) ?? null;
  }

  private syncReview(info: SessionInfo): void {
    if (info.parent_session || !info.task) {
      delete info.review;
      return;
    }
    const root = this.sessions.rootOf(info.session_id) ?? this.root;
    const rev = root ? this.reviews.stateOf(root, info.task) : undefined;
    if (rev) info.review = rev;
    else delete info.review;
  }

  private maybeFireQueuedReview(sessionId: string, completed: boolean): void {
    const info = this.sessions.get(sessionId);
    if (!info || info.parent_session || !info.task) return;
    const root = this.sessions.rootOf(sessionId) ?? this.root;
    if (root) this.reviews.onTurnEnded(root, info.task, sessionId, info, completed);
  }

  /**
   * A copy of `info` with its project, its task's title, kind, status/merge, queue obstacle, active merge, latest
   * release and release mode (T-180, T-365, T-378): the App keeps mutating `info` in place.
   */
  private awayOf(info: SessionInfo, root: string): AwaySession {
    this.syncClosing(info);
    this.syncReview(info);
    const card = info.task ? this.cardIn(root, info.task) : null;
    const out: AwaySession = { ...info, repo: root, repo_name: this.projects.name(root), title: card?.title ?? '' };
    if (card?.kind === 'analysis') out.kind = 'analysis';
    if (card?.status) out.task_status = card.status;
    if (card?.merge && card.merge !== 'none') out.merge = card.merge;
    if (info.task && isLiveState(info.state)) {
      const mergeWait = this.merges.waitsOf(root).find((w) => w.task === info.task);
      if (mergeWait) out.merge_wait = mergeWait;
      const activeMerge = this.activeMergesOf(root).find((m) => m.task === info.task);
      if (activeMerge) {
        out.merging = true;
        out.merging_since = activeMerge.started;
      }
      const release = this.effectiveRelease(root, info.task);
      if (release) out.release = release;
      out.release_mode = this.releaseModeOf(root);
    }
    return out;
  }

  /**
   * Lightweight poll (350 ms) for away projects that have an actively closing/merging/releasing session (T-378), since
   * chokidar watches only the open project. Stops itself as soon as no away session is in a closing/merge/release phase.
   */
  private ensureAwayClosePoll(): void {
    if (this.stopping || this.awayCloseTimer) return;
    const watched = this.awayClosingSessions();
    if (!watched.length) return;
    this.awayCloseTimer = setInterval(() => {
      if (this.stopping) {
        this.stopAwayClosePoll();
        return;
      }
      const cur = this.awayClosingSessions();
      if (!cur.length) {
        this.stopAwayClosePoll();
        return;
      }
      const liveIds = new Set<string>();
      for (const { info, root } of cur) {
        liveIds.add(info.session_id);
        const task = info.task!;
        const card = this.cardIn(root, task);
        const merge = this.activeMergesOf(root).find((m) => m.task === task);
        const rel = this.effectiveRelease(root, task);
        const sig = `${card?.status ?? ''}|${card?.merge ?? ''}|${merge?.started ?? ''}|${rel?.status ?? ''}|${rel?.started ?? ''}|${rel?.ended ?? ''}`;
        const prev = this.awayCloseSig.get(info.session_id);
        this.awayCloseSig.set(info.session_id, sig);
        if (prev !== undefined && prev !== sig) {
          this.publish(info);
          if (card?.status === 'done' && (!card.merge || card.merge === 'none') && rel?.status !== 'running' && rel?.status !== 'failed') {
            this.endClosedSession(info);
          }
        }
      }
      for (const k of [...this.awayCloseSig.keys()]) if (!liveIds.has(k)) this.awayCloseSig.delete(k);
    }, 350);
    this.awayCloseTimer.unref?.();
  }

  private stopAwayClosePoll(): void {
    if (this.awayCloseTimer) clearInterval(this.awayCloseTimer);
    this.awayCloseTimer = null;
    this.awayCloseSig.clear();
  }

  private awayClosingSessions(): Array<{ info: SessionInfo; root: string }> {
    const out: Array<{ info: SessionInfo; root: string }> = [];
    for (const item of this.sessions.away()) {
      const { info, root } = item;
      if (!info.task || !isLiveState(info.state)) continue;
      if (
        this.closingOf(info) ||
        this.activeMergesOf(root).some((m) => m.task === info.task) ||
        this.effectiveRelease(root, info.task)?.status === 'running' ||
        this.cardIn(root, info.task).merge === 'waiting'
      ) {
        out.push(item);
      }
    }
    return out;
  }

  /**
   * A task of another project changed — its second opinion (T-180), card (T-196), merge state or release (T-365);
   * the watcher follows the open project's files only: its live sessions go out again as `away` — the board and the phone
   * stop or start calling with it, its row gets its title, «А» and merge/release state without waiting for the next event.
   */
  private awayTaskChanged(root: string, task: string): void {
    for (const { info, root: r } of this.sessions.away()) if (info.task === task && sameRoot(r, root) && isLiveState(info.state)) this.publish(info);
  }

  /** Merge queue obstacles or trust changed for another project (T-365): re-publish its live away sessions. */
  private awayProjectChanged(root: string): void {
    for (const { info, root: r } of this.sessions.away()) if (sameRoot(r, root) && isLiveState(info.state)) this.publish(info);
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

  /**
   * The title, kind, status and merge state a session's task has in `root`: what is kept (`titles`) while its card is as
   * it was (unless transiently `pending` while `copyLanded` checks git), else read again. Title '' — no such card.
   */
  private cardIn(root: string, task: string): { title: string; kind: TaskKind; status?: TaskStatus; merge?: MergeState } {
    // looked at before the read: a card written between the two is read again at the next look, never kept as read
    const sig = this.cardSig(root, task);
    const kept = this.titles.get(this.linkKey(root, task));
    if (kept && sig !== null && kept.sig === sig && kept.merge !== 'pending') return kept;
    const onLanded = () => {
      if (this.stopping) return;
      this.titles.delete(this.linkKey(root, task));
      this.awayTaskChanged(root, task);
    };
    return this.keepCard(root, task, TASK_ID_RE.test(task) ? loadTask(root, task, worktreeRoots(root), undefined, onLanded) : null, sig);
  }

  /** What `titles` keeps of a card read with `sig` (`cardSig` from before the read). */
  private keepCard(
    root: string,
    task: string,
    card: Pick<Task, 'title' | 'kind' | 'status' | 'merge'> | null,
    sig: string | null,
  ): { title: string; kind: TaskKind; status?: TaskStatus; merge?: MergeState } {
    const got = {
      title: card?.title ?? '',
      kind: card?.kind === 'analysis' ? ('analysis' as const) : ('task' as const),
      ...(card ? { status: card.status, merge: card.merge } : {}),
      sig,
    };
    this.titles.set(this.linkKey(root, task), got);
    return got;
  }

  /**
   * The time and size of the task's card in the main checkout and in the task's worktree — where its card gets written
   * (`loadTask` lets a newer copy of another task's worktree win too: that one writing this card is not followed). One of
   * them changed — the kept title and kind are old. null — a file that cannot be looked at: the card is read each time.
   */
  private cardSig(root: string, task: string): string | null {
    if (!TASK_ID_RE.test(task)) return '';
    try {
      return [taskPath(root, task), taskPath(worktreePath(root, task), task)]
        .map((file) => {
          const st = fs.statSync(file, { throwIfNoEntry: false });
          return st ? `${st.mtimeMs}:${st.size}` : '-';
        })
        .join('|');
    } catch {
      return null;
    }
  }

  /**
   * Every project the server knows (T-161): the open one, the recent and pinned ones of the project menu, those with live
   * sessions — the merge queue goes over all of them, not only the one the board shows. Folders without `.qed/config.yaml` — no.
   */
  knownProjects(): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    const add = (root: string | null | undefined) => {
      if (!root || seen.has(rootKey(root))) return;
      seen.add(rootKey(root));
      if (isProject(root)) out.push(root);
    };
    add(this.root);
    for (const r of usableRecent(this.recentFile)) add(r);
    for (const r of this.projects.get().pinned) add(r);
    for (const { root } of this.sessions.away()) add(root);
    for (const r of this.serverRestart?.projects() ?? []) add(r);
    return out;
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
  private mergeMutexFor(root: string): Mutex {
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

  /**
   * git refuses a repo whose folder another Windows account owns (made by a program run as administrator): the board saw
   * no git there — «папка не репозиторий git» on connecting, every task in the main folder. Only with explicit opt-in it goes to the
   * user's `safe.directory`, as git's own message advises (`refusedRepo`), and the person is told. Never throws; a
   * parallel call joins the running check.
   */
  trustGit(root: string): Promise<void> {
    const key = rootKey(root);
    let check = this.gitTrust.get(key);
    if (!check) {
      check = this.checkGitTrust(root).then((settled) => {
        if (!settled) this.gitTrust.delete(key);
      });
      this.gitTrust.set(key, check);
    }
    return check;
  }

  /** true — git need not be asked again: it works here, the folder is no repo, or it was just trusted */
  private async checkGitTrust(root: string): Promise<boolean> {
    const r = await gitAsync(['rev-parse', '--is-inside-work-tree'], root);
    const refused = refusedRepo(r.stderr);
    if (!refused) return r.code !== -1;
    const name = path.basename(root);
    // only the opened folder itself (T-185): a repo above it is another account's choice, not the person's
    if (!trustableRepo(refused, root)) {
      this.toast('warn', `${name}: git не работает — папка ${refused} выше проекта принадлежит другой учётной записи Windows; QED не добавляет родительскую папку в доверенные → если это твоя папка, внеси её в доверенные git (git config --global --add safe.directory ${refused})`);
      return false;
    }
    if (readSettings(this.settingsFile).git_trust_directories && (await gitAsync(trustArgs(refused), root)).code === 0) {
      this.toast('info', `${name}: QED внёс папку в доверенные git — она принадлежит другой учётной записи Windows, и git в ней не работал`);
      return true;
    }
    this.toast('warn', `${name}: git не работает — папка принадлежит другой учётной записи Windows → внеси её в доверенные git (git config --global --add safe.directory ${refused})`);
    return false;
  }

  // ---------- repo ----------------------------------------------------------------------------

  /** The ports a browser page of the board may come from (Origin, T-185): this server's, vite's under `--dev`. */
  originPorts(): number[] {
    return this.dev ? [this.port, DEV_UI_PORT] : [this.port];
  }

  requireRoot(): string {
    if (!this.root) throw new HttpError(400, { error: 'проект не выбран — открой папку проекта' });
    return this.root;
  }

  /** Switches the active repo. Throws HttpError(400, code 'no-qed') when `.qed/config.yaml` is missing. */
  async setRepo(dir: string): Promise<void> {
    const root = path.resolve(dir);
    if (!isProject(root))
      throw new HttpError(400, { error: `папка не подключена к QED: внутри нет .qed/config.yaml — ${root}`, code: 'no-qed' } satisfies ErrorResponse);
    // before the services that ask git: a refused repo would give them nothing
    await this.trustGit(root);
    if (this.watcher) {
      const w = this.watcher;
      this.watcher = null;
      await w.close();
    }
    this.noteLeavingTitles();
    this.invalidateDiskCache();
    this.root = root;
    this.reloadConfig();
    // the flags of a project the board comes back to are known at once (T-208): a new service started from none, and its
    // first pass after each switch sent every board one more full state; a project left keeps its pass going quietly
    this.stale = this.staleFor(root);
    // HEAD from the files git keeps it in; a layout they do not answer is asked of git in the background
    this.heads = new GitHeadCache(root, { onChange: () => sameRoot(this.root, root) && this.scheduleState() });
    this.lastTaskJson.clear();
    this.toldTaskJson.clear();
    this.lastRecordJson.clear();
    this.lastMergingJson = '';
    this.reported.clear();
    this.sessions.setRoot(root);
    this.sessions.dropUnowned();
    this.externalFiles.clear();
    this.loadSessionFiles(root);
    this.loadLooseFiles();
    this.pruneLoadedSessionOrder(root);
    pushRecent(root, this.recentFile);
    if (this.watchEnabled) this.watcher = startWatcher(root, (e) => this.onWatch(e), this.log, () => {
      // A file created after the startup scan but during chokidar's initial listing emits no add.
      if (!this.stopping && sameRoot(root, this.root)) this.loadSessionFiles(root, false);
    });
    this.broadcastState();
  }

  /**
   * PATCH /api/projects (T-076): the pinned projects and own names change for every board — a full state, since a name
   * is in the project button, the other projects' sessions and «Ждут тебя». Throws when the file cannot be written.
   */
  updateProjects(update: ProjectsUpdate): ProjectPrefs {
    const prefs = this.projects.update(update);
    if (update.name) this.log(`проект ${path.basename(update.name.root)}: ${prefs.names[update.name.root] ? `имя «${prefs.names[update.name.root]}»` : 'имя папки'}`);
    this.broadcastState();
    return prefs;
  }

  /** Group key in `session-order.json`: `'loose'` for «Без проекта» (null or loose folder), else `rootKey(root)`. */
  sessionOrderGroupKey(root: string | null): string {
    return root === null || this.sessions.isLoose(root) ? SESSION_ORDER_LOOSE : sessionGroupKey(root);
  }

  /** Known live, idle-asleep and recent session ids in `root` in ascending `started` order (for move insertion). */
  sessionOrderExisting(root: string): string[] {
    const visible = new Set(this.sessions.list().map((s) => s.session_id));
    return this.sessions
      .listAllIn(root)
      .filter((s) => !s.parent_session && (isLiveState(s.state) || isIdleAsleep(s) || visible.has(s.session_id)) && s.end_reason !== END_REASON_TASK_CLOSED && s.end_reason !== END_REASON_CHAT_CLOSED && s.end_reason !== END_REASON_KILLED)
      .sort((a, b) => (Date.parse(a.started) || 0) - (Date.parse(b.started) || 0) || (a.session_id < b.session_id ? -1 : 1))
      .map((s) => s.session_id);
  }

  /** PATCH /api/session-order (T-324): saves one group's order and broadcasts a delta to every board. */
  updateSessionOrder(update: SessionOrderUpdate): SessionOrder {
    const order = this.sessionOrder.update(this.sessionOrderGroupKey(update.group), update.ids);
    this.broadcast({ type: 'session-order', order });
    return order;
  }

  /** Updates `session-order.json` during a chat move (T-324); disk errors are logged and do not abort the move. */
  moveSessionOrder(id: string, fromKey: string, toKey: string, opts?: MoveOrderOptions): SessionOrder | null {
    try {
      return this.sessionOrder.move(id, fromKey, toKey, opts);
    } catch (e) {
      this.log(`порядок сессий не обновлён: ${(e as Error).message}`);
      return null;
    }
  }

  /** Removes a killed or task-closed session from `session-order.json` and broadcasts if the order changed. */
  private removeSessionOrder(id: string): void {
    try {
      const { order, changed } = this.sessionOrder.remove(id);
      if (changed) this.broadcast({ type: 'session-order', order });
    } catch (e) {
      this.log(`порядок сессий не очищен: ${(e as Error).message}`);
    }
  }

  /** Auto-cleans long-gone ids from the loaded groups (`root` and «Без проекта»), preserving live, idle-asleep and recent sessions. */
  private pruneLoadedSessionOrder(root: string): void {
    const listed = new Set(this.sessions.list().map((s) => s.session_id));
    const keepFor = (groupRoot: string, groupKey: string): Set<string> => {
      const keep = new Set<string>();
      for (const s of this.sessions.listAllIn(groupRoot)) {
        if (s.parent_session) continue;
        if (s.end_reason === END_REASON_TASK_CLOSED || s.end_reason === END_REASON_CHAT_CLOSED || s.end_reason === END_REASON_KILLED) continue;
        if (isLiveState(s.state) || isIdleAsleep(s) || s.state === 'crashed' || listed.has(s.session_id)) keep.add(s.session_id);
      }
      // keep live chats with a pending deferred move targeting this group (T-205)
      for (const s of this.sessions.liveEverywhere()) {
        if (!s.parent_session && s.move && this.sessionOrderGroupKey(s.move.to) === groupKey) keep.add(s.session_id);
      }
      return keep;
    };
    try {
      const repoKey = this.sessionOrderGroupKey(root);
      this.sessionOrder.pruneGroup(repoKey, keepFor(root, repoKey));
      this.sessionOrder.pruneGroup(SESSION_ORDER_LOOSE, keepFor(this.looseRoot, SESSION_ORDER_LOOSE));
    } catch (e) {
      this.log(`порядок сессий не очищен: ${(e as Error).message}`);
    }
  }

  /**
   * The open project's terminals go on working after the switch and become «away» (`AppState.away`): their tasks' titles
   * are kept from one read of its cards now, not read again on each of their messages.
   */
  private noteLeavingTitles(): void {
    const root = this.root;
    if (!root) return;
    const live = this.sessions.live().filter((s) => s.task && this.sessions.isOwned(s.session_id));
    if (!live.length) return;
    try {
      // looked at before the read, as in `cardIn`
      const sigs = new Map<string, string | null>();
      for (const s of live) if (s.task) sigs.set(s.task, this.cardSig(root, s.task));
      const cards = new Map(loadTasks(root).tasks.map((t) => [t.id, t]));
      for (const [task, sig] of sigs) this.keepCard(root, task, cards.get(task) ?? null, sig);
    } catch (e) {
      this.log(`названия задач сессий проекта ${path.basename(root)} не прочитаны: ${(e as Error).message}`);
    }
  }

  /**
   * `POST /api/repos {path, init?}`: opens `dir`; a folder without `.qed/config.yaml` is connected first through
   * `qed init` when `init` is set (otherwise 400 with a hint the UI turns into a «Подключить» button).
   * A folder that is not a git repo is opened anyway; the user gets a warn toast (`qed init` reports `git:false`).
   */
  async openRepo(dir: string, opts: { init?: boolean } = {}): Promise<{ root: string; inited: boolean }> {
    const root = path.resolve(dir);
    let isDir = false;
    try {
      isDir = fs.statSync(root).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) throw new HttpError(400, { error: `папка не найдена: ${root}` });
    if (fs.existsSync(configPath(root))) {
      await this.setRepo(root);
      return { root, inited: false };
    }
    if (!opts.init)
      throw new HttpError(400, { error: 'папка не подключена к QED: внутри нет .qed/', details: ['папка не подключена к QED — подключить?'], code: 'no-qed' } satisfies ErrorResponse);
    // the board tells it, not `qed init`: its own trust (`isRepo`) is silent
    await this.trustGit(root);
    const r = await this.mutexFor(root).run(() => this.runner.run(['init', '--json', '--repo', root], { cwd: root }));
    const lines = outputLines(r);
    if (r.code !== 0) throw new HttpError(r.code === 1 ? 409 : 500, { error: lines[0] ?? `папку не удалось подключить к QED (код выхода ${r.code})`, details: lines });
    const j = parseJsonOut(r) as { git?: boolean } | null;
    // `git` in the JSON is the contract; the text check is a fallback for an output without it (old and new wording)
    const notGit = j && typeof j.git === 'boolean' ? !j.git : lines.some((l) => /не git-репо|не репозиторий git/i.test(l));
    await this.setRepo(root);
    if (notGit) this.toast('warn', 'папка не репозиторий git: коммиты и слияние веток работать не будут');
    return { root, inited: true };
  }

  /**
   * `POST /api/repos/pick`: the OS folder dialog (one at a time → 409 while open), then `openRepo(path, {init:true})`.
   * Cancel → `{path:null}`; dialog failure/timeout → `{path:null, error}` (HTTP 200: the UI shows the text).
   */
  async pickRepo(): Promise<PickRepoResponse> {
    if (!this.picker.available) throw new HttpError(501, { error: 'диалог выбора папки есть только на Windows — введи путь к папке вручную' });
    if (this.pickingDialog) throw new HttpError(409, { error: 'диалог выбора папки уже открыт' });
    this.pickingDialog = true;
    let picked: PickResult;
    try {
      picked = await this.picker.pick({ initial: this.root ?? os.homedir(), description: 'QED: выбери папку проекта (без .qed/ — подключим)' });
    } finally {
      this.pickingDialog = false;
    }
    if (picked.error) {
      this.log(`выбор папки: ${picked.error}`);
      return { path: null, inited: false, error: picked.error };
    }
    if (!picked.path) return { path: null, inited: false };
    const { root, inited } = await this.openRepo(picked.path, { init: true });
    return { path: root, inited };
  }

  private reloadConfig(): void {
    if (!this.root) return;
    try {
      this.config = loadConfig(this.root);
    } catch (e) {
      this.config = DEFAULT_CONFIG;
      const cause = errorCause(e).replace(/^config\.yaml:\s*/, '');
      this.toast('warn', `config.yaml не прочитан — взяты настройки по умолчанию${cause ? ` (${cause})` : ''}`);
    }
  }

  /**
   * The session files of the chats without a project (T-200): they belong to every board, so they come back with any
   * project — `dropUnowned` of a switch forgets them too. No folder yet — none.
   */
  private loadLooseFiles(): void {
    const root = this.looseRoot;
    for (const f of listSessions(root)) {
      const info = this.applySessionFile(root, root, f, true);
      if (info) this.refreshChatTitle(info);
    }
  }

  private loadSessionFiles(root: string, restart = true): void {
    for (const checkout of [root, ...worktreeRoots(root)]) {
      for (const f of listSessions(checkout)) {
        const info = this.applySessionFile(root, checkout, f, restart);
        if (!restart && info) this.publish(info);
      }
    }
    // The tabs of chats come back with the titles of their current conversations.
    for (const info of this.sessions.list()) this.refreshChatTitle(info);
  }

  private applySessionFile(root: string, checkout: string, f: SessionFile, restart = false): SessionInfo | null {
    if (!f?.session_id || path.basename(f.session_id) !== f.session_id) return null;
    const info = this.sessions.applyFile(f, root, { restart, checkPid: true });
    const known = info ?? this.sessions.get(f.session_id);
    if (!known || this.sessions.isOwned(known.session_id)) return info;
    if (isLiveState(known.state) && known.pid) this.externalFiles.set(f.session_id, { root, checkout });
    else this.externalFiles.delete(f.session_id);
    if (info?.end_reason === END_REASON_RESTART && f.pid && known.pid === f.pid && isLiveState(f.state)) {
      const current = readSession(checkout, f.session_id);
      if (current && current.pid === f.pid && current.updated === f.updated && current.state === f.state) {
        try {
          writeSession(checkout, { ...current, state: 'ended', ended: known.ended, end_reason: known.end_reason });
        } catch (e) {
          this.log(`сессия ${f.session_id}: файл не обновлён — ${(e as Error).message}`);
        }
      }
    }
    return info;
  }

  private checkSessions(): void {
    for (const id of this.openingWithoutPid.keys()) {
      const s = this.sessions.get(id);
      if (!s || !this.pty.isLive(id)) this.releaseOpening(id);
      else if (s.pid) this.persistSession(s);
    }
    for (const [id, { root, checkout }] of this.externalFiles) {
      const known = this.sessions.get(id);
      if (!known || this.sessions.isOwned(id) || !isLiveState(known.state)) {
        this.externalFiles.delete(id);
        continue;
      }
      try {
        const info = this.applySessionFile(root, checkout, readSession(checkout, id) ?? infoToFile(known));
        if (info) this.publish(info);
      } catch (e) {
        this.log(`сессия ${id}: не удалось проверить процесс — ${(e as Error).message}`);
      }
    }
    for (const id of this.stoppedClosingTurns.keys()) {
      const s = this.sessions.get(id);
      if (s) this.endClosedSession(s);
    }
  }

  watcherAddCheckout(dir: string): void {
    this.watcher?.addCheckout(dir);
  }

  /** The worktree `dir` is about to be removed: the watcher lets go of its folders first (T-150). */
  watcherDropCheckout(dir: string): void {
    this.watcher?.dropCheckout(dir);
  }

  // ---------- state --------------------------------------------------------------------------

  private reportProblems(problems: Problem[]): void {
    for (const p of problems) {
      const key = `${p.file}|${p.message}`;
      if (this.reported.has(key)) continue;
      this.reported.add(key);
      // the person has to open that file: its path (relative to the project) goes last
      const rel = this.root && p.file ? path.relative(this.root, p.file) : p.file;
      const where = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : p.file;
      this.toast('warn', `файл пропущен: ${firstLine(stripFileHead(p.message, p.file)).replace(/:$/, '')}${where ? ` (${where})` : ''}`);
    }
  }

  effectiveTask(id: string): Task | null {
    if (!this.root || !TASK_ID_RE.test(id)) return null;
    return loadTask(this.root, id);
  }

  /**
   * The card of a session's task from the session's own project: the board may show another one, whose task of this
   * number is another task (a closed one there must not end this session, SPEC §«Сессии, обработчики, живое состояние»). null — no task, or no card.
   */
  sessionTask(info: Pick<SessionInfo, 'session_id' | 'task'>): Task | null {
    const root = this.sessions.rootOf(info.session_id);
    if (!info.task || !root || !TASK_ID_RE.test(info.task)) return null;
    const sig = this.cardSig(root, info.task);
    const task = loadTask(root, info.task);
    // read anyway: the title `away` names the session by (and its kind/status/merge) stays the card's
    this.keepCard(root, info.task, task, sig);
    return task;
  }

  /** Obstacle in the merge queue for the session's task in its own project (T-365); null — none. */
  sessionMergeWait(info: Pick<SessionInfo, 'session_id' | 'task'>): MergeWait | null {
    const root = this.sessions.rootOf(info.session_id);
    if (!info.task || !root || !TASK_ID_RE.test(info.task)) return null;
    return this.merges.waitsOf(root).find((w) => w.task === info.task) ?? null;
  }

  /** Latest release for the session's task in its own project (T-365, T-378); null — none. */
  sessionRelease(info: Pick<SessionInfo, 'session_id' | 'task'>): ReleaseRun | null {
    const root = this.sessions.rootOf(info.session_id);
    if (!info.task || !root || !TASK_ID_RE.test(info.task)) return null;
    return this.effectiveRelease(root, info.task);
  }

  /** Whether the session's task is actively merging or running merge checks in its own project (T-378). */
  sessionMerging(info: Pick<SessionInfo, 'session_id' | 'task'>): boolean {
    const root = this.sessions.rootOf(info.session_id);
    if (!info.task || !root || !TASK_ID_RE.test(info.task)) return false;
    return this.activeMergesOf(root).some((m) => m.task === info.task);
  }

  /** Configured release mode for the session's own project (T-378); null — unknown. */
  sessionReleaseMode(info: Pick<SessionInfo, 'session_id' | 'task'>): ReleaseMode | null {
    const root = this.sessions.rootOf(info.session_id);
    return root ? this.releaseModeOf(root) : null;
  }

  /** The record's copies only (`loadRecord`): a record event of a burst no longer reads every record (T-208). */
  effectiveRecord(id: string): DecisionRecord | null {
    if (!this.root || !RECORD_ID_RE.test(id)) return null;
    const problems: Problem[] = [];
    const rec = loadRecord(this.root, id, worktreeRoots(this.root), problems);
    this.reportProblems(problems);
    return rec;
  }

  recordSummary(r: DecisionRecord, head: string | null = this.heads?.get().head ?? null): RecordSummary {
    return toSummary(r, this.stale ? this.stale.flag(r, head) : false);
  }

  /**
   * A stale pass changed flags the boards were told (it runs in the background, `StaleService`): they learn them — a
   * `record` each, or one `state` for many (the board's graph of records reloads on every changed record).
   */
  private onStaleChange(root: string, ids: string[]): void {
    if (!sameRoot(this.root, root)) return;
    try {
      if (ids.length > STALE_RECORDS_ONE_BY_ONE) {
        this.scheduleState();
        return;
      }
      const { records } = loadRecords(root);
      for (const id of ids) {
        const rec = records.find((r) => r.id === id);
        if (rec) this.broadcastRecord(this.recordSummary(rec));
      }
    } catch (e) {
      this.log(`пометки «устарела» не разосланы: ${(e as Error).message}`);
    }
  }

  /** The «устарела» service of `root`, made at its first opening; its `onChange` tells the boards only while it is open. */
  private staleFor(root: string): StaleService {
    const key = rootKey(root);
    let st = this.staleByRoot.get(key);
    if (!st) {
      st = new StaleService(root, { onChange: (ids) => this.onStaleChange(root, ids), log: this.log });
      this.staleByRoot.set(key, st);
    }
    return st;
  }

  /** Resolves once the stale pass the last state asked for is over (tests). */
  staleSettled(): Promise<void> {
    return this.stale?.idle() ?? Promise.resolve();
  }

  /** Checkout the task's CLI calls must run in: its worktree when it has one, else the main checkout. */
  taskCwd(taskId: string): string {
    const root = this.requireRoot();
    return worktreeExists(root, taskId) ? worktreePath(root, taskId) : root;
  }

  buildState(withRecords = false, opts?: { slim?: boolean; useCache?: boolean }): AppState {
    return this.stateOf(withRecords, opts).state;
  }

  /** The state the boards get (closed cards without their bodies, `briefTask`) and the whole cards it was made of. */
  private stateOf(withRecords: boolean, opts?: { slim?: boolean; useCache?: boolean }): { state: AppState; tasks: Task[] } {
    const slim = opts?.slim === true && !withRecords;
    const recent = usableRecent(this.recentFile);
    const projects = this.projects.get();
    const session_order = this.sessionOrder.get();
    const sessions = this.sessions.list();
    for (const s of sessions) this.syncClosing(s);
    const subagents = this.sessions.subagents().map((s) => this.subagents.sessionView(s));
    const away = this.awayList();
    if (away.length) this.ensureAwayClosePoll();
    const helpers = this.helpers.list(); // T-072: no network, no process — the rows as the server knows them
    const limit_sleep = this.sleep.current();
    const agentSleeps = this.agentSleepState();
    const update = this.update.state();
    const build = this.build.state();
    const accounts = this.accounts.snapshotSync(false);
    if (!this.root)
      return { state: { repo: null, tasks: [], records: [], sessions, subagents, graph: { nodes: [], edges: [] }, recent, projects, session_order, linking: [], away, releases: [], helpers, limit_sleep, ...agentSleeps, update, merge_waits: [], merging: [], build, accounts }, tasks: [] };
    const root = this.root;
    const heads = this.heads?.get() ?? { head: null, branch: null }; // read from .git once per state, no git process
    const now = Date.now();
    let disk =
      opts?.useCache && this.watchEnabled && this.diskStateCache && sameRoot(this.diskStateCache.root, root) && now - this.diskStateCache.at < DISK_CACHE_TTL_MS
        ? this.diskStateCache
        : null;
    if (!disk) {
      const wts = worktreeRoots(root);
      const t = loadTasks(root, wts, () => { if (!this.stopping && sameRoot(root, this.root)) this.scheduleState(); });
      const r = loadRecords(root, wts);
      this.reportProblems([...t.problems, ...r.problems]);
      disk = {
        root,
        at: now,
        tasks: t.tasks,
        briefTasks: t.tasks.map(briefTask),
        records: r.records,
        releases: listReleases(root),
        images: listTaskImages(root),
        plans: listPlans(root),
        overlaps: readOverlaps(root),
        fixing: listFixMarks(root),
      };
      if (this.watchEnabled) this.diskStateCache = disk;
    }
    // the flags of the last background pass: a state never waits for git (T-054)
    const stale = this.stale?.flags(disk.records, heads.head);
    const records = disk.records.map((rec) => toSummary(rec, stale?.get(rec.id) ?? false));
    const graph = slim
      ? { nodes: [], edges: [] }
      : buildGraph(
          disk.tasks,
          disk.records.map((rec) => ({ id: rec.id, task: rec.task, title: rec.title, status: rec.status, supersedes: rec.supersedes })),
          sessions,
          withRecords,
        );
    const merging = this.activeMergesOf(root);
    this.lastMergingJson = JSON.stringify(merging);
    const releasesByTask = new Map(disk.releases.map((rel) => [rel.task, rel]));
    for (const [key, pending] of this.pendingReleases) {
      if (!key.startsWith(`${rootKey(root)}|`)) continue;
      const cur = releasesByTask.get(pending.task);
      if (!cur || (cur.status !== 'running' && (!cur.started || cur.started < pending.started))) releasesByTask.set(pending.task, pending);
    }
    const state: AppState = {
      repo: { root, name: this.projects.name(root), branch: heads.branch, config: this.config, trust: this.trustState(root) },
      tasks: disk.briefTasks,
      records,
      sessions,
      graph,
      recent,
      projects,
      session_order,
      linking: this.linkingIds(),
      away,
      releases: [...releasesByTask.values()],
      images: disk.images,
      helpers,
      limit_sleep,
      ...agentSleeps,
      update,
      merge_waits: this.merges.waitsOf(root),
      merging,
      build,
      // T-239: files of the main checkout only — the pass itself runs in the background (`OverlapWatch`)
      plans: disk.plans,
      overlaps: disk.overlaps,
      fixing: disk.fixing.filter((m) => Date.parse(m.until) > now),
      subagents,
      accounts,
    };
    return { state: slim ? slimState(state) : state, tasks: disk.tasks };
  }

  // ---------- tasks --------------------------------------------------------------------------

  async createTask(req: CreateTaskRequest): Promise<CreateTaskResponse> {
    const root = this.requireRoot();
    const text = requestText(req.text);
    // the pictures are checked before the card is made: a refusal leaves no card behind (T-094)
    let pictures: Buffer[];
    try {
      pictures = decodeImages(req.images, 'убери лишние');
    } catch (e) {
      throw e instanceof ChatRefusal ? new HttpError(e.status, { error: e.message }) : e;
    }
    const tags = Array.isArray(req.tags) ? req.tags.filter((s): s is string => typeof s === 'string' && !!s.trim()).map((s) => s.trim()) : [];
    // the same text again while the first is made — a reload during «Создаю…», another device: the first one's card
    const key = createKey(root, text, tags, pictures);
    let made = this.creating.get(key);
    if (made) this.log(`новая задача: тот же текст уже создаётся — ответ первого запроса`);
    else {
      made = this.makeTask(root, text, tags, pictures).finally(() => this.creating.delete(key));
      this.creating.set(key, made);
    }
    const res = await made;
    // both askers resolve in one turn: the first starts the search, the second finds it running
    if (!req.noAi) this.startLink(res.task.id);
    return res;
  }

  /** `qed new` of the new task in the project's queue of CLI calls, its pictures, the boards told. */
  private async makeTask(root: string, text: string, tags: string[], pictures: Buffer[]): Promise<CreateTaskResponse> {
    const args = ['new', '--no-ai', '--json'];
    if (tags.length) args.push('--tags', tags.join(','));
    // `--` before the text: a task starting with `-` must not be parsed as an option by commander
    args.push('--repo', root, '--', text);
    const r = await this.mutexFor(root).run(() => this.runner.run(args, { cwd: root }));
    const lines = outputLines(r);
    if (r.code !== 0) throw new HttpError(r.code === 1 ? 409 : 500, { error: lines[0] ?? `не удалось создать задачу (код выхода ${r.code})`, details: lines });
    const id = extractTaskId(r.stdout, r.stderr);
    if (!id) throw new HttpError(500, { error: 'номер новой задачи не получен — проверь доску', details: lines });
    const task = this.effectiveTask(id);
    if (!task) throw new HttpError(500, { error: `${id}: карточка не найдена сразу после создания`, details: lines });
    const kept = this.keepTaskImages(root, id, pictures);
    this.broadcastTask(task);
    if (kept.files.length) this.broadcast({ type: 'task-images', task: id, files: kept.files });
    return { task, ...(pictures.length ? { images: kept.files } : {}), ...(kept.error ? { images_error: kept.error } : {}) };
  }

  /**
   * `GET /api/tasks/:id/images/:name` (T-094): the file of a picture of the open project's task and its type. Only a
   * number and a kind Claude Code reads make a name (`TASK_IMAGE_NAME_RE`): no other path is reachable from here.
   */
  taskImage(id: string, name: string): { file: string; type: string } {
    const root = this.requireRoot();
    if (!TASK_ID_RE.test(id)) throw new HttpError(400, { error: 'номер задачи должен быть вида T-001' });
    const m = TASK_IMAGE_NAME_RE.exec(name);
    if (!m) throw new HttpError(404, { error: 'картинки нет' });
    return { file: path.join(taskImagesDir(root, id), name), type: IMAGE_TYPE[m[1]] };
  }

  /**
   * The pictures of a new task into `.qed/images/T-NNN/` of the main checkout (T-094). The card is made already: a disk
   * that refuses costs the pictures, not the task — a 500 here would have the person send it again and get two cards.
   */
  private keepTaskImages(root: string, id: string, pictures: readonly Buffer[]): { files: string[]; error?: string } {
    if (!pictures.length) return { files: [] };
    try {
      const files = addTaskImages(
        root,
        id,
        pictures.map((bytes) => ({ ext: imageExt(bytes) ?? 'png', bytes })),
      );
      this.log(`${id}: картинки задачи сохранены — ${files.length}`);
      return { files };
    } catch (e) {
      const why = `картинки не сохранились: ${(e as Error).message}`;
      this.log(`${id}: ${why}`);
      return { files: [], error: why };
    }
  }

  private linkKey(root: string, id: string): string {
    return `${rootKey(root)}\u0000${id}`;
  }

  isLinking(id: string): boolean {
    return !!this.root && this.linkJobs.has(this.linkKey(this.root, id));
  }

  /** Task ids of the current repo whose `qed link` is running. */
  linkingIds(): string[] {
    if (!this.root) return [];
    const prefix = this.linkKey(this.root, '');
    return [...this.linkJobs].filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length));
  }

  /**
   * Starts `qed link <id>` in the background, in the task's checkout (its worktree when it has one). false = already
   * running or no repo. The job remembers its repo: a result arriving after the UI switched repos is not shown there.
   */
  startLink(id: string): boolean {
    const root = this.root;
    if (!root) return false;
    const key = this.linkKey(root, id);
    if (this.linkJobs.has(key)) return false;
    this.linkJobs.add(key);
    this.runLink(root, key, id, this.taskCwd(id));
    return true;
  }

  /**
   * The link job `key` is over: its key goes, and the requests waiting for its end (`waitLink`) are answered — after
   * the worktree took the links, so a hook that waited reads them in its own copy of the card.
   */
  private releaseLink(key: string): void {
    this.linkJobs.delete(key);
    this.linkRunning.delete(key);
    const waiting = this.linkWaiters.get(key);
    this.linkWaiters.delete(key);
    for (const done of waiting ?? []) done();
  }

  /**
   * `GET /api/tasks/:id/link?repo=&wait=` (LinkWaitResponse, T-107): is a link search of the task running, and with
   * `wait` seconds (≤ LINK_WAIT_MAX_SEC) the answer waits for its end — the hook of the user's prompt holds the prompt
   * meanwhile, so Claude gets the links with it. A repeated search (`runLink` again over a changed text) keeps the
   * job: the wait goes on through it. `repo` — the task's project (another one may be open); absent — the open one.
   * `gone` — called with a function to run when the asker drops the request: its wait stops holding the job's waiters.
   */
  waitLink(id: string, repo: string | null, waitSec: number, gone?: (stop: () => void) => void): Promise<LinkWaitResponse> {
    if (!TASK_ID_RE.test(id)) throw new HttpError(400, { error: `номер задачи «${id}» не вида T-001` });
    const root = repo ?? this.root;
    const key = root ? this.linkKey(root, id) : '';
    if (!key || !this.linkJobs.has(key)) return Promise.resolve({ linking: false, waited: false });
    const sec = Number.isFinite(waitSec) ? Math.min(Math.max(0, waitSec), LINK_WAIT_MAX_SEC) : 0;
    if (sec <= 0) return Promise.resolve({ linking: true, waited: false });
    return new Promise((resolve) => {
      const set = this.linkWaiters.get(key) ?? new Set<() => void>();
      this.linkWaiters.set(key, set);
      const end = () => {
        clearTimeout(timer);
        set.delete(end);
        if (!set.size && this.linkWaiters.get(key) === set) this.linkWaiters.delete(key);
        resolve({ linking: this.linkJobs.has(key), waited: true });
      };
      // a wait does not keep a stopping server alive
      const timer = setTimeout(end, sec * 1000);
      timer.unref?.();
      set.add(end);
      gone?.(end);
    });
  }

  /**
   * The background half of `startLink`: the job `key` is held already; `cwd` — the task's checkout. A throw before the
   * subprocess starts gives the job back — a key left behind would refuse every later search and edit of the task.
   * `again` — the repeat of a search whose answer `qed link` dropped (below): there is no second one.
   */
  private runLink(root: string, key: string, id: string, cwd: string, again = false): void {
    const timeoutMs = Math.max(10, this.config.ai.link_timeout_sec) * 1000 + 15_000;
    try {
      this.broadcastState(); // every client sees «ищу связи…», not only the one that asked
    } catch (e) {
      this.releaseLink(key);
      throw e;
    }
    this.linkRunning.add(key);
    // the text the search reads: `qed link` drops its answer when the text changes meanwhile (`qed describe` in the
    // session opened at once, T-107) — the card would stay without links, so the search goes once more over the new text
    const text = taskTextIn(cwd, id);
    const finish = (ok: boolean, error?: string) => {
      if (!ok && !again && text !== null && taskTextIn(cwd, id) !== text) {
        this.log(`поиск связей ${id}: текст задачи изменился, пока искались связи — ищу заново по новому тексту`);
        this.linkRunning.delete(key);
        try {
          // the job stays held: the board keeps «ищу связи…», a hook waiting for the end waits on through the repeat
          this.runLink(root, key, id, taskCwdIn(root, id), true);
          return;
        } catch (e) {
          // runLink gave the job back: the failure is told as usual
          error = `${error ?? 'поиск связей не удался'} · повтор не начался: ${(e as Error).message}`;
        }
      }
      // the task's worktree takes the links whatever project the board shows now: its card is the one that counts
      if (ok && sameRoot(cwd, root)) this.propagateLink(root, id);
      this.releaseLink(key);
      // the search gives the title and the kind: a session of the task in a project not on the board shows them now (T-196)
      try {
        this.awayTaskChanged(root, id);
      } catch (e) {
        this.log(`поиск связей ${id}: сессия задачи в другом проекте не обновлена — ${(e as Error).message}`);
      }
      if (!sameRoot(this.root, root)) {
        this.log(`поиск связей ${id}: закончился для ${root}, а открыт другой проект — результат не показан`);
        return;
      }
      const task = this.effectiveTask(id);
      // the task was deleted while its links were searched (`deleteTask`): no card, nothing to tell
      if (!task) {
        this.log(`поиск связей ${id}: задачи больше нет — результат не показан`);
        return;
      }
      this.broadcastTask(task, true);
      this.broadcast(ok ? { type: 'link-result', task: id, ok: true } : { type: 'link-result', task: id, ok: false, error: error || 'поиск связей не удался' });
    };
    let job: ReturnType<Runner['run']>;
    try {
      // a link search on a provider of the OpenAI formats (T-211, `link_profile`) goes through this server's translator
      job = this.runner.run(['link', id, '--repo', cwd], { cwd, timeoutMs, env: this.backgroundEnv() });
    } catch (e) {
      job = Promise.reject(e);
    }
    job.then(
      (r) => {
        if (r.code === 0) finish(true);
        else finish(false, outputLines(r).slice(-3).join(' · ') || `поиск связей упал (код выхода ${r.code})`);
      },
      (e) => finish(false, (e as Error).message),
    );
  }

  /**
   * `qed link` ran in the main checkout, but the task got a worktree meanwhile (its session was opened while the
   * link was running): the worktree copy is the effective card (SPEC §«Параллельная работа»), so it receives the link fields; the
   * status/sessions/notes written there stay. Without this the card stays `linked: false` with no links in the UI.
   */
  private propagateLink(root: string, id: string): void {
    if (!worktreeExists(root, id)) return;
    const wt = worktreePath(root, id);
    try {
      if (!fs.existsSync(taskPath(root, id)) || !fs.existsSync(taskPath(wt, id))) return;
      const main = readTask(root, id);
      const copy = readTask(wt, id);
      if (!main.linked) return;
      if (copy.linked) {
        // a repeated search (or one that ended after the copy got its links): its notes still reach the session (T-238)
        const body = withNotesOf(copy.body, main.body);
        if (body === copy.body) return;
        writeTask(wt, { ...copy, body });
        this.log(`${id}: заметки поиска связей перенесены в рабочую копию ${wt}`);
        return;
      }
      writeTask(wt, mergeLinkFields(main, copy));
      this.log(`${id}: связи перенесены в рабочую копию ${wt}`);
    } catch (e) {
      this.log(`${id}: связи не перенесены в рабочую копию: ${(e as Error).message}`);
    }
  }

  /**
   * `POST /api/tasks/:id/link` (LinkTaskRequest): the link search in the background, as «повторить». `repo` — the
   * project the asker means (`qed new` from a session sends its own): another one open here → 409 and nothing starts,
   * since a task of this number in the open project is another task.
   */
  /**
   * `GET /api/tasks/:id?repo=` (T-227): the card with its body — the board opens a closed card the state sent without it.
   * `repo` — the project the board shows: another one open here → 409 (the same number there is another task).
   */
  taskCard(id: string, repo: string | null): TaskResponse {
    const root = this.requireRoot();
    if (repo !== null && !sameRoot(root, repo)) throw new HttpError(409, { error: `на доске открыт другой проект (${path.basename(root)}) — карточка ${id} не прочитана` });
    if (!TASK_ID_RE.test(id)) throw new HttpError(400, { error: `номер задачи вида T-NNN, а не «${shorten(id, 40)}»` });
    const task = this.effectiveTask(id);
    if (!task) throw new HttpError(404, { error: `задача ${id} не найдена` });
    return { task };
  }

  async requestLink(id: string, repo: unknown): Promise<PatchTaskResponse> {
    const root = this.requireRoot();
    if (repo !== undefined) {
      if (typeof repo !== 'string' || !repo.trim()) throw new HttpError(400, { error: 'repo — путь к папке проекта строкой' });
      if (!sameRoot(root, repo)) throw new HttpError(409, { error: `на доске открыт другой проект (${path.basename(root)}) — связи задачи ${id} там не ищутся` });
    }
    return this.patchTask(id, { action: 'retry-link' });
  }

  async requestClose(id: string, repo: unknown): Promise<PatchTaskResponse> {
    const root = this.requireRoot();
    if (typeof repo !== 'string' || !sameRoot(repo, root)) throw new HttpError(409, { error: 'на доске открыт другой проект' });
    if (!TASK_ID_RE.test(id)) throw new HttpError(400, { error: 'нужен номер задачи вида T-001' });
    const task = this.effectiveTask(id);
    if (!task) throw new HttpError(404, { error: 'задачи нет в проекте' });
    if (task.status !== 'doing' && task.status !== 'done') throw new HttpError(409, { error: 'закрыть можно задачу в работе' });
    this.peerChat.clearPendingClose(root, id, { clearLock: true });
    const message = await this.merges.requestClose(root, id);
    return { task, messages: [message || 'просьба закрыть сохранена'] };
  }

  async patchTask(id: string, req: PatchTaskRequest): Promise<PatchTaskResponse> {
    const root = this.requireRoot();
    if (!TASK_ID_RE.test(id)) throw new HttpError(400, { error: `номер задачи «${id}» не вида T-001` });
    const task = this.effectiveTask(id);
    if (!task) throw new HttpError(404, { error: `задача ${id} не найдена` });
    if (req.action === 'retry-link') {
      const started = this.startLink(id);
      return { task, messages: [started ? 'ищу связи…' : 'связи уже ищутся'] };
    }
    if (req.action === 'accept') return this.acceptRecord(task, req.record);
    if (req.action === 'edit') return this.editTask(task, req.text, req.base);
    const cwd = this.taskCwd(id);
    // a malformed request (an unknown action, a bad kind or record number) is refused before any CLI call
    const args = patchArgs(req, id, cwd);
    if (!args) throw new HttpError(400, { error: `неизвестное действие «${String(req.action)}»` });
    // «Закрыть без сессии», «Влить ветку»: other branches waiting — this one joins their batch instead of overtaking it
    // (T-161); in the project's queue of merges, not the board's: its checks must not hold other cards' buttons (T-170)
    const done = req.action === 'done';
    if (done && (task.status === 'doing' || task.status === 'done')) {
      const generation = await this.merges.requestDirect(root, id);
      if (generation) args.push('--request-generation', generation);
    }
    const r = done
      ? await this.runMerge(root, [id], () => {
          this.setManualMerge(root, id, true);
          return this.runner.run(args, { cwd, timeoutMs: DONE_TIMEOUT_MS, env: { QED_MERGE_JOIN: '1' } });
        })
      : await this.runForTask(root, id, () => this.runner.run(args, { cwd, timeoutMs: 120_000 }));
    try {
      const messages = outputLines(r);
      if (done && r.code === 0) await settleTaskLanded(root, id);
      const after = this.effectiveTask(id) ?? task;
      if (r.code === 0) {
        // the release in the background; a conflict or failed checks — to the task's session (T-117); the branch went to wait
        // (others wait already — it joined their batch, T-161) — the queue's pass now, not half a minute later
        if (done) {
          this.merges.settled(root, id, parseJsonOut(r));
          this.setManualMerge(root, id, false);
        }
        this.broadcastTask(after);
        if (done && after.status === 'done' && after.merge === 'waiting') this.merges.kick();
        if (after.status === 'done' || after.status === 'dropped') this.dismissIdleSessionsForTask(root, id);
        return { task: after, messages };
      }
      if (done) this.setManualMerge(root, id, false);
      const ref = taskRef(after.id, after.title);
      const action = TASK_ACTION_LABEL[req.action];
      if (r.code === 1) throw new HttpError(409, { task: after, messages: messages.length ? messages : [`${ref}: отказ (${action}), причина не указана`] } satisfies PatchTaskResponse);
      throw new HttpError(500, { error: `${ref}: ${action} — ошибка (код выхода ${r.code})`, details: messages });
    } finally {
      if (done) this.setManualMerge(root, id, false);
    }
  }

  /**
   * `DELETE /api/tasks/:id` (T-111): a task in the queue or in work erased. Its second opinion stops and its sessions
   * close first — `qed delete` refuses while a session works in the task's folder, and a live terminal there would keep
   * the worktree's folder; then `qed delete` in the main checkout (the worktree goes away), then Claude Code's journals
   * of its conversations: the task's own worktree folder in Claude Code's `projects/` whole, of the main checkout only
   * the journals of its sessions. The boards learn `task-removed` and get the state anew: other cards lost their links.
   */
  async deleteTask(id: string): Promise<DeleteTaskResponse> {
    const root = this.requireRoot();
    if (!TASK_ID_RE.test(id)) throw new HttpError(400, { error: `номер задачи «${id}» не вида T-001` });
    const task = this.effectiveTask(id);
    if (!task) throw new HttpError(404, { error: `задача ${id} не найдена` });
    const ref = taskRef(task.id, task.title);
    if (task.status !== 'backlog' && task.status !== 'doing') throw new HttpError(409, { error: `${ref} ${TASK_STATUS_LABEL[task.status]} — удалить можно только задачу из очереди или в работе` });
    if (this.reviews.hasActiveOrQueued(root, id)) {
      try {
        await this.reviews.stop(id);
      } catch (e) {
        this.log(`${id}: ревью перед удалением не остановлено: ${(e as Error).message}`);
      }
    }
    const own = this.sessions.listAllIn(root).filter((s) => s.task === id);
    const sessions = new Set([...task.sessions, ...own.flatMap((s) => [s.session_id, ...this.sessions.aliasesOf(s.session_id)])]);
    const waitIds = own.flatMap((s) => [s.session_id, ...this.descendantIds(s.session_id)]);
    const exited = this.ptyExits(waitIds);
    for (const s of own) {
      try {
        this.killSession(s.session_id);
      } catch (e) {
        this.log(`${id}: сессия ${s.session_id} перед удалением не закрыта: ${(e as Error).message}`);
      }
    }
    await exited;
    // the merge lock (needed only when the deletion changes what git tracks in the main checkout) is not waited for long:
    // another merge's checks take minutes, the person repeats after them rather than the board's queue waiting (T-170)
    const r = await this.runForTask(root, id, () =>
      this.runner.run(['delete', id, '--json', '--repo', root], { cwd: root, timeoutMs: 120_000, env: { QED_MERGE_LOCK_WAIT_MS: String(BOARD_LOCK_WAIT_MS) } }),
    );
    const messages = outputLines(r);
    if (r.code !== 0) {
      // the card is there still: its column on the boards comes back with it
      const left = this.effectiveTask(id);
      if (left) this.broadcastTask(left, true);
      if (r.code === 1) throw new HttpError(409, { error: messages[0] ?? `${ref}: удалить не удалось, причина не указана`, details: messages });
      throw new HttpError(500, { error: messages[0] ?? `${ref}: удалить не удалось (код выхода ${r.code})`, details: messages });
    }
    const out = parseJsonOut(r) as { sessions?: unknown; warnings?: unknown } | null;
    for (const s of Array.isArray(out?.sessions) ? out.sessions : []) if (typeof s === 'string') sessions.add(s);
    this.removeJournals(root, id, [...sessions]);
    this.lastTaskJson.delete(id);
    this.toldTaskJson.delete(id);
    this.broadcast({ type: 'task-removed', id });
    this.scheduleState();
    const warnings = Array.isArray(out?.warnings) ? out.warnings.filter((w): w is string => typeof w === 'string') : [];
    return { id, messages: [`${ref} удалена насовсем`, ...warnings] };
  }

  /** Resolves when every pty of `ids` that is live now has exited, or after `ms`. */
  private ptyExits(ids: string[], ms = 5_000): Promise<void> {
    const waiting = new Set(ids.filter((id) => this.pty.isLive(id)));
    if (!waiting.size) return Promise.resolve();
    return new Promise((resolve) => {
      const onExit = (id: string) => {
        waiting.delete(id);
        if (!waiting.size) end();
      };
      const end = () => {
        clearTimeout(timer);
        this.pty.off('exit', onExit);
        resolve();
      };
      const timer = setTimeout(end, ms);
      timer.unref?.();
      this.pty.on('exit', onExit);
    });
  }

  /**
   * Claude Code's journals of a deleted task: the folder of its worktree under `projects/` (every conversation there was
   * the task's: its sessions, the ids after `/clear`, their agents), and in the main checkout's folder the journals of
   * `sessions` with their agents' folders. A file Claude Code still holds stays; that is logged.
   */
  private removeJournals(root: string, id: string, sessions: string[]): void {
    const targets = [path.dirname(journalFile(worktreePath(root, id), id))];
    for (const sid of sessions) {
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(sid)) continue;
      const file = journalFile(root, sid);
      targets.push(file, file.slice(0, -'.jsonl'.length));
    }
    for (const t of targets) {
      try {
        fs.rmSync(t, { recursive: true, force: true });
      } catch (e) {
        this.log(`${id}: журнал Claude Code не удалён (${t}): ${(e as Error).message}`);
      }
    }
  }

  /**
   * Synchronously determines which merged tasks will actually run the release command (fulfilling D-2026-12-23-T365:
   * never emit a pending `running` release when mode != command, command is untrusted, release was skipped/manual, or
   * all changed files match `release.skip`, T-378).
   */
  private expectedRelease(root: string, ids: readonly string[], from: ReleaseFrom): string[] {
    let cfg;
    try {
      cfg = loadConfig(from.root).release;
    } catch {
      return [];
    }
    if (cfg.mode !== 'command') return [];
    if (untrustedCommands(from.root, [{ kind: 'release', command: cfg.command }]).length > 0) return [];
    const wanting = ids.filter((tid) => {
      try {
        const reqPath = path.join(sessionsDir(from.root), 'close', `${tid}.json`);
        if (fs.existsSync(reqPath)) {
          const raw = JSON.parse(fs.readFileSync(reqPath, 'utf8')) as { release?: string };
          if (raw.release === 'skip' || raw.release === 'manual') return false;
        }
      } catch {
        /* ignore unreadable close request */
      }
      const prev = readRelease(root, tid);
      if (prev && ((prev.status === 'skipped' && prev.asked) || (prev.status === 'ok' && prev.manual))) return false;
      return true;
    });
    if (!wanting.length) return [];
    if (from.base) {
      const head = headHash(from.root);
      if (head) {
        const hasFailedBehind = listReleases(from.root).some((r) => r.status === 'failed' && !!r.ended && !wanting.includes(r.task));
        if (!hasFailedBehind) {
          const diff = git(['diff', '--name-only', '--relative', from.base, head], from.root);
          if (diff.code === 0) {
            const files = diff.stdout.split(/\r?\n/).map((l) => l.trim().replace(/\\/g, '/')).filter(Boolean);
            if (!needsRelease(files, cfg.skip)) return [];
          }
        }
      }
    }
    return wanting;
  }

  /**
   * The release after a closing the board ran itself («Закрыть без сессии», «Влить ветку»; `qed done --defer-release`):
   * `qed release run` in the background, outside the project's queue — a script of minutes must not hold the board's
   * other actions. The merge lock goes to it straight from the merge (`--lock`, T-162): no other closing gets in between,
   * and the merge queue waits for it (the promise). The card follows its state file (`release` over WS); a failure is a
   * toast as well.
   */
  private releaseInBackground(root: string, id: string, from: ReleaseFrom, also: string[] = []): Promise<void> {
    // `--merge-base` even when unknown (''): it marks the release after a merge, which keeps «закрой без выкладки» (T-138);
    // `--also` — the rest of a batch merged with it (T-161): one release for all, its result to each
    const args = [
      'release',
      'run',
      id,
      '--json',
      '--repo',
      from.root,
      '--merge-base',
      from.base,
      ...(also.length ? ['--also', also.join(',')] : []),
      ...(from.lock ? ['--lock', from.lock] : []),
      ...(from.recover ? ['--recover-close', from.recover] : []),
    ];
    const watchedIds = [id, ...also];
    // Synchronously mark verified expected releases as `running` BEFORE MergeQueue clears active merge (T-378).
    const expecting = this.expectedRelease(root, watchedIds, from);
    if (expecting.length) {
      const started = nowIso();
      const head = headHash(from.root) ?? '';
      for (const tid of expecting) {
        const pending: ReleaseRun = { task: tid, status: 'running', started, base: from.base, head };
        this.pendingReleases.set(this.linkKey(root, tid), pending);
        if (sameRoot(root, this.root)) this.broadcast({ type: 'release', task: tid, release: pending });
        else this.awayTaskChanged(root, tid);
      }
    }
    const awayStatuses = new Map<string, string | undefined>();
    for (const tid of watchedIds) awayStatuses.set(tid, this.effectiveRelease(root, tid)?.status);
    // For projects not open on the board (no chokidar watcher), notice `.qed/release/<id>.json` entering `running` so
    // `AwaySession.release` reflects active release right away without holding a directory watch handle on Windows (T-365).
    const awayPoll = setInterval(() => {
      if (this.stopping || sameRoot(root, this.root)) return;
      for (const tid of watchedIds) {
        const st = this.effectiveRelease(root, tid)?.status;
        if (st === awayStatuses.get(tid)) continue;
        awayStatuses.set(tid, st);
        this.awayTaskChanged(root, tid);
      }
    }, 300);
    awayPoll.unref?.();
    return this.runner
      .run(args, { cwd: from.root, timeoutMs: (RELEASE_TIMEOUT_SEC.max + 120) * 1000 })
      .then((r) => {
        if (r.code === 0) return;
        const t = loadTask(root, id);
        const line = outputLines(r)[0] ?? `выкладка не прошла (код выхода ${r.code})`;
        this.toast('warn', this.projectRef(root, `${taskRef(id, t?.title)}: ${line}`));
      })
      .catch((e) => this.log(`выкладка ${id}: ${(e as Error).message}`))
      // a release of QED itself may have swapped this server's build: the board says so now, not a minute later (T-193)
      .finally(() => {
        clearInterval(awayPoll);
        for (const tid of expecting) this.pendingReleases.delete(this.linkKey(root, tid));
        if (!this.stopping) {
          if (sameRoot(root, this.root)) {
            for (const tid of expecting) {
              const run = readRelease(root, tid);
              this.broadcast({ type: 'release', task: tid, release: run });
              if (run && run.status !== 'running' && run.status !== 'failed') {
                for (const s of this.sessions.list()) if (s.task === tid && (s.state === 'waiting' || s.state === 'background' || s.state === 'limit')) this.endClosedSession(s);
              }
            }
          } else {
            for (const tid of watchedIds) {
              this.awayTaskChanged(root, tid);
              const run = readRelease(root, tid);
              if (!run || (run.status !== 'running' && run.status !== 'failed')) {
                for (const s of this.sessions.listAllIn(root)) if (s.task === tid && (s.state === 'waiting' || s.state === 'background' || s.state === 'limit')) this.endClosedSession(s);
              }
            }
          }
        }
        this.build.check();
      });
  }

  /** A failed release, including one waiting for permission, still needs this session. */
  private releaseHolds(root: string | null | undefined, id: string): boolean {
    const run = root ? readRelease(root, id) : null;
    return run?.status === 'running' || run?.status === 'failed';
  }

  private closeRequested(root: string, task: string): boolean {
    return fs.existsSync(path.join(sessionsDir(root), 'close', task + '.json'));
  }

  // ---------- commands of config.yaml allowed on this PC (T-185) ----------------------------------

  /** The commands of the open project's config.yaml not allowed on this PC, and whether a merge or a release waits for them. */
  trustState(root: string): ProjectTrust {
    const pending = untrustedCommands(root, projectCommands(this.config));
    const waiting = pending.length > 0 && (this.merges.trustWaits(root) || listReleases(root).some((r) => r.status === 'failed' && r.step === TRUST_STEP));
    return { pending, waiting };
  }

  /**
   * «Разрешить» (POST /api/trust): the commands the board showed that are still in the project's config.yaml now — a
   * command changed meanwhile was not seen and waits. Then the merges waiting for them go (a pass of the queue) and the
   * releases stopped at «разрешение команды» run again, one per batch they ran for.
   */
  allowCommands(req: TrustRequest): TrustResponse {
    const root = this.requireRoot();
    if (!req || typeof req !== 'object' || typeof req.repo !== 'string' || !sameRoot(req.repo, root))
      throw new HttpError(409, { error: 'на доске открыт другой проект → разреши команды в его окне' });
    const asked = Array.isArray(req.commands) ? req.commands : [];
    const seen = (c: ProjectCommand) => asked.some((a) => !!a && typeof a === 'object' && a.kind === c.kind && a.command === c.command);
    const current = projectCommands(loadConfig(root));
    const allow = current.filter(seen);
    const trusted = trustCommands(root, allow);
    if (trusted) this.log(`разрешены команды проекта (${rootKey(root)}): ${allow.map(commandWords).join(', ')}`);
    const released = this.releaseAfterTrust(root);
    this.merges.kick();
    this.scheduleState();
    return { trusted, pending: untrustedCommands(root, current), released };
  }

  /** The releases of `root` stopped at «разрешение команды» whose command is allowed now: again, one per batch. */
  private releaseAfterTrust(root: string): string[] {
    const cfg = loadConfig(root).release;
    if (cfg.mode !== 'command' || untrustedCommands(root, [{ kind: 'release', command: cfg.command }]).length) return [];
    const stopped = listReleases(root).filter((r) => r.status === 'failed' && r.step === TRUST_STEP);
    // a batch's release wrote the same run under each of its tasks: one release for them again
    const batches = new Map<string, ReleaseRun[]>();
    for (const r of stopped) {
      const k = `${r.started}\0${r.base}`;
      batches.set(k, [...(batches.get(k) ?? []), r]);
    }
    for (const [first, ...rest] of batches.values()) void this.releaseInBackground(root, first.task, { root, base: first.base }, rest.map((r) => r.task));
    return stopped.map((r) => r.task);
  }

  /**
   * `PATCH {action:'edit', text}` (the board's «Редактировать») → `qed edit T-… --no-ai` in the task's checkout: the new
   * text, the title from its first line, the found links dropped; then the link search in the background, as for a new
   * task. The link job is held from before the CLI call: another board's edit or «повторить» meanwhile gets «связи
   * ищутся», not a search over a text about to change. A search already running refuses the edit — it reads the old text
   * and would write its title and links over the new one. `base` — the text the editor opened with: its hash goes to the
   * CLI, which refuses when the card's text is another one now (changed elsewhere, or another project is open).
   */
  private async editTask(task: Task, raw: unknown, base: unknown): Promise<PatchTaskResponse> {
    const root = this.requireRoot();
    const text = requestText(raw);
    const baseSha = requestBaseSha(base);
    const key = this.linkKey(root, task.id);
    if (this.linkJobs.has(key))
      throw new HttpError(409, { task, messages: [`${taskRef(task.id, task.title)}: связи ещё ищутся — изменить текст можно, когда поиск закончится`] } satisfies PatchTaskResponse);
    this.linkJobs.add(key);
    // the job is released on every way out but the search itself; a `state` sent meanwhile may have shown it
    const release = () => {
      this.releaseLink(key);
      this.broadcastState();
    };
    try {
      // the checkout is looked at under the lock: a start or a closing ahead in the queue may add or remove a worktree;
      // `--` before the text — one starting with `-` must not be parsed as an option
      const r = await this.runForTask(root, task.id, () => {
        const cwd = taskCwdIn(root, task.id);
        return this.runner.run(['edit', task.id, '--no-ai', '--json', '--repo', cwd, ...(baseSha ? ['--base-sha', baseSha] : []), '--', text], { cwd });
      });
      const messages = outputLines(r);
      // the card of the project the edit was made in: another one may be open by now (it has its own task of this number)
      const after = loadTask(root, task.id) ?? task;
      if (r.code !== 0) {
        const ref = taskRef(after.id, after.title);
        if (r.code === 1) throw new HttpError(409, { task: after, messages: messages.length ? messages : [`${ref}: отказ (${TASK_ACTION_LABEL.edit}), причина не указана`] } satisfies PatchTaskResponse);
        throw new HttpError(500, { error: `${ref}: ${TASK_ACTION_LABEL.edit} — ошибка (код выхода ${r.code})`, details: messages });
      }
      if (sameRoot(this.root, root)) this.broadcastTask(after);
      // the search runs in the edit's own project whatever is open now: its card must not stay unlinked
      this.runLink(root, key, task.id, taskCwdIn(root, task.id));
      return { task: after, messages };
    } catch (e) {
      // runLink owns the job once its subprocess runs, and it does not throw past that point
      if (this.linkJobs.has(key) && !this.linkRunning.has(key)) release();
      throw e;
    }
  }

  /** `PATCH {action:'accept', record}` → `qed accept D-…` in the task's checkout; the record must belong to the task. */
  private async acceptRecord(task: Task, recordId: unknown): Promise<PatchTaskResponse> {
    const record = requestRecordId(recordId);
    const rec = this.effectiveRecord(record);
    if (!rec) throw new HttpError(404, { error: `запись ${record} не найдена` });
    if (rec.task !== task.id) throw new HttpError(400, { error: `запись ${record} относится к задаче ${this.taskRef(rec.task)}, а не к ${taskRef(task.id, task.title)}` });
    const cwd = this.taskCwd(task.id);
    // the mark is committed under the merge lock: a merge going on refuses it soon, the board's queue does not wait (T-170)
    const r = await this.runForTask(this.requireRoot(), task.id, () =>
      this.runner.run(['accept', record, '--json', '--repo', cwd], { cwd, env: { QED_MERGE_LOCK_WAIT_MS: String(BOARD_LOCK_WAIT_MS) } }),
    );
    const messages = outputLines(r);
    const after = this.effectiveTask(task.id) ?? task;
    const ref = taskRef(record, rec.title);
    if (r.code === 1) throw new HttpError(409, { task: after, messages: messages.length ? messages : [`${ref}: отметка «${REVIEWED_LABEL}» отклонена, причина не указана`] } satisfies PatchTaskResponse);
    if (r.code !== 0) throw new HttpError(500, { error: `${ref}: запись не отмечена (код выхода ${r.code})`, details: messages });
    const accepted = this.effectiveRecord(record);
    // the answer to the person's «Принять»: told whatever the boards were told before
    if (accepted) this.broadcastRecord(this.recordSummary(accepted), true);
    this.broadcastTask(after);
    // `qed accept --json` prints nothing for a person: the UI shows this line in its notification
    return { task: after, messages: messages.length ? messages : [`${taskRef(record, accepted?.title ?? rec.title)}: запись отмечена — ${REVIEWED_LABEL}`] };
  }

  // ---------- sessions -----------------------------------------------------------------------

  /**
   * One live pty per task: a second request for a task whose session is being opened waits for it and gets 200. `repo`
   * of the request — the project of the task (`qed open` sends its folder's); absent — the open one.
   */
  openSession(req: CreateSessionRequest): Promise<OpenResult> {
    const launchInput = parseSessionLaunchInput(req);
    const root = this.chatLoose(req) ? this.ensureLoose() : this.sessionProject(req);
    const task = req && typeof req.task === 'string' ? req.task : '';
    // a past chat continued from two boards at once: one Claude Code on its journal
    const resume = req && req.task === null && typeof req.resume === 'string' ? req.resume : '';
    const key = task ? this.linkKey(root, task) : resume ? this.linkKey(root, `chat:${resume.toLowerCase()}`) : '';
    const sig = JSON.stringify([req?.agent ?? null, launchInput?.model ?? null, launchInput?.provider ?? null, launchInput?.effort ?? null]);
    const inflight = key ? this.opening.get(key) : undefined;
    if (inflight) {
      return inflight.promise.then((r) => alreadyOpen(r.session, req.agent, Boolean(launchInput) && inflight.sig !== sig));
    }
    const p = TASK_ID_RE.test(task) ? this.openTaskLocked(req, root, task, Boolean(launchInput)) : openSession(this, req, root);
    if (key) {
      const entry = { promise: p, sig };
      this.opening.set(key, entry);
      const clear = () => {
        if (this.opening.get(key) === entry) this.opening.delete(key);
      };
      // answered before it was made (T-213): a second click meanwhile gets the same session, not a second Claude Code
      p.then((r) => (r.ready ? r.ready.then(clear, clear) : clear()), clear);
    }
    return p;
  }

  /** Another board can own this task even when this project is not being watched here. */
  existingTaskSession(root: string, task: string): SessionInfo | undefined {
    const own = this.sessions.listAllIn(root).find((s) => s.task === task && this.sessions.isOwned(s.session_id)
      && (this.pty.isLive(s.session_id) || this.starting.has(s.session_id)));
    if (own) return own;
    for (const dir of [root, worktreePath(root, task)]) {
      for (const file of sessionsForTask(dir, task)) {
        if (!file.pid || !isLiveState(file.state) || this.sessions.isOwned(file.session_id)) continue;
        this.applySessionFile(root, dir, file);
        const s = this.sessions.get(file.session_id);
        if (s && isLiveState(s.state) && s.pid === file.pid) return s;
      }
    }
    return this.sessions.listAllIn(root).find((s) => s.task === task && !this.sessions.isOwned(s.session_id)
      && isLiveState(s.state) && pidLooksLikeSession(s.pid));
  }

  private async openTaskLocked(req: CreateSessionRequest, root: string, task: string, hasOverrides = false): Promise<OpenResult> {
    const lock = taskOpenLock(root, task);
    // Uncontested fast path stays synchronous (no extra microtask before openSession/waitLink);
    // contested foreign-pid locks fall back to async start-time verification off the event loop.
    const release = takeSessionLock(lock) ?? (await takeSessionLockAsync(lock));
    if (!release) {
      const session = this.existingTaskSession(root, task);
      if (session) return alreadyOpen(session, req.agent, hasOverrides);
      throw new HttpError(409, { error: `${taskRef(task, loadTask(root, task)?.title)}: другая доска открывает сессию — дождись её появления` });
    }
    try {
      const r = await openSession(this, req, root);
      if (r.status === 200) release();
      else {
        const { session_id: id } = r.session;
        const published = () => {
          if (!this.pty.isLive(id) || (r.session.pid && readSession(r.session.cwd, id)?.pid === r.session.pid)) release();
          else this.openingWithoutPid.set(id, release);
        };
        if (r.ready) void r.ready.then(published, release);
        else published();
      }
      return r;
    } catch (e) {
      release();
      throw e;
    }
  }

  private releaseOpening(id: string): void {
    const release = this.openingWithoutPid.get(id);
    this.openingWithoutPid.delete(id);
    release?.();
  }

  /**
   * A chat goes without a project (T-200): asked so (`loose: true`), or a new chat with nothing said while the board's
   * settings open new chats so (`BoardSettings.chat_loose`). A past chat without the word goes on in the project, as before.
   */
  private chatLoose(req: CreateSessionRequest): boolean {
    if (!req || typeof req !== 'object' || req.task !== null) return false;
    if (typeof req.loose === 'boolean') return req.loose;
    return req.resume === undefined && readSettings(this.settingsFile).chat_loose;
  }

  /**
   * The project a `POST /api/sessions` means: its `repo` (the main checkout of a project with `.qed/`; a worktree of a
   * task counts as its project), else the one open on the board. Not a project → 400.
   */
  private sessionProject(req: CreateSessionRequest): string {
    const repo = req && typeof req === 'object' ? (req as { repo?: unknown }).repo : undefined;
    if (repo === undefined || repo === null) return this.requireRoot();
    if (typeof repo !== 'string' || !repo.trim()) throw new HttpError(400, { error: 'repo — путь к папке проекта строкой' });
    return this.projectOf(repo);
  }

  /**
   * The project of the folder `dir`: the main checkout of a project with `.qed/` (a worktree of a task counts as its
   * project); the open one as the board keeps its path. Not a project, or the folder of the chats without one → 400.
   */
  projectOf(dir: string): string {
    const root = mainRootOf(path.resolve(dir.trim()));
    if (!root || this.sessions.isLoose(root)) throw new HttpError(400, { error: `папка не подключена к QED: нет .qed/ ни в ней, ни выше — ${dir.trim()}`, code: 'no-qed' } satisfies ErrorResponse);
    return sameRoot(root, this.root) && this.root ? this.root : root;
  }

  /**
   * A session spawned without a first message — a new chat, a past chat or a task's conversation gone on with: its
   * SessionStart leaves it «ждёт тебя» (see `ingestHook`).
   */
  markIdleChat(id: string): void {
    this.idleChats.add(id);
  }

  /**
   * What a session whose Claude Code is starting holds (T-152): `nothing` — it was started without a first message and
   * the chat has sent none since (a new launch loses nothing: the profile of a new chat is chosen while it starts);
   * `message` — the chat sent one; `prompt` — it was started with one (`/qed-task`, a skill).
   */
  startingWith(id: string): 'nothing' | 'message' | 'prompt' {
    if (!this.idleChats.has(id)) return 'prompt';
    return this.chatHolds(id) ? 'message' : 'nothing';
  }

  /** The chat has sent a message into the Claude Code of `id` since it was started, or one is on its way (T-152). */
  chatHolds(id: string): boolean {
    return this.chatWritten.has(id) || this.input.busy(id);
  }

  /**
   * The task session `id` is being made in the background (T-213): until `ready` settles a message of its chat waits
   * for its Claude Code, as during a restart (T-152).
   */
  beginStarting(id: string, ready: Promise<void>): void {
    this.starting.add(id);
    const wait = ready.then(
      () => undefined,
      () => undefined,
    );
    this.restartWaits.set(id, wait);
    void wait.then(() => {
      if (this.restartWaits.get(id) === wait) this.restartWaits.delete(id);
    });
  }

  /** The session `id` is made (or its making ended): its file may be written, its pty is or will not be. */
  endStarting(id: string): void {
    this.starting.delete(id);
  }

  /** A board opened the «Терминал» tab for `id`: tell its driven agent (or remember while still starting). */
  terminalAttached(id: string): void {
    const owner = this.sessions.resolve(id);
    const info = this.sessions.get(owner);
    if (!info) return;
    const d = this.agents.of(info);
    if (!d?.terminalAttached) return;
    if (d.has(owner)) d.terminalAttached(owner);
    else if (this.starting.has(owner)) this.terminalWanted.add(owner);
  }

  /** No board shows the «Терминал» tab for `id` any more: tell its driven agent to return to chat cleanly. */
  terminalDetached(id: string): void {
    const owner = this.sessions.resolve(id);
    this.terminalWanted.delete(owner);
    const info = this.sessions.get(owner);
    if (!info) return;
    const d = this.agents.of(info);
    if (d?.has(owner)) d.terminalDetached?.(owner);
  }

  /** The session `id` is being made in the background (T-213): no pty yet, one is on its way. */
  isStarting(id: string): boolean {
    return this.starting.has(id);
  }

  /** A session being made whose making failed (T-213): it goes as a closed tab goes; the notice says why. */
  dropStarting(id: string): void {
    if (!this.sessions.get(id)) return;
    this.killSession(id);
  }

  /** A task's conversation is being gone on with (`claude --resume`): its exit before SessionStart means it could not. */
  noteResuming(id: string): void {
    this.resuming.add(id);
  }

  /** false — Claude Code already failed to go on with this conversation in this server run. */
  resumable(id: string): boolean {
    return !this.unresumable.has(id);
  }

  /** `POST /api/sessions/:id/profile` (T-081): the conversation goes on with another model profile (sessions.ts). */
  switchProfile(id: string, body: Record<string, unknown>): Promise<SessionInfo> {
    this.cancelChatClose(id);
    return switchProfile(this, id, body);
  }

  /** `POST /api/sessions/:id/style` (T-223): the conversation goes on in another style of answers (sessions.ts). */
  switchStyle(id: string, body: Record<string, unknown>): Promise<SessionInfo> {
    this.cancelChatClose(id);
    return switchStyle(this, id, body);
  }

  /** `POST /api/sessions/:id/move` (T-200): a chat goes into another project or out of every one (sessions.ts). */
  moveChat(id: string, body: Record<string, unknown>): Promise<SessionInfo> {
    this.cancelChatClose(id);
    return moveChat(this, id, body);
  }

  /**
   * The journal of `id` moved to another folder (T-200): its chat follows `file` from now on — every board gets the
   * conversation anew; `live` — followed as it is written.
   */
  chatMoved(id: string, cwd: string, file: string, live: boolean): void {
    this.withChat('перенос', () => this.chat.open(id, { cwd, file, follow: live, pty: live, moved: true }));
  }

  /**
   * The conversation the terminal of `id` is in now: the journal its chat follows (after /clear or /resume inside the
   * terminal Claude Code writes on under another id), else the session's own id.
   */
  conversationOf(id: string): string {
    const file = this.chat.transcriptOf(id);
    const conv = file ? path.basename(file, '.jsonl').toLowerCase() : '';
    return SESSION_ID_RE.test(conv) ? conv : id;
  }

  /**
   * Closes the Claude Code of the pty `id` and, once it exited, runs `respawn` — it starts the new one on the same pty
   * id (T-081: another profile). The session does not end on the way: no «закончилась», no notice, the chat keeps its
   * journal; terminals attached to it get the new screen from scratch (`pty-restart`). Resolves once `respawn` ran;
   * rejects when it threw, or when the old one did not exit in RESTART_EXIT_MS — its exit, if it comes later, ends the
   * session as killed.
   */
  restartPty(id: string, respawn: () => void | Promise<void>, what = 'профиль не сменён', prepare?: () => Promise<void>): Promise<void> {
    if (this.restarts.has(id)) return Promise.reject(new HttpError(409, { error: `${this.agentName(id)} этой сессии уже перезапускается — подожди пару секунд` }));
    const done = this.replacePty(id, respawn, what, prepare);
    const wait = done.then(
      () => undefined,
      () => undefined,
    );
    this.restartWaits.set(id, wait);
    void wait.then(() => {
      if (this.restartWaits.get(id) === wait) this.restartWaits.delete(id);
    });
    return done;
  }

  private replacePty(id: string, respawn: () => void | Promise<void>, what: string, prepare?: () => Promise<void>): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.restarts.get(id)?.timer !== timer) return;
        this.restarts.delete(id);
        reject(new HttpError(500, { error: `${this.agentName(id)} не закрылся за ${RESTART_EXIT_MS / 1000} с — ${what}` }));
      }, RESTART_EXIT_MS);
      timer.unref?.();
      const run = async () => {
        // between the old one's exit and the new one's start (T-212: a rewind writes into the journal then); whatever it
        // did, Claude Code starts again — a failure only rejects after that
        let failed: { e: unknown } | undefined;
        if (prepare) {
          try {
            await prepare();
          } catch (e) {
            failed = { e };
          }
        }
        try {
          await respawn();
        } catch (e) {
          reject(e);
          return;
        }
        this.emit('pty-restart', id);
        if (failed) reject(failed.e);
        else resolve();
      };
      this.restarts.set(id, { timer, run });
      if (!this.pty.kill(id)) {
        clearTimeout(timer);
        this.restarts.delete(id);
        reject(new HttpError(409, { error: `${this.agentName(id)} этой сессии уже не запущен` }));
      }
    });
  }

  /**
   * `GET /api/chats`: the past chats of the open project and those without a project (T-200, `PastChat.loose`), the
   * last used first (T-060). No project open — those without one alone.
   */
  async pastChats(): Promise<PastChat[]> {
    const resolveOriginal = (sid: string, raw: string) => this.originals.resolveTitle(sid, raw);
    const [own, loose] = await Promise.all([
      this.root ? pastChats(this.root, this.sessions, this.chatTitles, process.env, resolveOriginal) : Promise.resolve([]),
      pastChats(this.looseRoot, this.sessions, this.chatTitles, process.env, resolveOriginal),
    ]);
    if (!this.root && !loose.length) this.requireRoot();
    const all = [...own, ...loose.map((c): PastChat => ({ ...c, loose: true }))];
    return all.sort((a, b) => (a.used < b.used ? 1 : a.used > b.used ? -1 : 0)).slice(0, CHAT_HISTORY_MAX);
  }

  /**
   * Manual names win over the title QED saved for the conversation. A changed title goes to the boards.
   * `delayMs` — looked for once more after that (the latest call wins).
   */
  refreshChatTitle(info: SessionInfo, delayMs = 0): void {
    const id = info.session_id;
    // a chat runs in the main checkout of its project, or in the folder of the chats without a project (T-200)
    const root = this.sessions.rootOf(id);
    if (info.task || !root || !samePath(info.cwd, root)) return;
    if (delayMs > 0) {
      const had = this.titleTimers.get(id);
      if (had) clearTimeout(had);
      const t = setTimeout(() => {
        this.titleTimers.delete(id);
        const now = this.sessions.get(id);
        if (now) this.refreshChatTitle(now);
      }, delayMs);
      t.unref?.();
      this.titleTimers.set(id, t);
      return;
    }
    const convOf = (s: SessionInfo) => (s.agent === 'codex' || s.agent === 'antigravity' ? drivenConversation(s) : this.conversationOf(s.session_id));
    const conv = convOf(info);
    if (!conv) return;
    const title = info.agent === 'codex'
      ? Promise.resolve(
          shownCodexTitle(
            (() => {
              const native = codexThreadName(conv);
              return native ? shorten(this.originals.resolveTitle(id, native), 80) : native;
            })(),
            this.chatTitles.saved(conv),
          ),
        )
      : info.agent === 'antigravity'
        ? this.agyChatTitle(id, conv)
        : this.chatTitles.read(journalFile(info.cwd, conv)).then((r) => {
            if (!r?.meta) return '';
            if (r.meta.manual) return r.meta.title;
            const saved = this.chatTitles.saved(conv);
            if (saved) return saved;
            if (r.meta.title) {
              const orig = this.originals.resolveTitle(id, r.meta.title);
              if (orig !== r.meta.title) return shorten(orig, 80);
            }
            return r.meta.title || '';
          });
    void title
      .then((title) => {
        const now = this.sessions.get(id);
        if (!now || now.task || convOf(now) !== conv) return;
        if ((now.chat_title ?? '') === title) return;
        if (title) now.chat_title = title;
        else delete now.chat_title;
        this.publish(now);
      })
      .catch((e: Error) => this.log(`чат ${id}: название не прочитано: ${e.message}`));
  }

  /** agy's own titles of the live conversations (T-253, its `session_info_update`): by conversation */
  private readonly agyTitles = new Map<string, string>();

  /** agy named the conversation of session `id`: the name of the chat may come from it, while QED has none of its own. */
  private agyTitled(id: string, title: string): void {
    const info = this.sessions.get(id);
    const conv = info?.agy_session;
    if (!info || info.task || info.parent_session || !conv) return;
    this.agyTitles.delete(conv);
    this.agyTitles.set(conv, title);
    while (this.agyTitles.size > AGY_TITLES_MAX) {
      const oldest = this.agyTitles.keys().next().value;
      if (oldest === undefined) break;
      this.agyTitles.delete(oldest);
    }
    this.refreshChatTitle(info);
  }

  /**
   * The name of a chat on Antigravity (T-253): the person's, else the board's generated one, else agy's own title of the
   * conversation (an automatic one too), else the person's first words of the transcript.
   */
  private async agyChatTitle(sessionId: string, conv: string): Promise<string> {
    const kept = shownAgyTitle(conv, this.chatTitles, this.agyTitles.get(conv) ?? '');
    if (kept) return kept;
    const file = agyTranscript(conv, { ...process.env, QED_HOME: path.dirname(this.settingsFile) });
    const meta = file ? await readAgyTranscriptMeta(file) : null;
    if (!meta?.title) return '';
    const orig = this.originals.resolveTitle(sessionId, meta.title);
    return orig !== meta.title ? shorten(orig, 80) : meta.title;
  }

  private backgroundEnv(): NodeJS.ProcessEnv {
    return {
      QED_HOME: path.dirname(this.settingsFile),
      ...(this.port > 0 ? { QED_BRIDGE: bridgeBase(this.port) } : {}),
      ...this.accounts.envForSync('claude'),
      ...this.accounts.envForSync('codex'),
    };
  }

  /**
   * «Сгенерировать условия» of a role (T-293, POST /api/roles/rules): the board's background model — the one that names
   * the tasks and finds their links (`link_agent` and its model) — writes the three fields by `qed role-rules`. Its time
   * is the linking's and a minute over; asleep at its limit — refused at once, with what to do.
   */
  async roleRules(req: RoleRulesRequest): Promise<RoleRulesResponse> {
    if (this.backgroundAsleep()) throw new HttpError(409, { error: 'фоновая модель доски спит у лимита → впиши условия сам или подожди сброса лимита' });
    const root = this.root ?? os.tmpdir();
    const cfg = this.root ? loadConfig(this.root) : null;
    const r = await this.runner.run(['--repo', root, 'role-rules'], {
      cwd: root,
      env: this.backgroundEnv(),
      stdin: JSON.stringify(req),
      timeoutMs: Math.max(120_000, (cfg?.ai.link_timeout_sec ?? 240) * 1000 + 65_000),
    });
    const v = parseJsonOut(r) as Partial<RoleRulesResponse> | null;
    if (r.code !== 0 || !v || typeof v.when !== 'string' || !v.when.trim()) {
      const why = r.stderr.trim().split(/\r?\n/).filter(Boolean).pop() ?? 'пустой ответ';
      throw new HttpError(502, { error: `условия не получены: ${why.slice(0, 300)}` });
    }
    return { when: v.when, not: typeof v.not === 'string' ? v.not : '', handoff: typeof v.handoff === 'string' ? v.handoff : '', by: typeof v.by === 'string' ? v.by : '' };
  }

  private async nameChat(info: SessionInfo, prompt: string): Promise<void> {
    const id = info.session_id;
    const root = this.sessions.rootOf(id);
    const conv = info.agent === 'codex' || info.agent === 'antigravity' ? drivenConversation(info) : this.conversationOf(id);
    if (!conv || !SESSION_ID_RE.test(conv) || !root || !samePath(root, info.cwd) || !this.sessions.isOwned(id)) return;
    if (this.namingChats.has(conv) || this.chatTitles.saved(conv) || this.backgroundAsleep()) return;
    this.namingChats.add(conv);
    try {
      if (info.agent === 'codex') {
        if (shownCodexTitle(codexThreadName(conv), '')) return;
      } else if (info.agent === 'antigravity') {
        // agy's own title is automatic (chats.ts): only a person's name keeps the board's from being made
        if (this.chatTitles.manual(conv)) return;
      } else {
        const journal = await this.chatTitles.read(journalFile(info.cwd, conv));
        if (journal?.meta?.manual) return;
      }
      const r = await this.runner.run(['--repo', root, 'chat-title'], {
        cwd: root,
        env: this.backgroundEnv(),
        stdin: prompt.slice(0, 4000),
        timeoutMs: Math.max(120_000, loadConfig(root).ai.link_timeout_sec * 1000 + 65_000),
      });
      const value = (parseJsonOut(r) as { title?: unknown } | null)?.title;
      if (r.code !== 0 || typeof value !== 'string' || !value.trim()) throw new Error(r.stderr.trim() || 'пустое название');
      this.chatTitles.save(conv, value);
      const now = this.sessions.get(id);
      if (now) this.refreshChatTitle(now);
    } catch (e) {
      this.log(`чат ${id}: название не получено: ${(e as Error).message}`);
    } finally {
      this.namingChats.delete(conv);
    }
  }

  /** Writes `.qed/sessions/<id>.json` for a pty-owned session (in its own checkout). Skips child subagents (T-274). */
  persistSession(info: SessionInfo): void {
    if (info.parent_session) return;
    // being made (T-213): its folder may not be there — a file now would land in the main checkout's `.qed/sessions`
    if (this.starting.has(info.session_id)) return;
    const checkout = (info.cwd ? findRepoRoot(info.cwd) : null) ?? (this.sessions.rootOf(info.session_id) || info.cwd);
    if (!checkout) return;
    try {
      const out = writeSessionFile(checkout, info);
      info.updated = out.updated;
      if (out.pid && info.pid === out.pid) this.releaseOpening(info.session_id);
    } catch (e) {
      this.log(`сессия ${info.session_id}: файл не записан: ${(e as Error).message}`);
    }
  }

  /**
   * What the terminal holder keeps next to the pty of `id` for the next server (T-173, `adoptPtys`): the project, the
   * session as this server knows it, and the journal its chat follows (after /clear — another conversation's).
   */
  ptyMeta(id: string): PtyMeta {
    const info = this.sessions.get(id);
    const out: PtyMeta = { v: 1, root: this.sessions.rootOf(id) ?? '', info: null };
    if (info) {
      const copy: SessionInfo = { ...info };
      // the holder's own word (size, process) and what lives only while this server runs
      for (const k of ['pid', 'exit_code', 'agent_rows', 'permission', 'closing'] as const) delete copy[k];
      out.info = copy;
    }
    const transcript = this.chat.transcriptOf(id);
    if (transcript) out.transcript = transcript;
    // what Claude Code's next SessionStart means for it: a chat at its prompt waits, a conversation gone on with took
    if (this.idleChats.has(id)) out.idle = true;
    if (this.resuming.has(id)) out.resuming = true;
    if (this.stoppedClosingTurns.has(id)) out.closing = 'stopped';
    else if (this.turnStartStatus.get(id) === 'doing' || this.turnStartStatus.get(id) === RELEASE_TURN) out.closing = 'turn';
    const lastActive = this.idleSleep.lastActiveAt(id);
    if (lastActive !== undefined) out.last_active = lastActive;
    if (this.sessionCrons.has(id)) out.has_crons = true;
    // a session of a driven agent (T-229, T-249, T-348): its host port and trusted sandbox policy for the next server
    for (const d of this.agents.all()) {
      const port = d.port(id);
      if (!port) continue;
      out.agent_port = port;
      // a server from before T-249 reads only this one
      if (d.agent === 'codex') out.codex_port = port;
      const sandbox = d.sandbox?.(id);
      if (sandbox) out.agent_sandbox = sandbox;
      break;
    }
    return out;
  }

  /**
   * The server restarted while the terminal holder kept its sessions running (T-173): each becomes this server's own
   * again — the same id, terminal, chat and card — as if it had started it. Its state: what the last server knew,
   * overtaken by its session file when the hooks wrote one since (the gap of the restart). One that ended meanwhile is
   * recorded as ended with its exit code. A pty the holder cannot say whose it is gets closed: nobody could reach it.
   * Runs before the project is set: the startup scan of session files then finds these as the server's own.
   */
  adoptPtys(): number {
    let taken = 0;
    const adoptedDiskOwn = new Map<string, string[] | null>();
    const keptChildren = new Map<string, KeptSubagent>();
    const children: SessionInfo[] = [];
    for (const a of this.pty.adopted?.() ?? []) {
      const m = parsePtyMeta(a.meta);
      if (!m || m.info.session_id !== a.id) {
        this.log(`сессия ${a.id}: держатель терминалов не знает, чья она — закрываю`);
        this.pty.release(a.id);
        continue;
      }
      const info: SessionInfo = { ...m.info };
      if (info.parent_session && m.child) keptChildren.set(a.id, m.child);
      for (const k of ['exit_code', 'ended', 'end_reason', 'agent_rows', 'permission', 'pid'] as const) delete info[k];
      if (a.cols > 0) info.cols = a.cols;
      if (a.rows > 0) info.rows = a.rows;
      if (a.pid > 0) info.pid = a.pid;
      const root = m.root || null;
      this.sessions.register(info, root);
      const checkout = findRepoRoot(info.cwd) ?? info.cwd;
      // the conversation the terminal is in now (after /clear its own id): hooks and files of it are this session's
      const conv = m.transcript ? path.basename(m.transcript, '.jsonl').toLowerCase() : '';
      if (SESSION_ID_RE.test(conv) && conv !== a.id) this.sessions.alias(conv, a.id);
      let hadCrons = m.has_crons === true;
      let diskOwnKinds: string[] | null = null;
      // QED children have no session files. A file in their working tree cannot speak for them.
      if (!info.parent_session) for (const sid of new Set([a.id, ...(SESSION_ID_RE.test(conv) ? [conv] : [])])) {
        const file = readSession(checkout, sid);
        if (file) {
          if (file.has_crons) hadCrons = true;
          if (Array.isArray(file.background_tasks)) {
            const own = awaitedWork({ background_tasks: file.background_tasks });
            if (own.length) diskOwnKinds = own;
            else if (diskOwnKinds === null) diskOwnKinds = [];
          }
          this.sessions.applyFile(file, root);
        }
      }
      if (!info.parent_session) adoptedDiskOwn.set(a.id, diskOwnKinds);
      if (m.heldBackground !== undefined && info.state === 'background' && m.info.updated === info.updated) {
        this.subagentHeldBg.add(a.id);
        if (m.heldBackground) this.ownBackground.set(a.id, m.heldBackground);
      }
      const who = this.sessionWho(info, root ?? '');
      // The holder may have accepted a manual stop before the OS reports the exit.
      // Never reconnect such a terminal or deliver its queued first message.
      if (!a.live || a.killed) {
        const ended = this.sessions.markExit(a.id, a.exitCode ?? -1, { killed: a.killed });
        if (ended?.parent_session) children.push(ended);
        if (ended) this.persistSession(ended);
        this.pty.release(a.id);
        if (ended && !ended.parent_session && root) this.tidyAfterExit(root, ended);
        this.log(`${who}: процесс вышел, пока сервер перезапускался (код ${a.exitCode ?? -1})`);
        continue;
      }
      if (!isLiveState(info.state)) {
        // a file the hooks wrote for /clear says `ended` while the process runs on
        info.state = 'waiting';
        delete info.ended;
        delete info.end_reason;
      }
      const driver = this.agents.of(info);
      const port = m.agent_port ?? m.codex_port ?? driver?.savedPort?.(a.id) ?? null;
      if (driver && port !== null) {
        // a session of a driven agent (T-229, T-249, T-348): its host runs on in the pty — connect again, then the chat follows its conversation.
        // Restore sandbox strictly from trusted ptyhost metadata intersected with current owner & read-only caps.
        const childAccess: SubagentAccessLevel = info.parent_session
          ? (m.child?.accessLevel ?? (m.child?.readOnly === true ? 'sandbox' : this.subagents.accessLevelOf(info.session_id)))
          : 'full';
        const readOnly = childAccess !== 'full';
        const ownerCap = allowedCodexSandbox(readSettings(this.settingsFile), readOnly);
        const sandbox =
          driver.agent === 'codex'
            ? reconcileAdoptedSandbox({ trusted: m.agent_sandbox, ownerCap, readOnly })
            : undefined;
        const who2 = who;
        driver.adopt(a.id, port, info, {
          log: (line) => this.log(`${who2}: ${line}`),
          openChat: () => this.withChat('подхват после перезапуска', () => this.chat.open(a.id, { cwd: info.cwd, file: driver.chatFile(a.id), follow: true, pty: true })),
          onPort: () => {
            if (this.pty.isLive(a.id)) this.pty.setMeta?.(a.id, this.ptyMeta(a.id));
          },
          ...(sandbox ? { sandbox } : {}),
          ...(info.parent_session ? { accessLevel: childAccess } : {}),
        });
        if ((sandbox && sandbox !== m.agent_sandbox) || (port > 0 && !m.agent_port && !m.codex_port)) this.pty.setMeta?.(a.id, this.ptyMeta(a.id));
      } else
        this.withChat('подхват после перезапуска', () =>
          this.chat.open(a.id, { cwd: info.cwd, file: m.transcript || journalFile(info.cwd, a.id), follow: true, pty: true }),
        );
      if (m.idle) this.idleChats.add(a.id);
      if (m.resuming) this.resuming.add(a.id);
      if (hadCrons) this.sessionCrons.add(a.id);
      const restoredActive = m.last_active ?? Date.parse(info.updated);
      if (Number.isFinite(restoredActive) && restoredActive > 0) this.idleSleep.restore(a.id, restoredActive);
      if (m.closing && m.info.updated === info.updated) {
        this.turnStartStatus.set(a.id, RELEASE_TURN);
        if (m.closing === 'stopped') {
          this.stoppedClosingTurns.set(a.id, Symbol());
          this.endClosedSession(info);
        }
      }
      this.persistSession(info);
      // a move that waited for Claude when the old server stopped (T-205) waits on here
      if (info.move) this.pokeMove(a.id);
      this.log(`${who}: подхвачена после перезапуска сервера`);
      taken++;
    }
    // Re-attach live child subagents to their parents; kill orphaned children whose parent already exited (T-274).
    const parentsWithRunningChild = new Set<string>();
    for (const s of this.sessions.liveEverywhere()) {
      if (s.parent_session && this.pty.isLive(s.parent_session) && (s.state === 'starting' || s.state === 'running' || s.state === 'background')) {
        parentsWithRunningChild.add(s.parent_session);
      }
    }
    for (const s of this.sessions.liveEverywhere()) {
      if (s.parent_session || s.state !== 'background' || this.subagentHeldBg.has(s.session_id)) continue;
      const pid = s.session_id;
      const diskOwn = adoptedDiskOwn.get(pid) ?? null;
      if (diskOwn !== null) {
        if (diskOwn.length) this.ownBackground.set(pid, diskOwn);
        else {
          const nonSub = (s.background_kinds ?? []).filter((k) => k !== 'subagent');
          if (nonSub.length) this.ownBackground.set(pid, nonSub);
          else if (parentsWithRunningChild.has(pid)) this.subagentHeldBg.add(pid);
        }
      } else if (parentsWithRunningChild.has(pid)) {
        const nonSub = (s.background_kinds ?? []).filter((k) => k !== 'subagent');
        if (nonSub.length) this.ownBackground.set(pid, nonSub);
        this.subagentHeldBg.add(pid);
      } else if (s.background_kinds?.length) {
        this.ownBackground.set(pid, [...s.background_kinds]);
      }
    }
    // Drop orphan branches before adopting any of their descendants, regardless of holder order.
    for (const s of this.sessions.liveEverywhere()) {
      if (s.parent_session && (this.subagentParentState(s.session_id) !== 'live' || !this.pty.isLive(s.parent_session))) {
        try {
          this.killSession(s.session_id);
        } catch {
          /* already gone */
        }
      }
    }
    const live = this.sessions.liveEverywhere();
    for (const s of live) if (s.parent_session) children.push(s);
    this.subagents.adoptAll(children, keptChildren);
    // Restore historical ended subagent plaques and reconcile subagent-held background state for adopted parents (T-306, T-337)
    for (const s of live) {
      if (s.parent_session && s.state === 'needs_input') this.trackNeeds(s);
      this.subagents.hydrateParent(s.session_id);
      this.syncParentSubagentState(s.session_id);
    }
    const liveIds = new Set(this.sessions.liveEverywhere().map((s) => s.session_id));
    pruneSubagentProfiles(liveIds);
    pruneServerProfiles(liveIds);
    return taken;
  }

  /** Direct and nested child subagent ids of `id`, deepest first (T-274). */
  private descendantIds(id: string, seen = new Set<string>([id])): string[] {
    const out: string[] = [];
    for (const child of this.sessions.childrenOf(id)) {
      if (seen.has(child.session_id)) continue;
      seen.add(child.session_id);
      out.push(...this.descendantIds(child.session_id, seen), child.session_id);
    }
    return out;
  }

  /**
   * Classifies the ancestor chain of a child subagent (T-408):
   * `'live'` — every ancestor is live; `'asleep'` — an ancestor is idle-asleep (can wake later);
   * `'dead'` — an ancestor is missing, crashed, or permanently ended (orphaned branch).
   */
  subagentParentState(childId: string): 'live' | 'asleep' | 'dead' {
    let cur = this.sessions.get(childId)?.parent_session;
    const seen = new Set<string>([this.sessions.resolve(childId)]);
    let sawAsleep = false;
    while (cur) {
      const owner = this.sessions.resolve(cur);
      if (seen.has(owner)) return 'dead';
      seen.add(owner);
      const p = this.sessions.get(owner);
      if (!p) return 'dead';
      if (isIdleAsleep(p)) {
        sawAsleep = true;
      } else if (!isLiveState(p.state) || p.exit_code !== undefined) {
        return 'dead';
      }
      cur = p.parent_session;
    }
    return sawAsleep ? 'asleep' : 'live';
  }

  private hasProtectedLiveDescendant(id: string): boolean {
    for (const cid of this.descendantIds(id)) {
      if (!this.pty.isLive(cid)) continue;
      const child = this.sessions.get(cid);
      if (!child) continue;
      if (this.idleProtectReason(child) !== null) return true;
    }
    return false;
  }

  /** Gracefully sleeps any remaining unprotected finished live descendants of `parentId`, deepest first (T-408). */
  private sleepFinishedDescendants(parentId: string): void {
    for (const cid of this.descendantIds(parentId)) {
      if (!this.pty.isLive(cid) || this.idleSleep.isSleeping(cid)) continue;
      const child = this.sessions.get(cid);
      if (!child || !child.parent_session) continue;
      if (this.idleProtectReason(child) !== null) continue;
      this.idleSleep.sleepNow(child);
    }
  }

  /** Immediately puts a single finished unprotected subagent to idle sleep (used by `trimIdleChildren`, T-408). */
  sleepSubagentNow(id: string): boolean {
    const owner = this.sessions.resolve(id);
    if (!this.pty.isLive(owner) || this.idleSleep.isSleeping(owner)) return false;
    const info = this.sessions.get(owner);
    if (!info?.parent_session || this.idleProtectReason(info) !== null) return false;
    return this.idleSleep.sleepNow(info);
  }

  /** Cascade-closes all child subagents of `parentId` (T-274). */
  private killChildren(parentId: string): void {
    for (const child of this.sessions.childrenOf(parentId)) {
      try {
        this.killSession(child.session_id);
      } catch (e) {
        this.log(`субагент ${child.session_id}: не закрыт вместе с родителем — ${(e as Error).message}`);
      }
    }
  }

  /** Async launch failure of a child Codex subagent (`CodexDriver.spawn`, T-274). */
  onSubagentStartFailed(id: string, why: string): void {
    this.subagents.onStartFailed(id, why);
  }

  /** «T-002 «…»» / «чат» / «сессия без задачи» — with the project's name in front when it is not the open one. */
  private sessionWho(info: SessionInfo, root: string): string {
    const who = info.task ? taskRef(info.task, this.sessionTask(info)?.title) : info.chat ? CHAT_REF : 'сессия без задачи';
    return root ? this.projectRef(root, who) : who;
  }

  /** The program of a session as a person names it (T-241): «Claude Code», «Codex»; unknown session — Claude Code. */
  private agentName(id: string): string {
    return AGENT_LABEL[agentOf(this.sessions.get(id))];
  }

  private markUnresumable(id: string): void {
    this.unresumable.delete(id);
    this.unresumable.add(id);
    while (this.unresumable.size > UNRESUMABLE_MAX) {
      const oldest = this.unresumable.values().next().value;
      if (oldest === undefined) break;
      this.unresumable.delete(oldest);
    }
  }

  private cancelEndedPtyRelease(id: string): void {
    const timer = this.endedPtyTimers.get(id);
    if (!timer) return;
    clearTimeout(timer);
    this.endedPtyTimers.delete(id);
  }

  private releasePtyNow(id: string): void {
    this.cancelEndedPtyRelease(id);
    this.pty.release(id);
  }

  /**
   * Releases an exited or crashed pty after a grace window (so an open/crashed tab can still be inspected right away),
   * while bounding how many ended ptys remain in memory or in ptyhost simultaneously.
   */
  private scheduleEndedPtyRelease(id: string): void {
    this.cancelEndedPtyRelease(id);
    if (!this.pty.has(id) || this.pty.isLive(id)) return;
    if (this.endedPtyReleaseMs <= 0) {
      this.pty.release(id);
      return;
    }
    const timer = setTimeout(() => {
      if (this.endedPtyTimers.get(id) !== timer) return;
      this.endedPtyTimers.delete(id);
      if (!this.pty.isLive(id)) this.pty.release(id);
    }, this.endedPtyReleaseMs);
    timer.unref?.();
    this.endedPtyTimers.set(id, timer);
    while (this.endedPtyTimers.size > ENDED_PTY_KEEP) {
      const oldest = this.endedPtyTimers.keys().next().value;
      if (oldest === undefined) break;
      this.releasePtyNow(oldest);
    }
  }

  /** The terminal holder could not start the process (T-173): the session is crashed with the reason, as a failed spawn here. */
  private onPtySpawnError(id: string, message: string): void {
    this.releaseOpening(id);
    this.idleSleep.onExit(id);
    this.failClaudeReady(id, new ChatRefusal(409, SEND_NOT_LIVE));
    const info = this.sessions.get(id);
    if (!info || info.exit_code !== undefined) {
      this.releasePtyNow(id);
      return;
    }
    const agent = AGENT_LABEL[agentOf(info)];
    this.sessions.markSpawnError(id, `${agent} не запустился: ${message}`);
    this.persistSession(info);
    this.publish(info);
    if (info.parent_session) this.subagents.onStartFailed(id, `${agent} не запустился: ${message}`);
    else {
      const who = this.sessionWho(info, this.sessions.rootOf(id) ?? '');
      this.toast('error', `${who}: ${agent} не запустился — ${message}`);
    }
    this.releasePtyNow(id);
  }

  private onPtyPid(id: string, pid: number): void {
    this.cancelEndedPtyRelease(id);
    const info = this.sessions.get(id);
    if (!info || info.pid === pid) return;
    info.pid = pid;
    if (info.exit_code === undefined && !this.pty.wasKilled(id)) {
      this.persistSession(info);
      this.publish(info);
    }
  }

  /**
   * The pty is gone: the board learns it (`session`, or `away` for another project's terminal — its row and count go),
   * and a crash is told by a notice whatever project the board shows, the project's name in front when it is another.
   */
  private onPtyExit(id: string, code: number): void {
    const removed = this.removedWorktreeSessions.get(id);
    if (removed) {
      this.removedWorktreeSessions.delete(id);
      this.releasePtyNow(id);
      if (!this.sessions.has(id)) this.tidyAfterExit(removed.root, removed.info);
    }
    const again = this.restarts.get(id);
    if (again) {
      // the conversation goes on in a new Claude Code at once (T-081): no end, no notice; the chat keeps following it
      this.restarts.delete(id);
      clearTimeout(again.timer);
      this.cancelEndedPtyRelease(id);
      this.dropChatClose(id);
      this.idleSleep.onExit(id);
      this.sessionCrons.delete(id);
      this.idleChats.delete(id);
      this.chatWritten.delete(id);
      this.resuming.delete(id);
      this.agentRows.forget(id);
      this.permWaits.delete(id);
      this.ownBackground.delete(id);
      const info = this.sessions.get(id);
      if (info) {
        delete info.agent_rows;
        delete info.permission;
      }
      // not inside node-pty's own exit callback: the new ConPTY is made once it has returned
      setImmediate(() => void again.run());
      return;
    }
    this.sessionCrons.delete(id);
    this.failClaudeReady(id, new ChatRefusal(409, SEND_NOT_LIVE));
    this.idleChats.delete(id);
    this.chatWritten.delete(id);
    this.terminalWanted.delete(id);
    this.drivenQueue.delete(id);
    this.releaseOpening(id);
    this.stoppedClosingTurns.delete(id);
    this.dropChatClose(id);
    this.turnStartStatus.delete(id);
    this.closingInBackground.delete(id);
    this.startingCancels.delete(id);
    this.ownBackground.delete(id);
    this.subagentHeldBg.delete(id);
    // a session of a driven agent (T-229, T-249, T-375): its host went with the pty — close the driver connection;
    // `markExit` + `persistSession` below record the exit state and reason directly without running a late `session-end` hook
    for (const d of this.agents.all()) if (d.has(id)) d.ended(id);
    if (this.resuming.delete(id)) {
      this.markUnresumable(id);
      this.log(`сессия ${id}: Claude Code не продолжил разговор (вышел до начала) — задача откроется с новым`);
    }
    this.agentRows.forget(id);
    // the old branch Claude Code stamped on exit does not outweigh a rewind from the chat (T-210): a `claude --resume`
    // in any terminal goes on without what was rewound (the board's own resumes check it again — sessions.ts)
    const journal = this.chat.transcriptOf(id);
    if (journal && keepRewindMark(journal, (l) => this.log(l))) this.log(`сессия ${id}: откат из чата снова последний в журнале`);
    // a question or the plan held for the board goes back to Claude Code's own way; the chat keeps its history
    this.withChat('выход процесса', () => this.chat.ended(id));
    const killed = this.pty.wasKilled(id);
    const info = this.sessions.markExit(id, code, { killed });
    // Close all child subagents whenever a parent session exits, except on idle sleep where finished
    // descendants are slept preserving resume metadata and Antigravity subagent profiles (T-274, T-408).
    if (info?.end_reason === END_REASON_IDLE) {
      this.sleepFinishedDescendants(id);
    } else {
      this.killChildren(id);
    }
    if (!info) {
      this.releasePtyNow(id);
      this.idleSleep.onExit(id);
      return;
    }
    delete info.agent_rows; // no Claude Code, no panel: the terminal of the ended session goes back to its own size
    delete info.permission;
    this.permWaits.delete(id);
    this.persistSession(info);
    this.publish(info);
    if (info.parent_session) {
      this.subagents.onPtyExit(id, code, killed);
      this.releasePtyNow(id);
      this.idleSleep.onExit(id);
      if (this.pendingChatCloses.has(info.parent_session)) this.pokeChatClose(info.parent_session);
      return;
    }
    // a chat without a task ended: what it found out goes into the memory of its project (T-176);
    // sleeping chats keep their open tabs and wait for resume — summarize only once truly ended/closed
    if (!info.task && info.end_reason !== END_REASON_IDLE) this.chatNotes.soon();
    const here = this.sessions.belongs(id);
    const root = this.sessions.rootOf(id) ?? '';
    if (root) this.tidyAfterExit(root, info);
    if (!here) this.log(`сессия ${info.task ?? id} (проект ${path.basename(root)}): процесс вышел с кодом ${code}`);
    const task = info.task ? (here ? this.effectiveTask(info.task) : this.sessionTask(info)) : null;
    // not `code !== 0`: the exit QED itself brought after the task got closed is no crash with any code
    if (info.state === 'crashed') {
      const who = info.task ? taskRef(info.task, task?.title) : info.chat ? CHAT_REF : 'сессия без задачи';
      this.toast('error', `${here ? who : this.projectRef(root, who)}: процесс ${AGENT_WHO[agentOf(info)]} упал (код выхода ${code}) — «продолжить» в терминале`);
    }
    if (task && here) this.broadcastTask(task, true);
    // a session ended by QED because its task closed, chat closed by agent, or idle-slept needs no frozen pty buffer: release it immediately
    if (info.end_reason === END_REASON_TASK_CLOSED || info.end_reason === END_REASON_CHAT_CLOSED || info.end_reason === END_REASON_IDLE) this.releasePtyNow(id);
    else this.scheduleEndedPtyRelease(id);
    if (info.end_reason === END_REASON_TASK_CLOSED || info.end_reason === END_REASON_CHAT_CLOSED) this.removeSessionOrder(id);
    this.idleSleep.onExit(id);
    this.reviews.onSessionEnded(id);
    this.presence.onSessionEnded(id);
    if (info.end_reason !== END_REASON_IDLE) {
      this.peerChat.onTargetSessionEnded(id, info.end_reason);
    }
  }

  /**
   * A run of `qed chat-notes` that wrote lines (T-176): one toast — the chat and how many lines went to which project.
   * A failed run only once it was the last try (`final`): a limit hit or a merge going would otherwise toast three times.
   */
  private onChatNotes(r: NotesReport): void {
    const chat = `«${shorten(r.title || CHAT_UNTITLED, 50)}»`;
    const lines = r.saved.reduce((n, s) => n + s.lines.length, 0);
    if (lines) {
      const where = r.saved.map((s) => `${sameRoot(s.root, r.root) ? this.projects.name(s.root) : `${this.projects.name(s.root)} (другой проект)`} — ${s.lines.length} ${plural(s.lines.length, ['строка', 'строки', 'строк'])}`);
      this.toast('info', `Выводы чата ${chat} — в память проекта: ${where.join('; ')}`);
    }
    if (r.error && r.final) this.toast('warn', `Выводы чата ${chat} не записаны: ${shorten(r.error, 160)}`);
  }

  /** DELETE semantics: kill if live, persist «killed» on disk (preserving crashed state and task/chat close reasons), forget, tell clients. */
  killSession(id: string): SessionInfo {
    const info = this.sessions.get(id);
    if (!info) throw new HttpError(404, { error: 'сессия не найдена — возможно, уже закрыта' });
    // Cascade-close all child subagents recursively before removing the parent (T-274)
    this.killChildren(id);
    const owned = this.sessions.isOwned(id);
    const belongs = this.sessions.belongs(id);
    if (this.pty.isLive(id)) {
      const root = this.sessions.rootOf(id);
      if (owned && info.task && root && info.worktree && loadTask(root, info.task, [])?.status === 'done')
        this.removedWorktreeSessions.set(id, { root, info });
      this.agents.of(info)?.prepareClose?.(id);
      if (!this.pty.kill(id)) this.removedWorktreeSessions.delete(id);
    }
    this.releaseOpening(id);
    this.cancelEndedPtyRelease(id);
    const moveTimer = this.moveTimers.get(id);
    if (moveTimer) {
      clearTimeout(moveTimer);
      this.moveTimers.delete(id);
    }
    const closedTimer = this.closedExitTimers.get(id);
    if (closedTimer) {
      clearTimeout(closedTimer);
      this.closedExitTimers.delete(id);
      this.pendingClosedExits.delete(id);
    }
    this.stoppedClosingTurns.delete(id);
    this.dropChatClose(id);
    this.turnStartStatus.delete(id);
    this.closingInBackground.delete(id);
    const wasLive = isLiveState(info.state);
    const wasIdleAsleep = isIdleAsleep(info);
    const dismissOnDisk = (s: SessionInfo) => {
      // Keep `crashed` diagnostic `end_reason` intact (R11); for any other ended session without
      // `task closed`/`chat closed`, stamp `killed` so desktop clients drop the tab across restarts (T-375).
      if (
        s.state === 'ended' &&
        s.end_reason !== END_REASON_TASK_CLOSED &&
        s.end_reason !== END_REASON_CHAT_CLOSED &&
        s.end_reason !== END_REASON_KILLED
      ) {
        s.end_reason = END_REASON_KILLED;
        s.updated = nowIso();
      }
    };
    if (owned) {
      this.sessions.markExit(id, info.exit_code ?? 0, { killed: true }); // no-op when the exit was already recorded (crashed stays crashed)
      dismissOnDisk(info);
      this.persistSession(info);
      // the tab of a live or idle-asleep chat closed: its conclusions go into project memory (T-176);
      // an already-ended chat ran `chatNotes.soon()` when its process exited
      if ((wasLive || wasIdleAsleep) && !info.task && !info.parent_session) this.chatNotes.soon();
    } else if (info.state === 'ended') {
      // an ended or idle-asleep session loaded from disk: dismissing × writes `killed` on disk so
      // another desktop device does not keep the tab after a server restart (T-312, T-375)
      dismissOnDisk(info);
      this.persistSession(info);
      if (wasIdleAsleep && !info.task && !info.parent_session) this.chatNotes.soon();
    }
    this.idleSleep.forget(id);
    this.mcp.forgetParent(id);
    this.presence.onSessionEnded(id);
    this.sessionCrons.delete(id);
    this.failClaudeReady(id, new ChatRefusal(409, SEND_NOT_LIVE));
    this.subagents.onSessionRemoved(id);
    if (info.parent_session && info.agent === 'antigravity') {
      // Windows holds files until `agy.exe` finishes shutting down: remove isolated profile shortly after kill (T-275)
      const prev = this.profileDropTimers.get(id);
      if (prev) clearTimeout(prev);
      const timer = setTimeout(() => {
        if (this.profileDropTimers.get(id) === timer) this.profileDropTimers.delete(id);
        dropSubagentProfile(id);
      }, 1_500);
      timer.unref?.();
      this.profileDropTimers.set(id, timer);
    }
    if (info.agy_session) this.agyTitles.delete(info.agy_session);
    this.sessions.remove(id);
    if (!this.removedWorktreeSessions.has(id)) this.pty.release(id);
    this.idleChats.delete(id);
    this.chatWritten.delete(id);
    // closed by the person before Claude Code started: no failure of the conversation
    this.resuming.delete(id);
    this.agentRows.forget(id);
    this.withChat('сессия убрана', () => this.chat.remove(id));
    this.turnAt.delete(id);
    this.stoppedHeld.delete(id);
    this.permWaits.delete(id);
    this.needsSince.delete(id);
    this.needsFrom.delete(id);
    this.shownState.delete(id);
    this.ownBackground.delete(id);
    this.subagentHeldBg.delete(id);
    this.windows.forget(id);
    this.drafts.forget(id);
    this.reviews.onSessionEnded(id);
    this.removeSessionOrder(id);
    this.broadcast({ type: 'session-removed', id });
    const task = belongs && info.task ? this.effectiveTask(info.task) : null;
    if (task) this.broadcastTask(task, true);
    return info;
  }

  resizeSession(id: string, cols: number, rows: number): SessionInfo {
    const info = this.sessions.get(id);
    if (!info) throw new HttpError(404, { error: 'сессия не найдена — возможно, уже закрыта' });
    // the size it already has (every terminal attach sends it): the in-box ConPTY would repaint the whole screen
    if (info.cols === cols && info.rows === rows) return info;
    // a live pty that refused keeps its old size — and so does the record, so the next request tries again
    if (!this.pty.resize(id, cols, rows) && this.pty.isLive(id)) return info;
    this.sessions.resize(id, cols, rows);
    // one pty for every board: the others learn its size and take it back before they type (T-034, the phone); a terminal
    // of another project is on no board's screen
    if (this.sessions.belongs(id)) this.broadcast({ type: 'session', session: info });
    return info;
  }

  /**
   * `POST /hook/agents`: the rows of the agents panel of a live pty of this server — the terminal the command ran in
   * (QED_SESSION), else Claude Code's own id (after /clear an alias of it). Anything else (an ended session, a Claude
   * Code started outside the board) has no terminal to size here → null.
   */
  ingestAgents(ingest: AgentsIngest): SessionInfo | null {
    const own = ingest.qed_session && this.sessions.isOwned(ingest.qed_session) ? ingest.qed_session : ingest.session_id;
    if (!own) return null;
    const id = this.sessions.resolve(own);
    const info = this.sessions.get(id);
    if (!info || !this.sessions.isOwned(id) || info.exit_code !== undefined || !this.pty.isLive(id)) return null;
    this.agentRows.report(id, ingest.rows, ingest.running);
    return info;
  }

  /** `POST /hook/limits`: live Claude `rate_limits` from `statusLine` (`qed hook status`, T-273, per-account T-418). */
  ingestLiveLimits(ingest: LiveLimitsIngest): boolean {
    const own = ingest.qed_session && this.sessions.isOwned(ingest.qed_session) ? ingest.qed_session : ingest.session_id;
    const id = own ? this.sessions.resolve(own) : null;
    if (id && this.onProvider(id)) return false;
    const info = id ? this.sessions.get(id) : undefined;
    const accountId = info?.account_id ?? null;
    const activeId = this.accounts.store.activeId('claude');
    if (accountId && activeId && accountId !== activeId) {
      return this.accounts.ingestClaudeLiveLimits(accountId, ingest.windows);
    }
    this.accounts.ingestClaudeLiveLimits(accountId, ingest.windows);
    return this.limits.ingestLive(ingest.windows);
  }

  /**
   * The number of rows changed (a word from Claude Code or its silence): every board learns it with the session — a
   * session of another project as `away` (`publish`), its terminal gets the rows with the project's `state`.
   */
  private onAgentRows(id: string, rows: number): void {
    const info = this.sessions.get(id);
    if (!info) return;
    if (rows > 0) info.agent_rows = rows;
    else delete info.agent_rows;
    this.publish(info);
  }

  // ---------- the chat of a session (T-053) ---------------------------------------------------------

  /** The pty of `info` started: its chat follows the journal Claude Code is to write (a hook's transcript path wins). */
  startChat(info: SessionInfo): void {
    this.noteActivity(info.session_id);
    this.subagents.hydrateParent(info.session_id);
    const file = this.chatFileOf(info);
    this.withChat('запуск', () => this.chat.open(info.session_id, { cwd: info.cwd, file, follow: true, pty: true }));
    if (this.terminalWanted.delete(info.session_id)) this.agents.of(info)?.terminalAttached?.(info.session_id);
  }

  /**
   * A text the board types into a session (`/qed-review T-NNN`, `/qed-done T-NNN`): Claude Code's input in its pty, or
   * a message of the chat to Codex (T-229). `opts.system` marks automated server deliveries (`ReviewService`,
   * `MergeQueue`) so the work presence tracker ignores them (T-316).
   */
  typeInto(session: string, text: string, opts?: { system?: boolean }): Promise<void> {
    if (opts?.system) this.presence.markSystemInput(this.sessions.resolve(session));
    const info = this.sessions.get(session);
    // the terminal of a driven agent takes no «/qed-…» of QED's (`AGENT_CAPS.terminal_commands`): its driver sends the skill
    if (isDrivenAgent(info?.agent)) {
      const d = this.agents.of(info);
      if (d?.queuesInput?.(session)) {
        if (!info || info.exit_code !== undefined || !this.pty.isLive(session) || !d.has(session)) return Promise.reject(new ChatRefusal(409, SEND_NOT_LIVE));
        return d.send(session, text, []);
      }
      const refused = this.chatInputBlock(session);
      if (refused) return Promise.reject(new ChatRefusal(409, refused));
      if (!d?.has(session)) return Promise.reject(new ChatRefusal(409, SEND_NOT_LIVE));
      return d.send(session, text, []);
    }
    return this.input.send(session, text, () => this.chatInputBlock(session));
  }

  /** The «file» the chat of `info` follows: its driver's channel (a driven agent), else Claude Code's journal. */
  private chatFileOf(info: SessionInfo): string {
    return (
      this.agents.of(info)?.chatFile(info.session_id) ??
      journalFile(info.cwd, info.session_id, { ...process.env, ...this.accounts.envForSync('claude', info.account_id) })
    );
  }

  /**
   * What every driven agent's session needs of the App (T-249, agent/driver.ts `AgentHost`): its driver takes it at
   * its construction. The sleep and the limit hit — of the agent's own registered sleep (`registerSleep`).
   */
  agentHost(agent: DrivenAgent): AgentHost {
    return {
      log: (line) => this.log(line),
      version: packageVersion(),
      info: (id) => this.sessions.get(id),
      changed: (info) => {
        if (!info.parent_session) {
          if (info.state === 'background' && !this.subagentHeldBg.has(info.session_id)) this.recordOwnBackground(info);
          else if (info.state !== 'background' && info.state !== 'needs_input' && !this.hasOpenInteractiveAsk(info)) {
            this.ownBackground.delete(info.session_id);
          }
          this.applySubagentOverlay(info);
          if (info.state !== 'background' && info.background_kinds) delete info.background_kinds;
        }
        this.persistSession(info);
        this.publish(info);
      },
      live: (id) => this.pty.isLive(id),
      markIdle: (id) => this.markIdleChat(id),
      runHook: runQedHook(this.log, AGENT_LABEL[agent]),
      port: () => this.port,
      sleepHold: (id, respond) => {
        const sleep = this.agentSleeps.get(agent);
        const info = this.sessions.get(id);
        // a session that spends another quota of its agent works on (T-252: Antigravity on a model of another group)
        if (!sleep || (info && sleep.limits.spends?.(info) === false)) return null;
        const gate = this.sleepGateFor(agent, info?.account_id);
        if (!gate) return null;
        const h = gate.hold(id, respond);
        return h ? { drop: () => gate.drop(h) } : null;
      },
      limitHit: async () => {
        await this.agentSleeps.get(agent)?.limits.hit?.();
      },
      quotaOf: (model) => this.agentSleeps.get(agent)?.limits.quotaOf?.(model) ?? null,
      hasRunningSubagents: (id) => this.subagents.activeCount(id) > 0 || this.subagents.hasPendingWake(id),
      onTerminalUserInput: (id) => {
        this.mcp.confirmUserInput(id);
        this.subagents.onParentHumanTurnStarted(id);
      },
      onParentIdleForWake: (id) => {
        this.subagents.onParentIdleForWake(id);
        this.peerChat.onWatcherIdleForWake(id);
      },
      onSystemWakeStarted: (id) => this.onSystemWakeStarted(id),
    };
  }

  /** Delivers a signed peer-chat envelope into a top-level target session without triggering human shortcuts or presence (T-429). */
  async deliverPeerMessage(targetId: string, envelope: string): Promise<void> {
    const owner = this.sessions.resolve(targetId);
    const info = this.sessions.get(owner);
    if (!info || info.exit_code !== undefined || !this.pty.isLive(owner)) {
      throw new HttpError(409, { error: SEND_NOT_LIVE });
    }
    this.cancelChatClose(owner);
    try {
      await this.typeInto(owner, envelope, { system: true });
    } catch (e) {
      throw e instanceof ChatRefusal ? new HttpError(e.status, { error: e.message, ...(e.code ? { code: e.code } : {}) }) : e;
    }
  }

  /** Delivers a `<qed-peer-wake>` notification to an idle Claude Code watcher session (T-429). */
  async deliverClaudePeerWake(watcherId: string, envelope: string): Promise<SystemWakeResult> {
    if (this.stopping) return { status: 'deferred', reason: 'not_ready' };
    const owner = this.sessions.resolve(watcherId);
    const info = this.sessions.get(owner);
    if (!info || !this.pty.isLive(owner) || this.pendingChatCloses.get(owner)?.exiting) {
      return { status: 'deferred', reason: 'not_ready' };
    }
    if (this.restarting(owner) || this.starting.has(owner) || this.waking.has(owner)) {
      return { status: 'deferred', reason: 'not_ready' };
    }
    if (this.chat.asks.ofSession(owner).length > 0 || this.chatWaits.has(owner) || this.permWaits.has(owner)) {
      return { status: 'deferred', reason: 'open_ask' };
    }
    if (info.asleep || info.state === 'limit') {
      return { status: 'deferred', reason: 'limit_sleep' };
    }
    if (info.state === 'running' || info.state === 'starting' || this.input.busy(owner)) {
      return { status: 'deferred', reason: 'busy' };
    }
    const refused = this.chatInputBlock(owner);
    if (refused) return { status: 'deferred', reason: 'busy' };
    try {
      this.presence.markSystemInput(owner);
      await this.input.send(owner, envelope, () => this.chatInputBlock(owner));
      this.onSystemWakeStarted(owner);
      return { status: 'delivered' };
    } catch (e) {
      return { status: 'failed', error: (e as Error).message || 'не удалось доставить пробуждение Claude Code' };
    }
  }

  /** Delivers a hidden subagent mailbox wake to a driven parent session, strictly bypassing `prepareOutgoing` and `MessageOriginals` (T-391). */
  async deliverSystemWake(id: string, payload: string): Promise<SystemWakeResult> {
    if (this.stopping) return { status: 'deferred', reason: 'not_ready' };
    const owner = this.sessions.resolve(id);
    const info = this.sessions.get(owner);
    if (!info || !this.pty.isLive(owner) || this.pendingChatCloses.get(owner)?.exiting) {
      return { status: 'deferred', reason: 'not_ready' };
    }
    const driver = this.agents.of(info);
    if (!driver?.deliverSystemWake || !driver.has(owner)) {
      return { status: 'deferred', reason: 'not_ready' };
    }
    if (this.restarting(owner) || this.starting.has(owner) || this.waking.has(owner)) {
      return { status: 'deferred', reason: 'not_ready' };
    }
    if (this.chat.asks.ofSession(owner).length > 0 || this.chatWaits.has(owner) || this.permWaits.has(owner)) {
      return { status: 'deferred', reason: 'open_ask' };
    }
    return driver.deliverSystemWake(owner, payload);
  }

  /** Marks a hidden system wake turn so work presence never treats it as human input (T-391). */
  private onSystemWakeStarted(id: string): void {
    const owner = this.sessions.resolve(id);
    const info = this.sessions.get(owner);
    if (!info || info.parent_session) return;
    this.presence.markSystemInput(owner);
    this.noteActivity(owner);
  }

  /** Profile instructions for a driven agent session when `info.profile` matches its agent (T-283). */
  /**
   * The agent roles of a main session of Codex or Antigravity (T-293, src/shared/roles.ts `rolesContext`): its thread's
   * instructions carry them, so they live through the agent's compaction; a role on the session's own model is left
   * out; a live child subagent gets none. Read at the thread's start: a change applies to the next one.
   */
  rolesPromptOf(info: SessionInfo): string | undefined {
    if (info.parent_session) return undefined;
    try {
      const agent = agentOf(info);
      const choice: SessionChoice =
        agent === 'codex'
          ? { agent, profile: info.profile ?? null, model: info.codex_model ?? null, provider: info.codex_provider ?? null }
          : agent === 'antigravity'
            ? { agent, profile: info.profile ?? null, model: info.agy_model ?? null, provider: info.agy_provider ?? null }
            : { agent, profile: info.profile ?? null };
      const profiles = [...readProfiles(this.settingsFile), ...readProviderModelProfiles(this.settingsFile)];
      const text = rolesContext(readRoles(this.settingsFile), choice, profiles, providerNameOf(this.settingsFile), readSettings(this.settingsFile)).text;
      return text || undefined;
    } catch (e) {
      this.log(`сессия ${info.session_id}: роли агентов не прочитаны: ${(e as Error).message}`);
      return undefined;
    }
  }

  private activeProfileOf(info: SessionInfo | undefined): ModelProfile | null {
    if (!info?.profile) return null;
    return readProfiles(this.settingsFile).find((x) => x.id === info.profile && profileAgent(x) === agentOf(info)) ?? null;
  }

  private profilePromptOf(info: SessionInfo): string | undefined {
    const p = this.activeProfileOf(info);
    return profileUsesBackgroundPrompt(p) ? p!.prompt : undefined;
  }

  /** Whether `info`'s active profile uses custom delivery (`layout_switch` or `send_mode=file`). */
  profileUsesCustomDelivery(info: SessionInfo | undefined): boolean {
    const p = this.activeProfileOf(info);
    return !!p && (profileLayoutSwitch(p) || profileSendMode(p) === 'file');
  }

  /** Resolves a raw sent/journal text back to its recorded readable original for `session` (T-328, T-367). */
  resolveOriginalText(session: string, raw: string, atIso?: string): string {
    return this.originals.resolveRawText(session, raw, atIso);
  }

  /**
   * Applies long-paste expansion (T-406) and the active profile's outgoing message transforms (T-328: layout switch
   * and/or file delivery), recording the compact original text (and any saved TXT files) in `this.originals` before
   * handing the message to the agent. Plain profiles without pastes, empty texts and chat commands pass through unchanged.
   */
  async prepareOutgoing(
    owner: string,
    info: SessionInfo | undefined,
    originalText: string,
    pastes: readonly ChatPasteInput[] = [],
    opts: { pasteMode?: LongPasteMode; maxChars?: number } = {},
  ): Promise<{ text: string; rollback: () => Promise<void> }> {
    const noop = { text: originalText, rollback: async () => {} };
    const hasPastes = pastes.length > 0;
    if (!hasPastes && (!originalText.trim() || isChatCommand(originalText) || isCodexQuestionReplyText(originalText))) return noop;
    const prof = this.activeProfileOf(info);
    const layout = !!prof && profileLayoutSwitch(prof);
    const viaFile = !!prof && profileSendMode(prof) === 'file';
    if (!hasPastes && !layout && !viaFile) return noop;

    let savedPastes: SavedPasteFile[] = [];
    const writtenPastePaths: string[] = [];
    let body = originalText;
    let displayOriginal = originalText;
    const mode: LongPasteMode = opts.pasteMode ?? readSettings(this.settingsFile).long_paste_mode;

    if (hasPastes) {
      // Ensure every supplied paste has a placeholder in the message (append missing tokens cleanly for API callers).
      for (const p of pastes) {
        if (!displayOriginal.includes(p.token)) {
          displayOriginal = displayOriginal.trim() ? `${displayOriginal}\n${p.token}` : p.token;
        }
      }
      try {
        savedPastes = await this.pasteFiles.save(info?.cwd ?? '', owner, pastes, { layoutSwitch: layout });
      } catch (e) {
        throw new Error(`текстовая вставка не сохранена в файл: ${(e as Error).message}`);
      }
      for (const s of savedPastes) writtenPastePaths.push(...s.writtenPaths);
      const replacements = new Map<string, string>();
      for (const s of savedPastes) {
        if (mode === 'file') {
          replacements.set(s.token, `\`${s.agentPath}\``);
        } else {
          replacements.set(s.token, layout ? ruToEnLayout(s.text) : s.text);
        }
      }
      body = expandPastePlaceholders(displayOriginal, replacements, layout ? ruToEnLayout : undefined);
      const maxChars = opts.maxChars ?? (info?.parent_session ? SUBAGENT_PROMPT_MAX : CHAT_SEND_MAX);
      if (mode === 'inline' && !viaFile && body.length > maxChars) {
        await this.pasteFiles.remove(writtenPastePaths);
        throw new ChatRefusal(
          400,
          `сообщение с развёрнутыми вставками длиннее ${groupDigits(maxChars)} символов — сократи текст или переключи отправку длинной вставки на «Файлом» в настройках`,
        );
      }
    } else {
      body = layout ? ruToEnLayout(originalText) : originalText;
    }

    let filePath: string | undefined;
    let sent = body;
    if (viaFile) {
      try {
        filePath = await this.messageFiles.save(info?.cwd ?? '', owner, body);
      } catch (e) {
        await this.pasteFiles.remove(writtenPastePaths);
        throw new Error(`сообщение не сохранено во временный файл: ${(e as Error).message}`);
      }
      sent = fileReferencePrompt(filePath);
    }
    const storedFiles: StoredUserFile[] = savedPastes.map((s) => s.viewerFile);
    if (sent === displayOriginal && !storedFiles.length) return noop;
    const rec = this.originals.record(owner, sent, displayOriginal, new Date().toISOString(), filePath, storedFiles);
    let rolledBack = false;
    return {
      text: sent,
      rollback: async () => {
        if (rolledBack) return;
        rolledBack = true;
        this.originals.drop(owner, rec.id);
        if (filePath) await this.messageFiles.remove(filePath);
        if (writtenPastePaths.length) await this.pasteFiles.remove(writtenPastePaths);
      },
    };
  }

  /**
   * Returns a denial explanation when `board_subagents` is enabled and an engine tries to invoke an ordinary
   * built-in subagent instead of QED's live board subagents (`MCP qed` / `qed agent`), or `null` when allowed
   * (switch off, special built-in exception such as Antigravity `image-generator`, or non-spawn tool like `SendMessage`).
   */
  boardSubagentDenial(
    info: Pick<SessionInfo, 'subagent_depth'>,
    engine: 'claude' | 'antigravity' | undefined,
    tool: string | undefined,
    subagentType: string | undefined,
  ): string | null {
    if (readSettings(this.settingsFile).board_subagents === false) return null;
    if (engine === 'antigravity' && tool === 'invoke_subagent') {
      if (isAgyBuiltinSubagentException(subagentType)) return null;
      return (info.subagent_depth ?? 0) >= SUBAGENT_DEPTH_MAX ? BOARD_SUBAGENT_DEPTH_DENY_REASON : AGY_BOARD_SUBAGENT_DENY_REASON;
    }
    if (engine === 'claude' && (tool === 'Agent' || tool === 'Task')) {
      if (isClaudeBuiltinSubagentException(subagentType)) return null;
      return (info.subagent_depth ?? 0) >= SUBAGENT_DEPTH_MAX ? BOARD_SUBAGENT_DEPTH_DENY_REASON : CLAUDE_BOARD_SUBAGENT_DENY_REASON;
    }
    return null;
  }

  /** Resolved effective storage directories (`projects_dir`, `artifacts_dir`, `reports/`, `scratch/`) for this board (T-376). */
  storageDirs(settings: BoardSettings = readSettings(this.settingsFile)): ResolvedStorageDirs {
    return resolveStorageDirs(settings, {
      qedHomeDir: path.dirname(this.settingsFile),
      projectsFile: this.projects.file,
      recentFile: this.recentFile,
    });
  }

  /** Active home-root/system write guard context, or `null` when disabled via setting or `QED_ALLOW_HOME_WRITE=1` (T-376). */
  homeGuardContext(cwd?: string, settings: BoardSettings = readSettings(this.settingsFile)): HomeGuardContext | null {
    if (!isHomeGuardEnabled(settings, process.env)) return null;
    return buildHomeGuardContext(settings, {
      qedHomeDir: path.dirname(this.settingsFile),
      projectsFile: this.projects.file,
      recentFile: this.recentFile,
      ...(cwd ? { cwd } : {}),
    });
  }

  /**
   * `POST /hook/guard` synchronous Claude Code PreToolUse write guard (T-376): blocks stray writes to home root (~),
   * new 1st-level folders in ~, nonexistent 1st-level subfolders in ~, drive roots and OS system folders.
   */
  homeGuardHookDecision(header: string | undefined, body: unknown): HookAnswer | null {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
    const b = body as Record<string, unknown>;
    const event = typeof b.hook_event_name === 'string' ? b.hook_event_name : 'PreToolUse';
    if (event !== 'PreToolUse') return null;
    const tool = typeof b.tool_name === 'string' ? b.tool_name.trim() : '';
    if (!tool) return null;
    let sessionCwd: string | undefined;
    for (const raw of [header, claudeSessionOf(body)]) {
      if (!raw) continue;
      const owner = this.sessions.resolve(raw);
      const found = this.sessions.get(owner);
      if (found?.cwd) {
        sessionCwd = found.cwd;
        break;
      }
    }
    const payloadCwd = typeof b.cwd === 'string' && b.cwd.trim() ? b.cwd.trim() : undefined;
    const ctx = this.homeGuardContext(payloadCwd ?? sessionCwd);
    if (!ctx) return null;
    const verdict = checkClaudeToolWrite(tool, b.tool_input, ctx);
    if (verdict.allow) return null;
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: verdict.reason } };
  }

  /**
   * `POST /hook/ask` guard for top-level and child Claude Code sessions (T-373): denies ordinary `Agent`/`Task`
   * PreToolUse calls when `board_subagents` is enabled, even if `~/.claude/settings.json` lacks `qed hook agent-call`.
   * Never returns `updatedInput`, so it cannot race with `qed hook agent-call` when allowed.
   */
  boardSubagentHookDecision(header: string | undefined, body: unknown): HookAnswer | null {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
    const b = body as Record<string, unknown>;
    const event = typeof b.hook_event_name === 'string' ? b.hook_event_name : 'PreToolUse';
    if (event !== 'PreToolUse') return null;
    const tool = typeof b.tool_name === 'string' ? b.tool_name.trim() : '';
    if (tool !== 'Agent' && tool !== 'Task') return null;
    let info: SessionInfo | undefined;
    for (const raw of [header, claudeSessionOf(body)]) {
      if (!raw) continue;
      const owner = this.sessions.resolve(raw);
      const found = this.sessions.get(owner);
      if (found) {
        info = found;
        break;
      }
    }
    if (!info) return null;
    const input = b.tool_input && typeof b.tool_input === 'object' && !Array.isArray(b.tool_input)
      ? (b.tool_input as Record<string, unknown>)
      : null;
    const subagentType = typeof input?.subagent_type === 'string' ? input.subagent_type.trim() : undefined;
    const reason = this.boardSubagentDenial(info, 'claude', tool, subagentType);
    if (!reason) return null;
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
  }

  /**
   * Applies board-subagent priority blocking (T-373) and the active profile's outgoing message transforms
   * (`layout_switch` and/or `send_mode=file`, T-367) to a built-in engine subagent call (`POST /hook/subagent-call`):
   * Antigravity (`invoke_subagent`/`send_message`/`swarm`) and Claude Code (`Agent`/`Task`/`SendMessage`).
   * Records readable originals in `this.originals` (RAM + disk) when transformed.
   */
  async prepareSubagentCall(header: string | undefined, raw: unknown): Promise<SubagentCallDeliveryResponse> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { transformed: false, text: '' };
    const body = raw as Partial<SubagentCallDeliveryRequest>;
    const text = typeof body.text === 'string' ? body.text : '';
    const original = typeof body.original === 'string' && body.original ? body.original : text;
    if (!header) return { transformed: false, text };
    const owner = this.sessions.resolve(header);
    const info = this.sessions.get(owner);
    if (!info) return { transformed: false, text };
    // Read-only children are denied subagent tools by readonly hooks; never write orphan temp files or originals.
    if (this.subagents.isReadOnly(owner)) return { transformed: false, text };
    const denyReason = this.boardSubagentDenial(
      info,
      body.engine,
      typeof body.tool === 'string' ? body.tool.trim() : undefined,
      typeof body.subagent_type === 'string' ? body.subagent_type.trim() : undefined,
    );
    if (denyReason) return { transformed: false, text, deny: true, reason: denyReason };
    if (!text.trim() || isChatCommand(original)) return { transformed: false, text };
    const prof = this.activeProfileOf(info);
    if (!prof) return { transformed: false, text };
    const layout = profileLayoutSwitch(prof);
    const viaFile = profileSendMode(prof) === 'file';
    if (!layout && !viaFile) return { transformed: false, text };

    const layoutBody = layout ? ruToEnLayout(text) : text;
    const nonSelfNote =
      'Note: Cyrillic text below is typed on an English QWERTY keyboard layout (Russian JCUKEN keys mapped to Latin QWERTY). Decode it mentally and follow the task.';
    const hasBgPrompt = profileUsesBackgroundPrompt(prof) && !this.subagents.isNoPrompt(owner);
    const needLayoutNote = layout && layoutBody !== text && (body.external_system_prompt === true || !hasBgPrompt);
    const effectiveBody = needLayoutNote ? `${nonSelfNote}\n\n${layoutBody}` : layoutBody;
    let filePath: string | undefined;
    let sent = effectiveBody;
    if (viaFile) {
      const cwd = info.cwd || (typeof body.cwd === 'string' ? body.cwd.trim() : '');
      filePath = await this.messageFiles.save(cwd, owner, effectiveBody);
      sent = fileReferencePrompt(filePath);
    }
    if (sent === text) return { transformed: false, text };
    this.originals.record(owner, sent, original, new Date().toISOString(), filePath);
    return { transformed: true, text: sent, ...(filePath ? { file: filePath } : {}) };
  }

  /** Per-session `model_catalog_json` for a Codex thread on a QED provider (T-323); undefined for built-in OpenAI models. */
  private codexProviderCatalog(info: SessionInfo): string | undefined {
    if (!info.codex_provider) return undefined;
    const provider = readProviders(this.settingsFile).find((p) => p.id === info.codex_provider);
    if (!provider) return undefined;
    try {
      return writeProviderCatalog(info.session_id, provider) ?? undefined;
    } catch (e) {
      this.log(`сессия ${info.session_id}: каталог моделей Codex не записан: ${(e as Error).message}`);
      return undefined;
    }
  }

  /** What a session on Codex needs of the App (codex/session.ts `CodexApp`): the common host and Codex's own. */
  private codexApp(): CodexApp {
    const host = this.agentHost('codex');
    return {
      log: host.log,
      version: host.version,
      info: host.info,
      changed: host.changed,
      hookEnv: (info) => hostEnv(info, this.port, process.env, this.settingsFile),
      live: host.live,
      markIdle: host.markIdle,
      runHook: host.runHook,
      port: host.port,
      onTerminalUserInput: host.onTerminalUserInput,
      onParentIdleForWake: host.onParentIdleForWake,
      onSystemWakeStarted: host.onSystemWakeStarted,
      policyCeiling: (info) => {
        const readOnly = !!info.parent_session && this.subagents.isReadOnly(info.session_id);
        return allowedCodexSandbox(readSettings(this.settingsFile), readOnly);
      },
      accessLevel: (info) => (info.parent_session ? this.subagents.accessLevelOf(info.session_id) : 'full'),
      canAutoAllowReadOnly: (info) => (info.parent_session ? this.subagents.canAutoAllowReadOnly(info.session_id) : false),
      onPolicyChanged: (id) => {
        if (this.pty.isLive(id)) this.pty.setMeta?.(id, this.ptyMeta(id));
      },
      writableRoots: () => [this.storageDirs().artifactsDir],
      homeGuard: (cwd) => this.homeGuardContext(cwd),
      threadParams: (info) => {
        const childAccess: SubagentAccessLevel = info.parent_session ? this.subagents.accessLevelOf(info.session_id) : 'full';
        const readOnly = childAccess !== 'full';
        const settings = readSettings(this.settingsFile);
        const sandbox = allowedCodexSandbox(settings, readOnly);
        return threadParams(
          info,
          undefined,
          sandbox,
          this.profilePromptOf(info),
          this.rolesPromptOf(info),
          this.codexProviderCatalog(info),
          settings.disabled_skills,
          this.profileUsesCustomDelivery(info),
          settings.board_subagents !== false,
          { dirs: this.storageDirs(settings), protectHomeRoot: settings.protect_home_root !== false },
          info.parent_session ? childAccess : undefined,
          settings.subagent_delivery !== 'wait',
          isWindowsWithoutWsl(),
        );
      },
      skillRoots: () => {
        const disabled = readSettings(this.settingsFile).disabled_skills ?? [];
        return codexSkillRoots(disabled, { stageDir: path.join(path.dirname(this.settingsFile), 'codex-skills') });
      },
      providerCatalog: (info) => this.codexProviderCatalog(info),
      // the sleep at Codex's limit (T-232): a turn a session would start waits at its gate
      sleepHold: host.sleepHold,
      limitHit: () => this.codexLimits.hit(),
      limitsUpdated: (params, accountId) => {
        this.accounts.ingestCodexLiveLimits(accountId, params);
        const activeId = this.accounts.store.activeId('codex');
        if (!accountId || !activeId || accountId === activeId) {
          this.codexLimits.update(params);
        }
      },
      accountEnv: (accountId) => {
        const ov = this.accounts.envForSync('codex', accountId);
        return ov.CODEX_HOME ? { ...process.env, ...ov } : process.env;
      },
      onTurnEnded: (id, outcome) => {
        if (outcome.status === 'interrupted' || outcome.status === 'failed') this.cancelChatClose(id);
        this.subagents.onCodexTurnEnded(id, outcome);
        this.maybeFireQueuedReview(id, outcome.status === 'completed');
        const info = this.sessions.get(id);
        if (info && !info.parent_session) {
          this.peerChat.onTargetTurnEnded(id, outcome);
          this.peerChat.onWatcherIdleForWake(id);
        }
      },
    };
  }

  /** The chat never costs the board its sessions: a failure of it is a line in the journal. */
  private withChat(what: string, fn: () => void): void {
    try {
      fn();
    } catch (e) {
      this.log(`чат (${what}): ${(e as Error).message}`);
    }
  }

  /**
   * `chat-open` of a board: the chat of the session, opened now when it has none — a session that ended before this
   * server started (known from its file), one started outside the board, one of another project; its journal is
   * followed while the session lives. The terminal's own id (an alias after /clear resolves to it); null — the server
   * does not know the session.
   */
  /** Session metadata for opening a chat channel: live/registered session, else persisted historical child subagent (T-306). */
  private sessionInfoForChat(id: string): SessionInfo | undefined {
    return this.sessions.get(id) ?? this.subagents.historicalSession(id);
  }

  /** Opens the chat of `id` for a board (live, ended, or persisted historical child subagent, T-306). */
  openChat(id: string): string | null {
    const owner = this.sessions.resolve(id);
    const info = this.sessions.get(owner);
    if (!info) {
      const hist = this.subagents.historicalSession(owner);
      if (!hist) return null;
      this.subagents.hydrateParent(hist.session_id);
      if (!this.chat.has(hist.session_id)) {
        const file =
          this.agents.of(hist)?.chatFile(hist.session_id) ??
          this.subagents.historicalTranscript(hist.session_id) ??
          journalFile(hist.cwd, hist.session_id);
        this.chat.open(hist.session_id, { cwd: hist.cwd, file, follow: false, pty: false });
      }
      return hist.session_id;
    }
    this.subagents.hydrateParent(owner);
    const pty = this.pty.isLive(owner);
    if (!this.chat.has(owner) || pty) {
      const follow = pty || (!this.sessions.isOwned(owner) && isLiveState(info.state));
      const file = this.chatFileOf(info);
      this.chat.open(owner, { cwd: info.cwd, file, follow, pty });
    }
    return owner;
  }

  /**
   * The session a chat hook of Claude Code names: its header (env QED_SESSION of the pty), else its own session id (an
   * alias after /clear resolves to the terminal) — one with a chat here; null — none.
   */
  private chatSessionOf(header: string | undefined, claudeId: string): string | null {
    for (const id of [header, claudeId]) {
      if (!id) continue;
      const owner = this.sessions.resolve(id);
      if (this.chat.has(owner)) return owner;
    }
    return null;
  }

  /** `POST /hook/display`: a batch of the text Claude prints (its answer went out before: Claude Code waits for it). */
  chatDisplay(header: string | undefined, body: unknown): void {
    const d = parseDisplayInput(body);
    if (!d) return;
    const id = this.chatSessionOf(header, claudeSessionOf(body));
    if (id) {
      this.chat.display(id, d);
      this.noteActivity(id);
    }
  }

  /**
   * `POST /hook/ask` for child Claude Code subagents (T-313):
   * - `EnterPlanMode` / `ExitPlanMode` are always denied immediately so subagents never hang waiting for plan approval.
   * - For read-only (`mode: 'plan'`) children, `PreToolUse` / `PermissionRequest` calls are filtered synchronously via
   *   `isReadOnlyClaudeTool`: allowlisted read-only `Bash`/`PowerShell` commands pass (`LET_GO`), writes/mutations deny.
   * - Top-level (non-subagent) sessions always return `null` and keep interactive chat buttons (D-2026-10-26-T095/T096).
   */
  subagentHookDecision(header: string | undefined, body: unknown): HookAnswer | null {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
    const b = body as Record<string, unknown>;
    let childId: string | null = null;
    for (const raw of [header, claudeSessionOf(body)]) {
      if (!raw) continue;
      const owner = this.sessions.resolve(raw);
      if (this.sessions.get(owner)?.parent_session) {
        childId = owner;
        break;
      }
    }
    if (!childId) return null;

    const event = typeof b.hook_event_name === 'string' ? b.hook_event_name : 'PreToolUse';
    const tool = typeof b.tool_name === 'string' ? b.tool_name.trim() : '';
    const deny = (reason: string): HookAnswer =>
      event === 'PermissionRequest'
        ? { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: reason } } }
        : { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };

    if (tool === 'EnterPlanMode' || tool === 'ExitPlanMode') {
      return deny('Дочерний субагент работает без режима плана — выполни задачу напрямую и верни итоговый ответ текстом.');
    }

    const accessLevel = this.subagents.accessLevelOf(childId);
    if (accessLevel !== 'full') {
      const cwd = this.sessions.get(childId)?.cwd ?? '';
      if (event === 'PreToolUse') {
        if (tool === 'AskUserQuestion') return null;
        const verdict = isReadOnlyClaudeTool(b, { accessLevel, cwd, checkReadPaths: true });
        return verdict.allow ? LET_GO : deny(verdict.reason);
      }
      if (event === 'PermissionRequest') {
        const verdict = isReadOnlyClaudeTool(b, { accessLevel, cwd });
        if (!verdict.allow) return deny(verdict.reason);
        if (canAutoAllowReadOnlyClaudePermission(b, { cwd, allowFull: this.subagents.canAutoAllowReadOnly(childId), accessLevel })) {
          return permissionAllowedBody();
        }
        return null;
      }
    }

    return null;
  }

  /**
   * `POST /hook/ask`: a question or the plan of a live board session waits for a board's answer (`respond`, once), a
   * permission (T-095) — for a board's answer or the one given in Claude Code's window in the terminal; null — nothing
   * is held (another event, AskUserQuestion's permission, no chat, the process is gone): the hook answers `{}` at once.
   */
  chatAsk(header: string | undefined, body: unknown, respond: (answer: HookAnswer) => void): string | null {
    const a = parseAskInput(body);
    const p = a ? null : parsePermissionInput(body);
    const input = a ?? p;
    if (!input) return null;
    const id = this.chatSessionOf(header, input.sessionId);
    if (!id || !this.pty.isLive(id)) return null;
    return (a ? this.chat.holdAsk(id, a, respond) : this.chat.holdPermission(id, input, respond))?.id ?? null;
  }

  /**
   * `POST /hook/ask` with the PermissionRequest of ExitPlanMode (it follows the plan's held PreToolUse): answered at once
   * — the board's decision on the plan, or `{}` and Claude Code shows its window; null — not that request.
   */
  chatPlanPermission(header: string | undefined, body: unknown): HookAnswer | null {
    const p = parsePlanPermission(body);
    if (!p) return null;
    const id = this.chatSessionOf(header, p.sessionId);
    return id ? this.chat.planPermission(id, p) : LET_GO;
  }

  /**
   * `POST /hook/subagent` (T-153): the SubagentStart of an agent of a board session → the instructions of the session's
   * profile as the agent's context (`subagentAnswer`). The header names the terminal (an id after `/clear` resolves to
   * it); `{}` — another event, no profile, a profile without instructions.
   */
  chatSubagent(header: string | undefined, body: unknown): HookAnswer {
    const type = subagentStartType(body);
    if (type === null) return LET_GO;
    const named = header ?? claudeSessionOf(body);
    const owner = named ? this.sessions.resolve(named) : undefined;
    if (owner && this.subagents.isNoPrompt(owner)) return LET_GO;
    const profile = owner ? this.sessions.get(owner)?.profile : undefined;
    const p = profile ? this.providers.findProfile(profile) : null;
    return subagentAnswer(type, p, p ? profileFile(profilesDir(this.settingsFile), p.id) : '');
  }

  /** Claude Code dropped a held request (Esc in the terminal stopped the turn). */
  chatDropAsk(ask: string): void {
    this.chat.dropAsk(ask);
  }

  // ---------- the sleep at the limit (T-101) ----------------------------------------------------

  /**
   * `POST /hook/gate`: a call of a board session (its tool, its agent's tool, a turn) while the agents sleep at the limit
   * waits for `respond`; awake → null, the hook answers `{}` at once. The header names the terminal (an id after
   * `/clear` resolves to it); an unknown one is held all the same — the limit is the login's.
   */
  sleepHold(header: string | undefined, respond: () => void): SleepHold | null {
    const id = header ? this.sessions.resolve(header) : null;
    const known = id && this.sessions.has(id) ? id : null;
    const info = known ? this.sessions.get(known) : undefined;
    // a session on a model provider (T-134) spends no Claude login: the sleep at its limit does not hold it
    if (known && this.onProvider(known)) return null;
    const gate = this.sleepGateFor('claude', info?.account_id);
    if (!gate) return null;
    return gate.hold(known, respond);
  }

  /** The session runs on a profile with a model provider (T-134). */
  private onProvider(id: string): boolean {
    const profile = this.sessions.get(id)?.profile;
    return !!profile && !!this.providers.findProfile(profile)?.provider;
  }

  /** The first held call of a session / its last one went: the board says «спит до сброса лимита» on it, or stops. */
  private onSessionHeld(id: string, until: string | null): void {
    const info = this.sessions.get(id);
    if (!info) return;
    if (until) {
      if (info.asleep === until) return;
      info.asleep = until;
      if (!info.parent_session) this.peerChat.onTargetLimitSleep(id, until);
    } else {
      if (!info.asleep) return;
      delete info.asleep;
    }
    this.publish(info);
  }

  /** Every board learns the sleep; the phone — when it begins, moves its wake-up and ends. */
  private onSleepChanged(sleep: LimitSleep | null, prev: LimitSleep | null, why?: WakeReason): void {
    this.broadcast({ type: 'limit-sleep', sleep });
    if (sleep && (!prev || prev.until !== sleep.until)) this.emit('notice', { tag: LIMIT_SLEEP_TAG, body: sleepNoticeText(sleep, Date.now()), url: '/' });
    if (!sleep && prev && why) {
      // replaces the phone's «спят до …»; the board that woke them or switched the sleep off knows it — the toast only for the reset
      this.emit('notice', { tag: LIMIT_SLEEP_TAG, body: wakeNoticeText(why), url: '/' });
      if (why === 'reset') {
        this.toast('info', wakeNoticeText(why));
        this.presence.onAutoWakeFromLimit();
      }
    }
    if (!sleep && prev) {
      this.peerChat.onAgentLimitWoke('claude');
    }
  }

  /**
   * The same of the sleep at a driven agent's own limit (T-232 Codex, T-249): the boards, the phone; and a session whose
   * turn failed on the limit before the numbers showed it takes its place at the gate now (its driver's `sleepBegan`).
   */
  private onAgentSleepChanged(agent: DrivenAgent, sleep: LimitSleep | null, prev: LimitSleep | null, why?: WakeReason): void {
    this.broadcast(agentSleepEvent(agent, sleep));
    const tag = AGENT_SLEEP_TAG[agent];
    if (sleep && (!prev || prev.until !== sleep.until)) this.emit('notice', { tag, body: sleepNoticeText(sleep, Date.now()), url: '/' });
    if (sleep && !prev) this.agents.get(agent)?.sleepBegan();
    if (!sleep && prev && why) {
      this.emit('notice', { tag, body: wakeNoticeText(why, agent), url: '/' });
      if (why === 'reset') {
        this.toast('info', wakeNoticeText(why, agent));
        this.presence.onAutoWakeFromLimit();
      }
    }
    if (!sleep && prev) {
      this.subagents.onAgentLimitWoke(agent);
      this.peerChat.onAgentLimitWoke(agent);
    }
  }

  // ---------- automatic idle sleep & wake (T-312) -----------------------------------------------

  // ---------- where a message came from (T-314) --------------------------------------------------

  /**
   * A person typed into session `id` (or its owner): from a device (its id) or this PC (null). `qed hook
   * user-prompt-submit` tells the session (`sessionOrigin`): «сюда», «тут» are that device; `qed device --to here` sends
   * there. A device's message is told every time; the PC's — once after a device's, then nothing.
   */
  noteOrigin(id: string, device: string | null, message = false): void {
    const owner = this.sessions.resolve(id);
    const prev = this.origins.get(owner);
    const told = device === null && (!prev || prev.device === null) ? (prev?.told ?? true) : false;
    // a new message: the device of the one before is no more «сюда» (its own hook fixes it again)
    const keep = !message && prev && prev.msg !== undefined;
    this.origins.delete(owner); // the oldest-used go first past 500
    this.origins.set(owner, { device, told, ...(keep ? { msg: prev.msg } : {}) });
    if (this.origins.size > 500) this.origins.delete(this.origins.keys().next().value as string);
  }

  /**
   * Where the last message of session `id` came from; `take` — its hook reads it as the message is sent: `tell` is spent
   * for the PC, and the message's device is fixed for `sessionHere`. null — nobody typed yet.
   */
  sessionOrigin(id: string, take: boolean): { device: string | null; tell: boolean } | null {
    const o = this.origins.get(this.sessions.resolve(id));
    if (!o) return null;
    const tell = o.device !== null || !o.told;
    if (take) {
      o.told = true;
      o.msg = o.device;
    }
    return { device: o.device, tell };
  }

  /**
   * «Сюда» of session `id` for `qed device`: the device of the message Claude works on (fixed by its hook), else of the
   * last typing. null — nobody typed yet.
   */
  sessionHere(id: string): { device: string | null } | null {
    const owner = this.sessions.resolve(id);
    // a subagent of the session: «сюда» is where its parent's message came from
    const parent = this.sessions.get(owner)?.parent_session;
    const o = this.origins.get(owner) ?? (parent ? this.origins.get(this.sessions.resolve(parent)) : undefined);
    if (!o) return null;
    return { device: o.msg !== undefined ? o.msg : o.device };
  }

  /** Records real user or agent activity on `id` (or its owner if an alias), resetting its idle clock. */
  noteActivity(id: string, opts?: { cancelSleep?: boolean }): void {
    const owner = this.sessions.resolve(id);
    if (!this.sessions.isOwned(owner)) return;
    this.idleSleep.touch(owner, undefined, opts);
  }

  /**
   * Non-null reason why `info` must NOT be put to idle sleep right now (T-312, T-408): active turn, background work,
   * active subagents (QED or native), pending subagent wakes, active schedule/cron (including Antigravity standing
   * daemon crons and Claude Code `session_crons`), limit sleep, held question/permission, pending review, close,
   * release, restart or move. Finished idle child subagents are eligible for short-timeout sleep and do not block
   * their parent's idle sleep.
   */
  idleProtectReason(info: SessionInfo): string | null {
    const id = info.session_id;
    if (this.stopping || !this.sessions.isOwned(id) || !this.pty.isLive(id)) return 'not-live';
    if (info.asleep) return 'limit-sleep';
    const driver = this.agents.of(info);
    if (info.parent_session) {
      const parentDead = this.subagentParentState(id) === 'dead';
      const subReason = this.subagents.idleProtectReason(id, { parentDead });
      if (subReason) return subReason;
      const runIdle = this.subagents.idleRunInfo(id);
      const failedOrStopped = runIdle !== null && (runIdle.status === 'failed' || runIdle.status === 'stopped');
      if (info.state !== 'waiting' && info.state !== 'limit') {
        if (!(failedOrStopped && info.state === 'starting' && !this.input.busy(id) && !driver?.busy(id))) return info.state;
      }
      if (this.sessions.childrenOf(id).some((c) => !this.subagents.hasRun(c.session_id) && this.pty.isLive(c.session_id))) {
        return 'qed-subagent';
      }
      if (this.agentRows.running(id) > 0) return 'claude-subagent';
      if (this.sessionCrons.has(id)) return 'session-cron';
      if (driver?.holdsIdle?.(id)) {
        if (!(failedOrStopped && !driver.busy(id) && !driver.hasOpenAsk?.(id))) return 'agent-active';
      }
      if (this.input.busy(id)) return 'input-busy';
      if (
        this.chat.asks.ofSession(id).length > 0 ||
        this.chatWaits.has(id) ||
        this.permWaits.has(id) ||
        driver?.hasOpenAsk?.(id)
      ) {
        return 'held-ask';
      }
      if (
        this.restarting(id) ||
        this.starting.has(id) ||
        this.waking.has(id) ||
        this.pendingClosedExits.has(id) ||
        this.pendingChatCloses.has(id) ||
        this.closingInBackground.has(id) ||
        this.stoppedClosingTurns.has(id)
      ) {
        return 'transition';
      }
      if (info.move) return 'moving';
      return null;
    }
    if (info.state !== 'waiting' && info.state !== 'limit') return info.state;
    if (this.subagents.activeCount(id) > 0 || this.subagents.hasPendingWake(id)) return 'qed-subagent';
    if (this.peerChat.activeWatchCount(id) > 0 || this.peerChat.hasPendingWake(id)) return 'peer-watch';
    if (this.hasProtectedLiveDescendant(id)) return 'qed-subagent';
    if (this.agentRows.running(id) > 0) return 'claude-subagent';
    if (this.sessionCrons.has(id)) return 'session-cron';
    if (driver?.holdsIdle?.(id)) return 'agent-active';
    if (this.input.busy(id)) return 'input-busy';
    if (this.chat.asks.ofSession(id).length > 0 || this.chatWaits.has(id) || this.permWaits.has(id)) return 'held-ask';
    if (
      this.restarting(id) ||
      this.starting.has(id) ||
      this.waking.has(id) ||
      this.pendingClosedExits.has(id) ||
      this.pendingChatCloses.has(id) ||
      this.closingInBackground.has(id) ||
      this.stoppedClosingTurns.has(id)
    )
      return 'transition';
    if (info.move) return 'moving';
    const root = this.sessions.rootOf(id);
    if (info.task && root) {
      if (this.reviews.hasActiveOrQueued(root, info.task)) return 'review';
      if (this.closeRequested(root, info.task) || this.releaseHolds(root, info.task)) return 'closing';
    }
    return null;
  }

  /** Gracefully stops a free idle session or finished child subagent while preserving resume metadata (`END_REASON_IDLE`). */
  private sleepIdleSession(info: SessionInfo, idleMinutes: number): 'graceful' | 'kill' | 'skip' {
    const id = info.session_id;
    const agent = agentOf(info);
    const driver = this.agents.of(info);
    if (info.parent_session) {
      this.sleepFinishedDescendants(id);
      this.subagents.prepareIdleSleep(id);
      const parentState = this.subagentParentState(id);
      const who = `субагент «${shorten(info.subagent_desc || id, 40)}»`;
      if (parentState === 'dead' && !this.sessions.get(this.sessions.resolve(info.parent_session))) {
        this.log(`сон при простое: осиротевший ${who} (${AGENT_LABEL[agent]}) — родитель закрыт, процесс остановлен`);
        this.killSession(id);
        return 'kill';
      }
      if (!this.sessions.endAs(id, END_REASON_IDLE)) return 'skip';
      const why =
        parentState === 'dead'
          ? 'родитель не активен'
          : parentState === 'asleep'
            ? 'родитель спит'
            : idleMinutes > 0
              ? `без активности ${idleSleepDuration(idleMinutes)}`
              : 'лимит живых субагентов';
      if (driver) {
        driver.prepareClose?.(id);
        if (!this.pty.kill(id)) {
          this.sessions.keepRunning(id);
          return 'skip';
        }
        this.log(`сон при простое: ${who} (${AGENT_LABEL[agent]}) — ${why}, процесс остановлен`);
        return 'kill';
      }
      const runIdle = this.subagents.idleRunInfo(id);
      if (runIdle && !runIdle.startedSeen && (runIdle.status === 'failed' || runIdle.status === 'stopped')) {
        if (!this.pty.kill(id)) {
          this.sessions.keepRunning(id);
          return 'skip';
        }
        this.log(`сон при простое: ${who} (${AGENT_LABEL[agent]}) — ${why}, процесс остановлен`);
        return 'kill';
      }
      if (!this.pty.write(id, '/exit\r')) {
        this.sessions.keepRunning(id);
        return 'skip';
      }
      this.log(`сон при простое: ${who} (${AGENT_LABEL[agent]}) — ${why}, процесс остановлен`);
      return 'graceful';
    }
    if (!this.sessions.endAs(id, END_REASON_IDLE)) return 'skip';
    const root = this.sessions.rootOf(id) ?? '';
    const who = this.sessionWho(info, root);
    if (driver) {
      driver.prepareClose?.(id);
      if (!this.pty.kill(id)) {
        this.sessions.keepRunning(id);
        return 'skip';
      }
      this.log(`сон при простое: ${who} (${AGENT_LABEL[agent]}) — без активности ${idleSleepDuration(idleMinutes)}, процесс остановлен`);
      this.sleepFinishedDescendants(id);
      return 'kill';
    }
    if (!this.pty.write(id, '/exit\r')) {
      this.sessions.keepRunning(id);
      return 'skip';
    }
    this.log(`сон при простое: ${who} (${AGENT_LABEL[agent]}) — без активности ${idleSleepDuration(idleMinutes)}, процесс остановлен`);
    this.sleepFinishedDescendants(id);
    return 'graceful';
  }

  /** Wakes an idle-asleep session in place via resume (coalesces concurrent wakes per owner id). */
  async wakeIdleSession(id: string, opts: { waitReady?: boolean } = {}): Promise<SessionInfo> {
    const owner = this.sessions.resolve(id);
    if (this.idleSleep.isSleeping(owner)) await this.idleSleep.waitExit(owner);
    const inflight = this.waking.get(owner);
    if (inflight) {
      const woke = await inflight;
      if (opts.waitReady) await this.ensureWokeReady(owner);
      return woke;
    }
    const p = wakeIdleSession(this, owner, opts).catch((e: unknown) => {
      throw e instanceof ChatRefusal ? new HttpError(e.status, { error: e.message }) : e;
    });
    this.waking.set(owner, p);
    try {
      return await p;
    } finally {
      if (this.waking.get(owner) === p) this.waking.delete(owner);
    }
  }

  private async ensureWokeReady(owner: string): Promise<void> {
    const info = this.sessions.get(owner);
    if (!info || !this.pty.isLive(owner)) return;
    const driver = this.agents.of(info);
    try {
      if (driver) {
        if (driver.waitReady && !driver.queuesInput?.(owner)) await driver.waitReady(owner);
        return;
      }
      if (info.state === 'starting') await this.waitClaudeReady(owner);
    } catch (e) {
      throw e instanceof ChatRefusal ? new HttpError(e.status, { error: e.message }) : e;
    }
  }

  /** Clears any prior readiness mark before spawning a waking Claude Code PTY. */
  resetClaudeReady(id: string): void {
    this.claudeReadySeen.delete(id);
  }

  /** Waits until a waking Claude Code process emits SessionStart or enables bracketed paste (`\x1b[?2004h`). */
  async waitClaudeReady(id: string): Promise<void> {
    const owner = this.sessions.resolve(id);
    if (this.claudeWakeReadyMs <= 0 || this.claudeReadySeen.has(owner)) return;
    const info = this.sessions.get(owner);
    if (!info || info.state !== 'starting' || !this.pty.isLive(owner)) return;
    await new Promise<void>((resolve, reject) => {
      let waiters = this.claudeReadyWaits.get(owner);
      if (!waiters) {
        waiters = new Set();
        this.claudeReadyWaits.set(owner, waiters);
      }
      const cleanup = () => {
        clearTimeout(timer);
        const set = this.claudeReadyWaits.get(owner);
        if (!set) return;
        set.delete(entry);
        if (!set.size) this.claudeReadyWaits.delete(owner);
      };
      const entry = {
        resolve: () => {
          cleanup();
          resolve();
        },
        reject: (err: Error) => {
          cleanup();
          reject(err);
        },
      };
      const timer = setTimeout(() => entry.resolve(), this.claudeWakeReadyMs);
      timer.unref?.();
      waiters.add(entry);
    });
  }

  private signalClaudeReady(id: string): void {
    this.claudeReadySeen.add(id);
    const waiters = this.claudeReadyWaits.get(id);
    if (!waiters) return;
    for (const w of [...waiters]) w.resolve();
  }

  private failClaudeReady(id: string, err: Error): void {
    this.claudeReadySeen.delete(id);
    const waiters = this.claudeReadyWaits.get(id);
    if (!waiters) return;
    for (const w of [...waiters]) w.reject(err);
  }

  private onPtyDataReady(id: string, chunk: Buffer | string): void {
    if (!this.claudeReadyWaits.has(id) && this.sessions.get(id)?.state !== 'starting') return;
    const ready = Buffer.isBuffer(chunk) ? chunk.includes('\x1b[?2004h') : typeof chunk === 'string' && chunk.includes('\x1b[?2004h');
    if (ready) this.signalClaudeReady(id);
  }

  /** Closes out any sleeping tab of a task that was closed, dropped, or superseded by a new session. */
  dismissIdleSessionsForTask(root: string, taskId: string, exceptId?: string, reason: string = END_REASON_TASK_CLOSED): void {
    for (const s of this.sessions.listAllIn(root)) {
      if (s.task !== taskId || s.session_id === exceptId || !isIdleAsleep(s)) continue;
      s.end_reason = reason;
      s.updated = nowIso();
      this.persistSession(s);
      this.publish(s);
    }
  }

  /**
   * `POST /api/sessions/:id/chat` (ChatSendRequest): a message pasted into Claude Code's input and Enter — after the
   * messages sent before it — or Esc at once; its pictures are written to files first, their paths go after the text.
   * Esc goes only while Claude works; within ESC_DOUBLE_MS of the last one — only once Claude Code began a turn after
   * it (took a message from its queue), waited for till that time is over (else nothing goes: on Claude Code's idle
   * prompt two Esc clear its input or open the rewind); the journal then tells what Claude Code did with the message
   * (`returned`). 404 — no such session; 409 — it takes no input now (no live process, a window of Claude Code open in
   * its terminal); 400 — not a message.
   */
  /**
   * `origin` — the device the message comes from (null — this PC; undefined — not told): noted as its turn comes, so its
   * hook reads it and not the one of a message after it (T-314).
   */
  async sendChat(id: string, body: Record<string, unknown>, origin?: string | null): Promise<void> {
    const owner = this.sessions.resolve(id);
    const info = this.sessions.get(owner);
    if (!info) throw new HttpError(404, { error: 'сессия не найдена — возможно, уже закрыта' });
    if (this.pendingChatCloses.get(owner)?.exiting) throw new HttpError(409, { error: 'чат уже закрывается' });
    this.cancelChatClose(owner);
    const req = chatSendRequest(body, info.parent_session ? SUBAGENT_PROMPT_MAX : CHAT_SEND_MAX);
    const directive = !info.parent_session && 'text' in req && !req.images.length && !req.files.length && !req.pastes.length ? chatRestart(req.text) : null;
    if (directive) {
      const restart = this.serverRestart;
      if (!restart || !this.pty.keepsSessions) throw new HttpError(409, { error: 'Перезапуск из чата недоступен: сервер не может сохранить живые сессии' });
      if (restart.stopping() || !directive.close) {
        restart.request();
        return;
      }
      const root = this.sessions.rootOf(owner);
      const task = info.task && root ? this.sessionTask(info) : null;
      const named = /\bT-\d{3,}\b/i.exec(directive.close)?.[0].toUpperCase();
      if (!root || !task || (named && named !== task.id))
        throw new HttpError(409, { error: 'Закрытие с перезапуском нужно попросить в чате самой задачи' });
      if (task.status !== 'doing' && (task.status !== 'done' || task.merge !== 'waiting'))
        throw new HttpError(409, { error: `${taskRef(task.id, task.title)}: сейчас нечего закрывать и вливать` });
      const order = restart.after(root, task, owner, directive.close);
      if (!order) return;
      try {
        if (task.status === 'doing') {
          this.peerChat.clearPendingClose(root, task.id, { clearLock: true });
          await this.merges.requestClose(root, task.id, /без выкладки/iu.test(directive.close) ? ['--skip-release'] : [], directive.close);
        }
        this.toast('info', 'Перезапущу сервер QED после закрытия задачи и выкладки');
      } catch (e) {
        restart.cancel(order);
        throw e;
      }
      return;
    }
    if (this.serverRestart?.stopping()) throw new HttpError(409, { error: 'Сервер QED перезапускается → отправь сообщение после его запуска' });
    // T-312: if the session is currently exiting to idle sleep, wait for exit; then wake transparently on text/image
    if ('text' in req && !info.parent_session) {
      if (this.idleSleep.isSleeping(owner)) await this.idleSleep.waitExit(owner);
      const cur = this.sessions.get(owner);
      if (cur && isIdleAsleep(cur)) await this.wakeIdleSession(owner, { waitReady: true });
    }
    if (!info.parent_session && 'text' in req && !req.images.length && !req.files.length && !req.pastes.length && CLOSE_CHAT.test(req.text.trim())) {
      const root = this.sessions.rootOf(owner);
      const target = /\bT-\d{3,}\b/i.exec(req.text)?.[0].toUpperCase() ?? info.task;
      if (root && target) {
        this.noteActivity(owner);
        this.presence.onHumanAction({ kind: 'chat', deviceId: origin ?? null, sessionId: owner, repoRoot: root, anchorSession: true });
        const flags = /без выкладки/iu.test(req.text) ? ['--skip-release'] : /уже залил/iu.test(req.text) ? ['--already-released'] : [];
        this.peerChat.clearPendingClose(root, target, { clearLock: true });
        await this.merges.requestClose(root, target, flags, req.text);
        return;
      }
    }
    this.noteActivity(owner);
    if (!info.parent_session) {
      const isEsc = 'key' in req;
      this.presence.onHumanAction({
        kind: isEsc ? 'board' : 'chat',
        deviceId: origin ?? null,
        sessionId: owner,
        repoRoot: this.sessions.rootOf(owner) ?? this.root,
        anchorSession: !isEsc,
      });
    }
    // T-390: record pending user input BEFORE saving images / `prepareOutgoing` so no new long MCP wait opens past it.
    // Programmatic subagent launches/resumes call `sendChat(childId, { text })` without `origin`; human input into a child chat supplies `origin` (`null` or device id).
    const isHumanInput = 'text' in req && (!info.parent_session || origin !== undefined);
    if (isHumanInput && !info.parent_session && 'text' in req) {
      this.peerChat.onHumanMessage(owner, req.text);
    }
    const inputTicket = isHumanInput ? this.mcp.beginUserInput(owner) : undefined;
    return this.sendChatMessage(
      owner,
      req,
      origin === undefined || 'key' in req ? undefined : () => this.noteOrigin(owner, origin, true),
      inputTicket,
    );
  }

  /** Mid-turn steer delivery to a running Claude Code child subagent (`send_to_agent`, T-390). */
  async sendClaudeSteer(id: string, text: string, onDelivery: (outcome: ChatDeliveryOutcome) => void): Promise<void> {
    const owner = this.sessions.resolve(id);
    const info = this.sessions.get(owner);
    if (!info) throw new HttpError(404, { error: 'сессия не найдена — возможно, уже закрыта' });
    const check = () => this.chatInputBlock(owner);
    const refused = check();
    if (refused) throw new HttpError(409, { error: refused });
    const inputTicket = this.mcp.beginUserInput(owner);
    let out: { text: string; rollback: () => Promise<void> } | null = null;
    let handedToInput = false;
    try {
      out = await this.prepareOutgoing(owner, info, text);
      handedToInput = true;
      await this.input.send(owner, out.text, check, undefined, undefined, (outcome) => {
        if (outcome === 'failed') inputTicket.cancel();
        else inputTicket.confirm();
        onDelivery(outcome);
      });
    } catch (e) {
      if (!handedToInput) inputTicket.cancel();
      await out?.rollback();
      throw e instanceof ChatRefusal ? new HttpError(e.status, { error: e.message, ...(e.code ? { code: e.code } : {}) }) : e;
    }
  }

  /** Mid-turn steer delivery to a running Codex or Antigravity child subagent (`send_to_agent`, T-390). */
  async sendDrivenSteer(id: string, text: string, opts: DriverSendOptions): Promise<void> {
    const owner = this.sessions.resolve(id);
    const info = this.sessions.get(owner);
    if (!info) throw new HttpError(404, { error: 'сессия не найдена — возможно, уже закрыта' });
    const d = this.agents.of(info);
    if (!d?.has(owner)) throw new HttpError(409, { error: SEND_NOT_LIVE });
    if (!d.queuesInput?.(owner)) {
      const refused = this.chatInputBlock(owner);
      if (refused) throw new HttpError(409, { error: refused });
    }
    const inputTicket = this.mcp.beginUserInput(owner);
    let out: { text: string; rollback: () => Promise<void> } | null = null;
    try {
      out = await this.prepareOutgoing(owner, info, text);
      await d.send(owner, out.text, [], {
        strictDelivery: opts.strictDelivery,
        onAccepted: () => {
          inputTicket.confirm();
          opts.onAccepted?.();
        },
      });
    } catch (e) {
      await out?.rollback();
      throw e instanceof ChatRefusal ? new HttpError(e.status, { error: e.message, ...(e.code ? { code: e.code } : {}) }) : e;
    } finally {
      inputTicket.cancel();
    }
  }

  private async sendChatMessage(
    owner: string,
    req: ReturnType<typeof chatSendRequest>,
    onTurn?: () => void,
    inputTicket?: UserInputTicket,
  ): Promise<void> {
    if (isDrivenAgent(this.sessions.get(owner)?.agent)) {
      onTurn?.();
      return this.sendDriven(owner, req, inputTicket);
    }
    let handedToInput = false;
    try {
      if ('key' in req) {
        const refused = this.chatInputBlock(owner);
        if (refused) throw new ChatRefusal(409, refused);
        const working = () => this.sessions.get(owner)?.state === 'running' && this.chatInputBlock(owner) === null;
        if (!working()) return; // nothing to stop
        // a turn began after the last Esc: the journal shows it, or a UserPromptSubmit came since (a skill from the queue)
        const began = (since: number, until: number) => this.chat.turnSince(owner, since, until, () => (this.turnAt.get(owner) ?? 0) >= since);
        const esc = await this.input.esc(owner, began, working);
        if (esc.outcome === 'dead') throw new ChatRefusal(409, SEND_NOT_LIVE);
        // a message of the chat on its way: Claude Code's input holds it, and with text there it puts nothing back; our
        // Enter starts the next turn right away — the session works on
        if (esc.outcome === 'sent' && !esc.sending) {
          const at = Date.now();
          this.chat.stopped(owner, at);
          await this.escStopped(owner, at);
        }
        return;
      }
      // the profile of a chat chosen while its Claude Code starts (T-152): the message goes to the new one, which takes
      // what is typed before it is ready — no refusal for the moment between the two
      const restarting = this.restartWaits.get(owner);
      if (restarting) await restarting;
      this.chatWritten.add(owner);
      const check = () => this.chatInputBlock(owner);
      let pictures: Pictures | undefined;
      if (req.images.length) {
        const refused = check();
        if (refused) throw new ChatRefusal(409, refused);
        const paths = await this.images.save(owner, req.images).catch((e: unknown) => {
          throw new Error(`картинки не сохранены во временной папке: ${(e as Error).message}`);
        });
        pictures = { paths, bytes: req.images.reduce((n, b) => n + b.length, 0) };
      }
      const refused = check();
      if (refused) throw new ChatRefusal(409, refused);
      const curInfo = this.sessions.get(owner);
      let savedUploadPaths: string[] = [];
      if (req.files.length) {
        const saved = await this.uploads.save(curInfo?.cwd ?? '', owner, req.files).catch((e: unknown) => {
          throw new Error(`файлы не сохранены: ${(e as Error).message}`);
        });
        savedUploadPaths = saved.map((f) => f.path);
      }
      let out: { text: string; rollback: () => Promise<void> };
      try {
        out = await this.prepareOutgoing(owner, curInfo, req.text, req.pastes, {
          ...(req.pasteMode ? { pasteMode: req.pasteMode } : {}),
        });
      } catch (e) {
        await this.uploads.remove(savedUploadPaths);
        throw e;
      }
      const wireText = appendAttachedFiles(out.text, savedUploadPaths);
      if (pictures) this.chat.noteSentImages(owner, out.text, pictures.paths);
      try {
        handedToInput = true;
        await this.input.send(
          owner,
          wireText,
          check,
          pictures,
          onTurn,
          inputTicket
            ? (outcome) => {
                if (outcome === 'failed') inputTicket.cancel();
                else inputTicket.confirm();
              }
            : undefined,
        );
      } catch (e) {
        await out.rollback();
        await this.uploads.remove(savedUploadPaths);
        throw e;
      }
    } catch (e) {
      if (!handedToInput) inputTicket?.cancel();
      throw e instanceof ChatRefusal ? new HttpError(e.status, { error: e.message }) : e;
    }
  }

  /**
   * `sendChat` of a session of a driven agent (T-229 Codex, T-249, T-259): Esc stops the turn (or cancels queued
   * messages), a message goes as a turn (or into the one running); drivers that support `queuesInput` accept messages
   * during startup and terminal handoff and deliver them in strict order.
   */
  private async sendDriven(owner: string, req: ReturnType<typeof chatSendRequest>, inputTicket?: UserInputTicket): Promise<void> {
    try {
      const info0 = this.sessions.get(owner);
      const d0 = this.agents.of(info0);
      const canQueue = !!d0?.queuesInput;
      if ('key' in req) {
        if (canQueue) {
          const cancels = this.startingCancels.get(owner);
          if (cancels) {
            this.startingCancels.delete(owner);
            for (const fn of cancels) fn();
          }
          if (d0.has(owner)) {
            await d0.interrupt(owner);
            return;
          }
          if (this.starting.has(owner)) return;
          throw new ChatRefusal(409, SEND_NOT_LIVE);
        }
        const refused = this.chatInputBlock(owner, true);
        if (refused) throw new ChatRefusal(409, refused);
        if (!d0?.has(owner)) throw new ChatRefusal(409, SEND_NOT_LIVE);
        await d0.interrupt(owner);
        return;
      }
      if (!canQueue) {
        const refused = this.chatInputBlock(owner);
        if (refused) throw new ChatRefusal(409, refused);
        if (!d0?.has(owner)) throw new ChatRefusal(409, SEND_NOT_LIVE);
        this.chatWritten.add(owner);
        try {
          let paths: string[] = [];
          if (req.images.length) {
            paths = await this.images.save(owner, req.images).catch((e: unknown) => {
              throw new Error(`картинки не сохранены во временной папке: ${(e as Error).message}`);
            });
          }
          const curInfo = this.sessions.get(owner);
          let savedUploadPaths: string[] = [];
          if (req.files.length) {
            const saved = await this.uploads.save(curInfo?.cwd ?? '', owner, req.files).catch((e: unknown) => {
              throw new Error(`файлы не сохранены: ${(e as Error).message}`);
            });
            savedUploadPaths = saved.map((f) => f.path);
          }
          let out: { text: string; rollback: () => Promise<void> };
          try {
            out = await this.prepareOutgoing(owner, curInfo, req.text, req.pastes, {
              ...(req.pasteMode ? { pasteMode: req.pasteMode } : {}),
            });
          } catch (e) {
            await this.uploads.remove(savedUploadPaths);
            throw e;
          }
          const wireText = appendAttachedFiles(out.text, savedUploadPaths);
          if (paths.length) this.chat.noteSentImages(owner, out.text, paths);
          const claimedWake = this.subagents.claimWakeForUserTurn(owner);
          const claimedPeerWake = this.peerChat.claimWakeForUserTurn(owner);
          const combinedWake = [claimedWake?.envelope, claimedPeerWake?.envelope].filter(Boolean).join('\n\n');
          let accepted = false;
          let wakeSkipped = false;
          try {
            await d0.send(owner, wireText, paths, {
              ...(combinedWake
                ? {
                    systemWakeContext: combinedWake,
                    onWakeSkipped: () => {
                      wakeSkipped = true;
                      claimedWake?.rollback();
                      claimedPeerWake?.rollback();
                    },
                  }
                : {}),
              onAccepted: () => {
                accepted = true;
                if (!wakeSkipped) {
                  claimedWake?.confirm();
                  claimedPeerWake?.confirm();
                }
                inputTicket?.confirm();
                this.subagents.onParentHumanTurnStarted(owner);
                this.peerChat.onTargetTurnStarted(owner);
              },
            });
          } catch (e) {
            if (!accepted && !wakeSkipped) {
              claimedWake?.rollback();
              claimedPeerWake?.rollback();
            }
            await out.rollback();
            await this.uploads.remove(savedUploadPaths);
            throw e;
          } finally {
            if (!accepted && !wakeSkipped) {
              claimedWake?.rollback();
              claimedPeerWake?.rollback();
            }
          }
        } finally {
          inputTicket?.cancel();
          this.chatWritten.delete(owner);
        }
        return;
      }
      let cancelled = false;
      let cancelReject!: (err: Error) => void;
      const cancelPromise = new Promise<never>((_r, reject) => {
        cancelReject = reject;
      });
      cancelPromise.catch(() => undefined);
      const cancelFn = () => {
        cancelled = true;
        cancelReject(new ChatRefusal(409, 'отправка отменена'));
      };
      let cancels = this.startingCancels.get(owner);
      if (!cancels) {
        cancels = new Set();
        this.startingCancels.set(owner, cancels);
      }
      cancels.add(cancelFn);
      const dropCancel = () => {
        const set = this.startingCancels.get(owner);
        if (!set) return;
        set.delete(cancelFn);
        if (!set.size) this.startingCancels.delete(owner);
      };
      const prev = this.drivenQueue.get(owner) ?? Promise.resolve();
      const enqueue = prev.then(async (): Promise<Promise<void>> => {
        if (cancelled) throw new ChatRefusal(409, 'отправка отменена');
        const restarting = this.restartWaits.get(owner);
        if (restarting) await Promise.race([restarting, cancelPromise]);
        if (cancelled) throw new ChatRefusal(409, 'отправка отменена');
        const info = this.sessions.get(owner);
        if (!info || info.exit_code !== undefined || !this.pty.isLive(owner)) throw new ChatRefusal(409, SEND_NOT_LIVE);
        const d = this.agents.of(info);
        if (!d?.has(owner)) throw new ChatRefusal(409, SEND_NOT_LIVE);
        let paths: string[] = [];
        if (req.images.length) {
          paths = await this.images.save(owner, req.images).catch((e: unknown) => {
            throw new Error(`картинки не сохранены во временной папке: ${(e as Error).message}`);
          });
        }
        if (cancelled) throw new ChatRefusal(409, 'отправка отменена');
        let savedUploadPaths: string[] = [];
        if (req.files.length) {
          const saved = await this.uploads.save(info.cwd, owner, req.files).catch((e: unknown) => {
            throw new Error(`файлы не сохранены: ${(e as Error).message}`);
          });
          savedUploadPaths = saved.map((f) => f.path);
        }
        if (cancelled) {
          await this.uploads.remove(savedUploadPaths);
          throw new ChatRefusal(409, 'отправка отменена');
        }
        let out: { text: string; rollback: () => Promise<void> };
        try {
          out = await this.prepareOutgoing(owner, info, req.text, req.pastes, {
            ...(req.pasteMode ? { pasteMode: req.pasteMode } : {}),
          });
        } catch (e) {
          await this.uploads.remove(savedUploadPaths);
          throw e;
        }
        if (cancelled) {
          await out.rollback();
          await this.uploads.remove(savedUploadPaths);
          throw new ChatRefusal(409, 'отправка отменена');
        }
        dropCancel();
        const wireText = appendAttachedFiles(out.text, savedUploadPaths);
        if (paths.length) this.chat.noteSentImages(owner, out.text, paths);
        const claimedWake = this.subagents.claimWakeForUserTurn(owner);
        const claimedPeerWake = this.peerChat.claimWakeForUserTurn(owner);
        const combinedWake = [claimedWake?.envelope, claimedPeerWake?.envelope].filter(Boolean).join('\n\n');
        let accepted = false;
        let wakeSkipped = false;
        const delivery = d
          .send(owner, wireText, paths, {
            ...(combinedWake
              ? {
                  systemWakeContext: combinedWake,
                  onWakeSkipped: () => {
                    wakeSkipped = true;
                    claimedWake?.rollback();
                    claimedPeerWake?.rollback();
                  },
                }
              : {}),
            onAccepted: () => {
              accepted = true;
              if (!wakeSkipped) {
                claimedWake?.confirm();
                claimedPeerWake?.confirm();
              }
              inputTicket?.confirm();
              this.subagents.onParentHumanTurnStarted(owner);
              this.peerChat.onTargetTurnStarted(owner);
            },
          })
          .then(
            () => {
              if (!accepted && !wakeSkipped) {
                claimedWake?.rollback();
                claimedPeerWake?.rollback();
              }
            },
            async (e: unknown) => {
              if (!accepted && !wakeSkipped) {
                claimedWake?.rollback();
                claimedPeerWake?.rollback();
              }
              await out.rollback();
              await this.uploads.remove(savedUploadPaths);
              throw e;
            },
          );
        delivery.catch(() => undefined);
        return delivery;
      });
      const tail = enqueue.then(
        () => undefined,
        () => undefined,
      );
      this.drivenQueue.set(owner, tail);
      void tail.then(() => {
        if (this.drivenQueue.get(owner) === tail) this.drivenQueue.delete(owner);
      });
      this.chatWritten.add(owner);
      try {
        const delivery = await Promise.race([enqueue, cancelPromise]);
        await delivery;
      } finally {
        inputTicket?.cancel();
        dropCancel();
        if (!this.drivenQueue.has(owner)) this.chatWritten.delete(owner);
      }
    } catch (e) {
      inputTicket?.cancel();
      throw e instanceof ChatRefusal ? new HttpError(e.status, { error: e.message, ...(e.code ? { code: e.code } : {}) }) : e;
    }
  }

  /**
   * The models a session on Codex may take (T-231, GET /api/codex/models): Codex's own list as kept, then the models of
   * QED's providers Codex can reach (`providerCodexModels`, read anew each time: the settings change them).
   */
  async codexModelList(): Promise<CodexModelsResponse> {
    const own = await this.codexModels.get();
    return { ...own, models: [...own.models, ...providerCodexModels(readProviders(this.settingsFile), (sid) => serviceById(sid))] };
  }

  /**
   * Why model `model` of provider `provider` (null — Codex's own list) cannot be chosen for Codex, in words; null — it can.
   * Codex's own list unknown yet — any well-formed name of it passes, as before T-231.
   */
  codexChoiceProblem(model: string, provider: string | null): string | null {
    if (!provider) {
      const known = this.codexModels.known();
      return known?.length && !known.some((m) => m.value === model) ? `модели ${model} нет в списке Codex → выбери из списка` : null;
    }
    const t = codexTarget(provider, model, readProviders(this.settingsFile), (sid) => serviceById(sid));
    if ('problem' in t) return t.problem;
    return t.model ? null : `модели ${model} нет у провайдера ${t.provider.name} → выбери из списка`;
  }

  /**
   * `POST /api/sessions/:id/codex` (T-229, `SessionCodexRequest`): a session on Codex goes on with another model or level
   * — its next turns take them. A model of another provider (T-231): Codex keeps a conversation on the one it began
   * on, so it is taken only before the first message — as a new conversation on it (`startOver`); later — 409 with
   * the way out (a new conversation, then the model).
   */
  async setSessionCodex(id: string, body: Record<string, unknown>): Promise<SessionInfo> {
    const owner = this.sessions.resolve(id);
    const info = this.sessions.get(owner);
    if (!info) throw new HttpError(404, { error: 'сессия не найдена — возможно, уже закрыта' });
    if (info.agent !== 'codex') throw new HttpError(409, { error: 'это сессия не на Codex → модель меняется в её меню моделей' });
    this.cancelChatClose(owner);
    const model = body.model;
    const effort = body.effort;
    const provider = body.provider;
    const profile = body.profile;
    if (model !== undefined && model !== null && !isModelValue(model)) throw new HttpError(400, { error: 'модель: нужно имя модели Codex одним словом (null — как решит Codex)' });
    if (effort !== undefined && effort !== null && !isCodexEffort(effort)) throw new HttpError(400, { error: 'глубина: нужен уровень Codex (null — как у модели)' });
    if (provider !== undefined && provider !== null && (typeof provider !== 'string' || !PROFILE_ID_RE.test(provider))) throw new HttpError(400, { error: 'провайдер: нужен номер провайдера QED (null — модель Codex)' });
    if (profile !== undefined && profile !== null && (typeof profile !== 'string' || !PROFILE_ID_RE.test(profile))) throw new HttpError(400, { error: 'профиль: нужен номер профиля строкой или null' });
    if (typeof provider === 'string' && typeof model !== 'string') throw new HttpError(400, { error: 'провайдер — только вместе с его моделью' });
    const profiles = readProfiles(this.settingsFile);
    const prevProfileId = info.profile;
    const prevProf = prevProfileId ? (profiles.find((x) => x.id === prevProfileId && profileAgent(x) === 'codex') ?? null) : null;
    let nextProf: ModelProfile | null = null;
    let nextProfileId: string | undefined = prevProfileId;
    let m = model as string | null | undefined;
    let e = effort as CodexEffort | null | undefined;
    // a model named — its provider with it (none — Codex's own); no model — the provider kept
    let p: string | null | undefined = m === undefined ? undefined : typeof provider === 'string' ? provider : null;
    if (typeof profile === 'string') {
      const found = profiles.find((x) => x.id === profile);
      if (!found) throw new HttpError(404, { error: 'профиль не найден — возможно, уже удалён' });
      if (profileAgent(found) !== 'codex') throw new HttpError(400, { error: `профиль «${found.name}» создан для ${AGENT_LABEL[profileAgent(found)]}, а не для Codex` });
      nextProf = found;
      nextProfileId = found.id;
      m = found.model;
      p = found.provider ?? null;
      if (e === undefined) e = found.level ? profileCodexEffort(found.level) : (readSettings(this.settingsFile).codex_effort ?? null);
    } else if (profile === null || m !== undefined) {
      nextProfileId = undefined;
    } else {
      nextProf = prevProf;
    }
    if (typeof m === 'string') {
      const why = this.codexChoiceProblem(m, p ?? null);
      if (why) throw new HttpError(400, { error: why });
    }
    const setProfileField = (pid: string | undefined) => {
      if (pid) info.profile = pid;
      else delete info.profile;
    };
    const s = this.codex.get(owner);
    const now = info.codex_provider ?? null;
    if (p !== undefined && p !== now) {
      const nameOf = (x: string | null) => (x ? (readProviders(this.settingsFile).find((v) => v.id === x)?.name ?? x) : 'моделях Codex');
      const later = `разговор идёт на ${nameOf(now)}, а Codex не меняет провайдера начатого разговора → начни новый разговор («/new») и выбери модель до первого сообщения`;
      if (s && !s.rpc) throw new HttpError(409, { error: CODEX_NOT_READY });
      if (s?.thread) {
        if (await s.begun()) throw new HttpError(409, { error: later });
        const before = { model: info.codex_model ?? null, provider: info.codex_provider ?? null, effort: info.codex_effort ?? null, profile: prevProfileId };
        setProfileField(nextProfileId);
        const next = s.setModel(m, e, p);
        try {
          await s.startOver();
        } catch (err) {
          // the thread stays the old one: so do its model, provider and profile (a provider added after the session started is
          // not in its app-server's overrides)
          setProfileField(before.profile);
          s.setModel(before.model, before.effort, before.provider);
          throw new HttpError(409, { error: `Codex не начал разговор на этой модели: ${(err as Error).message} → открой новый чат и выбери модель там` });
        }
        this.log(`сессия ${owner}: новый разговор Codex на ${nextProf ? `профиле «${nextProf.name}»` : p ? `модели провайдера ${nameOf(p)}` : 'модели Codex'}${m ? ` (${m})` : ''}`);
        return this.sessions.get(owner) ?? next ?? info;
      }
      // not connected (ended): a conversation of it is on Codex's disk — on its provider for good
      if (info.codex_thread) throw new HttpError(409, { error: later });
    }
    setProfileField(nextProfileId);
    const next = s ? s.setModel(m, e, p) : undefined;
    if (s && nextProfileId !== prevProfileId) {
      const allowSubagents = !this.subagents.isReadOnly(owner) && (info.subagent_depth ?? 0) < SUBAGENT_DEPTH_MAX;
      const hadCustomDelivery = !!prevProf && (profileLayoutSwitch(prevProf) || profileSendMode(prevProf) === 'file');
      const boardSubagents = readSettings(this.settingsFile).board_subagents !== false;
      const note = codexProfileText(nextProf, profileUsesBackgroundPrompt(prevProf), { hadCustomDelivery, allowSubagents, boardSubagents });
      if (note) await s.restyle(note).catch((err: unknown) => this.log(`сессия ${owner}: инструкции профиля Codex не переданы: ${(err as Error).message}`));
    }
    if (next) return next;
    // the session's Codex is not connected (ended): what it goes on with next time
    if (m !== undefined) {
      if (m) info.codex_model = m;
      else delete info.codex_model;
    }
    if (p !== undefined) {
      if (p) info.codex_provider = p;
      else delete info.codex_provider;
    }
    if (e !== undefined) {
      if (e) info.codex_effort = e;
      else delete info.codex_effort;
    }
    this.persistSession(info);
    this.publish(info);
    return info;
  }

  /**
   * The models a session on Antigravity may take (T-251, T-303, GET /api/agy/models): Antigravity's own families as
   * kept, then the models of every QED provider Antigravity can reach (`providerAgyModels`, read anew each time).
   */
  async agyModelList(): Promise<AgyModelsResponse> {
    const own = await this.agyModels.get();
    return { ...own, models: [...own.models, ...providerAgyModels(readProviders(this.settingsFile))] };
  }

  private broadcastAgyModels(own: AgyModelsResponse = this.agyModels.snapshot()): void {
    const agy_models: AgyModelsResponse = { ...own, models: [...own.models, ...providerAgyModels(readProviders(this.settingsFile))] };
    this.broadcast({ type: 'agy-models', agy_models });
  }

  /**
   * When a live Antigravity session reports `availableModels` that differ from the cached global list (e.g. Neon access
   * recovered without a plan-name change, T-363), refresh the global list in the background (single-flight + throttled).
   */
  private noteAgySessionModels(ids: readonly string[]): void {
    if (!ids.length) return;
    const known = this.agyModels.knownIds();
    if (!known) return;
    const knownSet = new Set(known);
    const sessionSet = new Set(ids);
    const differs = ids.some((id) => !knownSet.has(id)) || known.some((id) => !sessionSet.has(id));
    if (!differs) return;
    void this.agyModels.refresh({ minIntervalMs: MODELS_RETRY_MS }).catch(() => undefined);
  }

  /**
   * Why model `model` of provider `provider` (null — Antigravity's own list) and `effort` cannot be chosen for
   * Antigravity, in words; null — it can.
   */
  agyChoiceProblem(model: string, provider: string | null, effort?: AgyEffort | null): string | null {
    if (!provider) return agyChoiceProblem({ model, effort: effort ?? null }, this.agyModels.known());
    const t = agyTarget(provider, model, readProviders(this.settingsFile));
    if ('problem' in t) return t.problem;
    if (!t.model) return `модели ${model} нет у провайдера ${t.provider.name} → выбери из списка`;
    const allowed = agyEffortsOf(t.model.levels);
    if (effort && allowed.length && !allowed.includes(effort)) {
      return unsupportedModelEffortError(t.model.name || t.model.id, effort, allowed);
    }
    return null;
  }

  /**
   * `POST /api/sessions/:id/agy` (T-251, T-283, T-303, `SessionAgyRequest`): a session on Antigravity goes on with
   * another model, provider, level or profile — the session's fields `profile` / `agy_model` / `agy_provider` /
   * `agy_effort`; its live session switches ACP auth (`gemini-api-key` ↔ `oauth-personal`) and model before its next
   * turn, and delivers profile instruction changes via `<qed-context>`, so nothing restarts and a turn running keeps
   * its own.
   */
  async setSessionAgy(id: string, body: unknown): Promise<SessionInfo> {
    const owner = this.sessions.resolve(id);
    const info = this.sessions.get(owner);
    if (!info) throw new HttpError(404, { error: 'сессия не найдена — возможно, уже закрыта' });
    if (info.agent !== 'antigravity') throw new HttpError(409, { error: 'это сессия не на Antigravity → модель меняется в её меню моделей' });
    this.cancelChatClose(owner);
    const agySess = (this.agents.get('antigravity') as AgyDriver | undefined)?.sessions.get(owner);
    const globalKnown = this.agyModels.known();
    const sessionKnown = agySess?.offeredModels() ?? [];
    const known = globalKnown?.length
      ? [...globalKnown, ...sessionKnown.filter((m) => !globalKnown.some((k) => k.id === m.id))]
      : sessionKnown.length
        ? sessionKnown
        : null;
    const choiceProblem = (model: string, provider: string | null, effort?: AgyEffort | null) =>
      provider ? this.agyChoiceProblem(model, provider, effort) : agyChoiceProblem({ model, effort: effort ?? null }, known);
    let change: SessionAgyRequest;
    try {
      change = agySessionChange(body, known);
    } catch (e) {
      throw new HttpError(400, { error: `модель Antigravity: ${(e as Error).message}` });
    }
    const profiles = readProfiles(this.settingsFile);
    const prevProfileId = info.profile;
    const prevProvider = info.agy_provider ?? null;
    const prevProf = prevProfileId ? (profiles.find((x) => x.id === prevProfileId && profileAgent(x) === 'antigravity') ?? null) : null;
    let nextProf: ModelProfile | null = null;
    let nextProfileId: string | undefined = prevProfileId;
    if (typeof change.profile === 'string') {
      const found = profiles.find((x) => x.id === change.profile);
      if (!found) throw new HttpError(404, { error: 'профиль не найден — возможно, уже удалён' });
      if (profileAgent(found) !== 'antigravity') throw new HttpError(400, { error: `профиль «${found.name}» создан для ${AGENT_LABEL[profileAgent(found)]}, а не для Antigravity` });
      const boardEffort = readSettings(this.settingsFile).agy_effort ?? null;
      const foundProvider = found.provider ?? null;
      const chosenEffort =
        change.effort !== undefined
          ? change.effort
          : isAgyEffort(found.level)
            ? found.level
            : boardEffort && !choiceProblem(found.model, foundProvider, boardEffort)
              ? boardEffort
              : null;
      const split = !foundProvider && known?.length ? agySplitChoice(found.model, chosenEffort, known) : { model: found.model, effort: chosenEffort };
      const why = split.model ? choiceProblem(split.model, foundProvider, split.effort) : null;
      if (why) throw new HttpError(400, { error: `модель Antigravity: ${why}` });
      nextProf = found;
      nextProfileId = found.id;
      change = { model: split.model, provider: foundProvider, effort: split.effort };
    } else if (change.profile === null || change.model !== undefined) {
      nextProfileId = undefined;
      if (typeof change.model === 'string') {
        const why = choiceProblem(change.model, change.provider ?? null, change.effort ?? null);
        if (why) throw new HttpError(400, { error: `модель Antigravity: ${why}` });
      }
    } else {
      nextProf = prevProf;
      if (change.effort && info.agy_model) {
        const why = choiceProblem(info.agy_model, info.agy_provider ?? null, change.effort);
        if (why) throw new HttpError(400, { error: `модель Antigravity: ${why}` });
      }
    }
    const nextProvider = change.provider !== undefined ? change.provider : prevProvider;
    // Check a configured local endpoint when returning to Google's Antigravity service.
    if (prevProvider && !nextProvider && !agyCommand().fake) {
      const geo = await geoProblem(cloudCodeUrl());
      if (geo) throw new HttpError(409, { error: `модель Antigravity: ${geo}` });
    }
    if (agySess) {
      try {
        const note = nextProfileId !== prevProfileId ? agyProfileText(nextProf, profileUsesBackgroundPrompt(prevProf)) : null;
        await agySess.changeSelection(info, change, note ? { id: nextProfileId, note } : undefined);
      } catch (e) {
        throw e instanceof ChatRefusal
          ? new HttpError(e.status, { error: e.message, ...(e.code ? { code: e.code } : {}) })
          : new HttpError(409, { error: (e as Error).message });
      }
    } else applyAgyChange(info, change);
    if (nextProfileId) info.profile = nextProfileId;
    else delete info.profile;
    this.persistSession(info);
    this.publish(info);
    const provName = info.agy_provider ? (readProviders(this.settingsFile).find((x) => x.id === info.agy_provider)?.name ?? info.agy_provider) : '';
    this.log(
      `сессия ${owner}: Antigravity дальше на ${nextProf ? `профиле «${nextProf.name}» (${info.agy_model ?? 'своей модели'})` : (info.agy_model ?? 'своей модели')}${provName ? ` (${provName})` : ''}${info.agy_effort ? `, глубина ${info.agy_effort}` : ''}`,
    );
    return info;
  }

  /**
   * `POST /api/sessions/:id/rewind` (ChatRewindRequest, T-078, T-210, T-212): the conversation rewound to item `to` — to
   * before the person's message (it and all after it go, its text is the answer: the field takes it), or to an item of
   * Claude's (it stays with its step, all after it goes). The person's message — by Claude Code's keys in its terminal
   * (~1 s), the rewind's line written into the journal after them (T-210); keys that did not go, and an item of Claude's,
   * — by a new start of Claude Code on the conversation cut in its journal (a few seconds, T-212). Either way the cut
   * stays after any later start, and the chat drops the same items on every board (chat/rewind.ts). `files` — the files
   * Claude changed go back to before the person's message too. In the session's queue of messages: those sent meanwhile
   * go after it. 404 — no such session; 400 — not a rewind; 409 — not now (Claude works or starts, a window of Claude
   * Code is open, a message or another rewind on its way), not a place to cut, or Claude Code did not do it (the reason
   * in plain words).
   */
  async rewindChat(id: string, body: Record<string, unknown>): Promise<ChatRewindResponse> {
    const owner = this.sessions.resolve(id);
    if (!this.sessions.get(owner)) throw new HttpError(404, { error: 'сессия не найдена — возможно, уже закрыта' });
    this.cancelChatClose(owner);
    const to = typeof body.to === 'string' ? body.to.trim() : '';
    if (!to || to.length > 200) throw new HttpError(400, { error: 'откат: не указано сообщение (поле to)' });
    if (body.files !== undefined && typeof body.files !== 'boolean') throw new HttpError(400, { error: 'откат: files — да или нет' });
    const files = body.files === true;
    if (isDrivenAgent(this.sessions.get(owner)?.agent)) return this.rewindDriven(owner, to, files);
    const block = (): string | null => {
      const refused = this.chatInputBlock(owner);
      if (refused) return refused;
      const state = this.sessions.get(owner)?.state;
      if (state === 'running') return REWIND_RUNNING;
      if (state === 'starting') return REWIND_STARTING;
      return null;
    };
    const refused = block() ?? (this.input.busy(owner) || this.restarting(owner) ? REWIND_BUSY : null);
    if (refused) throw new HttpError(409, { error: refused });
    const point = await this.chat.cutPoint(owner, to);
    if (!point) throw new HttpError(409, { error: this.chat.items(owner).some((i) => i.id === to) ? REWIND_NOT_HERE : REWIND_GONE });
    if (files && !point.person) throw new HttpError(400, { error: `откат: ${REWIND_FILES_CLAUDE}` });
    const backText = point.person ? (this.chat.displayUserText?.(owner, to, point.person.text) ?? point.person.text) : '';
    const backPastes = point.person ? this.recoverRewindPastes(owner, this.chat.items(owner), [to]) : [];
    const file = this.chat.transcriptOf(owner);
    if (!file) throw new HttpError(409, { error: REWIND_GONE });
    const mark = rewindMark(file, point.cut, point.leaf);
    const info = this.sessions.get(owner)!;
    let filesBack = false;
    let how = 'start' as 'keys' | 'start';
    await this.input.exclusive(owner, async () => {
      const again = block();
      if (again) throw new HttpError(409, { error: again });
      // the person's message: Claude Code's own rewind by keys first — no new start; not past a compaction: the Claude
      // Code running holds nothing before it, its list does not reach there (chat/journalcut.ts)
      const target = point.person && !(await compactionAfter(file, point.leaf)) ? rewindTarget(this.chat.items(owner), to) : undefined;
      if (target) {
        const out = await rewindInTerminal({ write: (data) => this.pty.write(owner, data), screen: () => this.pty.screen(owner), check: block }, target, files);
        if (out.ok) {
          how = 'keys';
          filesBack = out.code;
          // nothing of it reaches the journal: the rewind's line keeps it for any later `--resume` (T-210)
          await writeRewindMark(file, mark).catch((e: unknown) => this.log(`чат: откат не записан в журнал ${file}: ${(e as Error)?.message ?? e}`));
          return;
        }
        const now = block();
        if (now) throw new HttpError(409, { error: now });
        this.log(`чат: откат клавишами не прошёл — ${out.why}; откатываю новым запуском Claude Code`);
      }
      await relaunchSession(
        this,
        owner,
        async (conv) => {
          const person = files ? point.person : undefined;
          const backFiles = async () => {
            if (!person) return;
            const r = await rewindFiles({ cwd: info.cwd, conv, message: person.line, env: scrubEnv(process.env) });
            if (!r.ok) throw new HttpError(409, { error: `файлы не вернулись: ${r.why} → откати без файлов; разговор не тронут` });
            filesBack = true;
          };
          // past a compaction the mark alone names a line `--resume` does not load: the journal is cut (chat/journalcut.ts)
          const cut = await planCut(file, { leaf: point.leaf, ...(person && { files: person.line }) }).catch((e: unknown) => {
            throw new HttpError(500, { error: `журнал разговора не прочитан: ${(e as Error)?.message ?? e} → разговор не тронут, попробуй ещё раз` });
          });
          if (!cut) {
            await backFiles();
            await writeRewindMark(file, mark).catch((e: unknown) => {
              throw new HttpError(500, { error: `журнал разговора не дописан: ${(e as Error)?.message ?? e} → разговор не тронут, попробуй ещё раз` });
            });
            return;
          }
          try {
            // `--rewind-files` takes only a message of the conversation Claude Code loads: the journal through it first
            if (person) await cut.write(person.line);
            await backFiles();
            await cut.write(point.leaf, mark);
          } catch (e) {
            await cut.restore().catch((r: unknown) => this.log(`чат: журнал ${file} не возвращён как был (прежний — ${cut.backup}): ${(r as Error)?.message ?? r}`));
            throw e instanceof HttpError ? e : new HttpError(500, { error: `журнал разговора не срезан: ${(e as Error)?.message ?? e} → разговор не тронут, попробуй ещё раз` });
          }
          this.log(`чат: журнал срезан по точку отката — после неё было сжатие разговора; прежний журнал — ${cut.backup}`);
        },
        'разговор не откатился',
      );
    }).catch((e: unknown) => {
      this.log(`чат: откат разговора не прошёл — ${(e as Error)?.message ?? e}`);
      throw e;
    });
    // the line of the rewind reaches the chat now: the boards drop the items before the answer comes
    await this.chat.readNow(owner);
    this.log(`чат: разговор откачен${point.person ? ' до сообщения человека' : ' до ответа Claude'}${how === 'keys' ? ' клавишами' : ' новым запуском'}${filesBack ? ', файлы возвращены' : ''}`);
    return { text: backText, files: filesBack, ...(backPastes.length ? { pastes: backPastes } : {}) };
  }

  /**
   * `GET /api/sessions/:id/commands` (T-078): what Claude Code takes after «/» in the session's folder — its project's
   * skills and commands count; kept by the server per folder. 404 — no such session.
   */
  sessionCommands(id: string): Promise<CommandsResponse> {
    const owner = this.sessions.resolve(id);
    const info = this.sessions.get(owner);
    if (!info) throw new HttpError(404, { error: 'сессия не найдена — возможно, уже закрыта' });
    const d = this.agents.of(info);
    if (d) return d.commands(owner);
    return this.commands.get(info.cwd);
  }

  /**
   * The rewind of a session of a driven agent (T-229 Codex, T-249 Antigravity, T-326): to before the person's message
   * `to` (returns its text into the field), or — when `AGENT_CAPS.rewind === 'items'` — to any rewindable item of the
   * agent (returns `text: ''`). `files` (T-233, T-254, T-326) reverts the agent's own edits strictly after `to`, by
   * their diffs; files changed since stay and a chat note names them.
   */
  private async rewindDriven(owner: string, to: string, files: boolean): Promise<ChatRewindResponse> {
    const refused = this.chatInputBlock(owner);
    if (refused) throw new HttpError(409, { error: refused });
    const info = this.sessions.get(owner);
    const caps = capsOf(info);
    const name = AGENT_LABEL[agentOf(info)];
    const items = this.chat.items(owner);
    // UI2: restrict pending-question checks and target lookup to the current conversation (strictly after latest `clear`).
    let clearAt = -1;
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      if (it.kind === 'note' && it.note === 'clear') {
        clearAt = i;
        break;
      }
    }
    const conv = clearAt >= 0 ? items.slice(clearAt + 1) : items;
    if (conv.some((i) => (i.kind === 'question' && !!i.ask && !i.answers && !i.declined) || (i.kind === 'plan' && !!i.ask && !i.outcome))) {
      throw new HttpError(409, { error: `${name} ждёт ответ на вопрос → ответь или отмени вопрос, потом откатывай` });
    }
    const item = conv.find((i) => i.id === to);
    if (!item) throw new HttpError(409, { error: REWIND_GONE });
    if (caps.rewind === 'turns' && item.kind !== 'user') throw new HttpError(409, { error: `у ${name} откат — только к сообщению человека → выбери своё сообщение` });
    if (item.kind === 'note' || (item.kind === 'text' && item.live) || (item.kind === 'user' && item.queued)) {
      throw new HttpError(409, { error: `это место в разговоре ${name} нельзя откатить → выбери сообщение или шаг ответа` });
    }
    const d = this.agents.of(info);
    if (!d?.has(owner)) throw new HttpError(409, { error: SEND_NOT_LIVE });
    let text = '';
    let backPastes: DraftPaste[] = [];
    if (item.kind === 'user') {
      // when whole turns go together, `turnOf` groups the turn's messages so nothing typed is lost; item-level steer
      // messages return their own id from `turnOf` so earlier surviving messages are never merged in
      const turn = d.turnOf(owner, to);
      const gone = turn ? conv.filter((i): i is typeof item => i.kind === 'user' && d.turnOf(owner, i.id) === turn) : [item];
      text =
        gone
          .map((i) => this.chat.displayUserText?.(owner, i.id, i.text) ?? i.text)
          .filter(Boolean)
          .join('\n\n') || (this.chat.displayUserText?.(owner, item.id, item.text) ?? item.text);
      backPastes = this.recoverRewindPastes?.(owner, items, gone.map((i) => i.id)) ?? [];
    }
    let back = false;
    let warning: string | undefined;
    try {
      const r = await d.rewind(owner, to, files);
      back = r.files;
      warning = r.warning;
      if (r.kept.length) this.log(`чат: при откате не вернулись файлы, их меняли после ${name}: ${r.kept.join(', ')}`);
    } catch (e) {
      throw e instanceof ChatRefusal ? new HttpError(e.status, { error: e.message }) : e;
    }
    this.log(`чат: разговор ${name} откачен${item.kind === 'user' ? ' до сообщения человека' : ` до ответа ${name}`}${back ? ', файлы возвращены' : ''}`);
    // Sync the chat channel before replying so boards drop the rewound rows before text returns to the composer.
    await this.chat.readNow(owner);
    return { text, files: back, ...(backPastes.length ? { pastes: backPastes } : {}), ...(warning ? { warning } : {}) };
  }

  /** Upload directories belonging strictly to `owner` (own cwd, loose chats root if moved, fallback tmpdir, T-405). */
  private userUploadDirsFor(owner: string): string[] {
    const info = this.sessions.get(owner) ?? this.subagents.historicalSession(owner);
    const cwd = info?.cwd ?? '';
    const dirs: string[] = [];
    if (cwd) dirs.push(chatUploadsSessionDir(cwd, owner));
    dirs.push(chatUploadsSessionDir(this.looseRoot, owner));
    dirs.push(chatUploadsSessionDir('', owner));
    return dirs;
  }

  /** Per-session directories allowed strictly when serving user-attached paste files of `owner` (T-406). */
  private userPasteDirsFor(owner: string, storedRealPath?: string): string[] {
    const info = this.sessions.get(owner) ?? this.subagents.historicalSession(owner);
    const dirs: string[] = [pasteFilesSessionDir('', owner)];
    if (info?.cwd) dirs.push(pasteFilesSessionDir(info.cwd, owner));
    dirs.push(pasteFilesSessionDir(this.looseRoot, owner));
    // Handle a loose chat moved to a project (or vice versa): allow the recorded session paste folder only if its leaf matches `owner`.
    if (storedRealPath) {
      const folder = path.dirname(storedRealPath);
      const parent = path.dirname(folder);
      if (path.basename(folder) === safePasteSessionName(owner) && path.basename(parent) === PASTES_SUBDIR) {
        dirs.push(folder);
      }
    }
    return dirs;
  }

  /** Best-effort recovery of pasted TXT attachments when rewinding a user message whose files still exist on disk (T-406). */
  private recoverRewindPastes(owner: string, items: readonly import('../shared/api.js').ChatItem[], itemIds: readonly string[]): DraftPaste[] {
    if (!this.originals) return [];
    const out: DraftPaste[] = [];
    const seenTokens = new Set<string>();
    for (const id of itemIds) {
      const files = this.originals.filesForItem(owner, items, id);
      if (!files?.length) continue;
      for (const f of files) {
        if (!f.token || seenTokens.has(f.token)) continue;
        const check = verifyServingPath(
          f.path,
          this.attachSecurityContext(owner, { extraAllowedUserUploadDirs: this.userPasteDirsFor(owner, f.realPath) }),
          f.realPath,
        );
        if (!check.ok) continue;
        try {
          const st = fs.statSync(check.realPath);
          if (!st.isFile() || st.size > CHAT_PASTE_BYTES_MAX) continue;
          const content = fs.readFileSync(check.realPath, 'utf8');
          if (!content) continue;
          const m = /\[Файл\s+(\d+)\]/i.exec(f.token);
          const index = m ? Number(m[1]) : out.length + 1;
          seenTokens.add(f.token);
          out.push({ id: `rewind:${out.length + 1}`, index, token: f.token, name: f.name, text: content });
        } catch {
          /* skip unreadable file */
        }
      }
    }
    return out;
  }

  /** Security context for validating or serving chat attachments for session `id` (T-350, T-405, T-406, T-407). */
  attachSecurityContext(
    id: string,
    opts?: { allowUserUploads?: boolean; extraAllowedUserUploadDirs?: readonly string[]; allowCodexGeneratedImages?: boolean },
  ): AttachSecurityContext {
    const owner = this.sessions.resolve(id);
    const info = this.sessions.get(owner) ?? this.subagents.historicalSession(owner);
    const cwd = info?.cwd ?? '';
    const extraBlockedDirs: string[] = [
      this.images.rootDir,
      codexHostDir(),
      agyHostDir(),
      messageFilesRoot(''),
      chatUploadsRoot(''),
      chatUploadsRoot(this.looseRoot),
      pasteFilesRoot(''),
      pasteFilesRoot(this.looseRoot),
    ];
    if (cwd) {
      extraBlockedDirs.push(messageFilesRoot(cwd));
      extraBlockedDirs.push(chatUploadsRoot(cwd));
      extraBlockedDirs.push(pasteFilesRoot(cwd));
    }
    const allowedScratchDirs: string[] = [];
    if (info && agentOf(info) === 'antigravity' && info.agy_session) {
      const serverHome = readAgyHostSpec(owner)?.server?.home;
      if (serverHome) {
        allowedScratchDirs.push(path.join(serverHome, '.gemini', 'antigravity-cli', 'brain', info.agy_session, 'scratch'));
      }
      allowedScratchDirs.push(path.join(agyMainHome(), '.gemini', 'antigravity-cli', 'brain', info.agy_session, 'scratch'));
    }
    const allowedUserUploadDirs = [
      ...(opts?.allowUserUploads ? this.userUploadDirsFor(owner) : []),
      ...(opts?.extraAllowedUserUploadDirs ?? []),
    ];
    const allowedCodexGeneratedImageDirs =
      opts?.allowCodexGeneratedImages && info && agentOf(info) === 'codex'
        ? codexGeneratedImageDirs(os.homedir(), { ...process.env, ...this.accounts.envForSync('codex', info.account_id) })
        : [];
    return {
      cwd,
      settingsFile: this.settingsFile,
      qedHomeDir: qedHome(),
      extraBlockedDirs,
      ...(allowedScratchDirs.length ? { allowedScratchDirs } : {}),
      ...(allowedUserUploadDirs.length ? { allowedUserUploadDirs } : {}),
      ...(allowedCodexGeneratedImageDirs.length ? { allowedCodexGeneratedImageDirs } : {}),
    };
  }

  /**
   * `GET /api/sessions/:id/file?path=[&item=]` (T-206, T-221, T-350, T-405, T-406, T-407): a file the chat named,
   * uploaded or pasted by the user in their message, explicitly attached via `SendUserFile` / `mcp__qed__attach_file`,
   * generated by a confirmed Codex `ImageGeneration` step under `<codexHome>/generated_images/`, or surfaced from an
   * allowed finished child subagent result — no other path is reachable from here. Re-verifies symlink, TOCTOU and
   * service-path protections on every request.
   */
  async chatFile(id: string, file: string, itemId?: string, opts?: { requireExists?: boolean }): Promise<ChatFile> {
    if (!file) throw new HttpError(400, { error: 'какой файл — нужен ?path=' });
    const owner = this.openChat(id);
    if (!owner) throw new HttpError(404, { error: 'сессия не найдена — возможно, уже закрыта' });
    await this.chat.whenReady(owner);
    const hits = namedFileEntries(this.chat.composedItems(owner), file, itemId);
    if (!hits.length) throw new HttpError(404, { error: 'этого файла в чате нет' });

    const info = this.sessions.get(owner) ?? this.subagents.historicalSession(owner);
    let missingHit: ChatFile | null = null;
    for (const hit of hits) {
      let expectedRealPath: string | undefined;
      let secOwner = owner;
      let secOpts: { allowUserUploads?: boolean; extraAllowedUserUploadDirs?: readonly string[]; allowCodexGeneratedImages?: boolean } | undefined;
      if (hit.item.kind === 'user') {
        const stored = this.originals.findUserFile(owner, hit.file.path);
        if (stored) {
          expectedRealPath = stored.realPath;
          secOpts = { extraAllowedUserUploadDirs: this.userPasteDirsFor(owner, stored.realPath) };
        } else if (isAllowedUserUploadPath(hit.file.path, this.userUploadDirsFor(owner))) {
          secOpts = { allowUserUploads: true };
        } else {
          continue;
        }
      } else if (hit.item.kind === 'tool' && hit.item.name === MCP_ATTACH_FILE_TOOL) {
        if (hit.item.status !== 'ok') continue;
        const grant = this.attachments.findGrantForFile(owner, hit.file.path, hit.item.id);
        if (!grant) continue;
        expectedRealPath = grant.file.realPath;
      } else if (hit.item.kind === 'tool' && hit.item.name === 'ImageGeneration') {
        if (hit.item.status !== 'ok' || hit.file.kind !== 'image' || !isCodexGeneratedImageExt(hit.file.path)) continue;
        if (info && agentOf(info) === 'codex') {
          secOpts = { allowCodexGeneratedImages: true };
        }
      } else if (hit.item.kind === 'agent') {
        if (!hit.item.agent || hit.item.status !== 'ok') continue;
        const access = this.subagents.canParentAccessChildFile(owner, hit.item.agent, hit.file.path);
        if (!access.allowed) continue;
        expectedRealPath = access.expectedRealPath;
        secOwner = hit.item.agent;
      }

      const check = verifyServingPath(hit.file.path, this.attachSecurityContext(secOwner, secOpts), expectedRealPath);
      if (check.ok) return hit.file;
      if (check.kind === 'missing' && !missingHit) missingHit = hit.file;
    }

    if (missingHit) {
      if (opts?.requireExists) throw new HttpError(404, { error: 'файла уже нет на диске' });
      return missingHit;
    }
    throw new HttpError(404, { error: 'этого файла в чате нет' });
  }

  /**
   * `GET /api/sessions/:id/image?item=&index=` (T-329): a picture attached by the person to a chat message of the
   * session — served from the journal (Claude Code, Antigravity), localImage (Codex), or recently saved upload files
   * (queued/held messages). 400 — bad query; 404 — no such session or picture.
   */
  async chatImage(id: string, item: string, index: number): Promise<UserImageBytes> {
    if (!item) throw new HttpError(400, { error: 'какое сообщение — нужен ?item=' });
    if (!Number.isInteger(index) || index < 0 || index >= 64) throw new HttpError(400, { error: 'номер картинки — целое число от 0' });
    const owner = this.openChat(id);
    if (!owner) throw new HttpError(404, { error: 'сессия не найдена — возможно, уже закрыта' });
    await this.chat.whenReady(owner);
    const img = await this.chat.userImage(owner, item, index);
    if (!img) throw new HttpError(404, { error: 'этой картинки в чате нет' });
    return img;
  }

  /**
   * `POST /api/sessions/:id/file/open` (ChatFileOpenRequest, T-206): a table or a document of the chat opens in its
   * program on this PC (the device's refusal is the HTTP layer's). 400 — another kind; 404 — as `chatFile`, or the file
   * is gone from the disk; 409 — it cannot be started (why).
   */
  async openChatFile(id: string, body: Record<string, unknown>): Promise<void> {
    const item = typeof body.item === 'string' && body.item ? body.item : undefined;
    const f = await this.chatFile(id, typeof body.path === 'string' ? body.path : '', item);
    if (f.kind !== 'table' && f.kind !== 'doc') throw new HttpError(400, { error: 'в программе ПК открываются только таблицы и документы — остальное открывается в чате' });
    if (!fs.existsSync(f.path)) throw new HttpError(404, { error: 'файла уже нет на диске' });
    const why = openInProgram(f.path);
    if (why) throw new HttpError(409, { error: why });
    this.log(`открыл файл чата программой ПК: ${f.path}`);
  }

  /**
   * `PUT /api/sessions/:id/file?path=` (T-309): the board saves a file of the chat it edited — a text, a csv, the cells
   * of a workbook — the PC board and the devices alike. 400 — not a kind the board edits; 404 — as `chatFile`, or the
   * file is gone; 409 — changed on the disk since the board read it, or a program holds it; 428 — no `If-Match`.
   */
  async saveChatFile(id: string, file: string, bytes: Buffer, ifMatch: string | undefined, itemId?: string): Promise<ChatFileSaveResponse> {
    const f = await this.chatFile(id, file, itemId);
    if (!chatFileEditable(f.path)) throw new HttpError(400, { error: 'этот файл в чате не правится — открой его в программе' });
    const r = await saveFileBytes(f.path, bytes, ifMatch);
    if (!r.ok) throw new HttpError(r.status, { error: r.error, ...(r.code ? { code: r.code } : {}) });
    this.log(`сохранил файл чата: ${f.path} (${r.size} Б)`);
    return { etag: r.etag, size: r.size };
  }

  /**
   * `GET|POST /api/sessions/:id/file/db` (T-309): a SQLite base of the chat — its tables and a page of rows of one
   * (`table`), or the rows of the person's query (`sql`), read in a process of its own (sqlite.ts); `signal` — the asker
   * went away, the read is stopped. 400 — not a base, a wrong or too long query (why); 404 — as `chatFile`.
   */
  async chatFileDb(id: string, file: string, ask: { table?: string; offset?: number; limit?: number; sql?: string }, signal?: AbortSignal, itemId?: string): Promise<ChatFileDbResponse> {
    const f = await this.chatFile(id, file, itemId);
    const r = await readDb(ask.sql !== undefined ? { mode: 'query', file: f.path, sql: ask.sql } : { mode: 'table', file: f.path, table: ask.table, offset: ask.offset ?? 0, limit: ask.limit ?? CHAT_DB_ROWS_MAX }, undefined, signal);
    if (!r.ok) throw new HttpError(400, { error: r.error });
    return r.data;
  }

  /**
   * `POST /api/sessions/:id/answer` (ChatAnswerRequest): the answer to a question or the plan the hook holds — the first
   * one counts. 404 — no such session; 409 — answered already, or Claude Code waits for it no more; 400 — not an answer.
   */
  async answerChat(id: string, body: Record<string, unknown>, origin?: string | null): Promise<void> {
    const owner = this.sessions.resolve(id);
    if (!this.sessions.get(owner)) throw new HttpError(404, { error: 'сессия не найдена — возможно, уже закрыта' });
    this.cancelChatClose(owner);
    const info = this.sessions.get(owner);
    const noteHumanAnswer = () => {
      if (!info?.parent_session) {
        this.presence.onHumanAction({
          kind: 'answer',
          deviceId: origin ?? null,
          sessionId: owner,
          repoRoot: this.sessions.rootOf(owner) ?? this.root,
          anchorSession: true,
        });
      }
    };
    if (isDrivenAgent(info?.agent)) {
      const ask = typeof body.ask === 'string' ? body.ask : '';
      if (body.terminal !== undefined && typeof body.terminal !== 'boolean') throw new HttpError(400, { error: 'ответ: поле terminal — true или false' });
      const d = this.agents.of(info);
      const closed = `вопрос уже закрыт: ${AGENT_WHO[agentOf(info)]} его больше не ждёт`;
      // the terminal of the agent has the same question/permission: the chat lets it go, the first answer there counts
      if (body.terminal === true) {
        try {
          if (!d?.toTerminal(owner, ask)) throw new HttpError(409, { error: closed });
        } catch (e) {
          throw e instanceof ChatRefusal ? new HttpError(e.status, { error: e.message }) : e;
        }
        this.noteActivity(owner);
        noteHumanAnswer();
        return;
      }
      if (body.approve !== undefined) {
        if (!ask) throw new HttpError(400, { error: 'ответ на разрешение: не указан запрос (поле ask)' });
        if (typeof body.approve !== 'boolean') throw new HttpError(400, { error: 'ответ на разрешение: поле approve — true (разрешить) или false (запретить)' });
        if (body.feedback !== undefined && typeof body.feedback !== 'string') throw new HttpError(400, { error: 'ответ на разрешение: поле feedback — строка' });
        const feedback = typeof body.feedback === 'string' ? body.feedback : '';
        if (feedback.length > CHAT_SEND_MAX) throw new HttpError(400, { error: 'ответ на разрешение слишком длинный' });
        const permClosed = `разрешение уже не нужно: ${AGENT_WHO[agentOf(info)]} его больше не ждёт`;
        try {
          if (!d?.permit || !(await d.permit(owner, ask, body.approve, feedback))) throw new HttpError(409, { error: permClosed });
        } catch (e) {
          throw e instanceof ChatRefusal ? new HttpError(e.status, { error: e.message }) : e;
        }
        this.noteActivity(owner);
        noteHumanAnswer();
        return;
      }
      if (body.answers !== undefined && (!body.answers || typeof body.answers !== 'object' || Array.isArray(body.answers))) throw new HttpError(400, { error: 'ответ: answers — объект «вопрос → ответ»' });
      try {
        if (!(await d?.answer(owner, ask, body.answers as Record<string, unknown> | undefined))) throw new HttpError(409, { error: closed });
      } catch (e) {
        throw e instanceof ChatRefusal ? new HttpError(e.status, { error: e.message }) : e;
      }
      this.noteActivity(owner);
      noteHumanAnswer();
      return;
    }
    try {
      this.chat.answer(owner, body);
    } catch (e) {
      throw e instanceof ChatRefusal ? new HttpError(e.status, { error: e.message }) : e;
    }
    this.noteActivity(owner);
    noteHumanAnswer();
  }

  /**
   * The questions the chat holds for session `id` changed. While one is held the session waits for the person
   * (`waiting`, `last_ask` = the first question, or that the plan waits): «Ждут тебя», the sound, the push to a phone —
   * as when Claude asks in its text. Once none is held, a state still the chat's own (`waiting` with its `last_ask`)
   * goes back to `running`; one a hook set meanwhile stays. After `terminal: true` Claude Code opens its window and its
   * Notification makes the session `needs_input` itself. A process that is gone keeps the state its exit gives it.
   * A permission held (T-095) — `needs_input` with it as `permission`, at once (Claude Code's own Notification comes
   * ~6 s later); once none is — answered here or in the terminal's window — the session works on (`running`), or waits
   * when the person stopped it there (Esc).
   */
  private onChatAsks(id: string): void {
    const info = this.sessions.get(id);
    const set = this.chatWaits.get(id);
    if (!info) {
      this.chatWaits.delete(id);
      this.permWaits.delete(id);
      return;
    }
    const live = !this.stopping && this.pty.isLive(id) && info.exit_code === undefined;
    if (this.permissionAsks(id, info, live)) return;
    const held = this.chat.asks.ofSession(id).find((a) => a.kind !== 'permission');
    if (held && live && isLiveState(info.state)) {
      const ask = askText(heldAskLine(held));
      this.chatWaits.set(id, ask);
      if (info.state === 'waiting' && info.last_ask === ask) return;
      info.state = 'waiting';
      delete info.background_kinds;
      info.last_ask = ask;
      this.persistSession(info);
      this.publish(info);
      return;
    }
    if (set === undefined) return;
    this.chatWaits.delete(id);
    if (info.last_ask !== set) return;
    // the exit (or the stop) records the end and tells the boards: only the question goes
    if (!live) {
      delete info.last_ask;
      return;
    }
    if (info.state !== 'waiting') return;
    // stopped (Esc) while the question waited: Claude does not work on — the person is waited for, with no question
    const wasStopped = this.stoppedHeld.delete(id);
    info.state = wasStopped ? 'waiting' : 'running';
    this.ownBackground.delete(id);
    delete info.last_ask;
    this.persistSession(info);
    this.publish(info);
    if (wasStopped && info.parent_session) this.subagents.onInterrupted(id);
  }

  /**
   * The permission part of `onChatAsks` (T-095). true — the session's state is a permission's: told here, nothing else
   * to do. A permission gone (answered, or let go) while none other is held takes `needs_input` back to `running` — or to
   * `waiting` after the person's Esc — and the question part goes on.
   */
  private permissionAsks(id: string, info: SessionInfo, live: boolean): boolean {
    const perm = live && isLiveState(info.state) ? this.chat.permissionOf(id) : null;
    if (perm) {
      this.permWaits.add(id);
      if (info.state === 'needs_input' && JSON.stringify(info.permission) === JSON.stringify(perm)) return true;
      info.state = 'needs_input';
      info.permission = perm;
      this.persistSession(info);
      this.publish(info);
      return true;
    }
    if (!this.permWaits.delete(id)) return false;
    const had = info.permission !== undefined;
    delete info.permission;
    const others = this.chat.asks.ofSession(id).length > 0;
    if (live && info.state === 'needs_input' && !others) {
      const wasStopped = this.stoppedHeld.delete(id);
      if (wasStopped) info.state = 'waiting';
      else this.afterWindow(info);
      this.persistSession(info);
      this.publish(info);
      if (wasStopped && info.parent_session) this.subagents.onInterrupted(id);
    } else if (had) this.publish(info);
    return false;
  }

  /**
   * The chat's Esc went at `at` (T-106): Claude Code stops the turn on it at once (T-099, checked live), so the boards are
   * told at once too — not when the journal brings the note of the Esc (the next read, up to 300 ms) or, Esc before
   * Claude answered, decides that the message came back (ESC_SETTLE_MS). Not when Claude Code goes on with a message from
   * its queue (T-085): one the chat knows of, or a turn the journal shows within ESC_TURN_LOOK_MS; one it shows later,
   * till ESC_SETTLE_MS, makes the session work again. A question or a permission the chat holds decides as with the note.
   */
  private async escStopped(id: string, at: number): Promise<void> {
    // a turn after the Esc, not the one it stopped: a message sent the same millisecond is that one
    const since = at + 1;
    const also = () => (this.turnAt.get(id) ?? 0) >= since;
    if (this.chat.items(id).some((i) => i.kind === 'user' && i.queued)) return;
    try {
      if (await this.chat.turnSince(id, since, at + ESC_TURN_LOOK_MS, also)) return;
    } catch {
      return; // the journal unread: its note tells it, as before
    }
    const info = this.sessions.get(id);
    if (!info || this.stopping || info.exit_code !== undefined || !this.pty.isLive(id) || (info.state !== 'running' && info.state !== 'needs_input')) return;
    if (this.chat.asks.ofSession(id).length) {
      this.stoppedHeld.add(id);
      return;
    }
    info.state = 'waiting';
    delete info.permission;
    delete info.last_ask;
    delete info.background_kinds;
    this.ownBackground.delete(id);
    this.persistSession(info);
    this.publish(info);
    if (info.parent_session) this.subagents.onInterrupted(id);
    void this.chat
      .turnSince(id, since, at + ESC_SETTLE_MS, also)
      .then((began) => {
        const now = this.sessions.get(id);
        if (!began || !now || this.stopping || now.state !== 'waiting' || !this.pty.isLive(id)) return;
        now.state = 'running';
        this.persistSession(now);
        this.publish(now);
      })
      .catch((e: unknown) => this.log(`чат: после Esc журнал не прочитан (${(e as Error).message ?? e})`));
  }

  /**
   * The journal brought the note that the person stopped Claude (Esc), or after the chat's Esc Claude Code put the
   * message back into its input (`returned`, T-079). Claude Code sends no Stop for it, so the session would stay
   * «Claude работает» till the next message: a live one still `running` waits for the person now (no `last_ask`). Not when a turn began after the note (a message sent right after the Esc); while the chat holds a
   * question, its end decides (`stoppedHeld`). The hooks go on as usual. An Esc that took a message waiting in Claude
   * Code's queue into a new turn comes to no note here (`goesOnAfter` of the journal side): that turn sends no
   * UserPromptSubmit — it went on Enter, before the Esc.
   */
  private onChatInterrupted(id: string, at: string): void {
    const info = this.sessions.get(id);
    if (!info || this.stopping || info.exit_code !== undefined || !this.pty.isLive(id)) return;
    const when = Date.parse(at);
    if (Number.isFinite(when) && (this.turnAt.get(id) ?? 0) > when) return;
    if (this.chat.asks.ofSession(id).length) {
      this.stoppedHeld.add(id);
      return;
    }
    // Esc in a window of Claude Code (a permission the hook did not see, an MCP question): no Stop comes either (T-095)
    if (info.state !== 'running' && info.state !== 'needs_input') return;
    this.cancelChatClose(id);
    info.state = 'waiting';
    delete info.permission;
    delete info.last_ask;
    delete info.background_kinds;
    this.ownBackground.delete(id);
    this.persistSession(info);
    this.publish(info);
    if (info.parent_session) this.subagents.onInterrupted(id);
  }

  /**
   * The journal shows Claude going on at `at` (T-095): a session still `needs_input` since before that had its window
   * answered in the terminal — Claude Code sends no hook for it (a permission, an MCP question; a Stop only at the end of
   * the turn), so it works again. A permission the chat holds decides by itself (`permissionAsks`).
   */
  private onChatProgress(id: string, at: string): void {
    const info = this.sessions.get(id);
    if (!info || info.state !== 'needs_input' || this.stopping || info.exit_code !== undefined || isDrivenAgent(info.agent)) return;
    if (this.chat.asks.ofSession(id).length) return;
    const since = this.needsSince.get(id);
    if (since === undefined) {
      // seen in that state only now (a server restarted): this step may be older than the window
      this.needsSince.set(id, Date.now());
      return;
    }
    const when = Date.parse(at);
    if (!Number.isFinite(when) || when <= since) return;
    info.state = 'running';
    delete info.permission;
    this.persistSession(info);
    this.publish(info);
  }

  /**
   * Claude Code's input box came back on the session's screen at `at` (T-126, chat/window.ts): its window was answered
   * in the terminal — at once, not when the journal shows the call's result or the next step. The permissions the chat
   * held from before that answer get `{}` (Claude Code no longer waits for them) and the session's state follows
   * (`onChatAsks`); a window no hook told of (Claude Code's Notification) — the session goes back to what it did before
   * it (`afterWindow`). A permission asked after `at` stays: its window may not be drawn yet.
   */
  private onWindowClosed(id: string, at: number): void {
    const info = this.sessions.get(id);
    if (!info || info.state !== 'needs_input' || this.stopping || info.exit_code !== undefined || !this.pty.isLive(id) || isDrivenAgent(info.agent)) return;
    this.chat.windowClosed(id, at);
    if (info.state !== 'needs_input' || this.chat.permissionOf(id)) return;
    this.afterWindow(info);
    delete info.permission;
    this.persistSession(info);
    this.publish(info);
  }

  /** Why the session takes no message now (the board's state of it, SPEC §«Сессии, обработчики, живое состояние»); null — it takes one. */
  private chatInputBlock(id: string, allowWhenNeedsInput = false): string | null {
    const info = this.sessions.get(id);
    // a session of a driven agent being made (T-213): its agent is on its way, as just after its start
    if (isDrivenAgent(info?.agent) && this.starting.has(id)) return agentNotReady(info.agent);
    if (!info || info.exit_code !== undefined || !this.pty.isLive(id)) return SEND_NOT_LIVE;
    if (isDrivenAgent(info.agent)) {
      if (!this.agents.of(info)?.ready(id)) return agentNotReady(info.agent);
      if (info.state === 'needs_input' && !allowWhenNeedsInput) return SEND_WINDOW_OPEN;
      return null;
    }
    if (info.state === 'needs_input') return SEND_WINDOW_OPEN;
    return null;
  }

  /** Immediately enforces live owner tightening of `agent_permissions` (e.g. `full` → `safe`) across active driven sessions (T-348). */
  onPermissionsTightened(): void {
    for (const d of this.agents.all()) d.tightenPolicies?.();
  }

  /** `POST /hook`: a session seen for the first time is filed under the repo its cwd belongs to; another repo's → ignored. */
  ingestHook(ingest: HookIngest): SessionInfo | null {
    const id = ingest.session_id;
    // the limits panel learns a stop on the limit at once, whatever project the session is of: the limit is the login's,
    // and the numbers on hand are older than that stop (T-100)
    // a session of a driven agent or third-party model provider spends its own limits, not Claude's subscription
    const ownerId =
      typeof ingest.qed_session === 'string' && ingest.qed_session && this.sessions.isOwned(ingest.qed_session)
        ? ingest.qed_session
        : this.sessions.resolve(ingest.session_id);
    const driven = isDrivenAgent(this.sessions.get(ownerId)?.agent);
    if (driven || this.onProvider(ownerId)) {
      /* the agent's or provider's own limits, not Claude's */
    } else if (ingest.event === 'stop-failure' && ingest.payload.error === LIMIT_ERROR) this.limits.noteLimitHit();
    else if (ingest.event === 'stop') this.limits.noteTurnEnded();
    // the pty's claude continues under a new session id (/clear, /resume): keep it on the same terminal tab
    const isSubagentHook = ingest.payload.qed_subagent === true;
    const owner = typeof ingest.qed_session === 'string' ? ingest.qed_session : '';
    if (
      owner &&
      owner !== id &&
      this.sessions.isOwned(owner) &&
      !this.sessions.isOwned(id) &&
      (!isSubagentHook || !!this.sessions.get(owner)?.parent_session) &&
      this.sessions.alias(id, owner)
    )
      this.log(`сессия ${owner}: новый идентификатор ${id} (после /clear или /resume) — тот же терминал`);
    // a child subagent hook (QED_SUBAGENT=1, T-297) must never create or resurrect an orphan top-level session
    if (isSubagentHook && !this.sessions.get(id)?.parent_session) return null;
    let root: string | null | undefined;
    if (!this.sessions.has(id)) {
      root = mainRootOf(ingest.cwd) ?? this.root;
      if (this.root && root && !sameRoot(root, this.root)) {
        this.log(`обработчик ${ingest.event} ${id}: сессия проекта ${root}, а открыт ${this.root} — пропущено`);
        return null;
      }
    }
    const info = this.sessions.applyHook(ingest, root);
    if (!info) return null;
    const hookOrigin = inputOriginOf(ingest.payload);
    // a turn or a conversation begins: an interruption the journal brings later but from before it is history
    if (ingest.event === 'user-prompt-submit' || ingest.event === 'session-start') {
      // Claude Code took the conversation it was to go on with
      this.resuming.delete(id);
      if (ingest.event === 'session-start') {
        this.signalClaudeReady(info.session_id);
        if (ingest.payload.source === 'clear') this.sessionCrons.delete(info.session_id);
      }
      // a compaction begins neither (T-119): an Esc just before it still stopped the turn
      if (!isCompaction(ingest.event, ingest.payload)) {
        this.turnAt.set(info.session_id, Date.now());
        // a message the chat sent reached Claude Code: on Enter, a message put in its queue too
        if (ingest.event === 'user-prompt-submit') {
          const matched = this.input.delivered(info.session_id, typeof ingest.payload.prompt === 'string' ? ingest.payload.prompt : undefined);
          if (!matched && !driven && hookOrigin === 'human') {
            this.mcp.confirmUserInput(info.session_id);
          }
        }
        this.stoppedHeld.delete(info.session_id);
      }
    }
    // T-312: track Claude Code session_crons across Esc / StopFailure and update idle activity clock
    if (ingest.event === 'stop') {
      if (hasSessionCrons(ingest.payload)) this.sessionCrons.add(info.session_id);
      else this.sessionCrons.delete(info.session_id);
    } else if (ingest.event === 'session-end') {
      this.sessionCrons.delete(info.session_id);
    }
    const isIdleNotice = ingest.event === 'notification' && ingest.payload.notification_type === 'idle_prompt';
    if (ingest.event !== 'session-end' && !isIdleNotice) {
      const cancelSleep = ingest.event === 'user-prompt-submit' || ingest.event === 'stop' || ingest.event === 'session-start';
      this.noteActivity(info.session_id, { cancelSleep });
    }
    // the chat learns the journal the conversation is in (after /clear — another one) and the end of a turn
    this.withChat('обработчик', () => this.chat.hookEvent(info.session_id, ingest.event, ingest.payload));
    // the hook says «running» on SessionStart — right when a first message starts the work; a chat opened without one
    // sits at the prompt waiting for the question
    if (this.idleChats.has(info.session_id) && (ingest.event === 'session-start' || ingest.event === 'user-prompt-submit')) {
      this.idleChats.delete(info.session_id);
      if (ingest.event === 'session-start' && info.state === 'running') info.state = 'waiting';
    }
    if (!info.parent_session) {
      if (ingest.event === 'stop') this.recordOwnBackground(info);
      else if (
        ingest.event === 'user-prompt-submit' ||
        ingest.event === 'stop-failure' ||
        ingest.event === 'session-end' ||
        (ingest.event === 'session-start' && !isCompaction(ingest.event, ingest.payload))
      ) {
        this.ownBackground.delete(info.session_id);
      } else if (
        isIdleNotice &&
        this.sessions.isOwned(info.session_id) &&
        info.state === 'background' &&
        !this.ownBackground.has(info.session_id) &&
        (this.subagents.runningCount(info.session_id) === 0 || this.subagents.needsInputCount(info.session_id) > 0)
      ) {
        // Guard against an in-flight `idle_prompt` hook reading a stale subagent-held `background` file right as the child ended
        info.state = 'waiting';
        delete info.background_kinds;
      }
    }
    if (this.pendingChatCloses.has(info.session_id)) {
      const cancelByHook =
        (ingest.event === 'user-prompt-submit' && hookOrigin === 'human') ||
        ingest.event === 'stop-failure' ||
        (ingest.event === 'stop' && info.state === 'running') ||
        (ingest.event === 'session-start' && (ingest.payload.source === 'clear' || ingest.payload.source === 'resume')) ||
        (ingest.event === 'session-end' && typeof ingest.payload.reason === 'string' && CONTINUING_END_REASONS.has(ingest.payload.reason));
      if (cancelByHook) this.cancelChatClose(info.session_id, { force: true });
    }
    // Update closing-turn state BEFORE `this.publish(info)` so WS `session`/`away` carries the fresh `closing` marker
    // immediately on Stop/prompt transitions (T-378).
    let tryEndClosed = false;
    if (!info.parent_session) {
      if (info.task && ingest.event === 'user-prompt-submit') {
        this.stoppedClosingTurns.delete(info.session_id);
        if (hookOrigin === 'human') {
          this.withChat('запрос закрытия с перезапуском', () => this.serverRestart?.heard(info.session_id, ingest.payload.prompt));
        }
        // a closed task whose release is going or failed, or whose branch waits for its session (a conflict, failed checks):
        // this turn may be the one that merges and releases it — then it ends too
        const t = this.sessionTask(info);
        const of = this.sessions.rootOf(info.session_id);
        const held = t?.status === 'done' && (t.merge !== 'none' || (of && this.closeRequested(of, t.id)) || this.releaseHolds(of, t.id));
        const taskNotif = hookOrigin === 'task_notification';
        // the closing that ran in the background reported back: this turn reads its result — a closing turn as well (T-162)
        const backFromClosing = this.closingInBackground.has(info.session_id) && taskNotif;
        if (hookOrigin === 'human') this.closingInBackground.delete(info.session_id);
        if (hookOrigin !== 'system_wake') {
          this.turnStartStatus.set(info.session_id, held || backFromClosing ? RELEASE_TURN : (t?.status ?? ''));
        }
      }
      if (ingest.event === 'stop') {
        if (closingRunsIn(ingest.payload)) this.closingInBackground.add(info.session_id);
        else this.closingInBackground.delete(info.session_id);
      }
      // a closing turn may end on the limit too: the task is closed all the same
      if (info.task && (ingest.event === 'stop' || ingest.event === 'stop-failure') && this.sessions.isOwned(info.session_id)) {
        const start = this.turnStartStatus.get(info.session_id);
        const of = this.sessions.rootOf(info.session_id);
        if ((start === 'doing' || start === RELEASE_TURN) && of &&
          (this.closeRequested(of, info.task) || this.sessionTask(info)?.status === 'done')) {
          if (!this.stoppedClosingTurns.has(info.session_id)) this.stoppedClosingTurns.set(info.session_id, Symbol());
          tryEndClosed = true;
        }
      }
      if (ingest.event === 'session-end') {
        this.stoppedClosingTurns.delete(info.session_id);
        this.turnStartStatus.delete(info.session_id);
        this.closingInBackground.delete(info.session_id);
      }
    }
    this.publish(info);
    this.presence.onSessionHook({
      info,
      event: ingest.event,
      payload: ingest.payload,
      repoRoot: this.sessions.rootOf(info.session_id) ?? null,
      hasSessionCrons: this.sessionCrons.has(info.session_id) || hasSessionCrons(ingest.payload),
      isTaskNotification: hookOrigin === 'task_notification',
    });
    if (info.parent_session) {
      this.subagents.onHook(info, ingest.event, ingest.payload);
      return info;
    }
    if (ingest.event === 'user-prompt-submit') {
      this.peerChat.onTargetTurnStarted(info.session_id);
      if (hookOrigin === 'human') {
        this.subagents.onParentHumanTurnStarted(info.session_id);
        const promptText = typeof ingest.payload.prompt === 'string' ? ingest.payload.prompt : '';
        if (promptText.trim()) this.peerChat.onHumanMessage(info.session_id, promptText);
      }
    }
    if (!info.task) {
      if (ingest.event === 'user-prompt-submit') {
        const rawWords = typeof ingest.payload.prompt === 'string' ? ingest.payload.prompt.trim() : '';
        const words = rawWords ? this.originals.resolveRawText(info.session_id, rawWords).trim() : '';
        if (words && !words.startsWith('/') && hookOrigin === 'human') void this.nameChat(info, words);
        this.refreshChatTitle(info, CHAT_TITLE_RECHECK_MS);
      }
      else if (ingest.event === 'stop' || ingest.event === 'session-start' || ingest.event === 'session-end') this.refreshChatTitle(info);
    }
    if (
      (ingest.event === 'stop' || ingest.event === 'stop-failure') &&
      info.state !== 'running' &&
      !this.closingInBackground.has(info.session_id)
    ) {
      this.withChat('итог закрытия с перезапуском', () => this.serverRestart?.turnEnded(info.session_id));
    }
    if (tryEndClosed) this.endClosedSession(info);
    // live review ordered while Claude Code worked starts automatically once the turn completes (T-395)
    if (ingest.event === 'stop' && info.task && !this.agents.of(info)) {
      const of = this.sessions.rootOf(info.session_id) ?? this.root;
      if (of) this.reviews.onTurnEnded(of, info.task, info.session_id, info, true);
    }
    if ((ingest.event === 'stop' || ingest.event === 'stop-failure') && !this.agents.of(info)) {
      if (ingest.event === 'stop') {
        const lastMsg = typeof ingest.payload.last_assistant_message === 'string' ? ingest.payload.last_assistant_message : info.last_message;
        this.peerChat.onTargetTurnEnded(info.session_id, { status: 'completed', answer: lastMsg });
      } else {
        const err = typeof ingest.payload.error === 'string' ? ingest.payload.error : 'сбой хода';
        if (info.state === 'limit') this.peerChat.onTargetLimitSleep(info.session_id, info.asleep);
        else this.peerChat.onTargetTurnEnded(info.session_id, { status: 'failed', error: err });
      }
      if (info.state === 'waiting') this.peerChat.onWatcherIdleForWake(info.session_id);
    }
    if (info.task && this.sessions.isOwned(info.session_id) &&
      ['user-prompt-submit', 'stop', 'stop-failure', 'session-end'].includes(ingest.event))
      this.pty.setMeta?.(info.session_id, this.ptyMeta(info.session_id));
    return info;
  }

  /** Only the session that worked on the closing turn can end. Its Stop survives the wait for the main
   * checkout, the close request and release. A new prompt invalidates even a git check already in flight. */
  private endClosedSession(info: SessionInfo): void {
    const id = info.session_id;
    const root = this.sessions.rootOf(id);
    const task = info.task;
    const turn = this.stoppedClosingTurns.get(id);
    if (!turn || !task || !root || this.pendingClosedExits.has(id)) return;
    const ready = () => {
      if (this.stopping || turn !== this.stoppedClosingTurns.get(id)
        || !this.pty.isLive(id) || this.sessions.get(id) !== info || !['waiting', 'background', 'limit'].includes(info.state)
        || this.hasRunningSubagents(id)
        || this.agents.of(info)?.busy(id) || this.input.busy(id)) return false;
      const main = loadTask(root, task, []);
      return main?.status === 'done' && main.merge === 'none' && !this.closeRequested(root, task) && !this.releaseHolds(root, task);
    };
    if (!ready()) return;
    this.pendingClosedExits.add(id);
    const timer = setTimeout(async () => {
      if (this.closedExitTimers.get(id) === timer) this.closedExitTimers.delete(id);
      try {
        if (!ready()) return;
        const r = await this.runner.run(['session-finish', task, '--json', '--repo', root], { cwd: root });
        if (r.code !== 0 || JSON.parse(r.stdout).settled !== true || !ready()) return;
        this.sessions.endAs(id, END_REASON_TASK_CLOSED);
        const driver = this.agents.of(info);
        driver?.prepareClose?.(id);
        if (driver ? this.pty.kill(id) : this.pty.write(id, '/exit\r')) {
          this.turnStartStatus.delete(id);
          this.stoppedClosingTurns.delete(id);
          this.log(`сессия ${id}: задача ${taskRef(task, loadTask(root, task, [])?.title)} закрыта — QED закрыл её сессию`);
        } else this.sessions.keepRunning(id);
      } catch (e) {
        this.log(`сессия ${id}: не удалось проверить закрытие — ${(e as Error).message}`);
      } finally {
        this.pendingClosedExits.delete(id);
      }
    }, closedSessionExitDelayMs());
    timer.unref?.();
    this.closedExitTimers.set(id, timer);
  }

  /**
   * `POST /api/sessions/:id/close` (T-335): schedules a graceful close of a regular board chat (project-bound or loose)
   * requested by the agent itself (MCP `close_chat` or `qed close-chat`). Closes only after the current turn settles
   * into `waiting`, never mid-turn, and refuses task sessions, child subagents, unowned sessions, and active subagents.
   */
  requestCloseChat(id: string): CloseChatResponse {
    const sid = this.sessions.resolve(id);
    const info = this.sessions.get(sid);
    if (!info) throw new HttpError(404, { error: 'чат не найден — возможно, уже закрыт' });
    if (info.parent_session) {
      throw new HttpError(409, { error: 'дочерний субагент не может закрывать чат — его закрывает родительская сессия' });
    }
    if (info.task) {
      const title = this.sessionTask(info)?.title;
      throw new HttpError(409, {
        error: `${taskRef(info.task, title)}: это сессия задачи — закрытие обычного чата для неё не работает; задачу закрывают через карточку или просьбу «закрой задачу»`,
      });
    }
    if (!this.sessions.isOwned(sid)) {
      throw new HttpError(409, { error: 'этот чат открыт не доской — закрыть можно только чат доски QED' });
    }
    if (!isLiveState(info.state) || !this.pty.isLive(sid)) {
      throw new HttpError(409, { error: 'чат уже закрыт' });
    }
    if (this.hasRunningSubagents(sid)) {
      throw new HttpError(409, { error: 'в этом чате ещё работают субагенты → дождись их окончания, потом закрывай чат' });
    }
    if (this.pendingChatCloses.has(sid)) {
      return { ok: true, session_id: sid, scheduled: true };
    }
    this.pendingChatCloses.set(sid, { timer: null, graceTimer: null, exiting: false });
    const who = this.sessionWho(info, this.sessions.rootOf(sid) ?? '');
    this.log(`${who}: агент попросил закрыть чат после конца хода`);
    this.pokeChatClose(sid);
    return { ok: true, session_id: sid, scheduled: true };
  }

  /** True while `sid` has live QED child subagents, pending mailbox wakes, or native Claude/Codex subagents still working or awaiting input. */
  private hasRunningSubagents(sid: string): boolean {
    // A finished child keeps its terminal for explicit continuation. Only untracked live sessions
    // need the conservative fallback, otherwise close_chat would refuse forever after a successful wait.
    return this.subagents.activeCount(sid) > 0 ||
      this.subagents.hasPendingWake(sid) ||
      this.peerChat.activeWatchCount(sid) > 0 ||
      this.peerChat.hasPendingWake(sid) ||
      this.sessions.childrenOf(sid).some((s) => !this.subagents.hasRun(s.session_id) && isLiveState(s.state)) ||
      this.agentRows.running(sid) > 0 || this.codex.runningAgentCount(sid) > 0;
  }

  /** Cancels a scheduled chat close (e.g. user sent a new prompt, pressed Esc, or switched mode). */
  private cancelChatClose(id: string, opts: { force?: boolean } = {}): void {
    const sid = this.sessions.resolve(id);
    const entry = this.pendingChatCloses.get(sid);
    if (!entry) return;
    if (entry.exiting && !opts.force) return;
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.graceTimer) clearTimeout(entry.graceTimer);
    this.pendingChatCloses.delete(sid);
    if (entry.exiting) this.sessions.keepRunning(sid);
  }

  /** Drops scheduled close timers without calling `keepRunning` (used on exit/kill/shutdown so `endAs` stays intact). */
  private dropChatClose(id: string): void {
    const sid = this.sessions.resolve(id);
    const entry = this.pendingChatCloses.get(sid);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.graceTimer) clearTimeout(entry.graceTimer);
    this.pendingChatCloses.delete(sid);
  }

  private chatCloseReady(sid: string, entry: { timer: NodeJS.Timeout | null; graceTimer: NodeJS.Timeout | null; exiting: boolean }): SessionInfo | null {
    if (this.stopping || this.pendingChatCloses.get(sid) !== entry || entry.exiting) return null;
    const info = this.sessions.get(sid);
    if (!info || info.task || info.parent_session) return null;
    if (!this.sessions.isOwned(sid) || !this.pty.isLive(sid)) return null;
    if (info.state !== 'waiting' || info.move) return null;
    if (this.hasRunningSubagents(sid)) return null;
    if (this.agents.of(info)?.busy(sid) || this.input.busy(sid) || this.restarting(sid)) return null;
    if (this.chat.asks.ofSession(sid).length > 0 || this.chatWaits.has(sid) || this.permWaits.has(sid)) return null;
    return info;
  }

  private pokeChatClose(id: string): void {
    const sid = this.sessions.resolve(id);
    const entry = this.pendingChatCloses.get(sid);
    if (!entry || entry.exiting) return;
    if (!this.chatCloseReady(sid, entry)) {
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
      return;
    }
    if (entry.timer) return;
    entry.timer = setTimeout(() => this.finishChatClose(sid, entry), closedSessionExitDelayMs());
    entry.timer.unref?.();
  }

  private finishChatClose(sid: string, entry: { timer: NodeJS.Timeout | null; graceTimer: NodeJS.Timeout | null; exiting: boolean }): void {
    entry.timer = null;
    const info = this.chatCloseReady(sid, entry);
    if (!info) return;
    if (!this.sessions.endAs(sid, END_REASON_CHAT_CLOSED)) {
      this.pendingChatCloses.delete(sid);
      return;
    }
    entry.exiting = true;
    const who = this.sessionWho(info, this.sessions.rootOf(sid) ?? '');
    const driver = this.agents.of(info);
    if (driver) {
      driver.prepareClose?.(sid);
      if (this.pty.kill(sid)) {
        this.log(`${who}: чат закрыт по просьбе агента (${AGENT_LABEL[agentOf(info)]})`);
      } else {
        this.sessions.keepRunning(sid);
        this.pendingChatCloses.delete(sid);
      }
      return;
    }
    if (!this.pty.write(sid, '/exit\r')) {
      this.sessions.keepRunning(sid);
      this.pendingChatCloses.delete(sid);
      return;
    }
    this.log(`${who}: чат закрывается по просьбе агента (${AGENT_LABEL[agentOf(info)]})`);
    entry.graceTimer = setTimeout(() => {
      entry.graceTimer = null;
      if (this.stopping || this.pendingChatCloses.get(sid) !== entry) return;
      if (this.pty.isLive(sid)) {
        this.sessions.endAs(sid, END_REASON_CHAT_CLOSED);
        if (!this.pty.kill(sid)) {
          this.sessions.keepRunning(sid);
          this.pendingChatCloses.delete(sid);
        }
      } else {
        this.pendingChatCloses.delete(sid);
      }
    }, chatExitGraceMs());
    entry.graceTimer.unref?.();
  }

  private tidyAfterExit(root: string, info: SessionInfo): void {
    const task = info.task;
    if (this.stopping || !task || !info.worktree || !sameRoot(info.cwd, worktreePath(root, task)) || loadTask(root, task, [])?.status !== 'done') return;
    void takeSessionLockAsync(taskOpenLock(root, task))
      .then((release) => {
        if (!release) return;
        if (this.stopping) {
          release();
          return;
        }
        if (sameRoot(root, this.root)) this.watcherDropCheckout(info.cwd);
        void this.runner
          .run(['session-finish', task, '--tidy', '--json', '--repo', root], { cwd: root })
          .then((r) => {
            if (r.code !== 0) this.log(`уборка ${task}: ${outputLines(r).join(' ')}`);
          })
          .catch((e) => this.log(`уборка ${task}: ${(e as Error).message}`))
          .finally(() => {
            release();
            if (!this.stopping && sameRoot(root, this.root) && worktreeExists(root, task)) this.watcherAddCheckout(info.cwd);
          });
      })
      .catch((e) => this.log(`уборка ${task}: ${(e as Error).message}`));
  }

  // ---------- watcher ------------------------------------------------------------------------

  private onWatch(e: WatchEvent): void {
    if (!this.root) return;
    this.invalidateDiskCache();
    try {
      const id = path.basename(e.path, path.extname(e.path));
      switch (e.kind) {
        case 'task': {
          // a card gone from a task's worktree: the worktree goes (the end of `qed done` — all its cards at once) or one
          // card was deleted by hand; either way the boards get one full state for the burst
          if (e.event === 'unlink' && !sameRoot(e.checkout, this.root)) {
            this.lastTaskJson.delete(id);
            this.toldTaskJson.delete(id);
            this.scheduleState();
            return;
          }
          // the copies of this card only (T-208): a burst of a worktree being filled read every card per event; a file
          // that is no card (a broken one, a name of its own) tells its problem the same way
          const problems: Problem[] = [];
          const root = this.root;
          const found =
            e.event === 'unlink' && !TASK_ID_RE.test(id)
              ? null
              : loadTask(root, id, worktreeRoots(root), problems, () => {
                  if (!this.stopping && sameRoot(root, this.root)) this.scheduleState();
                });
          const task = found && TASK_ID_RE.test(id) ? found : null;
          if (task) {
            const emitTask = (resolved: Task) => {
              const was = this.lastTaskJson.get(resolved.id);
              this.broadcastTask(resolved);
              // closed, paused or cancelled before the agent ended its work: its queued review goes (T-395)
              this.reviews.dropTask(root, resolved.id, resolved.status);
              if (resolved.status === 'done') this.peerChat.onTaskClosed(root, resolved.id);
              // a closing of a session joined the waiting branches (T-161): the queue merges them now, not half a minute later
              if (was !== this.lastTaskJson.get(resolved.id)) {
                if (resolved.status === 'done' && resolved.merge === 'waiting') this.merges.kick();
                else this.merges.kickRequested(root);
              }
            };
            // Avoid flashing transient `merge: 'pending'` while `copyLanded` runs its ~20 ms git ancestry check (T-378).
            if (task.status === 'done' && task.merge === 'pending' && isLandedCheckPending(root, task.id)) {
              void settleTaskLanded(root, task.id).then(() => {
                if (this.stopping || !sameRoot(root, this.root)) return;
                const fresh = loadTask(root, id, worktreeRoots(root));
                if (fresh) emitTask(fresh);
              });
            } else emitTask(task);
          } else if (e.event === 'unlink') {
            this.lastTaskJson.delete(id);
            this.toldTaskJson.delete(id);
            this.broadcast({ type: 'task-removed', id });
          } else this.reportProblems(problems);
          return;
        }
        case 'record': {
          // a record gone (a worktree going away: every record of it in 0.1–0.2 s) — one full state for the burst, no
          // read at all; no `record-removed` in the contract
          const rec = e.event !== 'unlink' && RECORD_ID_RE.test(id) ? this.effectiveRecord(id) : null;
          if (rec) this.broadcastRecord(this.recordSummary(rec));
          else this.scheduleState();
          if (rec) this.merges.kickRequested(this.root);
          return;
        }
        case 'session': {
          if (e.event === 'unlink') return;
          const f = readSession(e.checkout, id);
          if (!f || f.session_id !== id) return;
          const info = this.applySessionFile(this.root, e.checkout, f);
          // by its own project, as every session change: a terminal of another project is `away` (T-167), never
          // a row among the open project's tabs
          if (info) {
            if (!info.parent_session) {
              if (info.state === 'background') {
                if (this.subagentHeldBg.has(info.session_id)) {
                  const diskOwn = awaitedWork({ background_tasks: f.background_tasks });
                  if (diskOwn.length) this.ownBackground.set(info.session_id, diskOwn);
                  else this.ownBackground.delete(info.session_id);
                } else {
                  this.recordOwnBackground(info);
                }
              } else if (info.state !== 'needs_input') {
                this.ownBackground.delete(info.session_id);
              }
            }
            this.publish(info);
          }
          return;
        }
        case 'worktree': {
          if (e.event === 'addDir') for (const f of listSessions(e.path)) {
            const info = this.applySessionFile(this.root, e.path, f);
            if (info) this.publish(info);
          }
          // a worktree appeared/disappeared: the overlay of cards/records changed → full state (after git fills the dir)
          this.scheduleState(WORKTREE_SETTLE_MS);
          this.merges.kickRequested(this.root);
          return;
        }
        case 'config': {
          // parallel.mode / ai.* edited by hand, release by `qed release set`: apply without restart
          this.reloadConfig();
          this.broadcastState();
          return;
        }
        case 'close': {
          if (path.basename(e.path) === ACTIVE_MERGE_FILE) {
            this.broadcastMerging(this.root);
            return;
          }
          if (e.event === 'unlink') for (const s of this.sessions.list()) if (s.task === id) this.endClosedSession(s);
          return;
        }
        case 'release': {
          if (!TASK_ID_RE.test(id)) return;
          const disk = e.event === 'unlink' ? null : readRelease(this.root, id);
          const key = this.linkKey(this.root, id);
          const pending = this.pendingReleases.get(key);
          if (disk && pending && (disk.status === 'running' || (disk.started && disk.started >= pending.started))) {
            if (disk.status !== 'running') this.pendingReleases.delete(key);
          }
          const run = e.event === 'unlink' ? (this.pendingReleases.get(key) ?? null) : this.effectiveRelease(this.root, id);
          this.broadcast({ type: 'release', task: id, release: run });
          // released after the turn's last word (a background command): the session of the closed task ends now
          if (run && run.status !== 'running' && run.status !== 'failed')
            for (const s of this.sessions.list()) if (s.task === id && (s.state === 'waiting' || s.state === 'background' || s.state === 'limit')) this.endClosedSession(s);
          return;
        }
      }
    } catch (err) {
      this.log(`слежение за файлами (${e.kind} ${e.event}) ${e.path}: ${(err as Error).message}`);
    }
  }

  // ---------- lifecycle ----------------------------------------------------------------------

  startServerRestart(logFile?: string, start?: (args: RestartArgs, failed: (e: Error) => void) => void): void {
    this.serverRestart = new ServerRestart({
      settingsFile: this.settingsFile,
      port: this.port,
      running: () => {
        const parent = launcherPid();
        return {
          root: PACKAGE_ROOT, port: this.port, serverPid: process.pid, launcherPid: parent, launcher: parent > 0,
          dev: this.dev, logFile,
        };
      },
      busy: () => this.restartBusy(),
      live: (id) => this.pty.isLive(id),
      takeLocks: () => this.takeRestartLocks(),
      beforeStop: () => {
        if (!start) checkRestartBuild(PACKAGE_ROOT, this.dev, PTY_HOST_PROTOCOL, this.pty.liveIds().length > 0);
        this.keepOpenProject();
      },
      tell: (level, text) => {
        this.log(text);
        this.toast(level, text);
      },
      start,
    });
    this.serverRestart.start();
  }

  trackRequest(): () => void {
    this.activeRequests++;
    return () => this.activeRequests--;
  }

  private restartBusy(): boolean {
    if (
      !this.onShutdownRequest || this.activeRequests || this.activeCommands || this.cardOrder.busy().length ||
      this.opening.size || this.restartWaits.size || this.pendingClosedExits.size || this.pendingChatCloses.size || this.merges.inProgress() || this.update.inProgress()
    ) return true;
    return this.sessions.liveEverywhere().some(
      (s) => this.input.busy(s.session_id) || this.agents.all().some((d) => d.busy(s.session_id)) || (s.state !== 'waiting' && s.state !== 'limit'),
    );
  }

  private takeRestartLocks(): (() => void) | null {
    const locks: Array<() => void> = [];
    const unlock = () => {
      for (const lock of locks.reverse()) lock();
    };
    try {
      for (const root of this.knownProjects()) {
        if (!isRepo(root)) continue;
        const release = acquireMergeLock(root, 0, { waitHolds: false });
        if (!release) {
          unlock();
          return null;
        }
        locks.push(release);
      }
      return unlock;
    } catch (e) {
      unlock();
      throw e;
    }
  }

  private keepOpenProject(): void {
    saveRestartProject(restartFiles(this.settingsFile, this.port).project, this.root);
  }

  /**
   * What POST /api/shutdown runs once its answer is sent: the server stops as on Ctrl+C. `startServer` points it at its
   * `close()`, `qed serve` at its own stop (journal line, process exit 0). `keep` — a restart (T-173): the terminal
   * holder keeps the sessions for the next server.
   */
  onShutdownRequest: ((keep: boolean) => void) | null = null;

  /** GET /api/health: from memory only — it answers even while the server is busy with a project. */
  health(): HealthResponse {
    const live = this.pty.liveIds();
    const waiting = live.filter((id) => {
      const s = this.sessions.get(id);
      return !s?.parent_session && (s?.state === 'waiting' || s?.state === 'needs_input');
    }).length;
    const h: HealthResponse = { app: 'qed', version: packageVersion(), pid: process.pid, live: live.length, waiting, keeps: this.pty.keepsSessions === true };
    if (this.pty.hostPid) h.pty_host = this.pty.hostPid;
    if (this.pty.hostPid && this.pty.hostAt) h.pty_host_at = this.pty.hostAt;
    return h;
  }

  /**
   * POST /api/shutdown: `live` sessions are about to close — or, `keep` with the terminal holder (a restart, T-173), to
   * stay in it for the next server; the stop itself runs after the answer is out. true — the sessions stay.
   */
  requestShutdown(keep = false): boolean {
    const stop = this.onShutdownRequest;
    const kept = keep && this.pty.keepsSessions === true;
    if (!stop) return kept;
    this.onShutdownRequest = null;
    if (this.serverRestart?.stopping()) this.merges.stop();
    else if (kept && this.serverRestart) {
      try {
        this.keepOpenProject();
      } catch (e) {
        this.log(`открытый проект не сохранён для перезапуска: ${(e as Error).message}`);
      }
    }
    const live = this.pty.liveIds().length;
    this.log(kept ? `перезапуск по запросу: сессии остаются в держателе терминалов (живых: ${live})` : `выключение по запросу: закрываю сессии (живых: ${live})`);
    stop(kept);
    return kept;
  }

  /**
   * Stops the watcher, the stale pass, in-flight `qed` subprocesses and all ptys; waits (≤ 3 s) for the ptys to exit.
   * `keep` with the terminal holder (a restart, T-173): no pty is closed — the holder gets what the next server needs to
   * take each one back (`ptyMeta`) and the server lets go of it.
   */
  async shutdown(opts: { keep?: boolean } = {}): Promise<void> {
    this.stopping = true;
    // Signal background temp cleanup immediately so any active pacing sleep or dir handle exits in parallel with shutdown.
    this.tempClean.stop();
    this.stats.stop();
    clearInterval(this.sessionTimer);
    for (const id of this.openingWithoutPid.keys()) this.releaseOpening(id);
    const keep = opts.keep === true && this.pty.keepsSessions === true;
    await this.subagents.beginShutdown(keep);
    if (this.watcher) {
      const w = this.watcher;
      this.watcher = null;
      await w.close().catch(() => undefined);
    }
    for (const st of this.staleByRoot.values()) st.dispose();
    this.staleByRoot.clear();
    this.merges.stop();
    this.serverRestart?.stop();
    this.deferred.stop();
    this.idleSleep.stop();
    this.reviews.dispose();
    this.peerChat.dispose();
    this.presence.stop();
    this.overlaps.stop();
    for (const id of [...this.claudeReadyWaits.keys()]) this.failClaudeReady(id, new ChatRefusal(409, SEND_NOT_LIVE));
    this.build.stop();
    await this.tempClean.waitIdle(500);
    for (const gate of this.sleepGates()) gate.stop();
    this.update.stop();
    this.chatNotes.stop();
    this.cancelScheduledState();
    this.runner.shutdown?.();
    this.agyLimits.dispose();
    this.helpers.dispose();
    await this.accounts.dispose();
    this.accountSleeps.clear();
    this.codexModels.dispose();
    this.providers.shutdown();
    this.voice.local.close();
    this.agentRows.stop();
    this.windows.stop();
    for (const t of this.titleTimers.values()) clearTimeout(t);
    this.titleTimers.clear();
    for (const t of this.moveTimers.values()) clearTimeout(t);
    this.moveTimers.clear();
    for (const t of this.closedExitTimers.values()) clearTimeout(t);
    this.closedExitTimers.clear();
    this.pendingClosedExits.clear();
    for (const entry of this.pendingChatCloses.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      if (entry.graceTimer) clearTimeout(entry.graceTimer);
    }
    this.pendingChatCloses.clear();
    for (const t of this.profileDropTimers.values()) clearTimeout(t);
    this.profileDropTimers.clear();
    const endedPtyIds = [...this.endedPtyTimers.keys()];
    for (const t of this.endedPtyTimers.values()) clearTimeout(t);
    this.endedPtyTimers.clear();
    // held questions and plans answer `{}` first: Claude Code goes its own way while its terminal still runs
    // a profile change in flight starts no new Claude Code now: its session ends with the others
    for (const r of this.restarts.values()) clearTimeout(r.timer);
    this.restarts.clear();
    // before the chats close: the journal each one follows is part of what the holder keeps
    if (keep) for (const id of this.pty.liveIds()) {
      const meta = this.ptyMeta(id);
      if (meta.info?.parent_session) meta.child = this.subagents.keptState(id);
      if (this.subagentHeldBg.has(id)) meta.heldBackground = this.ownBackground.get(id) ?? null;
      this.pty.setMeta?.(id, meta);
    }
    this.stopAwayClosePoll();
    this.stoppedClosingTurns.clear();
    this.ownBackground.clear();
    this.subagentHeldBg.clear();
    this.subagents.dispose();
    this.withChat('остановка', () => this.chat.shutdown());
    // the hosts of the driven agents' sessions run on in their ptys (kept) or go with them: only the connections close
    for (const d of this.agents.all()) d.dispose();
    if (keep) {
      await this.pty.detach?.();
      return;
    }
    for (const id of endedPtyIds) this.pty.release(id);
    for (const id of this.pty.liveIds()) {
      this.pty.kill(id);
      const info = this.sessions.markExit(id, 0, { killed: true, reason: END_REASON_SHUTDOWN });
      if (info) this.persistSession(info);
    }
    const deadline = Date.now() + 3_000;
    while (this.pty.liveIds().length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    for (const id of this.pty.liveIds()) this.pty.release(id);
    for (const id of [...this.endedPtyTimers.keys()]) this.releasePtyNow(id);
    // a full stop: the terminal holder goes too
    await this.pty.close?.();
  }
}

// ---------- helpers ----------------------------------------------------------------------------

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
export function parsePtyMeta(v: unknown): Omit<PtyMeta, 'v' | 'info'> & { info: SessionInfo } | null {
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
  const port = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0 && v < 65536;
  if (port(m.agent_port)) out.agent_port = m.agent_port;
  if (port(m.codex_port)) out.codex_port = m.codex_port;
  if (isCodexSandbox(m.agent_sandbox)) out.agent_sandbox = m.agent_sandbox;
  if (typeof m.last_active === 'number' && Number.isFinite(m.last_active) && m.last_active > 0) out.last_active = m.last_active;
  if (m.has_crons === true) out.has_crons = true;
  return out;
}

/** A message to a session on Codex before its app-server is connected (it starts, or the server took it up a moment ago). */
export const CODEX_NOT_READY = 'Codex ещё запускается → подожди пару секунд и отправь снова';

/** The same of any driven agent (T-249): «Antigravity ещё запускается → …»; Codex's is `CODEX_NOT_READY`. */
export function agentNotReady(agent: DrivenAgent): string {
  return `${AGENT_WHO[agent]} ещё запускается → подожди пару секунд и отправь снова`;
}

/** `background_kinds` values representing active subagents/workflows rather than shell commands or timers (T-273). */
const AGENT_BACKGROUND_KINDS: ReadonlySet<string> = new Set(['subagent', 'workflow', 'teammate', 'cloud session']);
function hasAgentBackground(kinds?: readonly string[]): boolean {
  return !!kinds?.some((k) => AGENT_BACKGROUND_KINDS.has(k));
}

/**
 * The numbers a driven agent's sleep watches (`App.registerSleep`): `hit` — read past the cache after a turn failed on
 * the limit; `spends` — false: the session spends another quota of the agent, its turns do not wait (T-252); `quotaOf`
 * — the quota of a model by fresh numbers (`AgentHost.quotaOf`).
 */
export type SleepLimits = SleepHost['limits'] & { hit?(): Promise<void>; spends?(info: SessionInfo): boolean; quotaOf?(model?: string): 'spent' | 'left' | null };

/** Each driven agent's sleep in the state (`AppState`). */
const AGENT_SLEEP_STATE = { codex: 'codex_limit_sleep', antigravity: 'agy_limit_sleep' } as const satisfies Record<DrivenAgent, keyof AppState>;

/** …its phone notice (Codex's since T-232: `CODEX_LIMIT_SLEEP_TAG`). */
const AGENT_SLEEP_TAG: Record<DrivenAgent, string> = { codex: CODEX_LIMIT_SLEEP_TAG, antigravity: AGY_LIMIT_SLEEP_TAG };

/** …and its WS message. */
function agentSleepEvent(agent: DrivenAgent, sleep: LimitSleep | null): ServerMessage {
  return agent === 'codex' ? { type: 'codex-limit-sleep', sleep } : { type: 'agy-limit-sleep', sleep };
}

/** A stale pass that changed more flags than this tells the boards with one `state`, not a `record` each. */
export const STALE_RECORDS_ONE_BY_ONE = 3;

/** `scheduleState`: a full state this long after the last ask of a burst, at most STATE_MAX_WAIT_MS after the first. */
export const STATE_SETTLE_MS = 150;
export const STATE_MAX_WAIT_MS = 1000;
/** A worktree appeared or went: the state waits for git to fill the folder (its `.qed/` comes over a few ms). */
export const WORKTREE_SETTLE_MS = 500;

/** A chat's name looked for again this long after the person's message (Claude Code names it a few seconds in). */
export const CHAT_TITLE_RECHECK_MS = 12_000;

/** The type a picture of a task is served with, by its file's kind (T-094). */
const IMAGE_TYPE: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };

/**
 * `turnStartStatus` of a turn that began with the task closed and its release going or failed (T-067), or its branch
 * held for its session — a conflict, failed checks, git refusing (T-117).
 */
const RELEASE_TURN = 'release';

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
const CLOSE_CHAT = /^(?:закрой(?:те)?(?: задачу)?|закрывай|заверши|запиши решение|уже залил,? закрывай|(?:[/$](?:qed-)?|qed )done)(?:\s+T-\d{3,})?(?: без выкладки)?[.!]?$/iu;

export const CLOSING_COMMAND_RE = /\bqed(?:\.cmd)?(?:\s+--?[\w-]+(?:(?:\s+|=)(?:"[^"]*"|'[^']*'|(?!done\b|merge\b)[^\s-]\S*))?)*\s+(?:done|merge)\b/i;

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
function launcherPid(): number {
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
function writeSessionFile(checkout: string, info: SessionInfo): SessionFile {
  return writeSession(checkout, sessionFileOver(info, readSession(checkout, info.session_id)));
}

/** Console prefix of a toast (the log line keeps the level). */
/** Pause between Claude's last word in a closed task and `/exit`: the summary renders first (env QED_EXIT_DELAY_MS — for tests). */
function closedSessionExitDelayMs(): number {
  const v = Number(process.env.QED_EXIT_DELAY_MS);
  return process.env.QED_EXIT_DELAY_MS && Number.isFinite(v) && v >= 0 ? v : 3000;
}

/** Grace wait after `/exit` in a Claude Code chat closed by agent before forcing `pty.kill` (env QED_CHAT_EXIT_GRACE_MS — for tests). */
function chatExitGraceMs(): number {
  const v = Number(process.env.QED_CHAT_EXIT_GRACE_MS);
  return process.env.QED_CHAT_EXIT_GRACE_MS && Number.isFinite(v) && v >= 0 ? v : 8000;
}

const TOAST_LOG_LABEL: Record<'info' | 'warn' | 'error', string> = { info: 'уведомление', warn: 'предупреждение', error: 'ошибка' };

function firstLine(s: string): string {
  return (s.split(/\r?\n/)[0] ?? '').trim();
}

/** `SchemaError` puts `<abs path>: ` in front of its message; a text for a person names the file at the end instead. */
function stripFileHead(message: string, file: string | undefined): string {
  return file && message.startsWith(`${file}: `) ? message.slice(file.length + 2) : message;
}

/** First line of an error without the file head (YAML errors carry a multi-line code frame after «…, column 1:»). */
function errorCause(e: unknown): string {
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

/** The `qed` call of a PATCH action; null — an action it does not know. A malformed `kind` / `record` → 400 here. */
function patchArgs(req: PatchTaskRequest, id: string, cwd: string): string[] | null {
  switch (req.action) {
    case 'start':
      return ['start', id, ...(req.force ? ['--force'] : []), '--json', '--repo', cwd];
    case 'pause':
      return ['pause', id, '--json', '--repo', cwd];
    case 'drop':
      // the card notes read «<время> — отменена: <причина>»
      return ['drop', id, '--reason', (req.reason ?? '').trim() || 'причина не указана', '--json', '--repo', cwd];
    case 'done':
      // the release, if the project has one, the server runs itself afterwards: in the background (`releaseInBackground`),
      // with the merge lock the merge left to it (`--keep-lock`, T-162)
      return ['done', id, '--defer-release', '--keep-lock', '--json', '--repo', cwd];
    case 'kind':
      // the «…» menu «Сделать анализом» / «Сделать реализацией»: a kind chosen by hand, a later link search keeps it
      return ['kind', id, requestKind(req.kind), '--json', '--repo', cwd];
    case 'undefer':
      // «Не запускать по времени» of a deferred task (T-202): the card stays in the queue as an ordinary one
      return ['defer', id, '--off', '--json', '--repo', cwd];
    case 'unuse':
      // «убрать» on a line of «Опирается на»: a record the CLI does not find in `builds_on` is its refusal (409). Any id
      // the card holds goes — one written by hand in a wrong shape too, or it could never be removed from the board;
      // `--` keeps an id that starts with «-» from reading as an option
      return ['unuse', id, '--json', '--repo', cwd, '--', requestBuildsOnId(req.record)];
    default:
      return null;
  }
}

/** The checkout of a task in `root`: its worktree when it has one, else `root` (`App.taskCwd` of a given repo). */
function taskCwdIn(root: string, taskId: string): string {
  return worktreeExists(root, taskId) ? worktreePath(root, taskId) : root;
}

/** A card across projects (task numbers repeat in them): the key of `App.cardOrder`. */
function cardKey(root: string, id: string): string {
  return `${rootKey(root)}\u0000${id}`;
}

/** A new task as the board sends it — project, text, tags, pictures: the same key is the same card while it is made. */
function createKey(root: string, text: string, tags: readonly string[], pictures: readonly Buffer[]): string {
  const h = createHash('sha256');
  for (const part of [text, ...tags]) h.update(`t${Buffer.byteLength(part)}:`).update(part);
  for (const p of pictures) h.update(`p${p.length}:`).update(p);
  return `${rootKey(root)}\u0000${h.digest('hex')}`;
}

/**
 * «Задача» of the card in `checkout`, its `###` parts too — what the link search reads and compares; null — no card
 * there, or it does not read.
 */
function taskTextIn(checkout: string, taskId: string): string | null {
  try {
    if (!fs.existsSync(taskPath(checkout, taskId))) return null;
    const s = findSection(parseSections(readTask(checkout, taskId).body), 'Задача');
    return s ? [s.content, ...s.children.map((c) => `### ${c.title}\n${c.content}`)].join('\n') : '';
  } catch {
    return null;
  }
}

/** 10000 → «10 000» */
const groupDigits = (n: number) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');

/**
 * The text of a task in a request (`POST /api/tasks`, `PATCH edit`): something besides spaces, ≤ TASK_TEXT_MAX, no NUL
 * (a command-line argument cannot carry one: the CLI call would fail), else 400.
 */
function requestText(v: unknown): string {
  const text = typeof v === 'string' ? v.trim() : '';
  if (!text) throw new HttpError(400, { error: 'текст задачи пустой' });
  if (text.length > TASK_TEXT_MAX) throw new HttpError(400, { error: `текст задачи длиннее ${groupDigits(TASK_TEXT_MAX)} символов` });
  if (text.includes('\0')) throw new HttpError(400, { error: 'в тексте задачи нулевой символ — убери его' });
  return text;
}

/** `base` of a PATCH edit → `textSha` of it for `qed edit --base-sha`; absent or null — no check; not a string → 400. */
function requestBaseSha(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string') throw new HttpError(400, { error: 'исходный текст правки (поле base) — не строка' });
  return textSha(v);
}

/** `kind` of a PATCH body: `analysis` or `task`, else 400. */
function requestKind(v: unknown): TaskKind {
  if (isTaskKind(v)) return v;
  if (v === undefined || v === null || v === '') throw new HttpError(400, { error: 'не указан вид задачи (поле kind) — бывает analysis или task' });
  throw new HttpError(400, { error: `вид задачи: «${typeof v === 'string' ? v : JSON.stringify(v)}» — бывает analysis или task` });
}

/** `session_id` of a hook's input: Claude Code's id of the session ('' — none). */
function claudeSessionOf(body: unknown): string {
  const v = body && typeof body === 'object' ? (body as { session_id?: unknown }).session_id : undefined;
  return typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v) ? v : '';
}

/**
 * The body of `POST /api/sessions/:id/chat`: `{key: 'esc'}`, or `{text, images, files}` — something to send once
 * control characters are taken out, ≤ CHAT_SEND_MAX, pictures (`decodeImages`) and/or files (`decodeUploadFiles`);
 * with attachments the text may be empty or absent; else 400.
 */
function chatSendRequest(
  b: Record<string, unknown>,
  maxChars: number = CHAT_SEND_MAX,
): { key: 'esc' } | { text: string; images: Buffer[]; files: DecodedUploadFile[]; pastes: ChatPasteInput[]; pasteMode?: LongPasteMode } {
  if (b.key !== undefined) {
    if (b.key !== 'esc') throw new HttpError(400, { error: 'клавиша: бывает только esc' });
    if (b.text !== undefined || b.images !== undefined || b.files !== undefined || b.pastes !== undefined) {
      throw new HttpError(400, { error: 'сообщение: либо text и вложения, либо key — не вместе' });
    }
    return { key: 'esc' };
  }
  let images: Buffer[];
  let files: DecodedUploadFile[];
  let pastes: ChatPasteInput[];
  try {
    images = decodeImages(b.images);
    const imagesBytes = images.reduce((n, buf) => n + buf.length, 0);
    files = decodeUploadFiles(b.files, images.length, imagesBytes);
    pastes = decodePastes(b.pastes);
  } catch (e) {
    throw e instanceof ChatRefusal ? new HttpError(e.status, { error: e.message }) : e;
  }
  if (b.paste_mode !== undefined && !isLongPasteMode(b.paste_mode)) {
    throw new HttpError(400, { error: 'режим длинной вставки: нужен file или inline (поле paste_mode)' });
  }
  const pasteMode = b.paste_mode;
  const hasAttachments = images.length > 0 || files.length > 0 || pastes.length > 0;
  const text = b.text === undefined && hasAttachments ? '' : b.text;
  if (typeof text !== 'string') throw new HttpError(400, { error: 'сообщение: не указан текст (поле text)' });
  if (text.length > maxChars) throw new HttpError(400, { error: `сообщение длиннее ${groupDigits(maxChars)} символов` });
  if (!pasteText(text).trim() && !hasAttachments) throw new HttpError(400, { error: 'сообщение пустое' });
  return { text, images, files, pastes, ...(pasteMode ? { pasteMode } : {}) };
}

/** The record of a `builds_on` entry to drop (`unuse`): one line as the card holds it, else 400. */
function requestBuildsOnId(v: unknown): string {
  const record = typeof v === 'string' ? v.trim() : '';
  if (!record || record.length > 200 || /[\r\n]/.test(record)) throw new HttpError(400, { error: 'не указана запись, которую убрать (поле record)' });
  return record;
}

/** A record number of a PATCH body (`accept`), else 400. */
function requestRecordId(v: unknown): string {
  const record = typeof v === 'string' ? v.trim() : '';
  if (!RECORD_ID_RE.test(record)) throw new HttpError(400, { error: 'номер записи должен быть вида D-2026-10-21-T001' });
  return record;
}
