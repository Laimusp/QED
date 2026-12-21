/**
 * `qed promote T-042` — reusable decisions → the global journal `~/.qed/log.md` (SPEC §«Память»).
 * Claude Code's memory of the project gets nothing since T-059: its MEMORY.md is loaded into every session of the
 * project and only up to 200 lines, and decision lines there were a copy of the table of contents (.qed/INDEX.md) —
 * one that kept replaced records «действует» (T-031). The memory stays for Claude Code's own notes.
 *
 * Conventions: `~/.qed` = env QED_HOME || ~/.qed; the project in a journal line is the main checkout's folder name
 * (a worktree reports the repo it belongs to).
 */
import type { Command } from 'commander';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SECTION, type DecisionRecord, humanDate } from '../shared/schema.js';
import { RECORD_STATUS_LABEL, REUSABLE_LABEL, taskRef } from '../shared/labels.js';
import { listRecordsForTask, readTask, taskExists } from '../shared/store.js';
import { git } from '../shared/git.js';
import { type TitleOf, noTitles, rootFrom, sectionLines, titleLookup } from './common.js';

export interface PromotedRecord {
  id: string;
  title: string;
  log: 'added' | 'exists';
}

export interface PromoteResult {
  task: string;
  repo: string;
  logFile: string;
  promoted: PromotedRecord[];
  skipped: Array<{ id: string; reason: string }>;
}

export function qedHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.QED_HOME || path.join(os.homedir(), '.qed');
}

/** Main checkout for a linked worktree (git common dir's parent); the dir itself otherwise. */
export function memoryRepoRoot(root: string): string {
  const r = git(['rev-parse', '--path-format=absolute', '--git-common-dir'], root, { timeoutMs: 10_000 });
  const common = r.code === 0 ? r.stdout.trim() : '';
  if (common && path.basename(common) === '.git') return path.resolve(path.dirname(common));
  return path.resolve(root);
}

/** Title of the card; undefined when it does not parse (the number alone is shown then — promote must not fail on it). */
function titleOfTask(root: string, id: string): string | undefined {
  try {
    return readTask(root, id).title;
  } catch {
    return undefined;
  }
}

function readIfExists(file: string): string {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

function appendLine(file: string, line: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const cur = readIfExists(file);
  const sep = cur.length === 0 || cur.endsWith('\n') ? '' : '\n';
  fs.appendFileSync(file, `${sep}${line}\n`, 'utf8');
}

/** `21.10.2026 · <проект> · T-042 «<задача>» · <выбор> · потому что <первая строка «Решение»> · D-…` (SPEC §«Память»; the id stays last — dedup). */
export function logLine(repoName: string, r: DecisionRecord, taskTitle?: string): string {
  const why = sectionLines(r.body, SECTION.decision)[0] ?? '—';
  return `${humanDate(r.date)} · ${repoName} · ${taskRef(r.task, taskTitle)} · ${r.title} · потому что ${why} · ${r.id}`;
}

/**
 * The journal has this record of this project already: a line that ends with its id and names the project second
 * (`logLine`). Record ids repeat across projects (`D-<date>-T<task>`): the id alone kept a second project's record out.
 */
export function inJournal(lines: readonly string[], repoName: string, id: string): boolean {
  return lines.some((l) => {
    const line = l.trim();
    return line.endsWith(` · ${id}`) && line.split(' · ')[1] === repoName;
  });
}

export function promoteTask(root: string, id: string, env: NodeJS.ProcessEnv = process.env): PromoteResult {
  if (!taskExists(root, id)) throw new Error(`задача ${id} не найдена`);
  const taskTitle = titleOfTask(root, id);
  const mainRoot = memoryRepoRoot(root);
  const repoName = path.basename(mainRoot);
  const logFile = path.join(qedHome(env), 'log.md');
  const result: PromoteResult = { task: id, repo: mainRoot, logFile, promoted: [], skipped: [] };

  for (const r of listRecordsForTask(root, id)) {
    if (!r.reusable) {
      result.skipped.push({ id: r.id, reason: `не отмечена «${REUSABLE_LABEL}»` });
      continue;
    }
    if (r.status !== 'accepted' && r.status !== 'provisional') {
      result.skipped.push({ id: r.id, reason: `статус «${RECORD_STATUS_LABEL[r.status]}», а нужен «${RECORD_STATUS_LABEL.accepted}» или «${RECORD_STATUS_LABEL.provisional}»` });
      continue;
    }
    // (а) global journal, dedup by project and record id
    const logLines = readIfExists(logFile).split(/\r?\n/);
    let log: PromotedRecord['log'] = 'exists';
    if (!inJournal(logLines, repoName, r.id)) {
      appendLine(logFile, logLine(repoName, r, taskTitle));
      log = 'added';
    }
    result.promoted.push({ id: r.id, title: r.title, log });
  }
  return result;
}

/** A line per fact; where the line went is in parentheses at the end. `titleOf` names the task and skipped records. */
export function renderPromote(res: PromoteResult, titleOf: TitleOf = noTitles): string[] {
  const lines: string[] = [];
  for (const p of res.promoted) {
    const ref = taskRef(p.id, p.title);
    lines.push(`${ref}: ${p.log === 'added' ? 'добавлена в общий журнал' : 'уже есть в общем журнале'} (${res.logFile})`);
  }
  for (const s of res.skipped) lines.push(`${taskRef(s.id, titleOf(s.id))}: пропущена — ${s.reason}`);
  if (!res.promoted.length) {
    lines.push(`${taskRef(res.task, titleOf(res.task))}: нет записей «${REUSABLE_LABEL}» среди действующих и временных — в журнал ничего не ушло`);
  }
  return lines;
}

export async function promoteCommand(program: Command, id: string, opts: { json?: boolean }): Promise<void> {
  const { ValidationFailure } = await import('../cli.js');
  const root = rootFrom(program);
  if (!taskExists(root, id)) throw new ValidationFailure([`задача ${id} не найдена`]);
  const res = promoteTask(root, id);
  if (opts.json) {
    process.stdout.write(JSON.stringify(res) + '\n');
    return;
  }
  const taskTitle = titleOfTask(root, id);
  const records = titleLookup([], listRecordsForTask(root, id));
  const titleOf: TitleOf = (x) => (x === id ? taskTitle : records(x));
  process.stdout.write(renderPromote(res, titleOf).join('\n') + '\n');
}
