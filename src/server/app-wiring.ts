/**
 * Composition root for `App`: wires the server's core infrastructure services (`wireCoreServices`)
 * and domain coordinators (`wireDomainServices`) around the shared `AppContext` without introducing
 * runtime circular imports back into `app.ts` (T-427).
 */
import os from 'node:os';
import path from 'node:path';
import {
  agentOf,
  isIdleAsleep,
  type CreateSessionRequest,
  type SessionInfo,
} from '../shared/api.js';
import { isDeferredTrusted } from '../shared/deferred-trust.js';
import { AGENT_LABEL, CHAT_UNTITLED, taskRef } from '../shared/labels.js';
import { TASK_ID_RE } from '../shared/schema.js';
import { listSessions, readSession } from '../shared/store.js';
import { AccountManager } from './accounts/service.js';
import { AgentDriverCoordinator } from './agent/coordinator.js';
import type { AgentRegistry } from './agent/driver.js';
import type { AgyLimits } from './agy/limits.js';
import type { AgyModelsService } from './agy/models.js';
import type { App } from './app.js';
import {
  ENDED_PTY_RELEASE_MS,
  closedSessionExitDelayMs,
  launcherPid,
  packageVersion,
  taskCwdIn,
  type AppContext,
  type AppOptions,
} from './app-context.js';
import { BuildWatch } from './build.js';
import { AttachmentStore } from './chat/attachments.js';
import { ChatMessageFiles, MessageOriginals } from './chat/delivery.js';
import { ChatFilesService } from './chat/files-service.js';
import { ChatHub } from './chat/hub.js';
import { ChatImages } from './chat/images.js';
import { ChatInput } from './chat/input.js';
import { ChatInteractionService } from './chat/interactions.js';
import { createJournalChat } from './chat/journal.js';
import { ChatMessagingService } from './chat/messaging.js';
import { ChatPasteFiles } from './chat/pastes.js';
import { journalFile } from './chat/paths.js';
import { ChatRewindService } from './chat/rewind-service.js';
import { ChatUploads } from './chat/uploads.js';
import { ChatNotesQueue } from './chatnotes.js';
import { codexThreadName, shownAgyTitle, shownCodexTitle } from './chats.js';
import type { CodexLimits } from './codex/limits.js';
import type { CodexModelsService } from './codex/models.js';
import type { CodexSessions } from './codex/registry.js';
import { DeferredStarts } from './deferred.js';
import { isLiveState } from './graph.js';
import { HelperRegistry } from './helpers/registry.js';
import { IdleWakeCoordinator } from './idle-wake.js';
import type { IdleSleepService } from './idlesleep.js';
import { LimitSleepCoordinator } from './limit-sleep.js';
import { LimitsService, readClaudeLogin } from './limits.js';
import { MERGE_CALLS_FILE, MERGE_RETRY_MS, MergeQueue, editorAt } from './mergequeue.js';
import { ModelsService } from './models.js';
import { OverlapWatch } from './overlaps.js';
import { PeerChatManager } from './peer-chat.js';
import type { FolderPicker } from './picker.js';
import { PresenceService } from './presence/service.js';
import { loadOrCreateBridgeSecret } from './providers/bridge-token.js';
import { Bridge } from './providers/bridge/server.js';
import { bridgeBase } from './providers/launch.js';
import { ProvidersService } from './providers/service.js';
import { PTY_HOST_PROTOCOL } from './ptyhost.js';
import { RepoStateService } from './repo-state.js';
import { usableRecent } from './repos.js';
import { ReviewService } from './review-service.js';
import { SessionHooksService } from './session-hooks.js';
import { SessionLifecycleService } from './session-lifecycle.js';
import { MOVE_SETTLE_MS, goMove, openSession, relaunchSession, wakeIdleSession } from './sessions.js';
import { readSettings } from './settings.js';
import { CommandsService } from './slash.js';
import type { LimitSleepGate } from './sleep.js';
import { loadTask, loadTasks, sameRoot, settleTaskLanded, worktreeRoots } from './state.js';
import { StatsService, defaultStatsPaths } from './stats/service.js';
import { SubagentBridge } from './subagent-bridge.js';
import { TasksService } from './tasks-service.js';
import { TempCleanService } from './tempclean.js';
import { UpdateService } from './update/service.js';
import { codexAuthFile } from './voice/codex.js';
import { CODEX_RENEW_TIMEOUT_MS, VoiceService } from './voice/service.js';

export interface CoreServices {
  accounts: AccountManager;
  limits: LimitsService;
  chatNotes: ChatNotesQueue;
  limitSleep: LimitSleepCoordinator;
  sleep: LimitSleepGate;
  codexLimits: CodexLimits;
  agyLimits: AgyLimits;
  models: ModelsService;
  commands: CommandsService;
  helpers: HelperRegistry;
  voice: VoiceService;
  providers: ProvidersService;
  bridge: Bridge;
  update: UpdateService;
  originals: MessageOriginals;
  messageFiles: ChatMessageFiles;
  pasteFiles: ChatPasteFiles;
  attachments: AttachmentStore;
  input: ChatInput;
  images: ChatImages;
  uploads: ChatUploads;
  subagentBridge: SubagentBridge;
  agentDrivers: AgentDriverCoordinator;
  codex: CodexSessions;
  agents: AgentRegistry;
  codexModels: CodexModelsService;
  agyModels: AgyModelsService;
  chat: ChatHub;
  backgroundEnv: () => NodeJS.ProcessEnv;
}

export interface DomainServices {
  peerChat: PeerChatManager;
  reviews: ReviewService;
  merges: MergeQueue;
  deferred: DeferredStarts;
  presence: PresenceService;
  idleWake: IdleWakeCoordinator;
  idleSleep: IdleSleepService;
  chatInteractions: ChatInteractionService;
  chatMessaging: ChatMessagingService;
  chatFiles: ChatFilesService;
  chatRewind: ChatRewindService;
  build: BuildWatch;
  tempClean: TempCleanService;
  stats: StatsService;
  overlaps: OverlapWatch;
  tasksService: TasksService;
  repoState: RepoStateService;
  sessionHooks: SessionHooksService;
  sessionLifecycle: SessionLifecycleService;
}

/**
 * Phase 1 of `App` construction: creates all infrastructure services, drivers, limit sleep gates,
 * subagent bridge, and `ChatHub` so `App` can bind `this.chat` before constructing `SubagentManager`
 * and `QedMcpBridge`.
 */
export function wireCoreServices(
  app: App,
  ctx: AppContext,
  opts: AppOptions,
  getDomain: () => DomainServices,
): CoreServices {
  const backgroundEnv = (): NodeJS.ProcessEnv => ({
    QED_HOME: path.dirname(ctx.settingsFile),
    ...(ctx.port > 0 ? { QED_BRIDGE: bridgeBase(ctx.port) } : {}),
    ...accounts.envForSync('claude'),
    ...accounts.envForSync('codex'),
  });

  const accounts: AccountManager = new AccountManager({
    qedHomeDir: path.dirname(ctx.settingsFile),
    settingsFile: ctx.settingsFile,
    log: ctx.log,
    broadcast: (m) => ctx.broadcast(m),
    liveSessionsCount: (agent, accountId) => {
      const activeId = accounts?.store.activeId(agent) ?? null;
      let count = 0;
      for (const s of ctx.sessions.liveEverywhere()) {
        if (agentOf(s) !== agent || !ctx.pty.isLive(s.session_id)) continue;
        if ((s.account_id ?? activeId) === accountId) count++;
      }
      return count;
    },
    isAccountAsleep: (agent, accountId) => !!limitSleep.sleepGateFor(agent, accountId)?.current(),
    codexSessionLimitsRequest: (accountId) => agentDrivers?.codex.limitsRequest(accountId) ?? null,
    onAccountChanged: (agent, _activeId, reason) => {
      if (agent === 'claude') {
        models?.invalidate();
        if (reason === 'switch' || reason === 'auto-switch') void limits?.get(true).catch(() => undefined);
      } else if (agent === 'codex') {
        agentDrivers?.codexModels.invalidate();
      } else {
        agentDrivers?.agyModels.invalidate();
      }
      const homes = accounts.statsHomes();
      app.stats?.updateAccountHomes(homes.claudeHomes, homes.codexHomes);
      if (reason === 'switch' || reason === 'auto-switch') helpers?.onAccountSwitch(agent);
    },
    onAutoSwitched: (agent, from, to) => {
      ctx.toast('info', `${AGENT_LABEL[agent]}: аккаунт «${from.label}» достиг лимита → новые запуски переведены на «${to.label}»`);
    },
  });

  const limits: LimitsService =
    opts.limits ??
    new LimitsService({
      log: ctx.log,
      readLogin: () => {
        const activeId = accounts.store.activeId('claude');
        const acc = activeId ? accounts.store.get('claude', activeId) : null;
        if (acc && acc.auth_kind !== 'subscription') return null;
        return readClaudeLogin({ ...process.env, ...accounts.envForSync('claude') });
      },
    });
  limits.onRead((r) => accounts.noteClaudeLimits(null, r));

  const chatNotes = new ChatNotesQueue({
    runner: ctx.runner,
    roots: () => [...(ctx.root ? [ctx.root] : []), ...usableRecent(ctx.recentFile)],
    live: (id) => {
      const info = ctx.sessions.get(id);
      return ctx.pty.isLive(id) || (!!info && isLiveState(info.state));
    },
    log: ctx.log,
    told: (r) => getDomain().chatInteractions.onChatNotes(r),
    paused: () => limitSleep.backgroundAsleep(),
    runEnv: backgroundEnv,
    title: async ({ root, session, journal }) => {
      const file = readSession(root, session);
      if (file?.agent === 'codex' && file.codex_thread) return shownCodexTitle(codexThreadName(file.codex_thread), ctx.chatTitles.saved(file.codex_thread));
      // a chat on Antigravity (T-253): no name of QED's nor of agy's — the command takes the person's first words of its transcript
      if (file?.agent === 'antigravity' && file.agy_session) return shownAgyTitle(file.agy_session, ctx.chatTitles, agentDrivers.agyTitleOf(file.agy_session));
      const meta = (await ctx.chatTitles.read(journal))?.meta;
      return meta?.manual ? meta.title : ctx.chatTitles.saved(session);
    },
  });

  const limitSleep: LimitSleepCoordinator = new LimitSleepCoordinator({
    settingsFile: ctx.settingsFile,
    limits,
    accounts,
    sessions: ctx.sessions,
    pty: ctx.pty,
    log: ctx.log,
    broadcast: (m) => ctx.broadcast(m),
    emitNotice: (n) => ctx.emitNotice(n),
    toast: (level, message) => ctx.toast(level, message),
    publish: (info) => app.publish(info),
    providers: () => providers,
    agents: () => agentDrivers.agents,
    subagents: () => app.subagents,
    peerChat: () => getDomain().peerChat,
    presence: () => getDomain().presence,
    codexLimitsRequest: (accountId) => agentDrivers?.codex.limitsRequest(accountId) ?? null,
    claudeRunningAgents: (id) => getDomain().sessionLifecycle.claudeRunningAgents(id),
    codexRunningAgents: (id) => agentDrivers.codex.runningAgentCount(id),
    effectiveBackgroundKinds: (info) => subagentBridge.effectiveBackgroundKinds(info),
    isStopping: () => ctx.stopping,
  });
  const sleep = limitSleep.sleep;
  const codexLimits = limitSleep.codexLimits;

  // in the open project: its own .claude/settings.json may narrow the list, and linking runs there too
  const models = opts.models ?? new ModelsService({ cwd: () => ctx.root ?? os.homedir(), env: () => accounts.envForSync('claude'), log: ctx.log });
  const commands = opts.commands ?? new CommandsService({ log: ctx.log });
  const helpers: HelperRegistry =
    opts.helpers ??
    new HelperRegistry({
      log: ctx.log,
      broadcast: (m) => ctx.broadcast(m),
      settingsFile: ctx.settingsFile,
      // T-241, T-261: active non-Claude agents' limits are read beside the second opinion, with Claude alongside them
      mainAgent: () => readSettings(ctx.settingsFile).chat_agent,
      wantedAgents: () => limitSleep.limitAgents(),
      claudeLimits: limits,
      readClaudeLogin: () => {
        const activeId = accounts.store.activeId('claude');
        const acc = activeId ? accounts.store.get('claude', activeId) : null;
        if (acc && acc.auth_kind !== 'subscription') return null;
        return readClaudeLogin({ ...process.env, ...accounts.envForSync('claude') });
      },
      codexAccountEnv: () => {
        const ov = accounts.envForSync('codex');
        return ov.CODEX_HOME ? { env: { ...process.env, ...ov }, extraArgs: ['-c', 'cli_auth_credentials_store="file"'] } : {};
      },
      sleepThreshold: (id) => limitSleep.sleepOf(id)?.thresholdInfo() ?? null,
      // T-251: its `agy models` is the board's list of Antigravity's models too — one run serves both
      onAgyModels: (out) => agentDrivers?.agyModels.offer(out),
      // T-363: plan changed in limits and automatic refresh failed — invalidate 30-min cache so next read retries sooner
      onAgyPlanModelsFailed: () => agentDrivers?.agyModels.invalidate(),
    });
  const agyLimits = limitSleep.attachAgyLimits(helpers);

  const voice =
    opts.voice ??
    new VoiceService({
      settingsFile: ctx.settingsFile,
      log: ctx.log,
      codexFile: () => codexAuthFile({ ...process.env, ...accounts.envForSync('codex') }),
      // T-169, T-418: a lapsed or refused token of the `codex` engine — active Codex account renews its own login
      codexRenew: async () => {
        const activeCodex = accounts.store.activeId('codex');
        const srv = activeCodex && accounts.envForSync('codex', activeCodex).CODEX_HOME
          ? accounts.codexServerFor(activeCodex)
          : helpers.codex;
        const r = await srv.request<{ authToken?: unknown }>('getAuthStatus', { includeToken: true, refreshToken: true }, CODEX_RENEW_TIMEOUT_MS);
        return typeof r?.authToken === 'string' && r.authToken ? r.authToken : null;
      },
    });

  loadOrCreateBridgeSecret(ctx.settingsFile);
  const providers =
    opts.providers ??
    new ProvidersService({
      settingsFile: ctx.settingsFile,
      log: ctx.log,
      // «Пояснить нейронке» ended (T-143) / key pool alerts (T-417): toast on every board + phone notice
      notify: (level, text, tag) => {
        ctx.toast(level, text);
        ctx.emitNotice({ tag, body: text, url: '/' });
      },
      onKeyChange: (id) => bridge?.agy.invalidateKey(id),
    });
  const bridge = new Bridge({ settingsFile: ctx.settingsFile, log: ctx.log, pool: providers.pool });
  // sessions on the OpenAI formats go through this server's translator: its port is known once it listens
  providers.useBridge(() => (ctx.port > 0 ? bridgeBase(ctx.port) : null));

  const update =
    opts.update ??
    new UpdateService({
      settingsFile: ctx.settingsFile,
      log: ctx.log,
      changed: (u) => ctx.broadcast({ type: 'update', update: u }),
      version: () => packageVersion(),
      live: () => ctx.pty.liveIds().length,
      keeps: () => ctx.pty.keepsSessions === true,
      running: () => ({ port: ctx.port, pid: process.pid, launcherPid: launcherPid(), protocol: PTY_HOST_PROTOCOL, project: ctx.root ?? '' }),
    });

  const originals = new MessageOriginals(path.dirname(ctx.settingsFile), ctx.log);
  const messageFiles = new ChatMessageFiles(undefined, ctx.log);
  const pasteFiles = new ChatPasteFiles(undefined, ctx.log);
  const attachments = new AttachmentStore(ctx.settingsFile, ctx.log);
  const input = new ChatInput((id, data) => ctx.pty.write(id, data), undefined, ctx.log);
  const images = new ChatImages(opts.imageDir, undefined, ctx.log);
  const uploads = new ChatUploads(undefined, ctx.log);

  const subagentBridge = new SubagentBridge({
    settingsFile: ctx.settingsFile,
    recentFile: ctx.recentFile,
    projects: ctx.projects,
    sessions: ctx.sessions,
    pty: ctx.pty,
    providers,
    originals,
    messageFiles,
    log: ctx.log,
    isStopping: () => ctx.stopping,
    subagents: () => app.subagents,
    peerChat: () => getDomain().peerChat,
    hasOpenInteractiveAsk: (info) => getDomain().sessionHooks.hasOpenInteractiveAsk(info),
    activeProfileOf: (info) => getDomain().chatMessaging.activeProfileOf(info),
    persistSession: (info) => app.persistSession(info),
    publish: (info) => app.publish(info),
    broadcast: (m) => ctx.broadcast(m),
  });

  const agentDrivers: AgentDriverCoordinator = new AgentDriverCoordinator({
    settingsFile: ctx.settingsFile,
    version: packageVersion(),
    port: () => ctx.port,
    sessions: ctx.sessions,
    pty: ctx.pty,
    accounts,
    helpers,
    bridge,
    chatTitles: ctx.chatTitles,
    limitSleep,
    subagentBridge,
    log: ctx.log,
    broadcast: (m) => ctx.broadcast(m),
    persistSession: (info) => app.persistSession(info),
    publish: (info) => app.publish(info),
    markIdleChat: (id) => app.markIdleChat(id),
    isStarting: (id) => app.isStarting(id),
    ptyMeta: (id) => app.ptyMeta(id),
    chat: () => chat,
    originals: () => originals,
    subagents: () => app.subagents,
    peerChat: () => getDomain().peerChat,
    mcp: () => app.mcp,
    cancelChatClose: (id) => getDomain().chatInteractions.cancelChatClose(id),
    maybeFireQueuedReview: (id, completed) => getDomain().sessionHooks.maybeFireQueuedReview(id, completed),
    onSystemWakeStarted: (id) => getDomain().chatMessaging.onSystemWakeStarted(id),
    profilePromptOf: (info) => getDomain().chatMessaging.profilePromptOf(info),
    profileUsesCustomDelivery: (info) => getDomain().chatMessaging.profileUsesCustomDelivery(info),
    resolveOriginalText: (id, raw, atIso) => app.resolveOriginalText(id, raw, atIso),
    refreshChatTitle: (info) => app.refreshChatTitle(info),
    storageDirs: (settings) => app.storageDirs(settings),
    homeGuardContext: (cwd) => app.homeGuardContext(cwd),
    withChat: (what, fn) => ctx.withChat(what, fn),
    codexModels: opts.codexModels,
    agyModels: opts.agyModels,
  });

  const journal = opts.createJournal ?? createJournalChat;
  // a session of a driven agent (T-229, T-249): its chat is told by its driver, not by a journal of Claude Code
  const chat = new ChatHub({
    createJournal: (o) => agentDrivers.agents.chatFor(o, (id) => getDomain().chatMessaging.sessionInfoForChat(id)) ?? journal(o),
    log: ctx.log,
    onLiveAgentBind: (parent, childId, toolUse) => app.subagents.onAgentBound(parent, childId, toolUse),
    resolveUserDisplay: (session, items) => originals.resolveUserDisplay(session, items),
    resolvePeerUserItem: (session, item) => getDomain().peerChat.projectUserItem(session, item),
    resolveOriginalText: (session, raw, atIso) => app.resolveOriginalText(session, raw, atIso),
    resolveToolFiles: (session, item) => attachments.resolveForToolItem(session, item),
  });

  return {
    accounts,
    limits,
    chatNotes,
    limitSleep,
    sleep,
    codexLimits,
    agyLimits,
    models,
    commands,
    helpers,
    voice,
    providers,
    bridge,
    update,
    originals,
    messageFiles,
    pasteFiles,
    attachments,
    input,
    images,
    uploads,
    subagentBridge,
    agentDrivers,
    codex: agentDrivers.codex,
    agents: agentDrivers.agents,
    codexModels: agentDrivers.codexModels,
    agyModels: agentDrivers.agyModels,
    chat,
    backgroundEnv,
  };
}

/**
 * Phase 2 of `App` construction: wires all domain services (peer chat, reviews, merge queue,
 * deferred starts, presence, idle wake, chat services, tasks, repo/state/watcher, session hooks,
 * and PTY/session lifecycle) once `app.subagents` and `app.mcp` are bound.
 */
export function wireDomainServices(
  app: App,
  ctx: AppContext,
  opts: AppOptions,
  core: CoreServices,
  picker: FolderPicker,
): DomainServices {
  const claudeWakeReadyMs = opts.claudeWakeReadyMs ?? 15_000;

  const peerChat: PeerChatManager = new PeerChatManager({
    settingsFile: ctx.settingsFile,
    log: ctx.log,
    toast: (level, message) => ctx.toast(level, message),
    root: () => ctx.root,
    projectName: (root) => ctx.projects.name(root),
    resolveSession: (id) => ctx.sessions.resolve(id),
    getSession: (id) => ctx.sessions.get(id),
    sessionRoot: (id) => ctx.sessions.rootOf(id),
    listSessionsEverywhere: () => {
      const out: Array<{ info: SessionInfo; root: string | null }> = [];
      const seen = new Set<string>();
      for (const info of ctx.sessions.list()) {
        seen.add(info.session_id);
        out.push({ info, root: ctx.sessions.rootOf(info.session_id) ?? ctx.root });
      }
      for (const { info, root } of ctx.sessions.away()) {
        if (seen.has(info.session_id)) continue;
        seen.add(info.session_id);
        out.push({ info, root });
      }
      return out;
    },
    findTaskSession: (root, taskId, includeEnded = false) => {
      const live = sessionHooks.taskReviewSession(root, taskId);
      if (live) return live;
      if (!includeEnded) return null;
      const all = ctx.sessions.listAllIn(root).filter((s) => s.task === taskId && !s.parent_session);
      all.sort((a, b) => b.updated.localeCompare(a.updated));
      return all[0] ?? null;
    },
    effectiveTask: (root, taskId) => (TASK_ID_RE.test(taskId) ? loadTask(root, taskId, worktreeRoots(root)) : null),
    taskCwd: (root, taskId) => taskCwdIn(root, taskId),
    isLive: (id) => ctx.pty.isLive(id),
    isSessionBusy: (info) =>
      info.state === 'starting' ||
      info.state === 'running' ||
      info.state === 'background' ||
      info.state === 'limit' ||
      info.state === 'needs_input' ||
      core.agents.of(info)?.busy(info.session_id) === true ||
      core.input.busy(info.session_id),
    // Exclude `background` so the peer-watch overlay itself never deadlocks silent wake delivery (T-429).
    isWatcherBusyForWake: (info) =>
      info.state === 'starting' ||
      info.state === 'running' ||
      info.state === 'limit' ||
      info.state === 'needs_input' ||
      core.agents.of(info)?.busy(info.session_id) === true ||
      core.input.busy(info.session_id),
    hasOpenAsk: (info) =>
      sessionHooks.hasOpenInteractiveAsk(info) ||
      chatInteractions.hasChatWait(info.session_id) ||
      chatInteractions.hasPermWait(info.session_id),
    isReadOnly: (id) => app.subagents.isReadOnly(id),
    hasActiveReview: (root, taskId) => reviews.hasActiveOrQueued(root, taskId),
    hasWatchedReview: (watcherId) => reviews.hasWatchedReview(watcherId),
    wakeIdleSession: (id) => app.wakeIdleSession(id, { waitReady: true }),
    openChatHistory: (id) => {
      app.openChat(id);
    },
    chatItems: (id) => core.chat.composedItems(id),
    deliverPeerMessage: (targetId, envelope) => app.deliverPeerMessage(targetId, envelope),
    requestTaskClose: (root, taskId, flags, prompt) => merges.requestClose(root, taskId, flags, prompt),
    deliverSystemWake: (watcherId, envelope) => app.deliverSystemWake(watcherId, envelope),
    deliverClaudePeerWake: (watcherId, envelope) => app.deliverClaudePeerWake(watcherId, envelope),
    syncSessionOverlay: (sessionId) => app.syncParentSubagentState(sessionId),
    noteActivity: (sessionId) => app.noteActivity(sessionId),
    isClosing: () => ctx.stopping,
  });

  const reviews: ReviewService = new ReviewService({
    log: ctx.log,
    root: () => ctx.root,
    effectiveTask: (id) => app.effectiveTask(id),
    taskIn: (root, id) => (TASK_ID_RE.test(id) ? loadTask(root, id, worktreeRoots(root)) : null),
    taskCwd: (root, id) => taskCwdIn(root, id),
    defaultAgents: () => core.helpers.defaultReviewAgents(),
    checkAgent: (id) => core.helpers.reviewCheck(id),
    sessionForTask: (root, task) => sessionHooks.taskReviewSession(root, task),
    isSessionBusy: (info) =>
      info.state === 'starting' ||
      info.state === 'running' ||
      info.state === 'background' ||
      info.state === 'limit' ||
      info.state === 'needs_input' ||
      core.agents.of(info)?.busy(info.session_id) === true ||
      core.input.busy(info.session_id),
    wakeOrResumeSession: async (root, task) => {
      const asleep = ctx.sessions.listAllIn(root).find((s) => s.task === task && isIdleAsleep(s));
      if (asleep) return app.wakeIdleSession(asleep.session_id, { waitReady: true });
      if (!app.existingTaskSession(root, task)) return null;
      const opened = await app.openSession({ task, repo: root } as CreateSessionRequest);
      return opened.session;
    },
    startSubagent: (raw) => app.subagents.start(raw),
    waitSubagent: (childId, timeoutMs, parentId) => app.subagents.wait(childId, timeoutMs, undefined, parentId),
    cancelSubagent: (childId, reason) => {
      app.subagents.cancel(childId, reason);
    },
    typeInto: (session, text) => app.typeInto(session, text, { system: true }),
    publishTaskSession: (root, task) => {
      const s = sessionHooks.taskReviewSession(root, task);
      if (s) app.publish(s);
    },
    resolveAutoWatcher: (root, task, callerSession) =>
      peerChat.isWatchingTask(callerSession, root, task)
        ? { watcherSession: ctx.sessions.resolve(callerSession), deliverToTask: false }
        : null,
    onCompleted: (root, task, outcome, meta) => peerChat.onReviewCompleted(root, task, outcome, meta),
    onWatcherStateChanged: (watcherSession) => app.syncParentSubagentState(watcherSession),
    toast: (level, message) => ctx.toast(level, message),
    notice: (n) => ctx.emitNotice(n),
  });

  const merges: MergeQueue = new MergeQueue(
    {
      runner: ctx.runner,
      log: ctx.log,
      projects: () => app.knownProjects(),
      tasks: (root) => loadTasks(root).tasks,
      task: (root, id) => (TASK_ID_RE.test(id) ? loadTask(root, id) : null),
      taskCwd: (root, id) => taskCwdIn(root, id),
      merging: (root, ids, fn) => ctx.runMerge(root, ids, fn),
      liveSession: (root, task) => {
        const s = ctx.sessions.liveForIn(root, task);
        if (!s || s.state === 'starting' || s.state === 'running' || s.state === 'needs_input' || s.state === 'limit') return null;
        return !chatMessaging.chatInputBlock(s.session_id) && !core.agents.of(s)?.busy(s.session_id) && !core.input.busy(s.session_id) ? s.session_id : null;
      },
      liveSessions: (root, task) => ctx.sessions.listAllIn(root).filter((s) => s.task === task && isLiveState(s.state)).map((s) => s.session_id),
      hasSession: (root, task) => !!app.existingTaskSession(root, task) || !!ctx.sessions.liveForIn(root, task),
      type: (session, text) => app.typeInto(session, text, { system: true }),
      openSession: (root, task, prompt) =>
        app.openSession({ task, prompt, repo: root } as CreateSessionRequest).then((r) => {
          presence.markSystemInput(r.session.session_id);
          return r;
        }),
      toast: (level, message) => ctx.toast(level, message),
      projectRef: (root, ref) => ctx.projectRef(root, ref),
      release: (root, id, from, also) => tasksService.releaseInBackground(root, id, from, also),
      broadcastTask: (root, t) => {
        if (sameRoot(root, ctx.root)) app.broadcastTask(t);
        else repoState.awayTaskChanged(root, t.id);
      },
      trustChanged: (root) => {
        if (sameRoot(root, ctx.root)) app.scheduleState();
        else repoState.awayProjectChanged(root);
      },
      waitsChanged: (root) => {
        if (sameRoot(root, ctx.root)) app.scheduleState();
        else repoState.awayProjectChanged(root);
      },
      settleTask: (root, id) => settleTaskLanded(root, id),
      mergingChanged: (root) => repoState.broadcastMerging(root),
      notice: (n) => ctx.emitNotice(n),
      callsFile: path.join(path.dirname(ctx.settingsFile), MERGE_CALLS_FILE),
      editorOf: (root, edited) =>
        editorAt(listSessions(root), edited, (s) =>
          s.task ? `сессия ${taskRef(s.task, (TASK_ID_RE.test(s.task) ? loadTask(root, s.task) : null)?.title)}` : `чат «${ctx.sessions.get(s.session_id)?.chat_title || ctx.chatTitles.cached(journalFile(root, s.session_id)) || CHAT_UNTITLED}»`,
        ),
      resolveClosePrompt: (root, id, sessionId) => peerChat.prepareClosePrompt(root, id, sessionId),
      onCloseDelivered: (root, id) => peerChat.clearPendingClose(root, id),
    },
    opts.mergeRetryMs || MERGE_RETRY_MS,
  );

  const deferred = new DeferredStarts({
    log: ctx.log,
    projects: () => app.knownProjects(),
    tasks: (root) => loadTasks(root).tasks,
    hasSession: (root, task) => !!ctx.sessions.liveForIn(root, task),
    trusted: (root, task, at) => isDeferredTrusted(root, task, at),
    openSession: (root, task) =>
      app.openSession({ task, repo: root, timer: true }).then((r) => {
        presence.markSystemInput(r.session.session_id);
        return r.status === 201;
      }),
    toast: (level, message) => ctx.toast(level, message),
    projectRef: (root, ref) => ctx.projectRef(root, ref),
    notice: (n) => ctx.emitNotice(n),
  });

  const presence: PresenceService = new PresenceService({
    settings: () => readSettings(ctx.settingsFile),
    settingsFile: ctx.settingsFile,
    projectName: (root) => ctx.projects.name(root),
    deviceMeta: (id) => {
      const d = app.remote?.devices.get(id);
      return d ? { name: d.name, os: d.agent?.os } : null;
    },
    counts: (anchoredIds) => {
      let chats = 0;
      let agentsCount = 0;
      for (const id of anchoredIds) {
        const s = ctx.sessions.get(id);
        if (!s || s.parent_session || !isLiveState(s.state)) continue;
        chats++;
        if (s.state === 'running') agentsCount++;
        agentsCount += ctx.sessions.childrenOf(id).filter((c) => ctx.pty.isLive(c.session_id) && isLiveState(c.state)).length;
        const kind = agentOf(s);
        if (kind === 'claude') agentsCount += sessionLifecycle.claudeRunningAgents(id);
        else if (kind === 'codex') agentsCount += core.codex.runningAgentCount(id);
      }
      return { chats, agents: agentsCount };
    },
    log: ctx.log,
    now: opts.presenceNow,
    tickMs: opts.presenceTickMs,
    osMonitor: opts.presenceOsMonitor,
    ipc: opts.presenceIpc,
    detectable: opts.presenceDetectable,
    appIcon: opts.presenceAppIcon,
  });

  const idleWake: IdleWakeCoordinator = new IdleWakeCoordinator({
    settingsFile: ctx.settingsFile,
    sessions: ctx.sessions,
    pty: ctx.pty,
    log: ctx.log,
    idleSweepMs: opts.idleSweepMs,
    idleSubagentMs: opts.idleSubagentMs,
    idleExitGraceMs: opts.idleExitGraceMs,
    idleNow: opts.idleNow,
    claudeWakeReadyMs,
    isStopping: () => ctx.stopping,
    agents: () => core.agents,
    chat: () => core.chat,
    input: () => core.input,
    subagents: () => app.subagents,
    peerChat: () => peerChat,
    reviews: () => reviews,
    claudeRunningAgents: (id) => sessionLifecycle.claudeRunningAgents(id),
    codexRunningAgents: (id) => core.codex.runningAgentCount(id),
    hasChatWait: (id) => chatInteractions.hasChatWait(id),
    hasPermWait: (id) => chatInteractions.hasPermWait(id),
    isInTransition: (id) =>
      app.restarting(id) ||
      app.isStarting(id) ||
      sessionHooks.isInClosingTransition(id) ||
      chatInteractions.hasPendingChatClose(id),
    isTaskClosingOrReleasing: (root, task) => tasksService.closeRequested(root, task) || tasksService.releaseHolds(root, task),
    sessionWho: (info, root) => sessionLifecycle.sessionWho(info, root),
    killSession: (id) => app.killSession(id),
    persistSession: (info) => app.persistSession(info),
    publish: (info) => app.publish(info),
    doWake: (owner, wakeOpts) => wakeIdleSession(app, owner, wakeOpts),
  });
  const idleSleep: IdleSleepService = idleWake.idleSleep;

  const chatInteractions: ChatInteractionService = new ChatInteractionService({
    looseRoot: ctx.looseRoot,
    sessions: ctx.sessions,
    pty: ctx.pty,
    runner: ctx.runner,
    projects: ctx.projects,
    chat: core.chat,
    input: core.input,
    originals: core.originals,
    chatTitles: ctx.chatTitles,
    agents: core.agents,
    subagents: app.subagents,
    presence,
    log: ctx.log,
    root: () => ctx.root,
    requireRoot: () => ctx.requireRoot(),
    isStopping: () => ctx.stopping,
    restarting: (id) => app.restarting(id),
    hasRunningSubagents: (id) => idleWake.hasRunningSubagents(id),
    backgroundAsleep: () => core.limitSleep.backgroundAsleep(),
    backgroundEnv: core.backgroundEnv,
    conversationOf: (id) => app.conversationOf(id),
    agyChatTitle: (sessionId, conv) => core.agentDrivers.agyChatTitle(sessionId, conv),
    sessionTask: (info) => app.sessionTask(info),
    sessionWho: (info, root) => sessionLifecycle.sessionWho(info, root),
    noteActivity: (id, aOpts) => app.noteActivity(id, aOpts),
    clearOwnBackground: (id) => core.subagentBridge.clearOwnBackground(id),
    persistSession: (info) => app.persistSession(info),
    publish: (info) => app.publish(info),
    toast: (level, message) => ctx.toast(level, message),
    withChat: (what, fn) => ctx.withChat(what, fn),
    exitDelayMs: () => closedSessionExitDelayMs(),
  });

  const chatMessaging: ChatMessagingService = new ChatMessagingService({
    settingsFile: ctx.settingsFile,
    sessions: ctx.sessions,
    pty: ctx.pty,
    accounts: core.accounts,
    commands: core.commands,
    chat: core.chat,
    input: core.input,
    images: core.images,
    uploads: core.uploads,
    originals: core.originals,
    messageFiles: core.messageFiles,
    pasteFiles: core.pasteFiles,
    agents: core.agents,
    subagents: app.subagents,
    peerChat,
    mcp: app.mcp,
    merges,
    presence,
    idleSleep,
    root: () => ctx.root,
    serverRestart: () => app.serverRestart,
    isStopping: () => ctx.stopping,
    isStarting: (id) => app.isStarting(id),
    isWaking: (id) => idleWake.isWaking(id),
    restarting: (id) => app.restarting(id),
    restartWaitOf: (id) => sessionLifecycle.restartWaitOf(id),
    isChatCloseExiting: (id) => chatInteractions.isChatCloseExiting(id),
    hasChatWait: (id) => chatInteractions.hasChatWait(id),
    hasPermWait: (id) => chatInteractions.hasPermWait(id),
    turnAtOf: (id) => chatInteractions.turnAtOf(id),
    sessionTask: (info) => app.sessionTask(info),
    noteActivity: (id, aOpts) => app.noteActivity(id, aOpts),
    wakeIdleSession: (id, wOpts) => app.wakeIdleSession(id, wOpts),
    cancelChatClose: (id) => chatInteractions.cancelChatClose(id),
    flushTerminalWanted: (info) => core.agentDrivers.flushTerminalWanted(info),
    escStopped: (id, at) => chatInteractions.escStopped(id, at),
    prepareOutgoing: (owner, info, originalText, pastes, pOpts) => app.prepareOutgoing(owner, info, originalText, pastes, pOpts),
    toast: (level, message) => ctx.toast(level, message),
    withChat: (what, fn) => ctx.withChat(what, fn),
  });

  const chatFiles: ChatFilesService = new ChatFilesService({
    settingsFile: ctx.settingsFile,
    looseRoot: ctx.looseRoot,
    sessions: ctx.sessions,
    accounts: core.accounts,
    chat: core.chat,
    images: core.images,
    originals: core.originals,
    attachments: core.attachments,
    subagents: app.subagents,
    log: ctx.log,
    openChat: (id) => app.openChat(id),
  });

  const chatRewind = new ChatRewindService({
    sessions: ctx.sessions,
    pty: ctx.pty,
    chat: core.chat,
    input: core.input,
    agents: core.agents,
    log: ctx.log,
    cancelChatClose: (id) => chatInteractions.cancelChatClose(id),
    chatInputBlock: (id, allow) => chatMessaging.chatInputBlock(id, allow),
    restarting: (id) => app.restarting(id),
    recoverRewindPastes: (owner, items, itemIds) => chatFiles.recoverRewindPastes(owner, items, itemIds),
    relaunch: (owner, prepare, what) => relaunchSession(app, owner, prepare, what),
  });

  const build = new BuildWatch({
    codeRoot: opts.buildCodeRoot,
    packages: opts.buildPackages,
    everyMs: opts.buildEveryMs,
    log: ctx.log,
    changed: () => {
      app.scheduleState();
      app.onBuildChanged();
    },
  });
  const tempClean = new TempCleanService({
    settingsFile: ctx.settingsFile,
    tmpDir: opts.tempCleanDir,
    stateFile: opts.tempCleanStateFile,
    intervalMs: opts.tempCleanIntervalMs,
    maxAgeMs: opts.tempCleanMaxAgeMs,
    startupDelayMs: opts.tempCleanStartupDelayMs,
    pollMs: opts.tempCleanPollMs,
    pauseMs: opts.tempCleanPauseMs,
    now: opts.tempCleanNow,
    log: ctx.log,
  });
  const stats =
    opts.stats ??
    new StatsService({
      paths: opts.statsPaths ?? defaultStatsPaths(path.dirname(ctx.settingsFile)),
      timeZone: () => readSettings(ctx.settingsFile).time_zone ?? undefined,
      log: ctx.log,
    });
  const overlaps = new OverlapWatch({
    runner: ctx.runner,
    log: ctx.log,
    projects: () => app.knownProjects(),
    tasks: (root) => loadTasks(root).tasks,
    toast: (level, message) => ctx.toast(level, message),
    projectRef: (root, ref) => ctx.projectRef(root, ref),
    changed: (root) => {
      if (sameRoot(root, ctx.root)) app.scheduleState();
    },
  });

  const tasksService: TasksService = new TasksService(ctx, {
    merges: () => merges,
    reviews: () => reviews,
    peerChat: () => peerChat,
    build: () => build,
    effectiveTask: (id) => app.effectiveTask(id),
    effectiveRecord: (id) => app.effectiveRecord(id),
    recordSummary: (rec) => app.recordSummary(rec),
    taskRef: (id) => app.taskRef(id),
    broadcastTask: (task, force) => app.broadcastTask(task, force),
    broadcastRecord: (summary, force) => app.broadcastRecord(summary, force),
    broadcastState: () => app.broadcastState(),
    scheduleState: (afterMs) => app.scheduleState(afterMs),
    broadcastMerging: (root) => repoState.broadcastMerging(root),
    clearTaskCache: (id) => repoState.clearTaskCache(id),
    awayTaskChanged: (root, task) => repoState.awayTaskChanged(root, task),
    backgroundEnv: core.backgroundEnv,
    killSession: (id) => app.killSession(id),
    descendantIds: (parentId) => idleWake.descendantIds(parentId),
    dismissIdleSessionsForTask: (root, taskId, exceptId, reason) => app.dismissIdleSessionsForTask(root, taskId, exceptId, reason),
    endClosedSession: (info) => sessionHooks.endClosedSession(info),
  });

  const repoState: RepoStateService = new RepoStateService(ctx, {
    watchEnabled: opts.watch !== false,
    picker,
    helpers: () => core.helpers,
    sleep: () => core.sleep,
    agentSleepState: () => core.limitSleep.agentSleepState(),
    update: () => core.update,
    build: () => build,
    accounts: () => core.accounts,
    merges: () => merges,
    reviews: () => reviews,
    peerChat: () => peerChat,
    subagents: () => app.subagents,
    subagentBridge: () => core.subagentBridge,
    serverRestart: () => app.serverRestart,
    closingOf: (info) => sessionHooks.closingOf(info),
    syncClosing: (info) => sessionHooks.syncClosing(info),
    syncReview: (info) => sessionHooks.syncReview(info),
    publish: (info) => app.publish(info),
    endClosedSession: (info) => sessionHooks.endClosedSession(info),
    activeMergesOf: (root) => tasksService.activeMergesOf(root),
    effectiveRelease: (root, task) => tasksService.effectiveRelease(root, task),
    pendingReleasesIn: (root) => tasksService.pendingReleasesIn(root),
    onReleaseWatched: (root, id, unlinked) => tasksService.onReleaseWatched(root, id, unlinked),
    trustState: (root) => tasksService.trustState(root),
    linkingIds: () => tasksService.linkingIds(),
    readSessionFiles: (root) => sessionLifecycle.readSessionFiles(root),
    applyLoadedSessionFiles: (root, entries, restart) => sessionLifecycle.applyLoadedSessionFiles(root, entries, restart),
    loadSessionFiles: (root, restart) => sessionLifecycle.loadSessionFiles(root, restart),
    loadLooseFiles: () => sessionLifecycle.loadLooseFiles(),
    applySessionFile: (root, checkout, f, restart) => sessionLifecycle.applySessionFile(root, checkout, f, restart),
    clearExternalFiles: () => sessionLifecycle.clearExternalFiles(),
  });

  const sessionHooks: SessionHooksService = new SessionHooksService(ctx, {
    limits: () => core.limits,
    limitSleep: () => core.limitSleep,
    helpers: () => core.helpers,
    chat: () => core.chat,
    input: () => core.input,
    originals: () => core.originals,
    agents: () => core.agents,
    subagents: () => app.subagents,
    subagentBridge: () => core.subagentBridge,
    peerChat: () => peerChat,
    mcp: () => app.mcp,
    reviews: () => reviews,
    presence: () => presence,
    idleWake: () => idleWake,
    chatInteractions: () => chatInteractions,
    serverRestart: () => app.serverRestart,
    sessionTask: (info) => app.sessionTask(info),
    awayOf: (info, root) => repoState.awayOf(info, root),
    ensureAwayClosePoll: () => repoState.ensureAwayClosePoll(),
    releaseHolds: (root, id) => tasksService.releaseHolds(root, id),
    closeRequested: (root, task) => tasksService.closeRequested(root, task),
    hasRunningSubagents: (sid) => idleWake.hasRunningSubagents(sid),
    hasMoveTimer: (id) => sessionLifecycle.hasMoveTimer(id),
    pokeMove: (id) => app.pokeMove(id),
    persistSession: (info) => app.persistSession(info),
    ptyMeta: (id) => app.ptyMeta(id),
    deleteResuming: (id) => sessionLifecycle.deleteResuming(id),
    consumeIdleChatOnHook: (info, event) => sessionLifecycle.consumeIdleChatOnHook(info, event),
    refreshChatTitle: (info, delayMs) => app.refreshChatTitle(info, delayMs),
  });

  const sessionLifecycle: SessionLifecycleService = new SessionLifecycleService(ctx, {
    moveSettleMs: opts.moveSettleMs ?? MOVE_SETTLE_MS,
    endedPtyReleaseMs: opts.endedPtyReleaseMs ?? ENDED_PTY_RELEASE_MS,
    chat: () => core.chat,
    chatNotes: () => core.chatNotes,
    agents: () => core.agents,
    agentDrivers: () => core.agentDrivers,
    subagents: () => app.subagents,
    subagentBridge: () => core.subagentBridge,
    peerChat: () => peerChat,
    mcp: () => app.mcp,
    reviews: () => reviews,
    presence: () => presence,
    idleSleep: () => idleSleep,
    idleWake: () => idleWake,
    chatInteractions: () => chatInteractions,
    chatMessaging: () => chatMessaging,
    limitSleep: () => core.limitSleep,
    sessionHooks: () => sessionHooks,
    publish: (info) => app.publish(info),
    syncParentSubagentState: (parentId) => app.syncParentSubagentState(parentId),
    effectiveTask: (id) => app.effectiveTask(id),
    sessionTask: (info) => app.sessionTask(info),
    broadcastTask: (task, force) => app.broadcastTask(task, force),
    removeSessionOrder: (id) => repoState.removeSessionOrder(id),
    watcherAddCheckout: (dir) => app.watcherAddCheckout(dir),
    watcherDropCheckout: (dir) => app.watcherDropCheckout(dir),
    refreshChatTitle: (info, delayMs) => app.refreshChatTitle(info, delayMs),
    doOpenSession: (req, root) => openSession(app, req, root),
    doGoMove: (id) => goMove(app, id),
  });

  return {
    peerChat,
    reviews,
    merges,
    deferred,
    presence,
    idleWake,
    idleSleep,
    chatInteractions,
    chatMessaging,
    chatFiles,
    chatRewind,
    build,
    tempClean,
    stats,
    overlaps,
    tasksService,
    repoState,
    sessionHooks,
    sessionLifecycle,
  };
}
