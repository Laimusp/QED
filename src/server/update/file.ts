/**
 * `~/.qed/update.json` — the update of QED going or the last one (T-184). Its own process writes it at every step; the
 * server reads it (also the new server after the restart) and tells the boards. `~/.qed/update.log` — what the update
 * did, line by line, with the tails of git, npm and the build when they fail.
 */
import fs from 'node:fs';
import path from 'node:path';
import { UPDATE_STEPS, type UpdateRun, type UpdateRunStatus } from '../../shared/api.js';
import { qedHome } from '../../shared/settings.js';

export function updateFile(home = qedHome()): string {
  return path.join(home, 'update.json');
}

export function updateLog(home = qedHome()): string {
  return path.join(home, 'update.log');
}

const STATUSES: readonly UpdateRunStatus[] = ['running', 'updated', 'failed'];

/** The run as the file keeps it: and the pid of the update's process, which the boards never see. */
export interface UpdateFileRun extends UpdateRun {
  /** the update's own process: gone while the run says `running` — it died */
  pid?: number;
}

/** The run of the file, checked; null — no file, or not one an update wrote. */
export function readUpdateRun(file: string): UpdateFileRun | null {
  let v: unknown;
  try {
    v = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  return parseUpdateRun(v);
}

export function parseUpdateRun(v: unknown): UpdateFileRun | null {
  if (!v || typeof v !== 'object') return null;
  const r = v as Record<string, unknown>;
  if (typeof r.id !== 'string' || Number.isNaN(Date.parse(r.id))) return null;
  if (typeof r.from !== 'string' || typeof r.to !== 'string' || !r.to) return null;
  if (!STATUSES.includes(r.status as UpdateRunStatus)) return null;
  const step = typeof r.step === 'number' && Number.isInteger(r.step) ? Math.min(Math.max(r.step, 1), UPDATE_STEPS) : 1;
  const out: UpdateFileRun = { id: r.id, from: r.from, to: r.to, status: r.status as UpdateRunStatus, step };
  if (typeof r.error === 'string' && r.error) out.error = r.error;
  if (typeof r.kept === 'boolean') out.kept = r.kept;
  if (typeof r.ended === 'string' && !Number.isNaN(Date.parse(r.ended))) out.ended = r.ended;
  if (typeof r.pid === 'number' && Number.isInteger(r.pid) && r.pid > 0) out.pid = r.pid;
  return out;
}

/** Writes the run whole or not at all: a reader never sees half a file. */
export function writeUpdateRun(file: string, run: UpdateFileRun): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(run, null, 2)}\n`);
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      // a reader holding the file for a moment (Windows): try again a few times
      if (i >= 20 || !['EBUSY', 'EPERM', 'EACCES'].includes((e as NodeJS.ErrnoException).code ?? '')) {
        fs.rmSync(tmp, { force: true });
        throw e;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

/** The run for the boards: without the pid. */
export function publicRun(r: UpdateFileRun): UpdateRun {
  const { pid: _pid, ...run } = r;
  return run;
}
