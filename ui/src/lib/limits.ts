/**
 * Claude subscription limits for the board (GET /api/limits): levels, the windows of the compact block, reset,
 * pace and «updated» texts. Pure functions, `now` is a parameter — tests pin the clock.
 */
import { LIMIT_WINDOW_MS, type LimitWindow, type LimitWindowKind, type LimitsResponse } from '@shared/api';
import { LIMIT_WINDOW_LABEL, LIMIT_WINDOW_SHORT_LABEL, limitWindowLabel, plural } from '@shared/labels';
import { clock, parseIso } from './time';

export type LimitLevel = 'ok' | 'warn' | 'err';
/** From this share the bar turns amber: under a third of the window is left — time to plan. */
export const LIMIT_WARN = 70;
/** From this share the bar turns red: the next long answer may hit the cap. */
export const LIMIT_ERR = 90;

export function limitLevel(used: number): LimitLevel {
  if (used >= LIMIT_ERR) return 'err';
  if (used >= LIMIT_WARN) return 'warn';
  return 'ok';
}

/**
 * Whole percent for display, 0…100 (Anthropic may report a bit over 100 at the cap). Rounded down, as Claude Code's
 * own `/usage` prints it — the board and the terminal never disagree by one.
 */
export function pct(used: number): number {
  if (!Number.isFinite(used)) return 0;
  return Math.max(0, Math.min(100, Math.floor(used)));
}

/** «34 %» — the percent sign after a narrow no-break space (U+202F): Russian typography, never split across lines. */
export function pctText(used: number): string {
  return `${pct(used)} %`;
}

/** Always in the compact block: 5 hours, then the week (all models). */
export const HEADLINE_KINDS: readonly LimitWindowKind[] = ['five_hour', 'seven_day'];

/** True when a window belongs to a named quota group (Antigravity: «Gemini», «Claude и GPT»). */
export function isGroupWindow(w: Pick<LimitWindow, 'kind' | 'model'>): boolean {
  return w.kind !== 'seven_day_model' && !!w.model?.trim();
}

/** Label of a window in the main block or card: group windows read «Gemini 5 ч» / «Gemini · 5 часов»; others use `limitWindowLabel`. */
export function displayWindowLabel(w: Pick<LimitWindow, 'kind' | 'model'>, short = false): string {
  if (isGroupWindow(w)) {
    const group = w.model!.trim();
    if (short) return `${group} ${LIMIT_WINDOW_SHORT_LABEL[w.kind]}`;
    const kind = LIMIT_WINDOW_LABEL[w.kind];
    return `${group} · ${kind.charAt(0).toLowerCase()}${kind.slice(1)}`;
  }
  return limitWindowLabel(w, short);
}

/**
 * The windows of the compact block:
 * - ungrouped (Claude, Codex): 5 hours and the week always, a per-model week only when it runs low (amber or red);
 * - grouped (Antigravity): up to 2 headline windows (both windows if a single group, else one lead window from each of
 *   the first two groups — the fullest if warn/err, else five_hour), plus every other window that runs low.
 */
export function compactWindows(windows: readonly LimitWindow[], now = Date.now(), fetchedAt?: string | null): LimitWindow[] {
  if (!windows.some(isGroupWindow)) {
    const head = HEADLINE_KINDS.map((k) => windows.find((w) => w.kind === k)).filter((w): w is LimitWindow => !!w);
    const low = windows.filter((w) => !HEADLINE_KINDS.includes(w.kind) && limitLevel(shownUsed(w, now, fetchedAt) ?? 0) !== 'ok');
    return [...head, ...low];
  }
  const byGroup = new Map<string, LimitWindow[]>();
  for (const w of windows) {
    const g = w.model?.trim() ?? '';
    const arr = byGroup.get(g);
    if (arr) arr.push(w);
    else byGroup.set(g, [w]);
  }
  const picked = new Set<LimitWindow>();
  const groups = [...byGroup.values()];
  if (groups.length === 1) {
    for (const w of groups[0].slice(0, 2)) picked.add(w);
  } else {
    for (const arr of groups.slice(0, 2)) {
      let lead = arr.find((w) => w.kind === 'five_hour') ?? arr[0];
      for (const w of arr) {
        const u = shownUsed(w, now, fetchedAt) ?? 0;
        const lu = shownUsed(lead, now, fetchedAt) ?? 0;
        if (limitLevel(u) !== 'ok' && u > lu) lead = w;
      }
      if (lead) picked.add(lead);
    }
  }
  for (const w of windows) {
    if (limitLevel(shownUsed(w, now, fetchedAt) ?? 0) !== 'ok') picked.add(w);
  }
  return windows.filter((w) => picked.has(w));
}

/** A stable key of a window: kind, plus the model for per-model weeks. */
export function windowKey(w: LimitWindow): string {
  return w.model ? `${w.kind}:${w.model}` : w.kind;
}

/**
 * The window has reset since the numbers were read (`fetchedAt`): its percent is no longer true. A reset already in
 * the past when Anthropic answered is Anthropic's own word on an idle window — the numbers stand, nothing «passed».
 */
export function resetPassed(w: LimitWindow, now: number, fetchedAt?: string | null): boolean {
  const reset = parseIso(w.resets_at);
  if (reset == null || reset > now) return false;
  const read = parseIso(fetchedAt);
  return read == null || reset > read;
}

/**
 * The share to show: as read while the window runs; null when it reset after the read (unknown — «—»); 0 when
 * Anthropic already reported a past reset at the read (that window is over, a new one has not started).
 */
export function shownUsed(w: LimitWindow, now: number, fetchedAt?: string | null): number | null {
  const reset = parseIso(w.resets_at);
  if (reset == null || reset > now) return w.used;
  return resetPassed(w, now, fetchedAt) ? null : 0;
}

/**
 * The worst level of all windows as shown (a window reset since the read counts as nothing): the dot on the phone's
 * limits button — it says «look» without numbers.
 */
export function worstLevel(windows: readonly LimitWindow[], now: number, fetchedAt?: string | null): LimitLevel {
  let worst: LimitLevel = 'ok';
  for (const w of windows) {
    const level = limitLevel(shownUsed(w, now, fetchedAt) ?? 0);
    if (level === 'err') return 'err';
    if (level === 'warn') worst = 'warn';
  }
  return worst;
}

/** The nearest reset still ahead (ms), to ask for fresh numbers right after it; null when none. */
export function nextReset(windows: readonly LimitWindow[], now: number): number | null {
  let best: number | null = null;
  for (const w of windows) {
    const t = parseIso(w.resets_at);
    if (t != null && t > now && (best == null || t < best)) best = t;
  }
  return best;
}

/** Elapsed share of the window, 0…1; null = the window has not started (no `resets_at`). */
export function elapsedShare(w: LimitWindow, now: number): number | null {
  const reset = parseIso(w.resets_at);
  if (reset == null) return null;
  const left = reset - now;
  if (left <= 0) return 1;
  return Math.max(0, Math.min(1, 1 - left / LIMIT_WINDOW_MS[w.kind]));
}

/** Less than this share of the window passed — the rate says nothing yet (the first minutes of a fresh window). */
const PACE_MIN_SHARE = 0.1;

/**
 * At the current rate (used ÷ elapsed), when the window hits 100 %; null when it lasts until the reset, has not
 * started, already reset, or too little time passed to judge.
 */
export function exhaustAt(w: LimitWindow, now: number): number | null {
  const reset = parseIso(w.resets_at);
  const share = elapsedShare(w, now);
  if (reset == null || share == null || reset <= now || share < PACE_MIN_SHARE || w.used <= 0) return null;
  if (w.used >= 100) return now;
  const start = reset - LIMIT_WINDOW_MS[w.kind];
  const at = start + ((now - start) * 100) / w.used;
  return at < reset ? at : null;
}

/** «меньше минуты», «45 мин», «2 ч 10 мин», «3 дня 4 ч» (rounded down to minutes; minutes drop at ≥ 1 day). */
export function durationText(ms: number): string {
  const min = Math.floor(Math.max(0, ms) / 60_000);
  if (min < 1) return 'меньше минуты';
  if (min < 60) return `${min} мин`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  if (h < 24) return m ? `${h} ч ${m} мин` : `${h} ч`;
  const d = Math.floor(h / 24);
  const hh = h % 24;
  const days = `${d} ${plural(d, ['день', 'дня', 'дней'])}`;
  return hh ? `${days} ${hh} ч` : days;
}

const WEEKDAY_SHORT = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];
/** «сброс во вторник в 10:00» — weekday with its preposition, accusative. */
const WEEKDAY_ON = ['в воскресенье', 'в понедельник', 'во вторник', 'в среду', 'в четверг', 'в пятницу', 'в субботу'];
const pad = (n: number) => String(n).padStart(2, '0');
const hm = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;

/** Calendar days from `now` to `t` in local time (0 = today, 1 = tomorrow). */
function daysAhead(t: number, now: number): number {
  const a = new Date(t);
  const b = new Date(now);
  a.setHours(0, 0, 0, 0);
  b.setHours(0, 0, 0, 0);
  return Math.round((a.getTime() - b.getTime()) / 86_400_000);
}

/** Compact clock: today «14:30», tomorrow «завтра 09:00», within a week «пн 10:00», later «24.10 10:00». */
export function clockShort(t: number, now: number): string {
  const d = new Date(t);
  const days = daysAhead(t, now);
  if (days === 0) return hm(d);
  if (days === 1) return `завтра ${hm(d)}`;
  if (days > 1 && days < 7) return `${WEEKDAY_SHORT[d.getDay()]} ${hm(d)}`;
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)} ${hm(d)}`;
}

/** Full clock with prepositions: «в 14:30», «завтра в 09:00», «во вторник в 10:00», «24.10 в 10:00». */
export function clockLong(t: number, now: number): string {
  const d = new Date(t);
  const days = daysAhead(t, now);
  if (days === 0) return `в ${hm(d)}`;
  if (days === 1) return `завтра в ${hm(d)}`;
  if (days > 1 && days < 7) return `${WEEKDAY_ON[d.getDay()]} в ${hm(d)}`;
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)} в ${hm(d)}`;
}

export const NOT_STARTED_TEXT = 'отсчёт начнётся с первого сообщения Claude';
export const RESET_PASSED_TEXT = 'сброс прошёл — жду свежие цифры';

/** «сброс в 14:30, через 2 ч 10 мин» · «сброс прошёл — жду свежие цифры» · «отсчёт начнётся с …». */
export function resetText(w: LimitWindow, now: number, fetchedAt?: string | null): string {
  const reset = parseIso(w.resets_at);
  if (reset == null) return NOT_STARTED_TEXT;
  if (reset <= now) return resetPassed(w, now, fetchedAt) ? RESET_PASSED_TEXT : NOT_STARTED_TEXT;
  return `сброс ${clockLong(reset, now)}, через ${durationText(reset - now)}`;
}

/** At the cap: when work can go on — «исчерпан — снова можно в 13:55, через 1 ч 11 мин». */
export function exhaustedText(w: LimitWindow, now: number): string {
  const reset = parseIso(w.resets_at);
  if (reset == null || reset <= now) return 'исчерпан';
  return `исчерпан — снова можно ${clockLong(reset, now)}, через ${durationText(reset - now)}`;
}

/** Short reset for the compact block: «сброс 13:44» / «сброс пн 10:00»; '' when unknown or passed. */
export function untilText(w: LimitWindow, now: number): string {
  const reset = parseIso(w.resets_at);
  if (reset == null || reset <= now) return '';
  return `сброс ${clockShort(reset, now)}`;
}

/**
 * The time next to a low window (70 %+) in the compact block — the moment that matters: before the cap, when it
 * runs out at this pace if that comes before the reset («кончится 00:27»; fresh numbers only — a forecast from old
 * ones is a guess); at the cap or when it lasts, the reset («сброс 14:26» — when work can go on); '' when unknown.
 */
export function blockTimeText(w: LimitWindow, now: number, fresh: boolean): string {
  if (w.used < 100 && fresh) {
    const out = exhaustAt(w, now);
    if (out != null) return `кончится ${clockShort(out, now)}`;
  }
  return untilText(w, now);
}

/**
 * The pace verdict under a window in the card: runs out before the reset (amber, always) or lasts until it (quiet,
 * only from 70 % — below that three identical «хватит» lines are noise); null at the cap, before the window starts,
 * after the reset and in its first tenth.
 */
export function paceText(w: LimitWindow, now: number): { text: string; level: 'warn' | 'quiet' } | null {
  const reset = parseIso(w.resets_at);
  if (w.used >= 100 || w.used <= 0 || reset == null || reset <= now) return null;
  const out = exhaustAt(w, now);
  if (out != null) return { text: `при таком темпе кончится ${clockLong(out, now)}`, level: 'warn' };
  const share = elapsedShare(w, now);
  if (share == null || share < PACE_MIN_SHARE || limitLevel(w.used) === 'ok') return null;
  return { text: 'при таком темпе хватит до сброса', level: 'quiet' };
}

/**
 * The stop on the limit (T-100, `limit_hit`): a session of the board ran into it after the numbers were read — «кончился
 * лимит — Claude Code остановился в 03:33», then why the numbers are old (`problem`, the reason the server could not read
 * them since) or that fresh ones are coming. '' — no such stop.
 */
export function limitHitText(limits: Pick<LimitsResponse, 'limit_hit'>, now: number, problem: string): string {
  const at = clock(limits.limit_hit, now);
  if (!at) return '';
  return `кончился лимит — Claude Code остановился в ${at}${problem ? `; цифры старые: ${problem}` : ' — обновляю цифры'}`;
}

/** «обновлено только что» · «обновлено 3 мин назад» · «обновлено в 14:02» (older than an hour) · '' when never. */
export function updatedText(fetchedAt: string | null, now: number): string {
  const t = parseIso(fetchedAt);
  if (t == null) return '';
  const s = Math.floor((now - t) / 1000);
  if (s < 60) return 'обновлено только что';
  const m = Math.floor(s / 60);
  if (m < 60) return `обновлено ${m} мин назад`;
  return `обновлено ${clockLong(t, now)}`;
}
