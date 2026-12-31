/**
 * Coordinates automatic idle sleep, transparent wake-on-message, Claude Code wake readiness,
 * and finished-subagent descendant sleep / protection rules (T-312, T-408).
 */
import {
  END_REASON_IDLE,
  END_REASON_TASK_CLOSED,
  agentOf,
  isIdleAsleep,
  type SessionInfo,
} from '../shared/api.js';
import { AGENT_LABEL, idleSleepDuration, shorten } from '../shared/labels.js';
import { nowIso } from '../shared/schema.js';
import type { AgentRegistry } from './agent/driver.js';
import { ChatRefusal } from './chat/asks.js';
import type { ChatHub } from './chat/hub.js';
import { SEND_NOT_LIVE, type ChatInput } from './chat/input.js';
import { isLiveState } from './graph.js';
import { HttpError } from './http-error.js';
import { IdleSleepService, SUBAGENT_IDLE_SLEEP_MINUTES } from './idlesleep.js';
import type { PeerChatManager } from './peer-chat.js';
import type { PtyBackend } from './pty.js';
import type { ReviewService } from './review-service.js';
import { readSettings } from './settings.js';
import type { SessionRegistry } from './state.js';
import type { SubagentManager } from './subagent.js';

export interface IdleWakeCoordinatorHost {
  settingsFile: string;
  sessions: SessionRegistry;
  pty: PtyBackend;
  log: (line: string) => void;
  idleSweepMs?: number;
  idleSubagentMs?: number;
  idleExitGraceMs?: number;
  idleNow?: () => number;
  claudeWakeReadyMs: number;
  isStopping: () => boolean;
  agents: () => AgentRegistry;
  chat: () => ChatHub;
  input: () => ChatInput;
  subagents: () => SubagentManager;
  peerChat: () => PeerChatManager;
  reviews: () => ReviewService;
  claudeRunningAgents: (id: string) => number;
  codexRunningAgents: (id: string) => number;
  hasChatWait: (id: string) => boolean;
  hasPermWait: (id: string) => boolean;
  isInTransition: (id: string) => boolean;
  isTaskClosingOrReleasing: (root: string, task: string) => boolean;
  sessionWho: (info: SessionInfo, root: string) => string;
  killSession: (id: string) => SessionInfo;
  persistSession: (info: SessionInfo) => void;
  publish: (info: SessionInfo) => void;
  doWake: (owner: string, opts: { waitReady?: boolean }) => Promise<SessionInfo>;
}

export class IdleWakeCoordinator {
  /** automatic idle sleep of free board sessions and finished subagents (T-312, T-408): `serve` starts it, tests drive `tick()` directly */
  readonly idleSleep: IdleSleepService;
  private readonly idleSubagentMs?: number;
  private readonly claudeWakeReadyMs: number;
  /** Claude Code sessions whose last Stop reported active `session_crons` (survives Esc / StopFailure, T-312) */
  private readonly sessionCrons = new Set<string>();
  /** in-flight wakes of idle-asleep sessions coalesced per owner id (T-312) */
  private readonly waking = new Map<string, Promise<SessionInfo>>();
  /** waiters for a waking Claude Code process to emit SessionStart or bracketed paste enable (T-312) */
  private readonly claudeReadyWaits = new Map<string, Set<{ resolve(): void; reject(err: Error): void }>>();
  private readonly claudeReadySeen = new Set<string>();

  constructor(private readonly host: IdleWakeCoordinatorHost) {
    this.idleSubagentMs = host.idleSubagentMs;
    this.claudeWakeReadyMs = host.claudeWakeReadyMs;
    this.idleSleep = new IdleSleepService({
      settings: () => readSettings(this.host.settingsFile),
      candidates: () =>
        this.host.sessions
          .liveEverywhere()
          .filter((s) => this.host.sessions.isOwned(s.session_id) && this.host.pty.isLive(s.session_id))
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
        const info = this.host.sessions.get(id);
        if (info?.parent_session) this.host.subagents().prepareIdleSleep(id);
        this.host.agents().of(info)?.prepareClose?.(id);
        this.host.pty.kill(id);
      },
      isLive: (id) => this.host.pty.isLive(id),
      keepRunning: (id) => this.host.sessions.keepRunning(id),
      log: this.host.log,
      now: host.idleNow,
      sweepMs: host.idleSweepMs,
      exitGraceMs: host.idleExitGraceMs,
    });
  }

  hasSessionCron(id: string): boolean {
    return this.sessionCrons.has(id);
  }

  setSessionCron(id: string, active: boolean): void {
    if (active) this.sessionCrons.add(id);
    else this.sessionCrons.delete(id);
  }

  isWaking(id: string): boolean {
    return this.waking.has(id);
  }

  /** Records real user or agent activity on `id` (or its owner if an alias), resetting its idle clock. */
  noteActivity(id: string, opts?: { cancelSleep?: boolean }): void {
    const owner = this.host.sessions.resolve(id);
    if (!this.host.sessions.isOwned(owner)) return;
    this.idleSleep.touch(owner, undefined, opts);
  }

  /** Direct and nested child subagent ids of `id`, deepest first (T-274). */
  descendantIds(id: string, seen = new Set<string>([id])): string[] {
    const out: string[] = [];
    for (const child of this.host.sessions.childrenOf(id)) {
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
    let cur = this.host.sessions.get(childId)?.parent_session;
    const seen = new Set<string>([this.host.sessions.resolve(childId)]);
    let sawAsleep = false;
    while (cur) {
      const owner = this.host.sessions.resolve(cur);
      if (seen.has(owner)) return 'dead';
      seen.add(owner);
      const p = this.host.sessions.get(owner);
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

  /** True while `sid` has live QED child subagents, pending mailbox wakes, or native Claude/Codex subagents still working or awaiting input. */
  hasRunningSubagents(sid: string): boolean {
    const subagents = this.host.subagents();
    const peerChat = this.host.peerChat();
    // A finished child keeps its terminal for explicit continuation. Only untracked live sessions
    // need the conservative fallback, otherwise close_chat would refuse forever after a successful wait.
    return (
      subagents.activeCount(sid) > 0 ||
      subagents.hasPendingWake(sid) ||
      peerChat.activeWatchCount(sid) > 0 ||
      peerChat.hasPendingWake(sid) ||
      this.host.sessions.childrenOf(sid).some((s) => !subagents.hasRun(s.session_id) && isLiveState(s.state)) ||
      this.host.claudeRunningAgents(sid) > 0 ||
      this.host.codexRunningAgents(sid) > 0
    );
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
    if (this.host.isStopping() || !this.host.sessions.isOwned(id) || !this.host.pty.isLive(id)) return 'not-live';
    if (info.asleep) return 'limit-sleep';
    const driver = this.host.agents().of(info);
    const subagents = this.host.subagents();
    const input = this.host.input();
    const chat = this.host.chat();
    if (info.parent_session) {
      const parentDead = this.subagentParentState(id) === 'dead';
      const subReason = subagents.idleProtectReason(id, { parentDead });
      if (subReason) return subReason;
      const runIdle = subagents.idleRunInfo(id);
      const failedOrStopped = runIdle !== null && (runIdle.status === 'failed' || runIdle.status === 'stopped');
      if (info.state !== 'waiting' && info.state !== 'limit') {
        if (!(failedOrStopped && info.state === 'starting' && !input.busy(id) && !driver?.busy(id))) return info.state;
      }
      if (this.host.sessions.childrenOf(id).some((c) => !subagents.hasRun(c.session_id) && this.host.pty.isLive(c.session_id))) {
        return 'qed-subagent';
      }
      if (this.host.claudeRunningAgents(id) > 0) return 'claude-subagent';
      if (this.sessionCrons.has(id)) return 'session-cron';
      if (driver?.holdsIdle?.(id)) {
        if (!(failedOrStopped && !driver.busy(id) && !driver.hasOpenAsk?.(id))) return 'agent-active';
      }
      if (input.busy(id)) return 'input-busy';
      if (
        chat.asks.ofSession(id).length > 0 ||
        this.host.hasChatWait(id) ||
        this.host.hasPermWait(id) ||
        driver?.hasOpenAsk?.(id)
      ) {
        return 'held-ask';
      }
      if (this.waking.has(id) || this.host.isInTransition(id)) return 'transition';
      if (info.move) return 'moving';
      return null;
    }
    if (info.state !== 'waiting' && info.state !== 'limit') return info.state;
    if (subagents.activeCount(id) > 0 || subagents.hasPendingWake(id)) return 'qed-subagent';
    const peerChat = this.host.peerChat();
    if (peerChat.activeWatchCount(id) > 0 || peerChat.hasPendingWake(id)) return 'peer-watch';
    if (this.hasProtectedLiveDescendant(id)) return 'qed-subagent';
    if (this.host.claudeRunningAgents(id) > 0) return 'claude-subagent';
    if (this.sessionCrons.has(id)) return 'session-cron';
    if (driver?.holdsIdle?.(id)) return 'agent-active';
    if (input.busy(id)) return 'input-busy';
    if (chat.asks.ofSession(id).length > 0 || this.host.hasChatWait(id) || this.host.hasPermWait(id)) return 'held-ask';
    if (this.waking.has(id) || this.host.isInTransition(id)) return 'transition';
    if (info.move) return 'moving';
    const root = this.host.sessions.rootOf(id);
    if (info.task && root) {
      if (this.host.reviews().hasActiveOrQueued(root, info.task)) return 'review';
      if (this.host.isTaskClosingOrReleasing(root, info.task)) return 'closing';
    }
    return null;
  }

  private hasProtectedLiveDescendant(id: string): boolean {
    for (const cid of this.descendantIds(id)) {
      if (!this.host.pty.isLive(cid)) continue;
      const child = this.host.sessions.get(cid);
      if (!child) continue;
      if (this.idleProtectReason(child) !== null) return true;
    }
    return false;
  }

  /** Gracefully sleeps any remaining unprotected finished live descendants of `parentId`, deepest first (T-408). */
  sleepFinishedDescendants(parentId: string): void {
    for (const cid of this.descendantIds(parentId)) {
      if (!this.host.pty.isLive(cid) || this.idleSleep.isSleeping(cid)) continue;
      const child = this.host.sessions.get(cid);
      if (!child || !child.parent_session) continue;
      if (this.idleProtectReason(child) !== null) continue;
      this.idleSleep.sleepNow(child);
    }
  }

  /** Immediately puts a single finished unprotected subagent to idle sleep (used by `trimIdleChildren`, T-408). */
  sleepSubagentNow(id: string): boolean {
    const owner = this.host.sessions.resolve(id);
    if (!this.host.pty.isLive(owner) || this.idleSleep.isSleeping(owner)) return false;
    const info = this.host.sessions.get(owner);
    if (!info?.parent_session || this.idleProtectReason(info) !== null) return false;
    return this.idleSleep.sleepNow(info);
  }

  /** Gracefully stops a free idle session or finished child subagent while preserving resume metadata (`END_REASON_IDLE`). */
  private sleepIdleSession(info: SessionInfo, idleMinutes: number): 'graceful' | 'kill' | 'skip' {
    const id = info.session_id;
    const agent = agentOf(info);
    const driver = this.host.agents().of(info);
    if (info.parent_session) {
      this.sleepFinishedDescendants(id);
      this.host.subagents().prepareIdleSleep(id);
      const parentState = this.subagentParentState(id);
      const who = `субагент «${shorten(info.subagent_desc || id, 40)}»`;
      if (parentState === 'dead' && !this.host.sessions.get(this.host.sessions.resolve(info.parent_session))) {
        this.host.log(`сон при простое: осиротевший ${who} (${AGENT_LABEL[agent]}) — родитель закрыт, процесс остановлен`);
        this.host.killSession(id);
        return 'kill';
      }
      if (!this.host.sessions.endAs(id, END_REASON_IDLE)) return 'skip';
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
        if (!this.host.pty.kill(id)) {
          this.host.sessions.keepRunning(id);
          return 'skip';
        }
        this.host.log(`сон при простое: ${who} (${AGENT_LABEL[agent]}) — ${why}, процесс остановлен`);
        return 'kill';
      }
      const runIdle = this.host.subagents().idleRunInfo(id);
      if (runIdle && !runIdle.startedSeen && (runIdle.status === 'failed' || runIdle.status === 'stopped')) {
        if (!this.host.pty.kill(id)) {
          this.host.sessions.keepRunning(id);
          return 'skip';
        }
        this.host.log(`сон при простое: ${who} (${AGENT_LABEL[agent]}) — ${why}, процесс остановлен`);
        return 'kill';
      }
      if (!this.host.pty.write(id, '/exit\r')) {
        this.host.sessions.keepRunning(id);
        return 'skip';
      }
      this.host.log(`сон при простое: ${who} (${AGENT_LABEL[agent]}) — ${why}, процесс остановлен`);
      return 'graceful';
    }
    if (!this.host.sessions.endAs(id, END_REASON_IDLE)) return 'skip';
    const root = this.host.sessions.rootOf(id) ?? '';
    const who = this.host.sessionWho(info, root);
    if (driver) {
      driver.prepareClose?.(id);
      if (!this.host.pty.kill(id)) {
        this.host.sessions.keepRunning(id);
        return 'skip';
      }
      this.host.log(`сон при простое: ${who} (${AGENT_LABEL[agent]}) — без активности ${idleSleepDuration(idleMinutes)}, процесс остановлен`);
      this.sleepFinishedDescendants(id);
      return 'kill';
    }
    if (!this.host.pty.write(id, '/exit\r')) {
      this.host.sessions.keepRunning(id);
      return 'skip';
    }
    this.host.log(`сон при простое: ${who} (${AGENT_LABEL[agent]}) — без активности ${idleSleepDuration(idleMinutes)}, процесс остановлен`);
    this.sleepFinishedDescendants(id);
    return 'graceful';
  }

  /** Wakes an idle-asleep session in place via resume (coalesces concurrent wakes per owner id). */
  async wakeIdleSession(id: string, opts: { waitReady?: boolean } = {}): Promise<SessionInfo> {
    const owner = this.host.sessions.resolve(id);
    if (this.idleSleep.isSleeping(owner)) await this.idleSleep.waitExit(owner);
    const inflight = this.waking.get(owner);
    if (inflight) {
      const woke = await inflight;
      if (opts.waitReady) await this.ensureWokeReady(owner);
      return woke;
    }
    const p = this.host.doWake(owner, opts).catch((e: unknown) => {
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
    const info = this.host.sessions.get(owner);
    if (!info || !this.host.pty.isLive(owner)) return;
    const driver = this.host.agents().of(info);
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
    const owner = this.host.sessions.resolve(id);
    if (this.claudeWakeReadyMs <= 0 || this.claudeReadySeen.has(owner)) return;
    const info = this.host.sessions.get(owner);
    if (!info || info.state !== 'starting' || !this.host.pty.isLive(owner)) return;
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

  signalClaudeReady(id: string): void {
    this.claudeReadySeen.add(id);
    const waiters = this.claudeReadyWaits.get(id);
    if (!waiters) return;
    for (const w of [...waiters]) w.resolve();
  }

  failClaudeReady(id: string, err: Error): void {
    this.claudeReadySeen.delete(id);
    const waiters = this.claudeReadyWaits.get(id);
    if (!waiters) return;
    for (const w of [...waiters]) w.reject(err);
  }

  onPtyDataReady(id: string, chunk: Buffer | string): void {
    if (!this.claudeReadyWaits.has(id) && this.host.sessions.get(id)?.state !== 'starting') return;
    const ready = Buffer.isBuffer(chunk) ? chunk.includes('\x1b[?2004h') : typeof chunk === 'string' && chunk.includes('\x1b[?2004h');
    if (ready) this.signalClaudeReady(id);
  }

  /** Closes out any sleeping tab of a task that was closed, dropped, or superseded by a new session. */
  dismissIdleSessionsForTask(root: string, taskId: string, exceptId?: string, reason: string = END_REASON_TASK_CLOSED): void {
    for (const s of this.host.sessions.listAllIn(root)) {
      if (s.task !== taskId || s.session_id === exceptId || !isIdleAsleep(s)) continue;
      s.end_reason = reason;
      s.updated = nowIso();
      this.host.persistSession(s);
      this.host.publish(s);
    }
  }

  dispose(): void {
    this.idleSleep.stop();
    for (const id of [...this.claudeReadyWaits.keys()]) this.failClaudeReady(id, new ChatRefusal(409, SEND_NOT_LIVE));
  }
}
