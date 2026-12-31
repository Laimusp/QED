/**
 * Coordinates driven agent drivers (Codex and Antigravity), their host adapters (`AgentHost`, `CodexApp`),
 * model/provider/profile selection (`setSessionCodex`, `setSessionAgy`), terminal attach handoff,
 * live session adoption across restarts, and Antigravity native titles
 * (T-229, T-231, T-249, T-251, T-253, T-283, T-303, T-348, T-363).
 */
import path from 'node:path';
import {
  MODELS_RETRY_MS,
  PROFILE_ID_RE,
  SUBAGENT_DEPTH_MAX,
  isAgyEffort,
  isCodexEffort,
  isModelValue,
  profileAgent,
  profileCodexEffort,
  profileLayoutSwitch,
  profileSendMode,
  profileUsesBackgroundPrompt,
  type AgyEffort,
  type AgyModelsResponse,
  type CodexEffort,
  type CodexModelsResponse,
  type DrivenAgent,
  type ModelProfile,
  type ServerMessage,
  type SessionAgyRequest,
  type SessionInfo,
  type SubagentAccessLevel,
} from '../../shared/api.js';
import { agyTranscript } from '../../shared/agypaths.js';
import { AGENT_LABEL, AGENT_WHO, shorten, unsupportedModelEffortError } from '../../shared/labels.js';
import { readProfiles } from '../../shared/settings.js';
import type { HomeGuardContext, ResolvedStorageDirs } from '../../shared/homeguard.js';
import type { AccountManager } from '../accounts/service.js';
import { agyCommand } from '../agy/bin.js';
import { AgyDriver, agyProfileText } from '../agy/driver.js';
import { cloudCodeUrl, geoProblem } from '../agy/env.js';
import { AgyModelsService, agyChoiceProblem, agyModelOf, agySessionChange, agySplitChoice, applyAgyChange } from '../agy/models.js';
import type { AgyTurnOutcome } from '../agy/session.js';
import { ChatRefusal } from '../chat/asks.js';
import type { ChatHub } from '../chat/hub.js';
import type { MessageOriginals } from '../chat/delivery.js';
import { readAgyTranscriptMeta, shownAgyTitle, type ChatTitles } from '../chats.js';
import { writeProviderCatalog } from '../codex/catalog.js';
import { CodexDriver, codexProfileText } from '../codex/driver.js';
import { hostEnv, threadParams } from '../codex/launch.js';
import { CodexModelsService } from '../codex/models.js';
import { allowedCodexSandbox, reconcileAdoptedSandbox, type CodexSandbox } from '../codex/policy.js';
import { CodexSessions } from '../codex/registry.js';
import { codexSkillRoots, type CodexApp } from '../codex/session.js';
import { isWindowsWithoutWsl } from '../codex/wsl.js';
import type { HelperRegistry } from '../helpers/registry.js';
import { HttpError } from '../http-error.js';
import type { LimitSleepCoordinator } from '../limit-sleep.js';
import type { QedMcpBridge } from '../mcp/server.js';
import type { PeerChatManager } from '../peer-chat.js';
import { agyEffortsOf, agyTarget, providerAgyModels } from '../providers/agy.js';
import type { Bridge } from '../providers/bridge/server.js';
import { codexTarget, providerCodexModels } from '../providers/codex.js';
import { serviceById } from '../providers/services.js';
import { readProviders } from '../providers/store.js';
import type { PtyBackend } from '../pty.js';
import { readSettings } from '../settings.js';
import type { SessionRegistry } from '../state.js';
import type { SubagentBridge } from '../subagent-bridge.js';
import type { SubagentManager } from '../subagent.js';
import { AgentRegistry, type AgentHost } from './driver.js';
import { runQedHook } from './hooks.js';

/** A message to a session on Codex before its app-server is connected (it starts, or the server took it up a moment ago). */
export const CODEX_NOT_READY = 'Codex ещё запускается → подожди пару секунд и отправь снова';

/** The same of any driven agent (T-249): «Antigravity ещё запускается → …»; Codex's is `CODEX_NOT_READY`. */
export function agentNotReady(agent: DrivenAgent): string {
  return `${AGENT_WHO[agent]} ещё запускается → подожди пару секунд и отправь снова`;
}

const AGY_TITLES_MAX = 500;

export interface AdoptedDriverMeta {
  agent_port?: number;
  codex_port?: number;
  agent_sandbox?: CodexSandbox;
  child?: { accessLevel?: SubagentAccessLevel; readOnly?: boolean };
}

export interface AgentDriverCoordinatorHost {
  settingsFile: string;
  version: string;
  port: () => number;
  sessions: SessionRegistry;
  pty: PtyBackend;
  accounts: AccountManager;
  helpers: HelperRegistry;
  bridge: Bridge;
  chatTitles: ChatTitles;
  limitSleep: LimitSleepCoordinator;
  subagentBridge: SubagentBridge;
  log: (line: string) => void;
  broadcast: (msg: ServerMessage) => void;
  persistSession: (info: SessionInfo) => void;
  publish: (info: SessionInfo) => void;
  markIdleChat: (id: string) => void;
  isStarting: (id: string) => boolean;
  ptyMeta: (id: string) => unknown;
  chat: () => ChatHub;
  originals: () => MessageOriginals;
  subagents: () => SubagentManager;
  peerChat: () => PeerChatManager;
  mcp: () => QedMcpBridge;
  cancelChatClose: (id: string) => void;
  maybeFireQueuedReview: (sessionId: string, completed: boolean) => void;
  onSystemWakeStarted: (id: string) => void;
  profilePromptOf: (info: SessionInfo) => string | undefined;
  profileUsesCustomDelivery: (info: SessionInfo | undefined) => boolean;
  resolveOriginalText: (id: string, raw: string, atIso?: string) => string;
  refreshChatTitle: (info: SessionInfo) => void;
  storageDirs: (settings?: ReturnType<typeof readSettings>) => ResolvedStorageDirs;
  homeGuardContext: (cwd?: string) => HomeGuardContext | null;
  withChat: (what: string, fn: () => void) => void;
  codexModels?: CodexModelsService;
  agyModels?: AgyModelsService;
}

export class AgentDriverCoordinator {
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
  /** agy's own titles of the live conversations (T-253, its `session_info_update`): by conversation */
  private readonly agyTitles = new Map<string, string>();
  /** sessions whose «Терминал» tab was opened while still starting (before driver.spawn): forwarded on spawn */
  private readonly terminalWanted = new Set<string>();

  constructor(private readonly host: AgentDriverCoordinatorHost) {
    this.codex = new CodexSessions(this.codexApp());
    this.agents = new AgentRegistry();
    this.agents.register(new CodexDriver(this.codex, this.host.settingsFile));
    // agy names its conversations itself (T-253): its title is only a fallback of the chat's name (`agyChatTitle`); the
    // driver hands its host on to the sessions (`AgyApp.titled`)
    const agyDriver = new AgyDriver(
      Object.assign(this.agentHost('antigravity'), {
        settingsFile: this.host.settingsFile,
        titled: (id: string, title: string) => this.agyTitled(id, title),
        onTurnEnded: (id: string, outcome: AgyTurnOutcome) => {
          if (outcome.status === 'interrupted' || outcome.status === 'failed') this.host.cancelChatClose(id);
          this.host.subagents().onAgyTurnEnded(id, outcome);
          this.host.maybeFireQueuedReview(id, outcome.status === 'completed');
          const info = this.host.sessions.get(id);
          if (info && !info.parent_session) {
            this.host.peerChat().onTargetTurnEnded(id, outcome);
            this.host.peerChat().onWatcherIdleForWake(id);
          }
        },
        profilePrompt: (info: SessionInfo) => this.host.profilePromptOf(info),
        rolesPrompt: (info: SessionInfo) => this.host.subagentBridge.rolesPromptOf(info),
        providerModels: () => providerAgyModels(readProviders(this.host.settingsFile)),
        agyModelName: (id: string) => agyModelOf(id, this.agyModels.known() ?? [], null)?.name,
        onAgySessionModels: (ids: readonly string[]) => this.noteAgySessionModels(ids),
        resolveOriginalText: (id: string, raw: string, atIso?: string) => this.host.resolveOriginalText(id, raw, atIso),
      }),
    );
    this.agents.register(agyDriver);
    // T-303: wire Antigravity's local Gemini bridge (`/llm/agy/<sessionId>`) to the live session's token & chosen provider/model
    this.host.bridge.agy.setResolver((sid) => {
      const s = agyDriver.sessions.get(sid);
      const info = this.host.sessions.get(sid);
      if (!s || !s.bridgeToken || !info || info.agent !== 'antigravity') return null;
      return { token: s.bridgeToken, provider: info.agy_provider ?? null, model: info.agy_model ?? null, effort: info.agy_effort ?? null };
    });
    this.codexModels =
      host.codexModels ??
      new CodexModelsService({
        log: this.host.log,
        version: this.host.version,
        accountEnv: () => {
          const id = this.host.accounts.store.activeId('codex') ?? '';
          const ov = this.host.accounts.envForSync('codex');
          return {
            key: id,
            ...(ov.CODEX_HOME ? { env: { ...process.env, ...ov }, extraArgs: ['-c', 'cli_auth_credentials_store="file"'] } : {}),
          };
        },
      });
    this.agyModels = host.agyModels ?? new AgyModelsService({ log: this.host.log });
    // T-363: push updated Antigravity model lists to every open board and keep HelperRegistry in sync
    this.agyModels.onUpdate((own, list) => {
      if (list.ids.length && list.models.length) this.host.helpers.noteAgyModels(list.ids, list.models);
      this.broadcastAgyModels(own);
    });
  }

  /**
   * What every driven agent's session needs of the App (T-249, agent/driver.ts `AgentHost`): its driver takes it at
   * its construction. The sleep and the limit hit — of the agent's own registered sleep (`registerSleep`).
   */
  agentHost(agent: DrivenAgent): AgentHost {
    return {
      log: (line) => this.host.log(line),
      version: this.host.version,
      info: (id) => this.host.sessions.get(id),
      changed: (info) => {
        if (!info.parent_session) this.host.subagentBridge.onDrivenSessionChanged(info);
        this.host.persistSession(info);
        this.host.publish(info);
      },
      live: (id) => this.host.pty.isLive(id),
      markIdle: (id) => this.host.markIdleChat(id),
      runHook: runQedHook(this.host.log, AGENT_LABEL[agent]),
      port: () => this.host.port(),
      sleepHold: (id, respond) => this.host.limitSleep.agentSleepHold(agent, id, respond),
      limitHit: async () => {
        await this.host.limitSleep.limitHit(agent);
      },
      quotaOf: (model) => this.host.limitSleep.quotaOf(agent, model),
      hasRunningSubagents: (id) => this.host.subagents().activeCount(id) > 0 || this.host.subagents().hasPendingWake(id),
      onTerminalUserInput: (id) => {
        this.host.mcp().confirmUserInput(id);
        this.host.subagents().onParentHumanTurnStarted(id);
      },
      onParentIdleForWake: (id) => {
        this.host.subagents().onParentIdleForWake(id);
        this.host.peerChat().onWatcherIdleForWake(id);
      },
      onSystemWakeStarted: (id) => this.host.onSystemWakeStarted(id),
    };
  }

  /** Per-session `model_catalog_json` for a Codex thread on a QED provider (T-323); undefined for built-in OpenAI models. */
  private codexProviderCatalog(info: SessionInfo): string | undefined {
    if (!info.codex_provider) return undefined;
    const provider = readProviders(this.host.settingsFile).find((p) => p.id === info.codex_provider);
    if (!provider) return undefined;
    try {
      return writeProviderCatalog(info.session_id, provider) ?? undefined;
    } catch (e) {
      this.host.log(`сессия ${info.session_id}: каталог моделей Codex не записан: ${(e as Error).message}`);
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
      hookEnv: (info) => hostEnv(info, this.host.port(), process.env, this.host.settingsFile),
      live: host.live,
      markIdle: host.markIdle,
      runHook: host.runHook,
      port: host.port,
      onTerminalUserInput: host.onTerminalUserInput,
      onParentIdleForWake: host.onParentIdleForWake,
      onSystemWakeStarted: host.onSystemWakeStarted,
      policyCeiling: (info) => {
        const readOnly = !!info.parent_session && this.host.subagents().isReadOnly(info.session_id);
        return allowedCodexSandbox(readSettings(this.host.settingsFile), readOnly);
      },
      accessLevel: (info) => (info.parent_session ? this.host.subagents().accessLevelOf(info.session_id) : 'full'),
      canAutoAllowReadOnly: (info) => (info.parent_session ? this.host.subagents().canAutoAllowReadOnly(info.session_id) : false),
      onPolicyChanged: (id) => {
        if (this.host.pty.isLive(id)) this.host.pty.setMeta?.(id, this.host.ptyMeta(id));
      },
      writableRoots: () => [this.host.storageDirs().artifactsDir],
      homeGuard: (cwd) => this.host.homeGuardContext(cwd),
      threadParams: (info) => {
        const childAccess: SubagentAccessLevel = info.parent_session ? this.host.subagents().accessLevelOf(info.session_id) : 'full';
        const readOnly = childAccess !== 'full';
        const settings = readSettings(this.host.settingsFile);
        const sandbox = allowedCodexSandbox(settings, readOnly);
        return threadParams(
          info,
          undefined,
          sandbox,
          this.host.profilePromptOf(info),
          this.host.subagentBridge.rolesPromptOf(info),
          this.codexProviderCatalog(info),
          settings.disabled_skills,
          this.host.profileUsesCustomDelivery(info),
          settings.board_subagents !== false,
          { dirs: this.host.storageDirs(settings), protectHomeRoot: settings.protect_home_root !== false },
          info.parent_session ? childAccess : undefined,
          settings.subagent_delivery !== 'wait',
          isWindowsWithoutWsl(),
        );
      },
      skillRoots: () => {
        const disabled = readSettings(this.host.settingsFile).disabled_skills ?? [];
        return codexSkillRoots(disabled, { stageDir: path.join(path.dirname(this.host.settingsFile), 'codex-skills') });
      },
      providerCatalog: (info) => this.codexProviderCatalog(info),
      // the sleep at Codex's limit (T-232): a turn a session would start waits at its gate
      sleepHold: host.sleepHold,
      limitHit: () => this.host.limitSleep.codexLimits.hit(),
      limitsUpdated: (params, accountId) => {
        this.host.accounts.ingestCodexLiveLimits(accountId, params);
        const activeId = this.host.accounts.store.activeId('codex');
        if (!accountId || !activeId || accountId === activeId) {
          this.host.limitSleep.codexLimits.update(params);
        }
      },
      accountEnv: (accountId) => {
        const ov = this.host.accounts.envForSync('codex', accountId);
        return ov.CODEX_HOME ? { ...process.env, ...ov } : process.env;
      },
      onTurnEnded: (id, outcome) => {
        if (outcome.status === 'interrupted' || outcome.status === 'failed') this.host.cancelChatClose(id);
        this.host.subagents().onCodexTurnEnded(id, outcome);
        this.host.maybeFireQueuedReview(id, outcome.status === 'completed');
        const info = this.host.sessions.get(id);
        if (info && !info.parent_session) {
          this.host.peerChat().onTargetTurnEnded(id, outcome);
          this.host.peerChat().onWatcherIdleForWake(id);
        }
      },
    };
  }

  /**
   * The models a session on Codex may take (T-231, GET /api/codex/models): Codex's own list as kept, then the models of
   * QED's providers Codex can reach (`providerCodexModels`, read anew each time: the settings change them).
   */
  async codexModelList(): Promise<CodexModelsResponse> {
    const own = await this.codexModels.get();
    return { ...own, models: [...own.models, ...providerCodexModels(readProviders(this.host.settingsFile), (sid) => serviceById(sid))] };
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
    const t = codexTarget(provider, model, readProviders(this.host.settingsFile), (sid) => serviceById(sid));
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
    const owner = this.host.sessions.resolve(id);
    const info = this.host.sessions.get(owner);
    if (!info) throw new HttpError(404, { error: 'сессия не найдена — возможно, уже закрыта' });
    if (info.agent !== 'codex') throw new HttpError(409, { error: 'это сессия не на Codex → модель меняется в её меню моделей' });
    this.host.cancelChatClose(owner);
    const model = body.model;
    const effort = body.effort;
    const provider = body.provider;
    const profile = body.profile;
    if (model !== undefined && model !== null && !isModelValue(model)) throw new HttpError(400, { error: 'модель: нужно имя модели Codex одним словом (null — как решит Codex)' });
    if (effort !== undefined && effort !== null && !isCodexEffort(effort)) throw new HttpError(400, { error: 'глубина: нужен уровень Codex (null — как у модели)' });
    if (provider !== undefined && provider !== null && (typeof provider !== 'string' || !PROFILE_ID_RE.test(provider))) throw new HttpError(400, { error: 'провайдер: нужен номер провайдера QED (null — модель Codex)' });
    if (profile !== undefined && profile !== null && (typeof profile !== 'string' || !PROFILE_ID_RE.test(profile))) throw new HttpError(400, { error: 'профиль: нужен номер профиля строкой или null' });
    if (typeof provider === 'string' && typeof model !== 'string') throw new HttpError(400, { error: 'провайдер — только вместе с его моделью' });
    const profiles = readProfiles(this.host.settingsFile);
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
      if (e === undefined) e = found.level ? profileCodexEffort(found.level) : (readSettings(this.host.settingsFile).codex_effort ?? null);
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
      const nameOf = (x: string | null) => (x ? (readProviders(this.host.settingsFile).find((v) => v.id === x)?.name ?? x) : 'моделях Codex');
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
        this.host.log(`сессия ${owner}: новый разговор Codex на ${nextProf ? `профиле «${nextProf.name}»` : p ? `модели провайдера ${nameOf(p)}` : 'модели Codex'}${m ? ` (${m})` : ''}`);
        return this.host.sessions.get(owner) ?? next ?? info;
      }
      // not connected (ended): a conversation of it is on Codex's disk — on its provider for good
      if (info.codex_thread) throw new HttpError(409, { error: later });
    }
    setProfileField(nextProfileId);
    const next = s ? s.setModel(m, e, p) : undefined;
    if (s && nextProfileId !== prevProfileId) {
      const allowSubagents = !this.host.subagents().isReadOnly(owner) && (info.subagent_depth ?? 0) < SUBAGENT_DEPTH_MAX;
      const hadCustomDelivery = !!prevProf && (profileLayoutSwitch(prevProf) || profileSendMode(prevProf) === 'file');
      const boardSubagents = readSettings(this.host.settingsFile).board_subagents !== false;
      const note = codexProfileText(nextProf, profileUsesBackgroundPrompt(prevProf), { hadCustomDelivery, allowSubagents, boardSubagents });
      if (note) await s.restyle(note).catch((err: unknown) => this.host.log(`сессия ${owner}: инструкции профиля Codex не переданы: ${(err as Error).message}`));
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
    this.host.persistSession(info);
    this.host.publish(info);
    return info;
  }

  /**
   * The models a session on Antigravity may take (T-251, T-303, GET /api/agy/models): Antigravity's own families as
   * kept, then the models of every QED provider Antigravity can reach (`providerAgyModels`, read anew each time).
   */
  async agyModelList(): Promise<AgyModelsResponse> {
    const own = await this.agyModels.get();
    return { ...own, models: [...own.models, ...providerAgyModels(readProviders(this.host.settingsFile))] };
  }

  private broadcastAgyModels(own: AgyModelsResponse = this.agyModels.snapshot()): void {
    const agy_models: AgyModelsResponse = { ...own, models: [...own.models, ...providerAgyModels(readProviders(this.host.settingsFile))] };
    this.host.broadcast({ type: 'agy-models', agy_models });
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
    const t = agyTarget(provider, model, readProviders(this.host.settingsFile));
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
    const owner = this.host.sessions.resolve(id);
    const info = this.host.sessions.get(owner);
    if (!info) throw new HttpError(404, { error: 'сессия не найдена — возможно, уже закрыта' });
    if (info.agent !== 'antigravity') throw new HttpError(409, { error: 'это сессия не на Antigravity → модель меняется в её меню моделей' });
    this.host.cancelChatClose(owner);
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
    const profiles = readProfiles(this.host.settingsFile);
    const prevProfileId = info.profile;
    const prevProvider = info.agy_provider ?? null;
    const prevProf = prevProfileId ? (profiles.find((x) => x.id === prevProfileId && profileAgent(x) === 'antigravity') ?? null) : null;
    let nextProf: ModelProfile | null = null;
    let nextProfileId: string | undefined = prevProfileId;
    if (typeof change.profile === 'string') {
      const found = profiles.find((x) => x.id === change.profile);
      if (!found) throw new HttpError(404, { error: 'профиль не найден — возможно, уже удалён' });
      if (profileAgent(found) !== 'antigravity') throw new HttpError(400, { error: `профиль «${found.name}» создан для ${AGENT_LABEL[profileAgent(found)]}, а не для Antigravity` });
      const boardEffort = readSettings(this.host.settingsFile).agy_effort ?? null;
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
    this.host.persistSession(info);
    this.host.publish(info);
    const provName = info.agy_provider ? (readProviders(this.host.settingsFile).find((x) => x.id === info.agy_provider)?.name ?? info.agy_provider) : '';
    this.host.log(
      `сессия ${owner}: Antigravity дальше на ${nextProf ? `профиле «${nextProf.name}» (${info.agy_model ?? 'своей модели'})` : (info.agy_model ?? 'своей модели')}${provName ? ` (${provName})` : ''}${info.agy_effort ? `, глубина ${info.agy_effort}` : ''}`,
    );
    return info;
  }

  /** A board opened the «Терминал» tab for `id`: tell its driven agent (or remember while still starting). */
  terminalAttached(id: string): void {
    const owner = this.host.sessions.resolve(id);
    const info = this.host.sessions.get(owner);
    if (!info) return;
    const d = this.agents.of(info);
    if (!d?.terminalAttached) return;
    if (d.has(owner)) d.terminalAttached(owner);
    else if (this.host.isStarting(owner)) this.terminalWanted.add(owner);
  }

  /** No board shows the «Терминал» tab for `id` any more: tell its driven agent to return to chat cleanly. */
  terminalDetached(id: string): void {
    const owner = this.host.sessions.resolve(id);
    this.terminalWanted.delete(owner);
    const info = this.host.sessions.get(owner);
    if (!info) return;
    const d = this.agents.of(info);
    if (d?.has(owner)) d.terminalDetached?.(owner);
  }

  /** Forwards any deferred terminal-attach notice once the session's chat/driver has started (`startChat`). */
  flushTerminalWanted(info: SessionInfo): void {
    if (this.terminalWanted.delete(info.session_id)) this.agents.of(info)?.terminalAttached?.(info.session_id);
  }

  /** Immediately enforces live owner tightening of `agent_permissions` (e.g. `full` → `safe`) across active driven sessions (T-348). */
  onPermissionsTightened(): void {
    for (const d of this.agents.all()) d.tightenPolicies?.();
  }

  /** Re-attaches a live driven agent session across server restarts (`adoptPtys`). Returns true if handled by a driver. */
  adoptSession(id: string, info: SessionInfo, meta: AdoptedDriverMeta, who: string): boolean {
    const driver = this.agents.of(info);
    const port = meta.agent_port ?? meta.codex_port ?? driver?.savedPort?.(id) ?? null;
    if (!driver || port === null) return false;
    // a session of a driven agent (T-229, T-249, T-348): its host runs on in the pty — connect again, then the chat follows its conversation.
    // Restore sandbox strictly from trusted ptyhost metadata intersected with current owner & read-only caps.
    const childAccess: SubagentAccessLevel = info.parent_session
      ? (meta.child?.accessLevel ?? (meta.child?.readOnly === true ? 'sandbox' : this.host.subagents().accessLevelOf(info.session_id)))
      : 'full';
    const readOnly = childAccess !== 'full';
    const ownerCap = allowedCodexSandbox(readSettings(this.host.settingsFile), readOnly);
    const sandbox =
      driver.agent === 'codex'
        ? reconcileAdoptedSandbox({ trusted: meta.agent_sandbox, ownerCap, readOnly })
        : undefined;
    driver.adopt(id, port, info, {
      log: (line) => this.host.log(`${who}: ${line}`),
      openChat: () => this.host.withChat('подхват после перезапуска', () => this.host.chat().open(id, { cwd: info.cwd, file: driver.chatFile(id), follow: true, pty: true })),
      onPort: () => {
        if (this.host.pty.isLive(id)) this.host.pty.setMeta?.(id, this.host.ptyMeta(id));
      },
      ...(sandbox ? { sandbox } : {}),
      ...(info.parent_session ? { accessLevel: childAccess } : {}),
    });
    if ((sandbox && sandbox !== meta.agent_sandbox) || (port > 0 && !meta.agent_port && !meta.codex_port)) {
      this.host.pty.setMeta?.(id, this.host.ptyMeta(id));
    }
    return true;
  }

  /** Host port and trusted sandbox policy fields for `PtyMeta` across server restarts (T-229, T-249, T-348). */
  ptyMetaFields(id: string): { agent_port?: number; codex_port?: number; agent_sandbox?: CodexSandbox } {
    for (const d of this.agents.all()) {
      const port = d.port(id);
      if (!port) continue;
      const out: { agent_port?: number; codex_port?: number; agent_sandbox?: CodexSandbox } = { agent_port: port };
      // a server from before T-249 reads only this one
      if (d.agent === 'codex') out.codex_port = port;
      const sandbox = d.sandbox?.(id);
      if (sandbox) out.agent_sandbox = sandbox;
      return out;
    }
    return {};
  }

  /** agy named the conversation of session `id`: the name of the chat may come from it, while QED has none of its own. */
  private agyTitled(id: string, title: string): void {
    const info = this.host.sessions.get(id);
    const conv = info?.agy_session;
    if (!info || info.task || info.parent_session || !conv) return;
    this.agyTitles.delete(conv);
    this.agyTitles.set(conv, title);
    while (this.agyTitles.size > AGY_TITLES_MAX) {
      const oldest = this.agyTitles.keys().next().value;
      if (oldest === undefined) break;
      this.agyTitles.delete(oldest);
    }
    this.host.refreshChatTitle(info);
  }

  /**
   * The name of a chat on Antigravity (T-253): the person's, else the board's generated one, else agy's own title of the
   * conversation (an automatic one too), else the person's first words of the transcript.
   */
  async agyChatTitle(sessionId: string, conv: string): Promise<string> {
    const kept = shownAgyTitle(conv, this.host.chatTitles, this.agyTitles.get(conv) ?? '');
    if (kept) return kept;
    const file = agyTranscript(conv, { ...process.env, QED_HOME: path.dirname(this.host.settingsFile) });
    const meta = file ? await readAgyTranscriptMeta(file) : null;
    if (!meta?.title) return '';
    const orig = this.host.originals().resolveTitle(sessionId, meta.title);
    return orig !== meta.title ? shorten(orig, 80) : meta.title;
  }

  agyTitleOf(conv: string): string {
    return this.agyTitles.get(conv) ?? '';
  }

  forgetAgyTitle(conv: string): void {
    this.agyTitles.delete(conv);
  }

  onPtyExit(id: string): void {
    this.terminalWanted.delete(id);
    // a session of a driven agent (T-229, T-249, T-375): its host went with the pty — close the driver connection;
    // `markExit` + `persistSession` record the exit state and reason directly without running a late `session-end` hook
    for (const d of this.agents.all()) if (d.has(id)) d.ended(id);
  }

  disposeModels(): void {
    this.codexModels.dispose();
  }

  disposeDrivers(): void {
    // the hosts of the driven agents' sessions run on in their ptys (kept) or go with them: only the connections close
    for (const d of this.agents.all()) d.dispose();
  }
}
