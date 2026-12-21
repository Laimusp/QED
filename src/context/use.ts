/**
 * `qed use T-030 D-…` / `qed unuse T-030 D-…` — the task builds on a decision record (mostly a closed analysis), or no
 * longer does (SPEC §«Карточка задачи», `builds_on`). A person's choice: the entry is `manual: true`, a repeated link search keeps it.
 * The card gets its «Связи» rebuilt. The record is looked for in the task's folder, the main checkout and the folder
 * the command runs in — an analysis closed in its own worktree is there before its branch is merged.
 * Refusals → exit 1 (`ValidationFailure`): stderr — the line, `--json` — `{ok:false, task, error}` on stdout as well.
 */
import type { Command } from 'commander';
import { LIMITS, RECORD_ID_RE, TASK_ID_RE, type BuildsOn, type DecisionRecord, type Task } from '../shared/schema.js';
import { RECORD_STATUS_LABEL, RELATION_LABEL, TASK_STATUS_LABEL, shorten, taskRef } from '../shared/labels.js';
import { readTask, taskExists, taskRootFor, writeTask } from '../shared/store.js';
import {
  type TitleOf,
  bodyWithLinks,
  conflictsSettled,
  isReplaced,
  latestSuccessor,
  listRecordsSafe,
  listRecordsWithMain,
  listTasksSafe,
  plainText,
  rootFrom,
  titleLookup,
  withMainTitles,
} from './common.js';

/** A refusal by the rules: one line for people, «что не так → что сделать». */
export class UseRefusal extends Error {}

export interface UseResult {
  /** the card as written */
  task: Task;
  /** the record the command was about; null — `unuse` of a record no folder has any more */
  record: DecisionRecord | null;
  /** the entry `use` wrote; `unuse` — the one it removed */
  entry: BuildsOn;
  /** e.g. a reason cut to LIMITS.reasonChars */
  warnings: string[];
  titleOf: TitleOf;
}

/** How a made-up id appears in a refusal: one short line. */
const shown = (id: string) => shorten(id, 40);

/**
 * Records of the task's folder, then the main checkout's, then those of the folder the command runs in — the first
 * copy of an id wins (a file is named by its record's id, so the others are not even read).
 */
export function recordsForTask(taskRoot: string, callerRoot: string): DecisionRecord[] {
  const near = listRecordsWithMain(taskRoot).records;
  return [...near, ...listRecordsSafe(callerRoot, new Set(near.map((r) => r.id))).records];
}

/** The task's card in its folder, while it may still change (in the queue or in work). */
function writableTask(callerRoot: string, taskId: string): { root: string; task: Task } {
  const id = taskId.trim();
  if (!TASK_ID_RE.test(id)) throw new UseRefusal(`задача ${shown(id)} не найдена`);
  const root = taskRootFor(callerRoot, id);
  if (!taskExists(root, id)) throw new UseRefusal(`задача ${id} не найдена`);
  const task = readTask(root, id);
  if (task.status === 'done' || task.status === 'dropped') {
    throw new UseRefusal(`${taskRef(task.id, task.title)} ${TASK_STATUS_LABEL[task.status]} — карточку можно менять, только пока задача в очереди или в работе`);
  }
  return { root, task };
}

/**
 * Writes `builds_on` and the «Связи» rebuilt with it: a record built on now may settle a conflict of the card, one
 * removed may make it live again (`conflictsSettled`, T-177).
 */
function writeBuildsOn(root: string, t: Task, list: BuildsOn[], titleOf: TitleOf, records: readonly DecisionRecord[]): Task {
  const card: Task = { ...t, builds_on: list.length ? list : undefined };
  return writeTask(root, { ...card, body: bodyWithLinks(card, titleOf, undefined, conflictsSettled(card, records)) });
}

/**
 * `qed use`: the task builds on `recordId`. The record must stand — not the task's own, not rejected, not replaced
 * (the refusal names the replacement), not a draft. An entry already there becomes the person's (`manual`), its reason
 * changes only when `reason` is given. `reason` — one line without the closing period, cut to LIMITS.reasonChars.
 */
export function useRecord(callerRoot: string, taskId: string, recordId: string, reason?: string): UseResult {
  const { root, task: t } = writableTask(callerRoot, taskId);
  const records = recordsForTask(root, callerRoot);
  const titleOf = withMainTitles(root, titleLookup(listTasksSafe(root).tasks, records));
  const ref = (id: string) => taskRef(id, titleOf(id));
  const rid = recordId.trim();
  const rec = RECORD_ID_RE.test(rid) ? records.find((r) => r.id === rid) : undefined;
  if (!rec) throw new UseRefusal(`запись ${shown(rid)} не найдена ни в папке задачи, ни в основной папке`);
  if (rec.task === t.id) throw new UseRefusal(`${ref(rec.id)} — запись самой задачи ${ref(t.id)} → опираться можно только на записи других задач`);
  if (rec.status === 'rejected') throw new UseRefusal(`${ref(rec.id)} ${RECORD_STATUS_LABEL.rejected} — опираться на неё нельзя`);
  if (isReplaced(records, rec)) {
    const next = latestSuccessor(records, rec.id);
    throw new UseRefusal(
      next
        ? `${ref(rec.id)} ${RECORD_STATUS_LABEL.superseded} записью ${ref(next.id)} → привяжи её (qed use ${t.id} ${next.id})`
        : `${ref(rec.id)} ${RECORD_STATUS_LABEL.superseded}, а действующей замены нет — опираться на неё нельзя`,
    );
  }
  if (rec.status === 'draft') {
    // closing an analysis binds its record right before or after `qed done` (skill qed-done)
    throw new UseRefusal(
      `${ref(rec.id)} — ${RECORD_STATUS_LABEL.draft}: поставь в записи status: accepted (класс 2 — provisional) и повтори; запись чужой задачи — привяжи после её закрытия`,
    );
  }

  const warnings: string[] = [];
  let text: string | undefined;
  if (reason !== undefined) {
    text = plainText(reason);
    if (text.length > LIMITS.reasonChars) {
      warnings.push(`причина длиннее ${LIMITS.reasonChars} символов — обрезана`);
      text = shorten(text, LIMITS.reasonChars);
    }
  }
  const list = (t.builds_on ?? []).map((b) => ({ ...b }));
  let entry = list.find((b) => b.decision === rec.id);
  if (entry) {
    entry.manual = true;
    if (text !== undefined) entry.reason = text;
  } else {
    entry = { decision: rec.id, reason: text ?? '', manual: true };
    list.push(entry);
  }
  return { task: writeBuildsOn(root, t, list, titleOf, records), record: rec, entry, warnings, titleOf };
}

/** `qed unuse`: the task no longer builds on `recordId` — the entry goes, whoever set it. */
export function unuseRecord(callerRoot: string, taskId: string, recordId: string): UseResult {
  const { root, task: t } = writableTask(callerRoot, taskId);
  const records = recordsForTask(root, callerRoot);
  const titleOf = withMainTitles(root, titleLookup(listTasksSafe(root).tasks, records));
  const rid = recordId.trim();
  const entry = (t.builds_on ?? []).find((b) => b.decision === rid);
  if (!entry) throw new UseRefusal(`${taskRef(t.id, t.title)} не ${RELATION_LABEL.builds_on} ${RECORD_ID_RE.test(rid) ? taskRef(rid, titleOf(rid)) : shown(rid)} — убирать нечего`);
  const list = (t.builds_on ?? []).filter((b) => b.decision !== rid);
  const record = records.find((r) => r.id === rid) ?? null;
  return { task: writeBuildsOn(root, t, list, titleOf, records), record, entry, warnings: [], titleOf };
}

/** The line for people: «T-030 «…»: опирается на D-… «…» — причина» / «T-030 «…»: больше не опирается на D-… «…»». */
export function renderUse(r: UseResult, removed = false): string {
  const t = taskRef(r.task.id, r.task.title);
  const rec = taskRef(r.entry.decision, r.titleOf(r.entry.decision));
  if (removed) return `${t}: больше не ${RELATION_LABEL.builds_on} ${rec}`;
  return `${t}: ${RELATION_LABEL.builds_on} ${rec}${r.entry.reason ? ` — ${r.entry.reason}` : ''}`;
}

async function run(program: Command, task: string, json: boolean | undefined, act: (root: string) => UseResult, removed: boolean): Promise<void> {
  const { ValidationFailure } = await import('../cli.js');
  const root = rootFrom(program);
  let r: UseResult;
  try {
    r = act(root);
  } catch (e) {
    if (!(e instanceof UseRefusal)) throw e;
    if (json) process.stdout.write(JSON.stringify({ ok: false, task, error: e.message }) + '\n');
    // the line goes to stderr under --json too: the server shows a refusal from there (outputLines)
    throw new ValidationFailure([e.message]);
  }
  // the card in git at once in the main checkout (T-204): an uncommitted one would hold a branch that touches it
  const { commitTaskCard } = await import('../shared/mainlock.js');
  commitTaskCard(taskRootFor(root, r.task.id), r.task.id, r.task.title, `${removed ? 'больше не опирается' : 'опирается'} на ${r.entry.decision}`);
  for (const w of r.warnings) process.stderr.write(`предупреждение: ${w}\n`);
  if (json) process.stdout.write(JSON.stringify({ ok: true, task: r.task.id, builds_on: r.task.builds_on ?? [] }) + '\n');
  else process.stdout.write(renderUse(r, removed) + '\n');
}

export async function useCommand(program: Command, task: string, record: string, opts: { reason?: string; json?: boolean }): Promise<void> {
  await run(program, task, opts.json, (root) => useRecord(root, task, record, opts.reason), false);
}

export async function unuseCommand(program: Command, task: string, record: string, opts: { json?: boolean }): Promise<void> {
  await run(program, task, opts.json, (root) => unuseRecord(root, task, record), true);
}
