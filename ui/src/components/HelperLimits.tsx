/**
 * Limits of the other models — Codex, Antigravity, Claude (T-072, T-241, ui/design/other-models.md §«Лимиты подключённых моделей»).
 * On the PC: a gauge of their own right of the main agent's block in the terminal bar — no numbers, the colour
 * of the fullest window among the models with fresh numbers (amber from 70 %, red from 90 %; old numbers — grey); a
 * click opens the card «Лимиты других моделей», a section per model. The main agent is never among them: with Codex the
 * main agent its numbers are the main block, and Claude's subscription comes here. On the phone the gauge in the header
 * stays the main agent's: the same sections come under its windows of its card. No other model — no gauge, no sections.
 */
import { useEffect, useRef, useState, type Ref } from 'react';
import type { AgentKind, HelperId, HelperInfo, HelperLimits, HelperLimitsResponse } from '@shared/api';
import { IcGauge, IcRetry } from '../icons2';
import { refreshHelperLimits } from '../helpers';
import { wantedLimitAgents } from '../lib/agent';
import { helperGauge, helperGaugeTitle, helperLimitsStale, helperProblemText, helperResetText, helperTitle, helperWindowLabel, otherModelLimits, shownHelperLimits } from '../lib/helpers';
import { exhaustedText, limitLevel, paceText, pctText, shownUsed, updatedText } from '../lib/limits';
import { useStore } from '../store';
import { LimitBar, useCardDismiss, useClock } from './LimitBar';
import { useHeaderLimitAgent } from './Limits';

/** Gap between the gauge and its card (the `.menu` offset) plus air to the window edge. */
const CARD_MARGIN = 6 + 16;

export interface HelperLimitsSectionsProps {
  list: readonly HelperLimits[];
  /** the plan of each model (`HelperInfo.plan`): «Codex · Plus» */
  plans: ReadonlyMap<HelperId, string>;
  /** the server could not be asked: every number is old */
  down: boolean;
  now: number;
}

/**
 * A section per model: «Codex · Plus» and when its numbers were read; why they are not fresh; each window as in Claude's
 * card — the share, a bar, the reset, the pace verdict (fresh numbers only).
 */
export function HelperLimitsSections({ list, plans, down, now }: HelperLimitsSectionsProps) {
  return (
    <div className="hl-sections">
      {list.map((l) => {
        const stale = helperLimitsStale(l, down, now);
        const problem = helperProblemText(l, down, now);
        const updated = updatedText(l.fetched_at, now);
        return (
          <section className={`hl-model${stale ? ' stale' : ''}`} key={l.id} aria-label={helperTitle(l.id, plans.get(l.id))}>
            <div className="hl-model-head">
              <span className="hl-model-title">{helperTitle(l.id, plans.get(l.id))}</span>
              {updated && <span className="hl-model-when">{updated}</span>}
            </div>
            {problem && <div className="lc-problem">{problem}</div>}
            {l.windows.map((w) => {
              const used = shownUsed(w, now, l.fetched_at);
              const pace = stale ? null : paceText(w, now);
              return (
                <div className={`hl-win ${limitLevel(used ?? 0)}${used == null ? ' passed' : ''}`} key={`${w.group}:${w.kind}`}>
                  <div className="lc-line">
                    <span className="lc-k">{helperWindowLabel(w)}</span>
                    <span className="lc-v">{used == null ? '—' : pctText(used)}</span>
                  </div>
                  <LimitBar used={used} big />
                  {used != null && used >= 100 ? <div className="lc-out">{exhaustedText(w, now)}</div> : <div className="lc-sub">{helperResetText(w, now, l.fetched_at)}</div>}
                  {pace && <div className={`lc-pace ${pace.level}`}>{pace.text}</div>}
                </div>
              );
            })}
          </section>
        );
      })}
    </div>
  );
}

export interface HelperLimitsViewProps extends HelperLimitsSectionsProps {
  open?: boolean;
  /** open upwards (more room above the gauge than below) */
  up?: boolean;
  maxHeight?: number;
  onToggle?: () => void;
  onRefresh?: () => Promise<void>;
  wrapRef?: Ref<HTMLDivElement>;
}

/** The gauge of the terminal bar and its card. Pure: the showcase renders it with fixed data. */
export function HelperLimitsView({ list, plans, down, now, open = false, up = true, maxHeight, onToggle, onRefresh, wrapRef }: HelperLimitsViewProps) {
  const [busy, setBusy] = useState(false);
  const { level, stale } = helperGauge(list, down, now);
  const tone = stale || level === 'ok' ? undefined : `st-${level}`;
  return (
    <div className={`menu-wrap limits hl-gauge-wrap${stale ? ' stale' : ''}`} ref={wrapRef}>
      <button className="hl-gauge" onClick={onToggle} aria-expanded={open} aria-haspopup="dialog" aria-label="Лимиты других моделей" title={helperGaugeTitle(list, plans, down, now)}>
        <IcGauge size={16} className={tone} />
      </button>
      {open && (
        <div className={`menu limits-card${up ? ' up' : ''}`} role="dialog" aria-label="Лимиты других моделей" style={maxHeight ? { maxHeight } : undefined}>
          <div className="lc-head">
            <span className="lc-title">Лимиты других моделей</span>
            <button
              className="btn icon ghost sm"
              disabled={busy || !onRefresh}
              title={busy ? 'Обновляю…' : 'Обновить сейчас'}
              aria-label="Обновить лимиты других моделей"
              onClick={async () => {
                if (!onRefresh) return;
                setBusy(true);
                await onRefresh();
                setBusy(false);
              }}
            >
              <IcRetry size={16} />
            </button>
          </div>
          <div className="lc-caption">сколько израсходовано</div>
          <HelperLimitsSections list={list} plans={plans} down={down} now={now} />
        </div>
      )}
    </div>
  );
}

const plansCache = new WeakMap<HelperInfo[], Map<HelperId, string>>();
/** The plan of each model the board knows, by id (memoized on the array). */
function plansOf(helpers: HelperInfo[] | null): Map<HelperId, string> {
  if (!helpers) return new Map();
  let m = plansCache.get(helpers);
  if (!m) {
    m = new Map(helpers.map((h) => [h.id, h.plan]));
    plansCache.set(helpers, m);
  }
  return m;
}

/** The models' limits as the board shows them, every active agent's among them (none or an old server — an empty list). */
export function useHelperLimitsShown(): { list: HelperLimits[]; plans: ReadonlyMap<HelperId, string>; down: boolean } {
  const limits = useStore((s) => s.helperLimits);
  const helpers = useStore((s) => s.helpers);
  const down = useStore((s) => s.helperLimitsDown);
  const wantedKey = useStore((s) => [...wantedLimitAgents(s)].sort().join(','));
  const list = useMemoList(limits, helpers, wantedKey);
  return { list, plans: plansOf(helpers), down };
}

/** `shownHelperLimits` kept by reference while its inputs stay the same (useSyncExternalStore-friendly). */
function useMemoList(limits: HelperLimitsResponse | null, helpers: HelperInfo[] | null, wantedKey: string): HelperLimits[] {
  const memo = useRef<{ limits: unknown; helpers: unknown; wantedKey: string | null; list: HelperLimits[] }>({ limits: undefined, helpers: undefined, wantedKey: null, list: [] });
  if (memo.current.limits !== limits || memo.current.helpers !== helpers || memo.current.wantedKey !== wantedKey) {
    const wanted = new Set(wantedKey.split(',').filter(Boolean) as AgentKind[]);
    memo.current = { limits, helpers, wantedKey, list: shownHelperLimits(limits, helpers, wanted) };
  }
  return memo.current.list;
}

/**
 * The gauge in the header of a wide PC window, right of the leading agent's block (T-108, T-241, T-261). The card opens
 * towards the larger free side — under the header.
 */
export function HelperLimits() {
  const shown = useHelperLimitsShown();
  const leading = useHeaderLimitAgent();
  const { plans, down } = shown;
  const list = otherModelLimits(shown.list, leading);
  const now = useClock();
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<{ up: boolean; maxHeight: number }>({ up: false, maxHeight: 0 });
  const wrap = useRef<HTMLDivElement>(null);
  // the last model disconnected while the card was open: nothing left to show
  useEffect(() => {
    if (!list.length) setOpen(false);
  }, [list.length]);
  useCardDismiss(open, setOpen, wrap, true);
  if (!list.length) return null;
  const toggle = () => {
    const r = wrap.current?.getBoundingClientRect();
    if (r) {
      const above = r.top;
      const below = window.innerHeight - r.bottom;
      const up = above > below;
      setPlace({ up, maxHeight: Math.max(160, (up ? above : below) - CARD_MARGIN) });
    }
    setOpen((v) => !v);
  };
  return (
    <HelperLimitsView
      list={list}
      plans={plans}
      down={down}
      now={now}
      open={open}
      up={place.up}
      maxHeight={place.maxHeight || undefined}
      onToggle={toggle}
      onRefresh={() => refreshHelperLimits(true)}
      wrapRef={wrap}
    />
  );
}
