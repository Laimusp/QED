/**
 * Local trust registry for deferred tasks (`start_at`, T-279 K1).
 *
 * A card's `start_at` lives inside the git repo: a foreign repo opened or cloned on this PC could ship a backlog card
 * with a past `start_at`, and `DeferredStarts` would auto-launch an agent session in it (`qed start --timer`) without
 * the user ever scheduling it. Like `.qed/config.yaml` commands (`src/shared/trust.ts`), scheduled starts are trusted
 * only when recorded outside the repo in `~/.qed/deferred.json` by `qed new --at` or `qed defer` on this PC, bound to
 * the project's main checkout, the task id, and the exact `start_at` moment.
 *
 * Missing or unreadable file → fail closed (nothing is trusted).
 */
import fs from 'node:fs';
import path from 'node:path';
import { qedHome } from './settings.js';
import { mskIso, startAtMs } from './startat.js';
import { mainCheckoutOf, writeFileAtomic } from './store.js';
import { projectKey } from './trust.js';

export interface DeferredTrustEntry {
  start_at: string;
  at: string;
}

type Store = { projects: Record<string, Record<string, DeferredTrustEntry>> };

export function deferredTrustFile(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(qedHome(env), 'deferred.json');
}

function readStore(file: string): Store {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    const p = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as { projects?: unknown }).projects : null;
    if (!p || typeof p !== 'object' || Array.isArray(p)) return { projects: {} };
    const projects: Store['projects'] = {};
    for (const [k, v] of Object.entries(p as Record<string, unknown>)) {
      if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
      const tasks: Record<string, DeferredTrustEntry> = {};
      for (const [id, entry] of Object.entries(v as Record<string, unknown>)) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        const o = entry as { start_at?: unknown; at?: unknown };
        const ms = typeof o.start_at === 'string' ? startAtMs(o.start_at) : null;
        if (ms !== null && typeof o.at === 'string') tasks[id] = { start_at: mskIso(ms), at: o.at };
      }
      if (Object.keys(tasks).length) projects[k] = tasks;
    }
    return { projects };
  } catch {
    return { projects: {} };
  }
}

function writeStore(file: string, store: Store): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, ...(process.platform !== 'win32' ? { mode: 0o700 } : {}) });
  writeFileAtomic(file, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
}

function toMs(at: string | number): number | null {
  if (typeof at === 'number') return Number.isFinite(at) ? at : null;
  return startAtMs(at);
}

/** Records that task `taskId` in project `root` was scheduled for `startAt` on this PC. */
export function trustDeferred(root: string, taskId: string, startAt: string | number, file: string = deferredTrustFile()): boolean {
  const ms = toMs(startAt);
  if (ms === null) return false;
  const iso = mskIso(ms);
  const store = readStore(file);
  const key = projectKey(mainCheckoutOf(root));
  const mine = { ...(store.projects[key] ?? {}) };
  if (mine[taskId]?.start_at === iso) return false;
  mine[taskId] = { start_at: iso, at: new Date().toISOString() };
  store.projects[key] = mine;
  writeStore(file, store);
  return true;
}

/** Removes any local deferred-start trust entry for `taskId` in project `root`. No-op if absent. */
export function untrustDeferred(root: string, taskId: string, file: string = deferredTrustFile()): boolean {
  if (!fs.existsSync(file)) return false;
  const store = readStore(file);
  const key = projectKey(mainCheckoutOf(root));
  const mine = store.projects[key];
  if (!mine || !Object.hasOwn(mine, taskId)) return false;
  delete mine[taskId];
  if (!Object.keys(mine).length) delete store.projects[key];
  writeStore(file, store);
  return true;
}

/** True iff `taskId` in project `root` was scheduled for the exact moment `startAt` on this PC. Fail-closed. */
export function isDeferredTrusted(root: string, taskId: string, startAt: string | number, file: string = deferredTrustFile()): boolean {
  const ms = toMs(startAt);
  if (ms === null) return false;
  const entry = readStore(file).projects[projectKey(mainCheckoutOf(root))]?.[taskId];
  return entry ? startAtMs(entry.start_at) === ms : false;
}
