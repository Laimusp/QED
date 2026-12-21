/**
 * Thin synchronous git wrapper (spawnSync, utf8, windowsHide). Shared by core/context/server.
 */
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { programPath } from './exe.js';
import { readSettings } from './settings.js';

/** Hooks are part of the project's checks. Only the local board owner can opt out. */
export function gitCommitOptions(): string[] {
  return readSettings().git_skip_hooks === true ? ['--no-verify'] : [];
}

/**
 * Build a two-parent commit without touching the main index. When a project has commit hooks,
 * give Git the actual result tree in an isolated checkout and let git commit enforce its rules.
 * Pin core.hooksPath to the opened checkout so a branch cannot bring in a different hook.
 */
export function checkedMergeCommit(top: string, tree: string, head: string, tip: string, message: string): string {
  const skip = gitCommitOptions().length > 0;
  const hooks = gitOk(['rev-parse', '--path-format=absolute', '--git-path', 'hooks'], top);
  const present = (name: string) => !!fs.lstatSync(path.join(hooks, name), { throwIfNoEntry: false });
  if (skip || !['pre-merge-commit', 'pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit'].some(present)) {
    return gitOk(['commit-tree', tree, '-p', head, '-p', tip, '-m', message], top);
  }
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-merge-hooks-'));
  const dir = path.join(temp, 'candidate');
  const args = ['-c', `core.hooksPath=${hooks}`];
  const run = (...argv: string[]) => gitOk([...args, ...argv], dir);
  let attached = false;
  try {
    gitOk([...args, 'worktree', 'add', '--quiet', '--detach', '--no-checkout', dir, head], top);
    attached = true;
    run('read-tree', '--reset', '-u', tree);
    const gitDir = run('rev-parse', '--absolute-git-dir');
    fs.writeFileSync(path.join(gitDir, 'MERGE_HEAD'), tip + '\n');
    fs.writeFileSync(path.join(gitDir, 'MERGE_MODE'), 'no-ff');
    fs.writeFileSync(path.join(gitDir, 'MERGE_MSG'), message + '\n');
    if (present('pre-merge-commit')) run('hook', 'run', 'pre-merge-commit');
    run('commit', '--quiet', '--no-edit');
    const [sha, result, first, second, extra] = run('show', '-s', '--format=%H %T %P', 'HEAD').split(' ');
    if (result !== tree || first !== head || second !== tip || extra) {
      throw new Error('Проверка git изменила результат слияния → внеси правки в ветку задачи и повтори слияние');
    }
    return sha;
  } finally {
    if (attached) gitOk([...args, 'worktree', 'remove', '--force', dir], top);
    try { fs.rmdirSync(temp); } catch { /* leave anything unexpected in place */ }
  }
}

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

export class GitError extends Error {
  constructor(public readonly args: string[], public readonly result: GitResult) {
    super(`git ${args.join(' ')} → exit ${result.code}: ${result.stderr.trim() || result.stdout.trim()}`);
    this.name = 'GitError';
  }
}

/** git of PATH, never a `git.exe` of the folder it runs in (`exe.ts`, T-185). */
export function git(args: string[], cwd: string, opts: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {}): GitResult {
  const r = spawnSync(programPath('git'), args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: opts.timeoutMs ?? 60_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C.UTF-8', ...opts.env },
    maxBuffer: 64 * 1024 * 1024,
  });
  return { code: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

/** Runs git; throws GitError on non-zero exit; returns trimmed stdout. */
export function gitOk(args: string[], cwd: string, opts?: { timeoutMs?: number }): string {
  const r = git(args, cwd, opts);
  if (r.code !== 0) throw new GitError(args, r);
  return r.stdout.trim();
}

/**
 * A repo git refuses for its folder's owner, from git's stderr: git ≥ 2.35.2 stops («detected dubious ownership», exit
 * 128) in a repo another account owns — on Windows, a folder made by a program run as administrator belongs to
 * BUILTIN\Administrators, and git run as the user does nothing there until the folder is in `safe.directory`. The path is
 * git's own (`C:/…`, the top of the repo), the one its advice puts there; null — no such refusal.
 */
export function refusedRepo(stderr: string): string | null {
  const m = /detected dubious ownership in repository at '(.+)'/.exec(stderr);
  return m ? m[1] : null;
}

/** Adds a repo git refused (`refusedRepo`) to the user's `safe.directory`, as git's message tells to. */
export function trustArgs(repo: string): string[] {
  return ['config', '--global', '--add', 'safe.directory', repo];
}

/**
 * QED trusts by itself only the folder the person opened (T-185, N4): the repo git refused must be `folder` itself. A
 * repo above it — a `C:\.git` another account of the PC put there — is nobody's choice: in `safe.directory` its config
 * (`core.fsmonitor` and the like) would run commands at every git under it. A drive root is never trusted.
 */
export function trustableRepo(refused: string, folder: string): boolean {
  const real = (p: string): string => {
    try {
      return fs.realpathSync.native(p);
    } catch {
      return path.resolve(p);
    }
  };
  const a = path.resolve(refused);
  if (path.parse(a).root === a) return false;
  const b = real(folder);
  const same = (x: string, y: string) => (process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y);
  return same(a, b) || same(real(a), b);
}

/** Only trust the opened folder on an explicit opt-in, never its parent. */
export function isRepo(cwd: string): boolean {
  const r = git(['rev-parse', '--is-inside-work-tree'], cwd);
  if (r.stdout.trim() === 'true') return true;
  const refused = refusedRepo(r.stderr);
  if (!refused || !readSettings().git_trust_directories || !trustableRepo(refused, cwd) || git(trustArgs(refused), cwd).code !== 0) return false;
  return git(['rev-parse', '--is-inside-work-tree'], cwd).stdout.trim() === 'true';
}

export function topLevel(cwd: string): string | null {
  const r = git(['rev-parse', '--show-toplevel'], cwd);
  return r.code === 0 ? path.resolve(r.stdout.trim()) : null;
}

export function currentBranch(cwd: string): string {
  return gitOk(['rev-parse', '--abbrev-ref', 'HEAD'], cwd);
}

export function headHash(cwd: string): string | null {
  const r = git(['rev-parse', 'HEAD'], cwd);
  return r.code === 0 ? r.stdout.trim() : null;
}

export function hasCommits(cwd: string): boolean {
  return headHash(cwd) !== null;
}

/** `git status --porcelain` (untracked included). Empty string = clean. */
export function statusPorcelain(cwd: string): string {
  return gitOk(['status', '--porcelain', '--untracked-files=all'], cwd);
}

export function isDirty(cwd: string): boolean {
  return statusPorcelain(cwd).length > 0;
}

/** Changed files vs HEAD (worktree + index) plus untracked, repo-relative with `/`. */
export function diffNames(cwd: string, base = 'HEAD'): string[] {
  const set = new Set<string>();
  if (hasCommits(cwd)) {
    for (const l of git(['diff', '--name-only', base], cwd).stdout.split(/\r?\n/)) if (l.trim()) set.add(l.trim());
  } else {
    for (const l of git(['diff', '--name-only', '--cached'], cwd).stdout.split(/\r?\n/)) if (l.trim()) set.add(l.trim());
  }
  for (const l of git(['ls-files', '--others', '--exclude-standard'], cwd).stdout.split(/\r?\n/)) if (l.trim()) set.add(l.trim());
  return [...set].map((f) => f.replace(/\\/g, '/')).sort();
}

/**
 * `git add` paths (or -A) and commit. Returns the new commit hash.
 * `exclude` (relative to `cwd`, with `-A` only): paths left out of the commit, e.g. the stale main copies of cards
 * whose task works in its own worktree (SPEC §«Параллельная работа»); everything else in the whole work tree (`:/`) is added as with `-A`.
 */
export function commit(cwd: string, message: string, paths?: string[], opts: { exclude?: string[] } = {}): string {
  if (paths && paths.length) gitOk(['add', '--', ...paths], cwd);
  else if (opts.exclude?.length) gitOk(['add', '-A', '--', ':/', ...opts.exclude.map((p) => `:(exclude)${p}`)], cwd);
  else gitOk(['add', '-A'], cwd);
  const msgFile = path.join(cwd, '.git', `QED_COMMIT_MSG_${process.pid}`);
  const gitDir = gitOk(['rev-parse', '--git-dir'], cwd);
  const file = path.isAbsolute(gitDir) ? path.join(gitDir, `QED_COMMIT_MSG_${process.pid}`) : path.join(cwd, gitDir, `QED_COMMIT_MSG_${process.pid}`);
  fs.writeFileSync(file, message, 'utf8');
  try {
    gitOk(['commit', '--quiet', ...gitCommitOptions(), '-F', file], cwd);
  } finally {
    fs.rmSync(file, { force: true });
    fs.rmSync(msgFile, { force: true });
  }
  return gitOk(['rev-parse', 'HEAD'], cwd);
}

/** Newest commit whose message contains `text` (fixed string), or null. */
export function findCommitByMessage(cwd: string, text: string): string | null {
  const r = git(['log', '--all', '-n', '1', '--format=%H', '--fixed-strings', `--grep=${text}`], cwd);
  const h = r.stdout.trim();
  return r.code === 0 && h ? h : null;
}

/** Newest commit touching `file` (repo-relative), or null. */
export function lastCommitTouching(cwd: string, file: string): string | null {
  const r = git(['log', '-n', '1', '--format=%H', '--', file], cwd);
  const h = r.stdout.trim();
  return r.code === 0 && h ? h : null;
}

/** Unix timestamp (seconds) of a commit, or null. */
export function commitTime(cwd: string, hash: string): number | null {
  const r = git(['show', '-s', '--format=%ct', hash], cwd);
  const n = Number(r.stdout.trim());
  return r.code === 0 && Number.isFinite(n) ? n : null;
}

export function isAncestor(cwd: string, ancestor: string, descendant: string): boolean {
  return git(['merge-base', '--is-ancestor', ancestor, descendant], cwd).code === 0;
}

const HASH_RE = /^[0-9a-f]{40,64}$/;

/**
 * The tree of a checkout's files as they are now — committed, uncommitted and new (ignored ones not) — through a copy
 * of its index (`GIT_INDEX_FILE=<copy> git add -A` → `git write-tree`): the checkout's own index, HEAD and status stay
 * as they are. The tree's objects are written but no ref holds them: `git gc` may prune them after its grace period.
 */
export function currentTree(cwd: string, opts: { timeoutMs?: number } = {}): string {
  const where = git(['rev-parse', '--git-path', 'index'], cwd);
  if (where.code !== 0) throw new GitError(['rev-parse', '--git-path', 'index'], where);
  const index = path.resolve(cwd, where.stdout.trim());
  const copy = path.join(os.tmpdir(), `qed-index-${process.pid}-${randomBytes(4).toString('hex')}`);
  const env = { GIT_INDEX_FILE: copy };
  try {
    if (fs.existsSync(index)) fs.copyFileSync(index, copy);
    const add = git(['add', '-A'], cwd, { env, timeoutMs: opts.timeoutMs });
    if (add.code !== 0) throw new GitError(['add', '-A'], add);
    const w = git(['write-tree'], cwd, { env });
    const tree = w.stdout.trim();
    if (w.code !== 0 || !HASH_RE.test(tree)) throw new GitError(['write-tree'], w);
    return tree;
  } finally {
    for (const f of [copy, `${copy}.lock`]) fs.rmSync(f, { force: true });
  }
}

/** The merge-base of two revisions, or null (unrelated histories, an unknown revision). */
export function mergeBase(cwd: string, a: string, b: string): string | null {
  const r = git(['merge-base', a, b], cwd);
  const h = r.stdout.trim();
  return r.code === 0 && HASH_RE.test(h) ? h : null;
}

// ---------- worktrees & merge (SPEC §«Параллельная работа») ------------------------------------------------

export function worktreeAdd(cwd: string, dir: string, branch: string, startPoint = 'HEAD'): void {
  gitOk(['worktree', 'add', '-b', branch, dir, startPoint], cwd);
}

/** Removes the link `p` itself, never what it points to: `unlink`, a directory link on Windows — `rmdir`. */
function removeLink(p: string): boolean {
  const gone = (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT';
  try {
    fs.unlinkSync(p);
    return true;
  } catch (e) {
    if (gone(e)) return true;
  }
  try {
    fs.rmdirSync(p); // RemoveDirectoryW takes a junction away without entering it; on POSIX rmdir refuses a link
    return true;
  } catch (e) {
    return gone(e);
  }
}

/**
 * Removes the links (junctions, symlinks) in the worktree `dir` at any depth without going through them (T-159). Git for
 * Windows (2.45) `git worktree remove --force` goes through a junction and deletes what it points to: a worktree's
 * `node_modules` linked to the main checkout's took the main checkout's packages with it. Call it before any
 * `git worktree remove`. Returns what stayed — links that did not go and folders that did not read (a link may be in
 * them): then git must not touch the worktree. [] — no link is left.
 */
export function unlinkWorktreeLinks(dir: string): string[] {
  const left: string[] = [];
  const dirs = [dir];
  for (let d = dirs.pop(); d !== undefined; d = dirs.pop()) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') left.push(d);
      continue;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        dirs.push(p);
        continue;
      }
      // on Windows every reparse point reads as a link here; lstat tells a link from, say, a cloud placeholder
      if (!e.isSymbolicLink()) continue;
      let st: fs.Stats;
      try {
        st = fs.lstatSync(p);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') left.push(p);
        continue;
      }
      if (st.isSymbolicLink()) {
        if (!removeLink(p)) left.push(p);
      } else if (st.isDirectory()) dirs.push(p);
    }
  }
  return left;
}

/** `git worktree remove` of `dir` after its links are gone (`unlinkWorktreeLinks`); a link that stayed — no git at all. */
export function worktreeRemove(cwd: string, dir: string, force = false): void {
  const left = unlinkWorktreeLinks(dir);
  if (left.length) throw new Error(`ссылку ${path.relative(dir, left[0]) || left[0]} в рабочей копии снять не удалось — git удалил бы то, на что она указывает`);
  gitOk(['worktree', 'remove', ...(force ? ['--force'] : []), dir], cwd);
}

export function worktreeList(cwd: string): Array<{ path: string; branch: string | null; head: string | null }> {
  const out = git(['worktree', 'list', '--porcelain'], cwd).stdout;
  const res: Array<{ path: string; branch: string | null; head: string | null }> = [];
  let cur: { path: string; branch: string | null; head: string | null } | null = null;
  for (const line of out.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      cur = { path: path.resolve(line.slice(9).trim()), branch: null, head: null };
      res.push(cur);
    } else if (cur && line.startsWith('HEAD ')) cur.head = line.slice(5).trim();
    else if (cur && line.startsWith('branch ')) cur.branch = line.slice(7).trim().replace(/^refs\/heads\//, '');
  }
  return res;
}

function realOrResolved(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

function sameRealPath(a: string, b: string): boolean {
  const x = realOrResolved(a);
  const y = realOrResolved(b);
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
}

/**
 * Where a task's code is, by git alone (SPEC §«Параллельная работа») — not by `.qed/` inside a folder: a worktree made by hand from a commit
 * without `.qed/` holds the task's code too (T-115). worktree — `dir` is a linked worktree of the repo (any branch), or
 * another linked worktree has `branch` checked out; branch — the branch exists without a worktree; main — neither.
 */
export type TaskCheckout =
  | { kind: 'worktree'; dir: string; branch: string | null; head: string | null }
  | { kind: 'branch'; branch: string; tip: string }
  | { kind: 'main' };

export function taskCheckout(mainRoot: string, dir: string, branch: string): TaskCheckout {
  const list = worktreeList(mainRoot).slice(1); // the first one is the main checkout itself
  const at = list.find((w) => sameRealPath(w.path, dir)) ?? list.find((w) => w.branch === branch);
  if (at && fs.existsSync(at.path)) return { kind: 'worktree', dir: at.path, branch: at.branch, head: at.head };
  const tip = git(['rev-parse', '-q', '--verify', `refs/heads/${branch}`], mainRoot).stdout.trim();
  return tip ? { kind: 'branch', branch, tip } : { kind: 'main' };
}

export function branchExists(cwd: string, branch: string): boolean {
  return git(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], cwd).code === 0;
}

export function branchDelete(cwd: string, branch: string, force = false): void {
  gitOk(['branch', force ? '-D' : '-d', branch], cwd);
}

export type MergeOutcome = { ok: true; mode: 'ff' | 'no-ff' } | { ok: false; conflict: boolean; message: string };

/** ff-only, then --no-ff; on conflict aborts and reports. Run in the MAIN checkout. */
export function mergeBranch(cwd: string, branch: string, message?: string): MergeOutcome {
  const ff = git(['merge', '--ff-only', branch], cwd);
  if (ff.code === 0) return { ok: true, mode: 'ff' };
  const noff = git(['merge', '--no-ff', '--no-edit', ...(message ? ['-m', message] : []), branch], cwd);
  if (noff.code === 0) return { ok: true, mode: 'no-ff' };
  const conflict = /CONFLICT|Automatic merge failed/i.test(noff.stdout + noff.stderr);
  if (conflict) git(['merge', '--abort'], cwd);
  return { ok: false, conflict, message: (noff.stderr || noff.stdout).trim() };
}

// ---------- test helpers ---------------------------------------------------------------

/** Creates an empty repo with local identity (for tests). */
export function initTestRepo(dir: string, branch = 'main'): void {
  fs.mkdirSync(dir, { recursive: true });
  gitOk(['init', '-q', '-b', branch], dir);
  gitOk(['config', 'user.name', 'qed-test'], dir);
  gitOk(['config', 'user.email', 'qed-test@example.invalid'], dir);
  gitOk(['config', 'commit.gpgsign', 'false'], dir);
  gitOk(['config', 'core.autocrlf', 'false'], dir);
}
