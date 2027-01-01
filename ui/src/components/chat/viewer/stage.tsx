/**
 * What every stage of the file viewer (T-309, ui/design/chat-files.md) gets and uses: its props, the bytes of the file
 * with their `ETag` (a save sends it back in `If-Match`), the slot of the head for its own buttons, the guard that turns
 * a stage that threw (a library that failed on this file, a chunk that did not load) into «Не открылось».
 */
import { Component, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { ChatFile } from '@shared/api';
import { isChunkLoadError, isNetworkLoadError } from './lazyStage';
import { useViewer } from './useZoom';

export interface StageFailOptions {
  /** The failure came from a missing/failed lazy JS or CSS chunk (eligible for guarded board reload). */
  chunk?: boolean;
  /** Offering a «Повторить» button can recover without reloading the page. */
  retryable?: boolean;
  /** Raw error for chunk/network classification. */
  error?: unknown;
}

export interface StageProps {
  file: ChatFile;
  /** where its bytes are: `GET` with the cookie of the board (a device too) */
  url: string;
  /** Optional chat item id binding the file to a specific message/call/agent result (T-350). */
  itemId?: string;
  /** Preview-only mode for unsent local composer attachments (T-405): disables in-place saving/drafts. */
  readOnly?: boolean;
  /** Optional inner entry path to reopen automatically (e.g. inside a ZIP archive after a chunk reload, T-437). */
  initialEntry?: string;
  /** it cannot be shown: the card «Не открылось» with `why` (for a person) and «Скачать» */
  onFail(why?: string, opts?: StageFailOptions): void;
}

export class LoadHttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export interface Loaded<T> {
  data: T;
  /** the file's `ETag` as it was read: a save sends it (`If-Match`), the server refuses it if the file changed since */
  etag: string | null;
}

async function load(url: string, signal?: AbortSignal, range?: number, tail = false): Promise<Response> {
  const res = await fetch(url, { signal, headers: range ? { range: tail ? `bytes=-${range}` : `bytes=0-${range - 1}` } : undefined });
  if (!res.ok) {
    let why = `ответ ${res.status}`;
    try {
      const j = (await res.json()) as { error?: unknown };
      if (typeof j.error === 'string') why = j.error;
    } catch {
      /* not JSON */
    }
    throw new LoadHttpError(res.status, why);
  }
  return res;
}

/** The file grew past what the viewer reads into the page (its button was made when it was smaller). */
export class TooBigError extends Error {
  constructor(readonly size: number) {
    super('файл вырос — он больше, чем открывает доска: открой его в программе или «Скачать»');
  }
}

/**
 * The file's bytes; `range` — only its first bytes (a look at the start of a large file; a server that sends the whole
 * file anyway is cut at them); `max` — the most the page takes (the size the chat gave may be old): past it TooBigError,
 * before its bytes are read. `total` — the file's whole size, by `Content-Range` (a range) or what came.
 */
export async function loadBytes(url: string, signal?: AbortSignal, range?: number, max?: number, tail = false): Promise<Loaded<ArrayBuffer> & { total: number }> {
  const res = await load(url, signal, range, tail);
  if (tail && res.status !== 206) {
    void res.body?.cancel().catch(() => undefined);
    throw new Error('Сервер не поддерживает чтение конца файла');
  }
  const etag = res.headers.get('etag');
  const whole = Number(/\/(\d+)\s*$/.exec(res.headers.get('content-range') ?? '')?.[1] ?? NaN);
  const length = Number(res.headers.get('content-length') ?? NaN);
  const cap = range ?? max;
  if (!range && max !== undefined && Number.isFinite(length) && length > max) {
    void res.body?.cancel().catch(() => undefined);
    throw new TooBigError(length);
  }
  if (cap === undefined || !res.body) {
    const data = await res.arrayBuffer();
    return { data: range && data.byteLength > range ? data.slice(0, range) : data, etag, total: Number.isFinite(whole) ? whole : data.byteLength };
  }
  // read by pieces up to the cap: a file that grew past `max` (no length told) or a range the server ignored
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (got + value.length > cap) {
      void reader.cancel().catch(() => undefined);
      if (!range) throw new TooBigError(got + value.length);
      parts.push(value.subarray(0, cap - got));
      got = cap;
      break;
    }
    parts.push(value);
    got += value.length;
  }
  const out = new Uint8Array(got);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  const total = Number.isFinite(whole) ? whole : res.status === 200 && Number.isFinite(length) ? length : got;
  return { data: out.buffer, etag, total };
}

export { decodeText, encodeText, type DecodedText } from './textcodec';

/** The stage's own buttons in the head of the viewer (save, edit, the sheets…); nothing until the head is mounted. */
export function StageTools({ children }: { children: ReactNode }) {
  const { tools } = useViewer();
  return tools ? createPortal(children, tools) : null;
}

/** A stage that threw while it drew (a library failed on this file, its chunk did not load) → «Не открылось». */
export class StageGuard extends Component<{ children: ReactNode; onFail(why?: string, opts?: StageFailOptions): void }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }
  componentDidCatch(e: unknown): void {
    const msg = e instanceof Error ? e.message : String(e);
    if (isChunkLoadError(e)) {
      this.props.onFail('просмотр этого вида не загрузился — обнови доску', { chunk: true, retryable: true, error: e });
      return;
    }
    this.props.onFail(`просмотр не справился с файлом: ${msg.slice(0, 160)}`, { retryable: isNetworkLoadError(e), error: e });
  }
  render(): ReactNode {
    return this.state.failed ? null : this.props.children;
  }
}
