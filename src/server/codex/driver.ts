/**
 * Codex as a driven agent of the App (T-249, `AgentDriver`): its sessions (`CodexSessions`, registry.ts), their launch
 * (`qed codex-host` in the pty, the thread once the app-server answers) and what the App asks of a live one — the
 * code app.ts and sessions.ts ran for `agent === 'codex'` before, with no change of behaviour.
 */
import { SUBAGENT_DEPTH_MAX, isCodexEffort, profileAgent, profileCodexEffort, profileLayoutSwitch, profileSendMode, profileUsesBackgroundPrompt, type AnswerStyle, type CommandsResponse, type HookEvent, type ModelProfile, type OptionalSkillName, type SessionInfo, type SubagentAccessLevel } from '../../shared/api.js';
import { resolveStorageDirs } from '../../shared/homeguard.js';
import { ANSWER_STYLE_LABEL } from '../../shared/labels.js';
import type { SessionFile } from '../../shared/schema.js';
import { selfCommand } from '../../shared/self.js';
import { readProfiles } from '../../shared/settings.js';
import type { AgentDriver, DrivenLaunch, DrivenRewind, DriverSendOptions, SystemWakeResult } from '../agent/driver.js';
import type { App } from '../app.js';
import { HttpError } from '../http-error.js';
import { ChatRefusal } from '../chat/asks.js';
import { SEND_NOT_LIVE } from '../chat/input.js';
import type { JournalChat, JournalChatOptions } from '../chat/types.js';
import { networkForLaunch } from '../providers/agent-network.js';
import { codexProviderArgs, codexTarget } from '../providers/codex.js';
import { bridgeBase } from '../providers/launch.js';
import { serviceById } from '../providers/services.js';
import { readProviders } from '../providers/store.js';
import { PtySpawnError } from '../pty.js';
import { readSettings } from '../settings.js';
import { codexCommands } from './commands.js';
import { CODEX_DISABLE_SUBAGENTS_FLAGS, CODEX_PROFILE_SUBAGENT_RULE, disabledMcpArgs, dropHostFiles, readOnlyMcpArgs, freePort, hostEnv, hostLaunch, qedCodexMcpArgs, styleInstructions, threadParams, writeHostSpec } from './launch.js';
import { allowedCodexSandbox, type CodexSandbox } from './policy.js';
import { CodexSessions, codexChatFile } from './registry.js';
import { ensureWslChecked, isWindowsWithoutWsl } from './wsl.js';

/**
 * The model and the provider a Codex session starts with (T-231): a conversation gone on with — its own (Codex keeps a
 * thread on the provider it began on: the board's provider model never goes to an old thread); a new one — the one it
 * had (a chat opened again), else the board's.
 */
export function codexLaunchModel(
  was: Partial<Pick<SessionInfo, 'codex_model' | 'codex_provider'>> | null,
  chosen: { codex_model: string | null; codex_provider: string | null },
  resuming: boolean,
): { model?: string; provider?: string } {
  const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
  const wasModel = str(was?.codex_model);
  if (wasModel) return { model: wasModel, ...(str(was?.codex_provider) ? { provider: str(was?.codex_provider) } : {}) };
  // the old thread ran on Codex's own default: a model of Codex's list may go on it, a provider's never
  if (resuming) return str(was?.codex_provider) || chosen.codex_provider || !chosen.codex_model ? {} : { model: chosen.codex_model };
  return chosen.codex_model ? { model: chosen.codex_model, ...(chosen.codex_provider ? { provider: chosen.codex_provider } : {}) } : {};
}

/** The words Codex gets when the style of answers changes mid-conversation (T-223, T-229: no restart). */
export function restyleText(style: AnswerStyle, disabledSkills: readonly OptionalSkillName[] = []): string {
  const text = styleInstructions(style, undefined, disabledSkills);
  return text
    ? `QED: с этого сообщения пиши человеку в стиле «${ANSWER_STYLE_LABEL[style]}» — правила ниже заменяют прежние правила стиля.\n${text}`
    : 'QED: с этого сообщения пиши человеку как обычно — прежние правила стиля ответов больше не действуют.';
}

/** The developer note Codex gets when a profile changes mid-conversation (T-283, T-321, T-367: no restart); null — no instruction change. */
export function codexProfileText(
  next: ModelProfile | null,
  hadPrompt: boolean,
  opts: { hadCustomDelivery?: boolean; noPrompt?: boolean; allowSubagents?: boolean; boardSubagents?: boolean } = {},
): string | null {
  const parts: string[] = [];
  const text = !opts.noPrompt && profileUsesBackgroundPrompt(next) ? next!.prompt.trim() : '';
  if (text) parts.push(`QED: с этого сообщения действуют инструкции профиля «${next!.name}» — они заменяют прежние инструкции профиля.\n${text}`);
  else if (hadPrompt) parts.push('QED: прежние инструкции профиля больше не действуют — работай без них.');
  const nextCustom = opts.allowSubagents !== false && !!next && (profileLayoutSwitch(next) || profileSendMode(next) === 'file');
  if (nextCustom) parts.push(CODEX_PROFILE_SUBAGENT_RULE);
  else if (opts.hadCustomDelivery && opts.boardSubagents !== true) {
    parts.push('QED: ограничение на встроенных субагентов Codex снято — прежний режим раскладки/файловой отправки профиля больше не действует.');
  }
  return parts.length ? parts.join('\n\n') : null;
}

export class CodexDriver implements AgentDriver {
  readonly agent = 'codex' as const;

  constructor(
    readonly sessions: CodexSessions,
    private readonly settingsFile?: string,
  ) {}

  /**
   * A session on Codex (T-229): the pty runs `qed codex-host` — the session's app-server and Codex's terminal on one
   * thread — and the server starts or takes up that thread once the app-server answers (registry.ts `start`). The model
   * and the level: the conversation's own (`was`), else the board's; the style of answers — Codex's instructions. QED's
   * providers Codex can reach (T-231) are given to its app-server as `-c` overrides; a provider the session's model
   * cannot go to now (gone, no key) — a toast, and Codex's own model. The answer does not wait for Codex: the session is
   * «starting», its SessionStart makes it work or wait.
   */
  async spawn(app: App, root: string, info: SessionInfo, opts: DrivenLaunch, who: string): Promise<boolean> {
    const id = info.session_id;
    const chosen = readSettings(app.settingsFile);
    const accessLevel: SubagentAccessLevel = opts.accessLevel ?? (opts.sandbox === 'read-only' ? 'sandbox' : 'full');
    const sandbox = allowedCodexSandbox(chosen, accessLevel !== 'full');
    const full = sandbox === 'danger-full-access';
    info.agent = 'codex';
    const ov = opts.override;
    const was = opts.was ?? null;
    const thread = opts.conversation;
    let prof: ModelProfile | null;
    if (ov && ov.profileId !== undefined) {
      prof = ov.profileId ? (readProfiles(app.settingsFile).find((p) => p.id === ov.profileId && profileAgent(p) === 'codex') ?? null) : null;
    } else {
      const wasProfileId = typeof was?.profile === 'string' && was.profile ? was.profile : undefined;
      const useDefaultProfile = !thread && !was?.codex_model && !wasProfileId && !info.parent_session && !!chosen.codex_profile;
      const wantProfileId = wasProfileId ?? (useDefaultProfile ? chosen.codex_profile! : undefined);
      prof = wantProfileId ? (readProfiles(app.settingsFile).find((p) => p.id === wantProfileId && profileAgent(p) === 'codex') ?? null) : null;
      if (wantProfileId && !prof) {
        app.log(`${who}: профиля Codex больше нет в настройках — разговор идёт без него`);
        if (useDefaultProfile) app.toast('warn', `${who}: профиль Codex по умолчанию больше не существует → выбери другой в настройках`);
      }
    }
    const pick: { model?: string; provider?: string } =
      ov && ov.model !== undefined
        ? { model: ov.model, ...(ov.provider ? { provider: ov.provider } : {}) }
        : prof
          ? { model: prof.model, ...(prof.provider ? { provider: prof.provider } : {}) }
          : codexLaunchModel(was as Partial<SessionInfo> | null, chosen, !!thread);
    const effort =
      ov && ov.effort !== undefined
        ? (isCodexEffort(ov.effort) ? ov.effort : undefined)
        : was && isCodexEffort(was.codex_effort)
          ? was.codex_effort
          : prof?.level
            ? profileCodexEffort(prof.level)
            : (chosen.codex_effort ?? undefined);
    const providers = readProviders(app.settingsFile);
    const serviceOf = (sid: string | null) => serviceById(sid);
    if (pick.provider) {
      const t = codexTarget(pick.provider, pick.model, providers, serviceOf);
      if ('problem' in t) {
        app.log(`${who}: модель провайдера для Codex не запустить — ${t.problem}; разговор идёт на модели Codex`);
        app.toast('warn', `${who}: модель провайдера не запустить — ${t.problem}`);
        delete pick.provider;
        delete pick.model;
        prof = null;
      }
    }
    // `info` may be the conversation's own (moved to another folder): what was dropped above goes from it too
    if (prof) info.profile = prof.id;
    else delete info.profile;
    if (pick.model) info.codex_model = pick.model;
    else delete info.codex_model;
    if (pick.provider) info.codex_provider = pick.provider;
    else delete info.codex_provider;
    if (effort) info.codex_effort = effort;
    else delete info.codex_effort;
    if (thread) info.codex_thread = thread;
    const aborted = () => app.stopping || opts.gone?.() === true;
    const pinnedAccountId = (was as Partial<SessionInfo> | null)?.account_id ?? info.account_id ?? null;
    let port: number;
    let spec: string;
    let env: NodeJS.ProcessEnv;
    try {
      const acct =
        (await app.accounts?.resolveForLaunch('codex', {
          accountId: pinnedAccountId,
          purpose: info.parent_session ? 'subagent' : info.task ? 'task' : 'chat',
        })) ?? { accountId: null, account: null, env: {} };
      if (acct.accountId) info.account_id = acct.accountId;
      const network = await networkForLaunch(app.settingsFile, 'codex');
      await ensureWslChecked();
      if (aborted()) return false;
      env = hostEnv(info, app.port, { ...process.env, ...acct.env }, network);
      port = await freePort();
      const boardSubagents = chosen.board_subagents !== false;
      const readOnlyChildMcp = app.port > 0 && sandbox === 'read-only' && !!info.parent_session;
      // T-391: attach QED MCP for all child sessions (including depth >= SUBAGENT_DEPTH_MAX) so they always have `reply_to_parent`;
      // `mcp/server.ts` enforces read-only (`reply_to_parent` only) and max-depth (`reply_to_parent` + `attach_file` only) restrictions.
      const attachMcp = (app.port > 0 && sandbox !== 'read-only') || readOnlyChildMcp;
      const storeArgs = acct.env.CODEX_HOME ? ['-c', 'cli_auth_credentials_store="file"'] : [];
      const providerArgs = codexProviderArgs(providers, serviceOf, bridgeBase(app.port), selfCommand(), id);
      const serverArgs = [
        ...storeArgs,
        ...providerArgs,
        '-c', `sandbox_mode="${sandbox}"`, '-c', `approval_policy="${full ? 'never' : 'on-request'}"`,
        ...(sandbox === 'read-only' ? await readOnlyMcpArgs(info.cwd, env) : disabledMcpArgs(chosen.blocked_mcps, env)),
        ...(boardSubagents ? CODEX_DISABLE_SUBAGENTS_FLAGS : []),
        ...(attachMcp ? qedCodexMcpArgs(app.port, id, full, readOnlyChildMcp) : []),
      ];
      if (aborted()) return false;
      spec = writeHostSpec(id, port, serverArgs, { tuiArgs: [...storeArgs, ...providerArgs], headless: opts.headless });
    } catch (e) {
      throw new HttpError(500, { error: `${who}: Codex не запустился — ${(e as Error).message}` });
    }
    if (aborted()) {
      dropHostFiles(id);
      return false;
    }
    let out: { text: string; rollback: () => Promise<void> } | null = null;
    if (opts.prompt) {
      try {
        out = await app.prepareOutgoing(id, info, opts.prompt);
      } catch (e) {
        dropHostFiles(id);
        throw new HttpError(500, { error: `${who}: Codex не запустился — ${(e as Error).message}` });
      }
    }
    // Check stopping/gone directly before registering and spawning the PTY (T-427).
    if (aborted()) {
      await out?.rollback().catch(() => undefined);
      dropHostFiles(id);
      return false;
    }
    app.sessions.register(info, root);
    this.sessions.create(id, port, { sandbox, ...(info.parent_session ? { accessLevel } : {}) });
    try {
      const launch = hostLaunch(spec);
      const { pid } = app.pty.spawn({ id, file: launch.file, args: launch.args, cwd: info.cwd, env, cols: info.cols, rows: info.rows, meta: app.ptyMeta(id) });
      if (pid > 0) info.pid = pid;
    } catch (e) {
      await out?.rollback().catch(() => undefined);
      const reason = e instanceof PtySpawnError ? e.message : String((e as Error)?.message ?? e);
      this.sessions.close(id);
      app.sessions.markSpawnError(id, `Codex не запустился: ${reason}`);
      app.persistSession(info);
      app.publish(info);
      if (!info.parent_session) app.toast('error', `${who}: Codex не запустился — ${reason}`);
      throw new HttpError(500, { error: `${who}: Codex не запустился — ${reason}` });
    }
    app.persistSession(info);
    app.startChat(info);
    const profilePrompt = opts.noPrompt || !profileUsesBackgroundPrompt(prof) ? undefined : prof?.prompt;
    const customDelivery = !!prof && (profileLayoutSwitch(prof) || profileSendMode(prof) === 'file');
    const boardSubagents = chosen.board_subagents !== false;
    const eventDriven = chosen.subagent_delivery !== 'wait';
    const opening = this.sessions.start(
      id,
      threadParams(
        info,
        undefined,
        sandbox,
        profilePrompt,
        app.rolesPromptOf(info),
        undefined,
        chosen.disabled_skills,
        customDelivery,
        boardSubagents,
        { dirs: typeof app.storageDirs === 'function' ? app.storageDirs(chosen) : resolveStorageDirs(chosen), protectHomeRoot: chosen.protect_home_root !== false },
        info.parent_session ? accessLevel : undefined,
        eventDriven,
        isWindowsWithoutWsl(),
      ),
      { thread, prompt: out?.text, onPromptFailed: out?.rollback },
    ).catch((e: unknown) => {
      const why = (e as Error).message;
      app.log(`${who}: разговор Codex не начат — ${why}`);
      if (info.parent_session) app.onSubagentStartFailed(id, why);
      else if (app.pty.isLive(id)) app.toast('error', `${who}: разговор Codex не начат — ${why}`);
    });
    if (info.parent_session) app.subagents.trackOpening(opening);
    return true;
  }

  conversation(s: Partial<SessionInfo> | SessionFile | null | undefined): string | undefined {
    return typeof s?.codex_thread === 'string' && s.codex_thread ? s.codex_thread : undefined;
  }

  chatFile(id: string): string {
    return codexChatFile(id);
  }

  chatFor(o: JournalChatOptions, info: (id: string) => SessionInfo | undefined): JournalChat | null {
    return this.sessions.chatFor(o, info);
  }

  has(id: string): boolean {
    return this.sessions.has(id);
  }

  ready(id: string): boolean {
    return !!this.sessions.get(id)?.isReady();
  }

  port(id: string): number | null {
    return this.sessions.get(id)?.port ?? null;
  }

  sandbox(id: string): CodexSandbox | null {
    return this.sessions.get(id)?.currentSandbox() ?? null;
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

  waitReady(id: string, timeoutMs?: number): Promise<void> {
    return this.live(id).waitStarted(timeoutMs);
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

  answer(id: string, ask: string, answers: Record<string, unknown> | undefined): boolean {
    return !!this.sessions.get(id)?.answer(ask, answers);
  }

  permit(id: string, ask: string, approve: boolean, feedback?: string): boolean {
    return !!this.sessions.get(id)?.permit(ask, approve, feedback);
  }

  toTerminal(id: string, ask: string): boolean {
    return !!this.sessions.get(id)?.toTerminal(ask);
  }

  tightenPolicies(): void {
    this.sessions.tightenAll();
  }

  turnOf(id: string, itemId: string): string | null {
    const chat = this.sessions.get(id)?.chat();
    if (!chat) return null;
    const turn = chat.turnOf(itemId);
    if (!turn) return null;
    // T-326: a steer message inside a turn is its own rewind boundary — never merge earlier surviving messages of the turn
    return chat.isSteerUser(itemId) ? itemId : turn;
  }

  rewind(id: string, itemId: string, files: boolean): Promise<DrivenRewind> {
    return this.live(id).rewind(itemId, files);
  }

  restyle(id: string, style: AnswerStyle): Promise<void> {
    const disabled = this.settingsFile ? readSettings(this.settingsFile).disabled_skills : [];
    return this.live(id).restyle(restyleText(style, disabled));
  }

  commands(id: string): Promise<CommandsResponse> {
    return codexCommands(this.sessions.get(id));
  }

  async hook(id: string, event: HookEvent, extra: Record<string, unknown>): Promise<void> {
    await this.sessions.get(id)?.hook(event, extra);
  }

  adopt(id: string, port: number, info: SessionInfo, o: { log: (line: string) => void; openChat: () => void; sandbox?: CodexSandbox; accessLevel?: SubagentAccessLevel }): void {
    const opts = o.sandbox || o.accessLevel ? { ...(o.sandbox ? { sandbox: o.sandbox } : {}), ...(o.accessLevel ? { accessLevel: o.accessLevel } : {}) } : undefined;
    // the session first: the chat opened next binds to it, and the rejoin carries the chat over to its connection
    this.sessions.create(id, port, opts);
    o.openChat();
    void this.sessions.rejoin(id, port, info.codex_thread, opts).catch((e: unknown) => o.log(`Codex не подхвачен — ${(e as Error).message}`));
  }

  prepareClose(id: string): void {
    this.sessions.get(id)?.close?.();
  }

  ended(id: string): void {
    this.sessions.close(id);
  }

  sleepBegan(): void {
    this.sessions.sleepBegan();
  }

  dispose(): void {
    this.sessions.dispose();
  }
}
