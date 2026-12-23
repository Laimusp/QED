/**
 * The check by requests (level 2 of T-133, T-134): what format the service speaks, which model answers, which thinking
 * levels it takes, whether the cache works. The requests are the shape Claude Code sends to a model it does not know
 * (D-2026-10-31-T133 «Claude Code 2.1.316 на чужом адресе»: `thinking: adaptive`, `output_config.effort`, `cache_control`
 * marks), with the provider's own body fields merged as the session merges them — what passes here passes in the session.
 *
 * Format: `POST {base}/v1/messages` (Anthropic) on each address candidate (known.ts `anthropicBase`); none answers in it —
 * `POST {root}/chat/completions`, then `{root}/responses` (OpenAI). A refusal of the key or of the money stops the
 * search: it is the answer of the right place.
 */
import { randomUUID } from 'node:crypto';
import type { ModelCheck, ProviderFormat, ProviderModel, ProviderUsageWindow, ProviderUsageWindowKind, ProxyKind, ThinkLevel } from '../../shared/api.js';
import { PROVIDER_USAGE_WINDOW_LABEL } from '../../shared/labels.js';
import type { Proxy } from '../voice/proxy.js';
import { anthropicBase, openaiBase } from './known.js';
import { deepMerge, levelSend, mergeHeaders, withSession } from './launch.js';
import { NetError, netRequest, type NetAnswer } from './net.js';
import type { ServiceInfo } from './types.js';

export const PROBE_TIMEOUT_MS = 30_000;
/** A thinking model may think a while even on «OK»: the answer is waited for longer. */
export const ANSWER_TIMEOUT_MS = 90_000;

export interface ProbeCtx {
  key: string;
  proxy: (Proxy & { kind: ProxyKind }) | null;
  signal?: AbortSignal;
  /** tests: a shorter wait between the cache requests */
  cacheWaitMs?: number;
}

export const anthropicHeaders = (key: string): Record<string, string> => ({ 'x-api-key': key, authorization: `Bearer ${key}`, 'anthropic-version': '2023-06-01' });
export const openaiHeaders = (key: string): Record<string, string> => ({ authorization: `Bearer ${key}` });

const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

/** Strips the API key from upstream error messages before showing them to the user (m6, T-371). */
export function scrubKey(text: string, key?: string): string {
  return key && key.length >= 6 ? text.split(key).join('[ключ]') : text;
}

/** The words of a refusal: `{error:{message}}`, `{error:"…"}`, `{message}`, `{detail}` — the first 200 characters. */
export function refusalWords(a: NetAnswer, key?: string): string {
  const j = obj(a.json);
  const e = j?.error;
  const m = typeof e === 'string' ? e : (obj(e)?.message ?? j?.message ?? j?.detail ?? j?.msg);
  const text = typeof m === 'string' ? m : a.json ? '' : a.text.replace(/<[^>]+>/g, ' ');
  return scrubKey(text.replace(/\s+/g, ' ').trim(), key).slice(0, 200);
}

/** A refusal that is the right place's answer: the key, the subscription entitlement, the money. */
export function stopWords(a: NetAnswer, host: string, key?: string): string | null {
  const w = refusalWords(a, key);
  const tail = w ? ` (${w})` : '';
  if (a.status === 403 && (obj(obj(a.json)?.error)?.type === 'EntitlementError' || /subscription required/i.test(w))) {
    return `${host}: нет активной подписки${tail} → проверь подписку в кабинете сервиса`;
  }
  if (a.status === 401 || a.status === 403) return `${host}: ключ не подошёл — сервис ответил ${a.status}${tail} → проверь ключ`;
  if (a.status === 402) return `${host}: на счёте сервиса нет денег${tail} → пополни счёт`;
  return null;
}

const isAnthropicMessage = (j: unknown) => obj(j)?.type === 'message' && Array.isArray(obj(j)?.content);
const isAnthropicError = (j: unknown) => obj(j)?.type === 'error' && typeof obj(obj(j)?.error)?.type === 'string';
const isChatAnswer = (j: unknown) => Array.isArray(obj(j)?.choices);
const isResponsesAnswer = (j: unknown) => obj(j)?.object === 'response' || Array.isArray(obj(j)?.output);
/** A refusal about the model, not the path: the place is right, the model is not. */
const aboutModel = (a: NetAnswer) => a.json !== null && /model/i.test(refusalWords(a));

/** Ids of a `{data:[{id}]}` list (or a bare array); [] — none or not that shape. */
export function idsOf(json: unknown): string[] {
  const list = Array.isArray(json) ? json : Array.isArray(obj(json)?.data) ? (obj(json)!.data as unknown[]) : Array.isArray(obj(json)?.models) ? (obj(json)!.models as unknown[]) : [];
  const out: string[] = [];
  for (const m of list) {
    const id = typeof m === 'string' ? m : obj(m)?.id ?? obj(m)?.name;
    if (typeof id === 'string' && id && !out.includes(id)) out.push(id);
  }
  return out;
}

const NOT_CHAT_RE = /(embed|whisper|tts|speech|audio|image|dall-e|rerank|moderation|ocr|transcri|vision-only|guard)/i;
const CHEAP_RE = /(flash|mini|lite|small|haiku|turbo|air|nano)/i;

/** The model a format request goes with: the known service's first, else a cheap chat model of the list, else the first chat one. */
export function probeModel(ids: readonly string[], service: ServiceInfo | null): string | null {
  const own = service?.models?.find((m) => !ids.length || ids.includes(m.id))?.id;
  if (own) return own;
  const chat = ids.filter((id) => !NOT_CHAT_RE.test(id));
  return chat.find((id) => CHEAP_RE.test(id)) ?? chat[0] ?? null;
}

const hostOf = (u: string) => {
  try {
    return new URL(u).host;
  } catch {
    return u;
  }
};

async function tryReq(url: string, ctx: ProbeCtx, o: { method?: 'GET' | 'POST'; headers: Record<string, string>; body?: unknown; timeoutMs?: number }): Promise<NetAnswer | NetError> {
  try {
    return await netRequest({ url, method: o.method ?? 'GET', headers: o.headers, body: o.body, proxy: ctx.proxy, timeoutMs: o.timeoutMs ?? PROBE_TIMEOUT_MS, signal: ctx.signal });
  } catch (e) {
    if (e instanceof NetError) return e;
    throw e;
  }
}

export interface FormatFound {
  format: ProviderFormat;
  /** the address to keep: Anthropic — what Claude Code takes; OpenAI — the root its paths go after */
  base: string;
  /** the ids the service listed ([] — it lists none, or not on this address) */
  ids: string[];
  /** what was found, a line each */
  lines: string[];
  /** the key was checked by the known service's own place (`ServiceInfo.key_url`), no model asked and no list read */
  quick?: true;
}

/**
 * Explicit OpenAI format requested by the pasted endpoint path (`/chat/completions` or `/responses`), or preserved on
 * re-check when a provider of a known Anthropic-default service was deliberately connected at its OpenAI root (T-371).
 */
function explicitOpenAiFormat(input: string, service: ServiceInfo | null, preferredFormat?: ProviderFormat | null): 'openai-chat' | 'openai-responses' | null {
  let u: URL;
  try {
    const t = input.trim();
    u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(t) ? t : `https://${t}`);
  } catch {
    return null;
  }
  const p = u.pathname.replace(/\/+$/, '').toLowerCase();
  if (p.endsWith('/chat/completions')) return 'openai-chat';
  if (p.endsWith('/responses')) return 'openai-responses';
  if (preferredFormat === 'openai-chat' || preferredFormat === 'openai-responses') {
    const norm = `${u.origin}${p}`;
    const oai = service?.openai_url?.replace(/\/+$/, '').toLowerCase();
    const resp = service?.responses_url?.replace(/\/+$/, '').toLowerCase();
    if ((oai && norm === oai) || (resp && norm === resp)) return preferredFormat;
  }
  return null;
}

/**
 * The format of the service at `input`: the first candidate address that answers in Anthropic's format, else in
 * OpenAI's. A failure of the network on every candidate, or a refusal of the key or of the money → `{ error }`.
 */
export async function detectFormat(
  input: string,
  service: ServiceInfo | null,
  ctx: ProbeCtx,
  preferredFormat?: ProviderFormat | null,
): Promise<FormatFound | { error: string }> {
  const host = hostOf(input);
  const net: string[] = [];
  const tried: string[] = [];
  const explicit = explicitOpenAiFormat(input, service, preferredFormat);
  const probeSession = `qed-probe-${randomUUID()}`;
  const reqStickyHeaders: Record<string, string> = service?.sticky?.required
    ? (withSession(service.sticky.headers ?? {}, probeSession) as Record<string, string>)
    : {};
  const reqStickyBody: Record<string, unknown> = service?.sticky?.required
    ? (withSession(service.sticky.body ?? {}, probeSession) as Record<string, unknown>)
    : {};
  // ---- a known service with a place to check the key: one GET, never fall through to paid model calls (T-141, M2, T-371)
  const quickFormat: ProviderFormat | null =
    service?.key_url
      ? explicit ?? (service.format === 'anthropic' ? 'anthropic' : null)
      : null;
  const quickBase = quickFormat === 'anthropic' ? anthropicBase(input, service)[0] : quickFormat ? openaiBase(input, service)[0] : undefined;
  if (quickFormat && quickBase && service?.key_url) {
    const a = await tryReq(service.key_url, ctx, { headers: openaiHeaders(ctx.key) });
    if (a instanceof NetError) return { error: `${host} не отвечает: ${a.message}` };
    const stop = stopWords(a, host, ctx.key);
    if (stop) return { error: stop };
    if (a.status === 429) return { error: `${host}: слишком много запросов — попробуй позже` };
    if (a.status !== 200) {
      const tail = refusalWords(a, ctx.key);
      return { error: `${host}: проверка ключа не прошла — сервис ответил ${a.status}${tail ? ` (${tail})` : ''}` };
    }
    const expectsUsage = !!service.usage_url && service.key_url === service.usage_url;
    if (expectsUsage ? !parseOpenCodeGoUsage(a.json) : a.json === null) {
      return { error: `${host}: неожиданный ответ при проверке ключа → проверь адрес или прокси` };
    }
    const label =
      quickFormat === 'anthropic'
        ? 'формат Anthropic'
        : quickFormat === 'openai-responses'
          ? 'формат OpenAI Responses'
          : 'формат OpenAI Chat';
    return { format: quickFormat, base: quickBase, ids: [], lines: [`${label}: ${quickBase}`, keyLine(a.json)], quick: true };
  }
  // ---- Anthropic
  if (!explicit) {
    for (const base of anthropicBase(input, service)) {
      const listed = await tryReq(`${base}/v1/models`, ctx, { headers: anthropicHeaders(ctx.key) });
      if (listed instanceof NetError) {
        net.push(listed.message);
        continue;
      }
      const stop = stopWords(listed, host, ctx.key);
      if (stop) return { error: stop };
      const ids = listed.status === 200 ? idsOf(listed.json) : [];
      const model = probeModel(ids, service) ?? 'claude-haiku-4-5';
      const a = await tryReq(`${base}/v1/messages`, ctx, {
        method: 'POST',
        headers: mergeHeaders([reqStickyHeaders, anthropicHeaders(ctx.key)]),
        body: { ...reqStickyBody, model, max_tokens: 16, messages: [{ role: 'user', content: 'Answer with the single word OK.' }] },
        timeoutMs: ANSWER_TIMEOUT_MS,
      });
      if (a instanceof NetError) {
        net.push(a.message);
        continue;
      }
      tried.push(`${base}/v1/messages → ${a.status}`);
      const stopped = stopWords(a, host, ctx.key);
      if (stopped) return { error: stopped };
      if (a.status === 200 && isAnthropicMessage(a.json)) return { format: 'anthropic', base, ids, lines: [`формат Anthropic: ${base}`, `модель ${model} ответила`] };
      // the place speaks Anthropic, the model or the request did not suit it: the format is known all the same. An address
      // that is not there answers 404 (OpenAI's own: «Invalid URL (POST /v1/messages)» with 404); a JSON refusal 400 / 422 —
      // the request was read; a known service of this format — any JSON refusal but 404
      const read = a.json !== null && (a.status === 400 || a.status === 422 || (service?.format === 'anthropic' && a.status !== 404 && a.status < 500));
      if (isAnthropicError(a.json) || read || (a.status === 404 && aboutModel(a)))
        return { format: 'anthropic', base, ids, lines: [`формат Anthropic: ${base}`, `пробная модель ${model} не ответила: ${refusalWords(a, ctx.key) || `код ${a.status}`}`] };
      if (a.status === 429) return { format: 'anthropic', base, ids, lines: [`формат Anthropic: ${base}`, 'сервис просит подождать — слишком много запросов'] };
    }
  }
  // ---- OpenAI
  for (const root of openaiBase(input, service)) {
    const listed = await tryReq(`${root}/models`, ctx, { headers: openaiHeaders(ctx.key) });
    if (listed instanceof NetError) {
      net.push(listed.message);
      continue;
    }
    const stop = stopWords(listed, host, ctx.key);
    if (stop) return { error: stop };
    const ids = listed.status === 200 ? idsOf(listed.json) : [];
    const model = probeModel(ids, service);
    if (!model) {
      tried.push(`${root}/models → ${listed.status}`);
      continue;
    }
    const tryChat = async () => {
      const chat = await tryReq(`${root}/chat/completions`, ctx, {
        method: 'POST',
        headers: mergeHeaders([reqStickyHeaders, openaiHeaders(ctx.key)]),
        body: { ...reqStickyBody, model, max_tokens: 16, messages: [{ role: 'user', content: 'Answer with the single word OK.' }] },
        timeoutMs: ANSWER_TIMEOUT_MS,
      });
      if (chat instanceof NetError) {
        net.push(chat.message);
        return null;
      }
      tried.push(`${root}/chat/completions → ${chat.status}`);
      const stopped = stopWords(chat, host, ctx.key);
      if (stopped) return { error: stopped } as const;
      if (chat.status === 200 && isChatAnswer(chat.json)) return { format: 'openai-chat' as const, base: root, ids, lines: [`формат OpenAI Chat: ${root}`, `модель ${model} ответила`] };
      return null;
    };
    const tryResp = async () => {
      const resp = await tryReq(`${root}/responses`, ctx, {
        method: 'POST',
        headers: mergeHeaders([reqStickyHeaders, openaiHeaders(ctx.key)]),
        body: { ...reqStickyBody, model, max_output_tokens: 16, input: 'Answer with the single word OK.' },
        timeoutMs: ANSWER_TIMEOUT_MS,
      });
      if (resp instanceof NetError) {
        net.push(resp.message);
        return null;
      }
      tried.push(`${root}/responses → ${resp.status}`);
      const stopped = stopWords(resp, host, ctx.key);
      if (stopped) return { error: stopped } as const;
      if (resp.status === 200 && isResponsesAnswer(resp.json)) return { format: 'openai-responses' as const, base: root, ids, lines: [`формат OpenAI Responses: ${root}`, `модель ${model} ответила`] };
      return null;
    };
    for (const run of explicit === 'openai-responses' ? [tryResp, tryChat] : [tryChat, tryResp]) {
      const hit = await run();
      if (hit) return hit;
    }
    // the list answered: the place is OpenAI's, the model did not answer
    if (ids.length) return { format: explicit ?? 'openai-chat', base: root, ids, lines: [`формат OpenAI: ${root}`, `пробная модель ${model} не ответила`] };
  }
  if (!tried.length && net.length) return { error: `${host} не отвечает: ${net[0]}` };
  return { error: `${host}: ни формат Anthropic, ни формат OpenAI не ответили${tried.length ? ` (${tried.slice(0, 3).join('; ')})` : ''} → проверь адрес: нужен адрес API из документации сервиса, а не страницы сайта` };
}

const OPENCODE_GO_WINDOWS: readonly [string, ProviderUsageWindowKind][] = [
  ['rolling', 'five_hour'],
  ['weekly', 'weekly'],
  ['monthly', 'monthly'],
];

/** OpenCode Go `GET /inference/go/v1/usage` → rolling 5h, weekly and monthly windows; null — not that shape (T-371). */
export function parseOpenCodeGoUsage(json: unknown): ProviderUsageWindow[] | null {
  const usage = obj(obj(json)?.usage);
  if (!usage) return null;
  const out: ProviderUsageWindow[] = [];
  for (const [key, kind] of OPENCODE_GO_WINDOWS) {
    const w = obj(usage[key]);
    if (!w) continue;
    const pct = typeof w.percent === 'number' && Number.isFinite(w.percent) ? Math.max(0, Math.min(100, Math.round(w.percent))) : null;
    if (pct === null) continue;
    const status: 'ok' | 'rate-limited' = w.status === 'rate-limited' || (w.status !== 'ok' && pct >= 100) ? 'rate-limited' : 'ok';
    const rawReset = typeof w.resetsAt === 'string' ? w.resetsAt : null;
    const t = rawReset ? Date.parse(rawReset) : NaN;
    const resets_at = Number.isFinite(t) ? new Date(t).toISOString() : null;
    out.push({ kind, status, used: pct, resets_at });
  }
  return out.length ? out : null;
}

/** «ключ подошёл», with the money left (OpenRouter) or live subscription usage (OpenCode Go) when the service tells it. */
export function keyLine(json: unknown): string {
  const d = obj(obj(json)?.data);
  const left = typeof d?.limit_remaining === 'number' && Number.isFinite(d.limit_remaining) ? d.limit_remaining : null;
  const limit = typeof d?.limit === 'number' && Number.isFinite(d.limit) ? d.limit : null;
  const usd = (n: number) => `$${(Math.round(n * 100) / 100).toFixed(2)}`;
  if (left !== null) return `ключ подошёл, на нём осталось ${usd(left)}${limit !== null ? ` из ${usd(limit)}` : ''}`;
  const go = parseOpenCodeGoUsage(json);
  if (go) {
    const parts = go.map((w) => `${PROVIDER_USAGE_WINDOW_LABEL[w.kind]} ${w.used}%${w.status === 'rate-limited' ? ' (исчерпан)' : ''}`);
    return `ключ подошёл · лимиты Go: ${parts.join(', ')}`;
  }
  return 'ключ подошёл';
}

/** ~4 500 tokens of the same text: past the cache's smallest prefix of every service of T-133 (Gemini's 4 096 the largest). */
export function cacheFiller(): string {
  const lines: string[] = ['You are a test assistant. The reference text below is only context; answer the user briefly.'];
  for (let i = 1; i <= 320; i++) lines.push(`Line ${i}: the quick brown fox jumps over the lazy dog, item number ${i} of the reference list.`);
  return lines.join('\n');
}

/** The body of a level as the session sends it: Claude Code's own fields, then the service's and the provider's. */
export function levelBody(l: ThinkLevel | null, service: ServiceInfo | null, providerBody: Record<string, unknown>): Record<string, unknown> {
  let body: Record<string, unknown> = {};
  if (l) {
    const send = levelSend(l, service);
    const effort = send.env?.CLAUDE_CODE_EFFORT_LEVEL;
    // what Claude Code puts in for a model it does not know, from the variable
    if (effort && effort !== 'auto') body = { thinking: { type: 'adaptive' }, output_config: { effort } };
    body = deepMerge(body, send.body);
  }
  return deepMerge(providerBody, body);
}

const usageOf = (j: unknown) => obj(obj(j)?.usage) ?? {};
const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** The levels a check tries: the lowest and the highest of the model, and `off` when it has it; none known — one request without a level. */
export function levelsToTry(levels: readonly ThinkLevel[]): Array<ThinkLevel | null> {
  if (!levels.length) return [null];
  const on = levels.filter((l) => l !== 'off');
  const out: Array<ThinkLevel | null> = [];
  if (on.length) out.push(on[0]);
  if (on.length > 1) out.push(on[on.length - 1]);
  if (levels.includes('off')) out.push('off');
  return out;
}

/**
 * «Проверить» on a model: a short request per level of `levelsToTry`, then — the model answered — two same long
 * requests (the second ~1.5 s later, a third after 5 s when the second read nothing: some services build the cache a
 * moment later) with a `cache_control` mark on the system prompt, the session's stickiness in the body or the headers.
 */
export async function checkModel(o: {
  format: ProviderFormat;
  base: string;
  model: Pick<ProviderModel, 'id' | 'levels' | 'default_level'>;
  service: ServiceInfo | null;
  body: Record<string, unknown>;
  headers: Record<string, string>;
  sticky: { body?: Record<string, unknown>; headers?: Record<string, string> } | null;
  ctx: ProbeCtx;
  now?: () => Date;
}): Promise<ModelCheck> {
  const at = (o.now?.() ?? new Date()).toISOString();
  const host = hostOf(o.base);
  const ctx = o.ctx;
  if (o.format !== 'anthropic') return checkOpenAi(o, at);
  const url = `${o.base}/v1/messages`;
  const stickyBody = o.sticky?.body ?? {};
  const stickyHeaders = o.sticky?.headers ?? {};
  const headers = mergeHeaders([o.headers, stickyHeaders, anthropicHeaders(ctx.key)]);
  const levels: ModelCheck['levels'] = [];
  let firstError: string | undefined;
  for (const l of levelsToTry(o.model.levels)) {
    const body = { ...deepMerge(levelBody(l, o.service, o.body), stickyBody), model: o.model.id, max_tokens: 1024, messages: [{ role: 'user', content: 'Answer with the single word OK. Do not think long.' }] };
    const a = await tryReq(url, ctx, { method: 'POST', headers, body, timeoutMs: ANSWER_TIMEOUT_MS });
    const ok = !(a instanceof NetError) && a.status === 200 && isAnthropicMessage(a.json);
    const error = ok ? undefined : a instanceof NetError ? a.message : (stopWords(a, host, ctx.key) ?? `${a.status}${refusalWords(a, ctx.key) ? `: ${refusalWords(a, ctx.key)}` : ''}`);
    if (!ok && !firstError) firstError = error;
    if (l) levels.push({ level: l, ok, ...(error ? { error } : {}) });
    else if (!ok) return { at, ok: false, error, levels: [] };
  }
  const anyOk = levels.length ? levels.some((x) => x.ok) : true;
  if (!anyOk) return { at, ok: false, error: firstError, levels };
  // the cache: at the level a session takes by default (one that answered)
  const level = o.model.default_level && levels.find((x) => x.level === o.model.default_level)?.ok ? o.model.default_level : (levels.find((x) => x.ok)?.level ?? null);
  const cacheBody = {
    ...deepMerge(levelBody(level, o.service, o.body), stickyBody),
    model: o.model.id,
    max_tokens: 256,
    system: [{ type: 'text', text: cacheFiller(), cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: 'Answer with the single word OK.' }],
  };
  const send = () => tryReq(url, ctx, { method: 'POST', headers, body: cacheBody, timeoutMs: ANSWER_TIMEOUT_MS });
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ctx.cacheWaitMs ?? ms));
  const first = await send();
  if (first instanceof NetError || first.status !== 200) return { at, ok: true, levels };
  let cache: ModelCheck['cache'];
  for (const pause of [1500, 5000]) {
    await wait(pause);
    const again = await send();
    if (again instanceof NetError || again.status !== 200) break;
    const u = usageOf(again.json);
    const read = n(u.cache_read_input_tokens);
    cache = { read, total: n(u.input_tokens) + read + n(u.cache_creation_input_tokens) };
    if (read > 0) break;
  }
  return { at, ok: true, levels, ...(cache ? { cache } : {}) };
}

/** A model of a service of the OpenAI format: one answer and the cache (`usage.prompt_tokens_details.cached_tokens`). */
async function checkOpenAi(o: Parameters<typeof checkModel>[0], at: string): Promise<ModelCheck> {
  const isResp = o.format === 'openai-responses';
  const url = isResp ? `${o.base}/responses` : `${o.base}/chat/completions`;
  const stickyBody = o.sticky?.body ?? {};
  const stickyHeaders = o.sticky?.headers ?? {};
  const headers = mergeHeaders([o.headers, stickyHeaders, openaiHeaders(o.ctx.key)]);
  const baseBody = deepMerge(o.body, stickyBody);
  const validAnswer = (j: unknown) => (isResp ? isResponsesAnswer(j) : isChatAnswer(j));
  const ask = (system: string | null) =>
    isResp
      ? { ...baseBody, stream: false, model: o.model.id, max_output_tokens: 256, ...(system ? { instructions: system } : {}), input: 'Answer with the single word OK.' }
      : { ...baseBody, stream: false, model: o.model.id, max_tokens: 256, messages: [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content: 'Answer with the single word OK.' }] };
  const a = await tryReq(url, o.ctx, { method: 'POST', headers, body: ask(null), timeoutMs: ANSWER_TIMEOUT_MS });
  if (a instanceof NetError) return { at, ok: false, error: a.message, levels: [] };
  if (a.status !== 200 || !validAnswer(a.json)) {
    const error =
      a.status !== 200
        ? (stopWords(a, hostOf(o.base), o.ctx.key) ?? `${a.status}${refusalWords(a, o.ctx.key) ? `: ${refusalWords(a, o.ctx.key)}` : ''}`)
        : (refusalWords(a, o.ctx.key) || 'ответ сервиса не похож на ответ модели');
    return { at, ok: false, error, levels: [] };
  }
  const filler = cacheFiller();
  let cache: ModelCheck['cache'];
  const first = await tryReq(url, o.ctx, { method: 'POST', headers, body: ask(filler), timeoutMs: ANSWER_TIMEOUT_MS });
  if (!(first instanceof NetError) && first.status === 200 && validAnswer(first.json)) {
    const wait = (ms: number) => new Promise((r) => setTimeout(r, o.ctx.cacheWaitMs ?? ms));
    for (const pause of [1500, 5000]) {
      await wait(pause);
      const again = await tryReq(url, o.ctx, { method: 'POST', headers, body: ask(filler), timeoutMs: ANSWER_TIMEOUT_MS });
      if (again instanceof NetError || again.status !== 200 || !validAnswer(again.json)) break;
      const u = obj(obj(again.json)?.usage);
      if (!u) continue;
      const total = n(u.prompt_tokens ?? u.input_tokens);
      const read = n(obj(u.prompt_tokens_details)?.cached_tokens ?? obj(u.input_tokens_details)?.cached_tokens ?? u.prompt_cache_hit_tokens);
      if (total > 0 || read > 0) cache = { read, total };
      if (read > 0) break;
    }
  }
  return { at, ok: true, levels: [], ...(cache ? { cache } : {}) };
}
