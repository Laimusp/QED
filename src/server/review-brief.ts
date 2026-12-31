/**
 * Clean blind brief builder for live-subagent «Ревью» (T-395).
 * Reads the task's diff directly from its git checkout (worktree, branch or main checkout with task-start baseline)
 * without copying the repository into `%TEMP%`. For analysis tasks (`kind === 'analysis'`), reads `.qed/analysis/T-NNN.md`.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { HelperId, Task, TaskKind } from '../shared/api.js';
import { currentBranch, currentTree, git, headHash, mergeBase } from '../shared/git.js';
import { HELPER_LABEL, shorten, taskRef } from '../shared/labels.js';
import { findSection, nowIso, parseSections } from '../shared/schema.js';
import { mainCheckoutOf, readRecord, readTaskStart, recordExists, taskCodeOf, taskRootFor } from '../shared/store.js';

/** Maximum inline diff or analysis text embedded directly in the reviewer prompt (~150 KB). */
export const DIFF_INLINE_MAX = 150_000;
/** Maximum characters of one reviewer's reply embedded into the parent's `/qed-review` prompt. */
export const REVIEW_REPLY_MAX = 40_000;

/** Files excluded from the review diff (QED metadata, lock files, build artefacts). */
export const DIFF_EXCLUDE = [
  '.qed',
  '.qed/**',
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'Cargo.lock',
  'poetry.lock',
  'composer.lock',
  'Gemfile.lock',
  'go.sum',
  'dist/**',
  '*.min.js',
  '*.min.css',
  '*.map',
] as const;

const EXCLUDE_SPECS = DIFF_EXCLUDE.map((p) => `:(exclude)${p}`);

export interface ReviewDiff {
  cwd: string;
  base: string | null;
  /** Exact git tree/commit ref actually diffed so staleness checks compare the identical reviewed snapshot (T-429). */
  treeHash?: string;
  stat: string;
  diff: string;
  truncated: boolean;
  empty: boolean;
}

export interface ReviewBrief {
  prompt: string;
  cwd: string;
  empty: boolean;
  kind: TaskKind;
  emptyReason?: string;
  /** Git tree hash of the reviewed checkout (code tasks) or sha256 of `.qed/analysis/T-NNN.md` (analysis tasks). */
  treeHash?: string;
  analysisHash?: string;
}

export type ReviewVerdict = 'clean' | 'findings' | 'incomplete' | 'failed' | 'stopped';

export interface ReviewOutcomeSummary {
  task: string;
  at: string;
  verdict: ReviewVerdict;
  reason: string;
  treeHash?: string;
  analysisHash?: string;
  agents: HelperId[];
  answered: HelperId[];
  failed: Array<{ agent: HelperId; reason: string }>;
  results: ReviewChildResult[];
}

export interface ReviewChildResult {
  agent: HelperId;
  sessionId?: string;
  model?: string;
  status: 'done' | 'failed' | 'stopped' | 'interrupted' | 'skipped';
  result?: string;
  error?: string;
}

function sectionText(body: string, title: string): string {
  const sec = findSection(parseSections(body), title);
  return sec ? sec.content.trim() : '';
}

function defaultMainRef(mainRoot: string): string {
  const b = currentBranch(mainRoot);
  if (b) return b;
  const h = headHash(mainRoot);
  return h ?? 'HEAD';
}

/** Resolves the working directory and git ref representing the task's current code snapshot (shared by diff & staleness). */
function currentReviewTarget(
  mainRoot: string,
  taskId: string,
  cwdOverride?: string,
): { main: string; code: ReturnType<typeof taskCodeOf>; cwd: string; rightRef: string } {
  const main = mainCheckoutOf(mainRoot);
  const code = taskCodeOf(main, taskId);
  const cwd =
    cwdOverride && fs.existsSync(cwdOverride)
      ? cwdOverride
      : code.kind === 'worktree'
        ? code.dir
        : main;
  const rightRef = code.kind === 'branch' ? code.tip : currentTree(cwd);
  return { main, code, cwd, rightRef };
}

/**
 * Computes the complete diff of a code task (committed + uncommitted + untracked, minus `DIFF_EXCLUDE`)
 * without copying the repository or mutating the working checkout's git index.
 */
export function collectReviewDiff(mainRoot: string, taskId: string, cwdOverride?: string): ReviewDiff {
  const { main, code, cwd, rightRef } = currentReviewTarget(mainRoot, taskId, cwdOverride);

  let base: string | null = null;
  if (code.kind === 'worktree') {
    const mainRef = defaultMainRef(main);
    base = mergeBase(cwd, mainRef, 'HEAD') ?? headHash(cwd);
  } else if (code.kind === 'branch') {
    const mainRef = defaultMainRef(main);
    base = mergeBase(main, mainRef, code.branch) ?? code.tip;
  } else {
    const started = readTaskStart(main, taskId);
    base = started?.tree ?? started?.head ?? headHash(cwd);
  }

  if (!base || !rightRef) {
    return { cwd, base: null, stat: '', diff: '', truncated: false, empty: true };
  }

  const statRes = git(['diff', '--stat', base, rightRef, '--', '.', ...EXCLUDE_SPECS], cwd);
  const stat = statRes.code === 0 ? statRes.stdout.trim() : '';
  if (!stat) {
    return { cwd, base, treeHash: rightRef, stat: '', diff: '', truncated: false, empty: true };
  }

  const diffRes = git(['diff', '--no-color', base, rightRef, '--', '.', ...EXCLUDE_SPECS], cwd);
  const full = diffRes.code === 0 ? diffRes.stdout : '';
  if (!full.trim()) {
    return { cwd, base, treeHash: rightRef, stat, diff: '', truncated: false, empty: true };
  }
  const truncated = full.length > DIFF_INLINE_MAX;
  return {
    cwd,
    base,
    treeHash: rightRef,
    stat,
    diff: truncated ? '' : full,
    truncated,
    empty: false,
  };
}

/** Loads short summaries of decision records referenced in `task.builds_on`. */
function buildsOnBlock(mainRoot: string, task: Task): string {
  const ids = task.builds_on ?? [];
  if (!ids.length) return '';
  const blocks: string[] = [];
  for (const item of ids) {
    const id = item.decision;
    if (!recordExists(mainRoot, id)) continue;
    try {
      const rec = readRecord(mainRoot, id);
      const decision = sectionText(rec.body, 'Решение');
      const head = `### ${rec.id} «${rec.title}» (${rec.status})`;
      blocks.push(decision ? `${head}\n${shorten(decision, 1500)}` : head);
    } catch {
      /* ignore unreadable record */
    }
  }
  return blocks.length ? `## Опоры (принятые решения)\n${blocks.join('\n\n')}` : '';
}

function analysisFileFor(mainRoot: string, taskId: string, cwdOverride?: string): { file: string; text: string } | null {
  const candidates = [
    ...(cwdOverride ? [path.join(cwdOverride, '.qed', 'analysis', `${taskId}.md`)] : []),
    path.join(taskRootFor(mainRoot, taskId), '.qed', 'analysis', `${taskId}.md`),
    path.join(mainCheckoutOf(mainRoot), '.qed', 'analysis', `${taskId}.md`),
  ];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    try {
      const text = fs.readFileSync(file, 'utf8').trim();
      if (text) return { file, text };
    } catch {
      /* try next */
    }
  }
  return null;
}

/**
 * Builds a clean, independent («blind») prompt for live read-only review subagents.
 * Reviewers do not see the parent's conversation history — only the task card, criteria,
 * `builds_on` decisions, and the current diff (or analysis write-up) in the workspace.
 */
export function buildReviewBrief(opts: { mainRoot: string; task: Task; cwdOverride?: string }): ReviewBrief {
  const { mainRoot, task, cwdOverride } = opts;
  const main = mainCheckoutOf(mainRoot);
  const titleLine = taskRef(task.id, task.title, 120);
  const goal = sectionText(task.body, 'Задача');
  const criteria = sectionText(task.body, 'Критерии готовности');
  const supports = buildsOnBlock(main, task);

  const cardParts: string[] = [`## Карточка ${titleLine}`];
  if (goal) cardParts.push(`### Задача\n${goal}`);
  if (criteria) cardParts.push(`### Критерии готовности\n${criteria}`);
  if (supports) cardParts.push(supports);

  if (task.kind === 'analysis') {
    const found = analysisFileFor(main, task.id, cwdOverride);
    const cwd = cwdOverride && fs.existsSync(cwdOverride) ? cwdOverride : taskRootFor(main, task.id);
    if (!found) {
      return {
        prompt: '',
        cwd,
        empty: true,
        kind: 'analysis',
        emptyReason: `у задачи-анализа ${task.id} ещё нет файла разбора .qed/analysis/${task.id}.md — нечего проверять`,
      };
    }
    const rel = path.relative(cwd, found.file).replace(/\\/g, '/');
    const inline = found.text.length <= DIFF_INLINE_MAX
      ? `## Файл разбора (${rel})\n${found.text}`
      : `## Файл разбора (${rel})\nФайл разбора большой (${Math.round(found.text.length / 1024)} КБ) — прочитай его целиком с диска: \`${rel}\`.`;

    const prompt = [
      `Ты независимый ревьюер задачи-анализа ${titleLine}.`,
      'Ты не участвовал в подготовке разбора и не знаешь историю обсуждения — проверяй выводы с чистого листа по фактам в репозитории.',
      '',
      '## Правила работы (только чтение)',
      '- Ничего не изменяй на диске, не создавай коммитов и не запускай команды с побочными эффектами.',
      '- Обязательно сверяй ключевые утверждения, пути, символы и допущения разбора с реальным кодом проекта.',
      '',
      ...cardParts,
      '',
      inline,
      '',
      '## Что проверить',
      '1. Фактические ошибки: неверные пути, имена функций, поведение кода, упущенные callers или edge cases.',
      '2. Непроверенные допущения, выданные за факты, и противоречия опорам или архитектуре проекта.',
      '3. Полноту покрытия критериев задачи, риски миграции и более простые альтернативы, если они упущены.',
      '',
      '## Формат ответа',
      '- Сначала выведи список находок, сгруппированный по серьёзности: **Блокирующие**, **Серьёзные**, **Мелкие**, **Придирки**.',
      '- Для каждой находки укажи точный `file:line` (в разборе и в коде), факт и конкретное последствие.',
      '- Если серьёзных проблем нет, явно напиши, что именно проверил по коду и почему выводы выдерживают проверку.',
      '- В самой последней строке ответа укажи итог строго в формате `VERDICT: CLEAN` (если блокирующих и серьёзных замечаний нет и проверка выполнена целиком) или `VERDICT: FINDINGS` (если есть замечания).',
    ].join('\n');

    const analysisHash = createHash('sha256').update(found.text, 'utf8').digest('hex');
    return { prompt, cwd, empty: false, kind: 'analysis', analysisHash };
  }

  const diff = collectReviewDiff(main, task.id, cwdOverride);
  if (diff.empty) {
    return {
      prompt: '',
      cwd: diff.cwd,
      empty: true,
      kind: 'task',
      emptyReason: `в задаче ${task.id} нет правок кода — нечего проверять`,
    };
  }
  const treeHash = diff.treeHash;

  const diffSection = diff.truncated
    ? [
        '## Изменённые файлы (git diff --stat)',
        '```',
        diff.stat,
        '```',
        `Полный diff больше ${Math.round(DIFF_INLINE_MAX / 1024)} КБ — изучай изменения напрямую в рабочей папке через \`git diff ${diff.base}\` и чтение затронутых файлов.`,
      ].join('\n')
    : [
        '## Изменённые файлы (git diff --stat)',
        '```',
        diff.stat,
        '```',
        '',
        '## Полный diff',
        '```diff',
        diff.diff.trimEnd(),
        '```',
      ].join('\n');

  const prompt = [
    `Ты независимый код-ревьюер задачи ${titleLine}.`,
    'Ты не участвовал в написании этого кода и не знаешь историю обсуждения — опирайся только на карточку, критерии, опоры и реальный код в репозитории.',
    '',
    '## Правила работы (только чтение)',
    '- Ничего не изменяй на диске, не правь файлы и не запускай команды с побочными эффектами.',
    '- Можешь свободно читать любые файлы в репозитории (callers, типы, тесты, конфиги), чтобы проверять контекст правок.',
    '',
    ...cardParts,
    '',
    diffSection,
    '',
    '## Чек-лист независимой проверки',
    '1. Корректность логики, граничные случаи, гонки, утечки ресурсов/таймеров, обработка ошибок.',
    '2. Соответствие каждому критерию готовности и принятым опорам; ничего ли не забыто.',
    '3. Безопасность, утечки личных данных/секретов, границы модулей, кроссплатформенность (Windows/POSIX).',
    '4. Обратная совместимость старых настроек/данных, мёртвый код, недостающие или слабые тесты.',
    '',
    '## Формат ответа',
    '- Выведи находки по серьёзности: **Блокирующие**, **Серьёзные**, **Мелкие**, **Придирки**.',
    '- Для каждой находки укажи точный `file:line`, конкретный дефект, сценарий отказа и как исправить.',
    '- Не пересказывай diff и не хвали код. Если проблем не найдено — коротко перечисли, что именно проверил.',
    '- В самой последней строке ответа укажи итог строго в формате `VERDICT: CLEAN` (если блокирующих и серьёзных замечаний нет и проверка выполнена целиком) или `VERDICT: FINDINGS` (если есть замечания).',
  ].join('\n');

  return { prompt, cwd: diff.cwd, empty: false, kind: 'task', ...(treeHash ? { treeHash } : {}) };
}

const EMPTY_RESULT_SENTINEL_RE = /^(?:\(пустой ответ\)|ошибка\s+(?:antigravity|codex|claude)|failed to construct executor\b)/iu;
const VERDICT_LINE_RE = /^\s*(?:[-*•]\s*)?(?:\*\*|`)?VERDICT\s*:\s*(CLEAN|FINDINGS|BLOCKED|FAIL|ISSUES)(?:\*\*|`)?\s*$/iu;
const SEVERITY_TAG_RE = /\[(blocker|major)\]/iu;
const NO_ISSUES_LINE_RE =
  /^(?:[-*•]\s*)?(?:нет|не\s+найден[оаы]?|отсутству[\p{L}\p{N}_]*|не\s+обнаружен[оаы]?|пусто|none|n\/a|—|-|0)\.?$/iu;
const BLOCKING_HEADING_RE = /^(?:блокирующие|серь[её]зные|критич[\p{L}\p{N}_]*|blockers?|major|critical)(?![\p{L}\p{N}_])/iu;
const NON_BLOCKING_HEADING_RE =
  /^(?:мелкие|придирки|minor|nits?|вне\s+scope|что\s+проверен|проверено|итог|verdict)(?![\p{L}\p{N}_])/iu;

/**
 * Inspects markdown sections labelled Блокирующие / Серьёзные (or Blockers / Major):
 * returns true if any such section contains a non-empty finding line (not "нет" / "не найдено" / "—").
 */
function hasSubstantiveBlockingSection(text: string): boolean {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let active = false;
  for (const raw of lines) {
    const line = raw.trim();
    const atx = /^#{1,4}\s+(.+?)\s*$/u.exec(line);
    const bold = !atx ? /^\*\*([^*]+?)\*\*:?\s*(.*)$/u.exec(line) : null;
    if (atx || bold) {
      const title = (atx ? atx[1]! : bold![1]!).replace(/[*`:]/g, '').trim().toLowerCase();
      const rest = (bold ? bold[2]! : '').replace(/[*`]/g, '').trim();
      if (BLOCKING_HEADING_RE.test(title)) {
        if (rest) {
          if (!NO_ISSUES_LINE_RE.test(rest)) return true;
          active = false;
        } else {
          active = true;
        }
        continue;
      }
      if (NON_BLOCKING_HEADING_RE.test(title) || !!atx) {
        active = false;
        continue;
      }
    }
    if (!active || !line) continue;
    if (/^VERDICT\s*:/iu.test(line) || VERDICT_LINE_RE.test(line)) {
      active = false;
      continue;
    }
    if (NO_ISSUES_LINE_RE.test(line)) {
      active = false;
      continue;
    }
    return true;
  }
  return false;
}

/**
 * Extracts all standalone `VERDICT: ...` lines and verifies whether there is a single unambiguous verdict
 * sitting on the final substantive line of the reply (fail-closed against conflicting or missing verdicts).
 */
function extractFinalVerdict(text: string): { kind: 'single'; value: string; isLast: boolean } | { kind: 'none' } | { kind: 'conflict'; values: string[] } {
  const lines = text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !/^[-_*]{3,}$/.test(l) && l !== '```');
  const matches: Array<{ value: string; index: number }> = [];
  for (let i = 0; i < lines.length; i++) {
    const m = VERDICT_LINE_RE.exec(lines[i]!);
    if (m) matches.push({ value: m[1]!.toUpperCase(), index: i });
  }
  if (!matches.length) return { kind: 'none' };
  const distinct = [...new Set(matches.map((m) => m.value))];
  if (distinct.length > 1) return { kind: 'conflict', values: distinct };
  const last = matches[matches.length - 1]!;
  return { kind: 'single', value: last.value, isLast: last.index === lines.length - 1 };
}

/**
 * Fail-closed classification of live reviewer replies (T-429):
 * - Empty or sentinel-error replies on `status === 'done'` are converted to `failed` (never treated as a clean review).
 * - Missing, stopped, skipped, or failed reviewers yield `incomplete` / `failed` / `stopped` (never `clean`).
 * - Any blocking/major finding yields `findings`; missing, conflicting, or non-trailing `VERDICT: CLEAN` yields `incomplete`.
 */
export function classifyReviewVerdict(
  task: Pick<Task, 'id'>,
  results: readonly ReviewChildResult[],
  snapshot?: { treeHash?: string; analysisHash?: string },
): ReviewOutcomeSummary {
  const normalized: ReviewChildResult[] = results.map((r) => {
    if (r.status === 'done') {
      const text = (r.result ?? '').trim();
      if (!text || EMPTY_RESULT_SENTINEL_RE.test(text)) {
        return {
          ...r,
          status: 'failed',
          result: undefined,
          error: text ? `проверяющий вернул ошибку вместо разбора: ${shorten(text, 140)}` : 'проверяющий вернул пустой ответ — нельзя считать чистым ревью',
        };
      }
    }
    return { ...r };
  });

  const agents = normalized.map((r) => r.agent);
  const answered = normalized.filter((r) => r.status === 'done' && !!r.result?.trim());
  const failedEntries = normalized
    .filter((r) => r.status !== 'done')
    .map((r) => ({
      agent: r.agent,
      reason: r.error?.trim() || CHILD_STATUS_LABEL[r.status],
    }));

  const base = {
    task: task.id,
    at: nowIso(),
    ...(snapshot?.treeHash ? { treeHash: snapshot.treeHash } : {}),
    ...(snapshot?.analysisHash ? { analysisHash: snapshot.analysisHash } : {}),
    agents,
    answered: answered.map((r) => r.agent),
    failed: failedEntries,
    results: normalized,
  };

  if (normalized.length > 0 && normalized.every((r) => r.status === 'stopped' || r.status === 'interrupted')) {
    return { ...base, verdict: 'stopped', reason: 'ревью остановлено до получения ответов' };
  }
  if (!answered.length) {
    const why = failedEntries.map((f) => `${HELPER_LABEL[f.agent]}: ${f.reason}`).join('; ') || 'ответов нет';
    return { ...base, verdict: 'failed', reason: `ни один проверяющий не дал ответа (${why})` };
  }
  if (failedEntries.length > 0) {
    const why = failedEntries.map((f) => `${HELPER_LABEL[f.agent]}: ${f.reason}`).join('; ');
    return { ...base, verdict: 'incomplete', reason: `часть проверяющих не ответила (${why})` };
  }

  let incompleteReason: string | null = null;
  for (const r of answered) {
    const text = r.result!.trim();
    const hasBlocking = SEVERITY_TAG_RE.test(text) || hasSubstantiveBlockingSection(text);
    if (hasBlocking) {
      return { ...base, verdict: 'findings', reason: `${HELPER_LABEL[r.agent]} нашёл блокирующие или серьёзные замечания` };
    }
    const verdict = extractFinalVerdict(text);
    if (verdict.kind === 'conflict') {
      incompleteReason ??= `${HELPER_LABEL[r.agent]} указал противоречивые VERDICT (${verdict.values.join(' / ')})`;
      continue;
    }
    if (verdict.kind === 'none') {
      incompleteReason ??= `${HELPER_LABEL[r.agent]} не указал итоговую строку VERDICT: CLEAN / FINDINGS`;
      continue;
    }
    if (verdict.value !== 'CLEAN') {
      return { ...base, verdict: 'findings', reason: `${HELPER_LABEL[r.agent]} указал VERDICT: ${verdict.value}` };
    }
    if (!verdict.isLast) {
      incompleteReason ??= `${HELPER_LABEL[r.agent]} указал VERDICT: CLEAN не в последней строке ответа`;
    }
  }

  if (incompleteReason) {
    return { ...base, verdict: 'incomplete', reason: incompleteReason };
  }

  return {
    ...base,
    verdict: 'clean',
    reason: `чистое ревью (${answered.map((r) => HELPER_LABEL[r.agent]).join(', ')})`,
  };
}

/**
 * Checks whether non-`.qed/` code or the analysis file changed since the snapshot recorded when a review ran.
 * Returns `true` when the review is stale (code changed after review), `false` when unchanged.
 */
export function isReviewStale(opts: {
  mainRoot: string;
  task: Pick<Task, 'id' | 'kind'>;
  cwdOverride?: string;
  treeHash?: string;
  analysisHash?: string;
}): boolean {
  if (opts.task.kind === 'analysis') {
    if (!opts.analysisHash) return true;
    const found = analysisFileFor(opts.mainRoot, opts.task.id, opts.cwdOverride);
    if (!found) return true;
    const cur = createHash('sha256').update(found.text, 'utf8').digest('hex');
    return cur !== opts.analysisHash;
  }
  if (!opts.treeHash) return true;
  const { cwd, rightRef } = currentReviewTarget(opts.mainRoot, opts.task.id, opts.cwdOverride);
  if (!rightRef) return true;
  if (rightRef === opts.treeHash) return false;
  const diffRes = git(['diff', '--stat', opts.treeHash, rightRef, '--', '.', ...EXCLUDE_SPECS], cwd);
  if (diffRes.code !== 0) return true;
  return diffRes.stdout.trim().length > 0;
}

const CHILD_STATUS_LABEL: Record<ReviewChildResult['status'], string> = {
  done: 'ответил',
  failed: 'не ответил',
  stopped: 'остановлен',
  interrupted: 'остановлен пользователем',
  skipped: 'пропущен',
};

/**
 * Builds the `/qed-review T-NNN` prompt delivered to the task's parent session after live review subagents settle.
 * Includes every reviewer's `session_id` so the parent agent can ask follow-ups via `send_to_agent`.
 */
export function buildReviewDelivery(task: Pick<Task, 'id' | 'title' | 'kind'>, results: readonly ReviewChildResult[]): string {
  const lines: string[] = [
    `/qed-review ${task.id}`,
    '',
    `Ревью задачи ${taskRef(task.id, task.title, 100)} завершили живые субагенты.`,
    'Разбери каждое замечание по правилам навыка `qed-review`:',
    '- Проверь каждое замечание по реальному коду (сомнение — баг реален; отклоняй только с доказательством из кода).',
    '- При необходимости уточни спорный пункт у конкретного проверяющего через `send_to_agent` по его `session_id`.',
    '- Упавшего или пропущенного проверяющего собой не заменяй — просто отметь в итоге.',
    '- Исправь принятые замечания, прогони проверки и кратко отчитайся пользователю.',
    '',
  ];

  for (const r of results) {
    const who = HELPER_LABEL[r.agent];
    const meta = [r.model ? `модель: ${r.model}` : '', r.sessionId ? `session_id: ${r.sessionId}` : '', `статус: ${CHILD_STATUS_LABEL[r.status]}`]
      .filter(Boolean)
      .join(' · ');
    lines.push(`### ${who} (${meta})`);
    if (r.status === 'done' && r.result?.trim()) {
      const body = r.result.trim();
      if (body.length > REVIEW_REPLY_MAX) {
        lines.push(body.slice(0, REVIEW_REPLY_MAX).trimEnd());
        lines.push(`\n… (ответ обрезан на ${Math.round(REVIEW_REPLY_MAX / 1024)} КБ — полная переписка в субагенте ${r.sessionId ?? who})`);
      } else {
        lines.push(body);
      }
    } else if (r.error?.trim()) {
      lines.push(`Причина: ${r.error.trim()}`);
    } else {
      lines.push('Ответа нет.');
    }
    lines.push('');
  }

  return lines.join('\n').trimEnd();
}
