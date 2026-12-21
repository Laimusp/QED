/**
 * core: `qed defer T-042 "<время>"` / `qed defer T-042 --off` — the start time of a deferred task (T-202,
 * SPEC §«Карточка задачи» «Отложенная задача»). A task in the queue with `start_at` waits for that moment, in the board’s time zone: the board's
 * server starts it by itself then (`qed start --timer`), its session asks nothing. The command sets the time, changes
 * it, or takes it away — the card stays in the queue as an ordinary one. Only a task in the queue: one in work has
 * started already, a closed or dropped one starts no more.
 */
import { trustDeferred, untrustDeferred } from '../shared/deferred-trust.js';
import { taskRef } from '../shared/labels.js';
import type { Task } from '../shared/schema.js';
import { startAtIso, parseStartAt, startAtTimeZone, startAtFull, startAtMs } from '../shared/startat.js';
import { readTask, writeTask } from '../shared/store.js';
import { refuse, statusPhrase } from './common.js';
import { withoutStartAt } from './fsm.js';
import { deferredLines } from './new.js';

export interface DeferOptions {
  /** the time as typed, in the board’s time zone (`parseStartAt`) */
  at?: string;
  /** take the time away */
  off?: boolean;
  /** the moment «now», ms (tests); absent — now */
  nowMs?: number;
  json?: boolean;
}

export interface DeferResult {
  task: Task;
  /** false — the card was that way already: nothing was written */
  changed: boolean;
  /** the time the card had before, ms; null — none */
  was: number | null;
}

export function defer(root: string, id: string, o: DeferOptions = {}): DeferResult {
  const json = !!o.json;
  const at = o.at?.trim();
  if (at && o.off) refuse(json, ['укажи одно: время запуска или --off']);
  if (!at && !o.off) refuse(json, ['не названо время запуска → назови его («завтра 10:00») или убери запуск по времени (флаг --off)']);
  const task = readTask(root, id);
  const was = startAtMs(task.start_at);
  if (o.off) {
    untrustDeferred(root, id);
    if (was === null) return { task, changed: false, was };
    return { task: writeTask(root, withoutStartAt(task)), changed: true, was };
  }
  if (task.status !== 'backlog') refuse(json, [`${statusPhrase(task)} — время запуска ставится только задаче из очереди`]);
  const zone = startAtTimeZone();
  const when = parseStartAt(at!, o.nowMs ?? Date.now(), zone);
  if (!when.ok) refuse(json, [when.why]);
  const iso = startAtIso(when.at, zone);
  trustDeferred(root, id, iso);
  if (was === when.at) return { task, changed: false, was };
  return { task: writeTask(root, { ...task, start_at: iso }), changed: true, was };
}

/** What `qed defer` prints: one line per fact. */
export function deferLines(r: DeferResult): string[] {
  const ref = taskRef(r.task.id, r.task.title);
  const now = startAtMs(r.task.start_at);
  if (now === null) return [r.changed && r.was !== null ? `${ref}: запуск по времени убран (стоял ${startAtFull(r.was)}) — задача в очереди как обычная` : `${ref}: по времени и так не запускается`];
  const [first, ...rest] = deferredLines(r.task);
  return [`${ref}: ${first}${r.changed && r.was !== null ? ` (было ${startAtFull(r.was)})` : ''}`, ...rest];
}
