/** A chat request for a server restart, independent of the agent and of the session once the card joins the queue. */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { git, isAncestor, isRepo } from '../shared/git.js';
import { MERGE_LABEL, taskRef } from '../shared/labels.js';
import { TASK_ID_RE, parseFrontmatter, type Task } from '../shared/schema.js';
import { loadConfig, readRelease, taskPath, writeFileAtomic } from '../shared/store.js';
import { startDetachedWorker } from './relaunch.js';
import { readRestartFile, RESTART_RESULT_MS, restartFiles, type RestartArgs, type RestartResult } from './restart-files.js';
import { loadTask, rootKey } from './state.js';

const POLL_MS = 600;
const START_MS = 45_000;
/** Brief continuous idle window before an automatic stale-build restart launches (T-437). */
export const AUTO_RESTART_IDLE_MS = 3_000;
const RESTART_WORDS = /^(?:перезапусти|перезапустите|перезагрузи|перезагрузите) сервер(?: qed)?[.!]*$/iu;
const QED_NAMED = / qed[.!]*$/iu;
const CLOSE_WORDS = /^((?:закрой|закройте) задачу(?: (?:без выкладки|t-\d{3,}))?)[, ]+и (.+)$/iu;

/** A whole request only: mentions in examples, quotes, code, or a longer prompt remain chat text. */
export function chatRestart(text: string): { close: string | null } | null {
  if (/[\r\n]/.test(text.trim())) return null;
  const words = text.trim().replace(/\s+/g, ' ').replace(/^пожалуйста[,]? /iu, '').replace(/,? пожалуйста(?=[.!]*$)/iu, '');
  if (RESTART_WORDS.test(words) && QED_NAMED.test(words)) return { close: null };
  const pair = CLOSE_WORDS.exec(words);
  return pair && RESTART_WORDS.test(pair[2]) ? { close: pair[1] } : null;
}

interface CloseOrder {
  root: string;
  task: string;
  title: string;
  session: string;
  prompt: string;
  releaseBefore: string;
  heard?: true;
  ended?: true;
}

interface RestartOptions {
  settingsFile: string;
  port: number;
  running(): Omit<RestartArgs, 'id' | 'resultFile'>;
  busy(): boolean;
  live(session: string): boolean;
  takeLocks(): (() => void) | null;
  beforeStop(): void;
  tell(level: 'info' | 'warn', text: string): void;
  /** Quiet server log for background scheduling messages (optional). */
  log?: (line: string) => void;
  /** Returns false when automatic stale-build restart is disabled or unsafe (e.g. no ptyhost). */
  canAutoRestart?: () => boolean;
  /** Continuous idle settle window before auto-restart launches; tests may pass 0. */
  autoIdleMs?: number;
  now?: () => number;
  start?: (args: RestartArgs, failed: (e: Error) => void) => void;
}

type OrderState = { state: 'waiting' | 'ready' } | { state: 'failed'; reason: string };
const WAITING: OrderState = { state: 'waiting' };
const READY: OrderState = { state: 'ready' };
const releaseStamp = (release: ReturnType<typeof readRelease>) =>
  release ? JSON.stringify([release.status, release.started, release.ended, release.head]) : '';

/** An effective worktree card can say «закрыта» before either the commit or the merge. Check the main branch as well. */
function inMain(root: string, task: string): boolean {
  if (!isRepo(root)) return true;
  const ref = `refs/heads/qed/${task}`;
  if (git(['show-ref', '--verify', '--quiet', ref], root).code === 0 && !isAncestor(root, ref, 'HEAD')) return false;
  const out = git(['show', `HEAD:./.qed/tasks/${task}.md`], root);
  if (out.code !== 0) return false;
  const { data } = parseFrontmatter(out.stdout, taskPath(root, task));
  return data.status === 'done' && (!data.merge || data.merge === 'none');
}

function orderState(o: CloseOrder, live: boolean, idle: boolean): OrderState {
  const task = loadTask(o.root, o.task);
  const failed = (reason: string): OrderState => ({ state: 'failed', reason });
  if (!task) return failed('карточка задачи не найдена');
  if (task.status !== 'done') {
    return o.ended || !live || task.status !== 'doing' ? failed('закрытие задачи не прошло') : WAITING;
  }
  if (task.merge === 'waiting') return WAITING;
  if (task.merge !== 'none') return failed(MERGE_LABEL[task.merge]);
  const release = readRelease(o.root, o.task);
  if (release?.status === 'running') return WAITING;
  const fresh = release && releaseStamp(release) !== o.releaseBefore ? release : null;
  if (fresh?.status === 'failed') return failed(fresh.reason || 'выкладка не прошла');
  if (!idle) return WAITING;
  if (!inMain(o.root, o.task)) return o.ended || !live ? failed('правки задачи не попали в основную ветку') : WAITING;
  if (fresh) return READY;
  if (loadConfig(o.root).release.mode !== 'command') return READY;
  return o.ended || !live ? failed('итог выкладки не записан') : WAITING;
}

export class ServerRestart {
  private readonly files: ReturnType<typeof restartFiles>;
  private readonly now: () => number;
  private orders: CloseOrder[];
  private immediate = false;
  private autoHash: string | null = null;
  private attemptedAutoHash: string | null = null;
  private autoIdleSince: number | null = null;
  private worker: { id: string; at: number; orders: CloseOrder[]; kind: 'manual' | 'auto'; autoHash?: string } | null = null;
  private unlock: (() => void) | null = null;
  private timer: NodeJS.Timeout | null = null;
  private seenResult = '';

  constructor(private readonly o: RestartOptions) {
    this.files = restartFiles(o.settingsFile, o.port);
    this.now = o.now ?? (() => Date.now());
    const saved = readRestartFile<CloseOrder[]>(this.files.orders);
    this.orders = Array.isArray(saved)
      ? saved.filter((item) => item && typeof item.root === 'string' && path.isAbsolute(item.root) && TASK_ID_RE.test(item.task))
      : [];
  }

  start(): void {
    this.timer = setInterval(() => this.poll(), POLL_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.unlock?.();
  }

  stopping(): boolean {
    return this.unlock !== null;
  }

  projects(): string[] {
    return this.orders.map((item) => item.root);
  }

  request(): void {
    if (this.immediate || this.worker || this.orders.length || this.awaitingConfirmation()) {
      this.o.tell('info', 'Перезапуск сервера QED уже заказан');
      return;
    }
    this.immediate = true;
    this.o.tell('info', 'Перезапущу сервер QED, когда закончится текущая работа');
  }

  /** Schedules one automatic restart for the newer server build `hash` on disk, waiting for a safe idle window (T-437). */
  scheduleAuto(hash: string): void {
    if (!hash || this.stopping() || hash === this.attemptedAutoHash || hash === this.autoHash) return;
    this.autoHash = hash;
    this.autoIdleSince = null;
    this.o.log?.('новая сборка сервера QED на диске → запланирован автоперезапуск в окно простоя');
  }

  /** Cancels a pending automatic restart (e.g. build reverted or auto-restart turned off in settings). */
  cancelAuto(resetAttempted = false): void {
    this.autoHash = null;
    this.autoIdleSince = null;
    if (resetAttempted) this.attemptedAutoHash = null;
  }

  autoScheduled(): string | null {
    return this.autoHash;
  }

  /** The original closing goes to the session once. The order belongs to the project and the card. */
  after(root: string, task: Task, session: string, prompt: string): CloseOrder | null {
    if (this.stopping() || this.awaitingConfirmation() || this.orders.some((item) => rootKey(item.root) === rootKey(root) && item.task === task.id)) {
      this.o.tell('info', 'Перезапуск сервера QED уже заказан');
      return null;
    }
    const item: CloseOrder = {
      root, task: task.id, title: task.title, session, prompt,
      releaseBefore: releaseStamp(readRelease(root, task.id)),
      ...(task.status === 'done' ? { ended: true } : {}),
    };
    this.save([...this.orders, item]);
    this.immediate = false;
    return item;
  }

  cancel(item: CloseOrder): void {
    this.save(this.orders.filter((order) => order !== item));
  }

  heard(session: string, text: unknown): void {
    const item = typeof text === 'string' && this.orders.find((order) => order.session === session && !order.heard && order.prompt === text.trim());
    if (item) this.mark(item, 'heard');
  }

  turnEnded(session: string): void {
    const item = this.orders.find((order) => order.session === session && order.heard && !order.ended);
    if (item) this.mark(item, 'ended');
  }

  private mark(item: CloseOrder, key: 'heard' | 'ended'): void {
    item[key] = true;
    this.save(this.orders);
  }

  private save(orders: CloseOrder[]): void {
    writeFileAtomic(this.files.orders, JSON.stringify(orders));
    this.orders = orders;
  }

  private ready(idle: boolean): CloseOrder[] {
    const ready: CloseOrder[] = [];
    const failed: Array<{ order: CloseOrder; reason: string }> = [];
    for (const order of this.orders) {
      const result = orderState(order, this.o.live(order.session), idle);
      if (result.state === 'ready') ready.push(order);
      if (result.state === 'failed') failed.push({ order, reason: result.reason });
    }
    if (failed.length) {
      this.save(this.orders.filter((order) => !failed.some((entry) => entry.order === order)));
      for (const { order, reason } of failed) this.o.tell('warn', `Перезапуск QED отменён для ${taskRef(order.task, order.title)}: ${reason}`);
    }
    return ready;
  }

  /** Called by the detached process which will bring QED back. No public request can take the handoff. */
  accept(id: string): 'invalid' | 'busy' | 'accepted' {
    if (id !== this.worker?.id || this.stopping()) return 'invalid';
    if (this.o.busy()) return 'busy';
    const unlock = this.o.takeLocks();
    if (!unlock) return 'busy';
    try {
      const ready = this.ready(true);
      const auto =
        this.worker.kind === 'auto' &&
        this.autoHash !== null &&
        this.autoHash === this.worker.autoHash &&
        this.orders.length === 0 &&
        (this.o.canAutoRestart?.() ?? true);
      if (!this.immediate && !ready.length && !auto) return 'busy';
      this.o.beforeStop();
      if (ready.length) this.save(this.orders.filter((order) => !ready.includes(order)));
      writeFileAtomic(this.files.result, JSON.stringify({ id, at: this.now(), status: 'stopping' } satisfies RestartResult));
      this.immediate = false;
      if (this.autoHash) this.attemptedAutoHash = this.autoHash;
      this.autoHash = null;
      this.autoIdleSince = null;
      this.unlock = unlock;
      return 'accepted';
    } finally {
      if (!this.stopping()) unlock();
    }
  }

  poll(): void {
    try {
      this.pollResult();
      if (this.stopping() || this.worker || this.awaitingConfirmation()) return;
      const autoAllowed = this.o.canAutoRestart ? this.o.canAutoRestart() : true;
      const autoWanted = this.autoHash !== null && this.orders.length === 0 && autoAllowed;
      if (!autoWanted) this.autoIdleSince = null;
      if (!this.immediate && !this.orders.length && !autoWanted) return;
      const idle = !this.o.busy();
      const ready = this.ready(idle);
      if (!idle) {
        this.autoIdleSince = null;
        return;
      }
      const manual = this.immediate || ready.length > 0;
      if (!manual) {
        if (!autoWanted) return;
        const now = this.now();
        if (this.autoIdleSince === null) this.autoIdleSince = now;
        const settleMs = this.o.autoIdleMs ?? AUTO_RESTART_IDLE_MS;
        if (now - this.autoIdleSince < settleMs) return;
      }
      const id = randomUUID();
      const kind: 'manual' | 'auto' = manual ? 'manual' : 'auto';
      this.worker = {
        id,
        at: this.now(),
        orders: ready,
        kind,
        ...(kind === 'auto' && this.autoHash ? { autoHash: this.autoHash } : {}),
      };
      const start = this.o.start ?? startRestart;
      try {
        start({ ...this.o.running(), id, resultFile: this.files.result }, (e) => this.fail(id, e.message));
      } catch (e) {
        this.fail(id, (e as Error).message);
      }
    } catch (e) {
      this.o.tell('warn', `Перезапуск QED не прошёл: ${(e as Error).message}`);
    }
  }

  private pollResult(): void {
    const result = readRestartFile<RestartResult>(this.files.result);
    if (result && result.status !== 'stopping' && result.id !== this.seenResult && this.now() - result.at < RESTART_RESULT_MS) {
      this.seenResult = result.id;
      try {
        fs.rmSync(this.files.result, { force: true });
      } catch {
        // This process has seen the result already.
      }
      if (result.id === this.worker?.id) {
        if (result.status === 'failed') this.discard();
        else if (result.status === 'deferred') this.autoIdleSince = null;
        this.worker = null;
      }
      if (result.message) this.o.tell(result.status === 'restarted' ? 'info' : 'warn', result.message);
    }
    if (this.worker && !this.stopping() && this.now() - this.worker.at > START_MS) this.fail(this.worker.id, 'подготовка перезапуска не ответила');
  }

  private awaitingConfirmation(): boolean {
    const result = readRestartFile<RestartResult>(this.files.result);
    return result?.status === 'stopping' && this.now() - result.at < RESTART_RESULT_MS;
  }

  private fail(id: string, reason: string): void {
    if (this.worker?.id !== id) return;
    this.discard();
    this.worker = null;
    this.o.tell('warn', `Перезапуск QED не прошёл: ${reason}`);
  }

  private discard(): void {
    const orders = this.worker?.orders ?? [];
    if (this.worker?.kind === 'auto') {
      const hash = this.worker.autoHash ?? this.autoHash;
      if (hash) this.attemptedAutoHash = hash;
      this.autoHash = null;
      this.autoIdleSince = null;
    }
    this.immediate = false;
    if (orders.length) this.save(this.orders.filter((order) => !orders.includes(order)));
  }
}

function startRestart(args: RestartArgs, failed: (e: Error) => void): void {
  const file = import.meta.url.endsWith('.ts') ? './restart-main.ts' : './restart-main.js';
  startDetachedWorker(new URL(file, import.meta.url), args, failed);
}
