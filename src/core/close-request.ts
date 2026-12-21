/** A press belongs to the project, outside either branch. The short per-task lock protects only reads/writes,
 * never git, a session, project checks or a release. The generation fences replies after pause and a new press. */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { withFixLock } from '../shared/coord.js';
import { currentTree, git, headHash, isAncestor } from '../shared/git.js';
import { taskRef } from '../shared/labels.js';
import { pidAlive } from '../shared/mainlock.js';
import { SESSION_ID_RE, TASK_ID_RE, type ReleaseRun, type Task } from '../shared/schema.js';
import { loadConfig, mainCheckoutOf, parseTaskText, readRelease, readSession, readTask, releasePath, sessionsDir, taskExists, taskRootFor, writeFileAtomic, writeTask } from '../shared/store.js';
import { baseWaits, type BaseWait } from './close-bases.js';
import { assertTaskId, refuse } from './common.js';

interface Delivery {
  token: string;
  /** The reason for this hand-off. A different conflict or an unblocked continuation is a new hand-off. */
  key: string;
  session?: string;
  retryAt: number;
  failures: number;
}

export interface CloseRequest {
  generation: string;
  task: string;
  kind: 'session' | 'direct';
  release?: 'skip' | 'manual' | 'auto';
  owner?: number;
  /** The validated records before the card changes. A crash before its git commit can resume validation. */
  preparing?: string[];
  attempt?: string;
  attemptGroup?: { tasks: string[]; base: string; started: string };
  delivery?: Delivery;
  message?: string;
  blocked?: string;
  blockedAt?: string;
  resume?: { task: string; commit: string; text: string };
  /** Written under the merge lock BEFORE fast-forward; HEAD ancestry distinguishes either side of a crash. */
  move?: { base: string; commit: string; tasks: string[] };
}

const fileOf = (main: string, id: string) => path.join(sessionsDir(main), 'close', `${assertTaskId(id)}.json`);

/** Other checked moves may already be in main when a release worker is restarted. */
export function landedCloseRequests(main: string, head: string, skip: readonly string[]) {
  let files: string[];
  try { files = fs.readdirSync(path.join(sessionsDir(main), 'close')); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  const result: Array<{ task: string; release?: CloseRequest['release']; base: string; commit: string }> = [];
  for (const file of files) {
    const id = file.slice(0, -5);
    if (!file.endsWith('.json') || !TASK_ID_RE.test(id) || skip.includes(id)) continue;
    const r = readClose(main, id);
    if (r?.move?.commit && isAncestor(main, r.move.commit, head)) {
      result.push({ task: id, release: r.release, base: r.move.base, commit: r.move.commit });
    }
  }
  return result;
}

export function readClose(main: string, id: string): CloseRequest | null {
  let data: string;
  try {
    data = fs.readFileSync(fileOf(main, id), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
  const r = JSON.parse(data) as CloseRequest;
  if (r.task !== id || !r.generation || !['direct', 'session'].includes(r.kind)) throw new Error(`не читается просьба закрыть ${id}`);
  return r;
}

function persist(main: string, id: string, request: CloseRequest): void {
  const file = fileOf(main, id);
  writeFileAtomic(file, JSON.stringify(request));
  const fd = fs.openSync(file, 'r+');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  if (process.platform !== 'win32') {
    const parent = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
  }
}

function change(main: string, id: string, fn: (r: CloseRequest | null) => CloseRequest | null): CloseRequest | null {
  return withFixLock(main, `close-${assertTaskId(id)}`, () => {
    const before = readClose(main, id);
    const after = fn(before);
    if (after === before) return before;
    if (after) persist(main, id, after);
    else fs.rmSync(fileOf(main, id), { force: true });
    return after;
  });
}

export function acceptClose(main: string, task: Task, kind: CloseRequest['kind'], said?: CloseRequest['release']): CloseRequest {
  return change(main, task.id, (r) => {
    const live = readTask(taskRootFor(main, task.id), task.id);
    if (live.status !== 'doing' && live.status !== 'done') refuse(false, [`${taskRef(task.id, task.title)}: закрыть можно задачу в работе`]);
    if (!r) return { generation: randomUUID(), task: task.id, kind, ...(said ? { release: said } : {}) };
    return said && r.release !== said ? { ...r, release: said } : r;
  })!;
}

/** A pause/drop and its withdrawal are one transaction with respect to request acceptance and card preparation. */
export function withdrawClose<T>(main: string, id: string, transition: () => T): T {
  return withFixLock(main, `close-${assertTaskId(id)}`, () => {
    const result = transition();
    fs.rmSync(fileOf(main, id), { force: true });
    return result;
  });
}

export function cancelClose(main: string, id: string, generation?: string): void {
  if (readClose(main, id)) change(main, id, (r) => generation && generation !== r?.generation ? r : null);
}

export function beginClose(main: string, id: string, generation: string, token?: string): boolean {
  let taken = false;
  change(main, id, (r) => {
    if (!r || r.generation !== generation || (token && r.delivery?.token !== token) || (r.owner && pidAlive(r.owner))) return r;
    taken = true;
    return { ...r, blocked: undefined, owner: process.pid };
  });
  return taken;
}

function workVersion(main: string, id: string): string | undefined {
  const root = taskRootFor(main, id);
  try { return [headHash(main), headHash(root), currentTree(root)].join('/'); }
  catch { return undefined; }
}

function deliveryKey(problem: string | undefined, merge: Task['merge'], resume: CloseRequest['resume'], repair: boolean, blocked: string | undefined): string {
  const reason = repair ? blocked?.replace(/проверяемый коммит: [a-f0-9]+/g, '') : null;
  return JSON.stringify([problem, merge, resume, reason]);
}

export function endClose(main: string, id: string, generation: string, blocked?: string, session?: string): void {
  const blockedAt = blocked && !session && readClose(main, id)?.kind === 'direct' ? workVersion(main, id) : undefined;
  change(main, id, (r) => {
    if (r?.generation !== generation || r.owner !== process.pid) return r;
    if (blocked && session) {
      // The live session itself just saw this failure: record its delivery key so the board's next tick does not re-send `/qed-done` to it.
      let delivery = r.delivery;
      try {
        const where = taskRootFor(main, id);
        if (taskExists(where, id)) {
          const t = readTask(where, id);
          const waits = closeWaits(main, t, r);
          const problem = waits.length ? waitProblem(main, id, waits) : undefined;
          const repair = t.status === 'done' && (t.merge === 'conflict' || t.merge === 'failed');
          const key = deliveryKey(problem, t.merge, r.resume, repair, blocked);
          delivery = { token: r.delivery?.token ?? randomUUID(), key, session, retryAt: Date.now() + 60_000, failures: 0 };
        }
      } catch {
        /* keep previous delivery when the card cannot be read */
      }
      return { ...r, kind: 'session', owner: undefined, blocked, blockedAt: undefined, message: blocked, delivery };
    }
    return { ...r, owner: undefined, blocked, blockedAt, ...(blocked ? { message: blocked } : {}) };
  });
}

export function saveBaseWait(main: string, task: Task, message: string, generation?: string): void {
  const r = generation ? { generation } : acceptClose(main, task, 'direct');
  change(main, task.id, (cur) => cur?.generation === r.generation ? { ...cur, message, delivery: undefined } : cur);
}

export function prepareClose(root: string, card: Task, generation: string): Task {
  const main = mainCheckoutOf(root);
  return withFixLock(main, `close-${assertTaskId(card.id)}`, () => {
    const r = readClose(main, card.id);
    if (r?.generation !== generation || readTask(root, card.id).status !== 'doing') refuse(false, ['просьба закрыть задачу снята']);
    persist(main, card.id, { ...r, preparing: card.decisions });
    return writeTask(root, card);
  });
}

export function committedClosed(root: string, id: string): boolean {
  const blob = git(['show', `HEAD:./.qed/tasks/${assertTaskId(id)}.md`], root);
  return blob.code === 0 && parseTaskText(blob.stdout).status === 'done';
}

/** The card can already be committed in main while its code is still on a separate task branch. */
export function landed(main: string, id: string): boolean {
  if (!taskExists(main, id) || readTask(main, id).status !== 'done') return false;
  const repo = git(['rev-parse', '--git-dir'], main);
  if (repo.code !== 0) return repo.stderr.includes('not a git repository') && !fs.existsSync(path.join(main, '.git'));
  const branch = git(['rev-parse', '-q', '--verify', `refs/heads/qed/${id}`], main);
  return committedClosed(main, id) && (branch.code === 1 || (branch.code === 0 && isAncestor(main, branch.stdout.trim(), 'HEAD')));
}

export function recordMove(main: string, ids: string[], base: string, commit: string): void {
  for (const id of ids) {
    if (!TASK_ID_RE.test(id) || !readClose(main, id)) continue; // also used by older waiting cards
    change(main, id, (r) => r && { ...r, move: { base, commit, tasks: ids }, delivery: undefined });
  }
}

/** The release may already have taken effect even if its normal result file is lost. */
export function recordReleaseAttempt(main: string, ids: string[], head: string, base: string, started: string): void {
  const attemptGroup = ids.length > 1 ? { tasks: ids, base, started } : undefined;
  for (const id of ids) if (readClose(main, id)) change(main, id, (r) => r && { ...r, attempt: head, attemptGroup });
}

/** The process writes the outcome to each member. A receipt already written for the very same
 * execution can settle a sibling if the process died between those writes. */
export function siblingRelease(main: string, r: CloseRequest | null, last: ReleaseRun | null): ReleaseRun | null {
  if (!r?.attempt || !r.attemptGroup || last?.ended || (last && last.status !== 'failed')) return null;
  for (const id of r.attemptGroup.tasks) {
    if (id === r.task) continue;
    const receipt = readRelease(main, id);
    if (receipt?.ended && !receipt.manual && !receipt.asked && receipt.head === r.attempt
        && receipt.base === r.attemptGroup.base && receipt.started === r.attemptGroup.started
        && (receipt.status === 'ok' || receipt.status === 'failed') && (!last || receipt.started === last.started)) return receipt;
  }
  return null;
}

export function missingReleaseOutcome(main: string, id: string): boolean {
  if (readClose(main, id)?.attempt) return true;
  try { fs.statSync(releasePath(main, id)); return true; }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw e;
  }
}

export const UNKNOWN_RELEASE = 'итог прерванной выкладки неизвестен — проверь, что выложено, перед повтором';

export function closeWaits(main: string, task: Task, r: CloseRequest | null, tip?: string, head?: string): BaseWait[] {
  const resume = r?.resume;
  if (!task.depends_on.length && !task.body.includes('начата с правок') && !resume) return [];
  const target = head ?? headHash(main);
  if (!target) return [];
  const branch = tip ?? git(['rev-parse', '-q', '--verify', `refs/heads/qed/${task.id}`], main).stdout.trim();
  const waits = baseWaits(main, task, branch, target);
  if (resume && !isAncestor(main, resume.commit, target)) {
    const where = taskRootFor(main, resume.task);
    const base = taskExists(where, resume.task) ? readTask(where, resume.task) : null;
    const ref = taskRef(resume.task, base?.title);
    const problem = !base || base.status === 'dropped' || !isAncestor(main, resume.commit, `refs/heads/qed/${resume.task}`);
    waits.push({ task: resume.task, commits: [resume.commit], reason: problem ? `проверь основу ${ref} для отложенной работы` : `жду правки ${ref} для продолжения`, ...(problem ? { problem: true } : {}) });
  }
  return waits;
}

/** Also catch a cycle of three or more explicitly deferred continuations. Only walk actual, unsatisfied edges. */
function waitProblem(main: string, task: string, waits: BaseWait[], path: string[] = [task], seen = new Set<string>()): string | undefined {
  for (const w of waits) {
    if (w.problem) return w.reason;
    if (path.includes(w.task)) return `взаимное ожидание: ${[...path, w.task].join(' → ')}`;
    if (seen.has(w.task)) continue;
    seen.add(w.task);
    const root = taskRootFor(main, w.task);
    if (!taskExists(root, w.task)) continue;
    const next = closeWaits(main, readTask(root, w.task), readClose(main, w.task));
    const problem = waitProblem(main, w.task, next, [...path, w.task], seen);
    if (problem) return problem;
  }
  return undefined;
}

export const waitingText = (waits: BaseWait[]) => [...new Set(waits.map((w) => w.reason))].join('; ');

export interface PollResult {
  action: 'idle' | 'wait' | 'session' | 'direct' | 'release';
  message: string;
  token?: string;
  generation?: string;
  resume?: string;
  release?: CloseRequest['release'];
  base?: string;
  tasks?: string[];
  commit?: string;
  /** The owner has let go and this committed branch can join the board's merge batch. */
  queued?: boolean;
}

export interface CloseOptions {
  direct?: boolean;
  requestToken?: string;
  requestGeneration?: string;
  withRelease?: boolean;
  busySession?: boolean;
  liveSessions?: string;
  poll?: boolean;
  begin?: boolean;
  session?: string;
  sent?: string;
  retry?: string;
  error?: string;
  after?: string;
  commit?: string;
  resume?: string;
  resumed?: boolean;
  skipRelease?: boolean;
  alreadyReleased?: boolean;
  json?: boolean;
}

export function closeRequest(root: string, id: string, o: CloseOptions): PollResult {
  const main = mainCheckoutOf(root);
  const where = taskRootFor(main, id);
  const idle = (message = ''): PollResult => ({ action: 'idle', message });
  const json = !!o.json;
  const now = Date.now();
  if (o.sent || o.retry) {
    change(main, id, (r) => {
      const d = r?.delivery;
      if (!r || !d || d.token !== (o.sent || o.retry)) return r;
      return o.sent ? { ...r, delivery: { ...d, session: o.session || d.session, retryAt: now + 60_000 } }
        : { ...r, delivery: { ...d, session: undefined, retryAt: now + Math.min(15 * 60_000, 5000 * 2 ** Math.min(d.failures, 8)), failures: d.failures + 1 }, message: o.error || 'сессия пока недоступна' };
    });
    return idle();
  }

  let r = readClose(main, id);
  if ((o.requestGeneration && r?.generation !== o.requestGeneration) || (o.requestToken && r?.delivery?.token !== o.requestToken)) {
    return idle('просьба уже обработана или снята');
  }
  if (!taskExists(where, id)) {
    if (!o.poll) refuse(json, [`задачи ${id} нет`]);
    if (r) cancelClose(main, id, r.generation);
    return idle();
  }
  const t = readTask(where, id);
  if (!o.poll) {
    if ([o.skipRelease, o.alreadyReleased, o.withRelease].filter(Boolean).length > 1) refuse(json, ['укажи один режим выкладки']);
    if (!r && t.status === 'done' && t.merge === 'none' && landed(main, id)) return idle('задача уже закрыта');
    const mode = o.skipRelease ? 'skip' : o.alreadyReleased ? 'manual' : o.withRelease ? 'auto' : undefined;
    if (o.requestGeneration || o.requestToken) {
      r = change(main, id, (cur) => {
        if (!cur || cur.generation !== r?.generation || (o.requestToken && cur.delivery?.token !== o.requestToken)) return cur;
        return mode && mode !== cur.release ? { ...cur, release: mode } : cur;
      });
      if (!r || (o.requestGeneration && r.generation !== o.requestGeneration) || (o.requestToken && r.delivery?.token !== o.requestToken)) return idle('просьба уже обработана или снята');
    } else r = acceptClose(main, t, o.direct ? 'direct' : 'session', mode);
  }
  if (!r) return idle();
  const gen = r.generation;
  if (o.direct) return { action: 'direct', generation: gen, message: 'просьба закрыть задачу сохранена' };
  const update = (fn: (current: CloseRequest) => CloseRequest) => change(main, id, (current) => current?.generation === gen ? fn(current) : current);
  if (t.status === 'dropped' || t.status === 'backlog') {
    cancelClose(main, id, gen);
    return idle();
  }
  if (o.after || o.commit || o.resume) {
    if (!o.after || o.after === id || !TASK_ID_RE.test(o.after) || !o.resume?.trim() || !/^[a-f0-9]{7,64}$/.test(o.commit ?? ''))
      refuse(json, ['укажи задачу основы, её коммит и что доделать (--after, --commit, --resume)']);
    const commit = git(['rev-parse', '-q', '--verify', `${o.commit}^{commit}`], main).stdout.trim();
    if (!commit || (!isAncestor(main, commit, `refs/heads/qed/${o.after}`) && !isAncestor(main, commit, 'HEAD')))
      refuse(json, ['этого коммита нет в ветке основы или в основной ветке']);
    r = update((cur) => ({ ...cur, kind: 'session', blocked: undefined, delivery: undefined, resume: { task: o.after!, commit, text: o.resume!.trim() } }));
    if (r?.generation !== gen) return idle();
  }
  if (o.resumed && r.resume) {
    if (!isAncestor(main, r.resume.commit, 'HEAD')) refuse(json, ['нужный для продолжения коммит ещё не в основной ветке']);
    r = update((cur) => ({ ...cur, resume: undefined, blocked: undefined }));
    if (r?.generation !== gen) return idle();
  }
  if (r.owner && pidAlive(r.owner)) return idle('закрытие уже идёт');
  const wait = (message: string, resetDelivery = false): PollResult => {
    if (r.message !== message || (resetDelivery && r.delivery)) update((cur) => ({ ...cur, message, ...(resetDelivery ? { delivery: undefined } : {}) }));
    return { action: 'wait', generation: gen, release: r.release, message };
  };
  const move = r.move;
  if (move && !move.commit && t.decisions.length) {
    const range = move.base ? `${move.base}..HEAD` : 'HEAD';
    move.commit = git(['log', '-1', '--format=%H', '--fixed-strings', `--grep=[${t.decisions[0]}]`, range, '--', `.qed/tasks/${id}.md`], main).stdout.trim();
    if (move.commit) update((cur) => ({ ...cur, move }));
  }
  if (move && isAncestor(main, move.commit, 'HEAD')) {
    // A crash between updating main and starting the command is recoverable. A recorded attempt must never be replayed
    // automatically: even a killed command may have changed the external system before dying.
    const last = readRelease(main, id);
    if (siblingRelease(main, r, last)) {
      return { action: 'release', message: 'восстанавливаю итог общей выкладки', base: move.base, commit: move.commit, tasks: move.tasks };
    }
    if (!last && missingReleaseOutcome(main, id)) return wait(UNKNOWN_RELEASE);
    if (loadConfig(main).release.mode !== 'command' || (last && last.head && isAncestor(main, move.commit, last.head))) {
      if (last?.status === 'running') return wait('идёт выкладка');
      if (last?.status === 'failed' && !last.ended) return wait(UNKNOWN_RELEASE);
      cancelClose(main, id, gen);
      return idle(last?.reason ?? '');
    }
    return { action: 'release', message: 'слияние прошло, ожидается выкладка', base: move.base, commit: move.commit, tasks: move.tasks };
  }

  const waits = closeWaits(main, t, r);
  const problem = waits.length ? waitProblem(main, id, waits) : undefined;
  if (waits.length && !problem) return wait(waitingText(waits), true);
  const repair = t.status === 'done' && (t.merge === 'conflict' || t.merge === 'failed');
  if (t.status === 'done' && !problem && t.merge === 'waiting' && committedClosed(where, id))
    return { ...idle('ветка в очереди слияний'), queued: true };
  if (t.status === 'done' && !repair && !problem && !move && t.merge === 'none' && landed(main, id)) {
    cancelClose(main, id, gen);
    return idle('задача уже закрыта');
  }
  const message = problem || (repair ? r.blocked || 'разбери слияние в рабочей копии задачи' : r.resume?.text || 'просьба закрыть задачу сохранена');
  const key = deliveryKey(problem, t.merge, r.resume, repair, r.blocked);
  if (o.begin) {
    const session = o.session || process.env.QED_SESSION || process.env.CLAUDE_CODE_SESSION_ID;
    let begun = false;
    update((cur) => {
      if ((o.requestToken && cur.delivery?.token !== o.requestToken) || (cur.owner && pidAlive(cur.owner))) return cur;
      begun = true;
      return { ...cur, kind: 'session', message, delivery: { token: cur.delivery?.token ?? randomUUID(), key, session: session || cur.delivery?.session, retryAt: now + 60_000, failures: 0 } };
    });
    if (!begun) return idle('просьба уже обрабатывается или снята');
    return { action: 'session', generation: gen, release: r.release, message, ...(r.resume && !problem && !repair ? { resume: r.resume.text } : {}) };
  }
  if (!o.poll) return wait(message);
  if (r.blocked && r.kind === 'direct' && !repair && !problem && (!r.blockedAt || workVersion(main, id) === r.blockedAt)) return wait(r.blocked);
  const prepared = t.status === 'done' && r.preparing?.length && !r.resume;
  const action = repair || problem || (!prepared && r.kind === 'session') ? 'session' : 'direct';
  if (action === 'session' && o.busySession) return wait('жду сессию задачи');
  const live = new Set([o.session, ...(o.liveSessions ?? '').split(',').filter(Boolean)]);
  // A different board may never have watched the recipient's checkout. Its persisted PID still represents this delivery.
  const recipientLives = (sid: string) => live.has(sid) || (SESSION_ID_RE.test(sid) && [...new Set([where, main])].some((dir) => {
    const s = readSession(dir, sid);
    return s?.session_id === sid && s.task === id && s.state !== 'ended' && s.state !== 'crashed' && !!s.pid && s.pid > 0 && pidAlive(s.pid);
  }));
  let token: string | undefined;
  update((cur) => {
    const d = cur.delivery;
    if (cur.owner && pidAlive(cur.owner)) return cur;
    if (d?.key === key && (d.retryAt > now || (action === 'session' && d.session && recipientLives(d.session)))) return cur;
    token = randomUUID();
    return { ...cur, owner: undefined, message, delivery: { token, key, retryAt: now + 60_000, failures: d?.key === key ? d.failures : 0 } };
  });
  return token ? { action, token, generation: gen, message } : idle(r.message);
}
