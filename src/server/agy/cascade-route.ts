/**
 * agy 1.6.0 server run accepts --settings modelProvider=gemini, yet actually sends Cloud Code
 * envelopes. Keep the route in the holder (also for turns started in the terminal). The bridge
 * gets only the inner Gemini request and its own session token, never the Google headers.
 */
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type net from 'node:net';
import type { Duplex } from 'node:stream';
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
import { overTls, savedAgentNetwork } from '../providers/net.js';
import { PROXY_ENV_VARS } from '../voice/network.js';
import { ProxyError, isLoopbackHost, openTunnel, parseProxy, type Proxy } from '../voice/proxy.js';
import { isObj, str } from './items.js';

type Obj = Record<string, unknown>;
type Context = (conversation: string, lastStep: number) => Promise<string>;
type ResolvedProxy = Proxy & { kind: ProxyKind };

export interface CascadeRouteOptions {
  /** Override QED settings file (defaults to `settingsPath(env)` only when `env.QED_HOME` is set). */
  settingsFile?: string;
  /** Total timeout budget for non-streaming Cloud Code requests (defaults to `AGY_HTTP_TIMEOUT_MS`). */
  timeoutMs?: number;
  /** Connect/tunnel timeout for streaming generation requests (defaults to `AGY_HTTP_TIMEOUT_MS`). */
  connectTimeoutMs?: number;
  /** Extra TLS options for upstream HTTPS connections (e.g., ephemeral CA in tests). */
  tlsOptions?: Pick<tls.ConnectionOptions, 'ca' | 'rejectUnauthorized'>;
}

interface TunnelConnectOptions extends http.ClientRequestArgs {
  tunnelSignal?: AbortSignal;
}

function abortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === 'string' && reason ? reason : 'запрос прерван');
  err.name = 'AbortError';
  return err;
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

/** Keep-alive HTTP agent that tunnels connections through `openTunnel` (HTTP/HTTPS/SOCKS4/SOCKS5) + `overTls`. */
class TunnelAgent extends http.Agent {
  constructor(
    private readonly proxy: ResolvedProxy,
    private readonly secure: boolean,
    private readonly tlsOptions?: Pick<tls.ConnectionOptions, 'ca' | 'rejectUnauthorized'>,
  ) {
    super({ keepAlive: true });
  }

  override createConnection(
    options: http.ClientRequestArgs,
    cb?: (err: Error | null, stream: Duplex) => void,
  ): Duplex | null | undefined {
    const callback = (err: Error | null, sock?: net.Socket) => cb?.(err, sock as unknown as Duplex);
    const opts = options as TunnelConnectOptions;
    const reqSignal = opts.tunnelSignal;
    if (reqSignal?.aborted) {
      queueMicrotask(() => callback(abortError(reqSignal.reason)));
      return undefined;
    }
    const host = String(opts.host ?? opts.hostname ?? '').replace(/^\[|\]$/g, '');
    const port = Number(opts.port) || (this.secure ? 443 : 80);
    // Handshake-only signal: detached before the socket enters the keep-alive pool so a later
    // timeout/abort of the first request can never destroy a socket reused by another request.
    const connectAbort = new AbortController();
    const onAbort = () => connectAbort.abort(abortError(reqSignal?.reason));
    reqSignal?.addEventListener('abort', onAbort, { once: true });
    const detach = () => reqSignal?.removeEventListener('abort', onAbort);

    openTunnel(this.proxy, host, port, connectAbort.signal)
      .then((sock) => (this.secure ? overTls(sock, host, connectAbort.signal, this.tlsOptions) : sock))
      .then(
        (sock) => {
          detach();
          if (reqSignal?.aborted) {
            sock.destroy();
            callback(abortError(reqSignal.reason));
            return;
          }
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

async function readBody(req: AsyncIterable<Buffer>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 128 * 1024 * 1024) throw new Error('Слишком большой запрос Antigravity');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function generation(req: http.IncomingMessage): Promise<{ body: Obj; raw: Buffer }> {
  const raw = await readBody(req);
  const body = JSON.parse(raw.toString('utf8'));
  if (!isObj(body) || !isObj(body.request)) throw new Error('Неизвестный формат запроса Antigravity');
  return { body, raw };
}

function isTimeoutError(err: unknown): boolean {
  return err instanceof Error && (err.name === 'TimeoutError' || /не дождался ответа|не получил настройки вовремя/i.test(err.message));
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
    this.timeoutMs = opts.timeoutMs ?? AGY_HTTP_TIMEOUT_MS;
    this.connectTimeoutMs = opts.connectTimeoutMs ?? AGY_HTTP_TIMEOUT_MS;
    const secure = this.upstream.protocol === 'https:';
    this.proxy = resolveRouteProxy(this.upstream, env, opts.settingsFile);
    this.agent = this.proxy
      ? new TunnelAgent(this.proxy, secure, opts.tlsOptions)
      : secure
        ? new https.Agent({ keepAlive: true, ...opts.tlsOptions })
        : new http.Agent({ keepAlive: true });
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
    try {
      let data: Buffer | undefined;
      const generate = /^\/v1(?:internal|beta)?:(streamGenerateContent|generateContent|countTokens)\/?(?:\?|$)/i.exec(route);
      const action = generate?.[1].toLowerCase();
      const isStreamingGen = action === 'streamgeneratecontent' || action === 'generatecontent';
      const reqSignal = isStreamingGen
        ? abort.signal
        : AbortSignal.any([abort.signal, AbortSignal.timeout(this.timeoutMs)]);
      const connectSignal = isStreamingGen
        ? AbortSignal.any([abort.signal, AbortSignal.timeout(this.connectTimeoutMs)])
        : reqSignal;

      if (action && (action !== 'counttokens' || provider)) {
        const { body, raw } = await generation(req);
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
          const extra = await this.context(id, typeof index === 'number' || (typeof index === 'string' && /^\d+$/.test(index)) ? Number(index) : -1);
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
      // When tunneling through `TunnelAgent`, the agent performs `openTunnel` + `overTls`, so use `http.request`.
      const transport = this.proxy ? http : (secure ? https : http);
      const reqOpts: TunnelConnectOptions = {
        hostname: host,
        port,
        path: reqPath,
        method: req.method,
        headers,
        signal: reqSignal,
        agent: this.agent,
        ...(this.proxy ? { tunnelSignal: connectSignal } : {}),
      };
      const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
        const out = transport.request(reqOpts, (incoming) => {
          if (isStreamingGen) out.setTimeout(0);
          resolve(incoming);
        });
        out.on('error', reject);
        if (isStreamingGen && !this.proxy) {
          out.setTimeout(this.connectTimeoutMs, () => {
            const err = new Error('Переходник Antigravity не дождался ответа вовремя');
            err.name = 'TimeoutError';
            out.destroy(err);
          });
        }
        if (data) out.end(data);
        else {
          req.on('error', (err) => out.destroy(err));
          req.pipe(out);
        }
      });
      res.writeHead(response.statusCode ?? 502, response.headers);
      await pipeline(response, res, { signal: reqSignal });
    } finally {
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
    try {
      const headers = { ...req.headers, host: '127.0.0.1:' + port };
      let data: Buffer | undefined;
      if (req.url === `/${SERVICE}/SendUserCascadeMessage`) {
        await this.daemon?.beforeSend();
        if (res.destroyed || abort.signal.aborted) return;
        const encoding = headers['content-encoding'];
        if (headers['content-type'] !== 'application/proto' || (encoding && encoding !== 'gzip' && encoding !== 'identity')) {
          res.writeHead(415).end();
          return;
        }
        const raw = await readBody(encoding === 'gzip' ? req.pipe(createGunzip()) : req);
        data = Buffer.concat([raw, terminalEnvironment(this.env)]);
        delete headers['content-encoding'];
        delete headers['transfer-encoding'];
        headers['content-length'] = String(data.length);
      }
      const upstream = await new Promise<http.IncomingMessage>((resolve, reject) => {
        const out = http.request({
          hostname: '127.0.0.1',
          port,
          path: req.url,
          method: 'POST',
          headers,
          agent: false,
          signal: abort.signal,
        }, resolve);
        out.on('error', reject);
        if (data) out.end(data);
        else {
          req.on('error', (err) => out.destroy(err));
          req.pipe(out);
        }
      });
      res.writeHead(upstream.statusCode ?? 502, upstream.headers);
      await pipeline(upstream, res, { signal: abort.signal });
    } finally {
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
