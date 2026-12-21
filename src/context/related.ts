/**
 * `qed related` — decision records for a task or a free text (SPEC §«Подборка прошлых решений»); no git, no AI.
 *
 * Weights: records the task builds on (`builds_on`) → 5, and they come first whatever the rest weighs;
 * records of the task itself and of the tasks it is part of / depends on (`parent`, `depends_on`) → 3;
 * `--text`: each keyword of the record (`keywords`; an old record's tags stand for them) found whole in the text → 1;
 * each word matching a word of the record title, its keywords, its task's title or the first line of its «Решение» → 1
 * (`sameWord`: ≥4 letters by a shared stem, a three-letter word with its endings, an abbreviation in capitals whole;
 * common words never). «связана с», shared tags and files, «устарела» and supersedes pairs are gone (T-031: noise).
 * `rejected` dropped; sort builds_on first, weight ↓, date ↓; caps from config.limits; a replaced record says by what.
 * In a task worktree the main checkout's records count too (`listRecordsWithMain`).
 */
import type { Command } from 'commander';
import path from 'node:path';
import {
  LIMITS,
  SECTION,
  TASK_ID_RE,
  analysisFileOf,
  type BuildsOn,
  type DecisionClass,
  type DecisionRecord,
  type LinkConflict,
  type RecordStatus,
  type Task,
  basisIn,
  builtOnIn,
  findSection,
  humanDate,
  parseSections,
  recordIdsIn,
  revisionsIn,
} from '../shared/schema.js';
import { BASIS_LINE_WORDS } from '../shared/basis.js';
import { stem } from './stem.js';
import {
  CONFLICT_BASIS_LABEL,
  CONFLICT_SETTLED_LABEL,
  CONFLICT_SETTLED_UNKNOWN,
  RECORD_FIELD_LABEL,
  RECORD_STATUS_LABEL,
  RELATION_LABEL,
  oneLine,
  plural,
  shorten,
  standingLine,
  taskRef,
} from '../shared/labels.js';
import { QED_DIR, RECORDS_DIR, loadConfig, readTask, taskExists, taskRootFor } from '../shared/store.js';
import {
  LINKS_SECTION,
  type TitleOf,
  basisLine,
  decisionLines,
  isReplaced,
  latestSuccessor,
  listRecordsWithMain,
  listTasksSafe,
  noTitles,
  rootFrom,
  sectionLines,
  titleLookup,
  uniq,
  withMainTitles,
} from './common.js';

/** Why a record of a linked task was picked: the task's relation to the one the selection is for. */
export const RELATION_REASON = {
  own: 'своя задача',
  parent: `эта задача ${RELATION_LABEL.parent} неё`,
  depends_on: `эта задача ${RELATION_LABEL.depends_on} неё`,
  builds_on: `эта задача ${RELATION_LABEL.builds_on} неё`,
  /** the task builds on a record replaced since: the replacement stands in for it */
  builds_on_replaced: 'заменила запись, на которую опирается эта задача',
  related: `эта задача ${RELATION_LABEL.related} ней`,
} as const;
/** Weight of a record the task builds on: the strongest single reason (SPEC §«Подборка прошлых решений»). */
export const BUILDS_ON_WEIGHT = 5;
/** Where a record is told to be read in full: `.qed/decisions/<id>.md`. */
const RECORDS_REL = `${QED_DIR}/${RECORDS_DIR}`;
/** The section of a card that says what the task is. */
const CARD_TASK_SECTION = 'Задача';

export interface RankedRecord {
  id: string;
  task: string;
  date: string;
  title: string;
  class: DecisionClass;
  /** as it stands among the records seen: a copy in a task worktree replaced in the main checkout reads `superseded` */
  status: RecordStatus;
  weight: number;
  /** why it was picked: «эта задача опирается на неё», «эта задача входит в неё», «слово markdown» */
  reasons: string[];
  /** first 3 lines of «Решение» */
  decision: string[];
  revisit_when: string;
  supersedes: string[];
  /** the records that name it in `supersedes`: the reader goes to them */
  superseded_by: string[];
  files: string[];
  keywords: string[];
  path: string;
  /** the task builds on this record (`builds_on`): it goes first and in full */
  builds_on: boolean;
  /** why the task builds on it, from the card; '' — none written, or not a `builds_on` record */
  builds_on_reason: string;
  /** every line of «Решение» — `builds_on` records only, else [] */
  decision_full: string[];
  /** the lines of «Не проверено» — `builds_on` records only, else [] */
  unverified: string[];
  /** the write-up of an analysis among `files` (`analysisFileOf`); null — not an analysis record */
  analysis: string | null;
  /** the record is only in the main checkout, not in this folder (a task worktree made before it): its files are there */
  from_main: boolean;
}

export interface RelatedOptions {
  task?: string;
  text?: string;
  /** overrides config.limits.related_records */
  limit?: number;
  /** records already listed by the caller (session start lists them once for titles too) */
  records?: DecisionRecord[];
}

const WORD_MIN = 4;
/** A three-letter word stands for a longer one that starts with it and is at most this much longer (кэш → кэшем). */
const SHORT_ENDING_MAX = 2;
/** Words that say nothing of what a record is about: in `--text` they match nothing. */
const STOP_WORDS: ReadonlySet<string> = new Set(
  [
    ...['для', 'как', 'что', 'это', 'где', 'при', 'или', 'без', 'над', 'под', 'его', 'все', 'всё', 'кто', 'чем', 'так', 'уже', 'ещё', 'тот', 'эти', 'она', 'они', 'нам', 'вам'],
    ...['про', 'нет', 'был', 'эта', 'эту', 'тут', 'там', 'вот'],
    ...['быть', 'была', 'было', 'были', 'есть', 'если', 'чтобы', 'тоже', 'этот', 'того'],
  ].map(fold),
);

/** Lower case, «ё» read as «е»: «ещё» and «еще» are one word. */
function fold(s: string): string {
  return s.toLowerCase().replace(/ё/g, 'е');
}

/** Words of ≥4 letters, folded, each once. */
export function textWords(text: string): string[] {
  const m = fold(text).match(/\p{L}+/gu) ?? [];
  return uniq(m.filter((w) => w.length >= WORD_MIN));
}

/**
 * The words of `--text` a record is matched by, folded, in their order, each once: of ≥3 letters, and of 2 letters
 * when written in capitals — an abbreviation («ИИ», «UI», «ПК»; «из», «на» are not); the common ones (STOP_WORDS)
 * left out.
 */
export function searchWords(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.match(/\p{L}+/gu) ?? []) {
    const w = fold(raw);
    const abbreviation = raw.length === 2 && raw === raw.toUpperCase() && raw !== raw.toLowerCase();
    if ((w.length >= 3 || abbreviation) && !STOP_WORDS.has(w)) out.push(w);
  }
  return uniq(out);
}

/**
 * Two folded words are one: the same word; a three-letter word (not a common one) and a word that starts with it and
 * is at most SHORT_ENDING_MAX letters longer (кэш — кэша, кэшу, кэшем); two words of ≥4 letters with a shared start
 * of ≥4 letters covering ≥75 % of the shorter one (процессы/процесса, вебхук/вебхуку).
 */
function sameWord(a: string, b: string): boolean {
  if (a === b) return true;
  const [s, l] = a.length <= b.length ? [a, b] : [b, a];
  if (s.length === 3) return !STOP_WORDS.has(s) && l.length - s.length <= SHORT_ENDING_MAX && l.startsWith(s);
  if (s.length < WORD_MIN) return false;
  let p = 0;
  while (p < s.length && a[p] === b[p]) p++;
  return p >= WORD_MIN && p >= Math.ceil(0.75 * s.length);
}

/** A word of `--text` is among the record's words (`sameWord`). */
function wordHits(w: string, hay: string[]): boolean {
  return hay.some((h) => sameWord(w, h));
}

/** Letters and digits of a text or a tag, folded: a tag is matched whole by them («ui», «записи решений»). */
function tokens(s: string): string[] {
  return fold(s).match(/[\p{L}\d]+/gu) ?? [];
}

/** All of `tag` is in `query`, its words one after another. */
function tagIn(tag: string[], query: string[]): boolean {
  for (let i = 0; tag.length && i + tag.length <= query.length; i++) if (tag.every((w, j) => query[i + j] === w)) return true;
  return false;
}

/** What a record is found by: its keywords; an old record without them — its tags. */
export function keywordsOf(r: Pick<DecisionRecord, 'keywords' | 'tags'>): string[] {
  return r.keywords.length ? r.keywords : r.tags;
}

export function relatedRecords(root: string, opts: RelatedOptions = {}): RankedRecord[] {
  const config = loadConfig(root);
  const pool = (opts.records ?? listRecordsWithMain(root).records).filter((r) => r.status !== 'rejected');
  if (pool.length === 0) return [];

  let task: Task | null = null;
  if (opts.task) {
    if (!taskExists(root, opts.task)) throw new Error(`задача ${opts.task} не найдена`);
    task = readTask(root, opts.task);
  }
  const linked = new Map<string, string>(); // task id → relation, as a reason
  // record id the task builds on → why (from the card) and the reason of the pick; a record replaced since stands
  // aside for its standing replacement — that one goes in full, the old one comes along as its pair
  const builds = new Map<string, { why: string; reason: string }>();
  if (task) {
    linked.set(task.id, RELATION_REASON.own);
    if (task.parent && task.parent !== task.id) linked.set(task.parent, RELATION_REASON.parent);
    for (const d of task.depends_on) if (d !== task.id && !linked.has(d)) linked.set(d, RELATION_REASON.depends_on);
    const byId = new Map(pool.map((r) => [r.id, r]));
    const replaced: BuildsOn[] = [];
    for (const b of task.builds_on ?? []) {
      const r = byId.get(b.decision);
      if (r && isReplaced(pool, r)) replaced.push(b);
      else if (!builds.has(b.decision)) builds.set(b.decision, { why: b.reason, reason: RELATION_REASON.builds_on });
    }
    for (const b of replaced) {
      const next = latestSuccessor(pool, b.decision)?.id ?? b.decision;
      if (!builds.has(next)) builds.set(next, { why: b.reason, reason: next === b.decision ? RELATION_REASON.builds_on : RELATION_REASON.builds_on_replaced });
    }
  }
  const query = opts.text ? { words: searchWords(opts.text), tokens: tokens(opts.text) } : null;
  // `--text` matches the title of a record's task too — from its live card: a task worktree's own, else the main
  // checkout's (`taskRootFor`; the copies of other cards in a worktree are old, a card made later is only there)
  const taskTitles = new Map<string, string>();
  const taskTitle = (id: string): string => {
    let title = taskTitles.get(id);
    if (title === undefined) {
      title = '';
      try {
        const where = TASK_ID_RE.test(id) ? taskRootFor(root, id) : null;
        if (where && taskExists(where, id)) title = readTask(where, id).title;
      } catch {
        /* an unreadable card: its title matches nothing */
      }
      taskTitles.set(id, title);
    }
    return title;
  };

  const scored: RankedRecord[] = [];
  for (const r of pool) {
    let weight = 0;
    const reasons: string[] = [];
    const built = builds.get(r.id);
    if (built) {
      weight += BUILDS_ON_WEIGHT;
      reasons.push(built.reason);
    }
    const rel = linked.get(r.task);
    if (rel) {
      weight += 3;
      reasons.push(rel);
    }
    if (query) {
      // a keyword is matched whole, at any length («ui», «кэш», «записи решений»); its words do not count again
      const keywords = uniq(keywordsOf(r).map((x) => x.toLowerCase()));
      const taken = new Set<string>();
      for (const kw of keywords) {
        const kwTokens = tokens(kw);
        if (!tagIn(kwTokens, query.tokens)) continue;
        for (const w of kwTokens) taken.add(w);
        weight += 1;
        reasons.push(`слово ${kw}`);
      }
      // the words of the record: its title and keywords, the title of its task, the first line of «Решение»
      const hay = [r.title, ...keywords, taskTitle(r.task), decisionLines(r, 1)[0] ?? ''].flatMap((s) => fold(s).match(/\p{L}+/gu) ?? []);
      for (const w of query.words) {
        if (taken.has(w) || !wordHits(w, hay)) continue;
        weight += 1;
        reasons.push(`слово ${w}`);
      }
    }
    if (weight > 0) scored.push(toRanked(r, weight, reasons, built?.why));
  }
  // what the task builds on first, whatever the others weigh: it goes into the context in full
  scored.sort(
    (a, b) => Number(b.builds_on) - Number(a.builds_on) || b.weight - a.weight || (a.date < b.date ? 1 : a.date > b.date ? -1 : 0) || a.id.localeCompare(b.id),
  );

  const limit = opts.limit ?? config.limits.related_records;
  const out = scored.slice(0, Math.max(0, limit));

  const here = path.resolve(root);
  for (const x of out) {
    x.from_main = outside(here, x.path);
    x.superseded_by = pool.filter((r) => r.id !== x.id && r.supersedes.includes(x.id) && r.status !== 'draft' && r.status !== 'rejected').map((r) => r.id);
    // a copy in a task worktree may still say «действует» while a standing record has replaced it
    if ((x.status === 'accepted' || x.status === 'provisional') && latestSuccessor(pool, x.id)) x.status = 'superseded';
  }
  return out;
}

/** `file` lies outside the folder `dir` (a record listed from the main checkout while working in a task worktree). */
function outside(dir: string, file: string): boolean {
  if (!file) return false;
  const rel = path.relative(dir, path.resolve(file));
  return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

/** `buildsOn` — why the task builds on the record (from its card, may be ''); undefined — it does not. */
function toRanked(r: DecisionRecord, weight: number, reasons: string[], buildsOn?: string): RankedRecord {
  const builds = buildsOn !== undefined;
  return {
    id: r.id,
    task: r.task,
    date: r.date,
    title: r.title,
    class: r.class,
    status: r.status,
    weight,
    reasons,
    decision: decisionLines(r, 3),
    revisit_when: r.revisit_when,
    supersedes: [...r.supersedes],
    superseded_by: [],
    files: [...r.files],
    keywords: [...keywordsOf(r)],
    path: r.path,
    builds_on: builds,
    builds_on_reason: buildsOn ?? '',
    decision_full: builds ? sectionLines(r.body, SECTION.decision) : [],
    unverified: builds ? sectionLines(r.body, SECTION.unverified) : [],
    analysis: analysisFileOf(r.files),
    from_main: false,
  };
}

// ---------- session start: footings and candidates (SPEC §«Сессии, обработчики, живое состояние», §«Подборка прошлых решений») ---------------------------------
// No git and no AI: the session start must answer within Claude Code's 5 s (T-031: the git check of «устарела» took
// 2.5 of 2.7 s). The session gets the records the task builds on as footings — a few lines each, it reads them whole
// itself — and up to LIMITS.startCandidates lines of the table of contents that may concern the task; it opens the
// ones it needs. «связана с», tags and shared files pick nothing here.

/** The variants a record turned down: the `### …` titles under «Альтернативы» (a skeleton's placeholder left out). */
export function rejectedVariants(r: DecisionRecord): string[] {
  const sec = findSection(parseSections(r.body), SECTION.alternatives);
  return (sec?.children ?? []).map((c) => oneLine(c.title)).filter((x) => x && !/^ЗАМЕНИ/iu.test(x));
}

/** Where a record is read in full: `.qed/decisions/<id>.md` of this folder, the absolute path when only the main checkout has it. */
export function recordFileRef(root: string, r: Pick<DecisionRecord, 'id' | 'path'>): string {
  return r.path && outside(path.resolve(root), r.path) ? r.path : `${RECORDS_REL}/${r.id}.md`;
}

/** Records that act on others: drafts and rejected ones replace and revise nothing. */
function acting(r: DecisionRecord): boolean {
  return r.status !== 'draft' && r.status !== 'rejected';
}

/** Records that name `id` in `supersedes`. */
export function replacersOf(pool: readonly DecisionRecord[], id: string): DecisionRecord[] {
  return pool.filter((r) => r.id !== id && acting(r) && r.supersedes.includes(id));
}

/** Records that name `id` in «Пересматривает», oldest first. */
export function revisersOf(pool: readonly DecisionRecord[], id: string): DecisionRecord[] {
  return pool
    .filter((r) => r.id !== id && acting(r) && revisionsIn(r.body).some((x) => x.id === id))
    .sort((a, b) => (a.date === b.date ? a.id.localeCompare(b.id) : a.date < b.date ? -1 : 1));
}

export interface Footing {
  record: DecisionRecord;
  /** why the task builds on it, from the card; may be '' */
  why: string;
  /** the record the card names, when a later one has replaced it: `record` is the replacement */
  instead_of?: string;
}

/** The records the task builds on (`builds_on`), in the card's order; a replaced one gives way to the record standing now. */
export function footings(task: Pick<Task, 'builds_on'>, pool: readonly DecisionRecord[]): Footing[] {
  const byId = new Map(pool.map((r) => [r.id, r]));
  const out: Footing[] = [];
  for (const b of task.builds_on ?? []) {
    const named = byId.get(b.decision);
    const next = named && isReplaced(pool, named) ? latestSuccessor(pool, b.decision) : null;
    const record = next ?? named;
    if (!record || out.some((f) => f.record.id === record.id)) continue;
    out.push({ record, why: b.reason, ...(next ? { instead_of: b.decision } : {}) });
  }
  return out;
}

/**
 * A record the task builds on, in a few lines: the choice and the first line of «Решение», the variants it turned down,
 * why the task builds on it, what revised or replaced it, where to read it whole.
 */
export function renderFooting(f: Footing, pool: readonly DecisionRecord[], root: string, titleOf: TitleOf = noTitles, short = false): string {
  const r = f.record;
  const ref = (id: string) => taskRef(id, titleOf(id));
  const first = decisionLines(r, 1)[0];
  const lines = [`- ${r.id} «${oneLine(r.title)}» · ${humanDate(r.date)} · ${RECORD_STATUS_LABEL[r.status]}${first ? ` — ${shorten(first, LIMITS.decisionLineChars)}` : ''}`];
  // what the choice stands on (T-177): its facts and assumptions — a taste the owner may change freely is not told
  for (const p of basisIn(r.body)) if (p.kind !== 'taste') lines.push(`  ${basisLine(p, short ? SHORT_POINT_CHARS : LIMITS.basisPointChars)}`);
  // `short` (a context out of room): what the session reads in the record itself gives way, what sends it elsewhere stays
  const rejected = short ? [] : rejectedVariants(r);
  if (rejected.length) lines.push(`  отвергнуто: ${rejected.map((x) => `«${x}»`).join(', ')}`);
  if (f.why && !short) lines.push(`  почему опирается: ${f.why}`);
  if (f.instead_of) lines.push(`  заменила ${ref(f.instead_of)}, на которую опирается задача`);
  const replacers = replacersOf(pool, r.id);
  if (replacers.length) lines.push(`  заменена записью ${replacers.map((x) => ref(x.id)).join(', ')}`);
  const revisers = revisersOf(pool, r.id);
  if (revisers.length) lines.push(`  пункт пересмотрен в ${revisers.map((x) => ref(x.id)).join(', ')}`);
  const analysis = analysisFileOf(r.files);
  lines.push(`  запись: ${recordFileRef(root, r)}${analysis ? ` · разбор: ${analysis}${outside(path.resolve(root), r.path) ? ` (${IN_MAIN})` : ''}` : ''}`);
  return lines.join('\n');
}

/** A point of a footing or of a disputed record when the session-start context is out of room. */
const SHORT_POINT_CHARS = 100;

/**
 * Tasks that stand on record `id`: the cards that build on it (`builds_on`) and the tasks whose records relied on it
 * («Опирался на»), each once; `except` (the task that disputes it) is not counted.
 */
export function standingOn(id: string, tasks: readonly Task[], pool: readonly DecisionRecord[], except = ''): number {
  const ids = new Set<string>();
  for (const t of tasks) if ((t.builds_on ?? []).some((b) => b.decision === id)) ids.add(t.id);
  for (const r of pool) if (r.id !== id && acting(r) && builtOnIn(r.body).includes(id)) ids.add(r.task);
  ids.delete(except);
  return ids.size;
}

export const CONFLICTS_HEADER = '# Спорит с решениями — записи, с которыми задача спорит';
export const CONFLICTS_RULE =
  'Ответь на спор по основе пункта (навык qed-task, «Спор с прошлым решением»): спорит с фактом — до правки строка «раньше так, потому что …; сохраню …»; ' +
  'проверит догадку — сделай и проверь её по ходу; меняет твой выбор — сделай и скажи строкой. Основа не записана — выведи её из записи. Снятое не поднимай.';

/**
 * A record the task contradicts (`link_conflicts`), for the session start: the choice, why the task disputes it, the
 * point it disputes with what that stands on, how many tasks stand on the record, where to read it. A conflict a later
 * record settled (`settledBy`) — one line saying so. `settled` — `conflictsSettled` of the card.
 */
export function renderConflict(
  c: LinkConflict,
  settled: Readonly<Record<string, string>>,
  ctx: { pool: readonly DecisionRecord[]; tasks: readonly Task[]; task: string; root: string; titleOf: TitleOf },
  short = false,
): string {
  const ref = (id: string) => taskRef(id, ctx.titleOf(id));
  const r = ctx.pool.find((x) => x.id === c.decision);
  const why = c.reason ? ` — ${c.reason}` : '';
  if (Object.hasOwn(settled, c.decision)) {
    const by = settled[c.decision];
    return `- ${ref(c.decision)} · ${by ? `${CONFLICT_SETTLED_LABEL} ${ref(by)}` : CONFLICT_SETTLED_UNKNOWN}: тревога снята${why}`;
  }
  if (!r) return `- ${c.decision} · записи нет${why}`;
  const lines = [`- ${r.id} «${oneLine(r.title)}» · ${humanDate(r.date)} · ${RECORD_STATUS_LABEL[r.status]}${why}`];
  const max = short ? SHORT_POINT_CHARS : LIMITS.basisPointChars;
  if (c.basis && c.point) {
    const what = shorten(`${c.point}${c.source ? ` (${c.source})` : ''}`, max);
    lines.push(`  ${CONFLICT_BASIS_LABEL[c.basis]} — ${BASIS_LINE_WORDS[c.basis][0]}: ${what}`);
  } else lines.push(`  основа не записана — выведи её из «${SECTION.falsifier}», \`revisit_when\` и «${SECTION.unverified}» записи`);
  const n = standingOn(r.id, ctx.tasks, ctx.pool, ctx.task);
  if (n) lines.push(`  ${standingLine(n)}`);
  lines.push(`  запись: ${recordFileRef(ctx.root, r)}`);
  return lines.join('\n');
}

export interface Candidate {
  /** a record, or null for a line of work outside tasks */
  record: DecisionRecord | null;
  /** the line of the table of contents (INDEX.md), or one made like it */
  line: string;
  /** why it may concern the task, in words */
  why: string[];
  /** its place in the list (`CANDIDATE_GROUP`): the card's structure, a record or task it names, «связана с», a file it names, shared words */
  group: CandidateGroup;
  score: number;
  date: string;
}

/**
 * The groups of the start's candidates, in the order they are shown. «Связана с» stands before the files the card names
 * and the shared words (T-244): right in 76–93 % of the links since T-190 and useful in 46 % of its lines, against 8 %
 * of the file lines and 5 % of the word lines (T-191) — the cap of the context cuts the tail, so it goes last.
 */
export const CANDIDATE_GROUP = { structure: 0, named: 1, related: 2, file: 3, words: 4 } as const;
export type CandidateGroup = (typeof CANDIDATE_GROUP)[keyof typeof CANDIDATE_GROUP];

export interface CandidateOptions {
  /** titles of tasks for the lines made here and for the words of a record's task */
  titleOf?: TitleOf;
  /** the line of each record in INDEX.md, by id: the candidate is shown with it */
  indexLines?: ReadonlyMap<string, string>;
  /** INDEX.md lines of work outside tasks («вне задач»): candidates by shared words */
  outsideLines?: readonly string[];
  /** tasks known now (live cards): whose part the task is, what is part of it */
  tasks?: readonly Task[];
  max?: number;
}

const TASK_ID_IN_TEXT_RE = /\bT-\d{3,}\b/g;
/** A path in a card: with a folder (`src/context/hook.ts`, `ui/DESIGN.md`) or a file name with a known extension. */
const PATH_IN_TEXT_RE = /(?:[\w.-]+\/)+[\w.-]+\.[a-z]{1,5}\b|\b[\w-]+\.(?:ts|tsx|mts|js|mjs|cjs|json|md|yaml|yml|css|html|py|go|rs|toml|sh|ps1)\b/giu;
/** A file shared with more of the records than this part says little of a topic. */
const COMMON_SHARE = 0.1;
/**
 * A word shared with more of the texts — records and the other cards — than this part says little of a topic. Picked
 * on the 183 closed tasks of T-190's replay: 0.1 lost a record the old selection found, 0.2 kept 455 word lines
 * instead of 422 and found one record less.
 */
const COMMON_WORD_SHARE = 0.15;
/** …and so does one shared with more than this many, however few texts there are. */
const COMMON_MIN = 3;
/** Shared words (by stem) a candidate needs at least. */
const MIN_SHARED_WORDS = 2;
/**
 * Their weight Σ ln((N + 1) / (df + 1)) must reach this many weights of a word found in a tenth of the texts
 * (`minWordsScore`): 5.3 at 40 texts, 4.2 at 9. Picked on the 22 tasks of T-031: 2 kept 125 candidates, 2.5 — 90 with
 * the same records found, 2.8 lost two.
 */
const MIN_SCORE_WORDS = 2.5;
/**
 * Lines by shared words at most (T-190): of the 51 such lines that helped a session, 4 stood sixth or lower, and 83 % of
 * the start's lines were word lines that helped in 6 % (T-062).
 */
export const WORD_CANDIDATES_MAX = 5;

/** The weight shared words must reach among `n` texts (see MIN_SCORE_WORDS). */
function minWordsScore(n: number): number {
  return MIN_SCORE_WORDS * Math.log((n + 1) / (COMMON_SHARE * n + 1));
}

/**
 * Two stems are one word: the same, or of ≥ WORD_MIN letters with a shared start of ≥ WORD_MIN letters covering ≥ 75 %
 * of the shorter one — what Snowball leaves of a verb and of its noun differs at the end («переключа», «переключен»).
 */
function sameStem(a: string, b: string): boolean {
  if (a === b) return true;
  const s = a.length <= b.length ? a : b;
  if (s.length < WORD_MIN) return false;
  let p = 0;
  while (p < s.length && a[p] === b[p]) p++;
  return p >= WORD_MIN && p >= Math.ceil(0.75 * s.length);
}

/** Stems of the folded words of texts (letters only), each once. */
function stemsOf(...texts: string[]): string[] {
  return uniq(wordsOf(...texts).map(stem));
}
/**
 * Words of a card that say nothing of its topic, folded: function words and the verbs and nouns every task uses
 * («сделать», «показывать», «задача»). STOP_WORDS covers the short ones; these are the ones of ≥ 4 letters.
 */
const START_STOP_WORDS: ReadonlySet<string> = new Set(
  [
    ...['через', 'всего', 'после', 'перед', 'между', 'можно', 'нужно', 'надо', 'только', 'также', 'когда', 'тогда', 'потом', 'снова', 'всегда', 'сейчас', 'теперь'],
    ...['здесь', 'кроме', 'около', 'вместо', 'вместе', 'более', 'менее', 'очень', 'самый', 'каждый', 'каждая', 'каждое', 'каждого', 'каждой', 'каждому', 'любой'],
    ...['другой', 'другие', 'других', 'такой', 'такие', 'какой', 'какие', 'который', 'которая', 'которые', 'которых', 'своей', 'свой', 'свои', 'своих', 'этой', 'этих'],
    ...['этим', 'него', 'нему', 'ними', 'пока', 'даже', 'ещё', 'один', 'одна', 'одно', 'одной', 'одного', 'двух', 'весь', 'всех', 'всем', 'всеми', 'нибудь', 'чтоб'],
    ...['сделать', 'делать', 'показывать', 'показать', 'убрать', 'добавить', 'добавлять', 'перевести', 'работа', 'работе', 'работы', 'работу', 'работает', 'работать'],
    ...['задача', 'задачи', 'задачу', 'задаче', 'задач', 'задачам', 'задачами', 'например', 'именно', 'вообще', 'сразу', 'новый', 'новая', 'новое', 'новые'],
    ...['task', 'with', 'from', 'that', 'this', 'into', 'when', 'then'],
  ].map(fold),
);

/** The line a record would have in the table of contents, for one INDEX.md does not list yet. */
function lineLike(r: DecisionRecord, titleOf: TitleOf): string {
  const first = decisionLines(r, 1)[0];
  return `${r.date} · ${taskRef(r.task, titleOf(r.task), 40)} · ${r.id} «${oneLine(r.title)}»${first ? ` — ${shorten(first, LIMITS.decisionLineChars)}` : ''}`;
}

/** Folded words of a text (letters only), each once. */
function wordsOf(...texts: string[]): string[] {
  return uniq(texts.flatMap((s) => fold(s).match(/\p{L}+/gu) ?? []));
}

/**
 * Up to `max` (LIMITS.startCandidates) records that may concern the task, besides the ones it builds on, in the order of
 * `CANDIDATE_GROUP`: records of the tasks it is part of, depends on or has as parts; records and tasks named in the
 * card; records of the tasks it is «связана с» (before file and word matches, which the cap
 * cuts first); records of the file paths named in the card; last, up to WORD_CANDIDATES_MAX records and lines of work
 * outside tasks sharing ≥ MIN_SHARED_WORDS words with the card's title and «Задача». Words are
 * compared by their stems (`stem`); the rarer one is among the records and the other cards (frequent phrases
 * carry less information), the more it weighs, a word of more than a tenth of
 * them weighs nothing. Drafts and rejected records never; a replaced one only when the card's structure or text names
 * it (its line says what replaced it).
 */
export function startCandidates(task: Task, pool: readonly DecisionRecord[], opts: CandidateOptions = {}): Candidate[] {
  const titleOf = opts.titleOf ?? noTitles;
  const max = opts.max ?? LIMITS.startCandidates;
  const built = new Set(footings(task, pool).flatMap((f) => [f.record.id, ...(f.instead_of ? [f.instead_of] : [])]));
  for (const b of task.builds_on ?? []) built.add(b.decision);
  const records = pool.filter((r) => acting(r) && !built.has(r.id));
  const found = new Map<string, Candidate>();
  const add = (r: DecisionRecord, group: CandidateGroup, why: string, score = 0) => {
    const c = found.get(r.id);
    if (c) {
      if (!c.why.includes(why)) c.why.push(why);
      if (group < c.group) c.group = group;
      c.score = Math.max(c.score, score);
      return;
    }
    found.set(r.id, { record: r, line: opts.indexLines?.get(r.id) ?? lineLike(r, titleOf), why: [why], group, score, date: r.date });
  };

  // 0 — structure: the card's own records, whose part it is, what it depends on, its parts
  const structure = new Map<string, string>([[task.id, RELATION_REASON.own]]);
  if (task.parent && task.parent !== task.id) structure.set(task.parent, RELATION_REASON.parent);
  for (const d of task.depends_on) if (!structure.has(d)) structure.set(d, RELATION_REASON.depends_on);
  for (const t of opts.tasks ?? []) if (t.parent === task.id && !structure.has(t.id)) structure.set(t.id, `${RELATION_LABEL.parent} эту задачу`);
  for (const r of records) {
    const why = structure.get(r.task);
    if (why) add(r, CANDIDATE_GROUP.structure, why);
  }

  // named in the card: a record, a task (before «связана с»), a file (after it)
  // what a person wrote: «Связи» are rebuilt from the card's fields, their numbers are the structure above
  const text = parseSections(task.body)
    .filter((s) => s.title.trim().toLowerCase() !== LINKS_SECTION.toLowerCase())
    .flatMap((s) => [s.content, ...s.children.map((c) => `${c.title}\n${c.content}`)])
    .join('\n');
  const ids = new Set(recordIdsIn(text));
  const taskIds = new Set((text.match(TASK_ID_IN_TEXT_RE) ?? []).filter((x) => x !== task.id));
  const paths = uniq((text.match(PATH_IN_TEXT_RE) ?? []).map((p) => p.replace(/\\/g, '/').replace(/^\.\//, '')));
  const commonFile = Math.max(COMMON_MIN, COMMON_SHARE * Math.max(1, records.length));
  // a file named in the card picks the records it is a key file of; one in many records (a spec, a shared module) none
  const fileOf = (r: DecisionRecord, p: string) =>
    r.files.map((x) => x.replace(/\\/g, '/')).find((f) => (p.includes('/') ? f === p || f.endsWith(`/${p}`) : path.posix.basename(f) === p));
  const filesHit = paths.filter((p) => records.filter((r) => fileOf(r, p)).length <= commonFile);
  for (const r of records) {
    if (ids.has(r.id)) add(r, CANDIDATE_GROUP.named, 'названа в карточке', 100);
    if (taskIds.has(r.task)) add(r, CANDIDATE_GROUP.named, `карточка называет задачу ${r.task}`, 50);
    for (const p of filesHit) {
      const hit = fileOf(r, p);
      if (hit) add(r, CANDIDATE_GROUP.file, `файл ${hit}`, 10);
    }
  }

  // the standing records of the tasks it is «связана с»
  const related = new Set(task.related.filter((id) => id !== task.id));
  for (const r of records) if (related.has(r.task) && r.status !== 'superseded') add(r, CANDIDATE_GROUP.related, RELATION_REASON.related);

  // shared words: rare words of the card's title and «Задача» in the record's title, keywords, first line, task title;
  // words of one stem count once (строк, строку, строкой; переключение, переключился)
  const query: Array<{ word: string; stem: string }> = [];
  for (const w of searchWords([task.title, ...sectionLines(task.body, CARD_TASK_SECTION)].join('\n'))) {
    const s = stem(w);
    if (!START_STOP_WORDS.has(w) && !query.some((q) => sameStem(q.stem, s))) query.push({ word: w, stem: s });
  }
  const hitIn = (s: string, hay: readonly string[]) => hay.some((h) => sameStem(s, h));
  const docs = [
    ...records.filter((r) => r.status !== 'superseded').map((r) => ({ r, line: '', date: r.date, hay: stemsOf(r.title, decisionLines(r, 1)[0] ?? '', ...r.keywords, titleOf(r.task) ?? '') })),
    ...(opts.outsideLines ?? []).map((line) => ({ r: null, line, date: line.slice(0, 10), hay: stemsOf(line.replace(/^\S+ · /, '')) })),
  ];
  // how common a word is: among the records and among the other cards — the language of the project, not of its records
  const cards = (opts.tasks ?? []).filter((t) => t.id !== task.id).map((t) => stemsOf(t.title, ...sectionLines(t.body, CARD_TASK_SECTION)));
  const n = Math.max(1, records.length + cards.length);
  const common = Math.max(COMMON_MIN, COMMON_WORD_SHARE * n);
  const df = new Map<string, number>();
  for (const q of query) df.set(q.stem, docs.filter((d) => d.r && hitIn(q.stem, d.hay)).length + cards.filter((c) => hitIn(q.stem, c)).length);
  const minScore = minWordsScore(n);
  const byWords: Array<{ r: DecisionRecord | null; line: string; date: string; why: string; score: number }> = [];
  for (const d of docs) {
    const hits = query.filter((q) => (df.get(q.stem) ?? 0) <= common && hitIn(q.stem, d.hay));
    if (hits.length < MIN_SHARED_WORDS) continue;
    const score = hits.reduce((s, q) => s + Math.log((n + 1) / ((df.get(q.stem) ?? 0) + 1)), 0);
    if (score < minScore) continue;
    const shown = [...hits].sort((a, b) => (df.get(a.stem) ?? 0) - (df.get(b.stem) ?? 0)).slice(0, 3);
    byWords.push({ r: d.r, line: d.line, date: d.date, why: `слова: ${shown.map((q) => q.word).join(', ')}`, score });
  }
  // the weightiest first; one picked already (structure, named in the card) takes no place of the word lines
  byWords.sort((a, b) => b.score - a.score || (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  let words = 0;
  for (const w of byWords) {
    if (w.r && found.has(w.r.id)) add(w.r, CANDIDATE_GROUP.words, w.why, w.score);
    else if (words < WORD_CANDIDATES_MAX) {
      words++;
      if (w.r) add(w.r, CANDIDATE_GROUP.words, w.why, w.score);
      else found.set(`outside:${w.line}`, { record: null, line: w.line, why: [w.why], group: CANDIDATE_GROUP.words, score: w.score, date: w.date });
    }
  }

  return [...found.values()]
    .sort((a, b) => a.group - b.group || b.score - a.score || (a.date < b.date ? 1 : a.date > b.date ? -1 : 0) || a.line.localeCompare(b.line))
    .slice(0, Math.max(0, max));
}

/** A candidate as its line of the table of contents and why it may concern the task. */
export function renderCandidate(c: Candidate): string {
  return `- ${c.line} · почему: ${c.why.join('; ')}`;
}

// ---------- rendering --------------------------------------------------------------------

/** Where the files of a record the main checkout has and this task worktree does not are (`from_main`). */
const IN_MAIN = 'в основной папке';
/** The heading of «Не проверено» lines in the full form of a record. */
const UNVERIFIED_HEAD = `  ${SECTION.unverified}:`;

/**
 * One record. Short form: `- D-… · дата · класс N · <статус> · «выбор»`, the first lines of «Решение», the write-up of
 * an analysis, when to revisit a temporary one, what it replaces and what replaced it, the task it belongs to and why
 * it was picked. Full form (`full`; by default for a record the task builds on): every line of «Решение»,
 * «Не проверено», the write-up and why the task builds on it — at most LIMITS.buildsOnChars, cut by whole lines with
 * a pointer to the record file.
 */
export function renderItem(x: RankedRecord, titleOf: TitleOf = noTitles, full = x.builds_on): string {
  const ref = (id: string) => taskRef(id, titleOf(id));
  const head = `- ${x.id} · ${humanDate(x.date)} · класс ${x.class} · ${RECORD_STATUS_LABEL[x.status]} · «${x.title}»`;
  const body = full
    ? [...x.decision_full.map((l) => `    ${l}`), ...(x.unverified.length ? [UNVERIFIED_HEAD, ...x.unverified.map((l) => `    ${l}`)] : [])]
    : x.decision.map((l) => `    ${l}`);
  const tail: string[] = [];
  if (x.analysis) tail.push(`  разбор: ${x.analysis}${x.from_main ? ` (${IN_MAIN})` : ''}`);
  if (full && x.builds_on_reason) tail.push(`  почему опирается: ${x.builds_on_reason}`);
  if (x.status === 'provisional') tail.push(`  ${RECORD_FIELD_LABEL.revisit_when}: ${x.revisit_when || 'условие не записано'}`);
  if (x.supersedes.length) tail.push(`  заменяет ${x.supersedes.map(ref).join(', ')}`);
  if (x.superseded_by.length) tail.push(`  заменена записью ${x.superseded_by.map(ref).join(', ')}`);
  tail.push(`  задача ${ref(x.task)} · ${x.reasons.join(', ') || '—'}`);
  const text = [head, ...body, ...tail].join('\n');
  if (!full || text.length <= LIMITS.buildsOnChars) return text;
  return cutBody(head, body, tail, LIMITS.buildsOnChars, `    … (запись целиком — ${RECORDS_REL}/${x.id}.md${x.from_main ? ` ${IN_MAIN}` : ''})`);
}

/**
 * `head`, as many whole `body` lines as fit, `more`, `tail` — within `max`; head, `more` and tail always stay. When
 * not even the first line of «Решение» fits whole, its start goes, cut with « …».
 */
function cutBody(head: string, body: string[], tail: string[], max: number, more: string): string {
  let size = [head, more, ...tail].join('\n').length;
  const kept: string[] = [];
  for (const l of body) {
    if (size + l.length + 1 > max) break;
    kept.push(l);
    size += l.length + 1;
  }
  // «Не проверено:» with none of its lines says nothing
  if (kept.at(-1) === UNVERIFIED_HEAD) kept.pop();
  const room = max - size - 1;
  if (!kept.length && body.length && body[0] !== UNVERIFIED_HEAD && room > 12) kept.push(`${body[0].slice(0, room - 2)} …`);
  return [head, ...kept, more, ...tail].join('\n');
}

/**
 * Compact markdown within `chars` (config.limits.related_chars by default). Ids go with titles from `titleOf` and the
 * items. The records the task builds on go first and in full (SPEC §«Сессии, обработчики, живое состояние», §«Подборка прошлых решений») — the room kept for them (the session
 * start's reserve) is theirs: when it all does not fit, the other records give way first, from the end; when the
 * full ones do not fit by themselves, they turn short one by one from the end (a short form longer than the cut full
 * one stays full) and the others come back while they fit; then the records at the end give way, as before. What
 * gave way is counted in the last line.
 */
export function renderRelated(items: RankedRecord[], opts: { chars?: number; titleOf?: TitleOf } = {}): string {
  if (items.length === 0) return 'нет связанных записей';
  const cap = opts.chars ?? LIMITS.relatedChars;
  const own = new Map(items.map((x) => [x.id, x.title]));
  const titleOf: TitleOf = (id) => own.get(id) ?? opts.titleOf?.(id);
  const texts = items.map((x) => renderItem(x, titleOf));
  const shown = items.map(() => true);
  const size = () => texts.reduce((n, s, i) => (shown[i] ? n + s.length + 1 : n), -1);
  const giveWay = (may: (x: RankedRecord) => boolean) => {
    for (let i = items.length - 1; i >= 0 && size() > cap; i--) if (shown[i] && may(items[i])) shown[i] = false;
  };
  giveWay((x) => !x.builds_on);
  for (let i = items.length - 1; i >= 0 && size() > cap; i--) {
    if (!items[i].builds_on) continue;
    const short = renderItem(items[i], titleOf, false);
    if (short.length < texts[i].length) texts[i] = short;
  }
  for (let i = 0; i < items.length; i++) {
    if (shown[i]) continue;
    shown[i] = true;
    if (size() > cap) {
      shown[i] = false;
      break;
    }
  }
  giveWay(() => true);
  const parts = texts.filter((_, i) => shown[i]);
  const left = items.length - parts.length;
  if (left > 0) {
    const what = `${left} ${plural(left, ['запись', 'записи', 'записей'])}`;
    parts.push(`… и ещё ${what} — ${plural(left, ['не влезла', 'не влезли', 'не влезли'])} в ${cap} символов`);
  }
  return parts.join('\n');
}

// ---------- CLI ----------------------------------------------------------------------------

export async function relatedCommand(program: Command, task: string | undefined, opts: { text?: string; json?: boolean }): Promise<void> {
  const { ValidationFailure } = await import('../cli.js');
  const root = task ? taskRootFor(rootFrom(program), task) : rootFrom(program);
  if (!task && !opts.text) throw new ValidationFailure(['не сказано, для чего искать решения: укажи задачу (qed related T-042) или текст (--text "…")']);
  if (task && !taskExists(root, task)) throw new ValidationFailure([`задача ${task} не найдена`]);
  const { records } = listRecordsWithMain(root);
  const items = relatedRecords(root, { task, text: opts.text, records });
  if (opts.json) {
    process.stdout.write(JSON.stringify(items, null, 2) + '\n');
    return;
  }
  const chars = loadConfig(root).limits.related_chars;
  const titleOf = withMainTitles(root, titleLookup(listTasksSafe(root).tasks, records));
  process.stdout.write(renderRelated(items, { chars, titleOf }) + '\n');
}
