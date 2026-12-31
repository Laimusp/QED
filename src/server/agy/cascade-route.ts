/**
 * agy 1.6.0 server run accepts --settings modelProvider=gemini, yet actually sends Cloud Code
 * envelopes. Keep the route in the holder (also for turns started in the terminal). The bridge
 * gets only the inner Gemini request and its own session token, never the Google headers.
 */
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import type { Duplex, Readable } from 'node:stream';
import type tls from 'node:tls';
import { randomBytes } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import type { ProxyKind } from '../../shared/api.js';
import { settingsPath } from '../../shared/settings.js';
import { terminalEnvironment } from './cascade-config.js';
import { SERVICE } from './ls.js';
import { AGY_HTTP_TIMEOUT_MS, cloudCodeUrl } from '../helpers/agy.js';
import { SseReader } from '../providers/bridge/sse.js';
import { guardSocket, overTlsGuarded, savedAgentNetwork, type SocketGuard } from '../providers/net.js';
import { PROXY_ENV_VARS } from '../voice/network.js';
import { ProxyError, isLoopbackHost, openTunnel, parseProxy, type Proxy } from '../voice/proxy.js';
import { isObj, str } from './items.js';

type Obj = Record<string, unknown>;
type Context = (conversation: string, lastStep: number) => Promise<string>;
type ResolvedProxy = Proxy & { kind: ProxyKind };

export interface CascadeRouteOptions {
  /** Override QED settings file (defaults to `settingsPath(env)` only when `env.QED_HOME` is set). */
  settingsFile?: string;
  /** Total timeout budget for short metadata/control Cloud Code requests (defaults to `AGY_HTTP_TIMEOUT_MS`). */
  timeoutMs?: number;
  /** TCP/proxy/TLS connect timeout applied strictly during new socket establishment (defaults to `AGY_HTTP_TIMEOUT_MS`). */
  connectTimeoutMs?: number;
  /** Extra TLS options for upstream HTTPS connections (e.g., ephemeral CA in tests). */
  tlsOptions?: Pick<tls.ConnectionOptions, 'ca' | 'rejectUnauthorized'>;
  /** Custom TCP dialer for direct connections (defaults to `net.connect`; useful in tests for stalled TCP connects). */
  dial?: (opts: net.TcpNetConnectOpts) => net.Socket;
}

interface RouteConnectOptions extends http.ClientRequestArgs {
  connectSignal?: AbortSignal;
  connectTimeoutMs?: number;
}

const TIMEOUT_MESSAGE = 'Переходник Antigravity не дождался ответа вовремя';

const LONG_RPC_RE =
  /^(?:(?:bidi|noStream|batch)?generate|generations?$|stream|(?:raw|internal|batch)?predict|completeCode|countTokens|computeTokens|(?:batch)?embed)/i;

/**
 * Matches long-running Cloud Code / Gemini generation, streaming, image/prediction and large-payload
 * token counting routes that must NOT be capped by the short 15s metadata response timeout.
 * Connect/TLS/proxy establishment is still bounded by `connectTimeoutMs`.
 */
export function isLongGenerationRoute(route: string): boolean {
  const qIdx = route.indexOf('?');
  const pathname = (qIdx >= 0 ? route.slice(0, qIdx) : route).replace(/\/+$/, '');
  const query = qIdx >= 0 ? route.slice(qIdx + 1) : '';
  if (/(?:^|&)alt=sse(?:&|$)/i.test(query)) return true;
  const segment = pathname.slice(pathname.lastIndexOf('/') + 1);
  const colon = segment.lastIndexOf(':');
  const method = colon >= 0 ? segment.slice(colon + 1) : segment;
  return LONG_RPC_RE.test(method);
}

function timeoutError(): Error {
  const err = new Error(TIMEOUT_MESSAGE);
  err.name = 'TimeoutError';
  return err;
}

function abortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === 'string' && reason ? reason : 'запрос прерван');
  err.name = 'AbortError';
  return err;
}

const MAX_TIMER_MS = 2_147_483_647;

function positiveTimeout(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= MAX_TIMER_MS ? value : fallback;
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.reject(abortError(signal.reason));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      promise.catch(() => undefined);
      reject(abortError(signal.reason));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

function hasAnyProxyEnv(env: NodeJS.ProcessEnv): boolean {
  for (const key of PROXY_ENV_VARS) {
    if (key.toUpperCase() === 'NO_PROXY') continue;
    if (env[key]?.trim()) return true;
  }
  return false;
}

/** Matches standard `NO_PROXY` entries (`*`, `host`, `.domain`, `host:port`, `[::1]:port`). */
export function matchesNoProxy(noProxy: string | undefined, hostname: string, port: number): boolean {
  if (!noProxy) return false;
  const host = hostname.toLowerCase().replace(/^\[|\]$|\.$/g, '');
  for (const rawEntry of noProxy.split(',')) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    if (entry === '*') return true;
    let pattern = entry;
    let entryPort: number | null = null;
    if (pattern.startsWith('[')) {
      const end = pattern.indexOf(']');
      if (end > 0) {
        const rest = pattern.slice(end + 1);
        pattern = pattern.slice(1, end);
        if (rest.startsWith(':') && /^\d+$/.test(rest.slice(1))) entryPort = Number(rest.slice(1));
      }
    } else {
      const colon = pattern.lastIndexOf(':');
      if (colon > 0 && /^\d+$/.test(pattern.slice(colon + 1))) {
        entryPort = Number(pattern.slice(colon + 1));
        pattern = pattern.slice(0, colon);
      }
    }
    if (entryPort !== null && entryPort !== port) continue;
    const bare = pattern.replace(/^\.+|\.+$/g, '');
    if (!bare) continue;
    if (host === bare || host.endsWith('.' + bare)) return true;
  }
  return false;
}

/**
 * Resolves the proxy for remote Cloud Code traffic with full HTTP/HTTPS/SOCKS4/SOCKS5 support.
 * Loopback upstreams (e.g. local proxy) stay direct. Mandatory QED network policies and invalid
 * proxy URLs fail closed (throw `ProxyError`) instead of silently falling back to direct.
 */
export function resolveRouteProxy(
  upstream: URL,
  env: NodeJS.ProcessEnv,
  settingsFile?: string,
): ResolvedProxy | null {
  const host = upstream.hostname.replace(/^\[|\]$/g, '');
  if (isLoopbackHost(host)) return null;
  const secure = upstream.protocol === 'https:';
  const port = Number(upstream.port) || (secure ? 443 : 80);

  const file = settingsFile ?? (env.QED_HOME ? settingsPath(env) : '');
  if (file && fs.existsSync(file)) {
    const network = savedAgentNetwork(file, 'antigravity');
    if (network.configured) {
      if (!network.proxy) return null;
      // In prefer-proxy mode, honor a launch-time direct fallback when `networkForLaunch` scrubbed env proxies.
      if (network.proxy.allowDirect && !hasAnyProxyEnv(env)) return null;
      return network.proxy;
    }
  }

  if (matchesNoProxy(env.NO_PROXY || env.no_proxy, host, port)) return null;
  const raw = (secure ? env.HTTPS_PROXY || env.https_proxy : env.HTTP_PROXY || env.http_proxy)
    || env.ALL_PROXY || env.all_proxy;
  if (!raw || !raw.trim()) return null;
  const parsed = parseProxy(raw);
  if ('error' in parsed) throw new ProxyError(parsed.error);
  return { ...parsed.proxy, kind: parsed.proxy.kind ?? 'http' };
}

function openDirect(
  host: string,
  port: number,
  signal?: AbortSignal,
  dial: (opts: net.TcpNetConnectOpts) => net.Socket = net.connect,
): Promise<{ sock: net.Socket; guard: SocketGuard }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError(signal.reason));
      return;
    }
    const sock = dial({ host, port, keepAlive: true, keepAliveInitialDelay: 1_000 });
    sock.setNoDelay(true);
    let settled = false;
    const cleanup = () => {
      sock.removeListener('connect', onConnect);
      sock.removeListener('error', onError);
      sock.removeListener('close', onClose);
      signal?.removeEventListener('abort', onAbort);
    };
    const onConnect = () => {
      if (settled) return;
      settled = true;
      // Attach transit guard BEFORE removing connect listeners so there is never an unhandled
      // error/close window between `connect` and handing the socket to TLS or http.Agent.
      const guard = guardSocket(sock);
      cleanup();
      resolve({ sock, guard });
    };
    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      sock.on('error', () => undefined);
      sock.destroy();
      reject(signal?.aborted ? abortError(signal.reason) : err);
    };
    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(signal?.aborted ? abortError(signal.reason) : new Error('соединение закрыто до установления'));
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      const err = abortError(signal?.reason);
      cleanup();
      sock.on('error', () => undefined);
      sock.destroy();
      reject(err);
    };
    sock.once('connect', onConnect);
    sock.once('error', onError);
    sock.once('close', onClose);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Keep-alive HTTP agent for both direct (`openDirect`) and proxied (`openTunnel`) upstreams,
 * optionally wrapped with `overTls`. Applies `connectTimeoutMs` and `connectSignal` strictly
 * to the TCP/proxy/TLS handshake and detaches both before the socket enters the keep-alive pool
 * so slow generation headers/TTFB never trigger a false 504 timeout and reused sockets are never
 * destroyed by an earlier request's connect timer.
 */
class RouteAgent extends http.Agent {
  private destroyed = false;

  constructor(
    private readonly proxy: ResolvedProxy | null,
    private readonly secure: boolean,
    private readonly tlsOptions?: Pick<tls.ConnectionOptions, 'ca' | 'rejectUnauthorized'>,
    private readonly dial?: (opts: net.TcpNetConnectOpts) => net.Socket,
  ) {
    super({ keepAlive: true });
  }

  override destroy(): void {
    this.destroyed = true;
    super.destroy();
  }

  override createConnection(
    options: http.ClientRequestArgs,
    cb?: (err: Error | null, stream: Duplex) => void,
  ): Duplex | null | undefined {
    const callback = (err: Error | null, sock?: net.Socket) => cb?.(err, sock as unknown as Duplex);
    const opts = options as RouteConnectOptions;
    const reqSignal = opts.connectSignal;
    if (this.destroyed) {
      queueMicrotask(() => callback(abortError('Переходник Antigravity остановлен')));
      return undefined;
    }
    if (reqSignal?.aborted) {
      queueMicrotask(() => callback(abortError(reqSignal.reason)));
      return undefined;
    }
    const host = String(opts.host ?? opts.hostname ?? '').replace(/^\[|\]$/g, '');
    const port = Number(opts.port) || (this.secure ? 443 : 80);
    // Handshake-only abort controller: detached before the socket enters the keep-alive pool so a
    // timeout/abort of the first request can never destroy a socket reused by another request.
    const connectAbort = new AbortController();
    const onAbort = () => connectAbort.abort(abortError(reqSignal?.reason));
    reqSignal?.addEventListener('abort', onAbort, { once: true });
    let timer: NodeJS.Timeout | undefined;
    if (typeof opts.connectTimeoutMs === 'number' && Number.isFinite(opts.connectTimeoutMs) && opts.connectTimeoutMs > 0 && opts.connectTimeoutMs <= MAX_TIMER_MS) {
      timer = setTimeout(() => connectAbort.abort(timeoutError()), opts.connectTimeoutMs);
      timer.unref?.();
    }
    const detach = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      reqSignal?.removeEventListener('abort', onAbort);
    };

    const rawConnect: Promise<{ sock: net.Socket; guard: SocketGuard }> = this.proxy
      ? openTunnel(this.proxy, host, port, connectAbort.signal).then((sock) => ({ sock, guard: guardSocket(sock) }))
      : openDirect(host, port, connectAbort.signal, this.dial);

    rawConnect
      .then(({ sock, guard }) => {
        const transitErr =
          guard.error ?? (guard.closed || sock.destroyed ? new Error('соединение закрыто до установления') : null);
        if (transitErr) {
          sock.on('error', () => undefined);
          guard.release();
          sock.destroy();
          throw transitErr;
        }
        if (!this.secure) return { sock, guard };
        // Keep `guard` attached until `overTlsGuarded` synchronously subscribes on the TLS wrapper, then release it.
        const tlsPromise = overTlsGuarded(sock, host, connectAbort.signal, this.tlsOptions);
        guard.release();
        return tlsPromise;
      })
      .then(
        ({ sock, guard }) => {
          detach();
          const transitErr =
            guard.error ?? (guard.closed || sock.destroyed ? new Error('соединение закрыто до установления') : null);
          if (this.destroyed || connectAbort.signal.aborted || reqSignal?.aborted || transitErr) {
            sock.on('error', () => undefined);
            guard.release();
            sock.destroy();
            const reason = connectAbort.signal.aborted
              ? connectAbort.signal.reason
              : reqSignal?.aborted
                ? reqSignal.reason
                : this.destroyed
                  ? 'Переходник Antigravity остановлен'
                  : transitErr!;
            callback(reason instanceof Error ? reason : abortError(reason));
            return;
          }
          // Release transit guard synchronously right before handing the live socket to http.Agent.
          guard.release();
          callback(null, sock);
        },
        (err: Error) => {
          detach();
          callback(err);
        },
      );
    return undefined;
  }
}

async function readBody(req: http.IncomingMessage, signal: AbortSignal, gzip = false): Promise<Buffer> {
  if (signal.aborted) throw abortError(signal.reason);
  const gunzip = gzip ? createGunzip() : null;
  const source: Readable = gunzip ? req.pipe(gunzip) : req;
  const onAbort = () => {
    if (gunzip) {
      req.unpipe(gunzip);
      gunzip.destroy(abortError(signal.reason));
    } else {
      req.destroy(abortError(signal.reason));
    }
  };
  const onReqError = (err: Error) => gunzip?.destroy(err);
  const onReqAborted = () => gunzip?.destroy(new Error('клиент отключился'));
  signal.addEventListener('abort', onAbort, { once: true });
  if (gunzip) {
    req.on('error', onReqError);
    req.on('aborted', onReqAborted);
  }
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of source) {
      size += (chunk as Buffer).length;
      if (size > 128 * 1024 * 1024) throw new Error('Слишком большой запрос Antigravity');
      chunks.push(chunk as Buffer);
    }
    if (signal.aborted) throw abortError(signal.reason);
    return Buffer.concat(chunks);
  } finally {
    signal.removeEventListener('abort', onAbort);
    if (gunzip) {
      req.off('error', onReqError);
      req.off('aborted', onReqAborted);
      req.unpipe(gunzip);
      if (!gunzip.destroyed) gunzip.destroy();
    }
  }
}

async function generation(req: http.IncomingMessage, signal: AbortSignal): Promise<{ body: Obj; raw: Buffer }> {
  const raw = await readBody(req, signal);
  const body = JSON.parse(raw.toString('utf8'));
  if (!isObj(body) || !isObj(body.request)) throw new Error('Неизвестный формат запроса Antigravity');
  return { body, raw };
}

function isTimeoutError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as NodeJS.ErrnoException).code;
  if (
    err.name === 'TimeoutError' ||
    code === 'ETIMEDOUT' ||
    /не дождался ответа|не получил настройки вовремя/i.test(err.message)
  ) {
    return true;
  }
  if ('cause' in err && err.cause && err.cause !== err) return isTimeoutError(err.cause);
  return false;
}

export class CascadeRoute {
  private readonly path = '/' + randomBytes(32).toString('hex');
  private readonly upstream: URL;
  private readonly proxy: ResolvedProxy | null;
  private readonly agent: http.Agent;
  private readonly timeoutMs: number;
  private readonly connectTimeoutMs: number;
  private readonly closing = new AbortController();
  private daemon?: { port: number; token: string; beforeSend: () => Promise<void> };
  private readonly server = http.createServer((req, res) => {
    this.handle(req, res).catch((err) => {
      if (res.headersSent) res.destroy();
      else if (!res.destroyed) {
        if (isTimeoutError(err)) res.writeHead(504).end('Переходник Antigravity не дождался ответа вовремя');
        else res.writeHead(502).end('Переходник Antigravity не получил ответ');
      }
    });
  });

  constructor(
    private readonly env: NodeJS.ProcessEnv,
    private readonly bridgeToken: string,
    private readonly context: Context,
    public provider: boolean,
    private readonly owns: (conversation: string) => boolean,
    opts: CascadeRouteOptions = {},
  ) {
    this.upstream = new URL(cloudCodeUrl(env));
    this.timeoutMs = positiveTimeout(opts.timeoutMs, AGY_HTTP_TIMEOUT_MS);
    this.connectTimeoutMs = positiveTimeout(opts.connectTimeoutMs, AGY_HTTP_TIMEOUT_MS);
    const secure = this.upstream.protocol === 'https:';
    this.proxy = resolveRouteProxy(this.upstream, env, opts.settingsFile);
    this.agent = new RouteAgent(this.proxy, secure, opts.tlsOptions, opts.dial);
  }

  async listen(): Promise<string> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', resolve);
    });
    const address = this.server.address();
    if (!address || typeof address === 'string') throw new Error('Не открыт переходник Antigravity');
    return `http://127.0.0.1:${address.port}${this.path}`;
  }

  terminal(port: number, token: string, beforeSend: () => Promise<void>): number {
    const address = this.server.address();
    if (!address || typeof address === 'string') throw new Error('Переходник Antigravity не запущен');
    this.daemon = { port, token, beforeSend };
    return address.port;
  }

  close(): void {
    if (!this.closing.signal.aborted) this.closing.abort(new Error('Переходник Antigravity остановлен'));
    this.server.close();
    this.server.closeAllConnections();
    this.agent.destroy();
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = req.url ?? '';
    // The local native client has its own authenticated path to the same daemon.
    // No terminal request or CSRF header can go to the cloud or the provider.
    if (this.daemon && req.headers.origin === undefined && req.method === 'POST' &&
        req.headers['x-codeium-csrf-token'] === this.daemon.token && url.startsWith(`/${SERVICE}/`)) {
      return this.forwardTerminal(req, res, this.daemon.port);
    }
    if (req.headers.origin !== undefined || !url.startsWith(this.path + '/')) {
      res.writeHead(403).end();
      return;
    }
    const route = url.slice(this.path.length);
    const provider = this.provider;
    const abort = new AbortController();
    const onClosing = () => abort.abort(this.closing.signal.reason);
    const onPrematureClose = () => {
      if (!res.writableFinished) abort.abort(new Error('клиент отключился'));
    };
    if (this.closing.signal.aborted) abort.abort(this.closing.signal.reason);
    else this.closing.signal.addEventListener('abort', onClosing, { once: true });
    res.on('close', onPrematureClose);
    req.on('aborted', onPrematureClose);
    let reqTimer: NodeJS.Timeout | undefined;
    let out: http.ClientRequest | undefined;
    let cleanupPipe: (() => void) | undefined;
    try {
      let data: Buffer | undefined;
      const generate = /^\/v1(?:internal|beta)?:(streamGenerateContent|generateContent|countTokens)\/?(?:\?|$)/i.exec(route);
      const action = generate?.[1].toLowerCase();
      const isLongGen = isLongGenerationRoute(route);
      if (!isLongGen) {
        reqTimer = setTimeout(() => abort.abort(timeoutError()), this.timeoutMs);
        reqTimer.unref?.();
      }
      const reqSignal = abort.signal;
      const connectTimeoutMs = isLongGen ? this.connectTimeoutMs : Math.min(this.connectTimeoutMs, this.timeoutMs);

      if (action && (action !== 'counttokens' || provider)) {
        const { body, raw } = await generation(req, reqSignal);
        data = raw;
        const inner = body.request as Obj;
        const labels = isObj(inner.labels) ? inner.labels : {};
        const id = str(labels.cascade_id);
        if (action !== 'counttokens' && provider && !this.owns(id) && !this.owns(str(labels.root_cascade_id))) {
          // Never allow a process inheriting CLOUD_CODE_URL to use the board's provider as an open relay.
          res.writeHead(403).end();
          return;
        }
        if (action !== 'counttokens' && body.requestType === 'agent') {
          const index = labels.last_step_index;
          const extra = await raceAbort(
            this.context(id, typeof index === 'number' || (typeof index === 'string' && /^\d+$/.test(index)) ? Number(index) : -1),
            reqSignal,
          );
          if (extra) {
            const system = isObj(inner.systemInstruction) ? inner.systemInstruction : { role: 'user' };
            system.parts = [...(Array.isArray(system.parts) ? system.parts : []), { text: extra }];
            inner.systemInstruction = system;
            if (!provider) data = Buffer.from(JSON.stringify(body));
          }
        }
        if (provider) {
          await this.bridge(res, reqSignal, inner, str(body.model), action);
          return;
        }
      } else if (provider && !/^\/v1internal:(loadCodeAssist|fetchAvailableModels|fetchUserInfo|listExperiments|retrieveUserQuotaSummary|fetchAdminControls)(?:\?|$)/.test(route)) {
        // Do not leak prompts, telemetry or tool arguments to a second provider.
        res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
        return;
      }
      // Forward to the configured endpoint only, never interpret the incoming path as a URL or follow redirects.
      const headers: http.OutgoingHttpHeaders = { ...req.headers, host: this.upstream.host };
      delete headers.connection;
      delete headers['x-codeium-csrf-token'];
      if (data) {
        delete headers['transfer-encoding'];
        headers['content-length'] = String(data.length);
      }
      const secure = this.upstream.protocol === 'https:';
      const host = this.upstream.hostname.replace(/^\[|\]$/g, '');
      const port = Number(this.upstream.port) || (secure ? 443 : 80);
      const reqPath = this.upstream.pathname.replace(/\/$/, '') + route;
      // `RouteAgent` performs `openDirect` or `openTunnel` plus `overTls` when `secure`, so always use `http.request`.
      const reqOpts: RouteConnectOptions = {
        hostname: host,
        port,
        path: reqPath,
        method: req.method,
        headers,
        signal: reqSignal,
        agent: this.agent,
        connectSignal: reqSignal,
        connectTimeoutMs,
      };
      const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
        const reqOut = http.request(reqOpts, resolve);
        out = reqOut;
        const onReqError = (err: Error) => reqOut.destroy(err);
        const detachPipe = () => {
          req.off('error', onReqError);
          reqOut.off('finish', detachPipe);
          reqOut.off('close', detachPipe);
          if (!data) req.unpipe(reqOut);
        };
        cleanupPipe = detachPipe;
        reqOut.once('finish', detachPipe);
        reqOut.once('close', detachPipe);
        reqOut.on('error', (err) => {
          detachPipe();
          reject(err);
        });
        if (data) reqOut.end(data);
        else {
          req.on('error', onReqError);
          req.pipe(reqOut);
        }
      });
      res.writeHead(response.statusCode ?? 502, response.headers);
      await pipeline(response, res, { signal: reqSignal });
    } finally {
      cleanupPipe?.();
      // If upstream responded early (e.g. HTTP 413) before the request body finished uploading,
      // destroy the unfinished ClientRequest so the underlying socket cannot leak or desync keep-alive,
      // and drain the paused incoming body so a subsequent request on the client's keep-alive socket does not hang.
      if (out && !out.writableFinished && !out.destroyed) {
        out.on('error', () => undefined);
        out.destroy();
      }
      if (!req.readableEnded && !req.destroyed) {
        req.on('error', () => undefined);
        req.resume();
      }
      if (reqTimer !== undefined) clearTimeout(reqTimer);
      this.closing.signal.removeEventListener('abort', onClosing);
      res.off('close', onPrematureClose);
      req.off('aborted', onPrematureClose);
    }
  }

  private async forwardTerminal(req: http.IncomingMessage, res: http.ServerResponse, port: number): Promise<void> {
    const abort = new AbortController();
    const onClosing = () => abort.abort(this.closing.signal.reason);
    const onPrematureClose = () => {
      if (!res.writableFinished) abort.abort(new Error('клиент отключился'));
    };
    if (this.closing.signal.aborted) abort.abort(this.closing.signal.reason);
    else this.closing.signal.addEventListener('abort', onClosing, { once: true });
    res.on('close', onPrematureClose);
    req.on('aborted', onPrematureClose);
    let out: http.ClientRequest | undefined;
    let cleanupPipe: (() => void) | undefined;
    try {
      const headers = { ...req.headers, host: '127.0.0.1:' + port };
      let data: Buffer | undefined;
      if (req.url === `/${SERVICE}/SendUserCascadeMessage`) {
        if (this.daemon) await raceAbort(this.daemon.beforeSend(), abort.signal);
        if (res.destroyed || abort.signal.aborted) return;
        const encoding = headers['content-encoding'];
        if (headers['content-type'] !== 'application/proto' || (encoding && encoding !== 'gzip' && encoding !== 'identity')) {
          res.writeHead(415).end();
          return;
        }
        const raw = await readBody(req, abort.signal, encoding === 'gzip');
        data = Buffer.concat([raw, terminalEnvironment(this.env)]);
        delete headers['content-encoding'];
        delete headers['transfer-encoding'];
        headers['content-length'] = String(data.length);
      }
      const upstream = await new Promise<http.IncomingMessage>((resolve, reject) => {
        const reqOut = http.request({
          hostname: '127.0.0.1',
          port,
          path: req.url,
          method: 'POST',
          headers,
          agent: false,
          signal: abort.signal,
        }, resolve);
        out = reqOut;
        const onReqError = (err: Error) => reqOut.destroy(err);
        const detachPipe = () => {
          req.off('error', onReqError);
          reqOut.off('finish', detachPipe);
          reqOut.off('close', detachPipe);
          if (!data) req.unpipe(reqOut);
        };
        cleanupPipe = detachPipe;
        reqOut.once('finish', detachPipe);
        reqOut.once('close', detachPipe);
        reqOut.on('error', (err) => {
          detachPipe();
          reject(err);
        });
        if (data) reqOut.end(data);
        else {
          req.on('error', onReqError);
          req.pipe(reqOut);
        }
      });
      res.writeHead(upstream.statusCode ?? 502, upstream.headers);
      await pipeline(upstream, res, { signal: abort.signal });
    } finally {
      cleanupPipe?.();
      if (out && !out.writableFinished && !out.destroyed) {
        out.on('error', () => undefined);
        out.destroy();
      }
      if (!req.readableEnded && !req.destroyed) {
        req.on('error', () => undefined);
        req.resume();
      }
      this.closing.signal.removeEventListener('abort', onClosing);
      res.off('close', onPrematureClose);
      req.off('aborted', onPrematureClose);
    }
  }

  private async bridge(res: http.ServerResponse, signal: AbortSignal, inner: Obj, model: string, method: string): Promise<void> {
    const base = new URL(this.env.GOOGLE_GEMINI_BASE_URL ?? '');
    if (base.protocol !== 'http:' || base.hostname !== '127.0.0.1') throw new Error('Нет локального переходника QED');
    const count = method === 'counttokens';
    const stream = method === 'streamgeneratecontent';
    const action = count ? 'countTokens' : stream ? 'streamGenerateContent?alt=sse' : 'generateContent';
    const target = `${base.href.replace(/\/+$/, '')}/v1beta/models/${encodeURIComponent(model || 'antigravity')}:${action}`;
    const upstream = await fetch(target, {
      method: 'POST', signal, redirect: 'error',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': this.bridgeToken },
      body: JSON.stringify(inner),
    });
    if (count || !upstream.ok || !upstream.body) {
      for (const name of ['content-type', 'retry-after']) {
        const value = upstream.headers.get(name);
        if (value) res.setHeader(name, value);
      }
      res.writeHead(upstream.status).end(await upstream.text());
      return;
    }
    if (!stream) {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ response: await upstream.json() }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const sse = new SseReader(({ data }) => {
      if (data && data !== '[DONE]') {
        const response = JSON.parse(data);
        res.write('data: ' + JSON.stringify(response.error ? response : { response }) + '\n\n');
      }
    });
    const decoder = new TextDecoder();
    for await (const chunk of upstream.body) sse.push(decoder.decode(chunk, { stream: true }));
    sse.push(decoder.decode());
    sse.end();
    res.end();
  }
}
