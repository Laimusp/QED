import { useEffect, useRef, useState, type ReactNode, type Ref } from 'react';
import { AGENT_KINDS, LIMIT_SLEEP_AT, type AgentKind, type LimitSleep, type LimitWindow, type LimitsResponse } from '@shared/api';
import { HELPER_LABEL, LIMITS_PROBLEM_LABEL } from '@shared/labels';
import { IcArrowLeft, IcGauge, IcHarness, IcRetry, IcSettings, IcStale, IcStats } from '../icons2';
import { refreshHelperLimits } from '../helpers';
import { refreshLimits } from '../limits';
import { effectiveHeaderLimitAgent, headerLimitAgent, wantedLimitAgents } from '../lib/agent';
import { filterVisibleHelperLimits, helperAsMainLimits, helperTitle, otherModelLimits } from '../lib/helpers';
import {
  NOT_STARTED_TEXT,
  blockTimeText,
  compactWindows,
  displayWindowLabel,
  exhaustedText,
  filterVisibleWindows,
  headerCompactWindows,
  isAgentHidden,
  limitHitText,
  limitLevel,
  limitsVisibilityOf,
  paceText,
  pctText,
  resetText,
  shownUsed,
  updatedText,
  windowKey,
  worstLevel,
  type LimitsVisibility,
} from '../lib/limits';
import { PHONE_QUERY } from '../lib/mobile';
import { sleepLine, sleepOrder, sleepThresholdCardLine } from '../lib/sleep';
import { parseIso } from '../lib/time';
import { useCanSettings } from '../remote/RemoteSection';
import { setStatsOpen, useStore } from '../store';
import { AccountQuickSwitcher } from './AccountQuickSwitcher';
import { HelperLimitsSections, useHelperLimitsShown } from './HelperLimits';
import { wakeAgents } from './LimitSleep';
import { LimitBar as Bar, useCardDismiss as useDismiss, useCardPlacement, useClock as useNow } from './LimitBar';
import { LimitsCustomize } from './LimitsCustomize';
import { useMedia } from './useMedia';

/** Data older than this reads as stale even without a reported problem (the poll is once a minute). */
const STALE_MS = 5 * 60_000;
const DOWN_TEXT = 'сервер QED не отвечает — покажу свежие цифры, когда он вернётся';
/** Whose limits the main gauge shows by default: Claude's subscription (the board's main agent unless the settings say Codex). */
const CLAUDE_WHO = 'Claude';
const ALL_HIDDEN_LABEL = 'Лимиты скрыты — нажми, чтобы настроить';

/** Numbers that may be old: a reported problem, a stop on the limit after them, no read for 5 minutes, or the board lost its server. */
export function limitsStale(limits: LimitsResponse, down: boolean, now: number): boolean {
  const fetched = parseIso(limits.fetched_at);
  return down || !!limits.problem || !!limits.limit_hit || (fetched != null && now - fetched > STALE_MS);
}

/** A session stopped on the limit after the numbers were read (T-100) — known while the board has its server. */
export function limitHit(limits: LimitsResponse, down: boolean): boolean {
  return !down && !!limits.limit_hit;
}

/**
 * The line above the windows: the board lost its server; a session stopped on the limit (`limitHitText`, with why
 * the numbers are old) — it goes first, the limit is the news; else why the last read failed. '' — fresh numbers.
 */
export function limitsProblemText(limits: LimitsResponse, down: boolean, now: number): string {
  if (down) return DOWN_TEXT;
  const problem = limits.problem ? LIMITS_PROBLEM_LABEL[limits.problem] : '';
  return limitHitText(limits, now, problem) || problem;
}

/** The reset line of a window: a window not started yet counts from the first message of the agent whose limits these are. */
function resetLine(w: LimitWindow, now: number, fetchedAt: string | null, who: string): string {
  const t = resetText(w, now, fetchedAt);
  return t === NOT_STARTED_TEXT && who !== CLAUDE_WHO ? `отсчёт начнётся с первого сообщения ${who}` : t;
}

/** Hover text: «Лимиты Claude, израсходовано:», a line per window (with the forecast when it runs out), the problem last. */
function tooltip(
  windows: LimitWindow[],
  fetchedAt: string | null,
  problem: string,
  stale: boolean,
  now: number,
  hit = false,
  who = CLAUDE_WHO,
  allWindowsHidden = false,
): string {
  if (!windows.length) {
    if (allWindowsHidden) return `Лимиты ${who}: все окна скрыты`;
    return problem ? `Лимиты ${who}: ${problem}` : `Лимиты ${who}: нет данных`;
  }
  const lines = [`Лимиты ${who}, израсходовано:`];
  for (const w of windows) {
    const label = displayWindowLabel(w);
    const used = shownUsed(w, now, fetchedAt);
    if (used == null) {
      lines.push(`${label} — ${resetLine(w, now, fetchedAt, who)}`);
      continue;
    }
    const pace = stale ? null : paceText(w, now);
    lines.push(`${label} — ${pctText(used)}, ${resetLine(w, now, fetchedAt, who)}${pace?.level === 'warn' ? `; ${pace.text}` : ''}`);
  }
  if (problem) lines.push(hit ? problem : `цифры не свежие: ${problem}`);
  return lines.join('\n');
}

/** Whose limits a block shows (T-241): the board's main agent — Claude's subscription, Codex's login, or Antigravity. */
export interface LimitsWho {
  /** leading agent key for the brand mark and header pin selection (T-364, T-416) */
  agent?: AgentKind;
  /** «Claude», «Codex» — in «Лимиты Codex» and the reset lines; absent — Claude */
  who?: string;
  /** «Лимиты Codex · Plus» — the head of the card with the plan; absent — the name alone */
  title?: string;
  /** «Claude · Max», «Codex · Plus» — the model's own section heading inside a combined multi-model card (T-277) */
  modelTitle?: string;
  /** why the numbers are old in the words of their source (a model's own problems); absent — Claude's (`limitsProblemText`) */
  problemText?: string;
}

/** Resolves the harness brand mark from explicit `agent` or fallback display name `who` (for showcase/tests). */
function harnessOf(agent: AgentKind | undefined, who: string): AgentKind {
  if (agent) return agent;
  const low = who.toLowerCase();
  if (low.includes('codex')) return 'codex';
  if (low.includes('antigravity')) return 'antigravity';
  return 'claude';
}

export interface LimitsCardProps extends LimitsWho {
  /** Leading agent for the expanded-card account switcher (T-418); never alters the compact header button. */
  agent?: AgentKind;
  /** Optional callback to dismiss the card when navigating to Settings → Аккаунты. */
  onCloseCard?: () => void;
  limits: LimitsResponse;
  down: boolean;
  now: number;
  /** open upwards (more room above the block than below) */
  up?: boolean;
  /** the room on that side; longer cards scroll */
  maxHeight?: number;
  onRefresh?: () => Promise<void>;
  /** under the main agent's windows: the other models of the phone's card (T-072) */
  children?: ReactNode;
  /** the main agent's sessions sleep at its limit (T-101, T-232): the line with «Разбудить» first */
  sleep?: LimitSleep | null;
  onWake?: () => Promise<unknown>;
  /** the other agents' sessions sleep at their own limits (T-232, T-241, T-252): their lines with «Разбудить» after the first */
  otherSleeps?: readonly OtherSleep[];
  /** T-364: in-place customization mode inside the card */
  customizing?: boolean;
  onCustomize?: () => void;
  onBack?: () => void;
  customizeBody?: ReactNode;
  /** T-364: every known agent is hidden by user settings */
  allHidden?: boolean;
  /** T-364: this agent has live windows, but every single one of them is hidden */
  emptyWindowsHidden?: boolean;
  /** T-401: fixed bottom footer below the scrollable body (stats entry on phone & narrow windows) */
  footer?: ReactNode;
}

/** Another agent's sleep at its own limit and its «Разбудить» (T-252: with three agents there may be two). */
export interface OtherSleep {
  sleep: LimitSleep;
  onWake: () => Promise<unknown>;
}

/** A line of a sleep at the limit in the card: «Агенты спят до 18:20: лимит на 5 часов — 99 %» and «Разбудить». */
function SleepLine({ sleep, now, onWake }: { sleep: LimitSleep; now: number; onWake?: () => Promise<unknown> }) {
  const [waking, setWaking] = useState(false);
  return (
    <div className="lc-sleep">
      <span>{sleepLine(sleep, now)}</span>
      <button
        className="btn sm"
        disabled={waking || !onWake}
        onClick={async () => {
          if (!onWake) return;
          setWaking(true);
          try {
            await onWake();
          } finally {
            setWaking(false);
          }
        }}
      >
        {waking ? 'Бужу…' : 'Разбудить'}
      </button>
    </div>
  );
}

/**
 * The detailed card: fixed header (`.lc-head`) and scrollable body (`.lc-body`, T-364) with every visible window,
 * big bar, reset time and pace verdict; «Настроить» switches the card in place to customize mode. Active limit sleep
 * lines stay visible in every mode.
 */
export function LimitsCard({
  onCloseCard,
  limits,
  down,
  now,
  up,
  maxHeight,
  onRefresh,
  children,
  sleep,
  onWake,
  otherSleeps = [],
  agent,
  who = CLAUDE_WHO,
  title,
  modelTitle,
  problemText,
  customizing = false,
  onCustomize,
  onBack,
  customizeBody,
  allHidden = false,
  emptyWindowsHidden = false,
  footer,
}: LimitsCardProps) {
  const [busy, setBusy] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
  }, [customizing]);
  const harness = harnessOf(agent, who);
  const updated = updatedText(limits.fetched_at, now);
  const problem = problemText ?? limitsProblemText(limits, down, now);
  const stale = limitsStale(limits, down, now);
  const grouped = Boolean(children);
  const sectionTitle = modelTitle ?? (title?.replace(/^Лимиты\s+/, '') || who);
  const head = allHidden ? 'Лимиты' : grouped ? 'Лимиты' : (title ?? `Лимиты ${who}`);
  const aria = customizing ? 'Настройка лимитов' : allHidden || grouped ? 'Лимиты' : `Лимиты ${who}`;
  const switcherEl = <AccountQuickSwitcher agent={harness} onCloseCard={onCloseCard} />;
  const thresholdEl = !sleep && limits.sleep_threshold && (
    <div className={`lc-threshold${limits.sleep_threshold.at < LIMIT_SLEEP_AT ? ' active' : ''}`}>
      {sleepThresholdCardLine(limits.sleep_threshold)}
    </div>
  );
  const problemEl = problem && <div className={`lc-problem${limitHit(limits, down) ? ' hit' : ''}`}>{problem}</div>;
  const renderWindow = (w: LimitWindow, rowClass: 'lc-row' | 'hl-win') => {
    const used = shownUsed(w, now, limits.fetched_at);
    // a forecast from old numbers would be a guess presented as a fact: only for fresh ones
    const pace = stale ? null : paceText(w, now);
    return (
      <div className={`${rowClass} ${limitLevel(used ?? 0)}${used == null ? ' passed' : ''}`} key={windowKey(w)}>
        <div className="lc-line">
          <span className="lc-k">{displayWindowLabel(w)}</span>
          <span className="lc-v">{used == null ? '—' : pctText(used)}</span>
        </div>
        <Bar used={used} big />
        {used != null && used >= 100 ? <div className="lc-out">{exhaustedText(w, now)}</div> : <div className="lc-sub">{resetLine(w, now, limits.fetched_at, who)}</div>}
        {pace && <div className={`lc-pace ${pace.level}`}>{pace.text}</div>}
      </div>
    );
  };
  const sleepEls = (
    <>
      {sleep && <SleepLine sleep={sleep} now={now} onWake={onWake} />}
      {otherSleeps.map((o) => (
        <SleepLine key={`${o.sleep.agent ?? 'claude'}:${o.sleep.since}`} sleep={o.sleep} now={now} onWake={o.onWake} />
      ))}
    </>
  );

  return (
    <div
      className={`menu limits-card${up ? ' up' : ''}${grouped && !customizing && !allHidden ? ' grouped' : ''}${customizing ? ' customizing' : ''}`}
      role="dialog"
      aria-label={aria}
      style={maxHeight ? { maxHeight } : undefined}
    >
      <div className="lc-head">
        <span className="lc-title">
          {!customizing && !allHidden && !grouped ? (
            <>
              <IcHarness agent={harness} size={16} />
              <span>{head}</span>
            </>
          ) : customizing ? (
            'Настройка лимитов'
          ) : (
            head
          )}
        </span>
        {customizing ? (
          onBack && (
            <button type="button" className="btn ghost sm lc-back" onClick={onBack} title="Вернуться к лимитам">
              <IcArrowLeft size={16} /> Назад
            </button>
          )
        ) : (
          <div className="lc-head-actions">
            {onCustomize && (
              <button
                type="button"
                className="btn icon ghost sm"
                title="Настроить отображение лимитов"
                aria-label="Настроить лимиты"
                onClick={onCustomize}
              >
                <IcSettings size={16} />
              </button>
            )}
            {!allHidden && (
              <button
                type="button"
                className="btn icon ghost sm"
                disabled={busy || !onRefresh}
                title={busy ? 'Обновляю…' : 'Обновить сейчас'}
                aria-label="Обновить лимиты"
                onClick={async () => {
                  if (!onRefresh) return;
                  setBusy(true);
                  try {
                    await onRefresh();
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                <IcRetry size={16} />
              </button>
            )}
          </div>
        )}
      </div>
      <div className="lc-body" ref={bodyRef}>
        {sleepEls}
        {customizing && customizeBody ? (
          customizeBody
        ) : allHidden ? (
          <div className="lc-empty-card">
            <p className="lc-empty">Все лимиты скрыты</p>
            {onCustomize ? (
              <button type="button" className="btn sm" onClick={onCustomize}>
                Настроить отображение
              </button>
            ) : (
              <p className="lc-empty-sub">Открой настройки на компьютере, чтобы вернуть показ</p>
            )}
          </div>
        ) : (
          <>
            {grouped ? (
              <div className="lc-caption">сколько израсходовано</div>
            ) : (
              (limits.windows.length > 0 || updated) && (
                <div className="lc-caption">
                  {limits.windows.length ? (updated ? `сколько израсходовано · ${updated}` : 'сколько израсходовано') : updated}
                </div>
              )
            )}
            {grouped ? (
              <div className="hl-sections">
                <section className={`hl-model${stale ? ' stale' : ''}`} aria-label={sectionTitle}>
                  <div className="hl-model-head">
                    <span className="hl-model-title">
                      <IcHarness agent={harness} size={16} />
                      <span>{sectionTitle}</span>
                    </span>
                    {updated && <span className="hl-model-when">{updated}</span>}
                  </div>
                  {switcherEl}
                  {thresholdEl}
                  {problemEl}
                  {limits.windows.length > 0 ? (
                    limits.windows.map((w) => renderWindow(w, 'hl-win'))
                  ) : emptyWindowsHidden ? (
                    <div className="lc-empty">Все окна скрыты</div>
                  ) : null}
                </section>
                {children}
              </div>
            ) : (
              <>
                {switcherEl}
                {thresholdEl}
                {problemEl}
                {limits.windows.length > 0 ? (
                  limits.windows.map((w) => renderWindow(w, 'lc-row'))
                ) : emptyWindowsHidden ? (
                  <div className="lc-empty">Все окна скрыты</div>
                ) : null}
              </>
            )}
          </>
        )}
      </div>
      {!customizing && footer && <div className="lc-foot">{footer}</div>}
    </div>
  );
}

export interface LimitsViewProps extends LimitsWho {
  limits: LimitsResponse;
  down: boolean;
  now: number;
  visibility?: LimitsVisibility;
  /** total windows before visibility filtering, to distinguish «окна скрыты» from «нет данных» */
  allWindowsCount?: number;
  /** the main agent's sessions sleep at its limit (T-101): the gauge of a spent window first, the card's line */
  sleep?: LimitSleep | null;
  onWake?: () => Promise<unknown>;
  /** the other agents' sessions sleep at their limits (T-232, T-252): the card's lines and the tooltip; the gauge stays the main agent's */
  otherSleeps?: readonly OtherSleep[];
  open?: boolean;
  up?: boolean;
  maxHeight?: number;
  onToggle?: () => void;
  onCloseCard?: () => void;
  onRefresh?: () => Promise<void>;
  wrapRef?: Ref<HTMLDivElement>;
  customizing?: boolean;
  onCustomize?: () => void;
  onBack?: () => void;
  customizeBody?: ReactNode;
}

/**
 * The compact block «5 ч ▬ 34 % · неделя ▬ 12 %» in the header (+ the card when `open`). Pure: the showcase
 * renders it with fixed data. Low windows add «сброс 13:44»; pinned windows override smart selection.
 */
export function LimitsView({
  limits,
  down,
  now,
  agent,
  visibility,
  allWindowsCount = 0,
  open = false,
  up = false,
  maxHeight,
  onToggle,
  onCloseCard,
  onRefresh,
  wrapRef,
  sleep,
  onWake,
  otherSleeps = [],
  who = CLAUDE_WHO,
  title,
  problemText,
  customizing,
  onCustomize,
  onBack,
  customizeBody,
}: LimitsViewProps) {
  const harness = harnessOf(agent, who);
  const shown =
    agent && visibility
      ? headerCompactWindows(agent, limits.windows, visibility, now, limits.fetched_at)
      : compactWindows(limits.windows, now, limits.fetched_at);
  const allWindowsHidden = allWindowsCount > 0 && limits.windows.length === 0;
  const stale = limitsStale(limits, down, now);
  const problem = problemText ?? limitsProblemText(limits, down, now);
  const hit = limitHit(limits, down);
  const hover = [
    ...[sleep, ...otherSleeps.map((o) => o.sleep)].filter((x): x is LimitSleep => !!x).map((x) => sleepLine(x, now)),
    tooltip(shown, limits.fetched_at, problem, stale, now, hit, who, allWindowsHidden),
  ].join('\n');
  return (
    <div className={`menu-wrap limits${stale ? ' stale' : ''}`} ref={wrapRef}>
      <button className="limits-btn" onClick={onToggle} aria-expanded={open} aria-haspopup="dialog" aria-label={`Лимиты ${who}`} title={hover}>
        {/* a stop on the limit after the numbers (T-100), the agents asleep at it (T-101): the gauge at the colour of a spent window instead of «old» */}
        {hit || sleep ? <IcGauge size={16} className="st-err" /> : stale && shown.length > 0 && <IcStale size={16} className="st-warn" />}
        <span className="lim-who" data-agent={harness}>
          <IcHarness agent={harness} size={16} />
        </span>
        {shown.length === 0 ? (
          <span className="lim-none">
            {allWindowsHidden ? 'окна скрыты' : limits.problem === 'no-login' ? 'лимиты: нет входа' : 'лимиты: нет данных'}
          </span>
        ) : (
          shown.map((w) => {
            const used = shownUsed(w, now, limits.fetched_at);
            const level = limitLevel(used ?? 0);
            const until = used != null && level !== 'ok' ? blockTimeText(w, now, !stale) : '';
            return (
              <span className={`lim ${level}${used == null ? ' passed' : ''}`} key={windowKey(w)}>
                <span className="k">{displayWindowLabel(w, true)}</span>
                <Bar used={used} />
                <span className="v">{used == null ? '—' : pctText(used)}</span>
                {until && <span className="until">{until}</span>}
              </span>
            );
          })
        )}
      </button>
      {open && (
        <LimitsCard
          onCloseCard={onCloseCard}
          limits={limits}
          down={down}
          now={now}
          up={up}
          maxHeight={maxHeight}
          onRefresh={onRefresh}
          sleep={sleep}
          onWake={onWake}
          otherSleeps={otherSleeps}
          agent={harness}
          who={who}
          title={title}
          problemText={problemText}
          customizing={customizing}
          onCustomize={onCustomize}
          onBack={onBack}
          customizeBody={customizeBody}
          emptyWindowsHidden={allWindowsHidden}
        />
      )}
    </div>
  );
}

/** The raw preferred agent for the header limits block before visibility hiding (T-261). */
export function useHeaderLimitAgent(): AgentKind {
  const phone = useMedia(PHONE_QUERY);
  return useStore((s) =>
    headerLimitAgent({
      settings: s.settings,
      sessions: s.sessions,
      tasks: s.tasks,
      selected: s.selected,
      view: s.view,
      dock: s.dock,
      phone,
    }),
  );
}

/** Agents currently available for display in the header limits block (T-364). */
function useAvailableLimitAgents(): AgentKind[] {
  const preferred = useHeaderLimitAgent();
  const limits = useStore((s) => s.limits);
  const models = useHelperLimitsShown();
  const wantedKey = useStore((s) => [...wantedLimitAgents(s)].sort().join(','));
  const available: AgentKind[] = [];
  const add = (a: AgentKind) => {
    if (!available.includes(a)) available.push(a);
  };
  if (limits || models.list.some((l) => l.id === 'claude')) add('claude');
  for (const l of models.list) add(l.id);
  // Before the first helper-limits fetch completes, keep a non-Claude preferred agent available as before.
  if (preferred !== 'claude') add(preferred);
  if (available.length > 0) {
    for (const a of wantedKey.split(',').filter(Boolean) as AgentKind[]) {
      if (a !== 'claude' || limits || models.list.some((l) => l.id === 'claude')) add(a);
    }
  }
  return available;
}

/** Effective leading agent for header limits after applying `limits_hidden_agents` (T-364); null when all are hidden. */
export function useEffectiveHeaderLimitAgent(): AgentKind | null {
  const phone = useMedia(PHONE_QUERY);
  const available = useAvailableLimitAgents();
  return useStore((s) =>
    effectiveHeaderLimitAgent(
      {
        settings: s.settings,
        sessions: s.sessions,
        tasks: s.tasks,
        selected: s.selected,
        view: s.view,
        dock: s.dock,
        phone,
      },
      available,
    ),
  );
}

type MainLimitsResult =
  | ({
      allHidden: false;
      agent: AgentKind;
      visibility: LimitsVisibility;
      allWindowsCount: number;
      limits: LimitsResponse;
      down: boolean;
      sleep: LimitSleep | null;
      onWake: () => Promise<unknown>;
      otherSleeps: OtherSleep[];
      refresh: () => Promise<void>;
    } & LimitsWho)
  | {
      allHidden: true;
      visibility: LimitsVisibility;
      sleep: LimitSleep | null;
      onWake?: () => Promise<unknown>;
      otherSleeps: OtherSleep[];
    };

/**
 * What the main gauge shows (T-241, T-252, T-261, T-364): effective visible leading agent (falling back when hidden),
 * with its windows filtered by `limits_hidden_windows`, or `allHidden: true` when every agent is hidden. Active sleeps
 * across all agents stay visible regardless of display hiding.
 */
function useMainLimits(): MainLimitsResult | null {
  const preferred = useHeaderLimitAgent();
  const available = useAvailableLimitAgents();
  const shown = useEffectiveHeaderLimitAgent();
  const settings = useStore((s) => s.settings);
  const limits = useStore((s) => s.limits);
  const down = useStore((s) => s.limitsDown);
  const claudeSleep = useStore((s) => s.limitSleep);
  const codexSleep = useStore((s) => s.codexLimitSleep);
  const agySleep = useStore((s) => s.agyLimitSleep);
  const models = useHelperLimitsShown();
  const now = Date.now();
  const visibility = limitsVisibilityOf(settings);
  const sleeps: Record<AgentKind, LimitSleep | null> = { claude: claudeSleep, codex: codexSleep, antigravity: agySleep };

  if (!shown) {
    const explicitlyHidden =
      (visibility.hiddenAgents.length > 0 && available.length > 0) ||
      AGENT_KINDS.every((a) => isAgentHidden(a, visibility));
    if (!explicitlyHidden) return null;
    const ordered = sleepOrder(preferred).flatMap((a) => {
      const sleep = sleeps[a];
      return sleep ? [{ sleep, onWake: () => wakeAgents(a) }] : [];
    });
    const [first, ...rest] = ordered;
    return {
      allHidden: true,
      visibility,
      sleep: first?.sleep ?? null,
      onWake: first?.onWake,
      otherSleeps: rest,
    };
  }

  const otherSleeps = sleepOrder(shown)
    .slice(1)
    .flatMap((a) => {
      const sleep = sleeps[a];
      return sleep ? [{ sleep, onWake: () => wakeAgents(a) }] : [];
    });
  const own = { sleep: sleeps[shown], onWake: () => wakeAgents(shown), otherSleeps };

  if (shown !== 'claude') {
    const v = helperAsMainLimits(
      models.list.find((l) => l.id === shown),
      models.down,
      now,
      shown,
    );
    const filtered = filterVisibleWindows(shown, v.limits.windows, visibility);
    const label = helperTitle(shown, models.plans.get(shown));
    return {
      allHidden: false,
      agent: shown,
      visibility,
      allWindowsCount: v.limits.windows.length,
      limits: { ...v.limits, windows: filtered },
      down: models.down,
      problemText: v.problem,
      who: HELPER_LABEL[shown],
      title: `Лимиты ${label}`,
      modelTitle: label,
      ...own,
      refresh: () => refreshHelperLimits(true),
    };
  }
  if (!limits) {
    const claudeHelper = models.list.find((l) => l.id === 'claude');
    if (!claudeHelper) return null;
    const v = helperAsMainLimits(claudeHelper, models.down, now, 'claude');
    const filtered = filterVisibleWindows('claude', v.limits.windows, visibility);
    return {
      allHidden: false,
      agent: 'claude',
      visibility,
      allWindowsCount: v.limits.windows.length,
      limits: { ...v.limits, windows: filtered },
      down: models.down,
      problemText: v.problem,
      modelTitle: helperTitle('claude', models.plans.get('claude')),
      ...own,
      refresh: () => refreshHelperLimits(true),
    };
  }
  const filtered = filterVisibleWindows('claude', limits.windows, visibility);
  return {
    allHidden: false,
    agent: 'claude',
    visibility,
    allWindowsCount: limits.windows.length,
    limits: { ...limits, windows: filtered },
    down,
    modelTitle: helperTitle('claude', models.plans.get('claude')),
    ...own,
    refresh: () => refreshLimits(true),
  };
}

/**
 * The main agent's limits in the header of a wide window (T-108, T-241, T-364): stays on screen on the board,
 * the graph and «Сессии». When every agent is hidden, keeps a quiet gauge button to open customization and restore.
 */
export function Limits() {
  const m = useMainLimits();
  const canSettings = useCanSettings();
  const now = useNow();
  const [open, setOpen] = useState(false);
  const [customizing, setCustomizing] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const place = useCardPlacement(open, wrap, true);
  useDismiss(open, setOpen, wrap, false);
  useEffect(() => {
    if (!open || !canSettings) setCustomizing(false);
  }, [open, canSettings]);
  if (!m) return null;

  const toggle = () => {
    place.measure();
    setOpen((v) => {
      const next = !v;
      if (next) {
        if (m.allHidden && canSettings) setCustomizing(true);
        if (!m.allHidden && m.who === CLAUDE_WHO) void refreshLimits(false);
      }
      return next;
    });
  };

  if (m.allHidden) {
    const activeSleeps = [m.sleep, ...m.otherSleeps.map((o) => o.sleep)].filter((x): x is LimitSleep => !!x);
    const title = [...activeSleeps.map((s) => sleepLine(s, now)), ALL_HIDDEN_LABEL].join('\n');
    return (
      <div className="menu-wrap limits limits-all-hidden" ref={wrap}>
        <button
          type="button"
          className="hl-gauge limits-hidden-btn"
          onClick={toggle}
          aria-expanded={open}
          aria-haspopup="dialog"
          aria-label={ALL_HIDDEN_LABEL}
          title={title}
        >
          <IcGauge size={16} className={activeSleeps.length ? 'st-err' : 'lc-muted-ic'} />
        </button>
        {open && (
          <LimitsCard
            limits={{ windows: [], fetched_at: null }}
            down={false}
            now={now}
            up={place.up}
            maxHeight={place.maxHeight}
            sleep={m.sleep}
            onWake={m.onWake}
            otherSleeps={m.otherSleeps}
            allHidden
            customizing={customizing && canSettings}
            onCustomize={canSettings ? () => setCustomizing(true) : undefined}
            onBack={canSettings ? () => setOpen(false) : undefined}
            customizeBody={<LimitsCustomize />}
          />
        )}
      </div>
    );
  }

  return (
    <LimitsView
      limits={m.limits}
      down={m.down}
      now={now}
      agent={m.agent}
      visibility={m.visibility}
      allWindowsCount={m.allWindowsCount}
      open={open}
      up={place.up}
      maxHeight={place.maxHeight}
      onToggle={toggle}
      onCloseCard={() => setOpen(false)}
      onRefresh={m.refresh}
      wrapRef={wrap}
      sleep={m.sleep}
      onWake={m.onWake}
      otherSleeps={m.otherSleeps}
      who={m.who}
      title={m.title}
      problemText={m.problemText}
      customizing={customizing && canSettings}
      onCustomize={canSettings ? () => setCustomizing(true) : undefined}
      onBack={() => setCustomizing(false)}
      customizeBody={<LimitsCustomize />}
    />
  );
}

export interface LimitsMiniViewProps extends LimitsWho {
  agent?: AgentKind;
  limits: LimitsResponse;
  down: boolean;
  now: number;
  open?: boolean;
  up?: boolean;
  maxHeight?: number;
  allWindowsCount?: number;
  onToggle?: () => void;
  onCloseCard?: () => void;
  onRefresh?: () => Promise<void>;
  wrapRef?: Ref<HTMLDivElement>;
  /** the other models' sections under the main agent's windows (T-072): the phone has no gauge of their own for them */
  helpers?: ReactNode;
  /** the main agent's sessions sleep at its limit (T-101) */
  sleep?: LimitSleep | null;
  onWake?: () => Promise<unknown>;
  /** the other agents' sessions sleep at their own limits (T-232, T-252) */
  otherSleeps?: readonly OtherSleep[];
  customizing?: boolean;
  onCustomize?: () => void;
  onBack?: () => void;
  customizeBody?: ReactNode;
  allHidden?: boolean;
  footer?: ReactNode;
}

/**
 * The phone & MacBook (<= 1599 px) limits button (T-057, T-364): a gauge button of 36 in the header — colour
 * reflects only visible windows of the leading visible agent (or red when any agent sleeps) — and a scrollable card
 * with fixed header below it.
 */
export function LimitsMiniView({
  limits,
  down,
  now,
  open = false,
  up = false,
  maxHeight,
  allWindowsCount = 0,
  onToggle,
  onCloseCard,
  onRefresh,
  wrapRef,
  helpers,
  sleep,
  onWake,
  otherSleeps = [],
  agent,
  who = CLAUDE_WHO,
  title,
  modelTitle,
  problemText,
  customizing,
  onCustomize,
  onBack,
  customizeBody,
  allHidden = false,
  footer,
}: LimitsMiniViewProps) {
  const stale = limitsStale(limits, down, now);
  const hit = limitHit(limits, down);
  const activeSleeps = [sleep, ...otherSleeps.map((o) => o.sleep)].filter((x): x is LimitSleep => !!x);
  // old numbers stay quiet here, as the grey bars of the PC's block; a stop on the limit or sleep turns red
  const level = allHidden
    ? activeSleeps.length > 0
      ? 'err'
      : 'ok'
    : hit || sleep
      ? 'err'
      : stale
        ? 'ok'
        : worstLevel(limits.windows, now, limits.fetched_at);
  const problem = problemText ?? limitsProblemText(limits, down, now);
  const allWindowsHidden = allWindowsCount > 0 && limits.windows.length === 0;
  const hover = allHidden
    ? [...activeSleeps.map((s) => sleepLine(s, now)), ALL_HIDDEN_LABEL].join('\n')
    : tooltip(compactWindows(limits.windows, now, limits.fetched_at), limits.fetched_at, problem, stale, now, hit, who, allWindowsHidden);
  return (
    <div className={`menu-wrap limits limits-mini${stale && !allHidden ? ' stale' : ''}${allHidden ? ' limits-all-hidden' : ''}`} ref={wrapRef}>
      <button
        type="button"
        className={`btn icon ghost${allHidden ? ' limits-hidden-btn' : ''}`}
        onClick={onToggle}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={allHidden ? ALL_HIDDEN_LABEL : `Лимиты ${who}`}
        title={hover}
      >
        <IcGauge className={level !== 'ok' ? `st-${level}` : allHidden ? 'lc-muted-ic' : undefined} />
      </button>
      {open && (
        <LimitsCard
          onCloseCard={onCloseCard}
          limits={limits}
          down={down}
          now={now}
          up={up}
          maxHeight={maxHeight}
          onRefresh={onRefresh}
          sleep={sleep}
          onWake={onWake}
          otherSleeps={otherSleeps}
          agent={agent}
          who={who}
          title={title}
          modelTitle={modelTitle}
          problemText={problemText}
          customizing={customizing}
          onCustomize={onCustomize}
          onBack={onBack}
          customizeBody={customizeBody}
          allHidden={allHidden}
          emptyWindowsHidden={allWindowsHidden}
          footer={footer}
        >
          {helpers}
        </LimitsCard>
      )}
    </div>
  );
}

/**
 * The limits in the narrow-desktop (MacBook 768–1599 px) and phone header: computes `maxHeight` dynamically on MacBook
 * (reacting to window resize) and lets `mobile.css` handle full-width viewport bounds on phone, so the combined card
 * always fits with a fixed header and smooth body scroll.
 */
export function LimitsMini() {
  const m = useMainLimits();
  const canSettings = useCanSettings();
  const phone = useMedia(PHONE_QUERY);
  const now = useNow();
  const [open, setOpen] = useState(false);
  const [customizing, setCustomizing] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const place = useCardPlacement(open, wrap, !phone);
  const models = useHelperLimitsShown();
  const statsSummary = useStore((s) => s.statsSummary);
  const statsOpen = useStore((s) => s.statsOpen);
  useDismiss(open, setOpen, wrap, false);
  useEffect(() => {
    if (!open || !canSettings) setCustomizing(false);
  }, [open, canSettings]);
  if (!m) return null;

  const streak = statsSummary?.streak_current ?? 0;
  const statsFooter = (
    <button
      type="button"
      className={`lc-stats-btn${statsOpen ? ' on' : ''}`}
      onClick={() => {
        setOpen(false);
        setStatsOpen(true);
      }}
    >
      <span className="lc-stats-left">
        <IcStats size={16} />
        <span>Статистика</span>
      </span>
      {streak > 0 && <span className="lc-stats-streak">{streak} дн.</span>}
    </button>
  );

  const toggle = () => {
    place.measure();
    setOpen((v) => {
      const next = !v;
      if (next && m.allHidden && canSettings) setCustomizing(true);
      return next;
    });
  };

  if (m.allHidden) {
    return (
      <LimitsMiniView
        limits={{ windows: [], fetched_at: null }}
        down={false}
        now={now}
        open={open}
        up={place.up}
        maxHeight={place.maxHeight}
        onToggle={toggle}
        wrapRef={wrap}
        sleep={m.sleep}
        onWake={m.onWake}
        otherSleeps={m.otherSleeps}
        allHidden
        customizing={customizing && canSettings}
        onCustomize={canSettings ? () => setCustomizing(true) : undefined}
        onBack={canSettings ? () => setOpen(false) : undefined}
        customizeBody={<LimitsCustomize />}
        footer={phone ? statsFooter : undefined}
      />
    );
  }

  const others = filterVisibleHelperLimits(otherModelLimits(models.list, m.agent), m.visibility);
  return (
    <LimitsMiniView
      onCloseCard={() => setOpen(false)}
      limits={m.limits}
      down={m.down}
      now={now}
      open={open}
      up={place.up}
      maxHeight={place.maxHeight}
      allWindowsCount={m.allWindowsCount}
      onToggle={toggle}
      onRefresh={() => Promise.all([m.refresh(), ...(others.length && m.agent === 'claude' ? [refreshHelperLimits(true)] : [])]).then(() => undefined)}
      wrapRef={wrap}
      helpers={others.length > 0 && <HelperLimitsSections list={others} plans={models.plans} down={models.down} now={now} onCloseCard={() => setOpen(false)} />}
      sleep={m.sleep}
      onWake={m.onWake}
      otherSleeps={m.otherSleeps}
      agent={m.agent}
      who={m.who}
      title={m.title}
      modelTitle={m.modelTitle}
      problemText={m.problemText}
      customizing={customizing && canSettings}
      onCustomize={canSettings ? () => setCustomizing(true) : undefined}
      onBack={() => setCustomizing(false)}
      customizeBody={<LimitsCustomize />}
      footer={phone ? statsFooter : undefined}
    />
  );
}
