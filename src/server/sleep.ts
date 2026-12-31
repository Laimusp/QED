/**
 * The sleep at the limit (T-101, T-273, SPEC §«Сессии, обработчики, живое состояние» «Сон у лимита»;
 * `BoardSettings.limit_sleep`, off by default). The 5-hour window or the week reaches the effective sleep threshold
 * (99 % for one calm session; dynamically lower under parallel sessions, running subagents, or fast burn rate — down
 * to ~91–95 %) with its reset ahead → the agents sleep until that reset: every call the board's sessions and their
 * agents make — a tool (PreToolUse) or a turn (UserPromptSubmit: the person's message, the return of background work)
 * — waits at the hook `ROUTES.hookGate` (`hold`).
 *
 * The numbers come from LimitsService (shared with the boards, fed live from Claude Code's `statusLine` when active):
 * every read and live push tells the gate (`onRead`). While live data is fresh, the gate disables 1-minute Anthropic
 * polling and falls back to the reserve TTL. When a session hits `StopFailure: rate_limit` while `/api/oauth/usage` is
 * throttled (429) or stale, the gate immediately puts the other sessions to sleep until the active window's known reset
 * (`emergency: true`), refining the wake-up time once the API answers.
 *
 * The sessions on Codex (T-232) sleep at Codex's own limit through a second gate (`agent: 'codex'`, app.ts): its numbers
 * come from Codex's app-server (codex/limits.ts), and what waits at it is a turn a session would start (codex/session.ts) —
 * Codex has no hook to hold each call at. The sessions on Antigravity (T-252) sleep the same way through a third
 * (`agent: 'antigravity'`): Google's quota of the group «Gemini» (agy/limits.ts), a turn waits (agy/limitwait.ts).
 * Every word of a gate names its agent (`AGENT_WHO`): with more than one main agent «агенты спят» would read as every
 * session of the board.
 */
import {
  LIMIT_SLEEP_AT,
  LIMIT_SLEEP_NEAR,
  LIMIT_SLEEP_WINDOWS,
  LIMITS_REFRESH_MIN_MS,
  LIMITS_TTL_MS,
  type AgentKind,
  type LimitSleep,
  type LimitWindowKind,
  type LimitsResponse,
  type LimitWindow,
  type SleepThresholdInfo,
} from '../shared/api.js';
import { AGENT_WHO, LIMIT_SLEEP_EMERGENCY_TEXT, LIMIT_SLEEP_WINDOW_LABELS, sleepThresholdText } from '../shared/labels.js';
import type { LimitsService } from './limits.js';

/** While the setting is off the file is looked at this often (a hand edit, another board's change goes through PATCH). */
export const SLEEP_IDLE_CHECK_MS = 60_000;
/**
 * The read that confirms the reset goes this long after it: the server rounds `resets_at` to the minute (up to 30 s
 * early), and Anthropic needs a moment to roll the window over.
 */
export const SLEEP_WAKE_GRACE_MS = 40_000;
/** While they sleep the clock is looked at this often: a PC that slept through the reset wakes them right after. */
export const SLEEP_TICK_MAX_MS = 60_000;

/** Below this burn rate (%/min) a single active session keeps the full 99 % threshold (T-273). */
export const CALM_BURN_PER_MIN = 0.5;
/** Burn-rate history horizon: older samples are dropped. */
const BURN_WINDOW_MS = 10 * 60_000;
/** Preferred lookback window for responsive burn-rate calculation. */
const BURN_LOOKBACK_MS = 3 * 60_000;
/** Minimum time span between two samples so 1-second bursts do not fabricate huge rates. */
export const BURN_MIN_SPAN_MS = 15_000;
/** Samples older than this say nothing about the current burn rate. */
const BURN_STALE_MS = 5 * 60_000;
const BURN_MAX_SAMPLES = 40;

/** Why the agents woke: the limit is there again, a person woke them, the setting went off. */
export type WakeReason = 'reset' | 'manual' | 'off';

/** Active concurrent load of one agent (spending its subscription limit, T-273). */
export interface SleepLoad {
  sessions: number;
  subagents: number;
}

const ZERO_LOAD: SleepLoad = { sessions: 0, subagents: 0 };

/** Per-agent parameters for the adaptive safety margin below LIMIT_SLEEP_AT (T-273). */
export interface SleepAdaptiveProfile {
  /** minutes of burn rate to reserve when live push updates are active */
  horizonMin: number;
  /** minutes of burn rate to reserve when relying on periodic polling */
  polledHorizonMin: number;
  /** % reserved per additional concurrent active worker (session or running subagent) beyond 1 */
  perExtraWorker: number;
  /** maximum reduction below LIMIT_SLEEP_AT (99 %) */
  maxMargin: number;
}

export const SLEEP_PROFILES: Record<AgentKind, SleepAdaptiveProfile> = {
  // Claude: PreToolUse gate + live statusLine (~0.3–5 s lag), short horizon, up to 7 % margin (min 92 %)
  claude: { horizonMin: 0.5, polledHorizonMin: 1.5, perExtraWorker: 0.5, maxMargin: 7 },
  // Codex: live updates, no PreToolUse (in-flight turns run to completion), 1 % per extra worker, up to 8 % margin (min 91 %)
  codex: { horizonMin: 1.0, polledHorizonMin: 1.5, perExtraWorker: 1.0, maxMargin: 8 },
  // Antigravity: polled quota + in-flight turns run to completion (compatible with T-252)
  antigravity: { horizonMin: 2.0, polledHorizonMin: 3.0, perExtraWorker: 1.0, maxMargin: 8 },
};

/** Computes the effective sleep threshold from active load, burn rate, and data freshness (T-273). */
export function adaptiveThreshold(agent: AgentKind, load: SleepLoad, burnPerMin: number, liveFresh: boolean): SleepThresholdInfo {
  const sessions = Math.max(0, Math.floor(load.sessions));
  const subagents = Math.max(0, Math.floor(load.subagents));
  const burn = Number.isFinite(burnPerMin) && burnPerMin > 0 ? Math.round(burnPerMin * 10) / 10 : 0;
  const active = sessions + subagents;
  const profile = SLEEP_PROFILES[agent];
  if (active <= 1 && burn < CALM_BURN_PER_MIN) {
    return { at: LIMIT_SLEEP_AT, sessions, subagents, burn_per_min: burn };
  }
  const horizon = liveFresh ? profile.horizonMin : profile.polledHorizonMin;
  const effectiveBurn = burn >= CALM_BURN_PER_MIN ? burn : 0;
  const extraWorkers = Math.max(0, active - 1);
  const margin = Math.min(profile.maxMargin, Math.ceil(effectiveBurn * horizon + profile.perExtraWorker * extraWorkers));
  return { at: Math.max(1, LIMIT_SLEEP_AT - margin), sessions, subagents, burn_per_min: burn };
}

export interface SleepHost {
  limits: Pick<LimitsService, 'get' | 'onRead'> & { isLiveFresh?(): boolean };
  /** the setting `limit_sleep` now (read every time: a change applies at once) */
  enabled(): boolean;
  /** active sessions and running subagents of this agent now (T-273); absent — 0 (calm, 99 %) */
  load?: () => SleepLoad;
  /** the sleep began, moved its wake-up, changed its numbers (`prev` — before) or ended (`sleep` null, `why`) */
  changed(sleep: LimitSleep | null, prev: LimitSleep | null, why?: WakeReason): void;
  /** the first held call of the session `id` / its last one went (`until` null); also when the wake-up moved */
  held(id: string, until: string | null): void;
  log(line: string): void;
  now?: () => number;
  /** whose limit: `codex` — Codex's own (T-232), `antigravity` — Antigravity's (T-252), the sleep carries it (`LimitSleep.agent`); absent — Claude's */
  agent?: AgentKind;
}

/** A held call: `respond` lets it go (the hook gets `{}`). */
export interface SleepHold {
  readonly id: string | null;
  respond(): void;
  /** Releases this hold from the gate that created it (including per-account gates, T-418). */
  drop?: () => void;
}

interface BurnSample {
  at: number;
  used: number;
  resets_at: string | null;
}

const keyOf = (w: { kind: string; resets_at: string | null }) => `${w.kind}@${w.resets_at}`;

export class LimitSleepGate {
  private sleep: LimitSleep | null = null;
  private readonly holds = new Set<SleepHold>();
  /** windows (`kind@resets_at`) a person woke the agents from: they do not put them to sleep again before their reset */
  private readonly woken = new Set<string>();
  /** recent fresh samples per watched window for burn-rate calculation (%/min, T-273) */
  private readonly samples = new Map<LimitWindowKind, BurnSample[]>();
  /** the last numbers the gate saw: how soon to read again */
  private last: LimitsResponse | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private started = false;
  private tickGen: number | null = null;
  private gen = 0;
  private offRead: (() => void) | null = null;
  private readonly now: () => number;
  private readonly agent: AgentKind;
  /** the gate's lines in the server's log */
  private readonly tag: string;

  constructor(private readonly host: SleepHost) {
    this.now = host.now ?? Date.now;
    this.agent = host.agent ?? 'claude';
    this.tag = this.agent === 'claude' ? 'сон у лимита' : `сон у лимита ${AGENT_WHO[this.agent]}`;
  }

  /** Begins watching: every read of the limits, and reads of its own while the setting is on. */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.gen++;
    this.offRead = this.host.limits.onRead((r) => this.evaluate(r));
    this.schedule(0);
  }

  /**
   * The server stops: no more reads. Held calls are not let go — their sessions end with the server, and a call let go
   * now would start a tool in a terminal about to be closed.
   */
  stop(): void {
    this.started = false;
    this.gen++;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.offRead?.();
    this.offRead = null;
  }

  current(): LimitSleep | null {
    return this.sleep;
  }

  /** Wake-up ISO timestamp while `id` has at least one held call on this gate; null otherwise. */
  heldUntil(id: string): string | null {
    if (!this.sleep) return null;
    for (const h of this.holds) if (h.id === id) return this.sleep.until;
    return null;
  }

  /** Effective sleep threshold for this agent right now while `limit_sleep` is on; null when the setting is off (T-273). */
  thresholdInfo(now = this.now()): SleepThresholdInfo | null {
    if (!this.host.enabled()) return null;
    let best: SleepThresholdInfo | null = null;
    for (const kind of LIMIT_SLEEP_WINDOWS) {
      const info = this.thresholdFor(kind, now);
      if (!best || info.at < best.at || (info.at === best.at && info.burn_per_min > best.burn_per_min)) best = info;
    }
    return best;
  }

  /** Re-checks the last known limits against the current load (e.g. when more parallel sessions or subagents start). */
  checkLoad(): void {
    if (!this.sleep && this.last && this.host.enabled()) this.evaluate(this.last, false);
  }

  /** The setting changed: look now (on — read the limits; off — wake them). */
  poke(): void {
    if (this.started) this.schedule(0);
  }

  /**
   * A call at the gate (`ROUTES.hookGate`) of the session `id` (null — not known: held all the same, the limit is the
   * login's): awake → null, the hook answers at once; asleep → held until they wake (`respond`).
   */
  hold(id: string | null, respond: () => void): SleepHold | null {
    if (!this.sleep) return null;
    const h: SleepHold = { id, respond, drop: () => this.drop(h) };
    const first = id != null && !this.heldIds().has(id);
    this.holds.add(h);
    if (first) this.host.held(id, this.sleep.until);
    return h;
  }

  /** Claude Code dropped the held call (Esc stopped the turn, the process went). */
  drop(h: SleepHold): void {
    if (!this.holds.delete(h)) return;
    if (h.id != null && !this.heldIds().has(h.id)) this.host.held(h.id, null);
  }

  /** «Разбудить сейчас»: they wake at once; the windows that put them to sleep do not do it again before their reset. */
  wakeNow(): void {
    if (!this.sleep) return;
    for (const w of this.sleep.windows) this.woken.add(keyOf(w));
    this.wake('manual');
  }

  /** One look: the setting, the clock, the numbers; then the next look. Public for tests (they call it without `start`). */
  async tick(): Promise<void> {
    const gen = this.gen;
    if (this.tickGen === gen) return;
    this.tickGen = gen;
    try {
      await this.look(gen);
    } catch (e) {
      if (this.gen === gen) this.host.log(`${this.tag}: ${(e as Error).message}`);
    } finally {
      if (this.tickGen === gen) this.tickGen = null;
    }
    if (this.started && this.gen === gen) this.schedule(this.nextDelay());
  }

  private async look(gen: number): Promise<void> {
    if (!this.host.enabled()) {
      this.woken.clear();
      if (this.sleep) this.wake('off');
      return;
    }
    if (!this.sleep) {
      // when live data from active sessions is fresh, avoid 1-minute /api/oauth/usage polling (T-273)
      const r = await this.host.limits.get(this.near() && !this.liveFresh());
      if (this.gen !== gen) return;
      this.evaluate(r);
      return;
    }
    if (this.now() < Date.parse(this.sleep.until) + SLEEP_WAKE_GRACE_MS) return;
    // the reset is behind: the numbers either show the window over or hold it on (a later reset, a new window spent)
    const r = await this.host.limits.get(true);
    if (this.gen !== gen) return;
    this.evaluate(r);
    if (this.sleep && this.now() >= Date.parse(this.sleep.until) + SLEEP_WAKE_GRACE_MS) this.wake('reset');
  }

  /** The numbers say: sleep (or sleep longer), or — read just now and holding nothing — wake. */
  private evaluate(r: LimitsResponse, recordBurn = true): void {
    this.last = r;
    if (recordBurn) this.recordSamples(r);
    if (!this.host.enabled()) return;
    const now = this.now();
    for (const k of this.woken) if (!(Date.parse(k.slice(k.indexOf('@') + 1)) > now)) this.woken.delete(k);

    const prevSleep = this.sleep;
    const prevKeys = new Set((prevSleep?.windows ?? []).map(keyOf));
    const prevAt = prevSleep?.threshold?.at ?? LIMIT_SLEEP_AT;

    const hot: LimitWindow[] = [];
    let bestThreshold: SleepThresholdInfo | undefined;
    for (const kind of LIMIT_SLEEP_WINDOWS) {
      const info = this.thresholdFor(kind, now);
      for (const w of r.windows) {
        if (w.kind !== kind || w.resets_at == null || !(Date.parse(w.resets_at) > now)) continue;
        const k = keyOf(w);
        if (this.woken.has(k)) continue;
        // hysteresis: a window that already triggered adaptive sleep keeps its entry threshold so load/burn dropping while asleep never wakes prematurely
        const effectiveAt = prevKeys.has(k) ? Math.min(info.at, prevAt) : info.at;
        if (w.used >= effectiveAt) {
          hot.push(w);
          const candidate = prevKeys.has(k) && prevSleep?.threshold && prevAt < info.at ? prevSleep.threshold : info;
          if (candidate.at < LIMIT_SLEEP_AT && (!bestThreshold || candidate.at < bestThreshold.at)) bestThreshold = candidate;
        }
      }
    }
    if (hot.length) {
      // only report the lowered adaptive threshold when it actually triggered sleep below LIMIT_SLEEP_AT
      const adaptiveTriggered = hot.some((w) => w.used < LIMIT_SLEEP_AT);
      this.fallAsleep(hot, adaptiveTriggered ? bestThreshold : undefined, false);
      return;
    }

    // emergency sleep on first StopFailure rate_limit while usage API is in 429 backoff or stale (T-273)
    if (r.limit_hit) {
      const em = emergencyWindow(r.windows, now, this.woken);
      if (em) {
        this.fallAsleep([em], undefined, true);
        return;
      }
    }

    // fresh numbers from after the sleep began, with no window at the cap and no active limit_hit: the limit is there again
    const read = r.fetched_at ? Date.parse(r.fetched_at) : NaN;
    if (this.sleep && !r.problem && !r.limit_hit && read >= Date.parse(this.sleep.since)) this.wake('reset');
  }

  private fallAsleep(hot: LimitWindow[], threshold?: SleepThresholdInfo, emergency = false): void {
    const windows = hot.map((w) => ({ kind: w.kind, used: w.used, resets_at: w.resets_at as string }));
    const until = new Date(Math.max(...windows.map((w) => Date.parse(w.resets_at)))).toISOString();
    const prev = this.sleep;
    const next: LimitSleep = {
      since: prev?.since ?? new Date(this.now()).toISOString(),
      until,
      windows,
      ...(this.host.agent && this.host.agent !== 'claude' ? { agent: this.host.agent } : {}),
      ...(threshold && threshold.at < LIMIT_SLEEP_AT ? { threshold } : {}),
      ...(emergency ? { emergency: true } : {}),
    };
    if (prev && JSON.stringify(prev) === JSON.stringify(next)) return;
    this.sleep = next;
    const extra = emergency ? ` (${LIMIT_SLEEP_EMERGENCY_TEXT})` : next.threshold ? ` (${sleepThresholdText(next.threshold)})` : '';
    if (!prev) this.host.log(`${this.tag}: ${windowsText(windows, this.host.agent)}${extra} — агенты спят до ${until}`);
    else if (prev.until !== until) {
      this.host.log(`${this.tag}: ${windowsText(windows, this.host.agent)}${extra} — агенты спят дольше, до ${until}`);
      for (const id of this.heldIds()) this.host.held(id, until);
    }
    this.host.changed(this.sleep, prev);
    // the next look comes for the new wake-up
    if (this.started && this.tickGen !== this.gen) this.schedule(this.nextDelay());
  }

  private wake(why: WakeReason): void {
    const prev = this.sleep;
    if (!prev) return;
    this.sleep = null;
    this.release();
    this.host.log(`${this.tag}: агенты проснулись (${why === 'manual' ? 'их разбудили' : why === 'off' ? 'сон выключен в настройках' : 'лимит снова есть'})`);
    this.host.changed(null, prev, why);
  }

  /** Every held call goes; their sessions are no longer asleep. */
  private release(): void {
    const ids = this.heldIds();
    const all = [...this.holds];
    this.holds.clear();
    for (const h of all) h.respond();
    for (const id of ids) this.host.held(id, null);
  }

  private heldIds(): Set<string> {
    const ids = new Set<string>();
    for (const h of this.holds) if (h.id != null) ids.add(h.id);
    return ids;
  }

  private liveFresh(): boolean {
    return this.host.limits.isLiveFresh?.() === true;
  }

  private thresholdFor(kind: LimitWindowKind, now: number): SleepThresholdInfo {
    const load = this.host.load ? this.host.load() : ZERO_LOAD;
    return adaptiveThreshold(this.agent, load, this.burnRateOf(kind, now), this.liveFresh());
  }

  private recordSamples(r: LimitsResponse): void {
    if (r.problem || !r.fetched_at) return;
    const at = Date.parse(r.fetched_at);
    if (!Number.isFinite(at)) return;
    for (const w of r.windows) {
      if (!LIMIT_SLEEP_WINDOWS.includes(w.kind)) continue;
      let list = this.samples.get(w.kind);
      if (!list) {
        list = [];
        this.samples.set(w.kind, list);
      }
      const prev = list.at(-1);
      if (prev) {
        const pr = prev.resets_at ? Date.parse(prev.resets_at) : null;
        const wr = w.resets_at ? Date.parse(w.resets_at) : null;
        const rolled = (pr != null && wr != null && Math.abs(pr - wr) > 60_000) || w.used + 1 < prev.used;
        if (rolled) list.length = 0;
        else if (at <= prev.at) continue;
      }
      list.push({ at, used: w.used, resets_at: w.resets_at });
      const cutoff = at - BURN_WINDOW_MS;
      while (list.length > 1 && (list[0].at < cutoff || list.length > BURN_MAX_SAMPLES)) list.shift();
    }
  }

  /** Observed burn rate (%/min) of `kind` from recent fresh samples; 0 when idle or too few samples. */
  burnRateOf(kind: LimitWindowKind, now = this.now()): number {
    const list = this.samples.get(kind);
    if (!list || list.length < 2) return 0;
    const latest = list[list.length - 1];
    if (now - latest.at > BURN_STALE_MS) return 0;
    let anchor: BurnSample | null = null;
    for (const s of list) {
      const span = latest.at - s.at;
      if (span < BURN_MIN_SPAN_MS) continue;
      if (span <= BURN_LOOKBACK_MS) {
        anchor = s;
        break;
      }
      anchor = s;
    }
    if (!anchor) return 0;
    const du = latest.used - anchor.used;
    if (du <= 0) return 0;
    return du / ((latest.at - anchor.at) / 60_000);
  }

  /** A watched window is near the sleep threshold: when not fed live, the next read skips the cache (once a minute at most). */
  private near(): boolean {
    const now = this.now();
    return (this.last?.windows ?? []).some((w) => LIMIT_SLEEP_WINDOWS.includes(w.kind) && w.used >= Math.min(LIMIT_SLEEP_NEAR, this.thresholdFor(w.kind, now).at - 5));
  }

  private nextDelay(): number {
    if (!this.host.enabled()) return SLEEP_IDLE_CHECK_MS;
    if (this.sleep) return Math.min(Math.max(Date.parse(this.sleep.until) + SLEEP_WAKE_GRACE_MS - this.now(), 1_000), SLEEP_TICK_MAX_MS);
    return this.near() && !this.liveFresh() ? LIMITS_REFRESH_MIN_MS : LIMITS_TTL_MS;
  }

  private schedule(ms: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.tick();
    }, ms);
    this.timer.unref?.();
  }
}

/** The watched windows at `threshold` % (default LIMIT_SLEEP_AT) or more whose reset is ahead, LIMIT_SLEEP_WINDOWS order. */
export function hotWindows(windows: readonly LimitWindow[], now: number, threshold = LIMIT_SLEEP_AT): LimitWindow[] {
  return LIMIT_SLEEP_WINDOWS.flatMap((kind) => windows.filter((w) => w.kind === kind)).filter(
    (w) => w.used >= threshold && w.resets_at != null && Date.parse(w.resets_at) > now,
  );
}

/** Best known active watched window for emergency sleep after `StopFailure: rate_limit` (highest share, reset ahead, not manually woken). */
export function emergencyWindow(windows: readonly LimitWindow[], now: number, woken: ReadonlySet<string>): LimitWindow | null {
  let best: LimitWindow | null = null;
  for (const kind of LIMIT_SLEEP_WINDOWS) {
    for (const w of windows) {
      if (w.kind !== kind || w.resets_at == null || !(Date.parse(w.resets_at) > now)) continue;
      if (woken.has(keyOf(w))) continue;
      if (!best || w.used > best.used) best = w;
    }
  }
  return best;
}

/**
 * «лимит на 5 часов — 99 %, недельный лимит — 100 %» (the share rounded down, as `/usage` shows it); Codex's — «лимит
 * Codex на 5 часов — 100 %», Antigravity's — «лимит Antigravity на 5 часов — 100 %».
 */
export function windowsText(windows: LimitSleep['windows'], agent: AgentKind = 'claude'): string {
  const label = LIMIT_SLEEP_WINDOW_LABELS[agent];
  return windows.map((w) => `${label[w.kind]} — ${Math.floor(w.used)} %`).join(', ');
}

const WEEKDAY_SHORT = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];
const pad = (n: number) => String(n).padStart(2, '0');

/** The wake-up in the server's local time, as the board writes it: «18:20», «завтра 09:00», «пн 10:00», «24.10 10:00». */
export function clockText(iso: string, now: number): string {
  const t = new Date(iso);
  const a = new Date(t);
  const b = new Date(now);
  a.setHours(0, 0, 0, 0);
  b.setHours(0, 0, 0, 0);
  const days = Math.round((a.getTime() - b.getTime()) / 86_400_000);
  const hm = `${pad(t.getHours())}:${pad(t.getMinutes())}`;
  if (days === 0) return hm;
  if (days === 1) return `завтра ${hm}`;
  if (days > 1 && days < 7) return `${WEEKDAY_SHORT[t.getDay()]} ${hm}`;
  return `${pad(t.getDate())}.${pad(t.getMonth() + 1)} ${hm}`;
}

/**
 * The phone's notice of a sleep: «Лимит Claude на исходе: лимит на 5 часов — 99 %. Сессии Claude спят до 18:20 и продолжат
 * сами»; Codex's and Antigravity's name their agent; includes adaptive threshold reason when below 99 % or emergency
 * reason after StopFailure (T-273).
 */
export function sleepNoticeText(s: LimitSleep, now: number): string {
  const agent = s.agent ?? 'claude';
  const who = AGENT_WHO[agent];
  const until = clockText(s.until, now);
  if (s.emergency) {
    return `Лимит ${who} исчерпан: ${LIMIT_SLEEP_EMERGENCY_TEXT} (${windowsText(s.windows, agent)}). Сессии ${who} спят до ${until} и продолжат сами`;
  }
  const extra = s.threshold && s.threshold.at < LIMIT_SLEEP_AT ? ` (${sleepThresholdText(s.threshold)})` : '';
  return `Лимит ${who} на исходе: ${windowsText(s.windows, agent)}${extra}. Сессии ${who} спят до ${until} и продолжат сами`;
}

/** …and of the wake-up. */
export function wakeNoticeText(why: WakeReason, agent: AgentKind = 'claude'): string {
  const who = AGENT_WHO[agent];
  if (why === 'manual') return `Сессии ${who} проснулись: их разбудили до сброса лимита`;
  if (why === 'off') return `Сессии ${who} проснулись: сон у лимита выключен в настройках`;
  return `Сессии ${who} проснулись: лимит ${who} снова есть`;
}
