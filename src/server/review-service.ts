/**
 * Live-subagent «Ревью» orchestrator (T-395).
 *
 * Replaces the old batch second-opinion engine (`src/server/review/*`) with real read-only QED subagents
 * (`SubagentManager`, T-307/T-393). If the task's session is currently busy, the review is queued automatically
 * and fires as soon as the agent finishes its current turn; if free, it starts immediately.
 *
 * Runtime state (`SessionReviewState`) is attached to the task's live `SessionInfo.review` and synced over
 * existing WS `session`/`away` messages — no `.qed/review/` files and no separate WS event type.
 */
import { randomUUID } from 'node:crypto';
import {
  HELPER_IDS,
  isHelperId,
  isIdleAsleep,
  type HelperId,
  type ReviewRequest,
  type ReviewStartResponse,
  type SessionInfo,
  type SessionReviewState,
  type SubagentStartResponse,
  type SubagentWaitResponse,
  type Task,
} from '../shared/api.js';
import { asksPerson } from '../shared/asks.js';
import { HELPER_LABEL, taskRef } from '../shared/labels.js';
import { SESSION_ID_RE, TASK_ID_RE } from '../shared/schema.js';
import { HttpError } from './http-error.js';
import type { HelperReviewCheck } from './helpers/registry.js';
import type { PushNotice } from './remote/notifier.js';
import {
  buildReviewBrief,
  buildReviewDelivery,
  classifyReviewVerdict,
  type ReviewChildResult,
  type ReviewOutcomeSummary,
} from './review-brief.js';
import { rootKey, sameRoot } from './state.js';

/** Wait slice per poll cycle on each live reviewer subagent (5 min). */
const WAIT_SLICE_MS = 300_000;

export interface ReviewServiceDeps {
  log: (line: string) => void;
  root: () => string | null;
  effectiveTask: (id: string) => Task | null;
  taskIn: (root: string, id: string) => Task | null;
  taskCwd: (root: string, id: string) => string;
  defaultAgents: () => HelperId[];
  checkAgent: (id: HelperId) => Promise<HelperReviewCheck>;
  /** Returns the task's live or idle-asleep session in `root`, if any. */
  sessionForTask: (root: string, task: string) => SessionInfo | null;
  /** True when the task's session is currently working or holding input (`starting`/`running`/`background`/`limit`/`needs_input`/driver busy). */
  isSessionBusy: (info: SessionInfo) => boolean;
  /** Wakes an idle-asleep session or resumes the task's latest ended session; null if the task has no session to resume. */
  wakeOrResumeSession: (root: string, task: string) => Promise<SessionInfo | null>;
  startSubagent: (raw: Record<string, unknown>) => Promise<{ body: SubagentStartResponse }>;
  waitSubagent: (childId: string, timeoutMs: number, parentId: string) => Promise<SubagentWaitResponse>;
  cancelSubagent: (childId: string, reason: string) => void;
  typeInto: (sessionId: string, text: string) => Promise<void>;
  /** Re-publishes the task's session so `SessionInfo.review` propagates to open boards immediately. */
  publishTaskSession: (root: string, task: string) => void;
  /** T-429: resolves an implicit dispatcher watcher when a watching chat launches `qed review T-NNN` without `--watch`. */
  resolveAutoWatcher?: (root: string, task: string, callerSession: string) => { watcherSession: string; deliverToTask: boolean } | null;
  /** T-429: called whenever a review run settles (clean, findings, incomplete, failed, or stopped) for dispatcher wakes & stop-cock persistence. */
  onCompleted?: (
    root: string,
    task: Task,
    outcome: ReviewOutcomeSummary,
    meta: { watcherSession?: string; deliveredToTask: boolean },
  ) => void;
  /** T-429: notifies the app/peer-chat manager when a watched review starts, queues, or terminates so watcher overlay/idle-sleep stays accurate. */
  onWatcherStateChanged?: (watcherSession: string) => void;
  toast: (level: 'info' | 'warn' | 'error', message: string) => void;
  notice: (n: PushNotice) => void;
}

interface QueuedReview {
  root: string;
  task: string;
  parentId: string;
  /** Usable agents shown in UI while queued. */
  agents: HelperId[];
  /** Full requested reviewer set (including initially skipped ones) so queued reviews cannot silently drop missing reviewers. */
  requestedAgents: HelperId[];
  watcherSession?: string;
  deliverToTask: boolean;
}

interface RunningReview {
  root: string;
  task: string;
  parentId: string;
  agents: HelperId[];
  requestedAgents: HelperId[];
  children: Map<HelperId, string>;
  stopped: boolean;
  watcherSession?: string;
  deliverToTask: boolean;
  treeHash?: string;
  analysisHash?: string;
}

const keyOf = (root: string, task: string) => `${rootKey(root)}|${task}`;

function httpErrText(e: unknown): string {
  if (e instanceof HttpError) {
    const b = e.body as { error?: unknown } | null | undefined;
    if (b && typeof b.error === 'string' && b.error) return b.error;
  }
  return e instanceof Error ? e.message : String(e);
}

function parseRequestedAgents(raw: unknown): HelperId[] | null {
  if (raw === undefined) return null;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new HttpError(400, { error: 'agents — непустой список моделей (codex, antigravity, claude)' });
  }
  const seen = new Set<HelperId>();
  const out: HelperId[] = [];
  for (const v of raw) {
    if (!isHelperId(v)) throw new HttpError(400, { error: `неизвестная модель ${JSON.stringify(v)} — есть ${HELPER_IDS.join(', ')}` });
    if (!seen.has(v)) {
      seen.add(v);
      out.push(v);
    }
  }
  return out;
}

export class ReviewService {
  private readonly queued = new Map<string, QueuedReview>();
  private readonly running = new Map<string, RunningReview>();
  private readonly launching = new Set<string>();
  private disposed = false;

  constructor(private readonly deps: ReviewServiceDeps) {}

  /** Runtime review state for `SessionInfo.review`, or undefined when idle. */
  stateOf(root: string, task: string): SessionReviewState | undefined {
    const key = keyOf(root, task);
    const run = this.running.get(key);
    if (run) return { state: 'running', agents: [...run.agents] };
    const q = this.queued.get(key);
    if (q) return { state: 'queued', agents: [...q.agents] };
    return undefined;
  }

  /** Protects a task's session from idle sleep while a review is queued or running. */
  hasActiveOrQueued(root: string, task: string): boolean {
    const key = keyOf(root, task);
    return this.running.has(key) || this.queued.has(key) || this.launching.has(key);
  }

  /** True while any review across any project is queued, launching or running (holds server restart). */
  hasAnyActive(): boolean {
    return this.running.size > 0 || this.queued.size > 0 || this.launching.size > 0;
  }

  /** T-429: true while `watcherSessionId` is waiting on any queued or running watched review (protects dispatcher from idle sleep). */
  hasWatchedReview(watcherSessionId: string): boolean {
    const want = watcherSessionId.trim().toLowerCase();
    if (!want) return false;
    for (const q of this.queued.values()) {
      if (q.watcherSession?.toLowerCase() === want) return true;
    }
    for (const run of this.running.values()) {
      if (!run.stopped && run.watcherSession?.toLowerCase() === want) return true;
    }
    return false;
  }

  /**
   * `POST /api/tasks/:id/review`: launches live read-only review subagents immediately when the task's session
   * is free, or queues automatically when the task's agent is busy.
   */
  async request(taskId: string, rawBody: Record<string, unknown> = {}): Promise<ReviewStartResponse> {
    if (this.disposed) throw new HttpError(503, { error: 'сервер останавливается' });
    if (!TASK_ID_RE.test(taskId)) throw new HttpError(400, { error: `неверный номер задачи: ${taskId}` });
    const openRoot = this.deps.root();
    if (!openRoot) throw new HttpError(409, { error: 'проект на доске не открыт' });

    const body = rawBody as ReviewRequest;
    if (body.repo !== undefined && (typeof body.repo !== 'string' || !body.repo.trim())) {
      throw new HttpError(400, { error: 'repo — непустой путь к проекту' });
    }
    if (body.repo && !sameRoot(body.repo, openRoot)) {
      throw new HttpError(409, { error: 'на доске открыт другой проект' });
    }
    if (body.watcher_session !== undefined && (typeof body.watcher_session !== 'string' || !SESSION_ID_RE.test(body.watcher_session.trim()))) {
      throw new HttpError(400, { error: 'watcher_session — UUID сессии чата-наблюдателя' });
    }
    if (body.caller_session !== undefined && (typeof body.caller_session !== 'string' || !SESSION_ID_RE.test(body.caller_session.trim()))) {
      throw new HttpError(400, { error: 'caller_session — UUID сессии вызывающего чата' });
    }
    if (body.deliver_to_task !== undefined && typeof body.deliver_to_task !== 'boolean') {
      throw new HttpError(400, { error: 'deliver_to_task — true или false' });
    }

    const task = this.deps.effectiveTask(taskId);
    if (!task) throw new HttpError(404, { error: `задача ${taskId} не найдена` });
    if (task.status !== 'doing') {
      throw new HttpError(409, { error: `ревью запускается только для задачи в работе (${taskId} сейчас не в работе)` });
    }

    const requested = parseRequestedAgents(body.agents) ?? this.deps.defaultAgents();
    if (!requested.length) {
      throw new HttpError(409, { error: 'в настройках «Ревью» не включена ни одна модель → включи модель или выбери её в меню «Ревью»' });
    }

    const key = keyOf(openRoot, taskId);
    if (this.running.has(key) || this.launching.has(key)) {
      throw new HttpError(409, { error: `ревью задачи ${taskId} уже идёт` });
    }

    const live = this.deps.sessionForTask(openRoot, taskId);
    const wasLive = !!live && !isIdleAsleep(live);
    let parent = live;
    if (!parent || isIdleAsleep(parent)) {
      parent = await this.deps.wakeOrResumeSession(openRoot, taskId);
    }
    if (!parent) {
      throw new HttpError(409, { error: `у задачи ${taskId} нет открытой сессии → открой чат задачи, ревью запускает живых субагентов внутри него` });
    }

    const checks = await Promise.all(requested.map((id) => this.deps.checkAgent(id)));
    const usable = checks.filter((c) => c.ok);
    const skipped = checks.filter((c) => !c.ok);
    if (!usable.length) {
      throw new HttpError(409, { error: skipped.map((c) => c.reason ?? `${HELPER_LABEL[c.id]}: недоступен`).join('; ') });
    }

    const agents = usable.map((c) => c.id);
    const explicitWatcher = body.watcher_session?.trim().toLowerCase() || undefined;
    if (explicitWatcher && explicitWatcher === parent.session_id.toLowerCase()) {
      throw new HttpError(400, {
        error: 'нельзя указать --watch из самой сессии задачи → запусти обычное qed review без --watch',
      });
    }
    let watcherSession = explicitWatcher;
    let deliverToTask = body.deliver_to_task;
    if (!watcherSession && body.caller_session && this.deps.resolveAutoWatcher) {
      const auto = this.deps.resolveAutoWatcher(openRoot, taskId, body.caller_session.trim().toLowerCase());
      if (auto) {
        watcherSession = auto.watcherSession;
        if (deliverToTask === undefined) deliverToTask = auto.deliverToTask;
      }
    }
    if (watcherSession?.toLowerCase() === parent.session_id.toLowerCase()) {
      watcherSession = undefined;
    }
    const finalDeliverToTask = watcherSession ? (deliverToTask ?? false) : true;

    if (wasLive && this.deps.isSessionBusy(parent)) {
      this.queued.set(key, {
        root: openRoot,
        task: taskId,
        parentId: parent.session_id,
        agents,
        requestedAgents: [...requested],
        ...(watcherSession ? { watcherSession } : {}),
        deliverToTask: finalDeliverToTask,
      });
      this.deps.publishTaskSession(openRoot, taskId);
      if (watcherSession) this.deps.onWatcherStateChanged?.(watcherSession);
      this.deps.log(`ревью ${taskId}: агент занят — поставлено в очередь (${agents.map((a) => HELPER_LABEL[a]).join(', ')})`);
      if (skipped.length) {
        this.deps.toast('warn', `Ревью ${taskId}: пропущены — ${skipped.map((c) => c.reason ?? HELPER_LABEL[c.id]).join('; ')}`);
      }
      return { state: 'queued', agents, ...(watcherSession ? { watching: true } : {}) };
    }

    this.queued.delete(key);
    return this.launchNow(openRoot, task, parent.session_id, usable, skipped, requested, {
      watcherSession,
      deliverToTask: finalDeliverToTask,
    });
  }

  private notifyQueuedTerminated(q: QueuedReview, status: 'stopped' | 'failed', reason: string): void {
    if (q.watcherSession) this.deps.onWatcherStateChanged?.(q.watcherSession);
    if (!q.watcherSession || !this.deps.onCompleted) return;
    const task = this.deps.taskIn(q.root, q.task) ?? this.deps.effectiveTask(q.task);
    const taskStub: Task =
      task ??
      ({
        id: q.task,
        title: q.task,
        kind: 'task',
        status: 'doing',
      } as Task);
    const outcome = classifyReviewVerdict(
      taskStub,
      q.requestedAgents.map((agent) => ({ agent, status, error: reason })),
    );
    this.deps.onCompleted(q.root, taskStub, outcome, {
      watcherSession: q.watcherSession,
      deliveredToTask: false,
    });
  }

  /** `DELETE /api/tasks/:id/review`: cancels a queued review or stops all active reviewer subagents. */
  async stop(taskId: string): Promise<{ ok: true }> {
    const openRoot = this.deps.root();
    const matchKey = (map: Map<string, { root: string; task: string }>): string | null => {
      if (openRoot) {
        const k = keyOf(openRoot, taskId);
        if (map.has(k)) return k;
      }
      for (const [k, v] of map) if (v.task === taskId) return k;
      return null;
    };

    const qk = matchKey(this.queued);
    if (qk) {
      const q = this.queued.get(qk)!;
      this.queued.delete(qk);
      this.deps.publishTaskSession(q.root, q.task);
      this.deps.log(`ревью ${q.task}: заказ отменён`);
      this.notifyQueuedTerminated(q, 'stopped', 'ревью отменено до запуска');
      return { ok: true };
    }

    const rk = matchKey(this.running);
    if (rk) {
      const run = this.running.get(rk)!;
      run.stopped = true;
      this.running.delete(rk);
      for (const childId of run.children.values()) {
        try {
          this.deps.cancelSubagent(childId, 'ревью остановлено пользователем');
        } catch {
          /* already settled */
        }
      }
      this.deps.publishTaskSession(run.root, run.task);
      if (run.watcherSession) this.deps.onWatcherStateChanged?.(run.watcherSession);
      this.deps.log(`ревью ${run.task}: остановлено`);
      if (run.watcherSession && this.deps.onCompleted) {
        const task = this.deps.taskIn(run.root, run.task) ?? this.deps.effectiveTask(run.task);
        if (task) {
          const stoppedResults: ReviewChildResult[] = run.requestedAgents.map((agent) => ({
            agent,
            sessionId: run.children.get(agent),
            status: 'stopped',
          }));
          const outcome = classifyReviewVerdict(task, stoppedResults, {
            treeHash: run.treeHash,
            analysisHash: run.analysisHash,
          });
          this.deps.onCompleted(run.root, task, outcome, {
            watcherSession: run.watcherSession,
            deliveredToTask: false,
          });
        }
      }
      return { ok: true };
    }

    return { ok: true };
  }

  /**
   * Called when a task's session finishes a turn normally (Claude Stop hook, Codex/Agy `onTurnEnded` completed).
   * Fires a queued review automatically unless the agent stopped to ask the user a question.
   */
  onTurnEnded(root: string, taskId: string, sessionId: string, info: Pick<SessionInfo, 'state' | 'last_ask'>, completed = true): void {
    if (this.disposed || !completed) return;
    const key = keyOf(root, taskId);
    const q = this.queued.get(key);
    if (!q || this.running.has(key) || this.launching.has(key)) return;
    if (info.state !== 'waiting') return;
    if (asksPerson(info.last_ask)) return;

    const current = this.deps.sessionForTask(root, taskId);
    if (!current || current.session_id !== sessionId || this.deps.isSessionBusy(current)) return;

    const task = this.deps.taskIn(root, taskId);
    if (!task || task.status !== 'doing') {
      this.queued.delete(key);
      this.deps.publishTaskSession(root, taskId);
      this.notifyQueuedTerminated(q, 'stopped', 'задача больше не в работе — заказ ревью снят');
      return;
    }

    this.queued.delete(key);
    void this.fireQueued(q, task);
  }

  /** Drops any queued review when a task leaves `doing`. */
  dropTask(root: string, taskId: string, status: string): void {
    if (status === 'doing') return;
    const key = keyOf(root, taskId);
    const q = this.queued.get(key);
    if (!q) return;
    this.queued.delete(key);
    this.deps.publishTaskSession(root, taskId);
    this.deps.log(`ревью ${taskId}: заказ снят — задача больше не в работе`);
    this.notifyQueuedTerminated(q, 'stopped', 'задача больше не в работе — заказ ревью снят');
  }

  /** Drops any queued review whose parent session ended. */
  onSessionEnded(sessionId: string): void {
    for (const [key, q] of [...this.queued]) {
      if (q.parentId !== sessionId) continue;
      this.queued.delete(key);
      this.deps.publishTaskSession(q.root, q.task);
      this.deps.log(`ревью ${q.task}: заказ снят — сессия задачи закрылась`);
      this.notifyQueuedTerminated(q, 'failed', 'сессия задачи закрылась до запуска ревью');
    }
  }

  dispose(): void {
    this.disposed = true;
    this.queued.clear();
    for (const run of this.running.values()) run.stopped = true;
    this.running.clear();
  }

  private async fireQueued(q: QueuedReview, task: Task): Promise<void> {
    const key = keyOf(q.root, q.task);
    try {
      // Re-check ALL originally requested agents so skipped/unavailable ones are never silently dropped.
      const checks = await Promise.all(q.requestedAgents.map((id) => this.deps.checkAgent(id)));
      const usable = checks.filter((c) => c.ok);
      const skipped = checks.filter((c) => !c.ok);
      if (!usable.length) {
        const msg = skipped.map((c) => c.reason ?? HELPER_LABEL[c.id]).join('; ');
        this.deps.publishTaskSession(q.root, q.task);
        this.deps.toast('warn', `Ревью ${q.task} не запустилось: ${msg}`);
        this.notifyQueuedTerminated(q, 'failed', msg || 'ни один проверяющий недоступен');
        return;
      }
      await this.launchNow(q.root, task, q.parentId, usable, skipped, q.requestedAgents, {
        watcherSession: q.watcherSession,
        deliverToTask: q.deliverToTask,
      });
    } catch (e) {
      this.launching.delete(key);
      this.deps.publishTaskSession(q.root, q.task);
      const msg = httpErrText(e);
      this.deps.log(`ревью ${q.task}: автозапуск после работы не удался: ${msg}`);
      this.deps.toast('warn', `Ревью ${q.task} не запустилось: ${msg}`);
      this.notifyQueuedTerminated(q, 'failed', msg);
    }
  }

  private async launchNow(
    root: string,
    task: Task,
    parentId: string,
    usable: readonly HelperReviewCheck[],
    skipped: readonly HelperReviewCheck[],
    requestedAgents: readonly HelperId[],
    watchOpts: { watcherSession?: string; deliverToTask?: boolean } = {},
  ): Promise<ReviewStartResponse> {
    const key = keyOf(root, task.id);
    this.launching.add(key);
    try {
      const brief = buildReviewBrief({ mainRoot: root, task, cwdOverride: this.deps.taskCwd(root, task.id) });
      if (brief.empty) {
        throw new HttpError(409, { error: brief.emptyReason ?? `в задаче ${task.id} нечего проверять` });
      }

      const run: RunningReview = {
        root,
        task: task.id,
        parentId,
        agents: usable.map((c) => c.id),
        requestedAgents: [...requestedAgents],
        children: new Map(),
        stopped: false,
        ...(watchOpts.watcherSession ? { watcherSession: watchOpts.watcherSession } : {}),
        deliverToTask: watchOpts.deliverToTask !== false,
        ...(brief.treeHash ? { treeHash: brief.treeHash } : {}),
        ...(brief.analysisHash ? { analysisHash: brief.analysisHash } : {}),
      };
      this.running.set(key, run);
      this.deps.publishTaskSession(root, task.id);
      if (run.watcherSession) this.deps.onWatcherStateChanged?.(run.watcherSession);

      const spawnResults = await Promise.all(
        usable.map(async (c) => {
          const model = c.model ?? (c.id === 'claude' ? 'default' : undefined);
          try {
            const started = await this.deps.startSubagent({
              parent_session: parentId,
              agent: c.id,
              ...(model ? { model } : {}),
              ...(c.effort ? { effort: c.effort } : {}),
              mode: 'read-only',
              no_prompt: true,
              detach: true,
              // ReviewService itself owns settlement delivery (either `/qed-review` to the task or wake to the dispatcher),
              // so reviewers must not enqueue competing `<qed-subagent-wake>` turns on the task session (T-429).
              wake_policy: 'manual',
              cwd: brief.cwd,
              desc: `Ревью: ${HELPER_LABEL[c.id]}`,
              tool_use_id: `review:${randomUUID()}`,
              prompt: brief.prompt,
            });
            return { ok: true as const, check: c, body: started.body };
          } catch (e) {
            const err = httpErrText(e);
            this.deps.log(`ревью ${task.id}: не удалось запустить ${HELPER_LABEL[c.id]}: ${err}`);
            return { ok: false as const, check: c, error: err };
          }
        }),
      );

      const startedChildren: Array<{ agent: HelperId; session_id: string; model?: string }> = [];
      const preErrors: ReviewChildResult[] = skipped.map((c) => ({
        agent: c.id,
        status: 'skipped',
        error: c.reason,
      }));

      for (const sr of spawnResults) {
        if (sr.ok) {
          run.children.set(sr.check.id, sr.body.session_id);
          startedChildren.push({ agent: sr.check.id, session_id: sr.body.session_id, model: sr.body.model ?? sr.check.model });
        } else {
          preErrors.push({ agent: sr.check.id, model: sr.check.model, status: 'failed', error: sr.error });
        }
      }

      if (!startedChildren.length) {
        this.running.delete(key);
        this.deps.publishTaskSession(root, task.id);
        if (run.watcherSession) this.deps.onWatcherStateChanged?.(run.watcherSession);
        throw new HttpError(502, {
          error: preErrors.map((e) => `${HELPER_LABEL[e.agent]}: ${e.error ?? 'не запустился'}`).join('; '),
        });
      }

      run.agents = startedChildren.map((c) => c.agent);
      this.deps.publishTaskSession(root, task.id);
      this.deps.log(`ревью ${task.id}: запущены живые субагенты (${run.agents.map((a) => HELPER_LABEL[a]).join(', ')})`);

      if (skipped.length) {
        this.deps.toast('warn', `Ревью ${task.id}: пропущены — ${skipped.map((c) => c.reason ?? HELPER_LABEL[c.id]).join('; ')}`);
      }

      void this.awaitAndDeliver(key, run, task, startedChildren, preErrors);
      return {
        state: 'running',
        agents: [...run.agents],
        children: startedChildren.map((c) => ({ agent: c.agent, session_id: c.session_id })),
        ...(run.watcherSession ? { watching: true } : {}),
      };
    } finally {
      this.launching.delete(key);
    }
  }

  private async awaitAndDeliver(
    key: string,
    run: RunningReview,
    task: Task,
    children: ReadonlyArray<{ agent: HelperId; session_id: string; model?: string }>,
    preErrors: readonly ReviewChildResult[],
  ): Promise<void> {
    const childResults = await Promise.all(
      children.map(async (c): Promise<ReviewChildResult> => {
        try {
          for (;;) {
            if (run.stopped || this.disposed) {
              return { agent: c.agent, sessionId: c.session_id, model: c.model, status: 'stopped' };
            }
            const res = await this.deps.waitSubagent(c.session_id, WAIT_SLICE_MS, run.parentId);
            if (res.status === 'running' || res.status === 'needs_input') continue;
            return {
              agent: c.agent,
              sessionId: c.session_id,
              model: res.model ?? c.model,
              status: res.status,
              result: res.result,
              error: res.error,
            };
          }
        } catch (e) {
          if (run.stopped || this.disposed) {
            return { agent: c.agent, sessionId: c.session_id, model: c.model, status: 'stopped' };
          }
          const err = httpErrText(e);
          return { agent: c.agent, sessionId: c.session_id, model: c.model, status: 'failed', error: err };
        }
      }),
    );

    if (this.running.get(key) === run) {
      this.running.delete(key);
      this.deps.publishTaskSession(run.root, run.task);
      if (run.watcherSession) this.deps.onWatcherStateChanged?.(run.watcherSession);
    }
    if (run.stopped || this.disposed) return;

    const allResults: ReviewChildResult[] = [...childResults, ...preErrors];
    const outcome = classifyReviewVerdict(task, allResults, {
      treeHash: run.treeHash,
      analysisHash: run.analysisHash,
    });
    const normalized = outcome.results;
    const answered = normalized.filter((r) => r.status === 'done' && !!r.result?.trim());
    const failed = normalized.filter((r) => r.status === 'failed');

    let deliveredToTask = false;
    if (!answered.length) {
      if (failed.length) {
        const why = failed.map((r) => `${HELPER_LABEL[r.agent]}: ${r.error ?? 'не ответил'}`).join('; ');
        this.deps.log(`ревью ${task.id}: ответа нет (${why})`);
        this.deps.toast('warn', `Ревью ${task.id}: ответа нет — ${why}`);
      } else {
        this.deps.log(`ревью ${task.id}: все субагенты остановлены без ответа`);
      }
      this.deps.onCompleted?.(run.root, task, outcome, {
        watcherSession: run.watcherSession,
        deliveredToTask: false,
      });
      return;
    }

    if (run.deliverToTask) {
      const delivery = buildReviewDelivery(task, normalized);
      try {
        await this.deps.typeInto(run.parentId, delivery);
        deliveredToTask = true;
        this.deps.log(`ревью ${task.id}: ответы (${answered.map((r) => HELPER_LABEL[r.agent]).join(', ')}) переданы в сессию ${run.parentId}`);
      } catch (e) {
        const err = httpErrText(e);
        const ref = taskRef(task.id, task.title, 60);
        this.deps.log(`ревью ${task.id}: не удалось передать ответы в сессию ${run.parentId}: ${err}`);
        this.deps.toast('warn', `${ref}: ревью закончено (${answered.map((r) => HELPER_LABEL[r.agent]).join(', ')}), открой чат задачи для разбора`);
        this.deps.notice({
          tag: `review:${task.id}`,
          body: `${ref}: ответы ревью ждут разбора (${answered.map((r) => HELPER_LABEL[r.agent]).join(', ')})`,
          url: `/?open=${encodeURIComponent(run.parentId)}`,
        });
      }
    } else {
      this.deps.log(
        `ревью ${task.id}: итог (${outcome.verdict}; ${answered.map((r) => HELPER_LABEL[r.agent]).join(', ')}) направлен наблюдателю ${run.watcherSession ?? '—'}`,
      );
    }

    this.deps.onCompleted?.(run.root, task, outcome, {
      watcherSession: run.watcherSession,
      deliveredToTask,
    });
  }
}
