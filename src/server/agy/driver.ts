/**
 * Antigravity as a driven agent of the App (T-250, `AgentDriver` of T-249): its sessions (`AgySessions`), their launch
 * (`qed agy-host` in the pty — `agy.exe acp` and the journal — then the conversation once the host answers) and what
 * the App asks of a live one. Registered in the App's constructor: `this.agents.register(new AgyDriver(this.agentHost('antigravity')))`.
 *
 * Before a start: the profile of the main sessions is made ready (profile.ts: the board's permission policy, QED's
 * skills and the owner's MCP servers) and any configured local proxy is checked (env.ts): one that does not
 * answer refuses the start with the reason and how to bring it up — not agy's own error minutes later.
 */
import fs from 'node:fs';
import { isAgyEffort, profileAgent, profileUsesBackgroundPrompt, type AnswerStyle, type CommandsResponse, type HookEvent, type ModelProfile, type OptionalSkillName, type SessionInfo, type SubagentAccessLevel } from '../../shared/api.js';
import { agySubagentData, agySubagentHome } from '../../shared/agypaths.js';
import { ANSWER_STYLE_LABEL } from '../../shared/labels.js';
import type { SessionFile } from '../../shared/schema.js';
import { readProfiles } from '../../shared/settings.js';
import type { AgentDriver, AgentHost, DrivenLaunch, DrivenRewind, DriverSendOptions, SystemWakeResult } from '../agent/driver.js';
import { styleInstructions } from '../agent/launch.js';
import type { App } from '../app.js';
import { HttpError } from '../http-error.js';
import { ChatRefusal } from '../chat/asks.js';
import { SEND_NOT_LIVE } from '../chat/input.js';
import type { JournalChat, JournalChatOptions } from '../chat/types.js';
import { PtySpawnError } from '../pty.js';
import { networkForLaunch, type AgentNetwork } from '../providers/agent-network.js';
import { agyBridgeToken } from '../providers/agy.js';
import { savedAgentNetwork } from '../providers/net.js';
import { readSettings } from '../settings.js';
import { agyCommand, supportsSharedServer } from './bin.js';
import { agyCommands } from './commands.js';
import { cloudCodeUrl, geoProblem } from './env.js';
import { agyMcpServersFor, dropHostFiles, hostEnv, hostLaunch, readHostPort, readHostSpec, readHostStatus, sessionParams, writeHostSpec } from './launch.js';
import { readSpec } from './host.js';
import { dropServerProfile, dropSubagentProfile, prepareMainProfileSerialized, prepareServerProfile, prepareSubagentProfile } from './profile.js';
import { AgySessions, agyChatFile } from './registry.js';
import { agyTurnOf, rewindAgy } from './rewind.js';
import { AgyStartError, READY_WAIT_MS, type AgyApp, type AgyTurnOutcome } from './session.js';

/** Spacing between consecutive real `agy acp` cold starts so burst subagent launches do not flood the local proxy backlog (T-275). */
export const AGY_START_STAGGER_MS = 500;

/** The words agy gets when the style of answers changes mid-conversation (T-223): with the next prompt, no restart. */
export function restyleText(style: AnswerStyle, disabledSkills: readonly OptionalSkillName[] = []): string {
  const text = styleInstructions(style, undefined, disabledSkills);
  return text
    ? `QED: с этого сообщения пиши человеку в стиле «${ANSWER_STYLE_LABEL[style]}» — правила ниже заменяют прежние правила стиля.\n${text}`
    : 'QED: с этого сообщения пиши человеку как обычно — прежние правила стиля ответов больше не действуют.';
}

/** The note agy gets via `<qed-context>` when a profile changes mid-conversation (T-283, T-321: no restart); null — no instruction change. */
export function agyProfileText(next: ModelProfile | null, hadPrompt: boolean): string | null {
  const text = profileUsesBackgroundPrompt(next) ? next!.prompt.trim() : '';
  if (text) return `QED: с этого сообщения действуют инструкции профиля «${next!.name}» — они заменяют прежние инструкции профиля.\n${text}`;
  if (hadPrompt) return 'QED: прежние инструкции профиля больше не действуют — работай без них.';
  return null;
}

/** The model, provider and level a session starts with: the conversation's own (`was`), else the board's; none — agy's own. */
export function agyLaunchModel(
  was: Partial<Pick<SessionInfo, 'agy_model' | 'agy_effort' | 'agy_provider'>> | null,
  chosen: { agy_model: string | null; agy_effort: string | null; agy_provider?: string | null },
): { model?: string; effort?: SessionInfo['agy_effort']; provider?: string } {
  const wasModel = typeof was?.agy_model === 'string' && was.agy_model ? was.agy_model : undefined;
  const wasProvider = typeof was?.agy_provider === 'string' && was.agy_provider ? was.agy_provider : undefined;
  const model = wasModel ?? (chosen.agy_model || undefined);
  const provider = wasModel ? wasProvider : (chosen.agy_model && chosen.agy_provider ? chosen.agy_provider : undefined);
  const effort = isAgyEffort(was?.agy_effort) ? was.agy_effort : isAgyEffort(chosen.agy_effort) ? chosen.agy_effort : undefined;
  return { ...(model ? { model } : {}), ...(provider ? { provider } : {}), ...(effort ? { effort } : {}) };
}

export type AgyDriverHost = AgentHost & {
  settingsFile?: string;
  titled?: (id: string, title: string) => void;
  onTurnEnded?: (id: string, outcome: AgyTurnOutcome) => void;
  profilePrompt?: (info: SessionInfo) => string | undefined;
  /** the agent roles of a main session (T-293, `App.rolesPromptOf`) */
  rolesPrompt?: (info: SessionInfo) => string | undefined;
  /** T-303: QED provider models reachable by Antigravity (for `/model` in chat) */
  providerModels?: () => import('../../shared/api.js').AgyModel[];
  /** T-363: human-readable name of an Antigravity model family/id from the global list */
  agyModelName?: (id: string) => string | undefined;
  /** T-363: called when a session learns or refreshes its `availableModels` */
  onAgySessionModels?: (ids: readonly string[]) => void;
  /** T-367: resolves transformed subagent/user texts back to their recorded readable original */
  resolveOriginalText?: (id: string, raw: string, atIso?: string) => string;
};

export class AgyDriver implements AgentDriver {
  readonly agent = 'antigravity' as const;
  readonly sessions: AgySessions;
  private startChain: Promise<void> = Promise.resolve();
  private nextStartAt = 0;

  constructor(private readonly host: AgyDriverHost) {
    const app: AgyApp = {
      ...host,
      hookEnv: (info) => hostEnv(info, host.port(), process.env, host.settingsFile),
      sessionParams: (info, readOnly, accessLevel) => {
        const s = readSettings(host.settingsFile);
        const level: SubagentAccessLevel = accessLevel ?? (readOnly ? 'sandbox' : 'full');
        const restricted = level !== 'full';
        return sessionParams(info, undefined, {
          readOnly: restricted,
          accessLevel: level,
          profilePrompt: host.profilePrompt?.(info),
          rolesPrompt: host.rolesPrompt?.(info),
          mcpServers: agyMcpServersFor(info, host.port(), restricted),
          disabledSkills: s.disabled_skills,
          boardSubagents: s.board_subagents !== false,
          eventDriven: s.subagent_delivery !== 'wait',
        });
      },
    };
    this.sessions = new AgySessions(app);
  }

  /** Spaces consecutive real `agy acp` spawns by `AGY_START_STAGGER_MS` so bursts do not overflow the local proxy backlog. */
  private waitStartSlot(): Promise<void> {
    if (agyCommand().fake) return Promise.resolve();
    const wait = this.startChain.then(async () => {
      const delay = this.nextStartAt - Date.now();
      if (delay > 0) await new Promise((r) => setTimeout(r, delay));
      this.nextStartAt = Date.now() + AGY_START_STAGGER_MS;
    });
    this.startChain = wait.catch(() => undefined);
    return wait;
  }

  async spawn(app: App, root: string, info: SessionInfo, opts: DrivenLaunch, who: string): Promise<boolean> {
    const id = info.session_id;
    const isSubagent = !!info.parent_session;
    const chosen = readSettings(app.settingsFile);
    info.agent = 'antigravity';
    const ov = opts.override;
    const was = (opts.was ?? null) as Partial<SessionInfo> | null;
    let prof: ModelProfile | null;
    if (ov && ov.profileId !== undefined) {
      prof = ov.profileId ? (readProfiles(app.settingsFile).find((p) => p.id === ov.profileId && profileAgent(p) === 'antigravity') ?? null) : null;
    } else {
      const wasProfileId = typeof was?.profile === 'string' && was.profile ? was.profile : undefined;
      const useDefaultProfile = !opts.conversation && !was?.agy_model && !wasProfileId && !isSubagent && !!chosen.agy_profile;
      const wantProfileId = wasProfileId ?? (useDefaultProfile ? chosen.agy_profile! : undefined);
      prof = wantProfileId ? (readProfiles(app.settingsFile).find((p) => p.id === wantProfileId && profileAgent(p) === 'antigravity') ?? null) : null;
      if (wantProfileId && !prof) {
        app.log(`${who}: профиля Antigravity больше нет в настройках — разговор идёт без него`);
        if (useDefaultProfile) app.toast('warn', `${who}: профиль Antigravity по умолчанию больше не существует → выбери другой в настройках`);
      }
    }
    const basePick = prof
      ? {
          model: prof.model,
          ...(prof.provider ? { provider: prof.provider } : {}),
          effort: isAgyEffort(was?.agy_effort) ? was.agy_effort : isAgyEffort(prof.level) ? prof.level : isAgyEffort(chosen.agy_effort) ? chosen.agy_effort : undefined,
        }
      : agyLaunchModel(was, chosen);
    const pick = {
      model: ov && ov.model !== undefined ? ov.model : basePick.model,
      provider: ov && ov.model !== undefined ? (ov.provider ?? undefined) : basePick.provider,
      effort: ov && ov.effort !== undefined ? (isAgyEffort(ov.effort) ? ov.effort : undefined) : basePick.effort,
    };
    if (prof) info.profile = prof.id;
    else delete info.profile;
    if (pick.model) info.agy_model = pick.model;
    else delete info.agy_model;
    if (pick.provider) info.agy_provider = pick.provider;
    else delete info.agy_provider;
    if (pick.effort) info.agy_effort = pick.effort;
    else delete info.agy_effort;
    if (opts.conversation) info.agy_session = opts.conversation;
    // Run local Cloud Code endpoint check and proxy reachability check in parallel before spawning.
    const checkGeo = !agyCommand().fake && !info.agy_provider;
    const geoTask = checkGeo ? geoProblem(cloudCodeUrl()) : Promise.resolve<string | null>(null);
    const netTask: Promise<AgentNetwork | Error> = info.agy_provider
      ? Promise.resolve().then(() => savedAgentNetwork(app.settingsFile, 'antigravity')).catch((e: unknown) => e as Error)
      : networkForLaunch(app.settingsFile, 'antigravity').catch((e: unknown) => e as Error);
    const aborted = () => app.stopping || opts.gone?.() === true;
    const [geo, netRes] = await Promise.all([geoTask, netTask]);
    if (aborted()) return false;
    if (geo) {
      if (!isSubagent) app.toast('error', `${who}: Antigravity не запущен — ${geo}`);
      throw new HttpError(409, { error: `${who}: Antigravity не запущен — ${geo}` });
    }
    const accessLevel: SubagentAccessLevel = opts.accessLevel ?? (opts.sandbox === 'read-only' ? 'sandbox' : 'full');
    const readOnly = accessLevel !== 'full';
    const fullAccess = !readOnly && chosen.agent_permissions === 'full';
    const readAutoExec = readOnly && chosen.agent_permissions === 'full';
    const policy = { fullAccess, blockedMcps: chosen.blocked_mcps, disabledSkills: chosen.disabled_skills };
    const port = 0;
    let spec: string;
    let token: string;
    let agyData: string | undefined;
    let serverHome: string | undefined;
    let createdSubagentProfile = false;
    const dropPreparedProfiles = () => {
      if (serverHome) dropServerProfile(serverHome);
      if (createdSubagentProfile) dropSubagentProfile(id);
    };
    let env: NodeJS.ProcessEnv;
    try {
      if (netRes instanceof Error) throw netRes;
      const network: AgentNetwork = netRes;
      if (aborted()) return false;
      let accountEnv: Record<string, string> = {};
      if (!info.agy_provider && app.accounts) {
        const acct = await app.accounts.resolveForLaunch('antigravity', {
          accountId: was?.account_id ?? info.account_id ?? null,
          purpose: isSubagent ? 'subagent' : info.task ? 'task' : 'chat',
        });
        if (acct.accountId) info.account_id = acct.accountId;
        accountEnv = acct.env;
      }
      if (aborted()) return false;
      env = hostEnv(info, app.port, { ...process.env, ...accountEnv }, network);
      if (readOnly) {
        env.QED_READ_AUTO_EXEC = readAutoExec ? '1' : '0';
        env.QED_SUBAGENT_ACCESS = accessLevel;
      }
      if (isSubagent) {
        let hadSubagentProfile = false;
        try {
          hadSubagentProfile = fs.existsSync(agySubagentHome(id));
        } catch {
          hadSubagentProfile = false;
        }
        createdSubagentProfile = !opts.conversation && !hadSubagentProfile;
        const prof = await prepareSubagentProfile(id, { ...policy, cwd: info.cwd, readOnly, accessLevel, log: (l) => app.log(`${who}: ${l}`) });
        agyData = prof.dataDir;
        spec = writeHostSpec(id, port, info.cwd, process.env, opts.conversation, {
          fullAccess,
          geminiDir: prof.geminiDir,
          homeDir: prof.homeDir,
          headless: opts.headless ?? true,
          readOnly,
          accessLevel,
          readAutoExec,
        });
      } else if (!opts.headless && !readOnly && await supportsSharedServer(agyCommand(), line => app.log(`${who}: ${line}`))) {
        serverHome = await prepareServerProfile(id, app.port, { ...policy, cwd: info.cwd, log: (l) => app.log(`${who}: ${l}`) });
        spec = writeHostSpec(id, port, info.cwd, process.env, opts.conversation, { fullAccess, serverHome, provider: !!info.agy_provider });
      } else {
        await prepareMainProfileSerialized({ ...policy, cwd: info.cwd, log: (l) => app.log(`${who}: ${l}`) });
        spec = writeHostSpec(id, port, info.cwd, process.env, opts.conversation, { fullAccess, headless: opts.headless, readOnly, accessLevel, readAutoExec });
      }
      token = readSpec(spec).token;
    } catch (e) {
      dropPreparedProfiles();
      throw new HttpError(500, { error: `${who}: Antigravity не запустился — ${(e as Error).message}` });
    }
    await this.waitStartSlot();
    if (aborted()) {
      dropHostFiles(id);
      dropPreparedProfiles();
      return false;
    }
    let out: { text: string; rollback: () => Promise<void> } | null = null;
    if (opts.prompt) {
      try {
        out = await app.prepareOutgoing(id, info, opts.prompt);
      } catch (e) {
        dropHostFiles(id);
        dropPreparedProfiles();
        throw new HttpError(500, { error: `${who}: Antigravity не запустился — ${(e as Error).message}` });
      }
    }
    // Check stopping/gone directly before registering and spawning the PTY (T-427).
    if (aborted()) {
      await out?.rollback().catch(() => undefined);
      dropHostFiles(id);
      dropPreparedProfiles();
      return false;
    }
    app.sessions.register(info, root);
    const startDeadline = Date.now() + READY_WAIT_MS;
    const session = this.sessions.create(id, port, {
      token,
      bridgeToken: agyBridgeToken(token),
      resolvePort: () => readHostPort(id, token),
      readStatus: () => readHostStatus(id, token),
      onPort: () => {
        if (app.pty.isLive(id)) app.pty.setMeta?.(id, app.ptyMeta(id));
      },
      ...(readOnly ? { readOnly: true, accessLevel } : {}),
      ...(agyData ? { agyData } : {}),
    });
    try {
      const launch = hostLaunch(spec);
      const { pid } = app.pty.spawn({ id, file: launch.file, args: launch.args, cwd: info.cwd, env, cols: info.cols, rows: info.rows, meta: app.ptyMeta(id) });
      if (pid > 0) info.pid = pid;
    } catch (e) {
      await out?.rollback().catch(() => undefined);
      const reason = e instanceof PtySpawnError ? e.message : String((e as Error)?.message ?? e);
      this.sessions.close(id);
      dropPreparedProfiles();
      app.sessions.markSpawnError(id, `Antigravity не запустился: ${reason}`);
      app.persistSession(info);
      app.publish(info);
      if (!isSubagent) app.toast('error', `${who}: Antigravity не запустился — ${reason}`);
      throw new HttpError(500, { error: `${who}: Antigravity не запустился — ${reason}` });
    }
    app.persistSession(info);
    app.startChat(info);
    const params = sessionParams(info, undefined, {
      readOnly,
      accessLevel,
      profilePrompt: opts.noPrompt || !profileUsesBackgroundPrompt(prof) ? undefined : prof?.prompt,
      rolesPrompt: app.rolesPromptOf(info),
      mcpServers: agyMcpServersFor(info, app.port, readOnly),
      disabledSkills: chosen.disabled_skills,
      boardSubagents: chosen.board_subagents !== false,
      eventDriven: chosen.subagent_delivery !== 'wait',
    });
    const opening = this.sessions.start(id, params, {
      conversation: opts.conversation,
      prompt: out?.text,
      displayPrompt: opts.prompt,
      onPromptFailed: out?.rollback,
      deadline: startDeadline,
    }).catch((e: unknown) => {
      // The same QED id may already belong to a replacement. Only act for our own empty holder.
      const cur = this.sessions.get(id);
      if (cur && cur !== session) return;
      const why = (e as Error).message;
      app.log(`${who}: разговор Antigravity не начат — ${why}`);
      const cancelled = e instanceof AgyStartError && e.kind === 'cancelled';
      if (isSubagent) app.onSubagentStartFailed(id, why);
      else if (!cancelled && (app.pty.isLive(id) || (e instanceof AgyStartError && e.kind !== 'early-exit'))) {
        app.toast('error', `${who}: разговор Antigravity не начат — ${why}`);
      }
      if (cur === session && !session.sessionId && app.pty.isLive(id)) app.pty.kill(id);
    });
    if (isSubagent) app.subagents.trackOpening(opening);
    return true;
  }

  conversation(s: Partial<SessionInfo> | SessionFile | null | undefined): string | undefined {
    return typeof s?.agy_session === 'string' && s.agy_session ? s.agy_session : undefined;
  }

  chatFile(id: string): string {
    return agyChatFile(id);
  }

  chatFor(o: JournalChatOptions, info: (id: string) => SessionInfo | undefined): JournalChat | null {
    return this.sessions.chatFor(o, info);
  }

  has(id: string): boolean {
    return this.sessions.has(id);
  }

  ready(id: string): boolean {
    const s = this.sessions.get(id);
    return !!s?.client?.isOpen() && !!s.sessionId;
  }

  queuesInput(id: string): boolean {
    const s = this.sessions.get(id);
    return !!s && s.acceptsInput();
  }

  terminalAttached(id: string): void {
    this.sessions.get(id)?.terminalAttached();
  }

  terminalDetached(id: string): void {
    this.sessions.get(id)?.terminalDetached();
  }

  port(id: string): number | null {
    const p = this.sessions.get(id)?.port ?? 0;
    return p > 0 ? p : null;
  }

  savedPort(id: string): number | null {
    const spec = readHostSpec(id);
    if (!spec) return null;
    if (spec.port > 0) return spec.port;
    return readHostPort(id, spec.token) ?? 0;
  }

  busy(id: string): boolean {
    const s = this.sessions.get(id);
    return !!s && (!!s.isWorking?.() || !!s.hasPendingInput?.() || !!s.isRewinding?.());
  }

  holdsIdle(id: string): boolean {
    return !!this.sessions.get(id)?.holdsIdle?.();
  }

  hasOpenAsk(id: string): boolean {
    return !!this.sessions.get(id)?.hasOpenAsk?.();
  }

  private live(id: string) {
    const s = this.sessions.get(id);
    if (!s) throw new ChatRefusal(409, SEND_NOT_LIVE);
    return s;
  }

  send(id: string, text: string, images: readonly string[], opts?: DriverSendOptions): Promise<void> {
    return this.live(id).send(text, images, opts);
  }

  deliverSystemWake(id: string, payload: string): Promise<SystemWakeResult> {
    const s = this.sessions.get(id);
    if (!s) return Promise.resolve({ status: 'deferred', reason: 'not_ready' });
    return s.deliverSystemWake(payload);
  }

  interrupt(id: string): Promise<void> {
    return this.live(id).interrupt();
  }

  answer(id: string, ask: string, answers: Record<string, unknown> | undefined): boolean | Promise<boolean> {
    return this.sessions.get(id)?.answer(ask, answers) ?? false;
  }

  toTerminal(id: string, ask: string): boolean {
    return this.sessions.get(id)?.toTerminal(ask) ?? false;
  }

  /** T-254, T-326: agy cuts by steps — every user message is a turn of its own; agent items return null so composer stays empty (agy/rewind.ts). */
  turnOf(id: string, itemId: string): string | null {
    const s = this.sessions.get(id);
    return s ? agyTurnOf(s.items(), itemId) : null;
  }

  /** T-254, T-326: the conversation cut by agy's language server to any item, the files back by agy's edits (agy/rewind.ts). */
  rewind(id: string, itemId: string, files: boolean): Promise<DrivenRewind> {
    return rewindAgy(this.live(id), itemId, files);
  }

  restyle(id: string, style: AnswerStyle): Promise<void> {
    const disabled = readSettings(this.host.settingsFile).disabled_skills;
    return this.live(id).restyle(restyleText(style, disabled), 'style', { answer_style: style });
  }

  async commands(id: string): Promise<CommandsResponse> {
    return agyCommands(this.sessions.get(id));
  }

  async hook(id: string, event: HookEvent, extra: Record<string, unknown>): Promise<void> {
    await this.sessions.get(id)?.hook(event, extra);
  }

  /** The terminal of Antigravity on the session's conversation. */
  openTerminal(id: string): void {
    this.live(id).openTerminal();
  }

  adopt(id: string, port: number, info: SessionInfo, o: { log: (line: string) => void; openChat: () => void; accessLevel?: SubagentAccessLevel; onPort?: () => void }): void {
    const spec = readHostSpec(id);
    if (!spec) {
      o.log('Antigravity не подхвачен — не найден файл параметров держателя с токеном');
      return;
    }
    const agyData = info.parent_session ? agySubagentData(id) : undefined;
    const resolvePort = () => (spec.port > 0 ? spec.port : readHostPort(id, spec.token));
    const readStatus = () => readHostStatus(id, spec.token);
    const initialPort = port > 0 ? port : (resolvePort() ?? 0);
    const accessLevel: SubagentAccessLevel =
      o.accessLevel ?? (spec.readOnly ? (spec.accessLevel ?? 'sandbox') : 'full');
    const readOnly = accessLevel !== 'full';
    const opts = {
      token: spec.token,
      bridgeToken: agyBridgeToken(spec.token),
      resolvePort,
      readStatus,
      ...(o.onPort ? { onPort: () => o.onPort!() } : {}),
      ...(readOnly ? { readOnly: true, accessLevel } : {}),
      ...(agyData ? { agyData } : {}),
    };
    this.sessions.create(id, initialPort, opts);
    o.openChat();
    void this.sessions.rejoin(id, initialPort, opts).catch((e: unknown) => o.log(`Antigravity не подхвачен — ${(e as Error).message}`));
  }

  prepareClose(id: string): void {
    this.sessions.get(id)?.close?.();
  }

  ended(id: string): void {
    this.sessions.close(id);
  }

  /** The gate of Antigravity's limit fell asleep (T-252): the sessions whose turn failed on the limit wait for its reset. */
  sleepBegan(): void {
    this.sessions.sleepBegan();
  }

  dispose(): void {
    this.sessions.dispose();
  }
}
