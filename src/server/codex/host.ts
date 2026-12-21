/**
 * `qed codex-host --spec <file>` (T-229, hidden): what runs in the pty of a board's session on Codex. It starts the
 * session's own `codex app-server` on a local WebSocket (the server of QED speaks to it: the chat, the messages, the
 * state), waits for the server to start or take up the conversation there (the thread), then runs Codex's terminal on
 * that very thread — `codex resume <thread> --remote ws://127.0.0.1:<port>` — so the terminal and the chat show one
 * conversation, whoever writes into it. Checked live 18.11 on Codex 0.170.
 *
 * One process tree per session, all in the pty: the terminal holder keeps it over a restart of the server (T-173), and
 * a closed pty ends it all (the app-server shares the pty's console). The terminal of Codex exits — the app-server goes
 * with it, and this process exits with the terminal's code: the session has ended.
 *
 * The spec (`CodexHostSpec`, JSON written by the server): the port, the file where the server puts the thread, the
 * arguments of both programs. Nothing of it reaches the screen but the lines of waiting and what went wrong.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cmdSafeLine } from '../../shared/self.js';
import { writeFileAtomic } from '../../shared/store.js';
import { killChild } from '../proc.js';
import { codexCommand } from './bin.js';

export interface CodexHostSpec {
  port: number;
  /** where the server writes `{thread}` (or `{error}`, or `{thread, reload}` during a rollout-cut rewind) */
  threadFile: string;
  /** `codex app-server` arguments after `--listen ws://127.0.0.1:<port>` (`-c key=value`…) */
  serverArgs: string[];
  /** Codex terminal's arguments before `resume <thread> --remote <url>` (`-c key=value`…) */
  tuiArgs: string[];
  /** the app-server's own output (it must not reach the screen) */
  log: string;
  /** true for live child subagents (T-274): keep `codex app-server` running without spawning the TUI */
  headless?: boolean;
}

export interface ThreadReloadSignal {
  id: string;
  phase: 'stop' | 'server';
  /** Epoch ms refreshed periodically by QED while a long cut or resume is actively progressing (КР4). */
  ts?: number;
}

export type ThreadFileState = { thread: string; reload?: ThreadReloadSignal; reloadDone?: string } | { error: string } | null;

export interface HostAckState {
  ready?: boolean;
  stopped?: string;
  server?: string;
  /** Non-empty when the host refused or timed out a reload request `errorId` (K5). */
  errorId?: string;
  error?: string;
}

/** The server takes up or starts the thread within this; longer — the start failed. */
export const THREAD_WAIT_MS = 120_000;
const THREAD_POLL_MS = 100;
const RELOAD_POLL_MS = 50;
export const RELOAD_STOP_HOLD_MS = 120_000;
/** Must exceed `READY_WAIT_MS` (60 s) + connect + `thread/resume` so the TUI never spawns before resume finishes (КР4). */
export const RELOAD_SERVER_HOLD_MS = 95_000;
/** The app-server's log is cut at this size (a long session must not fill the disk). */
const LOG_MAX_BYTES = 4 * 1024 * 1024;

/** Where the host acknowledges reload phases for `threadFile` (`<id>.host.json`). */
export function ackFileOf(threadFile: string): string {
  return threadFile.endsWith('.thread.json') ? `${threadFile.slice(0, -'.thread.json'.length)}.host.json` : `${threadFile}.host.json`;
}

export function readHostAck(file: string): HostAckState | null {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
    return {
      ...(v.ready === true ? { ready: true } : {}),
      ...(typeof v.stopped === 'string' && v.stopped ? { stopped: v.stopped } : {}),
      ...(typeof v.server === 'string' && v.server ? { server: v.server } : {}),
      ...(typeof v.errorId === 'string' && v.errorId ? { errorId: v.errorId } : {}),
      ...(typeof v.error === 'string' && v.error ? { error: v.error } : {}),
    };
  } catch {
    return null;
  }
}

/** Clears a stale `reload` directive left in `threadFile` if QED restarted mid-reload (K5). */
export function clearStaleReload(threadFile: string): void {
  const cur = readThreadFile(threadFile);
  if (cur && 'thread' in cur && cur.reload) {
    try {
      writeFileAtomic(threadFile, JSON.stringify({ thread: cur.thread }));
    } catch {
      /* ignore */
    }
  }
}

export function readSpec(file: string): CodexHostSpec {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<CodexHostSpec>;
  if (typeof raw.port !== 'number' || !Number.isInteger(raw.port) || raw.port <= 0 || raw.port > 65535) throw new Error('нет порта');
  if (typeof raw.threadFile !== 'string' || !raw.threadFile) throw new Error('нет файла разговора');
  const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);
  return {
    port: raw.port,
    threadFile: raw.threadFile,
    serverArgs: list(raw.serverArgs),
    tuiArgs: list(raw.tuiArgs),
    log: typeof raw.log === 'string' && raw.log ? raw.log : path.join(os.tmpdir(), 'qed-codex', `${raw.port}.log`),
    ...(raw.headless === true ? { headless: true } : {}),
  };
}

/** The thread file: `{thread}` (optionally with `reload`) — go on; `{error}` — start failed; null — not yet. */
export function readThreadFile(file: string): ThreadFileState {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  try {
    const v = JSON.parse(text) as { thread?: unknown; error?: unknown; reload?: unknown; reloadDone?: unknown };
    if (typeof v.thread === 'string' && v.thread) {
      const r = v.reload && typeof v.reload === 'object' && !Array.isArray(v.reload) ? (v.reload as { id?: unknown; phase?: unknown; ts?: unknown }) : null;
      const reload: ThreadReloadSignal | undefined =
        r && typeof r.id === 'string' && r.id && (r.phase === 'stop' || r.phase === 'server')
          ? { id: r.id, phase: r.phase, ...(typeof r.ts === 'number' && Number.isFinite(r.ts) ? { ts: r.ts } : {}) }
          : undefined;
      const reloadDone = typeof v.reloadDone === 'string' && v.reloadDone ? v.reloadDone : undefined;
      return { thread: v.thread, ...(reload ? { reload } : {}), ...(reloadDone ? { reloadDone } : {}) };
    }
    if (typeof v.error === 'string') return { error: v.error };
  } catch {
    /* written half: the next look */
  }
  return null;
}

function say(line: string): void {
  process.stdout.write(`${line}\r\n`);
}

/** Builds a safe spawn spec for `codex`, validating cmd.exe metacharacters whenever `shell: true` (T-279 H4). */
export function codexSpawnSpec(args: readonly string[], c = codexCommand()): { file: string; args: string[]; shell: boolean } {
  const all = [...c.pre, ...args];
  if (!c.shell) return { file: c.file, args: all, shell: false };
  return { file: cmdSafeLine(c.file, all, 'codex'), args: [], shell: true };
}

function spawnCodex(args: string[], stdio: 'inherit' | 'pipe'): ChildProcess {
  const s = codexSpawnSpec(args);
  return spawn(s.file, s.args, {
    stdio: stdio === 'inherit' ? 'inherit' : ['pipe', 'ignore', 'pipe'],
    windowsHide: true,
    shell: s.shell,
    env: process.env,
  });
}

function writeAck(file: string, state: HostAckState): void {
  try {
    writeFileAtomic(file, JSON.stringify(state));
  } catch {
    /* non-fatal */
  }
}

function processAlive(pid: number | undefined): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Waits until `child` has genuinely exited (K5). Retries `killChild` halfway through if needed and returns `false`
 * when the process is still alive after `timeoutMs` so the host never sends a false `stopped` ack.
 */
export function waitChildExit(child: ChildProcess, timeoutMs = 8_000): Promise<boolean> {
  const isGone = () => (child.exitCode !== null || child.signalCode !== null) && !processAlive(child.pid);
  if (isGone()) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (gone: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(retry);
      clearInterval(poll);
      child.off('exit', onExit);
      child.off('error', onExit);
      resolve(gone);
    };
    const onExit = () => {
      if (!processAlive(child.pid)) finish(true);
    };
    const retry = setTimeout(() => {
      if (!settled && !isGone()) killChild(child);
    }, Math.max(200, Math.floor(timeoutMs / 2)));
    const poll = setInterval(() => {
      if (isGone() || !processAlive(child.pid)) finish(true);
    }, RELOAD_POLL_MS);
    const timer = setTimeout(() => finish(isGone() || !processAlive(child.pid)), timeoutMs);
    child.once('exit', onExit);
    child.once('error', onExit);
  });
}

/**
 * Waits while `pred()` is true up to `idleTimeoutMs` since the last heartbeat change from `readTs()` (КР4).
 * Extends the hold automatically while QED actively refreshes `reload.ts`, while still recovering if QED crashes.
 */
async function waitWhile(pred: () => boolean, idleTimeoutMs: number, readTs?: () => number | undefined): Promise<boolean> {
  let lastActivity = Date.now();
  let lastTs = readTs?.();
  while (Date.now() - lastActivity < idleTimeoutMs) {
    if (!pred()) return true;
    await new Promise((r) => setTimeout(r, RELOAD_POLL_MS));
    if (readTs) {
      const nextTs = readTs();
      if (nextTs !== undefined && nextTs !== lastTs) {
        lastTs = nextTs;
        lastActivity = Date.now();
      }
    }
  }
  return !pred();
}

export async function runCodexHost(
  specFile: string,
  testOps?: { killTui?: (child: ChildProcess) => void; stopHoldMs?: number; serverHoldMs?: number },
): Promise<void> {
  let spec: CodexHostSpec;
  try {
    spec = readSpec(specFile);
  } catch (e) {
    say(`QED: Codex не запущен — описание запуска не прочитано: ${(e as Error).message}`);
    process.exitCode = 2;
    return;
  }
  // Ctrl+C before Codex's terminal is up: the app-server must not be left without its terminal
  process.on('SIGINT', () => undefined);
  const url = `ws://127.0.0.1:${spec.port}`;
  const ackFile = ackFileOf(spec.threadFile);
  say('QED: Codex запускается…');
  fs.mkdirSync(path.dirname(spec.log), { recursive: true });
  // a session gone on with appends to its log: what earlier starts wrote counts, a full one starts anew
  let logged = 0;
  try {
    logged = fs.statSync(spec.log).size;
  } catch {
    /* none yet */
  }
  const fresh = logged > LOG_MAX_BYTES;
  if (fresh) logged = 0;
  const log = fs.createWriteStream(spec.log, { flags: fresh ? 'w' : 'a' });

  let server: ChildProcess | null = null;
  let serverGone: string | null = null;
  const startServer = (): ChildProcess => {
    serverGone = null;
    const proc = spawnCodex(['app-server', '--listen', url, ...spec.serverArgs], 'pipe');
    server = proc;
    proc.stderr?.on('data', (d: Buffer) => {
      if (logged > LOG_MAX_BYTES) return;
      logged += d.length;
      log.write(d);
    });
    proc.stdin?.on('error', () => undefined);
    proc.on('error', (e) => {
      if (server === proc) serverGone = `не запустился: ${e.message}`;
    });
    proc.on('exit', (code) => {
      if (server === proc) serverGone ??= `вышел с кодом ${code}`;
    });
    return proc;
  };
  const stopServerSync = () => {
    const cur = server;
    server = null;
    if (cur && cur.exitCode === null && !cur.killed) killChild(cur);
  };
  const stopServerAsync = async (): Promise<boolean> => {
    const cur = server;
    if (!cur) return true;
    if (cur.exitCode === null && !cur.killed) killChild(cur);
    const gone = await waitChildExit(cur);
    if (!gone) return false;
    if (server === cur) {
      server = null;
      serverGone = null;
    }
    return true;
  };

  startServer();
  process.on('exit', stopServerSync);
  // the app-server goes; the terminal of Codex, left without it, exits, and so does this process
  for (const sig of ['SIGTERM', 'SIGHUP', 'SIGBREAK'] as const) process.on(sig, stopServerSync);

  // the server of QED connects, starts or takes up the thread and names it here
  const start = Date.now();
  let got: ThreadFileState = null;
  while (!got) {
    if (serverGone) {
      say(`QED: сервер Codex ${serverGone} — подробности в ${spec.log}`);
      process.exitCode = 1;
      return;
    }
    if (Date.now() - start > THREAD_WAIT_MS) {
      say('QED: сервер QED не начал разговор Codex за 2 минуты — закрой вкладку и открой сессию снова');
      stopServerSync();
      process.exitCode = 1;
      return;
    }
    await new Promise((r) => setTimeout(r, THREAD_POLL_MS));
    got = readThreadFile(spec.threadFile);
  }
  if ('error' in got) {
    say(`QED: разговор Codex не начат — ${got.error}`);
    stopServerSync();
    process.exitCode = 1;
    return;
  }
  writeAck(ackFile, { ready: true });

  /** Reload nonces already processed by this host — prevents infinite replay if QED crashed before clearing `threadFile` (K5). */
  const handledReloads = new Set<string>();
  const clearReloadIf = (nonce: string) => {
    const cur = readThreadFile(spec.threadFile);
    if (cur && 'thread' in cur && cur.reload?.id === nonce) {
      try {
        writeFileAtomic(spec.threadFile, JSON.stringify({ thread: cur.thread }));
      } catch {
        /* ignore */
      }
    }
  };

  /** Two-phase reload (T-326, K5, КР4): verify signal still active, stop app-server cleanly, wait for cut, restart, wait for QED resume. */
  const performReload = async (initialNonce: string): Promise<string | null> => {
    let nonce: string | null = initialNonce;
    while (nonce) {
      const curNonce = nonce;
      // КР4: re-verify immediately before killing app-server that `stop` was NOT cancelled while TUI was exiting!
      const beforeStop = readThreadFile(spec.threadFile);
      if (!beforeStop || !('thread' in beforeStop) || beforeStop.reload?.id !== curNonce || beforeStop.reload.phase !== 'stop') {
        handledReloads.add(curNonce);
        break;
      }
      handledReloads.add(curNonce);
      const stopped = await stopServerAsync();
      if (!stopped) {
        writeAck(ackFile, { errorId: curNonce, error: 'сервер Codex не остановился' });
        clearReloadIf(curNonce);
        break;
      }
      writeAck(ackFile, { stopped: curNonce });
      const readReloadTs = () => {
        const cur = readThreadFile(spec.threadFile);
        return cur && 'thread' in cur && cur.reload?.id === curNonce ? cur.reload.ts : undefined;
      };
      const progressed = await waitWhile(
        () => {
          const cur = readThreadFile(spec.threadFile);
          return !!cur && 'thread' in cur && cur.reload?.id === curNonce && cur.reload.phase === 'stop';
        },
        testOps?.stopHoldMs ?? RELOAD_STOP_HOLD_MS,
        readReloadTs,
      );
      if (!progressed) {
        // K5, КР4: publish abort ack and clear the stale `stop` signal BEFORE restarting the server so QED's pre-cut
        // check sees `errorId === curNonce` and never cuts concurrently with the restarted app-server.
        writeAck(ackFile, { errorId: curNonce, error: 'превышено время ожидания среза разговора' });
        clearReloadIf(curNonce);
        await new Promise((r) => setTimeout(r, 200));
        startServer();
        break;
      }
      startServer();
      writeAck(ackFile, { server: curNonce });
      const resumed = await waitWhile(
        () => {
          const cur = readThreadFile(spec.threadFile);
          return !!cur && 'thread' in cur && cur.reload?.id === curNonce && cur.reloadDone !== curNonce;
        },
        testOps?.serverHoldMs ?? RELOAD_SERVER_HOLD_MS,
        readReloadTs,
      );
      if (!resumed) {
        clearReloadIf(curNonce);
        break;
      }
      const after = readThreadFile(spec.threadFile);
      nonce = after && 'thread' in after && after.reload?.phase === 'stop' && !handledReloads.has(after.reload.id) ? after.reload.id : null;
    }
    const latest = readThreadFile(spec.threadFile);
    return latest && 'thread' in latest ? latest.thread : null;
  };

  if (spec.headless) {
    let code = 0;
    for (;;) {
      const curServer = server as ChildProcess | null;
      if (!curServer) break;
      let reloadNonce: string | null = null;
      let wakeReload: (() => void) | null = null;
      const watch = setInterval(() => {
        const now = readThreadFile(spec.threadFile);
        if (now && 'thread' in now && now.reload?.phase === 'stop' && !reloadNonce && !handledReloads.has(now.reload.id)) {
          reloadNonce = now.reload.id;
          wakeReload?.();
        }
      }, THREAD_POLL_MS);
      const outcome = await new Promise<'reload' | number>((resolve) => {
        if (serverGone) return resolve(curServer.exitCode ?? 1);
        const onExit = (c: number | null) => {
          curServer.off('error', onErr);
          wakeReload = null;
          resolve(c ?? 0);
        };
        const onErr = () => {
          curServer.off('exit', onExit);
          wakeReload = null;
          resolve(1);
        };
        wakeReload = () => {
          curServer.off('exit', onExit);
          curServer.off('error', onErr);
          wakeReload = null;
          resolve('reload');
        };
        curServer.once('exit', onExit);
        curServer.once('error', onErr);
      });
      clearInterval(watch);
      if (outcome === 'reload' && reloadNonce) {
        await performReload(reloadNonce);
        continue;
      }
      code = typeof outcome === 'number' ? outcome : 1;
      break;
    }
    stopServerSync();
    log.end();
    process.exitCode = code;
    return;
  }

  // the terminal on the thread; another thread named meanwhile (/new) or a rollout-cut reload (T-326) reopens it cleanly
  let thread = got.thread;
  let code = 0;
  for (;;) {
    const tui = spawnCodex([...spec.tuiArgs, 'resume', thread, '--remote', url], 'inherit');
    let switched: string | null = null;
    let reloadNonce: string | null = null;
    const watch = setInterval(() => {
      const now = readThreadFile(spec.threadFile);
      if (!now || !('thread' in now)) return;
      if (now.reload?.phase === 'stop' && !reloadNonce && !handledReloads.has(now.reload.id)) {
        reloadNonce = now.reload.id;
        (testOps?.killTui ?? killChild)(tui);
      } else if (!reloadNonce && now.thread !== thread && !switched) {
        switched = now.thread;
        (testOps?.killTui ?? killChild)(tui);
      }
    }, THREAD_POLL_MS);
    code = await new Promise<number>((resolve) => {
      tui.on('error', (e) => {
        say(`QED: терминал Codex не запустился: ${e.message}`);
        resolve(1);
      });
      tui.on('exit', (c) => resolve(c ?? 1));
    });
    clearInterval(watch);
    if (reloadNonce) {
      // КР4: if QED cancelled `stop` before TUI finished exiting, do NOT kill the live app-server — just respawn TUI!
      const now = readThreadFile(spec.threadFile);
      if (now && 'thread' in now && now.reload?.id === reloadNonce && now.reload.phase === 'stop') {
        const next = await performReload(reloadNonce);
        if (serverGone) break;
        if (next) thread = next;
      } else {
        handledReloads.add(reloadNonce);
        if (serverGone) break;
        if (now && 'thread' in now) thread = now.thread;
      }
      // the screen of the old terminal goes: the new one draws from a clean screen
      process.stdout.write('\x1b[2J\x1b[3J\x1b[H');
      continue;
    }
    if (!switched || serverGone) break;
    thread = switched;
    // the screen of the old terminal goes: the new one draws from a clean screen
    process.stdout.write('\x1b[2J\x1b[3J\x1b[H');
  }
  stopServerSync();
  log.end();
  process.exitCode = code;
}
