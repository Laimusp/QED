/**
 * Clean blind brief builder for live-subagent «Ревью» (T-395).
 * Reads the task's diff directly from its git checkout (worktree, branch or main checkout with task-start baseline)
 * without copying the repository into `%TEMP%`. For analysis tasks (`kind === 'analysis'`), reads `.qed/analysis/T-NNN.md`.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { HelperId, Task, TaskKind } from '../shared/api.js';
import { currentBranch, currentTree, git, headHash, mergeBase } from '../shared/git.js';
import { HELPER_LABEL, shorten, taskRef } from '../shared/labels.js';
import { findSection, parseSections } from '../shared/schema.js';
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

/**
 * Computes the complete diff of a code task (committed + uncommitted + untracked, minus `DIFF_EXCLUDE`)
 * without copying the repository or mutating the working checkout's git index.
 */
export function collectReviewDiff(mainRoot: string, taskId: string, cwdOverride?: string): ReviewDiff {
  const main = mainCheckoutOf(mainRoot);
  const code = taskCodeOf(main, taskId);
  const cwd = cwdOverride && fs.existsSync(cwdOverride)
    ? cwdOverride
    : code.kind === 'worktree'
      ? code.dir
      : main;

  let base: string | null = null;
  let rightRef: string;

  if (code.kind === 'worktree') {
    const mainRef = defaultMainRef(main);
    base = mergeBase(cwd, mainRef, 'HEAD') ?? headHash(cwd);
    rightRef = currentTree(cwd);
  } else if (code.kind === 'branch') {
    const mainRef = defaultMainRef(main);
    base = mergeBase(main, mainRef, code.branch) ?? code.tip;
    rightRef = code.tip;
  } else {
    const started = readTaskStart(main, taskId);
    base = started?.tree ?? started?.head ?? headHash(cwd);
    rightRef = currentTree(cwd);
  }

  if (!base) {
    return { cwd, base: null, stat: '', diff: '', truncated: false, empty: true };
  }

  const statRes = git(['diff', '--stat', base, rightRef, '--', '.', ...EXCLUDE_SPECS], cwd);
  const stat = statRes.code === 0 ? statRes.stdout.trim() : '';
  if (!stat) {
    return { cwd, base, stat: '', diff: '', truncated: false, empty: true };
  }

  const diffRes = git(['diff', '--no-color', base, rightRef, '--', '.', ...EXCLUDE_SPECS], cwd);
  const full = diffRes.code === 0 ? diffRes.stdout : '';
  if (!full.trim()) {
    return { cwd, base, stat, diff: '', truncated: false, empty: true };
  }
  const truncated = full.length > DIFF_INLINE_MAX;
  return {
    cwd,
    base,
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
    ].join('\n');

    return { prompt, cwd, empty: false, kind: 'analysis' };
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
  ].join('\n');

  return { prompt, cwd: diff.cwd, empty: false, kind: 'task' };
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
