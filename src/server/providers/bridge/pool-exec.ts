/**
 * Shared proxy-layer helpers for authenticating local bridge requests, acquiring keys from `TokenPoolManager`,
 * and detecting in-band SSE errors before headers are flushed (T-417).
 */
import type { Provider } from '../../../shared/api.js';
import { BRIDGE_TOKEN_PREFIX, isValidBridgeToken } from '../bridge-token.js';
import {
  SHORT_WAIT_MAX_MS,
  sleepAbortable,
  type KeyLease,
  type PoolPick,
  type TokenPoolManager,
} from '../pool.js';
import { hostOf } from '../store.js';
import { isObj, upstreamWords } from './anthropic.js';

export type BridgeAuthResult =
  | { ok: true; mode: 'pool' }
  | { ok: true; mode: 'direct'; key: string }
  | { ok: false; status: number; message: string };

/**
 * Authenticates an incoming local proxy request (`/llm/<pid>/...`).
 * - Opaque local bridge token (`qed-br-...`) → verified in constant time against `<QED_HOME>/bridge-secret`, always uses `pool`.
 * - Non-bridge token (legacy running session or standalone unit test):
 *   - When `pool` has secrets stored for `provider`, requires constant-time match against one of the stored secrets and routes through `pool`.
 *   - When `pool` is absent or has no stored keys for `provider` (unit-test fixture without KeyStore), allows direct single-key mode if `provider.key_hint` is non-null.
 * - Anthropic subscription/API keys (`sk-ant-...`) are never forwarded to third-party providers.
 */
export async function authenticateBridgeRequest(o: {
  pool: TokenPoolManager | null;
  provider: Provider;
  gotToken: string;
  settingsFile: string;
  env?: NodeJS.ProcessEnv;
}): Promise<BridgeAuthResult> {
  const { pool, provider, gotToken } = o;
  if (!gotToken) {
    return { ok: false, status: 401, message: `${provider.name}: ключ не пришёл → проверь ключ в настройках провайдера` };
  }
  if (gotToken.startsWith('sk-ant-')) {
    return { ok: false, status: 401, message: `${provider.name}: пришёл ключ Anthropic — чужому сервису он не уходит → проверь ключ провайдера` };
  }
  if (gotToken.startsWith(BRIDGE_TOKEN_PREFIX)) {
    if (!isValidBridgeToken(gotToken, provider.id, o.settingsFile, o.env)) {
      return { ok: false, status: 401, message: `${provider.name}: неверный локальный токен переходника → перезапусти сессию` };
    }
    if (!pool) {
      return { ok: false, status: 500, message: `${provider.name}: пул ключей сервера не подключён` };
    }
    return { ok: true, mode: 'pool' };
  }
  if (pool) {
    const check = await pool.matchesStoredSecret(provider, gotToken);
    if (check.hasStored) {
      if (!check.matched) {
        return { ok: false, status: 401, message: `${provider.name}: ключ не совпадает с ключами провайдера → перезапусти сессию` };
      }
      return { ok: true, mode: 'pool' };
    }
  }
  if (!provider.key_hint) {
    return { ok: false, status: 401, message: `${provider.name}: ключ не задан → впиши ключ в настройках провайдера` };
  }
  return { ok: true, mode: 'direct', key: gotToken };
}

/** Wraps a single direct key (test fallback without KeyStore) into the `KeyLease` contract. */
export function makeDirectLease(key: string): KeyLease {
  return {
    keyId: 'direct',
    label: 'ключ',
    hint: key.length > 4 ? `…${key.slice(-4)}` : '…',
    secret: key,
    isProbe: false,
    release: () => undefined,
    reportSuccess: () => undefined,
    reportFailure: () => undefined,
  };
}

/** Acquires a key lease from `pool`, performing one abortable short wait if all keys are recovering within 5 s. */
export async function acquireOrWait(
  pool: TokenPoolManager,
  provider: Provider,
  opts: { sessionId?: string; exclude: ReadonlySet<string>; signal?: AbortSignal },
): Promise<PoolPick> {
  const first = await pool.acquire(provider, opts);
  if (first.ok) return first;
  if (first.kind === 'all_cooldown' && first.retryAfterMs !== null && first.retryAfterMs <= SHORT_WAIT_MAX_MS) {
    const waited = await sleepAbortable(first.retryAfterMs + 50, opts.signal);
    if (!waited) return first;
    return pool.acquire(provider, opts);
  }
  return first;
}

/** Auth headers for an Anthropic-format upstream: Ollama cloud accepts Bearer without x-api-key; others take both. */
export function anthropicAuthHeaders(p: Pick<Provider, 'base_url'>, key: string, accept = 'text/event-stream'): Record<string, string> {
  const host = hostOf(p.base_url);
  const base: Record<string, string> = { authorization: `Bearer ${key}`, 'anthropic-version': '2023-06-01', accept };
  if (host !== 'ollama.com') base['x-api-key'] = key;
  return base;
}

export interface InBandError {
  status: number;
  message: string;
  json: unknown;
}

/** Maps an error object's type/code to a canonical HTTP status when delivered inside an HTTP 200 SSE or JSON payload. */
export function statusFromErrorJson(json: unknown): number {
  const one = Array.isArray(json) ? json[0] : json;
  if (!isObj(one)) return 502;
  const err = isObj(one.error) ? one.error : isObj(one.response) && isObj(one.response.error) ? one.response.error : one;
  const code = err.code ?? err.status;
  if (typeof code === 'number' && code >= 400 && code < 600) return code;
  if (typeof code === 'string' && /^\d{3}$/.test(code)) {
    const n = Number(code);
    if (n >= 400 && n < 600) return n;
  }
  const tag = `${typeof err.type === 'string' ? err.type : ''} ${typeof err.code === 'string' ? err.code : ''} ${typeof err.message === 'string' ? err.message : ''}`.toLowerCase();
  if (/rate_limit|too_many_requests|429/.test(tag)) return 429;
  if (/insufficient_quota|credit|billing|402/.test(tag)) return 402;
  if (/authentication_error|invalid_api_key|unauthorized|401/.test(tag)) return 401;
  if (/permission_error|entitlement|forbidden|403/.test(tag)) return 403;
  if (/overloaded|529/.test(tag)) return 529;
  if (/invalid_request|bad_request|400/.test(tag)) return 400;
  if (/not_found|404/.test(tag)) return 404;
  if (/server_error|internal|api_error|500|502|503|504/.test(tag)) return 500;
  return 502;
}

/**
 * Inspects a single raw SSE event block (lines separated by `\n` or `\r\n`) for an in-band API error
 * (Anthropic `event: error` / `{"type":"error"}`, OpenAI `{"error":...}`, Responses `response.failed`).
 */
export function detectInBandSseError(rawEvent: string): InBandError | null {
  let eventName = '';
  const dataLines: string[] = [];
  for (const line of rawEvent.split(/\r\n|\n|\r/)) {
    if (!line || line.startsWith(':')) continue;
    const at = line.indexOf(':');
    const field = at < 0 ? line : line.slice(0, at);
    let val = at < 0 ? '' : line.slice(at + 1);
    if (val.startsWith(' ')) val = val.slice(1);
    if (field === 'event') eventName = val.trim().toLowerCase();
    else if (field === 'data') dataLines.push(val);
  }
  const dataStr = dataLines.join('\n').trim();
  if (!dataStr || dataStr === '[DONE]') return null;
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(dataStr);
  } catch {
    if (eventName === 'error') {
      return { status: 502, message: dataStr.slice(0, 400), json: null };
    }
    return null;
  }
  if (!isObj(parsed)) return null;
  const type = typeof parsed.type === 'string' ? parsed.type.toLowerCase() : '';
  const isErr =
    eventName === 'error' ||
    type === 'error' ||
    isObj(parsed.error) ||
    (type === 'response.failed' && isObj(parsed.response) && isObj(parsed.response.error));
  if (!isErr) return null;
  const targetJson = type === 'response.failed' && isObj(parsed.response) ? parsed.response : parsed;
  const status = statusFromErrorJson(targetJson);
  const message = upstreamWords(targetJson, dataStr) || `ошибка потока (${status})`;
  return { status, message, json: targetJson };
}

/** Detects a JSON error object returned inside an HTTP 200 non-streaming response. */
export function detectJsonError(parsed: unknown, rawText: string): InBandError | null {
  if (!isObj(parsed)) return null;
  const type = typeof parsed.type === 'string' ? parsed.type.toLowerCase() : '';
  if (type === 'error' || isObj(parsed.error)) {
    const status = statusFromErrorJson(parsed);
    return { status, message: upstreamWords(parsed, rawText) || `ошибка ответа (${status})`, json: parsed };
  }
  return null;
}

/** Finds the byte/character end index of the first SSE event boundary (`\n\n` or `\r\n\r\n`), or -1 if incomplete. */
export function findSseBoundary(buf: string): number {
  const lf = buf.indexOf('\n\n');
  const crlf = buf.indexOf('\r\n\r\n');
  if (lf < 0 && crlf < 0) return -1;
  if (lf < 0) return crlf + 4;
  if (crlf < 0) return lf + 2;
  return lf < crlf ? lf + 2 : crlf + 4;
}
