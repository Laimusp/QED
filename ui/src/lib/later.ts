import { boardTimeZone } from './time';
import type { Task } from '@shared/api';
import { startAtFull, startAtMs, startAtShort } from '@shared/startat';

/**
 * A deferred task on the board (T-202, ui/design/task-later.md): a task in the queue whose card keeps a start time —
 * the board's server starts it by itself then, and its session asks nothing. What its mark and its menu item say.
 */

/** «Не запускать по времени» — the item of the card's «…», of the menu of its actions and of ⋮ of the panel. */
export const LATER_OFF_LABEL = 'Не запускать по времени';
export const LATER_OFF_SUB = 'останется в очереди как обычная задача';

/** The moment a task in the queue waits for, ms; null — an ordinary task, or one that waits no more (started, closed). */
export function laterAt(t: Pick<Task, 'status' | 'start_at'>): number | null {
  return t.status === 'backlog' ? startAtMs(t.start_at) : null;
}

/** What the mark says: the time while it is ahead, «запускается» once it has come (the server starts it within seconds). */
export function laterText(at: number, now: number): string {
  return at <= now ? 'запускается' : startAtShort(at, now, boardTimeZone());
}

/** What the mark means — its tooltip, with the whole time. */
export function laterHint(at: number): string {
  return `Отложенная задача: доска сама запустит её ${startAtFull(at, boardTimeZone())}, пока QED включён; агент ничего не спросит`;
}
