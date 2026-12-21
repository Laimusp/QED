/**
 * Codex's own limits for the sleep at the limit of the sessions on Codex (T-232, SPEC «Сон у лимита»): the 5 hours and
 * the week of the login Codex runs on — not Claude's (LimitsService stays Claude's). The numbers come from the app-server of a session on Codex that is connected now: `account/rateLimits/read`
 * (asks OpenAI, ~1 s) at most once per LIMITS_TTL_MS (`refresh` — LIMITS_REFRESH_MIN_MS), and with no request at all the
 * rolling update every model answer brings (`account/rateLimits/updated`, sparse: merged into the last read). No session
 * connected — no read (nothing to hold then): the answer says `failed`, and the sleep neither falls asleep nor wakes on it.
 * The shape is LimitsService's (`get`, `onRead`): the gate of sleep.ts reads either.
 */
import { LIMIT_SLEEP_AT, LIMITS_REFRESH_MIN_MS, LIMITS_TTL_MS, type LimitsProblem, type LimitsResponse, type LimitWindow } from '../../shared/api.js';
import { parseCodexLimits } from '../helpers/codex.js';

/** A request to an app-server (a session's WebSocket). */
export type LimitsRequest = (method: string, params: unknown) => Promise<unknown>;

/** A turn failed on the limit: a read begun this soon before it already tells the numbers of that moment. */
export const LIMIT_HIT_FRESH_MS = 10_000;

/** The bucket the sessions spend: `rateLimitsByLimitId.codex` (the rolling update names it in `limitId`). */
const CODEX_BUCKET = 'codex';

export interface CodexLimitsOptions {
  /** the app-server of a connected session on Codex; null — none is connected */
  request: () => LimitsRequest | null;
  log?: (line: string) => void;
  now?: () => number;
  ttlMs?: number;
  refreshMinMs?: number;
}

export class CodexLimits {
  private windows: LimitWindow[] = [];
  private fetchedAt: number | null = null;
  private problem: LimitsProblem | undefined;
  /** when the last read (successful or not) started */
  private triedAt = 0;
  /** when the last live `account/rateLimits/updated` notification arrived (T-273) */
  private liveAt = 0;
  private inflight: Promise<LimitsResponse> | null = null;
  private readonly readers = new Set<(r: LimitsResponse) => void>();
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly refreshMinMs: number;
  private readonly log: (line: string) => void;

  constructor(private readonly o: CodexLimitsOptions) {
    this.now = o.now ?? Date.now;
    this.ttlMs = o.ttlMs ?? LIMITS_TTL_MS;
    this.refreshMinMs = o.refreshMinMs ?? LIMITS_REFRESH_MIN_MS;
    this.log = o.log ?? (() => undefined);
  }

  snapshot(): LimitsResponse {
    return { windows: this.windows, fetched_at: this.fetchedAt == null ? null : new Date(this.fetchedAt).toISOString(), ...(this.problem ? { problem: this.problem } : {}) };
  }

  /** The current numbers: cached within the TTL (`refresh` — the minimum interval), else one read shared by all callers. */
  get(refresh = false): Promise<LimitsResponse> {
    if (this.inflight) return this.inflight;
    const now = this.now();
    if (this.triedAt && now - this.triedAt < (refresh ? this.refreshMinMs : this.ttlMs)) return Promise.resolve(this.snapshot());
    this.triedAt = now;
    const p = this.read()
      .then((r) => this.tell(r))
      .finally(() => {
        this.inflight = null;
      });
    this.inflight = p;
    return p;
  }

  /** `fn` gets every read and every rolling update (answers from the cache are not told); returns the unsubscribe. */
  onRead(fn: (r: LimitsResponse) => void): () => void {
    this.readers.add(fn);
    return () => this.readers.delete(fn);
  }

  /**
   * A turn of a session failed on Codex's limit: the numbers are read now, past the cache — unless they already show a
   * window at the cap with its reset ahead, or a read begun just before the failure tells them. Resolves once read.
   */
  async hit(): Promise<void> {
    const now = this.now();
    if (this.fetchedAt != null && !this.problem && this.windows.some((w) => w.used >= LIMIT_SLEEP_AT && w.resets_at != null && Date.parse(w.resets_at) > now)) return;
    if (this.inflight) await this.inflight.catch(() => undefined);
    if (this.triedAt && this.now() - this.triedAt < LIMIT_HIT_FRESH_MS && !this.problem) return;
    this.triedAt = 0;
    await this.get().catch(() => undefined);
  }

  /**
   * `account/rateLimits/updated` of a session's app-server: «sparse rolling rate-limit update — merge available values
   * into the most recent read» (the protocol's words, codex-cli 0.170). Another bucket (a model of its own) is not the
   * sessions' — skipped.
   */
  update(params: unknown): void {
    const snap = params && typeof params === 'object' ? (params as { rateLimits?: unknown }).rateLimits : undefined;
    if (!snap || typeof snap !== 'object') return;
    const limitId = (snap as { limitId?: unknown }).limitId;
    if (typeof limitId === 'string' && limitId && limitId !== CODEX_BUCKET) return;
    const parsed = parseCodexLimits({ rateLimits: snap });
    if (!parsed) return;
    const next = [...this.windows];
    for (const w of parsed.windows) {
      const at = next.findIndex((x) => x.kind === w.kind);
      const old = at >= 0 ? next[at] : undefined;
      // an update without the reset keeps the one known while the share did not drop (the window did not roll over)
      const resets_at = w.resets_at ?? (old && w.used >= old.used ? old.resets_at : null);
      const win: LimitWindow = { kind: w.kind, used: w.used, resets_at };
      if (at >= 0) next[at] = win;
      else next.push(win);
    }
    next.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'five_hour' ? -1 : 1));
    this.windows = next;
    this.fetchedAt = this.now();
    this.liveAt = this.fetchedAt;
    this.problem = undefined;
    this.tell(this.snapshot());
  }

  /** True while `account/rateLimits/updated` notifications have been arriving recently from active sessions (T-273). */
  isLiveFresh(): boolean {
    return this.liveAt > 0 && this.now() - this.liveAt < this.ttlMs;
  }

  private async read(): Promise<LimitsResponse> {
    const request = this.o.request();
    if (!request) return this.failed('failed');
    let r: unknown;
    try {
      r = await request('account/rateLimits/read', { excludeResetCreditDetails: true });
    } catch (e) {
      this.log(`лимиты Codex: account/rateLimits/read не прошёл: ${(e as Error).message}`);
      return this.failed(/rate.?limit|too many/i.test((e as Error).message) ? 'rate-limited' : 'failed');
    }
    const parsed = parseCodexLimits(r);
    if (!parsed) {
      this.log('лимиты Codex: в ответе нет окон');
      return this.failed('failed');
    }
    this.windows = parsed.windows.map((w) => ({ kind: w.kind, used: w.used, resets_at: w.resets_at }));
    this.fetchedAt = this.now();
    if (this.problem) this.log('лимиты Codex: снова читаются');
    this.problem = undefined;
    return this.snapshot();
  }

  private failed(problem: LimitsProblem): LimitsResponse {
    this.problem = problem;
    return this.snapshot();
  }

  private tell(r: LimitsResponse): LimitsResponse {
    for (const fn of this.readers) {
      try {
        fn(r);
      } catch (e) {
        this.log(`лимиты Codex: ${(e as Error).message}`);
      }
    }
    return r;
  }
}
