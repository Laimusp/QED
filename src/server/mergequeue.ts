/**
 * The server's queue of merges (T-117, T-161, SPEC §«Параллельная работа»): a closed task's branch that could not go into the main
 * checkout now — the main checkout busy (another merge, a git operation, uncommitted changes the merge would
 * overwrite), or other branches waiting already (a closing joins them) — has `merge: waiting` on its card, and the
 * board's server merges it by itself every {@link MERGE_RETRY_MS}, in every project it knows, not only the one the board
 * shows. The cards are the queue: a closing a session ran itself, or one from before a restart, is found on the next pass.
 *
 * Two or more branches waiting in a project go as one batch (`qed merge T-… T-…`): one chain of merges, the project's
 * checks once on its top. Branches that stayed out of the batch go one by one afterwards (`qed done T-NNN` of the closed
 * task — its repeated closing merges the branch, the same command «Влить ветку» runs); checks failing on the batch —
 * every branch one by one, which finds the one to blame. One branch — alone, as before.
 *
 * What a merge the server ran leaves for people is handed on: merged → the project's release in the background (one for
 * a batch); a conflict, or checks failing on the merge result (the main branch is merged into the task's worktree by
 * then) → `/qed-done T-NNN` into the task's live session, or a new session of the task opened with it — the closing skill
 * resolves it there and closes again. A session that cannot be opened → a toast and a line of the server's journal: the
 * card keeps «Влить ветку».
 *
 * T-162: the merge lock goes from the merge straight to its release (`--keep-lock` → `release_from.lock` → `qed release
 * run --lock`), and the project's next branch waits for that release; a conflict or failed checks of a closing the server
 * did not run (a session's own `qed done` whose session is gone by then) reach the task's session too — a card that
 * turned so with no live session of the task, still so one pass later; broken packages of the main checkout (`deps`)
 * are told once, the branches wait.
 *
 * T-170: the merges go in the project's queue of merges (`MergeQueueHost.merging`), not in the queue of the board's other
 * CLI calls: «В очередь», «В работу», deleting a task do not wait for minutes of checks. The merge lock orders the merge
 * with what changes git of the main checkout; an action on the same card waits for its merge, as before.
 *
 * T-193: why a branch waits is the command's, not the server's: the card says the reason and the words of the last
 * try's `--json` (`merge_waits`) — a reason this server does not know too (on 04–05.11 an older server took «trust» for
 * a failed batch and went one by one, silent, for 9 hours). Only the busy main checkout and joining the batch say
 * nothing; the main checkout's uncommitted changes — the card only, and after 10 minutes of waiting a call with the
 * files, when they were changed last and «Тебе: …» (T-204); any other reason — one toast, one notice to the phone and
 * one line of the journal per project and words. The same line of the journal is never written each pass.
 *
 * T-238: a branch never leaves the queue in silence — a retry that leaves it «не влита» with nothing for the session
 * (git refused), or a card that turned so between passes with no live session, is told: the journal, a toast, a notice
 * with «Влить ветку». The call about the main checkout's uncommitted files lives on disk (`callsFile`): since when the
 * branch waits and when it was called survive a restart, and the call comes again about the same files after 30 min,
 * 1 h, 2 h … — no rarer than once a day —, naming who worked in the main checkout at their last change.
 *
 * T-292: unmerged closed cards without a live session (`done:failed`/`conflict`/`pending`) are tracked on disk in
 * `callsFile` alongside `dirty`, keyed by `merge` + branch HEAD: after a restart a branch is never silently forgotten —
 * `conflict`/`failed` is handed to a session once per state, and if the session exits without moving HEAD or `merge`,
 * the owner is called with the same growing pause; `pending` reminds the owner with the same growing pause too.
 */
import fs from 'node:fs';
import path from 'node:path';
import { SKILL_DONE, type ActiveMergeEntry, type MergeWait } from '../shared/api.js';
import { git, headHash } from '../shared/git.js';
import { MERGE_LABEL, MERGE_WAIT_LABEL, MERGE_WAIT_OTHER, shorten, taskRef } from '../shared/labels.js';
import { MERGE_CHECK_TIMEOUT_SEC, nowIso, type MergeState, type SessionFile, type Task } from '../shared/schema.js';
import { sessionsDir, writeFileAtomic } from '../shared/store.js';
import type { PushNotice } from './remote/notifier.js';
import { KeyedOrder, outputLines, parseJsonOut, type Runner } from './runner.js';
import { rootKey } from './state.js';

/** How often the waiting merges are tried again. */
export const MERGE_RETRY_MS = 30_000;
/** A try of the queue does not wait for the merge lock: another merge going is «still waiting», not a minute lost. */
export const RETRY_LOCK_WAIT_MS = 2_000;
/** `qed done` with the project's checks on the merge result and the merge around them; `qed merge` of a batch — the same. */
export const DONE_TIMEOUT_MS = (MERGE_CHECK_TIMEOUT_SEC.max + 360) * 1000;

export interface MergeQueueHost {
  runner: Runner;
  log(line: string): void;
  /** every project the server knows: the open one, the recent and pinned ones, those with live sessions */
  projects(): string[];
  /** the project's cards as the board shows them (a worktree's copy over the main one) */
  tasks(root: string): Task[];
  task(root: string, id: string): Task | null;
  /** the checkout the task's commands run in */
  taskCwd(root: string, id: string): string;
  /**
   * runs `fn` in the project's queue of merges the server runs (T-170): not the queue of the board's other CLI calls —
   * a merge's checks take minutes, and «В очередь», «В работу», deletions of other cards must not wait for them; the
   * merge lock orders the merge with the CLI calls that change git of the main checkout. `ids` — the cards it takes:
   * their earlier actions go first.
   */
  merging<T>(root: string, ids: readonly string[], fn: () => Promise<T>): Promise<T>;
  /** the live session of the task in `root` that takes typed input now; null — none */
  liveSession(root: string, task: string): string | null;
  /** the task in `root` has a live session, whatever it does now (busy, waiting, another terminal's) */
  hasSession(root: string, task: string): boolean;
  /** Includes busy terminals and any older simultaneous session that still owns a delivery. */
  liveSessions?(root: string, task: string): string[];
  /** types `text` + Enter into the session's input; rejects when it takes none */
  type(session: string, text: string): Promise<void>;
  /** opens a session of the task in its project with `prompt` as its first message */
  openSession(root: string, task: string, prompt: string): Promise<unknown>;
  toast(level: 'info' | 'warn' | 'error', message: string): void;
  /** «проект · T-004 «…»» for a project the board does not show; the open project's — as it is */
  projectRef(root: string, ref: string): string;
  /**
   * the project's release after a merge the server ran (`qed release run` in the background, outside the project's queue
   * of CLI calls); `also` — the rest of a batch. Resolves when the release has ended, however it ended.
   */
  release(root: string, id: string, from: ReleaseFrom, also?: string[]): Promise<void>;
  /** the boards learn the card's new state (the open project's only) */
  broadcastTask(root: string, t: Task): void;
  /** the merges of `root` began or stopped waiting for «Разрешить» of the checks (T-185): the boards' state changes */
  trustChanged?(root: string): void;
  /** why the branches of `root` wait changed (T-193, `waitsOf`): the boards' state changes */
  waitsChanged?(root: string): void;
  /** awaits async `copyLanded` check so post-merge `task()` does not flash transient `merge: 'pending'` (T-378) */
  settleTask?(root: string, id: string): Promise<unknown>;
  /** active merges in `root` changed (`activeIn(root)`, T-378) */
  mergingChanged?(root: string): void;
  /** a call for attention to the phone (T-193: the branches wait for a reason that needs a person) */
  notice?(n: PushNotice): void;
  /**
   * the file the calls about branches held by the main checkout's uncommitted changes and unmerged stray branches live in
   * (T-238, T-292, `~/.qed/merge-calls.json`): a restart neither forgets since when a branch waits nor repeats calls or
   * sessions at once; none — in memory only (tests)
   */
  callsFile?: string;
  /** who worked in the main checkout of `root` when its files were changed last (`edited`, ISO): «чат «…»»; null — unknown (T-238) */
  editorOf?(root: string, edited: string): string | null;
  /** HEAD of the task's branch or worktree for stray tracking across restarts (T-292); omitted — resolved from git */
  branchHead?(root: string, id: string): string | null;
  /**
   * T-429: resolves/re-verifies a pending peer auto-close prompt right before delivery (both initial and retries).
   * Returning `{ prompt }` supplies a freshly signed `<qed-peer-message intent="close_task">` bound to the actual target
   * session; returning `{ abort }` cancels the close request when the stop-cock no longer passes (e.g. code changed or
   * human revoked authorization).
   */
  resolveClosePrompt?(root: string, id: string, sessionId: string | null): { prompt: string } | { abort: string } | null;
  /** T-429: invoked after a close prompt was successfully delivered to the target session (`--sent`). */
  onCloseDelivered?(root: string, id: string): void;
}

/** Where and from which HEAD the release after a merge runs; `lock` — the merge lock the merge left to it (T-162). */
export interface ReleaseFrom {
  root: string;
  base: string;
  lock?: string;
  recover?: string;
}

interface CloseReply {
  queued?: boolean;
  generation?: string;
  action: string;
  message: string;
  token?: string;
  base?: string;
  commit?: string;
  tasks?: string[];
}

function requestedTasks(root: string): string[] {
  try {
    return fs.readdirSync(path.join(sessionsDir(root), 'close')).filter((f) => /^T-\d{3,}\.json$/.test(f)).map((f) => f.slice(0, -5));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
}

/** `merge` of `qed done --json`: what the server acts on. */
interface MergeOut {
  mode?: unknown;
  state?: unknown;
  reason?: unknown;
  message?: unknown;
  files?: unknown;
  /** dirty: when the files in the way were changed last (ISO, T-204) */
  edited?: unknown;
}

/** `qed merge --json` (core `BatchResult`): what the server acts on. */
interface BatchOut {
  ok?: unknown;
  reason?: unknown;
  message?: unknown;
  ids?: unknown;
  merged?: unknown;
  left?: unknown;
  release_from?: unknown;
}

function updatedAt(t: Task): number {
  const v = Date.parse(t.updated);
  return Number.isFinite(v) ? v : 0;
}

function idsOf(v: unknown, key?: string): string[] {
  if (!Array.isArray(v)) return [];
  return v.map((x) => (key && x && typeof x === 'object' ? (x as Record<string, unknown>)[key] : x)).filter((x): x is string => typeof x === 'string');
}

/** The card waits for the queue: closed, its branch not merged for a busy main checkout or other branches waiting. */
const waits = (t: Task | null | undefined): boolean => t?.status === 'done' && t.merge === 'waiting';

/** The card's merge needs the task's session: a conflict, or the merge result did not pass. */
const forSession = (t: Task): t is Task & { merge: 'conflict' | 'failed' } => t.status === 'done' && (t.merge === 'conflict' || t.merge === 'failed');

/** Closed and unmerged without waiting in the queue: needs a session (`conflict`/`failed`) or the owner (`pending`). */
const isStray = (t: Task): t is Task & { merge: 'conflict' | 'failed' | 'pending' } =>
  t.status === 'done' && (t.merge === 'conflict' || t.merge === 'failed' || t.merge === 'pending');

/** The key of a task across projects (task ids repeat in them). */
const taskKey = (root: string, id: string): string => `${rootKey(root)}|${id}`;

/** The main checkout taken for a moment (the lock, a git operation, main moved on): nothing was looked at — the card keeps what it said. */
const BUSY = 'busy';
/** The branch joined the others waiting: their batch merges it — nothing to say. */
const QUEUED = 'queued';
/**
 * The main checkout's uncommitted changes in the way: the card says it at once — somebody may be working there —, a
 * person is called only once they hold the branch {@link DIRTY_TELL_MS} (T-204: QED's own leftovers of 9–12 days held a
 * branch for five hours, and nobody was called).
 */
const DIRTY = 'dirty';
export const DIRTY_TELL_MS = 10 * 60_000;
/**
 * After a stray `conflict`/`failed` branch was handed to a session once and the session exited with no progress
 * (same branch HEAD and merge state), the owner is called after this pause, then with growing pauses ({@link dirtyAgainMs}).
 */
export const STRAY_TELL_MS = DIRTY_TELL_MS;
/**
 * After the first call about the same files the next ones come later and later — 30 min, 1 h, 2 h … — and no rarer than
 * once a day (T-238: a task waited 7 days, called once per life of the server, six calls in all).
 */
export const DIRTY_AGAIN_MS = 30 * 60_000;
/** The calls about branches held by the main checkout's files and stray unmerged branches, in the QED home (`MergeQueueHost.callsFile`). */
export const MERGE_CALLS_FILE = 'merge-calls.json';
export const DIRTY_AGAIN_MAX_MS = 24 * 3600_000;

/** The pause after the `count`-th call about the same files. */
export function dirtyAgainMs(count: number): number {
  return Math.min(DIRTY_AGAIN_MS * 2 ** Math.max(0, count - 1), DIRTY_AGAIN_MAX_MS);
}

/** A branch held by the main checkout's uncommitted changes (T-204, kept on disk since T-238): since when, the last call about which words, how many. */
export interface DirtyCall {
  since: number;
  told?: number;
  count?: number;
  words?: string;
}

function dirtyCallOf(v: unknown): DirtyCall | null {
  const o = v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
  if (!o || typeof o.since !== 'number' || !Number.isFinite(o.since)) return null;
  const c: DirtyCall = { since: o.since };
  if (typeof o.told === 'number' && Number.isFinite(o.told)) c.told = o.told;
  if (typeof o.count === 'number' && Number.isFinite(o.count)) c.count = o.count;
  if (typeof o.words === 'string') c.words = o.words;
  return c;
}

/**
 * An unmerged closed branch without a session (`done:failed`/`conflict`/`pending`), kept on disk in `callsFile`
 * alongside `dirty` (T-292): keyed by `merge` + branch HEAD so restarts neither silently forget stuck branches nor
 * spawn endless sessions for the same broken state.
 */
export interface StrayCall {
  state: string;
  since: number;
  handed?: boolean;
  told?: number;
  count?: number;
}

function strayCallOf(v: unknown): StrayCall | null {
  const o = v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
  if (!o || typeof o.state !== 'string' || !o.state || typeof o.since !== 'number' || !Number.isFinite(o.since)) return null;
  const c: StrayCall = { state: o.state, since: o.since };
  if (o.handed === true) c.handed = true;
  if (typeof o.told === 'number' && Number.isFinite(o.told)) c.told = o.told;
  if (typeof o.count === 'number' && Number.isFinite(o.count)) c.count = o.count;
  return c;
}
/** `retry` itself failed (the command's exit code not 0): the server's own reason, its first line as the words. */
const EXIT = 'exit';
/** The words of a reason on the card and in the toast: one line, no longer than this. */
const WORDS_MAX = 240;
/** The same reason of a project in other words is told again no sooner than this: words with a time or a path in them change each pass. */
export const TELL_AGAIN_MS = 10 * 60_000;

/** What a reason says on the card: the command's first line, else the label of a known reason, else «не сказала почему». */
export function waitWords(reason: string, message: unknown, files?: unknown): string {
  const first = typeof message === 'string' ? (message.split(/\r?\n/).find((l) => l.trim()) ?? '') : '';
  if (reason === 'dirty') {
    // git's own words of a move stopped by them are English: the files say more
    const list = Array.isArray(files) ? files.filter((f): f is string => typeof f === 'string' && !!f) : [];
    if (list.length) return shorten(`${MERGE_WAIT_LABEL.dirty}: ${list.slice(0, 3).join(', ')}${list.length > 3 ? ` и ещё ${list.length - 3}` : ''}`, WORDS_MAX);
    return /^в основной папке/.test(first) ? shorten(first, WORDS_MAX) : MERGE_WAIT_LABEL.dirty;
  }
  return shorten(first || (Object.hasOwn(MERGE_WAIT_LABEL, reason) ? MERGE_WAIT_LABEL[reason] : MERGE_WAIT_OTHER), WORDS_MAX);
}

/** «12 мин», «5 ч», «7 дн.» — how long a branch waits. */
export function waitedWords(ms: number): string {
  const min = Math.max(1, Math.round(ms / 60_000));
  if (min < 120) return `${min} мин`;
  const h = Math.round(min / 60);
  return h < 48 ? `${h} ч` : `${Math.round(h / 24)} дн.`;
}

/**
 * Who worked in the main checkout when its files were changed last (T-238): of its sessions (chats without a task, a
 * task's session that worked there), the one going at `edited` — the latest started; null — none was. `name` says it.
 */
export function editorAt(sessions: readonly SessionFile[], edited: string, name: (s: SessionFile) => string): string | null {
  const at = Date.parse(edited);
  if (!Number.isFinite(at)) return null;
  // a session file is written on its events: the edit falls between its start and its last event, a minute either way
  const slack = 60_000;
  const on = sessions.filter((s) => {
    const from = Date.parse(s.started);
    const to = Date.parse(s.ended ?? s.updated);
    return Number.isFinite(from) && Number.isFinite(to) && from - slack <= at && at <= to + slack;
  });
  if (!on.length) return null;
  on.sort((a, b) => Date.parse(b.started) - Date.parse(a.started));
  return name(on[0]);
}

/** «26.10 14:02» of an ISO time; not a time — ''. */
export function editedWords(iso: unknown): string {
  const t = typeof iso === 'string' ? Date.parse(iso) : NaN;
  if (!Number.isFinite(t)) return '';
  const d = new Date(t);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${two(d.getDate())}.${two(d.getMonth() + 1)} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** The key of a told reason: the project, the reason and its words. */
const toldKey = (project: string, reason: string, words: string): string => `${project}\u0000${reason}\u0000${words}`;

/** «T-001 «…», T-002 «…»» — the first three, then «и ещё N». */
function refsOf(host: MergeQueueHost, root: string, ids: readonly string[]): string {
  const refs = ids.slice(0, 3).map((id) => taskRef(id, host.task(root, id)?.title));
  return `${refs.join(', ')}${ids.length > 3 ? ` и ещё ${ids.length - 3}` : ''}`;
}

/**
 * The call of a branch held by the main checkout's uncommitted changes (T-204): how long it waits, the files, when they
 * were changed last, and what the person does — «Тебе: …» last, as a call of the board reads.
 */
export function dirtyText(waiting: string, words: string, waitedMs: number, edited: string, by: string | null = null): string {
  const when = editedWords(edited);
  const last = when ? ` (последняя правка ${when}${by ? `, в это время работал ${by}` : ''})` : '';
  return `${waiting} ${waitedWords(waitedMs)} — ${words}${last}. Тебе: закоммить эти правки в основной папке или верни файлы как в git — ветка вольётся сама`;
}

export class MergeQueue {
  private readonly deliveries = new KeyedOrder();
  private timer: ReturnType<typeof setInterval> | null = null;
  private pass: Promise<void> | null = null;
  /** asked for a pass while one went: another follows it */
  private again = false;
  /** the release after a merge this server ran, by project: the project's next branch waits for it (T-162) */
  private readonly releasing = new Map<string, Promise<void>>();
  /** tasks actively being merged by this queue (`batch`/`retry`), held until `startRelease` takes over (T-378) */
  private readonly active = new Map<string, ActiveMergeEntry & { root: string }>();
  /**
   * A `conflict`/`failed` card seen without a live session and not yet handed on for its current state: confirmed one
   * pass later before opening a session (guards against racing `settled` or a session that just finished `qed done`).
   */
  private readonly strayConfirm = new Map<string, string>();
  /** why each waiting card waits, from its last try (T-193), by {@link taskKey}: the card says it; `edited` — dirty: the files' last change */
  private readonly why = new Map<string, MergeWait & { root: string; edited?: string }>();
  /**
   * since when each card waits for the main checkout's uncommitted changes and when it was called about (T-204), by
   * {@link taskKey}; read from `callsFile` on first use and written back on each change (T-238)
   */
  private callsMap: Map<string, DirtyCall> | null = null;
  /**
   * unmerged closed cards without a live session (`done:failed`/`conflict`/`pending`), by {@link taskKey}; read from
   * `callsFile` alongside `dirty` and written back on each change (T-292)
   */
  private strayMap: Map<string, StrayCall> | null = null;
  /**
   * what the merges of a project wait for, told once — {@link toldKey} «project\0reason\0words»: forgotten when no card of
   * the project waits for it any more, told again when it comes back. `trust` here — the board's card asks «Разрешить» (T-185).
   */
  private readonly told = new Set<string>();
  /** when a reason of a project was told last («project\0reason»): other words for it are not told again within TELL_AGAIN_MS */
  private readonly toldAt = new Map<string, number>();
  /** the last line of the journal by its source (the project's batch, a card's retry, a project's pass): never the same each pass */
  private readonly logged = new Map<string, string>();

  constructor(
    private readonly host: MergeQueueHost,
    private readonly everyMs = MERGE_RETRY_MS,
    private readonly now: () => number = () => Date.now(),
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.everyMs);
    this.timer.unref?.();
    queueMicrotask(() => this.kick());
  }

  kickRequested(root: string): void {
    if (this.timer && requestedTasks(root).length) this.kick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  inProgress(): boolean {
    return this.pass !== null || this.releasing.size > 0 || this.deliveries.busy().length > 0;
  }

  /** One pass over the waiting merges of every project the server knows, oldest card first; a pass going — that one. */
  tick(): Promise<void> {
    this.pass ??= this.runPass()
      .catch((e) => this.host.log(`очередь слияний: ${(e as Error).message}`))
      .finally(() => {
        this.pass = null;
        if (this.again) {
          this.again = false;
          void this.tick();
        }
      });
    return this.pass;
  }

  /**
   * A branch just went to wait (the board closed a task, «Влить ветку», a session joined the waiting ones): a pass now,
   * or right after the one going — not half a minute later. A queue not started (tests, `mergeRetryMs: 0`) stays still.
   */
  kick(): void {
    if (!this.timer) return;
    if (this.pass) this.again = true;
    else void this.tick();
  }

  private async runPass(): Promise<void> {
    for (const root of this.host.projects()) {
      const key = rootKey(root);
      try {
        await this.passProject(root);
        this.logged.delete(`${key}\u0000pass`);
      } catch (e) {
        this.logOnce(`${key}\u0000pass`, `очередь слияний (${key}): ${(e as Error).message}`);
      }
    }
  }

  private async passProject(root: string): Promise<void> {
    const key = rootKey(root);
    const tasks = this.host.tasks(root);
    const requests = new Set(requestedTasks(root));
    this.handOverStray(root, tasks, requests);
    // a release of the project goes on (after a closing the board ran): the next branch after it, never in between —
    // its end starts a pass (T-162)
    if (this.releasing.has(key)) return;
    const queued = new Set<string>();
    for (const id of requests) {
      try {
        const reply = await this.deliveries.run([taskKey(root, id)], () => this.advanceClose(root, id));
        if (reply.queued) queued.add(id);
      } catch (e) {
        this.logOnce(taskKey(root, id), `закрытие ${id}: ${(e as Error).message}`);
      }
      if (this.releasing.has(key)) return;
    }
    const waiting = tasks
      .filter(waits)
      .filter((t) => !requests.has(t.id) || queued.has(t.id))
      .sort((a, b) => updatedAt(a) - updatedAt(b))
      .map((t) => t.id);
    const still = [...new Set([...waiting, ...requests])];
    this.forget(root, still);
    if (!waiting.length) return;
    const alone = waiting.length > 1 ? await this.batch(root, waiting) : waiting;
    for (const id of alone) {
      // the release of the merge this pass just made goes first
      await this.releasing.get(key);
      if (!waits(this.host.task(root, id))) continue;
      await this.retry(root, id);
    }
    this.forget(
      root,
      still.filter((id) => requests.has(id) || waits(this.host.task(root, id))),
    );
    this.tellNew(root);
  }

  private async closeCommand(root: string, id: string, args: string[]): Promise<CloseReply> {
    const r = await this.host.runner.run(['close-request', id, ...args, '--json', '--repo', root], { cwd: root });
    const out = parseJsonOut(r) as CloseReply | null;
    if (r.code || typeof out?.action !== 'string') throw new Error(outputLines(r)[0] || 'команда закрытия не вернула ответ');
    return out;
  }

  async requestDirect(root: string, id: string): Promise<string | undefined> {
    return (await this.closeCommand(root, id, ['--direct'])).generation;
  }

  async requestClose(root: string, id: string, flags: string[] = [], prompt?: string): Promise<string> {
    return this.deliveries.run([taskKey(root, id)], async () => {
      await this.closeCommand(root, id, flags);
      return (await this.advanceClose(root, id, prompt)).message;
    });
  }

  private async advanceClose(root: string, id: string, prompt = `/${SKILL_DONE} ${id}`): Promise<CloseReply> {
    const session = this.host.liveSession(root, id);
    const availability = session ? ['--session', session] : this.host.hasSession(root, id) ? ['--busy-session'] : [];
    const live = this.host.liveSessions?.(root, id);
    if (live?.length) availability.push('--live-sessions', live.join(','));
    const r = await this.closeCommand(root, id, ['--poll', ...availability]);
    if (r.action === 'release' && r.tasks?.length && r.commit && !this.releasing.has(rootKey(root))) {
      const [first, ...also] = r.tasks;
      this.startRelease(root, first, { root, base: r.base ?? '', recover: r.commit }, also);
    }
    if (r.action === 'wait') this.waitFor(root, [id], 'close', r.message);
    else if (this.why.get(taskKey(root, id))?.reason === 'close') this.drop(root, [id]);
    if (r.action === 'direct' && r.token) await this.retry(root, id, r.token);
    if (r.action !== 'session' || !r.token) return r;
    let effectivePrompt = prompt;
    if (this.host.resolveClosePrompt) {
      const resolved = this.host.resolveClosePrompt(root, id, session);
      if (resolved && 'abort' in resolved) {
        try {
          fs.rmSync(path.join(sessionsDir(root), 'close', `${id}.json`), { force: true });
        } catch {
          /* ignore */
        }
        this.drop(root, [id]);
        this.host.log(`закрытие ${id}: отменено стоп-краном при повторной доставке — ${resolved.abort}`);
        return { action: 'idle', message: resolved.abort };
      }
      if (resolved && 'prompt' in resolved) {
        effectivePrompt = resolved.prompt;
      }
    }
    const command = `${effectivePrompt} --request-token ${r.token}`;
    let delivered = session;
    try {
      if (session) {
        if (this.host.liveSession(root, id) !== session) throw new Error('сессия уже занята');
        await this.host.type(session, command);
      }
      else {
        const opened = await this.host.openSession(root, id, command) as { status?: number; session?: { session_id: string } } | undefined;
        delivered = opened?.session?.session_id ?? this.host.liveSession(root, id);
        if (opened?.status === 200) {
          if (!delivered || this.host.liveSession(root, id) !== delivered) throw new Error('сессия уже занята');
          let openCommand = command;
          if (this.host.resolveClosePrompt) {
            const reResolved = this.host.resolveClosePrompt(root, id, delivered);
            if (reResolved && 'abort' in reResolved) {
              try {
                fs.rmSync(path.join(sessionsDir(root), 'close', `${id}.json`), { force: true });
              } catch {
                /* ignore */
              }
              this.drop(root, [id]);
              return { action: 'idle', message: reResolved.abort };
            }
            if (reResolved && 'prompt' in reResolved) openCommand = `${reResolved.prompt} --request-token ${r.token}`;
          }
          await this.host.type(delivered, openCommand);
        }
      }
    } catch (e) {
      const message = `жду сессию задачи: ${(e as Error).message}`;
      await this.closeCommand(root, id, ['--retry', r.token, '--error', message]);
      this.waitFor(root, [id], 'close', message);
      return { action: 'wait', message };
    }
    await this.closeCommand(root, id, ['--sent', r.token, ...(delivered ? ['--session', delivered] : [])]);
    this.host.onCloseDelivered?.(root, id);
    this.host.log(`закрытие ${id}: ${r.message} — ${session ? 'передано в сессию' : 'доставлено при открытии'} ${delivered ?? ''} (${r.token})`);
    return r;
  }

  /** A line of the journal, unless the same source wrote the same line last (T-193: 446 equal lines in 9 hours). */
  private logOnce(source: string, line: string): void {
    if (this.logged.get(source) === line) return;
    this.logged.set(source, line);
    this.host.log(line);
  }

  /**
   * The cards of `root` that wait no longer lose their reason, and a told reason no card of the project carries any
   * more is forgotten: it is told again when it comes back (T-193). `waiting` — the project's cards that still wait.
   */
  private forget(root: string, waiting: readonly string[]): void {
    const key = rootKey(root);
    const still = new Set(waiting.map((id) => taskKey(root, id)));
    let changed = false;
    for (const [k, w] of this.why) {
      if (rootKey(w.root) !== key || still.has(k)) continue;
      this.why.delete(k);
      changed = true;
    }
    let gone = false;
    for (const k of [...this.calls().keys()]) if (k.startsWith(`${key}|`) && !still.has(k)) gone = this.calls().delete(k) || gone;
    if (gone) this.saveCalls();
    for (const k of [...this.logged.keys()]) if (k.startsWith(`${key}|`) && !still.has(k)) this.logged.delete(k);
    if (!waiting.length) this.logged.delete(`${key}\u0000batch`);
    const mine = [...this.why.values()].filter((w) => rootKey(w.root) === key);
    const carried = new Set(mine.map((w) => toldKey(key, w.reason, w.message)));
    const reasons = new Set(mine.map((w) => w.reason));
    for (const k of [...this.told]) {
      if (!k.startsWith(`${key}\u0000`) || carried.has(k)) continue;
      this.told.delete(k);
      const reason = k.slice(key.length + 1).split('\u0000')[0];
      // nobody waits for the reason any more: when it comes back it is news again
      if (!reasons.has(reason)) this.toldAt.delete(`${key}\u0000${reason}`);
      if (reason === 'trust') this.host.trustChanged?.(root);
    }
    if (changed) this.host.waitsChanged?.(root);
  }

  /** The cards wait no longer for what they said: merged, or their own state (conflict, failed) says it now. */
  private drop(root: string, ids: readonly string[]): void {
    let changed = false;
    let gone = false;
    for (const id of ids) {
      const k = taskKey(root, id);
      gone = this.calls().delete(k) || gone;
      gone = this.strayCalls().delete(k) || gone;
      this.strayConfirm.delete(k);
      changed = this.why.delete(k) || changed;
    }
    if (gone) this.saveCalls();
    if (changed) this.host.waitsChanged?.(root);
  }

  /**
   * The cards `ids` of `root` wait for `reason` (`words` — {@link waitWords}): each says it (T-193). A busy main checkout
   * keeps what they said, joining the batch clears it. Who is called — at the end of the pass ({@link tellNew}).
   */
  private waitFor(root: string, ids: readonly string[], reason: string, words: string, edited?: unknown): void {
    if (reason === BUSY) return;
    let changed = false;
    let calls = false;
    for (const id of ids) {
      const k = taskKey(root, id);
      if (reason === DIRTY) {
        if (!this.calls().has(k)) {
          this.calls().set(k, { since: this.now() });
          calls = true;
        }
      } else calls = this.calls().delete(k) || calls;
      if (reason === QUEUED) {
        changed = this.why.delete(k) || changed;
        continue;
      }
      const was = this.why.get(k);
      const at = typeof edited === 'string' && edited ? edited : undefined;
      if (was?.reason === reason && was.message === words) {
        if (at) was.edited = at;
        continue;
      }
      this.why.set(k, { root, task: id, reason, message: words, ...(at ? { edited: at } : {}) });
      changed = true;
    }
    if (calls) this.saveCalls();
    if (changed) this.host.waitsChanged?.(root);
  }

  private loadCalls(): { dirty: Map<string, DirtyCall>; stray: Map<string, StrayCall> } {
    if (this.callsMap && this.strayMap) return { dirty: this.callsMap, stray: this.strayMap };
    const dirty = new Map<string, DirtyCall>();
    const stray = new Map<string, StrayCall>();
    this.callsMap = dirty;
    this.strayMap = stray;
    const file = this.host.callsFile;
    if (!file) return { dirty, stray };
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8')) as { dirty?: Record<string, unknown>; stray?: Record<string, unknown> };
      for (const [k, v] of Object.entries(j.dirty ?? {})) {
        const c = dirtyCallOf(v);
        if (c) dirty.set(k, c);
      }
      for (const [k, v] of Object.entries(j.stray ?? {})) {
        const c = strayCallOf(v);
        if (c) stray.set(k, c);
      }
    } catch {
      /* none yet, or unreadable: the calls start anew */
    }
    return { dirty, stray };
  }

  /** The calls about the main checkout's uncommitted changes (T-238): from `callsFile` the first time. */
  private calls(): Map<string, DirtyCall> {
    return this.loadCalls().dirty;
  }

  /** The unmerged closed cards (`failed`/`conflict`/`pending`) tracked on disk (T-292): from `callsFile` the first time. */
  private strayCalls(): Map<string, StrayCall> {
    return this.loadCalls().stray;
  }

  private saveCalls(): void {
    const file = this.host.callsFile;
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      writeFileAtomic(
        file,
        `${JSON.stringify({ dirty: Object.fromEntries(this.calls()), stray: Object.fromEntries(this.strayCalls()) }, null, 2)}\n`,
      );
      this.logged.delete('\u0000calls');
    } catch (e) {
      this.logOnce('\u0000calls', `очередь слияний: зовы о долгом ожидании не сохранены в ${file}: ${(e as Error).message}`);
    }
  }

  /**
   * What the cards of `root` wait for that needs a person and was not told yet: one toast, one notice to the phone and
   * one line of the journal per reason and words, naming every card that waits for it (T-193) — after the pass, so the
   * cards that go one by one are all in it.
   */
  private tellNew(root: string): void {
    const key = rootKey(root);
    const now = this.now();
    const groups = new Map<string, { reason: string; words: string; ids: string[]; since: number; edited: string }>();
    for (const [card, w] of this.why) {
      if (rootKey(w.root) !== key || w.reason === 'close' || w.reason === 'base') continue;
      const k = toldKey(key, w.reason, w.message);
      let since = now;
      if (w.reason === DIRTY) {
        // somebody may be working in the main checkout: a person is called only after a long wait, and again about the
        // same files only after a pause that grows with each call (T-238)
        const c = this.calls().get(card);
        if (!c || now - c.since < DIRTY_TELL_MS) continue;
        if (c.told !== undefined && c.words === w.message && now - c.told < dirtyAgainMs(c.count ?? 1)) continue;
        since = c.since;
      } else if (this.told.has(k)) continue;
      const g = groups.get(k) ?? { reason: w.reason, words: w.message, ids: [], since, edited: '' };
      g.ids.push(w.task);
      g.since = Math.min(g.since, since);
      if (w.edited && w.edited > g.edited) g.edited = w.edited;
      groups.set(k, g);
    }
    for (const [k, { reason, words, ids, since, edited }] of groups) {
      if (reason !== DIRTY) this.told.add(k);
      // the same reason in other words a moment later (a time, a path in them): the card says them, nobody is called again
      // (the main checkout's files: called once the pause is over — their call is due, not forgotten)
      const last = this.toldAt.get(`${key}\u0000${reason}`);
      if (last !== undefined && now - last < TELL_AGAIN_MS) continue;
      this.toldAt.set(`${key}\u0000${reason}`, now);
      if (reason === DIRTY) this.calledAbout(root, ids, words, now);
      this.host.log(`слияния (${key}) ждут: ${words} — ${ids.join(', ')}`);
      const waiting = `${refsOf(this.host, root, ids)}: ${ids.length > 1 ? 'ветки ждут' : 'ветка ждёт'} очереди`;
      const by = reason === DIRTY && edited ? (this.host.editorOf?.(root, edited) ?? null) : null;
      const text = this.host.projectRef(root, reason === DIRTY ? dirtyText(waiting, words, now - since, edited, by) : `${waiting} — ${words}`);
      this.host.toast('warn', text);
      this.host.notice?.({ tag: `merge-wait-${key}`, body: text, url: '/' });
      if (reason === 'trust') this.host.trustChanged?.(root);
    }
  }

  /** The cards `ids` of `root` were called about the main checkout's files `words` now: the count goes on while the words stay. */
  private calledAbout(root: string, ids: readonly string[], words: string, now: number): void {
    for (const id of ids) {
      const c = this.calls().get(taskKey(root, id));
      if (!c) continue;
      c.count = (c.words === words ? (c.count ?? 0) : 0) + 1;
      c.told = now;
      c.words = words;
    }
    this.saveCalls();
  }

  /** Why the cards of `root` wait (T-193, `AppState.merge_waits`), in the order the queue met them; a busy main checkout alone — none. */
  waitsOf(root: string): MergeWait[] {
    const key = rootKey(root);
    return [...this.why.values()].filter((w) => rootKey(w.root) === key).map(({ task, reason, message }) => ({ task, reason, message }));
  }

  /** Tasks of `root` actively being merged by this queue right now (T-378). */
  activeIn(root: string): ActiveMergeEntry[] {
    const key = rootKey(root);
    return [...this.active.values()].filter((a) => rootKey(a.root) === key).map(({ task, started }) => ({ task, started }));
  }

  private beginActive(root: string, ids: readonly string[]): void {
    const started = nowIso();
    let changed = false;
    for (const id of ids) {
      const k = taskKey(root, id);
      if (this.active.has(k)) continue;
      this.active.set(k, { root, task: id, started });
      changed = true;
    }
    if (changed) this.host.mergingChanged?.(root);
  }

  private endActive(root: string, ids: readonly string[]): void {
    let changed = false;
    for (const id of ids) if (this.active.delete(taskKey(root, id))) changed = true;
    if (changed) this.host.mergingChanged?.(root);
  }

  /** Branch/worktree HEAD of a stray card (T-292): changes when the session commits a fix or resolution. */
  private branchHead(root: string, id: string): string {
    if (this.host.branchHead) return this.host.branchHead(root, id) ?? '';
    const cwd = this.host.taskCwd(root, id);
    if (rootKey(cwd) !== rootKey(root) && fs.existsSync(cwd)) {
      const h = headHash(cwd);
      if (h) return h;
    }
    if (!fs.existsSync(root)) return '';
    const r = git(['rev-parse', '-q', '--verify', `refs/heads/qed/${id}`], root);
    return r.code === 0 ? r.stdout.trim() : '';
  }

  private strayStamp(root: string, id: string, merge: 'conflict' | 'failed' | 'pending'): string {
    return `${merge}:${this.branchHead(root, id)}`;
  }

  /**
   * Unmerged closed cards without a live session (`done:failed`, `done:conflict`, `done:pending`), tracked on disk in
   * `callsFile` by `merge` + branch HEAD (T-162, T-238, T-292):
   * - `conflict`/`failed`: confirmed one pass later (guards against racing `settled` or a session that just finished
   *   `qed done`), handed to a session once per state; if the session exits without moving HEAD or `merge`, the owner is
   *   called after {@link STRAY_TELL_MS} and then with growing pauses ({@link dirtyAgainMs}), surviving server restarts.
   * - `pending`: tells the owner and reminds with the same growing pause, surviving server restarts.
   */
  private handOverStray(root: string, tasks: Task[], requests: ReadonlySet<string>): void {
    const projKey = rootKey(root);
    const stray = this.strayCalls();
    const liveStray = new Set<string>();
    const now = this.now();
    let dirty = false;

    for (const t of tasks) {
      const key = taskKey(root, t.id);
      if (!isStray(t)) {
        this.strayConfirm.delete(key);
        if (stray.delete(key)) dirty = true;
        continue;
      }
      liveStray.add(key);
      if (requests.has(t.id)) {
        this.strayConfirm.delete(key);
        continue;
      }
      const stamp = this.strayStamp(root, t.id, t.merge);
      const prev = stray.get(key);
      if (prev && prev.state !== stamp) {
        stray.delete(key);
        dirty = true;
      }
      const cur = stray.get(key);
      if (this.host.hasSession(root, t.id)) {
        this.strayConfirm.delete(key);
        continue;
      }
      if (!forSession(t)) {
        this.strayConfirm.delete(key);
        if (!cur || cur.told === undefined || now - cur.told >= dirtyAgainMs(cur.count ?? 1)) {
          this.tellLeft(root, t.id, t, '');
          dirty = false;
        }
        continue;
      }
      if (cur?.handed) {
        this.strayConfirm.delete(key);
        const due = cur.told === undefined ? now - cur.since >= STRAY_TELL_MS : now - cur.told >= dirtyAgainMs(cur.count ?? 1);
        if (due) {
          this.tellStray(root, t, cur, now);
          dirty = false;
        }
        continue;
      }
      if (this.strayConfirm.get(key) === stamp) {
        this.strayConfirm.delete(key);
        stray.set(key, { state: stamp, since: now, handed: true });
        this.saveCalls();
        dirty = false;
        this.host.log(`слияние ${t.id} (${projKey}): ${MERGE_LABEL[t.merge]} без живой сессии задачи — передаю её новой`);
        void this.handOver(root, t.id, t.merge);
      } else {
        this.strayConfirm.set(key, stamp);
      }
    }

    const prefix = `${projKey}|`;
    for (const k of [...stray.keys()]) {
      if (k.startsWith(prefix) && !liveStray.has(k)) {
        stray.delete(k);
        dirty = true;
      }
    }
    for (const k of [...this.strayConfirm.keys()]) {
      if (k.startsWith(prefix) && !liveStray.has(k)) this.strayConfirm.delete(k);
    }
    if (dirty) this.saveCalls();
  }

  /** Calls the owner when a `conflict`/`failed` branch already handed to a session has no live session and no progress. */
  private tellStray(root: string, t: Task & { merge: 'conflict' | 'failed' }, cur: StrayCall, now: number): void {
    const key = rootKey(root);
    cur.told = now;
    cur.count = (cur.count ?? 0) + 1;
    this.saveCalls();
    const waited = waitedWords(now - cur.since);
    this.host.log(`слияние ${t.id} (${key}): ${MERGE_LABEL[t.merge]} уже ${waited}, сессия вышла без сдвигов — зову владельца`);
    const text = this.host.projectRef(
      root,
      `${taskRef(t.id, t.title)}: ${MERGE_LABEL[t.merge]} уже ${waited}, сессия вышла без сдвигов. Тебе: открой сессию задачи и разбери ветку или нажми «Влить ветку»`,
    );
    this.host.toast('warn', text);
    this.host.notice?.({ tag: `merge-stray-${key}-${t.id}`, body: text, url: '/' });
  }

  /** The release after a merge the server ran, in the background; the project's queue waits for it, a pass follows it. */
  private startRelease(root: string, id: string, from: ReleaseFrom, also?: string[]): void {
    const key = rootKey(root);
    const run: Promise<void> = this.host
      .release(root, id, from, also)
      .catch((e) => this.host.log(`выкладка ${id} (${key}): ${(e as Error).message}`))
      .finally(() => {
        if (this.releasing.get(key) === run) this.releasing.delete(key);
        this.kick();
      });
    this.releasing.set(key, run);
  }

  /** The release of the project `root` that goes on now; resolved when none (tests, the board waiting for it). */
  released(root: string): Promise<void> {
    return this.releasing.get(rootKey(root)) ?? Promise.resolve();
  }

  /**
   * The merges of `root` wait for «Разрешить» of the checks of config.yaml (T-185): a card of the project waits for
   * `trust` — the board's card over itself asks while so.
   */
  trustWaits(root: string): boolean {
    const prefix = `${rootKey(root)}\u0000trust\u0000`;
    return [...this.told].some((k) => k.startsWith(prefix));
  }

  /** `qed merge` of the waiting branches; the ids that go one by one afterwards ([] — none, or wait for the next pass). */
  private async batch(root: string, ids: string[]): Promise<string[]> {
    const r = await this.host.merging(root, ids, () => {
      this.beginActive(root, ids);
      return this.host.runner.run(['merge', ...ids, '--keep-lock', '--json', '--repo', root], {
        cwd: root,
        timeoutMs: DONE_TIMEOUT_MS,
        env: { QED_MERGE_LOCK_WAIT_MS: String(RETRY_LOCK_WAIT_MS) },
      });
    });
    try {
      const out = parseJsonOut(r) as BatchOut | null;
      const where = rootKey(root);
      const say = (line: string) => this.logOnce(`${where}\u0000batch`, `слияние пачкой (${where}): ${line}`);
      if (r.code !== 0 || !out || typeof out !== 'object') {
        this.endActive(root, ids);
        for (const id of ids) {
          const t = this.host.task(root, id);
          if (t) this.host.broadcastTask(root, t);
        }
        // the batch did not answer as it should: the old way, one by one, keeps the queue going
        say(`не прошло — ${outputLines(r)[0] ?? `код выхода ${r.code}`}; ветки — по одной`);
        return ids;
      }
      const holds = Array.isArray(out.left) ? out.left.filter((l) => l?.reason === 'base' && typeof l.id === 'string') : [];
      for (const h of holds) this.waitFor(root, [h.id], 'base', String(h.message));
      const eligible = ids.filter((id) => !holds.some((h) => h.id === id));
      const left = idsOf(out.left, 'id').filter((id) => eligible.includes(id));
      if (out.ok === true) {
        this.logged.delete(`${where}\u0000batch`);
        const merged = idsOf(out.merged, 'id');
        // Settle git ancestry and hand off to `startRelease` BEFORE clearing `active` and broadcasting tasks so the
        // board transitions atomically `идёт слияние` → `идёт выкладка` / `выкладка завершена` without flashing `pending` (T-378).
        if (this.host.settleTask && merged.length) await Promise.all(merged.map((id) => this.host.settleTask!(root, id)));
        this.drop(root, merged);
        const refs = merged.map((id) => taskRef(id, this.host.task(root, id)?.title)).join(', ');
        this.host.log(`слияние пачкой (${where}): влиты ${merged.join(', ')}${left.length ? `; по одной — ${left.join(', ')}` : ''}`);
        if (merged.length) this.host.toast('info', this.host.projectRef(root, `${refs}: ${merged.length > 1 ? 'ветки влиты пачкой' : 'ветка влита'} — дождались очереди`));
        const from = releaseFromOut(out);
        if (from && merged.length) this.startRelease(root, merged[0], from, merged.slice(1));
        this.endActive(root, ids);
        for (const id of ids) {
          const t = this.host.task(root, id);
          if (t) this.host.broadcastTask(root, t);
        }
        return ids.filter((id) => left.includes(id));
      }
      this.endActive(root, ids);
      for (const id of ids) {
        const t = this.host.task(root, id);
        if (t) this.host.broadcastTask(root, t);
      }
      const reason = typeof out.reason === 'string' ? out.reason : '';
      // no branch is to blame, all wait for the next pass: the main checkout taken or its changes in the way; its packages
      // broken (T-162); the checks of config.yaml not allowed — the person's «Разрешить» (T-185)
      if (reason === 'busy' || reason === 'dirty' || reason === 'deps' || reason === 'trust') {
        this.waitFor(root, ids, reason, waitWords(reason, out.message));
        return [];
      }
      // checks failing on the batch find the guilty branch one by one; any other answer — a reason this server may not know:
      // one by one as well, where each branch's own `qed done` says why it waits (T-193)
      const message = waitWords(reason, out.message);
      say(`${reason === 'checks' ? 'проверка не прошла' : 'не влилась'} — ${message}; ветки — по одной`);
      return eligible;
    } finally {
      this.endActive(root, ids);
    }
  }

  private async retry(root: string, id: string, token?: string): Promise<void> {
    const r = await this.host.merging(root, [id], () => {
      this.beginActive(root, [id]);
      const cwd = this.host.taskCwd(root, id);
      return this.host.runner.run(['done', id, '--defer-release', '--keep-lock', ...(token ? ['--request-token', token] : []), '--json', '--repo', cwd], {
        cwd,
        timeoutMs: DONE_TIMEOUT_MS,
        // one by one: the branch must not join the other waiting ones again — it is the queue that merges them
        env: { QED_MERGE_LOCK_WAIT_MS: String(RETRY_LOCK_WAIT_MS), QED_MERGE_JOIN: '0' },
      });
    });
    try {
      const out = parseJsonOut(r);
      const merge = r.code === 0 ? (out as { merge?: MergeOut } | null)?.merge : undefined;
      if (r.code === 0 && (merge?.mode === 'ff' || merge?.mode === 'no-ff' || merge?.mode === 'none') && this.host.settleTask) {
        await this.host.settleTask(root, id);
      }
      const t = this.host.task(root, id);
      const source = taskKey(root, id);
      if (r.code !== 0) {
        this.endActive(root, [id]);
        if (t) this.host.broadcastTask(root, t);
        const line = outputLines(r)[0] ?? `код выхода ${r.code}`;
        this.logOnce(source, `слияние ${id} (${rootKey(root)}): повтор не прошёл — ${line}`);
        // the card still waits: it says why the queue cannot merge it (T-193)
        if (waits(t)) this.waitFor(root, [id], EXIT, waitWords(EXIT, line));
        return;
      }
      this.logged.delete(source);
      if (merge?.mode === 'ff' || merge?.mode === 'no-ff') {
        this.drop(root, [id]);
        this.host.toast('info', this.host.projectRef(root, `${taskRef(id, t?.title)}: ветка влита — дождалась очереди`));
      } else if (merge?.mode === 'none') {
        this.drop(root, [id]);
      } else if (waits(t)) {
        // the card itself says it waits: why — the command's reason and words, a reason this server does not know too (T-193)
        const reason = typeof merge?.reason === 'string' ? merge.reason : '';
        this.waitFor(root, [id], reason, waitWords(reason, merge?.message, merge?.files), merge?.edited);
      } else {
        this.drop(root, [id]);
        this.leftOut(root, id, t, merge);
      }
      // Start release BEFORE clearing `active` and broadcasting the landed task so the UI transitions atomically (T-378).
      this.settled(root, id, out);
      this.endActive(root, [id]);
      if (t) this.host.broadcastTask(root, t);
    } finally {
      this.endActive(root, [id]);
    }
  }

  /**
   * The retry took the card out of the queue without merging it and without a conflict or failed checks for the session
   * — `ветка не влита` (git refused): a line of the journal, a toast and a notice, never silence (T-238: T-213 stayed out
   * of main for ten days, nobody told). A conflict or failed checks — {@link settled} hands them on.
   */
  private leftOut(root: string, id: string, t: Task | null, merge: MergeOut | undefined): void {
    if (merge?.mode === 'waiting') return;
    const state = typeof merge?.state === 'string' ? merge.state : t?.merge;
    if (state === 'conflict' || state === 'failed' || state === 'waiting' || state === 'none' || state === undefined) return;
    const reason = typeof merge?.reason === 'string' ? merge.reason : '';
    this.tellLeft(root, id, t, waitWords(reason, merge?.message, merge?.files));
  }

  /** «ветка не влита» of a card, told: the journal, a toast and a notice with «Влить ветку»; tracked on disk (T-292). */
  private tellLeft(root: string, id: string, t: Task | null | undefined, words: string): void {
    const key = rootKey(root);
    const tk = taskKey(root, id);
    const now = this.now();
    const stamp = this.strayStamp(root, id, 'pending');
    const stray = this.strayCalls();
    const prev = stray.get(tk);
    const same = prev?.state === stamp;
    const count = (same ? (prev.count ?? 0) : 0) + 1;
    const since = same ? prev.since : now;
    stray.set(tk, { state: stamp, since, told: now, count });
    this.saveCalls();
    const age = same && now - since >= 60_000 ? ` уже ${waitedWords(now - since)}` : '';
    const why = words ? ` — ${words}` : '';
    this.host.log(`слияние ${id} (${key}): ветка не влита${age} и в очереди больше не ждёт${why}`);
    const text = this.host.projectRef(root, `${taskRef(id, t?.title)}: ветка не влита${age}${why}. Тебе: «Влить ветку» на карточке; не вливается — открой сессию задачи`);
    this.host.toast('warn', text);
    this.host.notice?.({ tag: `merge-left-${key}-${id}`, body: text, url: '/' });
  }

  /**
   * After a `qed done` the server ran («Закрыть без сессии», «Влить ветку», a pass of the queue): merged → the release in
   * the background; a conflict or failed checks → the task's session; still waiting → the next pass.
   */
  settled(root: string, id: string, out: unknown): void {
    const o = out && typeof out === 'object' ? (out as { merge?: MergeOut; release_from?: unknown }) : null;
    const from = releaseFromOut(o);
    if (from) this.startRelease(root, id, from);
    const state = o?.merge?.mode === 'pending' ? (o.merge.state as MergeState | undefined) : undefined;
    if (state === 'conflict' || state === 'failed') {
      if (requestedTasks(root).includes(id)) {
        this.kick();
        return;
      }
      // handed on here: persisted on disk so a pass (or restart) does not open another session for the same state (T-292)
      const key = taskKey(root, id);
      const stamp = this.strayStamp(root, id, state);
      this.strayConfirm.delete(key);
      const stray = this.strayCalls();
      const prev = stray.get(key);
      stray.set(key, prev?.state === stamp ? { ...prev, handed: true } : { state: stamp, since: this.now(), handed: true });
      this.saveCalls();
      void this.handOver(root, id, state);
    }
  }

  /**
   * `/qed-done T-NNN` into the task's live session, else a new session of the task opened with it — in the task's own
   * project, open on the board or not. Neither works → a toast and a line of the journal: «Влить ветку» on the card
   * repeats the merge.
   */
  private async handOver(root: string, id: string, state: 'conflict' | 'failed'): Promise<void> {
    const ref = this.host.projectRef(root, taskRef(id, this.host.task(root, id)?.title));
    const text = `/${SKILL_DONE} ${id}`;
    try {
      const session = this.host.liveSession(root, id);
      if (session) await this.host.type(session, text);
      else await this.host.openSession(root, id, text);
      this.host.toast('warn', `${ref}: ${MERGE_LABEL[state]} — разбирает сессия задачи`);
      this.host.log(`слияние ${id} (${rootKey(root)}): ${MERGE_LABEL[state]} — отдано сессии задачи`);
    } catch (e) {
      const why = (e as Error).message;
      this.host.toast('warn', `${ref}: ${MERGE_LABEL[state]} — сессию задачи открыть не удалось: ${why} (повторить слияние — «Влить ветку» в разделе задачи)`);
      this.host.log(`слияние ${id} (${rootKey(root)}): ${MERGE_LABEL[state]} — сессии не передано: ${why}`);
    }
  }
}

/**
 * `release_from` of `qed done --defer-release --json` or `qed merge --json`: where and from which HEAD the release runs,
 * and the key of the merge lock the merge left to it (`--keep-lock`, T-162); null — none.
 */
export function releaseFromOut(out: unknown): ReleaseFrom | null {
  const f = out && typeof out === 'object' ? (out as { release_from?: unknown }).release_from : null;
  if (!f || typeof f !== 'object') return null;
  const { root, base, lock, commit } = f as { root?: unknown; base?: unknown; lock?: unknown; commit?: unknown };
  if (typeof root !== 'string' || !root || typeof base !== 'string') return null;
  return { root, base, ...(typeof lock === 'string' && lock ? { lock } : {}), ...(typeof commit === 'string' && commit ? { recover: commit } : {}) };
}
