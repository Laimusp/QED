/**
 * core: decision record validator (SPEC §«Запись решения»). One violation = one Russian line «what is wrong — what to do»; [] = ok.
 * The lines reach the user as is (the board's refusal block) and Claude fixes the record by them, so a field to edit
 * is named in backticks (`revisit_when`), a section by its title.
 * Frontmatter is already normalized by the store; here: semantics, sections, evidence, --run.
 * `recordWarnings` — how the record is found and read later (first line, keywords, key files, «Пересматривает»,
 * «На чём стоит», «Опирался на»): warnings only, they never refuse a closing.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { git, headHash, isRepo, lastCommitTouching, topLevel } from '../shared/git.js';
import { BASIS_LINE_WORDS, MAX_BASIS_POINTS, parseBasisLine } from '../shared/basis.js';
import { RECORD_FIELD_LABEL, shorten, taskRef } from '../shared/labels.js';
import {
  ALTERNATIVE_LINE_RE,
  analysisFileOf,
  LIMITS,
  RECORD_ID_RE,
  REQUIRED_SECTIONS,
  SECTION,
  TASK_ID_RE,
  type DecisionRecord,
  type Evidence,
  type Section,
  type Task,
  findSection,
  nonEmptyLines,
  parseEvidence,
  parseSections,
  revisionsIn,
  sectionSpan,
} from '../shared/schema.js';
import {
  listRecordsForTask,
  mainCheckoutOf,
  parseRecordFile,
  readRecord,
  readTask,
  recordExists,
  recordsDir,
  serializeRecord,
  sessionsDir,
  taskExists,
  writeFileAtomic,
  writeRecord,
} from '../shared/store.js';
import { classify } from './classify.js';
import { plural } from './common.js';
import { MINOR_FILE_RE } from './draft.js';
import { repoInfo } from './repo.js';
import { RESOLVED_SECTION } from './resolution-proof.js';

export const RUN_TIMEOUT_MS = 120_000;
const EVIDENCE_FORMAT = 'test: <команда> → exit <код> | code: <путь>:<строка>@HEAD | doc: <ссылка или путь> — <цитата>';

/** What goes into an empty required section. */
function fillHint(title: string, cls: number): string {
  switch (title) {
    case SECTION.problem:
      return 'напиши, что мешает и почему решаем сейчас';
    case SECTION.alternatives:
      return 'опиши 2–3 варианта подразделами «### <вариант>»';
    case SECTION.decision:
      return 'напиши, что выбрали и почему';
    case SECTION.falsifier:
      return 'напиши наблюдение, после которого решение пересматривают';
    case SECTION.evidence:
      return cls === 0 ? 'добавь строку test:, code: или doc:' : 'добавь две строки test:, code: или doc: из разных источников';
    case SECTION.unverified:
      return 'перечисли, что не проверено, или напиши «нет»';
    case SECTION.spike:
      return 'напиши, что проверили и сколько времени ушло';
    default:
      return 'заполни её';
  }
}

// no `\b`: the JS word boundary is ASCII-only, so it never fires after Cyrillic letters
export const PLACEHOLDER_RE = /^\s*ЗАМЕНИ(?![\p{L}\p{N}_])/iu;

export interface ValidateContext {
  /** repo root: task/record lookups and `--run` checks happen here */
  root: string;
  /** re-run `test:` commands, check `code:`/`doc:` paths */
  run?: boolean;
  /** lookup overrides (tests, in-memory validation) */
  getTask?: (id: string) => Task | null;
  recordExists?: (id: string) => boolean;
  /** the records the unrevised check looks at (`unrevisedRecords`); default — this folder's and the main checkout's */
  records?: readonly DecisionRecord[];
  /** the files the record's task changed (`taskChanges`); null — take the record's key files; default — from git */
  changed?: readonly string[] | null;
}

function defaultGetTask(root: string): (id: string) => Task | null {
  return (id) => (taskExists(root, id) ? readTask(root, id) : null);
}

/** Different "source" per SPEC §«Запись решения»: type, and for `code:` the file path. */
export function evidenceSource(e: Evidence): string {
  return e.type === 'code' ? `code:${e.subject.replace(/\\/g, '/')}` : e.type;
}

export function validateRecord(rec: DecisionRecord, ctx: ValidateContext): string[] {
  const v: string[] = [];
  const getTask = ctx.getTask ?? defaultGetTask(ctx.root);
  const recExists = ctx.recordExists ?? ((id: string) => recordExists(ctx.root, id));

  // ---- frontmatter semantics ------------------------------------------------
  const task = TASK_ID_RE.test(rec.task) ? getTask(rec.task) : null;
  if (!task) v.push(`задачи ${rec.task} нет — проверь \`task\``);
  const idTask = /-T(\d{3,})(?:-\d+)?$/.exec(rec.id);
  if (idTask && `T-${idTask[1]}` !== rec.task) v.push(`номер записи ${rec.id} — от задачи T-${idTask[1]}, а в \`task\` стоит ${rec.task}: поправь \`task\``);
  if (PLACEHOLDER_RE.test(rec.title)) v.push('выбор (`title`) не заполнен: там заготовка «ЗАМЕНИ» — напиши, что выбрали');
  else if (task && rec.title.trim().toLowerCase() === task.title.trim().toLowerCase())
    v.push('выбор (`title`) повторяет название задачи — напиши, что выбрали, а не тему');
  for (const s of rec.supersedes) {
    if (s === rec.id) v.push('`supersedes` указывает на саму запись — убери этот номер');
    else if (!RECORD_ID_RE.test(s)) v.push(`\`supersedes\`: «${s}» не номер записи вида D-2026-10-21-T042 — исправь или убери`);
    else if (!recExists(s)) v.push(`\`supersedes\`: записи ${s} нет — исправь номер или убери`);
  }
  if (rec.class >= 1 && !rec.revisit_when.trim()) v.push(`не заполнено \`revisit_when\` (когда пересмотреть решение) — для класса ${rec.class} это обязательно`);

  // ---- sections ---------------------------------------------------------------
  const sections = parseSections(rec.body);
  const present = new Map<string, Section>();
  for (const title of REQUIRED_SECTIONS[rec.class]) {
    const s = findSection(sections, title);
    if (!s) {
      v.push(`нет секции «## ${title}» — добавь её`);
      continue;
    }
    present.set(title, s);
    const hasText = nonEmptyLines(s.content).length > 0 || (title === SECTION.alternatives && s.children.length > 0);
    if (!hasText) v.push(`секция «${title}» пуста — ${fillHint(title, rec.class)}`);
  }

  const decision = present.get(SECTION.decision);
  if (rec.class === 0 && decision) {
    const n = nonEmptyLines(decision.content).length;
    if (n > LIMITS.maxDecisionLinesClass0)
      v.push(`в секции «Решение» ${plural(n, 'строка', 'строки', 'строк')} — для класса 0 не больше ${LIMITS.maxDecisionLinesClass0}, сократи`);
  }

  // ---- evidence ---------------------------------------------------------------
  const ev = present.get(SECTION.evidence);
  if (ev) {
    const lines = nonEmptyLines(ev.content);
    const parsed: Evidence[] = [];
    lines.forEach((line, i) => {
      const e = parseEvidence(line);
      if (e) parsed.push(e);
      else v.push(`«Доказательства», строка ${i + 1}: «${shorten(line, 60)}» — не доказательство (нужен вид: ${EVIDENCE_FORMAT})`);
    });
    const min = rec.class === 0 ? LIMITS.minEvidenceClass0 : LIMITS.minEvidenceClass1;
    // an empty section is already reported as such
    if (lines.length && parsed.length < min)
      v.push(`доказательств ${parsed.length}, а для класса ${rec.class} нужно не меньше ${min} — добавь строки test:, code: или doc:`);
    if (rec.class >= 1 && parsed.length >= 2) {
      const sources = new Set(parsed.map(evidenceSource));
      if (sources.size < 2)
        v.push(`все доказательства из одного источника — для класса ${rec.class} нужен второй: другой вид (test:, code:, doc:) или code: из другого файла`);
    }
    if (ctx.run) v.push(...runEvidence(parsed, ctx.root));
  }

  // ---- class 1/2 ------------------------------------------------------------------
  if (rec.class >= 1) {
    const alts = present.get(SECTION.alternatives);
    if (alts) {
      const n = alts.children.length;
      if (n < LIMITS.minAlternativesClass1 || n > LIMITS.maxAlternatives)
        v.push(
          `в «Альтернативах» ${plural(n, 'вариант', 'варианта', 'вариантов')} — нужно ${LIMITS.minAlternativesClass1}–${LIMITS.maxAlternatives}, каждый подразделом «### <вариант>»`,
        );
      for (const a of alts.children) {
        const ls = nonEmptyLines(a.content);
        const rejected = ls.some((l) => ALTERNATIVE_LINE_RE.rejected.test(l));
        const wouldRefute = ls.some((l) => ALTERNATIVE_LINE_RE.wouldRefute.test(l));
        if (PLACEHOLDER_RE.test(a.title) && !rejected && !wouldRefute) {
          // an untouched skeleton variant: one line instead of three
          v.push(`альтернатива «${a.title}» не заполнена — назови вариант и допиши строки «отвергнута: …» и «опровергло бы: …»`);
          continue;
        }
        if (PLACEHOLDER_RE.test(a.title)) v.push(`альтернатива «${a.title}»: в заголовке заготовка «ЗАМЕНИ» — назови вариант`);
        if (!rejected) v.push(`альтернатива «${a.title}»: не заполнена строка «отвергнута: …» — напиши, почему её не выбрали`);
        if (!wouldRefute) v.push(`альтернатива «${a.title}»: не заполнена строка «опровергло бы: …» — напиши, при каком факте она была бы лучше`);
      }
    }
    // «Пересмотрено» and «Сведённые участки» are written by QED: not the author's text
    const revised = findSection(sections, SECTION.revised);
    const resolved = findSection(sections, RESOLVED_SECTION);
    const extraLines = (revised ? nonEmptyLines(revised.content).length + 1 : 0) + (resolved ? nonEmptyLines(resolved.content).length + 1 : 0);
    const bodyLines = nonEmptyLines(rec.body).length - extraLines;
    if (bodyLines > LIMITS.maxBodyLinesClass1)
      v.push(`в записи ${plural(bodyLines, 'строка', 'строки', 'строк')} — для класса ${rec.class} не больше ${LIMITS.maxBodyLinesClass1}, сократи`);
  }

  // two skeleton variants (or two `test:` lines with one bad command) give the same line twice
  return [...new Set(v)];
}

// ---------- warnings ----------------------------------------------------------------------

/** Keywords a record should carry: enough to be found by a word the next task uses. */
const MIN_KEYWORDS = 3;

/**
 * How the record will be found and read later (SPEC §«Запись решения»): its line in the table of contents, its keywords, its key files,
 * what it revises, what the session relied on. A line «what is wrong — what to do» each; they never refuse a closing.
 * `recordExists` — a record in this folder or, in a task worktree, in the main checkout (one closed after the copy).
 */
export function recordWarnings(
  rec: DecisionRecord,
  ctx: Pick<ValidateContext, 'root' | 'recordExists' | 'records' | 'getTask' | 'changed'> & { mainRoot?: string },
): string[] {
  const w: string[] = [];
  const main = ctx.mainRoot ?? mainCheckoutOf(ctx.root);
  const exists = ctx.recordExists ?? ((id: string) => recordExists(ctx.root, id) || (main !== ctx.root && recordExists(main, id)));
  const sections = parseSections(rec.body);
  const decision = findSection(sections, SECTION.decision);
  const first = decision ? nonEmptyLines(decision.content)[0] ?? '' : '';
  if (first.length > LIMITS.decisionLineChars)
    w.push(
      `первая строка «Решения» — ${plural(first.length, 'символ', 'символа', 'символов')}, а в оглавление решений идут ${LIMITS.decisionLineChars}: оставь в ней, что выбрали и что из этого следует, детали — ниже`,
    );
  if (rec.keywords.length < MIN_KEYWORDS)
    w.push(`\`keywords\` (${RECORD_FIELD_LABEL.keywords}): ${rec.keywords.length ? `всего ${rec.keywords.length}` : 'пусто'} — добавь 5–12 слов и синонимов, которыми о решении спросят потом`);
  if (rec.files.length > LIMITS.recordFiles)
    w.push(`в \`files\` ${plural(rec.files.length, 'файл', 'файла', 'файлов')} — оставь до ${LIMITS.recordFiles} ключевых, где решение видно в коде`);
  for (const r of revisionsIn(rec.body)) {
    if (r.id === rec.id) w.push('«Пересматривает» называет саму запись — убери эту строку');
    else if (rec.supersedes.includes(r.id)) w.push(`«Пересматривает»: ${r.id} уже заменена целиком (\`supersedes\`) — убери её из «Пересматривает»`);
    else if (!exists(r.id)) w.push(`«Пересматривает»: записи ${r.id} нет — проверь номер`);
    else if (!r.text) w.push(`«Пересматривает»: у ${r.id} не сказано, какой пункт и что теперь — допиши после номера`);
  }
  w.push(...basisWarnings(findSection(sections, SECTION.basis)));
  const builtOn = findSection(sections, SECTION.builtOn);
  if (!builtOn) w.push('нет раздела «## Опирался на» — перечисли записи, на которые опирался, или напиши «нет»');
  else if (!nonEmptyLines(builtOn.content).length) w.push('раздел «Опирался на» пуст — перечисли записи, на которые правда опирался, или напиши «нет»');
  const pool = ctx.records ?? recordsAround(ctx.root, main);
  const task = safeTask(ctx.getTask ?? defaultGetTask(ctx.root), rec.task);
  const changed = ctx.changed !== undefined ? ctx.changed : taskChanges(ctx.root, rec, task);
  w.push(...unrevisedAnalyses(rec, task, pool).map((r) => `задача опирается на анализ ${taskRef(r.id, r.title)}: его вывод стал неверен → строка в «Пересматривает»; верен — ничего не делай`));
  w.push(...unrevisedWarnings(rec, pool, changed));
  return w;
}

function safeTask(getTask: (id: string) => Task | null, id: string): Task | null {
  try {
    return getTask(id);
  } catch {
    return null;
  }
}

/**
 * The files the task of `rec` changed (T-244) when this checkout holds its work — the task in work, the checkout its
 * worktree (branch `qed/<task>`, the diff since the main branch) or the main one with changes not committed: the files
 * `qed draft` takes `files` from (`classify`, without `classes.ignore`). null — no such diff (a closed task, another
 * task's worktree, the main checkout with everything committed, no git): the check takes the record's key files.
 */
export function taskChanges(root: string, rec: DecisionRecord, task: Task | null): string[] | null {
  if (!task || task.status !== 'doing') return null;
  try {
    const info = repoInfo(root);
    if (!info.isGit) return null;
    if (info.inWorktree && info.branch !== `qed/${rec.task}`) return null;
    const files = classify(root, { info }).files;
    return info.inWorktree || files.length ? files : null;
  } catch {
    return null;
  }
}

/**
 * Standing records of analyses the task builds on (its card's `builds_on`) that neither «Пересматривает» nor
 * `supersedes` names (T-244): an implementation may leave a point of its analysis untrue, and the file check never sees
 * those records — their key file is the write-up.
 */
export function unrevisedAnalyses(rec: DecisionRecord, task: Task | null, pool: readonly DecisionRecord[]): DecisionRecord[] {
  const named = new Set([...rec.supersedes, ...revisionsIn(rec.body).map((r) => r.id)]);
  const replaced = new Set(pool.filter((r) => r.status !== 'draft' && r.status !== 'rejected').flatMap((r) => r.supersedes));
  const ids = uniqStrings((task?.builds_on ?? []).map((b) => b.decision));
  return ids
    .map((id) => pool.find((r) => r.id === id))
    .filter((r): r is DecisionRecord => !!r && r.task !== rec.task && !named.has(r.id) && !replaced.has(r.id) && (r.status === 'accepted' || r.status === 'provisional') && analysisFileOf(r.files) !== null);
}

/** At most this many records the unrevised check names; the rest are counted. */
const UNREVISED_MAX = 5;
/**
 * A key file of more of the standing records than this part — or than UNREVISED_COMMON_MIN of them — is not counted.
 * On 187 closings since T-059 (T-190): without it a closing named 5 records in the median and 30 at p90 (`app.ts`,
 * `api.ts`, `hook.ts`); with it and the key-files rule — 1 and 6.
 */
const UNREVISED_COMMON_SHARE = 0.1;
const UNREVISED_COMMON_MIN = 3;

/**
 * Standing records of other tasks with a key file the task changed, older than this record, which neither its
 * «Пересматривает» nor `supersedes` names (T-190): a change of a file where a choice is seen may leave a point of it
 * untrue, and one change used to mark one of several such records (T-062: 19 % of the standing records lied in a point).
 * The files the task changed are `changed` (`taskChanges`, T-244: the record's key files said «задача поменяла» of files
 * a task without code changes never touched); null — the record's key files. Tests, fixtures, specs and docs
 * (MINOR_FILE_RE), the write-ups of analyses and files key to many records say little of a choice — not counted. A line
 * per record, the newest first; the session with the diff in hand decides.
 */
export function unrevisedRecords(rec: DecisionRecord, pool: readonly DecisionRecord[], changed: readonly string[] | null = null): Array<{ record: DecisionRecord; files: string[] }> {
  const norm = (f: string) => f.replace(/\\/g, '/');
  const mine = new Set((changed ?? rec.files).map(norm).filter((f) => !MINOR_FILE_RE.test(f) && analysisFileOf([f]) === null));
  if (!mine.size) return [];
  const named = new Set([...rec.supersedes, ...revisionsIn(rec.body).map((r) => r.id)]);
  const acting = (r: DecisionRecord) => r.status !== 'draft' && r.status !== 'rejected';
  const replaced = new Set(pool.filter(acting).flatMap((r) => r.supersedes));
  const standing = pool.filter((r) => r.id !== rec.id && (r.status === 'accepted' || r.status === 'provisional') && !replaced.has(r.id) && r.date <= rec.date);
  // a file that is a key file of many records (a shared module, the server's entry) says little of any one choice
  const common = Math.max(UNREVISED_COMMON_MIN, UNREVISED_COMMON_SHARE * standing.length);
  const keyOf = new Map<string, number>();
  for (const r of standing) for (const f of uniqStrings(r.files.map(norm))) if (mine.has(f)) keyOf.set(f, (keyOf.get(f) ?? 0) + 1);
  const telling = new Set([...mine].filter((f) => (keyOf.get(f) ?? 0) <= common));
  const out: Array<{ record: DecisionRecord; files: string[] }> = [];
  for (const r of standing) {
    if (r.task === rec.task || named.has(r.id)) continue;
    // a record of the whole diff (before T-059 kept the key files only) does not say which file its choice is in
    if (r.files.length > LIMITS.recordFiles) continue;
    const files = uniqStrings(r.files.map(norm).filter((f) => telling.has(f)));
    if (files.length) out.push({ record: r, files });
  }
  return out.sort((a, b) => (a.record.date === b.record.date ? b.record.id.localeCompare(a.record.id) : a.record.date < b.record.date ? 1 : -1));
}

function uniqStrings(xs: string[]): string[] {
  return [...new Set(xs)];
}

/** The warnings of `unrevisedRecords`: what to check and what to do, a line per record. */
function unrevisedWarnings(rec: DecisionRecord, pool: readonly DecisionRecord[], changed: readonly string[] | null): string[] {
  const found = unrevisedRecords(rec, pool, changed);
  const lines = found
    .slice(0, UNREVISED_MAX)
    .map(
      ({ record: r, files }) =>
        `задача поменяла ${files.map((f) => `\`${f}\``).join(', ')} — ${files.length > 1 ? 'ключевые файлы' : 'ключевой файл'} записи ${taskRef(r.id, r.title)}: её пункт стал неверен → строка в «Пересматривает»; верен — ничего не делай`,
    );
  const left = found.length - lines.length;
  if (left > 0) lines.push(`ещё ${plural(left, 'действующая запись', 'действующие записи', 'действующих записей')} с теми же ключевыми файлами: ${found.slice(UNREVISED_MAX).map((x) => x.record.id).join(', ')}`);
  return lines;
}

/**
 * The records the unrevised check looks at: this folder's and, in a task worktree, the main checkout's (a record
 * closed there after the copy was made; its status there is the newer one). An unreadable file is skipped: warnings
 * never refuse a closing.
 */
function recordsAround(root: string, mainRoot?: string): DecisionRecord[] {
  const read = (where: string): DecisionRecord[] => {
    const dir = recordsDir(where);
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir).filter((f) => f.endsWith('.md'));
    } catch {
      return [];
    }
    const out: DecisionRecord[] = [];
    for (const f of names) {
      try {
        out.push(parseRecordFile(path.join(dir, f)));
      } catch {
        /* a broken record says nothing here */
      }
    }
    return out;
  };
  const byId = new Map(read(root).map((r) => [r.id, r]));
  const main = mainRoot ?? mainCheckoutOf(root);
  if (main !== root) for (const r of read(main)) byId.set(r.id, r);
  return [...byId.values()];
}

const BW = { taste: BASIS_LINE_WORDS.taste[0], fact: BASIS_LINE_WORDS.fact[0], assumption: BASIS_LINE_WORDS.assumption[0] };
const BASIS_LINES = `«- ${BW.taste}: …» (выбор человека его словами), «- ${BW.fact}: … (источник)», «- ${BW.assumption}: …» (оценка агента, не проверена)`;

/**
 * «На чём стоит» (T-177): there, 1–MAX_BASIS_POINTS lines, each a point (`parseBasisLine`), a fact with its source in
 * brackets. Warnings only — a record without them closes, the board then marks a conflict with it without a basis.
 */
function basisWarnings(sec: Section | undefined): string[] {
  if (!sec) return [`нет раздела «## ${SECTION.basis}» — по строке на пункт выбора: ${BASIS_LINES}`];
  const lines = nonEmptyLines(sec.content);
  if (!lines.length) return [`раздел «${SECTION.basis}» пуст — по строке на пункт выбора: ${BASIS_LINES}`];
  const w: string[] = [];
  const points = lines.map(parseBasisLine);
  lines.forEach((line, i) => {
    const p = points[i];
    if (!p) w.push(`«${SECTION.basis}», строка ${i + 1}: «${shorten(line, 60)}» — начни её словом «${BW.taste}:», «${BW.fact}:» или «${BW.assumption}:»`);
    else if (p.kind === 'fact' && !p.source) w.push(`«${SECTION.basis}», строка ${i + 1}: у факта не назван источник — допиши в скобках в конце, откуда он: замер, код, документ, версия`);
  });
  const n = points.filter(Boolean).length;
  if (n > MAX_BASIS_POINTS) w.push(`в «${SECTION.basis}» ${plural(n, 'пункт', 'пункта', 'пунктов')} — оставь до ${MAX_BASIS_POINTS} главных, на которых выбор держится`);
  return w;
}

// ---------- --run ---------------------------------------------------------------------

function insideRoot(root: string, p: string): string | null {
  const abs = path.resolve(root, p);
  const rel = path.relative(path.resolve(root), abs);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return abs;
}

function countLines(text: string): number {
  const parts = text.split(/\r?\n/);
  if (parts.length && parts[parts.length - 1] === '') parts.pop();
  return parts.length;
}

function normalizeDocText(s: string): string {
  return s.replace(/^\uFEFF/, '').replace(/\s+/g, ' ').trim();
}

function stripOuterQuotes(s: string): string {
  if (s.length < 2) return s;
  const first = s[0];
  const last = s[s.length - 1];
  if ((first === '«' && last === '»') || (first === '"' && last === '"') || (first === '“' && last === '”') || (first === "'" && last === "'")) {
    return s.slice(1, -1).trim();
  }
  return s;
}

/** Whether local `doc:` file `content` contains `quote` (whitespace-normalized; strips one pair of outer quotes if needed). */
export function docContainsQuote(content: string, quote: string): boolean {
  const hay = normalizeDocText(content);
  const needle = normalizeDocText(quote);
  if (!needle) return false;
  if (hay.includes(needle)) return true;
  const bare = stripOuterQuotes(needle);
  return bare.length > 0 && bare !== needle && hay.includes(bare);
}

/** Re-checks evidence against the repo at `root` (SPEC §«Запись решения» «validate --run»). */
export function runEvidence(items: Evidence[], root: string): string[] {
  const v: string[] = [];
  for (const e of items) {
    if (e.type === 'test') {
      const r = spawnSync(e.subject, { shell: true, cwd: root, windowsHide: true, timeout: RUN_TIMEOUT_MS, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      if (r.error && (r.error as NodeJS.ErrnoException).code === 'ETIMEDOUT')
        v.push(`test: «${e.subject}» не закончилась за ${RUN_TIMEOUT_MS / 1000} с — проверь, не ждёт ли команда ввода`);
      else if (r.status === null) v.push(`test: «${e.subject}» прервана (${r.signal ?? r.error?.message ?? 'без кода выхода'})`);
      else if (r.status !== e.n) v.push(`test: «${e.subject}» вышла с кодом ${r.status}, а в записи exit ${e.n} — почини то, что проверяет команда, или исправь exit в записи`);
    } else if (e.type === 'code') {
      const rel = e.subject.replace(/\\/g, '/');
      const line = e.n ?? 0;
      if (e.extra === 'HEAD') {
        const abs = insideRoot(root, rel);
        if (!abs) v.push(`code: ${rel} — вне папки проекта, нужен путь внутри неё`);
        else if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) v.push(`code: файла ${rel} нет — проверь путь`);
        else {
          const n = countLines(fs.readFileSync(abs, 'utf8'));
          if (line < 1 || line > n) v.push(`code: ${rel}:${line} — в файле ${plural(n, 'строка', 'строки', 'строк')}, проверь номер строки`);
        }
      } else {
        const r = git(['show', `${e.extra}:${rel}`], root);
        if (r.code !== 0) v.push(`code: ${rel}@${e.extra} — в этом коммите файла нет (${(r.stderr || r.stdout).trim().split(/\r?\n/)[0] || 'git show'})`);
        else {
          const n = countLines(r.stdout);
          if (line < 1 || line > n) v.push(`code: ${rel}:${line}@${e.extra} — в файле на этом коммите ${plural(n, 'строка', 'строки', 'строк')}, проверь номер строки`);
        }
      }
    } else if (e.type === 'doc') {
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(e.subject)) continue; // URL: not checked
      const abs = path.isAbsolute(e.subject) ? e.subject : path.resolve(root, e.subject);
      let stat: fs.Stats | null = null;
      try {
        stat = fs.statSync(abs);
      } catch {
        stat = null;
      }
      if (!stat || !stat.isFile()) {
        v.push(`doc: файла ${e.subject} нет — проверь путь`);
      } else {
        let content: string;
        try {
          content = fs.readFileSync(abs, 'utf8');
        } catch {
          v.push(`doc: файл ${e.subject} не читается — проверь путь`);
          continue;
        }
        const quote = (e.extra ?? '').trim();
        if (!docContainsQuote(content, quote)) {
          v.push(`doc: цитата «${shorten(quote, 60)}» не найдена в файле ${e.subject} — впиши точную цитату из файла`);
        }
      }
    }
  }
  return v;
}

// ---------- pinning `@HEAD` code references ----------------------------------------------

/**
 * Short commit SHA of `rel` when it exists at HEAD and has no uncommitted changes in the working tree or index.
 * Returns null for non-git repos, repos without commits, untracked or modified files: pinning a dirty file to an older
 * commit would point to the wrong lines or a missing file.
 */
export function committedCodeSha(root: string, rel: string, cache?: Map<string, string | null>): string | null {
  const key = rel.replace(/\\/g, '/').replace(/^\.\//, '');
  if (cache?.has(key)) return cache.get(key)!;
  const set = (val: string | null) => {
    cache?.set(key, val);
    return val;
  };
  if (!headHash(root)) return set(null);
  const st = git(['status', '--porcelain', '--untracked-files=all', '--', key], root);
  if (st.code !== 0 || st.stdout.trim() !== '') return set(null);
  if (git(['cat-file', '-e', `HEAD:${key}`], root).code !== 0) return set(null);
  const full = lastCommitTouching(root, key);
  if (!full) return set(null);
  const sh = git(['rev-parse', '--short', full], root);
  const ref = sh.code === 0 && /^[0-9a-f]{7,40}$/i.test(sh.stdout.trim()) ? sh.stdout.trim() : full.slice(0, 7);
  return set(ref);
}

/**
 * Rewrites clean committed `code: <path>:<line>@HEAD` lines inside `## Доказательства` to `@<sha>`,
 * skipping fenced code blocks and HTML comments, and preserving line endings.
 */
export function pinCodeBody(body: string, root: string, cache = new Map<string, string | null>()): { body: string; pinned: number } {
  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const lines = body.split(/\r?\n/);
  const span = sectionSpan(lines, SECTION.evidence);
  if (!span) return { body, pinned: 0 };
  let pinned = 0;
  let inFence = false;
  let inComment = false;
  for (let i = span.start + 1; i < span.end; i++) {
    const raw = lines[i];
    if (!inComment && /^\s*```/.test(raw)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    let stripped = raw;
    if (inComment) {
      const end = stripped.indexOf('-->');
      if (end < 0) continue;
      stripped = stripped.slice(end + 3);
      inComment = false;
    }
    for (;;) {
      const open = stripped.indexOf('<!--');
      if (open < 0) break;
      const close = stripped.indexOf('-->', open + 4);
      if (close < 0) {
        stripped = stripped.slice(0, open);
        inComment = true;
        break;
      }
      stripped = stripped.slice(0, open) + stripped.slice(close + 3);
    }
    if (stripped !== raw) continue;
    const ev = parseEvidence(raw);
    if (!ev || ev.type !== 'code' || ev.extra !== 'HEAD') continue;
    const rel = ev.subject.replace(/\\/g, '/').replace(/^\.\//, '');
    if (!insideRoot(root, rel)) continue;
    const sha = committedCodeSha(root, rel, cache);
    if (!sha) continue;
    lines[i] = raw.replace(/@HEAD(\s*)$/, `@${sha}$1`);
    pinned++;
  }
  return pinned > 0 ? { body: lines.join(eol), pinned } : { body, pinned: 0 };
}

function canPinRecord(root: string, rec: DecisionRecord): boolean {
  if (!rec.path) return false;
  const rel = path.relative(path.resolve(recordsDir(root)), path.resolve(rec.path));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  const task = safeTask(defaultGetTask(root), rec.task);
  if (task && (task.status === 'done' || task.status === 'dropped')) return false;
  return true;
}

function writePinnedBody(root: string, rec: DecisionRecord, newBody: string): DecisionRecord {
  const raw = fs.readFileSync(rec.path, 'utf8');
  const m = /^(\uFEFF?---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$))([\s\S]*)$/.exec(raw);
  if (m) writeFileAtomic(rec.path, m[1] + newBody);
  else writeRecord(root, { ...rec, body: newBody });
  return { ...rec, body: newBody };
}

// ---------- local validation stamp (`validate --run` ↔ `done`) ---------------------------

export const VALIDATED_DIR = 'validated';
/** Freshness window for a local `validate --run` stamp so `qed done` avoids running heavy `test:` commands twice. */
export const VALIDATED_TTL_MS = 15 * 60_000;
const STATE_HASH_MAX_BYTES = 2 * 1024 * 1024;

export interface ValidationStamp {
  id: string;
  sha: string;
  state: string;
  at: number;
}

export function validatedDir(root: string): string {
  return path.join(sessionsDir(root), VALIDATED_DIR);
}

export function validatedPath(root: string, recordId: string): string {
  return path.join(validatedDir(root), `${recordId}.json`);
}

function ensureValidatedDir(root: string): string {
  const dir = validatedDir(root);
  fs.mkdirSync(dir, { recursive: true });
  const ignore = path.join(dir, '.gitignore');
  if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, '*\n', 'utf8');
  return dir;
}

/** SHA-256 of the record file text (LF-normalized) so any edit invalidates a prior `validate --run` stamp. */
export function recordContentHash(rec: DecisionRecord): string {
  let raw: string;
  if (rec.path && fs.existsSync(rec.path)) {
    try {
      raw = fs.readFileSync(rec.path, 'utf8');
    } catch {
      raw = serializeRecord(rec);
    }
  } else {
    raw = serializeRecord(rec);
  }
  return createHash('sha256').update(raw.replace(/\r\n/g, '\n'), 'utf8').digest('hex');
}

function feedFileHash(h: ReturnType<typeof createHash>, label: string, abs: string): void {
  h.update(`${label}\0`);
  let st: fs.Stats;
  try {
    st = fs.statSync(abs);
  } catch {
    h.update('missing\0');
    return;
  }
  if (!st.isFile()) {
    h.update('notfile\0');
    return;
  }
  if (st.size <= STATE_HASH_MAX_BYTES) {
    try {
      h.update('data:');
      h.update(fs.readFileSync(abs));
      h.update('\0');
      return;
    } catch {
      /* fall back to stat metadata */
    }
  }
  h.update(`stat:${st.size}:${st.mtimeMs}\0`);
}

/**
 * Fingerprint of the repo and local evidence files that `runEvidence` depends on (HEAD + dirty/untracked files outside
 * QED's own task/record/session metadata + cited local `code:`/`doc:` files). Any code or doc edit invalidates the stamp,
 * while card/session updates between `validate --run` and `done` do not cause a spurious double run.
 */
export function evidenceStateHash(rec: DecisionRecord, root: string): string {
  const h = createHash('sha256');
  if (isRepo(root)) {
    h.update(`git:${headHash(root) ?? 'none'}\0`);
    const top = topLevel(root) ?? path.resolve(root);
    const relRoot = path.relative(top, path.resolve(root)).replace(/\\/g, '/');
    const pre = relRoot && !relRoot.startsWith('..') && !path.isAbsolute(relRoot) ? `${relRoot}/` : '';
    const skip = (p: string) =>
      p.startsWith(`${pre}.qed/sessions/`) ||
      p === `${pre}.qed/sessions` ||
      p.startsWith(`${pre}.qed/tasks/`) ||
      p.startsWith(`${pre}.qed/decisions/`) ||
      p === `${pre}.qed/INDEX.md`;
    const st = git(['-c', 'core.quotePath=false', 'status', '--porcelain', '--untracked-files=all', '-z'], top);
    if (st.code === 0) {
      const parts = st.stdout.split('\0');
      for (let i = 0; i < parts.length; i++) {
        const entry = parts[i];
        if (!entry || entry.length < 4) continue;
        const xy = entry.slice(0, 2);
        const filePath = entry.slice(3).replace(/\\/g, '/');
        if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') i++;
        if (skip(filePath)) continue;
        feedFileHash(h, `wt:${xy}:${filePath}`, path.resolve(top, filePath));
      }
    }
  } else {
    h.update('nogit\0');
  }
  const ev = findSection(parseSections(rec.body), SECTION.evidence);
  if (ev) {
    for (const line of nonEmptyLines(ev.content)) {
      const parsed = parseEvidence(line);
      if (!parsed) continue;
      if (parsed.type === 'code' && parsed.extra === 'HEAD') {
        const abs = insideRoot(root, parsed.subject.replace(/\\/g, '/'));
        if (abs) feedFileHash(h, `code:${parsed.subject}`, abs);
      } else if (parsed.type === 'doc' && !/^[a-z][a-z0-9+.-]*:\/\//i.test(parsed.subject)) {
        const abs = path.isAbsolute(parsed.subject) ? parsed.subject : path.resolve(root, parsed.subject);
        feedFileHash(h, `doc:${parsed.subject}`, abs);
      }
    }
  }
  return h.digest('hex');
}

export function writeValidationStamp(root: string, rec: DecisionRecord, now = Date.now()): ValidationStamp {
  ensureValidatedDir(root);
  const stamp: ValidationStamp = {
    id: rec.id,
    sha: recordContentHash(rec),
    state: evidenceStateHash(rec, root),
    at: now,
  };
  writeFileAtomic(validatedPath(root, rec.id), JSON.stringify(stamp, null, 2));
  return stamp;
}

export function clearValidationStamp(root: string, recordId: string): void {
  try {
    fs.rmSync(validatedPath(root, recordId), { force: true });
  } catch {
    /* ignore missing or locked */
  }
}

export function readValidationStamp(root: string, recordId: string): ValidationStamp | null {
  try {
    const raw = JSON.parse(fs.readFileSync(validatedPath(root, recordId), 'utf8')) as Partial<ValidationStamp>;
    if (raw.id !== recordId || typeof raw.sha !== 'string' || typeof raw.state !== 'string' || typeof raw.at !== 'number' || !Number.isFinite(raw.at)) return null;
    return { id: raw.id, sha: raw.sha, state: raw.state, at: raw.at };
  } catch {
    return null;
  }
}

export function hasFreshValidation(root: string, rec: DecisionRecord, now = Date.now()): boolean {
  const stamp = readValidationStamp(root, rec.id);
  if (!stamp) return false;
  if (now - stamp.at > VALIDATED_TTL_MS || stamp.at - now > 60_000) return false;
  if (stamp.sha !== recordContentHash(rec)) return false;
  return stamp.state === evidenceStateHash(rec, root);
}

// ---------- command ---------------------------------------------------------------------

export interface ValidateTargetResult {
  id: string;
  path: string;
  violations: string[];
  /** `recordWarnings`: the record passes, but will be harder to find */
  warnings: string[];
}

/** Resolves `<D-id|D-file|T-042>` to records. */
export function resolveTargets(root: string, target: string): DecisionRecord[] {
  const t = target.trim();
  if (TASK_ID_RE.test(t)) {
    if (!taskExists(root, t)) throw new Error(`задача ${t} не найдена`);
    return listRecordsForTask(root, t);
  }
  if (RECORD_ID_RE.test(t)) return [readRecord(root, t)];
  const file = path.resolve(root, t);
  if (!fs.existsSync(file)) throw new Error(`не найдено: ${t} — укажи номер задачи (T-042), номер записи (D-2026-10-21-T042) или путь к файлу записи`);
  return [parseRecordFile(file, { checkName: false })];
}

export function validateTargets(root: string, target: string, run = false): ValidateTargetResult[] {
  const pinCache = run ? new Map<string, string | null>() : undefined;
  return resolveTargets(root, target).map((rec) => {
    let r = rec;
    const violations = validateRecord(r, { root, run });
    if (run) {
      if (violations.length === 0) {
        if (canPinRecord(root, r)) {
          const pinned = pinCodeBody(r.body, root, pinCache);
          if (pinned.pinned > 0) r = writePinnedBody(root, r, pinned.body);
        }
        writeValidationStamp(root, r);
      } else {
        clearValidationStamp(root, r.id);
      }
    }
    return { id: r.id, path: r.path, violations, warnings: recordWarnings(r, { root }) };
  });
}

/** `<id>: <violation>` lines for all records. */
export function flattenViolations(results: Array<Pick<ValidateTargetResult, 'id' | 'violations'>>): string[] {
  return results.flatMap((r) => r.violations.map((l) => `${r.id}: ${l}`));
}

/** `<id>: предупреждение: <warning>` lines for all records. */
export function flattenWarnings(results: Array<Pick<ValidateTargetResult, 'id' | 'warnings'>>): string[] {
  return results.flatMap((r) => r.warnings.map((l) => `${r.id}: предупреждение: ${l}`));
}
