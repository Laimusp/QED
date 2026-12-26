/**
 * Background cleanup of orphaned QED test/scratch folders and files in `os.tmpdir()` (T-392).
 *
 * Design goals (zero server freezes, low PC disk/CPU load even on 500k+ historical folders):
 * - 100% asynchronous (`fs.promises` only — zero `readFileSync`, zero `writeFileAtomic`/`Atomics.wait` on the server loop).
 * - Cooperative pacing budget (`sliceMs` / `opsPerSlice` + abortable `pauseMs` + adaptive backpressure when the event
 *   loop lags) applied across top-level scanning, recursive freshness checks, and recursive directory deletion so NTFS
 *   and Windows Defender stay responsive.
 * - Full freshness verification (`inspectTreeAge`) before deleting any candidate folder: skips folders with fresh
 *   `mtimeMs`/`birthtimeMs` on root OR any descendant, unknown reparse points, or unreadable subdirectories, and
 *   verifies root `{ dev, ino }` identity right before deletion.
 * - Strict allowlist (`isOrphanQedTempName`): never touches live runtime folders (`qed-codex`, `qed-images`,
 *   `qed-messages`, `qed-review`, `qed-merge`, `qed-status`), live tooling (`qed-mock-files-*`, `qed-chrome-*`),
 *   top-level symlinks/junctions, or unrelated user files/folders.
 * - Sleep/hibernation-resilient scheduling: lightweight periodic poll (`pollMs`, default 10 min, `unref()`'d) compares
 *   `now()` against the persisted last completed timestamp (`~/.qed/temp-clean.json`); overdue on startup runs after
 *   `startupDelayMs`; transient errors retry after `retryDelayMs` instead of waiting 24 hours.
 * - Periodic progress checkpoints during long sweeps without advancing `last_run_ms` until a full sweep completes;
 *   inter-process lock (`temp-clean.lock`) prevents concurrent QED servers from sweeping Temp simultaneously.
 * - Per-run `AbortController` makes `stop()` wake up sleeps immediately; opt-out via `QED_TEMP_CLEAN=off`.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { settingsPath } from '../shared/settings.js';
import { inspectTreeAge, isOrphanQedTempName, removeTempPath, type FileIdentity } from '../shared/temp.js';
import { pidAlive } from './proc.js';

/** Default interval between completed sweeps and minimum age of orphaned entries to delete (24 hours). */
export const TEMP_CLEAN_INTERVAL_MS = 24 * 60 * 60_000;
export const TEMP_CLEAN_MAX_AGE_MS = 24 * 60 * 60_000;
/** Short startup delay when an overdue sweep is due, so HTTP/WS/PTY startup finishes first. */
export const TEMP_CLEAN_STARTUP_DELAY_MS = 10_000;
/** Sleep-resilient schedule poll interval (10 min): catches wake-from-sleep without waiting another day. */
export const TEMP_CLEAN_POLL_MS = 10 * 60_000;
/** Retry delay after a transient failure opening `tmpDir` or acquiring the lock (15 min). */
export const TEMP_CLEAN_RETRY_MS = 15 * 60_000;
/** Periodic progress checkpoint interval during long sweeps (60 s). */
export const TEMP_CLEAN_PROGRESS_MS = 60_000;
/** Grace period before an empty/unreadable lock file can be treated as corrupt (handles non-hardlink filesystems). */
export const TEMP_CLEAN_LOCK_EMPTY_GRACE_MS = 5_000;
export const TEMP_CLEAN_STATE_NAME = 'temp-clean.json';
export const TEMP_CLEAN_LOCK_NAME = 'temp-clean.lock';

/** Gentle background pacing defaults: ~15 ms / 16 ops work slice followed by >= 50 ms abortable breather. */
export const TEMP_CLEAN_SLICE_MS = 15;
export const TEMP_CLEAN_OPS_PER_SLICE = 16;
export const TEMP_CLEAN_PAUSE_MS = 50;
export const TEMP_CLEAN_MAX_PAUSE_MS = 250;
const LAG_THRESHOLD_MS = 40;
const ASYNC_RENAME_RETRIES = 6;

export interface TempCleanState {
  last_run_at: string | null;
  last_run_ms: number | null;
  last_attempt_at?: string;
  phase?: 'idle' | 'running';
  scanned?: number;
  removed: number;
  failed: number;
}

export interface TempCleanResult {
  removed: number;
  failed: number;
  scanned: number;
  skippedFresh: number;
  interrupted: boolean;
  error?: string;
  locked?: boolean;
}

export interface TempCleanOptions {
  /** Temp folder to sweep (default `os.tmpdir()`). */
  tmpDir?: string;
  /** File storing last sweep timestamp and progress (default next to `settings.json`: `~/.qed/temp-clean.json`). */
  stateFile?: string;
  /** Settings file used to derive default `stateFile` when `stateFile` is omitted. */
  settingsFile?: string;
  /** Sweep interval in ms (default 24h). */
  intervalMs?: number;
  /** Minimum age of entries to delete in ms (default 24h). */
  maxAgeMs?: number;
  /** Delay before an overdue startup sweep begins (default 10 s; tests use 0). */
  startupDelayMs?: number;
  /** Lightweight wake/schedule check cadence (default 10 min). */
  pollMs?: number;
  /** Retry delay after transient scan error or busy lock (default 15 min). */
  retryDelayMs?: number;
  /** Progress checkpoint cadence during long sweeps (default 60 s). */
  progressEveryMs?: number;
  /** Pacing: max continuous work time per slice before pausing (default 15 ms). */
  sliceMs?: number;
  /** Pacing: max FS ops per slice before pausing (default 16). */
  opsPerSlice?: number;
  /** Pacing: base pause between slices in ms (default 50 ms; tests can pass 0). */
  pauseMs?: number;
  /** Pacing: max adaptive pause under event-loop lag (default 250 ms). */
  maxPauseMs?: number;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
  alive?: (pid: number) => boolean;
  log(line: string): void;
}

export function tempCleanStatePath(settingsFile?: string): string {
  return path.join(path.dirname(settingsFile ?? settingsPath()), TEMP_CLEAN_STATE_NAME);
}

function lockPathFor(stateFile: string): string {
  return path.join(path.dirname(stateFile), TEMP_CLEAN_LOCK_NAME);
}

function parseState(text: string): TempCleanState | null {
  try {
    const raw = JSON.parse(text) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const o = raw as Record<string, unknown>;
    let ms = typeof o.last_run_ms === 'number' && Number.isFinite(o.last_run_ms) && o.last_run_ms > 0 ? o.last_run_ms : null;
    if (ms === null && typeof o.last_run_at === 'string' && o.last_run_at) {
      const parsed = Date.parse(o.last_run_at);
      if (Number.isFinite(parsed) && parsed > 0) ms = parsed;
    }
    const at = ms !== null ? (typeof o.last_run_at === 'string' && o.last_run_at ? o.last_run_at : new Date(ms).toISOString()) : null;
    const removed = typeof o.removed === 'number' && Number.isFinite(o.removed) ? o.removed : 0;
    const failed = typeof o.failed === 'number' && Number.isFinite(o.failed) ? o.failed : 0;
    const scanned = typeof o.scanned === 'number' && Number.isFinite(o.scanned) ? o.scanned : undefined;
    const phase = o.phase === 'idle' || o.phase === 'running' ? o.phase : undefined;
    const last_attempt_at = typeof o.last_attempt_at === 'string' ? o.last_attempt_at : undefined;
    return { last_run_at: at, last_run_ms: ms, last_attempt_at, phase, scanned, removed, failed };
  } catch {
    return null;
  }
}

/** Synchronous reader kept for test assertions and diagnostics; the service itself uses async I/O. */
export function readTempCleanState(file: string): TempCleanState | null {
  try {
    return parseState(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

async function readTempCleanStateAsync(file: string): Promise<TempCleanState | null> {
  try {
    return parseState(await fsp.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(t);
      resolve();
    };
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    t.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

const RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

/** Fully asynchronous atomic file write with abortable retry pauses (never calls `Atomics.wait`). */
async function writeFileAtomicAsync(file: string, content: string, signal?: AbortSignal): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  await fsp.writeFile(tmp, content, 'utf8');
  for (let attempt = 1; ; attempt++) {
    try {
      await fsp.rename(tmp, file);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? '';
      if (signal?.aborted || attempt >= ASYNC_RENAME_RETRIES || !RENAME_RETRY_CODES.has(code)) {
        await fsp.rm(tmp, { force: true }).catch(() => undefined);
        throw e;
      }
      await sleepAbortable(attempt * 20, signal);
    }
  }
}

interface LockInfo {
  pid: number;
  owner: string;
  started_at: number;
  updated_at: number;
}

class PacingBudget {
  private sliceStart = Date.now();
  private opsInSlice = 0;
  private currentPauseMs: number;

  constructor(
    private readonly sliceMs: number,
    private readonly opsPerSlice: number,
    private readonly basePauseMs: number,
    private readonly maxPauseMs: number,
    private readonly signal: AbortSignal,
  ) {
    this.currentPauseMs = basePauseMs;
  }

  async step(): Promise<void> {
    if (this.signal.aborted) return;
    this.opsInSlice++;
    const elapsed = Date.now() - this.sliceStart;
    if (this.opsInSlice < this.opsPerSlice && elapsed < this.sliceMs) return;
    this.opsInSlice = 0;
    if (this.currentPauseMs > 0) {
      const expected = Date.now() + this.currentPauseMs;
      await sleepAbortable(this.currentPauseMs, this.signal);
      if (this.signal.aborted) return;
      const lag = Date.now() - expected;
      if (lag > LAG_THRESHOLD_MS) {
        this.currentPauseMs = Math.min(this.maxPauseMs, Math.max(this.basePauseMs, this.currentPauseMs * 2));
      } else if (this.currentPauseMs > this.basePauseMs) {
        this.currentPauseMs = Math.max(this.basePauseMs, Math.floor(this.currentPauseMs / 2));
      }
    } else {
      await new Promise<void>((r) => setImmediate(r));
    }
    this.sliceStart = Date.now();
  }
}

export class TempCleanService {
  private readonly tmpDir: string;
  private readonly stateFile: string;
  private readonly lockFile: string;
  private readonly intervalMs: number;
  private readonly maxAgeMs: number;
  private readonly startupDelayMs: number;
  private readonly pollMs: number;
  private readonly retryDelayMs: number;
  private readonly progressEveryMs: number;
  private readonly sliceMs: number;
  private readonly opsPerSlice: number;
  private readonly pauseMs: number;
  private readonly maxPauseMs: number;
  private readonly now: () => number;
  private readonly env: NodeJS.ProcessEnv;
  private readonly alive: (pid: number) => boolean;

  private controller: AbortController | null = null;
  private startupTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private scheduleInFlight: Promise<void> | null = null;
  private inFlight: Promise<TempCleanResult> | null = null;
  private lastCompletedMs: number | null | undefined = undefined;
  private retryNotBeforeMs = 0;

  constructor(private readonly o: TempCleanOptions) {
    this.tmpDir = o.tmpDir ?? os.tmpdir();
    this.stateFile = o.stateFile ?? tempCleanStatePath(o.settingsFile);
    this.lockFile = lockPathFor(this.stateFile);
    this.intervalMs = Math.max(1, o.intervalMs ?? TEMP_CLEAN_INTERVAL_MS);
    this.maxAgeMs = Math.max(0, o.maxAgeMs ?? TEMP_CLEAN_MAX_AGE_MS);
    this.startupDelayMs = Math.max(0, o.startupDelayMs ?? TEMP_CLEAN_STARTUP_DELAY_MS);
    this.pollMs = Math.max(1, o.pollMs ?? Math.min(TEMP_CLEAN_POLL_MS, this.intervalMs));
    this.retryDelayMs = Math.max(1, o.retryDelayMs ?? TEMP_CLEAN_RETRY_MS);
    this.progressEveryMs = Math.max(1, o.progressEveryMs ?? TEMP_CLEAN_PROGRESS_MS);
    this.sliceMs = Math.max(1, o.sliceMs ?? TEMP_CLEAN_SLICE_MS);
    this.opsPerSlice = Math.max(1, o.opsPerSlice ?? TEMP_CLEAN_OPS_PER_SLICE);
    this.pauseMs = Math.max(0, o.pauseMs ?? TEMP_CLEAN_PAUSE_MS);
    this.maxPauseMs = Math.max(this.pauseMs, o.maxPauseMs ?? TEMP_CLEAN_MAX_PAUSE_MS);
    this.now = o.now ?? (() => Date.now());
    this.env = o.env ?? process.env;
    this.alive = o.alive ?? pidAlive;
  }

  /** Starts startup check + sleep-resilient daily schedule (skipped when `QED_TEMP_CLEAN=off`). */
  start(): void {
    if (this.controller && !this.controller.signal.aborted) return;
    if (this.env.QED_TEMP_CLEAN === 'off') return;
    const ctrl = new AbortController();
    this.controller = ctrl;
    this.lastCompletedMs = undefined;
    this.retryNotBeforeMs = 0;

    this.startupTimer = setTimeout(() => {
      this.startupTimer = null;
      void this.checkSchedule(ctrl.signal);
    }, this.startupDelayMs);
    this.startupTimer.unref?.();

    this.pollTimer = setInterval(() => {
      void this.checkSchedule(ctrl.signal);
    }, this.pollMs);
    this.pollTimer.unref?.();
  }

  /** Immediately aborts active pauses/timers and signals any active sweep to exit cooperatively. */
  stop(): void {
    const ctrl = this.controller;
    this.controller = null;
    if (this.startupTimer) clearTimeout(this.startupTimer);
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.startupTimer = null;
    this.pollTimer = null;
    ctrl?.abort();
  }

  /** Waits for any active schedule check or sweep to finish (or up to `timeoutMs` when provided). */
  async waitIdle(timeoutMs?: number): Promise<void> {
    const drain = async () => {
      while (this.scheduleInFlight || this.inFlight) {
        if (this.scheduleInFlight) await this.scheduleInFlight;
        if (this.inFlight) await this.inFlight;
      }
    };
    if (!this.scheduleInFlight && !this.inFlight) return;
    if (timeoutMs === undefined) {
      await drain();
      return;
    }
    await Promise.race([
      drain(),
      new Promise<void>((r) => {
        const t = setTimeout(r, timeoutMs);
        t.unref?.();
      }),
    ]);
  }

  /** Runs one asynchronous sweep pass; concurrent callers share the in-flight pass. */
  sweep(): Promise<TempCleanResult> {
    if (this.inFlight) return this.inFlight;
    const signal = this.controller?.signal ?? new AbortController().signal;
    const p = this.runSweep(signal)
      .catch((e) => {
        this.o.log(`автоочистка временных файлов: ${(e as Error).message}`);
        return { removed: 0, failed: 0, scanned: 0, skippedFresh: 0, interrupted: false, error: (e as Error).message };
      })
      .finally(() => {
        if (this.inFlight === p) this.inFlight = null;
      });
    this.inFlight = p;
    return p;
  }

  private checkSchedule(signal: AbortSignal): Promise<void> {
    if (signal.aborted || this.inFlight || this.scheduleInFlight) return this.scheduleInFlight ?? Promise.resolve();
    const p = this.runCheckSchedule(signal).finally(() => {
      if (this.scheduleInFlight === p) this.scheduleInFlight = null;
    });
    this.scheduleInFlight = p;
    return p;
  }

  private async runCheckSchedule(signal: AbortSignal): Promise<void> {
    if (signal.aborted || this.inFlight) return;
    const now = this.now();
    if (now < this.retryNotBeforeMs) return;

    if (this.lastCompletedMs === undefined) {
      const saved = await readTempCleanStateAsync(this.stateFile);
      if (signal.aborted) return;
      this.lastCompletedMs = saved?.last_run_ms ?? null;
    }
    const last = this.lastCompletedMs;
    if (last !== null) {
      if (last > now) {
        // Clock moved backwards: clamp to now so we wait one normal interval rather than indefinitely.
        this.lastCompletedMs = now;
        return;
      }
      if (now - last < this.intervalMs) return;
    }

    const res = await this.sweep();
    if (signal.aborted) return;
    if (res.error || res.locked) {
      this.retryNotBeforeMs = this.now() + this.retryDelayMs;
    }
  }

  private async acquireLock(owner: string): Promise<boolean> {
    await fsp.mkdir(path.dirname(this.lockFile), { recursive: true }).catch(() => undefined);
    const now = this.now();
    const payload: LockInfo = { pid: process.pid, owner, started_at: now, updated_at: now };
    const body = `${JSON.stringify(payload)}\n`;

    const tryCreate = async (): Promise<'ok' | 'exists' | 'error'> => {
      const tmp = `${this.lockFile}.tmp-${process.pid}-${owner.slice(0, 8)}`;
      try {
        await fsp.writeFile(tmp, body, 'utf8');
        try {
          // Atomic exclusive create with complete JSON already written: eliminates empty-lock-file race.
          await fsp.link(tmp, this.lockFile);
          await fsp.rm(tmp, { force: true }).catch(() => undefined);
          return 'ok';
        } catch (e) {
          await fsp.rm(tmp, { force: true }).catch(() => undefined);
          const code = (e as NodeJS.ErrnoException).code ?? '';
          if (code === 'EEXIST') return 'exists';
          if (code !== 'EPERM' && code !== 'EXDEV' && code !== 'ENOSYS' && code !== 'ENOTSUP') return 'error';
        }
      } catch {
        await fsp.rm(tmp, { force: true }).catch(() => undefined);
      }
      // Fallback for volumes without hard links: exclusive create with write immediately following.
      try {
        const fh = await fsp.open(this.lockFile, 'wx');
        try {
          await fh.writeFile(body, 'utf8');
        } finally {
          await fh.close().catch(() => undefined);
        }
        return 'ok';
      } catch (e) {
        return (e as NodeJS.ErrnoException).code === 'EEXIST' ? 'exists' : 'error';
      }
    };

    for (let attempt = 0; attempt < 2; attempt++) {
      const created = await tryCreate();
      if (created === 'ok') return true;
      if (created === 'error') return false;

      let existing: Partial<LockInfo> | null = null;
      try {
        existing = JSON.parse(await fsp.readFile(this.lockFile, 'utf8')) as Partial<LockInfo>;
      } catch {
        existing = null;
      }
      const pid = typeof existing?.pid === 'number' && Number.isInteger(existing.pid) && existing.pid > 0 ? existing.pid : 0;
      if (pid > 0) {
        // Never steal a lock from a confirmed live process, even during a long single-tree cleanup.
        if (this.alive(pid)) return false;
      } else {
        // Unreadable or empty lock file: wait past grace period so a concurrent fallback writer is never interrupted.
        let st: fs.Stats;
        try {
          st = await fsp.stat(this.lockFile);
        } catch {
          continue;
        }
        const age = Math.abs(Date.now() - st.mtimeMs);
        if (age < TEMP_CLEAN_LOCK_EMPTY_GRACE_MS) return false;
      }
      await fsp.rm(this.lockFile, { force: true }).catch(() => undefined);
    }
    return false;
  }

  /** Refreshes lock heartbeat; returns `false` if ownership was lost so the caller aborts immediately. */
  private async refreshLock(owner: string, signal: AbortSignal): Promise<boolean> {
    const now = this.now();
    const payload: LockInfo = { pid: process.pid, owner, started_at: now, updated_at: now };
    try {
      const cur = JSON.parse(await fsp.readFile(this.lockFile, 'utf8')) as Partial<LockInfo>;
      if (cur.owner !== owner) return false;
      payload.started_at = typeof cur.started_at === 'number' ? cur.started_at : now;
      await writeFileAtomicAsync(this.lockFile, `${JSON.stringify(payload)}\n`, signal);
      return true;
    } catch {
      return false;
    }
  }

  private async releaseLock(owner: string): Promise<void> {
    try {
      const cur = JSON.parse(await fsp.readFile(this.lockFile, 'utf8')) as Partial<LockInfo>;
      if (cur.owner !== owner) return;
      await fsp.rm(this.lockFile, { force: true });
    } catch {
      /* best effort */
    }
  }

  private async saveState(
    completedMs: number | null,
    phase: 'idle' | 'running',
    counts: { scanned: number; removed: number; failed: number },
    signal?: AbortSignal,
  ): Promise<void> {
    const attemptIso = new Date(this.now()).toISOString();
    const state: TempCleanState = {
      last_run_at: completedMs !== null ? new Date(completedMs).toISOString() : null,
      last_run_ms: completedMs,
      last_attempt_at: attemptIso,
      phase,
      scanned: counts.scanned,
      removed: counts.removed,
      failed: counts.failed,
    };
    try {
      await writeFileAtomicAsync(this.stateFile, `${JSON.stringify(state, null, 2)}\n`, signal);
    } catch (e) {
      if (!signal?.aborted) {
        this.o.log(`автоочистка временных файлов: не сохранено время последней очистки — ${(e as Error).message}`);
      }
    }
  }

  private async runSweep(signal: AbortSignal): Promise<TempCleanResult> {
    if (signal.aborted) {
      return { removed: 0, failed: 0, scanned: 0, skippedFresh: 0, interrupted: true };
    }
    const owner = randomUUID();
    if (!(await this.acquireLock(owner))) {
      return { removed: 0, failed: 0, scanned: 0, skippedFresh: 0, interrupted: false, locked: true };
    }

    let removed = 0;
    let failed = 0;
    let scanned = 0;
    let skippedFresh = 0;
    let interrupted = false;
    const sweepCtrl = new AbortController();
    const onParentAbort = () => sweepCtrl.abort();
    if (signal.aborted) sweepCtrl.abort();
    else signal.addEventListener('abort', onParentAbort, { once: true });
    const sweepSignal = sweepCtrl.signal;

    const prevCompleted = this.lastCompletedMs ?? (await readTempCleanStateAsync(this.stateFile))?.last_run_ms ?? null;
    const budget = new PacingBudget(this.sliceMs, this.opsPerSlice, this.pauseMs, this.maxPauseMs, sweepSignal);

    // Keep lock heartbeat & progress checkpoint running independently even during a very large single-tree removal.
    const heartbeat = setInterval(() => {
      if (sweepSignal.aborted) return;
      void this.refreshLock(owner, sweepSignal).then((owned) => {
        if (!owned && !sweepSignal.aborted) {
          interrupted = true;
          sweepCtrl.abort();
          return;
        }
        if (!sweepSignal.aborted) {
          return this.saveState(prevCompleted, 'running', { scanned, removed, failed }, sweepSignal);
        }
      });
    }, this.progressEveryMs);
    heartbeat.unref?.();

    try {
      let dir: fs.Dir;
      try {
        dir = await fsp.opendir(this.tmpDir);
      } catch (e) {
        return { removed: 0, failed: 0, scanned: 0, skippedFresh: 0, interrupted: false, error: (e as Error).message };
      }

      try {
        while (true) {
          if (sweepSignal.aborted) {
            interrupted = true;
            break;
          }
          const entry = await dir.read();
          if (!entry) break;
          scanned++;
          await budget.step();
          if (sweepSignal.aborted) {
            interrupted = true;
            break;
          }

          if (entry.isSymbolicLink()) continue;
          const isDir = entry.isDirectory();
          const isFile = entry.isFile();
          if (!isDir && !isFile) continue;
          if (!isOrphanQedTempName(entry.name, isDir)) continue;

          const full = path.join(this.tmpDir, entry.name);
          let st: fs.Stats;
          try {
            st = await fsp.lstat(full);
          } catch {
            continue;
          }
          if (st.isSymbolicLink()) continue;

          const cutoffMs = this.now() - this.maxAgeMs;
          const identity: FileIdentity = { dev: st.dev, ino: st.ino };
          if (isDir) {
            const verdict = await inspectTreeAge(full, cutoffMs, {
              signal: sweepSignal,
              onStep: () => budget.step(),
              expectedIdentity: identity,
            });
            if (verdict === 'stopped') {
              interrupted = true;
              break;
            }
            if (verdict !== 'old') {
              if (verdict === 'fresh') skippedFresh++;
              continue;
            }
          } else {
            const birthFresh = typeof st.birthtimeMs === 'number' && st.birthtimeMs > 0 && st.birthtimeMs > cutoffMs;
            if (!Number.isFinite(st.mtimeMs) || st.mtimeMs > cutoffMs || birthFresh) {
              skippedFresh++;
              continue;
            }
          }

          const ok = await removeTempPath(full, {
            signal: sweepSignal,
            onStep: () => budget.step(),
            expectedIdentity: identity,
          });
          if (sweepSignal.aborted) {
            interrupted = true;
            break;
          }
          if (ok) removed++;
          else failed++;
        }
      } finally {
        await dir.close().catch(() => undefined);
      }

      if (!interrupted && !sweepSignal.aborted) {
        const doneMs = this.now();
        this.lastCompletedMs = doneMs;
        this.retryNotBeforeMs = 0;
        await this.saveState(doneMs, 'idle', { scanned, removed, failed }, sweepSignal);
        if (removed > 0 || failed > 0) {
          this.o.log(`автоочистка временных файлов: удалено ${removed}${failed > 0 ? `, не удалось удалить: ${failed}` : ''}`);
        }
      } else {
        // Stopped mid-sweep or lost lock ownership: keep `prevCompleted` unchanged so next start resumes promptly.
        await this.saveState(prevCompleted, 'idle', { scanned, removed, failed });
      }
      return { removed, failed, scanned, skippedFresh, interrupted };
    } finally {
      clearInterval(heartbeat);
      signal.removeEventListener('abort', onParentAbort);
      await this.releaseLock(owner);
    }
  }
}
