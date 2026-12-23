/**
 * The models of the second opinion on the board — Codex, Antigravity, Claude (T-072, T-241, ui/design/other-models.md):
 * which models the second opinion may run, what a settings row says about each, their limits (the gauge next to the
 * main agent's), and the second opinion of a task in words. Pure functions, `now` is a parameter — tests pin the clock.
 */
import {
  DEFAULT_AGENT,
  HELPER_IDS,
  HELPER_USABLE,
  type AgentKind,
  type HelperId,
  type HelperInfo,
  type HelperLimitWindow,
  type HelperLimits,
  type HelperLimitsResponse,
  type LimitWindow,
  type LimitsProblem,
  type LimitsResponse,
  type ReviewRun,
} from '@shared/api';
import type { ReviewCounts, ReviewHelperRun, ReviewSeverity } from '@shared/schema';
import {
  HELPER_INSTALL_HINT,
  HELPER_LABEL,
  HELPER_LIMITS_PROBLEM_LABEL,
  HELPER_LOGIN_HINT,
  HELPER_STATE_LABEL,
  HELPER_VENDOR_LABEL,
  LIMIT_WINDOW_LABEL,
  LIMIT_WINDOW_SHORT_LABEL,
  REVIEW_HELPER_STATUS_LABEL,
  REVIEW_LABEL,
  REVIEW_SEVERITY_FORMS,
  plural,
} from '@shared/labels';
import { NOT_STARTED_TEXT, filterVisibleWindows, isAgentHidden, limitLevel, pctText, resetText, shownUsed, type LimitLevel, type LimitsVisibility } from './limits';
import { clock, parseIso } from './time';

/** A line of words for a hint: a sentence starts with a capital. */
export const sentence = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

// ---------- which models -------------------------------------------------------------------------------------------

/** Connected and able to run now (`enabled`, logged in): the second opinion may start with these. */
export function usableHelpers(helpers: readonly HelperInfo[] | null | undefined): HelperInfo[] {
  return (helpers ?? []).filter((h) => h.enabled && HELPER_USABLE.includes(h.state));
}

/** «Codex и Antigravity», «Codex» — the models by name, joined as a person says it. */
export function helperNames(ids: readonly HelperId[]): string {
  const names = ids.map((id) => HELPER_LABEL[id]);
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} и ${names[names.length - 1]}` : (names[0] ?? '');
}

/** What «Второе мнение» will do (the panel's tooltip, the line under the item of a menu): «Codex и Antigravity посмотрят правки задачи». */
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

// ---------- the settings row (ui/design/other-models.md §«Настройки → «Второе мнение»») ----------------------------------------------------------------------

/** What a row can offer: under the text — a way out of a problem; on the right — connect or disconnect. */
export type HelperAction = 'connect' | 'disconnect' | 'login' | 'cancel-login' | 'recheck';

export interface HelperRowView {
  /** «подключён · Plus · 5 ч 55 %» — after the model's name on the same line, as its labels go */
  status: string;
  /** the dot before the status: ok — connected, warn — connected but stuck, none — not connected; checking — a spinner */
  tone: 'ok' | 'warn' | 'none' | 'checking';
  /** what the model gives and where the task's changes go — before it is connected */
  about: string;
  /** what to do, one line («что не так → что сделать»); '' — nothing */
  todo: string;
  /** the buttons under the text */
  fixes: HelperAction[];
  /** the button on the right */
  main: 'connect' | 'disconnect' | null;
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

/**
 * The settings row of a model by its state (the table of the T-070 analysis): what it is, what to do, which buttons.
 * Nothing connected — a quiet row saying what the model would give and where the changes would go.
 */
export function helperRowView(h: HelperInfo, limits: HelperLimits | undefined, now: number): HelperRowView {
  const vendor = HELPER_VENDOR_LABEL[h.id];
  // what the model gives is the theme's name («Второе мнение»); the row says where the task's changes would go
  const about = `Правки задачи уйдут в ${vendor}`;
  const state = HELPER_STATE_LABEL[h.state];
  const off = { about, fixes: [] as HelperAction[] };
  switch (h.state) {
    case 'missing':
      return { ...off, status: state, tone: 'none', todo: sentence(HELPER_INSTALL_HINT[h.id]), main: null };
    case 'off':
      return { ...off, status: state, tone: 'none', todo: '', main: 'connect' };
    case 'checking':
      return { status: state, tone: 'checking', about: '', todo: '', fixes: [], main: h.enabled ? 'disconnect' : null };
    case 'ready': {
      const parts = [state, planLabel(h.plan), shortLimit(limits, now)].filter(Boolean);
      return { status: parts.join(' · '), tone: 'ok', about: '', todo: '', fixes: [], main: 'disconnect' };
    }
    case 'api-key':
      return { status: state, tone: 'ok', about: '', todo: 'Лимитов подписки нет — платишь за запросы', fixes: [], main: 'disconnect' };
    case 'no-login':
      if (h.login) return { status: 'жду вход…', tone: 'checking', about: '', todo: '', fixes: ['cancel-login'], main: 'disconnect' };
      return { status: state, tone: 'warn', about: '', todo: sentence(HELPER_LOGIN_HINT[h.id]), fixes: h.id === 'codex' ? ['login', 'recheck'] : ['recheck'], main: 'disconnect' };
    case 'blocked':
      return { status: state, tone: 'warn', about: '', todo: `Так ответил ${vendor} — второе мнение пойдёт без ${HELPER_LABEL[h.id]}`, fixes: ['recheck'], main: 'disconnect' };
    case 'failed':
      return { status: state, tone: 'warn', about: '', todo: h.problem ? sentence(h.problem) : 'Проверка входа не удалась → нажми «Проверить снова»', fixes: ['recheck'], main: 'disconnect' };
  }
}

/** The tooltip of a row: the program's version, the account, when the login was checked. */
export function helperRowTitle(h: HelperInfo): string {
  const parts = [h.version ? `версия ${h.version}` : '', h.account ? `вход: ${h.account}` : '', h.checked_at ? `вход проверен ${clock(h.checked_at)}` : '', h.problem ?? ''];
  return parts.filter(Boolean).join(' · ');
}

// ---------- limits (ui/design/other-models.md §«Лимиты подключённых моделей») ----------------------------------------------------------------------------------

/** Numbers older than this read as stale (the server asks every 3 min while a model is connected). */
export const HELPER_STALE_MS = 5 * 60_000;

/** The numbers of a model may be old: a reported problem (no login, cut off…), no read for 5 minutes, or no server. */
export function helperLimitsStale(l: HelperLimits, down: boolean, now: number): boolean {
  const t = parseIso(l.fetched_at);
  return down || !!l.problem || (t != null && now - t > HELPER_STALE_MS);
}

/**
 * Shown beside the second opinion (T-241, T-261): any active non-Claude agent (main, launch rules, fixed header,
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

// ---------- the second opinion of a task (ui/design/other-models.md §«Второе мнение») ----------------------------------------------------------

const SEVERITIES: readonly ReviewSeverity[] = ['blocker', 'major', 'minor', 'nit'];

/** The findings of every model that answered, summed; null — no model counted any (no answer, or none had its line). */
export function reviewCounts(run: ReviewRun): ReviewCounts | null {
  let sum: ReviewCounts | null = null;
  for (const h of run.helpers) {
    if (!h.counts) continue;
    sum ??= { blocker: 0, major: 0, minor: 0, nit: 0 };
    for (const s of SEVERITIES) sum[s] += h.counts[s];
  }
  return sum;
}

/** «1 блокирующее, 2 серьёзных, 5 мелких» — the severities that have findings; none — «замечаний нет». */
export function countsText(c: ReviewCounts): string {
  const parts = SEVERITIES.filter((s) => c[s] > 0).map((s) => `${c[s]} ${plural(c[s], REVIEW_SEVERITY_FORMS[s])}`);
  return parts.length ? parts.join(', ') : 'замечаний нет';
}

/** «45 с», «3 мин», «1 ч 05 мин» — how long a model has been looking (ticks every second in the first minute). */
export function elapsedText(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s} с`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} мин`;
  return `${Math.floor(m / 60)} ч ${String(m % 60).padStart(2, '0')} мин`;
}

/** ms a model has been looking (running) or looked (its end); 0 — not started. */
export function helperElapsed(h: ReviewHelperRun, now: number): number {
  const start = parseIso(h.started);
  if (start == null) return 0;
  const end = h.status === 'running' ? now : (parseIso(h.ended) ?? now);
  return Math.max(0, end - start);
}

/** Models still looking and those that dropped out (failed, skipped, stopped) of a run. */
const dropped = (h: ReviewHelperRun) => h.status === 'failed' || h.status === 'skipped' || h.status === 'stopped';

/**
 * What the board shows from the press of «Второе мнение» until the server answers (T-114): the review starting with the
 * models that can look — the server checks them and takes the snapshot meanwhile (seconds), its first state replaces it.
 */
export function startingReview(task: string, ids: readonly HelperId[], analysis: boolean, now: number = Date.now()): ReviewRun {
  return { task, status: 'running', round: 1, kind: analysis ? 'analysis' : 'code', started: new Date(now).toISOString(), snapshot: '', base: '', helpers: ids.map((id) => ({ id, status: 'waiting' })) };
}

/**
 * What the board shows from the press of «Второе мнение» while Claude works (T-203) until the server answers: the
 * order with the models that can look — the server's own state replaces it.
 */
export function queuedLocal(task: string, ids: readonly HelperId[], analysis: boolean, now: number = Date.now()): ReviewRun {
  return { ...startingReview(task, ids, analysis, now), status: 'queued' };
}

/**
 * The review is starting (T-114): the board shows it from the press on, the server checks the models and takes the
 * snapshot — no model runs or answered yet and no snapshot taken. A model waiting after the snapshot is in the queue.
 */
export function reviewStarting(run: ReviewRun): boolean {
  return run.status === 'running' && !run.snapshot && run.helpers.some((h) => h.status === 'waiting') && run.helpers.every((h) => h.status === 'waiting' || dropped(h));
}

/**
 * The going review in one line: «Смотрят: Codex · 3 мин, Antigravity · 2 мин»; one dropped out — «Смотрит только
 * Antigravity · 2 мин»; one answered — «Смотрит Antigravity · 2 мин · Codex ответил»; a model in the queue says so;
 * before any of it — «Запускаю Codex и Antigravity…».
 */
export function progressText(run: ReviewRun, now: number): string {
  // an order whose work just ended starts the same way (T-203)
  if (reviewStarting(run) || run.status === 'queued') return `Запускаю ${helperNames(run.helpers.filter((h) => h.status === 'waiting').map((h) => h.id))}…`;
  const going = run.helpers.filter((h) => h.status === 'running');
  const waiting = run.helpers.filter((h) => h.status === 'waiting');
  const answered = run.helpers.filter((h) => h.status === 'ok');
  const out = run.helpers.some(dropped);
  const named = (h: ReviewHelperRun) => `${HELPER_LABEL[h.id]} · ${elapsedText(helperElapsed(h, now))}`;
  const parts: string[] = [];
  if (going.length > 1) parts.push(`Смотрят: ${going.map(named).join(', ')}`);
  else if (going.length === 1) parts.push(`${out && !answered.length && !waiting.length ? 'Смотрит только' : 'Смотрит'} ${named(going[0])}`);
  for (const h of waiting) parts.push(`${HELPER_LABEL[h.id]} ${REVIEW_HELPER_STATUS_LABEL.waiting}`);
  for (const h of answered) parts.push(`${HELPER_LABEL[h.id]} ${REVIEW_HELPER_STATUS_LABEL.ok}`);
  return parts.length ? sentence(parts.join(' · ')) : 'Запускаю модели…';
}

/** The reason without its model's name in front: the server writes «Antigravity: у Google нет мощностей…» (T-218). */
function ownReason(h: ReviewHelperRun): string {
  const name = `${HELPER_LABEL[h.id]}:`;
  const r = h.reason ?? '';
  return r.startsWith(name) ? r.slice(name.length).trim() : r;
}

/** «Codex не ответил: не выполнен вход → …» — a line per model that dropped out (or that changed files). */
export function helperIssues(run: ReviewRun): string[] {
  const lines: string[] = [];
  // the reason says it all («не ответил за 20 мин», «нет связи с Google»); without one — the state, except «остановлен»:
  // the line of a stopped run says it already
  for (const h of run.helpers) {
    if (!dropped(h)) continue;
    if (h.reason) lines.push(`${HELPER_LABEL[h.id]}: ${ownReason(h)}`);
    else if (h.status !== 'stopped') lines.push(`${HELPER_LABEL[h.id]} ${REVIEW_HELPER_STATUS_LABEL[h.status]}`);
  }
  return lines;
}

/** The models that changed files of the project while they looked: their answers are suspect. */
export function touchedText(run: ReviewRun): string {
  const ids = run.helpers.filter((h) => h.touched).map((h) => h.id);
  if (!ids.length) return '';
  return `${helperNames(ids)} ${ids.length > 1 ? 'меняли' : 'менял'} файлы — ${ids.length > 1 ? 'их ответы' : 'его ответ'} под вопросом`;
}

/** The phase of a finished or going review, as the board shows it. */
export type ReviewPhase = 'queued' | 'running' | 'pending' | 'handing' | 'analysing' | 'outcome' | 'failed' | 'stopped';

/**
 * queued — ordered while Claude works (T-203), starts when Claude offers to close the task;
 * running — the models look; then, after `ok`: pending — the answers wait for Claude and the task has no live session
 * («Разобрать»); handing — a live session, the server is about to type `/qed-review` into it; analysing — typed, Claude
 * sorts the findings; outcome — Claude's verdict is in. failed / stopped as they are.
 */
export function reviewPhase(run: ReviewRun, liveSession: boolean): ReviewPhase {
  if (run.status === 'queued') return 'queued';
  if (run.status === 'running') return 'running';
  if (run.status === 'failed') return 'failed';
  if (run.status === 'stopped') return 'stopped';
  if (run.outcome) return 'outcome';
  if (run.delivered) return 'analysing';
  return liveSession ? 'handing' : 'pending';
}

/** «Второе мнение 12:40» — when the models answered (or started, while nothing ended). */
function headOf(run: ReviewRun, now: number): string {
  const at = clock(run.ended ?? run.started, now);
  return at ? `${REVIEW_LABEL} ${at}` : REVIEW_LABEL;
}

/**
 * The line under «Второе мнение» on the panel (and the tooltip of the card's mark), by phase:
 * «Смотрят: Codex · 3 мин, …» · «Замечания ждут разбора: 2 серьёзных, 5 мелких» · «Второе мнение 12:40: 2 серьёзных,
 * 5 мелких — разбирает Claude» · «Второе мнение 12:40 · принято 3, отклонено 1» · «… ответа нет: …» · «… остановлено».
 * `who` — the agent of the task's session that sorts the findings (T-241: «разбирает Codex»), as `agentWho` names it.
 */
export function reviewLine(run: ReviewRun, phase: ReviewPhase, now: number, who = 'Claude'): string {
  const counts = reviewCounts(run);
  const found = counts ? countsText(counts) : 'ответ без итога';
  switch (phase) {
    case 'queued':
      return queuedText(run, who);
    case 'running':
      return progressText(run, now);
    case 'pending':
      return `Замечания ждут разбора: ${found}`;
    case 'handing':
      return `${headOf(run, now)}: ${found} — передаю ${who}`;
    case 'analysing':
      return `${headOf(run, now)}: ${found} — разбирает ${who}`;
    case 'outcome': {
      const o = run.outcome!;
      return `${headOf(run, now)} · принято ${o.accepted}, отклонено ${o.rejected}`;
    }
    // why — the models' own lines under it (`helperIssues`), else the run's reason
    case 'failed':
      return `${headOf(run, now)}: ответа нет${run.reason && !helperIssues(run).length ? ` — ${run.reason}` : ''}`;
    case 'stopped':
      return `${headOf(run, now)}: остановлено${run.reason && !/остановлено/i.test(run.reason) && !helperIssues(run).length ? ` — ${run.reason}` : ''}`;
  }
}

/** «Посмотрят Codex и Antigravity, когда Claude закончит работу» — an order (T-203), the line under «Второе мнение»; `who` — the task's agent. */
export function queuedText(run: ReviewRun, who = 'Claude'): string {
  const ids = run.helpers.map((h) => h.id);
  return `${ids.length > 1 ? 'Посмотрят' : 'Посмотрит'} ${ids.length ? helperNames(ids) : 'модели'}, когда ${who} закончит работу`;
}

/**
 * The card shows a mark only while it matters: ordered for after the work (quiet, T-203), the models look (accent), or
 * their answers wait for «Разобрать» (warn).
 */
export function reviewMark(run: ReviewRun | null | undefined, liveSession: boolean): 'queued' | 'running' | 'pending' | null {
  if (!run) return null;
  const phase = reviewPhase(run, liveSession);
  return phase === 'queued' || phase === 'running' || phase === 'pending' ? phase : null;
}

/** The chat shows the review from its order on (T-203), while it goes and until Claude's verdict is in. */
export function reviewInChat(run: ReviewRun | null | undefined): boolean {
  return !!run && (run.status === 'queued' || run.status === 'running' || (run.status === 'ok' && !run.outcome));
}

/** «Второе мнение · 3 мин» / «Второе мнение · 2 серьёзных, 5 мелких» — the chip over the chat's field. */
export function reviewChipText(run: ReviewRun, now: number): { long: string; short: string } {
  if (run.status === 'queued') return { long: `${REVIEW_LABEL} · после работы`, short: `${REVIEW_LABEL} · потом` };
  if (run.status === 'running') {
    const going = run.helpers.filter((h) => h.status === 'running');
    const longest = going.reduce((m, h) => Math.max(m, helperElapsed(h, now)), 0);
    const t = going.length ? ` · ${elapsedText(longest)}` : reviewStarting(run) ? ' · запуск' : '';
    return { long: `${REVIEW_LABEL}${t}`, short: `${REVIEW_LABEL}${t}` };
  }
  const c = reviewCounts(run);
  return { long: `${REVIEW_LABEL} · ${c ? countsText(c) : 'ответ без итога'}`, short: REVIEW_LABEL };
}

/**
 * A model's own line in the chat's list: «смотрит · 3 мин», «ответил · 1 серьёзное, 3 мелких», «не ответил: …»;
 * `starting` (the review is starting, `reviewStarting`) — a waiting model «запускается», not «ждёт очереди».
 */
export function helperRunText(h: ReviewHelperRun, now: number, starting = false): { main: string; sub: string } {
  if (starting && h.status === 'waiting') return { main: 'запускается', sub: '' };
  const label = REVIEW_HELPER_STATUS_LABEL[h.status];
  // the time only when the run says when the model started
  const took = h.started ? ` · ${elapsedText(helperElapsed(h, now))}` : '';
  if (h.status === 'running') return { main: `${label}${took}`, sub: '' };
  if (h.status === 'ok') return { main: `${label}${took}`, sub: h.counts ? countsText(h.counts) : 'ответ без итога' };
  return { main: label, sub: ownReason(h) };
}
