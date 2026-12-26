/**
 * Review models on the board — Codex, Antigravity, Claude Code (T-395, ui/design/other-models.md):
 * availability checks, collapsed settings summaries, one-off chooser helpers, and limits gauges for other models.
 * Pure functions, `now` is a parameter — tests pin the clock.
 */
import {
  DEFAULT_AGENT,
  HELPER_IDS,
  HELPER_USABLE,
  isAgyEffort,
  isCodexEffort,
  isEffortLevel,
  type AgentKind,
  type AgyModel,
  type AgyModelsResponse,
  type CodexModel,
  type HelperId,
  type HelperInfo,
  type HelperLimitWindow,
  type HelperLimits,
  type HelperLimitsResponse,
  type LimitWindow,
  type LimitsProblem,
  type LimitsResponse,
  type ModelOption,
} from '@shared/api';
import {
  AGY_EFFORT_LABEL,
  CODEX_EFFORT_LABEL,
  CODEX_MODEL_UNSET_LABEL,
  EFFORT_LABEL,
  HELPER_LABEL,
  HELPER_LIMITS_PROBLEM_LABEL,
  LIMIT_WINDOW_LABEL,
  LIMIT_WINDOW_SHORT_LABEL,
  MODEL_DEFAULT_LABEL,
  modelLabel,
} from '@shared/labels';
import { agyChoice, agyFamiliesOfIds, agyModelOf } from './agy';
import { codexModelLabel, codexModelOf } from './codex';
import { NOT_STARTED_TEXT, filterVisibleWindows, isAgentHidden, limitLevel, pctText, resetText, shownUsed, type LimitLevel, type LimitsVisibility } from './limits';
import { clock, parseIso } from './time';

/** A line of words for a hint: a sentence starts with a capital. */
export const sentence = (s: string): string => (s ? s.charAt(0).toUpperCase() + s.slice(1) : '');

/** Full product names shown in Settings → «Ревью» and the one-off review chooser (T-395). */
export const REVIEW_AGENT_LABEL: Record<HelperId, string> = {
  codex: 'Codex',
  antigravity: 'Antigravity',
  claude: 'Claude Code',
};

// ---------- which models -------------------------------------------------------------------------------------------

/** Enabled and logged in: eligible for limits polling and default review. */
export function usableHelpers(helpers: readonly HelperInfo[] | null | undefined): HelperInfo[] {
  return (helpers ?? []).filter((h) => h.enabled && HELPER_USABLE.includes(h.state));
}

/** Enabled default review models in canonical HELPER_IDS order. */
export function reviewDefaultAgents(helpers: readonly HelperInfo[] | null | undefined): HelperId[] {
  const byId = new Map((helpers ?? []).map((h) => [h.id, h]));
  return HELPER_IDS.filter((id) => byId.get(id)?.enabled === true);
}

/** «Codex и Antigravity», «Codex» — the models by name, joined as a person says it. */
export function helperNames(ids: readonly HelperId[]): string {
  const names = ids.map((id) => HELPER_LABEL[id]);
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} и ${names[names.length - 1]}` : (names[0] ?? '');
}

/** What «Ревью» will do (tooltips / descriptions): «Codex и Antigravity посмотрят правки задачи». */
export function reviewAbout(ids: readonly HelperId[], analysis: boolean): string {
  return `${helperNames(ids)} ${ids.length > 1 ? 'посмотрят' : 'посмотрит'} ${analysis ? 'разбор и карточку задачи' : 'правки задачи'}`;
}

/** The plan as the provider names it, for a person: `plus` → «Plus», `standard-tier` → «Standard»; '' — unknown. */
export function planLabel(plan: string): string {
  const p = plan.trim().replace(/[-_ ]tier$/i, '').replace(/[-_]+/g, ' ');
  return p ? sentence(p) : '';
}

/** «Codex · Plus» — the head of a model in the limits card. */
export function helperTitle(id: HelperId, plan: string | undefined): string {
  const p = planLabel(plan ?? '');
  return p ? `${HELPER_LABEL[id]} · ${p}` : HELPER_LABEL[id];
}

/** «5 ч 55 %» — the fullest window of a model, short; '' when its numbers are not fresh or there are none. */
export function shortLimit(l: HelperLimits | undefined, now: number): string {
  if (!l || l.problem) return '';
  let best: { w: HelperLimitWindow; used: number } | null = null;
  for (const w of l.windows) {
    const used = shownUsed(w, now, l.fetched_at);
    if (used != null && (!best || used > best.used)) best = { w, used };
  }
  return best ? `${LIMIT_WINDOW_SHORT_LABEL[best.w.kind]} ${pctText(best.used)}` : '';
}

// ---------- Review availability & summary (T-395) ------------------------------------------------------------------

/** Effective auth state even when `enabled` is false (`state === 'off'`). */
export function effectiveHelperAuth(h: HelperInfo): HelperInfo['state'] {
  if (h.state === 'missing') return 'missing';
  if (h.auth_state) return h.auth_state;
  return h.state;
}

function exhaustedResetIso(windows: ReadonlyArray<Pick<LimitWindow, 'kind' | 'used' | 'resets_at'>>, fetchedAt: string | null, now: number): string | null | undefined {
  let found = false;
  let latest: string | null = null;
  for (const w of windows) {
    const used = shownUsed(w, now, fetchedAt);
    if (used == null || used < 100) continue;
    found = true;
    if (w.resets_at && (!latest || w.resets_at > latest)) latest = w.resets_at;
  }
  return found ? latest : undefined;
}

/**
 * Short amber availability issue shown in Settings → «Ревью» and the one-off review chooser, or null when ready.
 */
export function reviewAgentIssue(
  h: HelperInfo,
  limits: HelperLimits | undefined,
  claudeLimits: LimitsResponse | null | undefined,
  now: number,
): string | null {
  if (h.state === 'missing') return 'Не установлен';
  if (h.login) return 'Жду вход…';
  const auth = effectiveHelperAuth(h);
  if (auth === 'no-login') return 'Нужен вход';
  if (auth === 'blocked') return 'Недоступен в регионе';
  if (auth === 'failed') return 'Вход не проверен';

  // Quota check when fresh numbers exist
  if (h.id === 'claude') {
    const src = claudeLimits && !claudeLimits.problem
      ? exhaustedResetIso(claudeLimits.windows.filter((w) => w.kind !== 'seven_day_model'), claudeLimits.fetched_at, now)
      : limits && !limits.problem
        ? exhaustedResetIso(limits.windows.filter((w) => !w.group), limits.fetched_at, now)
        : undefined;
    if (src !== undefined) return src ? `Лимит до ${clock(src, now)}` : 'Лимит исчерпан';
  } else if (limits && !limits.problem) {
    let windows = limits.windows;
    if (h.id === 'antigravity') {
      const m = (h.model ?? '').toLowerCase();
      const targetGroup = m && /claude|gpt/.test(m) ? 'Claude и GPT' : 'Gemini';
      const filtered = windows.filter((w) => w.group === targetGroup);
      if (filtered.length) windows = filtered;
    }
    const until = exhaustedResetIso(windows, limits.fetched_at, now);
    if (until !== undefined) return until ? `Лимит до ${clock(until, now)}` : 'Лимит исчерпан';
  }
  return null;
}

export interface ReviewModelCatalogs {
  claudeModels?: readonly ModelOption[] | null;
  codexModels?: readonly CodexModel[] | null;
  agyModels?: readonly AgyModel[] | null;
  agyDefault?: AgyModelsResponse['default'];
}

/** Compact model + depth strings shown on the right of a collapsed Settings → «Ревью» row and in the popover. */
export function reviewAgentSummary(h: HelperInfo, cat: ReviewModelCatalogs): { model: string; effort: string } {
  if (h.id === 'codex') {
    const own = (cat.codexModels ?? []).filter((m) => !m.provider);
    const entry = h.model ? codexModelOf(h.model, own, null) : undefined;
    const model = entry ? codexModelLabel(entry) : h.model || CODEX_MODEL_UNSET_LABEL;
    const effort = isCodexEffort(h.effort) ? sentence(CODEX_EFFORT_LABEL[h.effort]) : '';
    return { model, effort };
  }
  if (h.id === 'antigravity') {
    const own = (cat.agyModels ?? []).filter((m) => !m.provider);
    const families = own.length ? own : agyFamiliesOfIds(h.models ?? []);
    const pick = agyChoice(h.model, isAgyEffort(h.effort) ? h.effort : null, families);
    const fam = pick.model ? agyModelOf(pick.model, families) : undefined;
    const model = fam ? fam.name : pick.model || 'Самая сильная';
    const effort = pick.effort ? sentence(AGY_EFFORT_LABEL[pick.effort]) : '';
    return { model, effort };
  }
  const model = h.model ? modelLabel(h.model, cat.claudeModels ?? []) : MODEL_DEFAULT_LABEL;
  const effort = isEffortLevel(h.effort) ? sentence(EFFORT_LABEL[h.effort]) : '';
  return { model, effort };
}

/**
 * True when clicking «Ревью» directly (LKM) can launch the default agents without opening the chooser popover:
 * at least one default is enabled and none of the enabled defaults has an issue.
 */
export function canQuickReview(
  helpers: readonly HelperInfo[] | null | undefined,
  limits: HelperLimitsResponse | null | undefined,
  claudeLimits: LimitsResponse | null | undefined,
  now: number,
): { ok: boolean; defaults: HelperId[] } {
  const defaults = reviewDefaultAgents(helpers);
  if (!defaults.length) return { ok: false, defaults: [] };
  const ok = defaults.every((id) => {
    const h = helpers?.find((x) => x.id === id);
    if (!h) return false;
    return !reviewAgentIssue(h, limits?.helpers.find((l) => l.id === id), claudeLimits, now);
  });
  return { ok, defaults };
}

// ---------- limits (ui/design/other-models.md §«Лимиты подключённых моделей») --------------------------------------

/** Numbers older than this read as stale (the server asks every 3 min while a model is connected). */
export const HELPER_STALE_MS = 5 * 60_000;

/** The numbers of a model may be old: a reported problem (no login, cut off…), no read for 5 minutes, or no server. */
export function helperLimitsStale(l: HelperLimits, down: boolean, now: number): boolean {
  const t = parseIso(l.fetched_at);
  return down || !!l.problem || (t != null && now - t > HELPER_STALE_MS);
}

/**
 * Shown beside the review settings (T-241, T-261): any active non-Claude agent (main, launch rules, fixed header,
 * sessions) and Claude alongside them when any non-Claude agent is active.
 */
export function besideMain(id: HelperId, main: AgentKind | ReadonlySet<AgentKind>): boolean {
  if (typeof main === 'string') return id === 'claude' ? main !== 'claude' : id === main;
  if (id === 'claude') {
    for (const a of main) if (a !== 'claude') return true;
    return false;
  }
  return main.has(id);
}

/**
 * The models whose limits the board shows: the server's answer (connected models, and the agents active on the board),
 * narrowed by what the board knows now — a model disconnected a moment ago goes at once, before the next answer comes.
 */
export function shownHelperLimits(limits: HelperLimitsResponse | null, helpers: readonly HelperInfo[] | null, main: AgentKind | ReadonlySet<AgentKind> = DEFAULT_AGENT): HelperLimits[] {
  if (!limits) return [];
  const usable = helpers ? new Set(usableHelpers(helpers).map((h) => h.id)) : null;
  return limits.helpers.filter((l) => HELPER_IDS.includes(l.id) && (besideMain(l.id, main) || !usable || usable.has(l.id)));
}

/** «Лимиты других моделей» (T-241, T-261): every shown model but the agent leading the header — its numbers are the main gauge. */
export function otherModelLimits(list: readonly HelperLimits[], main: AgentKind | null): HelperLimits[] {
  return main ? list.filter((l) => l.id !== main) : [...list];
}

/** Applies display visibility (`limits_hidden_agents`, `limits_hidden_windows`, T-364) to other-model limits. */
export function filterVisibleHelperLimits(list: readonly HelperLimits[], vis: LimitsVisibility): HelperLimits[] {
  return list
    .filter((l) => !isAgentHidden(l.id, vis))
    .map((l) => ({ ...l, windows: filterVisibleWindows(l.id, l.windows, vis) }));
}

/**
 * A model's numbers in the shape of the main gauge (T-241 Codex, T-261 Antigravity): ungrouped windows keep no model;
 * grouped windows (Antigravity: «Gemini», «Claude и GPT») carry their group in `model`. None — no numbers yet.
 */
export function helperAsMainLimits(l: HelperLimits | undefined, down: boolean, now: number, id: HelperId = 'codex'): { limits: LimitsResponse; problem: string } {
  if (!l) return { limits: { windows: [], fetched_at: null }, problem: down ? helperProblemText({ id, windows: [], fetched_at: null }, down, now) : '' };
  const windows: LimitWindow[] = l.windows.map((w) => {
    const group = w.group.trim();
    return group ? { kind: w.kind, model: group, used: w.used, resets_at: w.resets_at } : { kind: w.kind, used: w.used, resets_at: w.resets_at };
  });
  const flag: LimitsProblem | undefined = l.problem ? (l.problem === 'no-login' ? 'no-login' : 'failed') : undefined;
  return {
    limits: {
      windows,
      fetched_at: l.fetched_at,
      ...(flag ? { problem: flag } : {}),
      ...(l.sleep_threshold ? { sleep_threshold: l.sleep_threshold } : {}),
    },
    problem: helperProblemText(l, down, now),
  };
}

/**
 * The gauge's colour: the fullest window among the models with fresh numbers (amber from 70 %, red from 90 %, as Claude's
 * own); `stale` — no model has fresh numbers (the gauge stays grey, the card says why).
 */
export function helperGauge(list: readonly HelperLimits[], down: boolean, now: number): { level: LimitLevel; stale: boolean } {
  let level: LimitLevel = 'ok';
  let fresh = 0;
  for (const l of list) {
    if (helperLimitsStale(l, down, now)) continue;
    fresh++;
    for (const w of l.windows) {
      const lv = limitLevel(shownUsed(w, now, l.fetched_at) ?? 0);
      if (lv === 'err') level = 'err';
      else if (lv === 'warn' && level === 'ok') level = 'warn';
    }
  }
  return { level, stale: list.length > 0 && fresh === 0 };
}

/** «5 часов», «Неделя»; with a group — «Claude и GPT · неделя» (Antigravity's windows are shared by groups of models). */
export function helperWindowLabel(w: HelperLimitWindow): string {
  const kind = LIMIT_WINDOW_LABEL[w.kind];
  const group = w.group.trim();
  return group ? `${group} · ${kind.charAt(0).toLowerCase()}${kind.slice(1)}` : kind;
}

/** The reset line of a model's window; a window not started yet — counted from the model's first request, not Claude's. */
export function helperResetText(w: HelperLimitWindow, now: number, fetchedAt: string | null): string {
  const t = resetText(w, now, fetchedAt);
  return t === NOT_STARTED_TEXT ? 'отсчёт начнётся с первого запроса к модели' : t;
}

/** Why a model's numbers are not fresh, for its section of the card: the problem and when the last numbers were read. */
export function helperProblemText(l: HelperLimits, down: boolean, now: number): string {
  if (down) return 'сервер QED не отвечает — покажу свежие цифры, когда он вернётся';
  if (!l.problem) return '';
  const at = parseIso(l.fetched_at);
  const last = at != null && l.windows.length ? ` · цифры на ${clockAgo(at, now)}` : '';
  return `${HELPER_LIMITS_PROBLEM_LABEL[l.problem]}${last}`;
}

/** «12:40» today, else with the date: when the last good numbers were read. */
function clockAgo(t: number, now: number): string {
  return clock(new Date(t).toISOString(), now);
}

/** The hover text of the gauge: a line per model with its windows, the problem last. */
export function helperGaugeTitle(list: readonly HelperLimits[], plans: ReadonlyMap<HelperId, string>, down: boolean, now: number): string {
  const lines = ['Лимиты других моделей, израсходовано:'];
  for (const l of list) {
    const parts = l.windows.map((w) => {
      const used = shownUsed(w, now, l.fetched_at);
      return `${helperWindowLabel(w)} — ${used == null ? 'сброс прошёл' : pctText(used)}`;
    });
    const problem = helperProblemText(l, down, now);
    lines.push(`${helperTitle(l.id, plans.get(l.id))}: ${parts.length ? parts.join(', ') : 'цифр нет'}${problem ? ` (${problem})` : ''}`);
  }
  return lines.join('\n');
}
