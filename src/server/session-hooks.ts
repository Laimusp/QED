/**
 * Domain service for session publishing (`session` / `away`), hook ingestion (`POST /hook`),
 * and closing-turn lifecycle (`endClosedSession`, T-157, T-162, T-264, T-378, T-427).
 */
import {
  END_REASON_TASK_CLOSED,
  agentOf,
  isDrivenAgent,
  isIdleAsleep,
  type AwaySession,
  type HookIngest,
  type SessionClosing,
  type SessionInfo,
} from '../shared/api.js';
import { taskRef } from '../shared/labels.js';
import { LIMIT_ERROR, hasSessionCrons, inputOriginOf, type Task } from '../shared/schema.js';
import type { AgentRegistry } from './agent/driver.js';
import {
  RELEASE_TURN,
  closedSessionExitDelayMs,
  closingRunsIn,
  type PtyMeta,
  type SessionHooksContext,
} from './app-context.js';
import type { MessageOriginals } from './chat/delivery.js';
import type { ChatHub } from './chat/hub.js';
import type { ChatInput } from './chat/input.js';
import { CHAT_TITLE_RECHECK_MS, type ChatInteractionService } from './chat/interactions.js';
import type { HelperRegistry } from './helpers/registry.js';
import { isCompaction } from './hooks.js';
import type { IdleWakeCoordinator } from './idle-wake.js';
import type { LimitSleepCoordinator } from './limit-sleep.js';
import type { LimitsService } from './limits.js';
import type { QedMcpBridge } from './mcp/server.js';
import type { PeerChatManager } from './peer-chat.js';
import type { PresenceService } from './presence/service.js';
import type { ServerRestart } from './restart.js';
import type { ReviewService } from './review-service.js';
import { CONTINUING_END_REASONS, loadTask, mainRootOf, sameRoot } from './state.js';
import type { SubagentBridge } from './subagent-bridge.js';
import type { SubagentManager } from './subagent.js';

export interface SessionHooksHost {
  limits: () => LimitsService;
  limitSleep: () => LimitSleepCoordinator;
  helpers: () => HelperRegistry;
  chat: () => ChatHub;
  input: () => ChatInput;
  originals: () => MessageOriginals;
  agents: () => AgentRegistry;
  subagents: () => SubagentManager;
  subagentBridge: () => SubagentBridge;
  peerChat: () => PeerChatManager;
  mcp: () => QedMcpBridge;
  reviews: () => ReviewService;
  presence: () => PresenceService;
  idleWake: () => IdleWakeCoordinator;
  chatInteractions: () => ChatInteractionService;
  serverRestart: () => ServerRestart | null;
  sessionTask: (info: Pick<SessionInfo, 'session_id' | 'task'>) => Task | null;
  awayOf: (info: SessionInfo, root: string) => AwaySession;
  ensureAwayClosePoll: () => void;
  releaseHolds: (root: string | null | undefined, id: string) => boolean;
  closeRequested: (root: string, task: string) => boolean;
  hasRunningSubagents: (sid: string) => boolean;
  hasMoveTimer: (id: string) => boolean;
  pokeMove: (id: string) => void;
  persistSession: (info: SessionInfo) => void;
  ptyMeta: (id: string) => PtyMeta;
  deleteResuming: (id: string) => void;
  consumeIdleChatOnHook: (info: SessionInfo, event: HookIngest['event']) => void;
  refreshChatTitle: (info: SessionInfo, delayMs?: number) => void;
}

export class SessionHooksService {
  /** tab session id → status of its task when the person's last message arrived: tells «closed in this turn» */
  private readonly turnStartStatus = new Map<string, string>();
  /**
   * sessions whose last Stop left a closing running in the background (`qed done` among `background_tasks`): the session
   * is not ended under it — its result comes back to the session as a task notification (T-157, T-162)
   */
  private readonly closingInBackground = new Set<string>();
  private readonly stoppedClosingTurns = new Map<string, symbol>();
  private readonly pendingClosedExits = new Set<string>();
  private readonly closedExitTimers = new Map<string, NodeJS.Timeout>();

  constructor(
    private readonly ctx: SessionHooksContext,
    private readonly host: SessionHooksHost,
  ) {}

  /**
   * A session changed: the open project's goes as `session`, a terminal of another project as `away` (T-030) — the board
   * counts it in «Ждут тебя» and «(N) QED» without mixing it into its cards (task ids repeat across projects). A session
   * of another project the server did not open (none is kept: `dropUnowned`) goes nowhere.
   */
  publish(info: SessionInfo): void {
    const id = info.session_id;
    if (info.parent_session) {
      this.host.chatInteractions().trackNeeds(info);
      this.host.subagents().onSessionChanged(info);
      if (this.ctx.sessions.belongs(id)) this.ctx.broadcast({ type: 'session', session: this.host.subagents().sessionView(info) });
      if (info.state === 'running' || info.state === 'background') this.host.limitSleep().sleepOf(agentOf(info))?.checkLoad();
      return;
    }
    const wasBg = info.state === 'background';
    if (this.host.subagentBridge().applySubagentOverlay(info) && this.ctx.sessions.isOwned(id)) this.host.persistSession(info);
    if (info.state !== 'background' && info.background_kinds) delete info.background_kinds;
    this.syncClosing(info);
    this.syncReview(info);
    this.host.chatInteractions().trackNeeds(info);
    if (this.ctx.sessions.belongs(id)) this.ctx.broadcast({ type: 'session', session: info });
    else if (this.ctx.sessions.isOwned(id)) {
      const root = this.ctx.sessions.rootOf(id);
      if (root) {
        this.ctx.broadcast({ type: 'away', session: this.host.awayOf(info, root) });
        this.host.ensureAwayClosePoll();
      }
    }
    if (wasBg && info.state === 'waiting' && info.task) {
      const root = this.ctx.sessions.rootOf(id) ?? this.ctx.root;
      if (root) this.host.reviews().onTurnEnded(root, info.task, id, info, true);
    }
    if (wasBg && info.state === 'waiting' && !info.parent_session) {
      this.host.peerChat().onTargetTurnEnded(id, { status: 'completed', answer: info.last_message });
      this.host.peerChat().onWatcherIdleForWake(id);
    }
    if (!info.parent_session && info.state === 'needs_input') {
      this.host.peerChat().onTargetNeedsInput(id, info.permission?.title || info.last_ask);
    } else if (!info.parent_session && info.state === 'limit') {
      this.host.peerChat().onTargetLimitSleep(id, info.asleep);
    }
    if (info.move || this.host.hasMoveTimer(id)) this.host.pokeMove(id);
    if (this.host.chatInteractions().hasPendingChatClose(id)) this.host.chatInteractions().pokeChatClose(id);
    if (info.state === 'running' || info.state === 'background') this.host.limitSleep().sleepOf(agentOf(info))?.checkLoad();
    this.host.presence().onSessionStateChanged({
      info,
      repoRoot: this.ctx.sessions.rootOf(id) ?? null,
      hasSchedule: this.host.idleWake().hasSessionCron(id),
    });
    this.host.helpers().mainAgentChanged(true);
  }

  hasOpenInteractiveAsk(info: SessionInfo): boolean {
    const id = info.session_id;
    return this.host.chat().asks.ofSession(id).length > 0 || this.host.agents().of(info)?.hasOpenAsk?.(id) === true;
  }

  /** Runtime-only closing-turn state for `SessionInfo.closing` (T-378); never persisted to disk. */
  closingOf(info: Pick<SessionInfo, 'session_id' | 'task' | 'parent_session'>): SessionClosing | undefined {
    if (info.parent_session || !info.task) return undefined;
    const id = info.session_id;
    if (this.closingInBackground.has(id)) return 'bg';
    if (this.stoppedClosingTurns.has(id)) return 'turn';
    const start = this.turnStartStatus.get(id);
    if (start === 'doing' || start === RELEASE_TURN) return 'turn';
    return undefined;
  }

  syncClosing(info: SessionInfo): void {
    const closing = this.closingOf(info);
    if (closing) info.closing = closing;
    else delete info.closing;
  }

  taskReviewSession(root: string, task: string): SessionInfo | null {
    return this.ctx.sessions.liveForIn(root, task) ?? this.ctx.sessions.listAllIn(root).find((s) => s.task === task && isIdleAsleep(s)) ?? null;
  }

  syncReview(info: SessionInfo): void {
    if (info.parent_session || !info.task) {
      delete info.review;
      return;
    }
    const root = this.ctx.sessions.rootOf(info.session_id) ?? this.ctx.root;
    const rev = root ? this.host.reviews().stateOf(root, info.task) : undefined;
    if (rev) info.review = rev;
    else delete info.review;
  }

  maybeFireQueuedReview(sessionId: string, completed: boolean): void {
    const info = this.ctx.sessions.get(sessionId);
    if (!info || info.parent_session || !info.task) return;
    const root = this.ctx.sessions.rootOf(sessionId) ?? this.ctx.root;
    if (root) this.host.reviews().onTurnEnded(root, info.task, sessionId, info, completed);
  }

  /** `POST /hook`: a session seen for the first time is filed under the repo its cwd belongs to; another repo's → ignored. */
  ingestHook(ingest: HookIngest): SessionInfo | null {
    const id = ingest.session_id;
    // the limits panel learns a stop on the limit at once, whatever project the session is of: the limit is the login's,
    // and the numbers on hand are older than that stop (T-100)
    // a session of a driven agent or third-party model provider spends its own limits, not Claude's subscription
    const ownerId =
      typeof ingest.qed_session === 'string' && ingest.qed_session && this.ctx.sessions.isOwned(ingest.qed_session)
        ? ingest.qed_session
        : this.ctx.sessions.resolve(ingest.session_id);
    const driven = isDrivenAgent(this.ctx.sessions.get(ownerId)?.agent);
    if (driven || this.host.limitSleep().onProvider(ownerId)) {
      /* the agent's or provider's own limits, not Claude's */
    } else if (ingest.event === 'stop-failure' && ingest.payload.error === LIMIT_ERROR) this.host.limits().noteLimitHit();
    else if (ingest.event === 'stop') this.host.limits().noteTurnEnded();
    // the pty's claude continues under a new session id (/clear, /resume): keep it on the same terminal tab
    const isSubagentHook = ingest.payload.qed_subagent === true;
    const owner = typeof ingest.qed_session === 'string' ? ingest.qed_session : '';
    if (
      owner &&
      owner !== id &&
      this.ctx.sessions.isOwned(owner) &&
      !this.ctx.sessions.isOwned(id) &&
      (!isSubagentHook || !!this.ctx.sessions.get(owner)?.parent_session) &&
      this.ctx.sessions.alias(id, owner)
    )
      this.ctx.log(`сессия ${owner}: новый идентификатор ${id} (после /clear или /resume) — тот же терминал`);
    // a child subagent hook (QED_SUBAGENT=1, T-297) must never create or resurrect an orphan top-level session
    if (isSubagentHook && !this.ctx.sessions.get(id)?.parent_session) return null;
    let root: string | null | undefined;
    if (!this.ctx.sessions.has(id)) {
      root = mainRootOf(ingest.cwd) ?? this.ctx.root;
      if (this.ctx.root && root && !sameRoot(root, this.ctx.root)) {
        this.ctx.log(`обработчик ${ingest.event} ${id}: сессия проекта ${root}, а открыт ${this.ctx.root} — пропущено`);
        return null;
      }
    }
    const info = this.ctx.sessions.applyHook(ingest, root);
    if (!info) return null;
    const hookOrigin = inputOriginOf(ingest.payload);
    // a turn or a conversation begins: an interruption the journal brings later but from before it is history
    if (ingest.event === 'user-prompt-submit' || ingest.event === 'session-start') {
      // Claude Code took the conversation it was to go on with
      this.host.deleteResuming(id);
      if (ingest.event === 'session-start') {
        this.host.idleWake().signalClaudeReady(info.session_id);
        if (ingest.payload.source === 'clear') this.host.idleWake().setSessionCron(info.session_id, false);
      }
      // a compaction begins neither (T-119): an Esc just before it still stopped the turn
      if (!isCompaction(ingest.event, ingest.payload)) {
        this.host.chatInteractions().noteTurnStarted(info.session_id);
        // a message the chat sent reached Claude Code: on Enter, a message put in its queue too
        if (ingest.event === 'user-prompt-submit') {
          const matched = this.host.input().delivered(info.session_id, typeof ingest.payload.prompt === 'string' ? ingest.payload.prompt : undefined);
          if (!matched && !driven && hookOrigin === 'human') {
            this.host.mcp().confirmUserInput(info.session_id);
          }
        }
      }
    }
    // T-312: track Claude Code session_crons across Esc / StopFailure and update idle activity clock
    if (ingest.event === 'stop') {
      this.host.idleWake().setSessionCron(info.session_id, hasSessionCrons(ingest.payload));
    } else if (ingest.event === 'session-end') {
      this.host.idleWake().setSessionCron(info.session_id, false);
    }
    const isIdleNotice = ingest.event === 'notification' && ingest.payload.notification_type === 'idle_prompt';
    if (ingest.event !== 'session-end' && !isIdleNotice) {
      const cancelSleep = ingest.event === 'user-prompt-submit' || ingest.event === 'stop' || ingest.event === 'session-start';
      this.host.idleWake().noteActivity(info.session_id, { cancelSleep });
    }
    // the chat learns the journal the conversation is in (after /clear — another one) and the end of a turn
    this.ctx.withChat('обработчик', () => this.host.chat().hookEvent(info.session_id, ingest.event, ingest.payload));
    // the hook says «running» on SessionStart — right when a first message starts the work; a chat opened without one
    // sits at the prompt waiting for the question
    this.host.consumeIdleChatOnHook(info, ingest.event);
    if (!info.parent_session) {
      this.host.subagentBridge().onHookBackground(info, ingest.event, ingest.payload, isIdleNotice);
    }
    if (this.host.chatInteractions().hasPendingChatClose(info.session_id)) {
      const cancelByHook =
        (ingest.event === 'user-prompt-submit' && hookOrigin === 'human') ||
        ingest.event === 'stop-failure' ||
        (ingest.event === 'stop' && info.state === 'running') ||
        (ingest.event === 'session-start' && (ingest.payload.source === 'clear' || ingest.payload.source === 'resume')) ||
        (ingest.event === 'session-end' && typeof ingest.payload.reason === 'string' && CONTINUING_END_REASONS.has(ingest.payload.reason));
      if (cancelByHook) this.host.chatInteractions().cancelChatClose(info.session_id, { force: true });
    }
    // Update closing-turn state BEFORE `this.publish(info)` so WS `session`/`away` carries the fresh `closing` marker
    // immediately on Stop/prompt transitions (T-378).
    let tryEndClosed = false;
    if (!info.parent_session) {
      if (info.task && ingest.event === 'user-prompt-submit') {
        this.stoppedClosingTurns.delete(info.session_id);
        if (hookOrigin === 'human') {
          this.ctx.withChat('запрос закрытия с перезапуском', () => this.host.serverRestart()?.heard(info.session_id, ingest.payload.prompt));
        }
        // a closed task whose release is going or failed, or whose branch waits for its session (a conflict, failed checks):
        // this turn may be the one that merges and releases it — then it ends too
        const t = this.host.sessionTask(info);
        const of = this.ctx.sessions.rootOf(info.session_id);
        const held = t?.status === 'done' && (t.merge !== 'none' || (of && this.host.closeRequested(of, t.id)) || this.host.releaseHolds(of, t.id));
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
      if (info.task && (ingest.event === 'stop' || ingest.event === 'stop-failure') && this.ctx.sessions.isOwned(info.session_id)) {
        const start = this.turnStartStatus.get(info.session_id);
        const of = this.ctx.sessions.rootOf(info.session_id);
        if ((start === 'doing' || start === RELEASE_TURN) && of &&
          (this.host.closeRequested(of, info.task) || this.host.sessionTask(info)?.status === 'done')) {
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
    this.host.presence().onSessionHook({
      info,
      event: ingest.event,
      payload: ingest.payload,
      repoRoot: this.ctx.sessions.rootOf(info.session_id) ?? null,
      hasSessionCrons: this.host.idleWake().hasSessionCron(info.session_id) || hasSessionCrons(ingest.payload),
      isTaskNotification: hookOrigin === 'task_notification',
    });
    if (info.parent_session) {
      this.host.subagents().onHook(info, ingest.event, ingest.payload);
      return info;
    }
    if (ingest.event === 'user-prompt-submit') {
      this.host.peerChat().onTargetTurnStarted(info.session_id);
      if (hookOrigin === 'human') {
        this.host.subagents().onParentHumanTurnStarted(info.session_id);
        const promptText = typeof ingest.payload.prompt === 'string' ? ingest.payload.prompt : '';
        if (promptText.trim()) this.host.peerChat().onHumanMessage(info.session_id, promptText);
      }
    }
    if (!info.task) {
      if (ingest.event === 'user-prompt-submit') {
        const rawWords = typeof ingest.payload.prompt === 'string' ? ingest.payload.prompt.trim() : '';
        const words = rawWords ? this.host.originals().resolveRawText(info.session_id, rawWords).trim() : '';
        if (words && !words.startsWith('/') && hookOrigin === 'human') void this.host.chatInteractions().nameChat(info, words);
        this.host.refreshChatTitle(info, CHAT_TITLE_RECHECK_MS);
      } else if (ingest.event === 'stop' || ingest.event === 'session-start' || ingest.event === 'session-end') {
        this.host.refreshChatTitle(info);
      }
    }
    if (
      (ingest.event === 'stop' || ingest.event === 'stop-failure') &&
      info.state !== 'running' &&
      !this.closingInBackground.has(info.session_id)
    ) {
      this.ctx.withChat('итог закрытия с перезапуском', () => this.host.serverRestart()?.turnEnded(info.session_id));
    }
    if (tryEndClosed) this.endClosedSession(info);
    // live review ordered while Claude Code worked starts automatically once the turn completes (T-395)
    if (ingest.event === 'stop' && info.task && !this.host.agents().of(info)) {
      const of = this.ctx.sessions.rootOf(info.session_id) ?? this.ctx.root;
      if (of) this.host.reviews().onTurnEnded(of, info.task, info.session_id, info, true);
    }
    if ((ingest.event === 'stop' || ingest.event === 'stop-failure') && !this.host.agents().of(info)) {
      if (ingest.event === 'stop') {
        const lastMsg = typeof ingest.payload.last_assistant_message === 'string' ? ingest.payload.last_assistant_message : info.last_message;
        this.host.peerChat().onTargetTurnEnded(info.session_id, { status: 'completed', answer: lastMsg });
      } else {
        const err = typeof ingest.payload.error === 'string' ? ingest.payload.error : 'сбой хода';
        if (info.state === 'limit') this.host.peerChat().onTargetLimitSleep(info.session_id, info.asleep);
        else this.host.peerChat().onTargetTurnEnded(info.session_id, { status: 'failed', error: err });
      }
      if (info.state === 'waiting') this.host.peerChat().onWatcherIdleForWake(info.session_id);
    }
    if (info.task && this.ctx.sessions.isOwned(info.session_id) &&
      ['user-prompt-submit', 'stop', 'stop-failure', 'session-end'].includes(ingest.event))
      this.ctx.pty.setMeta?.(info.session_id, this.host.ptyMeta(info.session_id));
    return info;
  }

  /** Only the session that worked on the closing turn can end. Its Stop survives the wait for the main
   * checkout, the close request and release. A new prompt invalidates even a git check already in flight. */
  endClosedSession(info: SessionInfo): void {
    const id = info.session_id;
    const root = this.ctx.sessions.rootOf(id);
    const task = info.task;
    const turn = this.stoppedClosingTurns.get(id);
    if (!turn || !task || !root || this.pendingClosedExits.has(id)) return;
    const ready = () => {
      if (this.ctx.stopping || turn !== this.stoppedClosingTurns.get(id)
        || !this.ctx.pty.isLive(id) || this.ctx.sessions.get(id) !== info || !['waiting', 'background', 'limit'].includes(info.state)
        || this.host.hasRunningSubagents(id)
        || this.host.agents().of(info)?.busy(id) || this.host.input().busy(id)) return false;
      const main = loadTask(root, task, []);
      return main?.status === 'done' && main.merge === 'none' && !this.host.closeRequested(root, task) && !this.host.releaseHolds(root, task);
    };
    if (!ready()) return;
    this.pendingClosedExits.add(id);
    const timer = setTimeout(async () => {
      if (this.closedExitTimers.get(id) === timer) this.closedExitTimers.delete(id);
      try {
        if (!ready()) return;
        const r = await this.ctx.runner.run(['session-finish', task, '--json', '--repo', root], { cwd: root });
        if (r.code !== 0 || JSON.parse(r.stdout).settled !== true || !ready()) return;
        this.ctx.sessions.endAs(id, END_REASON_TASK_CLOSED);
        const driver = this.host.agents().of(info);
        driver?.prepareClose?.(id);
        if (driver ? this.ctx.pty.kill(id) : this.ctx.pty.write(id, '/exit\r')) {
          this.turnStartStatus.delete(id);
          this.stoppedClosingTurns.delete(id);
          this.ctx.log(`сессия ${id}: задача ${taskRef(task, loadTask(root, task, [])?.title)} закрыта — QED закрыл её сессию`);
        } else this.ctx.sessions.keepRunning(id);
      } catch (e) {
        this.ctx.log(`сессия ${id}: не удалось проверить закрытие — ${(e as Error).message}`);
      } finally {
        this.pendingClosedExits.delete(id);
      }
    }, closedSessionExitDelayMs());
    timer.unref?.();
    this.closedExitTimers.set(id, timer);
  }

  checkStoppedClosingTurns(): void {
    for (const id of this.stoppedClosingTurns.keys()) {
      const s = this.ctx.sessions.get(id);
      if (s) this.endClosedSession(s);
    }
  }

  closingPtyMeta(id: string): 'turn' | 'stopped' | undefined {
    if (this.stoppedClosingTurns.has(id)) return 'stopped';
    const start = this.turnStartStatus.get(id);
    if (start === 'doing' || start === RELEASE_TURN) return 'turn';
    return undefined;
  }

  restoreClosingPtyMeta(id: string, info: SessionInfo, closing: 'turn' | 'stopped'): void {
    this.turnStartStatus.set(id, RELEASE_TURN);
    if (closing === 'stopped') {
      this.stoppedClosingTurns.set(id, Symbol());
      this.endClosedSession(info);
    }
  }

  isInClosingTransition(id: string): boolean {
    return this.pendingClosedExits.has(id) || this.closingInBackground.has(id) || this.stoppedClosingTurns.has(id);
  }

  pendingClosedExitCount(): number {
    return this.pendingClosedExits.size;
  }

  onPtyExit(id: string): void {
    this.stoppedClosingTurns.delete(id);
    this.turnStartStatus.delete(id);
    this.closingInBackground.delete(id);
  }

  onSessionRemoved(id: string): void {
    const closedTimer = this.closedExitTimers.get(id);
    if (closedTimer) {
      clearTimeout(closedTimer);
      this.closedExitTimers.delete(id);
      this.pendingClosedExits.delete(id);
    }
    this.stoppedClosingTurns.delete(id);
    this.turnStartStatus.delete(id);
    this.closingInBackground.delete(id);
  }

  clearClosedExitTimers(): void {
    for (const t of this.closedExitTimers.values()) clearTimeout(t);
    this.closedExitTimers.clear();
    this.pendingClosedExits.clear();
  }

  clearTurnState(): void {
    this.stoppedClosingTurns.clear();
    this.turnStartStatus.clear();
    this.closingInBackground.clear();
  }
}
