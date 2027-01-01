/**
 * Domain service for PTY & session lifecycle: opening/locking task sessions, adopting live PTYs across
 * server restarts, PTY exit/spawn/pid handling, restarting/killing/resizing sessions, external session
 * file polling, deferred chat moves, agent panel rows, and worktree tidying after exit
 * (T-075, T-081, T-173, T-205, T-213, T-264, T-281, T-375, T-427).
 */
import path from 'node:path';
import {
  END_REASON_CHAT_CLOSED,
  END_REASON_IDLE,
  END_REASON_KILLED,
  END_REASON_TASK_CLOSED,
  agentOf,
  isIdleAsleep,
  type AgentsIngest,
  type CreateSessionRequest,
  type ErrorResponse,
  type HookIngest,
  type SessionInfo,
} from '../shared/api.js';
import { AGENT_LABEL, AGENT_WHO, CHAT_REF, taskRef } from '../shared/labels.js';
import { TASK_ID_RE, awaitedWork, nowIso, type SessionFile, type Task } from '../shared/schema.js';
import {
  findRepoRoot,
  listSessions,
  readSession,
  sessionsForTask,
  worktreePath,
  writeSession,
} from '../shared/store.js';
import type { AgentDriverCoordinator } from './agent/coordinator.js';
import type { AgentRegistry } from './agent/driver.js';
import { AgentRows } from './agents.js';
import { dropSubagentProfile, pruneServerProfiles, pruneSubagentProfiles } from './agy/profile.js';
import {
  ENDED_PTY_KEEP,
  RESTART_EXIT_MS,
  UNRESUMABLE_MAX,
  linkKey,
  parsePtyMeta,
  writeSessionFile,
  type PtyMeta,
  type SessionLifecycleContext,
} from './app-context.js';
import { ChatRefusal } from './chat/asks.js';
import type { ChatHub } from './chat/hub.js';
import { SEND_NOT_LIVE } from './chat/input.js';
import type { ChatInteractionService } from './chat/interactions.js';
import type { ChatMessagingService } from './chat/messaging.js';
import { journalFile } from './chat/paths.js';
import { keepRewindMark } from './chat/rewindmark.js';
import type { ChatNotesQueue } from './chatnotes.js';
import { SESSION_ID_RE } from './chats.js';
import { isLiveState } from './graph.js';
import { HttpError } from './http-error.js';
import type { IdleWakeCoordinator } from './idle-wake.js';
import type { IdleSleepService } from './idlesleep.js';
import type { LimitSleepCoordinator } from './limit-sleep.js';
import type { QedMcpBridge } from './mcp/server.js';
import { parseSessionLaunchInput } from './model-selection.js';
import type { PeerChatManager } from './peer-chat.js';
import type { PresenceService } from './presence/service.js';
import { pidLooksLikeSession } from './proc.js';
import type { ReviewService } from './review-service.js';
import { outputLines } from './runner.js';
import type { SessionHooksService } from './session-hooks.js';
import { takeSessionLock, takeSessionLockAsync, taskOpenLock } from './session-lock.js';
import { alreadyOpen, type OpenedSession } from './sessions.js';
import { readSettings } from './settings.js';
import {
  END_REASON_RESTART,
  END_REASON_SHUTDOWN,
  infoToFile,
  loadTask,
  mainRootOf,
  sameRoot,
  worktreeRoots,
} from './state.js';
import type { SubagentBridge } from './subagent-bridge.js';
import type { KeptSubagent, SubagentManager } from './subagent.js';
import { worktreeExists } from './worktree.js';

export interface SessionLifecycleHost {
  moveSettleMs: number;
  endedPtyReleaseMs: number;
  chat: () => ChatHub;
  chatNotes: () => ChatNotesQueue;
  agents: () => AgentRegistry;
  agentDrivers: () => AgentDriverCoordinator;
  subagents: () => SubagentManager;
  subagentBridge: () => SubagentBridge;
  peerChat: () => PeerChatManager;
  mcp: () => QedMcpBridge;
  reviews: () => ReviewService;
  presence: () => PresenceService;
  idleSleep: () => IdleSleepService;
  idleWake: () => IdleWakeCoordinator;
  chatInteractions: () => ChatInteractionService;
  chatMessaging: () => ChatMessagingService;
  limitSleep: () => LimitSleepCoordinator;
  sessionHooks: () => SessionHooksService;
  publish: (info: SessionInfo) => void;
  syncParentSubagentState: (parentId: string) => void;
  effectiveTask: (id: string) => Task | null;
  sessionTask: (info: Pick<SessionInfo, 'session_id' | 'task'>) => Task | null;
  broadcastTask: (task: Task, force?: boolean) => void;
  removeSessionOrder: (id: string) => void;
  watcherAddCheckout: (dir: string) => void;
  watcherDropCheckout: (dir: string) => void;
  refreshChatTitle: (info: SessionInfo, delayMs?: number) => void;
  doOpenSession: (req: CreateSessionRequest, root: string) => Promise<OpenedSession>;
  doGoMove: (id: string) => void;
}

export class SessionLifecycleService {
  /**
   * `POST /api/sessions` in flight per project and task (`linkKey`: task ids repeat across projects): a parallel request
   * for the same task joins it instead of spawning twice
   */
  private readonly opening = new Map<string, { promise: Promise<OpenedSession>; sig: string }>();
  private readonly openingWithoutPid = new Map<string, () => void>();
  private readonly removedWorktreeSessions = new Map<string, { root: string; info: SessionInfo }>();
  private readonly externalFiles = new Map<string, { root: string; checkout: string }>();
  private sessionTimer: NodeJS.Timeout | null = null;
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
  private readonly restarts = new Map<
    string,
    { timer: NodeJS.Timeout; run: () => Promise<void>; cancel: (err?: unknown) => void; markExited: () => void; isPreparing: () => boolean }
  >();
  /** deferred `setImmediate` + in-flight respawn callbacks (kept until `run()` settles so shutdown/kill cancels them, T-427) */
  private readonly pendingRestartRuns = new Map<
    string,
    { immediate: NodeJS.Immediate | null; cancel: (err?: unknown) => void; isPreparing: () => boolean }
  >();
  /** the same replacements as promises: a message of the chat sent meanwhile waits for the new Claude Code (T-152) */
  private readonly restartWaits = new Map<string, Promise<void>>();
  /**
   * task sessions answered before they were made (T-213, `CreateSessionRequest.background`): their worktree, `qed start`
   * and Claude Code are on their way. No pty and no session file yet — the folder may not be there; a terminal of a
   * board may attach (it gets the screen once Claude Code runs), a message of the chat waits for it (`restartWaits`)
   */
  private readonly starting = new Set<string>();
  /** chats whose move waits for Claude (T-205, `SessionInfo.move`) and has it waiting now: the timer that moves them */
  private readonly moveTimers = new Map<string, NodeJS.Timeout>();
  private readonly endedPtyTimers = new Map<string, NodeJS.Timeout>();
  private readonly profileDropTimers = new Map<string, NodeJS.Timeout>();
  private readonly moveSettleMs: number;
  private readonly endedPtyReleaseMs: number;
  /** rows of Claude Code's agents panel of each live pty (`qed hook agents`) and their silence timers */
  private readonly agentRows: AgentRows;

  constructor(
    private readonly ctx: SessionLifecycleContext,
    private readonly host: SessionLifecycleHost,
  ) {
    this.moveSettleMs = host.moveSettleMs;
    this.endedPtyReleaseMs = host.endedPtyReleaseMs;
    this.agentRows = new AgentRows(
      (id, rows) => this.onAgentRows(id, rows),
      undefined,
      (_id, running) => {
        if (running > 0) this.host.limitSleep().sleep.checkLoad();
      },
    );
  }

  /** Attaches PTY lifecycle listeners and starts periodic session checks; call once all services are constructed. */
  start(): void {
    this.ctx.pty.on('exit', (id, code) => this.onPtyExit(id, code));
    this.ctx.pty.on('pid', (id, pid) => this.onPtyPid(id, pid));
    this.ctx.pty.on('spawn-error', (id, message) => this.onPtySpawnError(id, message));
    this.sessionTimer = setInterval(() => this.checkSessions(), 20_000);
    this.sessionTimer.unref();
  }

  claudeRunningAgents(id: string): number {
    return this.agentRows.running(id);
  }

  hasMoveTimer(id: string): boolean {
    return this.moveTimers.has(id);
  }

  restartWaitOf(id: string): Promise<void> | undefined {
    return this.restartWaits.get(id);
  }

  hasOpeningOrRestartWaits(): boolean {
    return this.opening.size > 0 || this.restartWaits.size > 0;
  }

  clearExternalFiles(): void {
    this.externalFiles.clear();
  }

  /**
   * One live pty per task: a second request for a task whose session is being opened waits for it and gets 200. `repo`
   * of the request — the project of the task (`qed open` sends its folder's); absent — the open one.
   */
  openSession(req: CreateSessionRequest): Promise<OpenedSession> {
    const launchInput = parseSessionLaunchInput(req);
    const root = this.chatLoose(req) ? this.ctx.ensureLoose() : this.sessionProject(req);
    const task = req && typeof req.task === 'string' ? req.task : '';
    // a past chat continued from two boards at once: one Claude Code on its journal
    const resume = req && req.task === null && typeof req.resume === 'string' ? req.resume : '';
    const key = task ? linkKey(root, task) : resume ? linkKey(root, `chat:${resume.toLowerCase()}`) : '';
    const sig = JSON.stringify([req?.agent ?? null, launchInput?.model ?? null, launchInput?.provider ?? null, launchInput?.effort ?? null]);
    const inflight = key ? this.opening.get(key) : undefined;
    if (inflight) {
      return inflight.promise.then((r) => alreadyOpen(r.session, req.agent, Boolean(launchInput) && inflight.sig !== sig));
    }
    const p = TASK_ID_RE.test(task) ? this.openTaskLocked(req, root, task, Boolean(launchInput)) : this.host.doOpenSession(req, root);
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
    const own = this.ctx.sessions.listAllIn(root).find((s) => s.task === task && this.ctx.sessions.isOwned(s.session_id)
      && (this.ctx.pty.isLive(s.session_id) || this.starting.has(s.session_id)));
    if (own) return own;
    for (const dir of [root, worktreePath(root, task)]) {
      for (const file of sessionsForTask(dir, task)) {
        if (!file.pid || !isLiveState(file.state) || this.ctx.sessions.isOwned(file.session_id)) continue;
        this.applySessionFile(root, dir, file);
        const s = this.ctx.sessions.get(file.session_id);
        if (s && isLiveState(s.state) && s.pid === file.pid) return s;
      }
    }
    return this.ctx.sessions.listAllIn(root).find((s) => s.task === task && !this.ctx.sessions.isOwned(s.session_id)
      && isLiveState(s.state) && pidLooksLikeSession(s.pid));
  }

  private async openTaskLocked(req: CreateSessionRequest, root: string, task: string, hasOverrides = false): Promise<OpenedSession> {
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
      const r = await this.host.doOpenSession(req, root);
      if (r.status === 200) release();
      else {
        const { session_id: id } = r.session;
        const published = () => {
          if (!this.ctx.pty.isLive(id) || (r.session.pid && readSession(r.session.cwd, id)?.pid === r.session.pid)) release();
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
    return req.resume === undefined && readSettings(this.ctx.settingsFile).chat_loose;
  }

  /**
   * The project a `POST /api/sessions` means: its `repo` (the main checkout of a project with `.qed/`; a worktree of a
   * task counts as its project), else the one open on the board. Not a project → 400.
   */
  private sessionProject(req: CreateSessionRequest): string {
    const repo = req && typeof req === 'object' ? (req as { repo?: unknown }).repo : undefined;
    if (repo === undefined || repo === null) return this.ctx.requireRoot();
    if (typeof repo !== 'string' || !repo.trim()) throw new HttpError(400, { error: 'repo — путь к папке проекта строкой' });
    return this.projectOf(repo);
  }

  /**
   * The project of the folder `dir`: the main checkout of a project with `.qed/` (a worktree of a task counts as its
   * project); the open one as the board keeps its path. Not a project, or the folder of the chats without one → 400.
   */
  projectOf(dir: string): string {
    const root = mainRootOf(path.resolve(dir.trim()));
    if (!root || this.ctx.sessions.isLoose(root)) throw new HttpError(400, { error: `папка не подключена к QED: нет .qed/ ни в ней, ни выше — ${dir.trim()}`, code: 'no-qed' } satisfies ErrorResponse);
    return sameRoot(root, this.ctx.root) && this.ctx.root ? this.ctx.root : root;
  }

  /**
   * A session spawned without a first message — a new chat, a past chat or a task's conversation gone on with: its
   * SessionStart leaves it «ждёт тебя» (see `ingestHook`).
   */
  markIdleChat(id: string): void {
    this.idleChats.add(id);
  }

  consumeIdleChatOnHook(info: SessionInfo, event: HookIngest['event']): void {
    if (this.idleChats.has(info.session_id) && (event === 'session-start' || event === 'user-prompt-submit')) {
      this.idleChats.delete(info.session_id);
      if (event === 'session-start' && info.state === 'running') info.state = 'waiting';
    }
  }

  /**
   * What a session whose Claude Code is starting holds (T-152): `nothing` — it was started without a first message and
   * the chat has sent none since (a new launch loses nothing: the profile of a new chat is chosen while it starts);
   * `message` — the chat sent one; `prompt` — it was started with one (`/qed-task`, a skill).
   */
  startingWith(id: string): 'nothing' | 'message' | 'prompt' {
    if (!this.idleChats.has(id)) return 'prompt';
    return this.host.chatMessaging().chatHolds(id) ? 'message' : 'nothing';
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

  /** The session `id` is being made in the background (T-213): no pty yet, one is on its way. */
  isStarting(id: string): boolean {
    return this.starting.has(id);
  }

  /** A session being made whose making failed (T-213): it goes as a closed tab goes; the notice says why. */
  dropStarting(id: string): void {
    if (!this.ctx.sessions.get(id)) return;
    this.killSession(id);
  }

  /**
   * Cleans up an unfinished session launch (e.g. aborted by server shutdown, T-427) without
   * user-DELETE (`END_REASON_KILLED`) semantics: preserves `reason` (default `END_REASON_SHUTDOWN`),
   * optionally persists the ended record on disk, removes it from the registry and releases resources.
   */
  abortStarting(id: string, opts: { reason?: string; persist?: boolean } = {}): void {
    const info = this.ctx.sessions.get(id);
    if (!info) return;
    const belongs = this.ctx.sessions.belongs(id);
    this.endStarting(id);
    this.releaseOpening(id);
    this.cancelEndedPtyRelease(id);
    this.host.sessionHooks().onSessionRemoved(id);
    const reason = opts.reason ?? END_REASON_SHUTDOWN;
    if (isLiveState(info.state)) {
      const stoppedAt = nowIso();
      info.state = 'ended';
      info.ended = stoppedAt;
      info.end_reason = reason;
      info.updated = stoppedAt;
    } else if (info.state === 'ended' && !info.end_reason) {
      info.end_reason = reason;
      info.updated = nowIso();
    }
    if (opts.persist) this.persistSession(info);
    this.host.idleSleep().forget(id);
    this.host.mcp().forgetParent(id);
    this.host.presence().onSessionEnded(id);
    this.host.idleWake().setSessionCron(id, false);
    this.host.idleWake().failClaudeReady(id, new ChatRefusal(409, SEND_NOT_LIVE));
    this.host.subagents().onSessionRemoved(id);
    if (info.agy_session) this.host.agentDrivers().forgetAgyTitle(info.agy_session);
    this.ctx.sessions.remove(id);
    this.ctx.pty.release(id);
    this.idleChats.delete(id);
    this.host.chatMessaging().onSessionRemoved(id);
    this.resuming.delete(id);
    this.agentRows.forget(id);
    this.ctx.withChat('сессия убрана', () => this.host.chat().remove(id));
    this.host.chatInteractions().onSessionRemoved(id);
    this.host.subagentBridge().clearSession(id);
    this.ctx.drafts.forget(id);
    this.host.reviews().onSessionEnded(id);
    if (!this.ctx.stopping) {
      this.ctx.broadcast({ type: 'session-removed', id });
      const task = belongs && info.task ? this.host.effectiveTask(info.task) : null;
      if (task) this.host.broadcastTask(task, true);
    }
  }

  /** A task's conversation is being gone on with (`claude --resume`): its exit before SessionStart means it could not. */
  noteResuming(id: string): void {
    this.resuming.add(id);
  }

  deleteResuming(id: string): void {
    this.resuming.delete(id);
  }

  /** false — Claude Code already failed to go on with this conversation in this server run. */
  resumable(id: string): boolean {
    return !this.unresumable.has(id);
  }

  /** The Claude Code of the pty `id` is being replaced now (`restartPty`): the old one closing, or the new one not started yet. */
  restarting(id: string): boolean {
    return this.restarts.has(id) || this.pendingRestartRuns.has(id) || this.restartWaits.has(id);
  }

  /**
   * The conversation the terminal of `id` is in now: the journal its chat follows (after /clear or /resume inside the
   * terminal Claude Code writes on under another id), else the session's own id.
   */
  conversationOf(id: string): string {
    const file = this.host.chat().transcriptOf(id);
    const conv = file ? path.basename(file, '.jsonl').toLowerCase() : '';
    return SESSION_ID_RE.test(conv) ? conv : id;
  }

  /**
   * A chat whose move waits for Claude (`SessionInfo.move`, T-205) changed: ended — it moves at once; waits for the
   * person (or starts) — it goes over once that lasted MOVE_SETTLE_MS (`goMove` checks again that nothing holds it);
   * works, asks, waits for the background work — it waits on, and the wait starts anew at the next stop.
   */
  pokeMove(id: string): void {
    const info = this.ctx.sessions.get(id);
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
        this.host.doGoMove(sid);
      } catch (e) {
        this.ctx.log(`чат ${sid}: перенос не удался — ${(e as Error).message}`);
      }
    }, at);
    t.unref?.();
    this.moveTimers.set(sid, t);
  }

  /**
   * Closes the Claude Code of the pty `id` and, once it exited, runs `respawn` — it starts the new one on the same pty
   * id (T-081: another profile). The session does not end on the way: no «закончилась», no notice, the chat keeps its
   * journal; terminals attached to it get the new screen from scratch (`pty-restart`). Resolves once `respawn` ran;
   * rejects when it threw, or when the old one did not exit in RESTART_EXIT_MS — its exit, if it comes later, ends the
   * session as killed.
   */
  restartPty(
    id: string,
    respawn: () => void | Promise<void>,
    what = 'профиль не сменён',
    prepare?: (signal: AbortSignal) => Promise<void>,
  ): Promise<void> {
    if (this.ctx.stopping) return Promise.reject(new HttpError(409, { error: `сервер QED останавливается — ${what}` }));
    if (this.restarts.has(id) || this.pendingRestartRuns.has(id))
      return Promise.reject(new HttpError(409, { error: `${this.agentName(id)} этой сессии уже перезапускается — подожди пару секунд` }));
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

  private replacePty(
    id: string,
    respawn: () => void | Promise<void>,
    what: string,
    prepare?: (signal: AbortSignal) => Promise<void>,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const sessionRef = this.ctx.sessions.get(id);
      const removed = () => !!sessionRef && this.ctx.sessions.get(id) !== sessionRef;
      const ac = new AbortController();
      let settled = false;
      let oldExited = false;
      let driverCleaned = false;
      let prepareInFlight = false;
      let cancelledDuringPrepare: { err: unknown } | null = null;
      const stoppingError = () => new HttpError(409, { error: `сервер QED останавливается — ${what}` });
      const removedError = () => new HttpError(409, { error: `сессия закрыта — ${what}` });
      const cleanupDriverAfterExit = () => {
        // When the old PTY exited via the restart branch (bypassing `onPtyExit`'s driver cleanup)
        // and the restart cancels before a replacement PTY is live, clean up the old driver instance (T-427).
        if (!oldExited || driverCleaned || this.ctx.pty.isLive(id)) return;
        driverCleaned = true;
        this.host.agentDrivers().onPtyExit(id);
      };
      const finish = (failed: boolean, err?: unknown) => {
        if (settled) return;
        settled = true;
        cleanupDriverAfterExit();
        if (this.pendingRestartRuns.get(id)?.cancel === cancel) this.pendingRestartRuns.delete(id);
        if (failed) reject(err);
        else resolve();
      };
      const timer = setTimeout(() => {
        if (this.restarts.get(id)?.timer !== timer) return;
        this.restarts.delete(id);
        finish(true, new HttpError(500, { error: `${this.agentName(id)} не закрылся за ${RESTART_EXIT_MS / 1000} с — ${what}` }));
      }, RESTART_EXIT_MS);
      timer.unref?.();
      const cancel = (err?: unknown) => {
        const cancelErr = err ?? stoppingError();
        if (!ac.signal.aborted) ac.abort(cancelErr);
        clearTimeout(timer);
        if (this.restarts.get(id)?.timer === timer) this.restarts.delete(id);
        if (oldExited && !this.ctx.pty.isLive(id)) cleanupDriverAfterExit();
        if (prepareInFlight) {
          // Hold `pendingRestartRuns`, `restartWaits`, and caller locks until `prepare()` finishes or rolls back (T-427).
          if (!cancelledDuringPrepare) cancelledDuringPrepare = { err: cancelErr };
          return;
        }
        finish(true, cancelErr);
      };
      const run = async () => {
        if (this.ctx.stopping) {
          finish(true, stoppingError());
          return;
        }
        if (removed()) {
          finish(true, removedError());
          return;
        }
        // between the old one's exit and the new one's start (T-212: a rewind writes into the journal then); whatever it
        // did, Claude Code starts again — a failure only rejects after that
        let failed: { e: unknown } | undefined;
        if (prepare) {
          prepareInFlight = true;
          try {
            await prepare(ac.signal);
          } catch (e) {
            failed = { e };
          } finally {
            prepareInFlight = false;
          }
        }
        if (cancelledDuringPrepare) {
          finish(true, cancelledDuringPrepare.err);
          return;
        }
        if (this.ctx.stopping) {
          finish(true, stoppingError());
          return;
        }
        if (removed()) {
          finish(true, removedError());
          return;
        }
        try {
          await respawn();
        } catch (e) {
          finish(true, e);
          return;
        }
        if (this.ctx.stopping) {
          finish(true, stoppingError());
          return;
        }
        if (removed()) {
          finish(true, removedError());
          return;
        }
        this.ctx.emitPtyRestart(id);
        if (failed) finish(true, failed.e);
        else finish(false);
      };
      this.restarts.set(id, {
        timer,
        run,
        cancel,
        markExited: () => {
          oldExited = true;
        },
        isPreparing: () => prepareInFlight,
      });
      // For driven agents (Codex/Antigravity), close the host connection cleanly before killing the PTY (D-2026-11-23-T264).
      const info = this.ctx.sessions.get(id);
      if (info && this.ctx.pty.isLive(id)) this.host.agents().of(info)?.prepareClose?.(id);
      if (!this.ctx.pty.kill(id)) {
        clearTimeout(timer);
        this.restarts.delete(id);
        finish(true, new HttpError(409, { error: `${this.agentName(id)} этой сессии уже не запущен` }));
      }
    });
  }

  /**
   * The session files of the chats without a project (T-200): they belong to every board, so they come back with any
   * project — `dropUnowned` of a switch forgets them too. No folder yet — none.
   */
  loadLooseFiles(): void {
    const root = this.ctx.looseRoot;
    for (const f of listSessions(root)) {
      const info = this.applySessionFile(root, root, f, true);
      if (info) this.host.refreshChatTitle(info);
    }
  }

  /** Reads session files from `root` and its worktrees without mutating the registry (staged before repo switch, T-427). */
  readSessionFiles(root: string): Array<{ checkout: string; file: SessionFile }> {
    const out: Array<{ checkout: string; file: SessionFile }> = [];
    for (const checkout of [root, ...worktreeRoots(root)]) {
      for (const file of listSessions(checkout)) out.push({ checkout, file });
    }
    return out;
  }

  /** Applies pre-read session files into the registry and refreshes chat titles. */
  applyLoadedSessionFiles(root: string, entries: ReadonlyArray<{ checkout: string; file: SessionFile }>, restart = true): void {
    for (const { checkout, file } of entries) {
      const info = this.applySessionFile(root, checkout, file, restart);
      if (!restart && info) this.host.publish(info);
    }
    // The tabs of chats come back with the titles of their current conversations.
    for (const info of this.ctx.sessions.list()) this.host.refreshChatTitle(info);
  }

  loadSessionFiles(root: string, restart = true): void {
    this.applyLoadedSessionFiles(root, this.readSessionFiles(root), restart);
  }

  applySessionFile(root: string, checkout: string, f: SessionFile, restart = false): SessionInfo | null {
    if (!f?.session_id || path.basename(f.session_id) !== f.session_id) return null;
    const info = this.ctx.sessions.applyFile(f, root, { restart, checkPid: true });
    const known = info ?? this.ctx.sessions.get(f.session_id);
    if (!known || this.ctx.sessions.isOwned(known.session_id)) return info;
    if (isLiveState(known.state) && known.pid) this.externalFiles.set(f.session_id, { root, checkout });
    else this.externalFiles.delete(f.session_id);
    if (info?.end_reason === END_REASON_RESTART && f.pid && known.pid === f.pid && isLiveState(f.state)) {
      const current = readSession(checkout, f.session_id);
      if (current && current.pid === f.pid && current.updated === f.updated && current.state === f.state) {
        try {
          writeSession(checkout, { ...current, state: 'ended', ended: known.ended, end_reason: known.end_reason });
        } catch (e) {
          this.ctx.log(`сессия ${f.session_id}: файл не обновлён — ${(e as Error).message}`);
        }
      }
    }
    return info;
  }

  private checkSessions(): void {
    for (const id of this.openingWithoutPid.keys()) {
      const s = this.ctx.sessions.get(id);
      if (!s || !this.ctx.pty.isLive(id)) this.releaseOpening(id);
      else if (s.pid) this.persistSession(s);
    }
    for (const [id, { root, checkout }] of this.externalFiles) {
      const known = this.ctx.sessions.get(id);
      if (!known || this.ctx.sessions.isOwned(id) || !isLiveState(known.state)) {
        this.externalFiles.delete(id);
        continue;
      }
      try {
        const info = this.applySessionFile(root, checkout, readSession(checkout, id) ?? infoToFile(known));
        if (info) this.host.publish(info);
      } catch (e) {
        this.ctx.log(`сессия ${id}: не удалось проверить процесс — ${(e as Error).message}`);
      }
    }
    this.host.sessionHooks().checkStoppedClosingTurns();
  }

  /** Writes `.qed/sessions/<id>.json` for a pty-owned session (in its own checkout). Skips child subagents (T-274). */
  persistSession(info: SessionInfo): void {
    if (info.parent_session) return;
    // being made (T-213): its folder may not be there — a file now would land in the main checkout's `.qed/sessions`
    if (this.starting.has(info.session_id)) return;
    const checkout = (info.cwd ? findRepoRoot(info.cwd) : null) ?? (this.ctx.sessions.rootOf(info.session_id) || info.cwd);
    if (!checkout) return;
    try {
      const out = writeSessionFile(checkout, info);
      info.updated = out.updated;
      if (out.pid && info.pid === out.pid) this.releaseOpening(info.session_id);
    } catch (e) {
      this.ctx.log(`сессия ${info.session_id}: файл не записан: ${(e as Error).message}`);
    }
  }

  /**
   * What the terminal holder keeps next to the pty of `id` for the next server (T-173, `adoptPtys`): the project, the
   * session as this server knows it, and the journal its chat follows (after /clear — another conversation's).
   */
  ptyMeta(id: string): PtyMeta {
    const info = this.ctx.sessions.get(id);
    const out: PtyMeta = { v: 1, root: this.ctx.sessions.rootOf(id) ?? '', info: null };
    if (info) {
      const copy: SessionInfo = { ...info };
      // the holder's own word (size, process) and what lives only while this server runs
      for (const k of ['pid', 'exit_code', 'agent_rows', 'permission', 'closing', 'asleep'] as const) delete copy[k];
      out.info = copy;
    }
    const transcript = this.host.chat().transcriptOf(id);
    if (transcript) out.transcript = transcript;
    // what Claude Code's next SessionStart means for it: a chat at its prompt waits, a conversation gone on with took
    if (this.idleChats.has(id)) out.idle = true;
    if (this.resuming.has(id)) out.resuming = true;
    const closing = this.host.sessionHooks().closingPtyMeta(id);
    if (closing) out.closing = closing;
    const lastActive = this.host.idleSleep().lastActiveAt(id);
    if (lastActive !== undefined) out.last_active = lastActive;
    if (this.host.idleWake().hasSessionCron(id)) out.has_crons = true;
    // a session of a driven agent (T-229, T-249, T-348): its host port and trusted sandbox policy for the next server
    Object.assign(out, this.host.agentDrivers().ptyMetaFields(id));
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
    for (const a of this.ctx.pty.adopted?.() ?? []) {
      const m = parsePtyMeta(a.meta);
      if (!m || m.info.session_id !== a.id) {
        this.ctx.log(`сессия ${a.id}: держатель терминалов не знает, чья она — закрываю`);
        this.ctx.pty.release(a.id);
        continue;
      }
      const info: SessionInfo = { ...m.info };
      if (info.parent_session && m.child) keptChildren.set(a.id, m.child);
      for (const k of ['exit_code', 'ended', 'end_reason', 'agent_rows', 'permission', 'pid', 'asleep'] as const) delete info[k];
      if (a.cols > 0) info.cols = a.cols;
      if (a.rows > 0) info.rows = a.rows;
      if (a.pid > 0) info.pid = a.pid;
      const root = m.root || null;
      this.ctx.sessions.register(info, root);
      const checkout = findRepoRoot(info.cwd) ?? info.cwd;
      // the conversation the terminal is in now (after /clear its own id): hooks and files of it are this session's
      const conv = m.transcript ? path.basename(m.transcript, '.jsonl').toLowerCase() : '';
      if (SESSION_ID_RE.test(conv) && conv !== a.id) this.ctx.sessions.alias(conv, a.id);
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
          this.ctx.sessions.applyFile(file, root);
        }
      }
      if (!info.parent_session) adoptedDiskOwn.set(a.id, diskOwnKinds);
      if (m.heldBackground !== undefined && info.state === 'background' && m.info.updated === info.updated) {
        this.host.subagentBridge().restoreHeldBackground(a.id, m.heldBackground);
      }
      const who = this.sessionWho(info, root ?? '');
      // The holder may have accepted a manual stop before the OS reports the exit.
      // Never reconnect such a terminal or deliver its queued first message.
      if (!a.live || a.killed) {
        const ended = this.ctx.sessions.markExit(a.id, a.exitCode ?? -1, { killed: a.killed });
        if (ended?.parent_session) children.push(ended);
        if (ended) this.persistSession(ended);
        this.ctx.pty.release(a.id);
        if (ended && !ended.parent_session && root) this.tidyAfterExit(root, ended);
        this.ctx.log(`${who}: процесс вышел, пока сервер перезапускался (код ${a.exitCode ?? -1})`);
        continue;
      }
      if (!isLiveState(info.state)) {
        // a file the hooks wrote for /clear says `ended` while the process runs on
        info.state = 'waiting';
        delete info.ended;
        delete info.end_reason;
      }
      if (!this.host.agentDrivers().adoptSession(a.id, info, m, who)) {
        this.ctx.withChat('подхват после перезапуска', () =>
          this.host.chat().open(a.id, { cwd: info.cwd, file: m.transcript || journalFile(info.cwd, a.id), follow: true, pty: true }),
        );
      }
      if (m.idle) this.idleChats.add(a.id);
      if (m.resuming) this.resuming.add(a.id);
      if (hadCrons) this.host.idleWake().setSessionCron(a.id, true);
      const restoredActive = m.last_active ?? Date.parse(info.updated);
      if (Number.isFinite(restoredActive) && restoredActive > 0) this.host.idleSleep().restore(a.id, restoredActive);
      if (m.closing && m.info.updated === info.updated) {
        this.host.sessionHooks().restoreClosingPtyMeta(a.id, info, m.closing);
      }
      this.persistSession(info);
      // a move that waited for Claude when the old server stopped (T-205) waits on here
      if (info.move) this.pokeMove(a.id);
      this.ctx.log(`${who}: подхвачена после перезапуска сервера`);
      taken++;
    }
    // Re-attach live child subagents to their parents; kill orphaned children whose parent already exited (T-274).
    this.host.subagentBridge().reconcileAdoptedBackground(adoptedDiskOwn);
    // Drop orphan branches before adopting any of their descendants, regardless of holder order.
    for (const s of this.ctx.sessions.liveEverywhere()) {
      if (s.parent_session && (this.host.idleWake().subagentParentState(s.session_id) !== 'live' || !this.ctx.pty.isLive(s.parent_session))) {
        try {
          this.killSession(s.session_id);
        } catch {
          /* already gone */
        }
      }
    }
    const live = this.ctx.sessions.liveEverywhere();
    for (const s of live) if (s.parent_session) children.push(s);
    this.host.subagents().adoptAll(children, keptChildren);
    // Restore historical ended subagent plaques and reconcile subagent-held background state for adopted parents (T-306, T-337)
    for (const s of live) {
      if (s.parent_session && s.state === 'needs_input') this.host.chatInteractions().trackNeeds(s);
      this.host.subagents().hydrateParent(s.session_id);
      this.host.syncParentSubagentState(s.session_id);
    }
    const liveIds = new Set(this.ctx.sessions.liveEverywhere().map((s) => s.session_id));
    pruneSubagentProfiles(liveIds);
    pruneServerProfiles(liveIds);
    return taken;
  }

  /** Cascade-closes all child subagents of `parentId` (T-274). */
  private killChildren(parentId: string): void {
    for (const child of this.ctx.sessions.childrenOf(parentId)) {
      try {
        this.killSession(child.session_id);
      } catch (e) {
        this.ctx.log(`субагент ${child.session_id}: не закрыт вместе с родителем — ${(e as Error).message}`);
      }
    }
  }

  /** «T-002 «…»» / «чат» / «сессия без задачи» — with the project's name in front when it is not the open one. */
  sessionWho(info: SessionInfo, root: string): string {
    const who = info.task ? taskRef(info.task, this.host.sessionTask(info)?.title) : info.chat ? CHAT_REF : 'сессия без задачи';
    return root ? this.ctx.projectRef(root, who) : who;
  }

  /** The program of a session as a person names it (T-241): «Claude Code», «Codex»; unknown session — Claude Code. */
  private agentName(id: string): string {
    return AGENT_LABEL[agentOf(this.ctx.sessions.get(id))];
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
    this.ctx.pty.release(id);
  }

  /**
   * Releases an exited or crashed pty after a grace window (so an open/crashed tab can still be inspected right away),
   * while bounding how many ended ptys remain in memory or in ptyhost simultaneously.
   */
  private scheduleEndedPtyRelease(id: string): void {
    this.cancelEndedPtyRelease(id);
    if (!this.ctx.pty.has(id) || this.ctx.pty.isLive(id)) return;
    if (this.endedPtyReleaseMs <= 0) {
      this.ctx.pty.release(id);
      return;
    }
    const timer = setTimeout(() => {
      if (this.endedPtyTimers.get(id) !== timer) return;
      this.endedPtyTimers.delete(id);
      if (!this.ctx.pty.isLive(id)) this.ctx.pty.release(id);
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
    this.host.idleSleep().onExit(id);
    this.host.idleWake().failClaudeReady(id, new ChatRefusal(409, SEND_NOT_LIVE));
    const info = this.ctx.sessions.get(id);
    if (!info || info.exit_code !== undefined) {
      this.releasePtyNow(id);
      return;
    }
    const agent = AGENT_LABEL[agentOf(info)];
    this.ctx.sessions.markSpawnError(id, `${agent} не запустился: ${message}`);
    this.persistSession(info);
    this.host.publish(info);
    if (info.parent_session) this.host.subagents().onStartFailed(id, `${agent} не запустился: ${message}`);
    else {
      const who = this.sessionWho(info, this.ctx.sessions.rootOf(id) ?? '');
      this.ctx.toast('error', `${who}: ${agent} не запустился — ${message}`);
    }
    this.releasePtyNow(id);
  }

  private onPtyPid(id: string, pid: number): void {
    this.cancelEndedPtyRelease(id);
    const info = this.ctx.sessions.get(id);
    if (!info || info.pid === pid) return;
    info.pid = pid;
    if (info.exit_code === undefined && !this.ctx.pty.wasKilled(id)) {
      this.persistSession(info);
      this.host.publish(info);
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
      if (!this.ctx.sessions.has(id)) this.tidyAfterExit(removed.root, removed.info);
    }
    const again = this.restarts.get(id);
    if (again) {
      // the conversation goes on in a new Claude Code at once (T-081): no end, no notice; the chat keeps following it
      this.restarts.delete(id);
      clearTimeout(again.timer);
      if (this.ctx.stopping) {
        again.cancel();
      } else {
        again.markExited();
        this.cancelEndedPtyRelease(id);
        this.host.chatInteractions().onRestartReset(id);
        this.host.idleSleep().onExit(id);
        this.host.idleWake().setSessionCron(id, false);
        this.idleChats.delete(id);
        this.host.chatMessaging().onRestartReset(id);
        this.resuming.delete(id);
        this.agentRows.forget(id);
        this.host.subagentBridge().clearOwnBackground(id);
        const info = this.ctx.sessions.get(id);
        if (info) {
          delete info.agent_rows;
          delete info.permission;
        }
        // not inside node-pty's own exit callback: the new ConPTY is made once it has returned
        const entry: { immediate: NodeJS.Immediate | null; cancel: (err?: unknown) => void; isPreparing: () => boolean } = {
          immediate: null,
          cancel: again.cancel,
          isPreparing: again.isPreparing,
        };
        entry.immediate = setImmediate(() => {
          entry.immediate = null;
          if (this.ctx.stopping) {
            if (this.pendingRestartRuns.get(id) === entry) this.pendingRestartRuns.delete(id);
            again.cancel();
            return;
          }
          void again.run().finally(() => {
            if (this.pendingRestartRuns.get(id) === entry) this.pendingRestartRuns.delete(id);
          });
        });
        this.pendingRestartRuns.set(id, entry);
        return;
      }
    }
    this.host.idleWake().setSessionCron(id, false);
    this.host.idleWake().failClaudeReady(id, new ChatRefusal(409, SEND_NOT_LIVE));
    this.idleChats.delete(id);
    this.host.chatMessaging().onPtyExit(id);
    this.releaseOpening(id);
    this.host.chatInteractions().onPtyExitBeforeChatEnd(id);
    this.host.sessionHooks().onPtyExit(id);
    this.host.subagentBridge().clearSession(id);
    this.host.agentDrivers().onPtyExit(id);
    if (this.resuming.delete(id)) {
      this.markUnresumable(id);
      this.ctx.log(`сессия ${id}: Claude Code не продолжил разговор (вышел до начала) — задача откроется с новым`);
    }
    this.agentRows.forget(id);
    // the old branch Claude Code stamped on exit does not outweigh a rewind from the chat (T-210): a `claude --resume`
    // in any terminal goes on without what was rewound (the board's own resumes check it again — sessions.ts)
    const journal = this.host.chat().transcriptOf(id);
    if (journal && keepRewindMark(journal, (l) => this.ctx.log(l))) this.ctx.log(`сессия ${id}: откат из чата снова последний в журнале`);
    // a question or the plan held for the board goes back to Claude Code's own way; the chat keeps its history
    this.ctx.withChat('выход процесса', () => this.host.chat().ended(id));
    const killed = this.ctx.pty.wasKilled(id);
    const info = this.ctx.sessions.markExit(id, code, { killed });
    // Close all child subagents whenever a parent session exits, except on idle sleep where finished
    // descendants are slept preserving resume metadata and Antigravity subagent profiles (T-274, T-408).
    if (info?.end_reason === END_REASON_IDLE) {
      this.host.idleWake().sleepFinishedDescendants(id);
    } else {
      this.killChildren(id);
    }
    if (!info) {
      this.releasePtyNow(id);
      this.host.idleSleep().onExit(id);
      return;
    }
    delete info.agent_rows; // no Claude Code, no panel: the terminal of the ended session goes back to its own size
    delete info.permission;
    this.host.chatInteractions().onPtyExitAfterMarkExit(id);
    this.persistSession(info);
    this.host.publish(info);
    if (info.parent_session) {
      this.host.subagents().onPtyExit(id, code, killed);
      this.releasePtyNow(id);
      this.host.idleSleep().onExit(id);
      if (this.host.chatInteractions().hasPendingChatClose(info.parent_session)) this.host.chatInteractions().pokeChatClose(info.parent_session);
      return;
    }
    // a chat without a task ended: what it found out goes into the memory of its project (T-176);
    // sleeping chats keep their open tabs and wait for resume — summarize only once truly ended/closed
    if (!info.task && info.end_reason !== END_REASON_IDLE) this.host.chatNotes().soon();
    const here = this.ctx.sessions.belongs(id);
    const root = this.ctx.sessions.rootOf(id) ?? '';
    if (root) this.tidyAfterExit(root, info);
    if (!here) this.ctx.log(`сессия ${info.task ?? id} (проект ${path.basename(root)}): процесс вышел с кодом ${code}`);
    const task = info.task ? (here ? this.host.effectiveTask(info.task) : this.host.sessionTask(info)) : null;
    // not `code !== 0`: the exit QED itself brought after the task got closed is no crash with any code
    if (info.state === 'crashed') {
      const who = info.task ? taskRef(info.task, task?.title) : info.chat ? CHAT_REF : 'сессия без задачи';
      this.ctx.toast('error', `${here ? who : this.ctx.projectRef(root, who)}: процесс ${AGENT_WHO[agentOf(info)]} упал (код выхода ${code}) — «продолжить» в терминале`);
    }
    if (task && here) this.host.broadcastTask(task, true);
    // a session ended by QED because its task closed, chat closed by agent, or idle-slept needs no frozen pty buffer: release it immediately
    if (info.end_reason === END_REASON_TASK_CLOSED || info.end_reason === END_REASON_CHAT_CLOSED || info.end_reason === END_REASON_IDLE) this.releasePtyNow(id);
    else this.scheduleEndedPtyRelease(id);
    if (info.end_reason === END_REASON_TASK_CLOSED || info.end_reason === END_REASON_CHAT_CLOSED) this.host.removeSessionOrder(id);
    this.host.idleSleep().onExit(id);
    this.host.reviews().onSessionEnded(id);
    this.host.presence().onSessionEnded(id);
    if (info.end_reason !== END_REASON_IDLE) {
      this.host.peerChat().onTargetSessionEnded(id, info.end_reason);
    }
  }

  /** DELETE semantics: kill if live, persist «killed» on disk (preserving crashed state and task/chat close reasons), forget, tell clients. */
  killSession(id: string): SessionInfo {
    const info = this.ctx.sessions.get(id);
    if (!info) throw new HttpError(404, { error: 'сессия не найдена — возможно, уже закрыта' });
    // Cascade-close all child subagents recursively before removing the parent (T-274)
    this.killChildren(id);
    const owned = this.ctx.sessions.isOwned(id);
    const belongs = this.ctx.sessions.belongs(id);
    if (this.ctx.pty.isLive(id)) {
      const root = this.ctx.sessions.rootOf(id);
      if (owned && info.task && root && info.worktree && loadTask(root, info.task, [])?.status === 'done')
        this.removedWorktreeSessions.set(id, { root, info });
      this.host.agents().of(info)?.prepareClose?.(id);
      if (!this.ctx.pty.kill(id)) this.removedWorktreeSessions.delete(id);
    }
    this.releaseOpening(id);
    this.cancelEndedPtyRelease(id);
    const pendingRestart = this.restarts.get(id);
    if (pendingRestart) {
      this.restarts.delete(id);
      pendingRestart.cancel(new HttpError(409, { error: 'сессия закрыта во время перезапуска' }));
    }
    const pendingRun = this.pendingRestartRuns.get(id);
    if (pendingRun) {
      if (pendingRun.immediate) {
        clearImmediate(pendingRun.immediate);
        pendingRun.immediate = null;
      }
      if (!pendingRun.isPreparing()) this.pendingRestartRuns.delete(id);
      pendingRun.cancel(new HttpError(409, { error: 'сессия закрыта во время перезапуска' }));
    }
    const moveTimer = this.moveTimers.get(id);
    if (moveTimer) {
      clearTimeout(moveTimer);
      this.moveTimers.delete(id);
    }
    this.host.sessionHooks().onSessionRemoved(id);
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
      this.ctx.sessions.markExit(id, info.exit_code ?? 0, { killed: true }); // no-op when the exit was already recorded (crashed stays crashed)
      dismissOnDisk(info);
      this.persistSession(info);
      // the tab of a live or idle-asleep chat closed: its conclusions go into project memory (T-176);
      // an already-ended chat ran `chatNotes.soon()` when its process exited
      if ((wasLive || wasIdleAsleep) && !info.task && !info.parent_session) this.host.chatNotes().soon();
    } else if (info.state === 'ended') {
      // an ended or idle-asleep session loaded from disk: dismissing × writes `killed` on disk so
      // another desktop device does not keep the tab after a server restart (T-312, T-375)
      dismissOnDisk(info);
      this.persistSession(info);
      if (wasIdleAsleep && !info.task && !info.parent_session) this.host.chatNotes().soon();
    }
    this.host.idleSleep().forget(id);
    this.host.mcp().forgetParent(id);
    this.host.presence().onSessionEnded(id);
    this.host.idleWake().setSessionCron(id, false);
    this.host.idleWake().failClaudeReady(id, new ChatRefusal(409, SEND_NOT_LIVE));
    this.host.subagents().onSessionRemoved(id);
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
    if (info.agy_session) this.host.agentDrivers().forgetAgyTitle(info.agy_session);
    this.ctx.sessions.remove(id);
    if (!this.removedWorktreeSessions.has(id)) this.ctx.pty.release(id);
    this.idleChats.delete(id);
    this.host.chatMessaging().onSessionRemoved(id);
    // closed by the person before Claude Code started: no failure of the conversation
    this.resuming.delete(id);
    this.agentRows.forget(id);
    this.ctx.withChat('сессия убрана', () => this.host.chat().remove(id));
    this.host.chatInteractions().onSessionRemoved(id);
    this.host.subagentBridge().clearSession(id);
    this.ctx.drafts.forget(id);
    this.host.reviews().onSessionEnded(id);
    this.host.removeSessionOrder(id);
    this.ctx.broadcast({ type: 'session-removed', id });
    const task = belongs && info.task ? this.host.effectiveTask(info.task) : null;
    if (task) this.host.broadcastTask(task, true);
    return info;
  }

  resizeSession(id: string, cols: number, rows: number): SessionInfo {
    const info = this.ctx.sessions.get(id);
    if (!info) throw new HttpError(404, { error: 'сессия не найдена — возможно, уже закрыта' });
    // the size it already has (every terminal attach sends it): the in-box ConPTY would repaint the whole screen
    if (info.cols === cols && info.rows === rows) return info;
    // a live pty that refused keeps its old size — and so does the record, so the next request tries again
    if (!this.ctx.pty.resize(id, cols, rows) && this.ctx.pty.isLive(id)) return info;
    this.ctx.sessions.resize(id, cols, rows);
    // one pty for every board: the others learn its size and take it back before they type (T-034, the phone); a terminal
    // of another project is on no board's screen
    if (this.ctx.sessions.belongs(id)) this.ctx.broadcast({ type: 'session', session: info });
    return info;
  }

  /**
   * `POST /hook/agents`: the rows of the agents panel of a live pty of this server — the terminal the command ran in
   * (QED_SESSION), else Claude Code's own id (after /clear an alias of it). Anything else (an ended session, a Claude
   * Code started outside the board) has no terminal to size here → null.
   */
  ingestAgents(ingest: AgentsIngest): SessionInfo | null {
    const own = ingest.qed_session && this.ctx.sessions.isOwned(ingest.qed_session) ? ingest.qed_session : ingest.session_id;
    if (!own) return null;
    const id = this.ctx.sessions.resolve(own);
    const info = this.ctx.sessions.get(id);
    if (!info || !this.ctx.sessions.isOwned(id) || info.exit_code !== undefined || !this.ctx.pty.isLive(id)) return null;
    this.agentRows.report(id, ingest.rows, ingest.running);
    return info;
  }

  /**
   * The number of rows changed (a word from Claude Code or its silence): every board learns it with the session — a
   * session of another project as `away` (`publish`), its terminal gets the rows with the project's `state`.
   */
  private onAgentRows(id: string, rows: number): void {
    const info = this.ctx.sessions.get(id);
    if (!info) return;
    if (rows > 0) info.agent_rows = rows;
    else delete info.agent_rows;
    this.host.publish(info);
  }

  tidyAfterExit(root: string, info: SessionInfo): void {
    const task = info.task;
    if (this.ctx.stopping || !task || !info.worktree || !sameRoot(info.cwd, worktreePath(root, task)) || loadTask(root, task, [])?.status !== 'done') return;
    void takeSessionLockAsync(taskOpenLock(root, task))
      .then((release) => {
        if (!release) return;
        if (this.ctx.stopping) {
          release();
          return;
        }
        if (sameRoot(root, this.ctx.root)) this.host.watcherDropCheckout(info.cwd);
        void this.ctx.runner
          .run(['session-finish', task, '--tidy', '--json', '--repo', root], { cwd: root })
          .then((r) => {
            if (r.code !== 0) this.ctx.log(`уборка ${task}: ${outputLines(r).join(' ')}`);
          })
          .catch((e) => this.ctx.log(`уборка ${task}: ${(e as Error).message}`))
          .finally(() => {
            release();
            if (!this.ctx.stopping && sameRoot(root, this.ctx.root) && worktreeExists(root, task)) this.host.watcherAddCheckout(info.cwd);
          });
      })
      .catch((e) => this.ctx.log(`уборка ${task}: ${(e as Error).message}`));
  }

  // ---------- shutdown helpers ---------------------------------------------------------------

  stopPolling(): void {
    if (this.sessionTimer) {
      clearInterval(this.sessionTimer);
      this.sessionTimer = null;
    }
    for (const id of this.openingWithoutPid.keys()) this.releaseOpening(id);
  }

  clearTimersAndRestarts(): string[] {
    this.agentRows.stop();
    for (const t of this.moveTimers.values()) clearTimeout(t);
    this.moveTimers.clear();
    for (const t of this.profileDropTimers.values()) clearTimeout(t);
    this.profileDropTimers.clear();
    const endedPtyIds = [...this.endedPtyTimers.keys()];
    for (const t of this.endedPtyTimers.values()) clearTimeout(t);
    this.endedPtyTimers.clear();
    // a profile change in flight starts no new Claude Code now: settle pending promises and cancel deferred runs (T-427)
    for (const r of [...this.restarts.values()]) r.cancel();
    this.restarts.clear();
    for (const [id, p] of [...this.pendingRestartRuns.entries()]) {
      if (p.immediate) {
        clearImmediate(p.immediate);
        p.immediate = null;
      }
      if (!p.isPreparing()) this.pendingRestartRuns.delete(id);
      p.cancel();
    }
    return endedPtyIds;
  }

  saveKeepMeta(): void {
    for (const id of this.ctx.pty.liveIds()) {
      const meta = this.ptyMeta(id);
      if (meta.info?.parent_session) meta.child = this.host.subagents().keptState(id);
      const heldBg = this.host.subagentBridge().keptHeldBackground(id);
      if (heldBg !== undefined) meta.heldBackground = heldBg;
      this.ctx.pty.setMeta?.(id, meta);
    }
  }

  async shutdownPtys(endedPtyIds: string[]): Promise<void> {
    for (const id of endedPtyIds) this.ctx.pty.release(id);
    for (const id of this.ctx.pty.liveIds()) {
      this.ctx.pty.kill(id);
      const info = this.ctx.sessions.markExit(id, 0, { killed: true, reason: END_REASON_SHUTDOWN });
      if (info) this.persistSession(info);
    }
    const deadline = Date.now() + 3_000;
    while (this.ctx.pty.liveIds().length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    for (const id of this.ctx.pty.liveIds()) this.ctx.pty.release(id);
    for (const id of [...this.endedPtyTimers.keys()]) this.releasePtyNow(id);
    // a full stop: the terminal holder goes too
    await this.ctx.pty.close?.();
  }
}
