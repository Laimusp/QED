/**
 * What Claude's last line asks of the person, and who holds a session's turn (T-132, T-180, T-365): the labels Claude
 * waits with, the offer to close the task (no question), the second opinion, automatic merge queue and active release
 * that hold a session without calling the user. No dependencies — the board imports it too (schema.ts would bring YAML
 * into its bundle).
 */
import type { SessionClosing } from './api.js';
import type { MergeState, ReleaseMode, ReleaseRun, ReviewRun, SessionState, TaskStatus } from './schema.js';

/** Line labels Claude uses when it waits for the user (skills ask for them; the «Суть» style uses «Тебе:»). */
export const ASK_LABEL_RE = /^(?:тебе|нужно от тебя|нужен ответ|вопрос)\s*:/iu;

/**
 * What follows a label when it offers to close the task (T-132): «закрыть задачу — кнопка «Готово» на карточке или
 * фраза «закрой задачу»» (skill qed-task, the end of a work), «закрыть анализ — …», «закрыть вручную — …».
 */
const CLOSE_OFFER_RE = /^закр(?:ыть|ой)\s+(?:задачу|анализ|вручную)(?=$|[\s.,;:!…—–-])/iu;

/** The text after a label just offers to close the task and asks no question («Тебе: закрыть задачу или доделать?» asks). */
export function offersClosing(rest: string): boolean {
  return !/\?\s*$/.test(rest) && CLOSE_OFFER_RE.test(rest);
}

/**
 * `last_ask` asks the person something (T-180): a question or a request — not the bare offer to close the task
 * («Тебе: закрыть задачу — кнопка «Готово»…», T-132), the line Claude ends a work with while its second opinion goes.
 */
export function asksPerson(ask: string | null | undefined): boolean {
  const line = (ask ?? '').trim();
  return !!line && !offersClosing(line.replace(ASK_LABEL_RE, '').trim());
}

/**
 * The end of a work in a labelled line (T-203) wherever it stands: «…; закрыть анализ — «Готово» или «закрой задачу»»
 * closes the offer of tasks after an analysis (skill qed-task, «Конец анализа»). The dash and «Готово» make it the
 * closing hint, not a question about closing («Тебе: начинаю без него или сначала закрыть анализ?»).
 */
const CLOSE_HINT_RE = /закр(?:ыть|ой)\s+(?:задачу|анализ)\s*[—–-]\s*(?:кнопка\s+)?«Готово»/iu;

/**
 * Claude ended its work with this message (T-203): one of its labelled lines offers to close the task — «Тебе: закрыть
 * задачу — кнопка «Готово» на карточке…» (skill qed-task, the end of a work) — or ends an analysis with the closing
 * hint (`CLOSE_HINT_RE`). A turn that stopped for tests, background work or a question has no such line: a second
 * opinion ordered while Claude works starts on this one only. Markdown marks and fenced code are skipped, a bare label
 * takes the next line; one line (a `last_ask`) is a message too.
 */
export function endsWork(message: string | null | undefined): boolean {
  const lines: string[] = [];
  let fence = false;
  for (const raw of (message ?? '').split(/\r?\n/)) {
    if (/^\s*```/.test(raw)) {
      fence = !fence;
      continue;
    }
    if (fence) continue;
    const l = raw
      .replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|>\s*|\d+[.)]\s+)/u, '')
      .replace(/\*\*|__|`/g, '')
      .trim();
    if (l) lines.push(l);
  }
  for (let i = 0; i < lines.length; i++) {
    if (!ASK_LABEL_RE.test(lines[i])) continue;
    const text = /:\s*$/.test(lines[i]) && lines[i + 1] ? `${lines[i]} ${lines[i + 1]}` : lines[i];
    const rest = text.replace(ASK_LABEL_RE, '').trim();
    if (offersClosing(rest) || CLOSE_HINT_RE.test(rest)) return true;
  }
  return false;
}

/**
 * Claude of the session is still at its work (T-203): its turn goes on (starting, running, background work, a
 * permission, the limit), or it stopped to ask the person something before the work's end. A second opinion asked for
 * then waits for the end of the work (`endsWork`); a session that ended its work, asks nothing or is gone — it starts
 * at once. `last_message` — the whole last message when known (the end of an analysis may be cut off the ask).
 */
export function atWork(s: { state: SessionState; last_ask?: string; last_message?: string }): boolean {
  switch (s.state) {
    case 'starting':
    case 'running':
    case 'background':
    case 'needs_input':
    case 'limit':
      return true;
    case 'waiting':
      return asksPerson(s.last_ask) && !endsWork(s.last_ask) && !endsWork(s.last_message);
    default:
      return false;
  }
}

/** What of a second opinion tells whether it holds its session. */
export type ReviewHold = Pick<ReviewRun, 'status' | 'delivered' | 'outcome'>;

/**
 * The second opinion holds its task's session (T-180): the models look (`running`), or their answers are in and the
 * server is about to type `/qed-review` into the session (`ok`, neither delivered nor sorted) — the next move is the
 * server's, not the person's.
 */
export function reviewHolds(run: ReviewHold | null | undefined): boolean {
  return !!run && (run.status === 'running' || (run.status === 'ok' && !run.delivered && !run.outcome));
}

/**
 * The session waits only for the second opinion of its task (T-180, «ждёт второе мнение»): Claude ended its turn
 * (`waiting`) asking the person nothing — the offer to close the task is no question — and the review holds it
 * (`reviewHolds`), or one ordered while it worked starts now: its turn ended with the offer to close (`endsWork`,
 * T-203). Such a session calls nobody: no stripe, no «Ждут тебя», no sound, no push to the phone. A real question
 * calls as before, and `needs_input` (a permission, a window of Claude Code) always does; an order whose session
 * stopped without that offer holds nothing.
 */
export function waitsForReview(s: { state: SessionState; last_ask?: string }, run: ReviewHold | null | undefined): boolean {
  if (s.state !== 'waiting' || asksPerson(s.last_ask)) return false;
  return reviewHolds(run) || (run?.status === 'queued' && endsWork(s.last_ask));
}

/** What of a task's effective card tells whether it waits in the automatic merge queue or is closed (T-365). */
export interface MergeHoldTask {
  status: TaskStatus | string;
  merge: MergeState | string;
}

/** What of a `merge_waits` entry tells whether an obstacle blocks automatic merging (T-365). */
export interface MergeHoldWait {
  reason: string;
}

/** What of a release tells whether post-merge release is actively running (T-365). */
export type ReleaseHold = Pick<ReleaseRun, 'status'>;

/**
 * Automatic merge queue wait reasons that resolve without the user's intervention:
 * - `busy` / `queued` (main checkout busy or batching with other waiting branches),
 * - `base` (waiting for a base task's branch to land first).
 * Anything else in `merge_waits` (`trust`, `deps`, `dirty`, `exit`, `close`, unknown reason) is an obstacle that must
 * not be hidden behind a silent wait state.
 */
const AUTO_MERGE_WAIT_REASONS: ReadonlySet<string> = new Set(['busy', 'queued', 'base']);

/** true when a `merge_waits` entry reports an obstacle or error that stops automatic merging (T-365). */
export function mergeWaitBlocked(wait: MergeHoldWait | null | undefined): boolean {
  if (!wait) return false;
  const r = (wait.reason ?? '').trim();
  return !r || !AUTO_MERGE_WAIT_REASONS.has(r);
}

const isSleepingHold = (s: { state: SessionState; asleep?: string }): boolean =>
  !!s.asleep && s.state !== 'waiting' && s.state !== 'needs_input';

/**
 * The session of a closed task waits in the automatic merge queue (`merge === 'waiting'`, no blocking obstacle in
 * `merge_waits`) and asks the person nothing (T-365, T-378, «ждёт слияния»): no stripe, no «Ждут тебя», no sound,
 * no push. Also covers background `qed done`/`qed merge` (`closing: 'bg'`) while queued. Real questions (`asksPerson`),
 * `needs_input`, merge failures (`conflict`/`failed`/`pending`) and obstacles (`trust`, `deps`, `dirty`, `exit`) still call.
 */
export function waitsForMerge(
  s: { state: SessionState; last_ask?: string; asleep?: string; closing?: SessionClosing },
  task: MergeHoldTask | null | undefined,
  wait?: MergeHoldWait | null,
): boolean {
  if (isSleepingHold(s)) return false;
  if (s.state === 'waiting') {
    if (asksPerson(s.last_ask)) return false;
  } else if (s.state === 'background') {
    if (s.closing !== 'bg') return false;
  } else {
    return false;
  }
  return task?.status === 'done' && task.merge === 'waiting' && !mergeWaitBlocked(wait);
}

/**
 * The session's task branch is actively merging or running merge checks right now (T-378, «идёт слияние»):
 * - `merging === true` (`merging.json` / `MergeQueue` / «Влить ветку» actively merging), OR
 * - `state === 'background' && closing === 'bg'` (background `qed done`/`qed merge` running before queue/release/close).
 * Static lilac branch icon, does not call the user. Real questions on `waiting`, `needs_input`, `asleep`, obstacles
 * and dropped tasks are never hidden.
 */
export function isMergingSession(
  s: { state: SessionState; last_ask?: string; asleep?: string; closing?: SessionClosing },
  task: MergeHoldTask | null | undefined,
  merging: boolean | null | undefined,
  wait?: MergeHoldWait | null,
): boolean {
  if (isSleepingHold(s)) return false;
  if (s.state === 'waiting') {
    if (asksPerson(s.last_ask)) return false;
  } else if (s.state !== 'background' && s.state !== 'running') {
    return false;
  }
  if (task?.status === 'dropped' || mergeWaitBlocked(wait)) return false;
  if (merging) return true;
  if (s.state === 'background' && s.closing === 'bg') {
    if (task?.status === 'done' && (task.merge === 'waiting' || task.merge === 'none')) return false;
    return true;
  }
  return false;
}

/**
 * The session of a closed task waits for an active post-merge release (`release.status === 'running'`) and asks the
 * person nothing (T-365, T-378, «идёт выкладка»): covers `waiting`, `background` and synchronous `running` (`qed done` /
 * `qed release run`), no false call. Failed releases (`failed`), real questions, `needs_input`, `asleep`, dropped tasks
 * and merge conflicts/failures are never hidden; allows transient `merge: 'waiting'`/`'pending'` or delayed `task`.
 */
export function waitsForRelease(
  s: { state: SessionState; last_ask?: string; asleep?: string },
  task: MergeHoldTask | null | undefined,
  release: ReleaseHold | null | undefined,
): boolean {
  if (release?.status !== 'running') return false;
  if (isSleepingHold(s)) return false;
  if (s.state === 'waiting') {
    if (asksPerson(s.last_ask)) return false;
  } else if (s.state !== 'background' && s.state !== 'running') {
    return false;
  }
  return !task || (task.status !== 'dropped' && task.merge !== 'conflict' && task.merge !== 'failed');
}

export type ClosedSessionOutcome = 'released' | 'closed';

/**
 * Final pre-auto-close state of a closing session after merge (and release, if any) succeeded (T-378):
 * `'released'` («выкладка завершена») when `release.status === 'ok'` (including `manual`), `'closed'` («задача закрыта»)
 * when release was skipped or no command release applies. Static green checkmark, no call and no push.
 * Requires runtime `s.closing` so a session manually opened on an already-closed task still calls as before.
 */
export function closedSessionOutcome(
  s: { state: SessionState; last_ask?: string; asleep?: string; closing?: SessionClosing },
  task: MergeHoldTask | null | undefined,
  release: ReleaseHold | null | undefined,
  wait?: MergeHoldWait | null,
  releaseMode?: ReleaseMode | null,
): ClosedSessionOutcome | null {
  if (!s.closing || isSleepingHold(s)) return null;
  if (s.state !== 'waiting' && s.state !== 'background' && s.state !== 'running') return null;
  if (s.state === 'waiting' && asksPerson(s.last_ask)) return null;
  if (s.state === 'background' && s.closing !== 'bg') return null;
  if (task?.status !== 'done' || task.merge !== 'none') return null;
  if (mergeWaitBlocked(wait)) return null;
  if (release?.status === 'running' || release?.status === 'failed') return null;
  if (release?.status === 'ok') return 'released';
  if (release?.status === 'skipped') return 'closed';
  if (releaseMode === 'command' && s.state === 'running') return null;
  return 'closed';
}

export type RepairKind = 'conflict' | 'checks' | 'release';

/**
 * Active repair of a failed merge or release on a closed task (T-378): keeps the normal green `running` circle and
 * replaces «Claude/Codex/Antigravity работает» on the second line with «чинит конфликт», «чинит проверку слияния»,
 * or «чинит выкладку».
 */
export function repairSessionKind(
  s: { state: SessionState; asleep?: string },
  task: MergeHoldTask | null | undefined,
  release: ReleaseHold | null | undefined,
): RepairKind | null {
  if (s.state !== 'running' || s.asleep) return null;
  if (task?.status !== 'done') return null;
  if (task.merge === 'conflict') return 'conflict';
  if (task.merge === 'failed') return 'checks';
  if (task.merge === 'none' && release?.status === 'failed') return 'release';
  return null;
}
