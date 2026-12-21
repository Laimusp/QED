/**
 * The server's side of the second opinion (T-072, D-2026-10-26-T070): «Второе мнение» on the board → `POST
 * /api/tasks/:id/review` → the models the registry calls usable now (`preflight`) → `qed review T-NNN --run` in the
 * background, outside the project's queue (as the release after «Закрыть без сессии»: minutes of work must not hold the
 * board's other actions); «Остановить» → `DELETE` → `qed review T-NNN --stop`.
 *
 * The answers are in → the task's live session gets `/qed-review T-NNN` typed into its input (ChatInput: the input is
 * cleared first; Claude at work — it waits in Claude Code's queue, as «Готово» does) and the state `delivered`; no
 * session that takes input → a notification to the phone, and the card says «замечания ждут разбора · Разобрать»
 * (the board opens the session with `/qed-review T-NNN`; the skill's `--show --take` marks them taken). The state file
 * is the review's only truth: the board follows it over WS (`review`), the full state carries every task's
 * (`AppState.reviews`).
 *
 * Ordered while Claude works (T-203, `after`: the board's button, `qed review --after`): the state is the
 * order (`queued`, order.ts) until the task's session ends its work with the offer to close the task (`onTurnEnded`):
 * then it starts as if pressed now. A turn that stopped for tests, background work or a question leaves it waiting;
 * «Отменить» (`DELETE`) and the task leaving the work cancel it; an order that cannot start says why in its state.
 */
import path from 'node:path';
import { SKILL_REVIEW, type ServerMessage } from '../../shared/api.js';
import { HELPER_LABEL, taskRef } from '../../shared/labels.js';
import { TASK_ID_RE, atWork, endsWork, nowIso, type ReviewRun, type SessionState, type Task } from '../../shared/schema.js';
import type { RunSelfResult } from '../../shared/self.js';
import { readReview, writeReview } from '../../shared/store.js';
import { HttpError } from '../app.js';
import type { HelperPreflight } from '../helpers/registry.js';
import { outputLines, parseJsonOut, type Runner } from '../runner.js';
import { rootKey, sameRoot } from '../state.js';
import { countsLine, emptyCounts } from './answer.js';
import { ORDER_CANCELLED, ORDER_DROPPED, endOrder, queuedReview } from './order.js';

/** The background `qed review --run` at most: waiting in the queue for another review's agy, then both models. */
export const REVIEW_JOB_TIMEOUT_MS = 3 * 3600_000;
/** How long `POST` waits for the review to write its first state (the answer carries it). */
export const REVIEW_START_WAIT_MS = 20_000;
const START_POLL_MS = 100;

/** What of a session tells whether Claude is still at its work (`atWork`, `endsWork`). */
export interface SessionAtWork {
  state: SessionState;
  last_ask?: string;
  last_message?: string;
}

/** A call for attention that is no session's state: the phone gets it (remote/notifier.ts). */
export interface PushNotice {
  /** a newer notice of the same tag replaces the older one on the phone */
  tag: string;
  body: string;
  url: string;
}

export interface ReviewHost {
  runner: Runner;
  log(line: string): void;
  /** the open project; null — none */
  root(): string | null;
  /** the card as the board shows it (its worktree's copy when it has one) */
  effectiveTask(id: string): Task | null;
  /** the checkout the task's commands run in */
  taskCwd(id: string): string;
  /** Codex and Antigravity that may run now (HelperRegistry.preflight) */
  preflight(): Promise<HelperPreflight[]>;
  /** the live session of the task in `root` that takes typed input now; null — none */
  liveSession(root: string, task: string): string | null;
  /**
   * the live session of the task in `root` whatever it takes (T-203: is Claude still at its work?); null — none. Absent
   * (tests that do not need it) — no session: a review asked for after the work starts at once.
   */
  session?(root: string, task: string): SessionAtWork | null;
  /** types `text` + Enter into the session's input (ChatInput.send); rejects when it takes none */
  type(session: string, text: string, opts?: { system?: boolean }): Promise<void>;
  broadcast(msg: ServerMessage): void;
  /**
   * the second opinion of a task of a project the board does not show changed (T-180): its sessions go out again as
   * `away` with it (`AwaySession.review`) — absent in tests that do not need it
   */
  awayChanged?(root: string, task: string): void;
  toast(level: 'info' | 'warn' | 'error', message: string): void;
  notice(n: PushNotice): void;
}

interface Job {
  root: string;
  id: string;
  /** the first state the run wrote (null — it ended before, or wrote none in REVIEW_START_WAIT_MS) */
  started: Promise<ReviewRun | null>;
  result: RunSelfResult | null;
  /** the state file before the run (JSON): the same after it ended — the run refused before it wrote any */
  before?: string;
  /** the POST answered with a state (the first one, or what the board shows while it starts), not with a refusal */
  answered?: boolean;
}

export class ReviewService {
  private readonly jobs = new Map<string, Job>();
  private readonly delivering = new Set<string>();
  /** reviews (task + start) whose answers this server typed or told about already: once each, whatever the file does */
  private readonly told = new Set<string>();
  /** orders being started now (`fire`): one Stop starts one review */
  private readonly firing = new Set<string>();

  constructor(private readonly host: ReviewHost) {}

  private key(root: string, id: string): string {
    return `${rootKey(root)}\u0000${id}`;
  }

  private requireRoot(): string {
    const root = this.host.root();
    if (!root) throw new HttpError(400, { error: 'проект не выбран — открой папку проекта' });
    return root;
  }

  private ref(id: string): string {
    return taskRef(id, this.host.effectiveTask(id)?.title);
  }

  /** The task's review is starting or running in this server. */
  busy(root: string, id: string): boolean {
    return this.jobs.has(this.key(root, id));
  }

  /** `POST /api/tasks/:id/review` (ReviewRequest): 202 with the review's first state, or why not (400/404/409). */
  async request(id: string, body: Record<string, unknown>): Promise<ReviewRun> {
    const root = this.requireRoot();
    if (body.repo !== undefined) {
      if (typeof body.repo !== 'string' || !body.repo.trim()) throw new HttpError(400, { error: 'repo — путь к папке проекта строкой' });
      if (!sameRoot(root, body.repo)) throw new HttpError(409, { error: `на доске открыт другой проект (${path.basename(root)}) — второе мнение задачи ${id} не запущено` });
    }
    if (!TASK_ID_RE.test(id)) throw new HttpError(400, { error: `номер задачи «${id}» не вида T-001` });
    const round = body.round === undefined || body.round === null || body.round === 1 ? undefined : body.round;
    if (round !== undefined && round !== 2) throw new HttpError(400, { error: 'круг (поле round) — только 2: второй круг после исправленного блокирующего замечания' });
    if (body.after !== undefined && typeof body.after !== 'boolean') throw new HttpError(400, { error: 'after — true или false: запуск после работы агента' });
    if (body.after === true && round) throw new HttpError(400, { error: 'после работы — только первый круг: второй агент запускает сам после исправлений' });
    const task = this.host.effectiveTask(id);
    if (!task) throw new HttpError(404, { error: `задача ${id} не найдена` });
    const ref = taskRef(id, task.title);
    if (task.status !== 'doing') throw new HttpError(409, { error: `${ref}: не в работе → второе мнение — только у задачи в работе` });
    const key = this.key(root, id);
    const last = readReview(root, id);
    if (this.jobs.has(key) || last?.status === 'running') throw new HttpError(409, { error: `${ref}: второе мнение уже идёт → дождись его или нажми «Остановить»` });
    if (body.after === true) {
      // pressed twice, or a CLI order after the button: the order stands as it is
      if (last?.status === 'queued') return last;
      const s = this.host.session?.(root, id) ?? null;
      if (s && atWork(s)) return this.order(root, id, task, ref);
    }
    // the job is held from before the check of the models (seconds: Codex's login, `agy models`): a second press or
    // «Остановить» meanwhile sees it
    let settle!: (r: ReviewRun | null) => void;
    const job: Job = { root, id, started: new Promise<ReviewRun | null>((r) => (settle = r)), result: null };
    this.jobs.set(key, job);
    const drop = () => {
      if (this.jobs.get(key) === job) this.jobs.delete(key);
      settle(null);
    };
    let ok: HelperPreflight[];
    let args: string[];
    try {
      const pre = await this.host.preflight();
      ok = pre.filter((p) => p.ok);
      if (!ok.length) {
        const details = pre.map((p) => p.reason ?? `${HELPER_LABEL[p.id]}: не готов`).filter(Boolean);
        throw new HttpError(409, {
          error: `${ref}: второе мнение не запущено — нет моделей, готовых к работе`,
          details: details.length ? details : ['подключи Codex, Antigravity или Claude в настройках доски («Второе мнение»)'],
        });
      }
      args = ['review', id, '--run', '--json', '--repo', root, '--helpers', ok.map((p) => p.id).join(',')];
      const agy = ok.find((p) => p.id === 'antigravity');
      if (agy?.model) args.push('--agy-model', agy.model);
      if (agy?.fallback) args.push('--agy-fallback', agy.fallback);
      for (const p of pre) if (!p.ok) args.push('--skip', `${p.id}=${p.reason ?? `${HELPER_LABEL[p.id]}: не готов`}`);
      if (round) args.push('--round', String(round));
    } catch (e) {
      drop();
      throw e;
    }
    const before = JSON.stringify(readReview(root, id));
    job.before = before;
    let cwd: string;
    try {
      cwd = this.host.taskCwd(id);
    } catch {
      cwd = root;
    }
    let running: Promise<RunSelfResult>;
    try {
      running = this.host.runner.run(args, { cwd, timeoutMs: REVIEW_JOB_TIMEOUT_MS });
    } catch (e) {
      running = Promise.resolve({ code: -1, stdout: '', stderr: (e as Error).message });
    }
    const ended = running.then(
      (r) => (job.result = r),
      (e: unknown) => (job.result = { code: -1, stdout: '', stderr: (e as Error).message }),
    );
    void this.firstState(root, id, before, job).then(settle);
    void ended.then((r) => this.onEnded(job, ref, r));
    const first = await job.started;
    if (first) {
      job.answered = true;
      this.publish(root, id, first);
      return first;
    }
    const r = job.result as RunSelfResult | null;
    if (r) {
      const lines = outputLines(r);
      if (r.code === 1) throw new HttpError(409, { error: lines[0] ?? `${ref}: второе мнение не запущено`, details: lines });
      const now = readReview(root, id);
      job.answered = true;
      if (now && JSON.stringify(now) !== before) return now;
      throw new HttpError(500, { error: lines[0] ?? `${ref}: второе мнение не запустилось (код выхода ${r.code})`, details: lines });
    }
    // still starting (a slow disk, a big project's snapshot): what the board shows until its first state comes over WS
    job.answered = true;
    return { task: id, status: 'running', round: round ?? 1, kind: task.kind === 'analysis' ? 'analysis' : 'code', started: nowIso(), snapshot: '', base: '', helpers: ok.map((p) => ({ id: p.id, status: 'waiting' as const })) };
  }

  /**
   * The order (T-203): the models that may look now (none — refused at once, as a press when Claude is done), written
   * as `queued`; it starts when the task's session ends its work (`onTurnEnded`).
   */
  private async order(root: string, id: string, task: Task, ref: string): Promise<ReviewRun> {
    const pre = await this.host.preflight();
    const ok = pre.filter((p) => p.ok);
    if (!ok.length) {
      const details = pre.map((p) => p.reason ?? `${HELPER_LABEL[p.id]}: не готов`).filter(Boolean);
      throw new HttpError(409, {
        error: `${ref}: второе мнение не заказано — нет моделей, готовых к работе`,
        details: details.length ? details : ['подключи Codex, Antigravity или Claude в настройках доски («Второе мнение»)'],
      });
    }
    // a review started while the models were checked (another press, `qed review` of the session) wins
    const now = readReview(root, id);
    if (this.jobs.has(this.key(root, id)) || now?.status === 'running') throw new HttpError(409, { error: `${ref}: второе мнение уже идёт → дождись его или нажми «Остановить»` });
    if (now?.status === 'queued') return now;
    const run = writeReview(root, queuedReview(id, task.kind === 'analysis' ? 'analysis' : 'code', ok.map((p) => p.id)));
    this.host.log(`второе мнение ${id}: заказано — запустится, когда агент предложит закрыть задачу`);
    this.publish(root, id, run);
    return run;
  }

  /**
   * A turn of a session of task `id` ended (Stop, T-203): it ended the work — `waiting` with the offer to close the task
   * (`endsWork`) — and an order waits → the review starts now. Not a turn that stopped for tests, background work or a
   * question; an order of a project the board does not show waits until that project is open on a later turn's end.
   */
  onTurnEnded(root: string, id: string, s: SessionAtWork): void {
    if (!TASK_ID_RE.test(id) || !sameRoot(root, this.host.root())) return;
    if (s.state !== 'waiting' || !(endsWork(s.last_message) || endsWork(s.last_ask))) return;
    const key = this.key(root, id);
    if (this.firing.has(key) || this.jobs.has(key) || readReview(root, id)?.status !== 'queued') return;
    void this.fire(root, id);
  }

  /** The order starts as a press now; it cannot (no models, no changes, the task closed) → its state and a toast say why. */
  private async fire(root: string, id: string): Promise<void> {
    const key = this.key(root, id);
    this.firing.add(key);
    try {
      await this.request(id, { repo: root });
      this.host.log(`второе мнение ${id}: агент закончил работу — заказ запущен`);
    } catch (e) {
      const ref = this.ref(id);
      const line = (e as Error).message || 'второе мнение не запустилось';
      const ended = endOrder(root, id, withoutRef(line, ref), 'failed');
      if (ended) this.publish(root, id, ended);
      this.host.toast('warn', line.startsWith(ref) ? line : `${ref}: ${line}`);
    } finally {
      this.firing.delete(key);
    }
  }

  /** The task left the work (closed, paused, cancelled) with its order waiting: the order goes (T-203). */
  dropOrder(root: string, id: string, status: Task['status']): void {
    if (status === 'doing' || !TASK_ID_RE.test(id) || this.firing.has(this.key(root, id))) return;
    if (readReview(root, id)?.status !== 'queued') return;
    const ended = endOrder(root, id, ORDER_DROPPED);
    if (ended) {
      this.host.log(`второе мнение ${id}: заказ снят — ${ORDER_DROPPED}`);
      this.publish(root, id, ended);
    }
  }

  /** The state the run wrote first (any change of the file), or null — the run ended first or wrote nothing in time. */
  private async firstState(root: string, id: string, before: string, job: Job): Promise<ReviewRun | null> {
    const deadline = Date.now() + REVIEW_START_WAIT_MS;
    for (;;) {
      const now = readReview(root, id);
      if (now && JSON.stringify(now) !== before) return now;
      if (job.result || Date.now() > deadline) return null;
      await new Promise((r) => setTimeout(r, START_POLL_MS));
    }
  }

  private onEnded(job: Job, ref: string, r: RunSelfResult): void {
    const key = this.key(job.root, job.id);
    if (this.jobs.get(key) === job) this.jobs.delete(key);
    const run = readReview(job.root, job.id);
    this.publish(job.root, job.id, run);
    // refused before it wrote any state (no models, no changes of the task — T-115): the last review is as it was
    const untouched = job.before !== undefined && JSON.stringify(run) === job.before;
    if (r.code !== 0 && (untouched || (run?.status !== 'stopped' && run?.status !== 'ok'))) {
      const line = outputLines(r).find((l) => !/^\s*[[{]/.test(l)) ?? `второе мнение не прошло (код выхода ${r.code})`;
      // such a refusal is the POST's own answer while it still waits; after its answer (a big project's snapshot
      // outlasted the wait) nothing else would show it
      if (!(r.code === 1 && untouched && !job.answered)) this.host.toast('warn', line.startsWith(ref) ? line : `${ref}: ${line}`);
    }
    void this.deliver(job.root, job.id);
  }

  private publish(root: string, id: string, review: ReviewRun | null): void {
    if (sameRoot(root, this.host.root())) this.host.broadcast({ type: 'review', task: id, review });
    else this.host.awayChanged?.(root, id);
  }

  /** The state file of a task of the open project changed (watcher): the boards follow it. */
  onFile(root: string, id: string, gone: boolean): void {
    if (!TASK_ID_RE.test(id)) return;
    const run = gone ? null : readReview(root, id);
    this.publish(root, id, run);
    // answers this server did not wait for (its run outlived a server that went down hard): delivered as well; a run of
    // this server delivers when its process ends, a run of `qed review` without the board marks its answers taken itself
    if (run?.status === 'ok' && !run.delivered && !run.outcome && !this.jobs.has(this.key(root, id))) void this.deliver(root, id);
  }

  /**
   * The answers of a review that ended ok: typed into the task's live session as `/qed-review T-NNN` (the state gets
   * `delivered`), else a notification. Once per review: delivered, an outcome or a delivery going — nothing.
   */
  async deliver(root: string, id: string): Promise<void> {
    const key = this.key(root, id);
    if (this.delivering.has(key)) return;
    const run = readReview(root, id);
    if (!run || run.status !== 'ok' || run.delivered || run.outcome) return;
    const once = `${key}\u0000${run.started}`;
    if (this.told.has(once)) return;
    this.told.add(once);
    this.delivering.add(key);
    try {
      const ref = this.refIn(root, id);
      const session = this.host.liveSession(root, id);
      if (session) {
        try {
          await this.host.type(session, `/${SKILL_REVIEW} ${id}`, { system: true });
          const now = readReview(root, id);
          if (now && now.status === 'ok' && !now.delivered) {
            const next = { ...now, delivered: nowIso() };
            writeReview(root, next);
            this.publish(root, id, next);
          }
          this.host.log(`второе мнение ${id}: ответы отправлены в сессию ${session}`);
          return;
        } catch (e) {
          this.host.log(`второе мнение ${id}: в сессию не отправлено — ${(e as Error).message}`);
        }
      }
      const body = `${ref}: второе мнение — ${what(run)}`;
      this.host.notice({ tag: `review-${id}`, body, url: '/' });
      this.host.toast('info', body);
    } finally {
      this.delivering.delete(key);
    }
  }

  private refIn(root: string, id: string): string {
    return sameRoot(root, this.host.root()) ? this.ref(id) : `${path.basename(root)} · ${id}`;
  }

  /** `DELETE /api/tasks/:id/review` («Остановить»): the review's tree killed, its state «stopped». */
  async stop(id: string): Promise<ReviewRun> {
    const root = this.requireRoot();
    if (!TASK_ID_RE.test(id)) throw new HttpError(400, { error: `номер задачи «${id}» не вида T-001` });
    const job = this.jobs.get(this.key(root, id));
    // an order (T-203): nothing runs yet — «Отменить» ends it here
    if (!job && !this.firing.has(this.key(root, id))) {
      const ended = endOrder(root, id, ORDER_CANCELLED);
      if (ended) {
        this.host.log(`второе мнение ${id}: ${ORDER_CANCELLED}`);
        this.publish(root, id, ended);
        return ended;
      }
    }
    // a stop while it starts waits for its first state: before it there is no process to stop
    if (job) await job.started;
    const r = await this.host.runner.run(['review', id, '--stop', '--json', '--repo', root], { cwd: root, timeoutMs: 60_000 });
    const out = parseJsonOut(r) as { review?: ReviewRun } | null;
    if (r.code === 0 && out?.review) {
      this.publish(root, id, out.review);
      return out.review;
    }
    const lines = outputLines(r);
    if (r.code === 1) throw new HttpError(409, { error: lines[0] ?? `${this.ref(id)}: второе мнение сейчас не идёт`, details: lines });
    throw new HttpError(500, { error: lines[0] ?? `${this.ref(id)}: остановить не удалось (код выхода ${r.code})`, details: lines });
  }
}

/**
 * The reason of a refusal as the order's state keeps it: without the task's ref and «второе мнение не запущено» in front
 * — the board's line says «Второе мнение 12:40: ответа нет — нет моделей, готовых к работе».
 */
function withoutRef(line: string, ref: string): string {
  const rest = line.startsWith(ref) ? line.slice(ref.length).replace(/^[\s:—–-]+/u, '') : line;
  return rest.replace(/^второе мнение не запущено\s*[—–-]\s*/iu, '') || line;
}

/** «2 серьёзных, 5 мелких — ждут разбора» / «замечаний нет» / «ответы ждут разбора». */
export function what(run: ReviewRun): string {
  const total = emptyCounts();
  let counted = false;
  for (const h of run.helpers)
    if (h.status === 'ok' && h.counts) {
      counted = true;
      for (const k of Object.keys(total) as Array<keyof typeof total>) total[k] += h.counts[k];
    }
  const touched = run.helpers.some((h) => h.touched) ? '; модель меняла файлы — смотри внимательно' : '';
  if (!counted) return `ответы ждут разбора${touched}`;
  const line = countsLine(total);
  return total.blocker + total.major + total.minor + total.nit ? `${line} — ждут разбора${touched}` : `${line}${touched}`;
}

