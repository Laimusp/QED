/**
 * core: merging a task branch into the main checkout and tidying worktrees afterwards (SPEC §«Параллельная работа»).
 *
 * The task's own QED files — its card, its records, INDEX.md — also exist in the main checkout: the card is written
 * there by `qed new` and the links before the worktree exists and is copied into it, INDEX.md is rebuilt after merges.
 * The worktree copy is the effective one (server overlay, `rootForTask`), so the main copies of the card and INDEX.md
 * are stale by design and git would refuse to overwrite them: they are reset before the merge (untracked → deleted,
 * changed → back to HEAD), and a conflict limited to the task's own files is resolved in favour of the branch. A record
 * of the task that differs in main from the branch is somebody's work and is left alone (the merge then names it).
 * Any other file is git's ordinary merge, made in git's object store (`git merge-tree`, T-117) and checked before the
 * main checkout sees it: the resolutions of conflicts on the branch kept both sides' lines, the project's checks
 * (`merge.checks` of config.yaml) pass on the result in a temporary copy; then main fast-forwards to it. A conflict, a
 * failed check, or uncommitted changes in the main checkout that the move would overwrite (another session works
 * there) leave main exactly as it was.
 *
 * The main checkout is touched only when it is on a branch and in no other git operation (merge, rebase, cherry-pick,
 * revert, bisect), and only by one `qed done` at a time: a lock file in the git dir serializes them.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type ProjectCommand, untrustedCommands, untrustedLine } from '../shared/trust.js';
import { checkedMergeCommit, gitCommitOptions, GitError, branchDelete, commit, git, gitOk, isAncestor, mergeBase, unlinkWorktreeLinks, worktreeList, type GitResult } from '../shared/git.js';
import { SchemaError, TASK_ID_RE, nowIso, withNotesOf, type SessionFile, type Task } from '../shared/schema.js';
import {
  GITIGNORE_LINES,
  INDEX_FILE,
  QED_DIR,
  RECORDS_DIR,
  TASKS_DIR,
  clearActiveMerge,
  guardWorktreesDir,
  listSessions,
  loadConfig,
  parseTaskText,
  readTask,
  removeLeftoverWorktreeDirs,
  serializeTask,
  taskExists,
  taskPath,
  taskRootFor,
  worktreesDir,
  writeActiveMerge,
  writeFileAtomic,
  writeTask,
} from '../shared/store.js';
import { linkedPackagesProblem } from './deps.js';
import { recordMove, readClose, closeWaits, waitingText } from './close-request.js';
import { LOG_REL, writeIndex } from './index.js';
import { mergeTree, runMergeChecks } from './mergecheck.js';
import { checkResolutions, recordSessionResolutions, resolvedTasks, unresolved, type ResolvedSite } from './resolution-proof.js';
import { isInside, samePath } from './repo.js';
import { LOCK_BUSY, MAIN_PLACE, gitPatient, keepMergeLock, mainBusyReason, mergeLockWaitMs, pidAlive, withMergeLock } from '../shared/mainlock.js';

export const INDEX_REL = `${QED_DIR}/${INDEX_FILE}`;
const RECORDS_PREFIX = `${QED_DIR}/${RECORDS_DIR}/`;

/**
 * Repo-relative (`/`) paths QED owns for a task: its card, its records, INDEX.md and the older records its records revise
 * («Пересматривает»): their «Пересмотрено» is derived — a conflict there takes the branch's copy, and the rebuild of
 * INDEX.md after the merge writes back the lines of both sides (`rebuildIndex`).
 */
export function ownedPaths(taskId: string, recordIds: string[], revised: string[] = []): string[] {
  const records = [...recordIds, ...revised.filter((id) => !recordIds.includes(id))];
  return [`${QED_DIR}/${TASKS_DIR}/${taskId}.md`, ...records.map((id) => `${RECORDS_PREFIX}${id}.md`), INDEX_REL];
}

// the lock and the patient git live in shared/mainlock.ts (T-204: the card commands of context/ commit under it too)
export {
  HANDOFF_WINDOW_MS,
  LOCK_BUSY,
  MAIN_PLACE,
  acquireMergeLock,
  gitPatient,
  handOffMergeLock,
  keepMergeLock,
  letGoKeptMergeLocks,
  mainBusyReason,
  mergeLockWaitMs,
  pidAlive,
  takeOverMergeLock,
  withMergeLock,
} from '../shared/mainlock.js';

function gitOkPatient(args: string[], cwd: string): string {
  const r = gitPatient(args, cwd);
  if (r.code !== 0) throw new GitError(args, r);
  return r.stdout.trim();
}

function nonEmptyLines(s: string): string[] {
  return s
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
}

function hasRef(cwd: string, ref: string): boolean {
  return git(['rev-parse', '-q', '--verify', ref], cwd).code === 0;
}

/** Direct `.git` directory of a standard main checkout; null for worktrees or subdirectories. */
function directGitDir(root: string): string | null {
  const p = path.join(root, '.git');
  try {
    return fs.statSync(p).isDirectory() ? p : null;
  } catch {
    return null;
  }
}

/**
 * Same contract as `mainBusyReason`, checking loose `.git/*` sentinel files and `.git/HEAD` directly in a standard
 * main checkout (1 git spawn instead of 8). Falls back to `mainBusyReason` for worktrees, subdirs or unusual HEADs.
 */
export function fastMainBusyReason(mainRoot: string, where: { in: string; is: string } = MAIN_PLACE): string | null {
  const gitDir = directGitDir(mainRoot);
  if (!gitDir) return mainBusyReason(mainRoot, where);
  if (fs.existsSync(path.join(gitDir, 'MERGE_HEAD'))) return `${where.in} не закончено другое слияние`;
  if (fs.existsSync(path.join(gitDir, 'CHERRY_PICK_HEAD'))) return `${where.in} не закончен перенос коммита (cherry-pick)`;
  if (fs.existsSync(path.join(gitDir, 'REVERT_HEAD'))) return `${where.in} не закончена отмена коммита (revert)`;
  if (fs.existsSync(path.join(gitDir, 'rebase-merge')) || fs.existsSync(path.join(gitDir, 'rebase-apply'))) return `${where.in} не закончено перебазирование (rebase)`;
  if (fs.existsSync(path.join(gitDir, 'BISECT_LOG'))) return `${where.in} идёт поиск коммита (bisect)`;
  if (git(['ls-files', '-u', '--', ':/'], mainRoot).stdout.trim()) return `${where.in} есть неразрешённый конфликт`;
  const headText = readOrNull(path.join(gitDir, 'HEAD'))?.trim() ?? '';
  if (headText.startsWith('ref: refs/heads/')) return null;
  if (git(['symbolic-ref', '-q', 'HEAD'], mainRoot).code !== 0) return `${where.is} не на ветке (отсоединённый HEAD)`;
  return null;
}

function gitPath(cwd: string, name: string): string {
  const gitDir = directGitDir(cwd);
  if (gitDir) return path.join(gitDir, name);
  return path.resolve(cwd, git(['rev-parse', '--git-path', name], cwd).stdout.trim());
}

function readOrNull(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/** The content git has for `rel` (relative to the QED root) at `rev`, or null. */
function blobAt(mainRoot: string, rev: string, rel: string): string | null {
  const r = git(['show', `${rev}:./${rel}`], mainRoot);
  return r.code === 0 ? r.stdout : null;
}

function sameText(a: string, b: string): boolean {
  return a.replace(/\r\n/g, '\n') === b.replace(/\r\n/g, '\n');
}

/**
 * Puts the main-checkout copies of the task's own files back to HEAD; a path HEAD lacks is removed (untracked or only
 * staged). A record whose main copy differs from the branch's is somebody's work: left alone. Returns the reset paths.
 */
export function resetOwned(mainRoot: string, paths: string[], branch: string): string[] {
  if (!paths.length) return [];
  const all = git(['-c', 'core.quotePath=false', '--no-optional-locks', 'status', '--porcelain', '--untracked-files=all', '--', ...paths], mainRoot);
  if (all.code !== 0 || !all.stdout.trim()) return [];
  const dirty = new Set(
    all.stdout
      .split(/\r?\n/)
      .filter((l) => l.length > 3)
      .flatMap((l) => l.slice(3).split(' -> '))
      .map((p) => p.replace(/^"|"$/g, '')),
  );
  const touched: string[] = [];
  for (const rel of paths) {
    // porcelain paths are repo-root relative; when QED lives in a subfolder `rel` is a suffix of the porcelain entry
    if (!dirty.has(rel) && ![...dirty].some((d) => d.endsWith(`/${rel}`))) continue;
    const file = path.join(mainRoot, ...rel.split('/'));
    if (rel.startsWith(RECORDS_PREFIX)) {
      const theirs = blobAt(mainRoot, branch, rel);
      let mine: string | null = null;
      try {
        mine = fs.readFileSync(file, 'utf8');
      } catch {
        mine = null;
      }
      if (mine !== null && (theirs === null || !sameText(mine, theirs))) continue;
    }
    try {
      // `HEAD:./path` — relative to the QED root, which may be a subfolder of the git work tree
      if (git(['cat-file', '-e', `HEAD:./${rel}`], mainRoot).code === 0) {
        gitOkPatient(['checkout', 'HEAD', '--', rel], mainRoot);
      } else {
        gitOkPatient(['reset', '-q', '--', rel], mainRoot); // drop it from the index if it was added there
        fs.rmSync(file, { force: true });
      }
      touched.push(rel);
    } catch {
      /* left as is — git will name it if it blocks the merge */
    }
  }
  return touched;
}

/** Files git names after «… would be overwritten by merge:» (indented lines; staged files come on one line). */
export function blockingFiles(text: string): string[] {
  const out: string[] = [];
  let inList = false;
  for (const line of text.split(/\r?\n/)) {
    if (/would be overwritten by merge:\s*$/.test(line)) inList = true;
    else if (inList && /^\s+\S/.test(line)) out.push(...line.trim().split(/\s+/));
    else inList = false;
  }
  return out;
}

export type TaskMergeOutcome =
  | {
      ok: true;
      mode: 'ff' | 'no-ff';
      reset: string[];
      warnings: string[];
      /** the project's checks that passed on the result (`merge.checks` of config.yaml) */
      checked?: string[];
      /** the checks did not run: the merge brought only QED's own files (`.qed/` — an analysis, records, cards; T-138) */
      ownOnly?: boolean;
      /** sites resolved with a session receipt (`--resolved`), for the closing summary */
      resolved?: { count: number; tasks: string[]; files: string[] };
    }
  | {
      ok: false;
      /** conflict: the same places changed on both sides · dirty: uncommitted changes in main block it · busy: main is
       *  in another git operation, not on a branch, moved on meanwhile, or another `qed done` holds the merge lock ·
       *  checks: a check of the project failed on the result · dropped: a resolution of a conflict on the branch lost
       *  what a side wrote · queued: other branches wait for the board's queue — this one joins their batch (T-161) ·
       *  deps: the packages the checks take from the main checkout do not match its lockfile — not the task's fault,
       *  the branch waits (T-162) · trust: the checks of config.yaml are not allowed on this PC yet — the branch waits
       *  for «Разрешить» on the board (T-185) · git: other */
      reason: 'base' | 'conflict' | 'dirty' | 'busy' | 'checks' | 'dropped' | 'queued' | 'deps' | 'trust' | 'git';
      files: string[];
      message: string;
      reset: string[];
      /** checks: the last lines of the failed check's output and its log; dropped: the lost lines, by file */
      details?: string[];
      /** dirty: when the files in the way were changed last (ISO, their newest mtime) — whether somebody works there now (T-204) */
      edited?: string;
    };

export interface MergeOptions {
  /** always a merge commit, no fast-forward (a repeated `qed done`: INDEX.md is rebuilt after it) */
  mergeCommit?: boolean;
  /** how long to wait for another `qed done` merging right now (default 60 s) */
  lockWaitMs?: number;
  /** false — no project checks (`merge.checks`) on the result */
  checks?: boolean;
  /** merged → the lock stays taken for the release that follows (`keepMergeLock`, T-162) */
  keepLock?: boolean;
}

/**
 * Merges `branch` into the main checkout (SPEC §«Параллельная работа», T-117): the result is made in git's object store first — the branch's
 * tip itself when it already holds HEAD (unless `mergeCommit`), else a merge commit with `message` — and checked: the
 * conflicts on the branch were resolved without dropping a side's lines, the project's checks pass on it in a copy of
 * its own. Only then the main checkout fast-forwards to it; after a merge commit INDEX.md is rebuilt from the merged
 * records (a commit of its own when it changed). `owned` — the task's QED files (see {@link ownedPaths}).
 */
export function mergeTaskBranch(mainRoot: string, branch: string, owned: string[], message: string, o: MergeOptions = {}): TaskMergeOutcome {
  try {
    // a release holding the lock for minutes is not waited for: the branch waits in the board's queue instead
    const r = withMergeLock(
      mainRoot,
      o.lockWaitMs ?? mergeLockWaitMs(),
      () => {
        const out = mergeLocked(mainRoot, branch, owned, message, o);
        if (out.ok && o.keepLock) keepMergeLock(mainRoot);
        return out;
      },
      { waitHolds: false },
    );
    return r ?? { ok: false, reason: 'busy', files: [], message: LOCK_BUSY, reset: [] };
  } catch (e) {
    // whatever broke, the closing must end with «ветка не влита» and the button, not with a crash after the commit
    return { ok: false, reason: 'git', files: [], message: errorText(e), reset: [] };
  }
}

function errorText(e: unknown): string {
  return (e instanceof GitError ? e.result.stderr || e.result.stdout : (e as Error).message).trim();
}


/** `<git dir>/qed-merging` — «tip pid» while a merge of an older QED was in progress in the main checkout. */
const MERGE_MARK = 'qed-merging';

/**
 * A merge left in the main checkout by a killed `qed done` of an older QED (its mark names the branch tip and a dead
 * pid) is undone; a merge without the mark — a person merging the same branch by hand — is never touched.
 */
function undoOwnLeftover(mainRoot: string): void {
  const mark = gitPath(mainRoot, MERGE_MARK);
  const content = readOrNull(mark);
  if (content === null) return;
  const [tip, pid] = content.trim().split(/\s+/);
  const mergeHead = git(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], mainRoot);
  if (mergeHead.code === 0 && mergeHead.stdout.trim() === tip && !pidAlive(Number(pid))) abortMerge(mainRoot);
  if (mergeHead.code !== 0 || !hasRef(mainRoot, 'MERGE_HEAD')) fs.rmSync(mark, { force: true });
}

function topAndPrefix(root: string): { top: string; prefix: string } {
  const r = git(['rev-parse', '--show-toplevel', '--show-prefix'], root);
  const lines = r.stdout.split(/\r?\n/);
  return {
    top: path.resolve(root, (lines[0] ?? '').trim() || '.'),
    prefix: (lines[1] ?? '').trim(),
  };
}

/** The task id of the checks' copy: the card's (`owned[0]`), else the branch's last part. */
function tagOf(branch: string, owned: string[]): string {
  const id = owned[0] ? path.basename(owned[0], '.md') : '';
  if (TASK_ID_RE.test(id)) return id;
  const task = branch.split('/').at(-1) ?? '';
  return TASK_ID_RE.test(task) ? task : branch.replace(/[^A-Za-z0-9_-]+/g, '-');
}

function changedDuringCheck(root: string, head: string, branch: string, tip: string): string {
  if (gitOk(['rev-parse', 'HEAD'], root) !== head) return 'основная ветка изменилась во время проверки';
  if (git(['rev-parse', '--verify', branch], root).stdout.trim() !== tip) return 'ветка задачи изменилась во время проверки';
  return fastMainBusyReason(root) || '';
}

function baseHold(main: string, id: string, tip: string, head: string): string {
  if (!TASK_ID_RE.test(id)) return '';
  const at = taskRootFor(main, id);
  if (!taskExists(at, id)) return '';
  const card = readTask(at, id);
  const request = readClose(main, id);
  if (card.status === 'dropped' || (request && card.status === 'backlog')) return 'задача снята с закрытия';
  return waitingText(closeWaits(main, card, request, tip, head)) || request?.resume?.text || '';
}

function mergeLocked(mainRoot: string, branch: string, owned: string[], message: string, o: MergeOptions): TaskMergeOutcome {
  undoOwnLeftover(mainRoot);
  const busy = fastMainBusyReason(mainRoot);
  if (busy) return { ok: false, reason: 'busy', files: [], message: busy, reset: [] };
  // the branch is taken by its commit: a commit made on it meanwhile (an accept in its worktree) waits for the next merge
  const tip = git(['rev-parse', '--verify', branch], mainRoot).stdout.trim();
  const id = tagOf(branch, owned);
  const initialHold = baseHold(mainRoot, id, tip, 'HEAD');
  if (initialHold) return { ok: false, reason: 'base', message: initialHold, files: [], reset: [] };
  if (isAncestor(mainRoot, tip, 'HEAD')) return { ok: true, mode: 'ff', reset: [], warnings: [] }; // nothing new on the branch
  let keepActive = false;
  writeActiveMerge(mainRoot, [id], nowIso());
  try {
    const out = mergeLockedRun(mainRoot, branch, owned, message, o, tip, id);
    keepActive = out.ok && !!o.keepLock;
    return out;
  } finally {
    if (!keepActive) clearActiveMerge(mainRoot);
  }
}

function mergeLockedRun(mainRoot: string, branch: string, owned: string[], message: string, o: MergeOptions, tip: string, id: string): TaskMergeOutcome {
  const { top, prefix } = topAndPrefix(mainRoot);
  // QED's own files the main checkout left uncommitted where the branch changes them go into git first: the merge then
  // settles them by rule instead of waiting for nobody (T-204)
  commitQedLeftovers(top, prefix, [tip], owned.map((p) => `${prefix}${p}`), branch);
  const head = git(['rev-parse', '--verify', 'HEAD'], mainRoot).stdout.trim();

  // 1. the result in git's object store: nothing in the main checkout changes until it passed
  const made = mergeResult(top, prefix, head, tip, owned, message, !!o.mergeCommit);
  if (!made.ok) return { ok: false, reason: made.reason, files: made.files, message: made.message, reset: [] };

  // 2. conflicts resolved on the branch kept both sides' lines (QED's own files are resolved by rule)
  let sessionSites: ResolvedSite[] = [];
  {
    const checkedRes = checkResolutions(mainRoot, top, id, head, tip, made.commit, (f) => f.startsWith(`${prefix}${QED_DIR}/`));
    if (checkedRes.left.length) {
      const details = checkedRes.left.flatMap((d) => [`${d.file}:${d.start + 1} — замена ${d.key}`, ...d.lines.map((l) => `  ${shortText(l)}`),
        `  результат: ${shortText(d.result.map((l) => l.trim()).join(' ')) || 'участок удалён'}`]);
      details.push(`проверяемый коммит: ${made.commit}`);
      return { ok: false, reason: 'dropped', files: [...new Set(checkedRes.left.map((d) => d.file))], message: details.join('\n'), reset: [], details };
    }
    sessionSites = checkedRes.resolved.filter((s) => s.kind === 'session');
  }

  // uncommitted changes of the main checkout in the files the move brings would stop it: the branch waits, and no
  // checks run for nothing while somebody works there (the board tries again every half a minute)
  const diff = changedPaths(top, head, made.commit);
  const inWay = changedInMain(top, diff ?? [], owned.map((p) => `${prefix}${p}`));
  if (inWay.length) return { ok: false, reason: 'dirty', files: inWay, message: `в основной папке не закоммичены: ${inWay.join(', ')}`, reset: [], ...editedOf(top, inWay) };

  // 3. the project's checks on the result, in a copy of its own — unless the merge brings only QED's files: an analysis,
  // records and cards change nothing the project's checks look at, and minutes of tests under the lock would only put
  // the other closings into the queue (T-138)
  const cfg = loadConfig(mainRoot).merge;
  const ownOnly = onlyQedFiles(diff, prefix);
  const checking = o.checks !== false && cfg.checks.length > 0 && !ownOnly;
  // commands of config.yaml the person has not allowed on this PC never run: the branch waits for «Разрешить» (T-185)
  const unsure = checking ? untrustedChecks(mainRoot, cfg.checks) : [];
  if (unsure.length) return { ok: false, reason: 'trust', files: [], message: untrustedLine(unsure), reset: [], details: unsure.map((c) => c.command) };
  // the packages the checks take from the main checkout are broken: a failure there would be no fault of the task (T-162)
  const broken = checking ? linkedPackagesProblem(mainRoot, cfg.link) : null;
  if (broken) return { ok: false, reason: 'deps', files: [], message: broken, reset: [] };
  const run = checking ? runMergeChecks(mainRoot, { base: head, head: made.commit }, cfg, tagOf(branch, owned)) : null;
  if (run && !run.ok) return { ok: false, reason: 'checks', files: [], message: run.reason, reset: [], details: [...run.tail, `вывод целиком — ${run.log}`] };

  // 4. the main branch moves to the checked commit: re-verify after external checks ran, then reset stale QED copies
  if (run || made.mode === 'no-ff') {
    const changed = changedDuringCheck(mainRoot, head, branch, tip) || baseHold(mainRoot, id, tip, head);
    if (changed) return { ok: false, reason: 'busy', files: [], message: changed, reset: [] };
  }
  recordMove(mainRoot, [id], head, made.commit);
  const reset = resetOwned(mainRoot, owned, branch);
  const ff = gitPatient(['merge', '--ff-only', '--quiet', made.commit], mainRoot);
  if (ff.code !== 0) {
    const text = `${ff.stderr}\n${ff.stdout}`.trim();
    const files = blockingFiles(text);
    if (files.length) return { ok: false, reason: 'dirty', files, message: text, reset, ...editedOf(top, files) };
    // a commit made by hand in the main checkout meanwhile: the result is no longer ahead of it — the next try makes it anew
    if (git(['rev-parse', '--verify', 'HEAD'], mainRoot).stdout.trim() !== head) return { ok: false, reason: 'busy', files: [], message: 'основная ветка ушла вперёд, пока шли проверки', reset };
    return { ok: false, reason: 'git', files: [], message: text, reset };
  }
  const resolvedPaths = sessionSites.length ? recordSessionResolutions(mainRoot, id, sessionSites) : [];
  const warnings = made.mode === 'no-ff' ? rebuildIndex(mainRoot, `ветки ${branch}`, resolvedPaths) : commitResolvedPaths(mainRoot, id, resolvedPaths);
  const resolved = sessionSites.length
    ? { count: sessionSites.length, tasks: resolvedTasks(top, id, sessionSites, mainRoot), files: [...new Set(sessionSites.map((s) => s.file))] }
    : undefined;
  return {
    ok: true,
    mode: made.mode,
    reset,
    warnings,
    checked: run?.ran ?? [],
    ...(ownOnly && cfg.checks.length && o.checks !== false ? { ownOnly: true } : {}),
    ...(resolved ? { resolved } : {}),
  };
}

/** A closed task's branch for a batch (T-161): what {@link mergeBatch} merges of it. */
export interface BatchBranch {
  id: string;
  branch: string;
  /** the task's QED files (see {@link ownedPaths}) */
  owned: string[];
  /** the message of its merge commit */
  message: string;
}

/** A branch that stayed out of the batch: it goes alone afterwards, as before (`qed done` of its task). */
export interface BatchLeft {
  id: string;
  /** conflict — with main or with a branch before it in the batch · dropped — a resolution on it lost a side's lines ·
   *  dirty — uncommitted changes of main in its files · git — other · merged — nothing new on it */
  reason: 'base' | 'conflict' | 'dropped' | 'dirty' | 'git' | 'merged';
  message: string;
}

export type BatchOutcome =
  | {
      ok: true;
      /** the batch: merged into main, in this order */
      ids: string[];
      left: BatchLeft[];
      /** the project's checks that passed on the batch's result */
      checked: string[];
      /** the checks did not run: the batch brought only `.qed/` (T-138) */
      ownOnly?: boolean;
      reset: string[];
      warnings: string[];
    }
  | {
      ok: false;
      /** busy — the lock or main taken, or main moved on: all wait · checks — a check failed on the batch's result: one by
       *  one · dirty — main's uncommitted changes stop the move · deps — the packages of the main checkout do not match
       *  its lockfile: all wait (T-162) · trust — the checks of config.yaml are not allowed on this PC: all wait (T-185) ·
       *  git — other · none — no branch went into the batch */
      reason: 'busy' | 'checks' | 'dirty' | 'deps' | 'trust' | 'git' | 'none';
      message: string;
      /** the batch that did not go */
      ids: string[];
      left: BatchLeft[];
      /** checks: the last lines of the failed check's output and its log */
      details?: string[];
    };

/**
 * The branches of closed tasks waiting for the main checkout merged as one batch (T-161, SPEC §«Параллельная работа»): one chain of
 * merge commits in git's object store — HEAD + the first branch, + the second, … —, the project's checks once on its top,
 * then main fast-forwards to it. A branch that conflicts with main or with a branch before it, whose resolution lost a
 * side's lines, or whose files main has changed uncommitted stays out of the batch (`left`): it goes alone afterwards and
 * gets its own state there. Checks failing on the batch leave main as it was: then the branches go one by one, which
 * finds the one to blame. INDEX.md is rebuilt once after the batch. Under the merge lock (`lockWaitMs`, default 60 s).
 */
export function mergeBatch(mainRoot: string, branches: BatchBranch[], o: { lockWaitMs?: number; checks?: boolean; keepLock?: boolean } = {}): BatchOutcome {
  try {
    const r = withMergeLock(
      mainRoot,
      o.lockWaitMs ?? mergeLockWaitMs(),
      () => {
        const out = batchLocked(mainRoot, branches, o);
        if (out.ok && o.keepLock) keepMergeLock(mainRoot);
        return out;
      },
      { waitHolds: false },
    );
    return r ?? { ok: false, reason: 'busy', message: LOCK_BUSY, ids: [], left: [] };
  } catch (e) {
    return { ok: false, reason: 'git', message: errorText(e), ids: [], left: [] };
  }
}

function batchLocked(mainRoot: string, branches: BatchBranch[], o: { checks?: boolean; keepLock?: boolean }): BatchOutcome {
  undoOwnLeftover(mainRoot);
  const busy = fastMainBusyReason(mainRoot);
  if (busy) return { ok: false, reason: 'busy', message: busy, ids: [], left: [] };
  const started = nowIso();
  let keepActive = false;
  writeActiveMerge(mainRoot, branches.map((b) => b.id), started);
  try {
    const out = batchLockedRun(mainRoot, branches, o, started);
    keepActive = out.ok && !!o.keepLock;
    return out;
  } finally {
    if (!keepActive) clearActiveMerge(mainRoot);
  }
}

function batchLockedRun(mainRoot: string, branches: BatchBranch[], o: { checks?: boolean }, started: string): BatchOutcome {
  const { top, prefix } = topAndPrefix(mainRoot);
  const branchTips = new Map<string, string>();
  const tips: string[] = [];
  for (const b of branches) {
    const tip = git(['rev-parse', '-q', '--verify', `${b.branch}^{commit}`], mainRoot).stdout.trim();
    branchTips.set(b.branch, tip);
    if (tip) tips.push(tip);
  }
  commitQedLeftovers(top, prefix, tips, branches.flatMap((b) => b.owned.map((p) => `${prefix}${p}`)), branches.length === 1 ? branches[0].branch : 'пачки');
  const head = git(['rev-parse', '--verify', 'HEAD'], mainRoot).stdout.trim();
  const qedOwn = (f: string) => f.startsWith(`${prefix}${QED_DIR}/`);

  // 1. the chain in git's object store: a branch that does not fit stays out, the next one goes on the chain so far
  let cur = head;
  const batch: BatchBranch[] = [];
  const checkedTips = new Map<string, string>();
  const batchSessionSites = new Map<string, ResolvedSite[]>();
  const left: BatchLeft[] = [];
  let singleDiff: string[] | null = null;
  for (const b of branches) {
    const tip = branchTips.get(b.branch) ?? '';
    if (!tip) {
      left.push({ id: b.id, reason: 'git', message: `ветки ${b.branch} нет` });
      continue;
    }
    const hold = baseHold(mainRoot, b.id, tip, head); // main, never the hypothetical chain
    if (hold) {
      left.push({ id: b.id, reason: 'base', message: hold });
      continue;
    }
    if (isAncestor(mainRoot, tip, cur)) {
      left.push({ id: b.id, reason: 'merged', message: `ветка ${b.branch} уже влита` });
      continue;
    }
    const made = mergeResult(top, prefix, cur, tip, b.owned, b.message, true);
    if (!made.ok) {
      left.push({ id: b.id, reason: made.reason, message: made.message });
      continue;
    }
    const checkedRes = checkResolutions(mainRoot, top, b.id, head, tip, made.commit, qedOwn);
    if (checkedRes.left.length) {
      left.push({ id: b.id, reason: 'dropped', message: `нужно проверить спорную замену: ${checkedRes.left.map((d) => `${d.file}:${d.start + 1} (${d.key})`).join(', ')}` });
      continue;
    }
    const sess = checkedRes.resolved.filter((s) => s.kind === 'session');
    if (sess.length) batchSessionSites.set(b.id, sess);
    const stepDiff = changedPaths(top, cur, made.commit);
    const inWay = changedInMain(top, stepDiff ?? [], b.owned.map((p) => `${prefix}${p}`));
    if (inWay.length) {
      left.push({ id: b.id, reason: 'dirty', message: `в основной папке не закоммичены: ${inWay.join(', ')}` });
      continue;
    }
    singleDiff = batch.length === 0 ? stepDiff : null;
    cur = made.commit;
    batch.push(b);
    checkedTips.set(b.id, tip);
  }
  const ids = batch.map((b) => b.id);
  if (!batch.length) return { ok: false, reason: 'none', message: 'ни одна ветка не вошла в пачку', ids, left };
  writeActiveMerge(mainRoot, ids, started);

  // A later member can change the code or the tests that established an earlier member's proof.
  for (const b of batch.slice(0, -1)) {
    if (unresolved(mainRoot, top, b.id, head, checkedTips.get(b.id)!, cur, qedOwn).length) {
      return { ok: false, reason: 'checks', message: 'на вершине пачки изменилась проверенная замена — проверить ветки по одной', ids, left };
    }
  }

  // 2. the project's checks once, on the top of the chain (none when it brings only `.qed/`, T-138)
  const cfg = loadConfig(mainRoot).merge;
  const ownOnly = onlyQedFiles(batch.length === 1 ? singleDiff : changedPaths(top, head, cur), prefix);
  const checking = o.checks !== false && cfg.checks.length > 0 && !ownOnly;
  const unsure = checking ? untrustedChecks(mainRoot, cfg.checks) : [];
  if (unsure.length) return { ok: false, reason: 'trust', message: untrustedLine(unsure), ids, left, details: unsure.map((c) => c.command) };
  const broken = checking ? linkedPackagesProblem(mainRoot, cfg.link) : null;
  if (broken) return { ok: false, reason: 'deps', message: broken, ids, left };
  const run = checking ? runMergeChecks(mainRoot, { base: head, head: cur }, cfg, 'batch') : null;
  if (run && !run.ok) return { ok: false, reason: 'checks', message: run.reason, ids, left, details: [...run.tail, `вывод целиком — ${run.log}`] };

  // Every batch builds merge commits. Git's hooks can run even when the project has no extra checks.
  {
    if (gitOk(['rev-parse', 'HEAD'], mainRoot) !== head) return { ok: false, reason: 'busy', message: 'основная ветка изменилась во время проверки', ids, left };
    const busyNow = fastMainBusyReason(mainRoot);
    if (busyNow) return { ok: false, reason: 'busy', message: busyNow, ids, left };
    for (const b of batch) {
      const tip = checkedTips.get(b.id)!;
      if (git(['rev-parse', '--verify', b.branch], mainRoot).stdout.trim() !== tip) {
        return { ok: false, reason: 'busy', message: 'ветка задачи изменилась во время проверки', ids, left };
      }
      const hold = baseHold(mainRoot, b.id, tip, head);
      if (hold) return { ok: false, reason: 'busy', message: hold, ids, left };
    }
  }
  recordMove(mainRoot, ids, head, cur);
  const reset = [...new Set(batch.flatMap((b) => resetOwned(mainRoot, b.owned, b.branch)))];
  const ff = gitPatient(['merge', '--ff-only', '--quiet', cur], mainRoot);
  if (ff.code !== 0) {
    const text = `${ff.stderr}\n${ff.stdout}`.trim();
    if (blockingFiles(text).length) return { ok: false, reason: 'dirty', message: text, ids, left };
    if (git(['rev-parse', '--verify', 'HEAD'], mainRoot).stdout.trim() !== head) return { ok: false, reason: 'busy', message: 'основная ветка ушла вперёд, пока шли проверки', ids, left };
    return { ok: false, reason: 'git', message: text, ids, left };
  }
  const what = batch.length === 1 ? `ветки ${batch[0].branch}` : `веток ${batch.map((b) => b.branch).join(', ')}`;
  const resolvedPaths = batch.flatMap((b) => {
    const sites = batchSessionSites.get(b.id);
    return sites?.length ? recordSessionResolutions(mainRoot, b.id, sites) : [];
  });
  const warnings = rebuildIndex(mainRoot, what, resolvedPaths);
  return { ok: true, ids, left, checked: run?.ran ?? [], ...(ownOnly && cfg.checks.length && o.checks !== false ? { ownOnly: true } : {}), reset, warnings };
}

/** The checks of `merge` the person has not allowed in the project on this PC (T-185, `trust.ts`). */
function untrustedChecks(mainRoot: string, checks: readonly string[]): ProjectCommand[] {
  return untrustedCommands(mainRoot, checks.map((command) => ({ kind: 'merge' as const, command })));
}

/** Paths changed between `head` and `to` (relative to the top of the work tree); null when git failed. */
function changedPaths(top: string, head: string, to: string): string[] | null {
  // Count both ends of a rename: moving code under .qed/ still removes code from the project.
  const r = git(['diff', '--no-renames', '--name-only', '-z', head, to, '--'], top);
  return r.code === 0 ? r.stdout.split('\0').filter(Boolean) : null;
}

/** Does `files` (`changedPaths`) touch only files of the project's `.qed/` (`prefix` — the project's folder from the top of the work tree)? */
function onlyQedFiles(files: readonly string[] | null, prefix: string): boolean {
  if (files === null) return false; // git does not say — the checks run
  return files.every((f) => f.startsWith(`${prefix}${QED_DIR}/`));
}

/**
 * Files the move brings (`diff`) that have uncommitted changes (or are untracked) in the main checkout, the
 * task's own QED files aside (their stale copies give way, `resetOwned`). Relative to the top of the work tree.
 */
function changedInMain(top: string, diff: readonly string[], ownedTop: string[]): string[] {
  const moving = new Set(diff);
  for (const p of ownedTop) moving.delete(p);
  if (!moving.size) return [];
  // porcelain v1: «XY path» or «XY old -> new», paths from the top of the work tree
  const dirty = git(['-c', 'core.quotePath=false', '--no-optional-locks', 'status', '--porcelain', '--untracked-files=all'], top)
    .stdout.split(/\r?\n/)
    .filter((l) => l.length > 3)
    .flatMap((l) => l.slice(3).split(' -> '))
    .map((p) => p.replace(/^"|"$/g, ''));
  return [...new Set(dirty.filter((p) => moving.has(p)))].sort();
}

/** QED's own written files, relative to the QED root: cards, records, write-ups, the log of work outside tasks. */
const QED_WRITTEN_DIRS = [`${QED_DIR}/${TASKS_DIR}/`, RECORDS_PREFIX, `${QED_DIR}/analysis/`];

/**
 * Is `file` (relative to the top of the work tree; `prefix` — the project's folder there) one of QED's own written
 * files? config.yaml is not: a person's, its changes in the main checkout are somebody's work. INDEX.md is rebuilt after
 * every merge and is always the task's own (`ownedPaths`).
 */
function qedWrittenTop(file: string, prefix: string): boolean {
  if (!file.startsWith(prefix)) return false;
  const rel = file.slice(prefix.length);
  return rel === LOG_REL || QED_WRITTEN_DIRS.some((d) => rel.startsWith(d));
}

/**
 * QED's own files (`qedWrittenTop`) the main checkout has uncommitted or untracked where the branches `tips` change
 * them — since they left the main branch — committed there, those paths only (T-204). They are QED's writes nobody
 * committed (a `qed drop` of an older QED, a write-up corrected in a chat of the main folder): taken for somebody's
 * work, they held a branch in the queue for hours. In git they are merged as any change, and a conflict in them goes
 * by rule (`mergeResult`). The task's own files (`ownedTop`) are not: their main copies are stale and give way
 * (`resetOwned`). Under the merge lock; a failure leaves them as they are — the move then names them, as before.
 */
function commitQedLeftovers(top: string, prefix: string, tips: string[], ownedTop: string[], what: string): void {
  const st = git(['-c', 'core.quotePath=false', '--no-optional-locks', 'status', '--porcelain', '--untracked-files=all'], top);
  if (st.code !== 0 || !st.stdout.trim()) return;
  const owned = new Set(ownedTop);
  const candidates = [
    ...new Set(
      st.stdout
        .split(/\r?\n/)
        .filter((l) => l.length > 3 && !l.startsWith('R') && !l.startsWith('C'))
        .map((l) => l.slice(3).replace(/^"|"$/g, '')),
    ),
  ].filter((f) => !owned.has(f) && (qedWrittenTop(f, prefix) || f === `${prefix}.gitignore`));
  if (!candidates.length) return;
  const changing = new Set<string>();
  for (const tip of tips) {
    const r = git(['-c', 'core.quotePath=false', 'diff', '--name-only', `HEAD...${tip}`], top);
    if (r.code === 0) for (const f of nonEmptyLines(r.stdout)) changing.add(f);
  }
  if (!changing.size) return;
  const files = candidates
    .filter((f) => changing.has(f) && (qedWrittenTop(f, prefix) || (f === `${prefix}.gitignore` && onlyQedIgnoreLines(top, f))))
    .sort();
  if (!files.length) return;
  const message = `QED: незакоммиченные файлы .qed/ основной папки — перед слиянием ${what}`;
  if (gitPatient(['--literal-pathspecs', 'add', '-A', '--', ...files], top).code !== 0) return;
  gitPatient(['--literal-pathspecs', 'commit', ...gitCommitOptions(), '--quiet', '-m', message, '--', ...files], top);
}

/** A line `qed init` writes into `.gitignore` (`ensureGitignore`): its comment, its paths, an empty line. */
function qedIgnoreLine(l: string): boolean {
  return !l.trim() || l.startsWith('# QED:') || (GITIGNORE_LINES as readonly string[]).includes(l);
}

/**
 * The uncommitted change of `.gitignore` (relative to the top of the work tree) is only the lines `qed init` added —
 * nothing removed, nobody's line: QED's own write (T-238). Untracked — every line is QED's.
 */
function onlyQedIgnoreLines(top: string, file: string): boolean {
  if (git(['ls-files', '--error-unmatch', '--', file], top).code !== 0) {
    const text = readOrNull(path.join(top, ...file.split('/')));
    return text !== null && text.split(/\r?\n/).every(qedIgnoreLine);
  }
  const d = git(['-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', '-U0', 'HEAD', '--', file], top);
  if (d.code !== 0) return false;
  const changed = d.stdout.split(/\r?\n/).filter((l) => /^[+-]/.test(l) && !/^(\+\+\+|---) /.test(l));
  return changed.length > 0 && changed.every((l) => l.startsWith('+') && qedIgnoreLine(l.slice(1).replace(/\r$/, '')));
}

/** `edited` of a dirty outcome: the newest mtime of `files` (relative to the top of the work tree); none readable — nothing. */
function editedOf(top: string, files: readonly string[]): { edited?: string } {
  let newest = 0;
  for (const f of files) {
    try {
      newest = Math.max(newest, fs.statSync(path.join(top, ...f.split('/'))).mtimeMs);
    } catch {
      /* removed meanwhile, or a path git quoted */
    }
  }
  return newest > 0 ? { edited: new Date(newest).toISOString() } : {};
}

/**
 * A conflicted QED file of another task merged with the main branch's side winning where both changed the same lines
 * (`git merge-file --ours`): the branch edited a snapshot of it, the main branch has the live copy. Gone on one side —
 * the main branch's (none — gone). git refuses — the main branch's copy as it is.
 */
function mainSideMerge(top: string, base: string | null, head: string, tip: string, file: string): TreeEntry | null {
  const ours = entryAt(top, head, file);
  const theirs = entryAt(top, tip, file);
  if (!ours || !theirs) return ours;
  const old = base ? entryAt(top, base, file) : null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-side-'));
  try {
    const put = (name: string, e: TreeEntry | null): string => {
      const p = path.join(dir, name);
      fs.writeFileSync(p, e ? catBlob(top, e.oid) : '', 'utf8');
      return p;
    };
    const r = git(['merge-file', '-p', '--ours', '-L', 'main', '-L', 'base', '-L', 'branch', put('ours', ours), put('base', old), put('theirs', theirs)], top);
    // exit code: the number of conflicts left (none with --ours); negative / above 127 — git refused
    if (r.code < 0 || r.code > 127) return ours;
    return { mode: ours.mode, oid: hashText(top, file, r.stdout) };
  } catch {
    return ours;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

type MadeResult = { ok: true; commit: string; mode: 'ff' | 'no-ff' } | { ok: false; reason: 'conflict' | 'git'; files: string[]; message: string };

/**
 * The commit main is to move to: `tip` when it already holds `head` (and no merge commit is asked for), else a merge
 * commit of `merge-tree`'s result. A conflict limited to the task's own QED files takes the branch's copy, one in
 * `.qed/log.md` keeps both sides' lines; the card goes in without its merge flag («ветка не влита» and the like, which
 * a `git add -A` in the worktree may have committed). Any other conflict — the files, nothing made.
 */
function mergeResult(top: string, prefix: string, head: string, tip: string, owned: string[], message: string, mergeCommit: boolean): MadeResult {
  if (!mergeCommit && isAncestor(top, head, tip)) return { ok: true, commit: tip, mode: 'ff' };
  const mt = mergeTree(top, head, tip);
  if (mt.error) return { ok: false, reason: 'git', files: [], message: mt.error };
  const ownedTop = new Set(owned.map((p) => `${prefix}${p}`));
  const logTop = `${prefix}${LOG_REL}`;
  // another task's card, record or write-up: the main branch's copy is the live one — its side wins where both changed
  // the same lines, the branch's other changes stay (T-204)
  const mainSide = new Set(mt.conflicts.filter((p) => !ownedTop.has(p) && p !== logTop && qedWrittenTop(p, prefix)));
  const foreign = mt.conflicts.filter((p) => !ownedTop.has(p) && p !== logTop && !mainSide.has(p));
  if (foreign.length) return { ok: false, reason: 'conflict', files: foreign, message: `конфликт: ${foreign.join(', ')}` };
  try {
    const tree = settledTree(top, mt.tree, head, tip, mt.conflicts, logTop, owned[0] ? `${prefix}${owned[0]}` : null, mainSide);
    const commit = checkedMergeCommit(top, tree, head, tip, message);
    return { ok: true, commit, mode: 'no-ff' };
  } catch (e) {
    return { ok: false, reason: 'git', files: [], message: errorText(e) };
  }
}

interface TreeEntry {
  mode: string;
  oid: string;
}

function entryAt(top: string, rev: string, file: string): TreeEntry | null {
  const line = git(['ls-tree', '-z', rev, '--', file], top).stdout.split('\0')[0] ?? '';
  const m = /^(\d+) \w+ ([0-9a-f]+)\t/.exec(line);
  return m ? { mode: m[1], oid: m[2] } : null;
}

function catBlob(top: string, oid: string): string {
  const r = git(['cat-file', 'blob', oid], top);
  if (r.code !== 0) throw new GitError(['cat-file', 'blob', oid], r);
  return r.stdout;
}

/** Writes `text` into git's object store as the blob of `file` (its attributes apply) — its id. */
function hashText(top: string, file: string, text: string): string {
  const tmp = path.join(os.tmpdir(), `qed-blob-${process.pid}-${Math.random().toString(36).slice(2)}`);
  fs.writeFileSync(tmp, text, 'utf8');
  try {
    return gitOk(['hash-object', '-w', `--path=${file}`, tmp], top);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** `.qed/log.md` of both sides: ours first, each line once. */
function joinedLog(a: string | null, b: string | null): string {
  const lines: string[] = [];
  for (const l of [...(a ?? '').split(/\r?\n/), ...(b ?? '').split(/\r?\n/)]) if (l.trim() && !lines.includes(l)) lines.push(l);
  return `${lines.join('\n')}\n`;
}

/** `tree` with the conflicts of QED's own files settled and the card's merge flag off; the same tree when nothing changes. */
function settledTree(top: string, tree: string, head: string, tip: string, conflicts: string[], logTop: string, cardTop: string | null, mainSide: ReadonlySet<string> = new Set()): string {
  const edits = new Map<string, TreeEntry | null>();
  let base: string | null | undefined;
  for (const file of conflicts) {
    if (mainSide.has(file)) {
      base ??= mergeBase(top, head, tip);
      edits.set(file, mainSideMerge(top, base, head, tip, file));
    } else if (file === logTop) {
      const side = (rev: string) => {
        const e = entryAt(top, rev, file);
        return e ? catBlob(top, e.oid) : null;
      };
      edits.set(file, { mode: '100644', oid: hashText(top, file, joinedLog(side(head), side(tip))) });
    } else edits.set(file, entryAt(top, tip, file)); // the task's own file: the branch's copy (none — gone on the branch)
  }
  if (cardTop) {
    const e = edits.has(cardTop) ? edits.get(cardTop)! : entryAt(top, tree, cardTop);
    if (e) {
      try {
        const card = parseTaskText(catBlob(top, e.oid).replace(/\r\n/g, '\n'));
        // the branch's copy won the conflict: the notes the main copy got meanwhile (the link search's) stay (T-238)
        const body = conflicts.includes(cardTop) ? withNotesOf(card.body, mainCardBody(top, head, cardTop)) : card.body;
        if (card.merge !== 'none' || body !== card.body) edits.set(cardTop, { mode: e.mode, oid: hashText(top, cardTop, serializeTask({ ...card, body, merge: 'none' })) });
      } catch {
        /* a card that does not read goes in as it is */
      }
    }
  }
  if (!edits.size) return tree;
  const index = path.join(os.tmpdir(), `qed-merge-index-${process.pid}-${Math.random().toString(36).slice(2)}`);
  const env = { GIT_INDEX_FILE: index };
  const run = (args: string[]) => {
    const r = git(args, top, { env });
    if (r.code !== 0) throw new GitError(args, r);
    return r.stdout.trim();
  };
  try {
    run(['read-tree', tree]);
    for (const [file, e] of edits) {
      if (e) run(['update-index', '--add', '--cacheinfo', `${e.mode},${e.oid},${file}`]);
      else run(['update-index', '--force-remove', '--', file]);
    }
    return run(['write-tree']);
  } finally {
    fs.rmSync(index, { force: true });
    fs.rmSync(`${index}.lock`, { force: true });
  }
}

/** The body of the card `file` at `rev` ('' — none there, or it does not read). */
function mainCardBody(top: string, rev: string, file: string): string {
  const e = entryAt(top, rev, file);
  if (!e) return '';
  try {
    return parseTaskText(catBlob(top, e.oid).replace(/\r\n/g, '\n')).body;
  } catch {
    return '';
  }
}

/** Files of a checkout still in conflict, relative to its QED root. */
function unmergedIn(root: string): string[] {
  return nonEmptyLines(git(['-c', 'core.quotePath=false', 'diff', '--name-only', '--relative', '--diff-filter=U'], root).stdout);
}

export interface MainIntoTask {
  /** the main branch is in the task's branch now: merged and committed (nothing in conflict, or only QED's own files) */
  committed: boolean;
  /** files left in conflict for the task's session; [] — none */
  conflicts: string[];
  /** git refused to start: its words */
  error?: string;
}

/**
 * The main branch merged into the task's worktree (T-117): what keeps the branch out of main — a conflict, or checks
 * that fail on the result — is resolved there by the task's session. QED's own files are settled by rule: the task's
 * card and records — the branch's, `.qed/log.md` — both sides' lines, INDEX.md and everything else under `.qed/` —
 * the main branch's. Merged with nothing left — committed; otherwise the merge stays open with its conflicts for the
 * session. A merge already open there is left as it is.
 */
export function mergeMainInto(wt: string, mainRoot: string, taskId: string, recordIds: string[]): MainIntoTask {
  if (hasRef(wt, 'MERGE_HEAD')) return { committed: false, conflicts: unmergedIn(wt) };
  const main = git(['rev-parse', '--verify', 'HEAD'], mainRoot).stdout.trim();
  if (!main) return { committed: false, conflicts: [], error: 'у основной ветки нет коммита' };
  if (isAncestor(wt, main, 'HEAD')) return { committed: false, conflicts: [] };
  const own = new Set([`${QED_DIR}/${TASKS_DIR}/${taskId}.md`, ...recordIds.map((id) => `${RECORDS_PREFIX}${id}.md`)]);
  commitOwnLeft(wt, taskId, [...own]);
  const name = git(['symbolic-ref', '-q', '--short', 'HEAD'], mainRoot).stdout.trim() || 'основной ветки';
  const r = gitPatient(['merge', '--no-ff', '--no-edit', '-m', `Слияние ${name} в qed/${taskId}: проверка перед вливанием`, main], wt);
  if (!hasRef(wt, 'MERGE_HEAD')) return r.code === 0 ? { committed: true, conflicts: [] } : { committed: false, conflicts: [], error: `${r.stderr}\n${r.stdout}`.trim() };
  const cardRel = `${QED_DIR}/${TASKS_DIR}/${taskId}.md`;
  for (const p of unmergedIn(wt)) {
    if (!p.startsWith(`${QED_DIR}/`)) continue;
    if (p === LOG_REL) {
      joinLogSides(wt);
      continue;
    }
    // the main side of the card before the branch's wins: its notes (the link search's) are kept (T-238)
    const theirs = p === cardRel ? git(['show', `:3:./${p}`], wt) : null;
    if (git(['checkout', own.has(p) ? '--ours' : '--theirs', '--', p], wt).code === 0) {
      if (theirs?.code === 0) keepMainNotes(path.join(wt, ...p.split('/')), theirs.stdout);
      gitOkPatient(['add', '--', p], wt);
    } else gitOkPatient(['rm', '-q', '--', p], wt); // gone on that side
  }
  const left = unmergedIn(wt);
  if (left.length) return { committed: false, conflicts: left };
  gitOkPatient(['commit', ...gitCommitOptions(), '--quiet', '--no-edit'], wt);
  return { committed: true, conflicts: [] };
}

/** The card file (the branch's copy) gets the notes of `mainText` it lacks; a card that does not read stays as it is. */
function keepMainNotes(file: string, mainText: string): void {
  try {
    const card = parseTaskText(fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n'));
    const body = withNotesOf(card.body, parseTaskText(mainText.replace(/\r\n/g, '\n')).body);
    if (body !== card.body) writeFileAtomic(file, serializeTask({ ...card, body }));
  } catch {
    /* the branch's copy as it is */
  }
}

/** The commit message of the task's own QED files committed in its worktree before the main branch is merged there. */
export function ownLeftMessage(taskId: string): string {
  return `${taskId}: карточка задачи перед слиянием основной ветки`;
}

/**
 * The task's own QED files left uncommitted in its worktree — the merge flag QED writes into the card after a closing
 * (`setWorktreeFlag`), the card's session list — committed on the branch: git refuses to merge the main branch over
 * them («Your local changes … would be overwritten by merge») once the main branch changed the same card, and the
 * branch stayed «не влита» for ten days with nobody told (T-213, T-238). They are the branch's own files: its copy wins
 * a conflict in them anyway, and the card goes into main without the flag (`settledTree`).
 */
function commitOwnLeft(wt: string, taskId: string, own: string[]): void {
  const status = git(['-c', 'core.quotePath=false', '--no-optional-locks', 'status', '--porcelain', '--untracked-files=all', '--', ...own], wt).stdout;
  // porcelain v1: «XY path» — the status takes the first two columns, so the line must not be trimmed
  const dirty = new Set(
    status
      .split(/\r?\n/)
      .filter((l) => l.length > 3)
      .map((l) => l.slice(3).replace(/^"|"$/g, '')),
  );
  const files = own.filter((p) => dirty.has(p));
  if (!files.length) return;
  if (gitPatient(['--literal-pathspecs', 'add', '-A', '--', ...files], wt).code !== 0) return;
  gitPatient(['--literal-pathspecs', 'commit', ...gitCommitOptions(), '--quiet', '-m', ownLeftMessage(taskId), '--', ...files], wt);
}

/** `git merge --abort` that waits for the index lock and makes sure main is out of the merge. */
function abortMerge(mainRoot: string): void {
  gitPatient(['merge', '--abort'], mainRoot);
  if (hasRef(mainRoot, 'MERGE_HEAD')) throw new Error('основная папка осталась посреди слияния — отмени его там: git merge --abort');
}

/** `.qed/log.md` in conflict: the lines of both sides, ours first, each once, then staged. */
function joinLogSides(mainRoot: string): void {
  const side = (n: 2 | 3) => {
    const r = git(['show', `:${n}:./${LOG_REL}`], mainRoot);
    return r.code === 0 ? r.stdout.split(/\r?\n/) : [];
  };
  const lines: string[] = [];
  for (const l of [...side(2), ...side(3)]) if (l.trim() && !lines.includes(l)) lines.push(l);
  fs.writeFileSync(path.join(mainRoot, ...LOG_REL.split('/')), `${lines.join('\n')}\n`, 'utf8');
  gitOkPatient(['add', '--', LOG_REL], mainRoot);
}

/**
 * INDEX.md after a merge commit: both sides added records, the merged file is rebuilt from them and committed on its
 * own (outside the merge, so the merge itself stays short), with the «Пересмотрено» it wrote into older records.
 * `what` — «ветки qed/T-001» / «веток qed/T-001, qed/T-002» for the commit's message. A failure is a warning: the
 * merge is in already.
 */
function commitResolvedPaths(mainRoot: string, id: string, paths: string[]): string[] {
  if (!paths.length) return [];
  try {
    if (!git(['--no-optional-locks', 'status', '--porcelain', '--', ...paths], mainRoot).stdout.trim()) return [];
    gitOkPatient(['commit', ...gitCommitOptions(), '--quiet', '-m', `${id}: сведённые участки в записи решения`, '--', ...paths], mainRoot);
    return [];
  } catch (e) {
    return [`сведённые участки не записаны в коммит: ${shortText(errorText(e))}`];
  }
}

function rebuildIndex(mainRoot: string, what: string, extraPaths: string[] = []): string[] {
  try {
    const paths = [...new Set([INDEX_REL, ...writeIndex(mainRoot).revised, ...extraPaths])];
    if (!git(['--no-optional-locks', 'status', '--porcelain', '--', ...paths], mainRoot).stdout.trim()) return [];
    gitOkPatient(['commit', ...gitCommitOptions(), '--quiet', '-m', `INDEX.md после слияния ${what}`, '--', ...paths], mainRoot);
    return [];
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    const why =
      e instanceof SchemaError && e.file
        ? `запись ${path.relative(mainRoot, e.file).replace(/\\/g, '/')} не читается`
        : e instanceof GitError
          ? `git отказал: ${(e.result.stderr || e.result.stdout).trim().split(/\r?\n/)[0] ?? ''}`
          : code
            ? `файл занят или недоступен (${code})`
            : shortText((e as Error).message);
    return [`INDEX.md не пересобран: ${why} (повторить — qed index)`];
  }
}

function shortText(s: string): string {
  const first = s.trim().split(/\r?\n/)[0] ?? '';
  return first.length > 100 ? `${first.slice(0, 99)}…` : first;
}

const LIVE_STATES = new Set<SessionFile['state']>(['starting', 'running', 'waiting', 'background', 'limit', 'needs_input']);
/** A session file without a pid (a `claude` started by hand) counts as live this long after its last event. */
const NO_PID_LIVE_MS = 12 * 3600_000;

/** The session of this file still works: a live state, and its process alive (no pid — an event in the last 12 h). */
export function sessionLive(s: SessionFile, now = Date.now()): boolean {
  if (!LIVE_STATES.has(s.state)) return false;
  if (typeof s.pid === 'number') return pidAlive(s.pid);
  const at = Date.parse(s.updated);
  return Number.isFinite(at) && now - at < NO_PID_LIVE_MS;
}

/**
 * A live session (by its file in `<wt>/.qed/sessions/`) works in this worktree. Its terminal keeps the folder: on
 * Windows `git worktree remove` would delete the files under it, and the session would go on inside the main repo.
 */
export function heldBySession(wt: string): boolean {
  const now = Date.now();
  return listSessions(wt).some((s) => sessionLive(s, now));
}

/** The card differs from its committed version only in service fields: the session list, its time stamp, the merge flag. */
function cardChangedOnlyInSessions(wt: string, taskId: string): boolean {
  const committed = blobAt(wt, 'HEAD', `${QED_DIR}/${TASKS_DIR}/${taskId}.md`);
  if (committed === null) return false;
  try {
    // service fields: the session list (with its time stamp) and the «ветка не влита» flag QED itself sets there
    const strip = (t: Task) => JSON.stringify({ ...t, sessions: [], updated: '', path: '', merge: 'none' });
    const lf = (t: string) => t.replace(/\r\n/g, '\n'); // core.autocrlf=true writes the working copy with CRLF
    return strip(parseTaskText(lf(committed))) === strip(parseTaskText(lf(fs.readFileSync(path.join(wt, QED_DIR, TASKS_DIR, `${taskId}.md`), 'utf8'))));
  } catch {
    return false;
  }
}

/** Paths with uncommitted changes in a worktree; the task's own card counts unless only its session list changed. */
export function workLeftIn(wt: string, taskId: string): string[] {
  const card = `${QED_DIR}/${TASKS_DIR}/${taskId}.md`;
  const out = git(['-c', 'core.quotePath=false', '--no-optional-locks', 'status', '--porcelain', '--untracked-files=all'], wt).stdout;
  // porcelain v1: «XY path» — the status takes the first two columns, so the line must not be trimmed
  const paths = out
    .split(/\r?\n/)
    .filter((l) => l.length > 3)
    .map((l) => l.slice(3).replace(/^"|"$/g, ''));
  return paths.filter((p) => p !== card || !cardChangedOnlyInSessions(wt, taskId));
}

function realPath(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

/** A QED task worktree: `<main>/.qed/wt/T-NNN` (compared by real paths: a project opened through a junction). */
export function isTaskWorktree(mainRoot: string, wt: string): boolean {
  return TASK_ID_RE.test(path.basename(wt)) && samePath(realPath(path.dirname(path.resolve(wt))), realPath(worktreesDir(mainRoot)));
}

/**
 * Removes a worktree and its branch; true when the worktree is gone. `leftover` — its folder stayed with the files some
 * process holds (Windows): git and QED do nothing there (`isLeftoverWorktree`), the next sweep deletes it once let go.
 */
export function removeWorktree(
  mainRoot: string,
  wt: string,
  branch: string | null,
  force: boolean,
): { removed: boolean; branchDeleted: boolean; leftover?: boolean; error?: unknown } {
  if (!isTaskWorktree(mainRoot, wt)) return { removed: false, branchDeleted: false, error: new Error('не рабочая копия задачи QED') };
  guardWorktreesDir(mainRoot);
  // a junction `node_modules` → the main checkout's: git on Windows would delete the main checkout's packages (T-159)
  const links = unlinkWorktreeLinks(wt);
  if (links.length) return { removed: false, branchDeleted: false, error: new Error(`ссылку ${path.relative(wt, links[0]) || links[0]} снять не удалось — git удалил бы то, на что она указывает`) };
  const r = git(['worktree', 'remove', ...(force ? ['--force'] : []), wt], mainRoot);
  // Windows: a folder that is some process's cwd loses its files and its registration, the folder itself stays
  const target = realPath(wt);
  const removed = r.code === 0 || !worktreeList(mainRoot).some((w) => samePath(realPath(w.path), target));
  if (!removed) return { removed: false, branchDeleted: false, error: new GitError(['worktree', 'remove', wt], r) };
  if (r.code !== 0) {
    try {
      fs.rmSync(wt, { recursive: true, force: true });
    } catch {
      /* held: what is left goes with the next sweep */
    }
  }
  const leftover = hasEntries(wt);
  if (!branch) return { removed: true, branchDeleted: false, leftover };
  try {
    branchDelete(mainRoot, branch);
    return { removed: true, branchDeleted: true, leftover };
  } catch (e) {
    return { removed: true, branchDeleted: false, leftover, error: e };
  }
}

function hasEntries(dir: string): boolean {
  try {
    return fs.readdirSync(dir).length > 0;
  } catch {
    return false;
  }
}

/** The fixed text of the commit that keeps a dropped task's uncommitted work on its branch before its worktree goes. */
export function droppedWorkMessage(taskId: string): string {
  return `${taskId}: незакоммиченные правки отменённой задачи`;
}

/**
 * The worktree of a dropped task (T-116), when no live session works there and git is in no operation in it: its
 * uncommitted work (`.qed/` aside) is committed on its branch, the card — live only there — goes to the main checkout,
 * the worktree is removed. Its branch stays unless it is merged (`branch -d`): back in the queue, the task starts
 * from it again. Returns true when the worktree is gone.
 */
function sweepDropped(mainRoot: string, wt: string, taskId: string, branch: string): boolean {
  if (heldBySession(wt) || mainBusyReason(wt, { in: 'в рабочей копии', is: 'рабочая копия' })) return false;
  const card = fs.readFileSync(taskPath(wt, taskId), 'utf8');
  const code = workLeftIn(wt, taskId).filter((p) => !p.startsWith(`${QED_DIR}/`));
  if (code.length) commit(wt, droppedWorkMessage(taskId), undefined, { exclude: [QED_DIR] });
  writeFileAtomic(taskPath(mainRoot, taskId), card);
  return removeWorktree(mainRoot, wt, branch, true).removed;
}

/**
 * Removes worktrees no longer needed: of a closed task — `done` in its worktree, the branch merged into the main
 * checkout, nothing left uncommitted there (but the card's session list) and no live session there (`branch -d`
 * refuses an unmerged branch anyway); of a dropped task — `sweepDropped`. Then the leftovers of removed worktrees
 * (`removeLeftoverWorktreeDirs`). Returns the task ids whose worktrees were removed.
 */
export function sweepMergedWorktrees(mainRoot: string): string[] {
  const removed: string[] = [];
  let hasTaskDirs = false;
  try {
    hasTaskDirs = fs.readdirSync(worktreesDir(mainRoot)).some((name) => TASK_ID_RE.test(name));
  } catch {
    hasTaskDirs = false;
  }
  if (hasTaskDirs) {
    for (const w of worktreeList(mainRoot)) {
      const id = path.basename(w.path);
      if (!isTaskWorktree(mainRoot, w.path) || w.branch !== `qed/${id}`) continue;
      try {
        const status = readTask(w.path, id).status;
        if (status === 'dropped') {
          if (sweepDropped(mainRoot, w.path, id, w.branch)) removed.push(id);
          continue;
        }
        if (status !== 'done') continue;
        if (!isAncestor(mainRoot, w.branch, 'HEAD') || workLeftIn(w.path, id).length || heldBySession(w.path)) continue;
        if (removeWorktree(mainRoot, w.path, w.branch, true).removed) removed.push(id);
      } catch {
        /* a broken worktree stays as it is */
      }
    }
  }
  removeLeftoverWorktreeDirs(mainRoot);
  return removed;
}
