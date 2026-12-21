/**
 * core: shared helpers for command implementations — repo root resolution,
 * human/JSON output, validation refusal (ValidationFailure from src/cli.ts).
 */
import type { Command } from 'commander';
import path from 'node:path';
import { ValidationFailure } from '../cli.js';
import { TASK_STATUS_LABEL, plural as pluralForm, taskRef } from '../shared/labels.js';
import { TASK_ID_RE, RECORD_ID_RE, type Task } from '../shared/schema.js';
import fs from 'node:fs';
import { isLooseRoot, mainCheckoutOf, readRecord, readTask, recordExists, requireRepoRoot, taskExists, taskRootFor } from '../shared/store.js';

export { ValidationFailure };

/** `--repo <path>` from the root program, else nearest `.qed/` above cwd. */
export function resolveRoot(program: Command): string {
  const repo = program.opts().repo as string | undefined;
  const root = repo ? requireRepoRoot(repo) : requireRepoRoot(process.cwd());
  // the folder of the chats without a project (T-200) has `.qed/` for the hooks alone: a task made or started there
  // belongs to no project, its work would land nowhere (T-225)
  if (isLooseRoot(root)) {
    throw new ValidationFailure([`папка чатов без проекта (${root}): задач здесь нет → укажи папку проекта (--repo <папка проекта>)`]);
  }
  return root;
}

/**
 * Worktree-mode (SPEC §«Параллельная работа»): task-scoped commands operate in the task's worktree `.qed/wt/<task>` when it has one (run
 * from the main checkout), and in the main checkout for a task made from another task's worktree (see `taskRootFor`).
 */
export function rootForTask(root: string, taskId: string): string {
  return taskRootFor(root, taskId);
}

export { mainCheckoutOf };

export interface CommandOutput {
  /** printed to stdout as the only output under --json */
  json: unknown;
  /** one fact per line, stdout, human mode */
  lines: string[];
  /** stderr in both modes */
  warnings?: string[];
}

export function emit(out: CommandOutput, json: boolean): void {
  if (json) process.stdout.write(JSON.stringify(out.json, null, 2) + '\n');
  else for (const l of out.lines) process.stdout.write(l + '\n');
  for (const w of out.warnings ?? []) process.stderr.write(w + '\n');
}

/**
 * Validation/business refusal (exit 1). Under --json the violations are also
 * written to stdout as `{ok:false, violations:[…], …extra}` so a caller parsing
 * stdout gets structured data; cli.ts still prints the lines to stderr.
 */
export function refuse(json: boolean, lines: string[], extra: Record<string, unknown> = {}): never {
  if (json) process.stdout.write(JSON.stringify({ ok: false, violations: lines, ...extra }, null, 2) + '\n');
  throw new ValidationFailure(lines);
}

export function assertTaskId(id: string): string {
  const s = id.trim();
  if (!TASK_ID_RE.test(s)) throw new Error(`«${id}» — не номер задачи (нужен вид T-042)`);
  return s;
}

export function assertRecordId(id: string): string {
  const s = id.trim();
  if (!RECORD_ID_RE.test(s)) throw new Error(`«${id}» — не номер записи (нужен вид D-2026-10-21-T042)`);
  return s;
}

/** Title by id — a task (T-…) or a decision record (D-…); undefined when the file is missing or unreadable. */
export type TitleOf = (id: string) => string | undefined;

/** Cached title lookup in `root`: a broken or missing file yields undefined, so the caller shows the bare id. */
export function titleLookup(root: string): TitleOf {
  const cache = new Map<string, string | undefined>();
  return (id) => {
    if (!cache.has(id)) {
      let title: string | undefined;
      try {
        if (TASK_ID_RE.test(id) && taskExists(root, id)) title = readTask(root, id).title;
        else if (RECORD_ID_RE.test(id) && recordExists(root, id)) title = readRecord(root, id).title;
      } catch {
        title = undefined;
      }
      cache.set(id, title);
    }
    return cache.get(id);
  };
}

/** «T-002 «Кэш ответов API» в очереди» — the task with its status label, the subject of a refusal. */
export function statusPhrase(t: Pick<Task, 'id' | 'title' | 'status'>): string {
  return `${taskRef(t.id, t.title)} ${TASK_STATUS_LABEL[t.status]}`;
}

/** «a, b, c и ещё 2»: at most `max` names, the rest counted. */
export function fileList(files: string[], max = 3): string {
  if (files.length <= max) return files.join(', ');
  return `${files.slice(0, max).join(', ')} и ещё ${files.length - max}`;
}

export { noteStamp } from '../shared/schema.js';

/** `a,b, c` → ['a','b','c'] (commander collects a single string). */
export function splitList(v: string | string[] | undefined): string[] {
  if (!v) return [];
  const arr = Array.isArray(v) ? v : [v];
  return arr
    .flatMap((s) => s.split(','))
    .map((s) => s.trim())
    .filter(Boolean);
}

// the body's sections and the note line moved to src/shared/schema.ts (T-176: `qed link` writes notes too)
export { type SectionSpan, appendNote, sectionSpan } from '../shared/schema.js';

/** Russian plural with the number: plural(5, 'строка', 'строки', 'строк') → «5 строк». */
export function plural(n: number, one: string, few: string, many: string): string {
  return `${n} ${pluralForm(n, [one, few, many])}`;
}
