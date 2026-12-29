/**
 * Claude subscription limits (SPEC §«HTTP/WS API», GET /api/limits): the numbers of Claude Code's `/usage` — the 5-hour window,
 * the week, the week of one model. The server reads the Claude Code login (the OAuth token Claude Code stores for
 * itself) and asks Anthropic's usage endpoint, the one `/usage` calls. The token never leaves this module: the board
 * gets percentages and reset times only.
 *
 * Load on Anthropic: one request per LIMITS_TTL_MS whatever the number of open boards (cache + one request in
 * flight); `?refresh=1` skips the cache, but not more often than LIMITS_REFRESH_MIN_MS. Throttling (429, a 403 without
 * Anthropic's error body, a 200 carrying `rate_limit_error`) waits for Retry-After — 5 min when there is none, 1 h at
 * most, as Claude Code itself does. A login Anthropic refused (401, 403 with an error body) is not sent again until
 * Claude Code writes a new one. The login is only read, never renewed here: renewing rotates the refresh token under
 * a running Claude Code.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LIMITS_REFRESH_MIN_MS, LIMITS_TTL_MS, type LimitWindow, type LimitsProblem, type LimitsResponse, type LiveLimitWindow } from '../shared/api.js';
import { claudeKeychainService } from '../shared/accounts.js';
import { claudeHome } from '../shared/journal.js';
import { PACKAGE_ROOT } from '../shared/self.js';

/** Anthropic's usage endpoint behind Claude Code's `/usage` (OAuth login only; an API key has no such limits). */
export const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
/** Beta header Claude Code sends with OAuth-authenticated requests. */
export const OAUTH_BETA = 'oauth-2025-04-20';
/** How long to wait for Anthropic before calling it offline (Claude Code waits 5 s). */
export const USAGE_TIMEOUT_MS = 8_000;
/** Throttled without a usable Retry-After: wait this long; never longer than RATE_LIMIT_MAX_MS. */
export const RATE_LIMIT_BACKOFF_MS = 5 * 60_000;
export const RATE_LIMIT_MAX_MS = 60 * 60_000;
/** A login file that did not parse is read once more after this pause (Claude Code may be rewriting it). */
export const LOGIN_RETRY_MS = 1_000;
/** Live `statusLine` pushes within this window count as fresh and disable 1-minute Anthropic polling (T-273). */
export const LIVE_FRESH_MS = 180_000;
/** Reserve poll interval to `/api/oauth/usage` while live `statusLine` updates are arriving (for per-model week & reset). */
export const LIVE_RESERVE_TTL_MS = 5 * 60_000;
/** Do not clear `limit_hit` from an out-of-order <100 % live push arriving within this grace after StopFailure. */
export const LIVE_HIT_CLEAR_MS = 10_000;
/**
 * macOS keeps the login in the Keychain under this service name (other systems — `.credentials.json`).
 * [гипотеза] With CLAUDE_CONFIG_DIR set Claude Code adds a suffix to the name — then the Keychain read finds nothing
 * and the board says «нет входа».
 */
export const KEYCHAIN_SERVICE = 'Claude Code-credentials';
/** The scope Claude Code requires before it asks the usage endpoint (besides `user:inference`). */
export const USAGE_SCOPE = 'user:profile';

/** An honest User-Agent: Anthropic sees that the board asks, not Claude Code (Claude Code sends «claude-cli/<версия> …»). */
let userAgentCache: string | null = null;
export function userAgent(): string {
  if (userAgentCache) return userAgentCache;
  let version = '';
  try {
    version = String((JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8')) as { version?: unknown }).version ?? '');
  } catch {
    /* no package.json next to the build — the name alone */
  }
  userAgentCache = /^[\w.+-]+$/.test(version) ? `qed/${version}` : 'qed';
  return userAgentCache;
}

export interface ClaudeLogin {
  /** OAuth access token — stays inside this module */
  token: string;
  /** ms since epoch; null = unknown */
  expiresAt: number | null;
  /** granted scopes; null = the file does not say */
  scopes: string[] | null;
  /** the plan as the file names it (`subscriptionType`: `max`, `pro`…); absent — not told (T-241: «Claude · Max» of the second opinion) */
  plan?: string;
  /** account e-mail from `.claude.json` `oauthAccount.emailAddress`, when present (T-418) */
  email?: string;
  /** organization name from `.claude.json` `oauthAccount.organizationName`, when present (T-418) */
  org?: string;
}

/** Claude Code's config folder: env QED_CLAUDE_HOME → CLAUDE_CONFIG_DIR → ~/.claude (the same rule as `qed install`; src/shared/journal.ts). */
export { claudeHome };

/** `{ claudeAiOauth: { accessToken, expiresAt, scopes, subscriptionType } }` → login; anything else → null. */
export function parseLogin(json: unknown): ClaudeLogin | null {
  if (!json || typeof json !== 'object') return null;
  const o = (json as { claudeAiOauth?: unknown }).claudeAiOauth;
  if (!o || typeof o !== 'object') return null;
  const { accessToken, expiresAt, scopes, subscriptionType } = o as { accessToken?: unknown; expiresAt?: unknown; scopes?: unknown; subscriptionType?: unknown };
  if (typeof accessToken !== 'string' || !accessToken) return null;
  const exp = typeof expiresAt === 'number' ? expiresAt : typeof expiresAt === 'string' && expiresAt.trim() ? Number(expiresAt) : NaN;
  return {
    token: accessToken,
    expiresAt: Number.isFinite(exp) && exp > 0 ? exp : null,
    scopes: Array.isArray(scopes) ? scopes.filter((s): s is string => typeof s === 'string') : null,
    ...(typeof subscriptionType === 'string' && /^[\w .-]{1,40}$/.test(subscriptionType) ? { plan: subscriptionType } : {}),
  };
}

/** The login file exists but cannot be read or parsed — e.g. caught mid-write by Claude Code renewing the login. */
export class LoginUnreadable extends Error {
  constructor(reason: string) {
    super(`файл входа Claude Code не читается: ${reason}`);
    this.name = 'LoginUnreadable';
  }
}

/**
 * The Claude Code login: `<home>/.credentials.json` (Windows, Linux); on macOS the Keychain when there is no file.
 * No file, or a file without an OAuth login (API key users) → null. A file that exists but does not parse →
 * LoginUnreadable: Claude Code writes it through a temp file and a rename, but on Windows a failed rename falls back
 * to rewriting in place — a reader may catch it empty or cut. A transient state the caller retries, not «no login».
 */
function readClaudeOAuthAccountMeta(env: NodeJS.ProcessEnv): { email?: string; org?: string } {
  const cfgPath = env.CLAUDE_CONFIG_DIR
    ? path.join(path.resolve(env.CLAUDE_CONFIG_DIR), '.claude.json')
    : env.QED_CLAUDE_HOME
      ? path.join(path.dirname(path.resolve(env.QED_CLAUDE_HOME)), '.claude.json')
      : path.join(os.homedir(), '.claude.json');
  try {
    const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as { oauthAccount?: unknown };
    const oa = raw?.oauthAccount && typeof raw.oauthAccount === 'object' ? (raw.oauthAccount as Record<string, unknown>) : null;
    if (!oa) return {};
    const email = typeof oa.emailAddress === 'string' && oa.emailAddress.trim() ? oa.emailAddress.trim() : undefined;
    const org = typeof oa.organizationName === 'string' && oa.organizationName.trim() ? oa.organizationName.trim() : undefined;
    return { ...(email ? { email } : {}), ...(org ? { org } : {}) };
  } catch {
    return {};
  }
}

export function readClaudeLogin(env: NodeJS.ProcessEnv = process.env): ClaudeLogin | null {
  let text: string | null = null;
  try {
    text = fs.readFileSync(path.join(claudeHome(env), '.credentials.json'), 'utf8');
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw new LoginUnreadable(code ?? (e as Error).message);
  }
  if (text != null) {
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new LoginUnreadable('не JSON');
    }
    const parsed = parseLogin(json);
    if (!parsed) return null;
    const meta = readClaudeOAuthAccountMeta(env);
    return { ...parsed, ...meta };
  }
  if (process.platform === 'darwin') {
    const service = claudeKeychainService(env.CLAUDE_CONFIG_DIR);
    const r = spawnSync('security', ['find-generic-password', '-s', service, '-w'], { encoding: 'utf8', windowsHide: true, timeout: 3_000 });
    if (r.status === 0 && r.stdout.trim()) {
      try {
        const parsed = parseLogin(JSON.parse(r.stdout.trim()));
        if (!parsed) return null;
        return { ...parsed, ...readClaudeOAuthAccountMeta(env) };
      } catch {
        return null;
      }
    }
  }
  return null;
}

const num = (v: unknown): number => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN);

/**
 * `resets_at` → ISO rounded to the minute, or null. Anthropic computes it from «now», so two reads 15 s apart give
 * 14:10:00.03 and 14:09:59.64 — truncating would show 14:09 one minute and 14:10 the next.
 */
function resetIso(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(Math.round(t / 60_000) * 60_000).toISOString() : null;
}

/** `{ utilization, resets_at }` (the per-window objects) → used/reset; null when the share is not a number. */
function legacyWindow(v: unknown): { used: number; resets_at: string | null } | null {
  if (!v || typeof v !== 'object') return null;
  const { utilization, resets_at } = v as { utilization?: unknown; resets_at?: unknown };
  const used = num(utilization);
  return Number.isFinite(used) ? { used: Math.max(0, used), resets_at: resetIso(resets_at) } : null;
}

/** Legacy per-model weekly keys → the model family name. */
const LEGACY_MODEL_KEYS: Record<string, string> = { seven_day_opus: 'Opus', seven_day_sonnet: 'Sonnet' };

/**
 * Anthropic's answer → windows: 5 hours, the week, then the week of each model family. Two shapes, both read:
 * per-window objects (`five_hour`, `seven_day`, `seven_day_opus`, `seven_day_sonnet`: `{ utilization %, resets_at }`)
 * and the newer list `limits[]` (`{ kind: session | weekly_all | weekly_scoped, percent, resets_at,
 * scope.model.display_name }`), where per-model weeks live now. The objects win for 5 hours and the week, the list
 * for models (one window per family). Unknown kinds and malformed entries are skipped; null when nothing is usable.
 */
export function parseUsage(body: unknown): LimitWindow[] | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const src = body as Record<string, unknown>;
  const list = Array.isArray(src.limits) ? (src.limits as unknown[]).filter((x): x is Record<string, unknown> => !!x && typeof x === 'object') : [];
  const fromList = (kind: string) => {
    const e = list.find((x) => x.kind === kind);
    const used = e ? num(e.percent) : NaN;
    return e && Number.isFinite(used) ? { used: Math.max(0, used), resets_at: resetIso(e.resets_at) } : null;
  };
  const out: LimitWindow[] = [];
  const five = legacyWindow(src.five_hour) ?? fromList('session');
  if (five) out.push({ kind: 'five_hour', ...five });
  const week = legacyWindow(src.seven_day) ?? fromList('weekly_all');
  if (week) out.push({ kind: 'seven_day', ...week });
  const models = new Map<string, LimitWindow>();
  for (const e of list) {
    if (e.kind !== 'weekly_scoped') continue;
    const scope = e.scope as { model?: { display_name?: unknown } } | null | undefined;
    const name = typeof scope?.model?.display_name === 'string' ? scope.model.display_name.trim() : '';
    const used = num(e.percent);
    if (!name || !Number.isFinite(used) || models.has(name.toLowerCase())) continue;
    models.set(name.toLowerCase(), { kind: 'seven_day_model', model: name, used: Math.max(0, used), resets_at: resetIso(e.resets_at) });
  }
  for (const [key, name] of Object.entries(LEGACY_MODEL_KEYS)) {
    const w = legacyWindow(src[key]);
    if (w && !models.has(name.toLowerCase())) models.set(name.toLowerCase(), { kind: 'seven_day_model', model: name, ...w });
  }
  out.push(...models.values());
  return out.length ? out : null;
}

/** Retry-After: seconds or an HTTP date → ms from `now`; null when absent or unreadable. */
export function retryAfterMs(header: string | null, now: number): number | null {
  if (!header) return null;
  const s = Number(header);
  if (Number.isFinite(s) && s >= 0) return s * 1000;
  const t = Date.parse(header);
  return Number.isFinite(t) ? Math.max(0, t - now) : null;
}

/** How long a throttled read waits: Retry-After when it is above zero, else 5 min; 1 h at most (Claude Code's rule). */
export function throttleWaitMs(header: string | null, now: number): number {
  const ra = retryAfterMs(header, now);
  return Math.min(ra != null && ra > 0 ? ra : RATE_LIMIT_BACKOFF_MS, RATE_LIMIT_MAX_MS);
}

/** Anthropic's error envelope `{ error: { type } }` — present on a refused login, absent on plain throttling. */
function errorType(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const e = (body as { error?: unknown }).error;
  return e && typeof e === 'object' && typeof (e as { type?: unknown }).type === 'string' ? (e as { type: string }).type : null;
}

export interface LimitsOptions {
  fetch?: typeof fetch;
  readLogin?: () => ClaudeLogin | null;
  now?: () => number;
  timeoutMs?: number;
  ttlMs?: number;
  refreshMinMs?: number;
  /** pause before the second look at a half-written login file (tests shorten it) */
  loginRetryMs?: number;
  /** how long live `statusLine` updates count as fresh (default LIVE_FRESH_MS; tests shorten it) */
  liveFreshMs?: number;
  /** reserve `/api/oauth/usage` TTL while live updates are fresh (default LIVE_RESERVE_TTL_MS) */
  liveReserveTtlMs?: number;
  log?: (line: string) => void;
}

type Outcome = { windows: LimitWindow[] } | { problem: LimitsProblem; retryAt?: number; badToken?: string };

export class LimitsService {
  private readonly fetchImpl: typeof fetch;
  private readonly readLogin: () => ClaudeLogin | null;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly ttlMs: number;
  private readonly refreshMinMs: number;
  private readonly loginRetryMs: number;
  private readonly liveFreshMs: number;
  private readonly liveReserveTtlMs: number;
  private readonly log: (line: string) => void;
  /** last successful windows and when they were read */
  private windows: LimitWindow[] = [];
  private fetchedAt: number | null = null;
  private problem: LimitsProblem | undefined;
  /** last reserve-poll problem logged while live data stayed fresh (dedupes repeated log lines) */
  private reserveProblem: LimitsProblem | undefined;
  /** when the last attempt (successful or not) started */
  private triedAt = 0;
  /** when the last accepted live `statusLine` update arrived (T-273) */
  private liveAt = 0;
  /** no request to Anthropic before this moment (throttled) */
  private retryAt = 0;
  /** a token Anthropic refused — not sent again (Claude Code writes a new one when it renews the login) */
  private badToken: string | null = null;
  private inflight: Promise<LimitsResponse> | null = null;
  /** the first time a session ran into the limit since the last good read (`noteLimitHit`); null — not since then */
  private limitHit: number | null = null;
  /** the read after a stop on the limit, put off to LIMITS_REFRESH_MIN_MS after the last one */
  private hitTimer: ReturnType<typeof setTimeout> | null = null;
  /** told every answer a read of Anthropic gave (`onRead`) */
  private readonly readers = new Set<(r: LimitsResponse) => void>();

  constructor(opts: LimitsOptions = {}) {
    this.fetchImpl = opts.fetch ?? ((...a) => fetch(...a));
    this.readLogin = opts.readLogin ?? (() => readClaudeLogin());
    this.now = opts.now ?? Date.now;
    this.timeoutMs = opts.timeoutMs ?? USAGE_TIMEOUT_MS;
    this.ttlMs = opts.ttlMs ?? LIMITS_TTL_MS;
    this.refreshMinMs = opts.refreshMinMs ?? LIMITS_REFRESH_MIN_MS;
    this.loginRetryMs = opts.loginRetryMs ?? LOGIN_RETRY_MS;
    this.liveFreshMs = opts.liveFreshMs ?? LIVE_FRESH_MS;
    this.liveReserveTtlMs = opts.liveReserveTtlMs ?? LIVE_RESERVE_TTL_MS;
    this.log = opts.log ?? (() => {});
  }

  /**
   * True while live `rate_limits` (`five_hour` and `seven_day`) from active Claude sessions have arrived recently and
   * neither window has reset since the last push (T-273). While true, 1-minute `/api/oauth/usage` polling is disabled.
   */
  isLiveFresh(now = this.now()): boolean {
    if (this.liveAt <= 0 || now - this.liveAt >= this.liveFreshMs || this.limitHit != null) return false;
    const five = this.windows.find((w) => w.kind === 'five_hour');
    const week = this.windows.find((w) => w.kind === 'seven_day');
    if (!five || !week) return false;
    for (const w of [five, week]) {
      const reset = w.resets_at ? Date.parse(w.resets_at) : NaN;
      if (Number.isFinite(reset) && reset <= now && reset > this.liveAt) return false;
    }
    return true;
  }

  /**
   * Ingests live `five_hour` / `seven_day` usage windows from Claude Code's `statusLine` (`POST /hook/limits`, T-273).
   * Preserves per-model weekly windows from `/api/oauth/usage`, ignores stale packets from before a rollover, keeps
   * usage monotone within the same window across parallel sessions, clears stale problems, and notifies subscribers.
   */
  ingestLive(incoming: readonly LiveLimitWindow[]): boolean {
    if (!incoming.length) return false;
    const now = this.now();
    const byKind = new Map<string, LimitWindow>();
    const models: LimitWindow[] = [];
    for (const w of this.windows) {
      if (w.kind === 'five_hour' || w.kind === 'seven_day') byKind.set(w.kind, w);
      else models.push(w);
    }
    let accepted = false;
    for (const inc of incoming) {
      if (inc.kind !== 'five_hour' && inc.kind !== 'seven_day' || !Number.isFinite(inc.used)) continue;
      const used = Math.max(0, inc.used);
      const resets_at = resetIso(inc.resets_at);
      const old = byKind.get(inc.kind);
      if (!old) {
        byKind.set(inc.kind, { kind: inc.kind, used, resets_at });
        accepted = true;
        continue;
      }
      const oldReset = old.resets_at ? Date.parse(old.resets_at) : null;
      const incReset = resets_at ? Date.parse(resets_at) : null;
      // stale packet from an earlier window before rollover — drop
      if (incReset != null && oldReset != null && incReset + 60_000 < oldReset) continue;
      // window rolled over to a newer reset — take the new window as-is
      const rolled =
        (incReset != null && oldReset != null && incReset > oldReset + 60_000) ||
        (oldReset != null && oldReset <= now && (incReset == null || incReset > oldReset));
      if (rolled) {
        byKind.set(inc.kind, { kind: inc.kind, used, resets_at });
      } else {
        // same window: keep monotone max to avoid backward jitter from out-of-order parallel sessions
        byKind.set(inc.kind, { kind: inc.kind, used: Math.max(old.used, used), resets_at: resets_at ?? old.resets_at });
      }
      accepted = true;
    }
    if (!accepted) return false;
    const next: LimitWindow[] = [];
    const five = byKind.get('five_hour');
    const week = byKind.get('seven_day');
    if (five) next.push(five);
    if (week) next.push(week);
    next.push(...models);
    this.windows = next;
    this.fetchedAt = now;
    this.liveAt = now;
    if (this.problem) this.log('лимиты Claude: снова читаются');
    this.problem = undefined;
    this.reserveProblem = undefined;
    if (this.limitHit != null) {
      const spent = next.some((w) => w.used >= 100 && (w.resets_at == null || Date.parse(w.resets_at) > now));
      if (spent || now - this.limitHit >= LIVE_HIT_CLEAR_MS) this.limitHit = null;
    }
    this.tell(this.snapshot());
    return true;
  }

  /** The current answer: cached within the TTL (extended to reserve TTL while live data is fresh), otherwise one request shared by all callers. */
  get(refresh = false): Promise<LimitsResponse> {
    if (this.inflight) return this.inflight;
    const now = this.now();
    const age = now - this.triedAt;
    const ttl = this.isLiveFresh(now) ? this.liveReserveTtlMs : this.ttlMs;
    if (this.triedAt && age < (refresh ? this.refreshMinMs : ttl)) return Promise.resolve(this.snapshot());
    this.triedAt = now;
    const p = this.read()
      .then((o) => this.tell(this.apply(o, now)))
      .finally(() => {
        this.inflight = null;
      });
    this.inflight = p;
    return p;
  }

  /**
   * `fn` gets the answer of every read of Anthropic, whoever asked for it — a board, the read after a stop on the limit,
   * the sleep at the limit (T-101); answers from the cache are not told. Returns the unsubscribe.
   */
  onRead(fn: (r: LimitsResponse) => void): () => void {
    this.readers.add(fn);
    return () => this.readers.delete(fn);
  }

  private tell(r: LimitsResponse): LimitsResponse {
    for (const fn of this.readers) {
      try {
        fn(r);
      } catch (e) {
        this.log(`лимиты Claude: ${(e as Error).message}`);
      }
    }
    return r;
  }

  /**
   * A session of the board ran into the limit (StopFailure `rate_limit`, SPEC §«HTTP/WS API», T-100). Numbers that already show a
   * spent window with its reset ahead say it themselves — nothing to do. Otherwise they are older than the stop, and the
   * board says so (`limit_hit`) until a read begun after it succeeds. That read goes past the cache, as soon as the
   * minimum interval of the «обновить» button allows (Anthropic throttles this address: a burst of reads would cost a
   * 5-minute pause): Claude Code has just used its login — renewed it, if it had run out while every session sat idle —
   * so Anthropic answers now. More stops at the same time (a burst of subagents) cost no more requests: one read begun
   * after the first stop is enough.
   */
  noteLimitHit(): void {
    const now = this.now();
    const spent = this.windows.some((w) => w.used >= 100 && (w.resets_at == null || Date.parse(w.resets_at) > now));
    if (this.fetchedAt != null && spent) return;
    const freshHit = this.limitHit == null;
    this.limitHit ??= now;
    // tell the sleep gate at once so parallel sessions sleep immediately even if /api/oauth/usage is in 429 backoff (T-273)
    if (freshHit) this.tell(this.snapshot());
    this.readAfterHit();
  }

  /** One read begun after the stop on the limit: after a read in flight, not sooner than LIMITS_REFRESH_MIN_MS after the last. */
  private readAfterHit(): void {
    if (this.limitHit == null || this.triedAt >= this.limitHit || this.hitTimer) return;
    if (this.inflight) {
      const next = () => this.readAfterHit();
      void this.inflight.then(next, next);
      return;
    }
    const wait = this.triedAt + this.refreshMinMs - this.now();
    if (wait > 0) {
      this.hitTimer = setTimeout(() => {
        this.hitTimer = null;
        this.readAfterHit();
      }, wait);
      this.hitTimer.unref?.();
      return;
    }
    this.triedAt = 0;
    void this.get().catch(() => undefined);
  }

  /** A turn of a session ended normally (Stop): Anthropic answered it, so the stop on the limit is behind (T-100). */
  noteTurnEnded(): void {
    if (this.limitHit != null && this.now() > this.limitHit) this.limitHit = null;
  }

  private snapshot(): LimitsResponse {
    const r: LimitsResponse = { windows: this.windows, fetched_at: this.fetchedAt == null ? null : new Date(this.fetchedAt).toISOString() };
    if (this.problem) r.problem = this.problem;
    if (this.limitHit != null) r.limit_hit = new Date(this.limitHit).toISOString();
    return r;
  }

  /** `startedAt` — when the read began: one begun before a stop on the limit says nothing about it. */
  private apply(o: Outcome, startedAt: number): LimitsResponse {
    if ('windows' in o) {
      if (this.limitHit != null && startedAt >= this.limitHit) this.limitHit = null;
      // if live statusLine pushed a newer reading of the same window while this API read was in flight, keep the higher share
      if (this.liveAt > startedAt) {
        const cur = new Map(this.windows.filter((w) => w.kind === 'five_hour' || w.kind === 'seven_day').map((w) => [w.kind, w]));
        this.windows = o.windows.map((w) => {
          const prev = cur.get(w.kind);
          if (!prev) return w;
          const pr = prev.resets_at ? Date.parse(prev.resets_at) : null;
          const wr = w.resets_at ? Date.parse(w.resets_at) : null;
          if (pr != null && wr != null && Math.abs(pr - wr) <= 60_000 && prev.used > w.used) return { ...w, used: prev.used };
          return w;
        });
      } else {
        this.windows = o.windows;
      }
      this.fetchedAt = this.now();
      if (this.problem) this.log('лимиты Claude: снова читаются');
      this.problem = undefined;
      this.reserveProblem = undefined;
    } else {
      if (o.retryAt) this.retryAt = o.retryAt;
      if (o.badToken) this.badToken = o.badToken;
      if (this.isLiveFresh(this.now())) {
        if (o.problem !== this.reserveProblem) this.log(`лимиты Claude: резервный опрос — ${o.problem} (данные идут из сессий)`);
        this.reserveProblem = o.problem;
      } else {
        if (o.problem !== this.problem) this.log(`лимиты Claude: ${o.problem}`);
        this.problem = o.problem;
      }
    }
    return this.snapshot();
  }

  private throttled(res: Response): Outcome {
    return { problem: 'rate-limited', retryAt: this.now() + throttleWaitMs(res.headers.get('retry-after'), this.now()) };
  }

  private async read(): Promise<Outcome> {
    let login: ClaudeLogin | null;
    try {
      login = this.readLogin();
    } catch {
      // caught the file mid-write: one more look shortly after, then give up for this round (old numbers stay)
      await new Promise((r) => setTimeout(r, this.loginRetryMs));
      try {
        login = this.readLogin();
      } catch {
        return { problem: 'failed' };
      }
    }
    // no login, or one that may not read usage (Claude Code itself does not ask without this scope)
    if (!login || (login.scopes && !login.scopes.includes(USAGE_SCOPE))) return { problem: 'no-login' };
    const now = this.now();
    if (login.expiresAt != null && login.expiresAt <= now) return { problem: 'expired' };
    if (login.token === this.badToken) return { problem: this.problem ?? 'expired' };
    if (now < this.retryAt) return { problem: 'rate-limited' };
    // one deadline for the headers and the body: a stalled answer must not hold the shared request forever
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), this.timeoutMs);
    try {
      let res: Response;
      try {
        res = await this.fetchImpl(USAGE_URL, {
          method: 'GET',
          headers: { Authorization: `Bearer ${login.token}`, 'anthropic-beta': OAUTH_BETA, Accept: 'application/json', 'User-Agent': userAgent() },
          signal: ctl.signal,
        });
      } catch {
        return { problem: 'offline' };
      }
      if (res.status === 401) return { problem: 'expired', badToken: login.token };
      if (res.status === 403) {
        // a refused login carries Anthropic's error body; a bare 403 is throttling (Claude Code reads it the same way)
        const refused = errorType(await res.json().catch(() => null)) != null;
        return refused ? { problem: 'expired', badToken: login.token } : this.throttled(res);
      }
      if (res.status === 429) return this.throttled(res);
      if (!res.ok) return { problem: 'failed' };
      let body: unknown;
      try {
        body = await res.json();
      } catch {
        return { problem: ctl.signal.aborted ? 'offline' : 'failed' };
      }
      if (errorType(body) === 'rate_limit_error') return this.throttled(res);
      const windows = parseUsage(body);
      return windows ? { windows } : { problem: 'failed' };
    } finally {
      clearTimeout(timer);
    }
  }
}
