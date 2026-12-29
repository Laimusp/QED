/**
 * Unified local proxy of QED's server (T-139, T-231, T-303, T-417):
 * - `/llm/<provider>/v1/messages` — Claude Code on ALL formats:
 *   - `anthropic`: transparent passthrough (preserves `?beta=true`, `anthropic-beta`, `thinking`, `cache_control`,
 *     supports SOCKS4/5 proxy, per-key `sticky` isolation, pre-stream + in-band SSE error failover via `TokenPoolManager`);
 *   - `openai-chat` / `openai-responses`: translates Anthropic ↔ OpenAI with pool failover & optional-field learning.
 * - `/llm/<provider>/codex/...` — Codex Responses relay (`CodexRelay`), sharing the same `TokenPoolManager`.
 * - `/llm/agy/<sessionId>/...` — Antigravity Gemini translator (`AgyBridge`), sharing the same `TokenPoolManager`.
 *
 * Security: real provider API keys stay strictly inside `TokenPoolManager` on the server; clients send opaque local
 * bridge tokens (`qed bridge-token <pid>` / `agyBridgeToken`), `Origin` is rejected, `sk-ant-*` is never forwarded,
 * and `scrubPoolKeys` strips every key in the pool from errors and logs.
 */
import type http from 'node:http';
import { StringDecoder } from 'node:string_decoder';
import { BRIDGE_UNFIT_SERVICES, ROUTES, type Provider, type ProviderFormat, type ProviderModel } from '../../../shared/api.js';
import { PROVIDER_BRIDGE_UNFIT } from '../../../shared/labels.js';
import type { Proxy } from '../../voice/proxy.js';
import type { ProxyKind } from '../../../shared/api.js';
import { deepMerge, effectiveSticky, mergeHeaders, withRoute, withSession } from '../launch.js';
import { netStream, NetError, savedProxy, type NetStreamAnswer, type NetStreamRequest } from '../net.js';
import {
  classifyUpstreamError,
  poolSessionId,
  scrubPoolKeys,
  type ErrorClassification,
  type KeyLease,
  type TokenPoolManager,
} from '../pool.js';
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
import {
  acquireOrWait,
  anthropicAuthHeaders,
  authenticateBridgeRequest,
  detectInBandSseError,
  detectJsonError,
  findSseBoundary,
  makeDirectLease,
  type BridgeAuthResult,
} from './pool-exec.js';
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
const COUNT_TOKENS_TIMEOUT_MS = 10_000;

export type SendUpstream = (r: NetStreamRequest) => Promise<NetStreamAnswer>;

export interface BridgeOptions {
  settingsFile: string;
  log: (line: string) => void;
  env?: NodeJS.ProcessEnv;
  /** Shared token pool manager across Bridge, CodexRelay, and AgyBridge (T-417). */
  pool?: TokenPoolManager;
  /** tests: the key store for Antigravity's bridge when `pool` is not provided */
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

/** The key or bridge token Claude Code sent: `x-api-key`, else `Authorization: Bearer …`. */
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

/** Query suffix (`?beta=true`) from `req.url`, or `''`. */
function querySuffix(rawUrl: string | undefined): string {
  if (!rawUrl) return '';
  const q = rawUrl.indexOf('?');
  return q >= 0 ? rawUrl.slice(q) : '';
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
  format: ProviderFormat;
}

/** Lightweight passive SSE event watcher for mid-stream error reporting (never alters or delays streamed bytes). */
class MidStreamErrorWatcher {
  private readonly dec = new StringDecoder('utf8');
  private buf = '';
  error: ReturnType<typeof detectInBandSseError> = null;

  push(chunk: Buffer | string): void {
    if (this.error) return;
    const text = typeof chunk === 'string' ? chunk : this.dec.write(chunk);
    if (!text) return;
    this.buf += text;
    // Fast-path: keep scanning complete events without holding large content in memory
    let idx = findSseBoundary(this.buf);
    while (idx >= 0) {
      const ev = this.buf.slice(0, idx);
      this.buf = this.buf.slice(idx);
      const err = detectInBandSseError(ev);
      if (err) {
        this.error = err;
        this.buf = '';
        return;
      }
      idx = findSseBoundary(this.buf);
    }
    if (this.buf.length > 65_536) this.buf = this.buf.slice(-16_384);
  }

  end(): void {
    if (this.error) return;
    const tail = this.dec.end();
    if (tail) this.buf += tail;
    if (this.buf.trim()) {
      const err = detectInBandSseError(this.buf);
      if (err) this.error = err;
    }
    this.buf = '';
  }
}

export class Bridge {
  /** `<provider>\0<model>` → what the service refused */
  private readonly learned = new Map<string, Set<DropField>>();
  private readonly longField = new Set<string>();
  private readonly pool: TokenPoolManager | null;
  /** `/llm/<provider>/codex/…` (T-231): the requests of sessions on Codex, Responses in and out */
  private readonly codex: CodexRelay;
  /** `/llm/agy/<sessionId>/…` (T-303): the requests of sessions on Antigravity, Gemini in/out → any QED provider format */
  readonly agy: AgyBridge;

  constructor(private readonly o: BridgeOptions) {
    this.pool = o.pool ?? null;
    this.codex = new CodexRelay({ settingsFile: o.settingsFile, log: o.log, env: o.env, pool: o.pool, send: o.send, idleMs: o.idleMs });
    this.agy = new AgyBridge({ settingsFile: o.settingsFile, log: o.log, env: o.env, pool: o.pool, keys: o.keys, send: o.send, idleMs: o.idleMs, session: o.agySession });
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
      await this.handleCountTokens(target, isObj(json) ? json : {}, req, res);
      return;
    }
    const auth = await authenticateBridgeRequest({
      pool: this.pool,
      provider: target.provider,
      gotToken: keyOf(req),
      settingsFile: this.o.settingsFile,
      env: this.o.env,
    });
    if (!auth.ok) return sendError(res, auth.status, auth.message);

    if (target.format === 'anthropic') {
      if (!isObj(json) || typeof json.model !== 'string' || !json.model) return sendError(res, 400, 'в запросе нет модели');
      const session = this.extractSession(target, req, json);
      await this.forwardAnthropic(target, json, querySuffix(req.url), auth, session, req, res);
      return;
    }

    const r = readRequest(json);
    if (typeof r === 'string') return sendError(res, 400, r);
    const session = this.extractSession(target, req, json, r.session);
    await this.forwardOpenAi(target as Target & { format: 'openai-chat' | 'openai-responses' }, r, auth, session, req, res);
  }

  private extractSession(target: Target, req: http.IncomingMessage, json: unknown, parsedSession?: string | null): string {
    const qedSession = typeof req.headers['x-qed-session'] === 'string' ? req.headers['x-qed-session'].trim() : '';
    const ccSession = typeof req.headers['x-claude-code-session-id'] === 'string' ? req.headers['x-claude-code-session-id'].trim() : '';
    let metaSession = parsedSession ?? '';
    if (!metaSession && isObj(json) && isObj(json.metadata) && typeof json.metadata.user_id === 'string') {
      try {
        const u = JSON.parse(json.metadata.user_id) as unknown;
        if (isObj(u) && typeof u.session_id === 'string' && u.session_id) metaSession = u.session_id;
      } catch {
        // ignore
      }
    }
    // Prefer the stable QED session id for mandatory sticky services and session-pinned pools
    return (target.service?.sticky?.required || target.provider.pool?.mode === 'session'
      ? qedSession || ccSession
      : ccSession || qedSession) || metaSession || '';
  }

  private async handleCountTokens(target: Target, body: Json, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (target.format === 'anthropic') {
      const got = keyOf(req);
      if (got) {
        const auth = await authenticateBridgeRequest({
          pool: this.pool,
          provider: target.provider,
          gotToken: got,
          settingsFile: this.o.settingsFile,
          env: this.o.env,
        });
        if (auth.ok) {
          let lease: KeyLease | null = null;
          try {
            if (auth.mode === 'pool' && this.pool) {
              const pick = await this.pool.acquire(target.provider, { sessionId: this.extractSession(target, req, body) });
              if (pick.ok) lease = pick.lease;
            } else if (auth.mode === 'direct') {
              lease = makeDirectLease(auth.key);
            }
            if (lease) {
              const proxy = savedProxy(this.o.settingsFile, target.provider.proxy);
              if (!target.provider.proxy || proxy) {
                const ctl = new AbortController();
                const timer = setTimeout(() => ctl.abort(), COUNT_TOKENS_TIMEOUT_MS);
                try {
                  const base = target.provider.base_url.replace(/\/+$/, '');
                  const q = querySuffix(req.url);
                  const headers = this.anthropicHeaders(target, req, lease.secret, '', 'application/json');
                  const ans = await (this.o.send ?? netStream)({
                    url: `${base}/v1/messages/count_tokens${q}`,
                    headers,
                    body,
                    proxy,
                    signal: ctl.signal,
                  });
                  if (ans.status === 200) {
                    const text = await readAll(ans.body, 1024 * 1024);
                    const parsed = JSON.parse(text) as unknown;
                    if (isObj(parsed) && typeof parsed.input_tokens === 'number') {
                      res.statusCode = 200;
                      res.setHeader('Content-Type', 'application/json; charset=utf-8');
                      res.end(text);
                      return;
                    }
                  } else {
                    ans.body.destroy();
                  }
                } finally {
                  clearTimeout(timer);
                }
              }
            }
          } catch {
            // fall through to local estimate on 404/405/501/network errors
          } finally {
            lease?.release();
          }
        }
      }
    }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ input_tokens: estimateTokens(body) }));
  }

  private target(pid: string): Target | { problem: string; status: number } {
    const provider = readProviders(this.o.settingsFile).find((x) => x.id === pid);
    if (!provider) return { problem: 'провайдера нет в настройках доски → выбери в чате другую модель', status: 404 };
    if (!provider.format) return { problem: `${provider.name}: формат не определён → проверь подключение в настройках`, status: 400 };
    if (provider.format !== 'anthropic' && provider.service && BRIDGE_UNFIT_SERVICES.includes(provider.service))
      return { problem: `${provider.name}: ${PROVIDER_BRIDGE_UNFIT}`, status: 400 };
    return { provider, model: null, service: serviceById(provider.service, this.o.env ?? process.env), format: provider.format };
  }

  private scrub(pid: string, text: string, key: string): string {
    const s1 = this.pool ? scrubPoolKeys(text, this.pool.cachedSecrets(pid)) : text;
    return withoutKey(s1, key);
  }

  private anthropicHeaders(t: Target, req: http.IncomingMessage, key: string, effSession: string, accept: string): Record<string, string> {
    const p = t.provider;
    const strict = p.strict || !!t.service?.strict;
    const client: Record<string, string> = {};
    const ver = req.headers['anthropic-version'];
    if (typeof ver === 'string' && ver.trim()) client['anthropic-version'] = ver.trim();
    const beta = req.headers['anthropic-beta'];
    if (!strict && typeof beta === 'string' && beta.trim()) client['anthropic-beta'] = beta.trim();
    const sticky = effectiveSticky(p, t.service);
    const stickyHeaders = sticky && effSession ? (withSession(sticky.headers ?? {}, effSession) as Record<string, string>) : undefined;
    const auth = anthropicAuthHeaders(p, key, accept);
    // Preserve client anthropic-version over default when supplied
    if (client['anthropic-version']) auth['anthropic-version'] = client['anthropic-version'];
    return mergeHeaders([client, p.headers, stickyHeaders, auth]);
  }

  /**
   * Transparent Anthropic passthrough for Claude Code (T-417): preserves full request/response fidelity, applies
   * server-side provider headers/body/route/sticky/SOCKS proxy, and runs `TokenPoolManager` failover on 429/402/401/403-auth/5xx
   * including pre-stream in-band SSE errors (lazy header flush).
   */
  private async forwardAnthropic(
    t: Target,
    rawBody: Json,
    query: string,
    auth: Extract<BridgeAuthResult, { ok: true }>,
    session: string,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const p = t.provider;
    const modelId = String(rawBody.model);
    const model = p.models.find((x) => x.id === modelId) ?? null;
    const wantStream = rawBody.stream === true;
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
    if (p.proxy && !proxy) {
      return sendError(res, 400, `${p.name}: включено «через прокси», но прокси не задан → впиши его в настройках, «Сервер и сеть», или выключи прокси у провайдера`);
    }

    const send = this.o.send ?? netStream;
    const base = p.base_url.replace(/\/+$/, '');
    const url = `${base}/v1/messages${query}`;
    const sticky = effectiveSticky(p, t.service);
    const tried = new Set<string>();
    let attemptsFast = 0;
    let attemptsServer = 0;
    const startedAt = Date.now();
    let prevKeyId: string | null = null;
    let prevFailStatus: number | undefined;
    let prevFailReason = '';

    for (;;) {
      let lease: KeyLease;
      if (auth.mode === 'pool' && this.pool) {
        const pick = await acquireOrWait(this.pool, p, { sessionId: session, exclude: tried, signal: ctl.signal });
        if (!pick.ok) {
          stopIdle();
          if (ctl.signal.aborted && res.destroyed) return;
          const hdrs: Record<string, string> = {};
          if (pick.retryAfterMs !== null) hdrs['retry-after'] = String(Math.max(1, Math.ceil(pick.retryAfterMs / 1000)));
          return sendError(res, pick.status, pick.message, hdrs);
        }
        lease = pick.lease;
        if (prevKeyId && prevKeyId !== lease.keyId) {
          this.pool.recordSwitch(p.id, prevKeyId, lease.keyId, prevFailStatus, prevFailReason);
        }
      } else {
        lease = makeDirectLease(auth.mode === 'direct' ? auth.key : '');
      }

      const effSession = sticky
        ? poolSessionId(p, session || (sticky.required ? `qed-bridge-${p.id}` : ''), lease.keyId)
        : '';
      let upBody = deepMerge(rawBody, withRoute({ ...p.body }, model));
      if (sticky && effSession && sticky.body) {
        upBody = deepMerge(upBody, withSession(sticky.body, effSession) as Json);
      }
      const headers = this.anthropicHeaders(t, req, lease.secret, effSession, wantStream ? 'text/event-stream' : 'application/json');

      let ans: NetStreamAnswer;
      touch();
      try {
        ans = await send({ url, headers, body: upBody, proxy, signal: ctl.signal });
      } catch (e) {
        lease.release();
        stopIdle();
        if (ctl.signal.aborted && res.destroyed) return;
        const words = this.scrub(
          p.id,
          e instanceof NetError ? e.message : ctl.signal.aborted ? `${hostOf(p.base_url)} не ответил за ${Math.round(idleMs / 60000)} мин` : (e as Error).message,
          lease.secret,
        );
        this.o.log(`переходник ${p.name}: ${words}`);
        return sendError(res, 502, `${p.name}: ${words}`);
      }

      if (ans.status < 200 || ans.status >= 300) {
        const text = await readAll(ans.body, 256 * 1024).catch(() => '');
        let ej: unknown = null;
        try {
          ej = JSON.parse(text);
        } catch {
          ej = null;
        }
        const words = this.scrub(p.id, upstreamWords(ej, text), lease.secret) || `ответ ${ans.status}`;
        const cls = classifyUpstreamError({ status: ans.status, words, bodyText: text, json: ej, headers: ans.headers });
        lease.reportFailure(cls, ans.status, words);
        lease.release();

        if (auth.mode === 'pool' && this.pool && this.pool.canFailover(p, cls, attemptsFast, attemptsServer, startedAt)) {
          tried.add(lease.keyId);
          if (cls.kind === 'server_error') attemptsServer++;
          else attemptsFast++;
          prevKeyId = lease.keyId;
          prevFailStatus = ans.status;
          prevFailReason = cls.reason;
          continue;
        }

        stopIdle();
        this.o.log(`переходник ${p.name}: ${ans.status} ${words.slice(0, 300)}`);
        const status = ans.status === 422 ? 400 : ans.status >= 400 && ans.status < 600 ? ans.status : 502;
        const retry = ans.headers['retry-after'];
        const message = status === 400 && TOO_LONG_RE.test(words) ? `prompt is too long: ${words}` : `${p.name}: ${words}`;
        return sendError(res, status, message, typeof retry === 'string' ? { 'retry-after': retry } : {});
      }

      // 2xx response — stream with lazy headers (buffer until first complete SSE event so in-band errors can failover!)
      const ct = String(ans.headers['content-type'] ?? '').toLowerCase();
      const isSse = wantStream && (!ct.includes('json') || ct.includes('event-stream'));

      if (!isSse) {
        let text: string;
        try {
          text = await readAll(ans.body, BRIDGE_BODY_BYTES, touch);
        } catch (e) {
          lease.release();
          stopIdle();
          if (ctl.signal.aborted && res.destroyed) return;
          const words = this.scrub(p.id, (e as Error).message, lease.secret);
          this.o.log(`переходник ${p.name}: ${words}`);
          return sendError(res, 502, `${p.name}: ${words}`);
        }
        let parsed: unknown = null;
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = null;
        }
        const inBand = detectJsonError(parsed, text);
        if (inBand) {
          const words = this.scrub(p.id, inBand.message, lease.secret);
          const cls = classifyUpstreamError({ status: inBand.status, words, bodyText: text, json: inBand.json, headers: ans.headers });
          lease.reportFailure(cls, inBand.status, words);
          lease.release();
          if (auth.mode === 'pool' && this.pool && this.pool.canFailover(p, cls, attemptsFast, attemptsServer, startedAt)) {
            tried.add(lease.keyId);
            if (cls.kind === 'server_error') attemptsServer++;
            else attemptsFast++;
            prevKeyId = lease.keyId;
            prevFailStatus = inBand.status;
            prevFailReason = cls.reason;
            continue;
          }
          stopIdle();
          return sendError(res, inBand.status, `${p.name}: ${words}`);
        }
        lease.reportSuccess();
        lease.release();
        stopIdle();
        res.statusCode = ans.status;
        res.setHeader('Content-Type', String(ans.headers['content-type'] ?? 'application/json; charset=utf-8'));
        res.end(text);
        return;
      }

      // Streaming SSE passthrough with lazy header flush
      const result = await this.streamAnthropicSse(t, ans, res, ctl, touch, stopIdle, lease, auth.mode === 'pool');
      if (result.retry) {
        const cls = result.cls;
        if (auth.mode === 'pool' && this.pool && this.pool.canFailover(p, cls, attemptsFast, attemptsServer, startedAt)) {
          tried.add(lease.keyId);
          if (cls.kind === 'server_error') attemptsServer++;
          else attemptsFast++;
          prevKeyId = lease.keyId;
          prevFailStatus = result.status;
          prevFailReason = cls.reason;
          continue;
        }
        stopIdle();
        const message = result.status === 400 && TOO_LONG_RE.test(result.words) ? `prompt is too long: ${result.words}` : `${p.name}: ${result.words}`;
        return sendError(res, result.status, message);
      }
      return;
    }
  }

  private async streamAnthropicSse(
    t: Target,
    ans: NetStreamAnswer,
    res: http.ServerResponse,
    ctl: AbortController,
    touch: () => void,
    stopIdle: () => void,
    lease: KeyLease,
    canRetry: boolean,
  ): Promise<{ retry: false } | { retry: true; status: number; words: string; cls: ReturnType<typeof classifyUpstreamError> }> {
    let headersWritten = false;
    let initStr = '';
    const initChunks: Buffer[] = [];
    const initDec = new StringDecoder('utf8');
    const watcher = new MidStreamErrorWatcher();

    const flushInitial = () => {
      if (headersWritten) return;
      headersWritten = true;
      res.statusCode = ans.status;
      res.setHeader('Content-Type', String(ans.headers['content-type'] ?? 'text/event-stream; charset=utf-8'));
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders();
      for (const b of initChunks) {
        if (!res.destroyed) res.write(b);
      }
      initChunks.length = 0;
    };

    try {
      for await (const rawChunk of ans.body) {
        touch();
        const buf = typeof rawChunk === 'string' ? Buffer.from(rawChunk, 'utf8') : (rawChunk as Buffer);
        if (!headersWritten) {
          initChunks.push(buf);
          initStr += initDec.write(buf);
          const boundary = findSseBoundary(initStr);
          if (boundary >= 0) {
            const firstEv = initStr.slice(0, boundary);
            const inBand = detectInBandSseError(firstEv);
            if (inBand) {
              ans.body.destroy();
              const words = this.scrub(t.provider.id, inBand.message, lease.secret);
              const cls = classifyUpstreamError({ status: inBand.status, words, json: inBand.json, headers: ans.headers });
              lease.reportFailure(cls, inBand.status, words);
              lease.release();
              if (canRetry) return { retry: true, status: inBand.status, words, cls };
              stopIdle();
              sendError(res, inBand.status, `${t.provider.name}: ${words}`);
              return { retry: false };
            }
            // Healthy first event → flush headers and forward initial + trailing bytes
            flushInitial();
            const rest = initStr.slice(boundary);
            if (rest) watcher.push(rest);
            initStr = '';
          } else if (initStr.length > 65_536) {
            // Very large first event without error — flush now so we don't buffer huge payloads
            flushInitial();
            watcher.push(initStr);
            initStr = '';
          }
        } else {
          if (res.destroyed) break;
          res.write(buf);
          watcher.push(buf);
        }
      }

      if (!headersWritten) {
        initStr += initDec.end();
        if (initStr.trim()) {
          const inBand = detectInBandSseError(initStr);
          if (inBand) {
            const words = this.scrub(t.provider.id, inBand.message, lease.secret);
            const cls = classifyUpstreamError({ status: inBand.status, words, json: inBand.json, headers: ans.headers });
            lease.reportFailure(cls, inBand.status, words);
            lease.release();
            if (canRetry) return { retry: true, status: inBand.status, words, cls };
            stopIdle();
            sendError(res, inBand.status, `${t.provider.name}: ${words}`);
            return { retry: false };
          }
        }
        flushInitial();
      } else {
        watcher.end();
      }

      if (watcher.error) {
        const words = this.scrub(t.provider.id, watcher.error.message, lease.secret);
        const cls = classifyUpstreamError({ status: watcher.error.status, words, json: watcher.error.json, headers: ans.headers });
        lease.reportFailure(cls, watcher.error.status, words);
        this.o.log(`переходник ${t.provider.name}: ошибка в потоке ${watcher.error.status} ${words.slice(0, 300)}`);
      } else if (!(ctl.signal.aborted && res.destroyed)) {
        lease.reportSuccess();
      }
    } catch (e) {
      if (!(ctl.signal.aborted && res.destroyed)) {
        const words = this.scrub(
          t.provider.id,
          ctl.signal.aborted ? `${hostOf(t.provider.base_url)} замолчал на ${Math.round((this.o.idleMs ?? BRIDGE_IDLE_MS) / 60000)} мин` : (e as Error).message,
          lease.secret,
        );
        this.o.log(`переходник ${t.provider.name}: ${words}`);
        if (!headersWritten) {
          stopIdle();
          lease.release();
          sendError(res, ctl.signal.aborted ? 504 : 502, `${t.provider.name}: ${words}`);
          return { retry: false };
        }
      }
    } finally {
      lease.release();
      stopIdle();
    }
    if (!res.destroyed) res.end();
    return { retry: false };
  }

  private buildOpenAi(
    t: Target & { format: 'openai-chat' | 'openai-responses' },
    r: ARequest,
    drop: ReadonlySet<DropField>,
    session: string,
    keyId: string,
  ): { url: string; body: Json; headers: Record<string, string> } {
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
    const effectiveSession = sticky ? poolSessionId(p, session || (sticky.required ? `qed-bridge-${p.id}` : ''), keyId) : '';
    if (sticky && effectiveSession) {
      body = deepMerge(body, withSession(sticky.body ?? {}, effectiveSession) as Json);
      headers = mergeHeaders([headers, withSession(sticky.headers ?? {}, effectiveSession) as Record<string, string>]);
    }
    // the request stays a stream whatever the person's own fields say: the translator reads a stream
    body.stream = true;
    const base = p.base_url.replace(/\/+$/, '');
    return { url: `${base}${t.format === 'openai-responses' ? '/responses' : '/chat/completions'}`, body, headers };
  }

  private async forwardOpenAi(
    t: Target & { format: 'openai-chat' | 'openai-responses' },
    r: ARequest,
    auth: Extract<BridgeAuthResult, { ok: true }>,
    session: string,
    _req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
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

    const tried = new Set<string>();
    let attemptsFast = 0;
    let attemptsServer = 0;
    const startedAt = Date.now();
    let prevKeyId: string | null = null;
    let prevFailStatus: number | undefined;
    let prevFailReason = '';

    for (;;) {
      let lease: KeyLease;
      if (auth.mode === 'pool' && this.pool) {
        const pick = await acquireOrWait(this.pool, p, { sessionId: session, exclude: tried, signal: ctl.signal });
        if (!pick.ok) {
          stopIdle();
          if (ctl.signal.aborted && res.destroyed) return;
          const hdrs: Record<string, string> = {};
          if (pick.retryAfterMs !== null) hdrs['retry-after'] = String(Math.max(1, Math.ceil(pick.retryAfterMs / 1000)));
          return sendError(res, pick.status, pick.message, hdrs);
        }
        lease = pick.lease;
        if (prevKeyId && prevKeyId !== lease.keyId) {
          this.pool.recordSwitch(p.id, prevKeyId, lease.keyId, prevFailStatus, prevFailReason);
        }
      } else {
        lease = makeDirectLease(auth.mode === 'direct' ? auth.key : '');
      }

      let ans: NetStreamAnswer | null = null;
      let fieldRetryDone = false;
      for (let attempt = 0; ; attempt++) {
        const up = this.buildOpenAi(t, r, drop, session, lease.keyId);
        touch();
        try {
          ans = await send({ url: up.url, headers: mergeHeaders([up.headers, { authorization: `Bearer ${lease.secret}`, accept: 'text/event-stream' }]), body: up.body, proxy, signal: ctl.signal });
        } catch (e) {
          lease.release();
          stopIdle();
          if (ctl.signal.aborted && res.destroyed) return;
          const words = this.scrub(
            p.id,
            e instanceof NetError ? e.message : ctl.signal.aborted ? `${hostOf(p.base_url)} не ответил за ${Math.round(idleMs / 60000)} мин` : (e as Error).message,
            lease.secret,
          );
          this.o.log(`переходник ${p.name}: ${words}`);
          return sendError(res, 502, `${p.name}: ${words}`);
        }
        if (ans.status >= 200 && ans.status < 300) {
          fieldRetryDone = true;
          break;
        }
        const text = await readAll(ans.body, 256 * 1024).catch(() => '');
        let ej: unknown = null;
        try {
          ej = JSON.parse(text);
        } catch {
          ej = null;
        }
        const words = this.scrub(p.id, upstreamWords(ej, text), lease.secret) || `ответ ${ans.status}`;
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
        const cls = classifyUpstreamError({ status: ans.status, words, bodyText: text, json: ej, headers: ans.headers });
        lease.reportFailure(cls, ans.status, words);
        lease.release();

        if (auth.mode === 'pool' && this.pool && this.pool.canFailover(p, cls, attemptsFast, attemptsServer, startedAt)) {
          tried.add(lease.keyId);
          if (cls.kind === 'server_error') attemptsServer++;
          else attemptsFast++;
          prevKeyId = lease.keyId;
          prevFailStatus = ans.status;
          prevFailReason = cls.reason;
          break;
        }

        stopIdle();
        this.o.log(`переходник ${p.name}: ${ans.status} ${words.slice(0, 300)}`);
        const status = ans.status === 422 ? 400 : ans.status >= 400 && ans.status < 600 ? ans.status : 502;
        const retry = ans.headers['retry-after'];
        const message = status === 400 && TOO_LONG_RE.test(words) ? `prompt is too long: ${words}` : `${p.name}: ${words}`;
        return sendError(res, status, message, typeof retry === 'string' ? { 'retry-after': retry } : {});
      }

      if (!fieldRetryDone || !ans) continue;

      const relayRes = await this.relayOpenAi(
        t,
        r,
        ans,
        res,
        ctl,
        touch,
        stopIdle,
        lease,
        (cls) => auth.mode === 'pool' && !!this.pool && this.pool.canFailover(p, cls, attemptsFast, attemptsServer, startedAt),
      );
      if (relayRes.retry) {
        const cls = relayRes.cls;
        tried.add(lease.keyId);
        if (cls.kind === 'server_error') attemptsServer++;
        else attemptsFast++;
        prevKeyId = lease.keyId;
        prevFailStatus = relayRes.status;
        prevFailReason = cls.reason;
        continue;
      }
      return;
    }
  }

  /** The service's answer, as it comes, → Anthropic's events: lazy SSE headers allow pre-stream failover on in-band SSE errors. */
  private async relayOpenAi(
    t: Target & { format: 'openai-chat' | 'openai-responses' },
    r: ARequest,
    ans: NetStreamAnswer,
    res: http.ServerResponse,
    ctl: AbortController,
    touch: () => void,
    stopIdle: () => void,
    lease: KeyLease,
    canFailover: (cls: ErrorClassification) => boolean,
  ): Promise<{ retry: false } | { retry: true; status: number; words: string; cls: ErrorClassification }> {
    const collector = r.stream ? null : new MessageCollector();
    let headersWritten = false;
    let ping: NodeJS.Timeout | null = null;
    const ensureHeaders = () => {
      if (collector || headersWritten) return;
      headersWritten = true;
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders();
      ping = setInterval(() => {
        if (!res.destroyed) res.write('event: ping\ndata: {"type":"ping"}\n\n');
      }, this.o.pingMs ?? BRIDGE_PING_MS);
    };
    const write: Emit = collector
      ? collector.emit
      : (type, data) => {
          ensureHeaders();
          if (!res.destroyed) res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
        };
    const out = new AnthropicStream(write, r.model);
    const src = carrySource(t.provider.id, r.model);
    const chat = t.format === 'openai-chat' ? new ChatTranslator(out, src) : null;
    const resp = t.format === 'openai-responses' ? new ResponsesTranslator(out, src) : null;
    const feed = (v: unknown) => (chat ? chat.chunk(v) : resp!.event(v));
    const ct = String(ans.headers['content-type'] ?? '').toLowerCase();
    let failure: { status: number; words: string; json?: unknown } | null = null;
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
        const inBand = detectJsonError(v, text);
        if (inBand) {
          failure = { status: inBand.status, words: inBand.message, json: inBand.json };
        } else if (chat) {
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
      if (!failure) {
        // the body ended, but the answer did not say its end: cut short — not an answer to run
        if (!(chat ? chat.complete : resp!.complete)) throw new StreamFailure('ответ сервиса оборвался до конца', 502);
        if (chat) chat.end();
        else resp!.end();
      }
    } catch (e) {
      if (e instanceof StreamFailure) failure = { status: e.status, words: e.message };
      else if (e instanceof TooLong) failure = { status: 502, words: e.message };
      else if (ctl.signal.aborted && res.destroyed) failure = null;
      else if (ctl.signal.aborted) failure = { status: 504, words: `${hostOf(t.provider.base_url)} замолчал на ${Math.round((this.o.idleMs ?? BRIDGE_IDLE_MS) / 60000)} мин` };
      else failure = { status: 502, words: `связь с ${hostOf(t.provider.base_url)} оборвалась: ${(e as Error).message}` };
    } finally {
      if (ping) clearInterval(ping);
    }

    if (failure) {
      failure.words = this.scrub(t.provider.id, failure.words, lease.secret);
      const cls = classifyUpstreamError({ status: failure.status, words: failure.words, json: failure.json, headers: ans.headers });
      lease.reportFailure(cls, failure.status, failure.words);
      lease.release();
      // Pre-stream failover if nothing has been sent to the client yet and another key can handle it
      if (!headersWritten && canFailover(cls)) {
        ans.body.destroy();
        return { retry: true, status: failure.status, words: failure.words, cls };
      }
      stopIdle();
      this.o.log(`переходник ${t.provider.name}: ${failure.words.slice(0, 300)}`);
    } else {
      if (!(ctl.signal.aborted && res.destroyed)) lease.reportSuccess();
      lease.release();
      stopIdle();
    }

    // a prompt longer than the window, said inside the stream: Claude Code compacts on these words too
    const words = (f: { status: number; words: string }) => (f.status === 400 && TOO_LONG_RE.test(f.words) ? `prompt is too long: ${f.words}` : `${t.provider.name}: ${f.words}`);
    if (collector) {
      if (failure) {
        sendError(res, failure.status, words(failure));
        return { retry: false };
      }
      if (collector.error) {
        sendError(res, 500, `${t.provider.name}: ${collector.error.message}`);
        return { retry: false };
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify(collector.result()));
      return { retry: false };
    }
    if (failure && !out.ended) {
      if (!headersWritten && (failure.status === 401 || failure.status === 402 || failure.status === 403 || failure.status === 429)) {
        sendError(res, failure.status, words(failure));
      } else {
        out.fail(failure.status, words(failure));
      }
    }
    if (!res.destroyed) res.end();
    return { retry: false };
  }
}
