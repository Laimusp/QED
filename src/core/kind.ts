/**
 * core: `qed kind T-042 <analysis|task>` — the kind of a task chosen by a person (SPEC §«Карточка задачи»). An analysis finds out,
 * compares and chooses: its outcome is a write-up `.qed/analysis/T-NNN.md` and a decision record, the project's code
 * stays as it is; an implementation changes the project. Writes `kind` (only an analysis has the field) and
 * `kind_manual: true`: `qed link` keeps a kind chosen by hand. Allowed while the task is in the backlog or in work.
 * `parseKind` also checks `qed new --kind`.
 */
import { TASK_FIELD_LABEL, TASK_KIND_LABEL, taskRef } from '../shared/labels.js';
import { TASK_KINDS, isTaskKind, taskKind, type Task, type TaskKind } from '../shared/schema.js';
import { readTask, writeTask } from '../shared/store.js';
import { refuse, statusPhrase } from './common.js';

/** `analysis` / `task` in any case, or their labels «анализ» / «реализация» (Claude may write those); null — neither. */
export function parseKind(v: string): TaskKind | null {
  const s = v.trim().toLowerCase();
  if (isTaskKind(s)) return s;
  return TASK_KINDS.find((k) => TASK_KIND_LABEL[k] === s) ?? null;
}

/** The refusal for a kind `parseKind` does not know: «вид «X» — бывает analysis (анализ) или task (реализация)». */
export function kindProblem(v: string): string {
  return `вид «${v.trim()}» — бывает analysis (${TASK_KIND_LABEL.analysis}) или task (${TASK_KIND_LABEL.task})`;
}

/** «T-030 «Как делить задачи»: вид — анализ» */
export function kindLine(t: Pick<Task, 'id' | 'title' | 'kind'>): string {
  return `${taskRef(t.id, t.title)}: ${TASK_FIELD_LABEL.kind} — ${TASK_KIND_LABEL[taskKind(t)]}`;
}

export interface KindResult {
  task: Task;
  /** false — the card already had this kind, chosen by hand: nothing was written */
  changed: boolean;
}

export function setKind(root: string, id: string, raw: string, o: { json?: boolean } = {}): KindResult {
  const json = !!o.json;
  const kind = parseKind(raw);
  if (!kind) refuse(json, [kindProblem(raw)]);
  const task = readTask(root, id);
  if (task.status === 'done' || task.status === 'dropped')
    refuse(json, [`${statusPhrase(task)} — вид можно менять, только пока задача в очереди или в работе`]);
  // the same kind the link search set is confirmed by hand: the flag is written, so a later search keeps it
  if (taskKind(task) === kind && task.kind_manual) return { task, changed: false };
  const next: Task = { ...task, kind_manual: true };
  if (kind === 'analysis') next.kind = 'analysis';
  else delete next.kind;
  return { task: writeTask(root, next), changed: true };
}
