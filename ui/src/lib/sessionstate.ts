/**
 * What a session shows and whether it calls for the person (T-180, T-365, T-378, ui/design/sessions.md): its own state;
 * asleep at the limit — the limit's (`glyphState`); «идёт выкладка» (`waitsForRelease`), «идёт слияние» (`isMergingSession`),
 * «ждёт слияния» (`waitsForMerge`), «выкладка завершена» / «задача закрыта» (`closedSessionOutcome`), «ждёт второе мнение»
 * (`waitsForReview`) — its own glyph, and no call (no stripe, «Ждут тебя», «(N) QED», sound). Active repair on a closed
 * task keeps the green `running` glyph and swaps the second line to «чинит конфликт» / «чинит проверку слияния» /
 * «чинит выкладку» (`repairSessionKind`). Pure — the store and the components pass the data in; `now` is a parameter.
 */
import type { AwaySession, MergeWait, ReleaseMode, ReleaseRun, ReviewRun, SessionInfo, SessionState, Task } from '@shared/api';
import {
  HELPER_LABEL,
  MERGE_ACTIVE_SESSION_LABEL,
  MERGE_WAIT_SESSION_LABEL,
  RELEASE_DONE_SESSION_LABEL,
  RELEASE_WAIT_SESSION_LABEL,
  REPAIR_CONFLICT_LABEL,
  REPAIR_MERGE_CHECK_LABEL,
  REPAIR_RELEASE_LABEL,
  REVIEW_HELPER_STATUS_LABEL,
  REVIEW_WAIT_LABEL,
  TASK_CLOSED_SESSION_LABEL,
  sessionStateLabel,
} from '@shared/labels';
import { closedSessionOutcome, isMergingSession, repairSessionKind, waitsForMerge, waitsForRelease, waitsForReview, type RepairKind } from '@shared/asks';
import { helperElapsed, helperNames, progressText, reviewStarting } from './helpers';
import { glyphState } from './sleep';
import { parseIso } from './time';

/** A session's state as the board shows it: its own (asleep — `limit`), second opinion, merge queue/active merge, release, or pre-close done. */
export type ShownState = SessionState | 'review' | 'merge' | 'merging' | 'release' | 'released' | 'closed';

type Judged = Pick<SessionInfo, 'state' | 'last_ask'> & Partial<Pick<SessionInfo, 'asleep' | 'closing'>>;

/** Per-session task, merge obstacle, active merge, release and release-mode context (T-365, T-378). */
export interface TaskHold {
  task?: Pick<Task, 'status' | 'merge'> | null;
  mergeWait?: MergeWait | null;
  release?: ReleaseRun | null;
  merging?: boolean;
  mergeStarted?: string;
  releaseMode?: ReleaseMode | null;
}

/** Board-level maps of the open project passed into shared helpers (`waitingCount`, `sessionBlocks`, `store`, …). */
export interface BoardHolds {
  tasks?: ReadonlyMap<string, Partial<Pick<Task, 'status' | 'merge'>>>;
  mergeWaits?: ReadonlyMap<string, MergeWait>;
  releases?: ReadonlyMap<string, ReleaseRun>;
  merging?: ReadonlyMap<string, string>;
  releaseMode?: ReleaseMode | null;
}

const REPAIR_LABEL: Record<RepairKind, string> = {
  conflict: REPAIR_CONFLICT_LABEL,
  checks: REPAIR_MERGE_CHECK_LABEL,
  release: REPAIR_RELEASE_LABEL,
};

/** Another project's session (`AppState.away`): it carries its project — and its task's review/merge/release — itself. */
const isAway = (s: SessionInfo | AwaySession): s is AwaySession => typeof (s as Partial<AwaySession>).repo === 'string';

/**
 * The second opinion of the session's task: another project's comes with the session (`AwaySession.review`), the open
 * project's from `reviews` (`AppState.reviews`, WS `review`, the board's own from the press on — T-114).
 */
export function reviewOf(s: SessionInfo | AwaySession, reviews?: ReadonlyMap<string, ReviewRun>): ReviewRun | undefined {
  if (isAway(s)) return s.review;
  return s.task ? reviews?.get(s.task) : undefined;
}

/**
 * Task, merge obstacle, active merge, release and release mode for a session (T-365, T-378): another project's session
 * carries them on `AwaySession` so open-project maps never bleed across repos (task ids repeat across projects).
 */
export function taskHoldOf(s: SessionInfo | AwaySession, holds?: BoardHolds): TaskHold | undefined {
  if (isAway(s)) {
    if (!s.task_status && !s.merge && !s.merge_wait && !s.release && !s.merging && !s.release_mode) return undefined;
    return {
      task: s.task_status ? { status: s.task_status, merge: s.merge ?? 'none' } : undefined,
      mergeWait: s.merge_wait,
      release: s.release,
      ...(s.merging ? { merging: true, ...(s.merging_since ? { mergeStarted: s.merging_since } : {}) } : {}),
      ...(s.release_mode ? { releaseMode: s.release_mode } : {}),
    };
  }
  if (!s.task || !holds) return undefined;
  const rawTask = holds.tasks?.get(s.task);
  const task = rawTask?.status && rawTask?.merge ? { status: rawTask.status, merge: rawTask.merge } : undefined;
  const mergeWait = holds.mergeWaits?.get(s.task);
  const release = holds.releases?.get(s.task);
  const mergeStarted = holds.merging?.get(s.task);
  const merging = mergeStarted !== undefined;
  const releaseMode = holds.releaseMode ?? undefined;
  if (!task && !mergeWait && !release && !merging && !releaseMode) return undefined;
  return {
    task,
    mergeWait,
    release,
    ...(merging ? { merging: true, mergeStarted } : {}),
    ...(releaseMode ? { releaseMode } : {}),
  };
}

/** The state the board shows: active release, active merge, merge queue, closing finish, or second opinion; limit over asleep. */
export function shownState(s: Judged, run: ReviewRun | null | undefined, hold?: TaskHold | null): ShownState {
  if (waitsForRelease(s, hold?.task, hold?.release)) return 'release';
  if (isMergingSession(s, hold?.task, hold?.merging, hold?.mergeWait)) return 'merging';
  if (waitsForMerge(s, hold?.task, hold?.mergeWait)) return 'merge';
  const done = closedSessionOutcome(s, hold?.task, hold?.release, hold?.mergeWait, hold?.releaseMode);
  if (done) return done;
  if (waitsForReview(s, run)) return 'review';
  return glyphState(s);
}

/** The session calls for the person: `waiting` or `needs_input` — not for release, merge, closing finish or second opinion. */
export function callsPerson(s: Judged, run: ReviewRun | null | undefined, hold?: TaskHold | null): boolean {
  return (
    (s.state === 'waiting' || s.state === 'needs_input') &&
    !waitsForRelease(s, hold?.task, hold?.release) &&
    !isMergingSession(s, hold?.task, hold?.merging, hold?.mergeWait) &&
    !waitsForMerge(s, hold?.task, hold?.mergeWait) &&
    !closedSessionOutcome(s, hold?.task, hold?.release, hold?.mergeWait, hold?.releaseMode) &&
    !waitsForReview(s, run)
  );
}

/** The words of what the session shows: release / active merge / merge queue / pre-close done / review / active repair / `sessionStateLabel`. */
export function shownLabel(
  s: Judged & Pick<SessionInfo, 'background_kinds' | 'end_reason' | 'agent'>,
  run: ReviewRun | null | undefined,
  hold?: TaskHold | null,
): string {
  if (waitsForRelease(s, hold?.task, hold?.release)) return RELEASE_WAIT_SESSION_LABEL;
  if (isMergingSession(s, hold?.task, hold?.merging, hold?.mergeWait)) return MERGE_ACTIVE_SESSION_LABEL;
  if (waitsForMerge(s, hold?.task, hold?.mergeWait)) return MERGE_WAIT_SESSION_LABEL;
  const done = closedSessionOutcome(s, hold?.task, hold?.release, hold?.mergeWait, hold?.releaseMode);
  if (done === 'released') return RELEASE_DONE_SESSION_LABEL;
  if (done === 'closed') return TASK_CLOSED_SESSION_LABEL;
  if (waitsForReview(s, run)) return REVIEW_WAIT_LABEL;
  const repair = repairSessionKind(s, hold?.task, hold?.release);
  if (repair) return REPAIR_LABEL[repair];
  return sessionStateLabel(s);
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
 * (`state_since`, else `updated`), phase overlays (`review` / `merging` / `release` / `released` / `closed`) — since
 * that phase began if later; an ended one — its end.
 */
export function shownSince(
  s: Pick<SessionInfo, 'state' | 'state_since' | 'updated' | 'ended'>,
  shown: ShownState | null,
  run: ReviewRun | null | undefined,
  hold?: TaskHold | null,
): number | null {
  if (shown === 'ended' || shown === 'crashed') return parseIso(s.ended) ?? parseIso(s.updated);
  const since = parseIso(s.state_since) ?? parseIso(s.updated);
  const later = (iso: string | undefined): number | null => {
    const began = parseIso(iso);
    return since == null ? began : began == null ? since : Math.max(since, began);
  };
  if (shown === 'review' && run) return later(run.started);
  if (shown === 'merging' && hold?.mergeStarted) return later(hold.mergeStarted);
  if (shown === 'release' && hold?.release?.started) return later(hold.release.started);
  if ((shown === 'released' || shown === 'closed') && hold?.release?.ended) return later(hold.release.ended);
  return since;
}

/** «сейчас», «3 мин», «2 ч», «4 дн» — how long the session is in its state, top right of its row. */
export function ageText(ms: number): string {
  const m = Math.floor(Math.max(0, ms) / 60_000);
  if (m < 1) return 'сейчас';
  if (m < 60) return `${m} мин`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h} ч` : `${Math.floor(h / 24)} дн`;
}
