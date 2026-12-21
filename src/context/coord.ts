/**
 * The sessions of one project see each other's work (T-239, SPEC §«Параллельная работа» «Согласование сессий»):
 * - `qed plan T-NNN` — the plan note: what the session does and which files it touches; the answer names the tasks in
 *   work whose plans or changes touch the same files;
 * - `qed fixing T-NNN <test>` — «чиню тест X»: the first session that takes the mark fixes the failure, the next ones
 *   are refused with what to do instead (take the fix commit, wait for it, merge the main branch);
 * - `qed overlaps` — the board's pass over the branches of the tasks in work (every few minutes, `src/server/overlaps.ts`):
 *   the files each one changes (its worktree as it is now — committed and not, through a copy of its index), two of them
 *   changing one place of a file (`git merge-tree` of their trees), the main branch moved over a task's files since its
 *   fork point. The worktrees are read only: their index, HEAD and files stay as they are.
 * What reaches the sessions — the block of the session-start context and the notices of the user's prompt and the Stop
 * (`context/hook.ts`) — is made here too: {@link coordBlock}, {@link pendingAlerts}, {@link alertText}.
 * Files: `src/shared/coord.ts`. No «готово»/«сделано»/«заверш…» in the texts: Claude may repeat them.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Command } from 'commander';
import {
  FIX_HOLD_MIN,
  FIX_KEEP_MS,
  OVERLAP_FILES_MAX,
  PLAN_TEXT_CHARS,
  addTold,
  fixKey,
  listFixMarks,
  listPlans,
  normalizeFile,
  normalizeFiles,
  readFixMark,
  readOverlaps,
  readPlan,
  readTold,
  removeFixMark,
  removePlan,
  removeTold,
  toldTasks,
  touching,
  withFixLock,
  writeFixMark,
  writeOverlaps,
  writePlan,
  type FixMark,
  type OverlapAlert,
  type OverlapsState,
  type TaskPlan,
  type TaskWork,
} from '../shared/coord.js';
import { currentBranch, currentTree, git, gitOk, headHash, isAncestor, mergeBase } from '../shared/git.js';
import { mainBusyReason } from '../shared/mainlock.js';
import { oneLine, shorten, taskRef } from '../shared/labels.js';
import { TASK_ID_RE, type Task } from '../shared/schema.js';
import { mainCheckoutOf, readTask, taskExists, taskRootFor, worktreePath, worktreeTaskIds } from '../shared/store.js';
import { listTasksSafe, rootFrom } from './common.js';

/** A refusal by the rules: lines for people, «что не так → что сделать». */
export class CoordRefusal extends Error {
  constructor(public readonly lines: string[]) {
    super(lines.join('\n'));
  }
}

// ---------- the cards ------------------------------------------------------------------------------------------------

/** The cards as they stand now: the main checkout's, a task with its own worktree — its copy there. */
export function cardsNow(root: string): Task[] {
  const main = mainCheckoutOf(root);
  const inWt = new Set(worktreeTaskIds(main));
  return listTasksSafe(main).tasks.map((t) => {
    if (!inWt.has(t.id)) return t;
    try {
      const wt = worktreePath(main, t.id);
      return taskExists(wt, t.id) ? readTask(wt, t.id) : t;
    } catch {
      return t;
    }
  });
}

function cardOf(root: string, id: string): Task {
  const t = TASK_ID_RE.test(id.trim()) ? cardsNow(root).find((c) => c.id === id.trim()) : undefined;
  if (!t) throw new CoordRefusal([`задача ${shorten(id.trim(), 40)} не найдена`]);
  return t;
}

function inWork(t: Task, what: string): void {
  if (t.status !== 'doing') throw new CoordRefusal([`${taskRef(t.id, t.title)} не в работе → ${what} ставит только задача в работе`]);
}

/** «09:20» of an ISO time; today's — the time alone, another day — «18.11 09:20». */
export function hm(iso: string, now = Date.now()): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const d = new Date(t);
  const two = (n: number) => String(n).padStart(2, '0');
  const time = `${two(d.getHours())}:${two(d.getMinutes())}`;
  return new Date(now).toDateString() === d.toDateString() ? time : `${two(d.getDate())}.${two(d.getMonth() + 1)} ${time}`;
}

const NOT_QED = (f: string) => !!f && f !== '.qed' && !f.startsWith('.qed/');

function lines(out: string): string[] {
  return out
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/\\/g, '/'))
    .filter(Boolean);
}

/** «a, b, c и ещё 2». */
export function filesWords(files: readonly string[], max = 3): string {
  return `${files.slice(0, max).join(', ')}${files.length > max ? ` и ещё ${files.length - max}` : ''}`;
}

// ---------- what a task changes now ------------------------------------------------------------------------------------

/** The task's work as git has it: where, its HEAD, its fork point of the main branch. null — no worktree or no commit. */
interface Work {
  task: string;
  dir: string;
  head: string;
  base: string;
}

function workOfTask(main: string, task: string, mainTip: string): Work | null {
  const dir = worktreePath(main, task);
  if (!fs.existsSync(path.join(dir, '.git'))) return null;
  const head = headHash(dir);
  if (!head) return null;
  const base = mergeBase(main, mainTip, head);
  return base ? { task, dir, head, base } : null;
}

/** The files the task's work changes against its fork point — committed and not, new ones too, outside `.qed/`. */
function filesOfWork(w: Work): string[] {
  const set = new Set<string>();
  for (const f of lines(git(['-c', 'core.quotePath=false', 'diff', '--name-only', w.base], w.dir, { env: { GIT_OPTIONAL_LOCKS: '0' } }).stdout)) set.add(f);
  for (const f of lines(git(['-c', 'core.quotePath=false', 'ls-files', '--others', '--exclude-standard'], w.dir, { env: { GIT_OPTIONAL_LOCKS: '0' } }).stdout)) set.add(f);
  return [...set].filter(NOT_QED).sort();
}

/** The task's files now: its plan's and its changes', for a task in work with a worktree; [] — none known. */
export function liveFilesOf(root: string, task: string): { plan: string[]; work: string[] } {
  const main = mainCheckoutOf(root);
  const plan = readPlan(main, task)?.files ?? [];
  const tip = headHash(main);
  const w = tip ? workOfTask(main, task, tip) : null;
  return { plan, work: w ? filesOfWork(w) : [] };
}

// ---------- qed plan ----------------------------------------------------------------------------------------------

export interface PlanOverlap {
  task: string;
  title: string;
  /** my files that touch theirs */
  files: string[];
  plan: string | null;
}

export interface PlanResult {
  task: Task;
  plan: TaskPlan | null;
  overlaps: PlanOverlap[];
  removed?: boolean;
}

/**
 * Whose work in the project touches `files` of task `own`: the other tasks in work, by their plan's files and what
 * their worktrees change now. The closest first (more files), at most 5.
 */
export function overlapsWith(root: string, own: string, files: readonly string[]): PlanOverlap[] {
  if (!files.length) return [];
  const main = mainCheckoutOf(root);
  const tip = headHash(main);
  const out: PlanOverlap[] = [];
  for (const t of cardsNow(main)) {
    if (t.id === own || t.status !== 'doing') continue;
    const plan = readPlan(main, t.id);
    const w = tip ? workOfTask(main, t.id, tip) : null;
    const theirs = [...new Set([...(plan?.files ?? []), ...(w ? filesOfWork(w) : [])])];
    const hit = touching(files, theirs);
    if (hit.length) out.push({ task: t.id, title: t.title, files: hit, plan: plan?.text ?? null });
  }
  return out.sort((a, b) => b.files.length - a.files.length).slice(0, 5);
}

/** `qed plan`: writes (or, with `text` null, shows; with `off`, removes) the plan note of a task in work. */
export function planTask(root: string, id: string, text: string | null, files: readonly string[] | null, opts: { off?: boolean; session?: string; now?: Date } = {}): PlanResult {
  const t = cardOf(root, id);
  const main = mainCheckoutOf(root);
  if (opts.off) {
    const had = removePlan(main, t.id);
    if (!had) throw new CoordRefusal([`у ${taskRef(t.id, t.title)} нет записки планов — убирать нечего`]);
    return { task: t, plan: null, overlaps: [], removed: true };
  }
  let plan = readPlan(main, t.id);
  if (text !== null || files !== null) {
    inWork(t, 'записку планов');
    const words = oneLine(text ?? plan?.text ?? '');
    if (!words) throw new CoordRefusal([`записка планов пуста → напиши одной-двумя строками, что делаешь и какие файлы трогаешь (qed plan ${t.id} --stdin --files a,b)`]);
    if (words.length > PLAN_TEXT_CHARS) throw new CoordRefusal([`записка планов длиннее ${PLAN_TEXT_CHARS} знаков (${words.length}) → оставь одну-две строки: что делаешь и где`]);
    const top = git(['rev-parse', '--show-toplevel'], main).stdout.trim() || main;
    plan = writePlan(main, {
      task: t.id,
      text: words,
      files: files !== null ? normalizeFiles(files, top) : (plan?.files ?? []),
      at: (opts.now ?? new Date()).toISOString(),
      ...(opts.session ? { session: opts.session } : plan?.session ? { session: plan.session } : {}),
    });
  } else if (!plan) {
    throw new CoordRefusal([`у ${taskRef(t.id, t.title)} нет записки планов → напиши её: qed plan ${t.id} --stdin --files a,b`]);
  }
  const live = liveFilesOf(main, t.id);
  const mine = [...new Set([...plan.files, ...live.work])];
  return { task: t, plan, overlaps: overlapsWith(main, t.id, mine) };
}

/** The lines `qed plan` prints. */
export function renderPlan(r: PlanResult): string[] {
  const ref = taskRef(r.task.id, r.task.title);
  if (r.removed) return [`${ref}: записка планов убрана`];
  const out = [`${ref}: записка планов — ${r.plan!.text}`];
  if (r.plan!.files.length) out.push(`файлы: ${filesWords(r.plan!.files, 8)}`);
  if (!r.overlaps.length) {
    out.push('с планами и правками соседей не пересекается');
    return out;
  }
  for (const o of r.overlaps) out.push(`пересекается с ${taskRef(o.task, o.title)}: ${filesWords(o.files)}${o.plan ? ` — её план: ${shorten(o.plan, 140)}` : ''}`);
  const first = r.overlaps[0].task;
  out.push(
    `→ в «Под вопросом» сводки и выбор пользователю: взять её правки (git merge qed/${first} и заметка «начата с правок ${first}» через qed note), сузить свой кусок или подождать`,
  );
  return out;
}

// ---------- qed fixing --------------------------------------------------------------------------------------------

export interface FixResult {
  task: Task;
  mark: FixMark | null;
  /** what happened: took the mark, marked it fixed, removed it */
  did: 'took' | 'fixed' | 'off';
}

/** The mark still holds: its time has not run out and its task is in work (or closed with the branch not merged yet). */
export function markHolds(main: string, m: FixMark, cards: readonly Task[], now = Date.now()): boolean {
  if (!(Date.parse(m.until) > now)) return false;
  const t = cards.find((c) => c.id === m.task);
  if (!t || t.status === 'dropped' || t.status === 'backlog') return false;
  if (t.status === 'doing') return true;
  // A failed merge sends the session back to repair its branch after the card was already closed.
  if (!m.fixed) return t.merge === 'failed';
  return !isAncestor(main, m.fixed.commit, 'HEAD');
}

function subjectOf(cwd: string, commit: string): string {
  return git(['log', '-1', '--format=%s', commit], cwd).stdout.trim();
}

/**
 * The commits of the main branch since the task's fork point that touch `what` (a path git knows): the test may be
 * fixed there already — merging the main branch beats fixing it again. [] — none, or `what` is no path.
 */
function mainFixes(main: string, task: string, what: string): string[] {
  const tip = headHash(main);
  if (!tip) return [];
  const w = workOfTask(main, task, tip);
  if (!w || w.base === tip) return [];
  const file = normalizeFile(what);
  if (!/[/.]/.test(file)) return [];
  return lines(git(['log', '--format=%h %s', `${w.base}..${tip}`, '--', file], main).stdout).slice(0, 3);
}

function fixedWords(m: FixMark, ref: string): string {
  const short = m.fixed!.commit.slice(0, 10);
  return `${m.what} уже починила ${ref}: коммит ${short}${m.fixed!.subject ? ` «${shorten(m.fixed!.subject, 80)}»` : ''} → не чини сам: возьми её починку (git cherry-pick ${short}) и прогони тест снова`;
}

/**
 * `qed fixing`: the task takes «чиню X» (`opts.fixed` — its fix is committed; `opts.off` — it lets go). Under the
 * mark's lock: a mark of another task that holds → refusal with what to do instead (the refused task is written into
 * the mark: it hears of the fix with the user's next prompt); the main branch changed `what` since the task's fork
 * point → refusal «влей основную ветку» (`force` — take it anyway).
 */
export function fixTask(
  root: string,
  id: string,
  what: string,
  opts: { fixed?: boolean; commit?: string; off?: boolean; minutes?: number; force?: boolean; now?: Date } = {},
): FixResult {
  const t = cardOf(root, id);
  if (!(t.status === 'done' && t.merge === 'failed')) inWork(t, 'отметку «чиню»');
  const name = oneLine(what);
  if (!name) throw new CoordRefusal(['что чинишь → назови упавший тест: путь к файлу теста (qed fixing T-NNN src/a.test.ts)']);
  const main = mainCheckoutOf(root);
  const key = fixKey(name);
  const now = opts.now ?? new Date();
  const ref = taskRef(t.id, t.title);
  return withFixLock(main, key, () => {
    const cards = cardsNow(main);
    const had = readFixMark(main, key);
    const holds = !!had && markHolds(main, had, cards, now.getTime());
    const theirs = holds && had!.task !== t.id ? had! : null;
    if (opts.off) {
      if (!had || (had.task !== t.id && holds)) throw new CoordRefusal([theirs ? `отметку «${name}» держит ${taskRef(theirs.task, cards.find((c) => c.id === theirs.task)?.title)} → снять её может только она` : `отметки «${name}» нет — снимать нечего`]);
      removeFixMark(main, key);
      return { task: t, mark: null, did: 'off' };
    }
    if (theirs) {
      const hisRef = taskRef(theirs.task, cards.find((c) => c.id === theirs.task)?.title);
      // the refused task hears of the fix: its notice comes with the user's next prompt
      writeFixMark(main, { ...theirs, waiters: [...new Set([...(theirs.waiters ?? []), t.id])] });
      if (theirs.fixed) throw new CoordRefusal([fixedWords(theirs, hisRef)]);
      throw new CoordRefusal([
        `${theirs.what} уже чинит ${hisRef} (с ${hm(theirs.at, now.getTime())}, отметка до ${hm(theirs.until, now.getTime())}) → не чини сам: работай дальше, починка придёт строкой с сообщением пользователя; не пришла к сроку — повтори эту команду`,
      ]);
    }
    if (opts.fixed) {
      const code = git(['rev-parse', '--verify', `${opts.commit?.trim() || 'HEAD'}^{commit}`], t.id && fs.existsSync(worktreePath(main, t.id)) ? worktreePath(main, t.id) : main);
      const commit = code.stdout.trim();
      if (code.code !== 0 || !/^[0-9a-f]{40}$/.test(commit)) throw new CoordRefusal([`коммит ${shorten(opts.commit ?? 'HEAD', 40)} не найден → закоммить починку отдельным коммитом и повтори`]);
      const mine = had?.task === t.id || !holds ? had : null;
      const mark: FixMark = {
        key,
        what: mine?.task === t.id ? mine.what : name,
        task: t.id,
        at: mine?.task === t.id ? mine.at : now.toISOString(),
        until: new Date(now.getTime() + FIX_KEEP_MS).toISOString(),
        fixed: { commit, subject: subjectOf(main, commit), at: now.toISOString() },
        ...(mine?.waiters?.length ? { waiters: mine.waiters } : {}),
      };
      return { task: t, mark: writeFixMark(main, mark), did: 'fixed' };
    }
    if (!opts.force && !(had && had.task === t.id)) {
      const found = mainFixes(main, t.id, name);
      if (found.length) {
        const branch = currentBranch(main) || 'main';
        throw new CoordRefusal([
          `${name} менялся в основной ветке после начала задачи: ${found.map((l) => `коммит ${shorten(l, 90)}`).join('; ')} → влей основную ветку (git merge ${branch}) и прогони тест снова (чинить всё равно — флаг --force)`,
        ]);
      }
    }
    const minutes = Number.isFinite(opts.minutes) && opts.minutes! > 0 ? Math.min(opts.minutes!, 24 * 60) : FIX_HOLD_MIN;
    const own = had?.task === t.id ? had : null;
    const mark: FixMark = {
      key,
      what: own ? own.what : name,
      task: t.id,
      at: own ? own.at : now.toISOString(),
      until: new Date(now.getTime() + minutes * 60_000).toISOString(),
      ...(own?.fixed ? { fixed: own.fixed } : {}),
      // a mark that held no more passes its waiters on: they still wait for a fix
      ...(had?.waiters?.length ? { waiters: had.waiters.filter((w) => w !== t.id) } : {}),
    };
    return { task: t, mark: writeFixMark(main, mark), did: 'took' };
  });
}

export function renderFix(r: FixResult, now = Date.now()): string[] {
  const ref = taskRef(r.task.id, r.task.title);
  if (r.did === 'off') return [`${ref}: отметка «чиню» снята`];
  const m = r.mark!;
  if (r.did === 'fixed') {
    const short = m.fixed!.commit.slice(0, 10);
    return [`${ref}: починка «${m.what}» — коммит ${short}${m.fixed!.subject ? ` «${shorten(m.fixed!.subject, 80)}»` : ''}`, `соседи возьмут её: git cherry-pick ${short}`];
  }
  return [`${ref}: чинит «${m.what}» до ${hm(m.until, now)} — другие сессии этот тест не тронут`, `починил и закоммитил отдельным коммитом → qed fixing ${r.task.id} ${m.what} --fixed`];
}

// ---------- qed overlaps: the pass over the branches ----------------------------------------------------------------

/** Both snapshots retain their history. Git combines all best common ancestors itself. */
function conflictsOf(main: string, a: string, b: string): string[] | null {
  const r = git(['-c', 'core.quotePath=false', 'merge-tree', '--write-tree', '-z', '--name-only', '--no-messages', a, b], main);
  if (r.code !== 0 && r.code !== 1) return null;
  const [, ...rest] = r.stdout.split('\0');
  return [...new Set(rest.map((f) => f.trim().replace(/\\/g, '/')).filter(Boolean))];
}

/** The tasks whose merges into the main branch between `from` and `to` changed `files`, newest first. */
function mergedBy(main: string, from: string, to: string, files: readonly string[]): string[] {
  const subjects = lines(git(['log', '--format=%s', `${from}..${to}`, '--', ...files], main).stdout);
  const ids: string[] = [];
  for (const s of subjects) for (const m of s.matchAll(/\bT-\d{3,}\b/g)) if (!ids.includes(m[0])) ids.push(m[0]);
  return ids.slice(0, 3);
}

const keyOf = (parts: readonly string[]) => parts.join(':');

export interface OverlapsResult {
  state: OverlapsState;
  /** alerts the task's sessions have not heard yet, by task */
  fresh: Array<{ task: string; alert: OverlapAlert }>;
  /** what the pass could not look at, a line each */
  skipped: string[];
  /** plan notes, marks and told lists of tasks no longer in work that the pass removed */
  pruned: number;
}

/**
 * One pass over the project's branches in work: for every task in work with its own worktree — the files it changes
 * now (committed and not) against its fork point; the main branch moved since over some of them → `behind`; two tasks
 * whose trees conflict in files both of them change → `conflict` for both. A tree of a worktree as it is now
 * (`currentTree`: a copy of its index) — the session's uncommitted work counts, its folder is not changed. The state goes
 * to `overlaps.json`; notes of tasks no longer in work go away.
 */
export function computeOverlaps(root: string, now = new Date()): OverlapsResult {
  const main = mainCheckoutOf(root);
  const tip = headHash(main);
  const cards = cardsNow(main);
  const doing = cards.filter((t) => t.status === 'doing');
  const skipped: string[] = [];
  const works: Array<Work & { snapshot: string; files: string[] }> = [];
  if (tip) {
    for (const t of doing) {
      const w = workOfTask(main, t.id, tip);
      if (!w) continue;
      // a worktree in the middle of a merge or a rebase: its files hold conflict marks — the next pass sees it
      const busy = mainBusyReason(w.dir, { in: 'в рабочей копии', is: 'рабочая копия' });
      if (busy) {
        skipped.push(`${taskRef(t.id, t.title)}: ${busy}`);
        continue;
      }
      try {
        const tree = currentTree(w.dir, { timeoutMs: 60_000 });
        const snapshot = gitOk(['commit-tree', tree, '-p', w.head, '-m', 'QED: сверка рабочих копий'], w.dir);
        if (headHash(w.dir) !== w.head) continue; // a commit raced the index snapshot
        works.push({ ...w, snapshot, files: filesOfWork(w) });
      } catch (e) {
        skipped.push(`${taskRef(t.id, t.title)}: ${shorten(oneLine((e as Error).message), 160)}`);
      }
    }
  }
  const alerts = new Map<string, OverlapAlert[]>(works.map((w) => [w.task, []]));
  if (tip) {
    for (const w of works) {
      if (w.base === tip || !w.files.length) continue;
      const moved = lines(git(['-c', 'core.quotePath=false', 'diff', '--name-only', w.base, tip], main).stdout).filter(NOT_QED);
      const hit = w.files.filter((f) => moved.some((m) => m.toLowerCase() === f.toLowerCase())).slice(0, OVERLAP_FILES_MAX);
      if (!hit.length) continue;
      alerts.get(w.task)!.push({ key: keyOf(['behind', w.base.slice(0, 12), ...hit]), kind: 'behind', files: hit, by: mergedBy(main, w.base, tip, hit) });
    }
  }
  for (let i = 0; i < works.length; i++) {
    for (let j = i + 1; j < works.length; j++) {
      const [a, b] = [works[i], works[j]];
      const hit = conflictsOf(main, a.snapshot, b.snapshot);
      if (hit === null) {
        skipped.push(`${a.task} и ${b.task}: git не смог сравнить снимки веток`);
        continue;
      }
      const files = hit.filter(NOT_QED).slice(0, OVERLAP_FILES_MAX);
      if (!files.length) continue;
      alerts.get(a.task)!.push({ key: keyOf(['conflict', b.task, ...files]), kind: 'conflict', files, with: b.task });
      alerts.get(b.task)!.push({ key: keyOf(['conflict', a.task, ...files]), kind: 'conflict', files, with: a.task });
    }
  }
  const tasks: TaskWork[] = works.map((w) => ({ task: w.task, head: w.head, files: w.files, alerts: alerts.get(w.task) ?? [] }));
  const state = writeOverlaps(main, { at: now.toISOString(), main: tip, branch: tip ? currentBranch(main) || null : null, tasks });
  const fresh: OverlapsResult['fresh'] = [];
  for (const t of tasks) {
    const told = readTold(main, t.task);
    for (const a of t.alerts) if (!told.has(a.key)) fresh.push({ task: t.task, alert: a });
  }
  return { state, fresh, skipped, pruned: prune(main, cards, now) };
}

/** Plan notes and told lists of tasks no longer in work, marks that hold no more: removed. Their count. */
function prune(main: string, cards: readonly Task[], now: Date): number {
  const doing = new Set(cards.filter((t) => t.status === 'doing').map((t) => t.id));
  let n = 0;
  for (const p of listPlans(main)) {
    if (doing.has(p.task)) continue;
    if (removePlan(main, p.task)) n++;
  }
  for (const id of toldTasks(main)) {
    if (doing.has(id)) continue;
    removeTold(main, id);
    n++;
  }
  for (const m of listFixMarks(main)) {
    if (markHolds(main, m, cards, now.getTime())) continue;
    removeFixMark(main, m.key);
    n++;
  }
  return n;
}

// ---------- what the sessions hear ----------------------------------------------------------------------------------

export interface Pending {
  key: string;
  text: string;
}

/** The titles of the cards for the texts. */
type TitleOf = (id: string) => string | undefined;

function titlesOf(cards: readonly Task[]): TitleOf {
  const byId = new Map(cards.map((t) => [t.id, t.title]));
  return (id) => byId.get(id);
}

/** The line a session hears of an alert of the pass. No «готово»/«сделано». */
export function alertText(a: OverlapAlert, titleOf: TitleOf, main: string, branch: string | null): string {
  const files = filesWords(a.files);
  if (a.kind === 'conflict') {
    const other = a.with!;
    const wt = worktreePath(main, other);
    return (
      `QED: ты и ${taskRef(other, titleOf(other))} правите одно место в ${files} — ветки столкнутся при слиянии. ` +
      `Посмотри её правки (git diff ${branch ?? 'main'}...qed/${other} и git -C ${wt} diff HEAD — только чтение) и не делай то же второй раз; ` +
      `нужны её правки — git merge qed/${other} и заметка «начата с правок ${other}» (qed note). Скажи пользователю одной строкой.`
    );
  }
  const by = a.by?.length ? ` (влиты ${a.by.map((id) => taskRef(id, titleOf(id))).join(', ')})` : '';
  return `QED: основная ветка ушла вперёд и задела твои файлы: ${files}${by} → влей её сейчас, пока правок мало: закоммить своё и git merge ${branch ?? 'main'}.`;
}

/** The fix a refused task waits for has come: the line it hears. */
function fixText(m: FixMark, titleOf: TitleOf): string {
  const short = m.fixed!.commit.slice(0, 10);
  return `QED: ${m.what} починила ${taskRef(m.task, titleOf(m.task))}: коммит ${short}${m.fixed!.subject ? ` «${shorten(m.fixed!.subject, 80)}»` : ''} → возьми её починку (git cherry-pick ${short}) и прогони тест снова — сам его не чини.`;
}

/**
 * What the sessions of `task` have not heard yet: the alerts of the board's last pass and the fixes it waited for
 * (`qed fixing` refused it). Read from files only — no git: the hook stays fast.
 */
export function pendingAlerts(root: string, task: string): Pending[] {
  const main = mainCheckoutOf(root);
  const state = readOverlaps(main);
  const fixes = listFixMarks(main).filter((m) => m.fixed && m.waiters?.includes(task));
  if (!state?.tasks.some((t) => t.task === task && t.alerts.length) && !fixes.length) return [];
  // a task closed since the last pass hears nothing more: its own card says so (one file, no git)
  try {
    const at = taskRootFor(main, task);
    if (!taskExists(at, task) || readTask(at, task).status !== 'doing') return [];
  } catch {
    return [];
  }
  const told = readTold(main, task);
  const out: Pending[] = [];
  let titleOf: TitleOf | null = null;
  const titles = () => (titleOf ??= titlesOf(cardsNow(main)));
  for (const a of state?.tasks.find((t) => t.task === task)?.alerts ?? []) {
    if (!told.has(a.key)) out.push({ key: a.key, text: alertText(a, titles(), main, state?.branch ?? null) });
  }
  for (const m of fixes) {
    if (!m.fixed) continue;
    const key = keyOf(['fix', m.key, m.fixed.commit.slice(0, 12)]);
    if (!told.has(key)) out.push({ key, text: fixText(m, titles()) });
  }
  return out;
}

/** The session heard these: not told again. The told list keeps only what the last pass still has. */
export function markTold(root: string, task: string, keys: readonly string[]): void {
  if (!keys.length) return;
  const main = mainCheckoutOf(root);
  const live = [
    ...(readOverlaps(main)?.tasks.find((t) => t.task === task)?.alerts.map((a) => a.key) ?? []),
    ...listFixMarks(main).flatMap((m) => (m.fixed ? [keyOf(['fix', m.key, m.fixed.commit.slice(0, 12)])] : [])),
  ];
  addTold(main, task, keys, live);
}

export const COORD_HEADER = '# Планы соседей';
export const COORD_RULE =
  'Другие задачи в работе в этом проекте: что делают и какие файлы трогают. ' +
  'Свою записку напиши до сводки: qed plan <номер> --stdin --files <файлы через запятую> — её ответ назовёт, с кем пересекаешься. ' +
  'Пересечение — в «Под вопросом» сводки и выбор пользователю: взять правки соседа (git merge qed/T-NNN и заметка «начата с правок T-NNN»), сузить свой кусок или подождать.';
export const FIXING_HEADER = '# Чинят сейчас';
export const FIXING_RULE = 'Упал тот же тест — сам не чини: возьми починку (git cherry-pick) или дождись её. Чужой упавший тест, которого здесь нет, — сначала qed fixing <номер> <файл теста>.';

/** At most this many neighbours in the block; the closest — whose files touch the task's — first. */
const COORD_TASKS_MAX = 6;

/**
 * The session-start block of the tasks in work beside `t` (its plan notes, what their worktrees change by the last pass,
 * the places they and `t` both change) and of the «чиню» marks of other tasks; '' — nobody else works. `short` — a line
 * a task. Also the keys of the alerts it tells: the session heard them.
 */
export function coordBlock(root: string, t: Task, short = false, now = Date.now(), live?: readonly Task[]): { text: string; keys: string[] } {
  const main = mainCheckoutOf(root);
  const cards = live ?? cardsNow(main);
  const titleOf = titlesOf(cards);
  const state = readOverlaps(main);
  const branch = state?.branch ?? null;
  const mine = state?.tasks.find((w) => w.task === t.id);
  const myPlan = readPlan(main, t.id);
  const myFiles = [...new Set([...(myPlan?.files ?? []), ...(mine?.files ?? []), ...(t.files ?? [])])];
  const keys: string[] = [];
  const rows: Array<{ rank: number; lines: string[] }> = [];
  for (const o of cards) {
    if (o.id === t.id || o.status !== 'doing') continue;
    const plan = readPlan(main, o.id);
    const work = state?.tasks.find((w) => w.task === o.id);
    if (!plan && !work) continue;
    const theirs = [...new Set([...(plan?.files ?? []), ...(work?.files ?? [])])];
    const hit = touching(myFiles, theirs);
    const conflict = mine?.alerts.find((a) => a.kind === 'conflict' && a.with === o.id);
    const head = `- ${taskRef(o.id, o.title)}${plan ? ` · план ${hm(plan.at, now)}: ${shorten(plan.text, short ? 120 : PLAN_TEXT_CHARS)}` : ' · записки планов нет'}`;
    const ls = [head];
    if (!short) {
      if (plan?.files.length) ls.push(`  файлы плана: ${filesWords(plan.files, 6)}`);
      if (work?.files.length) ls.push(`  правит сейчас: ${filesWords(work.files, 6)}`);
    }
    if (conflict) {
      ls.push(`  с тобой: правите одно место в ${filesWords(conflict.files)} — ветки столкнутся`);
      keys.push(conflict.key);
    } else if (hit.length) ls.push(`  с тобой: общие файлы ${filesWords(hit)}`);
    rows.push({ rank: conflict ? 0 : hit.length ? 1 : 2, lines: ls });
  }
  rows.sort((a, b) => a.rank - b.rank);
  const shown = rows.slice(0, COORD_TASKS_MAX).flatMap((r) => r.lines);
  if (rows.length > COORD_TASKS_MAX) shown.push(`… и ещё ${rows.length - COORD_TASKS_MAX} задач в работе`);
  for (const a of mine?.alerts ?? []) {
    if (a.kind !== 'behind') continue;
    shown.push(`- ${alertText(a, titleOf, main, branch).replace(/^QED: /, '')}`);
    keys.push(a.key);
  }
  let text = shown.length ? `\n\n${COORD_HEADER}\n${COORD_RULE}\n${shown.join('\n')}` : '';
  const marks = listFixMarks(main).filter((m) => m.task !== t.id && markHolds(main, m, cards, now));
  if (marks.length) {
    const ml = marks.slice(0, 5).map((m) => {
      const ref = taskRef(m.task, titleOf(m.task));
      if (m.fixed) {
        const c = m.fixed.commit.slice(0, 10);
        return `- ${m.what} — починила ${ref}: коммит ${c} (git cherry-pick ${c})`;
      }
      return `- ${m.what} — чинит ${ref} до ${hm(m.until, now)}`;
    });
    text += `\n\n${FIXING_HEADER}\n${FIXING_RULE}\n${ml.join('\n')}`;
  }
  return { text, keys };
}

// ---------- commands ------------------------------------------------------------------------------------------------

function readStdinText(): string {
  if (process.stdin.isTTY) throw new Error('--stdin: данных нет (stdin — терминал); передай текст конвейером или heredoc');
  try {
    return fs.readFileSync(0, 'utf8');
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'EOF' || code === 'EAGAIN') return '';
    throw e;
  }
}

async function refuse(e: unknown, json: boolean | undefined, task: string | undefined): Promise<never> {
  const { ValidationFailure } = await import('../cli.js');
  if (e instanceof CoordRefusal) {
    if (json) process.stdout.write(JSON.stringify({ ok: false, ...(task ? { task } : {}), errors: e.lines }) + '\n');
    throw new ValidationFailure(e.lines);
  }
  throw e;
}

export async function planCommand(
  program: Command,
  task: string,
  text: string | undefined,
  opts: { stdin?: boolean; files?: string; off?: boolean; json?: boolean },
): Promise<void> {
  const root = rootFrom(program);
  let r: PlanResult;
  try {
    const words = opts.stdin ? readStdinText() : (text ?? null);
    const files = typeof opts.files === 'string' ? opts.files.split(/[,;]/).map((f) => f.trim()).filter(Boolean) : null;
    r = planTask(root, task, words, files, { off: opts.off, session: process.env.CLAUDE_CODE_SESSION_ID?.trim() || undefined });
  } catch (e) {
    return refuse(e, opts.json, task);
  }
  if (opts.json) process.stdout.write(JSON.stringify({ ok: true, task: r.task.id, plan: r.plan, overlaps: r.overlaps, ...(r.removed ? { removed: true } : {}) }) + '\n');
  else process.stdout.write(renderPlan(r).join('\n') + '\n');
}

export async function fixingCommand(
  program: Command,
  task: string,
  what: string,
  opts: { fixed?: boolean; commit?: string; off?: boolean; minutes?: string; force?: boolean; json?: boolean },
): Promise<void> {
  const root = rootFrom(program);
  let r: FixResult;
  try {
    const minutes = opts.minutes !== undefined ? Number(opts.minutes) : undefined;
    if (minutes !== undefined && !(Number.isFinite(minutes) && minutes > 0)) throw new CoordRefusal([`--minutes ${shorten(String(opts.minutes), 20)}: нужно число минут больше нуля`]);
    r = fixTask(root, task, what, { fixed: opts.fixed, commit: opts.commit, off: opts.off, minutes, force: opts.force });
  } catch (e) {
    return refuse(e, opts.json, task);
  }
  if (opts.json) process.stdout.write(JSON.stringify({ ok: true, task: r.task.id, did: r.did, mark: r.mark }) + '\n');
  else process.stdout.write(renderFix(r).join('\n') + '\n');
}

export async function overlapsCommand(program: Command, opts: { json?: boolean }): Promise<void> {
  const root = rootFrom(program);
  const r = computeOverlaps(root);
  if (opts.json) {
    process.stdout.write(JSON.stringify({ ok: true, at: r.state.at, main: r.state.main, tasks: r.state.tasks, fresh: r.fresh, skipped: r.skipped, pruned: r.pruned }) + '\n');
    return;
  }
  const titleOf = titlesOf(cardsNow(root));
  const out: string[] = [];
  for (const t of r.state.tasks) {
    out.push(`${taskRef(t.task, titleOf(t.task))}: правит ${t.files.length ? filesWords(t.files, 5) : 'ничего вне .qed/'}`);
    for (const a of t.alerts) out.push(`  ${alertText(a, titleOf, mainCheckoutOf(root), r.state.branch).replace(/^QED: /, '')}`);
  }
  if (!r.state.tasks.length) out.push('задач в работе со своей рабочей копией нет — сверять нечего');
  for (const s of r.skipped) out.push(`не сверена: ${s}`);
  process.stdout.write(out.join('\n') + '\n');
}
