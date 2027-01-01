/**
 * Domain service for task operations, AI link search jobs, background releases,
 * active manual merge tracking, and per-project `config.yaml` command trust (T-185, T-378, T-427).
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  LINK_WAIT_MAX_SEC,
  TASK_IMAGE_NAME_RE,
  TASK_TEXT_MAX,
  type ActiveMergeEntry,
  type CreateTaskRequest,
  type CreateTaskResponse,
  type DeleteTaskResponse,
  type LinkWaitResponse,
  type PatchTaskRequest,
  type PatchTaskResponse,
  type ProjectCommand,
  type ProjectTrust,
  type RecordSummary,
  type SessionInfo,
  type TaskResponse,
  type TrustRequest,
  type TrustResponse,
} from '../shared/api.js';
import { git, headHash } from '../shared/git.js';
import { needsRelease } from '../shared/glob.js';
import { REVIEWED_LABEL, TASK_ACTION_LABEL, TASK_STATUS_LABEL, shorten, taskRef } from '../shared/labels.js';
import {
  RECORD_ID_RE,
  RELEASE_TIMEOUT_SEC,
  SESSION_ID_RE,
  TASK_ID_RE,
  findSection,
  isTaskKind,
  nowIso,
  parseSections,
  withNotesOf,
  type DecisionRecord,
  type ReleaseRun,
  type Task,
  type TaskKind,
} from '../shared/schema.js';
import {
  addTaskImages,
  listReleases,
  loadConfig,
  readActiveMerge,
  readRelease,
  readTask,
  sessionsDir,
  taskImagesDir,
  taskPath,
  textSha,
  worktreePath,
  writeTask,
} from '../shared/store.js';
import { TRUST_STEP, commandWords, projectCommands, trustCommands, untrustedCommands } from '../shared/trust.js';
import {
  BOARD_LOCK_WAIT_MS,
  extractTaskId,
  linkKey,
  taskCwdIn,
  type TasksServiceContext,
} from './app-context.js';
import type { BuildWatch } from './build.js';
import { ChatRefusal } from './chat/asks.js';
import { decodeImages, imageExt } from './chat/images.js';
import { journalFile } from './chat/paths.js';
import { HttpError } from './http-error.js';
import { DONE_TIMEOUT_MS, type MergeQueue, type ReleaseFrom } from './mergequeue.js';
import type { PeerChatManager } from './peer-chat.js';
import type { ReviewService } from './review-service.js';
import { outputLines, parseJsonOut, type Runner } from './runner.js';
import { loadRecord, loadTask, rootKey, sameRoot, settleTaskLanded, worktreeRoots } from './state.js';
import { mergeLinkFields, worktreeExists } from './worktree.js';

/** The type a picture of a task is served with, by its file's kind (T-094). */
const IMAGE_TYPE: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };

export interface TasksServiceHost {
  merges: () => MergeQueue;
  reviews: () => ReviewService;
  peerChat: () => PeerChatManager;
  build: () => BuildWatch;
  effectiveTask: (id: string) => Task | null;
  effectiveRecord: (id: string) => DecisionRecord | null;
  recordSummary: (rec: DecisionRecord) => RecordSummary;
  taskRef: (id: string) => string;
  broadcastTask: (task: Task, force?: boolean) => void;
  broadcastRecord: (summary: RecordSummary, force?: boolean) => void;
  broadcastState: () => void;
  scheduleState: (afterMs?: number) => void;
  broadcastMerging: (root: string) => void;
  clearTaskCache: (id: string) => void;
  awayTaskChanged: (root: string, task: string) => void;
  backgroundEnv: () => NodeJS.ProcessEnv;
  killSession: (id: string) => SessionInfo;
  descendantIds: (parentId: string) => string[];
  dismissIdleSessionsForTask: (root: string, taskId: string, exceptId?: string, reason?: string) => void;
  endClosedSession: (info: SessionInfo) => void;
}

export class TasksService {
  /**
   * New tasks being made, by project and text (`createKey`): the same text sent again meanwhile — the board reloaded
   * while «Создаю…», another device — gets the same card, not a second one (T-170)
   */
  private readonly creating = new Map<string, Promise<CreateTaskResponse>>();
  /** running `qed link` jobs, keyed by repo root + task id (ids repeat across repos); an edit holds its key from before its CLI call */
  private readonly linkJobs = new Set<string>();
  /** the keys of `linkJobs` whose `qed link` subprocess has started (an edit's key before that is only held) */
  private readonly linkRunning = new Set<string>();
  /** `GET /api/tasks/:id/link?wait=` held per job key (`linkKey`): each hears when the key is let go (`releaseLink`, T-107) */
  private readonly linkWaiters = new Map<string, Set<() => void>>();
  /** active manual merges started via `PATCH /api/tasks/:id` (`action: 'done'`, T-378), keyed by `linkKey(root, id)` */
  private readonly manualMerges = new Map<string, { root: string; entry: ActiveMergeEntry }>();
  /**
   * synthetic `status: 'running'` releases emitted synchronously in `releaseInBackground` once verified that a release
   * command will actually run (T-378), closing the 1-2 s handoff gap before `qed release run` writes `.qed/release/<id>.json`
   */
  private readonly pendingReleases = new Map<string, ReleaseRun>();
  private readonly awayReleasePolls = new Set<ReturnType<typeof setInterval>>();

  constructor(
    private readonly ctx: TasksServiceContext,
    private readonly host: TasksServiceHost,
  ) {}

  async createTask(req: CreateTaskRequest): Promise<CreateTaskResponse> {
    const root = this.ctx.requireRoot();
    const text = requestText(req.text);
    // the pictures are checked before the card is made: a refusal leaves no card behind (T-094)
    let pictures: Buffer[];
    try {
      pictures = decodeImages(req.images, 'убери лишние');
    } catch (e) {
      throw e instanceof ChatRefusal ? new HttpError(e.status, { error: e.message }) : e;
    }
    const tags = Array.isArray(req.tags) ? req.tags.filter((s): s is string => typeof s === 'string' && !!s.trim()).map((s) => s.trim()) : [];
    // the same text again while the first is made — a reload during «Создаю…», another device: the first one's card
    const key = createKey(root, text, tags, pictures);
    let made = this.creating.get(key);
    if (made) this.ctx.log(`новая задача: тот же текст уже создаётся — ответ первого запроса`);
    else {
      made = this.makeTask(root, text, tags, pictures).finally(() => this.creating.delete(key));
      this.creating.set(key, made);
    }
    const res = await made;
    // both askers resolve in one turn: the first starts the search, the second finds it running
    if (!req.noAi) this.startLink(res.task.id, root);
    return res;
  }

  /** `qed new` of the new task in the project's queue of CLI calls, its pictures, the boards told. */
  private async makeTask(root: string, text: string, tags: string[], pictures: Buffer[]): Promise<CreateTaskResponse> {
    const args = ['new', '--no-ai', '--json'];
    if (tags.length) args.push('--tags', tags.join(','));
    // `--` before the text: a task starting with `-` must not be parsed as an option by commander
    args.push('--repo', root, '--', text);
    const r = await this.ctx.mutexFor(root).run(() => this.ctx.runner.run(args, { cwd: root }));
    const lines = outputLines(r);
    if (r.code !== 0) throw new HttpError(r.code === 1 ? 409 : 500, { error: lines[0] ?? `не удалось создать задачу (код выхода ${r.code})`, details: lines });
    const id = extractTaskId(r.stdout, r.stderr);
    if (!id) throw new HttpError(500, { error: 'номер новой задачи не получен — проверь доску', details: lines });
    // Read from the task's own project root: the board may have switched to another project while `qed new` ran (T-427).
    const task = TASK_ID_RE.test(id) ? loadTask(root, id) : null;
    if (!task) throw new HttpError(500, { error: `${id}: карточка не найдена сразу после создания`, details: lines });
    const kept = this.keepTaskImages(root, id, pictures);
    if (sameRoot(this.ctx.root, root)) {
      this.host.broadcastTask(task);
      if (kept.files.length) this.ctx.broadcast({ type: 'task-images', task: id, files: kept.files });
    }
    return { task, ...(pictures.length ? { images: kept.files } : {}), ...(kept.error ? { images_error: kept.error } : {}) };
  }

  /**
   * `GET /api/tasks/:id/images/:name` (T-094): the file of a picture of the open project's task and its type. Only a
   * number and a kind Claude Code reads make a name (`TASK_IMAGE_NAME_RE`): no other path is reachable from here.
   */
  taskImage(id: string, name: string): { file: string; type: string } {
    const root = this.ctx.requireRoot();
    if (!TASK_ID_RE.test(id)) throw new HttpError(400, { error: 'номер задачи должен быть вида T-001' });
    const m = TASK_IMAGE_NAME_RE.exec(name);
    if (!m) throw new HttpError(404, { error: 'картинки нет' });
    return { file: path.join(taskImagesDir(root, id), name), type: IMAGE_TYPE[m[1]] };
  }

  /**
   * The pictures of a new task into `.qed/images/T-NNN/` of the main checkout (T-094). The card is made already: a disk
   * that refuses costs the pictures, not the task — a 500 here would have the person send it again and get two cards.
   */
  private keepTaskImages(root: string, id: string, pictures: readonly Buffer[]): { files: string[]; error?: string } {
    if (!pictures.length) return { files: [] };
    try {
      const files = addTaskImages(
        root,
        id,
        pictures.map((bytes) => ({ ext: imageExt(bytes) ?? 'png', bytes })),
      );
      this.ctx.log(`${id}: картинки задачи сохранены — ${files.length}`);
      return { files };
    } catch (e) {
      const why = `картинки не сохранились: ${(e as Error).message}`;
      this.ctx.log(`${id}: ${why}`);
      return { files: [], error: why };
    }
  }

  isLinking(id: string): boolean {
    return !!this.ctx.root && this.linkJobs.has(linkKey(this.ctx.root, id));
  }

  /** Task ids of the current repo whose `qed link` is running. */
  linkingIds(): string[] {
    if (!this.ctx.root) return [];
    const prefix = linkKey(this.ctx.root, '');
    return [...this.linkJobs].filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length));
  }

  /**
   * Starts `qed link <id>` in the background, in the task's checkout (its worktree when it has one). false = already
   * running or no repo. The job remembers its repo: a result arriving after the UI switched repos is not shown there.
   */
  startLink(id: string, repo?: string): boolean {
    const root = repo ?? this.ctx.root;
    if (!root) return false;
    const key = linkKey(root, id);
    if (this.linkJobs.has(key)) return false;
    this.linkJobs.add(key);
    this.runLink(root, key, id, taskCwdIn(root, id));
    return true;
  }

  /**
   * The link job `key` is over: its key goes, and the requests waiting for its end (`waitLink`) are answered — after
   * the worktree took the links, so a hook that waited reads them in its own copy of the card.
   */
  private releaseLink(key: string): void {
    this.linkJobs.delete(key);
    this.linkRunning.delete(key);
    const waiting = this.linkWaiters.get(key);
    this.linkWaiters.delete(key);
    for (const done of waiting ?? []) done();
  }

  /**
   * `GET /api/tasks/:id/link?repo=&wait=` (LinkWaitResponse, T-107): is a link search of the task running, and with
   * `wait` seconds (≤ LINK_WAIT_MAX_SEC) the answer waits for its end — the hook of the user's prompt holds the prompt
   * meanwhile, so Claude gets the links with it. A repeated search (`runLink` again over a changed text) keeps the
   * job: the wait goes on through it. `repo` — the task's project (another one may be open); absent — the open one.
   * `gone` — called with a function to run when the asker drops the request: its wait stops holding the job's waiters.
   */
  waitLink(id: string, repo: string | null, waitSec: number, gone?: (stop: () => void) => void): Promise<LinkWaitResponse> {
    if (!TASK_ID_RE.test(id)) throw new HttpError(400, { error: `номер задачи «${id}» не вида T-001` });
    const root = repo ?? this.ctx.root;
    const key = root ? linkKey(root, id) : '';
    if (!key || !this.linkJobs.has(key)) return Promise.resolve({ linking: false, waited: false });
    const sec = Number.isFinite(waitSec) ? Math.min(Math.max(0, waitSec), LINK_WAIT_MAX_SEC) : 0;
    if (sec <= 0) return Promise.resolve({ linking: true, waited: false });
    return new Promise((resolve) => {
      const set = this.linkWaiters.get(key) ?? new Set<() => void>();
      this.linkWaiters.set(key, set);
      const end = () => {
        clearTimeout(timer);
        set.delete(end);
        if (!set.size && this.linkWaiters.get(key) === set) this.linkWaiters.delete(key);
        resolve({ linking: this.linkJobs.has(key), waited: true });
      };
      // a wait does not keep a stopping server alive
      const timer = setTimeout(end, sec * 1000);
      timer.unref?.();
      set.add(end);
      gone?.(end);
    });
  }

  /**
   * The background half of `startLink`: the job `key` is held already; `cwd` — the task's checkout. A throw before the
   * subprocess starts gives the job back — a key left behind would refuse every later search and edit of the task.
   * `again` — the repeat of a search whose answer `qed link` dropped (below): there is no second one.
   */
  private runLink(root: string, key: string, id: string, cwd: string, again = false): void {
    let linkTimeoutSec = this.ctx.config.ai.link_timeout_sec;
    if (!sameRoot(this.ctx.root, root)) {
      try {
        linkTimeoutSec = loadConfig(root).ai.link_timeout_sec;
      } catch {
        /* fallback to active config timeout */
      }
    }
    const timeoutMs = Math.max(10, linkTimeoutSec) * 1000 + 15_000;
    try {
      if (sameRoot(this.ctx.root, root)) this.host.broadcastState(); // every client sees «ищу связи…», not only the one that asked
    } catch (e) {
      this.releaseLink(key);
      throw e;
    }
    this.linkRunning.add(key);
    // the text the search reads: `qed link` drops its answer when the text changes meanwhile (`qed describe` in the
    // session opened at once, T-107) — the card would stay without links, so the search goes once more over the new text
    const text = taskTextIn(cwd, id);
    const finish = (ok: boolean, error?: string) => {
      if (!ok && !again && text !== null && taskTextIn(cwd, id) !== text) {
        this.ctx.log(`поиск связей ${id}: текст задачи изменился, пока искались связи — ищу заново по новому тексту`);
        this.linkRunning.delete(key);
        try {
          // the job stays held: the board keeps «ищу связи…», a hook waiting for the end waits on through the repeat
          this.runLink(root, key, id, taskCwdIn(root, id), true);
          return;
        } catch (e) {
          // runLink gave the job back: the failure is told as usual
          error = `${error ?? 'поиск связей не удался'} · повтор не начался: ${(e as Error).message}`;
        }
      }
      // the task's worktree takes the links whatever project the board shows now: its card is the one that counts
      if (ok && sameRoot(cwd, root)) this.propagateLink(root, id);
      this.releaseLink(key);
      // the search gives the title and the kind: a session of the task in a project not on the board shows them now (T-196)
      try {
        this.host.awayTaskChanged(root, id);
      } catch (e) {
        this.ctx.log(`поиск связей ${id}: сессия задачи в другом проекте не обновлена — ${(e as Error).message}`);
      }
      if (!sameRoot(this.ctx.root, root)) {
        this.ctx.log(`поиск связей ${id}: закончился для ${root}, а открыт другой проект — результат не показан`);
        return;
      }
      const task = this.host.effectiveTask(id);
      // the task was deleted while its links were searched (`deleteTask`): no card, nothing to tell
      if (!task) {
        this.ctx.log(`поиск связей ${id}: задачи больше нет — результат не показан`);
        return;
      }
      this.host.broadcastTask(task, true);
      this.ctx.broadcast(ok ? { type: 'link-result', task: id, ok: true } : { type: 'link-result', task: id, ok: false, error: error || 'поиск связей не удался' });
    };
    let job: ReturnType<Runner['run']>;
    try {
      // a link search on a provider of the OpenAI formats (T-211, `link_profile`) goes through this server's translator
      job = this.ctx.runner.run(['link', id, '--repo', cwd], { cwd, timeoutMs, env: this.host.backgroundEnv() });
    } catch (e) {
      job = Promise.reject(e);
    }
    job.then(
      (r) => {
        if (r.code === 0) finish(true);
        else finish(false, outputLines(r).slice(-3).join(' · ') || `поиск связей упал (код выхода ${r.code})`);
      },
      (e) => finish(false, (e as Error).message),
    );
  }

  /**
   * `qed link` ran in the main checkout, but the task got a worktree meanwhile (its session was opened while the
   * link was running): the worktree copy is the effective card (SPEC §«Параллельная работа»), so it receives the link fields; the
   * status/sessions/notes written there stay. Without this the card stays `linked: false` with no links in the UI.
   */
  private propagateLink(root: string, id: string): void {
    if (!worktreeExists(root, id)) return;
    const wt = worktreePath(root, id);
    try {
      if (!fs.existsSync(taskPath(root, id)) || !fs.existsSync(taskPath(wt, id))) return;
      const main = readTask(root, id);
      const copy = readTask(wt, id);
      if (!main.linked) return;
      if (copy.linked) {
        // a repeated search (or one that ended after the copy got its links): its notes still reach the session (T-238)
        const body = withNotesOf(copy.body, main.body);
        if (body === copy.body) return;
        writeTask(wt, { ...copy, body });
        this.ctx.log(`${id}: заметки поиска связей перенесены в рабочую копию ${wt}`);
        return;
      }
      writeTask(wt, mergeLinkFields(main, copy));
      this.ctx.log(`${id}: связи перенесены в рабочую копию ${wt}`);
    } catch (e) {
      this.ctx.log(`${id}: связи не перенесены в рабочую копию: ${(e as Error).message}`);
    }
  }

  /**
   * `GET /api/tasks/:id?repo=` (T-227): the card with its body — the board opens a closed card the state sent without it.
   * `repo` — the project the board shows: another one open here → 409 (the same number there is another task).
   */
  taskCard(id: string, repo: string | null): TaskResponse {
    const root = this.ctx.requireRoot();
    if (repo !== null && !sameRoot(root, repo)) throw new HttpError(409, { error: `на доске открыт другой проект (${path.basename(root)}) — карточка ${id} не прочитана` });
    if (!TASK_ID_RE.test(id)) throw new HttpError(400, { error: `номер задачи вида T-NNN, а не «${shorten(id, 40)}»` });
    const task = this.host.effectiveTask(id);
    if (!task) throw new HttpError(404, { error: `задача ${id} не найдена` });
    return { task };
  }

  /**
   * `POST /api/tasks/:id/link` (LinkTaskRequest): the link search in the background, as «повторить». `repo` — the
   * project the asker means (`qed new` from a session sends its own): another one open here → 409 and nothing starts,
   * since a task of this number in the open project is another task.
   */
  async requestLink(id: string, repo: unknown): Promise<PatchTaskResponse> {
    const root = this.ctx.requireRoot();
    if (repo !== undefined) {
      if (typeof repo !== 'string' || !repo.trim()) throw new HttpError(400, { error: 'repo — путь к папке проекта строкой' });
      if (!sameRoot(root, repo)) throw new HttpError(409, { error: `на доске открыт другой проект (${path.basename(root)}) — связи задачи ${id} там не ищутся` });
    }
    return this.patchTask(id, { action: 'retry-link' });
  }

  async requestClose(id: string, repo: unknown): Promise<PatchTaskResponse> {
    const root = this.ctx.requireRoot();
    if (typeof repo !== 'string' || !sameRoot(repo, root)) throw new HttpError(409, { error: 'на доске открыт другой проект' });
    if (!TASK_ID_RE.test(id)) throw new HttpError(400, { error: 'нужен номер задачи вида T-001' });
    const task = this.host.effectiveTask(id);
    if (!task) throw new HttpError(404, { error: 'задачи нет в проекте' });
    if (task.status !== 'doing' && task.status !== 'done') throw new HttpError(409, { error: 'закрыть можно задачу в работе' });
    this.host.peerChat().clearPendingClose(root, id, { clearLock: true });
    const message = await this.host.merges().requestClose(root, id);
    return { task, messages: [message || 'просьба закрыть сохранена'] };
  }

  async patchTask(id: string, req: PatchTaskRequest): Promise<PatchTaskResponse> {
    const root = this.ctx.requireRoot();
    if (!TASK_ID_RE.test(id)) throw new HttpError(400, { error: `номер задачи «${id}» не вида T-001` });
    const task = this.host.effectiveTask(id);
    if (!task) throw new HttpError(404, { error: `задача ${id} не найдена` });
    if (req.action === 'retry-link') {
      const started = this.startLink(id, root);
      return { task, messages: [started ? 'ищу связи…' : 'связи уже ищутся'] };
    }
    if (req.action === 'accept') return this.acceptRecord(root, task, req.record);
    if (req.action === 'edit') return this.editTask(root, task, req.text, req.base);
    const cwd = taskCwdIn(root, id);
    // a malformed request (an unknown action, a bad kind or record number) is refused before any CLI call
    const args = patchArgs(req, id, cwd);
    if (!args) throw new HttpError(400, { error: `неизвестное действие «${String(req.action)}»` });
    // «Закрыть без сессии», «Влить ветку»: other branches waiting — this one joins their batch instead of overtaking it
    // (T-161); in the project's queue of merges, not the board's: its checks must not hold other cards' buttons (T-170)
    const done = req.action === 'done';
    if (done && (task.status === 'doing' || task.status === 'done')) {
      const generation = await this.host.merges().requestDirect(root, id);
      if (generation) args.push('--request-generation', generation);
    }
    const r = done
      ? await this.ctx.runMerge(root, [id], () => {
          this.setManualMerge(root, id, true);
          return this.ctx.runner.run(args, { cwd, timeoutMs: DONE_TIMEOUT_MS, env: { QED_MERGE_JOIN: '1' } });
        })
      : await this.ctx.runForTask(root, id, () => this.ctx.runner.run(args, { cwd, timeoutMs: 120_000 }));
    try {
      const messages = outputLines(r);
      if (done && r.code === 0) await settleTaskLanded(root, id);
      // Read from the task's own project root: the board may have switched repos while the CLI call ran (T-427).
      const after = loadTask(root, id) ?? task;
      if (r.code === 0) {
        // the release in the background; a conflict or failed checks — to the task's session (T-117); the branch went to wait
        // (others wait already — it joined their batch, T-161) — the queue's pass now, not half a minute later
        if (done) {
          this.host.merges().settled(root, id, parseJsonOut(r));
          this.setManualMerge(root, id, false);
        }
        if (sameRoot(this.ctx.root, root)) this.host.broadcastTask(after);
        else this.host.awayTaskChanged(root, id);
        if (done && after.status === 'done' && after.merge === 'waiting') this.host.merges().kick();
        if (after.status === 'done' || after.status === 'dropped') this.host.dismissIdleSessionsForTask(root, id);
        return { task: after, messages };
      }
      if (done) this.setManualMerge(root, id, false);
      const ref = taskRef(after.id, after.title);
      const action = TASK_ACTION_LABEL[req.action];
      if (r.code === 1) throw new HttpError(409, { task: after, messages: messages.length ? messages : [`${ref}: отказ (${action}), причина не указана`] } satisfies PatchTaskResponse);
      throw new HttpError(500, { error: `${ref}: ${action} — ошибка (код выхода ${r.code})`, details: messages });
    } finally {
      if (done) this.setManualMerge(root, id, false);
    }
  }

  /**
   * `DELETE /api/tasks/:id` (T-111): a task in the queue or in work erased. Its second opinion stops and its sessions
   * close first — `qed delete` refuses while a session works in the task's folder, and a live terminal there would keep
   * the worktree's folder; then `qed delete` in the main checkout (the worktree goes away), then Claude Code's journals
   * of its conversations: the task's own worktree folder in Claude Code's `projects/` whole, of the main checkout only
   * the journals of its sessions. The boards learn `task-removed` and get the state anew: other cards lost their links.
   */
  async deleteTask(id: string): Promise<DeleteTaskResponse> {
    const root = this.ctx.requireRoot();
    if (!TASK_ID_RE.test(id)) throw new HttpError(400, { error: `номер задачи «${id}» не вида T-001` });
    const task = this.host.effectiveTask(id);
    if (!task) throw new HttpError(404, { error: `задача ${id} не найдена` });
    const ref = taskRef(task.id, task.title);
    if (task.status !== 'backlog' && task.status !== 'doing') throw new HttpError(409, { error: `${ref} ${TASK_STATUS_LABEL[task.status]} — удалить можно только задачу из очереди или в работе` });
    if (this.host.reviews().hasActiveOrQueued(root, id)) {
      try {
        await this.host.reviews().stop(id);
      } catch (e) {
        this.ctx.log(`${id}: ревью перед удалением не остановлено: ${(e as Error).message}`);
      }
    }
    const own = this.ctx.sessions.listAllIn(root).filter((s) => s.task === id);
    const sessions = new Set([...task.sessions, ...own.flatMap((s) => [s.session_id, ...this.ctx.sessions.aliasesOf(s.session_id)])]);
    const waitIds = own.flatMap((s) => [s.session_id, ...this.host.descendantIds(s.session_id)]);
    const exited = this.ptyExits(waitIds);
    for (const s of own) {
      try {
        this.host.killSession(s.session_id);
      } catch (e) {
        this.ctx.log(`${id}: сессия ${s.session_id} перед удалением не закрыта: ${(e as Error).message}`);
      }
    }
    await exited;
    // the merge lock (needed only when the deletion changes what git tracks in the main checkout) is not waited for long:
    // another merge's checks take minutes, the person repeats after them rather than the board's queue waiting (T-170)
    const r = await this.ctx.runForTask(root, id, () =>
      this.ctx.runner.run(['delete', id, '--json', '--repo', root], { cwd: root, timeoutMs: 120_000, env: { QED_MERGE_LOCK_WAIT_MS: String(BOARD_LOCK_WAIT_MS) } }),
    );
    const messages = outputLines(r);
    if (r.code !== 0) {
      // the card is there still: its column on the boards comes back with it
      if (sameRoot(this.ctx.root, root)) {
        const left = loadTask(root, id);
        if (left) this.host.broadcastTask(left, true);
      }
      if (r.code === 1) throw new HttpError(409, { error: messages[0] ?? `${ref}: удалить не удалось, причина не указана`, details: messages });
      throw new HttpError(500, { error: messages[0] ?? `${ref}: удалить не удалось (код выхода ${r.code})`, details: messages });
    }
    const out = parseJsonOut(r) as { sessions?: unknown; warnings?: unknown } | null;
    for (const s of Array.isArray(out?.sessions) ? out.sessions : []) if (typeof s === 'string') sessions.add(s);
    this.removeJournals(root, id, [...sessions]);
    if (sameRoot(this.ctx.root, root)) {
      this.host.clearTaskCache(id);
      this.ctx.broadcast({ type: 'task-removed', id });
      this.host.scheduleState();
    }
    const warnings = Array.isArray(out?.warnings) ? out.warnings.filter((w): w is string => typeof w === 'string') : [];
    return { id, messages: [`${ref} удалена насовсем`, ...warnings] };
  }

  /** Resolves when every pty of `ids` that is live now has exited, or after `ms`. */
  private ptyExits(ids: string[], ms = 5_000): Promise<void> {
    const waiting = new Set(ids.filter((id) => this.ctx.pty.isLive(id)));
    if (!waiting.size) return Promise.resolve();
    return new Promise((resolve) => {
      const onExit = (id: string) => {
        waiting.delete(id);
        if (!waiting.size) end();
      };
      const end = () => {
        clearTimeout(timer);
        this.ctx.pty.off('exit', onExit);
        resolve();
      };
      const timer = setTimeout(end, ms);
      timer.unref?.();
      this.ctx.pty.on('exit', onExit);
    });
  }

  /**
   * Claude Code's journals of a deleted task: the folder of its worktree under `projects/` (every conversation there was
   * the task's: its sessions, the ids after `/clear`, their agents), and in the main checkout's folder the journals of
   * `sessions` with their agents' folders. A file Claude Code still holds stays; that is logged.
   */
  private removeJournals(root: string, id: string, sessions: string[]): void {
    const targets = [path.dirname(journalFile(worktreePath(root, id), id))];
    for (const sid of sessions) {
      if (!SESSION_ID_RE.test(sid)) continue;
      const file = journalFile(root, sid);
      targets.push(file, file.slice(0, -'.jsonl'.length));
    }
    for (const t of targets) {
      try {
        fs.rmSync(t, { recursive: true, force: true });
      } catch (e) {
        this.ctx.log(`${id}: журнал Claude Code не удалён (${t}): ${(e as Error).message}`);
      }
    }
  }

  /** Combined active merges for `root`: external CLI `merging.json` + in-memory `MergeQueue` + manual `patchTask('done')` (T-378). */
  activeMergesOf(root: string): ActiveMergeEntry[] {
    const byTask = new Map<string, string>();
    const add = (task: string, started: string) => {
      const cur = byTask.get(task);
      if (!cur || started < cur) byTask.set(task, started);
    };
    const file = readActiveMerge(root);
    if (file) for (const t of file.tasks) add(t, file.started);
    for (const e of this.host.merges().activeIn(root)) add(e.task, e.started);
    const key = rootKey(root);
    for (const m of this.manualMerges.values()) if (rootKey(m.root) === key) add(m.entry.task, m.entry.started);
    return [...byTask.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([task, started]) => ({ task, started }));
  }

  private setManualMerge(root: string, id: string, active: boolean): void {
    const key = linkKey(root, id);
    if (active) {
      if (!this.manualMerges.has(key)) this.manualMerges.set(key, { root, entry: { task: id, started: nowIso() } });
    } else if (!this.manualMerges.delete(key)) return;
    this.host.broadcastMerging(root);
  }

  /** Latest release for `(root, task)` merging synchronous `pendingReleases` with `.qed/release/<task>.json` (T-378). */
  effectiveRelease(root: string, task: string): ReleaseRun | null {
    const key = linkKey(root, task);
    const pending = this.pendingReleases.get(key);
    const disk = TASK_ID_RE.test(task) ? readRelease(root, task) : null;
    if (pending) {
      if (disk && (disk.status === 'running' || (disk.started && disk.started >= pending.started))) {
        if (disk.status !== 'running') this.pendingReleases.delete(key);
        return disk;
      }
      return pending;
    }
    return disk;
  }

  /** Pending synchronous `running` releases for `root` (T-378). */
  pendingReleasesIn(root: string): ReleaseRun[] {
    const prefix = linkKey(root, '');
    const out: ReleaseRun[] = [];
    for (const [key, pending] of this.pendingReleases) {
      if (key.startsWith(prefix)) out.push(pending);
    }
    return out;
  }

  /** True while a server-tracked release or manual merge is running (protects against mid-work server restart). */
  hasActiveWork(): boolean {
    return this.pendingReleases.size > 0 || this.manualMerges.size > 0;
  }

  /** Reconciles a watched `.qed/release/<id>.json` add/change/unlink event against `pendingReleases` (T-378). */
  onReleaseWatched(root: string, id: string, unlinked: boolean): ReleaseRun | null {
    const disk = unlinked ? null : readRelease(root, id);
    const key = linkKey(root, id);
    const pending = this.pendingReleases.get(key);
    if (disk && pending && (disk.status === 'running' || (disk.started && disk.started >= pending.started))) {
      if (disk.status !== 'running') this.pendingReleases.delete(key);
    }
    if (disk && disk.status !== 'running') this.host.build().check();
    return unlinked ? (this.pendingReleases.get(key) ?? null) : this.effectiveRelease(root, id);
  }

  /**
   * Synchronously determines which merged tasks will actually run the release command (fulfilling D-2026-12-23-T365:
   * never emit a pending `running` release when mode != command, command is untrusted, release was skipped/manual, or
   * all changed files match `release.skip`, T-378).
   */
  private expectedRelease(root: string, ids: readonly string[], from: ReleaseFrom): string[] {
    let cfg;
    try {
      cfg = loadConfig(from.root).release;
    } catch {
      return [];
    }
    if (cfg.mode !== 'command') return [];
    if (untrustedCommands(from.root, [{ kind: 'release', command: cfg.command }]).length > 0) return [];
    const wanting = ids.filter((tid) => {
      try {
        const reqPath = path.join(sessionsDir(from.root), 'close', `${tid}.json`);
        if (fs.existsSync(reqPath)) {
          const raw = JSON.parse(fs.readFileSync(reqPath, 'utf8')) as { release?: string };
          if (raw.release === 'skip' || raw.release === 'manual') return false;
        }
      } catch {
        /* ignore unreadable close request */
      }
      const prev = readRelease(root, tid);
      if (prev && ((prev.status === 'skipped' && prev.asked) || (prev.status === 'ok' && prev.manual))) return false;
      return true;
    });
    if (!wanting.length) return [];
    if (from.base) {
      const head = headHash(from.root);
      if (head) {
        const hasFailedBehind = listReleases(from.root).some((r) => r.status === 'failed' && !!r.ended && !wanting.includes(r.task));
        if (!hasFailedBehind) {
          const diff = git(['diff', '--name-only', '--relative', from.base, head], from.root);
          if (diff.code === 0) {
            const files = diff.stdout.split(/\r?\n/).map((l) => l.trim().replace(/\\/g, '/')).filter(Boolean);
            if (!needsRelease(files, cfg.skip)) return [];
          }
        }
      }
    }
    return wanting;
  }

  /**
   * The release after a closing the board ran itself («Закрыть без сессии», «Влить ветку»; `qed done --defer-release`):
   * `qed release run` in the background, outside the project's queue — a script of minutes must not hold the board's
   * other actions. The merge lock goes to it straight from the merge (`--lock`, T-162): no other closing gets in between,
   * and the merge queue waits for it (the promise). The card follows its state file (`release` over WS); a failure is a
   * toast as well.
   */
  releaseInBackground(root: string, id: string, from: ReleaseFrom, also: string[] = []): Promise<void> {
    // `--merge-base` even when unknown (''): it marks the release after a merge, which keeps «закрой без выкладки» (T-138);
    // `--also` — the rest of a batch merged with it (T-161): one release for all, its result to each
    const args = [
      'release',
      'run',
      id,
      '--json',
      '--repo',
      from.root,
      '--merge-base',
      from.base,
      ...(also.length ? ['--also', also.join(',')] : []),
      ...(from.lock ? ['--lock', from.lock] : []),
      ...(from.recover ? ['--recover-close', from.recover] : []),
    ];
    const watchedIds = [id, ...also];
    // Synchronously mark verified expected releases as `running` BEFORE MergeQueue clears active merge (T-378).
    const expecting = this.expectedRelease(root, watchedIds, from);
    if (expecting.length) {
      const started = nowIso();
      const head = headHash(from.root) ?? '';
      for (const tid of expecting) {
        const pending: ReleaseRun = { task: tid, status: 'running', started, base: from.base, head };
        this.pendingReleases.set(linkKey(root, tid), pending);
        if (sameRoot(root, this.ctx.root)) this.ctx.broadcast({ type: 'release', task: tid, release: pending });
        else this.host.awayTaskChanged(root, tid);
      }
    }
    const awayStatuses = new Map<string, string | undefined>();
    for (const tid of watchedIds) awayStatuses.set(tid, this.effectiveRelease(root, tid)?.status);
    // For projects not open on the board (no chokidar watcher), notice `.qed/release/<id>.json` entering `running` so
    // `AwaySession.release` reflects active release right away without holding a directory watch handle on Windows (T-365).
    const awayPoll = setInterval(() => {
      if (this.ctx.stopping || sameRoot(root, this.ctx.root)) return;
      for (const tid of watchedIds) {
        const st = this.effectiveRelease(root, tid)?.status;
        if (st === awayStatuses.get(tid)) continue;
        awayStatuses.set(tid, st);
        this.host.awayTaskChanged(root, tid);
      }
    }, 300);
    awayPoll.unref?.();
    this.awayReleasePolls.add(awayPoll);
    return this.ctx.runner
      .run(args, { cwd: from.root, timeoutMs: (RELEASE_TIMEOUT_SEC.max + 120) * 1000 })
      .then((r) => {
        if (r.code === 0) return;
        const t = loadTask(root, id);
        const line = outputLines(r)[0] ?? `выкладка не прошла (код выхода ${r.code})`;
        this.ctx.toast('warn', this.ctx.projectRef(root, `${taskRef(id, t?.title)}: ${line}`));
      })
      .catch((e) => this.ctx.log(`выкладка ${id}: ${(e as Error).message}`))
      // a release of QED itself may have swapped this server's build: the board says so now, not a minute later (T-193)
      .finally(() => {
        clearInterval(awayPoll);
        this.awayReleasePolls.delete(awayPoll);
        for (const tid of expecting) this.pendingReleases.delete(linkKey(root, tid));
        if (!this.ctx.stopping) {
          if (sameRoot(root, this.ctx.root)) {
            for (const tid of expecting) {
              const run = readRelease(root, tid);
              this.ctx.broadcast({ type: 'release', task: tid, release: run });
              if (run && run.status !== 'running' && run.status !== 'failed') {
                for (const s of this.ctx.sessions.list()) if (s.task === tid && (s.state === 'waiting' || s.state === 'background' || s.state === 'limit')) this.host.endClosedSession(s);
              }
            }
          } else {
            for (const tid of watchedIds) {
              this.host.awayTaskChanged(root, tid);
              const run = readRelease(root, tid);
              if (!run || (run.status !== 'running' && run.status !== 'failed')) {
                for (const s of this.ctx.sessions.listAllIn(root)) if (s.task === tid && (s.state === 'waiting' || s.state === 'background' || s.state === 'limit')) this.host.endClosedSession(s);
              }
            }
          }
        }
        this.host.build().check();
      });
  }

  /** A failed release, including one waiting for permission, still needs this session. */
  releaseHolds(root: string | null | undefined, id: string): boolean {
    const run = root ? readRelease(root, id) : null;
    return run?.status === 'running' || run?.status === 'failed';
  }

  closeRequested(root: string, task: string): boolean {
    return fs.existsSync(path.join(sessionsDir(root), 'close', task + '.json'));
  }

  // ---------- commands of config.yaml allowed on this PC (T-185) ----------------------------------

  /** The commands of the open project's config.yaml not allowed on this PC, and whether a merge or a release waits for them. */
  trustState(root: string): ProjectTrust {
    const pending = untrustedCommands(root, projectCommands(this.ctx.config));
    const waiting = pending.length > 0 && (this.host.merges().trustWaits(root) || listReleases(root).some((r) => r.status === 'failed' && r.step === TRUST_STEP));
    return { pending, waiting };
  }

  /**
   * «Разрешить» (POST /api/trust): the commands the board showed that are still in the project's config.yaml now — a
   * command changed meanwhile was not seen and waits. Then the merges waiting for them go (a pass of the queue) and the
   * releases stopped at «разрешение команды» run again, one per batch they ran for.
   */
  allowCommands(req: TrustRequest): TrustResponse {
    const root = this.ctx.requireRoot();
    if (!req || typeof req !== 'object' || typeof req.repo !== 'string' || !sameRoot(req.repo, root))
      throw new HttpError(409, { error: 'на доске открыт другой проект → разреши команды в его окне' });
    const asked = Array.isArray(req.commands) ? req.commands : [];
    const seen = (c: ProjectCommand) => asked.some((a) => !!a && typeof a === 'object' && a.kind === c.kind && a.command === c.command);
    const current = projectCommands(loadConfig(root));
    const allow = current.filter(seen);
    const trusted = trustCommands(root, allow);
    if (trusted) this.ctx.log(`разрешены команды проекта (${rootKey(root)}): ${allow.map(commandWords).join(', ')}`);
    const released = this.releaseAfterTrust(root);
    this.host.merges().kick();
    this.host.scheduleState();
    return { trusted, pending: untrustedCommands(root, current), released };
  }

  /** The releases of `root` stopped at «разрешение команды» whose command is allowed now: again, one per batch. */
  private releaseAfterTrust(root: string): string[] {
    const cfg = loadConfig(root).release;
    if (cfg.mode !== 'command' || untrustedCommands(root, [{ kind: 'release', command: cfg.command }]).length) return [];
    const stopped = listReleases(root).filter((r) => r.status === 'failed' && r.step === TRUST_STEP);
    // a batch's release wrote the same run under each of its tasks: one release for them again
    const batches = new Map<string, ReleaseRun[]>();
    for (const r of stopped) {
      const k = `${r.started}\0${r.base}`;
      batches.set(k, [...(batches.get(k) ?? []), r]);
    }
    for (const [first, ...rest] of batches.values()) void this.releaseInBackground(root, first.task, { root, base: first.base }, rest.map((r) => r.task));
    return stopped.map((r) => r.task);
  }

  /**
   * `PATCH {action:'edit', text}` (the board's «Редактировать») → `qed edit T-… --no-ai` in the task's checkout: the new
   * text, the title from its first line, the found links dropped; then the link search in the background, as for a new
   * task. The link job is held from before the CLI call: another board's edit or «повторить» meanwhile gets «связи
   * ищутся», not a search over a text about to change. A search already running refuses the edit — it reads the old text
   * and would write its title and links over the new one. `base` — the text the editor opened with: its hash goes to the
   * CLI, which refuses when the card's text is another one now (changed elsewhere, or another project is open).
   */
  private async editTask(root: string, task: Task, raw: unknown, base: unknown): Promise<PatchTaskResponse> {
    const text = requestText(raw);
    const baseSha = requestBaseSha(base);
    const key = linkKey(root, task.id);
    if (this.linkJobs.has(key))
      throw new HttpError(409, { task, messages: [`${taskRef(task.id, task.title)}: связи ещё ищутся — изменить текст можно, когда поиск закончится`] } satisfies PatchTaskResponse);
    this.linkJobs.add(key);
    // the job is released on every way out but the search itself; a `state` sent meanwhile may have shown it
    const release = () => {
      this.releaseLink(key);
      this.host.broadcastState();
    };
    try {
      // the checkout is looked at under the lock: a start or a closing ahead in the queue may add or remove a worktree;
      // `--` before the text — one starting with `-` must not be parsed as an option
      const r = await this.ctx.runForTask(root, task.id, () => {
        const cwd = taskCwdIn(root, task.id);
        return this.ctx.runner.run(['edit', task.id, '--no-ai', '--json', '--repo', cwd, ...(baseSha ? ['--base-sha', baseSha] : []), '--', text], { cwd });
      });
      const messages = outputLines(r);
      // the card of the project the edit was made in: another one may be open by now (it has its own task of this number)
      const after = loadTask(root, task.id) ?? task;
      if (r.code !== 0) {
        const ref = taskRef(after.id, after.title);
        if (r.code === 1) throw new HttpError(409, { task: after, messages: messages.length ? messages : [`${ref}: отказ (${TASK_ACTION_LABEL.edit}), причина не указана`] } satisfies PatchTaskResponse);
        throw new HttpError(500, { error: `${ref}: ${TASK_ACTION_LABEL.edit} — ошибка (код выхода ${r.code})`, details: messages });
      }
      if (sameRoot(this.ctx.root, root)) this.host.broadcastTask(after);
      // the search runs in the edit's own project whatever is open now: its card must not stay unlinked
      this.runLink(root, key, task.id, taskCwdIn(root, task.id));
      return { task: after, messages };
    } catch (e) {
      // runLink owns the job once its subprocess runs, and it does not throw past that point
      if (this.linkJobs.has(key) && !this.linkRunning.has(key)) release();
      throw e;
    }
  }

  /** `PATCH {action:'accept', record}` → `qed accept D-…` in the task's checkout; the record must belong to the task. */
  private async acceptRecord(root: string, task: Task, recordId: unknown): Promise<PatchTaskResponse> {
    const record = requestRecordId(recordId);
    const rec = this.host.effectiveRecord(record);
    if (!rec) throw new HttpError(404, { error: `запись ${record} не найдена` });
    if (rec.task !== task.id) throw new HttpError(400, { error: `запись ${record} относится к задаче ${this.host.taskRef(rec.task)}, а не к ${taskRef(task.id, task.title)}` });
    const cwd = taskCwdIn(root, task.id);
    // the mark is committed under the merge lock: a merge going on refuses it soon, the board's queue does not wait (T-170)
    const r = await this.ctx.runForTask(root, task.id, () =>
      this.ctx.runner.run(['accept', record, '--json', '--repo', cwd], { cwd, env: { QED_MERGE_LOCK_WAIT_MS: String(BOARD_LOCK_WAIT_MS) } }),
    );
    const messages = outputLines(r);
    // Read from the task's own project root: the board may have switched repos while `qed accept` ran (T-427).
    const after = loadTask(root, task.id) ?? task;
    const ref = taskRef(record, rec.title);
    if (r.code === 1) throw new HttpError(409, { task: after, messages: messages.length ? messages : [`${ref}: отметка «${REVIEWED_LABEL}» отклонена, причина не указана`] } satisfies PatchTaskResponse);
    if (r.code !== 0) throw new HttpError(500, { error: `${ref}: запись не отмечена (код выхода ${r.code})`, details: messages });
    const accepted = loadRecord(root, record, worktreeRoots(root));
    // the answer to the person's «Принять»: told whatever the boards were told before (only if still on the same repo)
    if (sameRoot(this.ctx.root, root)) {
      if (accepted) this.host.broadcastRecord(this.host.recordSummary(accepted), true);
      this.host.broadcastTask(after);
    }
    // `qed accept --json` prints nothing for a person: the UI shows this line in its notification
    return { task: after, messages: messages.length ? messages : [`${taskRef(record, accepted?.title ?? rec.title)}: запись отмечена — ${REVIEWED_LABEL}`] };
  }

  dispose(): void {
    for (const timer of this.awayReleasePolls) clearInterval(timer);
    this.awayReleasePolls.clear();
  }
}

// ---------- task request helpers ---------------------------------------------------------------

/** The `qed` call of a PATCH action; null — an action it does not know. A malformed `kind` / `record` → 400 here. */
function patchArgs(req: PatchTaskRequest, id: string, cwd: string): string[] | null {
  switch (req.action) {
    case 'start':
      return ['start', id, ...(req.force ? ['--force'] : []), '--json', '--repo', cwd];
    case 'pause':
      return ['pause', id, '--json', '--repo', cwd];
    case 'drop':
      // the card notes read «<время> — отменена: <причина>»
      return ['drop', id, '--reason', (req.reason ?? '').trim() || 'причина не указана', '--json', '--repo', cwd];
    case 'done':
      // the release, if the project has one, the server runs itself afterwards: in the background (`releaseInBackground`),
      // with the merge lock the merge left to it (`--keep-lock`, T-162)
      return ['done', id, '--defer-release', '--keep-lock', '--json', '--repo', cwd];
    case 'kind':
      // the «…» menu «Сделать анализом» / «Сделать реализацией»: a kind chosen by hand, a later link search keeps it
      return ['kind', id, requestKind(req.kind), '--json', '--repo', cwd];
    case 'undefer':
      // «Не запускать по времени» of a deferred task (T-202): the card stays in the queue as an ordinary one
      return ['defer', id, '--off', '--json', '--repo', cwd];
    case 'unuse':
      // «убрать» on a line of «Опирается на»: a record the CLI does not find in `builds_on` is its refusal (409). Any id
      // the card holds goes — one written by hand in a wrong shape too, or it could never be removed from the board;
      // `--` keeps an id that starts with «-» from reading as an option
      return ['unuse', id, '--json', '--repo', cwd, '--', requestBuildsOnId(req.record)];
    default:
      return null;
  }
}

/** A new task as the board sends it — project, text, tags, pictures: the same key is the same card while it is made. */
function createKey(root: string, text: string, tags: readonly string[], pictures: readonly Buffer[]): string {
  const h = createHash('sha256');
  for (const part of [text, ...tags]) h.update(`t${Buffer.byteLength(part)}:`).update(part);
  for (const p of pictures) h.update(`p${p.length}:`).update(p);
  return `${rootKey(root)}\u0000${h.digest('hex')}`;
}

/**
 * «Задача» of the card in `checkout`, its `###` parts too — what the link search reads and compares; null — no card
 * there, or it does not read.
 */
function taskTextIn(checkout: string, taskId: string): string | null {
  try {
    if (!fs.existsSync(taskPath(checkout, taskId))) return null;
    const s = findSection(parseSections(readTask(checkout, taskId).body), 'Задача');
    return s ? [s.content, ...s.children.map((c) => `### ${c.title}\n${c.content}`)].join('\n') : '';
  } catch {
    return null;
  }
}

/** 10000 → «10 000» */
const groupDigits = (n: number) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');

/**
 * The text of a task in a request (`POST /api/tasks`, `PATCH edit`): something besides spaces, ≤ TASK_TEXT_MAX, no NUL
 * (a command-line argument cannot carry one: the CLI call would fail), else 400.
 */
function requestText(v: unknown): string {
  const text = typeof v === 'string' ? v.trim() : '';
  if (!text) throw new HttpError(400, { error: 'текст задачи пустой' });
  if (text.length > TASK_TEXT_MAX) throw new HttpError(400, { error: `текст задачи длиннее ${groupDigits(TASK_TEXT_MAX)} символов` });
  if (text.includes('\0')) throw new HttpError(400, { error: 'в тексте задачи нулевой символ — убери его' });
  return text;
}

/** `base` of a PATCH edit → `textSha` of it for `qed edit --base-sha`; absent or null — no check; not a string → 400. */
function requestBaseSha(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string') throw new HttpError(400, { error: 'исходный текст правки (поле base) — не строка' });
  return textSha(v);
}

/** `kind` of a PATCH body: `analysis` or `task`, else 400. */
function requestKind(v: unknown): TaskKind {
  if (isTaskKind(v)) return v;
  if (v === undefined || v === null || v === '') throw new HttpError(400, { error: 'не указан вид задачи (поле kind) — бывает analysis или task' });
  throw new HttpError(400, { error: `вид задачи: «${typeof v === 'string' ? v : JSON.stringify(v)}» — бывает analysis или task` });
}

/** The record of a `builds_on` entry to drop (`unuse`): one line as the card holds it, else 400. */
function requestBuildsOnId(v: unknown): string {
  const record = typeof v === 'string' ? v.trim() : '';
  if (!record || record.length > 200 || /[\r\n]/.test(record)) throw new HttpError(400, { error: 'не указана запись, которую убрать (поле record)' });
  return record;
}

/** A record number of a PATCH body (`accept`), else 400. */
function requestRecordId(v: unknown): string {
  const record = typeof v === 'string' ? v.trim() : '';
  if (!RECORD_ID_RE.test(record)) throw new HttpError(400, { error: 'номер записи должен быть вида D-2026-10-21-T001' });
  return record;
}
