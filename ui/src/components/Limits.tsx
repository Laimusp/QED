import { useRef, useState, type ReactNode, type Ref } from 'react';
import { LIMIT_SLEEP_AT, type AgentKind, type LimitSleep, type LimitWindow, type LimitsResponse } from '@shared/api';
import { HELPER_LABEL, LIMITS_PROBLEM_LABEL } from '@shared/labels';
import { IcGauge, IcRetry, IcStale } from '../icons2';
import { refreshHelperLimits } from '../helpers';
import { refreshLimits } from '../limits';
import { headerLimitAgent } from '../lib/agent';
import { helperAsMainLimits, helperTitle, otherModelLimits } from '../lib/helpers';
import { NOT_STARTED_TEXT, blockTimeText, compactWindows, displayWindowLabel, exhaustedText, limitHitText, limitLevel, paceText, pctText, resetText, shownUsed, updatedText, windowKey, worstLevel } from '../lib/limits';
import { PHONE_QUERY } from '../lib/mobile';
import { sleepLine, sleepOrder, sleepThresholdCardLine } from '../lib/sleep';
import { parseIso } from '../lib/time';
import { useStore } from '../store';
import { HelperLimitsSections, useHelperLimitsShown } from './HelperLimits';
import { wakeAgents } from './LimitSleep';
import { LimitBar as Bar, useCardDismiss as useDismiss, useClock as useNow } from './LimitBar';
import { useMedia } from './useMedia';

/** Data older than this reads as stale even without a reported problem (the poll is once a minute). */
const STALE_MS = 5 * 60_000;
const DOWN_TEXT = 'сервер QED не отвечает — покажу свежие цифры, когда он вернётся';
/** Gap between the block and its card (the `.menu` offset) plus air to the window edge. */
const CARD_MARGIN = 6 + 16;
/** Whose limits the main gauge shows by default: Claude's subscription (the board's main agent unless the settings say Codex). */
const CLAUDE_WHO = 'Claude';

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
function tooltip(windows: LimitWindow[], fetchedAt: string | null, problem: string, stale: boolean, now: number, hit = false, who = CLAUDE_WHO): string {
  if (!windows.length) return problem ? `Лимиты ${who}: ${problem}` : `Лимиты ${who}: нет данных`;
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

/** Whose limits a block shows (T-241): the board's main agent — Claude's subscription, or Codex's login. */
export interface LimitsWho {
  /** «Claude», «Codex» — in «Лимиты Codex» and the reset lines; absent — Claude */
  who?: string;
  /** «Лимиты Codex · Plus» — the head of the card with the plan; absent — the name alone */
  title?: string;
  /** «Claude · Max», «Codex · Plus» — the model's own section heading inside a combined multi-model card (T-277) */
  modelTitle?: string;
  /** why the numbers are old in the words of their source (a model's own problems); absent — Claude's (`limitsProblemText`) */
  problemText?: string;
}

export interface LimitsCardProps extends LimitsWho {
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
 * The detailed card: every window with a big bar, reset time and pace verdict; the problem and «обновить» on top. The
 * agents asleep at the limit (T-101) — the first line, with «Разбудить»: the window «Агенты спят» opens once per sleep;
 * the other agent's sessions asleep at their own limit (T-232) — their line after it.
 */
export function LimitsCard({ limits, down, now, up, maxHeight, onRefresh, children, sleep, onWake, otherSleeps = [], who = CLAUDE_WHO, title, modelTitle, problemText }: LimitsCardProps) {
  const [busy, setBusy] = useState(false);
  const updated = updatedText(limits.fetched_at, now);
  const problem = problemText ?? limitsProblemText(limits, down, now);
  const stale = limitsStale(limits, down, now);
  const grouped = Boolean(children);
  const sectionTitle = modelTitle ?? (title?.replace(/^Лимиты\s+/, '') || who);
  const head = grouped ? 'Лимиты' : (title ?? `Лимиты ${who}`);
  const aria = grouped ? 'Лимиты' : `Лимиты ${who}`;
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
  return (
    <div className={`menu limits-card${up ? ' up' : ''}${grouped ? ' grouped' : ''}`} role="dialog" aria-label={aria} style={maxHeight ? { maxHeight } : undefined}>
      <div className="lc-head">
        <span className="lc-title">{head}</span>
        <button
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
      </div>
      {grouped ? (
        <div className="lc-caption">сколько израсходовано</div>
      ) : (
        (limits.windows.length > 0 || updated) && (
          <div className="lc-caption">{limits.windows.length ? (updated ? `сколько израсходовано · ${updated}` : 'сколько израсходовано') : updated}</div>
        )
      )}
      {sleep && <SleepLine sleep={sleep} now={now} onWake={onWake} />}
      {otherSleeps.map((o) => (
        <SleepLine key={`${o.sleep.agent ?? 'claude'}:${o.sleep.since}`} sleep={o.sleep} now={now} onWake={o.onWake} />
      ))}
      {grouped ? (
        <div className="hl-sections">
          <section className={`hl-model${stale ? ' stale' : ''}`} aria-label={sectionTitle}>
            <div className="hl-model-head">
              <span className="hl-model-title">{sectionTitle}</span>
              {updated && <span className="hl-model-when">{updated}</span>}
            </div>
            {thresholdEl}
            {problemEl}
            {limits.windows.map((w) => renderWindow(w, 'hl-win'))}
          </section>
          {children}
        </div>
      ) : (
        <>
          {thresholdEl}
          {problemEl}
          {limits.windows.map((w) => renderWindow(w, 'lc-row'))}
        </>
      )}
    </div>
  );
}

export interface LimitsViewProps extends LimitsWho {
  limits: LimitsResponse;
  down: boolean;
  now: number;
  /** the main agent's sessions sleep at its limit (T-101): the gauge of a spent window first, the card's line */
  sleep?: LimitSleep | null;
  onWake?: () => Promise<unknown>;
  /** the other agents' sessions sleep at their limits (T-232, T-252): the card's lines and the tooltip; the gauge stays the main agent's */
  otherSleeps?: readonly OtherSleep[];
  open?: boolean;
  up?: boolean;
  maxHeight?: number;
  onToggle?: () => void;
  onRefresh?: () => Promise<void>;
  wrapRef?: Ref<HTMLDivElement>;
}

/**
 * The compact block «5 ч ▬ 34 % · неделя ▬ 12 %» in the terminal bar (+ the card when `open`). Pure: the showcase
 * renders it with fixed data. Low windows add «сброс 13:44»; a per-model week joins only when it runs low.
 */
export function LimitsView({ limits, down, now, open = false, up = false, maxHeight, onToggle, onRefresh, wrapRef, sleep, onWake, otherSleeps = [], who = CLAUDE_WHO, title, problemText }: LimitsViewProps) {
  const shown = compactWindows(limits.windows, now, limits.fetched_at);
  const stale = limitsStale(limits, down, now);
  const problem = problemText ?? limitsProblemText(limits, down, now);
  const hit = limitHit(limits, down);
  const hover = [...[sleep, ...otherSleeps.map((o) => o.sleep)].filter((x): x is LimitSleep => !!x).map((x) => sleepLine(x, now)), tooltip(shown, limits.fetched_at, problem, stale, now, hit, who)].join('\n');
  return (
    <div className={`menu-wrap limits${stale ? ' stale' : ''}`} ref={wrapRef}>
      <button className="limits-btn" onClick={onToggle} aria-expanded={open} aria-haspopup="dialog" aria-label={`Лимиты ${who}`} title={hover}>
        {/* a stop on the limit after the numbers (T-100), the agents asleep at it (T-101): the gauge at the colour of a spent window instead of «old» */}
        {hit || sleep ? <IcGauge size={16} className="st-err" /> : stale && shown.length > 0 && <IcStale size={16} className="st-warn" />}
        <span className="lim-who">{who}</span>
        {shown.length === 0 ? (
          <span className="lim-none">{limits.problem === 'no-login' ? 'лимиты: нет входа' : 'лимиты: нет данных'}</span>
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
          limits={limits}
          down={down}
          now={now}
          up={up}
          maxHeight={maxHeight}
          onRefresh={onRefresh}
          sleep={sleep}
          onWake={onWake}
          otherSleeps={otherSleeps}
          who={who}
          title={title}
          problemText={problemText}
        />
      )}
    </div>
  );
}

/** The agent currently leading the header limits block (T-261). */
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

/**
 * What the main gauge shows (T-241, T-252, T-261, ui/design/main-agent.md §«Лимиты»): the agent leading the header —
 * Claude's subscription from the store, or Codex's / Antigravity's login from the models' limits; its sleep first, the
 * other agents' after it. null — nothing to show yet (Claude: before the first answer).
 */
function useMainLimits(): ({ limits: LimitsResponse; down: boolean; sleep: LimitSleep | null; onWake: () => Promise<unknown>; otherSleeps: OtherSleep[]; refresh: () => Promise<void> } & LimitsWho) | null {
  const shown = useHeaderLimitAgent();
  const limits = useStore((s) => s.limits);
  const down = useStore((s) => s.limitsDown);
  const claudeSleep = useStore((s) => s.limitSleep);
  const codexSleep = useStore((s) => s.codexLimitSleep);
  const agySleep = useStore((s) => s.agyLimitSleep);
  const models = useHelperLimitsShown();
  const now = Date.now();
  const sleeps: Record<AgentKind, LimitSleep | null> = { claude: claudeSleep, codex: codexSleep, antigravity: agySleep };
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
    const label = helperTitle(shown, models.plans.get(shown));
    return {
      limits: v.limits,
      down: models.down,
      problemText: v.problem,
      who: HELPER_LABEL[shown],
      title: `Лимиты ${label}`,
      modelTitle: label,
      ...own,
      refresh: () => refreshHelperLimits(true),
    };
  }
  if (!limits) return null;
  return {
    limits,
    down,
    modelTitle: helperTitle('claude', models.plans.get('claude')),
    ...own,
    refresh: () => refreshLimits(true),
  };
}

/**
 * The main agent's limits in the header of a wide window (T-108, T-241): the header stays on screen on the board, the
 * graph and «Сессии». Claude's — hidden until the first answer and when the server has no such route (an older server).
 */
export function Limits() {
  const m = useMainLimits();
  const now = useNow();
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<{ up: boolean; maxHeight: number }>({ up: false, maxHeight: 0 });
  const wrap = useRef<HTMLDivElement>(null);
  useDismiss(open, setOpen, wrap, true);
  if (!m) return null;
  const toggle = () => {
    // open towards the larger free side (under the header — down), scroll if still short
    const r = wrap.current?.getBoundingClientRect();
    if (r) {
      const above = r.top;
      const below = window.innerHeight - r.bottom;
      const up = above > below;
      setPlace({ up, maxHeight: Math.max(160, (up ? above : below) - CARD_MARGIN) });
    }
    setOpen((v) => {
      if (!v && m.who === CLAUDE_WHO) void refreshLimits(false);
      return !v;
    });
  };
  return (
    <LimitsView
      limits={m.limits}
      down={m.down}
      now={now}
      open={open}
      up={place.up}
      maxHeight={place.maxHeight || undefined}
      onToggle={toggle}
      onRefresh={m.refresh}
      wrapRef={wrap}
      sleep={m.sleep}
      onWake={m.onWake}
      otherSleeps={m.otherSleeps}
      who={m.who}
      title={m.title}
      problemText={m.problemText}
    />
  );
}

export interface LimitsMiniViewProps extends LimitsWho {
  limits: LimitsResponse;
  down: boolean;
  now: number;
  open?: boolean;
  onToggle?: () => void;
  onRefresh?: () => Promise<void>;
  wrapRef?: Ref<HTMLDivElement>;
  /** the other models' sections under the main agent's windows (T-072): the phone has no gauge of their own for them */
  helpers?: ReactNode;
  /** the main agent's sessions sleep at its limit (T-101) */
  sleep?: LimitSleep | null;
  onWake?: () => Promise<unknown>;
  /** the other agents' sessions sleep at their own limits (T-232, T-252) */
  otherSleeps?: readonly OtherSleep[];
}

/**
 * The phone's limits (T-057, ui/design/limits.md §«Телефон»): a gauge button of 36 in the header — the gauge takes the colour of the level
 * while fresh numbers of any window reach 70 % — and the card of the PC under it. Pure, as `LimitsView`: the showcase
 * renders it.
 */
export function LimitsMiniView({ limits, down, now, open = false, onToggle, onRefresh, wrapRef, helpers, sleep, onWake, otherSleeps, who = CLAUDE_WHO, title, modelTitle, problemText }: LimitsMiniViewProps) {
  const stale = limitsStale(limits, down, now);
  const hit = limitHit(limits, down);
  // old numbers stay quiet here, as the grey bars of the PC's block: the card says why they are old; a stop on the
  // limit after them (T-100) is no guess — the gauge turns the colour of a spent window
  const level = hit || sleep ? 'err' : stale ? 'ok' : worstLevel(limits.windows, now, limits.fetched_at);
  const problem = problemText ?? limitsProblemText(limits, down, now);
  return (
    <div className={`menu-wrap limits limits-mini${stale ? ' stale' : ''}`} ref={wrapRef}>
      <button
        className="btn icon ghost"
        onClick={onToggle}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={`Лимиты ${who}`}
        title={tooltip(compactWindows(limits.windows, now, limits.fetched_at), limits.fetched_at, problem, stale, now, hit, who)}
      >
        <IcGauge className={level === 'ok' ? undefined : `st-${level}`} />
      </button>
      {open && (
        <LimitsCard limits={limits} down={down} now={now} onRefresh={onRefresh} sleep={sleep} onWake={onWake} otherSleeps={otherSleeps} who={who} title={title} modelTitle={modelTitle} problemText={problemText}>
          {helpers}
        </LimitsCard>
      )}
    </div>
  );
}

/**
 * The limits in the phone's header (the terminal bar has no room for the block there): the card opens under the
 * header the whole width (mobile.css) — nothing to measure, so a new size of the window does not close it.
 */
export function LimitsMini() {
  const m = useMainLimits();
  const shown = useHeaderLimitAgent();
  const now = useNow();
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  // the gauge stays the leading agent's (ui/design/other-models.md §«Лимиты подключённых моделей»): every model shares the same section style inside the card
  const models = useHelperLimitsShown();
  const others = otherModelLimits(models.list, shown);
  useDismiss(open, setOpen, wrap, false);
  if (!m) return null;
  return (
    <LimitsMiniView
      limits={m.limits}
      down={m.down}
      now={now}
      open={open}
      onToggle={() => setOpen((v) => !v)}
      onRefresh={() => Promise.all([m.refresh(), ...(others.length && shown === 'claude' ? [refreshHelperLimits(true)] : [])]).then(() => undefined)}
      wrapRef={wrap}
      helpers={others.length > 0 && <HelperLimitsSections list={others} plans={models.plans} down={models.down} now={now} />}
      sleep={m.sleep}
      onWake={m.onWake}
      otherSleeps={m.otherSleeps}
      who={m.who}
      title={m.title}
      modelTitle={m.modelTitle}
      problemText={m.problemText}
    />
  );
}
