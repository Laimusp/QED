/**
 * `qed link T-042` — AI linking of a task into the graph (SPEC §«Команды CLI» context).
 * `claude -p --output-format json --json-schema <schema>`, the prompt on stdin → kind/parent/depends_on/related/tags/reasons/
 * conflicts/builds_on, validated (ids exist, no parent/depends_on cycles, an analysis holds no task back, caps; reasons
 * one line ≤ LIMITS, only for linked ids) and written into the card: frontmatter (`kind`, `link_reasons`,
 * `link_conflicts`, `builds_on`) + the «Связи» section (SPEC §«Карточка задачи»).
 * One answer from the prompt alone: everything the model needs is in it, Claude runs without tools (`linkArgs`).
 * Failure → `linked: false`, exit 1, the card is otherwise untouched.
 */
import type { Command } from 'commander';
import fs from 'node:fs';
import {
  LIMITS,
  SECTION,
  TASK_KINDS,
  analysisFileOf,
  appendNote,
  basisIn,
  humanDate,
  noteStamp,
  isTaskKind,
  linkAi,
  mergeBuildsOn,
  nonEmptyLines,
  taskKind,
  type BuildsOn,
  type DecisionRecord,
  type LinkConflict,
  type QedConfig,
  type Task,
  type TaskKind,
} from '../shared/schema.js';
import { AGENT_LABEL, AGENT_WHO, OUTSIDE_TASKS_LABEL, RECORD_STATUS_LABEL, RELATION_LABEL, TASK_FIELD_LABEL, TASK_KIND_LABEL, TASK_STATUS_LABEL, oneLine, shorten, taskRef } from '../shared/labels.js';
import { BASIS_LINE_WORDS } from '../shared/basis.js';
import { readSettings } from '../shared/settings.js';
import { indexPath, loadConfig, mainCheckoutOf, readTask, taskExists, taskRootFor, writeTask } from '../shared/store.js';
import { boardHeadless, runBoard, type BoardRun, type LinkChoice, type ModelLauncher } from './boardmodel.js';
import { type ClaudeRunner, spawnErrorText } from './claude.js';
import { AGY_MODEL_REFUSED_RE, type AgyAnswerRunner } from './agy.js';
import { CODEX_MODEL_REFUSED_RE, type CodexAnswerRunner } from './codex.js';
import {
  type TitleOf,
  basisLine,
  bodyWithLinkView,
  conflictsSettled,
  isReplaced,
  latestSuccessor,
  linkLines,
  linksSection as renderLinksSection,
  listRecordsWithMain,
  listTasksSafe,
  noTitles,
  plainText,
  reaches,
  rootFrom,
  sectionLines,
  sectionText,
  titleLookup,
  uniq,
  withMainTitles,
} from './common.js';

export type { LinkConflict };

export const MAX_TAGS = 5;

export const LINK_SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string' },
    kind: { type: 'string', enum: TASK_KINDS },
    parent: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    depends_on: { type: 'array', items: { type: 'string' } },
    related: { type: 'array', items: { type: 'string' } },
    tags: { type: 'array', items: { type: 'string' } },
    reasons: { type: 'object', additionalProperties: { type: 'string' } },
    conflicts: {
      type: 'array',
      items: {
        type: 'object',
        // point — the number of the record's «основа N» line the task disputes, 0 — none (T-177)
        properties: { decision: { type: 'string' }, reason: { type: 'string' }, point: { type: 'integer' } },
        required: ['decision', 'reason', 'point'],
      },
    },
    builds_on: {
      type: 'array',
      items: {
        type: 'object',
        properties: { decision: { type: 'string' }, reason: { type: 'string' } },
        required: ['decision', 'reason'],
      },
    },
    outside: {
      type: 'array',
      items: {
        type: 'object',
        properties: { n: { type: 'integer' }, reason: { type: 'string' } },
        required: ['n', 'reason'],
      },
    },
  },
  required: ['title', 'kind', 'parent', 'depends_on', 'related', 'tags', 'reasons', 'conflicts', 'builds_on', 'outside'],
} as const;

export interface LinkOutcome {
  task: string;
  title: string;
  /** the kind written into the card: the answer's, unless a person chose it (`kind_manual`) or the answer has none */
  kind: TaskKind;
  parent: string | null;
  depends_on: string[];
  related: string[];
  tags: string[];
  /** linked id → reason, only for ids in parent/depends_on/related (written as `link_reasons`) */
  reasons: Record<string, string>;
  /** written as `link_conflicts` */
  conflicts: LinkConflict[];
  /** conflicts a later record has settled (`conflictsSettled`): shown, not written — the board tells it from the records */
  settled: Record<string, string>;
  /** records the task builds on as written: the entries the card keeps, then the answer's (`mergeBuildsOn`) */
  builds_on: BuildsOn[];
  /**
   * lines of work outside tasks the task needs (T-176: fixes without a card, conclusions of closed chats): the INDEX.md
   * line and why; they go into «Заметки» of the card, a line already there is not written again
   */
  outside: OutsidePick[];
  warnings: string[];
}

export interface OutsidePick {
  line: string;
  reason: string;
}

export interface LinkOptions {
  /** test seam; default `runClaude` */
  runner?: ClaudeRunner;
  /** test seam of a run on Codex (T-243); default `runCodexAnswer` */
  codexRunner?: CodexAnswerRunner;
  /** test seam of a run on Antigravity (T-253); default `runAgyAnswer` */
  agyRunner?: AgyAnswerRunner;
  /** the board's choice of model, profile and effort; default — `~/.qed/settings.json` (src/shared/settings.ts) */
  board?: LinkChoice;
  /** test seam: the launch on a profile (`link_profile`); default — `qed model-launch` */
  launcher?: ModelLauncher;
}

export type { LinkChoice } from './boardmodel.js';
const NOT_CHOSEN: LinkChoice = { link_model: null, link_effort: null };

export class LinkError extends Error {}

// ---------- prompt ----------------------------------------------------------------------------

/** Non-empty lines of «Задача» with its sub-sections (`###`) — `sectionLines` stops at the first of them. */
function taskLines(t: Task): string[] {
  return nonEmptyLines(sectionText(t.body, 'Задача') ?? '');
}

/** The text the prompt carries: the lines of «Задача», else the whole body, else the title. */
function taskText(t: Task): string {
  const lines = taskLines(t);
  return lines.length ? lines.join('\n') : t.body.trim() || t.title;
}

function list(xs: string[]): string {
  return xs.length ? xs.join(', ') : '—';
}

/** How much of another task's text, or of a record's «Решение», the prompt carries (one line each). */
export const GIST_CHARS = 200;

/** The line of a record's point in the prompt: «основа 2 — факт: …». */
export const BASIS_PROMPT_LINE = 'основа';


/** Lines as one line without HTML comments (`qed draft` hints may stay in a record), cut to GIST_CHARS. */
function gistOf(lines: string[]): string {
  return shorten(lines.join(' ').replace(/<!--[\s\S]*?-->/g, ' '), GIST_CHARS);
}

/** The start of «Задача»; '' when the text is only the title. */
function taskGist(t: Task): string {
  const text = gistOf(taskLines(t));
  return text === oneLine(t.title) ? '' : text;
}

/** A record id in a line of INDEX.md, with the `-2` of a second record of the same task and day. */
const RECORD_ID_IN_LINE_RE = /\bD-\d{4}-\d{2}-\d{2}-T\d{3,}(?:-\d+)?/;

/**
 * A record of an analysis: its write-up is among its files (`.qed/analysis/…`), or its task is of the kind analysis.
 * `kindOf` — the kinds of the tasks known here (a record of the main checkout may have no card in a task worktree).
 */
export function isAnalysisRecord(r: DecisionRecord, kindOf: (taskId: string) => TaskKind | undefined): boolean {
  return analysisFileOf(r.files) !== null || kindOf(r.task) === 'analysis';
}

export function buildLinkPrompt(t: Task, tasks: Task[], records: DecisionRecord[], indexLines: string[], outsideLines: readonly string[] = []): string {
  const F = TASK_FIELD_LABEL;
  const A = TASK_KIND_LABEL.analysis;
  const id = t.id;
  const others = tasks.filter((x) => x.id !== id);
  // the model reads no files: under each task — the start of its text, under each record — the start of «Решение»;
  // an analysis — a task or the record it closed with — is marked: it may be built on, but holds no task back.
  // The files other tasks changed are left out (T-190): a third of the prompt, and links made by shared files alone
  // were wrong (one task with 2 563 files gave three).
  const taskLines = others.flatMap((x) => {
    const kind = taskKind(x) === 'analysis' ? ` · ${A}` : '';
    const line = `- ${x.id} · ${TASK_STATUS_LABEL[x.status]}${kind} · «${x.title}» · ${F.tags}: ${list(x.tags)} · ${F.parent}: ${x.parent ?? '—'} · ${F.depends_on}: ${list(x.depends_on)}`;
    const gist = taskGist(x);
    return gist ? [line, `  текст: ${gist}`] : [line];
  });
  const kinds = new Map(tasks.map((x) => [x.id, taskKind(x)]));
  const byId = new Map(records.map((r) => [r.id, r]));
  const decisionOf = new Map(records.map((r) => [r.id, gistOf(sectionLines(r.body, SECTION.decision))]));
  const withDecision = (line: string, recordId: string | undefined): string[] => {
    const r = recordId ? byId.get(recordId) : undefined;
    const head = r && isAnalysisRecord(r, (x) => kinds.get(x)) ? `${line} · ${A}` : line;
    const d = recordId ? decisionOf.get(recordId) : '';
    // what each point stands on (T-177): a conflict names the line it disputes by its number
    const basis = r ? basisIn(r.body).map((p, i) => `  ${BASIS_PROMPT_LINE} ${i + 1} — ${basisLine(p)}`) : [];
    return [head, ...(d ? [`  решение: ${d}`] : []), ...basis];
  };
  // INDEX.md lines first; a record they miss (written after the last `qed index`) gets a line of its own
  const indexed = indexLines.map((l) => ({ line: l, id: RECORD_ID_IN_LINE_RE.exec(l)?.[0] }));
  const inIndex = new Set(indexed.map((h) => h.id));
  const recordHeads = [
    ...indexed,
    ...records
      .filter((r) => !inIndex.has(r.id))
      .map((r) => ({ line: `- ${r.date} · ${r.id} · класс ${r.class} · ${RECORD_STATUS_LABEL[r.status]} · «${r.title}» · ${r.task}`, id: r.id })),
  ];
  const recordLines = recordHeads.flatMap((h) => withDecision(h.line, h.id));
  return [
    'Ты ищешь связи новой задачи с другими задачами и с записями решений на доске QED. Все данные — ниже, в этом сообщении: файлов и инструментов у тебя нет, отвечай по ним. Ответ — только JSON по заданной схеме; все тексты в нём — по-русски.',
    '',
    `## Новая задача ${id}`,
    `Название: ${t.title}`,
    'Текст:',
    taskText(t),
    `Сейчас у задачи: ${F.tags}: ${list(t.tags)}; ${F.parent}: ${t.parent ?? '—'}; ${F.depends_on}: ${list(t.depends_on)}; ${F.related}: ${list(t.related)}; ${F.builds_on}: ${list((t.builds_on ?? []).map((b) => b.decision))}`,
    `Вид сейчас: ${TASK_KIND_LABEL[taskKind(t)]}${t.kind_manual ? ', выбран вручную' : ''}`,
    '',
    `## Все задачи (${others.length})`,
    ...(taskLines.length ? taskLines : ['- других задач нет']),
    '',
    `## Записи решений (${recordHeads.length})`,
    ...(recordLines.length ? recordLines : ['- записей нет']),
    '',
    `## Работа вне задач и выводы чатов (${outsideLines.length})`,
    'Строки оглавления без записи решения: починки и договорённости без карточки, выводы закрытых чатов без задачи (факт — проверено, допущение — догадка, вкус — выбор человека).',
    ...(outsideLines.length ? outsideLines.map((l, i) => `[${i + 1}] ${l}`) : ['- строк нет']),
    '',
    '## Поля ответа',
    `- parent — одна задача, в которую ${id} входит (${id} — её часть или продолжение); иначе null.`,
    `- depends_on — задачи, без которых ${id} нельзя начать (они реально блокируют); иначе пустой список.`,
    `- related — задачи на ту же тему, которые стоит держать в голове тому, кто будет делать ${id}, кроме тех, что уже в parent и depends_on: не больше ${LIMITS.maxRelated}, обычно меньше; пустой список — норма, если таких нет, до ${LIMITS.maxRelated} не добирай. Задача, которая повторяет ${id}, — тоже related, и её причина начинается со слова «дубль».`,
    '- reasons — объект «id задачи → причина»: ровно одна причина на каждый id из parent, depends_on и related, даже если задача и в parent, и в depends_on.',
    `- conflicts — записи решений (D-…), которым ${id} противоречит, каждая с причиной; пустой список, если противоречий нет.`,
    `- conflicts[].point — номер строки «${BASIS_PROMPT_LINE} N» этой записи, с которой задача спорит (строка говорит, на чём стоит пункт: ${BASIS_LINE_WORDS.fact[0]} — проверено, ${BASIS_LINE_WORDS.assumption[0]} — оценка Claude, ${BASIS_LINE_WORDS.taste[0]} — выбор человека); 0 — у записи нет таких строк или задача спорит не с одной из них.`,
    `- builds_on — записи решений (D-…), на выводы которых ${id} правда опирается: прежде всего закрытые анализы (помечены «${A}») по той же теме или те, чей выбор задача воплощает; первым смотри записи задачи из parent и depends_on — ${id} обычно продолжает их выбор; не больше ${LIMITS.maxBuildsOn}, обычно одна-две; пустой список — норма, если таких нет, до ${LIMITS.maxBuildsOn} не добирай; у каждой — причина по тем же правилам, что у reasons. Запись, которой задача противоречит, — только в conflicts.`,
    `- outside — строки из «Работа вне задач и выводы чатов» (n — номер в квадратных скобках), без которых тот, кто будет делать ${id}, правда ошибётся или будет искать заново: найденная причина, как устроена та же часть, правило или выбор человека по той же теме; не больше ${OUTSIDE_PICKS_MAX}, обычно одна или ни одной; пустой список — норма, до ${OUTSIDE_PICKS_MAX} не добирай: строка лишь о том же проекте или о соседней части — не бери; у каждой — причина по тем же правилам, что у reasons.`,
    `- title — название до ${LIMITS.titleChars} символов: что сделать, без номеров задач и путей к файлам; если текущее хорошее, верни его.`,
    `- tags — до ${MAX_TAGS} коротких тегов по-русски в нижнем регистре; названия технологий пиши как пишутся (redis, react, git).`,
    '- kind — «analysis», если задача — выяснить, сравнить варианты, выбрать подход, исследовать: итог — разбор и запись решения, код проекта не меняется; иначе «task» (сделать, добавить, починить, изменить).',
    `- Задачу-анализ (помечена «${A}») не ставь в parent и depends_on — анализ задачу не держит: закрытый анализ → его запись в builds_on, идущий → задача в related.`,
    `- Бери id только из списков выше, новых id не выдумывай; ${id} в parent, depends_on и related не включай.`,
    '',
    '## Как писать причины (reasons и conflicts[].reason)',
    'Причину читает человек на доске задач: смотрит на неё секунду, не помнит номера задач и не видит код. Название связанной задачи и вид связи он видит рядом — не повторяй их.',
    `- Одна фраза до ${LIMITS.reasonChars} символов, в одну строку, без точки в конце.`,
    '- Форма: «что общего → что из этого следует». Примеры: «общий кэш ответов → сначала нужен сам кэш»; «тот же сброс кэша → проверять вместе».',
    '- Простые русские слова. Нельзя: номера задач и записей (T-…, D-…), пути и имена файлов, имена функций и полей (parent, depends_on, related и другие), коды символов (U+…), английские термины, пояснения в скобках, советы, что делать («стоит закрыть»). Названия продуктов и технологий (git, redis) — можно.',
    `- Причина противоречия — до ${LIMITS.conflictReasonChars} символов, форма «что решили раньше → чем новая задача с этим спорит».`,
  ].join('\n');
}

/** How many lines of work outside tasks the prompt shows (newest first) and the answer may pick. */
export const OUTSIDE_PROMPT_LINES = 80;
export const OUTSIDE_PICKS_MAX = 3;
const OUTSIDE_LINE_RE = new RegExp(`^\\d{4}-\\d{2}-\\d{2} · ${OUTSIDE_TASKS_LABEL} — `, 'u');

/**
 * INDEX.md lines of work outside tasks (`qed log`, the conclusions of chats — `qed chat-notes`), newest first; from a
 * task worktree — the main checkout's (a chat writes them there after the copy was made).
 */
export function readOutsideLines(root: string): string[] {
  const p = indexPath(mainCheckoutOf(root) ?? root);
  if (!fs.existsSync(p)) return [];
  return fs
    .readFileSync(p, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => OUTSIDE_LINE_RE.test(l))
    .slice(0, OUTSIDE_PROMPT_LINES);
}

/** The answer's `outside`: numbers of shown lines, each once, with a one-line reason, at most OUTSIDE_PICKS_MAX. */
export function pickOutside(structured: unknown, lines: readonly string[]): { picks: OutsidePick[]; warnings: string[] } {
  const raw = structured && typeof structured === 'object' ? (structured as { outside?: unknown }).outside : undefined;
  const picks: OutsidePick[] = [];
  const warnings: string[] = [];
  if (!Array.isArray(raw)) return { picks, warnings };
  const seen = new Set<number>();
  for (const x of raw) {
    const o = x && typeof x === 'object' ? (x as Record<string, unknown>) : {};
    const n = typeof o.n === 'number' ? Math.trunc(o.n) : Number.NaN;
    if (!(n >= 1 && n <= lines.length)) {
      warnings.push(`строки вне задач с номером ${String(o.n)} нет — пропущена`);
      continue;
    }
    if (seen.has(n) || picks.length >= OUTSIDE_PICKS_MAX) continue;
    seen.add(n);
    picks.push({ line: lines[n - 1], reason: shorten(typeof o.reason === 'string' ? o.reason : '', LIMITS.reasonChars) });
  }
  return { picks, warnings };
}

/** The part of an outside line a note repeats: its date as 03.11.2026 and its text without the label. */
function outsideGist(line: string): { date: string; text: string } {
  return { date: humanDate(line.slice(0, 10)), text: line.replace(OUTSIDE_LINE_RE, '').trim() };
}

/** «Заметки» with a line per picked outside line, unless the body already holds its text (a repeated search). */
export function withOutsideNotes(body: string, picks: readonly OutsidePick[], stamp = noteStamp()): string {
  let out = body;
  for (const p of picks) {
    const g = outsideGist(p.line);
    if (!g.text || out.includes(g.text)) continue;
    out = appendNote(out, `${stamp} — из памяти проекта (поиск связей): ${g.date} · ${g.text}${p.reason ? ` — ${p.reason}` : ''}`);
  }
  return out;
}

export function readIndexLines(root: string): string[] {
  const p = indexPath(root);
  if (!fs.existsSync(p)) return [];
  return fs
    .readFileSync(p, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => RECORD_ID_IN_LINE_RE.test(l));
}

/**
 * INDEX.md lines of `root` and, when `root` is a task worktree, the lines of the main checkout's INDEX.md about records
 * the copy's one lacks (one line per id): an analysis closed after the worktree was made is listed only there.
 */
export function indexLinesWithMain(root: string): string[] {
  const own = readIndexLines(root);
  const main = mainCheckoutOf(root);
  if (main === root) return own;
  const ids = new Set(own.map((l) => RECORD_ID_IN_LINE_RE.exec(l)?.[0]));
  return [...own, ...readIndexLines(main).filter((l) => !ids.has(RECORD_ID_IN_LINE_RE.exec(l)?.[0]))];
}

/** Claude Code's own system prompt is replaced: the run answers from the user message alone. */
export const LINK_SYSTEM_PROMPT =
  'You answer with JSON only, following the given schema. Everything you need is in the user message; you have no files and no tools.';

/**
 * Flags and env of the `claude -p` run of `qed link`. With access to the repo the model went reading cards, records and
 * SPEC: 7–9 rounds of thinking, 2–4 min, past `ai.link_timeout_sec`. So it gets no tools, no MCP servers, no skills,
 * none of the user's CLAUDE.md / auto memory / output style / hooks (env + `--settings`; not `--setting-sources`,
 * which shows a one-time question that writes into ~/.claude.json), and leaves no transcript in ~/.claude/projects.
 *
 * Model and effort: the board's choice (settings window) — a model of Claude Code, or a profile / a provider's model
 * (T-211, `boardHeadless`) —, else config.yaml (`linkAi`); '' = none set. The effort goes in `CLAUDE_CODE_EFFORT_LEVEL`
 * as well as `--effort`: Claude Code ranks the variable above the flag — checked
 * on 2.1.309: the variable max with `--effort medium` → the run thinks on max.
 */
export function linkArgs(ai: QedConfig['ai'], board: LinkChoice = NOT_CHOSEN, launcher?: ModelLauncher): BoardRun {
  return boardHeadless({ schema: LINK_SCHEMA, system: LINK_SYSTEM_PROMPT, own: linkAi(ai), board, launcher });
}

/** Claude Code refusing the model (2.1.309: «There's an issue with the selected model (X). It may not exist…»). */
const MODEL_REFUSED_RE = /issue with the selected model/i;

// ---------- validation ----------------------------------------------------------------------------

function strArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').map((x) => x.trim()).filter(Boolean) : [];
}

/** Reasons of the answer: object id → text (an array of {id|task, reason} is tolerated). */
function rawReasons(v: unknown): Map<string, unknown> {
  const out = new Map<string, unknown>();
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    for (const [k, text] of Object.entries(v as Record<string, unknown>)) if (k.trim()) out.set(k.trim(), text);
  } else if (Array.isArray(v)) {
    for (const item of v) {
      if (!item || typeof item !== 'object') continue;
      const o = item as Record<string, unknown>;
      const k = typeof o.id === 'string' ? o.id.trim() : typeof o.task === 'string' ? o.task.trim() : '';
      if (k && !out.has(k)) out.set(k, o.reason);
    }
  }
  return out;
}

export interface Applied {
  outcome: LinkOutcome;
  title: string;
  /** the kind the answer gives; null — none, or not one of TASK_KINDS: the card keeps its kind */
  kind: TaskKind | null;
}

export function applyResponse(t: Task, tasks: Task[], records: DecisionRecord[], raw: unknown): Applied {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new LinkError('ответ модели — не объект JSON');
  const r = raw as Record<string, unknown>;
  const warnings: string[] = [];
  const byId = new Map(tasks.map((x) => [x.id, x]));
  const known = (id: string) => byId.has(id);
  const ref = (id: string) => taskRef(id, byId.get(id)?.title);
  /** an id the model made up goes into a warning as one short line */
  const shown = (id: string) => shorten(id, 40);
  const recordById = new Map(records.map((x) => [x.id, x]));
  const recordRef = (id: string) => taskRef(id, recordById.get(id)?.title);
  const relink = t.linked; // повторный поиск: ответ ИИ заменяет старые связи; первый: дополняет заданные руками
  const { parent: P, depends_on: D, related: R, builds_on: B } = RELATION_LABEL;
  const SELF = 'это сама задача, связь отброшена';
  const MISSING = 'такой задачи нет, связь отброшена';
  const CYCLE = 'получился бы цикл, связь отброшена';

  // kind: one of TASK_KINDS, else the card keeps its own
  const kindRaw = typeof r.kind === 'string' ? r.kind.trim().toLowerCase() : '';
  const aiKind: TaskKind | null = isTaskKind(kindRaw) ? kindRaw : null;

  // An analysis holds no task back (SPEC §«Карточка задачи»): «входит в» / «зависит от» an analysis from the answer becomes
  // «связана с» — its record is what a task builds on. Links a person gave before the first search stay as they are.
  const isAnalysis = (id: string) => byId.get(id)?.kind === 'analysis';
  const toRelated = new Map<string, Array<'parent' | 'depends_on'>>();
  const moveToRelated = (id: string, kind: 'parent' | 'depends_on') => toRelated.set(id, [...(toRelated.get(id) ?? []), kind]);

  // parent
  let parent: string | null = typeof r.parent === 'string' && r.parent.trim() ? r.parent.trim() : null;
  if (parent === t.id) {
    warnings.push(`${P} ${parent} — ${SELF}`);
    parent = null;
  } else if (parent && !known(parent)) {
    warnings.push(`${P} ${shown(parent)} — ${MISSING}`);
    parent = null;
  } else if (parent && isAnalysis(parent)) {
    moveToRelated(parent, 'parent');
    parent = null;
  } else if (parent) {
    // T.parent = P closes a loop iff T is reachable from P along existing parent links
    const parentEdges = (id: string): string[] => {
      const p = id === t.id ? null : byId.get(id)?.parent ?? null;
      return p ? [p] : [];
    };
    if (reaches(parentEdges, parent, t.id)) {
      warnings.push(`${P} ${ref(parent)} — ${CYCLE}`);
      parent = null;
    }
  }
  if (!relink && t.parent) parent = t.parent;

  // depends_on
  const dependsEdges = (id: string) => (id === t.id ? [] : byId.get(id)?.depends_on ?? []);
  const depends: string[] = [];
  for (const d of uniq(strArray(r.depends_on))) {
    if (d === t.id) warnings.push(`${D} ${d} — ${SELF}`);
    else if (!known(d)) warnings.push(`${D} ${shown(d)} — ${MISSING}`);
    else if (isAnalysis(d)) moveToRelated(d, 'depends_on');
    else if (reaches(dependsEdges, d, t.id)) warnings.push(`${D} ${ref(d)} — ${CYCLE}`);
    else depends.push(d);
  }
  const depends_on = relink ? depends : uniq([...t.depends_on, ...depends]);

  // related: the ones a person gave (first search), the analyses moved here, then the answer's own — but not the parent
  // or a dependency once more (T-062: such doubles took a place of the three)
  const related: string[] = [];
  for (const d of uniq(strArray(r.related))) {
    if (d === t.id) warnings.push(`${R} ${d} — ${SELF}`);
    else if (!known(d)) warnings.push(`${R} ${shown(d)} — ${MISSING}`);
    else if (d !== parent && !depends_on.includes(d)) related.push(d);
  }
  // an analysis a person already made the parent or a dependency keeps that link — nothing to move
  const moved = [...toRelated.keys()].filter((id) => id !== parent && !depends_on.includes(id));
  // a task the card was made «связана с» (`qed new --related`) that the answer made its parent or a dependency is that
  // link alone (T-244: 17 cards had both — the skills make tasks with --related)
  const relatedAll = uniq([...(relink ? [] : t.related), ...moved, ...related]).filter((id) => id !== parent && !depends_on.includes(id));
  const relatedKept = relatedAll.slice(0, LIMITS.maxRelated);
  for (const id of moved) {
    const kinds = (['parent', 'depends_on'] as const).filter((k) => toRelated.get(id)!.includes(k)).map((k) => RELATION_LABEL[k]);
    const what = relatedKept.includes(id) ? `связь заменена на «${R}»` : 'связь отброшена';
    warnings.push(`${kinds.join(' и ')} ${ref(id)} — это ${TASK_KIND_LABEL.analysis}, ${what}`);
  }
  if (relatedAll.slice(LIMITS.maxRelated).some((id) => !moved.includes(id))) warnings.push(`связанных задач больше ${LIMITS.maxRelated} — лишние отброшены`);

  // tags
  const aiTags = uniq(strArray(r.tags).map((x) => oneLine(x).toLowerCase().slice(0, 32)));
  const tagsAll = relink ? aiTags : uniq([...t.tags, ...aiTags]);
  if (tagsAll.length > MAX_TAGS) warnings.push(`тегов больше ${MAX_TAGS} — лишние отброшены`);

  /** Reason as the board shows it: one line, no closing period, ≤ max (cut by word + «…», with a warning). */
  const reasonText = (v: unknown, max: number, what: string): string => {
    const s = plainText(v);
    if (s.length <= max) return s;
    warnings.push(`${what} длиннее ${max} символов — обрезана`);
    return shorten(s, max);
  };

  // reasons: one per linked id; a first linking keeps the card's reasons for the links it keeps
  const answered = rawReasons(r.reasons);
  const kept: Record<string, string> = relink ? {} : t.link_reasons ?? {};
  const reasons: Record<string, string> = {};
  for (const id of uniq([...(parent ? [parent] : []), ...depends_on, ...relatedKept])) {
    const text = answered.has(id) ? reasonText(answered.get(id), LIMITS.reasonChars, `причина для ${id}`) : '';
    const before = Object.hasOwn(kept, id) ? kept[id] : '';
    if (text || before) reasons[id] = text || before;
  }

  // conflicts
  const conflicts: LinkConflict[] = [];
  if (Array.isArray(r.conflicts)) {
    for (const item of r.conflicts) {
      if (!item || typeof item !== 'object') continue;
      const o = item as Record<string, unknown>;
      const decision = typeof o.decision === 'string' ? o.decision.trim() : '';
      if (!decision || conflicts.some((c) => c.decision === decision)) continue;
      const rec = recordById.get(decision);
      if (!rec) {
        warnings.push(`${RELATION_LABEL.conflict} ${shown(decision)} — такой записи нет, отброшено`);
        continue;
      }
      const reason = reasonText(o.reason, LIMITS.conflictReasonChars, `причина противоречия ${decision}`);
      // the point the task disputes: its basis marks the conflict on the board (T-177); 0 or none — no mark
      const n = typeof o.point === 'number' ? Math.trunc(o.point) : typeof o.point === 'string' ? Number.parseInt(o.point, 10) || 0 : 0;
      const points = basisIn(rec.body);
      const p = n >= 1 && n <= points.length ? points[n - 1] : undefined;
      if (n && !p) warnings.push(`${RELATION_LABEL.conflict} ${recordRef(decision)} — у записи нет строки основы ${n}, противоречие без основы`);
      conflicts.push({
        decision,
        reason,
        ...(p
          ? { point: shorten(p.text, LIMITS.basisPointChars), basis: p.kind, ...(p.source ? { source: shorten(p.source, LIMITS.basisPointChars) } : {}) }
          : {}),
      });
    }
  }

  // builds_on: standing records of other tasks; a replaced one gives way to the record that replaced it
  const buildsOn: BuildsOn[] = [];
  let overCap = false;
  for (const item of Array.isArray(r.builds_on) ? r.builds_on : []) {
    const o = item && typeof item === 'object' && !Array.isArray(item) ? (item as Record<string, unknown>) : null;
    const asked = o && typeof o.decision === 'string' ? o.decision.trim() : typeof item === 'string' ? item.trim() : '';
    if (!asked) continue;
    let rec = recordById.get(asked);
    if (!rec) {
      warnings.push(`${B} ${shown(asked)} — такой записи нет, отброшено`);
      continue;
    }
    if (rec.status === 'rejected') {
      warnings.push(`${B} ${recordRef(rec.id)} — запись отклонена, отброшено`);
      continue;
    }
    if (rec.status === 'draft') {
      warnings.push(`${B} ${recordRef(rec.id)} — черновик, отброшено`);
      continue;
    }
    if (isReplaced(records, rec)) {
      const next = latestSuccessor(records, rec.id);
      if (!next) {
        warnings.push(`${B} ${recordRef(rec.id)} — запись заменена, а действующей замены нет, отброшено`);
        continue;
      }
      warnings.push(`${B} ${recordRef(rec.id)} — запись заменена, взята ${recordRef(next.id)}`);
      rec = next;
    }
    const id = rec.id;
    if (rec.task === t.id) {
      warnings.push(`${B} ${recordRef(id)} — это запись самой задачи, отброшено`);
      continue;
    }
    if (conflicts.some((c) => c.decision === id)) {
      warnings.push(`${B} ${recordRef(id)} — она же в противоречиях, отброшено`);
      continue;
    }
    if (buildsOn.some((b) => b.decision === id)) continue;
    if (buildsOn.length >= LIMITS.maxBuildsOn) {
      overCap = true;
      continue;
    }
    buildsOn.push({ decision: id, reason: reasonText(o?.reason, LIMITS.reasonChars, `причина для ${id}`) });
  }
  if (overCap) warnings.push(`записей, на которые задача опирается, больше ${LIMITS.maxBuildsOn} — лишние отброшены`);

  return {
    title: plainText(r.title),
    kind: aiKind,
    outcome: {
      task: t.id,
      title: t.title,
      // what linkTask writes, unless the card changes under the run: a kind a person chose stays
      kind: t.kind_manual ? taskKind(t) : aiKind ?? taskKind(t),
      parent,
      depends_on,
      related: relatedKept,
      tags: tagsAll.slice(0, MAX_TAGS),
      reasons,
      conflicts,
      settled: {},
      builds_on: buildsOn,
      // picked by linkTask from the lines it showed (`pickOutside`)
      outside: [],
      warnings,
    },
  };
}

/** What `qed new` drops from the end of a title (core `titleFromText`): «,.;:—–-» and spaces. */
const TITLE_TAIL_RE = /[\s,.;:—–-]+$/u;

/**
 * True when `title` is what `qed new` derives from the first line of «Задача» (core `titleFromText`: always a prefix
 * of the trimmed line, compared as is — no whitespace folding): the whole line without its closing marks, or a cut of
 * a line over the limit, made in the second half of the limit (cards made before 21.10.2026 were cut at 80 likewise).
 */
function derivedTitle(title: string, firstLine: string): boolean {
  const line = firstLine.trim();
  const cur = title.trim();
  if (!line || !cur) return false;
  if (line.startsWith(cur) && /^[\s,.;:—–-]*$/u.test(line.slice(cur.length))) return true;
  // a «…» some tool put after a cut is not in the line
  const stem = cur.replace(/(?:…|\.\.\.)$/u, '').replace(TITLE_TAIL_RE, '');
  return line.length > LIMITS.titleChars && stem.length >= LIMITS.titleChars / 3 && line.startsWith(stem);
}

/**
 * The AI title (non-empty, ≤ LIMITS.titleChars) replaces a title derived from the first line of the text —
 * the whole line or `qed new`'s cut of it. A title set by hand stays. «The first line» as `titleFromText` takes it:
 * the first non-empty line of «Задача» as written — a `###` header or an HTML comment too.
 */
export function pickTitle(t: Task, aiTitle: string): string {
  const ai = oneLine(aiTitle);
  if (!ai || ai === t.title || ai.length > LIMITS.titleChars) return t.title;
  const first = (sectionText(t.body, 'Задача') ?? '').split('\n').map((l) => l.trim()).find(Boolean) ?? '';
  return derivedTitle(t.title, first) ? ai : t.title;
}

/**
 * The outcome's conflicts without the records it builds on (T-244): a card the person tied to a record by `qed use`
 * builds on it, a conflict with it would tell the session to dispute what it stands on. Each dropped one — a warning.
 */
export function dropBuiltOnConflicts(o: Pick<LinkOutcome, 'conflicts' | 'builds_on' | 'warnings'>, records: readonly DecisionRecord[]): LinkConflict[] {
  const built = new Set(o.builds_on.map((b) => b.decision));
  return o.conflicts.filter((c) => {
    if (!built.has(c.decision)) return true;
    o.warnings.push(`${RELATION_LABEL.conflict} ${taskRef(c.decision, records.find((r) => r.id === c.decision)?.title)} — задача на неё опирается, отброшено`);
    return false;
  });
}

/** Content of «## Связи» for the outcome, without hand-written lines (SPEC §«Карточка задачи»). */
export function linksSection(o: LinkOutcome, titleOf: TitleOf): string {
  return renderLinksSection(o, titleOf);
}

// ---------- main ------------------------------------------------------------------------------------

export function linkTask(root: string, id: string, opts: LinkOptions = {}): LinkOutcome {
  if (!taskExists(root, id)) throw new LinkError(`задача ${id} не найдена`);
  const t = readTask(root, id);
  const config = loadConfig(root);
  const { tasks } = listTasksSafe(root);
  // in a task worktree the main checkout's records count too: an analysis closed there after the copy was made
  const { records } = listRecordsWithMain(root);
  const outsideLines = readOutsideLines(root);
  const prompt = buildLinkPrompt(t, tasks, records, indexLinesWithMain(root), outsideLines);
  const b = linkArgs(config.ai, opts.board ?? readSettings(), opts.launcher);
  const { model, name, warning } = b;
  const timeoutMs = Math.max(1, config.ai.link_timeout_sec) * 1000;
  // who answers (T-243): the agent the board gives the work to — its name in every refusal
  const who = AGENT_WHO[b.agent];

  const fail = (why: string): never => {
    writeTask(root, { ...readTask(root, id), linked: false });
    throw new LinkError(`поиск связей для ${taskRef(id, t.title)}: ${why}`);
  };

  const { r, parsed } = runBoard(b, { cwd: root, timeoutMs, prompt }, { runner: opts.runner, codexRunner: opts.codexRunner, agyRunner: opts.agyRunner });
  if (r.timedOut) return fail(`${who} не ответил за ${config.ai.link_timeout_sec} с (предел ожидания — ai.link_timeout_sec в config.yaml)`);
  if (r.spawnError) return fail(`${who} не запустился: ${spawnErrorText(r.spawnError, b.agent)} — проверь, что ${AGENT_LABEL[b.agent]} установлен`);
  const said = (s: string) => oneLine(s).slice(0, 200);
  // only on a failed run: with --json-schema `result` carries the answer, which may quote any text of the task
  const failed = r.code !== 0 || !!parsed?.isError;
  const refused = b.agent === 'codex' ? CODEX_MODEL_REFUSED_RE : b.agent === 'antigravity' ? AGY_MODEL_REFUSED_RE : MODEL_REFUSED_RE;
  if (failed && model && refused.test(parsed?.text ?? '')) return fail(`${AGENT_LABEL[b.agent]} не принял модель ${name} → выбери другую в окне «Настройки» доски`);
  if (r.code !== 0) return fail(`${who} вышел с кодом ${r.code}${parsed?.text ? `: ${said(parsed.text)}` : r.stderr.trim() ? `: ${said(r.stderr)}` : ''}`);
  if (!parsed) return fail(`ответ ${who} не JSON: ${said(b.agent === 'claude' ? r.stdout : r.stderr).slice(0, 120) || '(пусто)'}`);
  if (parsed.isError) return fail(`${who} вернул ошибку: ${said(parsed.text)}`);
  if (parsed.structured == null) return fail(`в ответе ${who} нет JSON по схеме связей`);

  let applied: Applied;
  try {
    applied = applyResponse(t, tasks, records, parsed.structured);
  } catch (e) {
    return fail((e as Error).message);
  }
  const o = applied.outcome;
  // the board's profile could not run: the search went on config.yaml's model — the card and the board say why
  if (warning) o.warnings.push(warning);
  const outside = pickOutside(parsed.structured, outsideLines);
  o.outside = outside.picks;
  o.warnings.push(...outside.warnings);
  // The claude run takes up to minutes; `qed start`/hooks/`qed kind`/`qed use` may have changed the card meanwhile.
  // Re-read and patch only the link fields (no lost update).
  const fresh = readTask(root, id);
  // The text itself changed (`qed edit`, `qed describe`): the answer was for the old one — its title and links would
  // land on the new text, and a card that looks linked is never searched again. Nothing is written: the card may
  // already hold a newer search (the one that came with the edit) — `fail` would mark it unlinked over that.
  if (taskText(fresh) !== taskText(t)) throw new LinkError(`поиск связей для ${taskRef(id, t.title)}: текст задачи изменился, пока искались связи — ответ по прежнему тексту отброшен (повторить — qed link ${id})`);
  const title = pickTitle(fresh, applied.title);
  // a kind a person chose stays; else the answer's, and without one the card's
  o.kind = fresh.kind_manual ? taskKind(fresh) : applied.kind ?? taskKind(fresh);
  // a first search keeps every entry the card had (`qed use` before it), a repeated one only those added by hand
  o.builds_on = mergeBuildsOn(t.linked ? fresh.builds_on?.filter((b) => b.manual) : fresh.builds_on, o.builds_on);
  // a record the card builds on by a person's word (`qed use`) is no conflict of it (T-244: 5 cards had one record in
  // both); the answer's own footings never are — `applyResponse` drops those
  o.conflicts = dropBuiltOnConflicts(o, records);
  // a conflict with a record a record the task builds on has replaced or revised is settled — told, not raised (T-177)
  o.settled = conflictsSettled({ link_conflicts: o.conflicts, builds_on: o.builds_on }, records);
  // a dependency put on the card under the run (`qed start --base`, T-207: the task began on that task's branch) stays —
  // the answer never saw it
  const added = fresh.depends_on.filter((d) => !t.depends_on.includes(d) && !o.depends_on.includes(d) && d !== o.parent && d !== id);
  if (added.length) {
    o.depends_on = [...o.depends_on, ...added];
    o.related = o.related.filter((r) => !added.includes(r));
  }
  const titleOf = withMainTitles(root, titleLookup(tasks, records));
  writeTask(root, {
    ...fresh,
    title,
    kind: o.kind === 'analysis' ? 'analysis' : undefined,
    parent: o.parent,
    depends_on: o.depends_on,
    related: o.related,
    tags: o.tags,
    linked: true,
    // the answer replaces the reasons of the previous run (empty ones are not written)
    link_reasons: Object.keys(o.reasons).length ? o.reasons : undefined,
    link_conflicts: o.conflicts.length ? o.conflicts : undefined,
    builds_on: o.builds_on.length ? o.builds_on : undefined,
    // «Связи» from the outcome; lines a person wrote there stay after the generated ones; the picked lines of work
    // outside tasks — into «Заметки», once
    body: withOutsideNotes(bodyWithLinkView(fresh.body, o, titleOf), o.outside),
  });
  o.title = title;
  return o;
}

/** Human output of `qed link`: the main fact first, the kind when it is an analysis, a line per link (as in «Связи»), tags, warnings. */
export function renderLink(o: LinkOutcome, titleOf: TitleOf = noTitles): string[] {
  const links = linkLines(o, titleOf);
  const lines = [`${taskRef(o.task, o.title)}: ${links.length ? 'связи записаны' : 'связей не нашлось'}`];
  if (o.kind === 'analysis') lines.push(`${TASK_FIELD_LABEL.kind}: ${TASK_KIND_LABEL.analysis}`);
  lines.push(...links);
  // an outcome from before T-176 (a test, the JSON of an older qed) has no list
  for (const p of o.outside ?? []) lines.push(`из памяти проекта в заметки: ${p.line}${p.reason ? ` — ${p.reason}` : ''}`);
  if (o.tags.length) lines.push(`${TASK_FIELD_LABEL.tags}: ${o.tags.join(', ')}`);
  for (const w of o.warnings) lines.push(`предупреждение: ${w}`);
  return lines;
}

export async function linkCommand(program: Command, id: string, opts: { json?: boolean }): Promise<void> {
  const { ValidationFailure } = await import('../cli.js');
  const root = taskRootFor(rootFrom(program), id);
  // the card in git at once in the main checkout, links found or not (T-204): an uncommitted one would hold a branch that touches it
  const { commitTaskCard } = await import('../shared/mainlock.js');
  const commitCard = () => commitTaskCard(root, id, taskExists(root, id) ? readTask(root, id).title : undefined, 'связи');
  try {
    const o = linkTask(root, id);
    commitCard();
    if (opts.json) {
      process.stdout.write(JSON.stringify({ ok: true, ...o }) + '\n');
      return;
    }
    const titleOf = withMainTitles(root, titleLookup(listTasksSafe(root).tasks, listRecordsWithMain(root).records));
    process.stdout.write(renderLink(o, titleOf).join('\n') + '\n');
  } catch (e) {
    if (!(e instanceof LinkError)) throw e;
    commitCard();
    if (opts.json) {
      process.stdout.write(JSON.stringify({ ok: false, task: id, error: e.message }) + '\n');
      throw new ValidationFailure([]);
    }
    throw new ValidationFailure([e.message]);
  }
}
