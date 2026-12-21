/**
 * Official local Discord Rich Presence IPC client (T-316).
 *
 * Speaks Discord's native local IPC binary framing over Windows named pipes `\\.\pipe\discord-ipc-0..9`
 * (and POSIX XDG/TMP sockets on macOS/Linux) with ZERO user tokens and ZERO self-bots:
 * - Frame: 4-byte LE opcode + 4-byte LE payload byte length + UTF-8 JSON payload.
 * - Opcodes: 0 HANDSHAKE, 1 FRAME, 2 CLOSE, 3 PING, 4 PONG.
 * - Auto-reconnect with bounded exponential backoff (5 s → 30 s), silent after the first disconnect log.
 * - Throttled `SET_ACTIVITY` updates (~15 s for routine ticks; immediate on mode/state change or clear).
 */
import crypto from 'node:crypto';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import type { DiscordRpcStatus } from '../../shared/api.js';
import type { DiscordActivityPayload } from './format.js';

export const IPC_OP_HANDSHAKE = 0;
export const IPC_OP_FRAME = 1;
export const IPC_OP_CLOSE = 2;
export const IPC_OP_PING = 3;
export const IPC_OP_PONG = 4;

/** Minimum interval between routine `SET_ACTIVITY` refreshes (ms). Immediate on clear or mode/state change. */
export const RPC_THROTTLE_MS = 15_000;
const HANDSHAKE_TIMEOUT_MS = 5_000;
const RECONNECT_MIN_MS = 5_000;
const RECONNECT_MAX_MS = 30_000;
const MAX_FRAME_BYTES = 4 * 1024 * 1024;

export interface IpcFrame {
  op: number;
  payload: unknown;
}

/** Encodes a single Discord IPC frame (`[op:u32le][len:u32le][utf8 json]`). */
export function encodeIpcFrame(op: number, payload: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const frame = Buffer.allocUnsafe(8 + body.length);
  frame.writeUInt32LE(op, 0);
  frame.writeUInt32LE(body.length, 4);
  body.copy(frame, 8);
  return frame;
}

/** Stateful incremental decoder for chunked/coalesced Discord IPC binary frames. */
export class IpcFrameDecoder {
  private buf: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): IpcFrame[] {
    if (!chunk.length) return [];
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : Buffer.from(chunk);
    const out: IpcFrame[] = [];
    while (this.buf.length >= 8) {
      const op = this.buf.readUInt32LE(0);
      const len = this.buf.readUInt32LE(4);
      if (len > MAX_FRAME_BYTES) {
        this.buf = Buffer.alloc(0);
        throw new Error(`Discord IPC: кадр больше ${MAX_FRAME_BYTES} байт`);
      }
      if (this.buf.length < 8 + len) break;
      const raw = this.buf.subarray(8, 8 + len).toString('utf8');
      this.buf = this.buf.subarray(8 + len);
      let payload: unknown = null;
      try {
        payload = raw ? JSON.parse(raw) : null;
      } catch {
        payload = { raw };
      }
      out.push({ op, payload });
    }
    return out;
  }

  reset(): void {
    this.buf = Buffer.alloc(0);
  }
}

/** Candidate local IPC endpoints `discord-ipc-0..9` for the current platform. */
export function discordIpcPaths(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string[] {
  const out: string[] = [];
  if (platform === 'win32') {
    for (let i = 0; i < 10; i++) out.push(`\\\\.\\pipe\\discord-ipc-${i}`);
    return out;
  }
  const base = env.XDG_RUNTIME_DIR || env.TMPDIR || env.TMP || env.TEMP || os.tmpdir() || '/tmp';
  for (let i = 0; i < 10; i++) out.push(path.join(base, `discord-ipc-${i}`));
  return out;
}

export interface DiscordIpcOptions {
  log?: (line: string) => void;
  now?: () => number;
  pid?: number;
  throttleMs?: number;
  handshakeTimeoutMs?: number;
  reconnectMinMs?: number;
  reconnectMaxMs?: number;
  /** Pipe/socket path list override (tests). */
  pipePaths?: () => string[];
  /** Socket factory override (tests). */
  connectSocket?: (pipePath: string) => Duplex;
  onStatus?: (status: DiscordRpcStatus, error: string | null) => void;
}

/**
 * Manages the local IPC connection to Discord Desktop and throttled `SET_ACTIVITY` dispatch.
 * Never opens any pipe or timer until `configure(true, appId)` is called.
 */
export class DiscordIpcClient {
  private readonly log: (line: string) => void;
  private readonly now: () => number;
  private readonly pid: number;
  private readonly throttleMs: number;
  private readonly handshakeTimeoutMs: number;
  private readonly reconnectMinMs: number;
  private readonly reconnectMaxMs: number;
  private readonly pipePaths: () => string[];
  private readonly connectSocket: (pipePath: string) => Duplex;
  private readonly onStatus: (status: DiscordRpcStatus, error: string | null) => void;

  private enabled = false;
  private appId: string | null = null;
  private status: DiscordRpcStatus = 'off';
  private error: string | null = null;

  private sock: Duplex | null = null;
  private decoder = new IpcFrameDecoder();
  private ready = false;
  private connecting = false;
  private gen = 0;
  private reconnectDelay: number;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private handshakeTimer: NodeJS.Timeout | null = null;
  private loggedDisconnect = false;

  /** Desired activity (null = clear). */
  private desired: DiscordActivityPayload | null = null;
  private desiredKey = 'null';
  private desiredModeKey = '';
  /** Last sent activity over the current connection. */
  private sentKey: string | null = null;
  private lastSentAt = 0;
  private flushTimer: NodeJS.Timeout | null = null;

  constructor(opts: DiscordIpcOptions = {}) {
    this.log = opts.log ?? (() => {});
    this.now = opts.now ?? Date.now;
    this.pid = opts.pid ?? process.pid;
    this.throttleMs = opts.throttleMs ?? RPC_THROTTLE_MS;
    this.handshakeTimeoutMs = opts.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS;
    this.reconnectMinMs = opts.reconnectMinMs ?? RECONNECT_MIN_MS;
    this.reconnectMaxMs = opts.reconnectMaxMs ?? RECONNECT_MAX_MS;
    this.reconnectDelay = this.reconnectMinMs;
    this.pipePaths = opts.pipePaths ?? (() => discordIpcPaths());
    this.connectSocket = opts.connectSocket ?? ((p) => net.createConnection(p));
    this.onStatus = opts.onStatus ?? (() => {});
  }

  getStatus(): { status: DiscordRpcStatus; error: string | null } {
    return { status: this.status, error: this.error };
  }

  /** Enables/disables IPC or switches Application ID. Disabling immediately clears activity and closes the pipe. */
  configure(enabled: boolean, appId: string | null): void {
    const cleanId = appId?.trim() || null;
    if (this.enabled === enabled && this.appId === cleanId) return;

    const wasConnected = this.ready && this.sock !== null;
    this.enabled = enabled;
    this.appId = cleanId;

    if (!enabled) {
      this.desired = null;
      this.desiredKey = 'null';
      this.desiredModeKey = '';
      if (wasConnected) this.writeActivity(null);
      this.teardown();
      this.setStatus('off', null);
      return;
    }

    if (!cleanId) {
      if (wasConnected) this.writeActivity(null);
      this.teardown();
      this.setStatus('no-app-id', null);
      return;
    }

    // Reconnect cleanly with the new Application ID
    this.teardown();
    this.reconnectDelay = this.reconnectMinMs;
    this.loggedDisconnect = false;
    void this.connectLoop(++this.gen);
  }

  /**
   * Updates desired Discord Rich Presence activity (`null` clears it).
   * `modeKey` identifies coarse state (mode + device + project); changes to `modeKey` or clearing bypass throttle.
   */
  setActivity(activity: DiscordActivityPayload | null, modeKey = ''): void {
    const key = activity ? JSON.stringify(activity) : 'null';
    const modeChanged = modeKey !== this.desiredModeKey;
    const clearing = activity === null;
    this.desired = activity;
    this.desiredKey = key;
    this.desiredModeKey = modeKey;

    if (!this.enabled || !this.ready || !this.sock) return;
    if (key === this.sentKey) return;

    const elapsed = this.now() - this.lastSentAt;
    if (clearing || modeChanged || this.sentKey === null || elapsed >= this.throttleMs) {
      this.clearFlushTimer();
      this.writeActivity(activity);
      return;
    }

    // Schedule throttled update for the remainder of the throttle window
    if (!this.flushTimer) {
      const wait = Math.max(10, this.throttleMs - elapsed);
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        if (!this.enabled || !this.ready || !this.sock) return;
        if (this.desiredKey !== this.sentKey) this.writeActivity(this.desired);
      }, wait);
      this.flushTimer.unref?.();
    }
  }

  /** Clears activity (if connected) and closes all pipes and timers. */
  stop(): void {
    this.enabled = false;
    this.desired = null;
    this.desiredKey = 'null';
    this.desiredModeKey = '';
    if (this.ready && this.sock) this.writeActivity(null);
    this.teardown();
    this.setStatus('off', null);
  }

  private setStatus(status: DiscordRpcStatus, error: string | null): void {
    if (this.status === status && this.error === error) return;
    this.status = status;
    this.error = error;
    this.onStatus(status, error);
  }

  private clearFlushTimer(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  private teardown(): void {
    this.gen++;
    this.connecting = false;
    this.ready = false;
    this.sentKey = null;
    this.clearFlushTimer();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
    const s = this.sock;
    this.sock = null;
    this.decoder.reset();
    if (s) {
      s.removeAllListeners();
      try {
        s.destroy();
      } catch {
        /* already closed */
      }
    }
  }

  private async connectLoop(gen: number): Promise<void> {
    if (!this.enabled || !this.appId || this.connecting || this.ready || gen !== this.gen) return;
    this.connecting = true;
    this.setStatus('connecting', null);

    const paths = this.pipePaths();
    for (const pipePath of paths) {
      if (!this.enabled || gen !== this.gen) {
        this.connecting = false;
        return;
      }
      const ok = await this.tryConnectPipe(pipePath, gen);
      if (ok) {
        this.connecting = false;
        return;
      }
    }

    this.connecting = false;
    if (!this.enabled || gen !== this.gen) return;
    if (!this.loggedDisconnect) {
      this.loggedDisconnect = true;
      this.log('статус Discord: Discord не запущен — жду подключения в фоне');
    }
    this.setStatus('disconnected', null);
    this.scheduleReconnect(gen);
  }

  private tryConnectPipe(pipePath: string, gen: number): Promise<boolean> {
    return new Promise((resolve) => {
      let settled = false;
      let sock: Duplex;
      try {
        sock = this.connectSocket(pipePath);
      } catch {
        resolve(false);
        return;
      }

      const fail = (err?: string) => {
        if (settled) return;
        settled = true;
        if (this.handshakeTimer) {
          clearTimeout(this.handshakeTimer);
          this.handshakeTimer = null;
        }
        sock.removeAllListeners();
        try {
          sock.destroy();
        } catch {
          /* ignore */
        }
        if (err && this.sock === sock) this.sock = null;
        resolve(false);
      };

      const onReady = () => {
        if (settled) return;
        settled = true;
        if (this.handshakeTimer) {
          clearTimeout(this.handshakeTimer);
          this.handshakeTimer = null;
        }
        this.sock = sock;
        this.ready = true;
        this.sentKey = null;
        this.reconnectDelay = this.reconnectMinMs;
        this.loggedDisconnect = false;
        this.setStatus('connected', null);
        this.log('статус Discord: подключён к локальному Discord');
        // Push current desired activity immediately upon connecting
        if (this.desired !== null) this.writeActivity(this.desired);
        resolve(true);
      };

      const decoder = new IpcFrameDecoder();
      this.decoder = decoder;

      const sendHandshake = () => {
        if (settled || !this.enabled || gen !== this.gen || !this.appId) {
          fail();
          return;
        }
        try {
          sock.write(encodeIpcFrame(IPC_OP_HANDSHAKE, { v: 1, client_id: this.appId }));
        } catch {
          fail();
          return;
        }
        this.handshakeTimer = setTimeout(() => fail('Discord не ответил на рукопожатие'), this.handshakeTimeoutMs);
        this.handshakeTimer.unref?.();
      };

      sock.on('data', (chunk: Buffer | string) => {
        if (gen !== this.gen) return;
        let frames: IpcFrame[];
        try {
          frames = decoder.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        } catch {
          if (!settled) fail();
          else this.handleDrop(gen);
          return;
        }
        for (const f of frames) {
          if (f.op === IPC_OP_PING) {
            try {
              sock.write(encodeIpcFrame(IPC_OP_PONG, f.payload));
            } catch {
              /* close will follow */
            }
            continue;
          }
          if (f.op === IPC_OP_CLOSE) {
            const msg = extractError(f.payload);
            if (!settled) {
              if (msg) this.setStatus('disconnected', msg);
              fail(msg ?? undefined);
            } else {
              this.handleDrop(gen, msg);
            }
            return;
          }
          if (f.op === IPC_OP_FRAME && f.payload && typeof f.payload === 'object') {
            const p = f.payload as Record<string, unknown>;
            if (!settled && p.cmd === 'DISPATCH' && p.evt === 'READY') {
              onReady();
            } else if (p.evt === 'ERROR') {
              const msg = extractError(p.data);
              if (!settled) {
                if (msg) this.setStatus('disconnected', msg);
                fail(msg ?? undefined);
                return;
              }
              if (msg) this.log(`статус Discord: ответ Discord — ${msg}`);
            }
          }
        }
      });

      sock.on('error', () => {
        if (!settled) fail();
        else this.handleDrop(gen);
      });

      sock.on('close', () => {
        if (!settled) fail();
        else this.handleDrop(gen);
      });

      // net.Socket emits 'connect'; already-open mock Duplex streams trigger via next tick if readable/writable
      if ('connecting' in sock && (sock as net.Socket).connecting) {
        sock.once('connect', sendHandshake);
      } else {
        queueMicrotask(sendHandshake);
      }
    });
  }

  private handleDrop(gen: number, errMsg: string | null = null): void {
    if (gen !== this.gen) return;
    const wasReady = this.ready;
    this.ready = false;
    this.sentKey = null;
    this.clearFlushTimer();
    const s = this.sock;
    this.sock = null;
    if (s) {
      s.removeAllListeners();
      try {
        s.destroy();
      } catch {
        /* ignore */
      }
    }
    if (!this.enabled) return;
    if (wasReady) this.log(`статус Discord: соединение с Discord закрыто${errMsg ? ` (${errMsg})` : ''} — переподключусь сам`);
    this.setStatus('disconnected', errMsg);
    this.scheduleReconnect(gen);
  }

  private scheduleReconnect(gen: number): void {
    if (!this.enabled || !this.appId || gen !== this.gen || this.reconnectTimer) return;
    const delay = this.reconnectDelay;
    this.reconnectDelay = Math.min(this.reconnectMaxMs, this.reconnectDelay * 2);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectLoop(gen);
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private writeActivity(activity: DiscordActivityPayload | null): void {
    if (!this.sock || !this.ready) return;
    const args: Record<string, unknown> = { pid: this.pid };
    if (activity) args.activity = activity;
    const frame = encodeIpcFrame(IPC_OP_FRAME, {
      cmd: 'SET_ACTIVITY',
      args,
      nonce: crypto.randomUUID(),
    });
    try {
      this.sock.write(frame);
      this.sentKey = activity ? JSON.stringify(activity) : 'null';
      this.lastSentAt = this.now();
    } catch {
      this.handleDrop(this.gen);
    }
  }
}

function extractError(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const o = payload as Record<string, unknown>;
  if (typeof o.message === 'string' && o.message.trim()) return o.message.trim();
  return null;
}
