/**
 * What a session shows and whether it calls for the person (T-365, T-378, ui/design/sessions.md): its own state;
 * asleep at the limit — the limit's (`glyphState`); «идёт выкладка» (`waitsForRelease`), «идёт слияние» (`isMergingSession`),
 * «ждёт слияния» (`waitsForMerge`), «выкладка завершена» / «задача закрыта» (`closedSessionOutcome`) — its own glyph,
 * and no call (no stripe, «Ждут тебя», «(N) QED», sound). Active repair on a closed task keeps the green `running`
 * glyph and swaps the second line to «чинит конфликт» / «чинит проверку слияния» / «чинит выкладку»
 * (`repairSessionKind`). Pure — the store and the components pass the data in.
 */
import type { AwaySession, MergeWait, ReleaseMode, ReleaseRun, SessionInfo, SessionState, Task } from '@shared/api';
import {
  MERGE_ACTIVE_SESSION_LABEL,
  MERGE_WAIT_SESSION_LABEL,
  RELEASE_DONE_SESSION_LABEL,
  RELEASE_WAIT_SESSION_LABEL,
  REPAIR_CONFLICT_LABEL,
  REPAIR_MERGE_CHECK_LABEL,
  REPAIR_RELEASE_LABEL,
  TASK_CLOSED_SESSION_LABEL,
  sessionStateLabel,
} from '@shared/labels';
import { closedSessionOutcome, isMergingSession, repairSessionKind, waitsForMerge, waitsForRelease, type RepairKind } from '@shared/asks';
import { glyphState } from './sleep';
import { parseIso } from './time';

/** A session's state as the board shows it: its own (asleep — `limit`), merge queue/active merge, release, or pre-close done. */
export type ShownState = SessionState | 'merge' | 'merging' | 'release' | 'released' | 'closed';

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

/** Another project's session (`AppState.away`): it carries its project — and its task's merge/release — itself. */
const isAway = (s: SessionInfo | AwaySession): s is AwaySession => typeof (s as Partial<AwaySession>).repo === 'string';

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

/** The state the board shows: active release, active merge, merge queue, closing finish; limit over asleep. */
export function shownState(s: Judged, hold?: TaskHold | null): ShownState {
  if (waitsForRelease(s, hold?.task, hold?.release)) return 'release';
  if (isMergingSession(s, hold?.task, hold?.merging, hold?.mergeWait)) return 'merging';
  if (waitsForMerge(s, hold?.task, hold?.mergeWait)) return 'merge';
  const done = closedSessionOutcome(s, hold?.task, hold?.release, hold?.mergeWait, hold?.releaseMode);
  if (done) return done;
  return glyphState(s);
}

/** The session calls for the person: `waiting` or `needs_input` — not for release, merge or closing finish. */
export function callsPerson(s: Judged, hold?: TaskHold | null): boolean {
  return (
    (s.state === 'waiting' || s.state === 'needs_input') &&
    !waitsForRelease(s, hold?.task, hold?.release) &&
    !isMergingSession(s, hold?.task, hold?.merging, hold?.mergeWait) &&
    !waitsForMerge(s, hold?.task, hold?.mergeWait) &&
    !closedSessionOutcome(s, hold?.task, hold?.release, hold?.mergeWait, hold?.releaseMode)
  );
}

/** The words of what the session shows: release / active merge / merge queue / pre-close done / active repair / `sessionStateLabel`. */
export function shownLabel(
  s: Judged & Pick<SessionInfo, 'background_kinds' | 'end_reason' | 'agent'>,
  hold?: TaskHold | null,
): string {
  if (waitsForRelease(s, hold?.task, hold?.release)) return RELEASE_WAIT_SESSION_LABEL;
  if (isMergingSession(s, hold?.task, hold?.merging, hold?.mergeWait)) return MERGE_ACTIVE_SESSION_LABEL;
  if (waitsForMerge(s, hold?.task, hold?.mergeWait)) return MERGE_WAIT_SESSION_LABEL;
  const done = closedSessionOutcome(s, hold?.task, hold?.release, hold?.mergeWait, hold?.releaseMode);
  if (done === 'released') return RELEASE_DONE_SESSION_LABEL;
  if (done === 'closed') return TASK_CLOSED_SESSION_LABEL;
  const repair = repairSessionKind(s, hold?.task, hold?.release);
  if (repair) return REPAIR_LABEL[repair];
  return sessionStateLabel(s);
}

/**
 * Since when the session shows what it shows (ms; null — not known): a live one — since it got its state
 * (`state_since`, else `updated`), phase overlays (`merging` / `release` / `released` / `closed`) — since
 * that phase began if later; an ended one — its end.
 */
export function shownSince(
  s: Pick<SessionInfo, 'state' | 'state_since' | 'updated' | 'ended'>,
  shown: ShownState | null,
  hold?: TaskHold | null,
): number | null {
  if (shown === 'ended' || shown === 'crashed') return parseIso(s.ended) ?? parseIso(s.updated);
  const since = parseIso(s.state_since) ?? parseIso(s.updated);
  const later = (iso: string | undefined): number | null => {
    const began = parseIso(iso);
    return since == null ? began : began == null ? since : Math.max(since, began);
  };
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
