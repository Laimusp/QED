/**
 * The release after a task's closing as the card shows it (T-067, SPEC §«Интерфейс»): a chip by the outcome and, when it failed,
 * the line «влито, не выложено: <шаг>» — the branch is in, the project is not out, the task's session fixes it.
 *
 * T-138: a merge that needed no release (an analysis, documents — only files of `release.skip`) shows nothing; «без
 * выкладки» is the person's own «закрой без выкладки» (`asked`): the code is in, the project is not out, on purpose.
 * T-192: «выложено вручную» is the person's «уже залил» (ok with `manual`): out, by hand, past the release command.
 * T-204: ok with `by` — the task's own release failed, a later release of the project took its merge out.
 */
import type { MergeWait, ReleaseRun, Task } from '@shared/api';
import { MERGE_HINT, MERGE_WAIT_PREFIX, RELEASE_MANUAL_LABEL, RELEASE_STATUS_LABEL, taskRef } from '@shared/labels';

/** The chip's classes: going is accent, a failure a warning, out is ok, skipped on the person's words a quiet fact. */
export const RELEASE_CHIP: Record<ReleaseRun['status'], string> = { running: 'chip accent', ok: 'chip ok', failed: 'chip warn', skipped: 'chip quiet' };

const STEP = 'команда выкладки';

/** Does the card show the release: everything but a merge that needed none. */
export function releaseShown(r: ReleaseRun | null | undefined): r is ReleaseRun {
  return !!r && (r.status !== 'skipped' || r.asked === true);
}

/** The chip's words: the status, and «выложено вручную» for the person's «уже залил». */
export function releaseLabel(r: ReleaseRun): string {
  return r.status === 'ok' && r.manual ? RELEASE_MANUAL_LABEL : RELEASE_STATUS_LABEL[r.status];
}

/** The chip's tooltip: what the chip means, the broken step and why, or the person's words; then what the script asked to say. */
export function releaseTitle(r: ReleaseRun): string {
  const what =
    r.status === 'failed'
      ? `шаг «${r.step ?? STEP}»: ${r.reason ?? 'причина не известна'}`
      : r.status === 'skipped'
        ? (r.step ?? 'закрыто без выкладки — так сказали')
        : r.status === 'ok'
          ? r.manual
            ? 'проект выложили вручную — так сказали; команда выкладки не запускалась'
            : r.by
              ? `выложено вместе с ${taskRef(r.by, r.by_title)}: своя выкладка задачи не прошла`
              : 'после слияния прошла выкладка проекта'
          : 'идёт выкладка проекта после слияния';
  return [what, ...(r.notes ?? [])].join('\n');
}

/** The line under a failed release. */
export function releaseFailedLine(r: ReleaseRun): string {
  return `влито, не выложено: ${r.step ?? STEP}`;
}

/**
 * The line under a card whose branch waits for more than a busy main checkout (T-193): the reason in the words of the
 * merge command — the server shows them whether it knows the reason or not.
 */
export function mergeWaitLine(w: MergeWait): string {
  return `${MERGE_WAIT_PREFIX}: ${w.message}`;
}

/** The merge chip's tooltip: why the branch waits when the server said it, else what the mark means. */
export function mergeTitle(m: Task['merge'], w?: MergeWait | null): string {
  return m === 'waiting' && w ? mergeWaitLine(w) : MERGE_HINT[m];
}

/** The merge chip's classes: waiting for the queue needs nobody — a quiet fact; the rest wait for the task's session or a button. */
export function mergeChip(m: Task['merge']): string {
  return m === 'waiting' ? 'chip quiet' : 'chip warn';
}

/**
 * «Влить ветку» (T-161): git refused the merge (`pending`), or the checks failed on it (`failed`) — the session of the task
 * may never have got it (the board could not open one), and a failure that was not the branch's (broken packages) passes
 * on a second try. `waiting` the board's queue merges by itself; `conflict` the task's session resolves.
 */
export function canMergeAgain(m: Task['merge']): boolean {
  return m === 'pending' || m === 'failed';
}
