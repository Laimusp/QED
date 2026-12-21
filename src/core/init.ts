/**
 * core: `qed init` — `.qed/` layout, config, .gitignore lines, first INDEX.md. Idempotent.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { git, isRepo, topLevel } from '../shared/git.js';
import { commitQedWrite } from '../shared/mainlock.js';
import { configPath, ensureGitignore, ensureLayout, findRepoRoot, indexPath, leftoverText, leftoverWorktreeOf } from '../shared/store.js';
import { INDEX_HEADER } from './index.js';
import { samePath } from './repo.js';

export interface InitResult {
  root: string;
  created: boolean;
  gitignore: boolean;
  index: boolean;
  git: boolean;
}

/**
 * `--repo` → that dir; else git top-level of cwd; else an existing QED root above cwd
 * (must hold `.qed/config.yaml` and must not be the home dir: `~/.qed/` is the global journal, SPEC §«Раскладка»); else cwd.
 */
export function resolveInitRoot(repo: string | undefined, cwd = process.cwd(), home = os.homedir()): string {
  if (repo) return path.resolve(repo);
  // a leftover of a removed worktree is no project: a `.qed/` there would pass for the task's worktree (T-116)
  const leftover = leftoverWorktreeOf(cwd);
  if (leftover) throw new Error(leftoverText(leftover));
  const top = isRepo(cwd) ? topLevel(cwd) : null;
  if (top) return top;
  const existing = findRepoRoot(cwd);
  if (existing && fs.existsSync(configPath(existing)) && !samePath(existing, home)) return existing;
  return path.resolve(cwd);
}

/** The commit of the `.gitignore` lines `qed init` added (T-238). */
export const GITIGNORE_COMMIT_MESSAGE = 'QED: строки .gitignore для живого состояния сессий и рабочих копий задач';

/**
 * `.gitignore` carries no change of anybody's against HEAD: absent, or tracked and unchanged. Only then the lines QED adds
 * are its own write alone and go into git at once.
 */
function gitignoreUntouched(root: string): boolean {
  const file = path.join(root, '.gitignore');
  if (!fs.existsSync(file)) return true;
  const r = git(['--no-optional-locks', 'status', '--porcelain', '--untracked-files=all', '--', '.gitignore'], root);
  return r.code === 0 && !r.stdout.trim() && git(['ls-files', '--error-unmatch', '--', '.gitignore'], root).code === 0;
}

export function init(root: string): InitResult {
  if (!fs.existsSync(root)) throw new Error(`папка не найдена: ${root}`);
  const created = ensureLayout(root);
  const inGit = isRepo(root);
  const untouched = inGit && gitignoreUntouched(root);
  const gitignore = ensureGitignore(root);
  // the lines left uncommitted can leave a branch waiting indefinitely: the merge took them for
  // somebody's work in the main checkout (T-238) — committed at once, like QED's other own files (T-204)
  if (gitignore && untouched) commitQedWrite(root, ['.gitignore'], GITIGNORE_COMMIT_MESSAGE);
  let index = false;
  if (!fs.existsSync(indexPath(root))) {
    fs.writeFileSync(indexPath(root), `${INDEX_HEADER}\n`, 'utf8');
    index = true;
  }
  return { root, created, gitignore, index, git: inGit };
}
