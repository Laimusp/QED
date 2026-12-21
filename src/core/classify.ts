/**
 * core: class detection from the diff (SPEC §«Классы и настройки»).
 * files = diffNames(root) minus `classes.ignore`; triggers = files matching `classes.class1`.
 */
import picomatch from 'picomatch';
import { diffNames, isRepo } from '../shared/git.js';
import type { QedConfig } from '../shared/schema.js';
import { loadConfig } from '../shared/store.js';
import { diffBase, repoInfo, type RepoInfo } from './repo.js';

export interface ClassResult {
  /** detected class: 0 (nothing matched) or 1 (a class-1 glob matched) */
  class: 0 | 1;
  /** files that matched a class-1 glob */
  triggers: string[];
  /** changed files (worktree + index + untracked) minus ignored */
  files: string[];
}

export function matcher(globs: string[]): (file: string) => boolean {
  if (globs.length === 0) return () => false;
  return picomatch(globs, { dot: true });
}

/** Pure part: classify a list of repo-relative paths. */
export function classifyFiles(files: string[], config: QedConfig): ClassResult {
  const ignored = matcher(config.classes.ignore);
  const trigger = matcher(config.classes.class1);
  const kept = files.map((f) => f.replace(/\\/g, '/')).filter((f) => !ignored(f)).sort();
  const triggers = kept.filter(trigger);
  return { class: triggers.length > 0 ? 1 : 0, triggers, files: kept };
}

export interface ClassifyOptions {
  config?: QedConfig;
  /** diff base; default: HEAD, or merge-base with main inside a linked worktree */
  base?: string;
  /** precomputed repoInfo(root) to avoid extra git spawns */
  info?: RepoInfo;
}

export function classify(root: string, opts: ClassifyOptions = {}): ClassResult {
  const config = opts.config ?? loadConfig(root);
  const info = opts.info;
  if (info ? !info.isGit : !isRepo(root)) return { class: 0, triggers: [], files: [] };
  const base = opts.base ?? diffBase(root, info ?? repoInfo(root));
  return classifyFiles(diffNames(root, base), config);
}
