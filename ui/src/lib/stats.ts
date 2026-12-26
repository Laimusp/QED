/**
 * Pure formatting and derived-metric helpers for the unified usage statistics screen (T-401).
 */
import type {
  AgentKind,
  StatsDay,
  StatsDayHarness,
  StatsTokenMode,
  StatsTokens,
} from '@shared/api';
import { plural } from './text';

export const STATS_HARNESS_NAME: Record<AgentKind, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
};

export const STATS_HARNESS_SHORT: Record<AgentKind, string> = {
  claude: 'Claude',
  codex: 'Codex',
  antigravity: 'Antigravity',
};

export const STATS_HARNESS_COLOR: Record<AgentKind, string> = {
  claude: '#e69373',
  codex: '#70aff5',
  antigravity: '#75c4ad',
};

export const CALENDAR_LEVELS = ['#363431', '#283e56', '#305981', '#3979b8', '#58a6ff', '#a2d0ff'] as const;

const MONTHS_SHORT = ['янв', 'фев', 'мар', 'апр', 'май', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'] as const;
const MONTHS_LONG = [
  'января',
  'февраля',
  'марта',
  'апреля',
  'мая',
  'июня',
  'июля',
  'августа',
  'сентября',
  'октября',
  'ноября',
  'декабря',
] as const;

const DAY_FORMS: [string, string, string] = ['день', 'дня', 'дней'];
const SESSION_FORMS: [string, string, string] = ['сессия', 'сессии', 'сессий'];
const SUBAGENT_FORMS: [string, string, string] = ['субагент', 'субагента', 'субагентов'];
const START_FORMS: [string, string, string] = ['старт', 'старта', 'стартов'];

export const dayWord = (n: number): string => plural(n, DAY_FORMS).replace(/^\d+\s+/, '');
export const sessionWord = (n: number): string => plural(n, SESSION_FORMS).replace(/^\d+\s+/, '');
export const sessionsPhrase = (n: number): string => `${fmtDigits(n)} ${sessionWord(n)}`;
export const subagentsPhrase = (n: number): string => plural(n, SUBAGENT_FORMS);
export const startsPhrase = (n: number): string => plural(n, START_FORMS);

export function fmtDigits(n: number): string {
  return Math.round(n).toLocaleString('ru-RU');
}

export function fmtTokens(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '—';
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return fmtDigits(n);
}

export function fmtPct(n: number | null | undefined, digits = 1): string {
  return n != null && Number.isFinite(n) ? `${n.toFixed(digits)}%` : '—';
}

export function fmtHours(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0.0';
  return (ms / 3_600_000).toFixed(1);
}

export function fmtHourLabel(hour: number): string {
  return `${String(((hour % 24) + 24) % 24).padStart(2, '0')}:00`;
}

export function tokenByMode(t: StatsTokens, mode: StatsTokenMode): number {
  if (mode === 'total') return t.total;
  if (mode === 'non_cache') return t.input_uncached + t.cache_write + t.output_total;
  return t.input_uncached + t.output_total;
}

export function cacheHitPercent(t: StatsTokens): number | null {
  const denom = t.input_uncached + t.cache_read + t.cache_write;
  if (denom <= 0) return null;
  return (100 * t.cache_read) / denom;
}

export function parseYmd(ymd: string): { y: number; m: number; d: number; dow: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return { y, m: mo - 1, d, dow: (dt.getUTCDay() + 6) % 7 };
}

export function fmtDateShort(ymd: string | null | undefined, withYear = false): string {
  if (!ymd) return '—';
  const p = parseYmd(ymd);
  if (!p) return ymd;
  return withYear ? `${p.d} ${MONTHS_SHORT[p.m]} ${p.y}` : `${p.d} ${MONTHS_SHORT[p.m]}`;
}

export function fmtDateFull(ymd: string | null | undefined, withYear = false): string {
  if (!ymd) return '—';
  const p = parseYmd(ymd);
  if (!p) return ymd;
  return withYear ? `${p.d} ${MONTHS_LONG[p.m]} ${p.y}` : `${p.d} ${MONTHS_LONG[p.m]}`;
}

export function fmtDateRange(start: string | null | undefined, end: string): string {
  if (!start) return fmtDateShort(end, true);
  const ps = parseYmd(start);
  const pe = parseYmd(end);
  if (!ps || !pe) return `${start} – ${end}`;
  if (ps.y === pe.y) return `${fmtDateShort(start)} – ${fmtDateShort(end, true)}`;
  return `${fmtDateShort(start, true)} – ${fmtDateShort(end, true)}`;
}

export function monthShortName(monthIndex: number): string {
  return MONTHS_SHORT[monthIndex] ?? '';
}

export interface EvaluatedDayPart {
  harness: AgentKind;
  value: number | null;
  sessions: number;
  active: boolean;
}

export interface EvaluatedDay {
  day: string;
  value: number | null;
  sessions: number;
  active: boolean;
  parts: EvaluatedDayPart[];
}

/** Evaluates one calendar day in the active token mode, distinguishing missing breakdowns (`null`) from `0`. */
export function evaluateDay(day: StatsDay, mode: StatsTokenMode): EvaluatedDay {
  let sumVal = 0;
  let sumSess = 0;
  let active = false;
  let missing = false;

  const parts: EvaluatedDayPart[] = day.parts.map((p: StatsDayHarness) => {
    const partMissing = p.active && (mode === 'total' ? p.quality === 0 : p.quality < 2);
    const val = partMissing ? null : tokenByMode(p.tokens, mode);
    if (p.active) active = true;
    sumSess += p.sessions;
    if (val === null) missing = true;
    else sumVal += val;
    return { harness: p.harness, value: val, sessions: p.sessions, active: p.active };
  });

  return {
    day: day.day,
    value: missing ? null : sumVal,
    sessions: sumSess,
    active,
    parts,
  };
}

/** Quantile cutoffs `[q20, q40, q60, q85]` over positive values for the 5-step heatmap palette. */
export function calendarCutoffs(values: ReadonlyArray<number | null>): number[] {
  const pos = values.filter((v): v is number => v !== null && v > 0).sort((a, b) => a - b);
  if (!pos.length) return [];
  return [0.2, 0.4, 0.6, 0.85].map((q) => pos[Math.min(pos.length - 1, Math.floor(q * pos.length))]);
}

export function calendarCellFill(val: number | null, active: boolean, cuts: readonly number[]): string {
  if (val === null) {
    return 'repeating-linear-gradient(130deg, #474d52 0 3px, #333639 3px 6px)';
  }
  if (!val) {
    return active ? '#464d52' : CALENDAR_LEVELS[0];
  }
  let idx = 1;
  for (const c of cuts) {
    if (val > c) idx++;
  }
  return CALENDAR_LEVELS[Math.min(CALENDAR_LEVELS.length - 1, idx)];
}

export function displayModelName(model: string): string {
  return model === 'other' ? 'Прочие Gemini' : model;
}
