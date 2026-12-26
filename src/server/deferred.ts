/**
 * The starts of deferred tasks (T-202, SPEC §«Сессии, обработчики, живое состояние» «Отложенные задачи»): a task in
 * the queue whose card keeps `start_at` — a moment, Moscow's time — is started by the board's server itself once that
 * moment has come. The cards are the schedule: nothing else is kept, so a task made by a session's `qed new --at`, one
 * whose time `qed defer` changed, and one from before a restart are all found on the next pass. A time that passed
 * while the server was off starts on its first pass — late, and the card's note says by how much.
 *
 * Every {@link DEFERRED_EVERY_MS} the server goes over every project it knows, not only the one the board shows, and
 * opens the session of each task that is due as «В работу» would, with `timer`: `qed start --timer` takes the time off
 * the card and writes the note its session reads — nobody is there to answer, so it asks nothing, works by the card
 * and waits for the person with its result. A task in work has no `start_at`, so a start is never repeated.
 *
 * A start that failed (no worktree, `qed start` refused, no Claude Code) is tried again after {@link DEFERRED_RETRY_MS}
 * — the card keeps its time; the board and the phone hear of it once per task.
 */
import { shorten, taskRef } from '../shared/labels.js';
import type { Task } from '../shared/schema.js';
import { startAtFull, startAtMs } from '../shared/startat.js';
import type { PushNotice } from './remote/notifier.js';
import { rootKey } from './state.js';

/** How often the cards are looked at: a task starts no later than this past its time. */
export const DEFERRED_EVERY_MS = 15_000;
/** The first pass after the server started: its projects and terminals are up by then. */
export const DEFERRED_FIRST_MS = 5_000;
/** A failed start is tried again after these, the last one from then on. */
export const DEFERRED_RETRY_MS = [60_000, 5 * 60_000, 15 * 60_000] as const;

export interface DeferredHost {
  log(line: string): void;
  /** every project the server knows: the open one, the recent and pinned ones, those with live sessions */
  projects(): string[];
  /** the project's cards as the board shows them (a worktree's copy over the main one) */
  tasks(root: string): Task[];
  /** the task in `root` has a live session, whatever it does now */
  hasSession(root: string, task: string): boolean;
  /** true iff this deferred start (`start_at` moment `at`) was scheduled locally on this PC (T-279 K1) */
  trusted(root: string, task: string, at: number): boolean;
  /**
   * opens the session of the deferred task in its project (`CreateSessionRequest.timer`); rejects when it does not
   * start. false — the session is another request's (a person pressed «В работу» at the same moment): not the clock's start
   */
  openSession(root: string, task: string): Promise<boolean>;
  toast(level: 'info' | 'warn' | 'error', message: string): void;
  /** «проект · T-004 «…»» for a project the board does not show; the open project's — as it is */
  projectRef(root: string, ref: string): string;
  /** a call for attention to the phone (a start that failed) */
  notice?(n: PushNotice): void;
}

/** The key of a task across projects (task ids repeat in them). */
const taskKey = (root: string, id: string): string => `${rootKey(root)}|${id}`;

/** A task in the queue that waits for its time: the moment, ms; null — an ordinary task or one not in the queue. */
export function waitsFor(t: Task): number | null {
  return t.status === 'backlog' ? startAtMs(t.start_at) : null;
}

interface Failure {
  /** how many starts failed in a row */
  tries: number;
  /** not tried again before this, ms */
  next: number;
}

export class DeferredStarts {
  private timer: ReturnType<typeof setInterval> | null = null;
  private first: ReturnType<typeof setTimeout> | null = null;
  private pass: Promise<void> | null = null;
  /** starts that failed, by {@link taskKey}: when to try again; forgotten once the card waits no more */
  private readonly failed = new Map<string, Failure>();
  /** the last line of the journal by its source (a project, a task): never the same each pass */
  private readonly logged = new Map<string, string>();

  constructor(
    private readonly host: DeferredHost,
    private readonly everyMs = DEFERRED_EVERY_MS,
    private readonly now: () => number = () => Date.now(),
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.everyMs);
    this.timer.unref?.();
    this.first = setTimeout(() => void this.tick(), Math.min(DEFERRED_FIRST_MS, this.everyMs));
    this.first.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.first) clearTimeout(this.first);
    this.timer = null;
    this.first = null;
  }

  /** One pass over the deferred tasks of every project the server knows; a pass going — that one. */
  tick(): Promise<void> {
    this.pass ??= this.runPass()
      .catch((e) => this.host.log(`отложенные задачи: ${(e as Error).message}`))
      .finally(() => {
        this.pass = null;
      });
    return this.pass;
  }

  private logOnce(source: string, line: string): void {
    if (this.logged.get(source) === line) return;
    this.logged.set(source, line);
    this.host.log(line);
  }

  private async runPass(): Promise<void> {
    const waiting = new Set<string>();
    for (const root of this.host.projects()) {
      let tasks: Task[];
      try {
        tasks = this.host.tasks(root);
        this.logged.delete(rootKey(root));
      } catch (e) {
        this.logOnce(rootKey(root), `отложенные задачи: карточки ${root} не прочитаны — ${(e as Error).message.split('\n')[0]}`);
        continue;
      }
      const due: Array<{ t: Task; at: number }> = [];
      for (const t of tasks) {
        const at = waitsFor(t);
        if (at === null) continue;
        waiting.add(taskKey(root, t.id));
        // the clock is read per task: a start of the one before may have taken a while
        if (at <= this.now()) due.push({ t, at });
      }
      due.sort((a, b) => a.at - b.at || a.t.id.localeCompare(b.t.id));
      for (const { t, at } of due) await this.fire(root, t, at);
    }
    // a card that waits no more (started by hand, its time taken away, deleted) leaves nothing behind
    for (const key of [...this.failed.keys()]) if (!waiting.has(key)) this.failed.delete(key);
    for (const key of [...this.logged.keys()]) if (key.includes('|') && !waiting.has(key)) this.logged.delete(key);
  }

  private async fire(root: string, t: Task, at: number): Promise<void> {
    const key = taskKey(root, t.id);
    const before = this.failed.get(key);
    if (before && this.now() < before.next) return;
    const ref = this.host.projectRef(root, taskRef(t.id, t.title));
    if (!this.host.trusted(root, t.id, at)) {
      this.logOnce(key, `${ref}: запуск по времени (${startAtFull(at)}) пропущен — задача не ставилась по времени на этом ПК (переназначь через qed defer ${t.id})`);
      return;
    }
    // a person's terminal of the task is open (a task put back into the queue): its start waits for it to close
    if (this.host.hasSession(root, t.id)) {
      this.logOnce(key, `${ref}: время запуска пришло, но у задачи открыта сессия — запуск ждёт, пока она закроется`);
      return;
    }
    try {
      const mine = await this.host.openSession(root, t.id);
      this.failed.delete(key);
      this.logged.delete(key);
      // started by hand at the same moment: the card says so itself, the clock claims nothing
      if (!mine) return;
      this.host.log(`${ref}: запущена по времени (${startAtFull(at)})`);
      this.host.toast('info', `${ref} запущена по времени`);
    } catch (e) {
      const tries = (before?.tries ?? 0) + 1;
      const wait = DEFERRED_RETRY_MS[Math.min(tries, DEFERRED_RETRY_MS.length) - 1];
      this.failed.set(key, { tries, next: this.now() + wait });
      const why = shorten((e as Error).message.split('\n')[0] || 'причина не названа', 200);
      this.logOnce(key, `${ref}: не запустилась по времени (${startAtFull(at)}) — ${why}`);
      // once per task: the retries go on in silence, the card keeps its time
      if (tries === 1) {
        const text = `${ref} не запустилась по времени — ${why}. Попробую снова сама; запустить вручную — «В работу» на карточке`;
        this.host.toast('warn', text);
        this.host.notice?.({ tag: `deferred-${key}`, body: text, url: '/' });
      }
    }
  }
}
