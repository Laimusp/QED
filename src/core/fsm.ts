/**
 * core: task state machine commands — start / pause / drop / accept (SPEC §«Карточка задачи», §«Команды CLI»).
 * All status changes go through store.setTaskStatus / writeTask, on the task's live card (`rootForTask`, SPEC §«Параллельная работа»): from
 * another task's worktree the card there is a snapshot of HEAD — a change to it would not reach the board and would
 * ride that task's branch into its merge.
 */
import path from 'node:path';
import { removePlan, removeTold } from '../shared/coord.js';
import { baseStamp } from './close-bases.js';
import { withdrawClose } from './close-request.js';
import { untrustDeferred } from '../shared/deferred-trust.js';
import { gitCommitOptions, currentTree, git, headHash, isRepo } from '../shared/git.js';
import { MERGE_LABEL, REVIEWED_LABEL, TASK_STATUS_LABEL, oneLine, taskRef } from '../shared/labels.js';
import { SESSION_ID_RE, START_NOW_NOTE, START_TIMER_NOTE, TASK_ID_RE, type DecisionRecord, type Task, type TaskStatus, canTransition, nowIso, taskKind } from '../shared/schema.js';
import { spanText, startAtFull, startAtMs } from '../shared/startat.js';
import {
  readRecord,
  readSession,
  readTask,
  readTaskStart,
  recordExists,
  recordPath,
  setTaskStatus,
  taskExists,
  writeRecord,
  writeSession,
  writeTask,
  writeTaskStart,
} from '../shared/store.js';
import { appendNote, mainCheckoutOf, noteStamp, refuse, rootForTask, statusPhrase } from './common.js';
import { LOCK_BUSY, gitPatient, mainBusyReason, mergeLockWaitMs, withMergeLock } from './merge.js';
import { type StartCaller, type StrayedWork, checkStartPlace, strayedWork } from './place.js';

export interface StartOptions {
  session?: string;
  force?: boolean;
  /**
   * the person said in a chat to start it at once (T-207, `qed open --now`): as `force`, and «Заметки» get
   * `START_NOW_NOTE` — its session asks nothing at the start, the dependencies the link search finds later do not hold it
   */
  now?: boolean;
  /** the task whose branch its worktree began on (T-207, `qed open --base`): «зависит от» gets it, «Заметки» the fact */
  base?: string;
  /**
   * the board's server starts a deferred task at its time (T-202): as `now`, and «Заметки» get `START_TIMER_NOTE` —
   * nobody sits at its session. Only a task that waits for its time (`start_at`, in the queue) whose time has come
   */
  timer?: boolean;
  /** the moment of the start, ms (tests); absent — now */
  nowMs?: number;
  /**
   * who runs the command (T-225, `callerOf(process.env, cwd)` — the CLI passes it): a chat's or another task's terminal
   * of the board, or a session outside the task's worktree, is refused (`checkStartPlace`); absent — not checked
   */
  caller?: StartCaller;
  json?: boolean;
}

/** A start by the clock later than this past its time says by how much (the server was off, the start failed before). */
export const TIMER_LATE_MS = 5 * 60_000;
/** `qed start --timer` earlier than this before the time is refused: the clock of the caller and the card agree to it. */
export const TIMER_EARLY_MS = 60_000;

/** «отложенная задача запущена по времени 10.11.2026 в 10:00 (с опозданием на 2 ч)» — the fact of a start by the clock. */
export function timerFact(at: number, now: number): string {
  const late = now - at;
  return `${START_TIMER_NOTE} ${startAtFull(at)}${late > TIMER_LATE_MS ? ` (с опозданием на ${spanText(late)})` : ''}`;
}

export interface OpenDependency {
  id: string;
  /** null: the card is missing */
  title: string | null;
  status: TaskStatus | null;
  /** closed in its own worktree, but its branch did not merge (`merge: pending`): a new worktree starts from the main
   *  branch and would not have its code */
  pending?: boolean;
}

export interface StartResult {
  task: Task;
  session: string | null;
  /** open dependencies that were overridden with --force */
  forced: OpenDependency[];
  /** the time a deferred task waited for, ms — the start took it off the card (T-202); absent — it waited for none */
  startAt?: number;
  /** uncommitted work in the main checkout one of its sessions may have left there (T-225); absent — none */
  strayed?: StrayedWork;
}

/**
 * depends_on entries whose task is not done/dropped (missing task counts as open), or closed with its branch not merged
 * (`merge: pending`: its code is not in the main branch yet). An analysis never holds a start (SPEC §«Карточка задачи»): the session
 * start names one still open, and the task builds on its record once it is closed. Each dependency is read where its
 * card is live (`rootForTask`): inside a worktree the other cards are snapshots of HEAD, and a card made after the
 * worktree is only in the main checkout.
 */
export function openDependencies(root: string, task: Task): OpenDependency[] {
  const open: OpenDependency[] = [];
  for (const dep of task.depends_on) {
    const where = rootForTask(root, dep);
    if (!taskExists(where, dep)) {
      open.push({ id: dep, title: null, status: null });
      continue;
    }
    const d = readTask(where, dep);
    if (taskKind(d) === 'analysis') continue;
    if (d.merge === 'pending') open.push({ id: dep, title: d.title, status: d.status, pending: true });
    else if (d.status !== 'done' && d.status !== 'dropped') open.push({ id: dep, title: d.title, status: d.status });
  }
  return open;
}

/**
 * «T-002 «Кэш ответов API» (в очереди)»; without `withStatus` — «T-002 «Кэш ответов API»»; a missing card — «T-009 (не
 * найдена)»; a branch not merged is named either way, it is why the task waits — «T-012 «…» (ветка не влита)».
 */
export function dependencyLabel(d: OpenDependency, withStatus = true): string {
  if (!d.status) return `${d.id} (не найдена)`;
  const ref = taskRef(d.id, d.title);
  if (d.pending) return `${ref} (${MERGE_LABEL.pending})`;
  return withStatus ? `${ref} (${TASK_STATUS_LABEL[d.status]})` : ref;
}

/** «начата, хотя не закрыты: T-001 «База», T-009 (не найдена)» — the `--force` fact for «Заметки» and the CLI. */
export function forcedText(open: OpenDependency[], withStatus = false): string {
  return `начата, хотя ${open.length === 1 ? 'не закрыта' : 'не закрыты'}: ${open.map((d) => dependencyLabel(d, withStatus)).join(', ')}`;
}

/**
 * A task whose first session starts in the main checkout itself (`parallel: shared`, or no worktree was possible): the
 * folder's files then (`writeTaskStart`, T-115) — what lay uncommitted there before it is not its work, and its second
 * opinion diffs from them. Only at the first session and only once: a later one (after a pause, or of a task started
 * before T-115) would count the task's own earlier changes as not its. In a worktree nothing: the branch's fork point
 * says where its work starts. Never throws: the review falls back to HEAD.
 */
function noteStart(where: string, id: string): void {
  try {
    if (path.resolve(mainCheckoutOf(where)) !== path.resolve(where) || readTaskStart(where, id) || !isRepo(where)) return;
    writeTaskStart(where, id, { tree: currentTree(where, { timeoutMs: 5 * 60_000 }), head: headHash(where), at: nowIso() });
  } catch {
    /* no record: the second opinion counts from HEAD and says other work may be in */
  }
}

/**
 * The task `id` of `--base` (T-207): a card there, not this task, not an analysis (its conclusions come as a record,
 * not as code), not dropped. Refusals name what to do.
 */
function baseTask(where: string, task: Task, id: string, json: boolean): Task {
  const ref = taskRef(task.id, task.title);
  if (!TASK_ID_RE.test(id)) refuse(json, [`--base «${id}» — не номер задачи → укажи номер вида T-001`]);
  if (id === task.id) refuse(json, [`${ref} не может начаться со своих же правок → убери флаг --base`]);
  const at = rootForTask(where, id);
  if (!taskExists(at, id)) refuse(json, [`задачи ${id} нет → проверь номер в флаге --base`]);
  const b = readTask(at, id);
  if (taskKind(b) === 'analysis') refuse(json, [`${taskRef(b.id, b.title)} — анализ: его выводы придут записью при закрытии → убери флаг --base`]);
  if (b.status === 'dropped') refuse(json, [`${taskRef(b.id, b.title)} отменена → убери флаг --base`]);
  return b;
}

export function start(root: string, id: string, opts: StartOptions = {}): StartResult {
  const json = !!opts.json;
  // the card where it is live; the session file stays in the caller's checkout, where the session's hooks read it
  const where = rootForTask(root, id);
  let task = readTask(where, id);
  if (task.status !== 'doing' && !canTransition(task.status, 'doing')) refuse(json, [`${statusPhrase(task)} — начать можно только задачу из очереди`]);
  // the task is worked on in its own session (T-225): not from a chat, another task's terminal or outside its worktree
  if (opts.caller) checkStartPlace(root, where, task, opts.caller, !!opts.session, json);

  // dependencies guard the backlog → doing transition; a task already in work only gets the session attached,
  // so a repeated `qed start` (new session, /qed-task again) neither refuses nor repeats the --force note
  const fresh = task.status !== 'doing';
  // a deferred task that still waits for its time (T-202): any start takes the time off the card — it waits no more
  const waits = fresh ? startAtMs(task.start_at) : null;
  const nowMs = opts.nowMs ?? Date.now();
  if (opts.timer) {
    const ref = taskRef(task.id, task.title);
    if (waits === null) refuse(json, [`${ref} не ждёт запуска по времени${fresh ? '' : ' — она уже в работе'}`]);
    if (waits - nowMs > TIMER_EARLY_MS) refuse(json, [`${ref}: время запуска ещё не пришло — ${startAtFull(waits)}`]);
  }
  const base = fresh && opts.base ? baseTask(where, task, opts.base, json) : null;
  const open = fresh ? openDependencies(where, task) : [];
  // the task whose branch it began on is open by design: it holds nothing, its fact is a line of its own
  const others = open.filter((d) => d.id !== base?.id);
  if (others.length && !opts.force && !opts.now && !opts.timer) {
    const what = others.length === 1 ? 'незакрытую задачу' : 'незакрытые задачи';
    refuse(json, [`${taskRef(task.id, task.title)} ждёт ${what}: ${others.map((d) => dependencyLabel(d)).join(', ')} (начать всё равно — флаг --force)`]);
  }
  const forced: OpenDependency[] = open;
  // one line of what the start went past, written once — at the move into work
  const facts = [
    ...(fresh && opts.now ? [`${START_NOW_NOTE}: на старте без вопросов`] : []),
    ...(waits !== null ? [opts.timer ? `${timerFact(waits, nowMs)}: на старте без вопросов` : `начата вручную — запуск по времени (${startAtFull(waits)}) снят`] : []),
    ...(others.length ? [forcedText(others)] : []),
    ...(base ? [`начата с правок ${taskRef(base.id, base.title)}${baseStamp(where, id, base.id)}`] : []),
  ];
  if (facts.length) task = { ...task, body: appendNote(task.body, `${noteStamp()} — ${facts.join('; ')}`) };
  if (base && !task.depends_on.includes(base.id)) task = { ...task, depends_on: [...task.depends_on, base.id] };
  if (waits !== null) task = withoutStartAt(task);

  const sessionRaw = (opts.session ?? process.env.CLAUDE_CODE_SESSION_ID ?? '').trim();
  let session: string | null = null;
  if (sessionRaw) {
    if (!SESSION_ID_RE.test(sessionRaw)) throw new Error(`идентификатор сессии «${sessionRaw}» — не UUID`);
    session = sessionRaw;
  }

  const sessions = session && !task.sessions.includes(session) ? [...task.sessions, session] : task.sessions;
  // its first session (the board's own `qed start` of a dragged card comes before it, without one)
  const firstSession = !!session && task.sessions.every((s) => s === session);
  task = writeTask(where, { ...task, status: 'doing', sessions });
  if (waits !== null) untrustDeferred(where, id);
  if (firstSession) noteStart(where, id);

  if (session) {
    const prev = readSession(root, session);
    const now = nowIso();
    writeSession(root, {
      ...(prev ?? { session_id: session, started: now, cwd: root }),
      session_id: session,
      task: id,
      state: 'running',
      updated: now,
    });
  }
  // work a session of the task left in the main checkout while the task has its own copy (T-225): its session hears it
  const strayed = strayedWork(where, task);
  return { task, session, forced, ...(waits !== null ? { startAt: waits } : {}), ...(strayed ? { strayed } : {}) };
}

/** The card without its start time (T-202): an ordinary task from here on. */
export function withoutStartAt(t: Task): Task {
  const { start_at: _gone, ...rest } = t;
  return rest;
}

export function pause(root: string, id: string, opts: { json?: boolean } = {}): Task {
  const where = rootForTask(root, id);
  const main = mainCheckoutOf(root);
  return withdrawClose(main, id, () => {
    const t = readTask(where, id);
    if (t.status === 'backlog') {
      removePlan(main, id);
      removeTold(main, id);
      return t;
    }
    // dropped → backlog is a legal store transition (restore), but `pause` is doing → backlog only (SPEC §«Карточка задачи»)
    if (t.status !== 'doing') refuse(!!opts.json, [`${statusPhrase(t)} — на паузу ставится только задача в работе`]);
    const out = setTaskStatus(where, id, 'backlog');
    removePlan(main, id);
    removeTold(main, id);
    return out;
  });
}

export function drop(root: string, id: string, reason: string, opts: { json?: boolean } = {}): Task {
  const where = rootForTask(root, id);
  const main = mainCheckoutOf(root);
  return withdrawClose(main, id, () => {
    const t = readTask(where, id);
    if (t.status === 'dropped') {
      removePlan(main, id);
      removeTold(main, id);
      return t;
    }
    if (!canTransition(t.status, 'dropped')) refuse(!!opts.json, [`${statusPhrase(t)} — отменить её нельзя`]);
    // one line: a multi-line reason with `## …` or ``` would split the card into sections
    const note = `${noteStamp()} — отменена: ${oneLine(reason) || 'причина не указана'}`;
    // a deferred task dropped waits for no time: brought back into the queue, it must not start by a time long past
    const out = writeTask(where, { ...withoutStartAt(t), status: 'dropped', body: appendNote(t.body, note) });
    if (startAtMs(t.start_at) !== null) untrustDeferred(where, id);
    removePlan(main, id);
    removeTold(main, id);
    return out;
  });
}

export function accept(root: string, recordId: string): DecisionRecord {
  const r = readRecord(root, recordId);
  if (r.human_reviewed) return r;
  return writeRecord(root, { ...r, human_reviewed: true });
}

/**
 * `qed accept` as the board runs it (SPEC §«Параллельная работа»). A record merged into the main checkout is marked there, not in the
 * task's worktree, and the mark is committed at once: in the main checkout nobody commits QED's files any more, and an
 * uncommitted record would block the next branch that changes it. A record of a closed task whose branch did not merge
 * lives only in the worktree: the mark is committed on the task's branch, so the next merge carries it. A draft of work
 * in progress is only marked (its closing commits it). Returns the record and where the mark was committed, if anywhere.
 */
export function acceptShared(
  root: string,
  recordId: string,
  opts: { json?: boolean } = {},
): { record: DecisionRecord; committed: 'main' | 'branch' | null; warning?: string } {
  const main = mainCheckoutOf(root);
  const target = main !== root && recordExists(main, recordId) ? main : root;
  const before = readRecord(target, recordId);
  if (before.human_reviewed || !isRepo(target)) return { record: accept(target, recordId), committed: null };
  const ref = taskRef(recordId, before.title);
  const rel = path.relative(target, recordPath(target, recordId)).replace(/\\/g, '/');
  const inHead = git(['cat-file', '-e', `HEAD:./${rel}`], target).code === 0;
  const closedHere = target !== main && taskExists(target, before.task) && readTask(target, before.task).status === 'done';
  const commitMark = (cwd: string): boolean => gitPatient(['commit', ...gitCommitOptions(), '--quiet', '-m', `${recordId}: отметка «${REVIEWED_LABEL}»`, '--', rel], cwd).code === 0;
  const notCommitted = `отметка не закоммичена — закоммить файл ${rel} (git commit -- ${rel})`;
  if ((target === main && inHead) || closedHere) {
    // the main checkout, or the task's branch that the next merge takes: both under the lock for QED's writes; a release
    // holding it is not waited for to its end — the board's «Принять» would hold the board's queue meanwhile (T-170)
    const r = withMergeLock(main, mergeLockWaitMs(), () => {
      if (target === main) {
        const busy = mainBusyReason(main);
        if (busy) refuse(!!opts.json, [`${ref}: отметка не поставлена — ${busy} (повторить позже — qed accept ${recordId})`]);
      }
      const record = accept(target, recordId);
      const ok = commitMark(target);
      return ok ? { record, committed: target === main ? ('main' as const) : ('branch' as const) } : { record, committed: null, warning: notCommitted };
    }, { waitHolds: false });
    if (r === null) refuse(!!opts.json, [`${ref}: отметка не поставлена — ${LOCK_BUSY} (повторить — qed accept ${recordId})`]);
    return r;
  }
  return { record: accept(target, recordId), committed: null };
}
