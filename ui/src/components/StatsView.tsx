/**
 * Full-width unified usage statistics screen across Claude Code, Codex, and Antigravity (T-401).
 * Strictly follows ui/DESIGN.md v2 and unslop-ui: no gradients/glow/gridlines/reading instructions/footnotes.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import type {
  AgentKind,
  StatsHarnessFilter,
  StatsPeriod,
  StatsResponse,
  StatsSessionScope,
  StatsTokenMode,
} from '@shared/api';
import { ApiError, rest } from '../api';
import { IcClose } from '../icons2';
import { PHONE_QUERY } from '../lib/mobile';
import {
  CALENDAR_LEVELS,
  STATS_HARNESS_COLOR,
  STATS_HARNESS_NAME,
  STATS_HARNESS_SHORT,
  cacheHitPercent,
  calendarCellFill,
  calendarCutoffs,
  dayWord,
  displayModelName,
  evaluateDay,
  fmtDateFull,
  fmtDateRange,
  fmtDateShort,
  fmtDigits,
  fmtHourLabel,
  fmtHours,
  fmtPct,
  fmtTokens,
  monthShortName,
  parseYmd,
  sessionWord,
  sessionsPhrase,
  startsPhrase,
  subagentsPhrase,
  tokenByMode,
} from '../lib/stats';
import { refreshStatsSummary } from '../stats';
import { setStatsOpen } from '../store';
import { useMedia } from './useMedia';

const PERIOD_ITEMS: ReadonlyArray<{ id: StatsPeriod; label: string }> = [
  { id: 'all', label: 'Всё время' },
  { id: '90d', label: '90 дней' },
  { id: '30d', label: '30 дней' },
  { id: '7d', label: '7 дней' },
];

const HARNESS_ITEMS: ReadonlyArray<{ id: StatsHarnessFilter; label: string }> = [
  { id: 'all', label: 'Все' },
  { id: 'claude', label: 'Claude Code' },
  { id: 'codex', label: 'Codex' },
  { id: 'antigravity', label: 'Antigravity' },
];

const MODE_ITEMS: ReadonlyArray<{ id: StatsTokenMode; label: string; heroLabel: string }> = [
  { id: 'total', label: 'С кэшем', heroLabel: 'Всего токенов' },
  { id: 'non_cache', label: 'Без кэша', heroLabel: 'Без чтения кэша' },
  { id: 'io_only', label: 'Ввод и вывод', heroLabel: 'Ввод и вывод' },
];

const SCOPE_ITEMS: ReadonlyArray<{ id: StatsSessionScope; label: string }> = [
  { id: 'single', label: 'Один чат' },
  { id: 'tree', label: 'Дерево QED' },
];

const MODEL_COLS = ['Модель', 'Среда', 'Всего', 'Без кэша', 'Ввод и вывод', 'Ответ', 'Кэш'] as const;
const DOW_LABELS = ['Пн', '', 'Ср', '', 'Пт', '', 'Вс'] as const;

type TipState =
  | { kind: 'day'; day: string; x: number; y: number }
  | { kind: 'hour'; hour: number; x: number; y: number }
  | null;

export function StatsView() {
  const phone = useMedia(PHONE_QUERY);
  const [period, setPeriod] = useState<StatsPeriod>('all');
  const [harness, setHarness] = useState<StatsHarnessFilter>('all');
  const [mode, setMode] = useState<StatsTokenMode>('total');
  const [scope, setScope] = useState<StatsSessionScope>('tree');
  const [sessionHeat, setSessionHeat] = useState(false);
  const [sortCol, setSortCol] = useState(2);
  const [sortDir, setSortDir] = useState<1 | -1>(-1);
  const [showAllModels, setShowAllModels] = useState(false);

  const [data, setData] = useState<StatsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [focusDay, setFocusDay] = useState<string | null>(null);
  const [tip, setTip] = useState<TipState>(null);

  const calScrollRef = useRef<HTMLDivElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const reqSeq = useRef(0);

  // Fetch statistics whenever period or harness filter changes; poll gently while initial indexing runs.
  useEffect(() => {
    const seq = ++reqSeq.current;
    let pollTimer: ReturnType<typeof setTimeout> | null = null;
    setError(null);
    if (!data) setLoading(true);

    const load = (refresh: boolean) => {
      rest
        .stats(period, harness, refresh)
        .then((res) => {
          if (reqSeq.current !== seq) return;
          setData(res);
          setLoading(false);
          setError(null);
          setFocusDay((prev) => (prev && res.days.some((d) => d.day === prev) ? prev : res.today));
          if (res.indexing) {
            pollTimer = setTimeout(() => load(false), 2_500);
          } else {
            void refreshStatsSummary();
          }
        })
        .catch((e) => {
          if (reqSeq.current !== seq) return;
          setLoading(false);
          setError(e instanceof ApiError ? e.message : 'Не удалось загрузить статистику.');
        });
    };

    load(false);
    return () => {
      if (pollTimer) clearTimeout(pollTimer);
    };
  }, [period, harness]);

  // Dismiss desktop floating tooltip on Escape (before App closes the screen).
  useEffect(() => {
    if (!tip) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        e.preventDefault();
        setTip(null);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [tip]);

  // Scroll the calendar to the newest day (rightmost) whenever period/data arrives.
  useLayoutEffect(() => {
    const el = calScrollRef.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [data?.period, data?.today, data?.days.length]);

  const evaluatedDays = useMemo(() => {
    if (!data) return [];
    return data.days.map((d) => evaluateDay(d, mode));
  }, [data, mode]);

  const dayByYmd = useMemo(() => {
    const m = new Map<string, (typeof evaluatedDays)[number]>();
    for (const d of evaluatedDays) m.set(d.day, d);
    return m;
  }, [evaluatedDays]);

  const sortedModels = useMemo(() => {
    if (!data) return [];
    const rows = data.models.map((row) => {
      const ok = row.breakdown_complete;
      const keys: Array<string | number | null> = [
        displayModelName(row.model),
        row.harnesses.map((h) => STATS_HARNESS_SHORT[h]).join(', '),
        row.tokens.total,
        ok ? tokenByMode(row.tokens, 'non_cache') : null,
        ok ? tokenByMode(row.tokens, 'io_only') : null,
        ok ? row.tokens.output_total : null,
        ok ? cacheHitPercent(row.tokens) : null,
      ];
      return { row, keys };
    });
    rows.sort((a, b) => {
      const x = a.keys[sortCol];
      const y = b.keys[sortCol];
      if (x == null || y == null) return Number(x == null) - Number(y == null);
      const cmp = typeof x === 'string' && typeof y === 'string' ? x.localeCompare(y) : Number(x) - Number(y);
      return sortDir * cmp || b.row.tokens.total - a.row.tokens.total;
    });
    return rows;
  }, [data, sortCol, sortDir]);

  const handleModeChange = (next: StatsTokenMode) => {
    setMode(next);
    setSortCol(next === 'total' ? 2 : next === 'non_cache' ? 3 : 4);
    setSortDir(-1);
    setTip(null);
  };

  const handleSort = (col: number) => {
    if (sortCol === col) setSortDir((d) => (d === 1 ? -1 : 1));
    else {
      setSortCol(col);
      setSortDir(col < 2 ? 1 : -1);
    }
  };

  const placeTip = (target: HTMLElement, next: { kind: 'day'; day: string } | { kind: 'hour'; hour: number }) => {
    const r = target.getBoundingClientRect();
    setTip({ ...next, x: r.left + r.width / 2, y: r.top });
  };

  // Clamp tooltip position inside viewport after render.
  const tipStyle = useMemo<CSSProperties>(() => {
    if (!tip) return {};
    const w = 270;
    const h = 150;
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
    const left = Math.max(12, Math.min(vw - w - 12, tip.x - w / 2));
    const top = Math.max(8, Math.min(vh - h - 8, tip.y > h + 16 ? tip.y - h - 8 : tip.y + 24));
    return { left, top };
  }, [tip]);

  const modeMeta = MODE_ITEMS.find((m) => m.id === mode) ?? MODE_ITEMS[0];
  const activeDay = focusDay ? dayByYmd.get(focusDay) ?? evaluatedDays[evaluatedDays.length - 1] ?? null : evaluatedDays[evaluatedDays.length - 1] ?? null;

  const close = () => setStatsOpen(false);

  return (
    <section
      className="stats-pane"
      aria-label="Статистика"
      onClick={() => {
        if (!phone && tip) setTip(null);
      }}
    >
      <main className="stats-main">
        <div className="st-head">
          <div className="st-head-title">
            <h1>Статистика</h1>
            {data && (
              <span className="st-range">
                {fmtDateRange(data.range_start, data.range_end)}
                {data.indexing ? ' · обновляется…' : ''}
              </span>
            )}
          </div>
          <div className="seg st-period" role="group" aria-label="Период">
            {PERIOD_ITEMS.map((item) => (
              <button
                key={item.id}
                type="button"
                className={period === item.id ? 'on' : ''}
                aria-pressed={period === item.id}
                onClick={() => {
                  setPeriod(item.id);
                  setShowAllModels(false);
                  setTip(null);
                }}
              >
                {item.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="btn icon ghost st-close"
            onClick={close}
            aria-label="Закрыть статистику"
            title="Закрыть (Esc)"
          >
            <IcClose size={16} />
          </button>
        </div>

        <div className="st-controls">
          <div className="seg" role="group" aria-label="Среда">
            {HARNESS_ITEMS.map((item) => (
              <button
                key={item.id}
                type="button"
                className={harness === item.id ? 'on' : ''}
                aria-pressed={harness === item.id}
                onClick={() => {
                  setHarness(item.id);
                  setShowAllModels(false);
                  setTip(null);
                }}
              >
                {item.label}
              </button>
            ))}
          </div>
          <select
            className="st-select"
            aria-label="Среда"
            value={harness}
            onChange={(e) => {
              setHarness(e.target.value as StatsHarnessFilter);
              setShowAllModels(false);
            }}
          >
            {HARNESS_ITEMS.map((item) => (
              <option key={item.id} value={item.id}>
                {item.label}
              </option>
            ))}
          </select>

          <div className="seg" role="group" aria-label="Режим токенов">
            {MODE_ITEMS.map((item) => (
              <button
                key={item.id}
                type="button"
                className={mode === item.id ? 'on' : ''}
                aria-pressed={mode === item.id}
                onClick={() => handleModeChange(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>
          <select
            className="st-select"
            aria-label="Режим токенов"
            value={mode}
            onChange={(e) => handleModeChange(e.target.value as StatsTokenMode)}
          >
            {MODE_ITEMS.map((item) => (
              <option key={item.id} value={item.id}>
                {item.label}
              </option>
            ))}
          </select>
        </div>

        {error && (
          <div className="st-error" role="alert">
            <span>{error}</span>
            <button
              type="button"
              className="btn sm"
              onClick={() => {
                setError(null);
                setLoading(true);
                void rest
                  .stats(period, harness, true)
                  .then((r) => {
                    setData(r);
                    setLoading(false);
                  })
                  .catch((e) => {
                    setLoading(false);
                    setError(e instanceof ApiError ? e.message : 'Не удалось загрузить статистику.');
                  });
              }}
            >
              Повторить
            </button>
          </div>
        )}

        {loading && !data && !error && <div className="st-empty">Загрузка статистики…</div>}

        {data && (
          <>
            <HeroSection data={data} mode={mode} modeLabel={modeMeta.heroLabel} scope={scope} onScope={setScope} />

            <SummaryStrip data={data} />

            <CalendarSection
              data={data}
              days={evaluatedDays}
              sessionHeat={sessionHeat}
              onSessionHeat={setSessionHeat}
              focusDay={activeDay?.day ?? null}
              activeDay={activeDay}
              phone={phone}
              scrollRef={calScrollRef}
              onHoverDay={(el, ymd) => {
                if (!phone) placeTip(el, { kind: 'day', day: ymd });
              }}
              onLeave={() => {
                if (!phone) setTip(null);
              }}
              onClickDay={(el, ymd) => {
                setFocusDay(ymd);
                if (!phone) placeTip(el, { kind: 'day', day: ymd });
              }}
            />

            <div className="st-two">
              <HoursSection
                data={data}
                phone={phone}
                onHoverHour={(el, h) => {
                  if (!phone) placeTip(el, { kind: 'hour', hour: h });
                }}
                onLeave={() => {
                  if (!phone) setTip(null);
                }}
                onClickHour={(el, h) => placeTip(el, { kind: 'hour', hour: h })}
              />
              <HarnessesSection data={data} mode={mode} />
            </div>

            <section className="st-box">
              <div className="st-boxhead">
                <h2>Модели</h2>
                <small>{sortedModels.length}</small>
              </div>
              {sortedModels.length === 0 ? (
                <div className="st-empty-inline">За этот период записей нет.</div>
              ) : (
                <>
                  <div className="st-scroll">
                    <table className="st-table">
                      <thead>
                        <tr>
                          {MODEL_COLS.map((label, colIdx) => (
                            <th
                              key={label}
                              aria-sort={sortCol === colIdx ? (sortDir > 0 ? 'ascending' : 'descending') : 'none'}
                            >
                              <button type="button" onClick={() => handleSort(colIdx)}>
                                {label}
                                {sortCol === colIdx ? (sortDir > 0 ? ' ↑' : ' ↓') : ''}
                              </button>
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {sortedModels.slice(0, showAllModels ? Infinity : 8).map(({ row, keys }) => (
                          <tr key={row.model}>
                            <td>
                              <span className="st-mono">{displayModelName(row.model)}</span>
                            </td>
                            <td>
                              <div className="st-stack">
                                {row.harnesses.map((h) => (
                                  <span className="st-tag" key={h}>
                                    {STATS_HARNESS_SHORT[h]}
                                  </span>
                                ))}
                              </div>
                            </td>
                            {keys.slice(2).map((val, idx) => {
                              const hot =
                                (idx === 0 && mode === 'total') ||
                                (idx === 1 && mode === 'non_cache') ||
                                (idx === 2 && mode === 'io_only');
                              const text =
                                val == null ? '—' : idx === 4 ? fmtPct(Number(val)) : fmtTokens(Number(val));
                              return (
                                <td key={idx} className={hot ? 'hot' : ''}>
                                  {text}
                                </td>
                              );
                            })}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  {sortedModels.length > 8 && (
                    <button
                      type="button"
                      className="st-more"
                      onClick={() => setShowAllModels((v) => !v)}
                    >
                      {showAllModels ? 'Свернуть' : `Показать все ${sortedModels.length}`}
                    </button>
                  )}
                </>
              )}
            </section>

            <RecordsSection data={data} mode={mode} scope={scope} />
          </>
        )}
      </main>

      {tip && data && !phone && (
        <div className="st-hint" role="status" ref={tipRef} style={tipStyle}>
          {tip.kind === 'day' ? (
            <DayTooltip day={dayByYmd.get(tip.day) ?? null} />
          ) : (
            <HourTooltip hour={tip.hour} data={data} />
          )}
        </div>
      )}
    </section>
  );
}

// ---------- Sub-sections -----------------------------------------------------------------------

function HeroSection({
  data,
  mode,
  modeLabel,
  scope,
  onScope,
}: {
  data: StatsResponse;
  mode: StatsTokenMode;
  modeLabel: string;
  scope: StatsSessionScope;
  onScope: (s: StatsSessionScope) => void;
}) {
  const tok = data.tokens;
  const mainValue = mode === 'total' || data.breakdown_complete ? tokenByMode(tok, mode) : null;
  const nonCache = tokenByMode(tok, 'non_cache');
  const hit = cacheHitPercent(tok);
  const streak = data.streak;
  const heaviest = data.heaviest[scope][mode];

  const heavySub = useMemo(() => {
    if (!heaviest) return 'За этот период записей нет';
    const name = STATS_HARNESS_NAME[heaviest.harness];
    if (scope === 'tree' && heaviest.children > 0) {
      return `${name}, ${fmtTokens(heaviest.own)} чат и ${subagentsPhrase(heaviest.children)}`;
    }
    if (heaviest.has_builtin_sub && heaviest.value > heaviest.own) {
      return `${name}, ${fmtTokens(heaviest.own)} чат и встроенные`;
    }
    return name;
  }, [heaviest, scope]);

  const last28 = data.days.slice(-28);

  return (
    <section className="st-box st-hero">
      <article>
        <span className="st-lbl">{modeLabel}</span>
        <div className="st-num">{fmtTokens(mainValue)}</div>
        <div className="st-sub">
          {mode === 'total' ? (
            data.breakdown_complete ? (
              <>
                <b>{fmtTokens(nonCache)}</b> без кэша, <b>{fmtPct(hit)}</b> из кэша
              </>
            ) : (
              <>
                <b>{fmtTokens(tok.output_total)}</b> ответ
              </>
            )
          ) : (
            <>
              <b>{fmtTokens(tok.total)}</b> всего, <b>{fmtTokens(tok.output_total)}</b> ответ
            </>
          )}
        </div>
      </article>

      <article>
        <span className="st-lbl">Серия</span>
        <div className="st-num">
          {streak.current} <span className="st-unit">{dayWord(streak.current)}</span>
        </div>
        <div className="st-streakline" aria-hidden="true">
          {last28.map((d) => {
            const active = d.parts.some((p) => p.active);
            const isToday = d.day === data.today;
            return <i key={d.day} className={`${active ? 'yes' : ''}${active && isToday ? ' last' : ''}`} />;
          })}
        </div>
        <div className="st-sub">
          {streak.active_today ? (
            <>
              <span className="st-good">Активен сегодня</span>, рекорд{'\u00A0'}
              {streak.record}
            </>
          ) : streak.current > 0 ? (
            <>
              <span className="st-warn">Поддержи сегодня</span>, рекорд{'\u00A0'}
              {streak.record}
            </>
          ) : (
            <>
              Рекорд{'\u00A0'}
              {streak.record}
            </>
          )}
        </div>
      </article>

      <article>
        <span className="st-lbl">Самая большая сессия</span>
        <div className="st-num">{heaviest ? fmtTokens(heaviest.value) : '—'}</div>
        <div className="seg st-scope" role="group" aria-label="Состав сессии">
          {SCOPE_ITEMS.map((item) => (
            <button
              key={item.id}
              type="button"
              className={scope === item.id ? 'on' : ''}
              aria-pressed={scope === item.id}
              onClick={() => onScope(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>
        <select
          className="st-scope-select"
          aria-label="Состав сессии"
          value={scope}
          onChange={(e) => onScope(e.target.value as StatsSessionScope)}
        >
          {SCOPE_ITEMS.map((item) => (
            <option key={item.id} value={item.id}>
              {item.label}
            </option>
          ))}
        </select>
        <div className="st-sub">{heavySub}</div>
      </article>
    </section>
  );
}

function SummaryStrip({ data }: { data: StatsResponse }) {
  const { streak, longest_session, tokens } = data;
  const pctActive = streak.total_days > 0 ? (100 * streak.active_days) / streak.total_days : null;
  return (
    <div className="st-summary">
      <span>
        <b>{fmtDigits(data.user_sessions)}</b>
        {sessionWord(data.user_sessions)}
      </span>
      <span>
        <b>
          {streak.active_days} из {streak.total_days}
        </b>
        дней{pctActive != null ? ` (${fmtPct(pctActive, 0)})` : ''}
      </span>
      <span>
        <b>{fmtHours(longest_session?.active_ms ?? 0)} ч</b>активной работы
      </span>
      <span>
        <b>{fmtTokens(tokens.output_total)}</b>ответ
      </span>
    </div>
  );
}

function CalendarSection({
  data,
  days,
  sessionHeat,
  onSessionHeat,
  focusDay,
  activeDay,
  phone,
  scrollRef,
  onHoverDay,
  onLeave,
  onClickDay,
}: {
  data: StatsResponse;
  days: ReturnType<typeof evaluateDay>[];
  sessionHeat: boolean;
  onSessionHeat: (v: boolean) => void;
  focusDay: string | null;
  activeDay: ReturnType<typeof evaluateDay> | null;
  phone: boolean;
  scrollRef: React.RefObject<HTMLDivElement | null>;
  onHoverDay: (el: HTMLElement, ymd: string) => void;
  onLeave: () => void;
  onClickDay: (el: HTMLElement, ymd: string) => void;
}) {
  const strip = days.length <= 30;
  const firstParsed = days[0] ? parseYmd(days[0].day) : null;
  const lead = strip || !firstParsed ? 0 : firstParsed.dow;
  const cols = strip ? Math.max(1, days.length) : Math.ceil((lead + days.length) / 7);
  const amount = (d: (typeof days)[number]) => (sessionHeat ? d.sessions : d.value);
  const cuts = useMemo(() => calendarCutoffs(days.map(amount)), [days, sessionHeat]);

  const monthHeaders: Array<{ col: number; label: string }> = [];
  let lastCol = -10;
  days.forEach((d, i) => {
    const p = parseYmd(d.day);
    if (!p) return;
    const j = lead + i;
    const col = strip ? i + 1 : Math.floor(j / 7) + 2;
    if (strip) {
      if (i % (days.length <= 7 ? 1 : 3) === 0) monthHeaders.push({ col, label: String(p.d) });
    } else if (p.d <= 7 && col - lastCol >= (data.period === 'all' ? 3 : 2) && col <= cols) {
      lastCol = col;
      monthHeaders.push({ col, label: monthShortName(p.m) });
    }
  });

  const gridStyle: CSSProperties = {
    minWidth: strip ? cols * 36 : cols * 15 + 26,
    gridTemplateColumns: `${strip ? '' : '24px '}repeat(${cols}, minmax(0, 1fr))`,
  };

  return (
    <section className="st-box">
      <div className="st-boxhead">
        <h2>Активность по дням</h2>
        <div className="seg" role="group" aria-label="Показатель календаря">
          <button
            type="button"
            className={!sessionHeat ? 'on' : ''}
            aria-pressed={!sessionHeat}
            onClick={() => onSessionHeat(false)}
          >
            Токены
          </button>
          <button
            type="button"
            className={sessionHeat ? 'on' : ''}
            aria-pressed={sessionHeat}
            onClick={() => onSessionHeat(true)}
          >
            Сессии
          </button>
        </div>
      </div>

      <div className="st-scroll" ref={scrollRef} onPointerLeave={onLeave}>
        <div className={`st-cal${strip ? ' strip' : data.period !== 'all' ? ' short' : ''}`} style={gridStyle}>
          {!strip && <span className="st-dow-corner" style={{ gridArea: '1 / 1' }} aria-hidden="true" />}
          {!strip &&
            DOW_LABELS.map((lbl, idx) => (
              <span key={idx} className="st-dow" style={{ gridArea: `${idx + 2} / 1` }}>
                {lbl}
              </span>
            ))}
          {monthHeaders.map((mh) => (
            <span key={`${mh.col}-${mh.label}`} className="st-month" style={{ gridArea: `1 / ${mh.col}` }}>
              {mh.label}
            </span>
          ))}
          {days.map((d, i) => {
            const j = lead + i;
            const col = strip ? i + 1 : Math.floor(j / 7) + 2;
            const row = strip ? 2 : (j % 7) + 2;
            const val = amount(d);
            const fill = calendarCellFill(val, d.active, cuts);
            const isToday = d.day === data.today;
            const isFocused = phone && d.day === focusDay;
            return (
              <button
                key={d.day}
                type="button"
                className={`st-cell${isToday ? ' now' : ''}${isFocused ? ' focused' : ''}`}
                style={{ gridArea: `${row} / ${col}`, ['--fill' as string]: fill }}
                aria-label={`${fmtDateFull(d.day, true)}: ${val == null ? 'нет суммы' : sessionHeat ? sessionsPhrase(val) : fmtTokens(val)}`}
                onPointerEnter={(e) => {
                  if (e.pointerType !== 'touch') onHoverDay(e.currentTarget, d.day);
                }}
                onClick={(e) => {
                  e.stopPropagation();
                  onClickDay(e.currentTarget, d.day);
                }}
              />
            );
          })}
        </div>
      </div>

      {activeDay && (
        <div className="st-day-sheet">
          <div className="st-ds-head">
            <b>{fmtDateFull(activeDay.day, true)}</b>
            <span>
              <b>{activeDay.value == null ? 'Нет суммы' : fmtTokens(activeDay.value)}</b> ·{' '}
              {sessionsPhrase(activeDay.sessions)}
            </span>
          </div>
          <div className="st-ds-parts">
            {activeDay.parts.map((p) => (
              <div key={p.harness}>
                <span>{STATS_HARNESS_NAME[p.harness]}</span>
                <span>
                  {p.value == null ? '—' : fmtTokens(p.value)}, {p.sessions} сес.
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="st-calfoot">
        <div className="st-legend">
          <span>Меньше</span>
          {CALENDAR_LEVELS.map((c) => (
            <i key={c} style={{ background: c }} />
          ))}
          <span>Больше</span>
        </div>
      </div>
    </section>
  );
}

function HoursSection({
  data,
  phone,
  onHoverHour,
  onLeave,
  onClickHour,
}: {
  data: StatsResponse;
  phone: boolean;
  onHoverHour: (el: HTMLElement, hour: number) => void;
  onLeave: () => void;
  onClickHour: (el: HTMLElement, hour: number) => void;
}) {
  const maxVal = Math.max(0, ...data.hours);
  const peak = maxVal > 0 ? data.hours.indexOf(maxVal) : -1;
  const denom = Math.max(1, maxVal);

  return (
    <section className="st-box">
      <div className="st-boxhead">
        <h2>Старты по часам</h2>
      </div>
      <div className="st-plot" onPointerLeave={onLeave}>
        {data.hours.map((cnt, hr) => {
          const isPeak = hr === peak && cnt > 0;
          return (
            <button
              key={hr}
              type="button"
              className={`st-bar${isPeak ? ' peak' : ''}`}
              aria-label={`${fmtHourLabel(hr)}: ${startsPhrase(cnt)}`}
              onPointerEnter={(e) => {
                if (e.pointerType !== 'touch') onHoverHour(e.currentTarget, hr);
              }}
              onClick={(e) => {
                e.stopPropagation();
                if (!phone) onClickHour(e.currentTarget, hr);
              }}
            >
              <i style={{ height: `${(cnt / denom) * 82}%` }} />
              {isPeak && <b style={{ bottom: '85%' }}>{cnt}</b>}
              {(hr % 3 === 0 || hr === 23) && <small>{String(hr).padStart(2, '0')}</small>}
            </button>
          );
        })}
      </div>
    </section>
  );
}

function HarnessesSection({ data, mode }: { data: StatsResponse; mode: StatsTokenMode }) {
  const denom = Math.max(1, tokenByMode(data.all_harnesses_tokens, mode));
  return (
    <section className="st-box">
      <div className="st-boxhead">
        <h2>По средам</h2>
      </div>
      <div className="st-by">
        {data.harnesses.map((item) => {
          const val = mode === 'total' || item.breakdown_complete ? tokenByMode(item.tokens, mode) : null;
          const share = val != null ? (100 * val) / denom : 0;
          const hit = item.breakdown_complete ? cacheHitPercent(item.tokens) : null;
          return (
            <article key={item.harness}>
              <div className="st-by-top">
                <b>{STATS_HARNESS_NAME[item.harness]}</b>
                <span>
                  {fmtTokens(val)}
                  <span className="st-pct">{val != null ? fmtPct(share) : '—'}</span>
                </span>
              </div>
              <div className="st-meter">
                <div
                  style={{
                    width: `${val && val > 0 ? Math.max(2, share) : 0}%`,
                    background: STATS_HARNESS_COLOR[item.harness],
                  }}
                />
              </div>
              <small>
                Кэш {fmtPct(hit)}, {sessionsPhrase(item.user_sessions)}, серия {item.streak.current} / {item.streak.record}
              </small>
            </article>
          );
        })}
      </div>
    </section>
  );
}

function RecordsSection({
  data,
  mode,
  scope,
}: {
  data: StatsResponse;
  mode: StatsTokenMode;
  scope: StatsSessionScope;
}) {
  const best = data.best_day[mode];
  const maxHour = Math.max(0, ...data.hours);
  const peakHour = maxHour > 0 ? data.hours.indexOf(maxHour) : null;
  const heaviest = data.heaviest[scope][mode];
  const longest = data.longest_session;
  const cache = data.best_cache_day;
  const streak = data.streak;

  const items: Array<[string, string, string]> = [
    ['Максимум за день', best ? fmtTokens(best.value) : '—', best ? fmtDateFull(best.day) : 'Нет сумм'],
    ['Пиковый час', peakHour != null ? fmtHourLabel(peakHour) : '—', peakHour != null ? startsPhrase(maxHour) : 'Нет стартов'],
    [
      'Рекорд серии',
      `${streak.record} ${dayWord(streak.record)}`,
      streak.record_start && streak.record_end
        ? `${fmtDateShort(streak.record_start)} – ${fmtDateShort(streak.record_end)}`
        : 'Нет активности',
    ],
    [
      'Крупнейшая сессия',
      heaviest ? fmtTokens(heaviest.value) : '—',
      heaviest ? `${STATS_HARNESS_NAME[heaviest.harness]}, ${scope === 'tree' ? 'дерево QED' : 'один чат'}` : 'Нет данных',
    ],
    [
      'Дольше всех в работе',
      longest ? `${fmtHours(longest.active_ms)} ч` : '—',
      longest ? `${STATS_HARNESS_NAME[longest.harness]}, паузы до 15 мин` : 'Нет данных',
    ],
    ['Лучший кэш за день', cache ? fmtPct(cache.hit_pct) : '—', cache ? fmtDateFull(cache.day) : 'Нет разбивки'],
  ];

  return (
    <section>
      <div className="st-boxhead">
        <h2>Рекорды</h2>
      </div>
      <div className="st-box st-records">
        {items.map(([label, val, sub]) => (
          <article key={label}>
            <span className="st-lbl">{label}</span>
            <strong>{val}</strong>
            <small>{sub}</small>
          </article>
        ))}
      </div>
    </section>
  );
}

function DayTooltip({ day }: { day: ReturnType<typeof evaluateDay> | null }) {
  if (!day) return null;
  return (
    <>
      <b>{fmtDateFull(day.day, true)}</b>
      <div className="st-between">
        <b>{day.value == null ? 'Нет суммы' : fmtTokens(day.value)}</b>
        <span>{sessionsPhrase(day.sessions)}</span>
      </div>
      <hr />
      {day.parts.map((p) => (
        <div className="st-between" key={p.harness}>
          <span>{STATS_HARNESS_NAME[p.harness]}</span>
          <span>
            {p.value == null ? '—' : fmtTokens(p.value)}, {p.sessions} сес.
          </span>
        </div>
      ))}
    </>
  );
}

function HourTooltip({ hour, data }: { hour: number; data: StatsResponse }) {
  return (
    <>
      <b>
        {fmtHourLabel(hour)} – {fmtHourLabel(hour + 1)}
      </b>
      <div className="st-between">
        <span>Стартов</span>
        <b>{data.hours[hour] ?? 0}</b>
      </div>
      <hr />
      {data.harnesses.map((h) => (
        <div className="st-between" key={h.harness}>
          <span>{STATS_HARNESS_NAME[h.harness]}</span>
          <b>{h.hours[hour] ?? 0}</b>
        </div>
      ))}
    </>
  );
}
