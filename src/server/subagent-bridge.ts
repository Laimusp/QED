/**
 * Bridges `App` with the subagent tree overlay (`waiting` <-> `background`), role prompts,
 * home-directory write guards, board-subagent priority blocking, and child hook policies
 * (T-153, T-293, T-313, T-337, T-367, T-373, T-376, T-391).
 */
import path from 'node:path';
import {
  AGY_BOARD_SUBAGENT_DENY_REASON,
  BOARD_SUBAGENT_DEPTH_DENY_REASON,
  CLAUDE_BOARD_SUBAGENT_DENY_REASON,
  SUBAGENT_DEPTH_MAX,
  agentOf,
  isAgyBuiltinSubagentException,
  isClaudeBuiltinSubagentException,
  profileLayoutSwitch,
  profileSendMode,
  profileUsesBackgroundPrompt,
  type BoardSettings,
  type HookEvent,
  type ModelProfile,
  type ServerMessage,
  type SessionInfo,
  type SubagentCallDeliveryRequest,
  type SubagentCallDeliveryResponse,
} from '../shared/api.js';
import { asksPerson } from '../shared/asks.js';
import { BACKGROUND_PEER } from '../shared/labels.js';
import {
  buildHomeGuardContext,
  checkClaudeToolWrite,
  isHomeGuardEnabled,
  resolveStorageDirs,
  type HomeGuardContext,
  type ResolvedStorageDirs,
} from '../shared/homeguard.js';
import { rolesContext, type SessionChoice } from '../shared/roles.js';
import { awaitedWork, type SessionFile } from '../shared/schema.js';
import { profileFile, profilesDir, providerNameOf, readProfiles, readProviderModelProfiles, readRoles } from '../shared/settings.js';
import { LET_GO, permissionAllowedBody, type HookAnswer } from './chat/asks.js';
import { fileReferencePrompt, isChatCommand, ruToEnLayout, type ChatMessageFiles, type MessageOriginals } from './chat/delivery.js';
import { isLiveState } from './graph.js';
import { isCompaction } from './hooks.js';
import type { PeerChatManager } from './peer-chat.js';
import type { ProjectPrefsStore } from './projects.js';
import type { ProvidersService } from './providers/service.js';
import type { PtyBackend } from './pty.js';
import { canAutoAllowReadOnlyClaudePermission, isReadOnlyClaudeTool } from './readonly-policy.js';
import { readSettings } from './settings.js';
import type { SessionRegistry } from './state.js';
import type { SubagentManager } from './subagent.js';
import { subagentAnswer, subagentStartType } from './subagents.js';

/** `session_id` of a hook's input: Claude Code's id of the session ('' — none). */
export function claudeSessionOf(body: unknown): string {
  const v = body && typeof body === 'object' ? (body as { session_id?: unknown }).session_id : undefined;
  return typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v) ? v : '';
}

export interface SubagentBridgeHost {
  settingsFile: string;
  recentFile: string;
  projects: ProjectPrefsStore;
  sessions: SessionRegistry;
  pty: PtyBackend;
  providers: ProvidersService;
  originals: MessageOriginals;
  messageFiles: ChatMessageFiles;
  log: (line: string) => void;
  isStopping: () => boolean;
  subagents: () => SubagentManager;
  peerChat: () => PeerChatManager;
  hasOpenInteractiveAsk: (info: SessionInfo) => boolean;
  activeProfileOf: (info: SessionInfo | undefined) => ModelProfile | null;
  persistSession: (info: SessionInfo) => void;
  publish: (info: SessionInfo) => void;
  broadcast: (msg: ServerMessage) => void;
}

export class SubagentBridge {
  /** engine-reported background kinds of each parent session without QED live child subagent overlay (T-337) */
  private readonly ownBackground = new Map<string, string[]>();
  /** parent sessions currently held in `background` (or overlaid with `'subagent'`) due to running QED child subagents (T-337) */
  private readonly subagentHeldBg = new Set<string>();

  constructor(private readonly host: SubagentBridgeHost) {}

  /** Background kinds reported by the engine itself (without QED's child subagent overlay, T-273, T-337). */
  effectiveBackgroundKinds(info: SessionInfo): readonly string[] | undefined {
    return this.subagentHeldBg.has(info.session_id) ? this.ownBackground.get(info.session_id) : info.background_kinds;
  }

  /** Serialized overlay backup written into `PtyMeta.heldBackground` across server restarts (T-337). */
  keptHeldBackground(id: string): string[] | null | undefined {
    if (!this.subagentHeldBg.has(id)) return undefined;
    return this.ownBackground.get(id) ?? null;
  }

  /** Restores persisted `PtyMeta.heldBackground` when adopting a live parent PTY after restart. */
  restoreHeldBackground(id: string, heldBackground: string[] | null): void {
    this.subagentHeldBg.add(id);
    if (heldBackground) this.ownBackground.set(id, heldBackground);
  }

  clearOwnBackground(id: string): void {
    this.ownBackground.delete(id);
  }

  clearSession(id: string): void {
    this.ownBackground.delete(id);
    this.subagentHeldBg.delete(id);
  }

  clearAll(): void {
    this.ownBackground.clear();
    this.subagentHeldBg.clear();
  }

  recordOwnBackground(info: SessionInfo): void {
    const id = info.session_id;
    if (info.parent_session) return;
    if (info.state === 'background') this.ownBackground.set(id, info.background_kinds?.length ? [...info.background_kinds] : []);
    else this.ownBackground.delete(id);
  }

  /** Updates engine background tracking when a driven agent session reports a state change (`AgentHost.changed`). */
  onDrivenSessionChanged(info: SessionInfo): void {
    if (info.parent_session) return;
    if (info.state === 'background' && !this.subagentHeldBg.has(info.session_id)) this.recordOwnBackground(info);
    else if (info.state !== 'background' && info.state !== 'needs_input' && !this.host.hasOpenInteractiveAsk(info)) {
      this.ownBackground.delete(info.session_id);
    }
    this.applySubagentOverlay(info);
    if (info.state !== 'background' && info.background_kinds) delete info.background_kinds;
  }

  /** Updates engine background tracking when a watched session file on disk changes (`onWatch` session case). */
  onWatchedSessionFile(info: SessionInfo, file: SessionFile): void {
    if (info.parent_session) return;
    if (info.state === 'background') {
      if (this.subagentHeldBg.has(info.session_id)) {
        const diskOwn = awaitedWork({ background_tasks: file.background_tasks });
        if (diskOwn.length) this.ownBackground.set(info.session_id, diskOwn);
        else this.ownBackground.delete(info.session_id);
      } else {
        this.recordOwnBackground(info);
      }
    } else if (info.state !== 'needs_input') {
      this.ownBackground.delete(info.session_id);
    }
  }

  /** Updates engine background tracking when a Claude hook arrives (`ingestHook`). */
  onHookBackground(info: SessionInfo, event: HookEvent, payload: Record<string, unknown>, isIdleNotice: boolean): void {
    if (info.parent_session) return;
    if (event === 'stop') this.recordOwnBackground(info);
    else if (
      event === 'user-prompt-submit' ||
      event === 'stop-failure' ||
      event === 'session-end' ||
      (event === 'session-start' && !isCompaction(event, payload))
    ) {
      this.ownBackground.delete(info.session_id);
    } else if (
      isIdleNotice &&
      this.host.sessions.isOwned(info.session_id) &&
      info.state === 'background' &&
      !this.ownBackground.has(info.session_id) &&
      (this.host.subagents().runningCount(info.session_id) === 0 || this.host.subagents().needsInputCount(info.session_id) > 0)
    ) {
      // Guard against an in-flight `idle_prompt` hook reading a stale subagent-held `background` file right as the child ended
      info.state = 'waiting';
      delete info.background_kinds;
    }
  }

  /** Reconciles parent background ownership across adopted live sessions after server restart (`adoptPtys`). */
  reconcileAdoptedBackground(adoptedDiskOwn: ReadonlyMap<string, string[] | null>): void {
    const parentsWithRunningChild = new Set<string>();
    for (const s of this.host.sessions.liveEverywhere()) {
      if (
        s.parent_session &&
        this.host.pty.isLive(s.parent_session) &&
        (s.state === 'starting' || s.state === 'running' || s.state === 'background')
      ) {
        parentsWithRunningChild.add(s.parent_session);
      }
    }
    for (const s of this.host.sessions.liveEverywhere()) {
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
  }

  /**
   * Overlays running QED child subagents and pending event-driven mailbox wakes onto a parent session's `waiting`/`background` state (T-337, T-391):
   * keeps the parent in `background` («ждёт субагентов») while any direct QED child subagent is running OR a wake batch
   * is queued/delivering (eliminates false «ждёт тебя» pushes and early second-opinion starts in the gap before wake),
   * and restores its own state once done.
   */
  applySubagentOverlay(info: SessionInfo): boolean {
    const id = info.session_id;
    if (info.parent_session) return false;
    const stopping = this.host.isStopping();
    const subagents = this.host.subagents();
    const peerChat = this.host.peerChat();
    const subagentRunning = !stopping && (subagents.runningCount(id) > 0 || subagents.hasPendingWake(id));
    const peerWaiting =
      !stopping && (peerChat.hasPendingWake(id) || (peerChat.activeWatchCount(id) > 0 && !asksPerson(info.last_ask)));
    const childNeeds = !stopping && subagents.needsInputCount(id) > 0;
    const interactive = this.host.hasOpenInteractiveAsk(info);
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
    const owner = this.host.sessions.resolve(parentId);
    const info = this.host.sessions.get(owner);
    if (!info || this.host.isStopping() || !isLiveState(info.state)) return;
    if (info.parent_session) {
      if (info.state === 'waiting' && this.host.sessions.belongs(owner)) {
        this.host.broadcast({ type: 'session', session: this.host.subagents().sessionView(info) });
      }
      return;
    }
    if (this.host.sessions.isOwned(owner) && (info.exit_code !== undefined || !this.host.pty.isLive(owner))) return;
    const changed = this.applySubagentOverlay(info);
    if (!changed) return;
    if (this.host.sessions.isOwned(owner)) this.host.persistSession(info);
    this.host.publish(info);
  }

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
      const profiles = [...readProfiles(this.host.settingsFile), ...readProviderModelProfiles(this.host.settingsFile)];
      const text = rolesContext(
        readRoles(this.host.settingsFile),
        choice,
        profiles,
        providerNameOf(this.host.settingsFile),
        readSettings(this.host.settingsFile),
      ).text;
      return text || undefined;
    } catch (e) {
      this.host.log(`сессия ${info.session_id}: роли агентов не прочитаны: ${(e as Error).message}`);
      return undefined;
    }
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
    if (readSettings(this.host.settingsFile).board_subagents === false) return null;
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
  storageDirs(settings: BoardSettings = readSettings(this.host.settingsFile)): ResolvedStorageDirs {
    return resolveStorageDirs(settings, {
      qedHomeDir: path.dirname(this.host.settingsFile),
      projectsFile: this.host.projects.file,
      recentFile: this.host.recentFile,
    });
  }

  /** Active home-root/system write guard context, or `null` when disabled via setting or `QED_ALLOW_HOME_WRITE=1` (T-376). */
  homeGuardContext(cwd?: string, settings: BoardSettings = readSettings(this.host.settingsFile)): HomeGuardContext | null {
    if (!isHomeGuardEnabled(settings, process.env)) return null;
    return buildHomeGuardContext(settings, {
      qedHomeDir: path.dirname(this.host.settingsFile),
      projectsFile: this.host.projects.file,
      recentFile: this.host.recentFile,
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
      const owner = this.host.sessions.resolve(raw);
      const found = this.host.sessions.get(owner);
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
      const owner = this.host.sessions.resolve(raw);
      const found = this.host.sessions.get(owner);
      if (found) {
        info = found;
        break;
      }
    }
    if (!info) return null;
    const input =
      b.tool_input && typeof b.tool_input === 'object' && !Array.isArray(b.tool_input)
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
   * Records readable originals in `originals` (RAM + disk) when transformed.
   */
  async prepareSubagentCall(header: string | undefined, raw: unknown): Promise<SubagentCallDeliveryResponse> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { transformed: false, text: '' };
    const body = raw as Partial<SubagentCallDeliveryRequest>;
    const text = typeof body.text === 'string' ? body.text : '';
    const original = typeof body.original === 'string' && body.original ? body.original : text;
    if (!header) return { transformed: false, text };
    const owner = this.host.sessions.resolve(header);
    const info = this.host.sessions.get(owner);
    if (!info) return { transformed: false, text };
    // Read-only children are denied subagent tools by readonly hooks; never write orphan temp files or originals.
    if (this.host.subagents().isReadOnly(owner)) return { transformed: false, text };
    const denyReason = this.boardSubagentDenial(
      info,
      body.engine,
      typeof body.tool === 'string' ? body.tool.trim() : undefined,
      typeof body.subagent_type === 'string' ? body.subagent_type.trim() : undefined,
    );
    if (denyReason) return { transformed: false, text, deny: true, reason: denyReason };
    if (!text.trim() || isChatCommand(original)) return { transformed: false, text };
    const prof = this.host.activeProfileOf(info);
    if (!prof) return { transformed: false, text };
    const layout = profileLayoutSwitch(prof);
    const viaFile = profileSendMode(prof) === 'file';
    if (!layout && !viaFile) return { transformed: false, text };

    const layoutBody = layout ? ruToEnLayout(text) : text;
    const nonSelfNote =
      'Note: Cyrillic text below is typed on an English QWERTY keyboard layout (Russian JCUKEN keys mapped to Latin QWERTY). Decode it mentally and follow the task.';
    const hasBgPrompt = profileUsesBackgroundPrompt(prof) && !this.host.subagents().isNoPrompt(owner);
    const needLayoutNote = layout && layoutBody !== text && (body.external_system_prompt === true || !hasBgPrompt);
    const effectiveBody = needLayoutNote ? `${nonSelfNote}\n\n${layoutBody}` : layoutBody;
    let filePath: string | undefined;
    let sent = effectiveBody;
    if (viaFile) {
      const cwd = info.cwd || (typeof body.cwd === 'string' ? body.cwd.trim() : '');
      filePath = await this.host.messageFiles.save(cwd, owner, effectiveBody);
      sent = fileReferencePrompt(filePath);
    }
    if (sent === text) return { transformed: false, text };
    this.host.originals.record(owner, sent, original, new Date().toISOString(), filePath);
    return { transformed: true, text: sent, ...(filePath ? { file: filePath } : {}) };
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
      const owner = this.host.sessions.resolve(raw);
      if (this.host.sessions.get(owner)?.parent_session) {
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

    const subagents = this.host.subagents();
    const accessLevel = subagents.accessLevelOf(childId);
    if (accessLevel !== 'full') {
      const cwd = this.host.sessions.get(childId)?.cwd ?? '';
      if (event === 'PreToolUse') {
        if (tool === 'AskUserQuestion') return null;
        const verdict = isReadOnlyClaudeTool(b, { accessLevel, cwd, checkReadPaths: true });
        return verdict.allow ? LET_GO : deny(verdict.reason);
      }
      if (event === 'PermissionRequest') {
        const verdict = isReadOnlyClaudeTool(b, { accessLevel, cwd });
        if (!verdict.allow) return deny(verdict.reason);
        if (canAutoAllowReadOnlyClaudePermission(b, { cwd, allowFull: subagents.canAutoAllowReadOnly(childId), accessLevel })) {
          return permissionAllowedBody();
        }
        return null;
      }
    }

    return null;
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
    const owner = named ? this.host.sessions.resolve(named) : undefined;
    if (owner && this.host.subagents().isNoPrompt(owner)) return LET_GO;
    const profile = owner ? this.host.sessions.get(owner)?.profile : undefined;
    const p = profile ? this.host.providers.findProfile(profile) : null;
    return subagentAnswer(type, p, p ? profileFile(profilesDir(this.host.settingsFile), p.id) : '');
  }
}
