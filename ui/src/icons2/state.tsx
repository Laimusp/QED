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
import { IcStateIdle } from './state-idle';
import { IcStateNeedsInput } from './state-needs-input';
import { IcStateReview } from './state-review';
import { IcStateRunning } from './state-running';
import { IcStateStarting } from './state-starting';
import { IcStateWaiting } from './state-waiting';

/**
 * Mirrors SessionState from src/shared/api.ts plus `review` — «ждёт второе мнение», a state the board shows (T-180,
 * `waitsForReview`) — and `null` (no session); kept local so icons2 stays dependency-free.
 */
export type SessionGlyphState = 'running' | 'waiting' | 'background' | 'limit' | 'needs_input' | 'review' | 'starting' | 'crashed' | 'ended' | null | undefined;

/**
 * Default tooltip: word for word `SESSION_STATE_LABEL` of src/shared/labels.ts, `review` — `REVIEW_WAIT_LABEL` (copied,
 * not imported; lib/text.test.ts compares).
 */
export const STATE_GLYPH_LABEL: Record<NonNullable<SessionGlyphState>, string> = {
  starting: 'запускается',
  running: 'Claude работает',
  waiting: 'ждёт тебя',
  background: 'ждёт фоновую работу',
  limit: 'кончился лимит',
  needs_input: 'нужен твой ответ',
  review: 'ждёт второе мнение',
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
  starting: { C: IcStateStarting, cls: 'st-dim' },
  crashed: { C: IcStateCrashed, cls: 'st-err' },
  ended: { C: IcStateIdle, cls: 'st-dim' },
};

export function IcState({ state, className, title, ...rest }: IconProps & { state: SessionGlyphState }) {
  const { C, cls } = state ? MAP[state] : { C: IcStateIdle, cls: 'st-dim' };
  return <C {...rest} className={className ? `${cls} ${className}` : cls} title={title ?? (state ? STATE_GLYPH_LABEL[state] : NO_SESSION_LABEL)} />;
}
