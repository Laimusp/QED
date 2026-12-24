/**
 * QED store: the only module that reads/writes `.qed/` files.
 * Atomic writes (tmp + rename), id allocation, session files, config.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import {
  CONFIG_FILE,
  DEFAULT_CONFIG_YAML,
  type DecisionRecord,
  type QedConfig,
  type ReleaseConfig,
  type ReleaseRun,
  type ReviewRun,
  type SessionFile,
  type Task,
  type TaskKind,
  type TaskStatus,
  canTransition,
  mergeConfig,
  normalizeRecord,
  normalizeReleaseRun,
  normalizeReviewRun,
  normalizeText,
  normalizeTask,
  nowIso,
  parseFrontmatter,
  recordFrontmatter,
  serializeFrontmatter,
  taskFrontmatter,
  today,
  SchemaError,
  TASK_ID_RE,
} from './schema.js';
import { TASK_IMAGE_NAME_RE, type TaskImages } from './api.js';
import { taskCheckout, worktreeList, type TaskCheckout } from './git.js';
import { TASK_STATUS_LABEL } from './labels.js';

export const QED_DIR = '.qed';
export const TASKS_DIR = 'tasks';
export const RECORDS_DIR = 'decisions';
export const SESSIONS_DIR = 'sessions';
export const WORKTREES_DIR = 'wt';
export const INDEX_FILE = 'INDEX.md';
export const GITIGNORE_LINES = [`${QED_DIR}/${SESSIONS_DIR}/`, `${QED_DIR}/${WORKTREES_DIR}/`];

// ---------- paths -------------------------------------------------------------

/**
 * `<QED home>/chats` (`~/.qed/chats`) — the folder of the chats without a project (T-200, `SessionInfo.loose`): Claude
 * Code runs there. Its `.qed/` (`ensureLooseRoot`) keeps their session files and makes the folder a root for `qed hook`,
 * so the board learns of such a chat as of any session; no git, no tasks, no records. `home` — the folder of the
 * board's settings (`~/.qed`, QED_HOME in tests).
 */
export function looseChatsRoot(home: string): string {
  return path.join(home, 'chats');
}

/** The mark of that folder, `.qed/loose`: whatever reads a root (`qed hook`) knows it is no project. */
export const LOOSE_MARK = 'loose';

/** `root` is the folder of the chats without a project (`ensureLooseRoot` marked it). */
export function isLooseRoot(root: string): boolean {
  try {
    return fs.existsSync(path.join(root, QED_DIR, LOOSE_MARK));
  } catch {
    return false;
  }
}

/**
 * Makes the folder of the chats without a project a root `findRepoRoot` finds: `.qed/config.yaml` (comments only — the
 * defaults), the mark `.qed/loose` and `.qed/sessions/`. What is there already stays. Throws when the disk refuses.
 */
export function ensureLooseRoot(root: string): void {
  fs.mkdirSync(path.join(root, QED_DIR, SESSIONS_DIR), { recursive: true });
  const config = path.join(root, QED_DIR, CONFIG_FILE);
  if (!fs.existsSync(config)) writeFileAtomic(config, '# QED: папка чатов без проекта — задач, записей решений и git здесь нет\n');
  const mark = path.join(root, QED_DIR, LOOSE_MARK);
  if (!fs.existsSync(mark)) writeFileAtomic(mark, 'Чаты QED без проекта работают в этой папке. Перенести чат в проект — перетащить его строку в «Сессиях» доски.\n');
}

/**
 * Nearest ancestor of `start` (inclusive) containing `.qed/config.yaml`, or null.
 * Requires config.yaml (always written by ensureLayout) so that `~/.qed/` — the global
 * journal dir (SPEC §«Раскладка») — is never mistaken for a repo root.
 * Never climbs out of a leftover of a removed worktree (`leftoverWorktreeOf`, T-116): from there it reached the main
 * checkout, and a session left in that folder worked on the main checkout's cards.
 */
export function findRepoRoot(start: string = process.cwd()): string | null {
  let dir = path.resolve(start);
  for (;;) {
    if (isLeftoverWorktree(dir)) return null;
    if (fs.existsSync(path.join(dir, QED_DIR, CONFIG_FILE))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function requireRepoRoot(start?: string): string {
  const root = findRepoRoot(start);
  if (root) return root;
  const leftover = leftoverWorktreeOf(start ?? process.cwd());
  if (leftover) throw new Error(leftoverText(leftover));
  throw new Error('не найден .qed/ ни в этой папке, ни выше — выполни `qed init` в корне проекта');
}

/** Why QED and git do nothing in a leftover of a removed worktree, and where to go instead. */
export function leftoverText(leftover: string): string {
  const main = path.dirname(path.dirname(path.dirname(leftover)));
  return `папка ${leftover} — остаток удалённой рабочей копии задачи: QED и git в ней не работают — перейди в основную папку проекта ${main}`;
}

export const qedDir = (root: string) => path.join(root, QED_DIR);
export const tasksDir = (root: string) => path.join(root, QED_DIR, TASKS_DIR);
export const recordsDir = (root: string) => path.join(root, QED_DIR, RECORDS_DIR);
export const sessionsDir = (root: string) => path.join(root, QED_DIR, SESSIONS_DIR);
export const worktreesDir = (root: string) => path.join(root, QED_DIR, WORKTREES_DIR);
export const indexPath = (root: string) => path.join(root, QED_DIR, INDEX_FILE);
export const configPath = (root: string) => path.join(root, QED_DIR, CONFIG_FILE);
export const taskPath = (root: string, id: string) => path.join(tasksDir(root), `${id}.md`);
export const recordPath = (root: string, id: string) => path.join(recordsDir(root), `${id}.md`);
export const sessionPath = (root: string, sessionId: string) => path.join(sessionsDir(root), `${sessionId}.json`);
/**
 * What `qed chat-notes` (T-176) knows of a chat without a task: `.qed/sessions/notes/<session_id>.json` (`ChatNotesState`,
 * schema.ts) and its lock `<session_id>.lock`. The server reads it to pick the chats that still owe their conclusions.
 * A folder under `sessions/`: the watcher of `.qed/sessions` (depth 0) and `listSessions` do not see it.
 */
export const CHAT_NOTES_DIR = 'notes';
export const chatNotesDir = (root: string) => path.join(sessionsDir(root), CHAT_NOTES_DIR);
export const chatNotesPath = (root: string, sessionId: string) => path.join(chatNotesDir(root), `${sessionId}.json`);
export const worktreePath = (root: string, taskId: string) => path.join(worktreesDir(root), taskId);

function hasQedDir(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory() && fs.existsSync(path.join(dir, QED_DIR));
  } catch {
    return false;
  }
}

/**
 * The main checkout for a root inside a task worktree `<main>/.qed/wt/T-NNN`; any other root as is (SPEC §«Параллельная работа»). Things
 * shared by all tasks — a new card, the reviewed mark of a merged record — live in the main checkout, not in a copy.
 */
export function mainCheckoutOf(root: string): string {
  const r = path.resolve(root);
  const wtDir = path.dirname(r);
  const qed = path.dirname(wtDir);
  const main = path.dirname(qed);
  const inTaskWorktree = /^T-\d+$/.test(path.basename(r)) && path.basename(wtDir) === WORKTREES_DIR && path.basename(qed) === QED_DIR;
  return inTaskWorktree && fs.existsSync(configPath(main)) ? main : root;
}

/**
 * Where a task's files are (SPEC §«Параллельная работа»): its worktree `.qed/wt/<id>` when it has one, else the main checkout. From inside
 * a task worktree only that task's own card is the live one: the copies of other cards there are snapshots of HEAD
 * (or a card `qed new` put into the main checkout is not there at all), so another task resolves through the main
 * checkout — to its own worktree or to the main checkout itself.
 */
export function taskRootFor(root: string, taskId: string): string {
  const main = mainCheckoutOf(root);
  if (main !== root && path.basename(path.resolve(root)) !== taskId) return taskRootFor(main, taskId);
  const own = worktreePath(root, taskId);
  return hasQedDir(own) ? own : root;
}

/**
 * Where a task's CODE is (T-115) — not its card (`taskRootFor`): its worktree even without `.qed/` inside (made by hand
 * from a commit without it), else its branch `qed/<id>` without a worktree, else the main checkout. By git alone.
 */
export function taskCodeOf(root: string, taskId: string): TaskCheckout {
  const main = mainCheckoutOf(root);
  return taskCheckout(main, worktreePath(main, taskId), `qed/${taskId}`);
}

/** Task ids that have a live worktree `.qed/wt/<id>` (a folder with `.qed/` inside), sorted. */
export function worktreeTaskIds(root: string): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(worktreesDir(root));
  } catch {
    return [];
  }
  return names.filter((n) => fs.existsSync(path.join(worktreesDir(root), n, QED_DIR))).sort();
}

/**
 * A folder `<main>/.qed/wt/<name>` with neither `.git` nor `.qed/` of its own (T-116): what `git worktree remove` left
 * of a worktree on Windows — the files some program held (a dev server, the task's terminal), with `.git` and the
 * registration gone. git and QED from there climbed to the main checkout. A worktree made by hand from a commit without
 * `.qed/` has `.git` and is not a leftover: its `qed` commands go to the main checkout on purpose (T-115).
 */
export function isLeftoverWorktree(dir: string): boolean {
  const wt = path.dirname(dir);
  if (path.basename(wt) !== WORKTREES_DIR || path.basename(path.dirname(wt)) !== QED_DIR) return false;
  try {
    return fs.lstatSync(dir).isDirectory() && !fs.existsSync(path.join(dir, '.git')) && !fs.existsSync(path.join(dir, QED_DIR));
  } catch {
    return false;
  }
}

/** The leftover of a removed worktree that holds `start` (itself or an ancestor), or null. */
export function leftoverWorktreeOf(start: string): string | null {
  let dir = path.resolve(start);
  for (;;) {
    if (isLeftoverWorktree(dir)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * `.qed/wt/.git`: a git file that points nowhere (T-116). git looks for `.git` upwards from its folder; in a leftover of
 * a removed worktree (`isLeftoverWorktree`) the next one up was the main checkout's, and git there committed, switched
 * and stashed in the main checkout. This one stops it a level up with «not a git repository». A worktree has its own
 * `.git`, which git finds first; git never lists or adds a file named `.git`.
 */
export const WORKTREES_GIT_STOP = 'gitdir: removed-task-worktree\n';

/** Puts {@link WORKTREES_GIT_STOP} into an existing `.qed/wt/`. Never throws. */
export function guardWorktreesDir(root: string): void {
  const file = path.join(worktreesDir(root), '.git');
  try {
    if (fs.statSync(worktreesDir(root)).isDirectory() && !fs.existsSync(file)) fs.writeFileSync(file, WORKTREES_GIT_STOP, { encoding: 'utf8', flag: 'wx' });
  } catch {
    /* no `.qed/wt/`, or a race with another writer */
  }
}

/** Paths of the worktrees git has registered for the repo of `root` (its main checkout among them); [] without git. */
function registeredWorktrees(root: string): Set<string> {
  const key = (p: string) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  try {
    return new Set(worktreeList(root).map((w) => key(w.path)));
  } catch {
    return new Set();
  }
}

/**
 * Removes what is left in `.qed/wt/` of removed worktrees (SPEC §«Параллельная работа»): an empty folder, or a leftover with files
 * (`isLeftoverWorktree`) that git does not list as a worktree. On Windows `git worktree remove` keeps the files some
 * process holds; a folder still held stays until the next sweep, with whatever it could not delete. `only` — that
 * task's folder alone. Puts the stop for git into `.qed/wt/` first. Returns the removed names.
 */
export function removeLeftoverWorktreeDirs(root: string, only?: string): string[] {
  guardWorktreesDir(root);
  let names: string[];
  try {
    names = fs.readdirSync(worktreesDir(root));
  } catch {
    return [];
  }
  const removed: string[] = [];
  let registered: Set<string> | null = null;
  for (const name of names) {
    if (name === '.git' || (only && name !== only)) continue;
    const dir = path.join(worktreesDir(root), name);
    try {
      if (!fs.lstatSync(dir).isDirectory()) continue;
      if (fs.readdirSync(dir).length === 0) {
        fs.rmdirSync(dir);
        removed.push(name);
        continue;
      }
      // with files: only a task's folder — QED makes no other names there
      if (!TASK_ID_RE.test(name) || !isLeftoverWorktree(dir)) continue;
      registered ??= registeredWorktrees(root);
      if (registered.has(process.platform === 'win32' ? path.resolve(dir).toLowerCase() : path.resolve(dir))) continue;
      // a junction inside (node_modules) is unlinked, not followed
      fs.rmSync(dir, { recursive: true, force: true });
      removed.push(name);
    } catch {
      /* still held by a process — next time */
    }
  }
  return removed;
}

/** Creates the `.qed/` layout (idempotent). Returns true if something was created. */
export function ensureLayout(root: string): boolean {
  let created = false;
  for (const d of [qedDir(root), tasksDir(root), recordsDir(root), sessionsDir(root)]) {
    if (!fs.existsSync(d)) {
      fs.mkdirSync(d, { recursive: true });
      created = true;
    }
  }
  if (!fs.existsSync(configPath(root))) {
    fs.writeFileSync(configPath(root), DEFAULT_CONFIG_YAML, 'utf8');
    created = true;
  }
  return created;
}

// ---------- atomic io -----------------------------------------------------------

let atomicSeq = 0;
const WIN_RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const ATOMIC_WAIT = new Int32Array(new SharedArrayBuffer(4));

export function writeFileAtomic(file: string, content: string, opts?: { mode?: number }): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${++atomicSeq}`;
  const mode = opts?.mode !== undefined && process.platform !== 'win32' ? opts.mode : undefined;
  fs.writeFileSync(tmp, content, mode !== undefined ? { encoding: 'utf8', mode } : 'utf8');
  if (mode !== undefined) {
    try {
      fs.chmodSync(tmp, mode);
    } catch {
      /* best effort on non-POSIX mounts */
    }
  }
  for (let attempt = 1; ; attempt++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? '';
      if (process.platform !== 'win32' || attempt >= 10 || !WIN_RENAME_RETRY_CODES.has(code)) {
        try {
          fs.rmSync(tmp, { force: true });
        } catch {
          /* best effort cleanup */
        }
        throw e;
      }
      Atomics.wait(ATOMIC_WAIT, 0, 0, attempt * 15);
    }
  }
}

/**
 * Creates `file` with `content` only when no such file exists: true — created, false — the name is taken. Readers
 * never see it half-written: a hard link to a finished temp file is the atomic exclusive create; a volume without hard
 * links (FAT, some network shares) falls back to an exclusive open written at once.
 */
export function createFileExclusive(file: string, content: string): boolean {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, content, 'utf8');
  try {
    fs.linkSync(tmp, file);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
    try {
      fs.writeFileSync(file, content, { encoding: 'utf8', flag: 'wx' });
      return true;
    } catch (e2) {
      if ((e2 as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw e2;
    }
  } finally {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* a temp file left behind is skipped by every reader (`*.tmp-*`) */
    }
  }
}

export function readText(file: string): string {
  return fs.readFileSync(file, 'utf8');
}

// ---------- config ----------------------------------------------------------------

export function loadConfig(root: string): QedConfig {
  const p = configPath(root);
  if (!fs.existsSync(p)) return mergeConfig({});
  try {
    return mergeConfig(YAML.parse(fs.readFileSync(p, 'utf8')));
  } catch (e) {
    throw new SchemaError(`config.yaml: ${(e as Error).message}`, p);
  }
}

const RELEASE_COMMENT = '# что делает «Готово» после слияния ветки (SPEC §«Классы и настройки»); пишет команда qed release — руками не правится';

/**
 * Writes the `release` section of config.yaml (`qed release set`) and nothing else: the rest of the file — the
 * person's settings, their comments and spacing — stays byte for byte (a YAML round trip would realign the comments).
 * The old section (a top-level `release:` with its indented lines and the comment line QED put above it) goes, the new
 * one is appended at the end. `merge` keeps only the mode (the answer «только слияние»).
 */
export function writeReleaseConfig(root: string, r: Pick<ReleaseConfig, 'mode' | 'command' | 'summary' | 'skip' | 'timeout_sec'>): QedConfig {
  const p = configPath(root);
  const original = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : DEFAULT_CONFIG_YAML;
  // the file's own line ends stay: a CRLF file rewritten in LF would be a change of every line in git
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const text = original.replace(/\r\n/g, '\n');
  const raw = (() => {
    try {
      return YAML.parse(text) as unknown;
    } catch (e) {
      throw new SchemaError(`config.yaml: ${(e as Error).message}`, p);
    }
  })();
  if (raw != null && (typeof raw !== 'object' || Array.isArray(raw))) throw new SchemaError('config.yaml: файл должен состоять из разделов «ключ: значение»', p);
  const lines = text.split('\n');
  const at = lines.findIndex((l) => /^release\s*:/.test(l));
  if (at >= 0) {
    let end = at + 1;
    // the section's lines: indented, blank, or comments indented with them; the next top-level line ends it
    while (end < lines.length && (lines[end] === '' || /^\s/.test(lines[end]))) end++;
    while (end > at + 1 && lines[end - 1] === '') end--;
    const from = at > 0 && lines[at - 1] === RELEASE_COMMENT ? at - 1 : at;
    lines.splice(from, end - from);
  }
  const section: Record<string, unknown> =
    r.mode === 'merge' ? { mode: 'merge', summary: r.summary } : { mode: 'command', command: r.command, summary: r.summary, skip: [...r.skip], timeout_sec: r.timeout_sec };
  if (!section.summary) delete section.summary;
  const block = YAML.stringify({ release: section }, { lineWidth: 0 }).trimEnd();
  const rest = lines.join('\n').replace(/\n+$/, '');
  writeFileAtomic(p, `${rest ? `${rest}\n` : ''}${RELEASE_COMMENT}\n${block}\n`.replace(/\n/g, eol));
  return loadConfig(root);
}

// ---------- release state (SPEC §«Раскладка»: `.qed/release/`, not in git) ------------------------

export const RELEASE_DIR = 'release';
export const releaseDir = (root: string) => path.join(root, QED_DIR, RELEASE_DIR);
export const releasePath = (root: string, taskId: string) => path.join(releaseDir(root), `${taskId}.json`);
/** the whole output of the last release command of the task */
export const releaseLogPath = (root: string, taskId: string) => path.join(releaseDir(root), `${taskId}.log`);

/**
 * `.qed/release/` with a `.gitignore` of its own («*»): the state of this PC stays out of git in every project, the
 * project's own `.gitignore` (a tracked file) is not touched.
 */
export function ensureReleaseDir(root: string): string {
  const dir = releaseDir(root);
  fs.mkdirSync(dir, { recursive: true });
  const ignore = path.join(dir, '.gitignore');
  if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, '*\n', 'utf8');
  return dir;
}

export function writeRelease(root: string, run: ReleaseRun): ReleaseRun {
  ensureReleaseDir(root);
  writeFileAtomic(releasePath(root, run.task), JSON.stringify(run, null, 2));
  return run;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** A release that says «running» while its process is gone was cut off (killed, the PC went down): it failed. */
function settled(run: ReleaseRun): ReleaseRun {
  if (run.status !== 'running' || (run.pid && pidAlive(run.pid))) return run;
  return { ...run, status: 'failed', reason: 'выкладка прервана: процесс закончился, не записав итог' };
}

export function readRelease(root: string, taskId: string): ReleaseRun | null {
  try {
    const run = normalizeReleaseRun(JSON.parse(fs.readFileSync(releasePath(root, taskId), 'utf8')));
    return run && run.task === taskId ? settled(run) : null;
  } catch {
    return null;
  }
}

export function listReleases(root: string): ReleaseRun[] {
  let names: string[];
  try {
    names = fs.readdirSync(releaseDir(root));
  } catch {
    return [];
  }
  const out: ReleaseRun[] = [];
  for (const f of names.sort()) {
    const m = /^(T-\d{3,})\.json$/.exec(f);
    const run = m ? readRelease(root, m[1]) : null;
    if (run) out.push(run);
  }
  return out;
}

// ---------- active merge marker (T-378: `.qed/sessions/close/merging.json`, not in git) ----------

export interface ActiveMergeFile {
  tasks: string[];
  pid: number;
  started: string;
}

export const ACTIVE_MERGE_FILE = 'merging.json';
export const activeMergePath = (root: string) => path.join(sessionsDir(root), 'close', ACTIVE_MERGE_FILE);

/** Currently running CLI merge / merge-check in `root` (verified via `pidAlive`); null — none or stale. */
export function readActiveMerge(root: string): ActiveMergeFile | null {
  try {
    const raw = JSON.parse(fs.readFileSync(activeMergePath(root), 'utf8')) as Partial<ActiveMergeFile>;
    if (!Array.isArray(raw.tasks) || typeof raw.pid !== 'number' || !Number.isInteger(raw.pid) || raw.pid <= 0) return null;
    if (!pidAlive(raw.pid)) return null;
    const tasks = raw.tasks.filter((t): t is string => typeof t === 'string' && TASK_ID_RE.test(t));
    if (!tasks.length) return null;
    const started = typeof raw.started === 'string' && raw.started ? raw.started : nowIso();
    return { tasks, pid: raw.pid, started };
  } catch {
    return null;
  }
}

export function writeActiveMerge(root: string, tasks: readonly string[], started: string = nowIso()): ActiveMergeFile | null {
  const ids = [...new Set(tasks.filter((t) => TASK_ID_RE.test(t)))];
  if (!ids.length) return null;
  const file: ActiveMergeFile = { tasks: ids, pid: process.pid, started };
  try {
    writeFileAtomic(activeMergePath(root), JSON.stringify(file));
    return file;
  } catch {
    return null;
  }
}

/** Clears `merging.json` if owned by `pid` (default `process.pid`) or if its owner process is dead. */
export function clearActiveMerge(root: string, pid: number = process.pid): void {
  const p = activeMergePath(root);
  try {
    const raw = JSON.parse(fs.readFileSync(p, 'utf8')) as Partial<ActiveMergeFile>;
    if (typeof raw.pid === 'number' && raw.pid !== pid && pidAlive(raw.pid)) return;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
  }
  try {
    fs.rmSync(p, { force: true });
  } catch {
    /* best effort */
  }
}

// ---------- second opinion state (T-072, SPEC §«Раскладка»: `.qed/review/`, not in git) -----------------------

export const REVIEW_DIR = 'review';
export const reviewDir = (root: string) => path.join(root, QED_DIR, REVIEW_DIR);
export const reviewPath = (root: string, taskId: string) => path.join(reviewDir(root), `${taskId}.json`);
/** a file of the review next to its state: `T-072.r1.codex.md` (an answer), `T-072.r1.task.md` (what the models got) */
export const reviewFilePath = (root: string, name: string) => path.join(reviewDir(root), path.basename(name));

/** `.qed/review/` with its own `.gitignore` «*», as `.qed/release/`: `qed done` (`git add -A`) never commits it. */
export function ensureReviewDir(root: string): string {
  const dir = reviewDir(root);
  fs.mkdirSync(dir, { recursive: true });
  const ignore = path.join(dir, '.gitignore');
  if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, '*\n', 'utf8');
  return dir;
}

/**
 * Where the main checkout stood when a task working there was started (T-115): the tree of its files then, the
 * uncommitted ones of other work too (`currentTree`). The second opinion diffs from it, so what lay there before the
 * task is not the task's. `.qed/review/T-NNN.start.json`; written by `qed start` from the queue, kept over a pause.
 */
export interface TaskStart {
  tree: string;
  head: string | null;
  at: string;
}

export const taskStartPath = (root: string, taskId: string) => reviewFilePath(root, `${taskId}.start.json`);

export function writeTaskStart(root: string, taskId: string, start: TaskStart): void {
  ensureReviewDir(root);
  writeFileAtomic(taskStartPath(root, taskId), JSON.stringify(start, null, 2));
}

export function readTaskStart(root: string, taskId: string): TaskStart | null {
  try {
    const v = JSON.parse(fs.readFileSync(taskStartPath(root, taskId), 'utf8')) as Partial<TaskStart>;
    if (typeof v.tree !== 'string' || !/^[0-9a-f]{40,64}$/.test(v.tree)) return null;
    return { tree: v.tree, head: typeof v.head === 'string' ? v.head : null, at: typeof v.at === 'string' ? v.at : '' };
  } catch {
    return null;
  }
}

export function writeReview(root: string, run: ReviewRun): ReviewRun {
  ensureReviewDir(root);
  writeFileAtomic(reviewPath(root, run.task), JSON.stringify(run, null, 2));
  return run;
}

/** A review that says «running» while its `qed review` process is gone was cut off (the server or the PC went down). */
function settledReview(run: ReviewRun): ReviewRun {
  if (run.status !== 'running' || (run.pid && pidAlive(run.pid))) return run;
  const reason = 'проверка прервана: процесс закончился, не записав итог';
  const helpers = run.helpers.map((h) => (h.status === 'running' || h.status === 'waiting' ? { ...h, status: 'stopped' as const, reason } : h));
  return { ...run, status: 'stopped', reason, helpers };
}

export function readReview(root: string, taskId: string): ReviewRun | null {
  try {
    const run = normalizeReviewRun(JSON.parse(fs.readFileSync(reviewPath(root, taskId), 'utf8')));
    return run && run.task === taskId ? settledReview(run) : null;
  } catch {
    return null;
  }
}

export function listReviews(root: string): ReviewRun[] {
  let names: string[];
  try {
    names = fs.readdirSync(reviewDir(root));
  } catch {
    return [];
  }
  const out: ReviewRun[] = [];
  for (const f of names.sort()) {
    const m = /^(T-\d{3,})\.json$/.exec(f);
    const run = m ? readReview(root, m[1]) : null;
    if (run) out.push(run);
  }
  return out;
}

// ---------- pictures of tasks (T-094, SPEC §«Раскладка»: `.qed/images/`, not in git) -----------------------

export const IMAGES_DIR = 'images';
/** `.qed/images/` of the main checkout: one place for the project, whichever copy asks (a session runs in its worktree). */
export const imagesDir = (root: string) => path.join(mainCheckoutOf(root), QED_DIR, IMAGES_DIR);
export const taskImagesDir = (root: string, taskId: string) => path.join(imagesDir(root), taskId);

/** `.qed/images/` with its own `.gitignore` «*», as `.qed/review/`: screenshots never reach git (`qed done` adds all). */
export function ensureImagesDir(root: string): string {
  const dir = imagesDir(root);
  fs.mkdirSync(dir, { recursive: true });
  const ignore = path.join(dir, '.gitignore');
  if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, '*\n', 'utf8');
  return dir;
}

const imageNumber = (name: string) => Number.parseInt(name, 10);

/** The picture files of a task, by their number (`TASK_IMAGE_NAME_RE` only — a stray file is not a picture of it); none — []. */
export function taskImageFiles(root: string, taskId: string): string[] {
  if (!TASK_ID_RE.test(taskId)) return [];
  let names: string[];
  try {
    names = fs.readdirSync(taskImagesDir(root, taskId));
  } catch {
    return [];
  }
  return names.filter((n) => TASK_IMAGE_NAME_RE.test(n)).sort((a, b) => imageNumber(a) - imageNumber(b));
}

/** The pictures of every task of the project, by task id; a task without them is not listed. */
export function listTaskImages(root: string): TaskImages[] {
  let dirs: fs.Dirent[];
  try {
    dirs = fs.readdirSync(imagesDir(root), { withFileTypes: true });
  } catch {
    return [];
  }
  const out: TaskImages[] = [];
  for (const d of dirs.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (!d.isDirectory() || !TASK_ID_RE.test(d.name)) continue;
    const files = taskImageFiles(root, d.name);
    if (files.length) out.push({ task: d.name, files });
  }
  return out;
}

/**
 * Writes pictures of a task after the ones it has (numbers go on: `3.png` after `2.jpg`), each whole or not at all
 * (temp file + rename): the names written, in order. `ext` — the kind told by the bytes (png, jpg, gif, webp).
 */
export function addTaskImages(root: string, taskId: string, images: ReadonlyArray<{ ext: string; bytes: Uint8Array }>): string[] {
  if (!TASK_ID_RE.test(taskId)) throw new Error(`номер задачи должен быть вида T-001: ${taskId}`);
  if (!images.length) return [];
  ensureImagesDir(root);
  const dir = taskImagesDir(root, taskId);
  fs.mkdirSync(dir, { recursive: true });
  let n = taskImageFiles(root, taskId).reduce((max, f) => Math.max(max, imageNumber(f)), 0);
  const names: string[] = [];
  for (const img of images) {
    const name = `${++n}.${img.ext}`;
    if (!TASK_IMAGE_NAME_RE.test(name)) throw new Error(`картинка задачи ${taskId}: имя ${name} не подходит`);
    const file = path.join(dir, name);
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, img.bytes);
    fs.renameSync(tmp, file);
    names.push(name);
  }
  return names;
}

// ---------- tasks -----------------------------------------------------------------

function listMd(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.md'))
    .sort()
    .map((f) => path.join(dir, f));
}

export interface ParseOpts {
  /** require `<id>.md` file name (default true; false for loose fixtures) */
  checkName?: boolean;
}

export function parseTaskFile(file: string, opts: ParseOpts = {}): Task {
  const { data, body } = parseFrontmatter(readText(file), file);
  const t = normalizeTask(data, body, file);
  const expected = path.basename(file, '.md');
  if (opts.checkName !== false && t.id !== expected) throw new SchemaError(`id ${t.id} не совпадает с именем файла ${expected}.md`, file);
  return t;
}

export function parseTaskText(text: string, file = ''): Task {
  const { data, body } = parseFrontmatter(text, file);
  return normalizeTask(data, body, file);
}

export function listTasks(root: string): Task[] {
  return listMd(tasksDir(root)).map((f) => parseTaskFile(f));
}

export function readTask(root: string, id: string): Task {
  const p = taskPath(root, id);
  if (!fs.existsSync(p)) throw new Error(`задача ${id} не найдена (${p})`);
  return parseTaskFile(p);
}

export function taskExists(root: string, id: string): boolean {
  return fs.existsSync(taskPath(root, id));
}

export function serializeTask(t: Task): string {
  return serializeFrontmatter(taskFrontmatter(t), t.body);
}

/** Writes the task; bumps `updated`; sets `path`. */
export function writeTask(root: string, t: Task, opts: { touch?: boolean } = {}): Task {
  const out: Task = { ...t, updated: opts.touch === false ? t.updated : nowIso(), path: taskPath(root, t.id) };
  writeFileAtomic(out.path, serializeTask(out));
  return out;
}

export function nextTaskId(root: string): string {
  let max = 0;
  for (const f of listMd(tasksDir(root))) {
    const m = /^T-(\d+)\.md$/.exec(path.basename(f));
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `T-${String(max + 1).padStart(3, '0')}`;
}

export interface NewTaskOptions {
  title: string;
  text?: string;
  tags?: string[];
  parent?: string | null;
  depends_on?: string[];
  related?: string[];
  /** the kind chosen by hand (`qed new --kind`): written with `kind_manual`, the link search keeps it */
  kind?: TaskKind;
  /** a deferred task (T-202, `qed new --at`): the moment the board's server starts it, ISO timestamp with offset */
  start_at?: string;
}

/**
 * sha256 (hex) of a task text as compared — after `normalizeText`. The text an edit started from travels as this
 * (`qed edit --base-sha`): a hash fits the command line where a second long text might not. Here, not in schema.ts:
 * the board type-checks schema.ts without Node's modules.
 */
export function textSha(text: string): string {
  return createHash('sha256').update(normalizeText(text), 'utf8').digest('hex');
}

export const TASK_BODY_TEMPLATE = (text: string) =>
  `## Задача\n${text.trim()}\n\n## Связи\n\n## Критерии готовности\n- [ ] \n\n## Заметки\n`;

/** How many numbers in a row `newTask` tries when other processes take them first. */
const NEW_TASK_ATTEMPTS = 20;

/**
 * A new card in the queue under the next free number. The number is taken by creating its file exclusively: two
 * `qed new` at once (the board and a Claude session, or parallel calls of one session) see the same highest number,
 * and the later one moves on to the next number instead of overwriting the card of the first.
 */
export function newTask(root: string, o: NewTaskOptions): Task {
  for (let attempt = 0; attempt < NEW_TASK_ATTEMPTS; attempt++) {
    const now = nowIso();
    const id = nextTaskId(root);
    const t: Task = {
      id,
      title: o.title.trim(),
      status: 'backlog',
      created: now,
      updated: now,
      // as a card reads back: `kind` only for an analysis
      ...(o.kind === 'analysis' ? { kind: 'analysis' as const } : {}),
      ...(o.kind ? { kind_manual: true } : {}),
      ...(o.start_at ? { start_at: o.start_at } : {}),
      parent: o.parent ?? null,
      depends_on: o.depends_on ?? [],
      related: o.related ?? [],
      tags: o.tags ?? [],
      files: [],
      decisions: [],
      sessions: [],
      linked: false,
      merge: 'none',
      body: TASK_BODY_TEMPLATE(o.text ?? o.title),
      path: taskPath(root, id),
    };
    if (createFileExclusive(t.path, serializeTask(t))) return t;
  }
  throw new Error(`номер новой задачи не выбран: ${NEW_TASK_ATTEMPTS} номеров подряд заняли другие процессы — повтори`);
}

/** Validated status change. Throws on illegal transition. */
export function setTaskStatus(root: string, id: string, to: TaskStatus): Task {
  const t = readTask(root, id);
  if (t.status === to) return t;
  if (!canTransition(t.status, to)) throw new Error(`${id}: переход «${TASK_STATUS_LABEL[t.status]}» → «${TASK_STATUS_LABEL[to]}» запрещён`);
  return writeTask(root, { ...t, status: to });
}

// ---------- records -------------------------------------------------------------------

export function parseRecordFile(file: string, opts: ParseOpts = {}): DecisionRecord {
  const { data, body } = parseFrontmatter(readText(file), file);
  const r = normalizeRecord(data, body, file);
  const expected = path.basename(file, '.md');
  if (opts.checkName !== false && r.id !== expected) throw new SchemaError(`id ${r.id} не совпадает с именем файла ${expected}.md`, file);
  return r;
}

export function parseRecordText(text: string, file = ''): DecisionRecord {
  const { data, body } = parseFrontmatter(text, file);
  return normalizeRecord(data, body, file);
}

export function listRecords(root: string): DecisionRecord[] {
  return listMd(recordsDir(root)).map((f) => parseRecordFile(f));
}

export function listRecordsForTask(root: string, taskId: string): DecisionRecord[] {
  return listRecords(root).filter((r) => r.task === taskId);
}

export function readRecord(root: string, id: string): DecisionRecord {
  const p = recordPath(root, id);
  if (!fs.existsSync(p)) throw new Error(`запись ${id} не найдена (${p})`);
  return parseRecordFile(p);
}

export function recordExists(root: string, id: string): boolean {
  return fs.existsSync(recordPath(root, id));
}

export function serializeRecord(r: DecisionRecord): string {
  return serializeFrontmatter(recordFrontmatter(r), r.body);
}

export function writeRecord(root: string, r: DecisionRecord): DecisionRecord {
  const out: DecisionRecord = { ...r, path: recordPath(root, r.id) };
  writeFileAtomic(out.path, serializeRecord(out));
  return out;
}

/** D-<today>-T042 (task id without the dash), with -2, -3… when taken. */
export function nextRecordId(root: string, taskId: string, date: string = today()): string {
  const base = `D-${date}-${taskId.replace(/^T-/, 'T')}`;
  if (!recordExists(root, base)) return base;
  for (let n = 2; ; n++) {
    const id = `${base}-${n}`;
    if (!recordExists(root, id)) return id;
  }
}

// ---------- sessions ------------------------------------------------------------------

export function readSession(root: string, sessionId: string): SessionFile | null {
  const p = sessionPath(root, sessionId);
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8')) as SessionFile;
  } catch {
    return null;
  }
}

export function writeSession(root: string, s: SessionFile): SessionFile {
  const out = { ...s, updated: nowIso() };
  writeFileAtomic(sessionPath(root, s.session_id), JSON.stringify(out, null, 2));
  return out;
}

export function listSessions(root: string): SessionFile[] {
  const dir = sessionsDir(root);
  if (!fs.existsSync(dir)) return [];
  const out: SessionFile[] = [];
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.json')) continue;
    try {
      out.push(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
    } catch {
      /* skip broken */
    }
  }
  return out.sort((a, b) => (a.started < b.started ? 1 : -1));
}

/** Sessions whose task is `taskId`, newest first. */
export function sessionsForTask(root: string, taskId: string): SessionFile[] {
  return listSessions(root).filter((s) => s.task === taskId);
}

// ---------- gitignore -----------------------------------------------------------------

/** Adds QED lines to `.gitignore` (idempotent). Returns true if changed. */
export function ensureGitignore(root: string): boolean {
  const p = path.join(root, '.gitignore');
  const existing = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
  const lines = existing.split(/\r?\n/);
  const missing = GITIGNORE_LINES.filter((l) => !lines.includes(l));
  if (missing.length === 0) return false;
  const sep = existing.length === 0 || existing.endsWith('\n') ? '' : '\n';
  fs.writeFileSync(p, `${existing}${sep}# QED: живое состояние сессий и рабочие копии задач\n${missing.join('\n')}\n`, 'utf8');
  return true;
}
