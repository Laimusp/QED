/**
 * Domain service for the open repository, git trust, session order, project prefs, watcher-backed disk
 * state cache, `AppState` assembly, away-session card caching/polling, and `.qed/` file watcher events
 * (T-054, T-076, T-080, T-185, T-208, T-282, T-324, T-365, T-378, T-427).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  END_REASON_CHAT_CLOSED,
  END_REASON_KILLED,
  END_REASON_TASK_CLOSED,
  SESSION_ORDER_LOOSE,
  isIdleAsleep,
  type ActiveMergeEntry,
  type AppState,
  type AwaySession,
  type ErrorResponse,
  type MergeWait,
  type PickRepoResponse,
  type ProjectPrefs,
  type ProjectTrust,
  type ProjectsUpdate,
  type RecordSummary,
  type SessionClosing,
  type SessionInfo,
  type SessionOrder,
  type SessionOrderUpdate,
} from '../shared/api.js';
import { listFixMarks, listPlans, readOverlaps } from '../shared/coord.js';
import { refusedRepo, trustArgs, trustableRepo } from '../shared/git.js';
import { taskRef } from '../shared/labels.js';
import {
  DEFAULT_CONFIG,
  RECORD_ID_RE,
  TASK_ID_RE,
  type DecisionRecord,
  type MergeState,
  type ReleaseMode,
  type ReleaseRun,
  type SessionFile,
  type Task,
  type TaskKind,
  type TaskStatus,
} from '../shared/schema.js';
import {
  ACTIVE_MERGE_FILE,
  configPath,
  listReleases,
  listSessions,
  listTaskImages,
  loadConfig,
  readSession,
  taskPath,
  worktreePath,
  writeFileAtomic,
} from '../shared/store.js';
import type { AccountManager } from './accounts/service.js';
import {
  DISK_CACHE_TTL_MS,
  STALE_RECORDS_ONE_BY_ONE,
  STATE_MAX_WAIT_MS,
  STATE_SETTLE_MS,
  WORKTREE_SETTLE_MS,
  briefTask,
  errorCause,
  firstLine,
  linkKey,
  slimState,
  stripFileHead,
  type DiskStateCache,
  type RepoStateContext,
} from './app-context.js';
import type { BuildWatch } from './build.js';
import { gitAsync } from './gitasync.js';
import { GitHeadCache } from './gitcache.js';
import { buildGraph, isLiveState } from './graph.js';
import type { HelperRegistry } from './helpers/registry.js';
import { HttpError } from './http-error.js';
import type { MergeQueue } from './mergequeue.js';
import { DEV_UI_PORT } from './origin.js';
import type { PeerChatManager } from './peer-chat.js';
import type { FolderPicker, PickResult } from './picker.js';
import { StaleService, toSummary } from './records.js';
import { isProject, pushRecent, usableRecent } from './repos.js';
import type { ServerRestart } from './restart.js';
import type { ReviewService } from './review-service.js';
import { Mutex, outputLines, parseJsonOut } from './runner.js';
import { sessionGroupKey, type MoveOrderOptions } from './sessionorder.js';
import { readSettings } from './settings.js';
import type { LimitSleepGate } from './sleep.js';
import {
  isLandedCheckPending,
  loadRecord,
  loadRecords,
  loadTask,
  loadTasks,
  rootKey,
  sameRoot,
  settleTaskLanded,
  worktreeRoots,
  type Problem,
} from './state.js';
import type { SubagentBridge } from './subagent-bridge.js';
import type { SubagentManager } from './subagent.js';
import type { UpdateService } from './update/service.js';
import { startWatcher, type WatchEvent, type Watcher } from './watcher.js';
import { worktreeExists } from './worktree.js';

export interface RepoStateHost {
  watchEnabled: boolean;
  picker: FolderPicker;
  helpers: () => HelperRegistry;
  sleep: () => LimitSleepGate;
  agentSleepState: () => Pick<AppState, 'codex_limit_sleep' | 'agy_limit_sleep'>;
  update: () => UpdateService;
  build: () => BuildWatch;
  accounts: () => AccountManager;
  merges: () => MergeQueue;
  reviews: () => ReviewService;
  peerChat: () => PeerChatManager;
  subagents: () => SubagentManager;
  subagentBridge: () => SubagentBridge;
  serverRestart: () => ServerRestart | null;
  closingOf: (info: Pick<SessionInfo, 'session_id' | 'task' | 'parent_session'>) => SessionClosing | undefined;
  syncClosing: (info: SessionInfo) => void;
  syncReview: (info: SessionInfo) => void;
  publish: (info: SessionInfo) => void;
  endClosedSession: (info: SessionInfo) => void;
  activeMergesOf: (root: string) => ActiveMergeEntry[];
  effectiveRelease: (root: string, task: string) => ReleaseRun | null;
  pendingReleasesIn: (root: string) => ReleaseRun[];
  onReleaseWatched: (root: string, id: string, unlinked: boolean) => ReleaseRun | null;
  trustState: (root: string) => ProjectTrust;
  linkingIds: () => string[];
  readSessionFiles: (root: string) => Array<{ checkout: string; file: SessionFile }>;
  applyLoadedSessionFiles: (root: string, entries: ReadonlyArray<{ checkout: string; file: SessionFile }>, restart?: boolean) => void;
  loadSessionFiles: (root: string, restart?: boolean) => void;
  loadLooseFiles: () => void;
  applySessionFile: (root: string, checkout: string, f: SessionFile, restart?: boolean) => SessionInfo | null;
  clearExternalFiles: () => void;
}

export class RepoStateService {
  private readonly watchEnabled: boolean;
  /** a folder dialog is on screen (one at a time) */
  private pickingDialog = false;
  private stale: StaleService | null = null;
  /** the «устарела» service of every project opened in this server run (`rootKey`): `stale` is the open one's */
  private readonly staleByRoot = new Map<string, StaleService>();
  private heads: GitHeadCache | null = null;
  private watcher: Watcher | null = null;
  private closingWatcher: Promise<void> | null = null;
  private createWatcher: typeof startWatcher = startWatcher;
  /** Serializes concurrent `setRepo` switches so no watcher is overwritten without closing (T-427). */
  private readonly repoSwitchMutex = new Mutex();
  /** a full state asked by file and git events, coming at `stateDue` (`scheduleState`); `stateFirst` — the first ask */
  private stateTimer: ReturnType<typeof setTimeout> | null = null;
  private stateDue = 0;
  private stateFirst = 0;
  /** Watcher-backed cache of disk-read state (tasks/records/releases/images/plans/overlaps/fixing) for `?slim=1` WS connects (T-282). */
  private diskStateCache: DiskStateCache | null = null;
  private readonly lastTaskJson = new Map<string, string>();
  /** each card as the boards were last told it — the last full state or `task` (`broadcastTask`) */
  private readonly toldTaskJson = new Map<string, string>();
  /** each card as last processed by `handleTaskTransition` (seeded on repo open, never overwritten by `broadcastState`, T-427) */
  private readonly processedTaskJson = new Map<string, string>();
  /** the summary of each record as the boards were last told it (`broadcastRecord`) */
  private readonly lastRecordJson = new Map<string, string>();
  /** non-task/record disk slices (`releases`, `images`, `plans`, `overlaps`, `fixing`) of the last broadcast `state` */
  private lastDiskExtrasJson = '';
  /** last broadcast `merging` payload for the open project (T-378) */
  private lastMergingJson = '';
  /** cached `release.mode` by `rootKey` (mtime-validated) for fast `awayOf` and `sessionReleaseMode` lookups (T-378) */
  private readonly releaseModes = new Map<string, { mtimeMs: number; mode: ReleaseMode }>();
  /** lightweight poll for away projects with an actively closing/merging/releasing session (T-378) */
  private awayCloseTimer: ReturnType<typeof setInterval> | null = null;
  private readonly awayCloseSig = new Map<string, string>();
  private readonly reported = new Set<string>();
  /** the check that git works in each project (`trustGit`, per `rootKey`): once per server run, a failed one again */
  private readonly gitTrust = new Map<string, Promise<void>>();
  /**
   * Titles and kinds of the tasks of sessions, per project and task (`linkKey`): what `AppState.away` names them by (and
   * marks an analysis by, T-180) without reading every card of another project on each message. `sig` — the card's
   * copies as they were when it was read (`cardSig`): one written since (the link search, `qed kind`, `qed describe` in
   * that project) and the next look reads the card again (T-196) — a kept kind used to stay «task» until the person
   * opened the session. Written where a card is read anyway — a person's message, a Stop (`sessionTask`), the switch to
   * another project (the project left behind, once)
   */
  private readonly titles = new Map<string, { title: string; kind: TaskKind; status?: TaskStatus; merge?: MergeState; sig: string | null }>();

  constructor(
    private readonly ctx: RepoStateContext,
    private readonly host: RepoStateHost,
  ) {
    this.watchEnabled = host.watchEnabled;
    this.ctx.setOnInvalidateDiskCache(() => this.invalidateDiskCache());
  }

  invalidateDiskCache(): void {
    this.diskStateCache = null;
  }

  clearTaskCache(id: string): void {
    this.lastTaskJson.delete(id);
    this.toldTaskJson.delete(id);
    this.processedTaskJson.delete(id);
  }

  /** «T-002 «Кэш ответов API»» for texts a person reads; a dangling id stays a bare number. */
  taskRef(id: string): string {
    return taskRef(id, this.effectiveTask(id)?.title);
  }

  broadcastTask(task: Task, force = false): void {
    const json = JSON.stringify(task);
    if (!force && this.lastTaskJson.get(task.id) === json) return;
    this.lastTaskJson.set(task.id, json);
    // the boards have it so from the last full state (T-208): a worktree being filled brings an event per card copy — a
    // whole card each, ~200 of them to every board, the phone's among them
    if (!force && this.toldTaskJson.get(task.id) === json) return;
    this.toldTaskJson.set(task.id, json);
    this.ctx.broadcast({ type: 'task', task });
  }

  /**
   * A record's summary to every board — unless the boards have it so already (the last full state or `record`): a
   * worktree being filled brings an event per record copy, the effective record is the main checkout's and the same,
   * and every `record` makes the board load its graph of records again (T-208). `force` — told anyway (an answer to a click).
   */
  broadcastRecord(summary: RecordSummary, force = false): void {
    const json = JSON.stringify(summary);
    if (!force && this.lastRecordJson.get(summary.id) === json) return;
    this.lastRecordJson.set(summary.id, json);
    this.ctx.broadcast({ type: 'record', record: summary });
  }

  /** Full state; the WS layer rebuilds it with record nodes for clients that asked for them (`?records=1`). */
  broadcastState(preloaded?: DiskStateCache): void {
    // the state now carries whatever a pending one was asked for
    this.cancelScheduledState();
    this.invalidateDiskCache();
    const { state, tasks, extrasJson } = this.stateOf(false, preloaded ? { disk: preloaded } : undefined);
    // what every board has now: a `task` or `record` of the same card or summary would tell them nothing — the whole
    // card, the body the state cut too (T-227): an event of an unchanged closed card sends no `task` with its body.
    // Keep `lastTaskJson` aligned with `toldTaskJson` so an A -> B (state) -> A edit is never suppressed (T-427).
    this.lastTaskJson.clear();
    this.toldTaskJson.clear();
    for (const t of tasks) {
      const json = JSON.stringify(t);
      this.lastTaskJson.set(t.id, json);
      this.toldTaskJson.set(t.id, json);
    }
    this.lastRecordJson.clear();
    for (const r of state.records) this.lastRecordJson.set(r.id, JSON.stringify(r));
    this.lastDiskExtrasJson = extrasJson;
    this.lastMergingJson = JSON.stringify(state.merging ?? []);
    this.ctx.broadcast({ type: 'state', state });
  }

  /**
   * A full state soon, one for a burst of asks (T-080): `STATE_SETTLE_MS` after the last ask, never later than
   * `STATE_MAX_WAIT_MS` after the first. The end of `qed done` deletes the task's worktree — a hundred cards and records
   * in 0.1–0.2 s, a file event each: a state per event was 65 states of 0.6 MB to every board, the server stood ~0.7 s
   * and a phone parsed 40 MB. `afterMs` — not before this much from now (a worktree being filled by git).
   */
  scheduleState(afterMs = STATE_SETTLE_MS): void {
    this.invalidateDiskCache();
    const now = Date.now();
    if (!this.stateTimer) this.stateFirst = now;
    const due = Math.min(Math.max(now + afterMs, this.stateDue), this.stateFirst + Math.max(STATE_MAX_WAIT_MS, afterMs));
    if (this.stateTimer && due === this.stateDue) return;
    if (this.stateTimer) clearTimeout(this.stateTimer);
    this.stateDue = due;
    this.stateTimer = setTimeout(() => {
      this.stateTimer = null;
      try {
        this.broadcastState();
      } catch (e) {
        this.ctx.log(`состояние не разослано: ${(e as Error).message}`);
      }
    }, Math.max(0, due - now));
    this.stateTimer.unref?.();
  }

  cancelScheduledState(): void {
    if (this.stateTimer) clearTimeout(this.stateTimer);
    this.stateTimer = null;
    this.stateDue = 0;
  }

  broadcastMerging(root: string): void {
    if (this.ctx.stopping) return;
    if (sameRoot(root, this.ctx.root)) {
      const tasks = this.host.activeMergesOf(root);
      const json = JSON.stringify(tasks);
      if (json === this.lastMergingJson) return;
      this.lastMergingJson = json;
      this.ctx.broadcast({ type: 'merging', tasks });
    } else {
      this.awayProjectChanged(root);
      this.ensureAwayClosePoll();
    }
  }

  /** Cached `release.mode` of `root`'s `.qed/config.yaml` (mtime-validated, T-378). */
  releaseModeOf(root: string): ReleaseMode {
    if (sameRoot(root, this.ctx.root)) return this.ctx.config.release.mode;
    const key = rootKey(root);
    let mtimeMs = -1;
    try {
      mtimeMs = fs.statSync(configPath(root)).mtimeMs;
    } catch {
      /* missing config → unset */
    }
    const cached = this.releaseModes.get(key);
    if (cached && cached.mtimeMs === mtimeMs) return cached.mode;
    let mode: ReleaseMode = 'unset';
    try {
      mode = loadConfig(root).release.mode;
    } catch {
      /* invalid config → unset */
    }
    this.releaseModes.set(key, { mtimeMs, mode });
    return mode;
  }

  /** The other projects' live terminals with their project and task title (`AppState.away`), oldest first. */
  awayList(): AwaySession[] {
    return this.ctx.sessions.away().map(({ info, root }) => this.awayOf(info, root));
  }

  /**
   * A copy of `info` with its project, its task's title, kind, status/merge, queue obstacle, active merge, latest
   * release and release mode (T-180, T-365, T-378): the App keeps mutating `info` in place.
   */
  awayOf(info: SessionInfo, root: string): AwaySession {
    this.host.syncClosing(info);
    this.host.syncReview(info);
    const card = info.task ? this.cardIn(root, info.task) : null;
    const out: AwaySession = { ...info, repo: root, repo_name: this.ctx.projects.name(root), title: card?.title ?? '' };
    if (card?.kind === 'analysis') out.kind = 'analysis';
    if (card?.status) out.task_status = card.status;
    if (card?.merge && card.merge !== 'none') out.merge = card.merge;
    if (info.task && isLiveState(info.state)) {
      const mergeWait = this.host.merges().waitsOf(root).find((w) => w.task === info.task);
      if (mergeWait) out.merge_wait = mergeWait;
      const activeMerge = this.host.activeMergesOf(root).find((m) => m.task === info.task);
      if (activeMerge) {
        out.merging = true;
        out.merging_since = activeMerge.started;
      }
      const release = this.host.effectiveRelease(root, info.task);
      if (release) out.release = release;
      out.release_mode = this.releaseModeOf(root);
    }
    return out;
  }

  /**
   * Lightweight poll (350 ms) for away projects that have an actively closing/merging/releasing session (T-378), since
   * chokidar watches only the open project. Stops itself as soon as no away session is in a closing/merge/release phase.
   */
  ensureAwayClosePoll(): void {
    if (this.ctx.stopping || this.awayCloseTimer) return;
    const watched = this.awayClosingSessions();
    if (!watched.length) return;
    this.awayCloseTimer = setInterval(() => {
      if (this.ctx.stopping) {
        this.stopAwayClosePoll();
        return;
      }
      const cur = this.awayClosingSessions();
      if (!cur.length) {
        this.stopAwayClosePoll();
        return;
      }
      const liveIds = new Set<string>();
      for (const { info, root } of cur) {
        liveIds.add(info.session_id);
        const task = info.task!;
        const card = this.cardIn(root, task);
        const merge = this.host.activeMergesOf(root).find((m) => m.task === task);
        const rel = this.host.effectiveRelease(root, task);
        const sig = `${card?.status ?? ''}|${card?.merge ?? ''}|${merge?.started ?? ''}|${rel?.status ?? ''}|${rel?.started ?? ''}|${rel?.ended ?? ''}`;
        const prev = this.awayCloseSig.get(info.session_id);
        this.awayCloseSig.set(info.session_id, sig);
        if (prev !== undefined && prev !== sig) {
          this.host.publish(info);
          if (card?.status === 'done' && (!card.merge || card.merge === 'none') && rel?.status !== 'running' && rel?.status !== 'failed') {
            this.host.endClosedSession(info);
          }
        }
      }
      for (const k of [...this.awayCloseSig.keys()]) if (!liveIds.has(k)) this.awayCloseSig.delete(k);
    }, 350);
    this.awayCloseTimer.unref?.();
  }

  stopAwayClosePoll(): void {
    if (this.awayCloseTimer) clearInterval(this.awayCloseTimer);
    this.awayCloseTimer = null;
    this.awayCloseSig.clear();
  }

  private awayClosingSessions(): Array<{ info: SessionInfo; root: string }> {
    const out: Array<{ info: SessionInfo; root: string }> = [];
    for (const item of this.ctx.sessions.away()) {
      const { info, root } = item;
      if (!info.task || !isLiveState(info.state)) continue;
      if (
        this.host.closingOf(info) ||
        this.host.activeMergesOf(root).some((m) => m.task === info.task) ||
        this.host.effectiveRelease(root, info.task)?.status === 'running' ||
        this.cardIn(root, info.task).merge === 'waiting'
      ) {
        out.push(item);
      }
    }
    return out;
  }

  /**
   * A task of another project changed — its second opinion (T-180), card (T-196), merge state or release (T-365);
   * the watcher follows the open project's files only: its live sessions go out again as `away` — the board and the phone
   * stop or start calling with it, its row gets its title, «А» and merge/release state without waiting for the next event.
   */
  awayTaskChanged(root: string, task: string): void {
    for (const { info, root: r } of this.ctx.sessions.away()) if (info.task === task && sameRoot(r, root) && isLiveState(info.state)) this.host.publish(info);
  }

  /** Merge queue obstacles or trust changed for another project (T-365): re-publish its live away sessions. */
  awayProjectChanged(root: string): void {
    for (const { info, root: r } of this.ctx.sessions.away()) if (sameRoot(r, root) && isLiveState(info.state)) this.host.publish(info);
  }

  /**
   * The title, kind, status and merge state a session's task has in `root`: what is kept (`titles`) while its card is as
   * it was (unless transiently `pending` while `copyLanded` checks git), else read again. Title '' — no such card.
   */
  private cardIn(root: string, task: string): { title: string; kind: TaskKind; status?: TaskStatus; merge?: MergeState } {
    // looked at before the read: a card written between the two is read again at the next look, never kept as read
    const sig = this.cardSig(root, task);
    const kept = this.titles.get(linkKey(root, task));
    if (kept && sig !== null && kept.sig === sig && kept.merge !== 'pending') return kept;
    const onLanded = () => {
      if (this.ctx.stopping) return;
      this.titles.delete(linkKey(root, task));
      this.awayTaskChanged(root, task);
    };
    return this.keepCard(root, task, TASK_ID_RE.test(task) ? loadTask(root, task, worktreeRoots(root), undefined, onLanded) : null, sig);
  }

  /** What `titles` keeps of a card read with `sig` (`cardSig` from before the read). */
  private keepCard(
    root: string,
    task: string,
    card: Pick<Task, 'title' | 'kind' | 'status' | 'merge'> | null,
    sig: string | null,
  ): { title: string; kind: TaskKind; status?: TaskStatus; merge?: MergeState } {
    const got = {
      title: card?.title ?? '',
      kind: card?.kind === 'analysis' ? ('analysis' as const) : ('task' as const),
      ...(card ? { status: card.status, merge: card.merge } : {}),
      sig,
    };
    this.titles.set(linkKey(root, task), got);
    return got;
  }

  /**
   * The time and size of the task's card in the main checkout and in the task's worktree — where its card gets written
   * (`loadTask` lets a newer copy of another task's worktree win too: that one writing this card is not followed). One of
   * them changed — the kept title and kind are old. null — a file that cannot be looked at: the card is read each time.
   */
  private cardSig(root: string, task: string): string | null {
    if (!TASK_ID_RE.test(task)) return '';
    try {
      return [taskPath(root, task), taskPath(worktreePath(root, task), task)]
        .map((file) => {
          const st = fs.statSync(file, { throwIfNoEntry: false });
          return st ? `${st.mtimeMs}:${st.size}` : '-';
        })
        .join('|');
    } catch {
      return null;
    }
  }

  /**
   * Every project the server knows (T-161): the open one, the recent and pinned ones of the project menu, those with live
   * sessions — the merge queue goes over all of them, not only the one the board shows. Folders without `.qed/config.yaml` — no.
   */
  knownProjects(): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    const add = (root: string | null | undefined) => {
      if (!root || seen.has(rootKey(root))) return;
      seen.add(rootKey(root));
      if (isProject(root)) out.push(root);
    };
    add(this.ctx.root);
    for (const r of usableRecent(this.ctx.recentFile)) add(r);
    for (const r of this.ctx.projects.get().pinned) add(r);
    for (const { root } of this.ctx.sessions.away()) add(root);
    for (const r of this.host.serverRestart()?.projects() ?? []) add(r);
    return out;
  }

  /**
   * git refuses a repo whose folder another Windows account owns (made by a program run as administrator): the board saw
   * no git there — «папка не репозиторий git» on connecting, every task in the main folder. Only with explicit opt-in it goes to the
   * user's `safe.directory`, as git's own message advises (`refusedRepo`), and the person is told. Never throws; a
   * parallel call joins the running check.
   */
  trustGit(root: string): Promise<void> {
    const key = rootKey(root);
    let check = this.gitTrust.get(key);
    if (!check) {
      check = this.checkGitTrust(root).then((settled) => {
        if (!settled) this.gitTrust.delete(key);
      });
      this.gitTrust.set(key, check);
    }
    return check;
  }

  /** true — git need not be asked again: it works here, the folder is no repo, or it was just trusted */
  private async checkGitTrust(root: string): Promise<boolean> {
    const r = await gitAsync(['rev-parse', '--is-inside-work-tree'], root);
    const refused = refusedRepo(r.stderr);
    if (!refused) return r.code !== -1;
    const name = path.basename(root);
    // only the opened folder itself (T-185): a repo above it is another account's choice, not the person's
    if (!trustableRepo(refused, root)) {
      this.ctx.toast('warn', `${name}: git не работает — папка ${refused} выше проекта принадлежит другой учётной записи Windows; QED не добавляет родительскую папку в доверенные → если это твоя папка, внеси её в доверенные git (git config --global --add safe.directory ${refused})`);
      return false;
    }
    if (readSettings(this.ctx.settingsFile).git_trust_directories && (await gitAsync(trustArgs(refused), root)).code === 0) {
      this.ctx.toast('info', `${name}: QED внёс папку в доверенные git — она принадлежит другой учётной записи Windows, и git в ней не работал`);
      return true;
    }
    this.ctx.toast('warn', `${name}: git не работает — папка принадлежит другой учётной записи Windows → внеси её в доверенные git (git config --global --add safe.directory ${refused})`);
    return false;
  }

  // ---------- repo ----------------------------------------------------------------------------

  /** The ports a browser page of the board may come from (Origin, T-185): this server's, vite's under `--dev`. */
  originPorts(): number[] {
    return this.ctx.dev ? [this.ctx.port, DEV_UI_PORT] : [this.ctx.port];
  }

  private assertNotStopping(): void {
    if (this.ctx.stopping)
      throw new HttpError(409, { error: 'сервер QED останавливается — переключение проекта отменено' });
  }

  private assertProject(root: string): void {
    if (!isProject(root))
      throw new HttpError(400, { error: `папка не подключена к QED: внутри нет .qed/config.yaml — ${root}`, code: 'no-qed' } satisfies ErrorResponse);
  }

  private diskExtrasSignature(disk: DiskStateCache): string {
    return JSON.stringify({
      releases: disk.releases,
      images: disk.images,
      plans: disk.plans,
      overlaps: disk.overlaps,
      fixing: disk.fixing,
    });
  }

  /**
   * Shared side-effects for a changed task card (used by both `onWatch` and watcher `ready` reconciliation, T-427):
   * drops queued reviews on status transitions, notifies peer-chat watchers when a task closes, and kicks the merge
   * queue when a closed task enters `merge: waiting` (T-161, T-395).
   */
  private handleTaskTransition(root: string, resolved: Task, prevJson: string | undefined, broadcast: boolean): void {
    const nextJson = JSON.stringify(resolved);
    if (broadcast) this.broadcastTask(resolved);
    else this.lastTaskJson.set(resolved.id, nextJson);
    // closed, paused or cancelled before the agent ended its work: its queued review goes (T-395)
    this.host.reviews().dropTask(root, resolved.id, resolved.status);
    if (resolved.status === 'done') this.host.peerChat().onTaskClosed(root, resolved.id);
    // a closing of a session joined the waiting branches (T-161): the queue merges them now, not half a minute later
    if (prevJson !== nextJson) {
      if (resolved.status === 'done' && resolved.merge === 'waiting') this.host.merges().kick();
      else this.host.merges().kickRequested(root);
    }
    this.processedTaskJson.set(resolved.id, nextJson);
  }

  /**
   * Reconciles disk state and config once chokidar's initial listing finishes (`ignoreInitial: true`).
   * Compares against what clients already hold (`ctx.config`, `toldTaskJson`, `lastRecordJson`, `lastDiskExtrasJson`)
   * so an unchanged open emits no redundant `state` (T-208), and tracks transition side-effects separately in
   * `processedTaskJson` so an intermediate `broadcastState()` before `onReady` cannot swallow card transitions (T-427).
   */
  private reconcileOnWatcherReady(root: string): void {
    this.host.loadSessionFiles(root, false);
    const prevConfigJson = JSON.stringify(this.ctx.config);
    let nextConfig = this.ctx.config;
    let configFailed = false;
    try {
      nextConfig = loadConfig(root);
    } catch {
      configFailed = true;
    }
    const configChanged = configFailed
      ? prevConfigJson !== JSON.stringify(DEFAULT_CONFIG)
      : JSON.stringify(nextConfig) !== prevConfigJson;
    if (configChanged) {
      if (configFailed) this.reloadConfig();
      else this.ctx.config = nextConfig;
    }
    try {
      const fresh = this.readDiskState(root);
      const freshTaskJson = new Map(fresh.disk.tasks.map((t) => [t.id, JSON.stringify(t)]));
      const toldChangedTasks = fresh.disk.tasks.filter((t) => this.toldTaskJson.get(t.id) !== freshTaskJson.get(t.id));
      const unprocessedTasks = fresh.disk.tasks.filter((t) => this.processedTaskJson.get(t.id) !== freshTaskJson.get(t.id));
      const prevProcessedJson = new Map(unprocessedTasks.map((t) => [t.id, this.processedTaskJson.get(t.id)]));
      for (const id of [...this.processedTaskJson.keys()]) {
        if (!freshTaskJson.has(id)) this.processedTaskJson.delete(id);
      }
      const taskSetChanged =
        fresh.disk.tasks.length !== this.toldTaskJson.size || toldChangedTasks.some((t) => !this.toldTaskJson.has(t.id));
      const heads = this.heads?.get() ?? { head: null, branch: null };
      const stale = this.stale?.flags(fresh.disk.records, heads.head);
      const freshRecords = fresh.disk.records.map((rec) => toSummary(rec, stale?.get(rec.id) ?? false));
      const recordsChanged =
        freshRecords.length !== this.lastRecordJson.size ||
        freshRecords.some((r) => this.lastRecordJson.get(r.id) !== JSON.stringify(r));
      const extrasChanged = this.diskExtrasSignature(fresh.disk) !== this.lastDiskExtrasJson;
      if (configChanged || taskSetChanged || recordsChanged || extrasChanged) {
        this.reportProblems(fresh.problems);
        this.broadcastState(fresh.disk);
        for (const t of unprocessedTasks) this.handleTaskTransition(root, t, prevProcessedJson.get(t.id), false);
      } else if (toldChangedTasks.length > 0 || unprocessedTasks.length > 0) {
        this.reportProblems(fresh.problems);
        const toldSet = new Set(toldChangedTasks.map((t) => t.id));
        const processedSet = new Set(unprocessedTasks.map((t) => t.id));
        for (const t of unprocessedTasks) this.handleTaskTransition(root, t, prevProcessedJson.get(t.id), toldSet.has(t.id));
        for (const t of toldChangedTasks) {
          if (!processedSet.has(t.id)) this.broadcastTask(t);
        }
      } else if (this.watchEnabled) {
        this.diskStateCache = fresh.disk;
      }
      this.broadcastMerging(root);
    } catch (e) {
      this.ctx.log(`проверка изменений после старта наблюдателя (${root}): ${(e as Error).message}`);
      if (configChanged) this.broadcastState();
    }
  }

  private createActiveWatcher(root: string): Watcher | null {
    if (!this.watchEnabled || this.ctx.stopping) return null;
    let active: Watcher | null = null;
    active = this.createWatcher(
      root,
      (e) => {
        if (this.ctx.stopping || this.watcher !== active || !sameRoot(root, this.ctx.root)) return;
        this.onWatch(e);
      },
      this.ctx.log,
      () => {
        // A file created/changed after the startup scan but during chokidar's initial listing emits no event.
        if (!this.ctx.stopping && this.watcher === active && sameRoot(root, this.ctx.root)) {
          this.reconcileOnWatcherReady(root);
        }
      },
    );
    return active;
  }

  private startActiveWatcher(root: string): void {
    const active = this.createActiveWatcher(root);
    if (active) this.watcher = active;
  }

  /** Switches the active repo. Throws HttpError(400, code 'no-qed') when `.qed/config.yaml` is missing. */
  async setRepo(dir: string): Promise<void> {
    const root = path.resolve(dir);
    this.assertNotStopping();
    this.assertProject(root);
    await this.repoSwitchMutex.run(async () => {
      this.assertNotStopping();
      this.assertProject(root);
      // before the services that ask git: a refused repo would give them nothing
      await this.trustGit(root);
      this.assertNotStopping();
      // re-check after waiting on the switch queue and git, before closing the active watcher (T-427)
      this.assertProject(root);
      const prevRoot = this.ctx.root;
      const prevConfig = this.ctx.config;
      const prevStale = this.stale;
      const prevHeads = this.heads;
      const prevProcessedTasks = new Map(this.processedTaskJson);
      const restorePrevState = (mutated: boolean) => {
        if (!prevRoot || !isProject(prevRoot)) {
          if (!mutated) return;
          this.ctx.root = null;
          this.ctx.config = prevRoot ? DEFAULT_CONFIG : prevConfig;
          this.stale = null;
          this.heads = null;
          this.invalidateDiskCache();
          this.lastTaskJson.clear();
          this.toldTaskJson.clear();
          this.processedTaskJson.clear();
          this.lastRecordJson.clear();
          this.lastDiskExtrasJson = '';
          this.lastMergingJson = '';
          this.reported.clear();
          this.ctx.sessions.setRoot(null);
          this.ctx.sessions.dropUnowned();
          this.host.clearExternalFiles();
          try {
            this.host.loadLooseFiles();
          } catch (e) {
            this.ctx.log(`чаты без проекта не восстановлены: ${(e as Error).message}`);
          }
          return;
        }
        this.ctx.root = prevRoot;
        this.ctx.config = prevConfig;
        this.stale = prevStale;
        this.heads = prevHeads;
        this.invalidateDiskCache();
        if (mutated) {
          this.lastTaskJson.clear();
          this.toldTaskJson.clear();
          this.processedTaskJson.clear();
          for (const [k, v] of prevProcessedTasks) this.processedTaskJson.set(k, v);
          this.lastRecordJson.clear();
          this.lastDiskExtrasJson = '';
          this.lastMergingJson = '';
          this.reported.clear();
          this.ctx.sessions.setRoot(prevRoot);
          this.ctx.sessions.dropUnowned();
          this.host.clearExternalFiles();
          try {
            this.host.loadSessionFiles(prevRoot);
            this.host.loadLooseFiles();
          } catch (e) {
            this.ctx.log(`сессии ${prevRoot} не восстановлены: ${(e as Error).message}`);
          }
        }
      };
      const restorePrevWatcherAndState = (mutated: boolean) => {
        if (this.ctx.stopping) return;
        if (!prevRoot || !isProject(prevRoot)) {
          if (mutated) {
            try {
              this.broadcastState();
            } catch (e) {
              this.ctx.log(`состояние после отката не разослано: ${(e as Error).message}`);
            }
          }
          return;
        }
        if (!this.watcher) {
          try {
            this.startActiveWatcher(prevRoot);
          } catch (e) {
            this.ctx.log(`наблюдение за ${prevRoot} не восстановлено: ${(e as Error).message}`);
          }
        }
        // Re-read config, drop cached disk state and broadcast fresh state after the unwatched gap (T-427).
        this.reloadConfig();
        this.invalidateDiskCache();
        if (!mutated) {
          try {
            this.host.loadSessionFiles(prevRoot, false);
          } catch (e) {
            this.ctx.log(`сессии ${prevRoot} не обновлены: ${(e as Error).message}`);
          }
        }
        try {
          this.broadcastState();
        } catch (e) {
          this.ctx.log(`состояние ${prevRoot} не разослано: ${(e as Error).message}`);
        }
      };
      if (this.watcher) {
        try {
          await this.closeWatcher();
        } catch (err) {
          // Watcher.close() marks the old chokidar instance closed with a cached rejection;
          // spawn a fresh watcher for `prevRoot` instead of reattaching the dead instance (T-427).
          restorePrevWatcherAndState(false);
          throw err;
        }
      }
      this.assertNotStopping();
      if (!isProject(root)) {
        restorePrevWatcherAndState(false);
        this.assertProject(root);
      }
      let nextWatcher: Watcher | null = null;
      let mutated = false;
      let savedOrder: { repoKey: string; repoIds: string[]; looseIds: string[] } | null = null;
      let savedRecent: { existed: boolean; text: string } | null = null;
      try {
        // Stage B's session files, disk state (tasks/records/releases) and watcher before mutating active state or disk prefs (T-427).
        const nextSessionFiles = this.host.readSessionFiles(root);
        const { disk: nextDisk, problems: nextProblems } = this.readDiskState(root);
        nextWatcher = this.createActiveWatcher(root);
        mutated = true;
        this.noteLeavingTitles();
        this.invalidateDiskCache();
        this.ctx.root = root;
        this.reloadConfig();
        // the flags of a project the board comes back to are known at once (T-208): a new service started from none, and its
        // first pass after each switch sent every board one more full state; a project left keeps its pass going quietly
        this.stale = this.staleFor(root);
        // HEAD from the files git keeps it in; a layout they do not answer is asked of git in the background
        this.heads = new GitHeadCache(root, { onChange: () => sameRoot(this.ctx.root, root) && this.scheduleState() });
        this.lastTaskJson.clear();
        this.toldTaskJson.clear();
        this.processedTaskJson.clear();
        for (const t of nextDisk.tasks) this.processedTaskJson.set(t.id, JSON.stringify(t));
        this.lastRecordJson.clear();
        this.lastDiskExtrasJson = '';
        this.lastMergingJson = '';
        this.reported.clear();
        this.ctx.sessions.setRoot(root);
        this.ctx.sessions.dropUnowned();
        this.host.clearExternalFiles();
        this.host.applyLoadedSessionFiles(root, nextSessionFiles, true);
        this.host.loadLooseFiles();
        this.reportProblems(nextProblems);
        const repoKey = this.sessionOrderGroupKey(root);
        const curOrder = this.ctx.sessionOrder.get();
        savedOrder = { repoKey, repoIds: [...(curOrder[repoKey] ?? [])], looseIds: [...(curOrder[SESSION_ORDER_LOOSE] ?? [])] };
        this.pruneLoadedSessionOrder(root);
        let canUpdateRecent = true;
        try {
          const recentExisted = fs.existsSync(this.ctx.recentFile);
          savedRecent = { existed: recentExisted, text: recentExisted ? fs.readFileSync(this.ctx.recentFile, 'utf8') : '' };
        } catch (e) {
          canUpdateRecent = false;
          this.ctx.log(`список недавних проектов не прочитан (${this.ctx.recentFile}): ${(e as Error).message}`);
        }
        if (canUpdateRecent) pushRecent(root, this.ctx.recentFile);
        this.broadcastState(nextDisk);
        if (nextWatcher) this.watcher = nextWatcher;
      } catch (err) {
        if (savedRecent) {
          try {
            if (savedRecent.existed) writeFileAtomic(this.ctx.recentFile, savedRecent.text);
            else fs.rmSync(this.ctx.recentFile, { force: true });
          } catch (e) {
            this.ctx.log(`список недавних проектов не откатился: ${(e as Error).message}`);
          }
        }
        if (savedOrder) {
          try {
            this.ctx.sessionOrder.update(savedOrder.repoKey, savedOrder.repoIds);
            this.ctx.sessionOrder.update(SESSION_ORDER_LOOSE, savedOrder.looseIds);
          } catch (e) {
            this.ctx.log(`порядок сессий не откатился: ${(e as Error).message}`);
          }
        }
        // Restore active state synchronously before awaiting `nextWatcher.close()` so no concurrent reader observes broken B.
        restorePrevState(mutated);
        if (nextWatcher) await nextWatcher.close().catch(() => undefined);
        restorePrevWatcherAndState(mutated);
        throw err;
      }
    });
  }

  /**
   * PATCH /api/projects (T-076): the pinned projects and own names change for every board — a full state, since a name
   * is in the project button, the other projects' sessions and «Ждут тебя». Throws when the file cannot be written.
   */
  updateProjects(update: ProjectsUpdate): ProjectPrefs {
    const prefs = this.ctx.projects.update(update);
    if (update.name) this.ctx.log(`проект ${path.basename(update.name.root)}: ${prefs.names[update.name.root] ? `имя «${prefs.names[update.name.root]}»` : 'имя папки'}`);
    this.broadcastState();
    return prefs;
  }

  /** Group key in `session-order.json`: `'loose'` for «Без проекта» (null or loose folder), else `rootKey(root)`. */
  sessionOrderGroupKey(root: string | null): string {
    return root === null || this.ctx.sessions.isLoose(root) ? SESSION_ORDER_LOOSE : sessionGroupKey(root);
  }

  /** Known live, idle-asleep and recent session ids in `root` in ascending `started` order (for move insertion). */
  sessionOrderExisting(root: string): string[] {
    const visible = new Set(this.ctx.sessions.list().map((s) => s.session_id));
    return this.ctx.sessions
      .listAllIn(root)
      .filter((s) => !s.parent_session && (isLiveState(s.state) || isIdleAsleep(s) || visible.has(s.session_id)) && s.end_reason !== END_REASON_TASK_CLOSED && s.end_reason !== END_REASON_CHAT_CLOSED && s.end_reason !== END_REASON_KILLED)
      .sort((a, b) => (Date.parse(a.started) || 0) - (Date.parse(b.started) || 0) || (a.session_id < b.session_id ? -1 : 1))
      .map((s) => s.session_id);
  }

  /** PATCH /api/session-order (T-324): saves one group's order and broadcasts a delta to every board. */
  updateSessionOrder(update: SessionOrderUpdate): SessionOrder {
    const order = this.ctx.sessionOrder.update(this.sessionOrderGroupKey(update.group), update.ids);
    this.ctx.broadcast({ type: 'session-order', order });
    return order;
  }

  /** Updates `session-order.json` during a chat move (T-324); disk errors are logged and do not abort the move. */
  moveSessionOrder(id: string, fromKey: string, toKey: string, opts?: MoveOrderOptions): SessionOrder | null {
    try {
      return this.ctx.sessionOrder.move(id, fromKey, toKey, opts);
    } catch (e) {
      this.ctx.log(`порядок сессий не обновлён: ${(e as Error).message}`);
      return null;
    }
  }

  /** Removes a killed or task-closed session from `session-order.json` and broadcasts if the order changed. */
  removeSessionOrder(id: string): void {
    try {
      const { order, changed } = this.ctx.sessionOrder.remove(id);
      if (changed) this.ctx.broadcast({ type: 'session-order', order });
    } catch (e) {
      this.ctx.log(`порядок сессий не очищен: ${(e as Error).message}`);
    }
  }

  /** Auto-cleans long-gone ids from the loaded groups (`root` and «Без проекта»), preserving live, idle-asleep and recent sessions. */
  private pruneLoadedSessionOrder(root: string): void {
    const listed = new Set(this.ctx.sessions.list().map((s) => s.session_id));
    const keepFor = (groupRoot: string, groupKey: string): Set<string> => {
      const keep = new Set<string>();
      for (const s of this.ctx.sessions.listAllIn(groupRoot)) {
        if (s.parent_session) continue;
        if (s.end_reason === END_REASON_TASK_CLOSED || s.end_reason === END_REASON_CHAT_CLOSED || s.end_reason === END_REASON_KILLED) continue;
        if (isLiveState(s.state) || isIdleAsleep(s) || s.state === 'crashed' || listed.has(s.session_id)) keep.add(s.session_id);
      }
      // keep live chats with a pending deferred move targeting this group (T-205)
      for (const s of this.ctx.sessions.liveEverywhere()) {
        if (!s.parent_session && s.move && this.sessionOrderGroupKey(s.move.to) === groupKey) keep.add(s.session_id);
      }
      return keep;
    };
    try {
      const repoKey = this.sessionOrderGroupKey(root);
      this.ctx.sessionOrder.pruneGroup(repoKey, keepFor(root, repoKey));
      this.ctx.sessionOrder.pruneGroup(SESSION_ORDER_LOOSE, keepFor(this.ctx.looseRoot, SESSION_ORDER_LOOSE));
    } catch (e) {
      this.ctx.log(`порядок сессий не очищен: ${(e as Error).message}`);
    }
  }

  /**
   * The open project's terminals go on working after the switch and become «away» (`AppState.away`): their tasks' titles
   * are kept from one read of its cards now, not read again on each of their messages.
   */
  private noteLeavingTitles(): void {
    const root = this.ctx.root;
    if (!root) return;
    const live = this.ctx.sessions.live().filter((s) => s.task && this.ctx.sessions.isOwned(s.session_id));
    if (!live.length) return;
    try {
      // looked at before the read, as in `cardIn`
      const sigs = new Map<string, string | null>();
      for (const s of live) if (s.task) sigs.set(s.task, this.cardSig(root, s.task));
      const cards = new Map(loadTasks(root).tasks.map((t) => [t.id, t]));
      for (const [task, sig] of sigs) this.keepCard(root, task, cards.get(task) ?? null, sig);
    } catch (e) {
      this.ctx.log(`названия задач сессий проекта ${path.basename(root)} не прочитаны: ${(e as Error).message}`);
    }
  }

  /**
   * `POST /api/repos {path, init?}`: opens `dir`; a folder without `.qed/config.yaml` is connected first through
   * `qed init` when `init` is set (otherwise 400 with a hint the UI turns into a «Подключить» button).
   * A folder that is not a git repo is opened anyway; the user gets a warn toast (`qed init` reports `git:false`).
   */
  async openRepo(dir: string, opts: { init?: boolean } = {}): Promise<{ root: string; inited: boolean }> {
    this.assertNotStopping();
    const root = path.resolve(dir);
    let isDir = false;
    try {
      isDir = fs.statSync(root).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) throw new HttpError(400, { error: `папка не найдена: ${root}` });
    if (fs.existsSync(configPath(root))) {
      await this.setRepo(root);
      return { root, inited: false };
    }
    if (!opts.init)
      throw new HttpError(400, { error: 'папка не подключена к QED: внутри нет .qed/', details: ['папка не подключена к QED — подключить?'], code: 'no-qed' } satisfies ErrorResponse);
    // the board tells it, not `qed init`: its own trust (`isRepo`) is silent
    await this.trustGit(root);
    this.assertNotStopping();
    const r = await this.ctx.mutexFor(root).run(() => {
      this.assertNotStopping();
      return this.ctx.runner.run(['init', '--json', '--repo', root], { cwd: root });
    });
    const lines = outputLines(r);
    if (r.code !== 0) throw new HttpError(r.code === 1 ? 409 : 500, { error: lines[0] ?? `папку не удалось подключить к QED (код выхода ${r.code})`, details: lines });
    const j = parseJsonOut(r) as { git?: boolean } | null;
    // `git` in the JSON is the contract; the text check is a fallback for an output without it (old and new wording)
    const notGit = j && typeof j.git === 'boolean' ? !j.git : lines.some((l) => /не git-репо|не репозиторий git/i.test(l));
    await this.setRepo(root);
    if (notGit) this.ctx.toast('warn', 'папка не репозиторий git: коммиты и слияние веток работать не будут');
    return { root, inited: true };
  }

  /**
   * `POST /api/repos/pick`: the OS folder dialog (one at a time → 409 while open), then `openRepo(path, {init:true})`.
   * Cancel → `{path:null}`; dialog failure/timeout → `{path:null, error}` (HTTP 200: the UI shows the text).
   */
  async pickRepo(): Promise<PickRepoResponse> {
    if (!this.host.picker.available) throw new HttpError(501, { error: 'диалог выбора папки есть только на Windows — введи путь к папке вручную' });
    if (this.pickingDialog) throw new HttpError(409, { error: 'диалог выбора папки уже открыт' });
    this.pickingDialog = true;
    let picked: PickResult;
    try {
      picked = await this.host.picker.pick({ initial: this.ctx.root ?? os.homedir(), description: 'QED: выбери папку проекта (без .qed/ — подключим)' });
    } finally {
      this.pickingDialog = false;
    }
    if (picked.error) {
      this.ctx.log(`выбор папки: ${picked.error}`);
      return { path: null, inited: false, error: picked.error };
    }
    if (!picked.path) return { path: null, inited: false };
    const { root, inited } = await this.openRepo(picked.path, { init: true });
    return { path: root, inited };
  }

  private reloadConfig(): void {
    if (!this.ctx.root) return;
    try {
      this.ctx.config = loadConfig(this.ctx.root);
    } catch (e) {
      this.ctx.config = DEFAULT_CONFIG;
      const cause = errorCause(e).replace(/^config\.yaml:\s*/, '');
      this.ctx.toast('warn', `config.yaml не прочитан — взяты настройки по умолчанию${cause ? ` (${cause})` : ''}`);
    }
  }

  watcherAddCheckout(dir: string): void {
    this.watcher?.addCheckout(dir);
  }

  /** The worktree `dir` is about to be removed: the watcher lets go of its folders first (T-150). */
  watcherDropCheckout(dir: string): void {
    this.watcher?.dropCheckout(dir);
  }

  async closeWatcher(): Promise<void> {
    if (!this.watcher) {
      if (this.closingWatcher) await this.closingWatcher;
      return;
    }
    const w = this.watcher;
    this.watcher = null;
    const closing = w.close();
    this.closingWatcher = closing;
    try {
      await closing;
    } finally {
      if (this.closingWatcher === closing) this.closingWatcher = null;
    }
  }

  disposeStale(): void {
    for (const st of this.staleByRoot.values()) st.dispose();
    this.staleByRoot.clear();
  }

  // ---------- state --------------------------------------------------------------------------

  private reportProblems(problems: Problem[]): void {
    for (const p of problems) {
      const key = `${p.file}|${p.message}`;
      if (this.reported.has(key)) continue;
      this.reported.add(key);
      // the person has to open that file: its path (relative to the project) goes last
      const rel = this.ctx.root && p.file ? path.relative(this.ctx.root, p.file) : p.file;
      const where = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : p.file;
      this.ctx.toast('warn', `файл пропущен: ${firstLine(stripFileHead(p.message, p.file)).replace(/:$/, '')}${where ? ` (${where})` : ''}`);
    }
  }

  effectiveTask(id: string): Task | null {
    if (!this.ctx.root || !TASK_ID_RE.test(id)) return null;
    return loadTask(this.ctx.root, id);
  }

  /**
   * The card of a session's task from the session's own project: the board may show another one, whose task of this
   * number is another task (a closed one there must not end this session, SPEC §«Сессии, обработчики, живое состояние»). null — no task, or no card.
   */
  sessionTask(info: Pick<SessionInfo, 'session_id' | 'task'>): Task | null {
    const root = this.ctx.sessions.rootOf(info.session_id);
    if (!info.task || !root || !TASK_ID_RE.test(info.task)) return null;
    const sig = this.cardSig(root, info.task);
    const task = loadTask(root, info.task);
    // read anyway: the title `away` names the session by (and its kind/status/merge) stays the card's
    this.keepCard(root, info.task, task, sig);
    return task;
  }

  /** Obstacle in the merge queue for the session's task in its own project (T-365); null — none. */
  sessionMergeWait(info: Pick<SessionInfo, 'session_id' | 'task'>): MergeWait | null {
    const root = this.ctx.sessions.rootOf(info.session_id);
    if (!info.task || !root || !TASK_ID_RE.test(info.task)) return null;
    return this.host.merges().waitsOf(root).find((w) => w.task === info.task) ?? null;
  }

  /** Latest release for the session's task in its own project (T-365, T-378); null — none. */
  sessionRelease(info: Pick<SessionInfo, 'session_id' | 'task'>): ReleaseRun | null {
    const root = this.ctx.sessions.rootOf(info.session_id);
    if (!info.task || !root || !TASK_ID_RE.test(info.task)) return null;
    return this.host.effectiveRelease(root, info.task);
  }

  /** Whether the session's task is actively merging or running merge checks in its own project (T-378). */
  sessionMerging(info: Pick<SessionInfo, 'session_id' | 'task'>): boolean {
    const root = this.ctx.sessions.rootOf(info.session_id);
    if (!info.task || !root || !TASK_ID_RE.test(info.task)) return false;
    return this.host.activeMergesOf(root).some((m) => m.task === info.task);
  }

  /** Configured release mode for the session's own project (T-378); null — unknown. */
  sessionReleaseMode(info: Pick<SessionInfo, 'session_id' | 'task'>): ReleaseMode | null {
    const root = this.ctx.sessions.rootOf(info.session_id);
    return root ? this.releaseModeOf(root) : null;
  }

  /** The record's copies only (`loadRecord`): a record event of a burst no longer reads every record (T-208). */
  effectiveRecord(id: string): DecisionRecord | null {
    if (!this.ctx.root || !RECORD_ID_RE.test(id)) return null;
    const problems: Problem[] = [];
    const rec = loadRecord(this.ctx.root, id, worktreeRoots(this.ctx.root), problems);
    this.reportProblems(problems);
    return rec;
  }

  recordSummary(r: DecisionRecord, head: string | null = this.heads?.get().head ?? null): RecordSummary {
    return toSummary(r, this.stale ? this.stale.flag(r, head) : false);
  }

  /**
   * A stale pass changed flags the boards were told (it runs in the background, `StaleService`): they learn them — a
   * `record` each, or one `state` for many (the board's graph of records reloads on every changed record).
   */
  private onStaleChange(root: string, ids: string[]): void {
    if (!sameRoot(this.ctx.root, root)) return;
    try {
      if (ids.length > STALE_RECORDS_ONE_BY_ONE) {
        this.scheduleState();
        return;
      }
      const { records } = loadRecords(root);
      for (const id of ids) {
        const rec = records.find((r) => r.id === id);
        if (rec) this.broadcastRecord(this.recordSummary(rec));
      }
    } catch (e) {
      this.ctx.log(`пометки «устарела» не разосланы: ${(e as Error).message}`);
    }
  }

  /** The «устарела» service of `root`, made at its first opening; its `onChange` tells the boards only while it is open. */
  private staleFor(root: string): StaleService {
    const key = rootKey(root);
    let st = this.staleByRoot.get(key);
    if (!st) {
      st = new StaleService(root, { onChange: (ids) => this.onStaleChange(root, ids), log: this.ctx.log });
      this.staleByRoot.set(key, st);
    }
    return st;
  }

  /** Resolves once the stale pass the last state asked for is over (tests). */
  staleSettled(): Promise<void> {
    return this.stale?.idle() ?? Promise.resolve();
  }

  /** Checkout the task's CLI calls must run in: its worktree when it has one, else the main checkout. */
  taskCwd(taskId: string): string {
    const root = this.ctx.requireRoot();
    return worktreeExists(root, taskId) ? worktreePath(root, taskId) : root;
  }

  buildState(withRecords = false, opts?: { slim?: boolean; useCache?: boolean }): AppState {
    return this.stateOf(withRecords, opts).state;
  }

  private readDiskState(root: string, now = Date.now()): { disk: DiskStateCache; problems: Problem[] } {
    const wts = worktreeRoots(root);
    const t = loadTasks(root, wts, () => {
      if (!this.ctx.stopping && sameRoot(root, this.ctx.root)) this.scheduleState();
    });
    const r = loadRecords(root, wts);
    const disk: DiskStateCache = {
      root,
      at: now,
      tasks: t.tasks,
      briefTasks: t.tasks.map(briefTask),
      records: r.records,
      releases: listReleases(root),
      images: listTaskImages(root),
      plans: listPlans(root),
      overlaps: readOverlaps(root),
      fixing: listFixMarks(root),
    };
    return { disk, problems: [...t.problems, ...r.problems] };
  }

  /** The state the boards get (closed cards without their bodies, `briefTask`) and the whole cards it was made of. */
  private stateOf(withRecords: boolean, opts?: { slim?: boolean; useCache?: boolean; disk?: DiskStateCache }): { state: AppState; tasks: Task[]; extrasJson: string } {
    const slim = opts?.slim === true && !withRecords;
    const recent = usableRecent(this.ctx.recentFile);
    const projects = this.ctx.projects.get();
    const session_order = this.ctx.sessionOrder.get();
    const sessions = this.ctx.sessions.list();
    for (const s of sessions) this.host.syncClosing(s);
    const subagents = this.ctx.sessions.subagents().map((s) => this.host.subagents().sessionView(s));
    const away = this.awayList();
    if (away.length) this.ensureAwayClosePoll();
    const helpers = this.host.helpers().list(); // T-072: no network, no process — the rows as the server knows them
    const limit_sleep = this.host.sleep().current();
    const agentSleeps = this.host.agentSleepState();
    const update = this.host.update().state();
    const build = this.host.build().state();
    const accounts = this.host.accounts().snapshotSync(false);
    if (!this.ctx.root)
      return { state: { repo: null, tasks: [], records: [], sessions, subagents, graph: { nodes: [], edges: [] }, recent, projects, session_order, linking: [], away, releases: [], helpers, limit_sleep, ...agentSleeps, update, merge_waits: [], merging: [], build, accounts }, tasks: [], extrasJson: '' };
    const root = this.ctx.root;
    const heads = this.heads?.get() ?? { head: null, branch: null }; // read from .git once per state, no git process
    const now = Date.now();
    let disk =
      opts?.disk && sameRoot(opts.disk.root, root)
        ? opts.disk
        : opts?.useCache && this.watchEnabled && this.diskStateCache && sameRoot(this.diskStateCache.root, root) && now - this.diskStateCache.at < DISK_CACHE_TTL_MS
          ? this.diskStateCache
          : null;
    if (!disk) {
      const fresh = this.readDiskState(root, now);
      this.reportProblems(fresh.problems);
      disk = fresh.disk;
    }
    if (this.watchEnabled) this.diskStateCache = disk;
    // the flags of the last background pass: a state never waits for git (T-054)
    const stale = this.stale?.flags(disk.records, heads.head);
    const records = disk.records.map((rec) => toSummary(rec, stale?.get(rec.id) ?? false));
    const graph = slim
      ? { nodes: [], edges: [] }
      : buildGraph(
          disk.tasks,
          disk.records.map((rec) => ({ id: rec.id, task: rec.task, title: rec.title, status: rec.status, supersedes: rec.supersedes })),
          sessions,
          withRecords,
        );
    const merging = this.host.activeMergesOf(root);
    const releasesByTask = new Map(disk.releases.map((rel) => [rel.task, rel]));
    for (const pending of this.host.pendingReleasesIn(root)) {
      const cur = releasesByTask.get(pending.task);
      if (!cur || (cur.status !== 'running' && (!cur.started || cur.started < pending.started))) releasesByTask.set(pending.task, pending);
    }
    const state: AppState = {
      repo: { root, name: this.ctx.projects.name(root), branch: heads.branch, config: this.ctx.config, trust: this.host.trustState(root) },
      tasks: disk.briefTasks,
      records,
      sessions,
      graph,
      recent,
      projects,
      session_order,
      linking: this.host.linkingIds(),
      away,
      releases: [...releasesByTask.values()],
      images: disk.images,
      helpers,
      limit_sleep,
      ...agentSleeps,
      update,
      merge_waits: this.host.merges().waitsOf(root),
      merging,
      build,
      // T-239: files of the main checkout only — the pass itself runs in the background (`OverlapWatch`)
      plans: disk.plans,
      overlaps: disk.overlaps,
      fixing: disk.fixing.filter((m) => Date.parse(m.until) > now),
      subagents,
      accounts,
    };
    return { state: slim ? slimState(state) : state, tasks: disk.tasks, extrasJson: this.diskExtrasSignature(disk) };
  }

  // ---------- watcher ------------------------------------------------------------------------

  onWatch(e: WatchEvent): void {
    if (!this.ctx.root) return;
    this.invalidateDiskCache();
    try {
      const id = path.basename(e.path, path.extname(e.path));
      switch (e.kind) {
        case 'task': {
          // a card gone from a task's worktree: the worktree goes (the end of `qed done` — all its cards at once) or one
          // card was deleted by hand; either way the boards get one full state for the burst
          if (e.event === 'unlink' && !sameRoot(e.checkout, this.ctx.root)) {
            this.lastTaskJson.delete(id);
            this.toldTaskJson.delete(id);
            this.processedTaskJson.delete(id);
            this.scheduleState();
            return;
          }
          // the copies of this card only (T-208): a burst of a worktree being filled read every card per event; a file
          // that is no card (a broken one, a name of its own) tells its problem the same way
          const problems: Problem[] = [];
          const root = this.ctx.root;
          const found =
            e.event === 'unlink' && !TASK_ID_RE.test(id)
              ? null
              : loadTask(root, id, worktreeRoots(root), problems, () => {
                  if (!this.ctx.stopping && sameRoot(root, this.ctx.root)) this.scheduleState();
                });
          const task = found && TASK_ID_RE.test(id) ? found : null;
          if (task) {
            const emitTask = (resolved: Task) => {
              this.handleTaskTransition(root, resolved, this.processedTaskJson.get(resolved.id), true);
            };
            // Avoid flashing transient `merge: 'pending'` while `copyLanded` runs its ~20 ms git ancestry check (T-378).
            if (task.status === 'done' && task.merge === 'pending' && isLandedCheckPending(root, task.id)) {
              void settleTaskLanded(root, task.id).then(() => {
                if (this.ctx.stopping || !sameRoot(root, this.ctx.root)) return;
                const fresh = loadTask(root, id, worktreeRoots(root));
                if (fresh) emitTask(fresh);
              });
            } else emitTask(task);
          } else if (e.event === 'unlink') {
            this.lastTaskJson.delete(id);
            this.toldTaskJson.delete(id);
            this.processedTaskJson.delete(id);
            this.ctx.broadcast({ type: 'task-removed', id });
          } else this.reportProblems(problems);
          return;
        }
        case 'record': {
          // a record gone (a worktree going away: every record of it in 0.1–0.2 s) — one full state for the burst, no
          // read at all; no `record-removed` in the contract
          const rec = e.event !== 'unlink' && RECORD_ID_RE.test(id) ? this.effectiveRecord(id) : null;
          if (rec) this.broadcastRecord(this.recordSummary(rec));
          else this.scheduleState();
          if (rec) this.host.merges().kickRequested(this.ctx.root);
          return;
        }
        case 'session': {
          if (e.event === 'unlink') return;
          const f = readSession(e.checkout, id);
          if (!f || f.session_id !== id) return;
          const info = this.host.applySessionFile(this.ctx.root, e.checkout, f);
          // by its own project, as every session change: a terminal of another project is `away` (T-167), never
          // a row among the open project's tabs
          if (info) {
            if (!info.parent_session) this.host.subagentBridge().onWatchedSessionFile(info, f);
            this.host.publish(info);
          }
          return;
        }
        case 'worktree': {
          if (e.event === 'addDir') {
            for (const f of listSessions(e.path)) {
              const info = this.host.applySessionFile(this.ctx.root, e.path, f);
              if (info) this.host.publish(info);
            }
          }
          // a worktree appeared/disappeared: the overlay of cards/records changed → full state (after git fills the dir)
          this.scheduleState(WORKTREE_SETTLE_MS);
          this.host.merges().kickRequested(this.ctx.root);
          return;
        }
        case 'config': {
          // parallel.mode / ai.* edited by hand, release by `qed release set`: apply without restart
          this.reloadConfig();
          this.broadcastState();
          return;
        }
        case 'close': {
          if (path.basename(e.path) === ACTIVE_MERGE_FILE) {
            this.broadcastMerging(this.ctx.root);
            return;
          }
          if (e.event === 'unlink') for (const s of this.ctx.sessions.list()) if (s.task === id) this.host.endClosedSession(s);
          return;
        }
        case 'release': {
          if (!TASK_ID_RE.test(id)) return;
          const run = this.host.onReleaseWatched(this.ctx.root, id, e.event === 'unlink');
          this.ctx.broadcast({ type: 'release', task: id, release: run });
          // released after the turn's last word (a background command): the session of the closed task ends now
          if (run && run.status !== 'running' && run.status !== 'failed') {
            for (const s of this.ctx.sessions.list()) if (s.task === id && (s.state === 'waiting' || s.state === 'background' || s.state === 'limit')) this.host.endClosedSession(s);
          }
          return;
        }
      }
    } catch (err) {
      this.ctx.log(`слежение за файлами (${e.kind} ${e.event}) ${e.path}: ${(err as Error).message}`);
    }
  }
}
