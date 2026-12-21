/**
 * The server's side of the terminal holder (T-173, ptyhost.ts): a PtyBackend whose ptys live in the holder's process, so
 * a restart of the server lets go of them instead of closing them, and the next server takes them back (`adopted`).
 *
 * What the server asks often is answered from here, at once: which sessions live, their pids, the raw ring of output
 * since this server connected. The screen (`snapshot`, `screen`) is the holder's mirror — a request over the pipe.
 * `spawn` stays synchronous for its callers: a missing executable is refused here, any other failure of the holder
 * comes as `spawn-error` and an exit with -1.
 *
 * The holder gone while the server runs (killed, crashed): every session it had is over — an exit with -1, and its
 * process tree is killed in case it outlived the holder (two Claude Code on one journal is worse than none). The next
 * spawn starts a new holder.
 */
import { spawn as spawnChild } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PACKAGE_ROOT } from '../shared/self.js';
import { SNAPSHOT_TIMEOUT_MS } from './mirror.js';
import { killProcesses } from './proc.js';
import {
  PTY_HOST_PROTOCOL,
  HOST_SHUTDOWN_WAIT_MS,
  LineReader,
  ensureHostToken,
  frame,
  hostBuild,
  hostPipeName,
  hostTokenFile,
  readHostToken,
  type AdoptedPtyWire,
  type ToHost,
} from './ptyhost.js';
import { PtySpawnError, ScrollbackRing, spawnErrorText, type AdoptedPty, type PtyBackend, type PtySpawnOptions } from './pty.js';

/** A holder just started has this long to take the pipe (node and the modules: ~0.5 s, tsx in development: ~2 s). */
export const HOST_START_TIMEOUT_MS = 10_000;
/** The holder answers `hello` within this. */
export const HOST_HELLO_TIMEOUT_MS = 5_000;
/** A lost pipe: the holder is looked for again this long before its sessions are given up. */
export const HOST_RECONNECT_MS = 2_000;

/**
 * How to run the holder: the build of this very server — `dist` runs `ptyhost-main.js` with node; the sources (tsx, in
 * development and tests) — `ptyhost-main.ts` in node with tsx's loader (`--import`). Not tsx's CLI: it runs the script
 * in a second node started without windowsHide, and in the holder (no console of its own) that one gets a console
 * Windows Terminal shows as an empty window for the holder's whole life (T-174).
 */
export function hostCommand(): string[] {
  const here = fileURLToPath(import.meta.url);
  const dir = path.dirname(here);
  if (here.endsWith('.ts')) return [process.execPath, '--import', pathToFileURL(path.join(PACKAGE_ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href, path.join(dir, 'ptyhost-main.ts')];
  return [process.execPath, path.join(dir, 'ptyhost-main.js')];
}

/** Starts the relay that starts the holder: a node that exits at once, so the holder has no living parent. */
const RELAY =
  "const c=require('node:child_process');c.spawn(process.argv[1],JSON.parse(process.argv[2]),{detached:true,stdio:'ignore',windowsHide:true,cwd:require('node:os').homedir()}).unref()";

/**
 * Starts the holder of `port` through a relay process that exits right away: `taskkill /T` of the server (QED.exe's last
 * resort for a server that does not stop) walks the tree by parent pids — the holder, whose parent is gone, stays out of
 * it. Its folder is the home folder: a task's worktree it ran in could not be deleted while it lives (Windows).
 */
export function startHostProcess(port: number, logFile?: string): void {
  // Ensure the 0600 token file exists before spawning the holder; the token never goes on CLI argv (T-279 H5).
  ensureHostToken(port);
  const [cmd, ...pre] = hostCommand();
  const args = [...pre, '--port', String(port), ...(logFile ? ['--log', logFile] : [])];
  const relay = spawnChild(process.execPath, ['-e', RELAY, cmd, JSON.stringify(args)], { stdio: 'ignore', windowsHide: true, cwd: os.homedir() });
  relay.on('error', () => undefined);
  relay.unref();
}

/** A connection to `pipe`, or null when nothing listens there (within `ms`). */
export function tryConnect(pipe: string, ms = 1_000): Promise<net.Socket | null> {
  return new Promise((resolve) => {
    const s = net.connect(pipe);
    const t = setTimeout(() => {
      s.destroy();
      resolve(null);
    }, ms);
    s.once('connect', () => {
      clearTimeout(t);
      s.removeAllListeners('error');
      resolve(s);
    });
    s.once('error', () => {
      clearTimeout(t);
      s.destroy();
      resolve(null);
    });
  });
}

async function waitConnect(pipe: string, ms: number): Promise<net.Socket | null> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const s = await tryConnect(pipe, Math.max(200, Math.min(1_000, deadline - Date.now())));
    if (s) return s;
    await new Promise((r) => setTimeout(r, 100));
  }
  return null;
}

interface Hello {
  protocol: number;
  build: string;
  pid: number;
  /** ms: the holder's own moment (T-198); 0 — an older holder said none */
  at: number;
  sessions: AdoptedPty[];
}

interface Local {
  live: boolean;
  pid: number;
  /** ms: when the holder learned `pid` with the process running (T-198); 0 — unknown: no kill by the pid */
  pidAt: number;
  killed: boolean;
  exitCode?: number;
  ring: ScrollbackRing;
}

export interface PtyHostClientOptions {
  port: number;
  log: (line: string) => void;
  /** the holder's journal */
  logFile?: string;
  /** the pipe (tests); default hostPipeName(port) */
  pipe?: string;
  /** starts the holder (tests inject one); default startHostProcess */
  start?: () => void;
  /** default HOST_START_TIMEOUT_MS */
  startTimeoutMs?: number;
  /** the build this server wants (tests); default hostBuild() */
  build?: string;
  /** auth token override (tests); default read/created from `~/.qed/run/pty-<port>.token` (T-279 H5) */
  token?: string;
}

type State = 'connecting' | 'ready' | 'reconnecting' | 'down' | 'closed';

export class PtyHostClient extends EventEmitter implements PtyBackend {
  readonly keepsSessions = true;
  hostPid = 0;
  hostAt = 0;
  private readonly pipe: string;
  private readonly build: string;
  private socket: net.Socket | null = null;
  private state: State = 'connecting';
  private readonly entries = new Map<string, Local>();
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; timer: NodeJS.Timeout }>();
  private nextRid = 1;
  /** frames written while no holder is connected: sent once one is */
  private queue: string[] = [];
  /** sessions whose `spawn` waits in the queue */
  private readonly queuedSpawns = new Set<string>();
  private firstHello: AdoptedPty[] = [];
  /** a holder answered once: what it had then is `adopted()`, a later one's sessions are not this server's to take */
  private helloSeen = false;
  private reviving: Promise<void> | null = null;

  constructor(private readonly o: PtyHostClientOptions) {
    super();
    this.pipe = o.pipe ?? hostPipeName(o.port);
    this.build = o.build ?? hostBuild();
  }

  // ---------- connecting ----------

  /** Connects to the holder of the port, starting one when none answers; a holder of another protocol is replaced. */
  async connect(): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt++) {
      let sock = await tryConnect(this.pipe);
      if (!sock) {
        (this.o.start ?? (() => startHostProcess(this.o.port, this.o.logFile)))();
        sock = await waitConnect(this.pipe, this.o.startTimeoutMs ?? HOST_START_TIMEOUT_MS);
      }
      if (!sock) throw new Error(`не ответил за ${Math.round((this.o.startTimeoutMs ?? HOST_START_TIMEOUT_MS) / 1000)} с после запуска`);
      const { hello, reader } = await this.handshake(sock);
      const live = hello.sessions.filter((s) => s.live).length;
      if (hello.protocol !== PTY_HOST_PROTOCOL) {
        this.o.log(`держатель терминалов другой версии (протокол ${hello.protocol}, нужен ${PTY_HOST_PROTOCOL}) — заменяю${live ? `; его сессии закроются: ${live}` : ''}`);
        await stopHost(sock);
        continue;
      }
      if (hello.build !== this.build && live === 0) {
        // no session to lose: the holder takes this build's code
        await stopHost(sock);
        continue;
      }
      if (hello.build !== this.build) this.o.log(`держатель терминалов прежней сборки (живых сессий: ${live}) — обновится, когда они закончатся`);
      this.attach(sock, hello, reader, !this.helloSeen);
      return;
    }
    throw new Error('держатель прежней версии не уступил канал');
  }

  /**
   * Sends `hello`, waits for the holder's. Then the socket is paused and the reader stopped: the events right behind the
   * hello wait for `attach` (no listener meanwhile would lose them).
   */
  private resolveToken(): string {
    return this.o.token ?? readHostToken(hostTokenFile(this.o.port)) ?? ensureHostToken(this.o.port);
  }

  private handshake(sock: net.Socket): Promise<{ hello: Hello; reader: LineReader }> {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        sock.destroy();
        reject(new Error(`не ответил на приветствие за ${HOST_HELLO_TIMEOUT_MS / 1000} с`));
      }, HOST_HELLO_TIMEOUT_MS);
      const reader: LineReader = new LineReader((m) => {
        if (m.t !== 'hello') return;
        reader.stop();
        sock.pause();
        clearTimeout(t);
        sock.off('data', onData);
        sock.off('close', onClose);
        const sessions = Array.isArray(m.sessions) ? (m.sessions as unknown[]).map(wireSession).filter((s): s is AdoptedPty => s !== null) : [];
        resolve({
          hello: { protocol: typeof m.protocol === 'number' ? m.protocol : 0, build: typeof m.build === 'string' ? m.build : '', pid: typeof m.pid === 'number' ? m.pid : 0, at: moment(m.at), sessions },
          reader,
        });
      });
      const onData = (b: Buffer) => reader.push(b);
      const onClose = () => {
        clearTimeout(t);
        reject(new Error('закрыл канал до приветствия'));
      };
      sock.on('data', onData);
      sock.once('close', onClose);
      sock.write(frame({ t: 'hello', protocol: PTY_HOST_PROTOCOL, build: this.build, token: this.resolveToken() }));
    });
  }

  private attach(sock: net.Socket, hello: Hello, reader: LineReader, first: boolean): void {
    this.socket = sock;
    this.hostPid = hello.pid;
    this.hostAt = hello.at;
    this.helloSeen = true;
    if (first) this.firstHello = hello.sessions;
    for (const s of hello.sessions) {
      const had = this.entries.get(s.id);
      this.entries.set(s.id, { live: s.live, pid: s.pid, pidAt: s.pid_at ?? 0, killed: s.killed, exitCode: s.exitCode, ring: had?.ring ?? new ScrollbackRing() });
    }
    sock.on('data', (b) => reader.push(b));
    sock.on('error', () => undefined);
    sock.once('close', () => this.onClosed(sock));
    this.state = 'ready';
    const q = this.queue;
    this.queue = [];
    this.queuedSpawns.clear();
    for (const line of q) sock.write(line);
    reader.resume((m) => this.onMessage(m));
    sock.resume();
  }

  // ---------- the holder's messages ----------

  private onMessage(m: Record<string, unknown>): void {
    const id = typeof m.id === 'string' ? m.id : '';
    switch (m.t) {
      case 'data': {
        const e = this.entries.get(id);
        if (!e || typeof m.data !== 'string') return;
        const buf = Buffer.from(m.data, 'base64');
        e.ring.push(buf);
        this.emit('data', id, buf, typeof m.seq === 'number' ? m.seq : 0);
        return;
      }
      case 'spawned':
      case 'pid': {
        const e = this.entries.get(id);
        const pid = typeof m.pid === 'number' ? m.pid : 0;
        if (!e || !(pid > 0) || e.pid === pid) return;
        e.pid = pid;
        e.pidAt = moment(m.at);
        this.emit('pid', id, pid);
        return;
      }
      case 'spawn-error': {
        const e = this.entries.get(id);
        if (!e?.live) return;
        e.live = false;
        e.exitCode = -1;
        this.emit('spawn-error', id, typeof m.message === 'string' ? m.message : 'причина не указана');
        this.emit('exit', id, -1);
        return;
      }
      case 'exit': {
        const e = this.entries.get(id);
        if (!e?.live) return;
        e.live = false;
        e.exitCode = typeof m.code === 'number' ? m.code : -1;
        if (typeof m.signal === 'number') this.emit('exit', id, e.exitCode, m.signal);
        else this.emit('exit', id, e.exitCode);
        return;
      }
      case 'reply': {
        const rid = typeof m.rid === 'number' ? m.rid : -1;
        const p = this.pending.get(rid);
        if (!p) return;
        this.pending.delete(rid);
        clearTimeout(p.timer);
        p.resolve(m);
        return;
      }
    }
  }

  /** Requests on the way get no answer (null): the pipe is gone. */
  private failPending(): void {
    for (const [rid, p] of this.pending) {
      clearTimeout(p.timer);
      p.resolve(null);
      this.pending.delete(rid);
    }
  }

  /** The pipe closed: on purpose (detach, close) — nothing more; else the holder is looked for again. */
  private onClosed(sock: net.Socket): void {
    if (this.socket !== sock) return;
    this.socket = null;
    this.failPending();
    if (this.state === 'closed') return;
    this.state = 'reconnecting';
    this.reviving = this.reconnect().finally(() => (this.reviving = null));
  }

  /**
   * The same holder back (a pipe hiccup) — its word on every session; none within HOST_RECONNECT_MS, or another one —
   * the sessions of the lost one are over.
   */
  private async reconnect(): Promise<void> {
    const lostPid = this.hostPid;
    const sock = await waitConnect(this.pipe, HOST_RECONNECT_MS);
    if (this.state === 'closed') {
      sock?.destroy();
      return;
    }
    if (sock) {
      try {
        const { hello, reader } = await this.handshake(sock);
        if (hello.protocol === PTY_HOST_PROTOCOL) {
          if (hello.pid !== lostPid) this.giveUpSessions('держатель терминалов сменился');
          // what ended or vanished meanwhile: its exit is told after the holder's word is taken
          const said = new Map(hello.sessions.map((s) => [s.id, s]));
          const gone = this.liveIds().filter((id) => !this.queuedSpawns.has(id) && !said.get(id)?.live);
          this.attach(sock, hello, reader, false);
          for (const id of gone) {
            const e = this.entries.get(id);
            const code = said.get(id)?.exitCode ?? -1;
            if (e) {
              e.live = false;
              e.exitCode = code;
            }
            this.emit('exit', id, code);
          }
          this.o.log(`держатель терминалов снова на связи (живых сессий: ${this.liveIds().length})`);
          return;
        }
        sock.destroy();
      } catch {
        /* no hello: as gone */
      }
    }
    this.giveUpSessions('держатель терминалов закрылся');
    this.state = 'down';
    // spawns made meanwhile wait in the queue: a new holder takes them
    if (this.queue.length) await this.revive();
  }

  /**
   * Every live session of the lost holder is over: an exit with -1, its process tree killed if it is still there. A spawn
   * still in the queue is no session of it: the next holder starts it.
   */
  private giveUpSessions(why: string): void {
    const live = this.liveIds().filter((id) => !this.queuedSpawns.has(id));
    if (!live.length) return;
    this.o.log(`${why} — сессии оборваны: ${live.length}`);
    // by pid only with the holder's moment for it: the holder is gone, a session that ended with it left its pid free
    // for any process (T-198); one without a moment (an older holder) is left to end with its console
    const marks = live.flatMap((id) => {
      const e = this.entries.get(id)!;
      return e.pid > 0 && e.pidAt > 0 ? [{ pid: e.pid, at: e.pidAt }] : [];
    });
    if (marks.length) void killProcesses(marks);
    for (const id of live) this.endLocal(id, -1);
  }

  private endLocal(id: string, code: number): void {
    const e = this.entries.get(id);
    if (!e) return;
    const was = e.live;
    e.live = false;
    e.exitCode = code;
    if (was) this.emit('exit', id, code);
  }

  /** A new holder for what waits in the queue; it does not come — the spawns in it fail. */
  private revive(): Promise<void> {
    this.reviving ??= (async () => {
      this.state = 'connecting';
      try {
        await this.connect();
      } catch (e) {
        this.state = 'down';
        const why = `держатель терминалов не запустился: ${(e as Error).message}`;
        this.o.log(why);
        const q = this.queue;
        this.queue = [];
        for (const line of q) {
          let m: { t?: string; id?: string } = {};
          try {
            m = JSON.parse(line) as typeof m;
          } catch {
            continue;
          }
          if (m.t !== 'spawn' || !m.id) continue;
          const local = this.entries.get(m.id);
          if (!local?.live) continue;
          local.live = false;
          local.exitCode = -1;
          this.emit('spawn-error', m.id, why);
          this.emit('exit', m.id, -1);
        }
      }
    })().finally(() => (this.reviving = null));
    return this.reviving;
  }

  private send(m: ToHost): void {
    const line = frame(m);
    if (this.state === 'ready' && this.socket && !this.socket.destroyed) this.socket.write(line);
    else if (this.state !== 'closed') this.queue.push(line);
  }

  private request<T>(m: ToHost & { rid: number }, ms: number): Promise<T | null> {
    if (this.state !== 'ready' || !this.socket) return Promise.resolve(null);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(m.rid);
        resolve(null);
      }, ms);
      timer.unref?.();
      this.pending.set(m.rid, { resolve: (v) => resolve(v as T | null), timer });
      this.send(m);
    });
  }

  // ---------- PtyBackend ----------

  spawn(o: PtySpawnOptions): { pid: number } {
    if (this.entries.get(o.id)?.live) throw new PtySpawnError(`сессия ${o.id} уже запущена`, o.file);
    if (this.state === 'closed') throw new PtySpawnError('сервер выключается', o.file);
    // what node-pty would refuse at once: the caller shows it as before (`spawnErrorText`)
    if (path.isAbsolute(o.file) && !fs.existsSync(o.file)) throw new PtySpawnError(spawnErrorText('File not found', o.file), o.file);
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(o.env)) if (typeof v === 'string') env[k] = v;
    const had = this.entries.get(o.id);
    this.entries.set(o.id, { live: true, pid: 0, pidAt: 0, killed: false, ring: had?.ring ?? new ScrollbackRing() });
    if (this.state !== 'ready') this.queuedSpawns.add(o.id);
    this.send({ t: 'spawn', id: o.id, file: o.file, args: o.args, cwd: o.cwd, env, cols: o.cols, rows: o.rows, meta: o.meta ?? null });
    if (this.state === 'down') void this.revive();
    return { pid: 0 };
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

  wasKilled(id: string): boolean {
    return this.entries.get(id)?.killed === true;
  }

  liveIds(): string[] {
    return [...this.entries].filter(([, e]) => e.live).map(([id]) => id);
  }

  write(id: string, data: string): boolean {
    if (this.state === 'closed' || !this.isLive(id)) return false;
    this.send({ t: 'write', id, data });
    return true;
  }

  resize(id: string, cols: number, rows: number): boolean {
    if (this.state === 'closed' || !this.isLive(id)) return false;
    this.send({ t: 'resize', id, cols, rows });
    return true;
  }

  /** The raw output this server saw (since it connected): the fallback when the holder has no screen. */
  scrollback(id: string): Buffer {
    return this.entries.get(id)?.ring.read() ?? Buffer.alloc(0);
  }

  async snapshot(id: string): Promise<{ data: Buffer; seq: number; cols: number; rows: number } | null> {
    if (!this.entries.has(id)) return null;
    const r = await this.request<{ snapshot?: { data?: unknown; seq?: unknown; cols?: unknown; rows?: unknown } | null }>({ t: 'snapshot', rid: this.nextRid++, id }, SNAPSHOT_TIMEOUT_MS + 2_000);
    const s = r?.snapshot;
    if (!s || typeof s.data !== 'string' || typeof s.seq !== 'number' || typeof s.cols !== 'number' || typeof s.rows !== 'number') return null;
    return { data: Buffer.from(s.data, 'base64'), seq: s.seq, cols: s.cols, rows: s.rows };
  }

  async screen(id: string): Promise<string[] | null> {
    if (!this.isLive(id)) return null;
    const r = await this.request<{ screen?: unknown }>({ t: 'screen', rid: this.nextRid++, id }, SNAPSHOT_TIMEOUT_MS + 2_000);
    return Array.isArray(r?.screen) ? r.screen.map(String) : null;
  }

  kill(id: string): boolean {
    const e = this.entries.get(id);
    if (!e?.live) return false;
    e.killed = true;
    this.send({ t: 'kill', id });
    return true;
  }

  release(id: string): void {
    if (!this.entries.delete(id)) return;
    this.send({ t: 'release', id });
  }

  killAll(): void {
    for (const id of this.liveIds()) this.kill(id);
  }

  /** The sessions the holder had when this server connected, as they are now (an exit since then counts). */
  adopted(): AdoptedPty[] {
    return this.firstHello.map((s) => {
      const e = this.entries.get(s.id);
      if (!e) return { ...s, live: false };
      const out: AdoptedPty = { ...s, live: e.live, pid: e.pid || s.pid, pid_at: e.pid ? e.pidAt : s.pid_at, killed: e.killed };
      if (!e.live) out.exitCode = e.exitCode ?? s.exitCode ?? -1;
      return out;
    });
  }

  setMeta(id: string, meta: unknown): void {
    if (this.entries.has(id)) this.send({ t: 'meta', id, meta });
  }

  /** A restart: the pipe closes, the holder keeps every session for the next server. */
  async detach(): Promise<void> {
    if (this.state === 'closed') return;
    this.state = 'closed';
    const s = this.socket;
    this.socket = null;
    this.failPending();
    if (!s || s.destroyed) return;
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        s.destroy();
        resolve();
      }, 2_000);
      s.once('close', () => {
        clearTimeout(t);
        resolve();
      });
      s.end();
    });
  }

  /** A full stop: the holder kills what is left, closes and exits. */
  async close(): Promise<void> {
    if (this.state === 'closed') return;
    this.state = 'closed';
    const s = this.socket;
    this.socket = null;
    this.failPending();
    if (!s || s.destroyed) return;
    await stopHost(s);
  }
}

/** Asks the holder on `sock` to stop and waits until it closed the pipe (≤ its shutdown wait + 2 s). */
function stopHost(sock: net.Socket): Promise<void> {
  return new Promise((resolve) => {
    if (sock.destroyed) {
      resolve();
      return;
    }
    const t = setTimeout(() => {
      sock.destroy();
      resolve();
    }, HOST_SHUTDOWN_WAIT_MS + 2_000);
    sock.once('close', () => {
      clearTimeout(t);
      resolve();
    });
    sock.on('error', () => undefined);
    sock.resume(); // its data is not read any more: a full buffer must not hold the close back
    sock.write(frame({ t: 'shutdown' }));
  });
}

/** A moment (ms since the epoch) from the holder; 0 — none or not a number. */
function moment(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}

function wireSession(v: unknown): AdoptedPty | null {
  const s = v as AdoptedPtyWire;
  if (!s || typeof s !== 'object' || typeof s.id !== 'string' || !s.id) return null;
  const out: AdoptedPty = {
    id: s.id,
    pid: typeof s.pid === 'number' ? s.pid : 0,
    pid_at: moment(s.pid_at),
    live: s.live === true,
    killed: s.killed === true,
    cols: typeof s.cols === 'number' ? s.cols : 0,
    rows: typeof s.rows === 'number' ? s.rows : 0,
    meta: s.meta ?? null,
  };
  if (typeof s.exitCode === 'number') out.exitCode = s.exitCode;
  return out;
}

/**
 * The holder of `port` for `qed serve`: connected (started when none answers) and handed to the server; null — it could
 * not be had (the server then keeps its terminals itself, as before T-173, and says so).
 */
export async function connectPtyHost(o: PtyHostClientOptions): Promise<PtyHostClient | null> {
  const client = new PtyHostClient(o);
  try {
    await client.connect();
    return client;
  } catch (e) {
    o.log(`держатель терминалов не запущен: ${(e as Error).message} — сессии закроются при перезапуске сервера`);
    await client.detach().catch(() => undefined);
    return null;
  }
}
