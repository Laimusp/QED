/**
 * The Antigravity translator in QED's server (T-303, T-417): `http://127.0.0.1:<port>/llm/agy/<sessionId>` is
 * `GOOGLE_GEMINI_BASE_URL` of a board session on Antigravity. When the session runs on a QED provider
 * (`SessionInfo.agy_provider`), `agy` authenticates in-band via ACP `authenticate({ methodId: 'gemini-api-key', _meta: { apiKey: bridgeToken } })`
 * and sends Gemini Developer API requests here (`POST .../v1beta/models/<m>:streamGenerateContent?alt=sse`,
 * `:generateContent`, `:countTokens`).
 *
 * Uses the shared `TokenPoolManager` across all three environments: keys rotate and fail over identically to Claude
 * Code and Codex, real keys never reach `agy`, `scrubPoolKeys` strips all pool secrets, and `sticky` sessions are
 * isolated per key when the pool has ≥ 2 keys.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import type http from 'node:http';
import type { AgyEffort, Provider, ProviderModel, ProxyKind } from '../../../shared/api.js';
import type { Proxy } from '../../voice/proxy.js';
import { agyProviderProblem } from '../agy.js';
import { defaultKeyStore, type KeyStore } from '../keys.js';
import { deepMerge, effectiveSticky, mergeHeaders, withRoute, withSession } from '../launch.js';
import { netStream, NetError, savedProxy, type NetStreamAnswer, type NetStreamRequest } from '../net.js';
import {
  classifyUpstreamError,
  poolSessionId,
  scrubPoolKeys,
  TokenPoolManager,
  type KeyLease,
} from '../pool.js';
import { serviceById } from '../services.js';
import { hostOf, readProviders } from '../store.js';
import type { ServiceInfo } from '../types.js';
import {
  AnthropicStream,
  carrySource,
  effortFor,
  isObj,
  upstreamWords,
  withoutKey,
  type ARequest,
  type Json,
} from './anthropic.js';
import { chatBody, ChatTranslator, StreamFailure, type ChatDialect, type DropField } from './chat.js';
import {
  AnthropicUpstreamParser,
  estimateGeminiTokens,
  GeminiEmitter,
  isTitleGeneratorRequest,
  localTitleFromRequest,
  readGeminiRequest,
  refusedAnthropicField,
  anthropicUpstreamRequest,
  type AnthropicDropField,
} from './gemini.js';
import { acquireOrWait, anthropicAuthHeaders, detectJsonError } from './pool-exec.js';
import { responsesBody, ResponsesTranslator } from './responses.js';
import { SseReader } from './sse.js';

export const AGY_BODY_BYTES = 64 * 1024 * 1024;
export const AGY_IDLE_MS = 10 * 60 * 1000;
const MAX_RETRIES = 3;

const GEMINI_ACTION_RE = /^\/v1(?:beta)?\/models\/([^/:]+):(streamGenerateContent|generateContent|countTokens)$/i;

const OPENAI_DROP_KEYS: Record<DropField, readonly string[]> = {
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

/** Live target of an Antigravity session routed through the bridge. */
export interface AgySessionTarget {
  /** Expected per-session `agyBridgeToken(spec.token)`. */
  token: string;
  /** Active QED provider id (`SessionInfo.agy_provider`); null — session is on Antigravity's Google account. */
  provider: string | null;
  /** Active model id (`SessionInfo.agy_model`). */
  model: string | null;
  /** Active thinking level (`SessionInfo.agy_effort`). */
  effort: AgyEffort | null;
}

export interface AgyBridgeOptions {
  settingsFile: string;
  log: (line: string) => void;
  env?: NodeJS.ProcessEnv;
  /** Shared token pool manager (T-417). When omitted (unit tests), an internal pool is created over `keys`. */
  pool?: TokenPoolManager;
  keys?: KeyStore;
  send?: (r: NetStreamRequest) => Promise<NetStreamAnswer>;
  idleMs?: number;
  /** Resolves an active Antigravity session's bridge token and chosen provider/model/effort. */
  session?: (sessionId: string) => AgySessionTarget | null;
}

function tokenEquals(expected: string, actual: string): boolean {
  if (!expected || !actual) return false;
  const a = createHash('sha256').update(expected, 'utf8').digest();
  const b = createHash('sha256').update(actual, 'utf8').digest();
  return timingSafeEqual(a, b) && expected.length === actual.length;
}

function geminiGrpcStatus(httpStatus: number): string {
  if (httpStatus === 400 || httpStatus === 422) return 'INVALID_ARGUMENT';
  if (httpStatus === 401) return 'UNAUTHENTICATED';
  if (httpStatus === 403) return 'PERMISSION_DENIED';
  if (httpStatus === 404) return 'NOT_FOUND';
  if (httpStatus === 429) return 'RESOURCE_EXHAUSTED';
  if (httpStatus === 503) return 'UNAVAILABLE';
  if (httpStatus === 504) return 'DEADLINE_EXCEEDED';
  return 'INTERNAL';
}

function sendGeminiError(res: http.ServerResponse, status: number, message: string, headers: Record<string, string> = {}): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.statusCode = status;
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify({ error: { code: status, message, status: geminiGrpcStatus(status) } }));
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

async function readText(body: http.IncomingMessage, limit: number, onChunk?: () => void): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of body) {
    onChunk?.();
    const b = typeof c === 'string' ? Buffer.from(c) : (c as Buffer);
    size += b.length;
    if (size > limit) {
      body.destroy();
      break;
    }
    chunks.push(b);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function reqToken(req: http.IncomingMessage): string {
  const g = req.headers['x-goog-api-key'];
  if (typeof g === 'string' && g.trim()) return g.trim();
  const a = req.headers.authorization;
  if (typeof a === 'string') {
    const m = /^Bearer\s+(.+)$/i.exec(a.trim());
    if (m) return m[1].trim();
  }
  try {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    const q = u.searchParams.get('key');
    if (q?.trim()) return q.trim();
  } catch {
    /* ignore */
  }
  return '';
}

function dialectOf(p: Pick<Provider, 'base_url' | 'service'>): ChatDialect {
  const host = hostOf(p.base_url);
  return {
    gemini: p.service === 'gemini' || host === 'generativelanguage.googleapis.com',
    maxField: p.service === 'openai' || host === 'api.openai.com' ? 'max_completion_tokens' : 'max_tokens',
    shortIds: p.service === 'mistral' || /(^|\.)mistral\.ai$/.test(host),
  };
}

function refusedOpenAiField(
  words: string,
  dropped: ReadonlySet<DropField>,
  format: 'openai-chat' | 'openai-responses',
  maxField: ChatDialect['maxField'],
): DropField | 'max_completion_tokens' | null {
  const w = words.toLowerCase();
  if (!/(unsupported|not supported|unknown|unrecognized|not allowed|not permitted|extra (fields|inputs)|does not support|invalid|isn't supported|is not available)/.test(w)) return null;
  if (format === 'openai-chat' && maxField === 'max_tokens' && w.includes('max_completion_tokens') && w.includes('max_tokens')) return 'max_completion_tokens';
  const has = (re: RegExp, f: DropField) => (re.test(w) && !dropped.has(f) ? f : null);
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

interface ResolvedTarget {
  provider: Provider;
  model: ProviderModel | null;
  modelId: string;
  service: ServiceInfo | null;
  effort: AgyEffort | null;
}

export class AgyBridge {
  private readonly pool: TokenPoolManager;
  /** Learned rejected optional fields per `<provider>\0<model>`. */
  private readonly learnedOpenAi = new Map<string, Set<DropField>>();
  private readonly learnedAnthropic = new Map<string, Set<AnthropicDropField>>();
  private readonly longField = new Set<string>();
  private resolver: ((sessionId: string) => AgySessionTarget | null) | null;

  constructor(private readonly o: AgyBridgeOptions) {
    const keys = o.keys ?? defaultKeyStore(o.env);
    this.pool = o.pool ?? new TokenPoolManager({ keys, log: o.log });
    this.resolver = o.session ?? null;
  }

  /** Wires the live session resolver after `App` finishes constructing its session store. */
  setResolver(fn: (sessionId: string) => AgySessionTarget | null): void {
    this.resolver = fn;
  }

  /** Clears cached provider key(s) when a provider's key is edited or the provider is deleted. */
  invalidateKey(providerId?: string): void {
    this.pool.invalidate(providerId);
  }

  private scrub(pid: string, text: string, key: string): string {
    return withoutKey(scrubPoolKeys(text, this.pool.cachedSecrets(pid)), key);
  }

  /** Handles `/llm/agy/<sessionId><rest>`. */
  async handle(sessionId: string, rest: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (req.headers.origin !== undefined) return sendGeminiError(res, 403, 'переходник Antigravity принимает запросы только от agy на этом ПК');
    const method = (req.method ?? 'GET').toUpperCase();
    if (method === 'HEAD') {
      res.statusCode = 200;
      res.end();
      return;
    }
    const target = this.resolver?.(sessionId) ?? null;
    if (!target) return sendGeminiError(res, 404, 'сессия Antigravity не найдена или закрыта');
    const gotToken = reqToken(req);
    if (!tokenEquals(target.token, gotToken)) {
      return sendGeminiError(res, 401, 'неверный токен переходника Antigravity');
    }
    if (method === 'GET' && /^\/v1(?:beta)?\/models\/?$/i.test(rest)) {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ models: [] }));
      return;
    }
    if (method !== 'POST') return sendGeminiError(res, 405, 'только POST');
    const act = GEMINI_ACTION_RE.exec(rest);
    if (!act) return sendGeminiError(res, 404, `переходник Antigravity не знает ${rest}`);
    const action = act[2].toLowerCase();

    const raw = await readBody(req, AGY_BODY_BYTES).catch(() => null);
    if (!raw) return sendGeminiError(res, 413, `запрос больше ${AGY_BODY_BYTES / (1024 * 1024)} МБ или не дошёл`);
    let json: unknown;
    try {
      json = JSON.parse(raw.toString('utf8'));
    } catch {
      return sendGeminiError(res, 400, 'тело запроса не читается как JSON');
    }

    if (action === 'counttokens') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ totalTokens: estimateGeminiTokens(json) }));
      return;
    }

    const stream = action === 'streamgeneratecontent';

    // Short-circuit agy's parallel title-generation request so it never consumes provider tokens or concurrency slots
    if (isTitleGeneratorRequest(json)) {
      const title = localTitleFromRequest(json);
      const chunk: Json = {
        candidates: [{ content: { role: 'model', parts: [{ text: title }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
      };
      res.statusCode = 200;
      if (stream) {
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.end(`data: ${JSON.stringify(chunk)}\n\n`);
      } else {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(JSON.stringify(chunk));
      }
      return;
    }

    const resolved = this.resolveProvider(target);
    if ('problem' in resolved) return sendGeminiError(res, resolved.status, resolved.problem);

    const parsed = readGeminiRequest(json, {
      model: resolved.modelId,
      level: resolved.effort ?? resolved.model?.default_level ?? null,
      stream,
      session: sessionId,
    });
    if (typeof parsed === 'string') return sendGeminiError(res, 400, parsed);

    await this.forward(resolved, parsed, sessionId, res);
  }

  private resolveProvider(target: AgySessionTarget): ResolvedTarget | { problem: string; status: number } {
    if (!target.provider) return { problem: 'провайдер модели для этой сессии Antigravity не выбран', status: 400 };
    const provider = readProviders(this.o.settingsFile).find((p) => p.id === target.provider);
    if (!provider) return { problem: 'провайдера нет в настройках доски → выбери в чате другую модель', status: 404 };
    const why = agyProviderProblem(provider);
    if (why) return { problem: why, status: 400 };
    if (!target.model) return { problem: `${provider.name}: модель не выбрана → выбери модель провайдера`, status: 400 };
    const model = provider.models.find((m) => m.id === target.model) ?? null;
    const service = serviceById(provider.service, this.o.env ?? process.env);
    return { provider, model, modelId: target.model, service, effort: target.effort };
  }

  private buildOpenAi(
    t: ResolvedTarget,
    r: ARequest,
    drop: ReadonlySet<DropField>,
    session: string,
    keyId: string,
  ): { url: string; body: Json; headers: Record<string, string> } {
    const p = t.provider;
    const effort = effortFor(r.level, t.model ? t.model.levels : null);
    let reqCopy = r;
    if (t.model?.output && r.maxTokens && r.maxTokens > t.model.output) reqCopy = { ...r, maxTokens: t.model.output };
    const dialect = dialectOf(p);
    if (this.longField.has(`${p.id}\0${r.model}`)) dialect.maxField = 'max_completion_tokens';
    const src = carrySource(p.id, r.model);
    let body =
      p.format === 'openai-responses'
        ? responsesBody(reqCopy, { effort, drop, src })
        : chatBody(reqCopy, { effort, dialect, drop, src });
    let headers: Record<string, string> = mergeHeaders([p.headers]);
    body = deepMerge(body, withRoute({ ...p.body }, t.model));
    for (const f of drop) for (const k of OPENAI_DROP_KEYS[f]) delete body[k];
    if (dialect.maxField === 'max_completion_tokens' && body.max_tokens !== undefined && p.format === 'openai-chat') {
      body.max_completion_tokens ??= body.max_tokens;
      delete body.max_tokens;
    }
    const sticky = effectiveSticky(p, t.service);
    const effectiveSession = sticky ? poolSessionId(p, session || (sticky.required ? `qed-agy-${p.id}` : ''), keyId) : '';
    if (sticky && effectiveSession) {
      body = deepMerge(body, withSession(sticky.body ?? {}, effectiveSession) as Json);
      headers = mergeHeaders([headers, withSession(sticky.headers ?? {}, effectiveSession) as Record<string, string>]);
    }
    body.stream = true;
    const base = p.base_url.replace(/\/+$/, '');
    return { url: `${base}${p.format === 'openai-responses' ? '/responses' : '/chat/completions'}`, body, headers };
  }

  private async forward(t: ResolvedTarget, r: ARequest, session: string, res: http.ServerResponse): Promise<void> {
    const p = t.provider;
    const fmt = p.format!;
    const learnKey = `${p.id}\0${r.model}`;
    const src = carrySource(p.id, r.model);
    const dropAnthropic = this.learnedAnthropic.get(learnKey) ?? new Set<AnthropicDropField>();
    const dropOpenAi = this.learnedOpenAi.get(learnKey) ?? new Set<DropField>();

    const ctl = new AbortController();
    const idleMs = this.o.idleMs ?? AGY_IDLE_MS;
    let idle: NodeJS.Timeout | null = null;
    const touch = () => {
      if (idle) clearTimeout(idle);
      idle = setTimeout(() => ctl.abort(Object.assign(new Error('silent'), { name: 'AbortError' })), idleMs);
    };
    const stopIdle = () => {
      if (idle) clearTimeout(idle);
      idle = null;
    };
    res.on('close', () => {
      if (!res.writableFinished) ctl.abort();
      stopIdle();
    });

    let proxy: (Proxy & { kind: ProxyKind }) | null;
    try {
      proxy = savedProxy(this.o.settingsFile, p.proxy);
    } catch (e) {
      return sendGeminiError(res, 400, (e as Error).message);
    }
    if (p.proxy && !proxy) {
      return sendGeminiError(res, 400, `${p.name}: включено «через прокси», но прокси не задан → впиши его в настройках, «Сервер и сеть», или выключи прокси у провайдера`);
    }

    const send = this.o.send ?? netStream;
    const tried = new Set<string>();
    let attemptsFast = 0;
    let attemptsServer = 0;
    const startedAt = Date.now();
    let prevKeyId: string | null = null;
    let prevFailStatus: number | undefined;
    let prevFailReason = '';

    for (;;) {
      let pick: Awaited<ReturnType<typeof acquireOrWait>>;
      try {
        pick = await acquireOrWait(this.pool, p, { sessionId: session, exclude: tried, signal: ctl.signal });
      } catch (e) {
        stopIdle();
        this.o.log(`переходник Antigravity ${p.name}: ключ не прочитан: ${(e as Error).message}`);
        return sendGeminiError(res, 500, `${p.name}: ключ не прочитан из хранилища (${(e as Error).message})`);
      }
      if (!pick.ok) {
        stopIdle();
        if (ctl.signal.aborted && res.destroyed) return;
        const hdrs: Record<string, string> = {};
        if (pick.retryAfterMs !== null) hdrs['retry-after'] = String(Math.max(1, Math.ceil(pick.retryAfterMs / 1000)));
        return sendGeminiError(res, pick.status, pick.message, hdrs);
      }
      const lease = pick.lease;
      if (lease.secret.startsWith('sk-ant-')) {
        lease.release();
        stopIdle();
        return sendGeminiError(res, 401, `${p.name}: ключ Anthropic чужому сервису не уходит → проверь ключ провайдера`);
      }
      if (prevKeyId && prevKeyId !== lease.keyId) {
        this.pool.recordSwitch(p.id, prevKeyId, lease.keyId, prevFailStatus, prevFailReason);
      }

      let ans: NetStreamAnswer | null = null;
      let fieldRetryDone = false;

      for (let attempt = 0; ; attempt++) {
        const effSession = poolSessionId(p, session, lease.keyId);
        const up =
          fmt === 'anthropic'
            ? anthropicUpstreamRequest(r, { provider: p, model: t.model, service: t.service, level: r.level, drop: dropAnthropic, src, session: effSession })
            : this.buildOpenAi(t, r, dropOpenAi, session, lease.keyId);
        const authHeaders =
          fmt === 'anthropic'
            ? anthropicAuthHeaders(p, lease.secret)
            : { authorization: `Bearer ${lease.secret}`, accept: 'text/event-stream' };
        touch();
        try {
          ans = await send({ url: up.url, headers: mergeHeaders([up.headers, authHeaders]), body: up.body, proxy, signal: ctl.signal });
        } catch (e) {
          lease.release();
          stopIdle();
          if (ctl.signal.aborted && res.destroyed) return;
          const words = this.scrub(
            p.id,
            e instanceof NetError ? e.message : ctl.signal.aborted ? `${hostOf(p.base_url)} не ответил за ${Math.round(idleMs / 60000)} мин` : (e as Error).message,
            lease.secret,
          );
          this.o.log(`переходник Antigravity ${p.name}: ${words}`);
          return sendGeminiError(res, 502, `${p.name}: ${words}`);
        }
        if (ans.status >= 200 && ans.status < 300) {
          fieldRetryDone = true;
          break;
        }

        const text = await readText(ans.body, 256 * 1024).catch(() => '');
        let ej: unknown = null;
        try {
          ej = JSON.parse(text);
        } catch {
          ej = null;
        }
        const words = this.scrub(p.id, upstreamWords(ej, text), lease.secret) || `ответ ${ans.status}`;
        if ((ans.status === 400 || ans.status === 422) && attempt < MAX_RETRIES) {
          if (fmt === 'anthropic') {
            const f = refusedAnthropicField(words, up.body, dropAnthropic);
            if (f) {
              dropAnthropic.add(f);
              this.learnedAnthropic.set(learnKey, dropAnthropic);
              this.o.log(`переходник Antigravity ${p.name}: ${r.model} не принимает поле «${f}» — дальше без него`);
              continue;
            }
          } else {
            const dialect = dialectOf(p);
            const f = refusedOpenAiField(words, dropOpenAi, fmt, this.longField.has(learnKey) ? 'max_completion_tokens' : dialect.maxField);
            if (f === 'max_completion_tokens') {
              this.longField.add(learnKey);
              this.o.log(`переходник Antigravity ${p.name}: ${r.model} берёт длину ответа полем max_completion_tokens`);
              continue;
            }
            if (f) {
              dropOpenAi.add(f);
              this.learnedOpenAi.set(learnKey, dropOpenAi);
              this.o.log(`переходник Antigravity ${p.name}: ${r.model} не принимает поле «${f}» — дальше без него`);
              continue;
            }
          }
        }
        const cls = classifyUpstreamError({ status: ans.status, words, bodyText: text, json: ej, headers: ans.headers });
        lease.reportFailure(cls, ans.status, words);
        lease.release();

        if (this.pool.canFailover(p, cls, attemptsFast, attemptsServer, startedAt)) {
          tried.add(lease.keyId);
          if (cls.kind === 'server_error') attemptsServer++;
          else attemptsFast++;
          prevKeyId = lease.keyId;
          prevFailStatus = ans.status;
          prevFailReason = cls.reason;
          break;
        }

        stopIdle();
        this.o.log(`переходник Antigravity ${p.name}: ${ans.status} ${words.slice(0, 300)}`);
        const status = ans.status === 422 ? 400 : ans.status >= 400 && ans.status < 600 ? ans.status : 502;
        const retry = ans.headers['retry-after'];
        return sendGeminiError(res, status, `${p.name}: ${words}`, typeof retry === 'string' ? { 'retry-after': retry } : {});
      }

      if (!fieldRetryDone || !ans) continue;

      const relayRes = await this.relay(t, r, ans, res, ctl, touch, stopIdle, lease, src);
      if (relayRes.retry) {
        const cls = relayRes.cls;
        if (this.pool.canFailover(p, cls, attemptsFast, attemptsServer, startedAt)) {
          tried.add(lease.keyId);
          if (cls.kind === 'server_error') attemptsServer++;
          else attemptsFast++;
          prevKeyId = lease.keyId;
          prevFailStatus = relayRes.status;
          prevFailReason = cls.reason;
          continue;
        }
        stopIdle();
        return sendGeminiError(res, relayRes.status, `${p.name}: ${relayRes.words}`);
      }
      return;
    }
  }

  private async relay(
    t: ResolvedTarget,
    r: ARequest,
    ans: NetStreamAnswer,
    res: http.ServerResponse,
    ctl: AbortController,
    touch: () => void,
    stopIdle: () => void,
    lease: KeyLease,
    src: string,
  ): Promise<{ retry: false } | { retry: true; status: number; words: string; cls: ReturnType<typeof classifyUpstreamError> }> {
    const fmt = t.provider.format!;
    const streaming = r.stream;
    let headersWritten = false;
    const writeChunk = (chunk: Json) => {
      if (res.destroyed) return;
      if (!headersWritten) {
        headersWritten = true;
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.flushHeaders();
      }
      res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    };

    const gemini = new GeminiEmitter(streaming ? writeChunk : null);
    const out = fmt !== 'anthropic' ? new AnthropicStream(gemini.emit, r.model) : null;
    const anth = fmt === 'anthropic' ? new AnthropicUpstreamParser(gemini.emit, src) : null;
    const chat = fmt === 'openai-chat' ? new ChatTranslator(out!, src) : null;
    const resp = fmt === 'openai-responses' ? new ResponsesTranslator(out!, src) : null;

    const ct = String(ans.headers['content-type'] ?? '').toLowerCase();
    let failure: { status: number; words: string; json?: unknown } | null = null;
    try {
      ans.body.setEncoding('utf8');
      if (ct.includes('json') && !ct.includes('event-stream')) {
        const text = await readText(ans.body, AGY_BODY_BYTES, touch);
        let v: unknown;
        try {
          v = JSON.parse(text);
        } catch {
          throw new StreamFailure('сервис прислал ответ, который не читается как JSON', 502);
        }
        const inBand = detectJsonError(v, text);
        if (inBand) {
          failure = { status: inBand.status, words: inBand.message, json: inBand.json };
        } else if (anth) anth.whole(v);
        else if (chat) {
          chat.chunk(v);
          chat.done();
        } else if (resp && isObj(v)) resp.whole(isObj(v.response) ? v.response : v);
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
            if (/^\s*[[{]/.test(e.data)) throw new StreamFailure('сервис прислал событие, которое не читается как JSON', 502);
            return;
          }
          if (anth) anth.event(v);
          else if (chat) chat.chunk(v);
          else resp!.event(v);
        });
        for await (const c of ans.body) {
          touch();
          reader.push(typeof c === 'string' ? c : (c as Buffer).toString('utf8'));
        }
        reader.end();
      }
      if (!failure) {
        const complete = anth ? anth.complete : chat ? chat.complete : resp!.complete;
        if (!complete) throw new StreamFailure('ответ сервиса оборвался до конца', 502);
        if (chat) chat.end();
        else if (resp) resp.end();
        else if (!gemini.ended) gemini.finish();
      }
    } catch (e) {
      if (e instanceof StreamFailure) failure = { status: e.status, words: e.message };
      else if (ctl.signal.aborted && res.destroyed) failure = null;
      else if (ctl.signal.aborted) failure = { status: 504, words: `${hostOf(t.provider.base_url)} замолчал на ${Math.round((this.o.idleMs ?? AGY_IDLE_MS) / 60000)} мин` };
      else failure = { status: 502, words: `связь с ${hostOf(t.provider.base_url)} оборвалась: ${(e as Error).message}` };
    }

    if (failure) {
      failure.words = this.scrub(t.provider.id, failure.words, lease.secret);
      const cls = classifyUpstreamError({ status: failure.status, words: failure.words, json: failure.json, headers: ans.headers });
      lease.reportFailure(cls, failure.status, failure.words);
      lease.release();
      if (!headersWritten && cls.failover) {
        ans.body.destroy();
        return { retry: true, status: failure.status, words: failure.words, cls };
      }
      stopIdle();
      this.o.log(`переходник Antigravity ${t.provider.name}: ${failure.words.slice(0, 300)}`);
    } else {
      if (!(ctl.signal.aborted && res.destroyed)) lease.reportSuccess();
      lease.release();
      stopIdle();
    }

    if (!streaming) {
      if (failure) {
        sendGeminiError(res, failure.status, `${t.provider.name}: ${failure.words}`);
        return { retry: false };
      }
      if (gemini.error) {
        sendGeminiError(res, 500, `${t.provider.name}: ${gemini.error.message}`);
        return { retry: false };
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify(gemini.result()));
      return { retry: false };
    }

    if (failure) {
      if (!headersWritten) {
        sendGeminiError(res, failure.status, `${t.provider.name}: ${failure.words}`);
        return { retry: false };
      }
      if (!res.destroyed) {
        // Mid-stream failure after SSE headers sent: emit Gemini in-band SSE error (agy decodes `{"error":…}` in SSE)
        res.write(`data: ${JSON.stringify({ error: { code: failure.status, message: `${t.provider.name}: ${failure.words}`, status: geminiGrpcStatus(failure.status) } })}\n\n`);
      }
    }
    if (!res.destroyed) res.end();
    return { retry: false };
  }
}
