/**
 * `qed check` — consistency report of `.qed/` (SPEC §«Команды CLI» context):
 * contradictions (two accepted with shared files AND keywords/tags, neither supersedes the other),
 * dangling ids (a record of `builds_on` / `supersedes` counts when the main checkout has it), parent/depends_on cycles, `doing` without
 * sessions or idle > 7 days, unmerged branches (`pending`, `conflict`, `failed`), files that fail to parse,
 * plus optional `--stale` git history check. Findings → exit 1 (list), none → «нарушений нет».
 * Messages are for people: labels from labels.ts, ids with titles.
 */
import type { Command } from 'commander';
import path from 'node:path';
import { humanDate, mergeHolds, type MergeState } from '../shared/schema.js';
import { MERGE_HINT, MERGE_LABEL, RECORD_FIELD_LABEL, RELATION_LABEL, STALE_LABEL, TASK_FIELD_LABEL, TASK_STATUS_LABEL, taskRef } from '../shared/labels.js';
import { mainCheckoutOf, readTask, taskExists, worktreePath, worktreeTaskIds } from '../shared/store.js';
import { GitTimes, chainCycle, findCycles, listRecordsSafe, listRecordsWithMain, listTasksSafe, normPath, rootFrom, staleFiles, titleLookup } from './common.js';
import { keywordsOf } from './related.js';

export type CheckKind = 'stale' | 'conflict' | 'dangling' | 'cycle' | 'inactive' | 'merge' | 'broken';

export interface CheckItem {
  kind: CheckKind;
  /** task or record id (file name for `broken`) */
  id: string;
  /** other ids involved */
  ids: string[];
  message: string;
}

export const IDLE_DAYS = 7;

/** Titles in a cycle line are cut shorter: the line lists several tasks. */
const CYCLE_TITLE_CHARS = 24;

export const KIND_LABEL: Record<CheckKind, string> = {
  stale: STALE_LABEL,
  conflict: 'противоречие',
  dangling: 'висячая ссылка',
  cycle: 'цикл',
  inactive: 'без движения',
  merge: MERGE_LABEL.pending,
  broken: 'файл не читается',
};

export const NO_FINDINGS = 'нарушений нет';

function intersect(a: string[], b: string[]): string[] {
  const s = new Set(b);
  return [...new Set(a.filter((x) => s.has(x)))];
}

export function checkRepo(root: string, opts: { now?: Date; stale?: boolean } = {}): CheckItem[] {
  const items: CheckItem[] = [];
  const { tasks, broken: brokenTasks } = listTasksSafe(root);
  const own = listRecordsSafe(root);
  const { records, broken: brokenRecords } = own;
  for (const b of [...brokenTasks, ...brokenRecords]) {
    items.push({ kind: 'broken', id: path.basename(b.file), ids: [], message: `${path.relative(root, b.file)}: ${b.error}` });
  }
  const taskIds = new Set(tasks.map((t) => t.id));
  const recordIds = new Set(records.map((r) => r.id));
  // records closed in the main checkout after a task worktree was made: built on or replaced from the copy, not dangling
  const withMain = listRecordsWithMain(root, own).records;
  const anyRecordIds = new Set(withMain.map((r) => r.id));
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const titleOf = titleLookup(tasks, withMain);
  const ref = (id: string, max?: number) => taskRef(id, titleOf(id), max);

  // stale (opt-in: scans git history)
  if (opts.stale) {
    const times = new GitTimes(root);
    for (const r of records) {
      if (r.status !== 'accepted' && r.status !== 'provisional') continue;
      const changed = staleFiles(r, times);
      if (changed.length) items.push({ kind: 'stale', id: r.id, ids: [], message: `${ref(r.id)} — файлы изменены после записи: ${changed.join(', ')}` });
    }
  }

  // contradictions
  const accepted = records.filter((r) => r.status === 'accepted');
  for (let i = 0; i < accepted.length; i++) {
    for (let j = i + 1; j < accepted.length; j++) {
      const a = accepted[i];
      const b = accepted[j];
      if (a.supersedes.includes(b.id) || b.supersedes.includes(a.id)) continue;
      const files = intersect(a.files.map(normPath), b.files.map(normPath));
      if (!files.length) continue;
      const words = intersect(
        keywordsOf(a).map((x) => x.trim().toLowerCase()).filter(Boolean),
        keywordsOf(b).map((x) => x.trim().toLowerCase()).filter(Boolean),
      );
      if (!words.length) continue;
      items.push({
        kind: 'conflict',
        id: a.id,
        ids: [b.id],
        message: `${ref(a.id)} и ${ref(b.id)}: общие файлы (${files.join(', ')}) и ${RECORD_FIELD_LABEL.keywords} (${words.join(', ')}), но ни одна не заменяет другую`,
      });
    }
  }

  // dangling references: «<who>: <relation> <target> — такой задачи нет»
  const dangling = (id: string, relation: string, target: string, exists: boolean, what: 'задачи' | 'записи') => {
    if (!exists) items.push({ kind: 'dangling', id, ids: [target], message: `${ref(id)}: ${relation} ${target} — такой ${what} нет` });
  };
  for (const t of tasks) {
    if (t.parent) dangling(t.id, RELATION_LABEL.parent, t.parent, taskIds.has(t.parent), 'задачи');
    for (const d of t.depends_on) dangling(t.id, RELATION_LABEL.depends_on, d, taskIds.has(d), 'задачи');
    for (const d of t.related) dangling(t.id, RELATION_LABEL.related, d, taskIds.has(d), 'задачи');
    for (const d of t.decisions) dangling(t.id, `в списке «${TASK_FIELD_LABEL.decisions}»`, d, recordIds.has(d), 'записи');
    for (const b of t.builds_on ?? []) dangling(t.id, RELATION_LABEL.builds_on, b.decision, anyRecordIds.has(b.decision), 'записи');
  }
  for (const r of records) {
    dangling(r.id, RECORD_FIELD_LABEL.task, r.task, taskIds.has(r.task), 'задачи');
    for (const s of r.supersedes) dangling(r.id, RECORD_FIELD_LABEL.supersedes, s, anyRecordIds.has(s), 'записи');
  }

  // cycles: the closing id is repeated without its title
  const chain = (cyc: string[]) => cyc.map((id, i) => (i === cyc.length - 1 ? id : ref(id, CYCLE_TITLE_CHARS))).join(' → ');
  const seenParentCycles = new Set<string>();
  for (const t of tasks) {
    const cyc = chainCycle(t.id, (id) => byId.get(id)?.parent ?? null);
    if (!cyc) continue;
    const key = [...new Set(cyc)].sort().join('>');
    if (seenParentCycles.has(key)) continue;
    seenParentCycles.add(key);
    items.push({ kind: 'cycle', id: cyc[0], ids: cyc, message: `«${RELATION_LABEL.parent}» по кругу: ${chain(cyc)}` });
  }
  for (const cyc of findCycles([...taskIds], (id) => byId.get(id)?.depends_on ?? [])) {
    items.push({ kind: 'cycle', id: cyc[0], ids: cyc, message: `«${RELATION_LABEL.depends_on}» по кругу: ${chain(cyc)}` });
  }

  // doing without activity
  const now = (opts.now ?? new Date()).getTime();
  for (const t of tasks) {
    if (t.status !== 'doing') continue;
    const doing = `${ref(t.id)} ${TASK_STATUS_LABEL.doing}`;
    if (t.sessions.length === 0) items.push({ kind: 'inactive', id: t.id, ids: [], message: `${doing}, но сессий у неё не было` });
    const upd = Date.parse(t.updated);
    if (Number.isFinite(upd) && now - upd > IDLE_DAYS * 86_400_000) {
      items.push({ kind: 'inactive', id: t.id, ids: [], message: `${doing}, но не менялась с ${humanDate(t.updated)} — больше ${IDLE_DAYS} дней` });
    }
  }

  // unmerged branches: pending, conflict, failed (including live worktree cards when run from main)
  const worktreeMerge = new Map<string, MergeState>();
  if (mainCheckoutOf(root) === root) {
    for (const id of worktreeTaskIds(root)) {
      const wt = worktreePath(root, id);
      if (!taskExists(wt, id)) continue;
      try {
        const wtTask = readTask(wt, id);
        if (mergeHolds(wtTask.merge)) worktreeMerge.set(id, wtTask.merge);
      } catch {
        /* unreadable worktree card */
      }
    }
  }
  for (const t of tasks) {
    const m = mergeHolds(t.merge) ? t.merge : worktreeMerge.get(t.id);
    if (!m) continue;
    const detail = m === 'pending' ? 'влить её можно кнопкой «Влить ветку» на карточке' : `${MERGE_LABEL[m]}: ${MERGE_HINT[m]}`;
    items.push({ kind: 'merge', id: t.id, ids: [], message: `${ref(t.id)} — ${detail}` });
  }

  return items;
}

export function renderCheck(items: CheckItem[]): string[] {
  return items.map((x) => `[${KIND_LABEL[x.kind]}] ${x.message}`);
}

export async function checkCommand(program: Command, opts: { stale?: boolean; json?: boolean }): Promise<void> {
  const { ValidationFailure } = await import('../cli.js');
  const root = rootFrom(program);
  const items = checkRepo(root, { stale: !!opts.stale });
  if (opts.json) {
    process.stdout.write(JSON.stringify({ ok: items.length === 0, items }, null, 2) + '\n');
    if (items.length) throw new ValidationFailure([]);
    return;
  }
  if (items.length) throw new ValidationFailure(renderCheck(items));
  process.stdout.write(`${NO_FINDINGS}\n`);
}
