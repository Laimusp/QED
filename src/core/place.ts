/**
 * core: a task is worked on in its own session (T-225) — the terminal the board opened for that task, in its worktree.
 * `qed start` from somewhere else refuses before any write and names `qed open`; work a session of the task left
 * uncommitted in the main checkout while the task has its own copy is named at its start and at its closing.
 *
 * Incident 14.11.2026: told «создай задачу и сразу запусти» in a chat without a project, Claude made the task in another
 * project, ran `qed start` from the chat and edited that project's main checkout. The card went «в работе» with no
 * board session; a click on it opened a fresh worktree without those edits.
 */
import fs from 'node:fs';
import path from 'node:path';
import { git, isRepo } from '../shared/git.js';
import { taskRef } from '../shared/labels.js';
import type { SessionFile, Task } from '../shared/schema.js';
import { QED_DIR, findRepoRoot, mainCheckoutOf, readSession, readTask, taskCodeOf, taskExists, taskRootFor, worktreePath } from '../shared/store.js';
import { refuse } from './common.js';
import { samePath } from './repo.js';

/** Who runs `qed start` (T-225): what the calling process's environment says of it. */
export interface StartCaller {
  /** `CLAUDE_CODE_SESSION_ID` — the Claude Code session running the command; null — none (a shell, the board's server) */
  session: string | null;
  /** `QED_SESSION` is set: the board opened this terminal — for a task or as a chat */
  board: boolean;
  /** `QED_TASK` — the task the board opened the terminal for; null — a chat */
  task: string | null;
  /** `QED_REPO` — the folder the board opened the terminal in; null — not said */
  repo: string | null;
  /** the folder the command runs in */
  cwd: string;
}

export function callerOf(env: NodeJS.ProcessEnv, cwd: string): StartCaller {
  const session = env.CLAUDE_CODE_SESSION_ID?.trim() || null;
  const task = env.QED_TASK?.trim() || null;
  return { session, board: !!env.QED_SESSION?.trim(), task, repo: env.QED_REPO?.trim() || null, cwd };
}

/** The project (main checkout) of a folder, or null outside any. */
function projectOf(dir: string): string | null {
  const root = findRepoRoot(dir);
  return root ? mainCheckoutOf(root) : null;
}

/** «T-002 «Кэш ответов API»» of the task a board's terminal was opened for; its bare number when there is no card. */
function otherRef(root: string, id: string): string {
  try {
    const at = taskRootFor(root, id);
    return taskExists(at, id) ? taskRef(id, readTask(at, id).title) : id;
  } catch {
    return id;
  }
}

/**
 * How to open the task's session from where the command runs: `qed open` finds the project by its folder, so a folder of
 * another project — or of none, a chat without a project — needs `--repo` of the task's project.
 */
export function openCommand(id: string, root: string, cwd: string): string {
  const project = mainCheckoutOf(root);
  const here = projectOf(cwd);
  return `qed open ${id}${here && samePath(here, project) ? '' : ` --repo "${project}"`}`;
}

/**
 * Refuses, before any write, a `qed start` that would let a Claude Code session work on the task outside its place:
 * - a terminal the board opened as a chat or for another task (`QED_SESSION`, `QED_TASK` not this one, or this number of
 *   another project — `QED_REPO`) — the task gets its own session by `qed open`, in its worktree;
 * - a session outside the task's worktree when the task has one (a terminal started by hand in the main checkout).
 * Pass: no Claude Code session (the board's drag of a card, a person in a shell), a session named by `--session` (the
 * board's server starts the session it opens — `explicit`), the task's own terminal in its own folder.
 */
export function checkStartPlace(root: string, where: string, task: Task, caller: StartCaller, explicit: boolean, json: boolean): void {
  if (explicit || !caller.session) return;
  const ref = taskRef(task.id, task.title);
  const open = openCommand(task.id, root, caller.cwd);
  // the same number in another project is another task: a terminal of T-002 of one project does not start T-002 of another
  const repo = caller.repo ? projectOf(caller.repo) : null;
  const foreign = !!repo && !samePath(repo, mainCheckoutOf(root));
  if (caller.board && (caller.task !== task.id || foreign)) {
    const who = !caller.task ? 'чат' : foreign ? `сессия ${caller.task} другого проекта` : `сессия ${otherRef(root, caller.task)}`;
    refuse(json, [`${ref}: задачу ведёт её сессия доски, а это ${who} → открой её сессию и работай там, не здесь (${open}; «сразу в работу» — с --now)`]);
  }
  const copy = worktreePath(mainCheckoutOf(root), task.id);
  if (samePath(where, copy) && !samePath(root, where)) {
    refuse(json, [`${ref}: у задачи своя рабочая копия ${copy}, а эта сессия работает в ${root} → открой её сессию и работай там (${open})`]);
  }
}

/** Work of the task left in the main checkout (T-225): where, by which of its sessions, which files. */
export interface StrayedWork {
  main: string;
  /** the task's sessions whose folder was the main checkout */
  sessions: string[];
  /** files of the main checkout not committed and changed since the first of them began, `.qed/` aside, sorted */
  files: string[];
}

/** A file changed this long before a session's start still counts: the session file's clock and the disk's may differ. */
const SINCE_SLACK_MS = 60_000;

/**
 * Uncommitted work in the main checkout that may be the task's: the task's code lives on its own branch or worktree,
 * yet one of its sessions worked in the main checkout (its session file there, `cwd` the main checkout — `qed start`
 * from a chat before T-225, a terminal started there by hand), and files there changed since that session began.
 * null — nothing such, or it could not be told (no git, an unreadable file): the signal is a hint, never a stop.
 */
export function strayedWork(root: string, task: Task): StrayedWork | null {
  try {
    const main = mainCheckoutOf(root);
    // the session files first — a read of a few files; git only for a task that has such a session (every board's open
    // of a session runs `qed start`)
    const there = task.sessions
      .map((s) => readSession(main, s))
      .filter((f): f is SessionFile => !!f && f.task === task.id && samePath(f.cwd || main, main));
    if (!there.length || !isRepo(main) || taskCodeOf(main, task.id).kind === 'main') return null;
    const starts = there.map((f) => Date.parse(f.started)).filter((t) => Number.isFinite(t));
    const since = starts.length ? Math.min(...starts) - SINCE_SLACK_MS : 0;
    const files = changedSince(main, since);
    return files.length ? { main, sessions: there.map((f) => f.session_id), files } : null;
  } catch {
    return null;
  }
}

/**
 * Uncommitted files of `dir` (`.qed/` aside) changed at or after `since` (ms); a deleted one counts — its time is gone.
 * `git status -z`: an entry is «XY path»; a rename or copy is followed by its old path, which is skipped.
 */
function changedSince(dir: string, since: number): string[] {
  const r = git(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', '.', `:(exclude)${QED_DIR}`], dir);
  if (r.code !== 0) return [];
  const parts = r.stdout.split('\0');
  const out = new Set<string>();
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const file = entry.slice(3);
    if (xy.includes('R') || xy.includes('C')) i++;
    let mtime: number | null = null;
    try {
      mtime = fs.statSync(path.join(dir, file)).mtimeMs;
    } catch {
      mtime = null;
    }
    if (mtime === null || mtime >= since) out.add(file.replace(/\\/g, '/'));
  }
  return [...out].sort();
}

/** How many files the line names before «и ещё N». */
const STRAYED_SHOWN = 5;

/** One line: what lies in the main checkout and what to do with it. */
export function strayedText(s: StrayedWork): string {
  const shown = s.files.slice(0, STRAYED_SHOWN).join(', ');
  const more = s.files.length > STRAYED_SHOWN ? ` и ещё ${s.files.length - STRAYED_SHOWN}` : '';
  return (
    `в основной папке ${s.main} незакоммиченные правки, а сессия задачи работала там: ${shown}${more} → ` +
    'перенеси их в рабочую копию задачи и закоммить в её ветке; из основной папки убрать — с согласия пользователя'
  );
}
