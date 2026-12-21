/**
 * What a decision stands on (T-177, SPEC §«Запись решения» «На чём стоит»): every point of a record is a taste of the
 * owner, a checked fact or an assumption of Claude. Here: the grammar of a line of that section, the rank a conflict
 * gets on the board from the point it disputes, and which conflicts a later record has already settled.
 * No imports: the board takes this file by value through the `@shared` alias (schema.ts would bring `yaml` along).
 */

/** Kinds of a point, the most serious first: a fact the task may break, a guess to check, a taste the owner changes. */
export const BASIS_KINDS = ['fact', 'assumption', 'taste'] as const;
export type BasisKind = (typeof BASIS_KINDS)[number];

export function isBasisKind(v: unknown): v is BasisKind {
  return typeof v === 'string' && (BASIS_KINDS as readonly string[]).includes(v);
}

/**
 * The words a line of «На чём стоит» opens with, before «:» (any case). The first one of each kind is what the record
 * writes (`qed draft`, the qed-done skill); the others are read the same: «выбор» — a taste, «догадка», «оценка» — an
 * assumption. They are the record's grammar, as «отвергнута:» is (`ALTERNATIVE_LINE_RE`); the board shows a point by
 * `BASIS_LABEL` (labels.ts).
 */
export const BASIS_LINE_WORDS: Readonly<Record<BasisKind, readonly string[]>> = {
  taste: ['вкус', 'выбор'],
  fact: ['факт'],
  assumption: ['допущение', 'догадка', 'оценка'],
};

/** Points a record names in «На чём стоит»: more says the choice is not one choice. */
export const MAX_BASIS_POINTS = 5;

/** A line of «На чём стоит»: `- факт: два Esc за 800 мс открывают откат (проверено вживую 26.10)`. */
export interface BasisPoint {
  kind: BasisKind;
  /** the point without the word and without the brackets at its end */
  text: string;
  /** the brackets at the end of the line — where a fact comes from (a measurement, code, a document, a version); '' — none */
  source: string;
}

const WORD_OF = new Map<string, BasisKind>(BASIS_KINDS.flatMap((k) => BASIS_LINE_WORDS[k].map((w) => [w, k] as [string, BasisKind])));
const LINE_RE = /^\s*(?:[-*•]\s+)?([\p{L}]+)\s*:\s*(.*)$/u;
/** Brackets closing the line: the last «(…)» with nothing but a period after it. */
const SOURCE_RE = /\s*\(([^()]*)\)\s*\.?\s*$/u;

/** A line of «На чём стоит» read as a point; null — not one (no kind word before «:», nothing after it). */
export function parseBasisLine(line: string): BasisPoint | null {
  const m = LINE_RE.exec(line);
  if (!m) return null;
  const kind = WORD_OF.get(m[1].toLowerCase());
  if (!kind) return null;
  const rest = m[2].replace(/\s+/g, ' ').trim();
  if (!rest) return null;
  const s = SOURCE_RE.exec(rest);
  const text = s ? rest.slice(0, s.index).trim() : rest;
  // a line that is only brackets keeps them as its text
  if (!s || !text) return { kind, text: rest.replace(/\.$/u, ''), source: '' };
  return { kind, text: text.replace(/[\s,;:—–-]+$/u, ''), source: s[1].trim() };
}

/** The rank of what a disputed point stands on: a fact, then a record whose basis is not written, a guess, a taste. */
export function basisRank(basis: BasisKind | undefined): number {
  return basis === 'fact' ? 0 : basis === undefined ? 1 : basis === 'assumption' ? 2 : 3;
}

/** The most serious of `list` (`basisRank`), the first one of a rank; undefined for an empty list. */
export function strongest<T extends { basis?: BasisKind }>(list: readonly T[]): T | undefined {
  let best: T | undefined;
  for (const x of list) if (!best || basisRank(x.basis) < basisRank(best.basis)) best = x;
  return best;
}

/** What of a record tells whether it settles a conflict with another one. */
export interface RecordRelations {
  id: string;
  status: string;
  /** records it replaces whole */
  supersedes: readonly string[];
  /** records a point of which it revises («Пересматривает», `revisionsIn`) */
  revises: readonly string[];
}

/** Drafts and rejected records replace and revise nothing. */
function acts(r: RecordRelations | undefined): r is RecordRelations {
  return !!r && r.status !== 'draft' && r.status !== 'rejected';
}

/**
 * The record that has settled the task's conflict with `decision` (SPEC §«Карточка задачи» `link_conflicts`): a record
 * the task builds on that replaces it or revises a point of it — the task stands on the newer word already; else, when
 * `decision` is itself replaced, the newest standing record that replaced it ('' — it says it is replaced, the record
 * that did is not known here). undefined — the conflict is live.
 */
export function settledBy(decision: string, buildsOn: readonly string[], records: ReadonlyMap<string, RecordRelations>): string | undefined {
  for (const id of buildsOn) {
    const r = records.get(id);
    if (id !== decision && acts(r) && (r.supersedes.includes(decision) || r.revises.includes(decision))) return id;
  }
  const replacers = [...records.values()].filter((r) => r.id !== decision && acts(r) && r.supersedes.includes(decision)).map((r) => r.id);
  // ids open with the date: the last in order is the newest
  if (replacers.length) return replacers.sort()[replacers.length - 1];
  return records.get(decision)?.status === 'superseded' ? '' : undefined;
}

/**
 * `settledBy` of every conflict of a task: decision → the record that settled it ('' — replaced, by a record not known
 * here). A live conflict has no key.
 */
export function settledConflicts(
  task: { link_conflicts?: readonly { decision: string }[]; builds_on?: readonly { decision: string }[] },
  records: ReadonlyMap<string, RecordRelations>,
): Record<string, string> {
  const built = (task.builds_on ?? []).map((b) => b.decision);
  const out: Record<string, string> = {};
  for (const c of task.link_conflicts ?? []) {
    const by = settledBy(c.decision, built, records);
    if (by !== undefined) out[c.decision] = by;
  }
  return out;
}
