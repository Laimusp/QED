/**
 * context module — helpers shared by link/related/check/hook/promote/recover.
 * Imports only `src/shared/*` from outside the module (CLAUDE.md «Границы»).
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Command } from 'commander';
import {
  LIMITS,
  RECORD_ID_RE,
  SECTION,
  TASK_ID_RE,
  type BuildsOn,
  type DecisionRecord,
  type LinkConflict,
  type Task,
  findSection,
  nonEmptyLines,
  parseSections,
  recordRelations,
} from '../shared/schema.js';
import { BASIS_LINE_WORDS, settledConflicts, type BasisPoint } from '../shared/basis.js';
import { RELATION_LABEL, conflictMark, oneLine, shorten, taskRef } from '../shared/labels.js';
import { mainCheckoutOf, parseRecordFile, parseTaskFile, recordPath, recordsDir, requireRepoRoot, taskPath, tasksDir } from '../shared/store.js';
import { git } from '../shared/git.js';

// ---------- repo root ----------------------------------------------------------

/** `--repo <path>` (global option) or the nearest `.qed/` above cwd. */
export function rootFrom(program: Command): string {
  const repo = program.opts().repo as string | undefined;
  return requireRepoRoot(repo ? path.resolve(repo) : process.cwd());
}

// ---------- tolerant listings ----------------------------------------------------

export interface BrokenFile {
  file: string;
  error: string;
}

function mdFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.md'))
    .sort()
    .map((f) => path.join(dir, f));
}

/** Like store.listTasks, but a broken file is reported instead of aborting the whole listing. */
export function listTasksSafe(root: string): { tasks: Task[]; broken: BrokenFile[] } {
  const tasks: Task[] = [];
  const broken: BrokenFile[] = [];
  for (const f of mdFiles(tasksDir(root))) {
    try {
      tasks.push(parseTaskFile(f));
    } catch (e) {
      broken.push({ file: f, error: (e as Error).message });
    }
  }
  return { tasks, broken };
}

/** Like store.listRecords, tolerant; `skip` — ids (file names) not to read. */
export function listRecordsSafe(root: string, skip: ReadonlySet<string> = new Set()): { records: DecisionRecord[]; broken: BrokenFile[] } {
  const records: DecisionRecord[] = [];
  const broken: BrokenFile[] = [];
  for (const f of mdFiles(recordsDir(root))) {
    if (skip.has(path.basename(f, '.md'))) continue;
    try {
      records.push(parseRecordFile(f));
    } catch (e) {
      broken.push({ file: f, error: (e as Error).message });
    }
  }
  return { records, broken };
}

/**
 * Records of `root` and, when `root` is a task worktree, the records of the main checkout it has no copy of (by id,
 * SPEC §«Параллельная работа»): an analysis closed — merged into the main checkout — after the worktree was made is missing in the copy,
 * yet a task working there builds on it. A record of the copy wins over the main one (the task's own work is there).
 * `broken` — unreadable files of both folders (an unreadable folder of the main checkout too: the session-start hook
 * must answer anyway). `own` — the listing of `root` when the caller has it already.
 */
export function listRecordsWithMain(root: string, own = listRecordsSafe(root)): { records: DecisionRecord[]; broken: BrokenFile[] } {
  const main = mainCheckoutOf(root);
  if (main === root) return own;
  try {
    // a file is named by its record's id (parseRecordFile checks it): what the copy has is not read twice
    const more = listRecordsSafe(main, new Set(own.records.map((r) => r.id)));
    return { records: [...own.records, ...more.records], broken: [...own.broken, ...more.broken] };
  } catch (e) {
    return { records: own.records, broken: [...own.broken, { file: recordsDir(main), error: (e as Error).message }] };
  }
}

/** id → title of tasks and records (`T-…` and `D-…` never collide); undefined for a dangling id. */
export type TitleOf = (id: string) => string | undefined;

export function titleLookup(tasks: Task[], records: DecisionRecord[] = []): TitleOf {
  const m = new Map<string, string>();
  for (const t of tasks) m.set(t.id, t.title);
  for (const r of records) m.set(r.id, r.title);
  return (id) => m.get(id);
}

export const noTitles: TitleOf = () => undefined;

/** Title of a card or a record of `root` read straight from its file; undefined when it is missing or unreadable. */
function fileTitle(root: string, id: string): string | undefined {
  try {
    const file = TASK_ID_RE.test(id) ? taskPath(root, id) : RECORD_ID_RE.test(id) ? recordPath(root, id) : '';
    if (!file || !fs.existsSync(file)) return undefined;
    return TASK_ID_RE.test(id) ? parseTaskFile(file).title : parseRecordFile(file).title;
  } catch {
    return undefined;
  }
}

/**
 * `titleOf`, and for an id it does not know — the title from the main checkout when `root` is a task worktree: the card
 * of a task made after the worktree (the analysis a record of the main checkout belongs to) has no copy here, and a
 * number goes with its title. One read per id asked, only for the ids shown.
 */
export function withMainTitles(root: string, titleOf: TitleOf): TitleOf {
  const main = mainCheckoutOf(root);
  if (main === root) return titleOf;
  const cache = new Map<string, string | undefined>();
  return (id) => {
    const own = titleOf(id);
    if (own !== undefined) return own;
    if (!cache.has(id)) cache.set(id, fileTitle(main, id));
    return cache.get(id);
  };
}

// ---------- «## Связи» (plan-ru §4) ------------------------------------------------

export const LINKS_SECTION = 'Связи';
export const NO_LINKS = '- связей нет';

/** Link fields of a card as `qed link` writes them (`LinkOutcome` fits too). */
export interface LinkView {
  parent: string | null;
  depends_on: string[];
  related: string[];
  /** `link_reasons`: one reason per linked id */
  reasons?: Record<string, string>;
  /** `link_conflicts` */
  conflicts?: LinkConflict[];
  /** `builds_on`: decision records the task builds on, each with its reason */
  builds_on?: BuildsOn[];
  /** contradicted record → the record that settled the conflict ('' — replaced, by a record not known): `conflictsSettled` */
  settled?: Readonly<Record<string, string>>;
}

/**
 * The conflicts of `v` a later record has settled (`settledBy`, basis.ts): a record the task builds on replaced or
 * revised the contradicted one, or that one is replaced. decision → the record that did it ('' — not known here).
 */
export function conflictsSettled(v: { link_conflicts?: readonly LinkConflict[]; builds_on?: readonly BuildsOn[] }, records: readonly DecisionRecord[]): Record<string, string> {
  if (!v.link_conflicts?.length) return {};
  return settledConflicts(v, new Map(records.map((r) => [r.id, recordRelations(r)])));
}

/** A point of «На чём стоит» as its record writes it, one line: «факт: <text> (<source>)», cut to `max` (link prompt, session start). */
export function basisLine(p: BasisPoint, max: number = LIMITS.basisPointChars): string {
  return shorten(`${BASIS_LINE_WORDS[p.kind][0]}: ${p.text}${p.source ? ` (${p.source})` : ''}`, max);
}

/** The record that settled the conflict with `decision` in `settled` (`conflictsSettled`); undefined — it is live. */
export function settledOf(settled: Readonly<Record<string, string>> | undefined, decision: string): string | undefined {
  return settled && Object.hasOwn(settled, decision) ? settled[decision] : undefined;
}

/** Kinds of one id are joined in this order: «входит в и зависит от». */
const KIND_ORDER = ['parent', 'depends_on', 'related'] as const;

/** What goes after a linked task's title in «Связи» of the session context (` (анализ, в работе)`); '' — nothing. */
export type NoteOf = (taskId: string) => string;

/**
 * Lines of «## Связи»: contradicted decisions first (with the mark of what the disputed point stands on, or what settled
 * the conflict — `conflictMark`), then the records the task builds on (one line each), then one
 * line per linked task — «зависит от», «входит в», «связана с» (an id in several kinds sits in its most urgent group,
 * kinds joined with « и »). Every id goes with its title (`taskRef`), a dangling one alone, a linked task with its
 * `noteOf` (the session context only — the card file never has it); the reason follows « — » when there is one.
 */
export function linkLines(v: LinkView, titleOf: TitleOf, noteOf?: NoteOf): string[] {
  const ref = (id: string) => taskRef(id, titleOf(id));
  const why = (reason: string | undefined) => (reason ? ` — ${reason}` : '');
  // the mark goes after « · »: the line still opens «противоречит решению D-…», as the generated ones are told apart
  const mark = (c: LinkConflict) => {
    const m = conflictMark(c, settledOf(v.settled, c.decision), titleOf);
    return m ? ` · ${m}` : '';
  };
  const lines = (v.conflicts ?? []).map((c) => `- ${RELATION_LABEL.conflict} ${ref(c.decision)}${mark(c)}${why(c.reason)}`);
  const built = new Set<string>();
  for (const b of v.builds_on ?? []) {
    if (built.has(b.decision)) continue;
    built.add(b.decision);
    lines.push(`- ${RELATION_LABEL.builds_on} ${ref(b.decision)}${why(b.reason)}`);
  }
  const has = { parent: (id: string) => v.parent === id, depends_on: (id: string) => v.depends_on.includes(id), related: (id: string) => v.related.includes(id) };
  for (const id of uniq([...v.depends_on, ...(v.parent ? [v.parent] : []), ...v.related])) {
    const kinds = KIND_ORDER.filter((k) => has[k](id)).map((k) => RELATION_LABEL[k]);
    // own keys only: a hand-written id like `constructor` must not print Object's members
    const reason = v.reasons && Object.hasOwn(v.reasons, id) ? v.reasons[id] : undefined;
    lines.push(`- ${kinds.join(' и ')} ${ref(id)}${noteOf?.(id) ?? ''}${why(reason)}`);
  }
  return lines;
}

/** Content of «## Связи»; `- связей нет` when there are none. */
export function linksSection(v: LinkView, titleOf: TitleOf): string {
  const lines = linkLines(v, titleOf);
  return lines.length ? lines.join('\n') : NO_LINKS;
}

/** Lines `qed link` wrote before 21.10.2026: `- parent T-002 — …`, `- depends_on …`, `- related …`, `- конфликт с D-… — …`. */
const OLD_LINK_RE = /^-\s+(?:parent|depends_on|related)\s+(T-\d{3,})(?:\s+—\s+(.*))?$/u;
const OLD_CONFLICT_RE = /^-\s+конфликт с\s+(D-[\w-]+?)(?:\s+—\s+(.*))?$/u;
const KIND_WORD = `(?:${RELATION_LABEL.parent}|${RELATION_LABEL.depends_on}|${RELATION_LABEL.related})`;
/** Lines `linkLines` writes now — they are rebuilt from the fields, not kept as written by hand. */
const NEW_LINK_RE = new RegExp(`^-\\s+(?:${RELATION_LABEL.conflict}|${RELATION_LABEL.builds_on}|${KIND_WORD}(?: и ${KIND_WORD})*)\\s+[TD]-\\d`, 'u');

/**
 * Reads the «Связи» section of a card: reasons and contradictions from the old English lines (cards linked
 * before `link_reasons` existed) and the lines nobody generated (written by hand), in file order.
 */
export function parseLinksSection(body: string): { reasons: Record<string, string>; conflicts: LinkConflict[]; manual: string[] } {
  const reasons: Record<string, string> = {};
  const conflicts: LinkConflict[] = [];
  const manual: string[] = [];
  for (const line of sectionLines(body, LINKS_SECTION)) {
    const old = OLD_LINK_RE.exec(line);
    if (old) {
      if (old[2]?.trim() && !reasons[old[1]]) reasons[old[1]] = old[2].trim();
      continue;
    }
    const c = OLD_CONFLICT_RE.exec(line);
    if (c) {
      if (!conflicts.some((x) => x.decision === c[1])) conflicts.push({ decision: c[1], reason: c[2]?.trim() ?? '' });
      continue;
    }
    if (line === NO_LINKS || NEW_LINK_RE.test(line)) continue;
    manual.push(line);
  }
  return { reasons, conflicts, manual };
}

/**
 * The generated lines of `v`, then the hand-written ones; a «hand-written» line equal to a generated one (an id that
 * does not look like one, `- зависит от constructor`) is not repeated, or every rebuild would add a copy.
 */
function linesWithManual(v: LinkView, manual: string[], titleOf: TitleOf, noteOf?: NoteOf): string[] {
  const lines = linkLines(v, titleOf, noteOf);
  return [...lines, ...manual.filter((l) => !lines.includes(l))];
}

/**
 * The lines of «Связи» of card `t` as `bodyWithLinks` rebuilds them: from the fields, the hand-written ones after.
 * `settled` — `conflictsSettled` of the card (none — every conflict reads as live).
 */
export function cardLinkLines(t: Task, titleOf: TitleOf, noteOf?: NoteOf, settled?: Readonly<Record<string, string>>): string[] {
  const parsed = parseLinksSection(t.body);
  return linesWithManual(
    {
      parent: t.parent,
      depends_on: t.depends_on,
      related: t.related,
      reasons: t.link_reasons ?? parsed.reasons,
      conflicts: t.link_conflicts ?? parsed.conflicts,
      builds_on: t.builds_on,
      settled,
    },
    parsed.manual,
    titleOf,
    noteOf,
  );
}

/**
 * The card body with «Связи» rebuilt from the fields (`link_reasons` / `link_conflicts`, else the reasons of the
 * old English lines; `builds_on`), titles taken fresh; hand-written lines stay after the generated ones.
 * A body without the section gets one only when there is something to show. `noteOf` — the session context only.
 */
export function bodyWithLinks(t: Task, titleOf: TitleOf, noteOf?: NoteOf, settled?: Readonly<Record<string, string>>): string {
  const lines = cardLinkLines(t, titleOf, noteOf, settled);
  const hasSection = !!findSection(parseSections(t.body), LINKS_SECTION);
  if (!hasSection && !lines.length) return t.body;
  return replaceSection(t.body, LINKS_SECTION, lines.length ? lines.join('\n') : NO_LINKS);
}

/**
 * `body` with «Связи» written from `v` — what a link search found — and the hand-written lines of the old section
 * after them; the section is there afterwards in any case, `- связей нет` when it is empty.
 */
export function bodyWithLinkView(body: string, v: LinkView, titleOf: TitleOf): string {
  const lines = linesWithManual(v, parseLinksSection(body).manual, titleOf);
  return replaceSection(body, LINKS_SECTION, lines.length ? lines.join('\n') : NO_LINKS);
}

// ---------- record sections ------------------------------------------------------

/** Non-empty lines of a `## <title>` section (draft hints stripped); [] when absent. */
export function sectionLines(body: string, title: string): string[] {
  const sec = findSection(parseSections(body), title);
  return sec ? nonEmptyLines(sec.content) : [];
}

/** First `n` lines of «Решение». */
export function decisionLines(r: DecisionRecord, n = 3): string[] {
  return sectionLines(r.body, SECTION.decision).slice(0, n);
}

/** Newer first: by date, then by the number after the id of the same day's records (`-2` … `-10`). */
function newerFirst(a: DecisionRecord, b: DecisionRecord): number {
  if (a.date !== b.date) return a.date < b.date ? 1 : -1;
  const parts = (id: string) => /^(.*?-T\d+)(?:-(\d+))?$/.exec(id) ?? [id, id, '1'];
  const [, baseA, nA = '1'] = parts(a.id);
  const [, baseB, nB = '1'] = parts(b.id);
  if (baseA !== baseB) return baseA < baseB ? 1 : -1;
  return Number(nB) - Number(nA);
}

/**
 * The record that replaced `id` and still stands (SPEC §«Запись решения» `supersedes`): of the records naming it in `supersedes`
 * (drafts and rejected ones replace nothing) and, along the chain, of those naming them, the newest one that nothing
 * replaced in turn and that does not say it is replaced. null — none stands (the chain breaks off or loops).
 */
export function latestSuccessor(records: readonly DecisionRecord[], id: string): DecisionRecord | null {
  const successors = (old: string) => records.filter((r) => r.id !== old && r.supersedes.includes(old) && r.status !== 'draft' && r.status !== 'rejected');
  const seen = new Set([id]);
  const ends: DecisionRecord[] = [];
  const walk = (r: DecisionRecord): boolean => {
    let found = false;
    for (const next of successors(r.id)) {
      if (seen.has(next.id)) continue;
      seen.add(next.id);
      found = walk(next) || found;
    }
    if (found || r.status === 'superseded') return found;
    ends.push(r);
    return true;
  };
  for (const first of successors(id)) {
    if (seen.has(first.id)) continue;
    seen.add(first.id);
    walk(first);
  }
  return ends.sort(newerFirst)[0] ?? null;
}

/**
 * A replaced record: it says so, or a standing record names it in `supersedes` — a task worktree may keep a copy from
 * before the replacement was merged into the main checkout, where `qed done` marked it.
 */
export function isReplaced(records: readonly DecisionRecord[], r: DecisionRecord): boolean {
  return r.status === 'superseded' || latestSuccessor(records, r.id) !== null;
}

/** A reason as the board shows it: one line without the closing period (an ellipsis stays); '' for a non-string. */
export function plainText(v: unknown): string {
  return typeof v === 'string' ? oneLine(v).replace(/(?<!\.)\.$/u, '').trim() : '';
}

const FENCE_RE = /^\s*```/;

/**
 * Lines [start, end) of `## <title>` — its header to the next `## ` (sub-sections inside); headers inside fenced code
 * are ignored, like `parseSections`, the title is compared without case. null — no such section.
 */
function sectionSpan(lines: string[], title: string): [number, number] | null {
  let inFence = false;
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (FENCE_RE.test(line)) inFence = !inFence;
    if (inFence) continue;
    const h2 = /^##\s+(.+?)\s*$/.exec(line);
    if (!h2) continue;
    if (start >= 0) return [start, i];
    if (h2[1].trim().toLowerCase() === title.trim().toLowerCase()) start = i;
  }
  return start >= 0 ? [start, lines.length] : null;
}

/** The content of `## <title>` as written — its sub-sections too, outer blank lines trimmed; null — no such section. */
export function sectionText(body: string, title: string): string | null {
  const lines = body.split(/\r?\n/);
  const span = sectionSpan(lines, title);
  return span ? lines.slice(span[0] + 1, span[1]).join('\n').trim() : null;
}

/** Replaces the content of `## <title>` (up to the next `## `), or appends the section when missing. */
export function replaceSection(body: string, title: string, content: string): string {
  const lines = body.split(/\r?\n/);
  const span = sectionSpan(lines, title);
  const block = [`## ${title}`, ...content.replace(/\s+$/, '').split('\n'), ''];
  if (!span) {
    const base = body.replace(/\s+$/, '');
    return `${base ? base + '\n\n' : ''}${block.join('\n')}`;
  }
  return [...lines.slice(0, span[0]), ...block, ...lines.slice(span[1])].join('\n');
}

/**
 * `body` with the content of `## <title>` (sub-sections included) shorter by at least `over` characters, cut from its
 * end: whole lines from the top stay (a code block they would leave open goes too), the cut is marked « …»; when not
 * even the first line fits — « …» alone. Unchanged without the section, with an empty one, or with nothing to cut.
 */
export function cutSectionTail(body: string, title: string, over: number): string {
  if (over <= 0) return body;
  const lines = body.split(/\r?\n/);
  const span = sectionSpan(lines, title);
  const content = span ? lines.slice(span[0] + 1, span[1]).join('\n').trim() : '';
  if (!content) return body;
  const room = content.length - over - 2; // what may stay before the « …»
  const kept: string[] = [];
  let size = 0;
  for (const l of content.split('\n')) {
    const add = l.length + (kept.length ? 1 : 0);
    if (size + add > room) break;
    kept.push(l);
    size += add;
  }
  const fences = kept.flatMap((l, i) => (FENCE_RE.test(l) ? [i] : []));
  if (fences.length % 2) kept.splice(fences[fences.length - 1]);
  while (kept.length && !kept[kept.length - 1].trim()) kept.pop();
  return replaceSection(body, title, kept.length ? `${kept.join('\n')} …` : '…');
}

/** Appends `line` to the end of `## <title>` (creates the section when missing). */
export function appendToSection(body: string, title: string, line: string): string {
  const existing = findSection(parseSections(body), title);
  const content = existing ? `${existing.content.replace(/\s+$/, '')}\n${line}`.replace(/^\n/, '') : line;
  return replaceSection(body, title, content);
}

// ---------- ids ------------------------------------------------------------------------

export function isTaskId(v: unknown): v is string {
  return typeof v === 'string' && TASK_ID_RE.test(v);
}

export function uniq<T>(xs: Iterable<T>): T[] {
  return [...new Set(xs)];
}

/** Repo-relative path with `/` separators, no leading `./`. */
export function normPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').trim();
}

// ---------- graph ----------------------------------------------------------------------

/** Follows `next` from `start`; returns the cycle (closed: first id repeated at the end) or null. */
export function chainCycle(start: string, next: (id: string) => string | null): string[] | null {
  const seen: string[] = [];
  let cur: string | null = start;
  while (cur) {
    const i = seen.indexOf(cur);
    if (i >= 0) return [...seen.slice(i), cur];
    seen.push(cur);
    cur = next(cur);
  }
  return null;
}

/** True if `to` is reachable from `from` by following `edges`. */
export function reaches(edges: (id: string) => string[], from: string, to: string): boolean {
  const seen = new Set<string>();
  const stack = [from];
  while (stack.length) {
    const cur = stack.pop()!;
    if (cur === to) return true;
    if (seen.has(cur)) continue;
    seen.add(cur);
    for (const n of edges(cur)) stack.push(n);
  }
  return false;
}

/** Cycles found by DFS over `edges`, each reported once as a closed path. */
export function findCycles(ids: string[], edges: (id: string) => string[]): string[][] {
  const color = new Map<string, 1 | 2>();
  const stack: string[] = [];
  const cycles: string[][] = [];
  const keys = new Set<string>();
  const dfs = (u: string): void => {
    color.set(u, 1);
    stack.push(u);
    for (const v of edges(u)) {
      const c = color.get(v);
      if (c === undefined) dfs(v);
      else if (c === 1) {
        const cyc = stack.slice(stack.indexOf(v));
        const key = [...cyc].sort().join('>');
        if (!keys.has(key)) {
          keys.add(key);
          cycles.push([...cyc, v]);
        }
      }
    }
    stack.pop();
    color.set(u, 2);
  };
  for (const id of ids) if (!color.has(id)) dfs(id);
  return cycles;
}

// ---------- stale detection (SPEC §«Подборка прошлых решений») ---------------------------------------------------

/**
 * Commit times with a per-run cache. One `git log` per record id and per file:
 * same semantics as findCommitByMessage+commitTime / lastCommitTouching+commitTime, half the processes.
 */
export class GitTimes {
  private readonly records = new Map<string, number | null>();
  private readonly files = new Map<string, number | null>();
  constructor(private readonly root: string) {}

  /** Unix time of the newest commit whose message contains `[<id>]`, or null. */
  recordCommitTime(id: string): number | null {
    const hit = this.records.get(id);
    if (hit !== undefined) return hit;
    const r = git(['log', '--all', '-n', '1', '--format=%ct', '--fixed-strings', `--grep=[${id}]`], this.root);
    const n = Number(r.stdout.trim());
    const t = r.code === 0 && r.stdout.trim() && Number.isFinite(n) ? n : null;
    this.records.set(id, t);
    return t;
  }

  /** Unix time of the newest commit touching `file`, or null. */
  fileLastTime(file: string): number | null {
    const hit = this.files.get(file);
    if (hit !== undefined) return hit;
    const r = git(['log', '-n', '1', '--format=%ct', '--', file], this.root);
    const n = Number(r.stdout.trim());
    const t = r.code === 0 && r.stdout.trim() && Number.isFinite(n) ? n : null;
    this.files.set(file, t);
    return t;
  }
}

/** Files of the record changed by a commit newer than the record's own commit. */
export function staleFiles(r: DecisionRecord, times: GitTimes): string[] {
  if (r.files.length === 0) return [];
  const rt = times.recordCommitTime(r.id);
  if (rt == null) return [];
  return r.files.map(normPath).filter((f) => {
    const ft = times.fileLastTime(f);
    return ft != null && ft > rt;
  });
}

export function isStale(r: DecisionRecord, times: GitTimes): boolean {
  return staleFiles(r, times).length > 0;
}
