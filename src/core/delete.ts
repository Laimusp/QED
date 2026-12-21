/**
 * core: `qed delete` — a task in the queue or in work erased, neither closed nor cancelled (T-111): no card is left, so
 * the board, «Отменённые» included, no longer has it. What goes: the worktree `.qed/wt/T-NNN` with its uncommitted work
 * and the branch `qed/T-NNN` with its commits; the card (the live one and the copy in the main checkout); the files of
 * its sessions and their answers; its pictures, second opinion and release state; its analysis and records in the main
 * checkout; its links on the other cards — the number of the last task goes to the next new one (`nextTaskId`), and a
 * link left behind would point at that one. Files git tracks in the main checkout (a card committed earlier, a closed
 * card that linked to it) leave in one commit; the history of git itself is not rewritten. Claude Code's journals of
 * its sessions are the board's to remove (`App.deleteTask`): it knows Claude Code's folder, the CLI does not.
 *
 * Everything that may refuse comes before anything is removed, and the card goes last: a deletion that broke off
 * (a folder held by a program, a branch git would not delete) leaves the task on the board, and a repeat finishes it.
 *
 * The merge lock only when the deletion changes what a merge moves (T-170): files git tracks in the main checkout, or a
 * closed card. A task of the queue whose card git does not have goes at once, whatever merge runs meanwhile.
 */
import fs from 'node:fs';
import path from 'node:path';
import { answerPath } from '../shared/answer.js';
import { removePlan, removeTold } from '../shared/coord.js';
import { untrustDeferred } from '../shared/deferred-trust.js';
import { gitCommitOptions, git, isRepo, unlinkWorktreeLinks, worktreeList } from '../shared/git.js';
import { RELATION_LABEL, taskRef } from '../shared/labels.js';
import { ANALYSIS_DIR, SESSION_ID_RE, type SessionFile, type Task } from '../shared/schema.js';
import {
  listSessions,
  readReview,
  readTask,
  recordsDir,
  releaseDir,
  removeLeftoverWorktreeDirs,
  reviewDir,
  sessionPath,
  sessionsDir,
  taskExists,
  taskImagesDir,
  taskPath,
  tasksDir,
  worktreePath,
  worktreeTaskIds,
  writeTask,
} from '../shared/store.js';
import { cancelClose } from './close-request.js';
import { mainCheckoutOf, refuse, rootForTask, sectionSpan, statusPhrase } from './common.js';
import { LOCK_BUSY, gitPatient, mainBusyReason, mergeLockWaitMs, pidAlive, sessionLive, withMergeLock } from './merge.js';
import { isInside, samePath } from './repo.js';

export interface DeleteResult {
  id: string;
  title: string;
  /** the worktree `.qed/wt/<id>` went */
  worktree: boolean;
  /** the branch `qed/<id>` went */
  branch: boolean;
  /** the task's sessions — of its card and of its session files: the board removes Claude Code's journals of them */
  sessions: string[];
  /** cards whose links to the task were removed */
  unlinked: Array<{ id: string; title: string }>;
  /** repo-relative paths whose removal or change got committed in the main checkout */
  committed: string[];
  warnings: string[];
}

const LINKS_SECTION = 'Связи';
/** What `qed link` writes into «Связи» when nothing is linked (`NO_LINKS` of the context module). */
const NO_LINKS = '- связей нет';
const KIND_WORD = `(?:${RELATION_LABEL.parent}|${RELATION_LABEL.depends_on}|${RELATION_LABEL.related})`;

/**
 * The line of «Связи» about task `id`: «- зависит от и связана с T-111 «…» — …», or one `qed link` wrote before
 * 21.10.2026 («- related T-111 — …»). `(?!\d)`: T-111 is not T-1110.
 */
function linkLineRe(id: string): RegExp {
  return new RegExp(`^-\\s+(?:${KIND_WORD}(?: и ${KIND_WORD})*|parent|depends_on|related)\\s+${id}(?!\\d)`, 'u');
}

/** `body` without the line of «Связи» about `id`; a section left without links says so, as `qed link` writes it. */
export function bodyWithoutLink(body: string, id: string): string {
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  const span = sectionSpan(lines, LINKS_SECTION);
  if (!span) return body;
  const re = linkLineRe(id);
  const inner = lines.slice(span.start + 1, span.end);
  const kept = inner.filter((l) => !re.test(l.trim()));
  if (kept.length === inner.length) return body;
  const content = kept.some((l) => l.trim()) ? kept : [NO_LINKS, ...(span.end < lines.length ? [''] : [])];
  return [...lines.slice(0, span.start + 1), ...content, ...lines.slice(span.end)].join('\n');
}

/** Card `c` without its links to `id` (fields, reason, the line of «Связи»); null — it has none. */
export function withoutLinksTo(c: Task, id: string): Task | null {
  const reasons = c.link_reasons ?? {};
  const linked = c.parent === id || c.depends_on.includes(id) || c.related.includes(id) || Object.hasOwn(reasons, id);
  const body = bodyWithoutLink(c.body, id);
  if (!linked && body === c.body) return null;
  const rest = Object.fromEntries(Object.entries(reasons).filter(([k]) => k !== id));
  return {
    ...c,
    parent: c.parent === id ? null : c.parent,
    depends_on: c.depends_on.filter((d) => d !== id),
    related: c.related.filter((r) => r !== id),
    link_reasons: Object.keys(rest).length ? rest : undefined,
    body,
  };
}

/** Ids of every card the project has: in the main checkout and in the worktrees (`.qed/wt/<id>`). */
function cardIds(main: string): string[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(tasksDir(main));
  } catch {
    /* no cards */
  }
  const ids = names.map((n) => /^(T-\d+)\.md$/.exec(n)?.[1]).filter((x): x is string => !!x);
  return [...new Set([...ids, ...worktreeTaskIds(main)])].sort();
}

/** Files `<dir>/<id>.*` (`T-111.json`, `T-111.r1.codex.md`, `T-111.lock`) — not `T-1110.*`. */
function filesOf(dir: string, id: string): string[] {
  try {
    return fs
      .readdirSync(dir)
      .filter((n) => n.startsWith(`${id}.`))
      .map((n) => path.join(dir, n));
  } catch {
    return [];
  }
}

/** Records of task `id` by their file names: `D-2026-10-29-T111.md`, `D-2026-10-29-T111-2.md`. */
function recordFilesOf(main: string, id: string): string[] {
  const re = new RegExp(`^D-\\d{4}-\\d{2}-\\d{2}-${id.replace('-', '')}(?:-\\d+)?\\.md$`);
  try {
    return fs
      .readdirSync(recordsDir(main))
      .filter((n) => re.test(n))
      .map((n) => path.join(recordsDir(main), n));
  } catch {
    return [];
  }
}

function realPath(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

function firstLine(s: string): string {
  return s.trim().split(/\r?\n/)[0] ?? '';
}

function removeFile(file: string): void {
  try {
    fs.rmSync(file, { recursive: true, force: true });
  } catch {
    /* held — the rest goes anyway */
  }
}

export function deleteTask(root: string, id: string, opts: { json?: boolean } = {}): DeleteResult {
  const json = !!opts.json;
  const main = mainCheckoutOf(root);
  const where = rootForTask(main, id);
  if (!taskExists(where, id)) refuse(json, [`задачи ${id} нет — удалять нечего`]);
  const task = readTask(where, id);
  const ref = taskRef(id, task.title);
  if (task.status !== 'backlog' && task.status !== 'doing') refuse(json, [`${statusPhrase(task)} — удалить можно только задачу из очереди или в работе`]);

  const wt = worktreePath(main, id);
  const hasWt = fs.existsSync(wt);
  if (hasWt && isInside(process.cwd(), wt)) refuse(json, [`${ref}: команда запущена в рабочей копии задачи → запусти её из основной папки проекта`]);
  // every session in the worktree is the task's; in the main checkout — those of this task
  const sessionFiles: SessionFile[] = [...(hasWt ? listSessions(wt) : []), ...listSessions(main).filter((s) => s.task === id)];
  const now = Date.now();
  if (sessionFiles.some((s) => sessionLive(s, now))) refuse(json, [`${ref}: с ней работает сессия → закрой терминал задачи и повтори (с доски удаление закрывает её сессии само)`]);
  const review = readReview(main, id);
  if (review?.status === 'running' && typeof review.pid === 'number' && pidAlive(review.pid)) refuse(json, [`${ref}: идёт второе мнение → останови его и повтори (qed review ${id} --stop)`]);

  const repo = isRepo(main);
  const rel = (abs: string) => path.relative(main, abs).replace(/\\/g, '/');
  /**
   * What the deletion changes besides its worktree and branch. `lock` — it needs the merge lock (T-170): it changes or
   * commits files git tracks in the main checkout (a merge moves exactly those), or a closed card, whose branch a merge may
   * be taking right now. A task of the queue whose card is not in git and that no closed card links to needs none: no
   * merge touches what it changes, and it goes at once while another task's checks run.
   */
  const plan = (): DeletePlan => {
    // the task's own files in the main checkout; the worktree copy of the card goes with the worktree
    const own = [taskPath(main, id), path.join(main, ANALYSIS_DIR, `${id}.md`), ...recordFilesOf(main, id)].filter((f) => fs.existsSync(f));
    // the other cards that link to it, each where it is live; a closed card in the main checkout is committed history
    const edits: DeleteEdit[] = [];
    for (const other of cardIds(main)) {
      if (other === id) continue;
      const at = rootForTask(main, other);
      let c: Task;
      try {
        c = readTask(at, other);
      } catch {
        continue; // a card that does not read is left as it is
      }
      const cleaned = withoutLinksTo(c, id);
      if (cleaned) edits.push({ where: at, card: cleaned, closed: c.status === 'done' || c.status === 'dropped' });
    }
    const inMain = edits.filter((e) => samePath(e.where, main));
    const candidates = [...own.map(rel), ...inMain.filter((e) => e.closed).map((e) => rel(taskPath(main, e.card.id)))];
    // everything it writes or removes in the main checkout: git may track pictures and the like in some project
    const touched = [
      ...candidates,
      ...inMain.filter((e) => !e.closed).map((e) => rel(taskPath(main, e.card.id))),
      rel(taskImagesDir(main, id)),
      ...[...filesOf(reviewDir(main), id), ...filesOf(releaseDir(main), id)].map(rel),
    ];
    const tracked = repo ? new Set(git(['ls-files', '--', ...touched], main).stdout.split(/\r?\n/).filter(Boolean)) : new Set<string>();
    const toCommit = candidates.filter((p) => tracked.has(p));
    return { own, edits, toCommit, lock: repo && (tracked.size > 0 || edits.some((e) => e.closed)) };
  };
  const run = ({ own, edits, toCommit }: DeletePlan): DeleteResult => {
    if (toCommit.length) {
      const busy = mainBusyReason(main);
      if (busy) refuse(json, [`${ref}: не удалена — ${busy} (повторить позже — qed delete ${id})`]);
    }

    // the worktree and the branch first: they may refuse, and the card is still there to repeat with
    let worktree = false;
    let branch = false;
    // links first: git on Windows goes through a junction `node_modules` into the main checkout's (T-159)
    const links = fs.existsSync(wt) ? unlinkWorktreeLinks(wt) : [];
    if (links.length) throw new Error(`${ref}: рабочая копия не удалена — ссылку ${path.relative(wt, links[0]) || links[0]} снять не удалось (закрой программы, открытые в папке .qed/wt/${id}, и повтори)`);
    if (repo) {
      git(['worktree', 'prune'], main); // a folder deleted by hand stays registered
      const registered = () => worktreeList(main).some((w) => samePath(realPath(w.path), realPath(wt)));
      if (registered()) {
        const r = gitPatient(['worktree', 'remove', '--force', wt], main);
        // Windows: a folder that is some process's cwd loses its files and its registration, the folder itself stays
        if (r.code !== 0 && registered()) throw new Error(`${ref}: рабочая копия не удалена — ${firstLine(r.stderr || r.stdout) || `код выхода ${r.code}`} (закрой программы, открытые в папке .qed/wt/${id}, и повтори)`);
        worktree = true;
      }
    }
    if (fs.existsSync(wt)) {
      removeFile(wt);
      let left: string[] = [];
      try {
        left = fs.readdirSync(wt);
      } catch {
        /* gone */
      }
      if (left.length) throw new Error(`${ref}: папка .qed/wt/${id} удалена не целиком — её держит программа (закрой её и повтори)`);
      worktree = true;
    }
    if (repo && git(['show-ref', '--verify', '--quiet', `refs/heads/qed/${id}`], main).code === 0) {
      const r = gitPatient(['branch', '-D', `qed/${id}`], main);
      if (r.code !== 0) throw new Error(`${ref}: ветка qed/${id} не удалена — ${firstLine(r.stderr || r.stdout) || `код выхода ${r.code}`}`);
      branch = true;
    }

    // the time of a card stays: in «Готово» and «Отменённые» it is the time of closing, and the order of the columns
    for (const e of edits) writeTask(e.where, e.card, { touch: false });

    // only real session ids name files (T-185, N11): `sessions` of a card and `session_id` of a session file are text of
    // the repo — «../../x» would have removed `<path>.json` outside the project
    const ownId = (sid: unknown): sid is string => typeof sid === 'string' && SESSION_ID_RE.test(sid);
    const sessions = [...new Set([...task.sessions, ...sessionFiles.map((s) => s.session_id)])].filter(ownId);
    for (const s of sessionFiles) if (ownId(s.session_id)) removeFile(sessionPath(main, s.session_id));
    for (const sid of sessions) removeFile(answerPath(main, sid));
    cancelClose(main, id);
    untrustDeferred(main, id);
    removePlan(main, id);
    removeTold(main, id);
    removeFile(path.join(sessionsDir(main), 'resolutions', id));
    removeFile(taskImagesDir(main, id));
    for (const f of [...filesOf(reviewDir(main), id), ...filesOf(releaseDir(main), id)]) removeFile(f);
    // the card last: until it goes, the board shows the task and a repeat finishes what broke off
    for (const f of own) fs.rmSync(f, { force: true });
    removeLeftoverWorktreeDirs(main);

    const warnings: string[] = [];
    let committed: string[] = [];
    if (toCommit.length) {
      const r = gitPatient(['commit', ...gitCommitOptions(), '--quiet', '-m', `${id}: задача удалена`, '--', ...toCommit], main);
      if (r.code === 0) committed = toCommit;
      else warnings.push(`удаление не закоммичено: ${firstLine(r.stderr || r.stdout) || `код выхода ${r.code}`} (закоммить — git commit -- ${toCommit.join(' ')})`);
    }
    return {
      id,
      title: task.title,
      worktree,
      branch,
      sessions,
      unlinked: edits.map((e) => ({ id: e.card.id, title: e.card.title })),
      committed,
      warnings,
    };
  };
  const first = plan();
  if (!first.lock) return run(first);
  // read anew under the lock: the cards may have changed while it waited; a release holding the lock is not waited
  // for to its end — the person repeats after it (T-170)
  const r = withMergeLock(main, mergeLockWaitMs(), () => run(plan()), { waitHolds: false });
  if (r === null) refuse(json, [`${ref}: не удалена — ${LOCK_BUSY} (повторить — qed delete ${id})`]);
  return r;
}

/** A card that links to the task being deleted, without the link, and where it is written. */
interface DeleteEdit {
  where: string;
  card: Task;
  closed: boolean;
}

interface DeletePlan {
  own: string[];
  edits: DeleteEdit[];
  /** repo-relative paths git tracks whose removal or change the deletion commits */
  toCommit: string[];
  /** the deletion needs the merge lock */
  lock: boolean;
}

/** Lines for a person: the main fact first, then what went with the task. */
export function renderDelete(r: DeleteResult): string[] {
  const lines = [`${taskRef(r.id, r.title)} удалена насовсем`];
  if (r.worktree && r.branch) lines.push(`рабочая копия и ветка qed/${r.id} удалены`);
  else if (r.worktree) lines.push('рабочая копия удалена');
  else if (r.branch) lines.push(`ветка qed/${r.id} удалена`);
  if (r.unlinked.length) lines.push(`связи с ней убраны у ${r.unlinked.map((c) => taskRef(c.id, c.title)).join(', ')}`);
  if (r.committed.length) lines.push(`удаление из git закоммичено в основной папке: ${r.committed.join(', ')}`);
  return lines;
}
