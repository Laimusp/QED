/**
 * One component for the session indicator: picks the glyph by state and sets the status colour class.
 * Colour is a class (`st-ok` / `st-warn` / `st-err` / `st-dim`) so the host decides via tokens; `needs_input` adds
 * `ic-pulse` (opacity pulse 1.6 s, off under prefers-reduced-motion — see app.css).
 */
import type { ReactElement } from 'react';
import { IcGauge } from './gauge';
import type { IconProps } from './Icon';
import { IcStateBackground } from './state-background';
import { IcStateCrashed } from './state-crashed';
import { IcStateDone } from './state-done';
import { IcStateIdle } from './state-idle';
import { IcStateMerge } from './state-merge';
import { IcStateNeedsInput } from './state-needs-input';
import { IcStateRelease } from './state-release';
import { IcStateReview } from './state-review';
import { IcStateRunning } from './state-running';
import { IcStateStarting } from './state-starting';
import { IcStateWaiting } from './state-waiting';

/**
 * Mirrors SessionState from src/shared/api.ts plus display-only non-calling states (`review` — «ждёт второе мнение»,
 * T-180; `merge` — «ждёт слияния», `merging` — «идёт слияние», `release` — «идёт выкладка», `released` — «выкладка
 * завершена», `closed` — «задача закрыта», T-365, T-378) and `null` (no session); kept local so icons2 stays
 * dependency-free.
 */
export type SessionGlyphState =
  | 'running'
  | 'waiting'
  | 'background'
  | 'limit'
  | 'needs_input'
  | 'review'
  | 'merge'
  | 'merging'
  | 'release'
  | 'released'
  | 'closed'
  | 'starting'
  | 'crashed'
  | 'ended'
  | null
  | undefined;

/**
 * Default tooltip: word for word `SESSION_STATE_LABEL` of src/shared/labels.ts, plus `review`, `merge`, `merging`,
 * `release`, `released`, `closed` (copied, not imported; lib/text.test.ts compares).
 */
export const STATE_GLYPH_LABEL: Record<NonNullable<SessionGlyphState>, string> = {
  starting: 'запускается',
  running: 'Claude работает',
  waiting: 'ждёт тебя',
  background: 'ждёт фоновую работу',
  limit: 'кончился лимит',
  needs_input: 'нужен твой ответ',
  review: 'ждёт второе мнение',
  merge: 'ждёт слияния',
  merging: 'идёт слияние',
  release: 'идёт выкладка',
  released: 'выкладка завершена',
  closed: 'задача закрыта',
  ended: 'сессия закончилась',
  crashed: 'процесс упал',
};
export const NO_SESSION_LABEL = 'нет сессии';

const MAP: Record<NonNullable<SessionGlyphState>, { C: (p: IconProps) => ReactElement; cls: string }> = {
  running: { C: IcStateRunning, cls: 'st-ok' },
  waiting: { C: IcStateWaiting, cls: 'st-warn' },
  background: { C: IcStateBackground, cls: 'st-ok' },
  // the stop on the limit (T-100): the gauge of Claude's limits, at the colour of a spent window
  limit: { C: IcGauge, cls: 'st-err' },
  needs_input: { C: IcStateNeedsInput, cls: 'st-warn ic-pulse' },
  // the models look, the session waits for them (T-180): the accent of the machine's own work — it calls nobody
  review: { C: IcStateReview, cls: 'st-accent' },
  // closed task waits in the automatic merge queue or is actively merging (T-365, T-378): static lilac branches — calls nobody
  merge: { C: IcStateMerge, cls: 'st-merge' },
  merging: { C: IcStateMerge, cls: 'st-merge' },
  // post-merge release runs now (T-378): static turquoise upward arrow over bar — calls nobody
  release: { C: IcStateRelease, cls: 'st-release' },
  // final pre-auto-close state after merge/release succeeded (T-378): static green checkmark — calls nobody
  released: { C: IcStateDone, cls: 'st-ok' },
  closed: { C: IcStateDone, cls: 'st-ok' },
  starting: { C: IcStateStarting, cls: 'st-dim' },
  crashed: { C: IcStateCrashed, cls: 'st-err' },
  ended: { C: IcStateIdle, cls: 'st-dim' },
};

export function IcState({ state, className, title, ...rest }: IconProps & { state: SessionGlyphState }) {
  const { C, cls } = state ? MAP[state] : { C: IcStateIdle, cls: 'st-dim' };
  return <C {...rest} className={className ? `${cls} ${className}` : cls} title={title ?? (state ? STATE_GLYPH_LABEL[state] : NO_SESSION_LABEL)} />;
}
