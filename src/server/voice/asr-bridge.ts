import type { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';

export const ASR_VERSION = '1.0.0';
export class AsrError extends Error {
  constructor(message: string, readonly status = 409) { super(message); }
}
export type Reply = Record<string, unknown>;
export type Bridge = {
  request(op: string, params?: Reply, audio?: Buffer, signal?: AbortSignal): Promise<Reply>;
  close(): void;
};
const required = ['status', 'devices', 'models', 'import', 'check', 'hold', 'release', 'transcribe', 'cancel'];
const incompatible = 'Нет связи с локальной диктовкой → обнови QED и Вербу и повтори на ПК';
const cancelled = () => new AsrError('Распознавание отменено', 499);
const MAX_FRAME = 65536;
type Pending = { finish(reply?: Reply, error?: Error): void };
type Child = EventEmitter & { stdin: Writable; stdout: Readable };

/** One stdio bridge per server. The shared process belongs to neither application. */
export class AsrBridge implements Bridge {
  private sequence = 0;
  private pending = new Map<string, Pending>();
  private buffer: Buffer = Buffer.alloc(0);
  private closed = false;

  static async connect(exe: string, disconnected: () => void): Promise<Bridge> {
    const child = spawn(exe, ['bridge'], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    return AsrBridge.handshake(child, disconnected);
  }

  static async handshake(child: Child, disconnected: () => void): Promise<Bridge> {
    const bridge = new AsrBridge(child, disconnected);
    try {
      const hello = await bridge.request('hello', { client: 'qed', protocol: 1 });
      const capabilities = hello.capabilities;
      if (hello.protocol !== 1 || hello.version !== ASR_VERSION || !Array.isArray(capabilities) ||
          !required.every(c => capabilities.includes(c))) throw new AsrError(incompatible);
      return bridge;
    } catch (e) {
      bridge.close();
      throw e;
    }
  }

  private constructor(private child: Child, private disconnected: () => void) {
    const stop = () => this.close();
    child.on('error', stop).on('exit', stop).on('close', stop);
    child.stdin.on('error', stop);
    child.stdout.on('error', stop).on('end', stop).on('data', (data: Buffer) => {
      try {
        this.buffer = this.buffer.length ? Buffer.concat([this.buffer, data]) : data;
        while (this.buffer.length >= 4) {
          const length = this.buffer.readUInt32LE();
          if (!length || length > MAX_FRAME) return stop();
          if (this.buffer.length < length + 4) break;
          const answer = JSON.parse(this.buffer.toString('utf8', 4, length + 4));
          this.buffer = this.buffer.subarray(4 + length);
          if (typeof answer?.id !== 'string' || typeof answer.ok !== 'boolean') return stop();
          const job = this.pending.get(answer.id);
          if (!job) continue; // late reply to an explicitly cancelled request
          if (answer.ok) job.finish(answer);
          else job.finish(undefined, new AsrError(typeof answer.message === 'string' ? answer.message.slice(0, 512) : incompatible,
            answer.code === 'busy' ? 429 : 409));
        }
      } catch { stop(); }
    });
  }

  async request(op: string, params: Reply = {}, audio?: Buffer, signal?: AbortSignal): Promise<Reply> {
    if (this.closed) throw new AsrError(incompatible, 503);
    if (signal?.aborted) throw cancelled();
    if (this.pending.size >= 24 && op !== 'cancel') throw new AsrError('Очередь заполнена → повтори позже', 429);
    const id = String(++this.sequence);
    const json = Buffer.from(JSON.stringify({ ...params, op, id, audioBytes: audio?.length }));
    if (json.length > MAX_FRAME) throw new AsrError('Слишком длинные параметры модели');
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32LE(json.length);
    return new Promise((resolve, reject) => {
      const abort = () => {
        finish(undefined, cancelled());
        void this.request('cancel', { target: id }).catch(() => {});
      };
      const timer = setTimeout(() => {
        finish(undefined, new AsrError('Движок не ответил → повтори локально', 504));
        if (op === 'transcribe') void this.request('cancel', { target: id }).catch(() => {});
        else this.close();
      }, op === 'hello' ? 30_000 : 300_000);
      const finish = (answer?: Reply, error?: Error) => {
        clearTimeout(timer);
        this.pending.delete(id);
        signal?.removeEventListener('abort', abort);
        if (error) reject(error);
        else resolve(answer!);
      };
      this.pending.set(id, { finish });
      signal?.addEventListener('abort', abort, { once: true });
      // Synchronous writes keep every frame contiguous even while other requests are outstanding.
      this.child.stdin.write(prefix);
      this.child.stdin.write(json);
      if (audio) this.child.stdin.write(audio);
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const job of this.pending.values()) job.finish(undefined, new AsrError(incompatible, 503));
    this.child.stdin.end();
    this.child.stdout.destroy();
    this.disconnected();
  }
}
