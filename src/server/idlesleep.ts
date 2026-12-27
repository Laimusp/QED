/**
 * Automatic idle sleep of free board sessions (T-312): periodically checks all live board-owned sessions across
 * projects (open, loose, away) and gracefully stops processes that have been idle for at least
 * `BoardSettings.idle_sleep_minutes` (default 4 h) with no active turn, subagents, background work, schedule/cron,
 * limit sleep, open TUI, pending review, close or move.
 *
 * Protected sessions have their idle clock continuously refreshed while protected so the full idle timeout starts
 * cleanly only once the work, subagent, cron or limit sleep finishes.
 */
import type { BoardSettings, SessionInfo } from '../shared/api.js';

/** How often the server checks live sessions for idle timeout. */
export const IDLE_SWEEP_MS = 60_000;
/** Short idle timeout for finished child subagents so fast follow-ups stay warm without leaking processes (T-408). */
export const SUBAGENT_IDLE_SLEEP_MINUTES = 10;
/** How long to wait for Claude Code `/exit` to terminate before falling back to `pty.kill`. */
export const IDLE_EXIT_GRACE_MS = 8_000;
/** Shorter wait when the user sends a message while a session is already exiting to idle sleep. */
export const IDLE_WAKE_EXIT_WAIT_MS = 1_000;

export type IdleSleepMode = 'graceful' | 'kill' | 'skip';

export interface IdleSleepHost {
  settings(): Pick<BoardSettings, 'idle_sleep' | 'idle_sleep_minutes'>;
  /** All live board-owned sessions (including finished child subagents) across all projects. */
  candidates(): SessionInfo[];
  /** Non-null reason why `info` must not be idle-slept right now (active work, active subagent, pending wake, cron, etc.). */
  protectReason(info: SessionInfo): string | null;
  /**
   * Optional per-session idle timeout override (ms). Return `null` to skip when disabled, `0` to clean up
   * immediately (e.g. orphaned finished subagents), or a positive duration (e.g. shorter window for finished subagents).
   * When omitted, uses `settings().idle_sleep` and `settings().idle_sleep_minutes`.
   */
  timeoutMs?(info: SessionInfo, cfg: Pick<BoardSettings, 'idle_sleep' | 'idle_sleep_minutes'>): number | null;
  /**
   * Marks `endAs(id, END_REASON_IDLE)`, logs the sleep event, and initiates shutdown.
   * `'graceful'` — `/exit` was sent (schedule fallback kill); `'kill'` — killed now; `'skip'` — could not stop.
   */
  sleep(info: SessionInfo, idleMinutes: number): IdleSleepMode;
  /** Fallback hard kill if a graceful `/exit` did not exit within `exitGraceMs`. */
  forceKill(id: string): void;
  /** True while the session's PTY is still live. */
  isLive(id: string): boolean;
  /** Reverts `endAs` if real activity proves `/exit` did not terminate the session. */
  keepRunning(id: string): void;
  log(line: string): void;
  now?: () => number;
  sweepMs?: number;
  exitGraceMs?: number;
}

interface PendingSleep {
  timer: NodeJS.Timeout | null;
  killed: boolean;
  done: Promise<void>;
  resolve: () => void;
}

function initialActiveMs(info: SessionInfo, now: number): number {
  for (const iso of [info.state_since, info.updated, info.started]) {
    if (!iso) continue;
    const parsed = Date.parse(iso);
    if (Number.isFinite(parsed)) return Math.min(parsed, now);
  }
  return now;
}

export class IdleSleepService {
  private readonly now: () => number;
  private readonly sweepMs: number;
  private readonly exitGraceMs: number;
  private readonly lastActive = new Map<string, number>();
  private readonly sleeping = new Map<string, PendingSleep>();
  private timer: NodeJS.Timeout | null = null;
  private started = false;

  constructor(private readonly host: IdleSleepHost) {
    this.now = host.now ?? (() => Date.now());
    this.sweepMs = host.sweepMs ?? IDLE_SWEEP_MS;
    this.exitGraceMs = host.exitGraceMs ?? IDLE_EXIT_GRACE_MS;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.timer = setInterval(() => this.tick(), this.sweepMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.started = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    for (const entry of this.sleeping.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.resolve();
    }
    this.sleeping.clear();
  }

  /** Re-evaluates right away when settings change (only if the service is running). */
  poke(): void {
    if (!this.started) return;
    this.tick();
  }

  /** Records real user or agent activity on `id`; cancels an aborted graceful `/exit` if a new turn ran. */
  touch(id: string, at = this.now(), opts: { cancelSleep?: boolean } = {}): void {
    this.lastActive.set(id, at);
    if (opts.cancelSleep && this.sleeping.has(id)) {
      this.finishPending(id);
      this.host.keepRunning(id);
    }
  }

  /** Restores the persisted idle timestamp after a server restart (`adoptPtys`). */
  restore(id: string, at: number): void {
    if (Number.isFinite(at) && at > 0) this.lastActive.set(id, Math.min(at, this.now()));
  }

  /** Persisted into `PtyMeta` across server restarts. */
  lastActiveAt(id: string): number | undefined {
    return this.lastActive.get(id);
  }

  /** True between initiating idle sleep and the PTY exit callback. */
  isSleeping(id: string): boolean {
    return this.sleeping.has(id);
  }

  /**
   * Waits for an in-flight idle-sleep shutdown to complete before waking the session on a new user message.
   * Escalates promptly to `forceKill` if a graceful `/exit` lingers so the user does not wait the full grace window.
   */
  async waitExit(id: string): Promise<void> {
    const entry = this.sleeping.get(id);
    if (!entry) return;
    const waitMs = Math.min(IDLE_WAKE_EXIT_WAIT_MS, this.exitGraceMs);
    const killTimer = setTimeout(() => {
      if (this.sleeping.get(id) !== entry || entry.killed) return;
      entry.killed = true;
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
      if (this.host.isLive(id)) this.host.forceKill(id);
    }, waitMs);
    killTimer.unref?.();
    try {
      await entry.done;
    } finally {
      clearTimeout(killTimer);
    }
  }

  /** Called when a session's PTY exits or the session is removed/restarted. */
  onExit(id: string): void {
    this.lastActive.delete(id);
    this.finishPending(id);
  }

  /** Drops all tracking for `id` (e.g. killSession). */
  forget(id: string): void {
    this.onExit(id);
  }

  /** Checks all candidates once and puts eligible idle sessions to sleep. Returns IDs put to sleep. */
  tick(): string[] {
    const cfg = this.host.settings();
    const defaultTimeoutMs = cfg.idle_sleep ? Math.max(1, cfg.idle_sleep_minutes) * 60_000 : null;
    if (defaultTimeoutMs === null && !this.host.timeoutMs) return [];
    const now = this.now();
    const slept: string[] = [];
    const seen = new Set<string>();

    for (const info of this.host.candidates()) {
      const id = info.session_id;
      seen.add(id);
      if (this.sleeping.has(id)) continue;

      const limitMs = this.host.timeoutMs ? this.host.timeoutMs(info, cfg) : defaultTimeoutMs;
      if (limitMs === null) continue;

      if (this.host.protectReason(info) !== null) {
        // Active work, active subagents, pending wakes, schedules/crons, limit sleep or TUI: keep idle clock at 0 until truly free.
        this.lastActive.set(id, now);
        continue;
      }

      let since = this.lastActive.get(id);
      if (since === undefined) {
        since = initialActiveMs(info, now);
        this.lastActive.set(id, since);
      }
      const elapsed = now - since;
      if (elapsed < limitMs) continue;

      const idleMinutes = limitMs === 0 ? Math.max(0, Math.round(elapsed / 60_000)) : Math.max(1, Math.round(elapsed / 60_000));
      if (this.initiateSleep(info, idleMinutes) !== 'skip') slept.push(id);
    }

    // Prune stale timestamps for sessions that disappeared without onExit
    for (const id of [...this.lastActive.keys()]) {
      if (!seen.has(id) && !this.sleeping.has(id)) this.lastActive.delete(id);
    }
    return slept;
  }

  /** Immediately puts `info` to idle sleep (used for parent cascade sleep and per-parent idle child trimming, T-408). */
  sleepNow(info: SessionInfo, idleMinutes = 0): boolean {
    if (this.sleeping.has(info.session_id)) return false;
    return this.initiateSleep(info, idleMinutes) !== 'skip';
  }

  private initiateSleep(info: SessionInfo, idleMinutes: number): IdleSleepMode {
    const id = info.session_id;
    const mode = this.host.sleep(info, idleMinutes);
    if (mode === 'skip') return 'skip';
    // Synchronous kill in a fake PTY may have already triggered `onExit(id)` inside `sleep()`
    if (!this.host.isLive(id)) {
      this.lastActive.delete(id);
      return mode;
    }

    let resolve!: () => void;
    const done = new Promise<void>((r) => {
      resolve = r;
    });
    const entry: PendingSleep = { timer: null, killed: mode === 'kill', done, resolve };
    if (mode === 'graceful') {
      entry.timer = setTimeout(() => {
        if (this.sleeping.get(id) !== entry || entry.killed) return;
        entry.timer = null;
        if (!this.host.isLive(id)) {
          this.finishPending(id);
          return;
        }
        entry.killed = true;
        this.host.log(`сон при простое: сессия ${id} не вышла по /exit за ${Math.round(this.exitGraceMs / 1000)} с — останавливаю процесс принудительно`);
        this.host.forceKill(id);
      }, this.exitGraceMs);
      entry.timer.unref?.();
    }
    this.sleeping.set(id, entry);
    return mode;
  }

  private finishPending(id: string): void {
    const entry = this.sleeping.get(id);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    this.sleeping.delete(id);
    entry.resolve();
  }
}
