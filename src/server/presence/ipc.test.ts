import { Duplex } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DiscordActivityPayload } from './format.js';
import {
  DiscordIpcClient,
  IPC_OP_CLOSE,
  IPC_OP_FRAME,
  IPC_OP_HANDSHAKE,
  IPC_OP_PING,
  IPC_OP_PONG,
  IpcFrameDecoder,
  discordIpcPaths,
  encodeIpcFrame,
  type IpcFrame,
} from './ipc.js';

class MockIpcSocket extends Duplex {
  readonly written: IpcFrame[] = [];
  private readonly rxDecoder = new IpcFrameDecoder();
  closed = false;

  _read(): void {
    /* pushed manually via serverSend */
  }

  _write(chunk: Buffer, _enc: BufferEncoding, cb: (err?: Error | null) => void): void {
    const frames = this.rxDecoder.push(chunk);
    this.written.push(...frames);
    cb();
  }

  _destroy(err: Error | null, cb: (err?: Error | null) => void): void {
    this.closed = true;
    cb(err);
  }

  serverSend(op: number, payload: unknown): void {
    this.push(encodeIpcFrame(op, payload));
  }
}

const SAMPLE_ACTIVITY: DiscordActivityPayload = {
  type: 0,
  details: 'Пишет в QED · 🖥️ ПК',
  state: '1 чат · за день 5 мин',
  timestamps: { start: 1_760_000_000 },
};

describe('Discord local IPC framing & client (T-316)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('encodes and incrementally decodes split and coalesced binary IPC frames', () => {
    const f1 = encodeIpcFrame(IPC_OP_HANDSHAKE, { v: 1, client_id: '123456789012345678' });
    const f2 = encodeIpcFrame(IPC_OP_FRAME, { cmd: 'SET_ACTIVITY', args: { pid: 42 } });
    const joined = Buffer.concat([f1, f2]);

    const dec = new IpcFrameDecoder();
    const out: IpcFrame[] = [];
    // Feed byte-by-byte to stress-test framing boundaries
    for (let i = 0; i < joined.length; i++) {
      out.push(...dec.push(joined.subarray(i, i + 1)));
    }
    expect(out).toEqual([
      { op: IPC_OP_HANDSHAKE, payload: { v: 1, client_id: '123456789012345678' } },
      { op: IPC_OP_FRAME, payload: { cmd: 'SET_ACTIVITY', args: { pid: 42 } } },
    ]);

    // Oversized frame throws cleanly
    const bad = Buffer.alloc(8);
    bad.writeUInt32LE(IPC_OP_FRAME, 0);
    bad.writeUInt32LE(5 * 1024 * 1024, 4);
    expect(() => dec.push(bad)).toThrow(/кадр больше/);
  });

  it('builds platform-appropriate discord-ipc-0..9 paths', () => {
    const win = discordIpcPaths('win32');
    expect(win).toHaveLength(10);
    expect(win[0]).toBe('\\\\.\\pipe\\discord-ipc-0');
    expect(win[9]).toBe('\\\\.\\pipe\\discord-ipc-9');

    const posix = discordIpcPaths('darwin', { TMPDIR: '/var/folders/tmp' });
    expect(posix).toHaveLength(10);
    expect(posix[0]).toContain('discord-ipc-0');
  });

  it('never touches any IPC pipe while disabled or without Application ID', () => {
    const connectSocket = vi.fn();
    const ipc = new DiscordIpcClient({
      pipePaths: () => ['pipe-0'],
      connectSocket,
    });
    expect(ipc.getStatus()).toEqual({ status: 'off', error: null });
    ipc.setActivity(SAMPLE_ACTIVITY, 'writing');
    expect(connectSocket).not.toHaveBeenCalled();

    ipc.configure(true, null);
    expect(ipc.getStatus()).toEqual({ status: 'no-app-id', error: null });
    expect(connectSocket).not.toHaveBeenCalled();
    ipc.stop();
  });

  it('performs HANDSHAKE → READY, replies to PING with PONG, throttles routine SET_ACTIVITY, sends immediate clear/mode changes, and clears on disable', async () => {
    const sockets: MockIpcSocket[] = [];
    const statuses: string[] = [];
    let now = 100_000;
    const ipc = new DiscordIpcClient({
      pid: 999,
      now: () => now,
      throttleMs: 15_000,
      pipePaths: () => ['pipe-0'],
      connectSocket: () => {
        const s = new MockIpcSocket();
        sockets.push(s);
        return s;
      },
      onStatus: (st) => statuses.push(st),
    });

    // Queue an activity before connecting — should push immediately on READY
    ipc.setActivity(SAMPLE_ACTIVITY, 'writing|pc|');
    ipc.configure(true, '123456789012345678');
    await vi.advanceTimersByTimeAsync(0);

    expect(sockets).toHaveLength(1);
    const sock = sockets[0];
    expect(sock.written).toHaveLength(1);
    expect(sock.written[0]).toEqual({
      op: IPC_OP_HANDSHAKE,
      payload: { v: 1, client_id: '123456789012345678' },
    });

    // Server replies READY → client becomes connected and sends queued SET_ACTIVITY
    sock.serverSend(IPC_OP_FRAME, { cmd: 'DISPATCH', evt: 'READY', data: { v: 1 } });
    await vi.advanceTimersByTimeAsync(0);
    expect(ipc.getStatus()).toEqual({ status: 'connected', error: null });
    expect(sock.written).toHaveLength(2);
    expect(sock.written[1]).toMatchObject({
      op: IPC_OP_FRAME,
      payload: { cmd: 'SET_ACTIVITY', args: { pid: 999, activity: SAMPLE_ACTIVITY } },
    });

    // Server PING → client replies PONG
    sock.serverSend(IPC_OP_PING, { hello: 'discord' });
    await vi.advanceTimersByTimeAsync(0);
    expect(sock.written.at(-1)).toEqual({ op: IPC_OP_PONG, payload: { hello: 'discord' } });

    // Duplicate activity is deduplicated (no frame sent)
    const beforeDup = sock.written.length;
    ipc.setActivity({ ...SAMPLE_ACTIVITY }, 'writing|pc|');
    expect(sock.written).toHaveLength(beforeDup);

    // Routine update within same modeKey is throttled for 15 s
    now += 3_000;
    const routine: DiscordActivityPayload = { ...SAMPLE_ACTIVITY, state: '1 чат · за день 6 мин' };
    ipc.setActivity(routine, 'writing|pc|');
    expect(sock.written).toHaveLength(beforeDup);
    vi.advanceTimersByTime(12_000);
    expect(sock.written).toHaveLength(beforeDup + 1);
    expect((sock.written.at(-1)!.payload as { args: { activity: DiscordActivityPayload } }).args.activity).toEqual(routine);

    // Mode change bypasses throttle immediately
    now += 1_000;
    const waiting: DiscordActivityPayload = { ...SAMPLE_ACTIVITY, details: 'Ждёт агентов · 🖥️ ПК' };
    ipc.setActivity(waiting, 'waiting_agents|pc|');
    expect(sock.written).toHaveLength(beforeDup + 2);

    // Clearing bypasses throttle immediately (omits `activity`)
    now += 1_000;
    ipc.setActivity(null, 'clear');
    expect(sock.written).toHaveLength(beforeDup + 3);
    expect((sock.written.at(-1)!.payload as { args: Record<string, unknown> }).args).toEqual({ pid: 999 });

    // Re-set activity then disable → sends clear frame and closes pipe
    ipc.setActivity(SAMPLE_ACTIVITY, 'writing|pc|');
    const beforeDisable = sock.written.length;
    ipc.configure(false, null);
    expect(sock.written).toHaveLength(beforeDisable + 1);
    expect((sock.written.at(-1)!.payload as { args: Record<string, unknown> }).args).toEqual({ pid: 999 });
    expect(sock.closed).toBe(true);
    expect(ipc.getStatus()).toEqual({ status: 'off', error: null });
    expect(statuses).toContain('connected');
    expect(statuses.at(-1)).toBe('off');
  });

  it('auto-reconnects with exponential backoff when Discord closes or is not yet running', async () => {
    const sockets: MockIpcSocket[] = [];
    let attempt = 0;
    const ipc = new DiscordIpcClient({
      reconnectMinMs: 5_000,
      reconnectMaxMs: 30_000,
      pipePaths: () => ['pipe-0'],
      connectSocket: () => {
        attempt++;
        const s = new MockIpcSocket();
        sockets.push(s);
        if (attempt === 1) {
          queueMicrotask(() => s.emit('error', new Error('ENOENT')));
        }
        return s;
      },
    });

    ipc.configure(true, '123456789012345678');
    await vi.advanceTimersByTimeAsync(10);
    expect(ipc.getStatus().status).toBe('disconnected');
    expect(sockets).toHaveLength(1);

    // After 5 s reconnect delay, second attempt connects and completes handshake
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sockets).toHaveLength(2);
    sockets[1].serverSend(IPC_OP_FRAME, { cmd: 'DISPATCH', evt: 'READY' });
    await Promise.resolve();
    expect(ipc.getStatus().status).toBe('connected');

    // Discord sends CLOSE → drops cleanly and schedules reconnect
    sockets[1].serverSend(IPC_OP_CLOSE, { message: 'Discord закрыт' });
    await Promise.resolve();
    expect(ipc.getStatus()).toEqual({ status: 'disconnected', error: 'Discord закрыт' });

    await vi.advanceTimersByTimeAsync(5_000);
    expect(sockets).toHaveLength(3);
    ipc.stop();
  });
});
