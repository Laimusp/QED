/**
 * core: `qed done T-042 [--no-commit] [--no-merge]` (SPEC §«Команды CLI», §«Параллельная работа»).
 * Order: doing? → records (≥1, no draft, all valid) → class check → supersedes → record statuses
 *       → card (files/decisions/done) → INDEX.md → commit → worktree merge → tidy worktrees → promote.
 * The release of the project (T-067) follows in the command itself (`release.ts`, asynchronous: a long script must not
 * block, and it is killed with its children on a timeout): `releaseFrom` says where and from which HEAD.
 * A repeated `qed done` of a closed task inside its worktree finishes what is left: merges the branch that did not
 * merge (conflict, uncommitted changes in the main folder), removes the worktree that a live session kept.
 * `lines`/`warnings` are for people and Claude (Russian, one fact per line, the main one first); the JSON part keeps
 * its machine values (`merge.mode`, `merge.reason`).
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { taskAnswer, withAnswerSection } from '../shared/answer.js';
import { removePlan, removeTold } from '../shared/coord.js';
import { gitCommitOptions, GitError, branchDelete, commit, currentBranch, currentTree, diffNames, git, hasCommits, headHash, isAncestor, mergeBase, topLevel } from '../shared/git.js';
import { RECORD_STATUS_LABEL, oneLine, shorten, taskRef } from '../shared/labels.js';
import { ANALYSIS_DIR, type DecisionRecord, type MergeState, type Task, parseFrontmatter, revisionsIn } from '../shared/schema.js';
import { runSelf } from '../shared/self.js';
import {
  QED_DIR,
  RECORDS_DIR,
  TASKS_DIR,
  clearPeerCloseLock,
  indexPath,
  listRecordsForTask,
  loadConfig,
  mainCheckoutOf,
  readPeerCloseLock,
  readRecord,
  readRelease,
  readTask,
  readTaskStart,
  serializeTask,
  taskCodeOf,
  taskExists,
  worktreePath,
  worktreeTaskIds,
  writeRecord,
  writeTask,
} from '../shared/store.js';
import { classify, classifyFiles } from './classify.js';
import { closeWaits, committedClosed, landed, missingReleaseOutcome, prepareClose, readClose, recordMove, saveBaseWait, waitingText } from './close-request.js';
import { acceptLoss, acceptSession } from './resolution-proof.js';
import { fileList, plural, refuse, rootForTask, statusPhrase, titleLookup } from './common.js';
import { writeIndex } from './index.js';
import {
  LOCK_BUSY,
  acquireMergeLock,
  fastMainBusyReason,
  gitPatient,
  heldBySession,
  isTaskWorktree,
  keepMergeLock,
  mainBusyReason,
  mergeBatch,
  mergeLockWaitMs,
  mergeMainInto,
  mergeTaskBranch,
  ownedPaths,
  removeWorktree,
  resetOwned,
  sweepMergedWorktrees,
  withMergeLock,
  workLeftIn,
  type BatchBranch,
  type BatchLeft,
  type BatchOutcome,
  type TaskMergeOutcome,
} from './merge.js';
import { strayedText, strayedWork } from './place.js';
import { isInside, repoInfo, samePath, type RepoInfo } from './repo.js';
import {
  clearValidationStamp,
  flattenViolations,
  flattenWarnings,
  hasFreshValidation,
  pinCodeBody,
  recordWarnings,
  validateRecord,
  writeValidationStamp,
} from './validate.js';

export interface DoneOptions {
  requestGeneration?: string;
  /** false → no commit and no merge */
  commit?: boolean;
  /** false → no merge (worktree stays) */
  merge?: boolean;
  json?: boolean;
  /** subprocess timeout for `qed promote` */
  promoteTimeoutMs?: number;
  /** the lines a conflict resolution on the branch dropped were dropped on purpose — the person said so */
  droppedOk?: boolean;
  /** short reason for signing all shown conflict resolutions as the session (`--resolved`) */
  resolved?: string;
  /** who signed (`--resolved`); default env QED_SESSION / CLAUDE_CODE_SESSION_ID */
  resolvedBy?: string;
  /** false — no project checks on the merge result (tests of other parts) */
  mergeChecks?: boolean;
  /**
   * the project's release follows the closing: once the task's changes are in the main checkout, the merge lock stays
   * taken for it (`keepMergeLock`, T-162) — the command lets go of it after the release or hands it to the server's
   */
  keepLock?: boolean;
}

/** What the merge step takes from the closing's options. */
type MergeOpts = { checks?: boolean; keepLock?: boolean };

function mergeOpts(o: DoneOptions): MergeOpts {
  return { checks: o.mergeChecks, keepLock: o.keepLock };
}

export type MergeInfo =
  | { mode: 'waiting'; reason: 'base'; message: string; tasks: string[] }
  | { mode: 'none'; reason: string }
  | { mode: 'skipped'; reason: string }
  | { mode: 'ff' | 'no-ff'; branch: string; mainRoot: string; worktreeRemoved: boolean; branchDeleted: boolean; resolved?: { count: number; tasks: string[]; files: string[] } }
  | {
      mode: 'pending';
      branch: string;
      mainRoot: string;
      /** conflict: the same places changed on both sides · dirty: uncommitted changes in main block it · busy: main is in
       *  another git operation, not on a branch, or another `qed done` is merging · checks: a check of the project failed
       *  on the merge result · dropped: a conflict resolution on the branch lost a side's lines · queued: other branches
       *  wait — this one joins them · deps: the main checkout's packages do not match its lockfile · git: other */
      reason: TaskMergeFailure['reason'];
      /** the card's merge state now (SPEC §«Параллельная работа»): waiting — the board tries again; conflict, failed — the task's session */
      state: MergeState;
      files: string[];
      message: string;
      /** dirty: when the files in the way were changed last (ISO) — the board tells a person after a long wait (T-204) */
      edited?: string;
      /** files the task's session resolves in its worktree: the main branch is merged there with these in conflict */
      conflicts: string[];
      /** the task's worktree (or hand-made copy) the merge left to its session; null — none */
      dir: string | null;
    };

type TaskMergeFailure = Extract<TaskMergeOutcome, { ok: false }>;

export interface DoneResult {
  task: Task;
  /** id → final status */
  records: Array<{ id: string; status: string; class: number }>;
  class: { records: number; detected: 0 | 1; triggers: string[] };
  commit: { hash: string; message: string } | null;
  merge: MergeInfo;
  index: string | null;
  promote: { ok: boolean; code: number; output: string } | null;
  /**
   * The task's changes reached the main checkout `root` (a merge, a commit there, a repeated closing after a failed
   * release): the release of the project runs there next, over `base..HEAD` (`base` — HEAD before; '' — unknown).
   * null — nothing to release from (no git, `--no-commit`, `--no-merge`, the branch did not merge).
   */
  releaseFrom: { root: string; base: string } | null;
  warnings: string[];
  lines: string[];
}

const ACTIVE = new Set(['accepted', 'provisional']);

/** The record file is not YAML as typed: its header reads only with its text quoted (`parseFrontmatter`, T-165). */
function headerRepaired(file: string): boolean {
  try {
    return parseFrontmatter(fs.readFileSync(file, 'utf8'), file).repaired;
  } catch {
    return false;
  }
}

/** Older records the task's records revise («Пересматривает»), as the branch has them; [] when they do not read. */
function revisedIdsOf(root: string, taskId: string): string[] {
  try {
    return [...new Set(listRecordsForTask(root, taskId).flatMap((r) => revisionsIn(r.body).map((x) => x.id)))];
  } catch {
    return [];
  }
}

/** «Пересмотрено» written into older records: a line each, ids with titles. */
function revisedLines(paths: string[], titleOf: (id: string) => string | undefined): string[] {
  return paths.map((p) => {
    const id = path.basename(p, '.md');
    return `в запись ${taskRef(id, titleOf(id))} дописано «Пересмотрено»`;
  });
}

function firstLine(s: string): string {
  return s.trim().split(/\r?\n/)[0] ?? '';
}

/** The task commit; `[D-…]` is how records find their commit (`git log --grep`), so the format is fixed. */
export function commitMessage(task: Task, recordIds: string[]): string {
  return `${task.id}: ${task.title} ${recordIds.map((id) => `[${id}]`).join(' ')}`.trim();
}

/** Message of the `--no-ff` merge commit in the main checkout (a fast-forward makes none). */
export function mergeMessage(task: Task, branch: string): string {
  return `Слияние ветки ${branch}: «${oneLine(task.title)}»`;
}

/** Why `git worktree remove` failed, in words; the usual cause on Windows is a process whose cwd is inside the folder. */
function removalFailure(e: unknown): string {
  const raw = e instanceof GitError ? e.result.stderr || e.result.stdout : (e as Error).message;
  if (/permission denied|being used|resource busy|EBUSY|EPERM/i.test(raw)) return 'папка занята другим процессом';
  return shorten(firstLine(raw), 100);
}

/** The folder of a removed worktree kept the files some program holds (`removeWorktree` → leftover). */
function leftoverWarning(wt: string): string {
  return `папка ${wt} осталась: её файлы держит другая программа — QED удалит её при следующем закрытии задачи, git и qed в ней не работают`;
}

/** Branch checked out in `dir`, or null when detached or unreadable. */
function branchOf(dir: string): string | null {
  try {
    const dotGit = path.join(dir, '.git');
    if (fs.statSync(dotGit).isDirectory()) {
      const head = fs.readFileSync(path.join(dotGit, 'HEAD'), 'utf8').trim();
      if (head.startsWith('ref: refs/heads/')) return head.slice('ref: refs/heads/'.length) || null;
      if (/^[0-9a-f]{40,64}$/i.test(head)) return null;
    }
  } catch {
    /* fall through to git */
  }
  try {
    const b = currentBranch(dir);
    return b && b !== 'HEAD' ? b : null;
  } catch {
    return null;
  }
}

/** Why the branch did not merge, in words. */
function pendingWhy(m: TaskMergeFailure): string {
  if (m.reason === 'conflict') return `конфликт в ${fileList(m.files)}`;
  if (m.reason === 'dirty') return `в основной папке есть незакоммиченные правки, которые мешают слиянию: ${fileList(m.files)}`;
  if (m.reason === 'busy' || m.reason === 'checks' || m.reason === 'queued' || m.reason === 'deps' || m.reason === 'trust') return m.message;
  if (m.reason === 'dropped') return `нужно проверить спорную замену в ${fileList(m.files)}`;
  return `git отказал: ${shorten(firstLine(m.message), 100)}`;
}

/** The main card still carries a merge flag although the branch is in: back to HEAD's copy, else the flag off. */
function clearPending(mainRoot: string, taskId: string, branch: string): void {
  if (!taskExists(mainRoot, taskId) || readTask(mainRoot, taskId).merge === 'none') return;
  resetOwned(mainRoot, [`.qed/tasks/${taskId}.md`], branch);
  if (taskExists(mainRoot, taskId) && readTask(mainRoot, taskId).merge !== 'none') writeTask(mainRoot, { ...readTask(mainRoot, taskId), merge: 'none' });
}

/**
 * A merge that did not go (T-117), told and handed on: the main checkout busy or its changes in the way → the branch
 * waits, the board tries again; a conflict → the main branch merged into the task's worktree, the conflict is its
 * session's; checks failing on the result → the main branch merged there too (cleanly), the session reproduces and
 * fixes; a resolution that lost lines → the session puts them back; git refusing → «ветка не влита» and the button.
 */
function failedMerge(m: TaskMergeFailure, c: { mainRoot: string; branch: string; target: string | null; dir: string | null; task: Task; recordIds: string[] }): {
  merge: Extract<MergeInfo, { mode: 'pending' }>;
  line: string;
  warnings: string[];
} {
  const { branch, task } = c;
  const into = c.target ?? 'основную ветку';
  const again = `снова qed done ${task.id}`;
  // the board merges a waiting branch by itself: a closing told «qed done again» ran loops of its own, and their result
  // went into no session (T-157, T-162)
  const byBoard = 'доска вольёт её сама, повторять qed done не нужно';
  let state: MergeState = 'pending';
  let conflicts: string[] = [];
  let line = `слияние: не удалось — ветка ${branch} не влита`;
  const warnings: string[] = [];
  const handOver = (): ReturnType<typeof mergeMainInto> | null => (c.dir ? mergeMainInto(c.dir, c.mainRoot, task.id, c.recordIds) : null);
  if (m.reason === 'queued') {
    // a repeated closing would only join again: the board merges the batch
    state = 'waiting';
    line = `слияние: ждёт очереди — ветка ${branch} вольётся пачкой с другими ждущими`;
    warnings.push(`ветка ${branch} ждёт очереди на слияние в ${into}: ${m.message} — доска вольёт их пачкой, с одной проверкой`);
  } else if (m.reason === 'base') {
    state = 'waiting';
    line = m.message;
  } else if (m.reason === 'busy' || m.reason === 'dirty') {
    state = 'waiting';
    line = `слияние: ждёт очереди — ветка ${branch} пока не влита`;
    warnings.push(`ветка ${branch} ждёт очереди на слияние в ${into}: ${pendingWhy(m)} — ${byBoard}`);
  } else if (m.reason === 'trust') {
    // the checks of config.yaml wait for «Разрешить» on the board: nothing for the session, the board merges after it (T-185)
    state = 'waiting';
    line = `слияние: ждёт разрешения — ветка ${branch} пока не влита`;
    warnings.push(`ветка ${branch} ждёт очереди на слияние в ${into}: ${m.message}; после этого ${byBoard}`);
  } else if (m.reason === 'deps') {
    // broken packages of the main checkout are no fault of the task: no «не прошло проверку», the branch waits (T-162)
    state = 'waiting';
    line = `слияние: ждёт очереди — пакеты основной папки повреждены, ветка ${branch} пока не влита`;
    warnings.push(`ветка ${branch} ждёт очереди на слияние в ${into}: ${m.message}; после этого ${byBoard}`);
  } else if (m.reason === 'conflict') {
    const h = handOver();
    if (h?.error) {
      // still the session's conflict: «ветка не влита» alone was picked up by nobody — T-213 stayed out of main for ten
      // days (T-238); the session merges the main branch itself and sees what git says
      state = 'conflict';
      conflicts = m.files;
      line = `слияние: конфликт с основной веткой — ветка ${branch} не влита`;
      warnings.push(
        `ветка ${branch} не влита в ${into}: ${pendingWhy(m)}; основная ветка не влилась в рабочую копию ${c.dir}: ${shorten(firstLine(h.error), 100)} — влей ${into} в ветку ${branch} там, объедини обе правки по смыслу, ничего не выбрасывая, проверки проекта, git add -A, git commit --no-edit, ${again}`,
      );
    } else if (h && !h.conflicts.length) {
      // the conflict was QED's own files alone in the worktree: nothing for the session — the next try merges
      state = 'waiting';
      line = `слияние: ждёт очереди — ветка ${branch} пока не влита`;
      warnings.push(`ветка ${branch} ждёт очереди на слияние в ${into}: основная ветка влита в рабочую копию без конфликтов — ${byBoard}`);
    } else {
      state = 'conflict';
      conflicts = h?.conflicts ?? m.files;
      line = `слияние: конфликт с основной веткой — ветка ${branch} не влита`;
      warnings.push(
        h
          ? `ветка ${branch} не влита в ${into}: конфликт в ${fileList(conflicts)} — основная ветка уже влита в рабочую копию ${c.dir}: объедини обе правки по смыслу, ничего не выбрасывая, проверки проекта, git add -A, git commit --no-edit, ${again}`
          : `ветка ${branch} не влита в ${into}: конфликт в ${fileList(m.files)} — влей ${into} в ветку ${branch}, объедини обе правки, ничего не выбрасывая, закоммить и ${again}`,
      );
    }
  } else if (m.reason === 'checks') {
    state = 'failed';
    line = `слияние: проверка не прошла — ветка ${branch} не влита`;
    const h = handOver();
    const where = h && !h.error && !h.conflicts.length ? `основная ветка влита в рабочую копию ${c.dir}: повтори там проверку, почини, закоммить и ${again}` : `влей ${into} в ветку задачи, повтори проверку, почини, закоммить и ${again}`;
    warnings.push(`ветка ${branch} не влита в ${into}: на результате слияния ${m.message} — ${where}`, ...(m.details ?? []).map((l) => `  ${l}`));
  } else if (m.reason === 'dropped') {
    state = 'failed';
    line = `слияние: нужно проверить спорную замену — ветка ${branch} не влита`;
    warnings.push(
      `ветка ${branch} не влита в ${into}: посмотри каждый показанный участок (подробности — qed prove-resolution ${task.id} <ключ> --show). Потерю почини, закоммить и ${again}; если обе стороны сохранены — подпиши сама одной командой с причиной: qed done ${task.id} --resolved "<почему обе стороны целы>" (по желанию можно доказать через qed prove-resolution). К пользователю — только если требования двух задач несовместимы.`,
      ...(m.details ?? []).map((l) => `  ${l}`),
    );
  } else {
    warnings.push(`ветка ${branch} не влита в ${into}: ${pendingWhy(m)}${c.dir ? ` — рабочая копия ${c.dir} осталась` : ''} (повторить — кнопка «Влить ветку» на карточке или ${again})`);
  }
  return {
    merge: { mode: 'pending', branch, mainRoot: c.mainRoot, reason: m.reason, state, files: m.files, message: m.message, ...(m.edited ? { edited: m.edited } : {}), conflicts, dir: c.dir },
    line,
    warnings,
  };
}

/** A writer can advance the branch or add files while the project checks the pinned result. */
function removeMergedWorktree(main: string, dir: string, branch: string) {
  const id = path.basename(dir);
  if (!isAncestor(main, branch, 'HEAD') || workLeftIn(dir, id).length) {
    return { removed: false, branchDeleted: false, leftover: false, error: new Error('в рабочей копии есть новые изменения') };
  }
  return removeWorktree(main, dir, branch, true);
}

/** The worktree QED made for this task (`.qed/wt/T-NNN` on `qed/T-NNN`) — the only one it merges and removes. */
function ownWorktree(info: { inWorktree: boolean; mainRoot: string | null; topLevel: string | null; branch: string | null }, taskId: string): boolean {
  return info.inWorktree && !!info.mainRoot && !!info.topLevel && info.branch === `qed/${taskId}` && isTaskWorktree(info.mainRoot, info.topLevel) && path.basename(info.topLevel) === taskId;
}

/** A Stop or terminal exit is never a request to merge or deploy. Check the main checkout again before cleanup. */
export function finishSession(main: string, id: string, tidy: boolean): { settled: boolean; removed?: boolean } {
  const settled = () => {
    if (readClose(main, id) || !landed(main, id) || readTask(main, id).merge !== 'none') return false;
    const run = readRelease(main, id);
    return run ? run.status === 'ok' || run.status === 'skipped'
      : !missingReleaseOutcome(main, id) && loadConfig(main).release.mode !== 'command';
  };
  const ready = settled();
  if (!tidy || !ready) return { settled: ready };
  const wt = worktreePath(main, id);
  const removed = withMergeLock(main, mergeLockWaitMs(), () => {
    if (!settled() || !taskExists(wt, id) || readTask(wt, id).status !== 'done' || heldBySession(wt)) return false;
    const info = repoInfo(wt);
    if (!ownWorktree(info, id) || !samePath(info.mainRoot!, main) || mainBusyReason(wt)) return false;
    // A damaged index must never look like an empty list of changes to the removal below.
    if (git(['--no-optional-locks', 'status', '--porcelain'], wt).code !== 0) return false;
    return removeMergedWorktree(main, wt, `qed/${id}`).removed;
  }, { waitHolds: false });
  return { settled: true, removed: !!removed };
}

interface MergeStep {
  merged: boolean;
  merge: MergeInfo;
  /** «слияние: …» */
  line: string;
  /** «сведение: свела N мест с T-NNN «…», обе правки целы» when session receipts were used */
  resolvedLine?: string | null;
  warnings: string[];
  /** the card after the step: the main copy once merged */
  task: Task;
  /** merged and INDEX.md is right in main (a failed rebuild is one of the warnings) */
  indexOk: boolean;
  /** HEAD of the main checkout right before the merge ('' — unknown) */
  base: string;
}

/** One-line closing note for the owner when the session signed resolved conflict sites. */
function resolvedLine(mainRoot: string, resolved?: { count: number; tasks: string[] }): string | null {
  if (!resolved?.count) return null;
  const titleOf = titleLookup(mainRoot);
  const withWho = resolved.tasks.length ? resolved.tasks.map((id) => taskRef(id, titleOf(id))).join(', ') : 'основной веткой';
  return `сведение: свела ${plural(resolved.count, 'место', 'места', 'мест')} с ${withWho}, обе правки целы`;
}

/**
 * Worktree → main checkout: merge (see `mergeTaskBranch`), then remove the worktree and its branch unless a live
 * session still works there (the next `qed done` of any task sweeps it), then sweep other closed tasks' worktrees.
 * Not merged → the worktree card gets the merge state of {@link failedMerge}, the worktree and the branch stay.
 */
function mergeAndTidy(root: string, mainRoot: string, branch: string, task: Task, recordIds: string[], o: { mergeCommit?: boolean } & MergeOpts = {}): MergeStep {
  setWorktreeFlag(root, task.id, 'waiting');
  const target = branchOf(mainRoot);
  let base = '';
  // other branches wait for the board's queue: this one joins their batch instead of taking the lock between two
  // merges of the queue — overtaking it would cost the batch one more run of the checks (T-161)
  const others = joinsQueue() ? waitingBranches(mainRoot, task.id) : [];
  if (others.length) {
    const refs = others.map((t) => taskRef(t.id, t.title)).join(', ');
    const f = failedMerge({ ok: false, reason: 'queued', files: [], message: `ждут и другие ветки — ${refs}`, reset: [] }, { mainRoot, branch, target, dir: root, task, recordIds });
    setWorktreeFlag(root, task.id, f.merge.state);
    return { merged: false, merge: f.merge, line: f.line, warnings: f.warnings, task: taskExists(root, task.id) ? readTask(root, task.id) : task, indexOk: false, base };
  }
  // the merge (and an old merge flag in the main card) under the lock; removing worktrees after it
  const locked = withMergeLock(
    mainRoot,
    mergeLockWaitMs(),
    () => {
      base = headHash(mainRoot) ?? '';
      const r = mergeTaskBranch(mainRoot, branch, ownedPaths(task.id, recordIds, revisedIdsOf(root, task.id)), mergeMessage(task, branch), o);
      if (r.ok) clearPending(mainRoot, task.id, branch);
      return r;
    },
    { waitHolds: false },
  );
  const m: TaskMergeOutcome = locked ?? { ok: false, reason: 'busy', files: [], message: LOCK_BUSY, reset: [] };
  if (!m.ok) {
    const f = failedMerge(m, { mainRoot, branch, target, dir: root, task, recordIds });
    // the flag goes into the worktree card, which the board shows: the main checkout is not touched when the merge
    // fails — it may be in the middle of somebody's merge, and a changed file there would keep them from undoing it
    setWorktreeFlag(root, task.id, f.merge.state);
    return { merged: false, merge: f.merge, line: f.line, warnings: f.warnings, task: taskExists(root, task.id) ? readTask(root, task.id) : task, indexOk: false, base };
  }
  setWorktreeFlag(root, task.id, 'none');
  const warnings: string[] = [...m.warnings];
  const held = heldBySession(root);
  let worktreeRemoved = false;
  let branchDeleted = false;
  let leftover = false;
  if (!held) {
    // Windows refuses to delete a directory that is some process's cwd — at least move ourselves out
    if (isInside(process.cwd(), root)) process.chdir(mainRoot);
    const r = removeMergedWorktree(mainRoot, root, branch);
    worktreeRemoved = r.removed;
    branchDeleted = r.branchDeleted;
    leftover = !!r.leftover;
    if (!r.removed) warnings.push(`рабочая копия не удалена: ${removalFailure(r.error)} — закрой её сессии и терминалы (вручную — qed done ${task.id} --repo "${root}")`);
    else if (!r.branchDeleted && r.error) warnings.push(`ветка ${branch} не удалена: ${firstLine((r.error as Error).message)} (вручную — git -C "${mainRoot}" branch -d ${branch})`);
  }
  sweepMergedWorktrees(mainRoot);
  if (leftover && fs.existsSync(root)) warnings.push(leftoverWarning(root));
  const cleaned = held
    ? '; рабочая копия останется, пока открыта сессия задачи'
    : worktreeRemoved && branchDeleted
      ? ', рабочая копия и ветка удалены'
      : worktreeRemoved
        ? ', рабочая копия удалена'
        : '';
  return {
    merged: true,
    merge: { mode: m.mode, branch, mainRoot, worktreeRemoved, branchDeleted, ...(m.resolved ? { resolved: m.resolved } : {}) },
    line: `слияние: ветка ${branch} влита в ${target ?? 'основную папку проекта'}${cleaned}${checkedText(m)}`,
    resolvedLine: resolvedLine(mainRoot, m.resolved),
    warnings,
    task: taskExists(mainRoot, task.id) ? readTask(mainRoot, task.id) : task,
    indexOk: m.warnings.length === 0,
    base,
  };
}

/**
 * «; проверки прошли: npm run typecheck, npm test» — the project's checks on the merge result; «; без проверок — …» when
 * the merge brought only `.qed/` (an analysis: its write-up, record, cards — T-138).
 */
function checkedText(m: { checked?: string[]; ownOnly?: boolean }): string {
  if (m.ownOnly) return '; без проверок проекта — изменились только файлы .qed/';
  return m.checked?.length ? `; проверки прошли: ${m.checked.join(', ')}` : '';
}

/**
 * Does a closing that finds other branches waiting join them (T-161)? Only where the board's queue merges them: env
 * QED_MERGE_JOIN `1` — yes (the board's own closings), `0` — never (the queue's merges one by one), unset — in a session
 * the board started (env QED_PORT). A closing elsewhere (a terminal of its own, no board) merges by itself, as before.
 */
export function joinsQueue(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.QED_MERGE_JOIN === '0') return false;
  if (env.QED_MERGE_JOIN === '1') return true;
  const port = Number(env.QED_PORT);
  return Number.isInteger(port) && port > 0 && port < 65536;
}

/** Closed tasks of the project whose branches wait for the board's queue (their worktree cards say `waiting`), `self` aside; oldest first. */
export function waitingBranches(mainRoot: string, self?: string): Task[] {
  const out: Task[] = [];
  for (const id of worktreeTaskIds(mainRoot)) {
    if (id === self) continue;
    try {
      const t = readTask(worktreePath(mainRoot, id), id);
      if (t.status === 'done' && t.merge === 'waiting') out.push(t);
    } catch {
      /* a card that does not read waits for nobody */
    }
  }
  return out.sort((a, b) => (Date.parse(a.updated) || 0) - (Date.parse(b.updated) || 0));
}

/** A task the batch did not take or that stayed out of it: it goes alone (`qed done`), as before. */
export interface BatchAlone {
  id: string;
  /** a reason of {@link BatchLeft}, or `alone` — not taken at all: not closed, no worktree of QED, work left or a merge open there */
  reason: BatchLeft['reason'] | 'alone';
  message: string;
}

export interface BatchResult {
  /** merged: the batch went into main (`ids`); else why not — the server then merges the branches one by one, or waits (`busy`, `dirty`) */
  ok: boolean;
  reason?: Extract<BatchOutcome, { ok: false }>['reason'];
  message?: string;
  /** the batch in its order: merged, or the one that did not go */
  ids: string[];
  /** the batch's tasks merged, each with what became of its worktree */
  merged: Array<{ id: string; branch: string; worktreeRemoved: boolean; branchDeleted: boolean }>;
  /** what goes alone afterwards */
  left: BatchAlone[];
  checked: string[];
  ownOnly?: boolean;
  /** merged: the release of the project runs there next, over `base..HEAD` — once for the whole batch */
  releaseFrom: { root: string; base: string } | null;
  details: string[];
  warnings: string[];
  lines: string[];
}

/** Why a task cannot go into a batch; null — it can. */
function notBatchable(mainRoot: string, wt: string, id: string): string | null {
  if (!taskExists(wt, id) || !isTaskWorktree(mainRoot, wt)) return 'нет рабочей копии задачи';
  if (readTask(wt, id).status !== 'done') return 'задача не закрыта';
  if (branchOf(wt) !== `qed/${id}`) return `рабочая копия не на ветке qed/${id}`;
  if (git(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], wt).code === 0) return 'в рабочей копии не закончено слияние основной ветки';
  const left = workLeftIn(wt, id);
  if (left.length) return `в рабочей копии не закоммичены изменения (${fileList(left)})`;
  return null;
}

const BATCH_LEFT_WHY: Record<BatchAlone['reason'], string> = {
  base: 'правки основы ещё не в основной ветке',
  conflict: 'конфликт с основной веткой или с веткой пачки',
  dropped: 'разрешение конфликта на ветке потеряло строки',
  dirty: 'в основной папке не закоммичены её файлы',
  git: 'git отказал',
  merged: 'ветка уже влита',
  alone: 'вливается одна',
};

/**
 * `qed merge T-001 T-002 …` (T-161): the branches of closed tasks waiting for the main checkout merged as one batch with
 * one run of the project's checks ({@link mergeBatch}); the board's queue calls it with the waiting tasks, oldest first.
 * Merged → the tasks' worktrees and branches go (a live session keeps its worktree), one release for the batch follows
 * (`releaseFrom`). A task that cannot go into the batch, or stayed out of it (`left`), goes alone afterwards; checks
 * failing on the batch — every branch one by one: that finds the one to blame, and only it gets «не прошло проверку».
 */
export function mergeWaiting(root: string, ids: string[], o: { keepLock?: boolean } = {}): BatchResult {
  const mainRoot = mainCheckoutOf(root);
  const titles = new Map<string, string>();
  const ref = (id: string) => taskRef(id, titles.get(id));
  const branches: BatchBranch[] = [];
  const left: BatchAlone[] = [];
  for (const id of [...new Set(ids)]) {
    const wt = worktreePath(mainRoot, id);
    try {
      if (taskExists(wt, id)) titles.set(id, readTask(wt, id).title);
      else if (taskExists(mainRoot, id)) titles.set(id, readTask(mainRoot, id).title);
      const why = notBatchable(mainRoot, wt, id);
      if (why) {
        left.push({ id, reason: 'alone', message: why });
        continue;
      }
      const recordIds = listRecordsForTask(wt, id)
        .map((r) => r.id)
        .sort();
      const task = readTask(wt, id);
      branches.push({ id, branch: `qed/${id}`, owned: ownedPaths(id, recordIds, revisedIdsOf(wt, id)), message: mergeMessage(task, `qed/${id}`) });
    } catch (e) {
      left.push({ id, reason: 'alone', message: shorten(firstLine((e as Error).message), 140) });
    }
  }
  const leftLines = (l: BatchAlone[]) => l.map((x) => x.reason === 'base' ? `${ref(x.id)}: ${x.message}` : `не вошла в пачку: ${ref(x.id)} — ${x.reason === 'alone' ? x.message : BATCH_LEFT_WHY[x.reason]} — вольётся по одной`);
  const result = (r: Partial<BatchResult> & Pick<BatchResult, 'ok' | 'lines'>): BatchResult => ({
    ids: [],
    merged: [],
    left,
    checked: [],
    releaseFrom: null,
    details: [],
    warnings: [],
    ...r,
  });
  if (!branches.length) return result({ ok: false, reason: 'none', message: 'ни одна ветка не вошла в пачку', lines: ['пачка: ни одна ветка не вошла — вольются по одной', ...leftLines(left)] });

  let base = '';
  const out: BatchOutcome =
    withMergeLock(
      mainRoot,
      mergeLockWaitMs(),
      () => {
        base = headHash(mainRoot) ?? '';
        const r = mergeBatch(mainRoot, branches, { keepLock: o.keepLock });
        if (r.ok) for (const id of r.ids) clearPending(mainRoot, id, `qed/${id}`);
        return r;
      },
      { waitHolds: false },
    ) ?? { ok: false, reason: 'busy', message: LOCK_BUSY, ids: [], left: [] };
  left.push(...out.left);
  const refs = out.ids.map(ref).join(', ');
  if (!out.ok) {
    const head =
      out.reason === 'busy' || out.reason === 'dirty' || out.reason === 'deps' || out.reason === 'trust'
        ? `пачка: ждёт — ${out.reason === 'dirty' ? `в основной папке незакоммиченные правки мешают слиянию: ${shorten(firstLine(out.message), 140)}` : out.message}`
        : out.reason === 'none'
          ? 'пачка: ни одна ветка не вошла — вольются по одной'
          : `пачка: ${out.reason === 'checks' ? 'проверка не прошла' : 'не влилась'} — ветки вольются по одной: ${shorten(firstLine(out.message), 160)}`;
    const details = out.reason === 'checks' ? (out.details ?? []) : [];
    return result({ ok: false, reason: out.reason, message: out.message, ids: out.ids, details, lines: [head, ...(out.ids.length ? [`в пачке: ${refs}`] : []), ...details.map((l) => `  ${l}`), ...leftLines(left)] });
  }

  const warnings = [...out.warnings];
  const lines = [`пачка: влиты ветки ${refs}${out.ownOnly ? ' — без проверок проекта: изменились только файлы .qed/' : out.checked.length ? ` — одной проверкой: ${out.checked.join(', ')}` : ''}`];
  const merged: BatchResult['merged'] = [];
  for (const id of out.ids) {
    const wt = worktreePath(mainRoot, id);
    const branch = `qed/${id}`;
    setWorktreeFlag(wt, id, 'none');
    let worktreeRemoved = false;
    let branchDeleted = false;
    if (heldBySession(wt)) lines.push(`${ref(id)}: рабочая копия останется, пока открыта сессия задачи`);
    else {
      if (isInside(process.cwd(), wt)) process.chdir(mainRoot);
      const r = removeMergedWorktree(mainRoot, wt, branch);
      worktreeRemoved = r.removed;
      branchDeleted = r.branchDeleted;
      if (!r.removed) warnings.push(`${ref(id)}: рабочая копия не удалена: ${removalFailure(r.error)} — закрой её сессии и терминалы (вручную — qed done ${id} --repo "${wt}")`);
      else if (!r.branchDeleted && r.error) warnings.push(`ветка ${branch} не удалена: ${firstLine((r.error as Error).message)} (вручную — git -C "${mainRoot}" branch -d ${branch})`);
      if (r.leftover && fs.existsSync(wt)) warnings.push(leftoverWarning(wt));
      if (r.removed) lines.push(`${ref(id)}: ${branchDeleted ? 'рабочая копия и ветка удалены' : 'рабочая копия удалена'}`);
    }
    merged.push({ id, branch, worktreeRemoved, branchDeleted });
  }
  sweepMergedWorktrees(mainRoot);
  lines.push(...leftLines(left), out.warnings.length ? indexLine(true, false) : 'INDEX.md обновлён');
  return result({ ok: true, ids: out.ids, merged, checked: out.checked, ...(out.ownOnly ? { ownOnly: true } : {}), releaseFrom: { root: mainRoot, base }, warnings, lines });
}

/**
 * The task's code on its branch while the task closes in the main checkout (T-115): a worktree without `.qed/` made by
 * hand — its `qed` commands climb to the main checkout, so `qed done` runs there —, or the branch `qed/T-NNN` without a
 * worktree. Found by git (`taskCodeOf`), not by `.qed/` in a folder. null — nothing of the task beyond the main HEAD.
 */
interface BranchWork {
  /** null — the worktree is not on a branch */
  branch: string | null;
  /** the worktree; null — the branch alone */
  dir: string | null;
  /** files of the worktree not committed (`.qed/` aside): committed on the branch before the merge */
  dirty: boolean;
  /** what the branch changes from its fork point, its worktree's uncommitted files included, `.qed/` aside */
  files: string[];
}

const NOT_QED = ['--', '.', `:(exclude)${QED_DIR}`];

function branchWork(mainRoot: string, taskId: string): BranchWork | null {
  const code = taskCodeOf(mainRoot, taskId);
  if (code.kind === 'main') return null;
  const dir = code.kind === 'worktree' ? code.dir : null;
  const tip = dir ? headHash(dir) : code.kind === 'branch' ? code.tip : null;
  const dirty = !!dir && git(['status', '--porcelain', '--untracked-files=all', ...NOT_QED], dir).stdout.trim() !== '';
  if (!dirty && (!tip || isAncestor(mainRoot, tip, 'HEAD'))) return null; // merged already, or nothing on it
  const base = tip ? mergeBase(mainRoot, 'HEAD', tip) : null;
  const names = dir ? diffNames(dir, base ?? 'HEAD') : base && tip ? git(['diff', '--name-only', base, tip], mainRoot).stdout.split(/\r?\n/) : [];
  const files = names.map((f) => f.trim().replace(/\\/g, '/')).filter((f) => f && !f.startsWith(`${QED_DIR}/`));
  return { branch: code.kind === 'branch' ? code.branch : code.branch, dir, dirty, files: [...new Set(files)].sort() };
}

/** Refuses the closing before any write: the task's worktree is not on a branch or in the middle of a git operation. */
function checkBranchWork(work: BranchWork, ref: string, taskId: string, json: boolean): void {
  if (!work.branch) refuse(json, [`${ref} не закрыта: рабочая копия задачи (${work.dir}) не на ветке — переключи её на ветку qed/${taskId} (повторить — qed done ${taskId})`]);
  const busy = work.dir && work.dirty ? mainBusyReason(work.dir, { in: 'в рабочей копии задачи', is: 'рабочая копия задачи' }) : null;
  if (busy) refuse(json, [`${ref} не закрыта: ${busy} — сначала закончи там начатое (повторить — qed done ${taskId})`]);
}

/**
 * What a closing in the main checkout without a branch may commit besides the task's own QED files (T-116): the files
 * that differ from HEAD and, when the task's start is recorded (`readTaskStart`, T-115), from the files at its start
 * too — what lay changed there before the task is other work. Paths relative to the git top-level `top`, with `/`;
 * `pre` — the QED root inside it ('' or `sub/`).
 */
interface MainScope {
  top: string;
  pre: string;
  /** null — no start (a task started before T-115, or `git gc` pruned its tree): every change counts */
  since: Set<string> | null;
  /** the task's code — `since`, or every change, outside `.qed/`: the class and the card's files */
  code: string[];
}

/** Folders of `.qed/` whose files belong to one task each: another task's card, record or analysis is never committed. */
const PER_TASK_QED = [TASKS_DIR, RECORDS_DIR, path.posix.basename(ANALYSIS_DIR)];

function gitNames(args: string[], cwd: string): string[] {
  const r = git(args, cwd);
  if (r.code !== 0) throw new GitError(args, r);
  return r.stdout.split('\0').filter(Boolean);
}

/** Files that differ from HEAD now — staged or not, deleted, new (ignored ones not), relative to `top`, sorted. */
function changedNow(top: string): string[] {
  const tracked = hasCommits(top) ? gitNames(['diff', '--name-only', '--no-renames', '-z', 'HEAD'], top) : gitNames(['ls-files', '--cached', '-z'], top);
  return [...new Set([...tracked, ...gitNames(['ls-files', '--others', '--exclude-standard', '-z'], top)])].sort();
}

function mainScope(root: string, taskId: string): MainScope {
  const top = topLevel(root) ?? path.resolve(root);
  const rel = path.relative(top, path.resolve(root)).replace(/\\/g, '/');
  const pre = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? `${rel}/` : '';
  const changed = changedNow(top);
  const start = readTaskStart(root, taskId);
  let since: Set<string> | null = null;
  if (start && git(['cat-file', '-e', `${start.tree}^{tree}`], top).code === 0) {
    const after = new Set(gitNames(['diff', '--name-only', '--no-renames', '-z', start.tree, currentTree(top, { timeoutMs: 5 * 60_000 })], top));
    since = new Set(changed.filter((p) => after.has(p)));
  }
  const code = (since ? [...since] : changed).filter((p) => !p.startsWith(`${pre}${QED_DIR}/`));
  return { top, pre, since, code };
}

/**
 * The commit of a closing in the main checkout without a branch (T-116): the task's own QED files and, of the rest,
 * what {@link mainScope} counts as the task's — never the cards, records and analyses of other tasks (the board's new
 * cards lie there uncommitted until their own closing). `git commit --only` with the paths from a file: whatever
 * else is staged there stays staged, and a long list does not hit the command line limit. Returns what stayed out.
 */
function commitMainScope(scope: MainScope, message: string, ownQed: string[]): { hash: string; left: string[] } {
  const own = new Set(ownQed.map((p) => `${scope.pre}${p}`));
  const otherTask = (p: string) => !own.has(p) && PER_TASK_QED.some((d) => p.startsWith(`${scope.pre}${QED_DIR}/${d}/`));
  const changed = changedNow(scope.top);
  const take = changed.filter((p) => own.has(p) || (!otherTask(p) && (!scope.since || scope.since.has(p))));
  // no paths would make it a commit of everything staged
  if (!take.length) throw new Error('коммит: в основной папке нет изменений задачи');
  const taken = new Set(take);
  const list = path.join(os.tmpdir(), `qed-paths-${process.pid}-${randomBytes(4).toString('hex')}`);
  fs.writeFileSync(list, take.join('\0'), 'utf8');
  try {
    const from = [`--pathspec-from-file=${list}`, '--pathspec-file-nul'];
    const add = gitPatient(['--literal-pathspecs', 'add', ...from], scope.top);
    if (add.code !== 0) throw new GitError(['add'], add);
    const c = gitPatient(['--literal-pathspecs', 'commit', '--quiet', ...gitCommitOptions(), '-m', message, ...from], scope.top);
    if (c.code !== 0) throw new GitError(['commit'], c);
  } finally {
    fs.rmSync(list, { force: true });
  }
  return { hash: headHash(scope.top) ?? '', left: changed.filter((p) => !taken.has(p)) };
}

/** The task's own QED files alone into the main checkout's commit: whatever else lies changed or staged there is not its. */
function commitOwn(root: string, message: string, paths: string[]): string {
  const have = [...new Set(paths)].filter((p) => fs.existsSync(path.join(root, ...p.split('/'))));
  const add = gitPatient(['add', '--', ...have], root);
  if (add.code !== 0) throw new GitError(['add'], add);
  const c = gitPatient(['commit', '--quiet', ...gitCommitOptions(), '-m', message, '--', ...have], root);
  if (c.code !== 0) throw new GitError(['commit'], c);
  return headHash(root) ?? '';
}

/**
 * The branch of {@link branchWork} into the main checkout: its worktree's uncommitted files first committed on it, then
 * `mergeTaskBranch` (the lock, the task's own QED files, a conflict aborted), then its worktree (when it is QED's
 * `.qed/wt/T-NNN`) and the branch removed. Not merged → the merge state of {@link failedMerge} on the main card: the
 * board reads it there, and a repeated closing («Влить ветку», the board's queue) comes back to {@link finishClosedFromMain}.
 */
function mergeBranchWork(mainRoot: string, work: BranchWork & { branch: string }, task: Task, recordIds: string[], o: MergeOpts = {}): MergeStep {
  setWorktreeFlag(mainRoot, task.id, 'waiting');
  const branch = work.branch;
  const target = branchOf(mainRoot);
  const base = headHash(mainRoot) ?? '';
  const pending = (m: TaskMergeFailure): MergeStep => {
    const f = failedMerge(m, { mainRoot, branch, target, dir: work.dir, task, recordIds });
    setWorktreeFlag(mainRoot, task.id, f.merge.state);
    return { merged: false, merge: f.merge, line: f.line, warnings: f.warnings, task: readTask(mainRoot, task.id), indexOk: false, base };
  };
  if (work.dir && work.dirty) {
    try {
      commit(work.dir, commitMessage(task, recordIds), undefined, { exclude: [QED_DIR] });
    } catch (e) {
      const text = e instanceof GitError ? e.result.stderr || e.result.stdout : (e as Error).message;
      return pending({ ok: false, reason: 'git', files: [], message: `коммит в рабочей копии: ${text.trim()}`, reset: [] });
    }
  }
  const m = mergeTaskBranch(mainRoot, branch, ownedPaths(task.id, recordIds, revisedIdsOf(mainRoot, task.id)), mergeMessage(task, branch), o);
  if (!m.ok) return pending(m);
  setWorktreeFlag(mainRoot, task.id, 'none');
  const warnings: string[] = [...m.warnings];
  let worktreeRemoved = false;
  let branchDeleted = false;
  if (work.dir && isTaskWorktree(mainRoot, work.dir)) {
    if (isInside(process.cwd(), work.dir)) process.chdir(mainRoot);
    const r = removeMergedWorktree(mainRoot, work.dir, branch);
    worktreeRemoved = r.removed;
    branchDeleted = r.branchDeleted;
    if (!r.removed) warnings.push(`рабочая копия не удалена: ${removalFailure(r.error)} — закрой её терминалы (вручную — qed done ${task.id} --repo "${work.dir}")`);
    if (r.leftover) warnings.push(leftoverWarning(work.dir));
  } else if (work.dir) {
    warnings.push(`рабочая копия ${work.dir} заведена не QED — QED её не удаляет`);
  } else {
    try {
      branchDelete(mainRoot, branch);
      branchDeleted = true;
    } catch (e) {
      warnings.push(`ветка ${branch} не удалена: ${firstLine((e as Error).message)} (вручную — git -C "${mainRoot}" branch -d ${branch})`);
    }
  }
  const cleaned = worktreeRemoved && branchDeleted ? ', рабочая копия и ветка удалены' : worktreeRemoved ? ', рабочая копия удалена' : branchDeleted ? ', ветка удалена' : '';
  return {
    merged: true,
    merge: { mode: m.mode, branch, mainRoot, worktreeRemoved, branchDeleted, ...(m.resolved ? { resolved: m.resolved } : {}) },
    line: `слияние: ветка ${branch} влита в ${target ?? 'основную папку проекта'}${cleaned}${checkedText(m)}`,
    resolvedLine: resolvedLine(mainRoot, m.resolved),
    warnings,
    task: readTask(mainRoot, task.id),
    indexOk: m.warnings.length === 0,
    base,
  };
}

/** Repeated `qed done` of a task closed in the main checkout whose branch did not merge then ({@link mergeBranchWork}). */
function finishClosedFromMain(root: string, task0: Task, work: BranchWork & { branch: string }, json: boolean, o: MergeOpts): DoneResult {
  removePlan(root, task0.id);
  removeTold(root, task0.id);
  if (work.dir) refuseOpenMerge(work.dir, task0, json);
  checkBranchWork(work, taskRef(task0.id, task0.title), task0.id, json);
  const records = listRecordsForTask(root, task0.id);
  const recordIds = records.map((r) => r.id).sort();
  const recClass = Math.max(0, ...records.filter((r) => ACTIVE.has(r.status)).map((r) => r.class));
  const det = classifyFiles(work.files, loadConfig(root));
  const step = mergeBranchWork(root, work, task0, recordIds, o);
  return {
    records: records.map((r) => ({ id: r.id, status: r.status, class: r.class })),
    class: { records: recClass, detected: det.class, triggers: det.triggers },
    commit: null,
    promote: null,
    task: step.task,
    merge: step.merge,
    index: step.merged && step.indexOk ? indexPath(root) : null,
    releaseFrom: step.merged ? { root, base: step.base } : null,
    warnings: step.warnings,
    lines: [`задача закрыта раньше: ${taskRef(task0.id, task0.title)}`, step.line, ...(step.resolvedLine ? [step.resolvedLine] : []), indexLine(step.merged, step.indexOk)],
  };
}

/**
 * The main branch merged into the task's worktree is still open there (T-117: QED merged it for a conflict): the
 * closing goes on only after the session resolved and committed it.
 */
function refuseOpenMerge(dir: string, task: Task, json: boolean): void {
  if (git(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], dir).code !== 0) return;
  const ref = taskRef(task.id, task.title);
  const left = git(['-c', 'core.quotePath=false', 'diff', '--name-only', '--relative', '--diff-filter=U'], dir)
    .stdout.split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  refuse(json, [
    left.length
      ? `${ref}: в рабочей копии не закончено слияние основной ветки — конфликт в ${fileList(left)}: объедини обе правки по смыслу, ничего не выбрасывая, проверки проекта, git add -A, git commit --no-edit, затем снова qed done ${task.id}`
      : `${ref}: в рабочей копии не закоммичено слияние основной ветки — проверки проекта, git add -A, git commit --no-edit, затем снова qed done ${task.id}`,
  ]);
}

function setWorktreeFlag(root: string, taskId: string, merge: MergeState): void {
  try {
    if (!taskExists(root, taskId)) return;
    const t = readTask(root, taskId);
    if (t.merge !== merge) writeTask(root, { ...t, merge }, { touch: false });
  } catch {
    /* the worktree is gone (removed after the merge) */
  }
}

function indexLine(merged: boolean, indexOk: boolean): string {
  return !merged ? 'INDEX.md не обновлён — ветка не влита' : indexOk ? 'INDEX.md обновлён' : 'INDEX.md не пересобран';
}

/**
 * Repeated `qed done` of a closed task inside its worktree: merges the branch that did not merge, or removes the
 * worktree that a live session kept. The merge always makes a merge commit, so INDEX.md is rebuilt after it (a branch
 * closed by an older QED carries no INDEX.md of its own).
 */
function finishClosed(root: string, mainRoot: string, branch: string, task0: Task, json: boolean, o: MergeOpts): DoneResult {
  removePlan(mainRoot, task0.id);
  removeTold(mainRoot, task0.id);
  const ref = taskRef(task0.id, task0.title);
  refuseOpenMerge(root, task0, json);
  const left = workLeftIn(root, task0.id);
  if (left.length) refuse(json, [`${ref} уже закрыта, но в рабочей копии не закоммичены изменения (${fileList(left)}) — закоммить их и повтори qed done ${task0.id}`]);
  const records = listRecordsForTask(root, task0.id);
  const recordIds = records.map((r) => r.id).sort();
  const recClass = Math.max(0, ...records.filter((r) => ACTIVE.has(r.status)).map((r) => r.class));
  const det = classify(root);
  const base = {
    records: records.map((r) => ({ id: r.id, status: r.status, class: r.class })),
    class: { records: recClass, detected: det.class, triggers: det.triggers },
    commit: null,
    promote: null,
  };
  if (isAncestor(mainRoot, branch, 'HEAD')) {
    // merged earlier: only the worktree is left — and the release, if it failed (`runRelease` takes its base again);
    // a merge flag of the worktree card goes too (merged by hand while it waited: the board must stop trying)
    setWorktreeFlag(root, task0.id, 'none');
    withMergeLock(mainRoot, mergeLockWaitMs(), () => clearPending(mainRoot, task0.id, branch));
    const last = readRelease(mainRoot, task0.id);
    const again = last?.status === 'failed' ? { root: mainRoot, base: last.base } : null;
    if (heldBySession(root)) {
      if (again)
        return {
          ...base,
          task: taskExists(mainRoot, task0.id) ? readTask(mainRoot, task0.id) : task0,
          merge: { mode: 'none', reason: 'ветка влита раньше' },
          index: null,
          releaseFrom: again,
          warnings: [],
          lines: [`задача закрыта раньше: ${ref}, ветка ${branch} влита — выкладка заново`],
        };
      refuse(json, [`${ref} уже закрыта, ветка ${branch} влита; рабочая копия останется, пока открыта сессия задачи (убрать сразу — закрой терминал задачи и повтори qed done ${task0.id})`]);
    }
    if (isInside(process.cwd(), root)) process.chdir(mainRoot);
    const r = removeMergedWorktree(mainRoot, root, branch);
    if (!r.removed) refuse(json, [`${ref} уже закрыта, ветка ${branch} влита; рабочая копия не удалена: ${removalFailure(r.error)} — закрой её сессии и терминалы`]);
    sweepMergedWorktrees(mainRoot);
    const line = `рабочая копия ${r.branchDeleted ? 'и ветка удалены' : 'удалена'}: ${ref} закрыта раньше, ветка ${branch} влита`;
    return {
      ...base,
      task: taskExists(mainRoot, task0.id) ? readTask(mainRoot, task0.id) : task0,
      merge: { mode: 'none', reason: 'ветка влита раньше' },
      index: null,
      releaseFrom: again,
      warnings: r.leftover && fs.existsSync(root) ? [leftoverWarning(root)] : [],
      lines: again ? [line, 'выкладка — заново'] : [line],
    };
  }
  const step = mergeAndTidy(root, mainRoot, branch, task0, recordIds, { mergeCommit: true, ...o });
  return {
    ...base,
    task: step.task,
    merge: step.merge,
    index: step.merged && step.indexOk ? indexPath(mainRoot) : null,
    releaseFrom: step.merged ? { root: mainRoot, base: step.base } : null,
    warnings: step.warnings,
    lines: [`задача закрыта раньше: ${ref}`, step.line, ...(step.resolvedLine ? [step.resolvedLine] : []), indexLine(step.merged, step.indexOk)],
  };
}

/**
 * A closing in the main checkout commits there: it holds the lock for QED's writes into the main checkout (see
 * `acquireMergeLock`) from its checks to its commit, so it never commits in the middle of a merge of another task.
 * A closing in a worktree takes the lock only for its merge (`mergeAndTidy`).
 */
export function done(root: string, taskId: string, opts: DoneOptions = {}): DoneResult {
  if (opts.resolved !== undefined && opts.droppedOk) refuse(!!opts.json, ['укажи одно: подпись сессии (--resolved) или выбор владельца (--dropped-ok)']);
  // Execution-boundary stop-cock (T-429): block direct `qed done` from a task session whose last input was an
  // ordinary peer message (`intent: "message"`) unless authorized via board close request (`--request-token`).
  const main = mainCheckoutOf(root);
  if (!opts.requestGeneration) {
    const lock = readPeerCloseLock(main, taskId);
    const callerSession = (process.env.QED_SESSION || process.env.CLAUDE_CODE_SESSION_ID || '').trim().toLowerCase();
    if (lock && callerSession && lock.session.toLowerCase() === callerSession) {
      refuse(!!opts.json, [
        `закрытие ${taskId} заблокировано стоп-краном: последнее сообщение в сессии пришло от ${lock.from_label} (обычное поручение, не команда закрытия). Остановись и дождись слова пользователя или подписанной команды закрытия от диспетчера.`,
      ]);
    }
  }
  if (opts.droppedOk) acceptLoss(main, taskId, undefined, !!opts.json);
  if (opts.resolved !== undefined) acceptSession(main, taskId, opts.resolved, { by: opts.resolvedBy, root, json: !!opts.json });
  const info = repoInfo(root);
  const res =
    !info.isGit || info.inWorktree || opts.commit === false
      ? doneBody(root, taskId, opts, () => {}, info)
      : (() => {
          const release = acquireMergeLock(root, mergeLockWaitMs());
          if (!release) refuse(!!opts.json, [`${refOf(root, taskId)} не закрыта: ${LOCK_BUSY} — повтори через минуту (qed done ${taskId})`]);
          try {
            return doneBody(root, taskId, opts, release, info);
          } finally {
            release();
          }
        })();
  clearPeerCloseLock(main, taskId);
  return res;
}

function refOf(root: string, taskId: string): string {
  try {
    return taskRef(taskId, readTask(root, taskId).title);
  } catch {
    return taskId;
  }
}

/** `release` — the main-checkout lock, let go right after the commit (sweep and promote need no lock). */
function doneBody(root: string, taskId: string, opts: DoneOptions, release: () => void, info: RepoInfo): DoneResult {
  const json = !!opts.json;
  const warnings: string[] = [];
  const lines: string[] = [];

  // 1. task in doing
  let task0 = readTask(root, taskId);
  if (task0.status === 'done' && opts.commit !== false) {
    const preparing = readClose(mainCheckoutOf(root), taskId)?.preparing;
    if (preparing?.length && preparing.join() === task0.decisions.join() && !committedClosed(root, taskId)) {
      task0 = writeTask(root, { ...task0, status: 'doing' });
    }
  }
  const ref = taskRef(taskId, task0.title);
  if (task0.status === 'done') {
    // a repeated `qed done` inside a worktree that is still there: the work was not committed (--no-commit), the merge
    // did not happen (conflict, --no-merge, an older QED), or it did and a live session kept the worktree
    if (ownWorktree(info, taskId)) return finishClosed(root, info.mainRoot!, info.branch!, task0, json, mergeOpts(opts));
    // closed in the main checkout with its branch not merged (T-115): the worktree has no `.qed/` to close it from
    const work = info.isGit && !info.inWorktree ? branchWork(root, taskId) : null;
    if (work) return finishClosedFromMain(root, task0, { ...work, branch: work.branch ?? '' }, json, mergeOpts(opts));
    refuse(json, [`${ref} уже закрыта — повторять не нужно`]);
  }
  if (task0.status !== 'doing')
    refuse(json, [`${statusPhrase(task0)} — закрыть можно только задачу в работе${task0.status === 'backlog' ? ` (начать — qed start ${taskId})` : ''}`]);
  // a closing in the main checkout commits there: not in the middle of somebody's merge, rebase… — before any write
  if (info.isGit && !info.inWorktree && opts.commit !== false) {
    const busy = fastMainBusyReason(root);
    const todo = busy?.startsWith('основная папка не на ветке') ? 'переключи её на ветку' : 'сначала закончи там начатое';
    if (busy) refuse(json, [`${ref} не закрыта: ${busy} — ${todo} (повторить — qed done ${taskId})`]);
  }
  // the task's code on its branch, not in the main checkout (T-115): its files are the class, its branch is merged
  const work = info.isGit && !info.inWorktree && opts.commit !== false ? branchWork(root, taskId) : null;
  if (work) checkBranchWork(work, ref, taskId, json);
  // another task's work in the branch waits for that task (T-207): before any write, as the checks above
  if (info.isGit && opts.commit !== false && opts.merge !== false) {
    const tip = ownWorktree(info, taskId) ? headHash(root) : work?.branch ?? null;
    const main = ownWorktree(info, taskId) ? info.mainRoot! : root;
    const request = readClose(main, taskId);
    const waits = closeWaits(main, task0, request, tip ?? undefined);
    if (!waits.length && request?.resume) {
      waits.push({ task: request.resume.task, commits: [request.resume.commit], reason: `сессии нужно продолжить работу: ${request.resume.text}` });
    }
    if (waits.length) {
      const message = waitingText(waits);
      saveBaseWait(main, task0, message, opts.requestGeneration);
      return { task: task0, records: [], class: { detected: 0, records: 0, triggers: [] }, commit: null, index: null, promote: null,
        merge: { mode: 'waiting', reason: 'base', message, tasks: waits.map((w) => w.task) }, releaseFrom: null, warnings: [],
        lines: [`${ref}: просьба закрыть сохранена — ${message}. Доска продолжит при следующем запуске или проходе очереди.`] };
    }
  }
  // work one of its sessions left in the main checkout (T-225): the merge of its branch does not take it along
  if (info.isGit && opts.commit !== false && (work || ownWorktree(info, taskId))) {
    const strayed = strayedWork(root, task0);
    if (strayed) warnings.push(`${ref}: ${strayedText(strayed)}`);
  }

  // 2. records: ≥1, none draft, each valid
  const records = listRecordsForTask(root, taskId);
  if (records.length === 0) refuse(json, [`у задачи ${ref} нет записи решения — сначала напиши её (qed draft ${taskId}, затем qed validate ${taskId})`]);
  const drafts = records.filter((r) => r.status === 'draft');
  if (drafts.length) {
    const rel = (p: string) => (path.relative(root, p) || p).replace(/\\/g, '/');
    refuse(json, drafts.map((d) => `${d.id}: черновик — допиши или удали; в дописанной записи поставь \`status: accepted\` (${rel(d.path)})`));
  }
  const violations = flattenViolations(
    records.map((r) => {
      const fresh = hasFreshValidation(root, r);
      const run = !fresh && ACTIVE.has(r.status);
      const v = validateRecord(r, { root, run });
      if (run) {
        if (v.length === 0) writeValidationStamp(root, r);
        else clearValidationStamp(root, r.id);
      }
      return { id: r.id, violations: v };
    }),
  );
  if (violations.length) refuse(json, violations);
  const active = records.filter((r) => ACTIVE.has(r.status));
  if (active.length === 0) {
    const have = records.map((r) => `${r.id} ${RECORD_STATUS_LABEL[r.status]}`).join(', ');
    refuse(json, [`у задачи ${ref} нет действующей записи (${have}) — нужна запись со \`status: accepted\``]);
  }

  // 3. class: max(records) ≥ detected; in the main checkout without a branch — by what the task changed (T-116)
  const scope = info.isGit && !info.inWorktree && opts.commit !== false && !work ? mainScope(root, taskId) : null;
  const det = work ? classifyFiles(work.files, loadConfig(root)) : scope ? classifyFiles(scope.code, loadConfig(root)) : classify(root, { info });
  const warnChanged =
    !work && !scope
      ? !info.isGit || (info.inWorktree && info.branch !== `qed/${taskId}`)
        ? null
        : info.inWorktree || det.files.length
          ? det.files
          : null
      : undefined;
  const warnMain = info.mainRoot ?? root;
  warnings.push(
    ...flattenWarnings(
      records.map((r) => ({
        id: r.id,
        warnings: recordWarnings(r, { root, mainRoot: warnMain, getTask: (id) => (id === taskId ? task0 : readTask(root, id)), ...(warnChanged !== undefined ? { changed: warnChanged } : {}) }),
      })),
    ),
  );
  const recClass = Math.max(...active.map((r) => r.class));
  if (recClass < det.class) {
    refuse(json, [
      `по изменениям класс ${det.class}, а у записи ${recClass} — подними \`class\` до ${det.class} и заполни, что он требует (файлы-причины: ${fileList(det.triggers)})`,
    ]);
  }

  // 4. supersedes → old records superseded
  const superseded = new Set<string>();
  for (const r of active) for (const s of r.supersedes) superseded.add(s);
  for (const id of superseded) {
    const old = readRecord(root, id);
    if (old.status !== 'superseded') writeRecord(root, { ...old, status: 'superseded' });
  }

  // 5. record statuses: class 2 → provisional, else accepted; pin committed `code: …@HEAD` to commit SHA;
  //    a header read only by quoting its typed text is written valid YAML before it goes into git (T-165)
  const pinCache = new Map<string, string | null>();
  const finalRecords: DecisionRecord[] = [];
  for (const r of records) {
    const pinned = pinCodeBody(r.body, root, pinCache);
    const bodyChanged = pinned.pinned > 0;
    const nextBody = pinned.body;
    if (!ACTIVE.has(r.status) || superseded.has(r.id)) {
      const out: DecisionRecord = { ...r, ...(superseded.has(r.id) ? { status: 'superseded' as const } : {}), body: nextBody };
      finalRecords.push(bodyChanged || headerRepaired(r.path) ? writeRecord(root, out) : out);
      continue;
    }
    const want = r.class === 2 ? 'provisional' : 'accepted';
    finalRecords.push(r.status === want && !bodyChanged && !headerRepaired(r.path) ? r : writeRecord(root, { ...r, status: want, body: nextBody }));
  }

  // 6. card; Claude's last answer to the person goes into it (T-066): the session and its journal do not stay
  const recordIds = records.map((r) => r.id).sort();
  const files = det.files.filter((f) => !/^\.qed\//.test(f));
  const answer = taskAnswer(root, taskId);
  const body = answer ? withAnswerSection(task0.body, answer) : task0.body;
  const closed: Task = { ...task0, status: 'done', files, decisions: recordIds, body };
  // A direct --no-merge has no durable preparing record. Preserve the card's previous index entry too.
  const cardPath = `${QED_DIR}/${TASKS_DIR}/${taskId}.md`;
  const direct = info.isGit && opts.commit !== false && !opts.requestGeneration;
  const oldEntry = direct ? git(['ls-files', '--stage', '--', cardPath], root) : null;
  if (oldEntry && oldEntry.code !== 0) throw new GitError(['ls-files'], oldEntry);
  let task = opts.requestGeneration ? prepareClose(root, closed, opts.requestGeneration) : writeTask(root, closed);
  const coordMain = info.mainRoot ?? root;
  const clearPlan = () => {
    removePlan(coordMain, taskId);
    removeTold(coordMain, taskId);
  };
  if (!info.isGit || opts.commit === false) clearPlan();
  lines.push(`задача закрыта: ${ref}`);
  if (answer) lines.push('последний ответ агента: сохранён в карточку');
  for (const r of finalRecords) lines.push(`запись ${taskRef(r.id, r.title)}: ${RECORD_STATUS_LABEL[r.status]}`);
  lines.push(`класс: у записи ${recClass}, по изменениям ${det.class}${det.triggers.length ? ` (файлы-причины: ${fileList(det.triggers)})` : ''}`);

  // 7–9. commit, merge, index
  let commitInfo: DoneResult['commit'] = null;
  let merge: MergeInfo = { mode: 'none', reason: 'основной checkout' };
  /** null: nothing to say (main checkout, or no git — the commit line covers it) */
  let mergeLine: string | null = null;
  let resolvedNote: string | null = null;
  let indexPathWritten: string | null = null;
  let indexBroken = false;
  let promoteCwd = root;
  let releaseFrom: DoneResult['releaseFrom'] = null;

  // «Пересмотрено» goes into the older records the task's records revise, with INDEX.md (`writeIndex`)
  const titles = new Map(finalRecords.map((r) => [r.id, r.title]));
  const titleOf = (id: string): string | undefined => {
    const own = titles.get(id);
    if (own !== undefined) return own;
    try {
      return readRecord(root, id).title;
    } catch {
      return undefined;
    }
  };
  const indexHere = (): string => {
    const r = writeIndex(root);
    lines.push(...revisedLines(r.revised, titleOf));
    return r.path;
  };
  if (!info.isGit) {
    warnings.push('папка не репозиторий git — коммит и слияние пропущены');
    merge = { mode: 'skipped', reason: 'не git-репо' };
    indexPathWritten = indexHere();
    lines.push('коммит: пропущен — папка не репозиторий git');
  } else if (opts.commit === false) {
    merge = { mode: 'skipped', reason: '--no-commit' };
    if (!info.inWorktree) indexPathWritten = indexHere();
    else mergeLine = `слияние: пропущено (флаг --no-commit)${info.branch && info.branch !== 'HEAD' ? ` — ветка ${info.branch} не влита` : ''}`;
    lines.push('коммит: пропущен (флаг --no-commit)');
  } else {
    // INDEX.md goes into the commit; in a worktree it travels with the branch (a merge commit rebuilds it)
    const message = commitMessage(task, recordIds);
    const before = info.inWorktree ? '' : (headHash(root) ?? '');
    // the code on its branch: the main checkout's commit is the task's QED files alone, its other changes are not the task's
    const own = () => [...ownedPaths(taskId, [...recordIds, ...superseded], revisedIdsOf(root, taskId)), `${ANALYSIS_DIR}/${taskId}.md`];
    let left: string[] = [];
    let hash: string;
    try {
      const ownIndex = indexHere();
      if (!info.inWorktree) indexPathWritten = ownIndex;
      if (work) hash = commitOwn(root, message, own());
      else if (scope) {
        recordMove(root, [taskId], before, '');
        ({ hash, left } = commitMainScope(scope, message, own()));
        recordMove(root, [taskId], before, hash);
      } else hash = commit(root, message);
    } catch (e) {
      // Only undo our own uncommitted close. Another writer or a hook may have changed the card.
      if (oldEntry && !committedClosed(root, taskId) && fs.readFileSync(task.path, 'utf8') === serializeTask(task)) {
        const staged = git(['diff', '--quiet', '--', cardPath], root).code === 0;
        writeTask(root, task0, { touch: false });
        if (staged) {
          const prev = /^(\d+) ([0-9a-f]+) 0\t/.exec(oldEntry.stdout);
          const restore = prev ? ['--cacheinfo', prev[1], prev[2], cardPath] : ['--force-remove', '--', cardPath];
          const r = git(['update-index', ...restore], root);
          if (r.code !== 0) throw new Error(`${(e as Error).message}\nПроверь подготовленную к коммиту карточку ${cardPath}: ${r.stderr}`, { cause: e });
        }
      }
      throw e;
    }
    clearPlan();
    // a commit in the main checkout without a branch to merge is what the release takes: no other closing in between (T-162)
    if (opts.keepLock && !info.inWorktree && !work?.branch) keepMergeLock(root);
    release();
    commitInfo = { hash, message };
    lines.push(`коммит: ${hash.slice(0, 7)} ${message}`);
    if (scope && !scope.since && scope.code.length) lines.push('коммит: начало задачи не записано — в него вошли все правки основной папки, кроме карточек и записей других задач');
    if (left.length) lines.push(`не вошли в коммит — чужие правки основной папки: ${fileList(left)}`);

    if (info.inWorktree && info.mainRoot) {
      const mainRoot = info.mainRoot;
      const branch = info.branch;
      if (opts.merge === false) {
        merge = { mode: 'skipped', reason: '--no-merge' };
        mergeLine = `слияние: пропущено (флаг --no-merge) — ветка ${branch} не влита`;
      } else if (!branch || branch === 'HEAD') {
        merge = { mode: 'skipped', reason: 'detached HEAD в worktree' };
        mergeLine = 'слияние: пропущено — в рабочей копии нет ветки';
        warnings.push('слияние пропущено: в рабочей копии нет ветки (текущий коммит не на ветке) — влей изменения в основную папку проекта вручную');
      } else if (!ownWorktree(info, taskId)) {
        // a worktree made by hand (another folder, another branch): QED neither merges nor removes it
        merge = { mode: 'skipped', reason: 'не рабочая копия задачи' };
        mergeLine = `слияние: пропущено — папка не рабочая копия задачи (.qed/wt/${taskId})`;
        warnings.push(`слияние пропущено: ветка ${branch} не из рабочей копии задачи — влей её в основную папку проекта сам`);
      } else {
        const step = mergeAndTidy(root, mainRoot, branch, task, recordIds, mergeOpts(opts));
        merge = step.merge;
        mergeLine = step.line;
        resolvedNote = step.resolvedLine ?? null;
        warnings.push(...step.warnings);
        task = step.task;
        if (step.merged) {
          promoteCwd = mainRoot;
          indexPathWritten = step.indexOk ? indexPath(mainRoot) : null;
          indexBroken = !step.indexOk;
          releaseFrom = { root: mainRoot, base: step.base };
        }
      }
    } else if (work?.branch) {
      if (opts.merge === false) {
        merge = { mode: 'skipped', reason: '--no-merge' };
        mergeLine = `слияние: пропущено (флаг --no-merge) — ветка ${work.branch} не влита`;
      } else {
        const step = mergeBranchWork(root, { ...work, branch: work.branch }, task, recordIds, mergeOpts(opts));
        merge = step.merge;
        mergeLine = step.line;
        resolvedNote = step.resolvedLine ?? null;
        warnings.push(...step.warnings);
        task = step.task;
        indexBroken = step.merged && !step.indexOk;
        if (step.merged) releaseFrom = { root, base: before };
      }
      sweepMergedWorktrees(root);
    } else {
      sweepMergedWorktrees(root);
      releaseFrom = { root, base: before };
    }
  }

  if (mergeLine) lines.push(mergeLine);
  if (resolvedNote) lines.push(resolvedNote);
  lines.push(indexBroken ? indexLine(true, false) : indexPathWritten ? 'INDEX.md обновлён' : 'INDEX.md не обновлён — ветка не влита');

  // 10. promote (subprocess; failure = warning). Skip the subprocess when no active record is reusable (promote is a no-op).
  const promotable = finalRecords.some((r) => r.reusable && ACTIVE.has(r.status));
  let promote: { ok: boolean; code: number; output: string };
  if (promotable) {
    const p = runSelf(['promote', taskId], { cwd: promoteCwd, timeoutMs: opts.promoteTimeoutMs });
    promote = { ok: p.code === 0, code: p.code, output: (p.stdout + p.stderr).trim() };
    if (!promote.ok) {
      const why = firstLine(p.stderr) || firstLine(p.stdout) || (p.code < 0 ? 'процесс прерван' : `код выхода ${p.code}`);
      lines.push('журнал решений: не обновлён');
      warnings.push(`журнал решений не обновлён: ${shorten(why, 160)} (повторить — qed promote ${taskId})`);
    } else lines.push('журнал решений: обновлён');
  } else {
    promote = { ok: true, code: 0, output: '' };
  }

  return {
    task,
    records: finalRecords.map((r) => ({ id: r.id, status: r.status, class: r.class })),
    class: { records: recClass, detected: det.class, triggers: det.triggers },
    commit: commitInfo,
    merge,
    index: indexPathWritten,
    promote,
    releaseFrom,
    warnings,
    lines,
  };
}
