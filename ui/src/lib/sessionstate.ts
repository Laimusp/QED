/**
 * What a session shows and whether it calls for the person (T-180, ui/design/sessions.md): its own state; asleep at the
 * limit — the limit's (`glyphState`); «ждёт второе мнение» — Claude ended its turn asking nothing while the second
 * opinion of its task holds it (`waitsForReview`): its own glyph, and no call (no stripe, «Ждут тебя», «(N) QED»,
 * sound). Pure — the store and the components pass the data in; `now` is a parameter.
 */
import type { AwaySession, ReviewRun, SessionInfo, SessionState } from '@shared/api';
import { HELPER_LABEL, REVIEW_HELPER_STATUS_LABEL, REVIEW_WAIT_LABEL, sessionStateLabel } from '@shared/labels';
import { waitsForReview } from '@shared/asks';
import { helperElapsed, helperNames, progressText, reviewStarting } from './helpers';
import { glyphState } from './sleep';
import { parseIso } from './time';

/** A session's state as the board shows it: the session's own (asleep — `limit`) or «ждёт второе мнение». */
export type ShownState = SessionState | 'review';

type Judged = Pick<SessionInfo, 'state' | 'last_ask' | 'asleep'>;

/** Another project's session (`AppState.away`): it carries its project — and its task's second opinion — itself. */
const isAway = (s: SessionInfo | AwaySession): s is AwaySession => typeof (s as Partial<AwaySession>).repo === 'string';

/**
 * The second opinion of the session's task: another project's comes with the session (`AwaySession.review`), the open
 * project's from `reviews` (`AppState.reviews`, WS `review`, the board's own from the press on — T-114).
 */
export function reviewOf(s: SessionInfo | AwaySession, reviews?: ReadonlyMap<string, ReviewRun>): ReviewRun | undefined {
  if (isAway(s)) return s.review;
  return s.task ? reviews?.get(s.task) : undefined;
}

/** The state the board shows: «ждёт второе мнение» over `waiting`, the limit over a sleeping session's own. */
export function shownState(s: Judged, run: ReviewRun | null | undefined): ShownState {
  return waitsForReview(s, run) ? 'review' : glyphState(s);
}

/** The session calls for the person: it waits for them (`waiting`, `needs_input`) — not only for its second opinion. */
export function callsPerson(s: Pick<SessionInfo, 'state' | 'last_ask'>, run: ReviewRun | null | undefined): boolean {
  return (s.state === 'waiting' || s.state === 'needs_input') && !waitsForReview(s, run);
}

/** The words of what the session shows: «ждёт второе мнение», else as `sessionStateLabel` (asleep, idle sleep, background kinds). */
export function shownLabel(s: Judged & Pick<SessionInfo, 'background_kinds' | 'end_reason' | 'agent'>, run: ReviewRun | null | undefined): string {
  return waitsForReview(s, run) ? REVIEW_WAIT_LABEL : sessionStateLabel(s);
}

/** «2 мин», «1 ч» — whole minutes and hours; '' under a minute. */
function minutes(ms: number): string {
  const m = Math.floor(Math.max(0, ms) / 60_000);
  if (m < 1) return '';
  return m < 60 ? `${m} мин` : `${Math.floor(m / 60)} ч`;
}

/**
 * Who looks, for the second line of a row (T-180): «второе мнение · Codex 3 мин, Antigravity 2 мин» (a model in its
 * first minute — without a time); a model in the queue, one that answered — so; while it starts — «второе мнение ·
 * запускаю Codex и Antigravity»; the answers in — «второе мнение · передаю Claude».
 */
export function reviewWho(run: ReviewRun, now: number, who = 'Claude'): string {
  const head = 'второе мнение';
  // an order whose work just ended starts as a press does (T-203)
  if (reviewStarting(run) || run.status === 'queued') return `${head} · запускаю ${helperNames(run.helpers.filter((h) => h.status === 'waiting').map((h) => h.id))}`;
  if (run.status !== 'running') return `${head} · передаю ${who}`;
  const parts: string[] = [];
  for (const h of run.helpers) {
    if (h.status === 'running') {
      const t = minutes(helperElapsed(h, now));
      parts.push(t ? `${HELPER_LABEL[h.id]} ${t}` : HELPER_LABEL[h.id]);
    } else if (h.status === 'waiting' || h.status === 'ok') parts.push(`${HELPER_LABEL[h.id]} ${REVIEW_HELPER_STATUS_LABEL[h.status]}`);
  }
  return parts.length ? `${head} · ${parts.join(', ')}` : head;
}

/** The glyph's tooltip of «ждёт второе мнение»: «Ждёт второе мнение: смотрят: Codex · 3 мин, …». */
export function reviewWaitTitle(run: ReviewRun, now: number): string {
  const line = progressText(run, now);
  return `Ждёт второе мнение: ${line.charAt(0).toLowerCase()}${line.slice(1)}`;
}

/**
 * Since when the session shows what it shows (ms; null — not known): a live one — since it got its state
 * (`state_since`, else `updated`), «ждёт второе мнение» — since the review began if that is later; an ended one — its end.
 */
export function shownSince(s: Pick<SessionInfo, 'state' | 'state_since' | 'updated' | 'ended'>, shown: ShownState | null, run: ReviewRun | null | undefined): number | null {
  if (shown === 'ended' || shown === 'crashed') return parseIso(s.ended) ?? parseIso(s.updated);
  const since = parseIso(s.state_since) ?? parseIso(s.updated);
  if (shown !== 'review' || !run) return since;
  const began = parseIso(run.started);
  return since == null ? began : began == null ? since : Math.max(since, began);
}

/** «сейчас», «3 мин», «2 ч», «4 дн» — how long the session is in its state, top right of its row. */
export function ageText(ms: number): string {
  const m = Math.floor(Math.max(0, ms) / 60_000);
  if (m < 1) return 'сейчас';
  if (m < 60) return `${m} мин`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h} ч` : `${Math.floor(h / 24)} дн`;
}
