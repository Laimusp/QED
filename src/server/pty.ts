/**
 * PtyManager: spawns processes in a pseudo-terminal (@lydell/node-pty, ConPTY on Windows), keeps per session a mirror
 * of the screen (snapshot for a terminal attached later) and a bounded ring of raw output (fallback), forwards output
 * chunks and exit events. Knows nothing about tasks or HTTP.
 */
import { EventEmitter } from 'node:events';
import { spawn as ptySpawn, type IPty } from '@lydell/node-pty';
import { LIMITS } from '../shared/schema.js';
import { TerminalMirror, type MirrorSnapshot } from './mirror.js';
import { killProcess } from './proc.js';

export interface PtySpawnOptions {
  id: string;
  file: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  cols: number;
  rows: number;
  /**
   * what the server needs to take the session back after its restart (T-173, App.ptyMeta): the terminal holder keeps it
   * next to the pty and hands it to the next server; an in-process manager has no next server and ignores it
   */
  meta?: unknown;
}

/** A terminal the holder kept across a server restart (T-173): the next server takes it as its own session. */
export interface AdoptedPty {
  id: string;
  pid: number;
  /** ms: when the holder learned `pid` with the process running — a kill by the pid is checked by it (T-198); 0 — unknown */
  pid_at?: number;
  live: boolean;
  killed: boolean;
  /** the exit code of a session that ended while no server was there */
  exitCode?: number;
  cols: number;
  rows: number;
  /** what the server gave with `spawn` or `setMeta` (App.ptyMeta), as it gave it */
  meta: unknown;
}

/**
 * The terminals of the server: `PtyManager` in its own process (tests, a server on port 0), or the terminal holder
 * (ptyclient.ts, T-173) — a process of its own that keeps Claude Code running while the server restarts. The optional
 * members are the holder's; the in-process manager and test fakes have none of them.
 */
export interface PtyBackend {
  spawn(o: PtySpawnOptions): { pid: number };
  has(id: string): boolean;
  isLive(id: string): boolean;
  pid(id: string): number | undefined;
  wasKilled(id: string): boolean;
  liveIds(): string[];
  write(id: string, data: string): boolean;
  resize(id: string, cols: number, rows: number): boolean;
  scrollback(id: string): Buffer;
  snapshot(id: string): Promise<{ data: Buffer; seq: number; cols: number; rows: number } | null>;
  screen(id: string): Promise<string[] | null>;
  kill(id: string): boolean;
  release(id: string): void;
  killAll(): void;
  on(event: 'data', listener: (id: string, chunk: Buffer, seq: number) => void): this;
  on(event: 'exit', listener: (id: string, exitCode: number, signal?: number) => void): this;
  on(event: 'pid', listener: (id: string, pid: number) => void): this;
  /** the holder could not start the process: why, for a person (an `exit` with -1 follows) */
  on(event: 'spawn-error', listener: (id: string, message: string) => void): this;
  off(event: string, listener: (...args: any[]) => void): this;
  emit(event: 'data', id: string, chunk: Buffer, seq: number): boolean;
  emit(event: 'exit', id: string, exitCode: number, signal?: number): boolean;
  emit(event: 'pid', id: string, pid: number): boolean;
  /** true — the sessions can outlive this server: a restart lets go of them instead of closing them */
  readonly keepsSessions?: boolean;
  /** the process id of the terminal holder (QED.exe ends it after a full stop that had to kill the server) */
  readonly hostPid?: number;
  /** ms: a moment `hostPid` surely was the holder — its own word in `hello` (T-198); 0 — unknown */
  readonly hostAt?: number;
  /** the sessions that were already running when this server started (its restart) */
  adopted?(): AdoptedPty[];
  /** what the holder keeps for the next server (`PtySpawnOptions.meta`), anew */
  setMeta?(id: string, meta: unknown): void;
  /** a restart: lets go of the holder, every session keeps running in it */
  detach?(): Promise<void>;
  /** a full stop: the holder closes (its sessions were killed before) */
  close?(): Promise<void>;
}

export class PtySpawnError extends Error {
  constructor(message: string, public readonly file: string) {
    super(message);
    this.name = 'PtySpawnError';
  }
}

/**
 * Why the pty did not start, for a person: node-pty's «File not found: <path>» (on Windows it even loses a backslash
 * of the path) becomes «файл не найден: <path>»; anything else stays as is with the executable at the end.
 */
export function spawnErrorText(message: string, file: string): string {
  if (/file not found/i.test(message)) return `файл не найден: ${file}`;
  return `${message.trim() || 'причина не указана'} (${file})`;
}

/** Ring of Buffer chunks; oldest chunks are dropped whole once the total exceeds `limit`. */
export class ScrollbackRing {
  private chunks: Buffer[] = [];
  private total = 0;

  constructor(public readonly limit: number = LIMITS.scrollbackBytes) {}

  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    if (chunk.length >= this.limit) {
      this.chunks = [chunk.subarray(chunk.length - this.limit)];
      this.total = this.limit;
      return;
    }
    this.chunks.push(chunk);
    this.total += chunk.length;
    while (this.total > this.limit && this.chunks.length > 1) {
      const old = this.chunks.shift()!;
      this.total -= old.length;
    }
  }

  bytes(): number {
    return this.total;
  }

  read(): Buffer {
    return this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks, this.total);
  }

  clear(): void {
    this.chunks = [];
    this.total = 0;
  }
}

interface Entry {
  pty: IPty | null;
  pid: number;
  /**
   * ms: when `pid` was read with the process not yet ended by node-pty's own account (T-198): node-pty holds no handle of
   * it, so a kill by the pid is checked against this moment; 0 — no such moment, no kill by the pid
   */
  pidAt: number;
  ring: ScrollbackRing;
  /** the screen as the browser terminals show it; null when it could not be created, failed or was frozen */
  mirror: TerminalMirror | null;
  /** an exited session's last screen: at the exit the mirror is turned into this and freed (no output follows) */
  frozen: MirrorSnapshot | null;
  /** the mirror is being frozen right now: snapshots wait for it */
  freezing: Promise<void> | null;
  /** number of output chunks so far: a snapshot covers chunks up to its `seq`, live frames carry theirs */
  seq: number;
  live: boolean;
  killed: boolean;
  /** kill requested before the pid was known (Windows): terminate as soon as it arrives */
  killOnPid: boolean;
  exitCode?: number;
  endedAt?: number;
  killTimer?: NodeJS.Timeout;
  pollTimer?: NodeJS.Timeout;
}

/** Exited sessions kept in memory at most (oldest are released once exceeded so rings and frozen screens do not pile up). */
export const ENDED_PTY_MAX = 20;

export interface PtyManagerOptions {
  scrollbackBytes?: number;
  /** ms to wait after kill() before taskkill /T fallback (Windows) — default 1500 */
  killGraceMs?: number;
  /** maximum number of exited entries kept before oldest are released (default ENDED_PTY_MAX) */
  endedMax?: number;
}

export interface PtyManager {
  /** `seq` — the chunk's number in its session (1, 2, …), to line live frames up with a {@link PtyManager.snapshot} */
  on(event: 'data', listener: (id: string, chunk: Buffer, seq: number) => void): this;
  on(event: 'exit', listener: (id: string, exitCode: number, signal?: number) => void): this;
  /** the child's pid became known (Windows ConPTY connects asynchronously, so spawn() may report 0) */
  on(event: 'pid', listener: (id: string, pid: number) => void): this;
  /** never here: the process starts in this one, its failure is thrown by spawn() */
  on(event: 'spawn-error', listener: (id: string, message: string) => void): this;
  emit(event: 'data', id: string, chunk: Buffer, seq: number): boolean;
  emit(event: 'exit', id: string, exitCode: number, signal?: number): boolean;
  emit(event: 'pid', id: string, pid: number): boolean;
}

export const PID_POLL_MS = 25;
export const PID_POLL_MAX = 1_200; // 30 s (matches CONPTY_CONNECT_TIMEOUT_MS)
/** After the child exits: node-pty flushes the last output for 1 s, then the ConPTY host may go (see closeConptyHost). */
export const CONHOST_CLOSE_DELAY_MS = 2_000;
/**
 * Budget for Windows ConPTY's output worker (`conoutSocketWorker`) to start and connect before aborting the pty.
 * `@lydell/node-pty` hardcodes 5 s (`WindowsPtyAgent`), which under heavy parallel load on Windows aborts healthy
 * sessions with exit code -1 while their worker thread is still booting.
 */
export const CONPTY_CONNECT_TIMEOUT_MS = 30_000;

/**
 * Replaces `@lydell/node-pty`'s hardcoded 5 s Windows ConPTY worker-connect timeout (`WindowsPtyAgent._connectionTimeout`)
 * with `timeoutMs` so heavy CPU/disk contention does not kill a newly spawned session at 5 s with exit code -1.
 * Private node-pty fields — absent in another build → false (no-op).
 */
export function extendConptyConnectionTimeout(p: IPty, timeoutMs = CONPTY_CONNECT_TIMEOUT_MS): boolean {
  const agent = (p as unknown as {
    _agent?: {
      _connectionTimeout?: NodeJS.Timeout;
      _pendingPtyInfo?: unknown;
      _failPtyConnection?: (err: Error) => void;
    };
  })._agent;
  if (!agent?._connectionTimeout || !agent._pendingPtyInfo || typeof agent._failPtyConnection !== 'function') {
    return false;
  }
  clearTimeout(agent._connectionTimeout);
  const timer = setTimeout(() => {
    agent._failPtyConnection?.(new Error('Timed out waiting for ConPTY output worker'));
  }, timeoutMs);
  timer.unref?.();
  agent._connectionTimeout = timer;
  return true;
}

/**
 * node-pty's own word that the process ended: set at the exit itself, ~1 s before `onExit` (its output is flushed
 * first). Its pid is free from then on — Windows may already have given it to another process (measured, T-198).
 * Private node-pty field (Windows) — absent → false, and the kill relies on the moment check alone.
 */
export function ptyExited(p: IPty | null): boolean {
  try {
    return (p as unknown as { _agent?: { exitCode?: number } } | null)?._agent?.exitCode !== undefined;
  } catch {
    return false;
  }
}

/**
 * Frees what node-pty keeps per session after its child exited; it frees both only in kill(), which QED does not call
 * on Windows (see PtyManager.kill), so each would stay until the process stops:
 * - the in-box ConPTY host (`conhost.exe --headless`): it lives until the pseudoconsole is closed; closing our end of
 *   its input pipe makes it exit (measured: < 0.5 s; ptys created afterwards work);
 * - the conout worker thread (`ConoutConnection`, one per pty: reads the output pipe on its own thread): it serves a
 *   named pipe forever, ~1 thread and ~14 MB per session (T-226: 25 exits +23 threads, +346 MB; the terminal holder
 *   lives for weeks). Its dispose() terminates it after node-pty's 1 s flush interval. Called once `onExit` fired:
 *   node-pty emits it after its output socket closed, so no output of the session is still on its way.
 * Private node-pty fields — absent in another build → nothing happens; each is freed on its own.
 */
export function closeConptyHost(p: IPty): void {
  const agent = (p as unknown as { _agent?: { _inSocket?: { destroy(): void }; _conoutSocketWorker?: { dispose(): void } } })._agent;
  try {
    agent?._inSocket?.destroy();
  } catch {
    /* already closed */
  }
  try {
    agent?._conoutSocketWorker?.dispose(); // a second dispose (node-pty's own on a failed start) does nothing
  } catch {
    /* already gone */
  }
}

export class PtyManager extends EventEmitter implements PtyBackend {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly opts: PtyManagerOptions = {}) {
    super();
  }

  /**
   * Starts the process. Throws PtySpawnError when the pty cannot be created (e.g. executable not found).
   * The returned pid may be 0 on Windows until the `pid` event fires (see `on('pid')`).
   */
  spawn(o: PtySpawnOptions): { pid: number } {
    if (this.entries.get(o.id)?.live) throw new PtySpawnError(`сессия ${o.id} уже запущена`, o.file);
    if (this.entries.has(o.id)) this.release(o.id);
    let p: IPty;
    try {
      p = ptySpawn(o.file, o.args, {
        name: 'xterm-256color',
        cols: o.cols,
        rows: o.rows,
        cwd: o.cwd,
        env: o.env as { [key: string]: string | undefined },
        useConpty: true,
      });
    } catch (e) {
      throw new PtySpawnError(spawnErrorText((e as Error).message ?? '', o.file), o.file);
    }
    if (process.platform === 'win32') extendConptyConnectionTimeout(p);
    let mirror: TerminalMirror | null = null;
    try {
      mirror = new TerminalMirror(o.cols, o.rows);
    } catch {
      mirror = null; // attach falls back to the raw scrollback
    }
    const entry: Entry = {
      pty: p,
      pid: p.pid,
      pidAt: p.pid > 0 && !ptyExited(p) ? Date.now() : 0,
      ring: new ScrollbackRing(this.opts.scrollbackBytes),
      mirror,
      frozen: null,
      freezing: null,
      seq: 0,
      live: true,
      killed: false,
      killOnPid: false,
    };
    this.entries.set(o.id, entry);
    p.onData((s) => {
      if (!entry.live) return;
      const buf = Buffer.from(s, 'utf8');
      entry.seq++;
      entry.mirror?.write(buf);
      entry.ring.push(buf);
      this.emit('data', o.id, buf, entry.seq);
    });
    p.onExit(({ exitCode, signal }) => {
      if (!entry.live) return; // this node-pty build can emit `exit` twice for a killed pty
      entry.live = false;
      entry.exitCode = exitCode;
      entry.endedAt = Date.now();
      entry.pty = null;
      if (entry.killTimer) {
        clearTimeout(entry.killTimer);
        entry.killTimer = undefined;
      }
      if (entry.pollTimer) {
        clearTimeout(entry.pollTimer);
        entry.pollTimer = undefined;
      }
      if (process.platform === 'win32') setTimeout(() => closeConptyHost(p), CONHOST_CLOSE_DELAY_MS).unref?.();
      // no output follows an exit (node-pty emits it once its output socket closed): an ended tab keeps its last screen
      // briefly, while the full mirror (up to megabytes) is turned into a frozen snapshot and freed at once
      const m = entry.mirror;
      if (m) {
        entry.freezing = m
          .snapshot()
          .catch(() => null)
          .then((snap) => {
            entry.freezing = null;
            if (this.entries.get(o.id) === entry) entry.frozen = snap;
            if (entry.mirror === m) entry.mirror = null;
            m.dispose();
          });
      }
      this.emit('exit', o.id, exitCode, signal);
      this.pruneEnded();
    });
    if (!(p.pid > 0)) this.pollPid(o.id, entry, p, 0);
    return { pid: p.pid };
  }

  private pruneEnded(): void {
    const max = this.opts.endedMax ?? ENDED_PTY_MAX;
    if (max < 0) return;
    const ended: Array<[string, number]> = [];
    for (const [id, e] of this.entries) if (!e.live) ended.push([id, e.endedAt ?? 0]);
    if (ended.length <= max) return;
    ended.sort((a, b) => a[1] - b[1]);
    for (let i = 0; i < ended.length - max; i++) this.release(ended[i][0]);
  }

  private pollPid(id: string, entry: Entry, p: IPty, attempt: number): void {
    entry.pollTimer = undefined;
    if (!entry.live || entry.pty !== p) return;
    if (p.pid > 0) {
      entry.pid = p.pid;
      entry.pidAt = ptyExited(p) ? 0 : Date.now();
      this.emit('pid', id, p.pid);
      if (entry.killOnPid) {
        entry.killOnPid = false;
        this.killByPid(entry);
      }
      return;
    }
    if (attempt >= PID_POLL_MAX) return;
    const t = setTimeout(() => this.pollPid(id, entry, p, attempt + 1), PID_POLL_MS);
    t.unref?.();
    entry.pollTimer = t;
  }

  has(id: string): boolean {
    return this.entries.has(id);
  }

  isLive(id: string): boolean {
    return this.entries.get(id)?.live === true;
  }

  pid(id: string): number | undefined {
    return this.entries.get(id)?.pid;
  }

  /** ms: when the pid of `id` was learned with the process running (see Entry.pidAt); 0 — unknown */
  pidAt(id: string): number {
    return this.entries.get(id)?.pidAt ?? 0;
  }

  wasKilled(id: string): boolean {
    return this.entries.get(id)?.killed === true;
  }

  liveIds(): string[] {
    return [...this.entries.entries()].filter(([, e]) => e.live).map(([id]) => id);
  }

  write(id: string, data: string): boolean {
    const e = this.entries.get(id);
    if (!e?.pty || !e.live) return false;
    e.pty.write(data);
    return true;
  }

  resize(id: string, cols: number, rows: number): boolean {
    const e = this.entries.get(id);
    if (!e?.pty || !e.live) return false;
    try {
      e.pty.resize(cols, rows);
    } catch {
      return false;
    }
    e.mirror?.resize(cols, rows);
    return true;
  }

  /** Raw output, the last `scrollbackBytes` of it — what a snapshot falls back to. */
  scrollback(id: string): Buffer {
    return this.entries.get(id)?.ring.read() ?? Buffer.alloc(0);
  }

  /**
   * The screen of the session as text that rebuilds it in a reset terminal of `cols`×`rows`, covering output chunks
   * 1..`seq` (later chunks reach the client as live frames). null → no mirror (unknown session, mirror failed):
   * use {@link scrollback}. An exited session answers with its last screen until {@link release}.
   */
  async snapshot(id: string): Promise<{ data: Buffer; seq: number; cols: number; rows: number } | null> {
    const e = this.entries.get(id);
    if (!e) return null;
    if (e.freezing) await e.freezing;
    // seq is read in the same tick the mirror queues the snapshot: chunk seq+1 is not in it
    const seq = e.seq;
    const snap = e.frozen ?? (e.mirror && !e.mirror.failed ? await e.mirror.snapshot() : null);
    return snap ? { data: Buffer.from(snap.text, 'utf8'), seq, cols: snap.cols, rows: snap.rows } : null;
  }

  /**
   * The visible lines of a live session's screen as text (TerminalMirror.screen); null — no live process or no mirror.
   * A window of Claude Code closing is read by it (chat/window.ts, T-126).
   */
  screen(id: string): Promise<string[] | null> {
    const e = this.entries.get(id);
    if (!e?.live || !e.mirror || e.mirror.failed) return Promise.resolve(null);
    return e.mirror.screen();
  }

  /**
   * Kills the process. Windows: `taskkill /T /F` by pid — never `pty.kill()`: in @lydell/node-pty 1.2.0-beta.15 the ConPTY
   * kill path corrupts the heap of this process when another pty is created afterwards (reproduced deterministically:
   * exit 0xC0000374 / 0xC0000005 in vitest); the pty then closes through the normal exit path. POSIX: `pty.kill()` with a
   * SIGKILL fallback after the grace period.
   * By the pid only while it is the session's (T-198): node-pty holds no handle of the process, and `live` stays true ~1 s
   * after the exit — a taskkill then (the fallback after the grace period, say) reached whoever got the freed pid.
   */
  kill(id: string): boolean {
    const e = this.entries.get(id);
    if (!e || !e.live) return false;
    e.killed = true;
    const grace = this.opts.killGraceMs ?? 1500;
    if (process.platform === 'win32') {
      if (e.pid > 0) this.killByPid(e);
      else e.killOnPid = true;
      e.killTimer = setTimeout(() => this.killByPid(e), grace);
    } else {
      try {
        e.pty?.kill();
      } catch {
        /* already gone */
      }
      e.killTimer = setTimeout(() => this.killByPid(e), grace);
    }
    e.killTimer.unref?.();
    return true;
  }

  /**
   * The session's process tree by its pid — unless it ended (node-pty's word comes before `live` turns false) or a process
   * that started after the pid was learned has it now (checked while held: killProcess).
   */
  private killByPid(e: Entry): void {
    if (!e.live || ptyExited(e.pty) || !(e.pid > 0) || !e.pidAt) return;
    void killProcess(e.pid, e.pidAt);
  }

  /** Forgets the session (scrollback and mirror freed). Kills it first if still live and not already being killed. */
  release(id: string): void {
    const e = this.entries.get(id);
    if (!e) return;
    if (e.live && !e.killed) this.kill(id);
    if (e.killTimer) {
      clearTimeout(e.killTimer);
      e.killTimer = undefined;
    }
    if (e.pollTimer) {
      clearTimeout(e.pollTimer);
      e.pollTimer = undefined;
    }
    e.mirror?.dispose();
    e.mirror = null;
    e.frozen = null;
    e.ring.clear();
    this.entries.delete(id);
  }

  killAll(): void {
    for (const id of this.liveIds()) this.kill(id);
  }
}
