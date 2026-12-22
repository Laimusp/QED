/**
 * A connection of the server to a Codex app-server over its WebSocket (T-229): the main agent of a board's session on
 * Codex. The protocol is the one of `codex app-server` (Codex CLI 0.170, `codex app-server generate-ts`): JSON-RPC
 * without the `jsonrpc` field, one JSON object per WebSocket message — `initialize` {clientInfo, capabilities} → the
 * notification `initialized` → requests; the server's notifications (`turn/started`, `item/completed`…) and its own
 * requests to the client (`item/tool/requestUserInput`, approvals…) come the same way.
 *
 * Several connections of one app-server see one thread at once (checked live 18.11 on 0.170: the Codex terminal
 * attached by `codex resume <id> --remote ws://…` and this connection both got every turn, whoever started it).
 *
 * Nothing here retries: a connection that broke is closed (`close` event), the session's client (session.ts) opens a
 * new one when the app-server still answers.
 */
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { CodexRpcError } from '../helpers/codex.js';

export { CodexRpcError };

/** The handshake of a cold app-server (its first `initialize` reads the config and the plugins). */
export const RPC_CONNECT_TIMEOUT_MS = 20_000;
/** One request: most answer in milliseconds; `thread/start` starts the MCP servers of the person (~0.3 s). */
export const RPC_REQUEST_TIMEOUT_MS = 30_000;
/** A message bigger than this is dropped (a runaway output): its request times out. */
const MAX_MESSAGE_BYTES = 64 * 1024 * 1024;

interface Pending {
  method: string;
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

/** A request of the app-server to the client: answered once by `respond` / `fail`. */
export interface ServerRequest {
  id: number | string;
  method: string;
  params: unknown;
}

export interface CodexRpc {
  on(event: 'notification', listener: (method: string, params: unknown) => void): this;
  on(event: 'request', listener: (req: ServerRequest) => void): this;
  on(event: 'close', listener: (why: string) => void): this;
  emit(event: 'notification', method: string, params: unknown): boolean;
  emit(event: 'request', req: ServerRequest): boolean;
  emit(event: 'close', why: string): boolean;
}

export interface RpcOptions {
  /** QED's version for `clientInfo` */
  version?: string;
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
}

export class CodexRpc extends EventEmitter {
  private readonly pending = new Map<number, Pending>();
  private nextId = 0;
  private closed = false;
  private readonly requestTimeoutMs: number;

  private constructor(
    private readonly ws: WebSocket,
    opts: RpcOptions,
  ) {
    super();
    this.requestTimeoutMs = opts.requestTimeoutMs ?? RPC_REQUEST_TIMEOUT_MS;
    ws.on('message', (data) => this.onMessage(data));
    ws.on('close', () => this.shut('соединение закрыто'));
    ws.on('error', (e) => this.shut(`ошибка соединения: ${e.message}`));
  }

  /** Opens the WebSocket at `url` and makes the handshake; rejects when either fails in time. */
  static async connect(url: string, opts: RpcOptions = {}): Promise<CodexRpc> {
    const timeoutMs = opts.connectTimeoutMs ?? RPC_CONNECT_TIMEOUT_MS;
    const ws = new WebSocket(url, { handshakeTimeout: timeoutMs, maxPayload: MAX_MESSAGE_BYTES });
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => {
        ws.terminate();
        reject(new Error(`Codex не ответил на ${url} за ${Math.round(timeoutMs / 1000)} с`));
      }, timeoutMs);
      ws.once('open', () => {
        clearTimeout(t);
        resolve();
      });
      ws.once('error', (e) => {
        clearTimeout(t);
        reject(new Error(`Codex недоступен на ${url}: ${e.message}`));
      });
    });
    const rpc = new CodexRpc(ws, opts);
    try {
      await rpc.request(
        'initialize',
        // experimentalApi: the fields of the threads Codex marks experimental (`thread/inject_items`, collab agents…)
        { clientInfo: { name: 'qed', title: 'QED', version: opts.version ?? '0.0.0' }, capabilities: { experimentalApi: true, requestAttestation: false } },
        timeoutMs,
      );
      rpc.notify('initialized');
    } catch (e) {
      rpc.close();
      throw e;
    }
    return rpc;
  }

  isOpen(): boolean {
    return !this.closed && this.ws.readyState === WebSocket.OPEN;
  }

  /** Sends a request; rejects on an error answer (`CodexRpcError`), a timeout or the connection's end. */
  request<T = unknown>(method: string, params?: unknown, timeoutMs = this.requestTimeoutMs): Promise<T> {
    if (!this.isOpen()) return Promise.reject(new Error('соединение с Codex закрыто'));
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex не ответил на ${method} за ${Math.round(timeoutMs / 1000)} с`));
      }, timeoutMs);
      this.pending.set(id, { method, resolve: resolve as (v: unknown) => void, reject, timer });
      this.send(params === undefined ? { id, method } : { id, method, params });
    });
  }

  notify(method: string, params?: unknown): void {
    this.send(params === undefined ? { method } : { method, params });
  }

  /** The answer to a request of the app-server; false — the socket is closed or failed to send. */
  respond(id: number | string, result: unknown): boolean {
    return this.send({ id, result });
  }

  fail(id: number | string, message: string, code = -32000): boolean {
    return this.send({ id, error: { code, message } });
  }

  close(): void {
    if (this.closed) return;
    try {
      this.ws.close();
    } catch {
      /* closing anyway */
    }
    this.shut('закрыто сервером QED');
    // a socket that does not close by itself (a hung peer) goes for good
    setTimeout(() => {
      try {
        this.ws.terminate();
      } catch {
        /* gone */
      }
    }, 2_000).unref?.();
  }

  private send(msg: unknown): boolean {
    if (!this.isOpen()) return false;
    try {
      this.ws.send(JSON.stringify(msg));
      return true;
    } catch {
      /* the close event rejects what waits */
      return false;
    }
  }

  private shut(why: string): void {
    if (this.closed) return;
    this.closed = true;
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error(`Codex: ${why} (${p.method})`));
      this.pending.delete(id);
    }
    this.emit('close', why);
  }

  private onMessage(data: WebSocket.RawData): void {
    let m: Record<string, unknown>;
    try {
      const v = JSON.parse(String(data)) as unknown;
      if (!v || typeof v !== 'object' || Array.isArray(v)) return;
      m = v as Record<string, unknown>;
    } catch {
      return;
    }
    const id = m.id;
    if (typeof m.method === 'string') {
      if (typeof id === 'number' || typeof id === 'string') {
        const req: ServerRequest = { id, method: m.method, params: m.params };
        // nobody listens — nothing may wait on QED
        if (!this.emit('request', req)) this.fail(id, 'QED не выполняет этот запрос Codex', -32601);
      } else this.emit('notification', m.method, m.params);
      return;
    }
    if (typeof id !== 'number') return;
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    clearTimeout(p.timer);
    const err = m.error as { code?: unknown; message?: unknown } | undefined;
    if (err && typeof err === 'object') p.reject(new CodexRpcError(typeof err.code === 'number' ? err.code : -1, typeof err.message === 'string' ? err.message : 'ошибка без текста'));
    else p.resolve(m.result);
  }
}
