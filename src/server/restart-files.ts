/** Local handoff files of one server port, kept outside every project. */
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from '../shared/store.js';
import type { ServerLaunch } from './relaunch.js';

export interface RestartArgs extends ServerLaunch {
  id: string;
  serverPid: number;
  launcherPid: number;
  resultFile: string;
}

export type RestartResult = {
  id: string;
  at: number;
  status: 'stopping' | 'restarted' | 'deferred' | 'failed';
  message?: string;
};

export const RESTART_RESULT_MS = 3 * 60_000;

export function restartFiles(settingsFile: string, port: number) {
  const home = path.dirname(path.resolve(settingsFile));
  return {
    orders: path.join(home, `restart-orders-${port}.json`),
    result: path.join(home, `restart-result-${port}.json`),
    project: path.join(home, `restart-project-${port}.json`),
  };
}

export function readRestartFile<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

/** Also used by «Перезапустить сервер» at the clock and by an update that keeps the terminal holder. */
export function saveRestartProject(file: string, root: string | null): void {
  writeFileAtomic(file, JSON.stringify({ root, at: Date.now() }));
}

export function restartProject(file: string): { root: string | null } | null {
  const saved = readRestartFile<{ root?: unknown; at?: unknown }>(file);
  if (typeof saved?.at !== 'number' || Date.now() - saved.at > RESTART_RESULT_MS) return null;
  if (saved.root === null) return { root: null };
  return typeof saved.root === 'string' && path.isAbsolute(saved.root) ? { root: saved.root } : null;
}
