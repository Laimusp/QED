/**
 * Board drag-and-drop rules: what dropping a card on a column does. The same actions as the panel buttons —
 * a drop never invents a transition the CLI would refuse (SPEC §«Карточка задачи»): start backlog → doing, pause doing → backlog,
 * «Готово» asks Claude to close the task with a decision record (the card moves only after `qed done`), drop needs
 * a reason (asked in the panel).
 */
import type { Task, TaskStatus } from '@shared/api';
import { MERGE_LABEL, taskRef } from '@shared/labels';

export type DropKind = 'start' | 'pause' | 'finish' | 'drop';

export interface DropRule {
  ok: boolean;
  kind: DropKind | null;
  /** shown in the drop slot while the card hovers the column */
  label: string;
}

/** Only live work moves: done/dropped cards are history. */
export function canDrag(status: TaskStatus): boolean {
  return status === 'backlog' || status === 'doing';
}

/**
 * depends_on entries that still hold the start — mirrors core `openDependencies`: a missing task counts as open, an
 * analysis never holds a task (whatever its status; what it found reaches the task through `builds_on`), a task whose
 * branch did not merge (`merge: pending`) holds it even when closed — a new working copy starts from the main branch
 * and would not have its code; the rest — until done or dropped.
 */
export function openDeps(task: Task, byId: ReadonlyMap<string, Task>): string[] {
  return task.depends_on.filter((d) => {
    const t = byId.get(d);
    if (!t) return true;
    if (t.kind === 'analysis') return false;
    if (t.merge === 'pending') return true;
    return t.status !== 'done' && t.status !== 'dropped';
  });
}

/** A dependency for people: «T-002 «…»»; one whose branch did not merge says so — that is why it holds the start. */
export function depRef(id: string, byId: ReadonlyMap<string, Task>, max?: number): string {
  const t = byId.get(id);
  const ref = taskRef(id, t?.title, max);
  return t?.merge === 'pending' ? `${ref} (${MERGE_LABEL.pending})` : ref;
}

/** Rule for dropping `task` (now in `from`) on `to`; null = no action (its own column, or a card that cannot move). */
export function dropRule(task: Task, from: TaskStatus, to: TaskStatus, byId: ReadonlyMap<string, Task>): DropRule | null {
  if (to === from || !canDrag(from)) return null;
  if (to === 'dropped') return { ok: true, kind: 'drop', label: 'Отменить задачу — спрошу причину' };
  if (from === 'backlog') {
    if (to === 'doing') {
      const open = openDeps(task, byId);
      if (open.length) return { ok: false, kind: null, label: `Ждёт незакрытые задачи: ${open.map((id) => depRef(id, byId, 24)).join(', ')}` };
      return { ok: true, kind: 'start', label: 'Начать — откроется сессия' };
    }
    if (to === 'done') return { ok: false, kind: null, label: 'Закрыть можно только задачу в работе' };
  }
  if (from === 'doing') {
    if (to === 'backlog') return { ok: true, kind: 'pause', label: 'Вернуть в очередь' };
    if (to === 'done') return { ok: true, kind: 'finish', label: 'Агент закроет задачу записью решения' };
  }
  return null;
}
