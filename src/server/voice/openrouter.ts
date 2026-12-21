/**
 * Requests to OpenRouter (T-105), directly or through the proxy of `proxy.ts`. node:https and node:http only: Node's
 * own fetch takes no proxy without the undici package, so the socket is made here — the tunnel, then TLS to
 * openrouter.ai with its certificate checked (a proxy that swaps the connection is refused, not trusted).
 *
 * `base` — https://openrouter.ai; tests pass a local http:// server (then no TLS inside the tunnel).
 */
import http from 'node:http';
import https from 'node:https';
import type net from 'node:net';
import tls from 'node:tls';
import { openTunnel, ProxyError, socketWords, type Proxy } from './proxy.js';
import type { ProxyKind } from '../../shared/api.js';

export const OPENROUTER_URL = 'https://openrouter.ai';
/** The longest answer read: the model list of speech to text is ~30 KB, the full list ~0.8 MB. */
const MAX_ANSWER_BYTES = 4 * 1024 * 1024;

export interface OrRequest {
  method: 'GET' | 'POST';
  /** `/api/v1/…` with its query */
  path: string;
  key?: string;
  body?: unknown;
  /** null — directly */
  proxy: (Proxy & { kind: ProxyKind }) | null;
  timeoutMs: number;
  signal?: AbortSignal;
  base?: string;
}

export interface OrAnswer {
  status: number;
  /** the body as JSON; null — not JSON (or empty) */
  json: unknown;
  /** from the start to the answer's headers — the connection (through the proxy: tunnel, TLS) included */
  ms: number;
}

/** OpenRouter could not be reached or did not answer: the words are for the person. */
export class ReachError extends Error {
  constructor(
    message: string,
    /** the proxy said it is not of this kind (another kind may fit) */
    readonly wrongKind = false,
  ) {
    super(message);
    this.name = 'ReachError';
  }
}

const CERT_RE = /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ALTNAME|UNABLE_TO_GET_ISSUER/;

function tlsWords(e: NodeJS.ErrnoException): string {
  if (e.code && CERT_RE.test(e.code)) return `подпись OpenRouter не сошлась — прокси подменяет соединение (${e.code}) → нужен другой прокси`;
  return `TLS с OpenRouter не сложился (${e.code ?? e.message})`;
}

function overTls(sock: net.Socket, servername: string, signal: AbortSignal): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const t = tls.connect({ socket: sock, servername, ALPNProtocols: ['http/1.1'] });
    const onAbort = () => t.destroy();
    signal.addEventListener('abort', onAbort, { once: true });
    t.once('secureConnect', () => {
      t.removeListener('error', onErr);
      signal.removeEventListener('abort', onAbort);
      resolve(t);
    });
    const onErr = (e: NodeJS.ErrnoException) => {
      signal.removeEventListener('abort', onAbort);
      sock.destroy();
      reject(new ReachError(tlsWords(e)));
    };
    t.once('error', onErr);
  });
}

/** One request; the answer's body read whole. Refusals of OpenRouter come back as answers (status ≥ 400), not errors. */
export function orRequest(r: OrRequest): Promise<OrAnswer> {
  const url = new URL(r.path, r.base ?? OPENROUTER_URL);
  const secure = url.protocol === 'https:';
  const timeout = AbortSignal.timeout(r.timeoutMs);
  const signal = r.signal ? AbortSignal.any([r.signal, timeout]) : timeout;
  const payload = r.body === undefined ? undefined : Buffer.from(JSON.stringify(r.body), 'utf8');
  const headers: http.OutgoingHttpHeaders = { accept: 'application/json', 'x-title': 'QED' };
  if (r.key) headers.authorization = `Bearer ${r.key}`;
  if (payload) {
    headers['content-type'] = 'application/json';
    headers['content-length'] = payload.length;
  }
  const started = performance.now();
  const port = Number(url.port) || (secure ? 443 : 80);
  const proxy = r.proxy;
  return new Promise<OrAnswer>((resolve, reject) => {
    const opts: http.RequestOptions = { method: r.method, hostname: url.hostname, port, path: url.pathname + url.search, headers, signal };
    let req: http.ClientRequest;
    if (proxy) {
      // the socket is ours: http.request with createConnection and no agent takes it as it is (TLS done here)
      const createConnection = ((_o: unknown, cb: (err: Error | null, s?: net.Socket) => void) => {
        openTunnel(proxy, url.hostname, port, signal)
          .then((s) => (secure ? overTls(s, url.hostname, signal) : s))
          .then(
            (s) => cb(null, s),
            (e: Error) => cb(e),
          );
        return undefined;
      }) as unknown as http.RequestOptions['createConnection'];
      req = http.request({ ...opts, createConnection });
    } else req = (secure ? https : http).request(opts);
    let ms = 0;
    req.on('response', (res) => {
      ms = Math.round(performance.now() - started);
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (c: Buffer) => {
        size += c.length;
        if (size > MAX_ANSWER_BYTES) {
          req.destroy(new ReachError('OpenRouter ответил слишком длинно'));
          return;
        }
        chunks.push(c);
      });
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json: unknown = null;
        try {
          json = text ? JSON.parse(text) : null;
        } catch {
          json = null;
        }
        resolve({ status: res.statusCode ?? 0, json, ms });
      });
      res.on('error', (e) => reject(reachError(e, timeout, r.timeoutMs, proxy !== null)));
    });
    req.on('error', (e) => reject(reachError(e, timeout, r.timeoutMs, proxy !== null)));
    if (payload) req.end(payload);
    else req.end();
  });
}

function reachError(e: Error, timeout: AbortSignal, timeoutMs: number, viaProxy: boolean): Error {
  if (timeout.aborted) return new ReachError(`${viaProxy ? 'через прокси ' : ''}OpenRouter не ответил за ${Math.round(timeoutMs / 1000)} с`);
  if (e instanceof ReachError) return e;
  if (e instanceof ProxyError) return new ReachError(e.message, e.wrongKind);
  if (e.name === 'AbortError') return e;
  const errno = e as NodeJS.ErrnoException;
  if (errno.code && CERT_RE.test(errno.code)) return new ReachError(tlsWords(errno));
  return new ReachError(socketWords(errno, 'OpenRouter'));
}

/** OpenRouter's own words of a refusal: `{ error: { message } }`. */
export function orMessage(json: unknown): string {
  const err = (json as { error?: { message?: unknown } } | null)?.error;
  const m = err && typeof err === 'object' ? err.message : undefined;
  return typeof m === 'string' ? m.trim().slice(0, 300) : '';
}
