/**
 * shared: how the sessions of one project see each other's work (T-239, SPEC §«Параллельная работа» «Согласование сессий»).
 *
 * Live state of the main checkout, under `.qed/sessions/coord/` — not in git (`.qed/sessions/` is ignored) and the same
 * files for every task's worktree (`mainCheckoutOf`):
 * - `plans/T-NNN.json` — the plan note of a task in work (`qed plan`): what its session does and which files it touches;
 * - `fixing/<key>.json` — «чиню тест X» (`qed fixing`): one session fixes a failure all of them hit, the others take its
 *   fix instead of making their own (05.11: four sessions fixed one test in 14 minutes, three conflicts followed);
 * - `overlaps.json` — the board's last pass over the branches of the tasks in work (`qed overlaps`): the files each one
 *   changes, the places two of them both change, the main branch moved over a task's files;
 * - `told/T-NNN.json` — the alerts of `overlaps.json` the task's sessions heard already: each is told once.
 * The watcher of `.qed/sessions` (depth 0) and `listSessions` do not see the folder.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createFileExclusive, mainCheckoutOf, sessionsDir, writeFileAtomic } from './store.js';

export const COORD_DIR = 'coord';

export type { FixMark, OverlapAlert, OverlapKind, OverlapsState, TaskPlan, TaskWork } from './api.js';
import type { FixMark, OverlapAlert, OverlapsState, TaskPlan, TaskWork } from './api.js';

export const PLAN_TEXT_CHARS = 300;
export const PLAN_FILES_MAX = 30;
export const OVERLAP_FILES_MAX = 10;
/** A mark not fixed yet holds this long unless the session names its own time. */
export const FIX_HOLD_MIN = 60;
/** A fixed mark stays this long: the others take the commit until its task is merged. */
export const FIX_KEEP_MS = 24 * 3600_000;

export const coordDir = (root: string) => path.join(sessionsDir(mainCheckoutOf(root)), COORD_DIR);
export const planPath = (root: string, task: string) => path.join(coordDir(root), 'plans', `${task}.json`);
export const fixDir = (root: string) => path.join(coordDir(root), 'fixing');
export const fixPath = (root: string, key: string) => path.join(fixDir(root), `${key}.json`);
export const overlapsPath = (root: string) => path.join(coordDir(root), 'overlaps.json');
export const toldPath = (root: string, task: string) => path.join(coordDir(root), 'told', `${task}.json`);

const TASK_RE = /^T-\d{3,}$/;

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x) : []);

/** A path as the notes keep it: repo-relative, `/`, no `./`, no trailing `/`; an absolute path inside `top` — relative to it. */
export function normalizeFile(file: string, top?: string): string {
  let f = file.trim().replace(/^["']|["']$/g, '');
  if (top && path.isAbsolute(f)) {
    const rel = path.relative(top, f);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) f = rel;
  }
  return f.replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/\/+$/, '');
}

/** The files of a note: normalized, without duplicates and QED's own `.qed/`, at most `max`. */
export function normalizeFiles(files: readonly string[], top?: string, max = PLAN_FILES_MAX): string[] {
  const out: string[] = [];
  for (const f of files.map((x) => normalizeFile(x, top))) if (f && !f.startsWith('.qed/') && f !== '.qed' && !out.includes(f)) out.push(f);
  return out.slice(0, max);
}

/**
 * Whether two lists of files touch one another: the same file, or a folder of one holds a file of the other
 * (`src/server` and `src/server/app.ts`). Case-insensitive — Windows. The files of `a` that touch, in its order.
 */
export function touching(a: readonly string[], b: readonly string[]): string[] {
  const low = b.map((f) => f.toLowerCase());
  return a.filter((f) => {
    const x = f.toLowerCase();
    return low.some((y) => x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`));
  });
}

// ---------- plans ---------------------------------------------------------------------------------------------------

function asPlan(v: unknown, task: string): TaskPlan | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  if (typeof o.text !== 'string' || typeof o.at !== 'string') return null;
  return { task, text: o.text, files: strings(o.files), at: o.at, ...(typeof o.session === 'string' && o.session ? { session: o.session } : {}) };
}

export function readPlan(root: string, task: string): TaskPlan | null {
  return TASK_RE.test(task) ? asPlan(readJson(planPath(root, task)), task) : null;
}

export function writePlan(root: string, plan: TaskPlan): TaskPlan {
  writeFileAtomic(planPath(root, plan.task), JSON.stringify(plan, null, 2));
  return plan;
}

export function removePlan(root: string, task: string): boolean {
  try {
    fs.rmSync(planPath(root, task));
    return true;
  } catch {
    return false;
  }
}

/** Every plan note of the project, by task id order; unreadable ones are left out. */
export function listPlans(root: string): TaskPlan[] {
  let names: string[];
  try {
    names = fs.readdirSync(path.join(coordDir(root), 'plans'));
  } catch {
    return [];
  }
  const out: TaskPlan[] = [];
  for (const n of names.sort()) {
    const task = n.replace(/\.json$/, '');
    if (!n.endsWith('.json') || !TASK_RE.test(task)) continue;
    const p = readPlan(root, task);
    if (p) out.push(p);
  }
  return out;
}

// ---------- «чиню тест X» ---------------------------------------------------------------------------------------------

/** The key of what is fixed: the same test named `src\a.test.ts` or `./src/a.test.ts` is one mark. */
export function fixKey(what: string): string {
  const norm = normalizeFile(what).toLowerCase().replace(/\s+/g, ' ');
  return createHash('sha1').update(norm).digest('hex').slice(0, 16);
}

function asMark(v: unknown): FixMark | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  if (typeof o.key !== 'string' || typeof o.what !== 'string' || typeof o.task !== 'string' || typeof o.at !== 'string' || typeof o.until !== 'string') return null;
  const f = o.fixed as Record<string, unknown> | undefined;
  const fixed = f && typeof f.commit === 'string' && typeof f.at === 'string' ? { commit: f.commit, subject: typeof f.subject === 'string' ? f.subject : '', at: f.at } : undefined;
  const waiters = strings(o.waiters);
  return { key: o.key, what: o.what, task: o.task, at: o.at, until: o.until, ...(fixed ? { fixed } : {}), ...(waiters.length ? { waiters } : {}) };
}

export function readFixMark(root: string, key: string): FixMark | null {
  return /^[0-9a-f]{16}$/.test(key) ? asMark(readJson(fixPath(root, key))) : null;
}

export function listFixMarks(root: string): FixMark[] {
  let names: string[];
  try {
    names = fs.readdirSync(fixDir(root));
  } catch {
    return [];
  }
  const out: FixMark[] = [];
  for (const n of names.sort()) {
    if (!/^[0-9a-f]{16}\.json$/.test(n)) continue;
    const m = readFixMark(root, n.slice(0, 16));
    if (m) out.push(m);
  }
  return out;
}

export function removeFixMark(root: string, key: string): void {
  fs.rmSync(fixPath(root, key), { force: true });
}

/** A lock older than this was left by a killed process: taken over. */
const FIX_LOCK_STALE_MS = 10_000;
const FIX_LOCK_TRIES = 40;

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Runs `fn` holding the mark's own lock (`fixing/<key>.lock`): two sessions that hit the same failure in the same second
 * read the mark and write theirs one after another — only one of them gets it. A lock that stays — after ~4 s, or a
 * lock older than {@link FIX_LOCK_STALE_MS} — is broken: a killed `qed fixing` cannot remove its own.
 */
export function withFixLock<T>(root: string, key: string, fn: () => T): T {
  const lock = path.join(fixDir(root), `${key}.lock`);
  let held = false;
  for (let i = 0; i < FIX_LOCK_TRIES && !held; i++) {
    held = createFileExclusive(lock, String(process.pid));
    if (held) break;
    try {
      if (Date.now() - fs.statSync(lock).mtimeMs > FIX_LOCK_STALE_MS) fs.rmSync(lock, { force: true });
    } catch {
      /* gone meanwhile: the next try takes it */
    }
    sleep(100);
  }
  if (!held) {
    fs.rmSync(lock, { force: true });
    held = createFileExclusive(lock, String(process.pid));
    if (!held) throw new Error(`отметку «${key}» держит другой процесс — повтори через минуту`);
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

export function writeFixMark(root: string, m: FixMark): FixMark {
  writeFileAtomic(fixPath(root, m.key), JSON.stringify(m, null, 2));
  return m;
}

// ---------- the pass over the branches --------------------------------------------------------------------------------

function asAlert(v: unknown): OverlapAlert | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  if (typeof o.key !== 'string' || (o.kind !== 'conflict' && o.kind !== 'behind')) return null;
  return {
    key: o.key,
    kind: o.kind,
    files: strings(o.files),
    ...(typeof o.with === 'string' && o.with ? { with: o.with } : {}),
    ...(Array.isArray(o.by) ? { by: strings(o.by) } : {}),
  };
}

export function readOverlaps(root: string): OverlapsState | null {
  const v = readJson<Record<string, unknown>>(overlapsPath(root));
  if (!v || typeof v.at !== 'string' || !Array.isArray(v.tasks)) return null;
  const tasks: TaskWork[] = [];
  for (const t of v.tasks as unknown[]) {
    if (!t || typeof t !== 'object') continue;
    const o = t as Record<string, unknown>;
    if (typeof o.task !== 'string' || !TASK_RE.test(o.task)) continue;
    const alerts = Array.isArray(o.alerts) ? o.alerts.map(asAlert).filter((a): a is OverlapAlert => !!a) : [];
    tasks.push({ task: o.task, head: typeof o.head === 'string' ? o.head : '', files: strings(o.files), alerts });
  }
  return { at: v.at, main: typeof v.main === 'string' ? v.main : null, branch: typeof v.branch === 'string' && v.branch ? v.branch : null, tasks };
}

export function writeOverlaps(root: string, s: OverlapsState): OverlapsState {
  writeFileAtomic(overlapsPath(root), JSON.stringify(s, null, 2));
  return s;
}

/** The task's part of the last pass; null — the pass did not see it (no worktree, no pass yet). */
export function workOf(root: string, task: string): TaskWork | null {
  return readOverlaps(root)?.tasks.find((t) => t.task === task) ?? null;
}

// ---------- told alerts ---------------------------------------------------------------------------------------------

export function readTold(root: string, task: string): Set<string> {
  const v = TASK_RE.test(task) ? readJson<{ keys?: unknown }>(toldPath(root, task)) : null;
  return new Set(strings(v?.keys));
}

/**
 * The alerts of `task` its sessions heard: `keys` added, the ones no longer in `live` (the overlap is gone) dropped —
 * the file stays as small as the alerts of now.
 */
export function addTold(root: string, task: string, keys: readonly string[], live?: readonly string[]): void {
  if (!TASK_RE.test(task)) return;
  const now = readTold(root, task);
  for (const k of keys) now.add(k);
  const keep = live ? new Set([...live, ...keys]) : null;
  const out = [...now].filter((k) => !keep || keep.has(k));
  writeFileAtomic(toldPath(root, task), JSON.stringify({ keys: out }, null, 2));
}

export function removeTold(root: string, task: string): void {
  fs.rmSync(toldPath(root, task), { force: true });
}

/** The tasks that have a told list. */
export function toldTasks(root: string): string[] {
  try {
    return fs
      .readdirSync(path.dirname(toldPath(root, 'T-000')))
      .map((f) => f.replace(/\.json$/, ''))
      .filter((id) => TASK_RE.test(id))
      .sort();
  } catch {
    return [];
  }
}
