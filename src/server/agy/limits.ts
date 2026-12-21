/**
 * Antigravity's own limits for the sleep at the limit of the sessions on Antigravity (T-252, SPEC «Сон у лимита»): the
 * quota of the login agy runs on — Google's, not Claude's (LimitsService) nor Codex's (codex/limits.ts).
 *
 * Where the numbers come from: the models' registry reads them anyway (helpers/registry.ts — the record of the
 * Credential Manager → Google's Cloud Code, `fetchAgyQuota`: about a second, no process of agy) for the main gauge with
 * Antigravity the main agent and for the second opinion; this class is the gate's view of that one read — no second
 * request, one cache (HELPER_LIMITS_TTL_MS = LIMITS_TTL_MS, `refresh` not sooner than LIMITS_REFRESH_MIN_MS: Codex's
 * pace). Chosen over `agy -p "/usage" --output-format json`: it answers without spending the quota, but it starts
 * agy.exe (≈240 MB, seconds of start) every minute near the cap, and it asks the same endpoint of Google
 * (`retrieveUserQuotaSummary`, the research of 22.11 on agy 1.5.14) — the registry's read gives the same windows for a fraction of it.
 *
 * The windows the gate watches — the 5 hours and the week of the group «Gemini» (`GEMINI_GROUP`: Gemini 4 Neon, Flash —
 * what the sessions spend by default). A session on a model of another group (a line with a quota of its own such as
 * «Gemini 4 Argon», Claude and GPT through agy) spends another quota: the gate does not hold it (`spendsGemini`).
 *
 * Nobody uses Antigravity (`wanted`: it is not the main agent and no session on it is live) — no read: the answer says
 * `failed` and keeps the last numbers, the sleep neither falls asleep on a new read nor wakes on it (as Codex's with no
 * session connected).
 */
import { LIMIT_SLEEP_AT, LIMIT_SLEEP_NEAR, LIMIT_SLEEP_WINDOWS, type HelperLimitWindow, type HelperLimits, type HelperLimitsProblem, type LimitsProblem, type LimitsResponse, type LimitWindow } from '../../shared/api.js';
import { GEMINI_GROUP, modelGroups } from '../helpers/agy.js';

/** How the registry reads: within its TTL, past it after the minimum interval, or now (a turn failed on the limit). */
export type AgyReadMode = 'ttl' | 'refresh' | 'force';

/** The registry's read of Antigravity's quota (helpers/registry.ts `agyLimitsFor`, `onAgyLimits`). */
export interface AgyLimitsSource {
  /** the numbers after a read of `mode` (a read within the cache answers with what is kept); null — nothing read */
  read(mode: AgyReadMode): Promise<HelperLimits | null>;
  /** every read the registry makes (the board's poll as well); returns the unsubscribe */
  onRead(fn: (l: HelperLimits) => void): () => void;
}

export interface AgyLimitsOptions {
  source: AgyLimitsSource;
  /** Antigravity is in use: the main agent, or a live session on it — else nothing is read for the sleep */
  wanted: () => boolean;
  log?: (line: string) => void;
  now?: () => number;
}

/** A turn failed on the limit: a read this fresh already tells the numbers of that moment. */
export const AGY_LIMIT_HIT_FRESH_MS = 10_000;
/** Numbers this old still tell whether a model's quota is left (the reason of a refusal, `quotaOf`). */
export const AGY_QUOTA_FRESH_MS = 2 * 60_000;

/** A model's problem → the gate's words: a lapsed login is `expired` (agy renews it), the rest as Claude's. */
const PROBLEM: Record<HelperLimitsProblem, LimitsProblem> = {
  'no-login': 'no-login',
  'api-key': 'no-login',
  'stale-login': 'expired',
  expired: 'expired',
  unsupported: 'failed',
  blocked: 'failed',
  'rate-limited': 'rate-limited',
  offline: 'offline',
  failed: 'failed',
};

/** The windows of the group «Gemini» the sleep watches, LIMIT_SLEEP_WINDOWS order (the first of a kind when repeated). */
export function geminiWindows(windows: readonly HelperLimitWindow[]): LimitWindow[] {
  return LIMIT_SLEEP_WINDOWS.flatMap((kind) => {
    const w = windows.find((x) => x.group === GEMINI_GROUP && x.kind === kind);
    return w ? [{ kind, used: w.used, resets_at: w.resets_at }] : [];
  });
}

/** The registry's numbers in the shape of LimitsResponse (the gate's and the main gauge's). */
export function agyLimitsResponse(l: HelperLimits | null): LimitsResponse {
  if (!l) return { windows: [], fetched_at: null };
  return { windows: geminiWindows(l.windows), fetched_at: l.fetched_at, ...(l.problem ? { problem: PROBLEM[l.problem] } : {}) };
}

/**
 * The model spends the quota of «Gemini» — the one the sleep watches: a Gemini model of no group of its own among
 * `groups` (Neon, Flash); no model named (the session runs agy's default — Neon) counts as Gemini.
 */
export function spendsGemini(model: string | null | undefined, groups: readonly string[]): boolean {
  if (!model) return true;
  return modelGroups(model, groups).includes(GEMINI_GROUP);
}

export class AgyLimits {
  private last: HelperLimits | null = null;
  private readonly readers = new Set<(r: LimitsResponse) => void>();
  private readonly off: () => void;
  private readonly now: () => number;
  private readonly log: (line: string) => void;

  constructor(private readonly o: AgyLimitsOptions) {
    this.now = o.now ?? Date.now;
    this.log = o.log ?? (() => undefined);
    this.off = o.source.onRead((l) => this.took(l));
  }

  /** The source goes (the server stops). */
  dispose(): void {
    this.off();
    this.readers.clear();
  }

  snapshot(): LimitsResponse {
    return agyLimitsResponse(this.last);
  }

  /**
   * The current numbers (LimitsService's shape: the gate of sleep.ts reads either): the registry's within its TTL,
   * `refresh` — past it after the minimum interval. Antigravity not in use — no read: the kept numbers with `failed`.
   */
  async get(refresh = false): Promise<LimitsResponse> {
    if (!this.o.wanted()) return { ...this.snapshot(), problem: 'failed' };
    await this.read(refresh ? 'refresh' : 'ttl');
    return this.snapshot();
  }

  /** `fn` gets every read the registry makes (answers from its cache are not told); returns the unsubscribe. */
  onRead(fn: (r: LimitsResponse) => void): () => void {
    this.readers.add(fn);
    return () => this.readers.delete(fn);
  }

  /**
   * A turn of a session failed on Antigravity's quota: the numbers are read now, past the cache — unless they already
   * show a window at the cap with its reset ahead, or a read just before the failure tells them. Resolves once read.
   */
  async hit(): Promise<void> {
    const r = this.snapshot();
    const now = this.now();
    const at = r.fetched_at ? Date.parse(r.fetched_at) : NaN;
    if (!r.problem && r.windows.some((w) => w.used >= LIMIT_SLEEP_AT && w.resets_at != null && Date.parse(w.resets_at) > now)) return;
    if (!r.problem && now - at < AGY_LIMIT_HIT_FRESH_MS) return;
    await this.read('force');
  }

  /**
   * Whether the quota `model` spends is used up, by numbers at most AGY_QUOTA_FRESH_MS old: `spent` — a window of its
   * groups is at LIMIT_SLEEP_AT % or more with the reset ahead; `left` — every one is below LIMIT_SLEEP_NEAR % (far from
   * the cap: a minute of work does not spend the rest); null — between, no fresh numbers, or none of its groups (nothing
   * to tell by).
   */
  quotaOf(model: string | null | undefined): 'spent' | 'left' | null {
    const l = this.last;
    const now = this.now();
    const at = l?.fetched_at ? Date.parse(l.fetched_at) : NaN;
    if (!l || l.problem || !(now - at <= AGY_QUOTA_FRESH_MS)) return null;
    const groups = [...new Set(l.windows.map((w) => w.group))];
    const own = model ? modelGroups(model, groups) : [GEMINI_GROUP];
    const windows = l.windows.filter((w) => own.includes(w.group) && (!w.resets_at || Date.parse(w.resets_at) > now));
    if (!windows.length) return null;
    if (windows.some((w) => w.used >= LIMIT_SLEEP_AT)) return 'spent';
    return windows.every((w) => w.used < LIMIT_SLEEP_NEAR) ? 'left' : null;
  }

  /** The groups the last numbers tell (`spendsGemini`). */
  groups(): string[] {
    return [...new Set((this.last?.windows ?? []).map((w) => w.group))];
  }

  /** The session spends the quota the gate watches (`SleepLimits.spends`): its model is of the group «Gemini» (never a QED provider). */
  spends(info: { agy_model?: string; agy_provider?: string }): boolean {
    if (info.agy_provider) return false;
    return spendsGemini(info.agy_model, this.groups());
  }

  private async read(mode: AgyReadMode): Promise<void> {
    try {
      const l = await this.o.source.read(mode);
      // the registry tells its reads through `onRead` as well; a source that does not — told here
      if (l && l !== this.last) this.took(l);
    } catch (e) {
      this.log(`лимиты Antigravity: ${(e as Error).message}`);
    }
  }

  private took(l: HelperLimits): void {
    if (l.id !== 'antigravity') return;
    if (this.last && this.last.fetched_at === l.fetched_at && this.last.problem === l.problem && this.last.windows === l.windows) return;
    this.last = l;
    const r = this.snapshot();
    for (const fn of this.readers) {
      try {
        fn(r);
      } catch (e) {
        this.log(`лимиты Antigravity: ${(e as Error).message}`);
      }
    }
  }
}

/** A 429 with quota left gives no information about the reason for throttling. */
export function quotaOrCountry<F extends { kind: string; stop: string; text: string }>(f: F, quota: 'spent' | 'left' | null): F {
  if (f.kind !== 'quota' || quota !== 'left') return f;
  return { ...f, kind: 'other', stop: 'unknown', text: AGY_QUOTA_LEFT_REFUSAL };
}

/** The chat's line of that refusal. */
export const AGY_QUOTA_LEFT_REFUSAL = 'Ошибка Antigravity: Google ограничил запросы (429), по последним данным квота модели ещё есть → подожди немного и отправь снова';
