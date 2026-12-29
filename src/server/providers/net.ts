/**
 * Requests of providers, catalogs and transcription services. node:http and node:https only, as voice/openrouter.ts:
 * the socket through the proxy is made here, then TLS to the service with its certificate checked.
 * The key never reaches a log or an error text: the words name the host, not the request.
 */
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import type { AgentKind, ProxyKind } from '../../shared/api.js';
import { ProxyError, socketWords, openTunnel, type Proxy } from '../voice/proxy.js';
import { agentProxy, networkFile, networkFromRaw, providerProxy } from '../voice/network.js';

/** The longest answer read: OpenRouter's list of ~450 models is ~0.8 MB, models.dev ~6 MB. */
export const MAX_ANSWER_BYTES = 16 * 1024 * 1024;

export interface NetRequest {
  url: string;
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: unknown;
  /** null — directly; a proxy of unknown kind is tried as HTTP */
  proxy?: (Proxy & { kind: ProxyKind }) | null;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface NetAnswer {
  status: number;
  /** the body as JSON; null — not JSON (or empty) */
  json: unknown;
  /** the body as text, cut at 2 000 characters: the words of a refusal that is not JSON */
  text: string;
  ms: number;
  retryAfter?: string;
}

/** The service could not be reached or did not answer: the words are for the person. */
export class NetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NetError';
  }
}

const CERT_RE = /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ALTNAME|UNABLE_TO_GET_ISSUER/;

export function overTls(
  sock: net.Socket,
  servername: string,
  signal?: AbortSignal,
  extra?: Pick<tls.ConnectionOptions, 'ca' | 'rejectUnauthorized'>,
): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      sock.destroy();
      reject(signal.reason instanceof Error ? signal.reason : new Error('отменено'));
      return;
    }
    const t = tls.connect({
      socket: sock,
      ...(servername && !net.isIP(servername) ? { servername } : {}),
      ALPNProtocols: ['http/1.1'],
      ...extra,
    });
    const onAbort = () => t.destroy();
    signal?.addEventListener('abort', onAbort, { once: true });
    t.once('secureConnect', () => {
      t.removeListener('error', onErr);
      signal?.removeEventListener('abort', onAbort);
      resolve(t);
    });
    const onErr = (e: NodeJS.ErrnoException) => {
      signal?.removeEventListener('abort', onAbort);
      sock.destroy();
      if (signal?.aborted) {
        reject(signal.reason instanceof Error ? signal.reason : new Error('отменено'));
        return;
      }
      reject(new NetError(e.code && CERT_RE.test(e.code) ? `подпись ${servername} не сошлась — прокси подменяет соединение (${e.code}) → нужен другой прокси` : `TLS с ${servername} не сложился (${e.code ?? e.message})`));
    };
    t.once('error', onErr);
  });
}

/** One request; the answer's body read whole. Refusals of the service come back as answers (status ≥ 400), not errors. */
export function netRequest(r: NetRequest): Promise<NetAnswer> {
  let url: URL;
  try {
    url = new URL(r.url);
  } catch {
    return Promise.reject(new NetError(`адрес ${r.url} не читается → нужен вид https://сайт/путь`));
  }
  const secure = url.protocol === 'https:';
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const timeout = AbortSignal.timeout(r.timeoutMs);
  const signal = r.signal ? AbortSignal.any([r.signal, timeout]) : timeout;
  const payload = r.body === undefined ? undefined : Buffer.isBuffer(r.body) ? r.body : Buffer.from(JSON.stringify(r.body), 'utf8');
  const headers: http.OutgoingHttpHeaders = { accept: 'application/json', 'user-agent': 'QED', ...(r.headers ?? {}) };
  if (payload) {
    if (!Buffer.isBuffer(r.body)) headers['content-type'] = 'application/json';
    headers['content-length'] = payload.length;
  }
  const started = performance.now();
  const port = Number(url.port) || (secure ? 443 : 80);
  const proxy = r.proxy ?? null;
  return new Promise<NetAnswer>((resolve, reject) => {
    const opts: http.RequestOptions = { method: r.method ?? 'GET', hostname: host, port, path: url.pathname + url.search, headers, signal };
    let req: http.ClientRequest;
    if (proxy) {
      const createConnection = ((_o: unknown, cb: (err: Error | null, s?: net.Socket) => void) => {
        openTunnel(proxy, host, port, signal)
          .then((s) => (secure ? overTls(s, host, signal) : s))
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
          req.destroy(new NetError(`${host} ответил слишком длинно`));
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
        resolve({ status: res.statusCode ?? 0, json, text: text.slice(0, 2000), ms, retryAfter: res.headers['retry-after'] });
      });
      res.on('error', (e) => reject(netError(e, timeout, r.timeoutMs, host, proxy !== null)));
    });
    req.on('error', (e) => reject(netError(e, timeout, r.timeoutMs, host, proxy !== null)));
    if (payload) req.end(payload);
    else req.end();
  });
}

export interface NetStreamRequest {
  url: string;
  headers: Record<string, string>;
  body: unknown;
  proxy: (Proxy & { kind: ProxyKind }) | null;
  /** aborts the request and its answer: the client went, the service is silent too long */
  signal: AbortSignal;
}

export interface NetStreamAnswer {
  status: number;
  headers: http.IncomingHttpHeaders;
  /** the answer's body as it comes (the translator's stream, T-139) */
  body: http.IncomingMessage;
}

/**
 * A POST whose answer is read as it comes (the translator, T-139): the same ways to the service as `netRequest` —
 * directly or through the shared proxy, TLS checked — but no whole-body read and no time limit of its own:
 * `signal` ends it. A failure to reach the service is a `NetError` with words for the person.
 */
export function netStream(r: NetStreamRequest): Promise<NetStreamAnswer> {
  let url: URL;
  try {
    url = new URL(r.url);
  } catch {
    return Promise.reject(new NetError(`адрес ${r.url} не читается → нужен вид https://сайт/путь`));
  }
  const secure = url.protocol === 'https:';
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const port = Number(url.port) || (secure ? 443 : 80);
  const payload = Buffer.from(JSON.stringify(r.body), 'utf8');
  const headers: http.OutgoingHttpHeaders = { 'user-agent': 'QED', ...r.headers, 'content-type': 'application/json', 'content-length': payload.length };
  const proxy = r.proxy;
  return new Promise<NetStreamAnswer>((resolve, reject) => {
    const opts: http.RequestOptions = { method: 'POST', hostname: host, port, path: url.pathname + url.search, headers, signal: r.signal };
    let req: http.ClientRequest;
    if (proxy) {
      const createConnection = ((_o: unknown, cb: (err: Error | null, s?: net.Socket) => void) => {
        openTunnel(proxy, host, port, r.signal)
          .then((s) => (secure ? overTls(s, host, r.signal) : s))
          .then(
            (s) => cb(null, s),
            (e: Error) => cb(e),
          );
        return undefined;
      }) as unknown as http.RequestOptions['createConnection'];
      req = http.request({ ...opts, createConnection });
    } else req = (secure ? https : http).request(opts);
    req.on('response', (res) => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: res }));
    req.on('error', (e) => {
      if (r.signal.aborted || e.name === 'AbortError') {
        reject(e.name === 'AbortError' ? e : Object.assign(new Error('запрос прерван'), { name: 'AbortError' }));
        return;
      }
      if (e instanceof NetError) reject(e);
      else if (e instanceof ProxyError) reject(new NetError(e.message));
      else {
        const errno = e as NodeJS.ErrnoException;
        reject(new NetError(errno.code && CERT_RE.test(errno.code) ? `подпись ${host} не сошлась (${errno.code})` : socketWords(errno, host)));
      }
    });
    req.end(payload);
  });
}

function netError(e: Error, timeout: AbortSignal, timeoutMs: number, host: string, viaProxy: boolean): Error {
  if (timeout.aborted) return new NetError(`${viaProxy ? 'через прокси ' : ''}${host} не ответил за ${Math.round(timeoutMs / 1000)} с`);
  if (e instanceof NetError) return e;
  if (e instanceof ProxyError) return new NetError(e.message);
  if (e.name === 'AbortError') return e;
  const errno = e as NodeJS.ErrnoException;
  if (errno.code && CERT_RE.test(errno.code)) return new NetError(`подпись ${host} не сошлась (${errno.code})`);
  return new NetError(socketWords(errno, host));
}

/** HTTP for a line whose kind is still unknown. A failed mandatory route is an error, never a null route. */
export function savedNetwork(settingsFile: string, requireProxy = false): { configured: boolean; proxy: (Proxy & { kind: ProxyKind }) | null } {
  const raw = networkFile(settingsFile);
  const network = networkFromRaw(raw);
  const p = providerProxy(network, requireProxy);
  // Existing CLI installations can inherit a system proxy until the person selects an explicit route.
  return { configured: raw.network !== undefined || !!p, proxy: p && { ...p, kind: p.kind ?? 'http' } };
}

/** Per-agent network selection (shared mode follows `network.mode`, split mode follows `network.agents[agent]`). */
export function savedAgentNetwork(settingsFile: string, agent: AgentKind): { configured: boolean; proxy: (Proxy & { kind: ProxyKind }) | null } {
  const raw = networkFile(settingsFile);
  const network = networkFromRaw(raw);
  const p = agentProxy(network, agent);
  return { configured: raw.network !== undefined || !!p, proxy: p && { ...p, kind: p.kind ?? 'http' } };
}

/** Configured proxy address regardless of whether global `mode` is direct (used by «Модели → Провайдеры» to toggle «Требовать прокси»). */
export function configuredProxy(settingsFile: string): (Proxy & { kind: ProxyKind }) | null {
  const raw = networkFile(settingsFile);
  const network = networkFromRaw(raw);
  const p = network.proxy;
  return p && { ...p, kind: p.kind ?? 'http' };
}

export function savedProxy(settingsFile: string, requireProxy = false): (Proxy & { kind: ProxyKind }) | null {
  return savedNetwork(settingsFile, requireProxy).proxy;
}

/** A proxy as `HTTPS_PROXY` of Claude Code takes it: HTTP or HTTPS only (Claude Code does not support SOCKS); null — it cannot. */
export function proxyUrl(p: Proxy & { kind: ProxyKind }): string | null {
  if (p.kind !== 'http' && p.kind !== 'https') return null;
  const host = p.host.includes(':') ? `[${p.host}]` : p.host;
  const login = p.user ? `${encodeURIComponent(p.user)}${p.pass !== undefined ? `:${encodeURIComponent(p.pass)}` : ''}@` : '';
  return `${p.kind}://${login}${host}:${p.port}`;
}
