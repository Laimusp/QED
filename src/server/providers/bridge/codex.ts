/**
 * The relay of board sessions on Codex (T-231, T-417, providers/codex.ts): `http://127.0.0.1:<port>/llm/<provider>/codex`
 * is the `base_url` of the provider in the session's app-server. Codex posts `…/codex/responses` in the Responses format
 * and authenticates with the opaque local bridge token (`qed bridge-token <id>`). The relay picks an API key from the
 * shared `TokenPoolManager`, adds suppliers/sticky/custom fields/proxy, retries rejected optional fields (400/422), and
 * performs pre-stream failover (including lazy-header in-band SSE error detection) on 429/402/401/403-auth/5xx.
 */
import type http from 'node:http';
import { StringDecoder } from 'node:string_decoder';
import type { Provider, ProviderModel, ProxyKind } from '../../../shared/api.js';
import type { Proxy } from '../../voice/proxy.js';
import { codexProblem, responsesRoot, thinkLevelOf } from '../codex.js';
import { deepMerge, effectiveSticky, mergeHeaders, withRoute, withSession } from '../launch.js';
import { netStream, NetError, savedProxy, type NetStreamAnswer, type NetStreamRequest } from '../net.js';
import {
  classifyUpstreamError,
  poolSessionId,
  scrubPoolKeys,
  type KeyLease,
  type TokenPoolManager,
} from '../pool.js';
import { serviceById } from '../services.js';
import { hostOf, readProviders } from '../store.js';
import type { ServiceInfo } from '../types.js';
import { effortFor, isObj, upstreamWords, withoutKey, type Json } from './anthropic.js';
import {
  acquireOrWait,
  authenticateBridgeRequest,
  detectInBandSseError,
  makeDirectLease,
  type BridgeAuthResult,
  type InBandError,
} from './pool-exec.js';

/** A request of Codex: its whole history and its tools — up to tens of MB with pictures. */
export const CODEX_BODY_BYTES = 64 * 1024 * 1024;
/** No byte from the service this long — the answer ends (Codex retries a cut stream itself). */
export const CODEX_IDLE_MS = 10 * 60 * 1000;
const MAX_RETRIES = 3;
/** Conservative UTF-8 bytes per token used only when a session's very first request triggers `web_search_call` (T-323). */
const DEFAULT_BYTES_PER_TOKEN = 3.5;
const USAGE_BASE_MAX = 500;
const MODEL_BPT_MAX = 200;

export interface UsageBaseline {
  reqBytes: number;
  inputTokens: number;
}

export interface WebSearchUsageFix {
  rawInput: number;
  fixedInput: number;
}

/**
 * Estimates UTF-8 request size excluding base64 `data:` media blobs so screenshots do not skew token ratios (T-323).
 */
export function requestContentBytes(body: Json): number {
  const text = JSON.stringify(body, (_k, v: unknown) => (typeof v === 'string' && v.startsWith('data:') && v.length > 256 ? '<data>' : v));
  return Buffer.byteLength(text, 'utf8');
}

/**
 * Guards Codex from false auto-compaction when a provider (e.g. Ollama Cloud) sums internal step input tokens during
 * server-side `web_search_call` (T-323). Mutates `usage` in place only when `usage.input_tokens` jumps abnormally above
 * the expected single-step prompt size; returns the rewrite summary or null when untouched.
 */
export function adjustWebSearchUsage(usage: Json, reqBytes: number, prev: UsageBaseline | null, bytesPerToken = DEFAULT_BYTES_PER_TOKEN): WebSearchUsageFix | null {
  const rawInput = usage.input_tokens;
  if (typeof rawInput !== 'number' || !Number.isFinite(rawInput) || rawInput <= 0 || reqBytes <= 0) return null;
  let expected: number;
  let threshold: number;
  if (prev && prev.reqBytes > 0 && prev.inputTokens > 0) {
    expected = Math.max(1, Math.round(prev.inputTokens * (reqBytes / prev.reqBytes)));
    threshold = Math.max(Math.round(expected * 1.35), expected + 200);
  } else {
    const bpt = Number.isFinite(bytesPerToken) && bytesPerToken >= 1 && bytesPerToken <= 16 ? bytesPerToken : DEFAULT_BYTES_PER_TOKEN;
    expected = Math.max(1, Math.round(reqBytes / bpt));
    threshold = Math.max(Math.round(expected * 1.5), expected + 1_000);
  }
  if (rawInput <= threshold) return null;
  const fixedInput = expected;
  usage.input_tokens = fixedInput;
  if (isObj(usage.input_tokens_details) && typeof usage.input_tokens_details.cached_tokens === 'number' && Number.isFinite(usage.input_tokens_details.cached_tokens)) {
    usage.input_tokens_details.cached_tokens = Math.min(fixedInput, Math.max(0, Math.round(usage.input_tokens_details.cached_tokens * (fixedInput / rawInput))));
  }
  if (typeof usage.total_tokens === 'number' && Number.isFinite(usage.total_tokens)) {
    const outTok = typeof usage.output_tokens === 'number' && Number.isFinite(usage.output_tokens) && usage.output_tokens >= 0 ? usage.output_tokens : 0;
    usage.total_tokens = fixedInput + outTok;
  }
  return { rawInput, fixedInput };
}

export interface CodexSseFilterOptions {
  reqBytes: number;
  prev: UsageBaseline | null;
  bytesPerToken: number;
  onCleanUsage?: (inputTokens: number) => void;
  onFixed?: (fix: WebSearchUsageFix) => void;
  /** Called for each complete SSE event (used for lazy-header pre-stream failover & mid-stream error reporting). */
  onEvent?: (rawEvent: string, err: InBandError | null) => boolean | void;
}

/**
 * Streaming SSE passthrough filter for Responses streams (T-323, T-417): every non-terminal event and every normal stream goes
 * through verbatim with zero extra latency; only a `response.completed` / `response.incomplete` event after
 * `web_search_call` whose `usage.input_tokens` spiked is rewritten. Also reports in-band `error` / `response.failed` events.
 */
export class CodexSseFilter {
  private readonly dec = new StringDecoder('utf8');
  private buf = '';
  private lineStart = 0;
  private scanPos = 0;
  private sawWebSearch = false;
  abortedByEvent = false;

  constructor(private readonly o: CodexSseFilterOptions) {}

  push(chunk: Buffer | string): string {
    const add = typeof chunk === 'string' ? chunk : this.dec.write(chunk);
    if (!add) return '';
    this.buf += add;
    let out = '';
    for (let i = this.scanPos; i < this.buf.length; i++) {
      const c = this.buf.charCodeAt(i);
      if (c !== 10 && c !== 13) continue;
      if (c === 13 && i + 1 === this.buf.length) {
        this.scanPos = i;
        return out;
      }
      const lineLen = i - this.lineStart;
      const nextStart = c === 13 && this.buf.charCodeAt(i + 1) === 10 ? i + 2 : i + 1;
      if (lineLen === 0) {
        const piece = this.processEvent(this.buf.slice(0, nextStart));
        this.buf = this.buf.slice(nextStart);
        this.lineStart = 0;
        if (this.abortedByEvent) {
          this.scanPos = 0;
          return out;
        }
        out += piece;
        i = -1;
        continue;
      }
      this.lineStart = nextStart;
      i = nextStart - 1;
    }
    this.scanPos = this.buf.length;
    return out;
  }

  end(): string {
    if (this.abortedByEvent) return '';
    const tail = this.dec.end();
    let out = tail ? this.push(tail) : '';
    if (!this.abortedByEvent && this.buf.length) {
      out += this.processEvent(this.buf);
      this.buf = '';
      this.lineStart = 0;
      this.scanPos = 0;
    }
    return out;
  }

  private processEvent(raw: string): string {
    const err = this.o.onEvent ? detectInBandSseError(raw) : null;
    if (this.o.onEvent) {
      const stop = this.o.onEvent(raw, err);
      if (stop === true) {
        this.abortedByEvent = true;
        return '';
      }
    }
    const eol = raw.includes('\r\n') ? '\r\n' : '\n';
    const hasBlank = raw.endsWith(`${eol}${eol}`);
    const hasTailEol = !hasBlank && raw.endsWith(eol);
    const body = hasBlank ? raw.slice(0, -eol.length * 2) : hasTailEol ? raw.slice(0, -eol.length) : raw;
    const lines = body.split(/\r\n|\n|\r/);
    let eventName: string | null = null;
    const dataLines: string[] = [];
    const headerLines: string[] = [];
    for (const line of lines) {
      if (line === '') continue;
      if (line.startsWith(':')) {
        headerLines.push(line);
        continue;
      }
      const at = line.indexOf(':');
      const field = at < 0 ? line : line.slice(0, at);
      let value = at < 0 ? '' : line.slice(at + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'event') {
        eventName = value;
        headerLines.push(line);
      } else if (field === 'data') {
        dataLines.push(value);
      } else {
        headerLines.push(line);
      }
    }
    if (eventName?.startsWith('response.web_search_call.')) {
      this.sawWebSearch = true;
      return raw;
    }
    if (!dataLines.length) return raw;
    if (eventName && eventName !== 'response.output_item.added' && eventName !== 'response.output_item.done' && eventName !== 'response.completed' && eventName !== 'response.incomplete') {
      return raw;
    }
    const dataStr = dataLines.join('\n');
    if (dataStr === '[DONE]') return raw;
    let parsed: unknown;
    try {
      parsed = JSON.parse(dataStr);
    } catch {
      return raw;
    }
    if (!isObj(parsed)) return raw;
    const type = typeof parsed.type === 'string' && parsed.type ? parsed.type : (eventName ?? '');
    if (type.startsWith('response.web_search_call.')) {
      this.sawWebSearch = true;
      return raw;
    }
    if ((type === 'response.output_item.added' || type === 'response.output_item.done') && isObj(parsed.item) && parsed.item.type === 'web_search_call') {
      this.sawWebSearch = true;
      return raw;
    }
    if (type !== 'response.completed' && type !== 'response.incomplete') return raw;
    if (!isObj(parsed.response)) return raw;
    if (Array.isArray(parsed.response.output) && parsed.response.output.some((it) => isObj(it) && it.type === 'web_search_call')) {
      this.sawWebSearch = true;
    }
    const usage = parsed.response.usage;
    if (!isObj(usage) || typeof usage.input_tokens !== 'number' || !Number.isFinite(usage.input_tokens) || usage.input_tokens <= 0) return raw;
    if (!this.sawWebSearch) {
      this.o.onCleanUsage?.(usage.input_tokens);
      return raw;
    }
    const fix = adjustWebSearchUsage(usage, this.o.reqBytes, this.o.prev, this.o.bytesPerToken);
    if (!fix) return raw;
    this.o.onFixed?.(fix);
    const suffix = hasBlank ? `${eol}${eol}` : hasTailEol ? eol : '';
    return [...headerLines, `data: ${JSON.stringify(parsed)}`].join(eol) + suffix;
  }
}

/**
 * Fields of Codex's body a service may not take: each one a refusal names is left out. Not `model`, `input`, `tools`,
 * `stream`, `store` (without `store: false` a service of OpenAI's would keep the conversation), and not words common
 * in refusals (`text`, `user`).
 */
const OPTIONAL_FIELDS = ['client_metadata', 'prompt_cache_key', 'prompt_cache_retention', 'include', 'parallel_tool_calls', 'reasoning', 'service_tier', 'tool_choice', 'safety_identifier', 'temperature', 'top_p', 'max_output_tokens'] as const;
const REFUSAL_RE = /(unsupported|not supported|unknown|unrecognized|not allowed|not permitted|extra (fields|inputs)|does not support|invalid|isn't supported|is not available)/i;

/** The field of `body` a refusal of the service names as one it does not take; null — none (the refusal goes to Codex). */
export function refusedCodexField(words: string, body: Json, dropped: ReadonlySet<string>): string | null {
  if (!REFUSAL_RE.test(words)) return null;
  const w = words.toLowerCase();
  const has = (k: string) => k in body && !dropped.has(k);
  // `reasoning.encrypted_content` is a value of `include`, not the effort
  if (/encrypted_content/.test(w) && has('include')) return 'include';
  for (const k of OPTIONAL_FIELDS) if (has(k) && new RegExp(`(^|[^a-z0-9_])${k}([^a-z0-9_]|$)`).test(w)) return k;
  return null;
}

/**
 * The level of the request kept to the model's: the one Codex asked (`reasoning.effort`, its words), else the model's
 * default level; a level the model lacks → its nearest (`effortFor`); none fits — no effort (the service's own).
 * `model` null — not in the settings: the level as asked.
 */
export function withModelLevel(body: Json, model: Pick<ProviderModel, 'levels' | 'default_level'> | null): Json {
  const r: Json | null = isObj(body.reasoning) ? { ...body.reasoning } : null;
  const level = thinkLevelOf(r?.effort) ?? model?.default_level ?? null;
  if (!level) return body;
  const word = effortFor(level, model ? model.levels : null);
  const out: Json = { ...body };
  if (word) out.reasoning = { ...(r ?? {}), effort: word };
  else if (r) {
    delete r.effort;
    if (Object.keys(r).length) out.reasoning = r;
    else delete out.reasoning;
  }
  return out;
}

/** The session Codex names (its thread): the headers it sends with each request, else the body's cache key or client metadata. */
function sessionOf(req: http.IncomingMessage, body: Json): string {
  for (const h of ['session-id', 'session_id', 'thread-id', 'x-opencode-session', 'x-codex-session-id', 'conversation-id']) {
    const v = req.headers[h];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  if (typeof body.prompt_cache_key === 'string' && body.prompt_cache_key.trim()) return body.prompt_cache_key.trim();
  if (isObj(body.client_metadata) && typeof body.client_metadata.session_id === 'string' && body.client_metadata.session_id.trim()) {
    return body.client_metadata.session_id.trim();
  }
  return '';
}

function keyOf(req: http.IncomingMessage): string {
  const a = req.headers.authorization;
  if (typeof a === 'string') {
    const m = /^Bearer\s+(.+)$/i.exec(a.trim());
    if (m) return m[1].trim();
  }
  const x = req.headers['x-api-key'];
  return typeof x === 'string' ? x.trim() : '';
}

/** A refusal as OpenAI's API writes one: Codex shows `error.message`. */
function sendError(res: http.ServerResponse, status: number, message: string, headers: Record<string, string> = {}): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.statusCode = status;
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify({ error: { message, type: status === 401 ? 'authentication_error' : status === 429 ? 'rate_limit_error' : status >= 500 ? 'server_error' : 'invalid_request_error', code: null } }));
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

async function readText(body: http.IncomingMessage, limit: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of body) {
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

export interface CodexRelayOptions {
  settingsFile: string;
  log: (line: string) => void;
  env?: NodeJS.ProcessEnv;
  /** Shared token pool manager (T-417). */
  pool?: TokenPoolManager;
  /** tests: the request to the service (default — `netStream`) */
  send?: (r: NetStreamRequest) => Promise<NetStreamAnswer>;
  idleMs?: number;
}

interface CodexTarget {
  provider: Provider;
  service: ServiceInfo | null;
  root: string;
}

export class CodexRelay {
  /** `<provider>\0<model>` → the fields the service refused */
  private readonly learned = new Map<string, Set<string>>();
  /** `<provider>\0<session>` → last clean (non-web_search_call) request size and input token count (T-323) */
  private readonly usageBase = new Map<string, UsageBaseline>();
  /** `<provider>\0<model>` → observed UTF-8 bytes per token on clean turns, used as fallback on Turn 1 (T-323) */
  private readonly modelBpt = new Map<string, number>();
  private readonly pool: TokenPoolManager | null;

  constructor(private readonly o: CodexRelayOptions) {
    this.pool = o.pool ?? null;
  }

  private scrub(pid: string, text: string, key: string): string {
    const s1 = this.pool ? scrubPoolKeys(text, this.pool.cachedSecrets(pid)) : text;
    return withoutKey(s1, key);
  }

  private rememberUsage(sessKey: string | null, learnKey: string, reqBytes: number, inputTokens: number): void {
    if (sessKey) {
      this.usageBase.delete(sessKey);
      this.usageBase.set(sessKey, { reqBytes, inputTokens });
      while (this.usageBase.size > USAGE_BASE_MAX) this.usageBase.delete(this.usageBase.keys().next().value!);
    }
    if (reqBytes > 0 && inputTokens >= 100) {
      const bpt = reqBytes / inputTokens;
      if (bpt >= 1 && bpt <= 16) {
        this.modelBpt.delete(learnKey);
        this.modelBpt.set(learnKey, bpt);
        while (this.modelBpt.size > MODEL_BPT_MAX) this.modelBpt.delete(this.modelBpt.keys().next().value!);
      }
    }
  }

  /** `rest` — the path after `/llm/<provider>/codex` (`/responses`, `/models`, or `/s/<session>/responses`). */
  async handle(pid: string, rest: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    let urlSession = '';
    const sm = /^\/s\/([A-Za-z0-9._-]{1,128})(\/.*)?$/.exec(rest);
    if (sm) {
      urlSession = sm[1];
      rest = sm[2] ?? '/';
    }
    const method = (req.method ?? 'GET').toUpperCase();
    if (method === 'HEAD') {
      res.statusCode = 200;
      res.end();
      return;
    }
    const t = this.target(pid);
    if ('problem' in t) return sendError(res, t.status, t.problem);
    // Codex asks the provider for its catalog of models (`GET …/models?client_version=`): none — it takes its fallback
    // metadata for the model, as with any provider without one (checked 18.11 on 0.170)
    if (method === 'GET' && rest === '/models') return sendError(res, 404, 'у провайдера QED нет каталога моделей Codex');
    if (method !== 'POST' || rest !== '/responses') return sendError(res, 404, `пересылка Codex знает только POST /responses, а пришло ${method} ${rest}`);
    const raw = await readBody(req, CODEX_BODY_BYTES).catch(() => null);
    if (!raw) return sendError(res, 413, `запрос больше ${CODEX_BODY_BYTES / (1024 * 1024)} МБ или не дошёл`);
    let json: unknown;
    try {
      json = JSON.parse(raw.toString('utf8'));
    } catch {
      return sendError(res, 400, 'тело запроса не читается как JSON');
    }
    if (!isObj(json) || typeof json.model !== 'string' || !json.model) return sendError(res, 400, 'в запросе нет модели');
    const auth = await authenticateBridgeRequest({
      pool: this.pool,
      provider: t.provider,
      gotToken: keyOf(req),
      settingsFile: this.o.settingsFile,
      env: this.o.env,
    });
    if (!auth.ok) return sendError(res, auth.status, auth.message);
    const reqSession = sessionOf(req, json);
    // For mandatory sticky services (M5, T-371) and session-pinned pools (T-417), prefer the per-session relay URL id.
    const session = t.service?.sticky?.required || t.provider.pool?.mode === 'session' ? urlSession || reqSession : reqSession || urlSession;
    await this.forward(t, json, auth, session, res);
  }

  private target(pid: string): CodexTarget | { problem: string; status: number } {
    const provider = readProviders(this.o.settingsFile).find((x) => x.id === pid);
    if (!provider) return { problem: 'провайдера нет в настройках доски → выбери в чате другую модель', status: 404 };
    const service = serviceById(provider.service, this.o.env ?? process.env);
    const why = codexProblem(provider, service);
    const root = responsesRoot(provider, service);
    if (why || !root) return { problem: why ?? `${provider.name}: адреса формата Responses нет`, status: 400 };
    return { provider, service, root };
  }

  /** The body to the service: Codex's, the model's level, the provider's fields and suppliers over it, the refused fields left out. */
  build(t: CodexTarget, body: Json, drop: ReadonlySet<string>, session: string, keyId = 'default'): { url: string; body: Json; headers: Record<string, string> } {
    const p = t.provider;
    const model = p.models.find((m) => m.id === body.model) ?? null;
    let out = deepMerge(withModelLevel(body, model), withRoute({ ...p.body }, model));
    let headers: Record<string, string> = mergeHeaders([p.headers]);
    const sticky = effectiveSticky(p, t.service);
    const effectiveSession = sticky ? poolSessionId(p, session || (sticky.required ? `qed-codex-${p.id}` : ''), keyId) : '';
    if (sticky && effectiveSession) {
      out = deepMerge(out, withSession(sticky.body ?? {}, effectiveSession) as Json);
      headers = mergeHeaders([headers, withSession(sticky.headers ?? {}, effectiveSession) as Record<string, string>]);
    }
    for (const k of drop) delete out[k];
    // Codex reads a stream; the provider's own fields do not change that
    out.stream = true;
    return { url: `${t.root}/responses`, body: out, headers };
  }

  private async forward(t: CodexTarget, body: Json, auth: Extract<BridgeAuthResult, { ok: true }>, session: string, res: http.ServerResponse): Promise<void> {
    const p = t.provider;
    const learnKey = `${p.id}\0${String(body.model)}`;
    const drop = this.learned.get(learnKey) ?? new Set<string>();
    const ctl = new AbortController();
    const idleMs = this.o.idleMs ?? CODEX_IDLE_MS;
    let idle: NodeJS.Timeout | null = null;
    const touch = () => {
      if (idle) clearTimeout(idle);
      idle = setTimeout(() => ctl.abort(Object.assign(new Error('silent'), { name: 'AbortError' })), idleMs);
    };
    const stopIdle = () => {
      if (idle) clearTimeout(idle);
      idle = null;
    };
    // Esc in Codex closes its request: the service's goes too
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
      let sentBody: Json = body;
      let fieldRetryDone = false;

      for (let attempt = 0; ; attempt++) {
        const up = this.build(t, body, drop, session, lease.keyId);
        sentBody = up.body;
        touch();
        try {
          ans = await send({ url: up.url, headers: mergeHeaders([up.headers, { authorization: `Bearer ${lease.secret}`, accept: 'text/event-stream' }]), body: up.body, proxy, signal: ctl.signal });
        } catch (e) {
          lease.release();
          stopIdle();
          if (ctl.signal.aborted && res.destroyed) return;
          const words = this.scrub(
            p.id,
            e instanceof NetError ? e.message : ctl.signal.aborted ? `${hostOf(t.root)} не ответил за ${Math.round(idleMs / 60000)} мин` : (e as Error).message,
            lease.secret,
          );
          this.o.log(`пересылка Codex ${p.name}: ${words}`);
          return sendError(res, 502, `${p.name}: ${words}`);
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
          const f = refusedCodexField(words, up.body, drop);
          if (f) {
            drop.add(f);
            this.learned.set(learnKey, drop);
            this.o.log(`пересылка Codex ${p.name}: ${String(body.model)} не принимает поле «${f}» — дальше без него`);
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
        this.o.log(`пересылка Codex ${p.name}: ${ans.status} ${words.slice(0, 300)}`);
        const status = ans.status === 422 ? 400 : ans.status >= 400 && ans.status < 600 ? ans.status : 502;
        const retry = ans.headers['retry-after'];
        return sendError(res, status, `${p.name}: ${words}`, typeof retry === 'string' ? { 'retry-after': retry } : {});
      }

      if (!fieldRetryDone || !ans) continue;

      // Lazy-header streaming with CodexSseFilter so pre-stream SSE errors can transparently failover to another key
      const contentType = String(ans.headers['content-type'] ?? 'text/event-stream');
      const isSse = /text\/event-stream/i.test(contentType);
      const sessKey = session ? `${p.id}\0${session}` : null;
      const reqBytes = isSse ? requestContentBytes(sentBody) : 0;

      let headersWritten = false;
      let preStreamErr: InBandError | null = null;
      let midStreamErr: InBandError | null = null;
      const flushHeaders = () => {
        if (headersWritten) return;
        headersWritten = true;
        res.statusCode = ans!.status;
        res.setHeader('Content-Type', contentType);
        res.setHeader('Cache-Control', 'no-cache');
        res.flushHeaders();
      };

      const filter = isSse
        ? new CodexSseFilter({
            reqBytes,
            prev: sessKey ? (this.usageBase.get(sessKey) ?? null) : null,
            bytesPerToken: this.modelBpt.get(learnKey) ?? DEFAULT_BYTES_PER_TOKEN,
            onCleanUsage: (inputTokens) => this.rememberUsage(sessKey, learnKey, reqBytes, inputTokens),
            onFixed: ({ rawInput, fixedInput }) => this.o.log(`пересылка Codex ${p.name}: web_search_call завысил input_tokens (${rawInput} → ${fixedInput}) — скорректировано`),
            onEvent: (_rawEv, err) => {
              if (!headersWritten && err) {
                preStreamErr = err;
                return true;
              }
              if (err && !midStreamErr) midStreamErr = err;
              return false;
            },
          })
        : null;

      try {
        for await (const c of ans.body) {
          touch();
          if (res.destroyed) break;
          if (filter) {
            const out = filter.push(c as Buffer | string);
            if (filter.abortedByEvent) {
              ans.body.destroy();
              break;
            }
            if (out) {
              flushHeaders();
              res.write(out);
            }
          } else {
            flushHeaders();
            res.write(c);
          }
        }
        if (filter && !filter.abortedByEvent && !res.destroyed) {
          const tail = filter.end();
          if (!filter.abortedByEvent && tail) {
            flushHeaders();
            res.write(tail);
          }
        }
      } catch (e) {
        if (!(ctl.signal.aborted && res.destroyed)) {
          this.o.log(`пересылка Codex ${p.name}: ответ оборвался — ${this.scrub(p.id, (e as Error).message, lease.secret)}`);
        }
      }

      if (preStreamErr) {
        const err = preStreamErr as InBandError;
        const words = this.scrub(p.id, err.message, lease.secret);
        const cls = classifyUpstreamError({ status: err.status, words, json: err.json, headers: ans.headers });
        lease.reportFailure(cls, err.status, words);
        lease.release();
        if (auth.mode === 'pool' && this.pool && this.pool.canFailover(p, cls, attemptsFast, attemptsServer, startedAt)) {
          tried.add(lease.keyId);
          if (cls.kind === 'server_error') attemptsServer++;
          else attemptsFast++;
          prevKeyId = lease.keyId;
          prevFailStatus = err.status;
          prevFailReason = cls.reason;
          continue;
        }
        stopIdle();
        return sendError(res, err.status, `${p.name}: ${words}`);
      }

      if (midStreamErr) {
        const err = midStreamErr as InBandError;
        const words = this.scrub(p.id, err.message, lease.secret);
        const cls = classifyUpstreamError({ status: err.status, words, json: err.json, headers: ans.headers });
        lease.reportFailure(cls, err.status, words);
      } else if (!(ctl.signal.aborted && res.destroyed)) {
        lease.reportSuccess();
      }
      lease.release();
      stopIdle();
      if (!headersWritten && !res.destroyed) flushHeaders();
      if (!res.destroyed) res.end();
      return;
    }
  }
}
