/**
 * The words of the sleep at the limit (T-101, T-273, ui/design/limit-sleep.md): the window «Агенты спят», the line of
 * the limits card, and the adaptive threshold / emergency stop reason. Times are the browser's local time.
 */
import { AGENT_KINDS, LIMIT_SLEEP_AT, type AgentKind, type LimitSleep, type SessionState, type SleepThresholdInfo } from '@shared/api';
import { AGENT_WHO, LIMIT_SLEEP_EMERGENCY_TEXT, LIMIT_SLEEP_WINDOW_LABELS, sessionAsleep, sleepThresholdReason, sleepThresholdText } from '@shared/labels';
import { clockLong, clockShort, durationText } from './limits';

/** Both windows tell whose sessions sleep and when they wake. */
export function sleepTitle(s: LimitSleep, now: number): string {
  const until = Date.parse(s.until);
  return `Сессии ${AGENT_WHO[s.agent ?? 'claude']} спят до ${clockShort(until, now)}`;
}

/**
 * What ran out: «Лимит на 5 часов — 99 %», both — «Лимит на 5 часов — 100 %, недельный лимит — 99 %»; Codex's —
 * «Лимит Codex на 5 часов — 100 %», Antigravity's — «Лимит Antigravity на 5 часов — 100 %».
 */
export function sleepWindowsText(s: LimitSleep): string {
  const label = LIMIT_SLEEP_WINDOW_LABELS[s.agent ?? 'claude'];
  const t = s.windows.map((w) => `${label[w.kind]} — ${Math.floor(w.used)} %`).join(', ');
  return t.charAt(0).toUpperCase() + t.slice(1);
}

/**
 * Extra detail line in the sleep modal (T-273): why sleep started below 99 % (adaptive threshold) or immediately on
 * StopFailure rate_limit; '' for a regular 99 % sleep.
 */
export function sleepThresholdDetail(s: LimitSleep): string {
  if (s.emergency) return 'Сессия остановилась на лимите — остальные усыплены сразу.';
  if (s.threshold && s.threshold.at < LIMIT_SLEEP_AT) {
    const why = sleepThresholdReason(s.threshold);
    return why ? `Порог сна снижен до ${s.threshold.at} % — ${why}.` : `Порог сна снижен до ${s.threshold.at} %.`;
  }
  return '';
}

/** Current sleep threshold line inside the limits card while awake (T-273). */
export function sleepThresholdCardLine(t: SleepThresholdInfo): string {
  return `Сон у лимита: ${sleepThresholdText(t)}`;
}

/** Why they sleep and when they go on: «… продолжат сами в 18:20, через 2 ч 10 мин»; the reset behind — «… вот-вот». */
export function sleepWhyText(s: LimitSleep, now: number): string {
  const until = Date.parse(s.until);
  const when = until > now ? `${clockLong(until, now)}, через ${durationText(until - now)}` : 'вот-вот: сброс прошёл, проверяю цифры';
  return `Сессии ${AGENT_WHO[s.agent ?? 'claude']} ждут сброса лимита и продолжат работу сами ${when}.`;
}

/**
 * The state a session's glyph and marks show: asleep at the limit (`SessionInfo.asleep`) — the limit's gauge over
 * «Claude работает»; «ждёт тебя» and «нужен твой ответ» stay theirs (`sessionAsleep`).
 */
export function glyphState(s: { state: SessionState; asleep?: string }): SessionState {
  return sessionAsleep(s) ? 'limit' : s.state;
}

/** The line of the limits card: «Сессии Claude спят до 18:20: лимит на 5 часов — 99 %» (+ threshold/emergency reason when applicable). */
export function sleepLine(s: LimitSleep, now: number): string {
  const what = sleepWindowsText(s);
  const lower = `${what.charAt(0).toLowerCase()}${what.slice(1)}`;
  if (s.emergency) return `${sleepTitle(s, now)}: ${LIMIT_SLEEP_EMERGENCY_TEXT} (${lower})`;
  const extra = s.threshold && s.threshold.at < LIMIT_SLEEP_AT ? ` (${sleepThresholdText(s.threshold)})` : '';
  return `${sleepTitle(s, now)}: ${lower}${extra}`;
}

/** Where the store keeps each agent's sleep and the one whose window was closed (T-101, T-232, T-252). */
export const SLEEP_FIELD = {
  claude: { sleep: 'limitSleep', seen: 'limitSleepSeen' },
  codex: { sleep: 'codexLimitSleep', seen: 'codexLimitSleepSeen' },
  antigravity: { sleep: 'agyLimitSleep', seen: 'agyLimitSleepSeen' },
} as const satisfies Record<AgentKind, { sleep: string; seen: string }>;

/** The store's part the sleeps read (`State` has it). */
export type SleepState = Record<(typeof SLEEP_FIELD)[AgentKind]['sleep'], LimitSleep | null> & Record<(typeof SLEEP_FIELD)[AgentKind]['seen'], string | null>;

/** The main agent first, the others in AGENT_KINDS order: the windows open and the card lists the sleeps in this order. */
export function sleepOrder(main: AgentKind): AgentKind[] {
  return [main, ...AGENT_KINDS.filter((a) => a !== main)];
}

/** Every agent's sleep now, the main agent's first; the agents that do not sleep are left out. */
export function sleepsOf(s: SleepState, main: AgentKind): Array<{ agent: AgentKind; sleep: LimitSleep }> {
  return sleepOrder(main).flatMap((agent) => {
    const sleep = s[SLEEP_FIELD[agent].sleep];
    return sleep ? [{ agent, sleep }] : [];
  });
}

/** The sleep whose window opens now: the first not yet closed on this board (`sleepsOf` order); null — none. */
export function sleepToShow(s: SleepState, main: AgentKind): { agent: AgentKind; sleep: LimitSleep } | null {
  return sleepsOf(s, main).find((x) => s[SLEEP_FIELD[x.agent].seen] !== x.sleep.since) ?? null;
}
