/**
 * agy 1.6.0 server run accepts --settings modelProvider=gemini, yet actually sends Cloud Code
 * envelopes. Keep the route in the holder (also for turns started in the terminal). The bridge
 * gets only the inner Gemini request and its own session token, never the Google headers.
 */
import http from 'node:http';
import https from 'node:https';
import { randomBytes } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { terminalEnvironment } from './cascade-config.js';
import { SERVICE } from './ls.js';
import { AGY_HTTP_TIMEOUT_MS, cloudCodeUrl } from '../helpers/agy.js';
import { SseReader } from '../providers/bridge/sse.js';
import { isObj, str } from './items.js';

type Obj = Record<string, unknown>;
type Context = (conversation: string, lastStep: number) => Promise<string>;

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

export class CascadeRoute {
  private readonly path = '/' + randomBytes(32).toString('hex');
  private readonly upstream: URL;
  private readonly agent: http.Agent;
  private daemon?: { port: number; token: string; beforeSend: () => Promise<void> };
  private readonly server = http.createServer((req, res) => {
    this.handle(req, res).catch(() => {
      if (res.headersSent) res.destroy();
      else res.writeHead(502).end('Переходник Antigravity не получил ответ');
    });
  });

  constructor(
    private readonly env: NodeJS.ProcessEnv,
    private readonly bridgeToken: string,
    private readonly context: Context,
    public provider: boolean,
    private readonly owns: (conversation: string) => boolean,
  ) {
    this.upstream = new URL(cloudCodeUrl(env));
    // Keep the user's proxy settings on the Cloud Code leg only. Local connections stay local.
    const options = { keepAlive: true, proxyEnv: {
      ...env, no_proxy: [env.no_proxy || env.NO_PROXY, 'localhost', '127.0.0.1', '::1'].filter(Boolean).join(','),
    } };
    this.agent = this.upstream.protocol === 'https:' ? new https.Agent(options) : new http.Agent(options);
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
    res.on('close', () => abort.abort());
    let data: Buffer | undefined;
    const generate = /^\/v1(?:internal|beta)?:(streamGenerateContent|generateContent|countTokens)\/?(?:\?|$)/i.exec(route);
    const action = generate?.[1].toLowerCase();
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
        await this.bridge(res, abort.signal, inner, str(body.model), action);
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
    const transport = this.upstream.protocol === 'https:' ? https : http;
    const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
      const out = transport.request(this.upstream, {
        method: req.method, headers, signal: abort.signal, agent: this.agent,
        path: this.upstream.pathname.replace(/\/$/, '') + route,
      }, resolve);
      out.on('error', reject);
      if (!generate) out.setTimeout(AGY_HTTP_TIMEOUT_MS, () => out.destroy(new Error('Antigravity не получил настройки вовремя')));
      if (data) out.end(data);
      else req.pipe(out);
    });
    res.writeHead(response.statusCode ?? 502, response.headers);
    await pipeline(response, res);
  }

  private async forwardTerminal(req: http.IncomingMessage, res: http.ServerResponse, port: number): Promise<void> {
    const headers = { ...req.headers, host: '127.0.0.1:' + port };
    let data: Buffer | undefined;
    if (req.url === `/${SERVICE}/SendUserCascadeMessage`) {
      await this.daemon?.beforeSend();
      if (res.destroyed) return;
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
      const out = http.request({ hostname: '127.0.0.1', port, path: req.url, method: 'POST', headers, agent: false }, resolve);
      out.on('error', reject);
      res.on('close', () => out.destroy());
      if (data) out.end(data);
      else req.pipe(out);
    });
    res.writeHead(upstream.statusCode ?? 502, upstream.headers);
    await pipeline(upstream, res);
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
