/**
 * Fast query layer (< 5 ms) over materialized rollups in `<QED_HOME>/stats.sqlite` (T-401).
 * Serves `GET /api/stats/summary` and `GET /api/stats?period=...&harness=...`.
 */
import type { DatabaseSync } from 'node:sqlite';
import type {
  AgentKind,
  StatsDay,
  StatsDayHarness,
  StatsDayQuality,
  StatsHarnessFilter,
  StatsHarnessItem,
  StatsHeaviestByMode,
  StatsModelRow,
  StatsPeriod,
  StatsResponse,
  StatsSessionRecord,
  StatsStreak,
  StatsSummaryResponse,
  StatsTokenMode,
  StatsTokens,
} from '../../shared/api.js';
import type { ClaudeBaseline } from './parsers.js';
import { daysBetween, localDay, shiftDay } from './time.js';

const HARNESSES: readonly AgentKind[] = ['claude', 'codex', 'antigravity'];
const MODES: readonly StatsTokenMode[] = ['total', 'non_cache', 'io_only'];

const zeroTokens = (): StatsTokens => ({
  total: 0,
  input_uncached: 0,
  cache_read: 0,
  cache_write: 0,
  output_total: 0,
  reasoning_thought: 0,
});

function addTokens(a: StatsTokens, b: StatsTokens): StatsTokens {
  return {
    total: a.total + b.total,
    input_uncached: a.input_uncached + b.input_uncached,
    cache_read: a.cache_read + b.cache_read,
    cache_write: a.cache_write + b.cache_write,
    output_total: a.output_total + b.output_total,
    reasoning_thought: a.reasoning_thought + b.reasoning_thought,
  };
}

function tokenValue(t: StatsTokens, mode: StatsTokenMode): number {
  if (mode === 'total') return t.total;
  if (mode === 'non_cache') return t.input_uncached + t.cache_write + t.output_total;
  return t.input_uncached + t.output_total;
}

function cacheHitPct(t: StatsTokens): number | null {
  const denom = t.input_uncached + t.cache_read + t.cache_write;
  if (denom <= 0) return null;
  return (100 * t.cache_read) / denom;
}

function periodWindowStart(period: StatsPeriod, today: string): string | null {
  if (period === '90d') return shiftDay(today, -89);
  if (period === '30d') return shiftDay(today, -29);
  if (period === '7d') return shiftDay(today, -6);
  return null;
}

/**
 * Computes current streak (with grace window through end of `today`), all-time/period record streak,
 * active day count, and total span days in the local timezone.
 */
export function computeStreak(
  activeDays: ReadonlySet<string>,
  today: string,
  windowStart: string | null,
): StatsStreak {
  const sorted = [...activeDays].filter((d) => d <= today && (!windowStart || d >= windowStart)).sort();
  if (!sorted.length) {
    return {
      current: 0,
      record: 0,
      record_start: null,
      record_end: null,
      active_today: false,
      active_days: 0,
      total_days: windowStart ? daysBetween(windowStart, today) : 0,
      first_day: null,
      last_day: null,
    };
  }

  let record = 0;
  let recordEnd: string | null = null;
  let run = 0;
  let prevDay: string | null = null;

  for (const d of sorted) {
    if (prevDay && shiftDay(prevDay, 1) === d) run++;
    else run = 1;
    if (run >= record) {
      record = run;
      recordEnd = d;
    }
    prevDay = d;
  }

  const activeToday = activeDays.has(today);
  const yesterday = shiftDay(today, -1);
  // Grace window: if no activity yet today, streak stays alive as long as yesterday was active.
  let anchor = activeToday ? today : activeDays.has(yesterday) && (!windowStart || yesterday >= windowStart) ? yesterday : null;
  let current = 0;
  while (anchor && activeDays.has(anchor) && (!windowStart || anchor >= windowStart)) {
    current++;
    anchor = shiftDay(anchor, -1);
  }

  const firstDay = sorted[0];
  const lastDay = sorted[sorted.length - 1];
  const spanStart = windowStart ?? firstDay;
  const recordStart = recordEnd ? shiftDay(recordEnd, -(record - 1)) : null;

  return {
    current,
    record,
    record_start: recordStart,
    record_end: recordEnd,
    active_today: activeToday,
    active_days: sorted.length,
    total_days: Math.max(sorted.length, daysBetween(spanStart, today)),
    first_day: firstDay,
    last_day: lastDay,
  };
}

interface BaselineParsed {
  countedBeforeMs: number;
  lastComputedDate: string;
  firstSessionDate: string | null;
  totalSessions: number;
  modelUsage: ClaudeBaseline['modelUsage'];
  hourCounts: number[];
}

function readClaudeBaseline(db: DatabaseSync): BaselineParsed | null {
  const row = db
    .prepare(
      "SELECT counted_before_ms, last_computed_date, first_session_date, total_sessions, model_usage_json, hour_counts_json FROM historical_baseline WHERE harness = 'claude'",
    )
    .get() as
    | {
        counted_before_ms: number;
        last_computed_date: string;
        first_session_date: string | null;
        total_sessions: number;
        model_usage_json: string;
        hour_counts_json: string;
      }
    | undefined;
  if (!row) return null;
  try {
    return {
      countedBeforeMs: row.counted_before_ms,
      lastComputedDate: row.last_computed_date,
      firstSessionDate: row.first_session_date,
      totalSessions: row.total_sessions,
      modelUsage: JSON.parse(row.model_usage_json) as ClaudeBaseline['modelUsage'],
      hourCounts: JSON.parse(row.hour_counts_json) as number[],
    };
  } catch {
    return null;
  }
}

function readUpdatedAt(db: DatabaseSync): string | null {
  const row = db.prepare("SELECT value FROM meta WHERE key = 'updated_at'").get() as { value?: string } | undefined;
  return row?.value ?? null;
}

/** Fast summary query (< 2 ms) for the header entry button. */
export function queryStatsSummary(
  db: DatabaseSync,
  opts: { indexing: boolean; nowMs?: number; timeZone?: string },
): StatsSummaryResponse {
  const today = localDay(opts.nowMs ?? Date.now(), opts.timeZone);
  const rows = db.prepare('SELECT DISTINCT day FROM daily_rollups WHERE active = 1').all() as Array<{ day: string }>;
  const activeSet = new Set(rows.map((r) => r.day));
  const streak = computeStreak(activeSet, today, null);
  return {
    streak_current: streak.current,
    streak_record: streak.record,
    active_today: streak.active_today,
    indexing: opts.indexing,
    updated_at: readUpdatedAt(db),
  };
}

interface SessionRow {
  session_key: string;
  harness: AgentKind;
  session_id: string;
  parent_native_id: string | null;
  parent_qed_id: string | null;
  is_builtin_sub: number;
  is_qed_sub: number;
  first_day: string | null;
  active_15m_ms: number;
  tokens_own_total: number;
  tokens_own_in: number;
  tokens_own_cr: number;
  tokens_own_cw: number;
  tokens_own_out: number;
  tokens_own_thought: number;
}

function computeHeaviestAndLongest(
  db: DatabaseSync,
  selectedHarnesses: ReadonlySet<AgentKind>,
  windowStart: string | null,
): {
  heaviest: StatsHeaviestByMode;
  longestByHarness: Map<AgentKind, number>;
  countsByHarness: Map<AgentKind, { builtin: number; qed: number }>;
} {
  const allRows = db
    .prepare(
      `SELECT session_key, harness, session_id, parent_native_id, parent_qed_id,
              is_builtin_sub, is_qed_sub, first_day, active_15m_ms,
              tokens_own_total, tokens_own_in, tokens_own_cr, tokens_own_cw, tokens_own_out, tokens_own_thought
       FROM sessions`,
    )
    .all() as unknown as SessionRow[];

  const byKey = new Map<string, SessionRow>();
  const nativeChildren = new Map<string, SessionRow[]>();
  const qedChildren = new Map<string, SessionRow[]>();
  const countsByHarness = new Map<AgentKind, { builtin: number; qed: number }>();
  const longestByHarness = new Map<AgentKind, number>();
  for (const h of HARNESSES) {
    countsByHarness.set(h, { builtin: 0, qed: 0 });
    longestByHarness.set(h, 0);
  }

  for (const s of allRows) {
    byKey.set(s.session_key, s);
    const inPeriod = !windowStart || (s.first_day !== null && s.first_day >= windowStart);
    if (inPeriod) {
      const c = countsByHarness.get(s.harness);
      if (c) {
        if (s.is_qed_sub) c.qed++;
        else if (s.is_builtin_sub) c.builtin++;
      }
      if (!s.is_builtin_sub && !s.is_qed_sub) {
        const curLongest = longestByHarness.get(s.harness) ?? 0;
        if (s.active_15m_ms > curLongest) longestByHarness.set(s.harness, s.active_15m_ms);
      }
    }
    if (s.parent_native_id) {
      const pk = `${s.harness}:${s.parent_native_id}`;
      let list = nativeChildren.get(pk);
      if (!list) {
        list = [];
        nativeChildren.set(pk, list);
      }
      list.push(s);
    }
    if (s.parent_qed_id) {
      let list = qedChildren.get(s.parent_qed_id);
      if (!list) {
        list = [];
        qedChildren.set(s.parent_qed_id, list);
      }
      list.push(s);
    }
  }

  const rowTokens = (s: SessionRow): StatsTokens => ({
    total: s.tokens_own_total,
    input_uncached: s.tokens_own_in,
    cache_read: s.tokens_own_cr,
    cache_write: s.tokens_own_cw,
    output_total: s.tokens_own_out,
    reasoning_thought: s.tokens_own_thought,
  });

  // Collect recursive built-in subagent tokens (never following QED children)
  const sumSingle = (root: SessionRow): { tokens: StatsTokens; hasBuiltinSub: boolean } => {
    const visited = new Set<string>([root.session_key]);
    const queue: SessionRow[] = [root];
    let acc = zeroTokens();
    let hasBuiltinSub = false;
    while (queue.length) {
      const cur = queue.pop()!;
      acc = addTokens(acc, rowTokens(cur));
      for (const ch of nativeChildren.get(cur.session_key) ?? []) {
        if (visited.has(ch.session_key) || ch.is_qed_sub) continue;
        visited.add(ch.session_key);
        if (ch.tokens_own_total > 0) hasBuiltinSub = true;
        queue.push(ch);
      }
    }
    return { tokens: acc, hasBuiltinSub };
  };

  // Collect recursive QED tree tokens (root + built-in + all QED children and their subtrees)
  const sumTree = (root: SessionRow): { tokens: StatsTokens; qedDescendants: number; hasBuiltinSub: boolean } => {
    const visited = new Set<string>([root.session_key]);
    const queue: SessionRow[] = [root];
    let acc = zeroTokens();
    let qedDescendants = 0;
    let hasBuiltinSub = false;
    while (queue.length) {
      const cur = queue.pop()!;
      acc = addTokens(acc, rowTokens(cur));
      for (const ch of nativeChildren.get(cur.session_key) ?? []) {
        if (visited.has(ch.session_key)) continue;
        visited.add(ch.session_key);
        if (ch.is_qed_sub) qedDescendants++;
        else if (ch.tokens_own_total > 0) hasBuiltinSub = true;
        queue.push(ch);
      }
      for (const ch of qedChildren.get(cur.session_key) ?? []) {
        if (visited.has(ch.session_key)) continue;
        visited.add(ch.session_key);
        qedDescendants++;
        queue.push(ch);
      }
    }
    return { tokens: acc, qedDescendants, hasBuiltinSub };
  };

  const singleBest: Record<StatsTokenMode, StatsSessionRecord | null> = { total: null, non_cache: null, io_only: null };
  const treeBest: Record<StatsTokenMode, StatsSessionRecord | null> = { total: null, non_cache: null, io_only: null };

  for (const root of allRows) {
    if (root.is_builtin_sub || root.is_qed_sub) continue;
    if (!selectedHarnesses.has(root.harness)) continue;
    if (windowStart && (!root.first_day || root.first_day < windowStart)) continue;

    const ownTok = rowTokens(root);
    const single = sumSingle(root);
    const tree = sumTree(root);

    for (const mode of MODES) {
      const sv = tokenValue(single.tokens, mode);
      const ownVal = tokenValue(ownTok, mode);
      if (sv > 0 && (!singleBest[mode] || sv > singleBest[mode]!.value)) {
        singleBest[mode] = {
          harness: root.harness,
          value: sv,
          own: ownVal,
          children: 0,
          has_builtin_sub: single.hasBuiltinSub,
        };
      }
      const tv = tokenValue(tree.tokens, mode);
      if (tv > 0 && (!treeBest[mode] || tv > treeBest[mode]!.value)) {
        treeBest[mode] = {
          harness: root.harness,
          value: tv,
          own: ownVal,
          children: tree.qedDescendants,
          has_builtin_sub: tree.hasBuiltinSub,
        };
      }
    }
  }

  return {
    heaviest: { single: singleBest, tree: treeBest },
    longestByHarness,
    countsByHarness,
  };
}

/** Full stats query (< 5 ms from rollups) for `GET /api/stats`. */
export function queryStats(
  db: DatabaseSync,
  opts: { period: StatsPeriod; harness: StatsHarnessFilter; indexing: boolean; nowMs?: number; timeZone?: string },
): StatsResponse {
  const today = localDay(opts.nowMs ?? Date.now(), opts.timeZone);
  const windowStart = periodWindowStart(opts.period, today);
  const selectedList: AgentKind[] = opts.harness === 'all' ? [...HARNESSES] : [opts.harness];
  const selectedSet = new Set<AgentKind>(selectedList);
  const baseline = readClaudeBaseline(db);

  // 1. Read daily_rollups for all 3 harnesses (needed for "По средам" denominator & selected views)
  const dailyRows = (
    windowStart
      ? db.prepare('SELECT * FROM daily_rollups WHERE day >= ? AND day <= ?').all(windowStart, today)
      : db.prepare('SELECT * FROM daily_rollups WHERE day <= ?').all(today)
  ) as Array<{
    harness: AgentKind;
    day: string;
    total: number;
    in_uncached: number;
    cache_read: number;
    cache_write: number;
    output_total: number;
    reasoning_thought: number;
    sessions: number;
    active: number;
    quality: StatsDayQuality;
  }>;

  const byHarnessDay = new Map<AgentKind, Map<string, (typeof dailyRows)[number]>>();
  const activeDaysByHarness = new Map<AgentKind, Set<string>>();
  const combinedActiveDays = new Set<string>();
  for (const h of HARNESSES) {
    byHarnessDay.set(h, new Map());
    activeDaysByHarness.set(h, new Set());
  }

  for (const r of dailyRows) {
    byHarnessDay.get(r.harness)?.set(r.day, r);
    if (r.active) {
      activeDaysByHarness.get(r.harness)?.add(r.day);
      if (selectedSet.has(r.harness)) combinedActiveDays.add(r.day);
    }
  }

  // 2. Per-harness totals, models, hours, user_sessions
  const harnessTokens = new Map<AgentKind, StatsTokens>();
  const harnessBreakdownComplete = new Map<AgentKind, boolean>();
  const harnessUserSessions = new Map<AgentKind, number>();
  const harnessHours = new Map<AgentKind, number[]>();
  const modelMap = new Map<string, { harnesses: Set<AgentKind>; tokens: StatsTokens; breakdownComplete: boolean }>();

  for (const h of HARNESSES) {
    harnessTokens.set(h, zeroTokens());
    harnessBreakdownComplete.set(h, true);
    harnessUserSessions.set(h, 0);
    harnessHours.set(h, Array.from({ length: 24 }, () => 0));
  }

  // For period === 'all' + Claude with stats-cache baseline: exact seamless join at counted_before_ms!
  const useClaudeAllBaseline = opts.period === 'all' && baseline !== null;

  if (useClaudeAllBaseline && baseline) {
    const cTok = zeroTokens();
    for (const [model, mu] of Object.entries(baseline.modelUsage)) {
      const mt: StatsTokens = {
        total: mu.inUncached + mu.cacheRead + mu.cacheWrite + mu.outputTotal,
        input_uncached: mu.inUncached,
        cache_read: mu.cacheRead,
        cache_write: mu.cacheWrite,
        output_total: mu.outputTotal,
        reasoning_thought: 0,
      };
      cTok.total += mt.total;
      cTok.input_uncached += mt.input_uncached;
      cTok.cache_read += mt.cache_read;
      cTok.cache_write += mt.cache_write;
      cTok.output_total += mt.output_total;
      if (selectedSet.has('claude')) {
        let m = modelMap.get(model);
        if (!m) {
          m = { harnesses: new Set(), tokens: zeroTokens(), breakdownComplete: true };
          modelMap.set(model, m);
        }
        m.harnesses.add('claude');
        m.tokens = addTokens(m.tokens, mt);
      }
    }
    // Add post-countedBefore Claude llm_calls
    const postCalls = db
      .prepare(
        `SELECT model, SUM(in_uncached) AS in_u, SUM(cache_read) AS cr, SUM(cache_write) AS cw, SUM(output_total) AS out_t
         FROM llm_calls WHERE harness = 'claude' AND ts_ms >= ? GROUP BY model`,
      )
      .all(baseline.countedBeforeMs) as Array<{ model: string; in_u: number; cr: number; cw: number; out_t: number }>;
    for (const r of postCalls) {
      const mt: StatsTokens = {
        total: r.in_u + r.cr + r.cw + r.out_t,
        input_uncached: r.in_u,
        cache_read: r.cr,
        cache_write: r.cw,
        output_total: r.out_t,
        reasoning_thought: 0,
      };
      cTok.total += mt.total;
      cTok.input_uncached += mt.input_uncached;
      cTok.cache_read += mt.cache_read;
      cTok.cache_write += mt.cache_write;
      cTok.output_total += mt.output_total;
      if (selectedSet.has('claude')) {
        let m = modelMap.get(r.model);
        if (!m) {
          m = { harnesses: new Set(), tokens: zeroTokens(), breakdownComplete: true };
          modelMap.set(r.model, m);
        }
        m.harnesses.add('claude');
        m.tokens = addTokens(m.tokens, mt);
      }
    }
    harnessTokens.set('claude', cTok);

    // Claude all-time user sessions & hours: baseline + post-countedBefore user sessions
    const postSess = db
      .prepare(
        `SELECT first_hour, COUNT(*) AS cnt
         FROM sessions
         WHERE harness = 'claude' AND is_builtin_sub = 0 AND is_qed_sub = 0 AND first_ts_ms >= ?
         GROUP BY first_hour`,
      )
      .all(baseline.countedBeforeMs) as Array<{ first_hour: number | null; cnt: number }>;
    const hrs = [...baseline.hourCounts];
    let addedSess = 0;
    for (const r of postSess) {
      addedSess += r.cnt;
      if (r.first_hour !== null && r.first_hour >= 0 && r.first_hour < 24) hrs[r.first_hour] += r.cnt;
    }
    // Subtract known QED subagents started before countedBefore if any were counted in baseline totalSessions
    const preQedSubs = (
      db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM sessions WHERE harness = 'claude' AND is_qed_sub = 1 AND first_ts_ms < ?",
        )
        .get(baseline.countedBeforeMs) as { cnt: number }
    ).cnt;
    harnessUserSessions.set('claude', Math.max(0, baseline.totalSessions - preQedSubs) + addedSess);
    harnessHours.set('claude', hrs);
  }

  // Fill remaining harnesses (and Claude for 90d/30d/7d or when no stats-cache exists) from materialized rollups
  for (const h of HARNESSES) {
    if (h === 'claude' && useClaudeAllBaseline) continue;
    const hTok = zeroTokens();
    let complete = true;
    let sessSum = 0;
    for (const r of byHarnessDay.get(h)!.values()) {
      hTok.total += r.total;
      hTok.input_uncached += r.in_uncached;
      hTok.cache_read += r.cache_read;
      hTok.cache_write += r.cache_write;
      hTok.output_total += r.output_total;
      hTok.reasoning_thought += r.reasoning_thought;
      sessSum += r.sessions;
      if (r.total > 0 && r.quality < 2) complete = false;
    }
    harnessTokens.set(h, hTok);
    harnessBreakdownComplete.set(h, complete);
    harnessUserSessions.set(h, sessSum);

    // Hourly starts from daily_hour_rollups
    const hRows = (
      windowStart
        ? db.prepare('SELECT hour, SUM(starts) AS cnt FROM daily_hour_rollups WHERE harness = ? AND day >= ? AND day <= ? GROUP BY hour').all(h, windowStart, today)
        : db.prepare('SELECT hour, SUM(starts) AS cnt FROM daily_hour_rollups WHERE harness = ? AND day <= ? GROUP BY hour').all(h, today)
    ) as Array<{ hour: number; cnt: number }>;
    const hrs = harnessHours.get(h)!;
    for (const r of hRows) {
      if (r.hour >= 0 && r.hour < 24) hrs[r.hour] += r.cnt;
    }

    // Models from daily_model_rollups
    if (selectedSet.has(h)) {
      const mRows = (
        windowStart
          ? db
              .prepare(
                `SELECT model, SUM(total) AS tot, SUM(in_uncached) AS in_u, SUM(cache_read) AS cr,
                        SUM(cache_write) AS cw, SUM(output_total) AS out_t, SUM(reasoning_thought) AS th,
                        MIN(quality) AS min_q
                 FROM daily_model_rollups
                 WHERE harness = ? AND day >= ? AND day <= ?
                 GROUP BY model`,
              )
              .all(h, windowStart, today)
          : db
              .prepare(
                `SELECT model, SUM(total) AS tot, SUM(in_uncached) AS in_u, SUM(cache_read) AS cr,
                        SUM(cache_write) AS cw, SUM(output_total) AS out_t, SUM(reasoning_thought) AS th,
                        MIN(quality) AS min_q
                 FROM daily_model_rollups
                 WHERE harness = ? AND day <= ?
                 GROUP BY model`,
              )
              .all(h, today)
      ) as Array<{
        model: string;
        tot: number;
        in_u: number;
        cr: number;
        cw: number;
        out_t: number;
        th: number;
        min_q: number;
      }>;
      for (const r of mRows) {
        let m = modelMap.get(r.model);
        if (!m) {
          m = { harnesses: new Set(), tokens: zeroTokens(), breakdownComplete: true };
          modelMap.set(r.model, m);
        }
        m.harnesses.add(h);
        m.tokens = addTokens(m.tokens, {
          total: r.tot,
          input_uncached: r.in_u,
          cache_read: r.cr,
          cache_write: r.cw,
          output_total: r.out_t,
          reasoning_thought: r.th,
        });
        if (r.min_q < 2) m.breakdownComplete = false;
      }
    }
  }

  // 3. Heaviest sessions, longest active time & subagent counts
  const { heaviest, longestByHarness, countsByHarness } = computeHeaviestAndLongest(db, selectedSet, windowStart);

  // 4. Aggregate selected harnesses
  let aggTokens = zeroTokens();
  let allHarnessesTokens = zeroTokens();
  let aggBreakdownComplete = true;
  let aggSessions = 0;
  const aggHours = Array.from({ length: 24 }, () => 0);
  let longestSession: { harness: AgentKind; active_ms: number } | null = null;
  const harnessesOut: StatsHarnessItem[] = [];

  for (const h of HARNESSES) {
    const hTok = harnessTokens.get(h)!;
    allHarnessesTokens = addTokens(allHarnessesTokens, hTok);
    if (!selectedSet.has(h)) continue;
    aggTokens = addTokens(aggTokens, hTok);
    if (!harnessBreakdownComplete.get(h)) aggBreakdownComplete = false;
    aggSessions += harnessUserSessions.get(h)!;
    const hrs = harnessHours.get(h)!;
    for (let i = 0; i < 24; i++) aggHours[i] += hrs[i];
    const dur = longestByHarness.get(h) ?? 0;
    if (dur > 0 && (!longestSession || dur > longestSession.active_ms)) {
      longestSession = { harness: h, active_ms: dur };
    }
    const counts = countsByHarness.get(h)!;
    harnessesOut.push({
      harness: h,
      tokens: hTok,
      breakdown_complete: harnessBreakdownComplete.get(h)!,
      user_sessions: harnessUserSessions.get(h)!,
      builtin_subagents: counts.builtin,
      qed_subagents: counts.qed,
      hours: hrs,
      streak: computeStreak(activeDaysByHarness.get(h)!, today, windowStart),
      longest_active_ms: dur,
    });
  }

  const streak = computeStreak(combinedActiveDays, today, windowStart);

  // 5. Daily records across the FULL period (even if history > 365 days)
  const allPeriodDays = new Set<string>();
  for (const h of selectedList) {
    for (const d of byHarnessDay.get(h)!.keys()) allPeriodDays.add(d);
  }
  const bestDay: Record<StatsTokenMode, { day: string; value: number } | null> = {
    total: null,
    non_cache: null,
    io_only: null,
  };
  let bestCacheDay: { day: string; hit_pct: number } | null = null;

  for (const day of allPeriodDays) {
    let dayTok = zeroTokens();
    let anyActive = false;
    let missingTotal = false;
    let missingBreakdown = false;
    for (const h of selectedList) {
      const r = byHarnessDay.get(h)!.get(day);
      if (!r || !r.active) continue;
      anyActive = true;
      if (r.quality === 0) {
        missingTotal = true;
        missingBreakdown = true;
      } else if (r.quality === 1) {
        missingBreakdown = true;
      }
      dayTok = addTokens(dayTok, {
        total: r.total,
        input_uncached: r.in_uncached,
        cache_read: r.cache_read,
        cache_write: r.cache_write,
        output_total: r.output_total,
        reasoning_thought: r.reasoning_thought,
      });
    }
    if (!anyActive) continue;
    if (!missingTotal && dayTok.total > 0) {
      if (!bestDay.total || dayTok.total > bestDay.total.value) bestDay.total = { day, value: dayTok.total };
    }
    if (!missingBreakdown) {
      const nc = tokenValue(dayTok, 'non_cache');
      const io = tokenValue(dayTok, 'io_only');
      if (nc > 0 && (!bestDay.non_cache || nc > bestDay.non_cache.value)) bestDay.non_cache = { day, value: nc };
      if (io > 0 && (!bestDay.io_only || io > bestDay.io_only.value)) bestDay.io_only = { day, value: io };
      const hit = cacheHitPct(dayTok);
      if (hit !== null && (!bestCacheDay || hit > bestCacheDay.hit_pct)) bestCacheDay = { day, hit_pct: hit };
    }
  }

  // 6. Calendar days slice: 365 days for `all`, exact 90/30/7 days for sub-periods
  const calDaysCount = opts.period === 'all' ? 365 : opts.period === '90d' ? 90 : opts.period === '30d' ? 30 : 7;
  const calStart = shiftDay(today, -(calDaysCount - 1));
  const daysOut: StatsDay[] = [];
  for (let i = 0; i < calDaysCount; i++) {
    const day = shiftDay(calStart, i);
    const parts: StatsDayHarness[] = selectedList.map((h) => {
      const r = byHarnessDay.get(h)!.get(day);
      if (!r) {
        return { harness: h, tokens: zeroTokens(), sessions: 0, active: false, quality: 2 };
      }
      return {
        harness: h,
        tokens: {
          total: r.total,
          input_uncached: r.in_uncached,
          cache_read: r.cache_read,
          cache_write: r.cache_write,
          output_total: r.output_total,
          reasoning_thought: r.reasoning_thought,
        },
        sessions: r.sessions,
        active: Boolean(r.active),
        quality: r.quality,
      };
    });
    daysOut.push({ day, parts });
  }

  // 7. Models list sorted descending by total tokens
  const models: StatsModelRow[] = [...modelMap.entries()]
    .map(([model, info]) => ({
      model,
      harnesses: HARNESSES.filter((h) => info.harnesses.has(h)),
      tokens: info.tokens,
      breakdown_complete: info.breakdownComplete,
    }))
    .sort((a, b) => b.tokens.total - a.tokens.total || a.model.localeCompare(b.model));

  return {
    period: opts.period,
    harness: opts.harness,
    today,
    range_start: windowStart ?? streak.first_day,
    range_end: today,
    indexing: opts.indexing,
    updated_at: readUpdatedAt(db),
    tokens: aggTokens,
    breakdown_complete: aggBreakdownComplete,
    user_sessions: aggSessions,
    streak,
    longest_session: longestSession,
    heaviest,
    best_day: bestDay,
    best_cache_day: bestCacheDay,
    days: daysOut,
    hours: aggHours,
    harnesses: harnessesOut,
    all_harnesses_tokens: allHarnessesTokens,
    models,
  };
}
