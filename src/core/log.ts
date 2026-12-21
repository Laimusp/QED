/**
 * core: `qed log "<текст>" [--files a,b]` — work done outside tasks as a line of the table of contents (SPEC §«Команды CLI», §«Память»):
 * a fix made from a board chat, a rule agreed without a card. The line goes to `.qed/log.md`, INDEX.md is rebuilt, and
 * both are committed at once — only these paths, whatever else is staged: an uncommitted INDEX.md in the main checkout
 * would block the next merge of a task branch. In the main checkout the write holds the merge lock (`acquireMergeLock`)
 * so it never lands in the middle of a `qed done`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { gitCommitOptions, git, isAncestor, isRepo } from '../shared/git.js';
import { shorten } from '../shared/labels.js';
import { QED_DIR, INDEX_FILE, mainCheckoutOf, readTask, taskExists } from '../shared/store.js';
import { refuse } from './common.js';
import { LOG_REL, type LogEntry, formatLogEntry, logEntry, logPath, readLog, writeIndex } from './index.js';
import { LOCK_BUSY, acquireMergeLock, gitPatient, mainBusyReason, mergeLockWaitMs } from './merge.js';
import { repoInfo } from './repo.js';

/** A line of work outside tasks is read in one glance, like a line of a record. */
export const LOG_TEXT_MAX = 300;
const LOG_HEADER = '# QED — работа вне задач';

export interface LogResult {
  entry: LogEntry;
  path: string;
  index: string;
  /** the commit with the line; null — not a git folder */
  commit: string | null;
}

function appendLine(file: string, line: string): void {
  const cur = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const head = cur ? (cur.endsWith('\n') ? '' : '\n') : `${LOG_HEADER}\n\n`;
  fs.appendFileSync(file, `${head}${line}\n`, 'utf8');
}

/** `git add` + `git commit -- <paths>`: these paths only (other staged changes stay staged), waiting out `index.lock`. */
export function commitPaths(root: string, paths: string[], message: string): string {
  const add = gitPatient(['add', '--', ...paths], root);
  if (add.code !== 0) throw new Error(`git add: ${(add.stderr || add.stdout).trim()}`);
  const c = gitPatient(['commit', ...gitCommitOptions(), '--quiet', '-m', message, '--', ...paths], root);
  if (c.code !== 0) throw new Error(`git commit: ${(c.stderr || c.stdout).trim()}`);
  return gitPatient(['rev-parse', 'HEAD'], root).stdout.trim();
}

export function addLog(root: string, text: string, files: string[] = [], opts: { json?: boolean } = {}): LogResult {
  const entry = logEntry(text, files);
  if (!entry.text) refuse(!!opts.json, ['текст пуст — напиши одной строкой, что изменилось вне задач (qed log "…")']);
  const r = writeLogs(root, [entry], { json: !!opts.json, message: `qed log: ${shorten(entry.text, 60)}`, keepRepeats: true });
  return { entry, path: r.path, index: r.index ?? '', commit: r.commit };
}

/** How many lines one `qed log --batch` takes: the conclusions of one chat (T-176), not a dump of it. */
export const LOG_BATCH_MAX = 20;

export interface LogBatchResult {
  /** lines written, in order */
  written: LogEntry[];
  /** lines left out: the same text is in `.qed/log.md` already (a repeated run after a failure) */
  repeats: LogEntry[];
  path: string;
  /** null — nothing written, the index stays */
  index: string | null;
  commit: string | null;
}

/**
 * `qed log --batch`: lines of work outside tasks from a JSON list on stdin (`[{text, files?}]`) — one lock, one rebuild
 * of INDEX.md, one commit. A line whose text `.qed/log.md` already has is left out: `qed chat-notes` (T-176) repeats a
 * write that failed half-way, and a line must not show up twice. Nothing new → nothing written, no commit.
 */
export function addLogBatch(root: string, raw: unknown, opts: { json?: boolean; message?: string } = {}): LogBatchResult {
  const json = !!opts.json;
  if (!Array.isArray(raw)) refuse(json, ['на входе не список — нужен JSON вида [{"text": "…", "files": ["…"]}]']);
  const list = raw as unknown[];
  if (!list.length) refuse(json, ['список строк пуст — нечего записывать']);
  if (list.length > LOG_BATCH_MAX) refuse(json, [`строк ${list.length} — за раз не больше ${LOG_BATCH_MAX}`]);
  const problems: string[] = [];
  const entries: LogEntry[] = [];
  list.forEach((x, i) => {
    const o = x && typeof x === 'object' && !Array.isArray(x) ? (x as Record<string, unknown>) : null;
    const text = typeof o?.text === 'string' ? o.text : '';
    const files = Array.isArray(o?.files) ? (o.files as unknown[]).filter((f): f is string => typeof f === 'string') : [];
    const e = logEntry(text, files);
    if (!e.text) problems.push(`строка ${i + 1}: текст пуст`);
    else if (e.text.length > LOG_TEXT_MAX) problems.push(`строка ${i + 1}: текст длиннее ${LOG_TEXT_MAX} символов — сократи`);
    else if (e.files.length > 5) problems.push(`строка ${i + 1}: файлов ${e.files.length} — оставь до 5 ключевых`);
    else entries.push(e);
  });
  if (problems.length) refuse(json, problems);
  return writeLogs(root, entries, { json, message: opts.message || `qed log: ${entries.length} строк вне задач` });
}

/**
 * Where a line of work outside tasks goes: `root`, unless it is the worktree of a closed task whose branch is in the main
 * branch already (a live session keeps the worktree after the merge) — a line written there never reached main, nothing
 * merges that branch again, and the sweep kept the worktree for it (T-238): the main checkout
 * then (T-238).
 */
export function logRootOf(root: string): string {
  const main = mainCheckoutOf(root);
  if (path.resolve(main) === path.resolve(root)) return root;
  const id = path.basename(path.resolve(root));
  try {
    if (!taskExists(root, id) || readTask(root, id).status !== 'done') return root;
    const head = git(['rev-parse', '--verify', 'HEAD'], root).stdout.trim();
    return head && isAncestor(main, head, 'HEAD') ? main : root;
  } catch {
    return root;
  }
}

/** The write itself: under the merge lock in the main checkout, lines appended, INDEX.md rebuilt, these paths committed. */
function writeLogs(at: string, entries: LogEntry[], o: { json: boolean; message: string; keepRepeats?: boolean }): LogBatchResult {
  const { json } = o;
  const root = logRootOf(at);
  for (const e of entries) {
    if (e.text.length > LOG_TEXT_MAX) refuse(json, [`текст длиннее ${LOG_TEXT_MAX} символов — сократи до одной строки: что изменилось и где`]);
  }
  const git = isRepo(root);
  const info = git ? repoInfo(root) : null;
  const main = !!info && !info.inWorktree;
  let release: (() => void) | null = null;
  if (main) {
    release = acquireMergeLock(root, mergeLockWaitMs());
    if (!release) refuse(json, [`строка не записана: ${LOCK_BUSY} — повтори через минуту`]);
  }
  try {
    if (main) {
      const busy = mainBusyReason(root);
      if (busy) refuse(json, [`строка не записана: ${busy} — сначала закончи там начатое`]);
    }
    const file = logPath(root);
    const have = new Set(o.keepRepeats ? [] : readLog(root).map((e) => e.text));
    const written: LogEntry[] = [];
    const repeats: LogEntry[] = [];
    for (const e of entries) {
      if (have.has(e.text)) {
        repeats.push(e);
        continue;
      }
      have.add(e.text);
      written.push(e);
    }
    if (!written.length) return { written, repeats, path: file, index: null, commit: null };
    for (const e of written) appendLine(file, formatLogEntry(e));
    const idx = writeIndex(root);
    const commit = git ? commitPaths(root, [LOG_REL, `${QED_DIR}/${INDEX_FILE}`, ...idx.revised], o.message) : null;
    return { written, repeats, path: file, index: idx.path, commit };
  } finally {
    release?.();
  }
}
