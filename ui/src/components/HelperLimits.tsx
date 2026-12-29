/**
 * Limits of the other models — Codex, Antigravity, Claude (T-072, T-241, T-364, ui/design/other-models.md §«Лимиты подключённых моделей»).
 * On wide desktop (>= 1600 px): a gauge of their own right of the leading agent's block — colour of the fullest visible
 * window among visible models with fresh numbers (amber from 70 %, red from 90 %; old numbers — grey); a click opens
 * the card «Лимиты других моделей» with fixed header, scrollable body and in-place customization mode. Hidden agents
 * and windows drop out cleanly; if no visible other models remain, the gauge hides once customization closes.
 */
import { useEffect, useRef, useState, type ReactNode, type Ref } from 'react';
import type { AgentKind, HelperId, HelperInfo, HelperLimits, HelperLimitsResponse } from '@shared/api';
import { IcArrowLeft, IcGauge, IcHarness, IcRetry, IcSettings } from '../icons2';
import { refreshHelperLimits } from '../helpers';
import { wantedLimitAgents } from '../lib/agent';
import {
  filterVisibleHelperLimits,
  helperGauge,
  helperGaugeTitle,
  helperLimitsStale,
  helperProblemText,
  helperResetText,
  helperTitle,
  helperWindowLabel,
  otherModelLimits,
  shownHelperLimits,
} from '../lib/helpers';
import { exhaustedText, limitLevel, limitsVisibilityOf, paceText, pctText, shownUsed, updatedText } from '../lib/limits';
import { useCanSettings } from '../remote/RemoteSection';
import { useStore } from '../store';
import { AccountQuickSwitcher } from './AccountQuickSwitcher';
import { LimitBar, useCardDismiss, useCardPlacement, useClock } from './LimitBar';
import { useEffectiveHeaderLimitAgent } from './Limits';
import { LimitsCustomize } from './LimitsCustomize';

export interface HelperLimitsSectionsProps {
  list: readonly HelperLimits[];
  /** the plan of each model (`HelperInfo.plan`): «Codex · Plus» */
  plans: ReadonlyMap<HelperId, string>;
  /** the server could not be asked: every number is old */
  down: boolean;
  now: number;
  /** Optional callback to dismiss the parent popover when jumping to Settings → Аккаунты (T-418). */
  onCloseCard?: () => void;
}

/**
 * A section per model: «Codex · Plus» and when its numbers were read; why they are not fresh; each visible window as in
 * Claude's card — the share, a bar, the reset, the pace verdict (fresh numbers only).
 */
export function HelperLimitsSections({ list, plans, down, now, onCloseCard }: HelperLimitsSectionsProps) {
  return (
    <div className="hl-sections">
      {list.map((l) => {
        const stale = helperLimitsStale(l, down, now);
        const problem = helperProblemText(l, down, now);
        const updated = updatedText(l.fetched_at, now);
        return (
          <section className={`hl-model${stale ? ' stale' : ''}`} key={l.id} aria-label={helperTitle(l.id, plans.get(l.id))}>
            <div className="hl-model-head">
              <span className="hl-model-title">
                <IcHarness agent={l.id} size={16} />
                <span>{helperTitle(l.id, plans.get(l.id))}</span>
              </span>
              {updated && <span className="hl-model-when">{updated}</span>}
            </div>
            <AccountQuickSwitcher agent={l.id} onCloseCard={onCloseCard} />
            {problem && <div className="lc-problem">{problem}</div>}
            {l.windows.length > 0 ? (
              l.windows.map((w) => {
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
              })
            ) : !problem ? (
              <div className="lc-empty">Все окна скрыты</div>
            ) : null}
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
  customizing?: boolean;
  onCustomize?: () => void;
  onBack?: () => void;
  customizeBody?: ReactNode;
}

/** The gauge of the header and its card. Pure: the showcase renders it with fixed data. */
export function HelperLimitsView({
  list,
  plans,
  down,
  now,
  open = false,
  up = true,
  maxHeight,
  onToggle,
  onCloseCard,
  onRefresh,
  wrapRef,
  customizing = false,
  onCustomize,
  onBack,
  customizeBody,
}: HelperLimitsViewProps) {
  const [busy, setBusy] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
  }, [customizing]);
  const { level, stale } = helperGauge(list, down, now);
  const tone = stale || level === 'ok' ? undefined : `st-${level}`;
  return (
    <div className={`menu-wrap limits hl-gauge-wrap${stale ? ' stale' : ''}`} ref={wrapRef}>
      <button className="hl-gauge" onClick={onToggle} aria-expanded={open} aria-haspopup="dialog" aria-label="Лимиты других моделей" title={helperGaugeTitle(list, plans, down, now)}>
        <IcGauge size={16} className={tone} />
      </button>
      {open && (
        <div
          className={`menu limits-card${up ? ' up' : ''}${customizing ? ' customizing' : ''}`}
          role="dialog"
          aria-label={customizing ? 'Настройка лимитов' : 'Лимиты других моделей'}
          style={maxHeight ? { maxHeight } : undefined}
        >
          <div className="lc-head">
            <span className="lc-title">{customizing ? 'Настройка лимитов' : 'Лимиты других моделей'}</span>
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
                <button
                  type="button"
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
            )}
          </div>
          <div className="lc-body" ref={bodyRef}>
            {customizing && customizeBody ? (
              customizeBody
            ) : (
              <>
                <div className="lc-caption">сколько израсходовано</div>
                <HelperLimitsSections list={list} plans={plans} down={down} now={now} onCloseCard={onCloseCard} />
              </>
            )}
          </div>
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
 * The gauge in the header of a wide PC window, right of the leading agent's block (T-108, T-241, T-261, T-364).
 * Shows only visible other agents and windows; stays open while the user is actively customizing even if the last
 * other agent is temporarily hidden.
 */
export function HelperLimits() {
  const shown = useHelperLimitsShown();
  const leading = useEffectiveHeaderLimitAgent();
  const settings = useStore((s) => s.settings);
  const canSettings = useCanSettings();
  const { plans, down } = shown;
  const visibility = limitsVisibilityOf(settings);
  const list = leading ? filterVisibleHelperLimits(otherModelLimits(shown.list, leading), visibility) : [];
  const now = useClock();
  const [open, setOpen] = useState(false);
  const [customizing, setCustomizing] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const place = useCardPlacement(open, wrap, true);
  // Keep open during active customization so toggling off the last other agent does not dismiss the card mid-edit.
  useEffect(() => {
    if (!list.length && !customizing) setOpen(false);
  }, [list.length, customizing]);
  useEffect(() => {
    if (!open || !canSettings) setCustomizing(false);
  }, [open, canSettings]);
  useCardDismiss(open, setOpen, wrap, false);
  if (!list.length && !(open && customizing)) return null;
  const toggle = () => {
    place.measure();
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
      maxHeight={place.maxHeight}
      onToggle={toggle}
      onCloseCard={() => setOpen(false)}
      onRefresh={() => refreshHelperLimits(true)}
      wrapRef={wrap}
      customizing={customizing && canSettings}
      onCustomize={canSettings ? () => setCustomizing(true) : undefined}
      onBack={() => {
        setCustomizing(false);
        if (!list.length) setOpen(false);
      }}
      customizeBody={<LimitsCustomize />}
    />
  );
}
