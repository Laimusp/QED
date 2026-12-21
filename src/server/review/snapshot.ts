/**
 * Second opinion (T-072): the copy of the task's files the models read — files without git (D-2026-10-26-T070).
 *
 * A copy of the task checkout's index → `GIT_INDEX_FILE=<copy> git add -A` (uncommitted and new files too, ignored ones
 * not) → `git write-tree` (the snapshot's hash: the models' lines are by it, and `git show <hash>:<path>` reads a file of
 * it later) → `git checkout-index -a -f --prefix=<folder>/`. The checkout's own index, HEAD, branches and stash are never
 * touched: the copy is the only index written. The folder is `%TEMP%\qed-review\<16 hex of the project path>\T-NNN\` —
 * one per task: Codex records every new folder it runs in as trusted in its own config.toml, so rounds reuse it; the next
 * round or review replaces it, and the folders of closed tasks go with the next review of their project.
 *
 * The snapshot is taken where the task's code is by git (`reviewSource`, T-115): its worktree — even one without `.qed/`
 * made by hand —, else its branch, else the main checkout. The diff the models get is from where the task's branch
 * forked from the main branch (merge-base) to the snapshot, without `.qed/**` (cards, records), lock files, builds and
 * minified files. A task working in the main checkout itself (`parallel: shared`, or no worktree was possible) diffs
 * from the folder's files at its start (`qed start` records them): what lay uncommitted there before it is not its
 * diff; without that record — from HEAD, and the models are told other work may be in.
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { programPath } from '../../shared/exe.js';
import { GitError, currentTree, git, mergeBase, type TaskCheckout } from '../../shared/git.js';
import { readTask, readTaskStart, taskCodeOf, taskExists } from '../../shared/store.js';

/** `git add -A` of a big project with many new files may take a while; nothing else here is long. */
const GIT_LONG_MS = 5 * 60_000;
/** A snapshot of a task nobody looked at for this long goes with the next review of its project. */
export const SNAPSHOT_MAX_AGE_MS = 14 * 24 * 3600_000;
/** Paths left out of the models' diff (git pathspec, glob): the cards and records, lock files, builds, minified code. */
export const DIFF_EXCLUDE = [
  '.qed/**',
  '**/package-lock.json',
  '**/npm-shrinkwrap.json',
  '**/yarn.lock',
  '**/pnpm-lock.yaml',
  '**/bun.lockb',
  '**/Cargo.lock',
  '**/poetry.lock',
  '**/composer.lock',
  '**/Gemfile.lock',
  '**/go.sum',
  'dist/**',
  '**/*.min.js',
  '**/*.min.css',
  '**/*.map',
];
/** The same in words for the task the models read. */
export const DIFF_EXCLUDE_WORDS = '.qed/** (карточки и записи), lock-файлы, dist/**, *.min.*, *.map';

export function projectKey(mainRoot: string): string {
  const r = path.resolve(mainRoot);
  return createHash('sha256')
    .update(process.platform === 'win32' ? r.toLowerCase() : r, 'utf8')
    .digest('hex')
    .slice(0, 16);
}

/** `%TEMP%\qed-review\<project>` — the snapshots of the project's tasks. */
export function snapshotsDir(mainRoot: string): string {
  return path.join(os.tmpdir(), 'qed-review', projectKey(mainRoot));
}

/** `%TEMP%\qed-review\<project>\T-NNN` — the task's snapshot (the models' working folder). */
export function snapshotDir(mainRoot: string, taskId: string): string {
  return path.join(snapshotsDir(mainRoot), taskId);
}

/** `%TEMP%\qed-review\<project>\T-NNN.out` — what the programs write besides the snapshot (Codex's last message). */
export function outDir(mainRoot: string, taskId: string): string {
  return path.join(snapshotsDir(mainRoot), `${taskId}.out`);
}

export interface Snapshot {
  /** the tree hash of the copy of the index after `git add -A` */
  tree: string;
  dir: string;
}

export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

function gitIn(args: string[], cwd: string, env?: NodeJS.ProcessEnv, timeoutMs = 60_000) {
  return git(['-c', 'core.quotepath=off', ...args], cwd, { env, timeoutMs });
}

function must(r: { code: number; stdout: string; stderr: string }, what: string): string {
  if (r.code !== 0) throw new SnapshotError(`${what}: ${(r.stderr || r.stdout).trim().split(/\r?\n/).pop() ?? `код выхода ${r.code}`}`);
  return r.stdout.trim();
}

/**
 * The task's files as they are now (committed, uncommitted, new — not ignored) into `dir`, which is made anew. The
 * checkout `taskRoot` keeps its index, HEAD and status: only a copy of the index is written.
 */
export function takeSnapshot(taskRoot: string, dir: string): Snapshot {
  const tree = treeOf(taskRoot);
  exportTree(taskRoot, tree, dir);
  return { tree, dir };
}

function treeOf(cwd: string): string {
  try {
    return currentTree(cwd, { timeoutMs: GIT_LONG_MS });
  } catch (e) {
    const why = e instanceof GitError ? (e.result.stderr || e.result.stdout).trim().split(/\r?\n/).pop() : (e as Error).message;
    throw new SnapshotError(`git add -A в копию индекса не прошёл: ${why || 'причина не названа'}`);
  }
}

/** The files of `tree` (of the repo of `cwd`) into `dir`, made anew, through a throwaway index: nothing else is touched. */
export function exportTree(cwd: string, tree: string, dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const copy = `${dir}.index-${process.pid}`;
  const env = { GIT_INDEX_FILE: copy };
  try {
    fs.rmSync(copy, { force: true });
    must(gitIn(['read-tree', tree], cwd, env), 'git read-tree снимка не прошёл');
    // T-279 K3: never export `.claude/` (hooks, settings, permissions, local commands) into the review working folder
    const listed = gitIn(['ls-files', '-z'], cwd, env);
    if (listed.code === 0 && listed.stdout) {
      const strip = listed.stdout.split('\0').filter((p) => p && /(?:^|\/)\.claude(?:\/|$)/i.test(p));
      if (strip.length) {
        const rm = spawnSync(programPath('git'), ['update-index', '--force-remove', '-z', '--stdin'], {
          cwd,
          env: { ...process.env, ...env },
          input: `${strip.join('\0')}\0`,
          encoding: 'utf8',
          windowsHide: true,
          timeout: 60_000,
        });
        if (rm.status !== 0) {
          throw new SnapshotError(`не удалось исключить .claude из снимка: ${(rm.stderr || rm.stdout || '').trim() || `код выхода ${rm.status}`}`);
        }
      }
    }
    const prefix = `${dir.replace(/\\/g, '/').replace(/\/+$/, '')}/`;
    must(gitIn(['checkout-index', '-a', '-f', `--prefix=${prefix}`], cwd, env, GIT_LONG_MS), 'файлы снимка не выгружены');
    fs.rmSync(path.join(dir, '.claude'), { recursive: true, force: true });
  } finally {
    for (const f of [copy, `${copy}.lock`]) fs.rmSync(f, { force: true });
  }
}

/** The empty tree of this repo's hash kind (a task without commits diffs from it). */
function emptyTree(cwd: string): string {
  const r = spawnSync(programPath('git'), ['hash-object', '-t', 'tree', '--stdin'], { cwd, input: '', encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  const h = String(r.stdout ?? '').trim();
  return r.status === 0 && h ? h : '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
}

function headOf(cwd: string): string | null {
  const r = gitIn(['rev-parse', '--verify', '--quiet', 'HEAD'], cwd);
  const h = r.stdout.trim();
  return r.code === 0 && h ? h : null;
}

/**
 * Where the task's changes start: in its own worktree — the merge-base of its branch with the main checkout's branch
 * (its committed work counts too); in the main checkout (`parallel: shared`) — HEAD; no commits — the empty tree.
 */
export function reviewBase(taskRoot: string, mainRoot: string): string {
  const head = headOf(taskRoot);
  if (!head) return emptyTree(taskRoot);
  if (samePath(taskRoot, mainRoot)) return head;
  const branch = mainBranchOf(mainRoot);
  return (branch && mergeBase(taskRoot, branch, 'HEAD')) || head;
}

/**
 * What the second opinion diffs (T-115), by where the task's code is (`taskCodeOf`, by git — not by `.qed/` in a folder):
 * - worktree — its files as they are now (its commits and what is not committed yet) from the fork point of its branch;
 * - branch — the tip of `qed/T-NNN` without a worktree, from the fork point;
 * - start — the main checkout as it is now from its files at the task's start (`readTaskStart`): what lay there before
 *   the task is not in the diff;
 * - head — the main checkout from HEAD: the start was not recorded (a task started before T-115), other work may be in.
 */
export type ReviewSourceKind = 'worktree' | 'branch' | 'start' | 'head';

export interface ReviewSource {
  kind: ReviewSourceKind;
  /** git runs here: the task's worktree, else the main checkout */
  cwd: string;
  tree: string;
  /** a commit — or the tree of the start (kind start) */
  base: string;
  /** the task's branch (worktree, branch) */
  branch?: string;
}

export function reviewSource(mainRoot: string, taskId: string, code: TaskCheckout = taskCodeOf(mainRoot, taskId)): ReviewSource {
  const mainBranch = mainBranchOf(mainRoot);
  if (code.kind === 'worktree') {
    const tree = treeOf(code.dir);
    return { kind: 'worktree', cwd: code.dir, tree, base: reviewBase(code.dir, mainRoot), ...(code.branch ? { branch: code.branch } : {}) };
  }
  if (code.kind === 'branch') {
    const tree = must(gitIn(['rev-parse', '--verify', `${code.tip}^{tree}`], mainRoot), `git не прочитал ветку ${code.branch}`);
    return { kind: 'branch', cwd: mainRoot, tree, base: (mainBranch && mergeBase(mainRoot, mainBranch, code.tip)) || code.tip, branch: code.branch };
  }
  const tree = treeOf(mainRoot);
  const start = readTaskStart(mainRoot, taskId);
  if (start && gitIn(['cat-file', '-e', `${start.tree}^{tree}`], mainRoot).code === 0) return { kind: 'start', cwd: mainRoot, tree, base: start.tree };
  return { kind: 'head', cwd: mainRoot, tree, base: headOf(mainRoot) ?? emptyTree(mainRoot) };
}

/** The name of the main checkout's branch ('' — detached or unknown). */
export function mainBranchOf(mainRoot: string): string {
  const b = gitIn(['rev-parse', '--abbrev-ref', 'HEAD'], mainRoot).stdout.trim();
  return b && b !== 'HEAD' ? b : '';
}

const diffSpec = () => ['--', '.', ...DIFF_EXCLUDE.map((p) => `:(exclude,glob)${p}`)];

/** `git diff <base> <tree>` without the noise (DIFF_EXCLUDE), with renames; '' — no changes. */
export function snapshotDiff(taskRoot: string, base: string, tree: string): string {
  return must(gitIn(['diff', '--no-color', '--no-ext-diff', '-M', base, tree, ...diffSpec()], taskRoot, undefined, GIT_LONG_MS), 'git diff снимка не прошёл');
}

/** `git diff --stat` of the same range: the files and their line counts. */
export function snapshotStat(taskRoot: string, base: string, tree: string): string {
  return must(gitIn(['diff', '--no-color', '--stat=200', '-M', base, tree, ...diffSpec()], taskRoot, undefined, GIT_LONG_MS), 'git diff --stat снимка не прошёл');
}

/**
 * What a model must never change, as one hash: the task checkout's `git status` (without `.qed/`, which QED itself
 * writes during the review), and in the main checkout its status, the stash and the list of branches. Taken before the
 * models run and after each: another value — files of the project changed meanwhile (a model, or the person working on).
 */
export function projectSignature(taskRoot: string, mainRoot: string): string {
  const parts: string[] = [];
  const status = (cwd: string) => gitIn(['status', '--porcelain=v1', '--untracked-files=all', '--', '.', ':(exclude,glob).qed/**'], cwd).stdout;
  parts.push(status(taskRoot));
  if (!samePath(taskRoot, mainRoot)) parts.push(status(mainRoot));
  parts.push(gitIn(['stash', 'list', '--format=%H'], mainRoot).stdout);
  parts.push(gitIn(['for-each-ref', '--format=%(refname)', 'refs/heads'], mainRoot).stdout);
  return createHash('sha256').update(parts.join('\u0000'), 'utf8').digest('hex');
}

/**
 * Snapshots of the project nobody needs any more: of a task that is closed or dropped (or gone), or untouched for
 * SNAPSHOT_MAX_AGE_MS. `keep` — the task reviewed now. Never throws: a folder still held stays for the next time.
 */
export function sweepSnapshots(mainRoot: string, keep: string, statusOf: (taskId: string) => string | null = (id) => taskStatus(mainRoot, id)): string[] {
  const dir = snapshotsDir(mainRoot);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const removed: string[] = [];
  const now = Date.now();
  for (const name of names) {
    const m = /^(T-\d{3,})(\.out)?$/.exec(name);
    if (!m || m[1] === keep) continue;
    const full = path.join(dir, name);
    let old = false;
    try {
      old = now - fs.statSync(full).mtimeMs > SNAPSHOT_MAX_AGE_MS;
    } catch {
      continue;
    }
    const st = statusOf(m[1]);
    if (!old && st !== null && st !== 'done' && st !== 'dropped') continue;
    try {
      fs.rmSync(full, { recursive: true, force: true });
      removed.push(name);
    } catch {
      /* held by a process — next time */
    }
  }
  return removed;
}

function taskStatus(mainRoot: string, id: string): string | null {
  try {
    return taskExists(mainRoot, id) ? readTask(mainRoot, id).status : null;
  } catch {
    return null;
  }
}

export function samePath(a: string, b: string): boolean {
  const na = path.resolve(a);
  const nb = path.resolve(b);
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}
