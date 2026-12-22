/**
 * The journal of the roles' calls (T-293, api.ts `RoleCallEntry`): `~/.qed/roles-log.jsonl`, a JSON line per call —
 * written by the server when a role's subagent ends or is refused, and by `qed agent --role` off the board; read by the
 * board's window («Журнал вызовов»). Over ROLE_LOG_BYTES the file moves to `roles-log.old.jsonl` (the older one goes):
 * the journal checks the roles on real tasks, it never grows without end.
 */
import fs from 'node:fs';
import path from 'node:path';
import { ROLE_LOG_SHOWN, type RoleCallEntry } from './api.js';
import { qedHome } from './settings.js';

export const ROLE_LOG_BYTES = 1024 * 1024;
/** The start of an answer or a reason the journal keeps. */
export const ROLE_LOG_RESULT_MAX = 300;

export function roleLogPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(qedHome(env), 'roles-log.jsonl');
}

/** The journal next to a settings file (the server's `settingsFile` — `QED_HOME` of tests). */
export function roleLogNextTo(settingsFile: string): string {
  return path.join(path.dirname(settingsFile), 'roles-log.jsonl');
}

/** Appends one entry; never throws (a journal that cannot be written loses the line, not the call). */
export function appendRoleCall(entry: RoleCallEntry, file: string): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      if (fs.statSync(file).size > ROLE_LOG_BYTES) fs.renameSync(file, file.replace(/\.jsonl$/, '.old.jsonl'));
    } catch {
      // no file yet, or it is held: the line goes on the end of the one there is
    }
    const line = { ...entry, result: entry.result.replace(/\s+/g, ' ').trim().slice(0, ROLE_LOG_RESULT_MAX) };
    fs.appendFileSync(file, JSON.stringify(line) + '\n', 'utf8');
  } catch {
    // the journal is for the person's checks: its failure never stops a subagent
  }
}

/** The latest `max` entries, newest first; a line that is not an entry is skipped; no file — none. */
export function readRoleCalls(file: string, max = ROLE_LOG_SHOWN): RoleCallEntry[] {
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new Error('Не удалось прочитать журнал');
  }
  const out: RoleCallEntry[] = [];
  const lines = raw.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0 && out.length < max; i--) {
    const l = lines[i].trim();
    if (!l.startsWith('{')) continue;
    try {
      const v = JSON.parse(l) as Partial<RoleCallEntry>;
      if (typeof v.at === 'string' && typeof v.role === 'string' && typeof v.status === 'string') out.push(v as RoleCallEntry);
    } catch {
      // a line cut by a crash: skipped
    }
  }
  return out;
}
