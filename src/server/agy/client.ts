/**
 * The server's connection to the host of a session on Antigravity (T-250, host.ts): a WebSocket on 127.0.0.1. It
 * sends ACP requests and notifications to agy (JSON-RPC 2.0, ids of its own: `<connection>:<n>` — a new connection
 * never takes an id an old one used, so an answer meant for a connection that is gone is never taken for another's) and
 * gets the journal's lines (`AgyEntry`): those after `since` first (`attach`), then each new one.
 * Requests answered: the line that carries the answer resolves them, whichever side of the host wrote it.
 * Nothing retries here: a connection that broke is closed (`close`), the session opens a new one while the pty lives.
 */
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { isEntry, type AgyEntry } from './journal.js';

export const CONNECT_TIMEOUT_MS = 20_000;
/** A request: `session/new` reads the MCP servers and the skills (~4 s); `session/load` replays a long history. */
export const REQUEST_TIMEOUT_MS = 120_000;

/** An error answer of agy (or of the host for it). */
export class AgyRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

export interface Attached {
  serverPort?: number;
  provider?: boolean;
  /** the last line of the journal when the stream went live */
  seq: number;
  /** the terminal of Antigravity is open */
  tui: boolean;
  /** the conversation is coming back from the terminal into a fresh agy acp */
  reloading: boolean;
  /** a prompt is under way (the host's own count) */
  busy: boolean;
  /** the conversation agy holds */
  session: string | null;
  /** the pid of `agy.exe acp` the host currently runs */
  pid: number | null;
}

interface Pending {
  method: string;
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout | null;
}

export interface AgyClient {
  on(event: 'entry', listener: (e: AgyEntry, live: boolean) => void): this;
  on(event: 'prompt-accepted', listener: (id: string) => void): this;
  on(event: 'close', listener: (why: string) => void): this;
  emit(event: 'entry', e: AgyEntry, live: boolean): boolean;
  emit(event: 'prompt-accepted', id: string): boolean;
  emit(event: 'close', why: string): boolean;
}

export interface NoteAckResult {
  ok: boolean;
  error?: string;
}

export class AgyClient extends EventEmitter {
  private readonly prefix = randomUUID().slice(0, 8);
  private n = 0;
  private readonly pending = new Map<string, Pending>();
  private readonly acks = new Map<string, { resolve: (r: NoteAckResult) => void; timer: NodeJS.Timeout | null }>();
  private closed = false;
  /** lines before `attached` are the past (replayed), after it — live */
  private isLive = false;
  private attachWait: { resolve: (a: Attached) => void; reject: (e: Error) => void; timer: NodeJS.Timeout } | null = null;

  private constructor(private readonly ws: WebSocket) {
    super();
    ws.on('message', (data) => this.onMessage(String(data)));
    ws.on('close', () => this.shut('соединение закрыто'));
    ws.on('error', (e) => this.shut(`ошибка соединения: ${e.message}`));
  }

  static async connect(url: string, token: string, timeoutMs = CONNECT_TIMEOUT_MS): Promise<AgyClient> {
    const ws = new WebSocket(url, {
      handshakeTimeout: timeoutMs,
      maxPayload: 64 * 1024 * 1024,
      headers: { Authorization: `Bearer ${token}` },
    });
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const swallowError = () => undefined;
      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(t);
        ws.off('open', onOpen);
        ws.off('error', onError);
        ws.off('close', onClose);
        if (err) {
          // `ws.terminate()` during CONNECTING emits `error` on nextTick; keep a no-op error
          // handler attached until `close` so an aborted handshake cannot trigger uncaughtException.
          if (ws.readyState !== WebSocket.CLOSED) {
            ws.on('error', swallowError);
            ws.once('close', () => ws.off('error', swallowError));
          }
          reject(err);
        } else {
          resolve();
        }
      };
      const onOpen = () => done();
      const onError = (e: Error) => done(new Error(`держатель Antigravity недоступен на ${url}: ${e.message}`));
      const onClose = () => done(new Error(`держатель Antigravity закрыл соединение на ${url}`));
      const t = setTimeout(() => {
        done(new Error(`держатель Antigravity не ответил на ${url}`));
        ws.terminate();
      }, timeoutMs);
      ws.once('open', onOpen);
      ws.once('error', onError);
      ws.once('close', onClose);
    });
    return new AgyClient(ws);
  }

  isOpen(): boolean {
    return !this.closed && this.ws.readyState === WebSocket.OPEN;
  }

  get live(): boolean {
    return this.isLive;
  }

  /** The journal's lines after `since` (emitted as the past), then live; resolves with the host's state then. */
  attach(since: number, timeoutMs = CONNECT_TIMEOUT_MS): Promise<Attached> {
    if (!this.isOpen()) return Promise.reject(new Error('соединение с Antigravity закрыто'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.attachWait = null;
        reject(new Error('держатель Antigravity не прислал журнал'));
      }, timeoutMs);
      this.attachWait = { resolve, reject, timer };
      this.send({ qed: 'attach', since });
    });
  }

  /** A request to agy; rejects on an error answer (`AgyRpcError`), a timeout (0 — none) or the connection's end. */
  request<T = unknown>(method: string, params?: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<T> {
    const id = this.nextId();
    return this.requestAs<T>(id, method, params, timeoutMs);
  }

  /** A fresh id (a mark names the prompt before it is sent). */
  nextId(): string {
    return `${this.prefix}:${++this.n}`;
  }

  requestAs<T = unknown>(id: string, method: string, params: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<T> {
    if (!this.isOpen()) return Promise.reject(new Error('соединение с Antigravity закрыто'));
    return new Promise<T>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              reject(new Error(`Antigravity не ответил на ${method} за ${Math.round(timeoutMs / 1000)} с`));
            }, timeoutMs)
          : null;
      this.pending.set(id, { method, resolve: resolve as (v: unknown) => void, reject, timer });
      this.send({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
    });
  }

  notify(method: string, params?: unknown): void {
    this.send({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) });
  }

  respond(id: unknown, result: unknown): void {
    this.send({ jsonrpc: '2.0', id, result });
  }

  fail(id: unknown, message: string, code = -32601): void {
    this.send({ jsonrpc: '2.0', id, error: { code, message } });
  }

  /** A word of QED for the journal (the host writes it as an event line). */
  mark(mark: Record<string, unknown>): void {
    this.send({ qed: 'mark', mark });
  }

  /** A line of the chat that stays: the host writes it as an event line (`{ev:'note'}`); `error` — an error's line (T-252). */
  note(text: string, level?: 'error'): void {
    this.send({ qed: 'note', text, ...(level ? { level } : {}) });
  }

  /** Writes a note to the journal and waits until the host confirms it is on disk; returns `{ ok: false }` on disk error, close, or timeout (T-326). */
  writeNote(text: string, opts?: { level?: 'error'; keep?: boolean; stale?: boolean }, timeoutMs = 5_000): Promise<NoteAckResult> {
    if (!text.trim()) return Promise.resolve({ ok: true });
    return this.acknowledge({
      qed: 'note', text,
      ...(opts?.level ? { level: opts.level } : {}),
      ...(opts?.keep ? { keep: true } : {}),
      ...(opts?.stale ? { stale: true } : {}),
    }, timeoutMs);
  }

  /** Persist a completed Stop. Its sequence number makes retries idempotent. */
  finishStop(handledStop: number): Promise<NoteAckResult> {
    return this.acknowledge({ qed: 'mark', mark: { handledStop } }, 5_000);
  }

  private acknowledge(message: Record<string, unknown>, timeoutMs: number): Promise<NoteAckResult> {
    if (!this.isOpen()) return Promise.resolve({ ok: false, error: 'соединение с Antigravity закрыто' });
    const ack = this.nextId();
    return new Promise<NoteAckResult>((resolve) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.acks.delete(ack);
              resolve({ ok: false, error: message.qed === 'mark' ? 'держатель Antigravity не подтвердил запись остановки' : 'держатель Antigravity не подтвердил запись заметки' });
            }, timeoutMs)
          : null;
      timer?.unref?.();
      this.acks.set(ack, { resolve, timer });
      this.send({ ...message, ack });
    });
  }

  /** Asks the host to open the terminal of Antigravity (it checks it can). */
  openTerminal(): void {
    this.send({ qed: 'tui' });
  }

  /** Asks the host to return the conversation from the terminal back to chat (waits if a TUI turn is running). */
  closeTerminal(): void {
    this.send({ qed: 'close-tui' });
  }

  close(): void {
    if (this.closed) return;
    try {
      this.ws.close();
    } catch {
      /* closing anyway */
    }
    this.shut('закрыто сервером QED');
    setTimeout(() => {
      try {
        this.ws.terminate();
      } catch {
        /* gone */
      }
    }, 2_000).unref?.();
  }

  private send(m: unknown): void {
    if (!this.isOpen()) return;
    try {
      this.ws.send(JSON.stringify(m));
    } catch {
      /* the close event rejects what waits */
    }
  }

  private shut(why: string): void {
    if (this.closed) return;
    this.closed = true;
    if (this.attachWait) {
      const w = this.attachWait;
      this.attachWait = null;
      clearTimeout(w.timer);
      w.reject(new Error(`Antigravity: ${why} (attach)`));
    }
    for (const [id, p] of this.pending) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(new Error(`Antigravity: ${why} (${p.method})`));
      this.pending.delete(id);
    }
    for (const [id, a] of this.acks) {
      if (a.timer) clearTimeout(a.timer);
      a.resolve({ ok: false, error: why });
      this.acks.delete(id);
    }
    this.emit('close', why);
  }

  private onMessage(text: string): void {
    let v: unknown;
    try {
      v = JSON.parse(text);
    } catch {
      return;
    }
    if (v && typeof v === 'object' && (v as { qed?: unknown }).qed === 'attached') {
      const a = v as Record<string, unknown>;
      this.isLive = true;
      const w = this.attachWait;
      this.attachWait = null;
      if (w) {
        clearTimeout(w.timer);
        w.resolve({
          ...(typeof a.serverPort === 'number' && a.serverPort > 0 && a.serverPort <= 65535 ? { serverPort: a.serverPort, provider: a.provider === true } : {}),
          seq: typeof a.seq === 'number' ? a.seq : 0,
          tui: a.tui === true,
          reloading: a.reloading === true,
          busy: a.busy === true,
          session: typeof a.session === 'string' ? a.session : null,
          pid: typeof a.pid === 'number' ? a.pid : null,
        });
      }
      return;
    }
    if (v && typeof v === 'object' && (v as { qed?: unknown }).qed === 'ack') {
      const rec = v as { ack?: unknown; ok?: unknown; error?: unknown };
      const ack = typeof rec.ack === 'string' ? rec.ack : '';
      const w = ack ? this.acks.get(ack) : undefined;
      if (w) {
        this.acks.delete(ack);
        if (w.timer) clearTimeout(w.timer);
        w.resolve({ ok: rec.ok !== false, ...(typeof rec.error === 'string' && rec.error ? { error: rec.error } : {}) });
      }
      return;
    }
    if (v && typeof v === 'object' && (v as { qed?: unknown }).qed === 'prompt-accepted') {
      const id = typeof (v as { id?: unknown }).id === 'string' ? (v as { id: string }).id : '';
      if (id) this.emit('prompt-accepted', id);
      return;
    }
    if (!isEntry(v)) return;
    const m = v.m;
    const id = m.id === undefined || m.id === null ? null : String(m.id);
    if (id && !m.method && (m.result !== undefined || m.error !== undefined)) {
      const p = this.pending.get(id);
      if (p) {
        this.pending.delete(id);
        if (p.timer) clearTimeout(p.timer);
        const err = m.error as { code?: unknown; message?: unknown; data?: unknown } | undefined;
        if (err && typeof err === 'object') p.reject(new AgyRpcError(typeof err.code === 'number' ? err.code : -1, typeof err.message === 'string' ? err.message : 'ошибка без текста', err.data));
        else p.resolve(m.result);
      }
    }
    this.emit('entry', v, this.isLive);
  }
}
