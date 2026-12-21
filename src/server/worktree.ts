/**
 * Worktree orchestration (SPEC §«Параллельная работа»): where a task session runs — the main checkout or `.qed/wt/<task>`.
 * Its git runs in the background (`gitAsync`): `git worktree add` checks out the whole project, and a synchronous one
 * stopped every terminal while a session was being opened (T-054).
 */
import fs from 'node:fs';
import path from 'node:path';
import { findSection, mergeBuildsOn, parseSections, withNotesOf, type SessionState, type Task, type TaskStatus } from '../shared/schema.js';
import { gitCommitOptions, refusedRepo, unlinkWorktreeLinks } from '../shared/git.js';
import { CONFIG_FILE } from '../shared/schema.js';
import { GITIGNORE_LINES, QED_DIR, SESSIONS_DIR, isLeftoverWorktree, removeLeftoverWorktreeDirs, taskPath, worktreePath, worktreesDir } from '../shared/store.js';
import { gitAsync } from './gitasync.js';
import { isLiveState } from './graph.js';

export interface CwdChoiceInput {
  root: string;
  task: string;
  mode: 'worktree' | 'shared';
  /** every session the server knows for this repo (any state): did this task already work in the main checkout, and the
   *  warning when the main folder is shared */
  sessions: Array<{ task: string | null; state: SessionState; cwd: string }>;
  /** `.qed/wt/<task>` already exists (merge pending or an earlier session) */
  worktreeExists: boolean;
  /** a worktree can be made: the repo has commits, `.qed/` is committed and lies at the top of the work tree */
  canWorktree: boolean;
  /** why not, in words (see {@link worktreeBlocker}) */
  whyNot?: string;
  /** done → the session only revisits it; «в работе» alone says nothing about where the work is (the board starts a task
   *  before it opens its session) */
  status?: TaskStatus;
  /** the branch `qed/<task>` exists (made by an earlier worktree of this task) */
  branchExists?: boolean;
}

export interface CwdChoice {
  cwd: string;
  worktree: boolean;
  /** the worktree must be created before use */
  create: boolean;
  /** why the main checkout is used although a worktree was wanted */
  note?: string;
}

function normPath(p: string): string {
  const r = path.resolve(p);
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

/** `p` equals `dir` or lies inside it (pure path check, no filesystem). */
export function withinPath(p: string, dir: string): boolean {
  if (!p) return false;
  const a = normPath(p);
  const b = normPath(dir);
  return a === b || a.startsWith(b.endsWith(path.sep) ? b : b + path.sep);
}

/** A session occupies the main checkout when its cwd is in the repo (any subfolder) but not inside `.qed/wt/`. */
export function occupiesMain(cwd: string, root: string): boolean {
  return withinPath(cwd, root) && !withinPath(cwd, worktreesDir(root));
}

/**
 * Pure decision (SPEC §«Параллельная работа»): every task works in its own worktree, the main checkout only receives merged branches.
 * 1. shared mode → main checkout;
 * 2. the task already has a worktree → always that worktree;
 * 3. a closed task → main checkout (the session only revisits it);
 * 4. the task's work is already in the main checkout — a session of it ran there (started by hand, `mode: shared`, an
 *    older QED) and it has no branch `qed/<task>` → it goes on there, in work or paused and started again. The status
 *    is no sign of it: the board moves a card to «в работе» before it opens the session, and such a task gets its
 *    worktree like any new one;
 * 5. no worktree is possible (no commits, `.qed/` in a subfolder, `.qed/config.yaml` not in git and QED could not
 *    commit it — see {@link commitQedConfig}) → main checkout, always with a warning why; «вместе с другой задачей»
 *    when a live session of ANOTHER task is there too (cwd anywhere in the repo outside `.qed/wt/`);
 * 6. otherwise → a new worktree.
 * The choice does not depend on the other tasks' sessions, so two tasks started at the same moment cannot both land in
 * main.
 */
export function chooseCwd(i: CwdChoiceInput): CwdChoice {
  const main: CwdChoice = { cwd: i.root, worktree: false, create: false };
  if (i.mode === 'shared') return main;
  const wt = worktreePath(i.root, i.task);
  if (i.worktreeExists) return { cwd: wt, worktree: true, create: false };
  if (i.status === 'done') return main;
  if (!i.branchExists && i.sessions.some((s) => s.task === i.task && occupiesMain(s.cwd, i.root))) return main;
  if (!i.canWorktree) {
    // said always (T-115): a session silently in the main checkout made Claude start a worktree of its own by hand
    const mainBusy = i.sessions.some((s) => isLiveState(s.state) && s.task !== i.task && occupiesMain(s.cwd, i.root));
    return { ...main, note: `работает в основной папке${mainBusy ? ' вместе с другой задачей' : ''} — ${i.whyNot ?? NO_COMMITS}` };
  }
  return { cwd: wt, worktree: true, create: true };
}

export function worktreeExists(root: string, task: string): boolean {
  const wt = worktreePath(root, task);
  return fs.existsSync(path.join(wt, '.git')) || fs.existsSync(path.join(wt, QED_DIR));
}

const NO_COMMITS = 'для своей рабочей копии нужен хотя бы один коммит';
const NOT_TRUSTED = 'git не работает в папке проекта: она принадлежит другой учётной записи Windows';

/**
 * Why a worktree of this repo would not work, in words; null when it would. git refusing the folder's owner is not «no
 * commits» (`refusedRepo`: the board trusts such a folder first, `App.trustGit`). A worktree is a checkout of HEAD: without
 * commits git cannot make it; without `.qed/` in HEAD the copy has no `.qed/config.yaml` and its `qed` commands climb to
 * the main checkout; with `.qed/` in a subfolder the copy's QED root is not the worktree root.
 */
export async function worktreeBlocker(root: string): Promise<string | null> {
  const [head, prefix, config] = await Promise.all([
    gitAsync(['rev-parse', 'HEAD'], root),
    gitAsync(['rev-parse', '--show-prefix'], root),
    gitAsync(['cat-file', '-e', `HEAD:${QED_DIR}/config.yaml`], root),
  ]);
  if (refusedRepo(head.stderr)) return NOT_TRUSTED;
  if (head.code !== 0 || !head.stdout.trim()) return NO_COMMITS;
  if (prefix.stdout.trim()) return 'рабочие копии не работают, когда папка .qed лежит не в корне репозитория';
  if (config.code !== 0) return QED_NOT_IN_GIT;
  return null;
}

/** The blocker {@link commitQedConfig} lifts. */
export const QED_NOT_IN_GIT = 'для своей рабочей копии настройки QED (.qed/config.yaml) должны быть в git';
const CONFIG_REL = `${QED_DIR}/${CONFIG_FILE}`;
const CONFIG_MESSAGE = 'QED: настройки проекта в git — для своих рабочих копий задач';

/**
 * The project's QED settings into git, before its first worktree (T-115). A worktree is a checkout of HEAD: without
 * `.qed/config.yaml` there its `qed` commands climb to the main checkout, so the first task of a project that had not
 * committed `.qed/` yet went to the main checkout among whatever else lay uncommitted there. Commits that one file
 * alone — `git commit -- <path>`: other staged or changed files of the main checkout stay as they are — without the
 * project's hooks, as every commit of QED. Not on a branch, in the middle of a merge or rebase, the file ignored by the
 * project — no commit. null — the file is in HEAD now; else why not, in words.
 */
export function commitQedConfig(root: string): Promise<string | null> {
  return inWorktreeQueue(root, async () => {
    if ((await gitAsync(['cat-file', '-e', `HEAD:${CONFIG_REL}`], root)).code === 0) return null; // a session opened meanwhile did it
    if ((await gitAsync(['symbolic-ref', '-q', 'HEAD'], root)).code !== 0) return `${QED_NOT_IN_GIT}, а основная папка не на ветке — QED не стал коммитить`;
    if ((await gitAsync(['check-ignore', '-q', '--', CONFIG_REL], root)).code === 0) return `${QED_NOT_IN_GIT}, а .gitignore проекта скрывает папку .qed`;
    const staged = (await gitAsync(['ls-files', '--', CONFIG_REL], root)).stdout.trim() !== '';
    const add = await gitAsync(['add', '--', CONFIG_REL], root);
    const c = add.code === 0 ? await gitAsync(['commit', '--quiet', ...gitCommitOptions(), '-m', CONFIG_MESSAGE, '--', CONFIG_REL], root) : add;
    if (c.code === 0) return null;
    if (!staged) await gitAsync(['reset', '-q', '--', CONFIG_REL], root); // the folder as it was
    const why = (c.stderr || c.stdout).trim().split(/\r?\n/)[0] || `код выхода ${c.code}`;
    return `${QED_NOT_IN_GIT}, а git не закоммитил его: ${why.length > 120 ? `${why.slice(0, 119)}…` : why}`;
  });
}

/**
 * QED's own ignore lines (`GITIGNORE_LINES`: the sessions' live state, the worktrees) in `<git common dir>/info/exclude`,
 * which every worktree of the repo reads: the project's `.gitignore` at HEAD may lack them (`qed init` writes them, the
 * person commits them some day), and the closing in a worktree (`git add -A`) would commit `.qed/sessions/*.json`.
 */
async function excludeQedState(root: string): Promise<void> {
  const r = await gitAsync(['rev-parse', '--git-common-dir'], root);
  if (r.code !== 0 || !r.stdout.trim()) return;
  const file = path.join(path.resolve(root, r.stdout.trim()), 'info', 'exclude');
  let cur = '';
  try {
    cur = fs.readFileSync(file, 'utf8');
  } catch {
    /* no file yet */
  }
  const have = new Set(cur.split(/\r?\n/).map((l) => l.trim()));
  const missing = GITIGNORE_LINES.filter((l) => !have.has(l));
  if (!missing.length) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${cur && !cur.endsWith('\n') ? '\n' : ''}# QED: живое состояние сессий и рабочие копии задач\n${missing.join('\n')}\n`, 'utf8');
  } catch {
    /* the project's own .gitignore may have them; a closing names what it commits */
  }
}

/** The branch exists in the repo of `root`. */
export async function hasBranch(root: string, branch: string): Promise<boolean> {
  return (await gitAsync(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], root)).code === 0;
}

/** Worktree changes of one repo go one after another, as they did while git ran synchronously. */
const worktreeQueues = new Map<string, Promise<unknown>>();
function inWorktreeQueue<T>(root: string, fn: () => Promise<T>): Promise<T> {
  const key = process.platform === 'win32' ? path.resolve(root).toLowerCase() : path.resolve(root);
  const next = (worktreeQueues.get(key) ?? Promise.resolve()).then(fn, fn);
  const tail = next.then(
    () => undefined,
    () => undefined,
  );
  worktreeQueues.set(key, tail);
  void tail.then(() => {
    if (worktreeQueues.get(key) === tail) worktreeQueues.delete(key);
  });
  return next;
}

/**
 * Creates `.qed/wt/<task>` on branch `qed/<task>` from HEAD (reuses the branch if it already exists).
 * The card of the task is copied from the main checkout when the worktree lacks it or (on creation) always:
 * `git worktree add` starts from HEAD, so a card created or linked after the last commit would be missing there
 * and `qed start` inside the worktree would fail. Also makes sure the worktree has `.qed/sessions/` (gitignored).
 * `from` (T-207, `qed open --base`): a new branch starts there — another task's branch — instead of HEAD; an existing
 * branch is reused as it is.
 */
export function ensureWorktree(root: string, task: string, from = 'HEAD'): Promise<string> {
  return inWorktreeQueue(root, async () => {
    const dir = worktreePath(root, task);
    const branch = `qed/${task}`;
    let created = false;
    if (!worktreeExists(root, task)) {
      await excludeQedState(root);
      fs.mkdirSync(worktreesDir(root), { recursive: true });
      await gitAsync(['worktree', 'prune'], root); // a hand-deleted dir stays registered and blocks `worktree add`
      // the stop for git in `.qed/wt/`, and a leftover of an earlier worktree of this number (T-116): it blocks `worktree add`
      removeLeftoverWorktreeDirs(root, task);
      if (isLeftoverWorktree(dir)) throw new Error(`папка ${dir} осталась от прошлой рабочой копии, её файлы держит другая программа — закрой её и повтори`);
      const r = (await hasBranch(root, branch)) ? await gitAsync(['worktree', 'add', dir, branch], root) : await gitAsync(['worktree', 'add', '-b', branch, dir, from], root);
      if (r.code !== 0) throw new Error(`git worktree add: ${(r.stderr || r.stdout).trim() || `код выхода ${r.code}`}`);
      created = true;
    }
    fs.mkdirSync(path.join(dir, QED_DIR, SESSIONS_DIR), { recursive: true });
    syncCardToWorktree(root, dir, task, created);
    return dir;
  });
}

/** Pauses between tries of removing a worktree: a file of it held a moment (an antivirus scan, a watch) lets go. */
const REMOVE_RETRY_MS = [100, 300, 900];

/**
 * `git worktree remove --force` of a worktree made by the attempt that failed, until its folder is gone (T-150). On
 * Windows a file held a moment fails it half way: git deletes `.git` first and stops, the rest stays — QED's `.qed/`
 * among it, so the folder is no leftover the sweep would take (`isLeftoverWorktree`). Nothing in it is anyone's work:
 * what git let go of goes by hand, its registration by `git worktree prune`; then the next try after a pause.
 */
async function removeMadeWorktree(root: string, dir: string): Promise<void> {
  let last = '';
  for (let i = 0; ; i++) {
    if (fs.existsSync(path.join(dir, '.git'))) {
      // links first: git on Windows goes through a junction and deletes what it points to (T-159)
      const links = unlinkWorktreeLinks(dir);
      if (links.length) last = `ссылку ${links[0]} снять не удалось — git удалил бы то, на что она указывает`;
      else {
        const r = await gitAsync(['worktree', 'remove', '--force', dir], root);
        if (r.code !== 0) last = `git worktree remove → код выхода ${r.code}: ${(r.stderr || r.stdout).trim()}`;
      }
    }
    if (fs.existsSync(dir) && !fs.existsSync(path.join(dir, '.git'))) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (e) {
        last = `папка ${dir} не удалена: ${(e as Error).message}`;
      }
      await gitAsync(['worktree', 'prune'], root);
    }
    if (!fs.existsSync(dir)) return;
    if (i >= REMOVE_RETRY_MS.length) throw new Error(last || `папка ${dir} осталась`);
    await new Promise((r) => setTimeout(r, REMOVE_RETRY_MS[i]));
  }
}

/**
 * Removes a worktree that was created for an attempt that failed before any work happened
 * (`qed start` refused): `git worktree remove --force` + the branch when this attempt made it (a branch that was
 * there before may hold commits). Errors are logged, never thrown.
 */
export function discardWorktree(root: string, task: string, log: { log(line: string): void }, deleteBranch = true): Promise<void> {
  return inWorktreeQueue(root, async () => {
    const dir = worktreePath(root, task);
    const fail = (what: string, r: { code: number; stdout: string; stderr: string }): never => {
      throw new Error(`git ${what} → код выхода ${r.code}: ${(r.stderr || r.stdout).trim()}`);
    };
    try {
      if (fs.existsSync(dir)) await removeMadeWorktree(root, dir);
      if (deleteBranch && (await hasBranch(root, `qed/${task}`))) {
        const r = await gitAsync(['branch', '-D', `qed/${task}`], root);
        if (r.code !== 0) fail('branch -D', r);
      }
    } catch (e) {
      log.log(`рабочая копия ${task}: не удалось убрать: ${(e as Error).message}`);
    }
  });
}

/** Copies `.qed/tasks/<task>.md` from main into the worktree (always on creation; otherwise only when missing). */
export function syncCardToWorktree(root: string, dir: string, task: string, force: boolean): boolean {
  const src = taskPath(root, task);
  const dst = taskPath(dir, task);
  if (!fs.existsSync(src)) return false;
  if (!force && fs.existsSync(dst)) return false;
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  return true;
}

const LINKS_SECTION = 'Связи';

/** Replaces the content of `## <title>` in a markdown body (fenced code ignored); adds the section at the end when missing. */
export function replaceSection(body: string, title: string, content: string): string {
  const lines = body.split(/\r?\n/);
  const header = new RegExp(`^##\\s+${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`);
  let inFence = false;
  let start = -1;
  let end = lines.length;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*```/.test(lines[i])) inFence = !inFence;
    if (inFence) continue;
    if (start < 0) {
      if (header.test(lines[i])) start = i;
    } else if (/^##\s+/.test(lines[i])) {
      end = i;
      break;
    }
  }
  const block = [`## ${title}`, content.trimEnd(), ''];
  if (start < 0) return `${body.replace(/\s+$/, '')}\n\n${block.join('\n')}`;
  return [...lines.slice(0, start), ...block, ...lines.slice(end)].join('\n');
}

/**
 * The link fields `qed link` writes (title, parent, depends_on, related, tags, linked, link_reasons, link_conflicts,
 * kind with kind_manual, builds_on, section «Связи») taken from `main` and applied onto `copy` (the worktree card),
 * whose status/sessions/notes stay as they are, the notes of `main` it lacks added after its own. Reasons/conflicts absent in `main` are removed from the copy: they
 * belong to links `main` no longer has. What a person set in the copy outlives the search: a kind chosen by hand
 * (`kind_manual`) stays with its flag, records added by hand (`builds_on[].manual`) stay first, the main card's
 * entries of other records follow.
 */
export function mergeLinkFields(main: Task, copy: Task): Task {
  const sec = findSection(parseSections(main.body), LINKS_SECTION);
  const out: Task = {
    ...copy,
    title: main.title,
    parent: main.parent,
    depends_on: [...main.depends_on],
    related: [...main.related],
    tags: [...main.tags],
    linked: main.linked,
    // the notes the link search wrote into the main card come along: the session reads the copy (T-238)
    body: withNotesOf(sec ? replaceSection(copy.body, LINKS_SECTION, sec.content) : copy.body, main.body),
  };
  if (main.link_reasons && Object.keys(main.link_reasons).length) out.link_reasons = { ...main.link_reasons };
  else delete out.link_reasons;
  if (main.link_conflicts?.length) out.link_conflicts = main.link_conflicts.map((c) => ({ ...c }));
  else delete out.link_conflicts;
  if (!copy.kind_manual) {
    if (main.kind === 'analysis') out.kind = 'analysis';
    else delete out.kind;
    if (main.kind_manual) out.kind_manual = true;
    else delete out.kind_manual;
  }
  const buildsOn = mergeBuildsOn(copy.builds_on?.filter((b) => b.manual), main.builds_on ?? []);
  if (buildsOn.length) out.builds_on = buildsOn;
  else delete out.builds_on;
  return out;
}
