/**
 * «Связи» of a task for the panel: the card fields (`parent`, `depends_on`, `related`, `link_reasons`,
 * `link_conflicts`, `builds_on`) plus the reverse links other cards hold (who waits for this task, its subtasks, who
 * relates to it). Cards linked before 21.10.2026 have no `link_reasons`: their reasons come from the old English lines
 * of «## Связи» (`- parent T-002 — …`, `- конфликт с D-… — …`). Groups go in the order of `RELATION_GROUP_LABEL` (most
 * urgent first); a task or a record is listed once, in its most urgent group, with its other kinds kept in `kinds`
 * (a record both contradicted and built on stays in «Противоречит решениям» and keeps `builds_on`).
 * A conflict a later record has settled (`settledBy`, T-177) goes into a group of its own right after the live ones.
 */
import type { LinkConflict, RecordSummary, Task } from '@shared/api';
import { basisRank, settledConflicts, type RecordRelations } from '@shared/basis';
import { RELATION_GROUP_LABEL, type RelationKind } from '@shared/labels';
import { splitSection } from './markdown';

export interface LinkRow {
  /** task id, or a record id in the `conflict` and `builds_on` groups */
  id: string;
  /** every kind this id has for the task; `kinds[0]` is the group it is listed in */
  kinds: RelationKind[];
  reason: string;
  /** a dependency that is already done or dropped: it no longer blocks */
  closed: boolean;
  /** a contradicted record: the conflict as the card holds it — the point it disputes and what that stands on */
  conflict?: LinkConflict;
  /** a settled conflict: the record that settled it ('' — replaced, by a record not known here) */
  settledBy?: string;
}

export interface LinkGroup {
  kind: RelationKind;
  rows: LinkRow[];
  /** the conflicts a later record has settled («Тревога снята»): `kind` is `conflict` */
  settled?: boolean;
}

const ORDER = Object.keys(RELATION_GROUP_LABEL) as RelationKind[];

const LEGACY_LINK_RE = /^-\s+(parent|depends_on|related)\s+(T-\d{3,})(?:\s+—\s+(.+))?$/u;
const LEGACY_CONFLICT_RE = /^-\s+конфликт с\s+(D-\S+)(?:\s+—\s+(.+))?$/u;

/** Reasons and conflicts from the old English lines of «## Связи» (cards linked before `link_reasons` existed). */
export function legacyLinks(body: string): { reasons: Record<string, string>; conflicts: LinkConflict[] } {
  const reasons: Record<string, string> = {};
  const conflicts: LinkConflict[] = [];
  const sec = splitSection(body, 'Связи');
  if (!sec.found) return { reasons, conflicts };
  for (const raw of sec.content.split('\n')) {
    const line = raw.trim();
    const link = LEGACY_LINK_RE.exec(line);
    if (link) {
      if (link[3] && !Object.hasOwn(reasons, link[2])) reasons[link[2]] = link[3].trim();
      continue;
    }
    const conflict = LEGACY_CONFLICT_RE.exec(line);
    if (conflict) conflicts.push({ decision: conflict[1], reason: (conflict[2] ?? '').trim() });
  }
  return { reasons, conflicts };
}

const isClosed = (t: Task | undefined) => !!t && (t.status === 'done' || t.status === 'dropped');

/** `relations` — what of each record tells a settled conflict (the board's records); none — every conflict is live. */
export function linkGroups(task: Task, tasks: readonly Task[], relations: ReadonlyMap<string, RecordRelations> = new Map()): LinkGroup[] {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const reasonsCache = new Map<string, Record<string, string>>();
  /** why `owner` links to `id`: its own field, else its old «Связи» lines */
  const why = (owner: Task | undefined, id: string): string => {
    if (!owner) return '';
    let r = reasonsCache.get(owner.id);
    if (!r) {
      r = owner.link_reasons ?? legacyLinks(owner.body).reasons;
      reasonsCache.set(owner.id, r);
    }
    return Object.hasOwn(r, id) ? r[id] : '';
  };

  const rows = new Map<string, LinkRow>();
  const groups = new Map<RelationKind, LinkRow[]>();
  const add = (kind: RelationKind, id: string, reason: string) => {
    if (id === task.id) return;
    const seen = rows.get(id);
    if (seen) {
      if (!seen.kinds.includes(kind)) seen.kinds.push(kind);
      if (!seen.reason) seen.reason = reason;
      return;
    }
    const row: LinkRow = { id, kinds: [kind], reason, closed: kind === 'depends_on' && isClosed(byId.get(id)) };
    rows.set(id, row);
    const list = groups.get(kind);
    if (list) list.push(row);
    else groups.set(kind, [row]);
  };

  // most urgent kinds first, so a task lands in its most urgent group
  for (const d of task.depends_on) add('depends_on', d, why(task, d));
  if (task.parent) add('parent', task.parent, why(task, task.parent));
  for (const t of tasks) if (t.depends_on.includes(task.id) && !isClosed(t)) add('blocks', t.id, why(t, task.id));
  for (const t of tasks) if (t.parent === task.id) add('child', t.id, why(t, task.id));
  for (const r of task.related) add('related', r, why(task, r) || why(byId.get(r), task.id));
  for (const t of tasks) if (t.related.includes(task.id)) add('related', t.id, why(t, task.id) || why(task, t.id));

  // records: the decisions the task contradicts, then the ones it builds on — one row per record
  const conflicts = task.link_conflicts ?? (task.link_reasons ? [] : legacyLinks(task.body).conflicts);
  const recordRows = new Map<string, LinkRow>();
  const recordGroup = (kind: 'conflict' | 'builds_on', list: readonly { decision: string; reason: string }[]): LinkRow[] => {
    const out: LinkRow[] = [];
    for (const r of list) {
      const seen = recordRows.get(r.decision);
      if (seen) {
        if (!seen.kinds.includes(kind)) seen.kinds.push(kind);
        if (!seen.reason) seen.reason = r.reason;
        continue;
      }
      const row: LinkRow = { id: r.decision, kinds: [kind], reason: r.reason, closed: false };
      recordRows.set(r.decision, row);
      out.push(row);
    }
    return out;
  };
  const conflictRows = recordGroup('conflict', conflicts);
  const settled = settledConflicts({ link_conflicts: conflicts, builds_on: task.builds_on }, relations);
  for (const row of conflictRows) {
    row.conflict = conflicts.find((c) => c.decision === row.id);
    if (Object.hasOwn(settled, row.id)) row.settledBy = settled[row.id];
  }
  // live ones the most serious first, as the card's mark picks them (a stable sort: the card's order within a rank)
  groups.set(
    'conflict',
    conflictRows.filter((r) => r.settledBy === undefined).sort((a, b) => basisRank(a.conflict?.point ? a.conflict.basis : undefined) - basisRank(b.conflict?.point ? b.conflict.basis : undefined)),
  );
  const settledRows = conflictRows.filter((r) => r.settledBy !== undefined);
  groups.set('builds_on', recordGroup('builds_on', task.builds_on ?? []));

  const out: LinkGroup[] = [];
  for (const kind of ORDER) {
    const list = groups.get(kind);
    if (list?.length) out.push({ kind, rows: list });
    if (kind === 'conflict' && settledRows.length) out.push({ kind, rows: settledRows, settled: true });
  }
  return out;
}

/**
 * What of each record of the board tells a settled conflict (`settledBy`, basis.ts). A server from before T-177 sends
 * no `supersedes` / `revises`: such a record settles nothing, its status still says when it is replaced.
 */
export function recordRelations(records: readonly RecordSummary[]): Map<string, RecordRelations> {
  return new Map(records.map((r) => [r.id, { id: r.id, status: r.status, supersedes: r.supersedes ?? [], revises: r.revises ?? [] }]));
}

/**
 * Tasks that stand on record `id` («на нём стоят N задач»): cards that build on it and tasks whose records relied on it
 * («Опирался на»), each once; `except` — the task that disputes it.
 */
export function standingOn(id: string, tasks: readonly Task[], records: readonly RecordSummary[], except = ''): number {
  const ids = new Set<string>();
  for (const t of tasks) if ((t.builds_on ?? []).some((b) => b.decision === id)) ids.add(t.id);
  for (const r of records) if (r.id !== id && r.status !== 'draft' && r.status !== 'rejected' && (r.built_on ?? []).includes(id)) ids.add(r.task);
  ids.delete(except);
  return ids.size;
}

/** The card's live conflicts — the ones no later record has settled — the most serious first (`basisRank`). */
export function liveConflicts(task: Pick<Task, 'link_conflicts' | 'builds_on'>, relations: ReadonlyMap<string, RecordRelations>): LinkConflict[] {
  const list = task.link_conflicts ?? [];
  if (!list.length) return [];
  const settled = settledConflicts(task, relations);
  return list.filter((c) => !Object.hasOwn(settled, c.decision)).sort((a, b) => basisRank(a.basis) - basisRank(b.basis));
}
