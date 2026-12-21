/**
 * `~/.qed/recent.json` — recently opened repos (newest first). `QED_HOME` overrides the home dir (SPEC §«Раскладка», §«Интерфейс»).
 */
import fs from 'node:fs';
import path from 'node:path';
import { qedHome } from '../shared/settings.js';
import { configPath, writeFileAtomic } from '../shared/store.js';

export { qedHome };

export const RECENT_MAX = 20;

export function recentPath(): string {
  return path.join(qedHome(), 'recent.json');
}

function sameRoot(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export function readRecent(file: string = recentPath()): string[] {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    if (!Array.isArray(raw)) return [];
    const out: string[] = [];
    for (const v of raw) {
      if (typeof v !== 'string' || !v.trim()) continue;
      const p = path.resolve(v);
      if (!out.some((x) => sameRoot(x, p))) out.push(p);
    }
    return out.slice(0, RECENT_MAX);
  } catch {
    return [];
  }
}

/** Puts `root` first; dedupes; caps the list; writes atomically. Returns the new list. */
export function pushRecent(root: string, file: string = recentPath()): string[] {
  const p = path.resolve(root);
  const list = [p, ...readRecent(file).filter((x) => !sameRoot(x, p))].slice(0, RECENT_MAX);
  try {
    writeFileAtomic(file, JSON.stringify(list, null, 2) + '\n');
  } catch {
    /* home not writable: recent list is a convenience, not a requirement */
  }
  return list;
}

/**
 * A project of QED: `.qed/config.yaml`, as `findRepoRoot` asks (T-219). A bare `.qed/` is no project: the leftovers of
 * `.qed/sessions/` and `.qed/wt/` (git ignores them) stay after a pull that removed the tracked cards — so the QED folder
 * of someone who updates from the shared copy without tasks drops out of the project menu.
 */
export function isProject(root: string): boolean {
  return fs.existsSync(configPath(root));
}

/** Recent roots that still exist and still are projects. */
export function usableRecent(file: string = recentPath()): string[] {
  return readRecent(file).filter(isProject);
}
