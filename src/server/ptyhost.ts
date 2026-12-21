/**
 * The terminal holder (T-173): a process of its own that owns the ptys of the board's sessions, so the server can restart
 * without closing them. It runs the same PtyManager as the server did (the mirror of the screen, the raw ring, the kill
 * rules) and speaks to the server over a local pipe; the next server takes every session back from it (ptyclient.ts).
 *
 * Lifetime: started by the server (through a short-lived middle process: `taskkill /T` of the server must not reach
 * it), one per port and user. It ends on `shutdown` (a full stop of QED: it kills its sessions first), or by itself once
 * it has no live session and no server for HOST_IDLE_EXIT_MS. A server that went away — a restart, a crash, a kill —
 * leaves it running with every session: their output keeps the mirrors up to date for the next server.
 *
 * The pipe: newline-delimited JSON, binary data in base64. Nothing reaches a connection before its `hello` (a process
 * that opened the pipe for reading only gets no terminal output). `hello` and `shutdown` keep their shape in every
 * version: a server of another PTY_HOST_PROTOCOL still recognises an old holder and can stop it.
 */
import childProcess, { type ForkOptions } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { qedHome } from '../shared/settings.js';
import { writeFileAtomic } from '../shared/store.js';
import { openLogFile, type LogFile } from './logfile.js';
import { PtyManager, type AdoptedPty, type PtySpawnOptions } from './pty.js';

/** Raise when a message changes its meaning: a server then stops a holder of another protocol (and its sessions). */
export const PTY_HOST_PROTOCOL = 2;
/** No live session and no server this long: the holder ends. */
export const HOST_IDLE_EXIT_MS = 10_000;
/** A full stop: the sessions get this long to exit after the kill. */
export const HOST_SHUTDOWN_WAIT_MS = 3_000;

/**
 * The build of this code: its file's time — a new build (a release swaps `dist`) is another one. A holder of an older
 * build keeps its sessions; the server replaces it once it has none (ptyclient.ts).
 */
export function hostBuild(): string {
  try {
    return String(Math.floor(fs.statSync(fileURLToPath(import.meta.url)).mtimeMs));
  } catch {
    return 'unknown';
  }
}

/** Private per-user runtime dir (`~/.qed/run`, 0700 on POSIX) for ptyhost token and POSIX Unix socket (T-279 H5). */
export function ptyRunDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(qedHome(env), 'run');
}

/** Path to the 0600 auth token file for the holder of `port`. */
export function hostTokenFile(port: number, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(ptyRunDir(env), `pty-${port}.token`);
}

/** Reads an existing valid token from `file`, or null if missing/unreadable/malformed. */
export function readHostToken(file: string): string | null {
  try {
    const t = fs.readFileSync(file, 'utf8').trim();
    return t.length >= 32 && !/\s/.test(t) ? t : null;
  } catch {
    return null;
  }
}

/** Ensures a 32-byte random hex token exists in `~/.qed/run/pty-<port>.token` (0600 on POSIX) and returns it. */
export function ensureHostToken(port: number, env: NodeJS.ProcessEnv = process.env): string {
  const file = hostTokenFile(port, env);
  const existing = readHostToken(file);
  if (existing) return existing;
  const token = randomBytes(32).toString('hex');
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, ...(process.platform !== 'win32' ? { mode: 0o700 } : {}) });
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      /* best effort */
    }
  }
  writeFileAtomic(file, `${token}\n`, { mode: 0o600 });
  return token;
}

function tokenMatches(expected: string, actual: string): boolean {
  if (!expected || !actual) return false;
  const a = createHash('sha256').update(expected, 'utf8').digest();
  const b = createHash('sha256').update(actual, 'utf8').digest();
  return timingSafeEqual(a, b) && expected.length === actual.length;
}

/** The pipe of the holder of `port`: one per port and user (POSIX socket lives in `~/.qed/run` 0700, 0600 mode). */
export function hostPipeName(port: number, user: string = safeUser(), env: NodeJS.ProcessEnv = process.env): string {
  const name = `qed-pty-${port}-${user}`;
  return process.platform === 'win32' ? `\\\\.\\pipe\\${name}` : path.join(ptyRunDir(env), `${name}.sock`);
}

function safeUser(): string {
  let u = '';
  try {
    u = os.userInfo().username;
  } catch {
    u = process.env.USERNAME ?? process.env.USER ?? '';
  }
  return u.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40) || 'user';
}

// ---------- the messages ----------------------------------------------------------------------------

export type ToHost =
  | { t: 'hello'; protocol: number; build: string; token: string }
  | ({ t: 'spawn' } & PtySpawnOptions)
  | { t: 'write'; id: string; data: string }
  | { t: 'resize'; id: string; cols: number; rows: number }
  | { t: 'kill'; id: string }
  | { t: 'release'; id: string }
  | { t: 'meta'; id: string; meta: unknown }
  | { t: 'snapshot'; rid: number; id: string }
  | { t: 'screen'; rid: number; id: string }
  | { t: 'shutdown' };

export interface HostSnapshot {
  /** base64 of the screen's text */
  data: string;
  seq: number;
  cols: number;
  rows: number;
}

export type FromHost =
  // `at`: ms when the pid was surely that process — the holder's own (hello), a session's as the holder learned it
  // (spawned, pid; 0 — unknown); a kill by a pid is checked by it (T-198). Older holders send none
  | { t: 'hello'; protocol: number; build: string; pid: number; at: number; sessions: AdoptedPty[] }
  | { t: 'spawned'; id: string; pid: number; at: number }
  | { t: 'spawn-error'; id: string; message: string }
  | { t: 'data'; id: string; seq: number; data: string }
  | { t: 'exit'; id: string; code: number; signal?: number }
  | { t: 'pid'; id: string; pid: number; at: number }
  | { t: 'reply'; rid: number; snapshot?: HostSnapshot | null; screen?: string[] | null };

/** A session in `hello` as it came over the pipe: every field still to be checked. */
export type AdoptedPtyWire = { [K in keyof AdoptedPty]?: unknown };

/**
 * Splits a stream into its JSON lines; a line that is no JSON object is dropped (`bad`). `stop()` inside the handler
 * keeps what follows for the next handler (`resume(next)`): the client reads the holder's `hello` first, then the rest
 * of the same chunks as its events.
 */
export class LineReader {
  private buf = '';
  private stopped = false;
  private readonly decoder = new StringDecoder('utf8');
  constructor(
    private onMessage: (m: Record<string, unknown>) => void,
    private readonly bad: (line: string) => void = () => {},
  ) {}

  stop(): void {
    this.stopped = true;
  }

  /** Reads on with `next` (what was kept since `stop()` first). */
  resume(next: (m: Record<string, unknown>) => void): void {
    this.onMessage = next;
    this.stopped = false;
    this.push('');
  }

  push(chunk: Buffer | string): void {
    // a chunk of the pipe may end inside a character (Cyrillic in a title, in typed text): the decoder keeps its bytes
    this.buf += typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    let nl: number;
    while (!this.stopped && (nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      if (!line.trim()) continue;
      let m: unknown;
      try {
        m = JSON.parse(line);
      } catch {
        this.bad(line.slice(0, 200));
        continue;
      }
      if (m && typeof m === 'object' && !Array.isArray(m)) this.onMessage(m as Record<string, unknown>);
      else this.bad(line.slice(0, 200));
    }
  }
}

export function frame(m: ToHost | FromHost): string {
  return `${JSON.stringify(m)}\n`;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const int = (v: unknown, dflt: number): number => (typeof v === 'number' && Number.isInteger(v) ? v : dflt);

// ---------- the holder ------------------------------------------------------------------------------

interface Conn {
  socket: net.Socket;
  /** said `hello`: gets the events */
  ready: boolean;
}

export interface PtyHostServerOptions {
  pipe: string;
  /** required auth token verified via `timingSafeEqual` on `hello` (T-279 H5) */
  token: string;
  /** the ptys: tests pass one with a short kill grace */
  pty?: PtyManager;
  log?: (line: string) => void;
  /** ms without a live session and a server before `onIdle` (default HOST_IDLE_EXIT_MS) */
  idleMs?: number;
  /** the holder has nothing to do: `runPtyHost` closes it */
  onIdle?: () => void;
  /** the holder closed (idle or a full stop): `runPtyHost` returns */
  onClosed?: () => void;
  build?: string;
}

/**
 * The holder's side of the pipe: a PtyManager, what each session's server gave to keep (`meta`) and its size, the
 * connections of the servers. Testable in-process: `listen()`, then a client connects to `pipe`.
 */
export class PtyHostServer {
  readonly pty: PtyManager;
  private readonly server: net.Server;
  private readonly conns = new Set<Conn>();
  private readonly meta = new Map<string, unknown>();
  private readonly sizes = new Map<string, { cols: number; rows: number }>();
  private readonly exits = new Map<string, number>();
  private readonly log: (line: string) => void;
  private readonly build: string;
  private idleTimer: NodeJS.Timeout | null = null;
  private stopping: Promise<void> | null = null;

  constructor(private readonly o: PtyHostServerOptions) {
    if (!o.token) throw new Error('нет токена держателя терминалов');
    this.pty = o.pty ?? new PtyManager();
    this.log = o.log ?? (() => {});
    this.build = o.build ?? hostBuild();
    this.server = net.createServer((socket) => this.accept(socket));
    this.pty.on('data', (id, chunk, seq) => this.broadcast({ t: 'data', id, seq, data: chunk.toString('base64') }));
    this.pty.on('pid', (id, pid) => this.broadcast({ t: 'pid', id, pid, at: this.pty.pidAt(id) }));
    this.pty.on('exit', (id, code, signal) => {
      this.exits.set(id, code);
      this.log(`сессия ${id}: процесс вышел с кодом ${code}`);
      this.broadcast(signal === undefined ? { t: 'exit', id, code } : { t: 'exit', id, code, signal });
      this.checkIdle();
    });
  }

  /**
   * Listens on the pipe; false — another holder answers there (this one is not needed). Taken but nobody answers: a
   * holder closing right now (Windows frees the name a moment later) or, POSIX, the socket file of a dead one — tried again.
   */
  async listen(): Promise<boolean> {
    for (let i = 0; i < 5; i++) {
      if (await this.tryListen()) return true;
      if (await answers(this.o.pipe)) return false;
      if (process.platform !== 'win32') {
        try {
          fs.unlinkSync(this.o.pipe);
        } catch {
          /* gone already */
        }
      } else await new Promise((r) => setTimeout(r, 200));
    }
    return false;
  }

  private tryListen(): Promise<boolean> {
    return new Promise((resolve, reject) => {
      const onError = (e: NodeJS.ErrnoException) => {
        this.server.off('listening', onListening);
        if (e.code === 'EADDRINUSE') resolve(false);
        else reject(e);
      };
      const onListening = () => {
        this.server.off('error', onError);
        if (process.platform !== 'win32') {
          try {
            fs.chmodSync(this.o.pipe, 0o600);
          } catch {
            /* best effort */
          }
        }
        this.server.on('error', (e) => this.log(`канал: ${e.message}`));
        this.checkIdle();
        resolve(true);
      };
      if (process.platform !== 'win32') {
        try {
          const dir = path.dirname(this.o.pipe);
          fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
          fs.chmodSync(dir, 0o700);
        } catch {
          /* best effort */
        }
      }
      this.server.once('error', onError);
      this.server.once('listening', onListening);
      this.server.listen(this.o.pipe);
    });
  }

  /** The sessions as the next server takes them. */
  sessions(): AdoptedPty[] {
    const out: AdoptedPty[] = [];
    for (const id of this.meta.keys()) {
      if (!this.pty.has(id)) continue;
      const live = this.pty.isLive(id);
      const size = this.sizes.get(id) ?? { cols: 0, rows: 0 };
      const s: AdoptedPty = { id, pid: this.pty.pid(id) ?? 0, pid_at: this.pty.pidAt(id), live, killed: this.pty.wasKilled(id), cols: size.cols, rows: size.rows, meta: this.meta.get(id) ?? null };
      const code = this.exits.get(id);
      if (!live && code !== undefined) s.exitCode = code;
      out.push(s);
    }
    return out;
  }

  private accept(socket: net.Socket): void {
    const conn: Conn = { socket, ready: false };
    this.conns.add(conn);
    this.cancelIdle();
    const reader = new LineReader(
      (m) => {
        try {
          this.handle(conn, m);
        } catch (e) {
          this.log(`сообщение ${str(m.t) || '?'} не обработано: ${(e as Error).message}`);
        }
      },
      (line) => this.log(`не JSON от сервера: ${line}`),
    );
    socket.on('data', (b) => reader.push(b));
    socket.on('error', () => undefined);
    socket.on('close', () => {
      this.conns.delete(conn);
      if (conn.ready) this.log(`сервер отключился (живых сессий: ${this.pty.liveIds().length})`);
      this.checkIdle();
    });
  }

  private send(conn: Conn, m: FromHost): void {
    if (conn.socket.destroyed) return;
    conn.socket.write(frame(m));
  }

  private broadcast(m: FromHost): void {
    const line = frame(m);
    for (const c of this.conns) if (c.ready && !c.socket.destroyed) c.socket.write(line);
  }

  private handle(conn: Conn, m: Record<string, unknown>): void {
    const id = str(m.id);
    if (m.t === 'hello') {
      if (!tokenMatches(this.o.token, str(m.token))) {
        this.log('отклонён клиент держателя терминалов: неверный токен');
        conn.socket.destroy();
        return;
      }
      conn.ready = true;
      this.log(`сервер подключился (протокол ${int(m.protocol, 0)}, живых сессий: ${this.pty.liveIds().length})`);
      this.send(conn, { t: 'hello', protocol: PTY_HOST_PROTOCOL, build: this.build, pid: process.pid, at: Date.now(), sessions: this.sessions() });
      return;
    }
    if (!conn.ready) {
      conn.socket.destroy();
      return;
    }
    switch (m.t) {
      case 'shutdown':
        void this.shutdown();
        return;
      case 'spawn':
        this.spawn(conn, m);
        return;
      case 'write':
        this.pty.write(id, str(m.data));
        return;
      case 'resize': {
        const cols = int(m.cols, 0);
        const rows = int(m.rows, 0);
        if (cols > 0 && rows > 0 && this.pty.resize(id, cols, rows)) this.sizes.set(id, { cols, rows });
        return;
      }
      case 'kill':
        this.pty.kill(id);
        return;
      case 'release':
        this.pty.release(id);
        this.meta.delete(id);
        this.sizes.delete(id);
        this.exits.delete(id);
        this.checkIdle();
        return;
      case 'meta':
        if (this.pty.has(id)) this.meta.set(id, m.meta ?? null);
        return;
      case 'snapshot': {
        const rid = int(m.rid, -1);
        void this.pty.snapshot(id).then(
          (s) => this.send(conn, { t: 'reply', rid, snapshot: s ? { data: s.data.toString('base64'), seq: s.seq, cols: s.cols, rows: s.rows } : null }),
          () => this.send(conn, { t: 'reply', rid, snapshot: null }),
        );
        return;
      }
      case 'screen': {
        const rid = int(m.rid, -1);
        void this.pty.screen(id).then(
          (lines) => this.send(conn, { t: 'reply', rid, screen: lines }),
          () => this.send(conn, { t: 'reply', rid, screen: null }),
        );
        return;
      }
    }
  }

  private spawn(conn: Conn, m: Record<string, unknown>): void {
    const id = str(m.id);
    const file = str(m.file);
    const env: NodeJS.ProcessEnv = {};
    if (m.env && typeof m.env === 'object') for (const [k, v] of Object.entries(m.env as Record<string, unknown>)) if (typeof v === 'string') env[k] = v;
    const o: PtySpawnOptions = {
      id,
      file,
      args: Array.isArray(m.args) ? m.args.map(String) : [],
      cwd: str(m.cwd) || os.homedir(),
      env,
      cols: int(m.cols, 120),
      rows: int(m.rows, 30),
    };
    try {
      if (!id) throw new Error('нет идентификатора сессии');
      // a respawn on the same id (T-081: another profile) replaces the ended one
      if (this.pty.has(id) && !this.pty.isLive(id)) this.pty.release(id);
      const { pid } = this.pty.spawn(o);
      this.meta.set(id, m.meta ?? null);
      this.sizes.set(id, { cols: o.cols, rows: o.rows });
      this.exits.delete(id);
      this.log(`сессия ${id}: запущена${pid > 0 ? `, процесс ${pid}` : ''}`);
      this.send(conn, { t: 'spawned', id, pid, at: this.pty.pidAt(id) });
    } catch (e) {
      const message = (e as Error).message || 'причина не указана';
      this.log(`сессия ${id}: не запустилась — ${message}`);
      this.send(conn, { t: 'spawn-error', id, message });
    }
    this.checkIdle();
  }

  private cancelIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  /** No server and no live session: the holder ends after the idle time (a server that comes back cancels it). */
  private checkIdle(): void {
    if (this.stopping) return;
    const idle = this.pty.liveIds().length === 0 && ![...this.conns].some((c) => !c.socket.destroyed);
    if (!idle) {
      this.cancelIdle();
      return;
    }
    if (this.idleTimer) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      this.log('ни сессий, ни сервера — выхожу');
      this.o.onIdle?.();
    }, this.o.idleMs ?? HOST_IDLE_EXIT_MS);
    this.idleTimer.unref?.();
  }

  /** A full stop of QED: every session is killed (≤ HOST_SHUTDOWN_WAIT_MS for their exits), the pipe closes. */
  shutdown(): Promise<void> {
    this.stopping ??= (async () => {
      this.cancelIdle();
      const live = this.pty.liveIds();
      this.log(`выключение: закрываю сессии (живых: ${live.length})`);
      for (const id of live) this.pty.kill(id);
      const deadline = Date.now() + HOST_SHUTDOWN_WAIT_MS;
      while (this.pty.liveIds().length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      await this.close();
    })();
    return this.stopping;
  }

  /** Closes the pipe and frees every pty (a live one is killed first). */
  async close(): Promise<void> {
    this.closing ??= (async () => {
      this.cancelIdle();
      // no new connection first: the pipe's name is free by the time a server sees its own one close
      const closed = new Promise<void>((resolve) => this.server.close(() => resolve()));
      for (const c of this.conns) c.socket.destroy();
      this.conns.clear();
      await closed;
      for (const id of [...this.meta.keys()]) this.pty.release(id);
      for (const id of this.pty.liveIds()) this.pty.release(id);
      this.meta.clear();
      this.o.onClosed?.();
    })();
    return this.closing;
  }
  private closing: Promise<void> | null = null;
}

/** Something listens on `pipe` (a connection is taken within a second). */
function answers(pipe: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect(pipe);
    const t = setTimeout(() => {
      s.destroy();
      resolve(false);
    }, 1_000);
    s.once('connect', () => {
      clearTimeout(t);
      s.destroy();
      resolve(true);
    });
    s.once('error', () => {
      clearTimeout(t);
      resolve(false);
    });
  });
}

// ---------- the process -------------------------------------------------------------------------------

type ForkLike = (modulePath: string | URL, args?: readonly string[], options?: ForkOptions) => unknown;

/**
 * The holder has no console (it is started detached): a console program it starts without CREATE_NO_WINDOW gets a
 * console of its own, and Windows Terminal shows it as an empty «node.exe» window. node-pty does that in its kill():
 * a `fork` of conpty_console_list_agent without windowsHide (QED does not call kill() on Windows — PtyManager.kill —
 * but nothing else stops a later change from it). Every `fork` of the holder goes without a window: windowsHide, and
 * without the holder's std handles — they are NUL anyway, and an inherited one keeps CREATE_NO_WINDOW away (libuv).
 * `cp` — the module whose fork is wrapped (tests pass their own); node-pty reads `fork` off it at each call.
 */
export function hideForkWindows(cp: { fork: ForkLike } = childProcess as unknown as { fork: ForkLike }): void {
  const fork = cp.fork;
  if ((fork as { qedHidden?: boolean }).qedHidden) return;
  const hidden = function (this: unknown, modulePath: string | URL, a?: readonly string[] | ForkOptions, b?: ForkOptions) {
    const args = Array.isArray(a) ? (a as readonly string[]) : [];
    const options = ((Array.isArray(a) ? b : a) ?? {}) as ForkOptions;
    const stdio = options.stdio ?? (options.silent ? undefined : ['ignore', 'ignore', 'ignore', 'ipc']);
    return fork.call(this, modulePath, args, { ...options, ...(stdio ? { stdio } : {}), windowsHide: true });
  };
  (hidden as { qedHidden?: boolean }).qedHidden = true;
  cp.fork = hidden as ForkLike;
}

export interface RunPtyHostOptions {
  port: number;
  /** journal file; none — no journal */
  log?: string;
}

/**
 * The holder's process (ptyhost-main.ts): listens on the pipe of `port`, returns once it ended (shutdown, idle) — the
 * process then exits by itself. Another holder on the pipe → returns at once. Errors nobody caught are written down
 * and the sessions go on: they matter more than a clean crash.
 */
export async function runPtyHost(o: RunPtyHostOptions): Promise<void> {
  let journal: LogFile | null = null;
  try {
    if (o.log) journal = openLogFile(o.log, { rotate: true });
  } catch {
    journal = null;
  }
  const say = (l: string) => journal?.write(`держатель терминалов: ${l}`);
  hideForkWindows();
  const onException = (e: unknown) => say(`ошибка (работаю дальше): ${(e as Error)?.stack ?? String(e)}`);
  process.on('uncaughtException', onException);
  process.on('unhandledRejection', onException);
  let ended!: () => void;
  const done = new Promise<void>((resolve) => (ended = resolve));
  const token = ensureHostToken(o.port);
  const host: PtyHostServer = new PtyHostServer({ pipe: hostPipeName(o.port), token, log: say, onIdle: () => void host.close(), onClosed: () => ended() });
  try {
    if (!(await host.listen())) {
      say(`канал порта ${o.port} уже занят другим держателем — выхожу`);
      return;
    }
    say(`запущен: процесс ${process.pid}, порт ${o.port}, протокол ${PTY_HOST_PROTOCOL}`);
    await done;
    say('остановлен');
  } finally {
    process.off('uncaughtException', onException);
    process.off('unhandledRejection', onException);
    journal?.close();
  }
}
