/**
 * Unified server-side token pool manager for all three environments (Claude Code, Codex, Antigravity; T-417).
 *
 * Responsibilities:
 * - Loads and caches provider API keys in RAM via batch `KeyStore` calls with in-flight coalescing and revision-safe
 *   invalidation when keys are edited/added/deleted.
 * - Implements the three rotation modes: `failover` (default, with optional `return_to_primary`), `session` (pin each
 *   chat/subagent to the least-loaded healthy key to preserve prompt cache, failover on error), and `round-robin`
 *   (per-request rotation with optional `fallback_on_error`).
 * - Classifies upstream failures (429 / 402 / 401 / 403-auth vs 403-WAF / 400 / 404 / 422 / 5xx), handles Retry-After
 *   and adaptive backoff with parallel-wave protection and Half-Open probe locking.
 * - Scrubs every secret in the provider's pool from error texts and logs (`scrubPoolKeys`).
 * - Keeps all runtime statuses, counters, session pins, and the ring buffer of switch events purely in memory so
 *   `~/.qed/settings.json` is never rewritten on LLM traffic.
 */
import {
  effectiveKeys,
  effectivePool,
  keyStoreSlot,
  POOL_EVENTS_MAX,
  type Provider,
  type ProviderKeyMeta,
  type ProviderKeyRuntime,
  type ProviderKeyStatus,
  type ProviderPoolEvent,
  type ProviderPoolSnapshot,
  type ProviderUsageWindow,
} from '../../shared/api.js';
import { plural } from '../../shared/labels.js';
import { secretEquals } from './bridge-token.js';
import { getKeysMany, type KeyStore } from './keys.js';

/** Default exponential 429 backoff when upstream returns no Retry-After header: 1m → 3m → 10m → 30m. */
export const DEFAULT_BACKOFF_MS = [60_000, 180_000, 600_000, 1_800_000] as const;
/** Default exhaustion pause when no reset timestamp is known (402 / quota exceeded). */
export const DEFAULT_EXHAUSTED_MS = 2 * 3600_000;
/** Short cooldown after consecutive 5xx failures on one key. */
export const SERVER_ERROR_COOLDOWN_MS = 30_000;
/** Concurrent 429s within this window of the initial cooldown do not double backoff (wave protection). */
export const WAVE_GUARD_MS = 5_000;
/** Clamping bounds for upstream Retry-After / reset headers. */
export const MIN_RETRY_AFTER_MS = 15_000;
export const MAX_RETRY_AFTER_MS = 24 * 3600_000;
/** Short wait threshold when all keys are in cooldown and one is about to recover. */
export const SHORT_WAIT_MAX_MS = 5_000;
/** Maximum failover attempts in a single HTTP request (fast 429/401/402 vs 5xx). */
export const MAX_FAILOVER_FAST = 10;
export const MAX_FAILOVER_SERVER = 2;
/** Total wall-clock budget for pre-stream failover retries within a single request. */
export const FAILOVER_BUDGET_MS = 30_000;
/** Session pin TTL in `session` mode (2 hours of inactivity). */
const SESSION_PIN_TTL_MS = 2 * 3600_000;
const SESSION_PINS_MAX = 500;
/** Debounce window for `all_blocked` toast notifications per provider. */
const ALL_BLOCKED_NOTIFY_MS = 60_000;

export type ErrorKind = 'rate_limit' | 'exhausted' | 'invalid' | 'server_error' | 'client_error';

export interface ErrorClassification {
  kind: ErrorKind;
  /** True when trying another key in the pool makes sense. */
  failover: boolean;
  /** Parsed upstream Retry-After / reset duration in ms, or null. */
  retryAfterMs: number | null;
  /** Short Russian description (no secrets). */
  reason: string;
}

export interface KeyLease {
  keyId: string;
  label: string;
  hint: string;
  secret: string;
  isProbe: boolean;
  release: () => void;
  reportSuccess: () => void;
  reportFailure: (c: ErrorClassification, httpStatus: number | null, scrubbedMessage: string) => void;
}

export type PoolPick =
  | { ok: true; lease: KeyLease }
  | {
      ok: false;
      kind: 'no_keys' | 'all_invalid' | 'all_cooldown';
      status: number;
      retryAfterMs: number | null;
      message: string;
    };

export interface TokenPoolOptions {
  keys: KeyStore;
  log?: (line: string) => void;
  now?: () => number;
  /** Random jitter added to Retry-After (default 1000..5000 ms); tests can pass `() => 0`. */
  jitterMs?: () => number;
  /** Override minimum Retry-After clamp (default 15_000 ms; tests may pass lower). */
  minRetryAfterMs?: number;
  /** Optional notification callback for invalid keys (once per key) or all keys blocked (debounced). */
  notify?: (level: 'warn', text: string, tag: string) => void;
  /** Optional hook fired asynchronously when a key becomes exhausted (e.g. fetch OpenCode Go `resets_at`). */
  onExhausted?: (provider: Provider, keyId: string, secret: string) => void;
}

interface KeyState {
  status: 'ready' | 'cooldown' | 'exhausted' | 'invalid';
  cooldownUntil: number;
  consecutiveErrors: number;
  consecutive5xx: number;
  lastCooldownSetAt: number;
  lastError: string | null;
  lastErrorStatus: number | null;
  lastUsedAt: number | null;
  requests: number;
  errors: number;
  inFlight: number;
  usage?: ProviderUsageWindow[];
  remainingUsd?: number | null;
}

interface ProviderPoolState {
  activeKeyId: string | null;
  rrCursor: number;
  probingKeyId: string | null;
  keys: Map<string, KeyState>;
  sessionPins: Map<string, { keyId: string; touchedAt: number }>;
  events: ProviderPoolEvent[];
  notifiedInvalid: Set<string>;
  notifiedAllBlockedAt: number;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Scrubs every secret of a provider's pool (length ≥ 8) from text before logging or returning to clients. */
export function scrubPoolKeys(text: string, secrets?: Iterable<string> | null): string {
  if (!text || !secrets) return text;
  let out = text;
  for (const s of secrets) {
    if (s && s.length >= 8 && out.includes(s)) {
      out = out.split(s).join(`…${s.slice(-4)}`);
    }
  }
  return out;
}

/**
 * For providers with mandatory session markers (e.g. OpenCode Go `x-opencode-session`) and a pool of ≥ 2 keys,
 * isolates sessions across accounts by appending the key id (`${session}-${keyId}`).
 * Single-key providers keep `session` verbatim for 100% backward compatibility.
 */
export function poolSessionId(provider: Pick<Provider, 'keys' | 'key_hint' | 'checked_at'>, session: string, keyId: string): string {
  if (!session) return session;
  return effectiveKeys(provider).length >= 2 ? `${session}-${keyId}` : session;
}

/** Formats wait duration in Russian: «45 с», «3 мин», «1 ч 15 мин». */
export function formatCooldownWait(ms: number): string {
  const sec = Math.max(1, Math.ceil(ms / 1000));
  if (sec < 60) return `${sec} с`;
  const min = Math.ceil(sec / 60);
  if (min < 60) return `${min} мин`;
  const h = Math.floor(min / 60);
  const rem = min % 60;
  return rem ? `${h} ч ${rem} мин` : `${h} ч`;
}

function headerValue(headers: Record<string, string | string[] | undefined> | undefined, name: string): string | null {
  if (!headers) return null;
  const low = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== low) continue;
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (Array.isArray(v) && typeof v[0] === 'string' && v[0].trim()) return v[0].trim();
  }
  return null;
}

/** Parses duration formats like `45`, `1m30s`, `2h5m`, `500ms`, or HTTP-date into milliseconds. */
export function parseRetryAfterMs(
  headers: Record<string, string | string[] | undefined> | undefined,
  now = Date.now(),
  minMs = MIN_RETRY_AFTER_MS,
): number | null {
  const raw =
    headerValue(headers, 'retry-after') ??
    headerValue(headers, 'x-ratelimit-reset-requests') ??
    headerValue(headers, 'x-ratelimit-reset-tokens');
  if (!raw) return null;
  let ms: number | null = null;
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    ms = Math.round(Number(raw) * 1000);
  } else if (/^(?:\d+(?:\.\d+)?(?:h|m|s|ms))+$/i.test(raw)) {
    let total = 0;
    for (const m of raw.matchAll(/(\d+(?:\.\d+)?)(ms|h|m|s)/gi)) {
      const n = Number(m[1]);
      const u = m[2].toLowerCase();
      total += u === 'h' ? n * 3600_000 : u === 'm' ? n * 60_000 : u === 's' ? n * 1000 : n;
    }
    if (total > 0) ms = Math.round(total);
  } else {
    const dt = Date.parse(raw);
    if (Number.isFinite(dt)) ms = dt - now;
  }
  if (ms === null || !Number.isFinite(ms) || ms <= 0) return null;
  return Math.max(minMs, Math.min(MAX_RETRY_AFTER_MS, ms));
}

const QUOTA_RE =
  /insufficient_quota|credit balance|quota exceeded|usage limit|exceeded your current quota|billing|out of credits|weekly limit|monthly limit|plan limit|no credits|balance is (too low|exhausted)/i;
const ENTITLEMENT_RE = /entitlementerror|subscription required|no active subscription|plan required/i;
const AUTH_403_RE =
  /authentication_error|invalid_api_key|incorrect api key|api key (expired|revoked|invalid|disabled)|invalid x-api-key|unauthorized|account (deactivated|suspended|disabled)|token (expired|revoked|invalid)/i;
const GEO_WAF_RE = /unsupported_country_region_territory|country, region, or territory not supported|cloudflare|attention required|just a moment|access denied|cf-ray/i;

function extractErrorTypeAndCode(json: unknown): string {
  const one = Array.isArray(json) ? json[0] : json;
  if (!isObj(one)) return '';
  const err = isObj(one.error) ? one.error : one;
  const parts: string[] = [];
  if (typeof err.type === 'string') parts.push(err.type);
  if (typeof err.code === 'string') parts.push(err.code);
  if (typeof err.status === 'string') parts.push(err.status);
  if (typeof err.message === 'string') parts.push(err.message);
  return parts.join(' ');
}

/**
 * Classifies an upstream HTTP or in-band SSE error according to the T-417 error matrix.
 * Crucial invariant: WAF/Cloudflare HTML 403, geo blocks, 400, 404, 413, 422 NEVER poison a key.
 */
export function classifyUpstreamError(input: {
  status: number;
  words?: string;
  bodyText?: string;
  json?: unknown;
  headers?: Record<string, string | string[] | undefined>;
  now?: number;
  minRetryAfterMs?: number;
}): ErrorClassification {
  const { status } = input;
  const ct = (headerValue(input.headers, 'content-type') ?? '').toLowerCase();
  const body = input.bodyText ?? '';
  const isHtml = ct.includes('text/html') || /^\s*<!doctype\s+html|^\s*<html/i.test(body);
  const meta = extractErrorTypeAndCode(input.json);
  const combined = `${meta} ${input.words ?? ''} ${isHtml ? '' : body.slice(0, 400)}`.trim();
  const retryAfterMs = parseRetryAfterMs(input.headers, input.now ?? Date.now(), input.minRetryAfterMs ?? MIN_RETRY_AFTER_MS);

  if (status === 401) {
    return { kind: 'invalid', failover: true, retryAfterMs: null, reason: 'ключ не принят (401)' };
  }
  if (status === 402) {
    return { kind: 'exhausted', failover: true, retryAfterMs, reason: 'исчерпан баланс (402)' };
  }
  if (status === 403) {
    if (isHtml || GEO_WAF_RE.test(combined)) {
      return { kind: 'client_error', failover: false, retryAfterMs: null, reason: 'общая блокировка (403)' };
    }
    if (ENTITLEMENT_RE.test(combined)) {
      return { kind: 'exhausted', failover: true, retryAfterMs, reason: 'нет активной подписки (403)' };
    }
    if (QUOTA_RE.test(combined)) {
      return { kind: 'exhausted', failover: true, retryAfterMs, reason: 'исчерпана квота (403)' };
    }
    if (AUTH_403_RE.test(combined)) {
      return { kind: 'invalid', failover: true, retryAfterMs: null, reason: 'ключ отклонён (403)' };
    }
    // Ambiguous 403 (e.g. model permission or generic proxy policy) — do not poison the key
    return { kind: 'client_error', failover: false, retryAfterMs: null, reason: 'доступ запрещён (403)' };
  }
  if (status === 429) {
    if (QUOTA_RE.test(combined)) {
      return { kind: 'exhausted', failover: true, retryAfterMs, reason: 'исчерпана квота (429)' };
    }
    return { kind: 'rate_limit', failover: true, retryAfterMs, reason: 'лимит запросов (429)' };
  }
  if (status === 500 || status === 502 || status === 503 || status === 504 || status === 529) {
    return { kind: 'server_error', failover: true, retryAfterMs, reason: `сбой сервиса (${status})` };
  }
  return { kind: 'client_error', failover: false, retryAfterMs: null, reason: `ошибка запроса (${status})` };
}

function emptyKeyState(): KeyState {
  return {
    status: 'ready',
    cooldownUntil: 0,
    consecutiveErrors: 0,
    consecutive5xx: 0,
    lastCooldownSetAt: 0,
    lastError: null,
    lastErrorStatus: null,
    lastUsedAt: null,
    requests: 0,
    errors: 0,
    inFlight: 0,
  };
}

function keyDisplayName(k: Pick<ProviderKeyMeta, 'id' | 'label' | 'hint'>): string {
  return k.label || k.hint || k.id;
}

export class TokenPoolManager {
  private readonly nowFn: () => number;
  private readonly jitterFn: () => number;
  private readonly minRetryAfterMs: number;
  /** providerId → Map<keyId, secret> */
  private readonly secretCache = new Map<string, Map<string, string>>();
  /** providerId → in-flight batch load with revision guard */
  private readonly secretInflight = new Map<string, { rev: number; run: Promise<Map<string, string>> }>();
  /** providerId → monotonic invalidation revision */
  private readonly secretRev = new Map<string, number>();
  /** providerId → live pool runtime state */
  private readonly pools = new Map<string, ProviderPoolState>();

  constructor(private readonly o: TokenPoolOptions) {
    this.nowFn = o.now ?? (() => Date.now());
    this.jitterFn = o.jitterMs ?? (() => 1000 + Math.floor(Math.random() * 4000));
    this.minRetryAfterMs = o.minRetryAfterMs ?? MIN_RETRY_AFTER_MS;
  }

  private poolOf(providerId: string): ProviderPoolState {
    let st = this.pools.get(providerId);
    if (!st) {
      st = {
        activeKeyId: null,
        rrCursor: 0,
        probingKeyId: null,
        keys: new Map(),
        sessionPins: new Map(),
        events: [],
        notifiedInvalid: new Set(),
        notifiedAllBlockedAt: 0,
      };
      this.pools.set(providerId, st);
    }
    return st;
  }

  private keyStateOf(pool: ProviderPoolState, keyId: string): KeyState {
    let ks = pool.keys.get(keyId);
    if (!ks) {
      ks = emptyKeyState();
      pool.keys.set(keyId, ks);
    }
    return ks;
  }

  private pushEvent(pool: ProviderPoolState, ev: Omit<ProviderPoolEvent, 'at'>, now = this.nowFn()): void {
    pool.events.push({ at: new Date(now).toISOString(), ...ev });
    if (pool.events.length > POOL_EVENTS_MAX) {
      pool.events.splice(0, pool.events.length - POOL_EVENTS_MAX);
    }
  }

  /** Invalidates RAM secret cache for one provider or all providers (safe against concurrent loads). */
  invalidate(providerId?: string): void {
    if (providerId) {
      this.secretRev.set(providerId, (this.secretRev.get(providerId) ?? 0) + 1);
      this.secretCache.delete(providerId);
      this.secretInflight.delete(providerId);
    } else {
      for (const id of [...this.secretCache.keys(), ...this.secretInflight.keys(), ...this.secretRev.keys()]) {
        this.secretRev.set(id, (this.secretRev.get(id) ?? 0) + 1);
      }
      this.secretCache.clear();
      this.secretInflight.clear();
    }
  }

  /** Removes all runtime state and cached secrets for a deleted provider. */
  pruneProvider(providerId: string): void {
    this.invalidate(providerId);
    this.pools.delete(providerId);
  }

  /**
   * Loads all secrets for `provider` in a single batch `KeyStore` call, with RAM caching and in-flight coalescing.
   * Returns `Map<keyId, secret>`.
   */
  async loadSecrets(provider: Provider): Promise<Map<string, string>> {
    const metas = effectiveKeys(provider);
    if (!metas.length) return new Map();
    const cached = this.secretCache.get(provider.id);
    if (cached && metas.every((m) => !m.enabled || cached.has(m.id))) return cached;
    const rev = this.secretRev.get(provider.id) ?? 0;
    const inflight = this.secretInflight.get(provider.id);
    if (inflight && inflight.rev === rev) return inflight.run;

    const slotByKeyId = new Map<string, string>();
    const slots: string[] = [];
    for (const m of metas) {
      const slot = keyStoreSlot(provider.id, m);
      slotByKeyId.set(m.id, slot);
      slots.push(slot);
    }

    const run = getKeysMany(this.o.keys, slots)
      .then((bySlot) => {
        const out = new Map<string, string>();
        for (const [kid, slot] of slotByKeyId) {
          const secret = bySlot.get(slot);
          if (secret) out.set(kid, secret);
        }
        if ((this.secretRev.get(provider.id) ?? 0) === rev) {
          this.secretCache.set(provider.id, out);
        }
        return out;
      })
      .finally(() => {
        if (this.secretInflight.get(provider.id)?.run === run) {
          this.secretInflight.delete(provider.id);
        }
      });

    this.secretInflight.set(provider.id, { rev, run });
    return run;
  }

  /** Returns all currently cached secrets of a provider (for zero-await scrubbing in error paths). */
  cachedSecrets(providerId: string): string[] {
    const m = this.secretCache.get(providerId);
    return m ? [...m.values()] : [];
  }

  /** Constant-time check whether `candidate` matches any stored secret of `provider` (for legacy session compat). */
  async matchesStoredSecret(provider: Provider, candidate: string): Promise<{ hasStored: boolean; matched: boolean }> {
    const secrets = await this.loadSecrets(provider);
    if (secrets.size === 0) return { hasStored: false, matched: false };
    let matched = false;
    for (const secret of secrets.values()) {
      if (secretEquals(secret, candidate)) matched = true;
    }
    return { hasStored: true, matched };
  }

  /** Removes stale session pins (older than 2h or pointing to removed/disabled keys). */
  private pruneSessionPins(pool: ProviderPoolState, enabledIds: ReadonlySet<string>, now: number): void {
    for (const [sid, pin] of pool.sessionPins) {
      if (now - pin.touchedAt > SESSION_PIN_TTL_MS || !enabledIds.has(pin.keyId)) {
        pool.sessionPins.delete(sid);
      }
    }
    while (pool.sessionPins.size > SESSION_PINS_MAX) {
      const oldest = pool.sessionPins.keys().next().value;
      if (oldest === undefined) break;
      pool.sessionPins.delete(oldest);
    }
  }

  /**
   * Acquires a key lease according to `provider.pool` strategy (`failover` / `session` / `round-robin`).
   * Caller MUST call `lease.release()` in a `finally` block.
   */
  async acquire(
    provider: Provider,
    opts: { sessionId?: string; exclude?: ReadonlySet<string>; now?: number } = {},
  ): Promise<PoolPick> {
    const now = opts.now ?? this.nowFn();
    const metas = effectiveKeys(provider);
    const enabled = metas.filter((k) => k.enabled);
    if (!enabled.length) {
      return {
        ok: false,
        kind: 'no_keys',
        status: 401,
        retryAfterMs: null,
        message: `${provider.name}: нет активных ключей → включи или добавь ключ в настройках провайдера`,
      };
    }

    const secrets = await this.loadSecrets(provider);
    const usable = enabled.filter((k) => secrets.has(k.id));
    if (!usable.length) {
      return {
        ok: false,
        kind: 'no_keys',
        status: 401,
        retryAfterMs: null,
        message: `${provider.name}: ключи не найдены в диспетчере учётных данных → добавь ключ в настройках провайдера`,
      };
    }

    const pool = this.poolOf(provider.id);
    const cfg = effectivePool(provider);
    const exclude = opts.exclude ?? new Set<string>();
    const usableIds = new Set(usable.map((k) => k.id));
    this.pruneSessionPins(pool, usableIds, now);

    // Determine eligibility of each usable key
    const readyList: ProviderKeyMeta[] = [];
    const probeList: ProviderKeyMeta[] = [];
    let earliestWait: { until: number; key: ProviderKeyMeta } | null = null;
    let invalidCount = 0;

    // Single-key provider: never locally block a new request (exclude does not contain it) on transient cooldown/exhaustion
    // because there is no backup key to route around to; live status stays recorded for UI and clears on next success.
    if (usable.length === 1 && !exclude.has(usable[0].id)) {
      readyList.push(usable[0]);
    } else {
      for (const k of usable) {
        const ks = this.keyStateOf(pool, k.id);
        if (exclude.has(k.id)) {
          if ((ks.status === 'cooldown' || ks.status === 'exhausted') && ks.cooldownUntil > now) {
            if (!earliestWait || ks.cooldownUntil < earliestWait.until) earliestWait = { until: ks.cooldownUntil, key: k };
          }
          continue;
        }
        if (ks.status === 'invalid') {
          invalidCount++;
          continue;
        }
        if (ks.status === 'cooldown' || ks.status === 'exhausted') {
          if (ks.cooldownUntil > now) {
            if (!earliestWait || ks.cooldownUntil < earliestWait.until) earliestWait = { until: ks.cooldownUntil, key: k };
            continue;
          }
          // Cooldown expired → Half-Open probe candidate (allow at most 1 concurrent probe per provider)
          if (pool.probingKeyId === null) {
            probeList.push(k);
          }
          continue;
        }
        readyList.push(k);
      }
    }

    const eligibleMap = new Map<string, { meta: ProviderKeyMeta; isProbe: boolean }>();
    for (const k of readyList) eligibleMap.set(k.id, { meta: k, isProbe: false });
    for (const k of probeList) eligibleMap.set(k.id, { meta: k, isProbe: true });

    if (eligibleMap.size === 0) {
      if (earliestWait) {
        const waitMs = Math.max(1000, earliestWait.until - now);
        const msg = `${provider.name}: все ${usable.length} ${plural(usable.length, ['ключ', 'ключа', 'ключей'])} на паузе, ближайший («${keyDisplayName(earliestWait.key)}») освободится через ${formatCooldownWait(waitMs)}`;
        if (now - pool.notifiedAllBlockedAt >= ALL_BLOCKED_NOTIFY_MS) {
          pool.notifiedAllBlockedAt = now;
          this.pushEvent(pool, { kind: 'all_blocked', status: 429, reason: msg }, now);
          this.o.notify?.('warn', msg, `pool-blocked-${provider.id}`);
        }
        return { ok: false, kind: 'all_cooldown', status: 429, retryAfterMs: waitMs, message: msg };
      }
      if (invalidCount > 0 && invalidCount >= usable.length - exclude.size) {
        const msg = `${provider.name}: все ключи пула отклонены сервисом → проверь ключи в настройках провайдера`;
        return { ok: false, kind: 'all_invalid', status: 401, retryAfterMs: null, message: msg };
      }
      // Every remaining non-excluded key is currently being half-open probed — pick the earliest cooldown or report busy 429
      return {
        ok: false,
        kind: 'all_cooldown',
        status: 429,
        retryAfterMs: 2_000,
        message: `${provider.name}: ключи проверяются после паузы — повтори через пару секунд`,
      };
    }

    // Strategy selection
    let picked: { meta: ProviderKeyMeta; isProbe: boolean } | null = null;

    if (cfg.mode === 'failover') {
      if (cfg.return_to_primary) {
        // Always prefer the earliest eligible key in priority order
        for (const k of usable) {
          const cand = eligibleMap.get(k.id);
          if (cand) {
            picked = cand;
            break;
          }
        }
      } else {
        // Stay on activeKeyId while healthy; otherwise scan circularly from activeKeyId + 1
        if (pool.activeKeyId && eligibleMap.has(pool.activeKeyId)) {
          picked = eligibleMap.get(pool.activeKeyId)!;
        } else {
          const fromIdx = pool.activeKeyId ? usable.findIndex((k) => k.id === pool.activeKeyId) : -1;
          const start = fromIdx >= 0 ? (fromIdx + 1) % usable.length : 0;
          // Prefer non-probe ready keys first, then expired probes
          for (let step = 0; step < usable.length; step++) {
            const k = usable[(start + step) % usable.length];
            const cand = eligibleMap.get(k.id);
            if (cand && !cand.isProbe) {
              picked = cand;
              break;
            }
          }
          if (!picked) {
            for (let step = 0; step < usable.length; step++) {
              const k = usable[(start + step) % usable.length];
              const cand = eligibleMap.get(k.id);
              if (cand) {
                picked = cand;
                break;
              }
            }
          }
        }
      }
      if (picked && !picked.isProbe) {
        pool.activeKeyId = picked.meta.id;
      }
    } else if (cfg.mode === 'session') {
      const sid = opts.sessionId?.trim() || '';
      const existingPin = sid ? pool.sessionPins.get(sid) : undefined;
      if (existingPin && eligibleMap.has(existingPin.keyId)) {
        picked = eligibleMap.get(existingPin.keyId)!;
        existingPin.touchedAt = now;
      } else {
        // Pick the least-loaded eligible key (prefer ready over probe; fewest active session pins → fewest inFlight → RR tie-breaker)
        const candidates = readyList.length > 0 ? readyList : probeList;
        const pinCounts = new Map<string, number>();
        for (const k of candidates) pinCounts.set(k.id, 0);
        for (const pin of pool.sessionPins.values()) {
          if (pinCounts.has(pin.keyId)) pinCounts.set(pin.keyId, pinCounts.get(pin.keyId)! + 1);
        }
        const start = pool.rrCursor % usable.length;
        let best: ProviderKeyMeta | null = null;
        let bestPins = Infinity;
        let bestInFlight = Infinity;
        let bestIdx = 0;
        for (let step = 0; step < usable.length; step++) {
          const idx = (start + step) % usable.length;
          const k = usable[idx];
          if (!pinCounts.has(k.id)) continue;
          const pins = pinCounts.get(k.id)!;
          const inf = this.keyStateOf(pool, k.id).inFlight;
          if (!best || pins < bestPins || (pins === bestPins && inf < bestInFlight)) {
            best = k;
            bestPins = pins;
            bestInFlight = inf;
            bestIdx = idx;
          }
        }
        if (best) {
          picked = eligibleMap.get(best.id)!;
          pool.rrCursor = (bestIdx + 1) % usable.length;
          if (sid) pool.sessionPins.set(sid, { keyId: best.id, touchedAt: now });
        }
      }
    } else {
      // round-robin: advance cursor on every request
      const start = pool.rrCursor % usable.length;
      const tryPick = (allowProbe: boolean): { cand: { meta: ProviderKeyMeta; isProbe: boolean }; idx: number } | null => {
        for (let step = 0; step < usable.length; step++) {
          const idx = (start + step) % usable.length;
          const cand = eligibleMap.get(usable[idx].id);
          if (cand && (allowProbe || !cand.isProbe)) return { cand, idx };
        }
        return null;
      };
      const found = tryPick(false) ?? tryPick(true);
      if (found) {
        picked = found.cand;
        pool.rrCursor = (found.idx + 1) % usable.length;
      }
    }

    if (!picked) {
      return {
        ok: false,
        kind: 'all_cooldown',
        status: 429,
        retryAfterMs: 2_000,
        message: `${provider.name}: нет доступных ключей прямо сейчас`,
      };
    }

    const { meta, isProbe } = picked;
    const secret = secrets.get(meta.id)!;
    const ks = this.keyStateOf(pool, meta.id);
    if (isProbe) pool.probingKeyId = meta.id;
    ks.inFlight++;
    ks.requests++;
    ks.lastUsedAt = now;

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      ks.inFlight = Math.max(0, ks.inFlight - 1);
      if (isProbe && pool.probingKeyId === meta.id) {
        pool.probingKeyId = null;
      }
    };

    const reportSuccess = () => {
      const ts = this.nowFn();
      const wasDown = ks.status !== 'ready';
      ks.status = 'ready';
      ks.cooldownUntil = 0;
      ks.consecutiveErrors = 0;
      ks.consecutive5xx = 0;
      ks.lastError = null;
      ks.lastErrorStatus = null;
      pool.notifiedInvalid.delete(meta.id);
      if (cfg.mode === 'failover' && (!cfg.return_to_primary || !pool.activeKeyId)) {
        pool.activeKeyId = meta.id;
      }
      if (wasDown) {
        this.pushEvent(pool, { kind: 'recovered', to_key: meta.id, reason: `ключ «${keyDisplayName(meta)}» снова отвечает` }, ts);
      }
    };

    const reportFailure = (c: ErrorClassification, httpStatus: number | null, scrubbedMessage: string) => {
      const ts = this.nowFn();
      ks.errors++;
      ks.lastError = scrubbedMessage.slice(0, 200) || c.reason;
      ks.lastErrorStatus = httpStatus;

      if (c.kind === 'client_error') {
        // Never poison the key for client/WAF/400/404/422 errors
        return;
      }

      if (c.kind === 'invalid') {
        const wasInvalid = ks.status === 'invalid';
        ks.status = 'invalid';
        ks.cooldownUntil = 0;
        ks.consecutiveErrors++;
        this.dropPinsForKey(pool, meta.id);
        if (pool.activeKeyId === meta.id) pool.activeKeyId = null;
        if (!wasInvalid) {
          this.pushEvent(pool, { kind: 'invalid', from_key: meta.id, status: httpStatus ?? undefined, reason: `${keyDisplayName(meta)}: ${c.reason}` }, ts);
          this.o.log?.(`пул ${provider.name}: ключ «${keyDisplayName(meta)}» выведен — ${c.reason}`);
        }
        if (!pool.notifiedInvalid.has(meta.id)) {
          pool.notifiedInvalid.add(meta.id);
          this.o.notify?.('warn', `${provider.name}: ключ «${keyDisplayName(meta)}» не принят (${httpStatus ?? 401}) → проверь в настройках`, `pool-invalid-${provider.id}-${meta.id}`);
        }
        return;
      }

      if (c.kind === 'exhausted') {
        const waitMs = c.retryAfterMs ?? DEFAULT_EXHAUSTED_MS;
        const alreadyExhausted = ks.status === 'exhausted' && ts - ks.lastCooldownSetAt < WAVE_GUARD_MS;
        ks.status = 'exhausted';
        if (!alreadyExhausted) {
          ks.consecutiveErrors++;
          ks.lastCooldownSetAt = ts;
        }
        ks.cooldownUntil = Math.max(ks.cooldownUntil, ts + waitMs);
        this.dropPinsForKey(pool, meta.id);
        if (pool.activeKeyId === meta.id) pool.activeKeyId = null;
        if (!alreadyExhausted) {
          this.pushEvent(pool, { kind: 'exhausted', from_key: meta.id, status: httpStatus ?? undefined, reason: `${keyDisplayName(meta)}: ${c.reason}` }, ts);
          this.o.log?.(`пул ${provider.name}: ключ «${keyDisplayName(meta)}» исчерпан (${c.reason}), пауза ${formatCooldownWait(waitMs)}`);
          this.o.onExhausted?.(provider, meta.id, secret);
        }
        return;
      }

      if (c.kind === 'rate_limit') {
        // Wave protection: concurrent 429s within 5s do not double backoff
        const inWave = ks.status === 'cooldown' && ts - ks.lastCooldownSetAt < WAVE_GUARD_MS;
        if (!inWave) {
          ks.consecutiveErrors++;
          ks.lastCooldownSetAt = ts;
        }
        let waitMs: number;
        if (c.retryAfterMs !== null) {
          waitMs = c.retryAfterMs + this.jitterFn();
        } else if (cfg.cooldown_minutes) {
          waitMs = cfg.cooldown_minutes * 60_000;
        } else {
          const idx = Math.min(Math.max(0, ks.consecutiveErrors - 1), DEFAULT_BACKOFF_MS.length - 1);
          waitMs = DEFAULT_BACKOFF_MS[idx];
        }
        ks.status = 'cooldown';
        ks.cooldownUntil = Math.max(ks.cooldownUntil, ts + waitMs);
        this.dropPinsForKey(pool, meta.id);
        if (pool.activeKeyId === meta.id) pool.activeKeyId = null;
        if (!inWave) {
          this.pushEvent(pool, { kind: 'cooldown', from_key: meta.id, status: httpStatus ?? undefined, reason: `${keyDisplayName(meta)}: ${c.reason}, пауза ${formatCooldownWait(waitMs)}` }, ts);
          this.o.log?.(`пул ${provider.name}: ключ «${keyDisplayName(meta)}» на паузе ${formatCooldownWait(waitMs)} (${c.reason})`);
        }
        return;
      }

      if (c.kind === 'server_error') {
        ks.consecutive5xx++;
        if (ks.consecutive5xx >= 2) {
          const inWave = ks.status === 'cooldown' && ts - ks.lastCooldownSetAt < WAVE_GUARD_MS;
          if (!inWave) {
            ks.lastCooldownSetAt = ts;
            ks.status = 'cooldown';
            ks.cooldownUntil = Math.max(ks.cooldownUntil, ts + SERVER_ERROR_COOLDOWN_MS);
            this.pushEvent(pool, { kind: 'cooldown', from_key: meta.id, status: httpStatus ?? undefined, reason: `${keyDisplayName(meta)}: ${c.reason}` }, ts);
          }
        }
      }
    };

    return {
      ok: true,
      lease: {
        keyId: meta.id,
        label: keyDisplayName(meta),
        hint: meta.hint,
        secret,
        isProbe,
        release,
        reportSuccess,
        reportFailure,
      },
    };
  }

  /** Records an explicit failover switch event between two keys (for the UI event log). */
  recordSwitch(providerId: string, fromKeyId: string, toKeyId: string, status: number | undefined, reason: string): void {
    const pool = this.poolOf(providerId);
    this.pushEvent(pool, { kind: 'switch', from_key: fromKeyId, to_key: toKeyId, ...(status !== undefined ? { status } : {}), reason });
  }

  private dropPinsForKey(pool: ProviderPoolState, keyId: string): void {
    for (const [sid, pin] of pool.sessionPins) {
      if (pin.keyId === keyId) pool.sessionPins.delete(sid);
    }
  }

  /** Manually selects the active key in failover mode (and clears temporary pause on it if requested). */
  setActiveKey(providerId: string, keyId: string): void {
    const pool = this.poolOf(providerId);
    pool.activeKeyId = keyId;
  }

  /** Resets cooldown/exhausted/invalid state for one key or all keys of `providerId`. */
  resetKey(providerId: string, keyId?: string): void {
    const pool = this.poolOf(providerId);
    const now = this.nowFn();
    const targets = keyId ? [keyId] : [...pool.keys.keys()];
    for (const kid of targets) {
      const ks = pool.keys.get(kid);
      if (!ks) continue;
      const wasDown = ks.status !== 'ready';
      ks.status = 'ready';
      ks.cooldownUntil = 0;
      ks.consecutiveErrors = 0;
      ks.consecutive5xx = 0;
      ks.lastError = null;
      ks.lastErrorStatus = null;
      pool.notifiedInvalid.delete(kid);
      if (pool.probingKeyId === kid) pool.probingKeyId = null;
      if (wasDown) {
        this.pushEvent(pool, { kind: 'recovered', to_key: kid, reason: 'пауза сброшена вручную' }, now);
      }
    }
    pool.notifiedAllBlockedAt = 0;
  }

  /** Applies live OpenCode Go subscription usage windows to a key's runtime state (auto-exhausting when rate-limited). */
  applyUsage(providerId: string, keyId: string, windows: ProviderUsageWindow[], remainingUsd?: number | null): void {
    const pool = this.poolOf(providerId);
    const ks = this.keyStateOf(pool, keyId);
    const now = this.nowFn();
    ks.usage = windows;
    if (remainingUsd !== undefined) ks.remainingUsd = remainingUsd;
    const limited = windows.filter((w) => w.status === 'rate-limited');
    if (limited.length > 0) {
      const resets = limited
        .map((w) => (w.resets_at ? Date.parse(w.resets_at) : NaN))
        .filter((t) => Number.isFinite(t) && t > now);
      const until = resets.length ? Math.max(...resets) + 10_000 : now + DEFAULT_EXHAUSTED_MS;
      ks.status = 'exhausted';
      ks.cooldownUntil = until;
      ks.lastError = 'исчерпано окно подписки';
      this.dropPinsForKey(pool, keyId);
      if (pool.activeKeyId === keyId) pool.activeKeyId = null;
    } else if (ks.status === 'exhausted') {
      ks.status = 'ready';
      ks.cooldownUntil = 0;
      ks.lastError = null;
    }
  }

  /** Updates runtime state from an explicit key check (`POST /api/providers/:id/keys/check`). */
  applyCheckResult(
    providerId: string,
    keyId: string,
    result: { ok: boolean; status?: number; message?: string; usage?: ProviderUsageWindow[]; remainingUsd?: number | null },
  ): void {
    const pool = this.poolOf(providerId);
    const ks = this.keyStateOf(pool, keyId);
    const now = this.nowFn();
    if (result.remainingUsd !== undefined) ks.remainingUsd = result.remainingUsd;
    if (result.ok) {
      const wasDown = ks.status !== 'ready';
      ks.status = 'ready';
      ks.cooldownUntil = 0;
      ks.consecutiveErrors = 0;
      ks.consecutive5xx = 0;
      ks.lastError = null;
      ks.lastErrorStatus = null;
      pool.notifiedInvalid.delete(keyId);
      if (result.usage) this.applyUsage(providerId, keyId, result.usage, result.remainingUsd);
      if (wasDown && ks.status === 'ready') {
        this.pushEvent(pool, { kind: 'recovered', to_key: keyId, reason: 'проверка прошла успешно' }, now);
      }
      return;
    }
    const httpStatus = result.status ?? 0;
    const c = classifyUpstreamError({ status: httpStatus, words: result.message, now, minRetryAfterMs: this.minRetryAfterMs });
    ks.lastError = (result.message ?? c.reason).slice(0, 200);
    ks.lastErrorStatus = httpStatus || null;
    if (c.kind === 'invalid') {
      ks.status = 'invalid';
      ks.cooldownUntil = 0;
      if (pool.activeKeyId === keyId) pool.activeKeyId = null;
      this.dropPinsForKey(pool, keyId);
    } else if (c.kind === 'exhausted') {
      ks.status = 'exhausted';
      ks.cooldownUntil = Math.max(ks.cooldownUntil, now + (c.retryAfterMs ?? DEFAULT_EXHAUSTED_MS));
      if (pool.activeKeyId === keyId) pool.activeKeyId = null;
      this.dropPinsForKey(pool, keyId);
    } else if (c.kind === 'rate_limit') {
      ks.status = 'cooldown';
      ks.cooldownUntil = Math.max(ks.cooldownUntil, now + (c.retryAfterMs ?? DEFAULT_BACKOFF_MS[0]));
      if (pool.activeKeyId === keyId) pool.activeKeyId = null;
      this.dropPinsForKey(pool, keyId);
    }
  }

  /** Helper: whether another failover attempt is permitted for this pool configuration and error kind. */
  canFailover(provider: Provider, c: ErrorClassification, attemptsFast: number, attemptsServer: number, startedAt: number): boolean {
    if (!c.failover) return false;
    const enabledCount = effectiveKeys(provider).filter((k) => k.enabled).length;
    if (enabledCount < 2) return false;
    const cfg = effectivePool(provider);
    if (cfg.mode !== 'failover' && !cfg.fallback_on_error) return false;
    if (this.nowFn() - startedAt >= FAILOVER_BUDGET_MS) return false;
    if (c.kind === 'server_error') return attemptsServer < MAX_FAILOVER_SERVER;
    return attemptsFast < Math.min(enabledCount - 1, MAX_FAILOVER_FAST);
  }

  /** Returns live serializable runtime snapshot of `provider`'s pool (no secrets ever included). */
  snapshot(provider: Provider, now = this.nowFn()): ProviderPoolSnapshot {
    const metas = effectiveKeys(provider);
    const pool = this.pools.get(provider.id);
    const cfg = effectivePool(provider);

    // Count live session pins per key for `session` mode
    const pinCounts = new Map<string, number>();
    if (pool) {
      const enabledIds = new Set(metas.filter((k) => k.enabled).map((k) => k.id));
      this.pruneSessionPins(pool, enabledIds, now);
      for (const pin of pool.sessionPins.values()) {
        pinCounts.set(pin.keyId, (pinCounts.get(pin.keyId) ?? 0) + 1);
      }
    }

    // Determine effective active key for display
    let activeKey: string | null = null;
    if (cfg.mode === 'failover') {
      const isHealthy = (k: ProviderKeyMeta): boolean => {
        if (!k.enabled) return false;
        const ks = pool?.keys.get(k.id);
        if (!ks) return true;
        if (ks.status === 'invalid') return false;
        if ((ks.status === 'cooldown' || ks.status === 'exhausted') && ks.cooldownUntil > now) return false;
        return true;
      };
      if (pool?.activeKeyId) {
        const cur = metas.find((k) => k.id === pool.activeKeyId);
        if (cur && isHealthy(cur)) activeKey = cur.id;
      }
      if (!activeKey) {
        activeKey = metas.find(isHealthy)?.id ?? null;
      }
    }

    const keys: ProviderKeyRuntime[] = metas.map((m) => {
      const ks = pool?.keys.get(m.id);
      let status: ProviderKeyStatus;
      let cooldownUntil: string | null = null;
      if (!m.enabled) {
        status = 'disabled';
      } else if (!ks) {
        status = m.id === activeKey ? 'active' : 'ready';
      } else if (ks.status === 'invalid') {
        status = 'invalid';
      } else if ((ks.status === 'cooldown' || ks.status === 'exhausted') && ks.cooldownUntil > now) {
        status = ks.status;
        cooldownUntil = new Date(ks.cooldownUntil).toISOString();
      } else {
        status = m.id === activeKey ? 'active' : 'ready';
      }
      const sessions = cfg.mode === 'session' ? (pinCounts.get(m.id) ?? 0) : undefined;
      return {
        id: m.id,
        status,
        cooldown_until: cooldownUntil,
        last_error: ks?.lastError ?? null,
        last_error_status: ks?.lastErrorStatus ?? null,
        last_used_at: ks?.lastUsedAt ? new Date(ks.lastUsedAt).toISOString() : null,
        requests: ks?.requests ?? 0,
        errors: ks?.errors ?? 0,
        in_flight: ks?.inFlight ?? 0,
        ...(sessions !== undefined ? { sessions } : {}),
        ...(ks?.usage ? { usage: ks.usage } : {}),
        ...(ks?.remainingUsd !== undefined ? { remaining_usd: ks.remainingUsd } : {}),
      };
    });

    return {
      provider: provider.id,
      active_key: activeKey,
      keys,
      events: pool ? [...pool.events] : [],
    };
  }
}

/** Abortable short sleep used when all keys are in cooldown and one recovers within `SHORT_WAIT_MAX_MS`. */
export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (ms <= 0) return Promise.resolve(!signal?.aborted);
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
