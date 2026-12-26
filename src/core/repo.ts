/**
 * core: where are we — main checkout or a linked worktree (SPEC §«Параллельная работа»).
 */
import fs from 'node:fs';
import path from 'node:path';
import { currentBranch, git, gitOk, isRepo, topLevel } from '../shared/git.js';

export interface RepoInfo {
  /** `root` is inside a git work tree */
  isGit: boolean;
  /** `git rev-parse --show-toplevel` of root (normalized), null if not git */
  topLevel: string | null;
  /** main checkout root = dirname(git-common-dir), normalized; null if not git */
  mainRoot: string | null;
  /** topLevel !== mainRoot */
  inWorktree: boolean;
  /** branch checked out at root (`HEAD` when detached), null if not git */
  branch: string | null;
}

/** Path equality: resolved, case-insensitive on Windows. */
export function samePath(a: string, b: string): boolean {
  const na = path.resolve(a);
  const nb = path.resolve(b);
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

/** True when `child` is `parent` or lies under it (resolved, case-insensitive on Windows). */
export function isInside(child: string, parent: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  if (process.platform === 'win32' && samePath(child, parent)) return true;
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function repoInfo(root: string): RepoInfo {
  // Fast path: one git spawn covers the common case (trusted repo with at least one commit).
  const fast = git(['rev-parse', '--is-inside-work-tree', '--show-toplevel', '--git-common-dir', '--abbrev-ref', 'HEAD'], root);
  if (fast.code === 0) {
    const lines = fast.stdout.trim().split(/\r?\n/);
    if (lines.length === 4 && lines[0] === 'true') {
      const top = path.resolve(lines[1]);
      const mainRoot = path.dirname(path.resolve(root, lines[2]));
      const inWorktree = !samePath(top, mainRoot);
      const branch = lines[3] || null;
      return { isGit: true, topLevel: top, mainRoot, inWorktree, branch };
    }
  }
  if (!isRepo(root)) return { isGit: false, topLevel: null, mainRoot: null, inWorktree: false, branch: null };
  const top = topLevel(root);
  let mainRoot: string | null = null;
  try {
    const common = gitOk(['rev-parse', '--git-common-dir'], root);
    mainRoot = path.dirname(path.resolve(root, common));
  } catch {
    mainRoot = top;
  }
  const inWorktree = !!(top && mainRoot) && !samePath(top, mainRoot);
  let branch: string | null = null;
  try {
    branch = currentBranch(root);
  } catch {
    branch = null;
  }
  return { isGit: true, topLevel: top, mainRoot, inWorktree, branch };
}

/**
 * Base for `git diff --name-only`: `HEAD` in the main checkout; in a linked worktree
 * the merge-base with the main checkout's branch, so files already committed on the
 * task branch still count as the task's changes. Falls back to HEAD on any failure.
 */
function readHeadBranchFast(mainRoot: string): string | null {
  try {
    const raw = fs.readFileSync(path.join(mainRoot, '.git', 'HEAD'), 'utf8').trim();
    if (raw.startsWith('ref: refs/heads/')) return raw.slice('ref: refs/heads/'.length) || null;
  } catch {
    /* non-standard git dir or packed/reftable — fall back to git */
  }
  return null;
}

export function diffBase(root: string, info: RepoInfo = repoInfo(root)): string {
  if (!info.isGit || !info.inWorktree || !info.mainRoot) return 'HEAD';
  try {
    const mainBranch = readHeadBranchFast(info.mainRoot) ?? currentBranch(info.mainRoot);
    if (!mainBranch || mainBranch === 'HEAD') return 'HEAD';
    const r = git(['merge-base', mainBranch, 'HEAD'], root);
    const base = r.stdout.trim();
    return r.code === 0 && /^[0-9a-f]{40}$/.test(base) ? base : 'HEAD';
  } catch {
    return 'HEAD';
  }
}
