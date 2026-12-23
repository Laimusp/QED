/**
 * The translator's address in the server (T-139, D-2026-10-31-T133 «Т2»): `http://127.0.0.1:<port>/llm/<provider>` is
 * the `ANTHROPIC_BASE_URL` of a session on a provider of the OpenAI formats. Claude Code posts `/v1/messages` there; the
 * request goes on as Chat Completions or Responses to the provider's address — directly or through the shared
 * proxy (SOCKS too: the server makes the tunnel) — and the answer comes back as Anthropic's stream.
 *
 * The key: the session's own — `apiKeyHelper` (`qed provider-key <id>`) prints it, Claude Code sends it here as
 * `x-api-key` and `Authorization`, the translator passes it on as `Authorization: Bearer`. The server keeps no key for
 * this and reads no key store per request; a page of another site posting here (it sends an `Origin`) is refused, and
 * without the key a request goes nowhere. A token of Anthropic (`sk-ant-…`) never goes to another service.
 *
 * A field the service refuses (400/422 naming it: `temperature`, `reasoning_effort`, `stream_options`, `include`,
 * `max_tokens` instead of `max_completion_tokens`) is left out and the request sent again — at most 3 times; what was
 * learned holds for that model of that provider until the server restarts.
 */
import type http from 'node:http';
import { BRIDGE_UNFIT_SERVICES, ROUTES, type Provider, type ProviderModel } from '../../../shared/api.js';
import { PROVIDER_BRIDGE_UNFIT } from '../../../shared/labels.js';
import type { Proxy } from '../../voice/proxy.js';
import type { ProxyKind } from '../../../shared/api.js';
import { deepMerge, effectiveSticky, mergeHeaders, withRoute, withSession } from '../launch.js';
import { netStream, NetError, savedProxy, type NetStreamAnswer, type NetStreamRequest } from '../net.js';
import { serviceById } from '../services.js';
import { hostOf, readProviders } from '../store.js';
import type { ServiceInfo } from '../types.js';
import {
  AnthropicStream,
  carrySource,
  effortFor,
  errorType,
  estimateTokens,
  isObj,
  MessageCollector,
  readRequest,
  TOO_LONG_RE,
  upstreamWords,
  withoutKey,
  type ARequest,
  type Emit,
  type Json,
} from './anthropic.js';
import { chatBody, ChatTranslator, StreamFailure, type ChatDialect, type DropField } from './chat.js';
import { AgyBridge, type AgySessionTarget } from './agy.js';
import { CodexRelay } from './codex.js';
import type { KeyStore } from '../keys.js';
import { responsesBody, ResponsesTranslator } from './responses.js';
import { SseReader } from './sse.js';

export const BRIDGE_PATH = ROUTES.llm;
/** Claude Code's request with pictures and PDF files: Anthropic takes up to 32 MB. */
export const BRIDGE_BODY_BYTES = 64 * 1024 * 1024;
/** No byte from the service this long — it is silent: the answer ends with an error (Claude Code's own wait is 10 min). */
export const BRIDGE_IDLE_MS = 10 * 60 * 1000;
/** An event `ping` this often while the service thinks: Claude Code sees the stream alive. */
export const BRIDGE_PING_MS = 10_000;
const AGY_PATH_RE = /^\/llm\/agy\/([A-Za-z0-9._-]{1,80})(\/.*)?$/;
const PROVIDER_PATH_RE = /^\/llm\/([a-z0-9][a-z0-9-]{0,39})(\/.*)?$/;
const MAX_RETRIES = 3;

export type SendUpstream = (r: NetStreamRequest) => Promise<NetStreamAnswer>;

export interface BridgeOptions {
  settingsFile: string;
  log: (line: string) => void;
  env?: NodeJS.ProcessEnv;
  /** tests: the key store for Antigravity's bridge */
  keys?: KeyStore;
  /** tests: the request to the service (default — `netStream`) */
  send?: SendUpstream;
  idleMs?: number;
  pingMs?: number;
  /** resolves an active Antigravity session for `/llm/agy/<sessionId>` (T-303) */
  agySession?: (sessionId: string) => AgySessionTarget | null;
}

/** A refusal of the translator as Anthropic writes one: Claude Code shows `message`. */
function sendError(res: http.ServerResponse, status: number, message: string, headers: Record<string, string> = {}): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.statusCode = status;
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify({ type: 'error', error: { type: errorType(status), message } }));
}

function readBody(req: http.IncomingMessage, limit: number): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on('data', (c: Buffer) => {
      if (over) return;
      size += c.length;
      if (size > limit) {
        over = true;
        resolve(null);
        req.resume();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => !over && resolve(Buffer.concat(chunks)));
    req.on('error', (e) => !over && reject(e));
  });
}

/** The answer's body longer than the translator reads. */
class TooLong extends Error {
  constructor(limit: number) {
    super(`ответ сервиса длиннее ${Math.round(limit / (1024 * 1024))} МБ`);
    this.name = 'TooLong';
  }
}

/** The body whole; `onChunk` — on each piece (the idle timer); longer than `limit` — the reading stops, `TooLong`. */
async function readAll(body: http.IncomingMessage, limit: number, onChunk?: () => void): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of body) {
    onChunk?.();
    const b = typeof c === 'string' ? Buffer.from(c) : (c as Buffer);
    size += b.length;
    if (size > limit) {
      body.destroy();
      throw new TooLong(limit);
    }
    chunks.push(b);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** The fields of the body each refused field is (the provider's own fields too): left out of the final body. */
const DROP_KEYS: Record<DropField, readonly string[]> = {
  temperature: ['temperature'],
  top_p: ['top_p'],
  reasoning: ['reasoning_effort', 'reasoning'],
  reasoning_back: [],
  stream_options: ['stream_options'],
  parallel: ['parallel_tool_calls'],
  stop: ['stop'],
  include: ['include'],
  max_tokens: ['max_tokens', 'max_completion_tokens', 'max_output_tokens'],
};

/** The key Claude Code sent: `x-api-key`, else `Authorization: Bearer …`. */
function keyOf(req: http.IncomingMessage): string {
  const x = req.headers['x-api-key'];
  if (typeof x === 'string' && x.trim()) return x.trim();
  const a = req.headers.authorization;
  if (typeof a === 'string') {
    const m = /^Bearer\s+(.+)$/i.exec(a.trim());
    if (m) return m[1].trim();
  }
  return '';
}

/** How the provider's service differs from OpenAI's Chat (by the known service, else by the host). */
export function dialectOf(p: Pick<Provider, 'base_url' | 'service'>): ChatDialect {
  const host = hostOf(p.base_url);
  return {
    gemini: p.service === 'gemini' || host === 'generativelanguage.googleapis.com',
    maxField: p.service === 'openai' || host === 'api.openai.com' ? 'max_completion_tokens' : 'max_tokens',
    shortIds: p.service === 'mistral' || /(^|\.)mistral\.ai$/.test(host),
  };
}

/** The field a refusal of the service names as one it does not take; null — none known (the refusal goes to Claude Code). */
export function refusedField(words: string, dropped: ReadonlySet<DropField>, format: 'openai-chat' | 'openai-responses', maxField: ChatDialect['maxField']): DropField | 'max_completion_tokens' | null {
  const w = words.toLowerCase();
  if (!/(unsupported|not supported|unknown|unrecognized|not allowed|not permitted|extra (fields|inputs)|does not support|invalid|isn't supported|is not available)/.test(w)) return null;
  if (format === 'openai-chat' && maxField === 'max_tokens' && w.includes('max_completion_tokens') && w.includes('max_tokens')) return 'max_completion_tokens';
  const has = (re: RegExp, f: DropField) => (re.test(w) && !dropped.has(f) ? f : null);
  // the value `reasoning.encrypted_content` names `include`, not the effort: it is read first
  return (
    has(/reasoning_content/, 'reasoning_back') ??
    has(/encrypted_content|\binclude\b/, 'include') ??
    has(/temperature/, 'temperature') ??
    has(/top_p/, 'top_p') ??
    has(/reasoning[_.]effort|reasoning\b(?!\.encrypted)|thinking/, 'reasoning') ??
    has(/stream_options|include_usage/, 'stream_options') ??
    has(/parallel_tool_calls/, 'parallel') ??
    has(/["'`]stop["'`]|\bstop sequences?\b/, 'stop') ??
    has(/max_(completion_|output_)?tokens/, 'max_tokens')
  );
}

interface Target {
  provider: Provider;
  model: ProviderModel | null;
  service: ServiceInfo | null;
  format: 'openai-chat' | 'openai-responses';
}

export class Bridge {
  /** `<provider>\0<model>` → what the service refused */
  private readonly learned = new Map<string, Set<DropField>>();
  private readonly longField = new Set<string>();
  /** `/llm/<provider>/codex/…` (T-231): the requests of sessions on Codex, Responses in and out */
  private readonly codex: CodexRelay;
  /** `/llm/agy/<sessionId>/…` (T-303): the requests of sessions on Antigravity, Gemini in/out → any QED provider format */
  readonly agy: AgyBridge;

  constructor(private readonly o: BridgeOptions) {
    this.codex = new CodexRelay({ settingsFile: o.settingsFile, log: o.log, env: o.env, send: o.send, idleMs: o.idleMs });
    this.agy = new AgyBridge({ settingsFile: o.settingsFile, log: o.log, env: o.env, keys: o.keys, send: o.send, idleMs: o.idleMs, session: o.agySession });
  }

  /** Requests under `/llm/`: the PC's own listener only (http.ts), a page of a site refused here. */
  async handle(req: http.IncomingMessage, res: http.ServerResponse, pathname: string): Promise<void> {
    // a session on Antigravity (T-303): checked before PROVIDER_PATH_RE because `agy` would match a provider id
    const agy = AGY_PATH_RE.exec(pathname);
    if (agy) return this.agy.handle(agy[1], agy[2] ?? '/', req, res);
    const m = PROVIDER_PATH_RE.exec(pathname);
    if (!m) return sendError(res, 404, 'адрес переходника — /llm/<номер провайдера>/v1/messages');
    if (req.headers.origin !== undefined) return sendError(res, 403, 'переходник принимает запросы только от Claude Code на этом ПК');
    const [, pid, rest = '/'] = m;
    // a session on Codex (T-231): its own relay, any format of the provider that also takes Responses
    const codex = /^[/]codex([/].*)?$/.exec(rest);
    if (codex) return this.codex.handle(pid, codex[1] ?? '/', req, res);
    const method = (req.method ?? 'GET').toUpperCase();
    // Claude Code checks the address with `HEAD /api/hello` before the first request (2.1.317)
    if (method === 'HEAD') {
      res.statusCode = 200;
      res.end();
      return;
    }
    const target = this.target(pid);
    if ('problem' in target) return sendError(res, target.status, target.problem);
    if (method === 'GET' && rest === '/v1/models') {
      const data = target.provider.models.map((x) => ({ type: 'model', id: x.id, display_name: x.name, created_at: '1970-01-01T00:00:00Z' }));
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ data, has_more: false, first_id: data[0]?.id ?? null, last_id: data.at(-1)?.id ?? null }));
      return;
    }
    if (method === 'GET' && rest === '/api/hello') {
      res.statusCode = 200;
      res.end();
      return;
    }
    if (method !== 'POST') return sendError(res, 405, 'только POST');
    if (rest !== '/v1/messages' && rest !== '/v1/messages/count_tokens') return sendError(res, 404, `переходник не знает ${rest}`);
    const raw = await readBody(req, BRIDGE_BODY_BYTES).catch(() => null);
    if (!raw) return sendError(res, 413, `запрос больше ${BRIDGE_BODY_BYTES / (1024 * 1024)} МБ или не дошёл`);
    let json: unknown;
    try {
      json = JSON.parse(raw.toString('utf8'));
    } catch {
      return sendError(res, 400, 'тело запроса не читается как JSON');
    }
    if (rest === '/v1/messages/count_tokens') {
      // the service counts nothing of the kind: an estimate
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ input_tokens: estimateTokens(isObj(json) ? json : {}) }));
      return;
    }
    const key = keyOf(req);
    if (!key) return sendError(res, 401, `${target.provider.name}: ключ не пришёл → проверь ключ в настройках провайдера`);
    if (key.startsWith('sk-ant-')) return sendError(res, 401, `${target.provider.name}: пришёл ключ Anthropic — чужому сервису он не уходит → проверь ключ провайдера`);
    const r = readRequest(json);
    if (typeof r === 'string') return sendError(res, 400, r);
    const qedSession = typeof req.headers['x-qed-session'] === 'string' ? req.headers['x-qed-session'].trim() : '';
    const ccSession = typeof req.headers['x-claude-code-session-id'] === 'string' ? req.headers['x-claude-code-session-id'].trim() : '';
    // For mandatory sticky services (M5, T-371), prefer the stable QED session id sent via ANTHROPIC_CUSTOM_HEADERS
    // so main turns and auxiliary requests (and post-/clear turns) always share one identical x-opencode-session.
    const session = (target.service?.sticky?.required ? qedSession || ccSession : ccSession || qedSession) || r.session || '';
    await this.forward(target, r, key, session, req, res);
  }

  private target(pid: string): Target | { problem: string; status: number } {
    const provider = readProviders(this.o.settingsFile).find((x) => x.id === pid);
    if (!provider) return { problem: 'провайдера нет в настройках доски → выбери в чате другую модель', status: 404 };
    if (provider.format !== 'openai-chat' && provider.format !== 'openai-responses')
      return { problem: `${provider.name}: переходник нужен только сервисам формата OpenAI → проверь подключение в настройках`, status: 400 };
    if (provider.service && BRIDGE_UNFIT_SERVICES.includes(provider.service)) return { problem: `${provider.name}: ${PROVIDER_BRIDGE_UNFIT}`, status: 400 };
    return { provider, model: null, service: serviceById(provider.service, this.o.env ?? process.env), format: provider.format };
  }

  private build(t: Target, r: ARequest, drop: ReadonlySet<DropField>, session: string): { url: string; body: Json; headers: Record<string, string> } {
    const p = t.provider;
    const model = p.models.find((x) => x.id === r.model) ?? null;
    const effort = effortFor(r.level, model ? model.levels : null);
    // a longer answer than the model gives is a refusal at most services: kept to its own
    if (model?.output && r.maxTokens && r.maxTokens > model.output) r = { ...r, maxTokens: model.output };
    const dialect = dialectOf(p);
    if (this.longField.has(`${p.id}\0${r.model}`)) dialect.maxField = 'max_completion_tokens';
    const src = carrySource(p.id, r.model);
    let body = t.format === 'openai-responses' ? responsesBody(r, { effort, drop, src }) : chatBody(r, { effort, dialect, drop, src });
    let headers: Record<string, string> = mergeHeaders([p.headers]);
    body = deepMerge(body, withRoute({ ...p.body }, model));
    // a refused field goes from the person's own fields too, else the next request fails the same
    for (const f of drop) for (const k of DROP_KEYS[f]) delete body[k];
    if (dialect.maxField === 'max_completion_tokens' && body.max_tokens !== undefined && t.format === 'openai-chat') {
      body.max_completion_tokens ??= body.max_tokens;
      delete body.max_tokens;
    }
    const sticky = effectiveSticky(p, t.service);
    const effectiveSession = session || (sticky?.required ? `qed-bridge-${p.id}` : '');
    if (sticky && effectiveSession) {
      body = deepMerge(body, withSession(sticky.body ?? {}, effectiveSession) as Json);
      headers = mergeHeaders([headers, withSession(sticky.headers ?? {}, effectiveSession) as Record<string, string>]);
    }
    // the request stays a stream whatever the person's own fields say: the translator reads a stream
    body.stream = true;
    const base = p.base_url.replace(/\/+$/, '');
    return { url: `${base}${t.format === 'openai-responses' ? '/responses' : '/chat/completions'}`, body, headers };
  }

  private async forward(t: Target, r: ARequest, key: string, session: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const p = t.provider;
    const learnKey = `${p.id}\0${r.model}`;
    const drop = this.learned.get(learnKey) ?? new Set<DropField>();
    const ctl = new AbortController();
    const idleMs = this.o.idleMs ?? BRIDGE_IDLE_MS;
    let idle: NodeJS.Timeout | null = null;
    const touch = () => {
      if (idle) clearTimeout(idle);
      idle = setTimeout(() => ctl.abort(Object.assign(new Error('silent'), { name: 'AbortError' })), idleMs);
    };
    const stopIdle = () => {
      if (idle) clearTimeout(idle);
      idle = null;
    };
    // Esc in Claude Code closes its request: the service's goes too
    res.on('close', () => {
      if (!res.writableFinished) ctl.abort();
      stopIdle();
    });
    let proxy: (Proxy & { kind: ProxyKind }) | null;
    try {
      proxy = savedProxy(this.o.settingsFile, p.proxy);
    } catch (e) {
      return sendError(res, 400, (e as Error).message);
    }
    if (p.proxy && !proxy) return sendError(res, 400, `${p.name}: включено «через прокси», но прокси не задан → впиши его в настройках, «Сервер и сеть», или выключи прокси у провайдера`);
    const send = this.o.send ?? netStream;
    let ans: NetStreamAnswer | null = null;
    for (let attempt = 0; ; attempt++) {
      const up = this.build(t, r, drop, session);
      touch();
      try {
        ans = await send({ url: up.url, headers: mergeHeaders([up.headers, { authorization: `Bearer ${key}`, accept: 'text/event-stream' }]), body: up.body, proxy, signal: ctl.signal });
      } catch (e) {
        stopIdle();
        if (ctl.signal.aborted && res.destroyed) return;
        const words = e instanceof NetError ? e.message : ctl.signal.aborted ? `${hostOf(p.base_url)} не ответил за ${Math.round(idleMs / 60000)} мин` : (e as Error).message;
        this.o.log(`переходник ${p.name}: ${words}`);
        return sendError(res, 502, `${p.name}: ${words}`);
      }
      if (ans.status >= 200 && ans.status < 300) break;
      const text = await readAll(ans.body, 256 * 1024).catch(() => '');
      let ej: unknown = null;
      try {
        ej = JSON.parse(text);
      } catch {
        ej = null;
      }
      const words = withoutKey(upstreamWords(ej, text), key) || `ответ ${ans.status}`;
      if ((ans.status === 400 || ans.status === 422) && attempt < MAX_RETRIES) {
        const dialect = dialectOf(p);
        const f = refusedField(words, drop, t.format, this.longField.has(learnKey) ? 'max_completion_tokens' : dialect.maxField);
        if (f === 'max_completion_tokens') {
          this.longField.add(learnKey);
          this.o.log(`переходник ${p.name}: ${r.model} берёт длину ответа полем max_completion_tokens`);
          continue;
        }
        if (f) {
          drop.add(f);
          this.learned.set(learnKey, drop);
          this.o.log(`переходник ${p.name}: ${r.model} не принимает поле «${f}» — дальше без него`);
          continue;
        }
      }
      stopIdle();
      this.o.log(`переходник ${p.name}: ${ans.status} ${words.slice(0, 300)}`);
      const status = ans.status === 422 ? 400 : ans.status >= 400 && ans.status < 600 ? ans.status : 502;
      const retry = ans.headers['retry-after'];
      const message = status === 400 && TOO_LONG_RE.test(words) ? `prompt is too long: ${words}` : `${p.name}: ${words}`;
      return sendError(res, status, message, typeof retry === 'string' ? { 'retry-after': retry } : {});
    }
    await this.relay(t, r, ans, res, ctl, touch, stopIdle, key);
  }

  /** The service's answer, as it comes, → Anthropic's events: a stream to Claude Code, or one message when it asked none. */
  private async relay(t: Target, r: ARequest, ans: NetStreamAnswer, res: http.ServerResponse, ctl: AbortController, touch: () => void, stopIdle: () => void, key: string): Promise<void> {
    const collector = r.stream ? null : new MessageCollector();
    const write: Emit = collector
      ? collector.emit
      : (type, data) => {
          if (!res.destroyed) res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
        };
    let ping: NodeJS.Timeout | null = null;
    if (!collector) {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders();
      ping = setInterval(() => write('ping', { type: 'ping' }), this.o.pingMs ?? BRIDGE_PING_MS);
    }
    const out = new AnthropicStream(write, r.model);
    const src = carrySource(t.provider.id, r.model);
    const chat = t.format === 'openai-chat' ? new ChatTranslator(out, src) : null;
    const resp = t.format === 'openai-responses' ? new ResponsesTranslator(out, src) : null;
    const feed = (v: unknown) => (chat ? chat.chunk(v) : resp!.event(v));
    const ct = String(ans.headers['content-type'] ?? '').toLowerCase();
    let failure: { status: number; words: string } | null = null;
    try {
      ans.body.setEncoding('utf8');
      if (ct.includes('json') && !ct.includes('event-stream')) {
        // the service ignored `stream`: one whole answer
        const text = await readAll(ans.body, BRIDGE_BODY_BYTES, touch);
        let v: unknown;
        try {
          v = JSON.parse(text);
        } catch {
          throw new StreamFailure('сервис прислал ответ, который не читается как JSON', 502);
        }
        if (chat) {
          chat.chunk(v);
          chat.done();
        } else if (isObj(v)) resp!.whole(isObj(v.response) ? v.response : v);
      } else {
        const reader = new SseReader((e) => {
          if (e.data === '[DONE]') {
            chat?.done();
            return;
          }
          let v: unknown;
          try {
            v = JSON.parse(e.data);
          } catch {
            // a line of the service's own (a keep-alive word) is not an event; a broken JSON event is a broken answer
            if (/^\s*[[{]/.test(e.data)) throw new StreamFailure('сервис прислал событие, которое не читается как JSON', 502);
            return;
          }
          feed(v);
        });
        for await (const c of ans.body) {
          touch();
          reader.push(typeof c === 'string' ? c : (c as Buffer).toString('utf8'));
        }
        reader.end();
      }
      // the body ended, but the answer did not say its end: cut short — not an answer to run
      if (!(chat ? chat.complete : resp!.complete)) throw new StreamFailure('ответ сервиса оборвался до конца', 502);
      if (chat) chat.end();
      else resp!.end();
    } catch (e) {
      if (e instanceof StreamFailure) failure = { status: e.status, words: e.message };
      else if (e instanceof TooLong) failure = { status: 502, words: e.message };
      else if (ctl.signal.aborted && res.destroyed) failure = null;
      else if (ctl.signal.aborted) failure = { status: 504, words: `${hostOf(t.provider.base_url)} замолчал на ${Math.round((this.o.idleMs ?? BRIDGE_IDLE_MS) / 60000)} мин` };
      else failure = { status: 502, words: `связь с ${hostOf(t.provider.base_url)} оборвалась: ${(e as Error).message}` };
    } finally {
      stopIdle();
      if (ping) clearInterval(ping);
    }
    if (failure) {
      failure.words = withoutKey(failure.words, key);
      this.o.log(`переходник ${t.provider.name}: ${failure.words.slice(0, 300)}`);
    }
    // a prompt longer than the window, said inside the stream: Claude Code compacts on these words too
    const words = (f: { status: number; words: string }) => (f.status === 400 && TOO_LONG_RE.test(f.words) ? `prompt is too long: ${f.words}` : `${t.provider.name}: ${f.words}`);
    if (collector) {
      if (failure) return sendError(res, failure.status, words(failure));
      if (collector.error) return sendError(res, 500, `${t.provider.name}: ${collector.error.message}`);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify(collector.result()));
      return;
    }
    if (failure && !out.ended) out.fail(failure.status, words(failure));
    if (!res.destroyed) res.end();
  }
}
