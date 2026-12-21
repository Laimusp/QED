/**
 * core: `qed draft T-042 [--class N]` — decision record skeleton (SPEC §«Запись решения», §«Команды CLI»).
 * Sections in order: Проблема → Альтернативы → Решение → На чём стоит → Что опровергнет решение → Эксперимент (класс 2)
 * → Доказательства → Не проверено → Пересматривает → Опирался на.
 * Hints live in `<!-- … -->` (the validator ignores them); the first line of «Решение» is the record's line in the table
 * of contents (INDEX.md), so the hint asks for what was chosen and what follows there.
 * `files` — the key files only (`keyFiles`: the largest changes, tests and docs last), not the whole diff; the hint of
 * «Опирался на» lists the records the card builds on — the session writes the ones it relied on itself (T-190: written
 * for it, 68 % of the section was the card's list, and the section stopped telling what a session used).
 * An analysis (SPEC §«Карточка задачи»): its write-up `.qed/analysis/T-NNN.md` goes into `files` (the board and the session start find
 * the write-up there, `analysisFileOf`), the hint of «Решение» asks for the choice and the write-up's path.
 */
import fs from 'node:fs';
import path from 'node:path';
import { git, isRepo } from '../shared/git.js';
import { BASIS_LINE_WORDS, MAX_BASIS_POINTS } from '../shared/basis.js';
import { ANALYSIS_DIR, type DecisionClass, type DecisionRecord, LIMITS, SECTION, REQUIRED_SECTIONS, type Task, analysisFileOf, taskKind, today } from '../shared/schema.js';
import { oneLine } from '../shared/labels.js';
import { mainCheckoutOf, nextRecordId, readRecord, readTask, recordExists, writeRecord } from '../shared/store.js';
import { classify } from './classify.js';
import { refuse, statusPhrase } from './common.js';
import { diffBase, repoInfo } from './repo.js';

export const DRAFT_TITLE = 'ЗАМЕНИ: что выбрали (не тема задачи)';
export const ALT_PLACEHOLDER = 'ЗАМЕНИ: вариант';

const EVIDENCE_FORMAT = [
  '  test: <команда> → exit <код> · <ключевая строка вывода>',
  '  code: <путь>:<строка>@HEAD',
  '  doc: <ссылка или путь> — <цитата до 120 символов> -->',
];

function hint(title: string, cls: DecisionClass, o: SkeletonOptions): string {
  switch (title) {
    case SECTION.problem:
      return '<!-- что мешает и почему решаем сейчас; 1–3 строки -->';
    case SECTION.decision:
      if (o.analysis)
        return `<!-- анализ: первая строка — что выбрали и что из этого следует, до ${LIMITS.decisionLineChars} символов, без px, цветов и имён функций; вторая — «Разбор — ${o.analysis}»; задачи реализации — только по просьбе -->`;
      return `<!-- первая строка — что выбрали и что из этого следует, до ${LIMITS.decisionLineChars} символов: это строка записи в оглавлении решений; без px, цветов и имён функций; ${cls === 0 ? 'всего не больше 5 строк' : 'дальше — детали'} -->`;
    case SECTION.basis:
      return BASIS_HINT;
    case SECTION.falsifier:
      return '<!-- одно наблюдение или замер, после которого решение пересматривают -->';
    case SECTION.spike:
      return '<!-- что проверили, сколько времени ушло, что увидели -->';
    case SECTION.evidence:
      return [
        `<!-- по строке на проверку, которую можно перезапустить${cls === 0 ? '' : '; нужны две из разных источников — разные виды или разные файлы в code:'}`,
        ...EVIDENCE_FORMAT,
      ].join('\n');
    case SECTION.unverified:
      return '<!-- по строке на пункт; «нет», если проверено всё -->';
    case SECTION.revises:
      return '<!-- пункт старой записи, который эта меняет, а запись целиком не заменяет: «- D-…: какой пункт и что теперь»; qed done допишет в неё «Пересмотрено»; нечего — оставь пустым -->';
    case SECTION.builtOn: {
      const head = '<!-- записи, которые ты открывал и на которые правда опирался: «- D-… «выбор»»; нет ни одной — «нет»';
      const feet = o.footings ?? [];
      if (!feet.length) return `${head} -->`;
      return [head, '  опоры карточки — впиши только те, на которые правда опирался:', ...feet.map((l) => `  ${l}`)].join('\n') + ' -->';
    }
    default:
      return '';
  }
}

const W = { taste: BASIS_LINE_WORDS.taste[0], fact: BASIS_LINE_WORDS.fact[0], assumption: BASIS_LINE_WORDS.assumption[0] };
/** «На чём стоит»: what each point of the choice stands on — a later task that disputes a point is told by it (T-177). */
const BASIS_HINT = [
  `<!-- на чём стоит выбор: 1–${MAX_BASIS_POINTS} строк, по строке на пункт`,
  `  - ${W.taste}: <что выбрал человек — его словами, не пересказом>`,
  `  - ${W.fact}: <что проверено> (<источник: замер, код, документ, версия>)`,
  `  - ${W.assumption}: <оценка или догадка агента: не проверена, а выбор на ней держится; отказ от варианта по оценке — тоже>`,
  '  не знаешь, проверено ли, — это допущение -->',
].join('\n');

const ORDER: string[] = [SECTION.problem, SECTION.alternatives, SECTION.decision, SECTION.falsifier, SECTION.spike, SECTION.evidence, SECTION.unverified];
/** Sections of every class after the required ones: what the record revises, what the session relied on. */
const TAIL: string[] = [SECTION.revises, SECTION.builtOn];

function alternativesBlock(): string {
  const one = () => `### ${ALT_PLACEHOLDER}\nотвергнута: \nопровергло бы: `;
  return [
    '<!-- 2–3 реальных варианта, каждый меняет файлы или контракт; заголовок — 2–5 слов без путей',
    '  отвергнута: почему не выбрали · опровергло бы: при каком факте вариант был бы лучше -->',
    one(),
    '',
    one(),
  ].join('\n');
}

export interface SkeletonOptions {
  /** the write-up of an analysis task (`.qed/analysis/T-NNN.md`): «Решение» asks for the choice and this path */
  analysis?: string;
  /** the records the card builds on, «- D-… «выбор»» each: listed in the hint of «Опирался на», not in the section */
  footings?: string[];
}

export function skeletonBody(cls: DecisionClass, o: SkeletonOptions = {}): string {
  const required = new Set(REQUIRED_SECTIONS[cls]);
  const parts: string[] = [];
  for (const title of ORDER) {
    if (!required.has(title)) continue;
    const content = title === SECTION.alternatives ? alternativesBlock() : hint(title, cls, o);
    parts.push(`## ${title}\n${content}\n`);
    // every class: what the choice stands on goes right under it
    if (title === SECTION.decision) parts.push(`## ${SECTION.basis}\n${hint(SECTION.basis, cls, o)}\n`);
  }
  for (const title of TAIL) parts.push(`## ${title}\n${hint(title, cls, o)}\n`);
  return parts.join('\n');
}

/**
 * The records the card builds on, for the hint of «Опирался на»: «- D-… «выбор»» each, the choice from the record here
 * or, in a task worktree, in the main checkout (an analysis closed after the copy was made); a record read nowhere — its id.
 */
export function footingLines(root: string, task: Pick<Task, 'builds_on'>): string[] {
  const main = mainCheckoutOf(root);
  const titleOf = (id: string): string => {
    for (const where of main === root ? [root] : [root, main]) {
      try {
        if (recordExists(where, id)) return oneLine(readRecord(where, id).title);
      } catch {
        /* an unreadable record: its id alone */
      }
    }
    return '';
  };
  return (task.builds_on ?? []).map((b) => {
    const title = titleOf(b.decision);
    return `- ${b.decision}${title ? ` «${title}»` : ''}`;
  });
}

/** Files that say less of a decision than the code they go with: tests, fixtures, lock files, specs and docs. */
export const MINOR_FILE_RE = /(?:\.test\.|\.spec\.|(?:^|\/)fixtures\/|(?:^|\/)test\/|package-lock\.json$|(?:^|\/)SPEC\.md$|(?:^|\/)DESIGN\.md$|(?:^|\/)ui\/design\/|(?:^|\/)docs\/|\.lock$)/;

/** Lines changed per file against `base`: tracked ones from `git diff --numstat`, a new file counted whole. */
function changeSizes(root: string, files: string[], base: string): Map<string, number> {
  const sizes = new Map<string, number>();
  const r = git(['-c', 'core.quotePath=false', 'diff', '--numstat', base], root);
  if (r.code === 0) {
    for (const line of r.stdout.split(/\r?\n/)) {
      const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
      if (m) sizes.set(m[3].replace(/\\/g, '/'), (Number(m[1]) || 0) + (Number(m[2]) || 0));
    }
  }
  for (const f of files) {
    if (sizes.has(f)) continue;
    try {
      sizes.set(f, fs.readFileSync(path.join(root, ...f.split('/')), 'utf8').split('\n').length);
    } catch {
      sizes.set(f, 0);
    }
  }
  return sizes;
}

/**
 * The key files of a decision among the changed ones (SPEC §«Запись решения»): at most LIMITS.recordFiles, the largest changes first,
 * tests, fixtures, lock files and docs after the code; `keep` (an analysis's write-up) always among them.
 */
export function keyFiles(changed: string[], size: (f: string) => number, keep: string[] = []): string[] {
  const rest = changed.filter((f) => !keep.includes(f));
  rest.sort((a, b) => Number(MINOR_FILE_RE.test(a)) - Number(MINOR_FILE_RE.test(b)) || size(b) - size(a) || a.localeCompare(b));
  return [...keep, ...rest].slice(0, Math.max(LIMITS.recordFiles, keep.length)).sort();
}

/** `.qed/analysis/T-042.md` — where the write-up of an analysis task lives (`/` separators, as in a record's `files`). */
export function analysisPath(taskId: string): string {
  return `${ANALYSIS_DIR}/${taskId}.md`;
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

export interface DraftOptions {
  class?: number;
  json?: boolean;
  /** `model` frontmatter; default env QED_MODEL (a session on Codex: `codex`) || 'claude' */
  model?: string;
}

export interface DraftResult {
  record: DecisionRecord;
  detected: 0 | 1;
  triggers: string[];
}

export function draft(root: string, taskId: string, opts: DraftOptions = {}): DraftResult {
  const task = readTask(root, taskId);
  if (task.status !== 'doing')
    refuse(!!opts.json, [`${statusPhrase(task)} — запись решения пишется только для задачи в работе${task.status === 'backlog' ? ` (начать — qed start ${taskId})` : ''}`]);
  const det = classify(root);
  const requested = opts.class ?? 0;
  if (![0, 1, 2].includes(requested)) throw new Error(`--class ${requested}: класс бывает 0, 1 или 2`);
  const cls = Math.max(requested, det.class) as DecisionClass;
  const id = nextRecordId(root, taskId, today());
  // A card without the kind (an old one, a failed link search) whose session wrote a write-up is an analysis all the
  // same; an implementation chosen by hand stays one, write-up or not.
  const analysis = analysisPath(taskId);
  const writeUp = isFile(path.join(root, ...analysis.split('/')));
  const asAnalysis = taskKind(task) === 'analysis' || (writeUp && !task.kind_manual);
  // a write-up among `files` is what marks an analysis record (`analysisFileOf`): only an analysis record gets one —
  // its own, by hand, since the class detection skips `.qed/` (with `.qed/` not skipped, others' never stay)
  const changed = det.files.filter((f) => analysisFileOf([f]) === null);
  const sizes = isRepo(root) && changed.length > LIMITS.recordFiles ? changeSizes(root, changed, diffBase(root, repoInfo(root))) : new Map<string, number>();
  const files = keyFiles(changed, (f) => sizes.get(f) ?? 0, asAnalysis && writeUp ? [analysis] : []);
  const record: DecisionRecord = {
    id,
    task: taskId,
    date: today(),
    title: DRAFT_TITLE,
    class: cls,
    status: 'draft',
    supersedes: [],
    files,
    tags: [],
    keywords: [],
    reusable: false,
    revisit_when: '',
    model: opts.model ?? process.env.QED_MODEL ?? 'claude',
    confidence: 'medium',
    human_reviewed: false,
    body: skeletonBody(cls, { ...(asAnalysis ? { analysis } : {}), footings: footingLines(root, task) }),
    path: '',
  };
  return { record: writeRecord(root, record), detected: det.class, triggers: det.triggers };
}
