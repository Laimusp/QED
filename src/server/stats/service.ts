/**
 * Background statistics service held by `App` (T-401): spawns the isolated Node worker process (`worker.ts`),
 * triggers incremental scans on startup and every `STATS_POLL_MS`, and serves `GET /api/stats/summary` and
 * `GET /api/stats` asynchronously without ever calling `node:sqlite` on the server's main thread.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { StatsHarnessFilter, StatsPeriod, StatsResponse, StatsSummaryResponse } from '../../shared/api.js';
import { claudeHome, codexHome } from '../../shared/journal.js';
import { allClaudeHomes, allCodexHomes } from '../../shared/accounts.js';
import { PACKAGE_ROOT } from '../../shared/self.js';
import { qedHome } from '../../shared/settings.js';
import type { StatsPaths } from './indexer.js';
import { statsDbPath } from './schema.js';
import type { WorkerMessage, WorkerRequest } from './worker.js';

export const STATS_POLL_MS = 60_000;
export const STATS_STARTUP_DELAY_MS = 600;
export const STATS_REFRESH_COOLDOWN_MS = 5_000;
const RPC_TIMEOUT_MS = 15_000;
const INDEX_WAIT_MS = 12_000;

export interface StatsServiceOptions {
  /** Overrides for tests (default resolves `~/.qed`, `~/.claude`, `~/.codex`, `~`). */
  paths?: StatsPaths;
  /** Override SQLite file path (default `<qedHome>/stats.sqlite`). */
  dbPath?: string;
  /** Read current board IANA timezone dynamically (`settings.time_zone`). */
  timeZone?: () => string | undefined;
  pollMs?: number;
  startupDelayMs?: number;
  log?: (line: string) => void;
}

/** Command to spawn the worker in both compiled `dist/` and `tsx`/vitest dev runs without console flashes on Windows. */
export function statsWorkerCommand(): string[] {
  const here = fileURLToPath(import.meta.url);
  const dir = path.dirname(here);
  if (here.endsWith('.ts')) {
    return [
      process.execPath,
      '--no-warnings',
      '--import',
      pathToFileURL(path.join(PACKAGE_ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href,
      path.join(dir, 'worker.ts'),
    ];
  }
  return [process.execPath, '--no-warnings', path.join(dir, 'worker.js')];
}

export function defaultStatsPaths(qedHomeDir?: string, env: NodeJS.ProcessEnv = process.env): StatsPaths {
  const qedDir = qedHomeDir ?? qedHome(env);
  return {
    qedHome: qedDir,
    claudeHome: claudeHome(env),
    codexHome: codexHome(env),
    claudeHomes: allClaudeHomes(env, qedDir),
    codexHomes: allCodexHomes(env, qedDir),
    userHome: os.homedir(),
  };
}

interface PendingCall {
  resolve: (msg: WorkerMessage) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

type StatsRpcBody =
  | { op: 'updatePaths'; paths: StatsPaths }
  | { op: 'index'; timeZone?: string }
  | { op: 'summary'; timeZone?: string }
  | { op: 'stats'; period: StatsPeriod; harness: StatsHarnessFilter; timeZone?: string };

export class StatsService {
  private paths: StatsPaths;
  private readonly dbPath: string;
  private readonly getTimeZone: () => string | undefined;
  private readonly pollMs: number;
  private readonly startupDelayMs: number;
  private readonly log: (line: string) => void;

  private child: ChildProcess | null = null;
  private initPromise: Promise<void> | null = null;
  private ready = false;
  private stopped = false;
  private nextId = 1;
  private readonly pending = new Map<number, PendingCall>();
  private stdoutBuf = '';

  private startTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private lastSummary: StatsSummaryResponse | null = null;
  private lastRefreshAt = 0;

  constructor(opts: StatsServiceOptions = {}) {
    this.paths = opts.paths ?? defaultStatsPaths();
    this.dbPath = opts.dbPath ?? statsDbPath(this.paths.qedHome);
    this.getTimeZone = opts.timeZone ?? (() => this.paths.timeZone);
    this.pollMs = opts.pollMs ?? STATS_POLL_MS;
    this.startupDelayMs = opts.startupDelayMs ?? STATS_STARTUP_DELAY_MS;
    this.log = opts.log ?? (() => undefined);
  }

  /** Updates account root lists when new Claude/Codex accounts are added or removed (T-418). */
  updateAccountHomes(claudeHomes: string[], codexHomes: string[]): void {
    this.paths = { ...this.paths, claudeHomes, codexHomes };
    if (this.ready && this.child && this.child.exitCode === null) {
      void this.rpc({ op: 'updatePaths', paths: this.paths }, RPC_TIMEOUT_MS).catch(() => undefined);
    }
  }

  /** Starts periodic background indexing (called by `qed serve`, omitted in unrelated unit tests). */
  start(): void {
    if (this.stopped || this.startTimer || this.pollTimer) return;
    this.startTimer = setTimeout(() => {
      this.startTimer = null;
      if (this.stopped) return;
      void this.triggerBackgroundIndex();
      this.pollTimer = setInterval(() => {
        if (!this.stopped) void this.triggerBackgroundIndex();
      }, this.pollMs);
      this.pollTimer.unref?.();
    }, this.startupDelayMs);
    this.startTimer.unref?.();
  }

  /** Stops timers and shuts down the background worker cleanly. */
  stop(): void {
    this.stopped = true;
    if (this.startTimer) {
      clearTimeout(this.startTimer);
      this.startTimer = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    const child = this.child;
    this.child = null;
    this.ready = false;
    this.initPromise = null;
    this.failPending('служба статистики остановлена');
    if (child && child.exitCode === null) {
      try {
        child.stdin?.write(`${JSON.stringify({ id: 0, op: 'close' })}\n`);
        child.stdin?.end();
      } catch {
        /* ignore */
      }
      const killTimer = setTimeout(() => {
        if (child.exitCode === null) {
          try {
            child.kill();
          } catch {
            /* ignore */
          }
        }
      }, 1000);
      killTimer.unref?.();
    }
  }

  /** Lightweight summary for the header entry button (`GET /api/stats/summary`). */
  async getSummary(): Promise<StatsSummaryResponse> {
    if (this.lastSummary && this.lastSummary.updated_at && !this.stopped) {
      // Trigger lazy background warm-up if worker never ran yet
      if (!this.child && !this.initPromise) void this.triggerBackgroundIndex();
      return this.lastSummary;
    }
    await this.ensureWorker();
    const res = await this.rpc({ op: 'summary', timeZone: this.getTimeZone() }, RPC_TIMEOUT_MS);
    if (res && 'ok' in res && res.ok && res.summary) {
      if (res.summary.updated_at) {
        this.lastSummary = res.summary;
        return res.summary;
      }
      // Fresh DB before the first indexing pass completes: kick off background index immediately
      // and tell the UI it is indexing so it re-polls shortly instead of waiting 2 minutes.
      void this.triggerBackgroundIndex();
      return { ...res.summary, indexing: true };
    }
    return {
      streak_current: 0,
      streak_record: 0,
      active_today: false,
      indexing: false,
      updated_at: null,
    };
  }

  /** Full statistics payload (`GET /api/stats?period=...&harness=...[&refresh=1]`). */
  async getStats(period: StatsPeriod, harness: StatsHarnessFilter, refresh = false): Promise<StatsResponse> {
    await this.ensureWorker();
    const tz = this.getTimeZone();
    if (refresh && Date.now() - this.lastRefreshAt >= STATS_REFRESH_COOLDOWN_MS) {
      this.lastRefreshAt = Date.now();
      const idx = await this.rpc({ op: 'index', timeZone: tz }, INDEX_WAIT_MS).catch(() => null);
      if (idx && 'ok' in idx && idx.ok && idx.summary) this.lastSummary = idx.summary;
    } else if (!this.lastSummary?.updated_at && Date.now() - this.lastRefreshAt >= STATS_REFRESH_COOLDOWN_MS) {
      // First ever request before initial background index finished: kick off index and wait briefly.
      this.lastRefreshAt = Date.now();
      const idx = await this.rpc({ op: 'index', timeZone: tz }, INDEX_WAIT_MS).catch(() => null);
      if (idx && 'ok' in idx && idx.ok && idx.summary) this.lastSummary = idx.summary;
    }
    const res = await this.rpc({ op: 'stats', period, harness, timeZone: tz }, RPC_TIMEOUT_MS);
    if (!res || !('ok' in res) || !res.ok || !res.stats) {
      const msg = res && 'error' in res ? res.error : 'не удалось прочитать статистику';
      throw new Error(msg);
    }
    return res.stats;
  }

  /** Explicit indexing pass (used by periodic timer and tests). */
  async indexNow(): Promise<StatsSummaryResponse | null> {
    await this.ensureWorker();
    const res = await this.rpc({ op: 'index', timeZone: this.getTimeZone() }, 120_000);
    if (res && 'ok' in res && res.ok && res.summary) {
      this.lastSummary = res.summary;
      return res.summary;
    }
    return this.lastSummary;
  }

  private async triggerBackgroundIndex(): Promise<void> {
    if (this.stopped) return;
    try {
      await this.ensureWorker();
      this.lastRefreshAt = Date.now();
      const res = await this.rpc({ op: 'index', timeZone: this.getTimeZone() }, 120_000);
      if (res && 'ok' in res && res.ok && res.summary) {
        this.lastSummary = res.summary;
      }
    } catch (e) {
      if (!this.stopped) this.log(`статистика: фоновый подсчёт не завершился: ${(e as Error).message}`);
    }
  }

  private ensureWorker(): Promise<void> {
    if (this.stopped) return Promise.reject(new Error('служба статистики остановлена'));
    if (this.ready && this.child && this.child.exitCode === null) return Promise.resolve();
    if (this.initPromise) return this.initPromise;

    const p = new Promise<void>((resolve, reject) => {
      const [cmd, ...args] = statsWorkerCommand();
      const child = spawn(cmd, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        cwd: os.homedir(),
      });
      this.child = child;
      this.stdoutBuf = '';

      let errTail = '';
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        if (errTail.length < 2000) errTail += chunk;
      });

      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        this.stdoutBuf += chunk;
        for (;;) {
          const nl = this.stdoutBuf.indexOf('\n');
          if (nl < 0) break;
          const line = this.stdoutBuf.slice(0, nl).trim();
          this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
          if (!line) continue;
          try {
            const msg = JSON.parse(line) as WorkerMessage;
            this.onWorkerMessage(msg);
          } catch {
            /* ignore non-JSON line */
          }
        }
      });

      child.on('error', (e: Error) => {
        if (this.child === child) {
          this.child = null;
          this.ready = false;
        }
        this.failPending(`процесс статистики не запустился: ${e.message}`);
        reject(e);
      });

      child.on('exit', (code) => {
        if (this.child === child) {
          this.child = null;
          this.ready = false;
        }
        const detail = errTail.trim().split(/\r?\n/)[0] ?? '';
        this.failPending(`процесс статистики завершился (код ${code ?? '?'})${detail ? `: ${detail}` : ''}`);
      });

      const initPaths: StatsPaths = { ...this.paths, timeZone: this.getTimeZone() };
      this.sendRaw(child, { id: this.nextId++, op: 'init', dbPath: this.dbPath, paths: initPaths }, RPC_TIMEOUT_MS)
        .then((res) => {
          if (res && 'ok' in res && res.ok) {
            this.ready = true;
            if (res.summary) this.lastSummary = res.summary;
            resolve();
          } else {
            const why = res && 'error' in res ? res.error : 'ошибка запуска базы статистики';
            reject(new Error(why));
          }
        })
        .catch(reject);
    }).finally(() => {
      if (this.initPromise === p) this.initPromise = null;
    });

    this.initPromise = p;
    return p;
  }

  private onWorkerMessage(msg: WorkerMessage): void {
    if ('event' in msg && msg.event === 'summary') {
      this.lastSummary = msg.summary;
      return;
    }
    if ('id' in msg) {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      clearTimeout(pending.timer);
      pending.resolve(msg);
    }
  }

  private failPending(reason: string): void {
    const err = new Error(reason);
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      this.pending.delete(id);
      p.reject(err);
    }
  }

  private rpc(body: StatsRpcBody, timeoutMs: number): Promise<WorkerMessage> {
    if (!this.child || this.child.exitCode !== null) {
      return Promise.reject(new Error('процесс статистики не запущен'));
    }
    const req = { id: this.nextId++, ...body } as WorkerRequest;
    return this.sendRaw(this.child, req, timeoutMs);
  }

  private sendRaw(child: ChildProcess, req: WorkerRequest, timeoutMs: number): Promise<WorkerMessage> {
    return new Promise((resolve, reject) => {
      const id = req.id;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('превышено время ответа процесса статистики'));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        child.stdin?.write(`${JSON.stringify(req)}\n`, (err) => {
          if (err && this.pending.has(id)) {
            this.pending.delete(id);
            clearTimeout(timer);
            reject(err);
          }
        });
      } catch (e) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(e as Error);
      }
    });
  }
}
