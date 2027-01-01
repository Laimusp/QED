/**
 * App: compact coordinator-facade over the server's domain services — active repo/state/watcher
 * (`RepoStateService`), tasks/linking/releases/trust (`TasksService`), hooks/publish/closing
 * (`SessionHooksService`), PTY/session lifecycle (`SessionLifecycleService`), chat, drivers,
 * limit sleep, idle wake, and subagent bridge. HTTP (http.ts) and WS (ws.ts) stay thin layers over it.
 */
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import {
  END_REASON_TASK_CLOSED,
  type ActiveMergeEntry,
  type AgentKind,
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
  type ChatRewindResponse,
  type CloseChatResponse,
  type CodexModelsResponse,
  type CommandsResponse,
  type CreateSessionRequest,
  type CreateTaskRequest,
  type CreateTaskResponse,
  type DeleteTaskResponse,
  type DraftPaste,
  type DrivenAgent,
  type ErrorResponse,
  type HealthResponse,
  type HookIngest,
  type LinkWaitResponse,
  type LiveLimitsIngest,
  type LongPasteMode,
  type MergeWait,
  type NotifyRequest,
  type NotifyResponse,
  type PastChat,
  type PatchTaskRequest,
  type PatchTaskResponse,
  type PickRepoResponse,
  type ProjectPrefs,
  type ProjectTrust,
  type ProjectsUpdate,
  type RecordSummary,
  type RoleRulesRequest,
  type RoleRulesResponse,
  type ServerMessage,
  type SessionInfo,
  type SessionOrder,
  type SessionOrderUpdate,
  type SubagentCallDeliveryResponse,
  type TaskResponse,
  type TrustRequest,
  type TrustResponse,
} from '../shared/api.js';
import { isRepo } from '../shared/git.js';
import type { HomeGuardContext, ResolvedStorageDirs } from '../shared/homeguard.js';
import { oneLine } from '../shared/labels.js';
import { acquireMergeLock } from '../shared/mainlock.js';
import type { DecisionRecord, QedConfig, ReleaseMode, ReleaseRun, Task } from '../shared/schema.js';
import { PACKAGE_ROOT } from '../shared/self.js';
import { claudeHomeDir, syncClaudeSkills } from '../shared/skills.js';
import { loadConfig, looseChatsRoot } from '../shared/store.js';
import type { AccountManager } from './accounts/service.js';
import { CODEX_NOT_READY, agentNotReady, type AgentDriverCoordinator } from './agent/coordinator.js';
import type { AgentHost, AgentRegistry, DriverSendOptions, SystemWakeResult } from './agent/driver.js';
import type { AgyLimits } from './agy/limits.js';
import type { AgyModelsService } from './agy/models.js';
import { clearProfileCache, pruneDisabledAgySkills } from './agy/profile.js';
import {
  AppContext,
  BOARD_LOCK_WAIT_MS,
  CLOSING_COMMAND_RE,
  ENDED_PTY_KEEP,
  ENDED_PTY_RELEASE_MS,
  NOTIFY_OFF_ERROR,
  RESTART_EXIT_MS,
  STALE_RECORDS_ONE_BY_ONE,
  STATE_MAX_WAIT_MS,
  STATE_SETTLE_MS,
  WORKTREE_SETTLE_MS,
  assertIsolatedTestHome,
  briefTask,
  closingRunsIn,
  extractTaskId,
  launcherPid,
  notifyTitle,
  packageVersion,
  parsePtyMeta,
  slimState,
  type AppOptions,
  type PtyMeta,
} from './app-context.js';
import { wireCoreServices, wireDomainServices, type DomainServices } from './app-wiring.js';
import type { BuildWatch } from './build.js';
import type { HookAnswer } from './chat/asks.js';
import type { AttachmentStore, AttachSecurityContext } from './chat/attachments.js';
import type { ChatMessageFiles, MessageOriginals } from './chat/delivery.js';
import type { ChatFilesService } from './chat/files-service.js';
import type { ChatHub } from './chat/hub.js';
import type { ChatImages } from './chat/images.js';
import type { ChatInput, ChatDeliveryOutcome } from './chat/input.js';
import { CHAT_TITLE_RECHECK_MS, ESC_TURN_LOOK_MS, type ChatInteractionService } from './chat/interactions.js';
import type { ChatMessagingService } from './chat/messaging.js';
import type { ChatPasteFiles } from './chat/pastes.js';
import type { ChatRewindService } from './chat/rewind-service.js';
import type { UserImageBytes } from './chat/types.js';
import type { ChatUploads } from './chat/uploads.js';
import type { ChatNotesQueue } from './chatnotes.js';
import { ChatTitles } from './chats.js';
import type { CodexLimits } from './codex/limits.js';
import type { CodexModelsService } from './codex/models.js';
import type { CodexSessions } from './codex/registry.js';
import { codexSkillRoots } from './codex/session.js';
import { warmupWslCheck } from './codex/wsl.js';
import type { DeferredStarts } from './deferred.js';
import { DraftStore } from './drafts.js';
import type { HelperRegistry } from './helpers/registry.js';
import { HttpError } from './http-error.js';
import type { IdleWakeCoordinator } from './idle-wake.js';
import type { IdleSleepService } from './idlesleep.js';
import { AGY_LIMIT_SLEEP_TAG, CODEX_LIMIT_SLEEP_TAG, LIMIT_SLEEP_TAG, type LimitSleepCoordinator, type SleepLimits } from './limit-sleep.js';
import type { LimitsService } from './limits.js';
import { QedMcpBridge } from './mcp/server.js';
import type { MergeQueue } from './mergequeue.js';
import type { ModelsService } from './models.js';
import type { OverlapWatch } from './overlaps.js';
import type { PeerChatManager } from './peer-chat.js';
import { powershellPicker, type FolderPicker } from './picker.js';
import type { PresenceService } from './presence/service.js';
import { ProjectPrefsStore, projectsNextTo } from './projects.js';
import type { Bridge } from './providers/bridge/server.js';
import type { ProvidersService } from './providers/service.js';
import { PtyManager, type PtyBackend } from './pty.js';
import { PTY_HOST_PROTOCOL } from './ptyhost.js';
import { checkRestartBuild } from './relaunch.js';
import type { PushNotice } from './remote/notifier.js';
import type { RemoteService } from './remote/service.js';
import type { RepoStateService } from './repo-state.js';
import { recentPath } from './repos.js';
import { restartFiles, saveRestartProject, type RestartArgs } from './restart-files.js';
import { ServerRestart } from './restart.js';
import type { ReviewService } from './review-service.js';
import { Mutex, cliRunner, parseJsonOut, type Runner } from './runner.js';
import type { SessionHooksService } from './session-hooks.js';
import type { SessionLifecycleService } from './session-lifecycle.js';
import { SessionOrderStore, sessionOrderNextTo, type MoveOrderOptions } from './sessionorder.js';
import { moveChat, switchProfile, switchStyle, type OpenedSession } from './sessions.js';
import { readSettings, settingsPath } from './settings.js';
import type { CommandsService } from './slash.js';
import type { LimitSleepGate, SleepHold, SleepLoad } from './sleep.js';
import { SessionRegistry, sameRoot } from './state.js';
import type { StatsService } from './stats/service.js';
import type { SubagentBridge } from './subagent-bridge.js';
import { SubagentManager } from './subagent.js';
import type { TasksService } from './tasks-service.js';
import type { TempCleanService } from './tempclean.js';
import type { UpdateService } from './update/service.js';
import type { VoiceService } from './voice/service.js';

export {
  HttpError,
  LIMIT_SLEEP_TAG,
  CODEX_LIMIT_SLEEP_TAG,
  AGY_LIMIT_SLEEP_TAG,
  CODEX_NOT_READY,
  agentNotReady,
  ESC_TURN_LOOK_MS,
  CHAT_TITLE_RECHECK_MS,
  NOTIFY_OFF_ERROR,
  briefTask,
  slimState,
  notifyTitle,
  RESTART_EXIT_MS,
  ENDED_PTY_RELEASE_MS,
  ENDED_PTY_KEEP,
  parsePtyMeta,
  STALE_RECORDS_ONE_BY_ONE,
  STATE_SETTLE_MS,
  STATE_MAX_WAIT_MS,
  WORKTREE_SETTLE_MS,
  BOARD_LOCK_WAIT_MS,
  CLOSING_COMMAND_RE,
  closingRunsIn,
  packageVersion,
  extractTaskId,
  type AppOptions,
  type PtyMeta,
  type SleepLimits,
};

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

export class App extends EventEmitter {
  private readonly ctx: AppContext;
  readonly dev: boolean;
  readonly runner: Runner;
  readonly pty: PtyBackend;
  readonly sessions = new SessionRegistry();
  readonly log: (line: string) => void;
  readonly recentFile: string;
  readonly projects: ProjectPrefsStore;
  readonly sessionOrder: SessionOrderStore;
  readonly settingsFile: string;
  readonly claudeHome?: string;
  readonly looseRoot: string;
  readonly picker: FolderPicker;
  readonly limits: LimitsService;
  readonly sleep: LimitSleepGate;
  readonly codexLimits: CodexLimits;
  readonly agyLimits: AgyLimits;
  readonly chatNotes: ChatNotesQueue;
  readonly models: ModelsService;
  readonly commands: CommandsService;
  readonly helpers: HelperRegistry;
  readonly voice: VoiceService;
  readonly providers: ProvidersService;
  readonly bridge: Bridge;
  readonly drafts: DraftStore;
  readonly update: UpdateService;
  serverRestart: ServerRestart | null = null;
  remote: RemoteService | null = null;
  readonly chat: ChatHub;
  readonly subagents: SubagentManager;
  readonly mcp: QedMcpBridge;
  readonly codex: CodexSessions;
  readonly agents: AgentRegistry;
  readonly codexModels: CodexModelsService;
  readonly agyModels: AgyModelsService;
  readonly input: ChatInput;
  readonly images: ChatImages;
  readonly uploads: ChatUploads;
  readonly originals: MessageOriginals;
  readonly messageFiles: ChatMessageFiles;
  readonly pasteFiles: ChatPasteFiles;
  readonly attachments: AttachmentStore;
  readonly reviews: ReviewService;
  readonly peerChat: PeerChatManager;
  readonly merges: MergeQueue;
  readonly deferred: DeferredStarts;
  readonly idleSleep: IdleSleepService;
  readonly presence: PresenceService;
  readonly overlaps: OverlapWatch;
  readonly build: BuildWatch;
  readonly tempClean: TempCleanService;
  readonly stats: StatsService;
  readonly accounts: AccountManager;
  readonly chatTitles: ChatTitles;
  onShutdownRequest: ((keep: boolean) => void) | null = null;

  private activeCommands = 0;
  private activeRequests = 0;
  private readonly backgroundEnv: () => NodeJS.ProcessEnv;
  private readonly limitSleep: LimitSleepCoordinator;
  private readonly subagentBridge: SubagentBridge;
  private readonly agentDrivers: AgentDriverCoordinator;
  private readonly idleWake: IdleWakeCoordinator;
  private readonly chatInteractions: ChatInteractionService;
  private readonly chatMessaging: ChatMessagingService;
  private readonly chatFiles: ChatFilesService;
  private readonly chatRewind: ChatRewindService;
  private readonly repoState: RepoStateService;
  private readonly tasksService: TasksService;
  private readonly sessionHooks: SessionHooksService;
  private readonly sessionLifecycle: SessionLifecycleService;

  get root(): string | null {
    return this.ctx.root;
  }
  set root(v: string | null) {
    this.ctx.root = v;
  }
  get config(): QedConfig {
    return this.ctx.config;
  }
  set config(v: QedConfig) {
    this.ctx.config = v;
  }
  get port(): number {
    return this.ctx.port;
  }
  set port(v: number) {
    this.ctx.port = v;
  }
  get stopping(): boolean {
    return this.ctx.stopping;
  }

  /** The sleep at Codex's limit (T-232): its gate (`sleepOf('codex')`). */
  get codexSleep(): LimitSleepGate {
    return this.limitSleep.codexSleep;
  }

  constructor(opts: AppOptions) {
    super();
    this.dev = opts.dev === true;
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
    this.looseRoot = looseChatsRoot(path.dirname(this.settingsFile));
    this.sessions.setLoose(this.looseRoot);
    this.log = opts.log ?? ((l) => console.error(l));
    this.picker = opts.picker ?? powershellPicker();
    this.drafts = new DraftStore(readSettings(this.settingsFile).draft_sync);
    this.ctx = new AppContext({
      port: opts.port,
      dev: this.dev,
      runner: this.runner,
      pty: this.pty,
      sessions: this.sessions,
      log: this.log,
      recentFile: this.recentFile,
      settingsFile: this.settingsFile,
      claudeHome: this.claudeHome,
      looseRoot: this.looseRoot,
      projects: this.projects,
      sessionOrder: this.sessionOrder,
      chatTitles: this.chatTitles,
      drafts: this.drafts,
      emitMessage: (msg) => this.emit('message', msg),
      emitNotice: (n) => this.emit('notice', n),
      emitPtyRestart: (id) => this.emit('pty-restart', id),
      emitDraft: (session, text, from, pastes) => this.emit('draft', session, text, from, pastes),
    });

    let domain!: DomainServices;
    const core = wireCoreServices(this, this.ctx, opts, () => domain);
    this.accounts = core.accounts;
    this.limits = core.limits;
    this.chatNotes = core.chatNotes;
    this.limitSleep = core.limitSleep;
    this.sleep = core.sleep;
    this.codexLimits = core.codexLimits;
    this.agyLimits = core.agyLimits;
    this.models = core.models;
    this.commands = core.commands;
    this.helpers = core.helpers;
    this.voice = core.voice;
    this.providers = core.providers;
    this.bridge = core.bridge;
    this.update = core.update;
    this.originals = core.originals;
    this.messageFiles = core.messageFiles;
    this.pasteFiles = core.pasteFiles;
    this.attachments = core.attachments;
    this.input = core.input;
    this.images = core.images;
    this.uploads = core.uploads;
    this.subagentBridge = core.subagentBridge;
    this.agentDrivers = core.agentDrivers;
    this.codex = core.codex;
    this.agents = core.agents;
    this.codexModels = core.codexModels;
    this.agyModels = core.agyModels;
    this.chat = core.chat;
    this.backgroundEnv = core.backgroundEnv;

    this.subagents = new SubagentManager(this);
    this.mcp = new QedMcpBridge(this);

    domain = wireDomainServices(this, this.ctx, opts, core, this.picker);
    this.peerChat = domain.peerChat;
    this.reviews = domain.reviews;
    this.merges = domain.merges;
    this.deferred = domain.deferred;
    this.presence = domain.presence;
    this.idleWake = domain.idleWake;
    this.idleSleep = domain.idleSleep;
    this.chatInteractions = domain.chatInteractions;
    this.chatMessaging = domain.chatMessaging;
    this.chatFiles = domain.chatFiles;
    this.chatRewind = domain.chatRewind;
    this.build = domain.build;
    this.tempClean = domain.tempClean;
    this.stats = domain.stats;
    this.overlaps = domain.overlaps;
    this.tasksService = domain.tasksService;
    this.repoState = domain.repoState;
    this.sessionHooks = domain.sessionHooks;
    this.sessionLifecycle = domain.sessionLifecycle;

    this.pty.on('data', (id: string, chunk: Buffer) => {
      this.chatInteractions.pokeWindow(id);
      this.idleWake.onPtyDataReady(id, chunk);
    });
    if (opts.mergeRetryMs !== 0) this.merges.start();
    this.sessionLifecycle.start();
    warmupWslCheck();
    const initialSettings = readSettings(this.settingsFile);
    if (initialSettings.disabled_skills?.length) this.syncBuiltinSkills(initialSettings);
  }

  // ---------- sleep gates ------------------------------------------------------------------------

  registerSleep(agent: DrivenAgent, limits: SleepLimits): LimitSleepGate {
    return this.limitSleep.registerSleep(agent, limits);
  }

  sleepOf(agent: AgentKind): LimitSleepGate | null {
    return this.limitSleep.sleepOf(agent);
  }

  sleepGateFor(agent: AgentKind, accountId?: string | null): LimitSleepGate | null {
    return this.limitSleep.sleepGateFor(agent, accountId);
  }

  sleepGates(): LimitSleepGate[] {
    return this.limitSleep.sleepGates();
  }

  sleepLoad(agent: AgentKind, accountId?: string | null): SleepLoad {
    return this.limitSleep.sleepLoad(agent, accountId);
  }

  sleepHold(header: string | undefined, respond: () => void): SleepHold | null {
    return this.limitSleep.sleepHold(header, respond);
  }

  ingestLiveLimits(ingest: LiveLimitsIngest): boolean {
    return this.limitSleep.ingestLiveLimits(ingest);
  }

  // ---------- messaging & board utilities --------------------------------------------------------

  broadcast(msg: ServerMessage): void {
    this.ctx.broadcast(msg);
  }

  setDraft(session: string, text: string, from: unknown, pastes?: readonly DraftPaste[]): boolean {
    const id = this.sessions.resolve(session);
    const list = pastes?.length ? pastes : [];
    if (!this.sessions.get(id) || !this.drafts.set(id, text, list)) return false;
    this.ctx.emitDraft(id, text, from, list.length ? list : undefined);
    return true;
  }

  setDraftSync(on: boolean): void {
    if (!this.drafts.setEnabled(on)) return;
    this.ctx.broadcast({ type: 'drafts', ...this.drafts.snapshot() });
  }

  /** Syncs built-in QED skills across Claude Code, Codex and Antigravity when `disabled_skills` changes (T-351). */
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

  onNotice(listener: (n: PushNotice) => void): () => void {
    this.on('notice', listener);
    return () => this.off('notice', listener);
  }

  /** `POST /api/notify` (T-201, `qed notify`): sends a push notification to the user's phone. */
  async claudeMessage(req: NotifyRequest): Promise<NotifyResponse> {
    const text = oneLine(req.text);
    if (!readSettings(this.settingsFile).claude_notify) throw new HttpError(409, { error: NOTIFY_OFF_ERROR } satisfies ErrorResponse);
    if (!this.remote) throw new HttpError(409, { error: 'вход с других устройств не настроен → на ПК: Настройки → Устройства' });
    const id = req.session ? this.sessions.resolve(req.session) : '';
    const info = id ? this.sessions.get(id) : undefined;
    const root = info ? (this.sessions.rootOf(id) ?? '') : (req.repo ?? '');
    const project = root && !sameRoot(root, this.ctx.root) ? this.projects.name(root) : '';
    const title = notifyTitle(info ?? null, project);
    const body = text.charAt(0).toUpperCase() + text.slice(1);
    const url = info && this.sessions.isOwned(id) ? `/?open=${encodeURIComponent(id)}` : '/';
    const r = await this.remote.message({ title, body, tag: `msg-${randomUUID()}`, url });
    return { sent: r.sent, devices: r.devices, title, body: r.body, cut: r.cut };
  }

  /** `POST /api/roles/rules` (T-293): generates agent role trigger rules via the board's background model. */
  async roleRules(req: RoleRulesRequest): Promise<RoleRulesResponse> {
    if (this.limitSleep.backgroundAsleep()) throw new HttpError(409, { error: 'фоновая модель доски спит у лимита → впиши условия сам или подожди сброса лимита' });
    const root = this.ctx.root ?? os.tmpdir();
    const cfg = this.ctx.root ? loadConfig(this.ctx.root) : null;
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

  toast(level: 'info' | 'warn' | 'error', message: string): void {
    this.ctx.toast(level, message);
  }

  projectRef(root: string, ref: string): string {
    return this.ctx.projectRef(root, ref);
  }

  ensureLoose(): string {
    return this.ctx.ensureLoose();
  }

  mutexFor(root: string): Mutex {
    return this.ctx.mutexFor(root);
  }

  runForTask<T>(root: string, id: string, fn: () => Promise<T>): Promise<T> {
    return this.ctx.runForTask(root, id, fn);
  }

  runMerge<T>(root: string, ids: readonly string[], fn: () => Promise<T>): Promise<T> {
    return this.ctx.runMerge(root, ids, fn);
  }

  // ---------- repo, state & watcher (RepoStateService) -------------------------------------------

  taskRef(id: string): string {
    return this.repoState.taskRef(id);
  }

  broadcastTask(task: Task, force = false): void {
    this.repoState.broadcastTask(task, force);
  }

  broadcastRecord(summary: RecordSummary, force = false): void {
    this.repoState.broadcastRecord(summary, force);
  }

  broadcastState(): void {
    this.repoState.broadcastState();
  }

  scheduleState(afterMs = STATE_SETTLE_MS): void {
    this.repoState.scheduleState(afterMs);
  }

  awayList(): AwaySession[] {
    return this.repoState.awayList();
  }

  knownProjects(): string[] {
    return this.repoState.knownProjects();
  }

  trustGit(root: string): Promise<void> {
    return this.repoState.trustGit(root);
  }

  originPorts(): number[] {
    return this.repoState.originPorts();
  }

  requireRoot(): string {
    return this.ctx.requireRoot();
  }

  setRepo(dir: string): Promise<void> {
    return this.repoState.setRepo(dir);
  }

  updateProjects(update: ProjectsUpdate): ProjectPrefs {
    return this.repoState.updateProjects(update);
  }

  sessionOrderGroupKey(root: string | null): string {
    return this.repoState.sessionOrderGroupKey(root);
  }

  sessionOrderExisting(root: string): string[] {
    return this.repoState.sessionOrderExisting(root);
  }

  updateSessionOrder(update: SessionOrderUpdate): SessionOrder {
    return this.repoState.updateSessionOrder(update);
  }

  moveSessionOrder(id: string, fromKey: string, toKey: string, opts?: MoveOrderOptions): SessionOrder | null {
    return this.repoState.moveSessionOrder(id, fromKey, toKey, opts);
  }

  openRepo(dir: string, opts: { init?: boolean } = {}): Promise<{ root: string; inited: boolean }> {
    return this.repoState.openRepo(dir, opts);
  }

  pickRepo(): Promise<PickRepoResponse> {
    return this.repoState.pickRepo();
  }

  watcherAddCheckout(dir: string): void {
    this.repoState.watcherAddCheckout(dir);
  }

  watcherDropCheckout(dir: string): void {
    this.repoState.watcherDropCheckout(dir);
  }

  effectiveTask(id: string): Task | null {
    return this.repoState.effectiveTask(id);
  }

  sessionTask(info: Pick<SessionInfo, 'session_id' | 'task'>): Task | null {
    return this.repoState.sessionTask(info);
  }

  sessionMergeWait(info: Pick<SessionInfo, 'session_id' | 'task'>): MergeWait | null {
    return this.repoState.sessionMergeWait(info);
  }

  sessionRelease(info: Pick<SessionInfo, 'session_id' | 'task'>): ReleaseRun | null {
    return this.repoState.sessionRelease(info);
  }

  sessionMerging(info: Pick<SessionInfo, 'session_id' | 'task'>): boolean {
    return this.repoState.sessionMerging(info);
  }

  sessionReleaseMode(info: Pick<SessionInfo, 'session_id' | 'task'>): ReleaseMode | null {
    return this.repoState.sessionReleaseMode(info);
  }

  effectiveRecord(id: string): DecisionRecord | null {
    return this.repoState.effectiveRecord(id);
  }

  recordSummary(r: DecisionRecord, head?: string | null): RecordSummary {
    return this.repoState.recordSummary(r, head);
  }

  staleSettled(): Promise<void> {
    return this.repoState.staleSettled();
  }

  taskCwd(taskId: string): string {
    return this.repoState.taskCwd(taskId);
  }

  buildState(withRecords = false, opts?: { slim?: boolean; useCache?: boolean }): AppState {
    return this.repoState.buildState(withRecords, opts);
  }

  // ---------- tasks & config.yaml command trust (TasksService) -----------------------------------

  createTask(req: CreateTaskRequest): Promise<CreateTaskResponse> {
    return this.tasksService.createTask(req);
  }

  taskImage(id: string, name: string): { file: string; type: string } {
    return this.tasksService.taskImage(id, name);
  }

  isLinking(id: string): boolean {
    return this.tasksService.isLinking(id);
  }

  linkingIds(): string[] {
    return this.tasksService.linkingIds();
  }

  startLink(id: string): boolean {
    return this.tasksService.startLink(id);
  }

  waitLink(id: string, repo: string | null, waitSec: number, gone?: (stop: () => void) => void): Promise<LinkWaitResponse> {
    return this.tasksService.waitLink(id, repo, waitSec, gone);
  }

  taskCard(id: string, repo: string | null): TaskResponse {
    return this.tasksService.taskCard(id, repo);
  }

  requestLink(id: string, repo: unknown): Promise<PatchTaskResponse> {
    return this.tasksService.requestLink(id, repo);
  }

  requestClose(id: string, repo: unknown): Promise<PatchTaskResponse> {
    return this.tasksService.requestClose(id, repo);
  }

  patchTask(id: string, req: PatchTaskRequest): Promise<PatchTaskResponse> {
    return this.tasksService.patchTask(id, req);
  }

  deleteTask(id: string): Promise<DeleteTaskResponse> {
    return this.tasksService.deleteTask(id);
  }

  activeMergesOf(root: string): ActiveMergeEntry[] {
    return this.tasksService.activeMergesOf(root);
  }

  trustState(root: string): ProjectTrust {
    return this.tasksService.trustState(root);
  }

  allowCommands(req: TrustRequest): TrustResponse {
    return this.tasksService.allowCommands(req);
  }

  // ---------- sessions & hooks (SessionLifecycleService / SessionHooksService) -------------------

  publish(info: SessionInfo): void {
    this.sessionHooks.publish(info);
  }

  ingestHook(ingest: HookIngest): SessionInfo | null {
    return this.sessionHooks.ingestHook(ingest);
  }

  openSession(req: CreateSessionRequest): Promise<OpenedSession> {
    return this.sessionLifecycle.openSession(req);
  }

  existingTaskSession(root: string, task: string): SessionInfo | undefined {
    return this.sessionLifecycle.existingTaskSession(root, task);
  }

  projectOf(dir: string): string {
    return this.sessionLifecycle.projectOf(dir);
  }

  markIdleChat(id: string): void {
    this.sessionLifecycle.markIdleChat(id);
  }

  startingWith(id: string): 'nothing' | 'message' | 'prompt' {
    return this.sessionLifecycle.startingWith(id);
  }

  chatHolds(id: string): boolean {
    return this.chatMessaging.chatHolds(id);
  }

  beginStarting(id: string, ready: Promise<void>): void {
    this.sessionLifecycle.beginStarting(id, ready);
  }

  endStarting(id: string): void {
    this.sessionLifecycle.endStarting(id);
  }

  isStarting(id: string): boolean {
    return this.sessionLifecycle.isStarting(id);
  }

  dropStarting(id: string): void {
    this.sessionLifecycle.dropStarting(id);
  }

  abortStarting(id: string, opts?: { reason?: string; persist?: boolean }): void {
    this.sessionLifecycle.abortStarting(id, opts);
  }

  noteResuming(id: string): void {
    this.sessionLifecycle.noteResuming(id);
  }

  resumable(id: string): boolean {
    return this.sessionLifecycle.resumable(id);
  }

  pokeMove(id: string): void {
    this.sessionLifecycle.pokeMove(id);
  }

  restarting(id: string): boolean {
    return this.sessionLifecycle.restarting(id);
  }

  restartWaitOf(id: string): Promise<void> | undefined {
    return this.sessionLifecycle.restartWaitOf(id);
  }

  switchProfile(id: string, body: Record<string, unknown>): Promise<SessionInfo> {
    this.chatInteractions.cancelChatClose(id);
    return switchProfile(this, id, body);
  }

  switchStyle(id: string, body: Record<string, unknown>): Promise<SessionInfo> {
    this.chatInteractions.cancelChatClose(id);
    return switchStyle(this, id, body);
  }

  moveChat(id: string, body: Record<string, unknown>): Promise<SessionInfo> {
    this.chatInteractions.cancelChatClose(id);
    return moveChat(this, id, body);
  }

  chatMoved(id: string, cwd: string, file: string, live: boolean): void {
    this.chatMessaging.chatMoved(id, cwd, file, live);
  }

  conversationOf(id: string): string {
    return this.sessionLifecycle.conversationOf(id);
  }

  restartPty(
    id: string,
    respawn: () => void | Promise<void>,
    what = 'профиль не сменён',
    prepare?: (signal: AbortSignal) => Promise<void>,
  ): Promise<void> {
    return this.sessionLifecycle.restartPty(id, respawn, what, prepare);
  }

  persistSession(info: SessionInfo): void {
    this.sessionLifecycle.persistSession(info);
  }

  ptyMeta(id: string): PtyMeta {
    return this.sessionLifecycle.ptyMeta(id);
  }

  adoptPtys(): number {
    return this.sessionLifecycle.adoptPtys();
  }

  killSession(id: string): SessionInfo {
    return this.sessionLifecycle.killSession(id);
  }

  resizeSession(id: string, cols: number, rows: number): SessionInfo {
    return this.sessionLifecycle.resizeSession(id, cols, rows);
  }

  ingestAgents(ingest: AgentsIngest): SessionInfo | null {
    return this.sessionLifecycle.ingestAgents(ingest);
  }

  onSubagentStartFailed(id: string, why: string): void {
    this.subagents.onStartFailed(id, why);
  }

  // ---------- chat, drivers, idle wake & subagent bridge -----------------------------------------

  terminalAttached(id: string): void {
    this.agentDrivers.terminalAttached(id);
  }

  terminalDetached(id: string): void {
    this.agentDrivers.terminalDetached(id);
  }

  agentHost(agent: DrivenAgent): AgentHost {
    return this.agentDrivers.agentHost(agent);
  }

  codexModelList(): Promise<CodexModelsResponse> {
    return this.agentDrivers.codexModelList();
  }

  codexChoiceProblem(model: string, provider: string | null): string | null {
    return this.agentDrivers.codexChoiceProblem(model, provider);
  }

  setSessionCodex(id: string, body: Record<string, unknown>): Promise<SessionInfo> {
    return this.agentDrivers.setSessionCodex(id, body);
  }

  agyModelList(): Promise<AgyModelsResponse> {
    return this.agentDrivers.agyModelList();
  }

  agyChoiceProblem(model: string, provider: string | null, effort?: AgyEffort | null): string | null {
    return this.agentDrivers.agyChoiceProblem(model, provider, effort);
  }

  setSessionAgy(id: string, body: unknown): Promise<SessionInfo> {
    return this.agentDrivers.setSessionAgy(id, body);
  }

  onPermissionsTightened(): void {
    this.agentDrivers.onPermissionsTightened();
  }

  syncParentSubagentState(parentId: string): void {
    this.subagentBridge.syncParentSubagentState(parentId);
  }

  rolesPromptOf(info: SessionInfo): string | undefined {
    return this.subagentBridge.rolesPromptOf(info);
  }

  boardSubagentDenial(
    info: Pick<SessionInfo, 'subagent_depth'>,
    engine: 'claude' | 'antigravity' | undefined,
    tool: string | undefined,
    subagentType: string | undefined,
  ): string | null {
    return this.subagentBridge.boardSubagentDenial(info, engine, tool, subagentType);
  }

  storageDirs(settings?: BoardSettings): ResolvedStorageDirs {
    return this.subagentBridge.storageDirs(settings);
  }

  homeGuardContext(cwd?: string, settings?: BoardSettings): HomeGuardContext | null {
    return this.subagentBridge.homeGuardContext(cwd, settings);
  }

  homeGuardHookDecision(header: string | undefined, body: unknown): HookAnswer | null {
    return this.subagentBridge.homeGuardHookDecision(header, body);
  }

  boardSubagentHookDecision(header: string | undefined, body: unknown): HookAnswer | null {
    return this.subagentBridge.boardSubagentHookDecision(header, body);
  }

  prepareSubagentCall(header: string | undefined, raw: unknown): Promise<SubagentCallDeliveryResponse> {
    return this.subagentBridge.prepareSubagentCall(header, raw);
  }

  subagentHookDecision(header: string | undefined, body: unknown): HookAnswer | null {
    return this.subagentBridge.subagentHookDecision(header, body);
  }

  chatSubagent(header: string | undefined, body: unknown): HookAnswer {
    return this.subagentBridge.chatSubagent(header, body);
  }

  pastChats(): Promise<PastChat[]> {
    return this.chatInteractions.pastChats();
  }

  refreshChatTitle(info: SessionInfo, delayMs = 0): void {
    this.chatInteractions.refreshChatTitle(info, delayMs);
  }

  chatDisplay(header: string | undefined, body: unknown): void {
    this.chatInteractions.chatDisplay(header, body);
  }

  chatAsk(header: string | undefined, body: unknown, respond: (answer: HookAnswer) => void): string | null {
    return this.chatInteractions.chatAsk(header, body, respond);
  }

  chatPlanPermission(header: string | undefined, body: unknown): HookAnswer | null {
    return this.chatInteractions.chatPlanPermission(header, body);
  }

  chatDropAsk(ask: string): void {
    this.chatInteractions.chatDropAsk(ask);
  }

  answerChat(id: string, body: Record<string, unknown>, origin?: string | null): Promise<void> {
    return this.chatInteractions.answerChat(id, body, origin);
  }

  requestCloseChat(id: string): CloseChatResponse {
    return this.chatInteractions.requestCloseChat(id);
  }

  startChat(info: SessionInfo): void {
    this.chatMessaging.startChat(info);
  }

  typeInto(session: string, text: string, opts?: { system?: boolean }): Promise<void> {
    return this.chatMessaging.typeInto(session, text, opts);
  }

  deliverPeerMessage(targetId: string, envelope: string): Promise<void> {
    return this.chatMessaging.deliverPeerMessage(targetId, envelope);
  }

  deliverClaudePeerWake(watcherId: string, envelope: string): Promise<SystemWakeResult> {
    return this.chatMessaging.deliverClaudePeerWake(watcherId, envelope);
  }

  deliverSystemWake(id: string, payload: string): Promise<SystemWakeResult> {
    return this.chatMessaging.deliverSystemWake(id, payload);
  }

  profileUsesCustomDelivery(info: SessionInfo | undefined): boolean {
    return this.chatMessaging.profileUsesCustomDelivery(info);
  }

  resolveOriginalText(session: string, raw: string, atIso?: string): string {
    return this.chatMessaging.resolveOriginalText(session, raw, atIso);
  }

  prepareOutgoing(
    owner: string,
    info: SessionInfo | undefined,
    originalText: string,
    pastes: readonly ChatPasteInput[] = [],
    opts: { pasteMode?: LongPasteMode; maxChars?: number } = {},
  ): Promise<{ text: string; rollback: () => Promise<void> }> {
    return this.chatMessaging.prepareOutgoing(owner, info, originalText, pastes, opts);
  }

  openChat(id: string): string | null {
    return this.chatMessaging.openChat(id);
  }

  noteOrigin(id: string, device: string | null, message = false): void {
    this.chatMessaging.noteOrigin(id, device, message);
  }

  sessionOrigin(id: string, take: boolean): { device: string | null; tell: boolean } | null {
    return this.chatMessaging.sessionOrigin(id, take);
  }

  sessionHere(id: string): { device: string | null } | null {
    return this.chatMessaging.sessionHere(id);
  }

  sendChat(id: string, body: Record<string, unknown>, origin?: string | null): Promise<void> {
    return this.chatMessaging.sendChat(id, body, origin);
  }

  sendClaudeSteer(id: string, text: string, onDelivery: (outcome: ChatDeliveryOutcome) => void): Promise<void> {
    return this.chatMessaging.sendClaudeSteer(id, text, onDelivery);
  }

  sendDrivenSteer(id: string, text: string, opts: DriverSendOptions): Promise<void> {
    return this.chatMessaging.sendDrivenSteer(id, text, opts);
  }

  sessionCommands(id: string): Promise<CommandsResponse> {
    return this.chatMessaging.sessionCommands(id);
  }

  rewindChat(id: string, body: Record<string, unknown>): Promise<ChatRewindResponse> {
    return this.chatRewind.rewindChat(id, body);
  }

  attachSecurityContext(
    id: string,
    opts?: { allowUserUploads?: boolean; extraAllowedUserUploadDirs?: readonly string[]; allowCodexGeneratedImages?: boolean },
  ): AttachSecurityContext {
    return this.chatFiles.attachSecurityContext(id, opts);
  }

  chatFile(id: string, file: string, itemId?: string, opts?: { requireExists?: boolean }): Promise<ChatFile> {
    return this.chatFiles.chatFile(id, file, itemId, opts);
  }

  chatImage(id: string, item: string, index: number): Promise<UserImageBytes> {
    return this.chatFiles.chatImage(id, item, index);
  }

  openChatFile(id: string, body: Record<string, unknown>): Promise<void> {
    return this.chatFiles.openChatFile(id, body);
  }

  saveChatFile(id: string, file: string, bytes: Buffer, ifMatch: string | undefined, itemId?: string): Promise<ChatFileSaveResponse> {
    return this.chatFiles.saveChatFile(id, file, bytes, ifMatch, itemId);
  }

  chatFileDb(id: string, file: string, ask: import('../shared/api.js').ChatDbOptions, signal?: AbortSignal, itemId?: string): Promise<ChatFileDbResponse> {
    return this.chatFiles.chatFileDb(id, file, ask, signal, itemId);
  }

  subagentParentState(childId: string): 'live' | 'asleep' | 'dead' {
    return this.idleWake.subagentParentState(childId);
  }

  sleepSubagentNow(id: string): boolean {
    return this.idleWake.sleepSubagentNow(id);
  }

  noteActivity(id: string, opts?: { cancelSleep?: boolean }): void {
    this.idleWake.noteActivity(id, opts);
  }

  idleProtectReason(info: SessionInfo): string | null {
    return this.idleWake.idleProtectReason(info);
  }

  wakeIdleSession(id: string, opts: { waitReady?: boolean } = {}): Promise<SessionInfo> {
    return this.idleWake.wakeIdleSession(id, opts);
  }

  resetClaudeReady(id: string): void {
    this.idleWake.resetClaudeReady(id);
  }

  waitClaudeReady(id: string): Promise<void> {
    return this.idleWake.waitClaudeReady(id);
  }

  dismissIdleSessionsForTask(root: string, taskId: string, exceptId?: string, reason: string = END_REASON_TASK_CLOSED): void {
    this.idleWake.dismissIdleSessionsForTask(root, taskId, exceptId, reason);
  }

  // ---------- server lifecycle -------------------------------------------------------------------

  startServerRestart(
    logFile?: string,
    start?: (args: RestartArgs, failed: (e: Error) => void) => void,
    opts?: { autoIdleMs?: number },
  ): void {
    this.serverRestart = new ServerRestart({
      settingsFile: this.settingsFile,
      port: this.ctx.port,
      running: () => {
        const parent = launcherPid();
        return {
          root: PACKAGE_ROOT,
          port: this.ctx.port,
          serverPid: process.pid,
          launcherPid: parent,
          launcher: parent > 0,
          dev: this.dev,
          logFile,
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
        this.ctx.toast(level, text);
      },
      log: (line) => this.log(line),
      canAutoRestart: () => this.canAutoRestart(),
      autoIdleMs: opts?.autoIdleMs,
      start,
    });
    this.serverRestart.start();
    this.syncAutoRestart();
  }

  autoRestartEnabled(): boolean {
    if (process.env.QED_AUTO_RESTART === 'off') return false;
    return readSettings(this.settingsFile).auto_restart !== false;
  }

  private canAutoRestart(): boolean {
    return !this.dev && this.autoRestartEnabled() && this.pty.keepsSessions === true && this.build.staleHash() !== null;
  }

  onBuildChanged(): void {
    this.syncAutoRestart();
  }

  syncAutoRestart(resetAttempted = false): void {
    const restart = this.serverRestart;
    if (!restart) return;
    if (this.dev || !this.autoRestartEnabled() || this.pty.keepsSessions !== true) {
      restart.cancelAuto(resetAttempted);
      return;
    }
    const hash = this.build.staleHash();
    if (!hash) {
      restart.cancelAuto(resetAttempted);
      return;
    }
    if (resetAttempted) restart.cancelAuto(true);
    restart.scheduleAuto(hash);
  }

  trackRequest(): () => void {
    this.activeRequests++;
    return () => this.activeRequests--;
  }

  private restartBusy(): boolean {
    if (
      !this.onShutdownRequest ||
      this.activeRequests ||
      this.activeCommands ||
      this.ctx.cardOrderBusy().length ||
      this.sessionLifecycle.hasOpeningOrRestartWaits() ||
      this.sessionHooks.pendingClosedExitCount() ||
      this.chatInteractions.pendingChatCloseCount() ||
      this.tasksService.hasActiveWork() ||
      this.reviews.hasAnyActive() ||
      this.voice.busy() ||
      this.merges.inProgress() ||
      this.update.inProgress()
    )
      return true;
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
    saveRestartProject(restartFiles(this.settingsFile, this.ctx.port).project, this.ctx.root);
  }

  /** `GET /api/health`: from memory only — it answers even while the server is busy with a project. */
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

  /** `POST /api/shutdown`: stops the server (or detaches sessions into ptyhost when `keep` is set). */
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

  /** Stops all services, timers, watchers and PTYs (or saves `PtyMeta` and detaches on restart `keep`). */
  async shutdown(opts: { keep?: boolean } = {}): Promise<void> {
    this.ctx.stopping = true;
    // Stop limit-sleep polling immediately (keeping held calls held) so no late limits read can wake a session during shutdown awaits.
    this.limitSleep.stop();
    this.tempClean.stop();
    this.stats.stop();
    this.sessionLifecycle.stopPolling();
    const keep = opts.keep === true && this.pty.keepsSessions === true;
    await this.subagents.beginShutdown(keep);
    await this.repoState.closeWatcher().catch(() => undefined);
    this.repoState.disposeStale();
    this.merges.stop();
    this.serverRestart?.stop();
    this.deferred.stop();
    this.idleWake.dispose();
    this.reviews.dispose();
    this.peerChat.dispose();
    this.presence.stop();
    this.overlaps.stop();
    this.build.stop();
    await this.tempClean.waitIdle(500);
    this.update.stop();
    this.chatNotes.stop();
    this.repoState.cancelScheduledState();
    this.tasksService.dispose();
    this.runner.shutdown?.();
    this.limitSleep.disposeAgy();
    this.helpers.dispose();
    await this.accounts.dispose();
    this.limitSleep.clearAccountSleeps();
    this.agentDrivers.disposeModels();
    this.providers.shutdown();
    this.voice.local.close();
    this.chatInteractions.stopTimers();
    const endedPtyIds = this.sessionLifecycle.clearTimersAndRestarts();
    this.sessionHooks.clearClosedExitTimers();
    // Before the chats close: save `PtyMeta` (including `closing` turn state and child metadata) into ptyhost.
    if (keep) this.sessionLifecycle.saveKeepMeta();
    this.repoState.stopAwayClosePoll();
    this.sessionHooks.clearTurnState();
    this.subagentBridge.clearAll();
    this.subagents.dispose();
    this.ctx.withChat('остановка', () => this.chat.shutdown());
    this.chatInteractions.dispose();
    this.agentDrivers.disposeDrivers();
    if (keep) {
      await this.pty.detach?.();
      return;
    }
    await this.sessionLifecycle.shutdownPtys(endedPtyIds);
  }
}
