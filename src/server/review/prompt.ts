/**
 * Second opinion (T-072): the task the models read — `.qed-review.md` at the root of the snapshot, and its copy
 * `.qed/review/T-NNN.r<круг>.task.md`. Only what the card and the records say (the blind-review rule against an author defending
 * his code: no word of Claude's reasoning here): «Задача» and «Критерии готовности» of the card, «Решение» of the
 * records the task builds on (the invariants of earlier choices), the diff from where the task forked, the format of
 * the answer, the prohibitions, and in round 2 what round 1 found and what Claude did with it. An analysis task gets its
 * write-up and its card instead of a diff, with the question «оцени идею и удобство».
 */
import { findSection, parseSections, type Task } from '../../shared/schema.js';
import { DIFF_EXCLUDE_WORDS, type ReviewSourceKind } from './snapshot.js';

/** A diff longer than this goes into a file of its own next to the task (`.qed-review.diff`); the task keeps its stat. */
export const DIFF_INLINE_MAX = 150_000;
/** The file of the task and of a long diff, at the root of the snapshot. */
export const TASK_FILE = '.qed-review.md';
export const DIFF_FILE = '.qed-review.diff';

export interface RecordForTask {
  id: string;
  title: string;
  /** the «Решение» section of the record; '' — none */
  decision: string;
}

export interface PastRound {
  round: number;
  /** finding lines of each model of that round, as they wrote them */
  findings: Array<{ helper: string; lines: string[] }>;
  accepted: number;
  rejected: number;
  summary: string;
}

export interface TaskInput {
  task: Task;
  kind: 'code' | 'analysis';
  round: number;
  base: string;
  tree: string;
  /** the branch the task forked from ('' — unknown) */
  mainBranch: string;
  /** where the snapshot came from (`reviewSource`): the task's worktree, its branch, or the main checkout itself */
  source: { kind: ReviewSourceKind; branch?: string };
  records: RecordForTask[];
  /** kind code: the diff and its stat; `diffInFile` — the diff is too long and lies in DIFF_FILE */
  diff?: string;
  stat?: string;
  diffInFile?: boolean;
  /** kind analysis: the write-up `.qed/analysis/T-NNN.md` ('' — none) */
  analysis?: string;
  analysisPath?: string;
  past?: PastRound | null;
}

/** «## Где ты»: what the snapshot is and what its diff counts from — by where the task's code is (T-115). */
function whereLines(i: TaskInput): string[] {
  const fork = i.mainBranch ? ` (точка ответвления от ветки ${i.mainBranch})` : '';
  const branch = i.source.branch ? ` ${i.source.branch}` : '';
  switch (i.source.kind) {
    case 'worktree':
      return [`Эта папка — снимок рабочей копии задачи без git: коммиты её ветки${branch} и ещё не закоммиченные файлы (снимок ${i.tree}). Отсчёт правок — от коммита ${i.base}${fork}.`];
    case 'branch':
      return [`Эта папка — снимок ветки задачи${branch} без git: её последний коммит, рабочей копии у задачи нет (снимок ${i.tree}). Отсчёт правок — от коммита ${i.base}${fork}.`];
    case 'start':
      return [
        `Эта папка — снимок основной папки проекта без git: задача работает в ней самой (снимок ${i.tree}). Отсчёт правок — от файлов этой папки на старте задачи (дерево ${i.base}): то, что лежало там до неё, в diff не вошло.`,
        'Правки другой работы в этой папке после старта задачи могли попасть в diff — замечания к ним помечай «не по задаче».',
      ];
    case 'head':
      return [
        `Эта папка — снимок основной папки проекта без git: задача работает в ней самой (снимок ${i.tree}). Отсчёт правок — от последнего коммита папки ${i.base}: какой она была на старте задачи, не записано.`,
        'В снимок и diff могли попасть незакоммиченные правки другой работы этой папки — замечания к ним помечай «не по задаче».',
      ];
  }
}

function section(t: Task, title: string): string {
  return findSection(parseSections(t.body), title)?.content.trim() ?? '';
}

/** Independent audit instructions for the second opinion, for any user of QED. */
function auditBlock(kind: 'code' | 'analysis'): string {
  if (kind === 'analysis')
    return [
      '## Режим: независимая оценка разбора',
      'Ты — независимый рецензент разбора задачи-анализа. Автора рядом нет, защищать разбор некому: этот файл и разбор — единственный источник того, что выбрано и почему.',
      'Оцени идею и удобство: верен ли выбор, не пропущены ли варианты и отказы, удобно ли будет человеку пользоваться тем, что получится, сходятся ли факты разбора с кодом проекта (папка — снимок проекта, читай файлы сам, называй файл:строка).',
      'Каждое замечание — со ссылкой на конкретное место: строка разбора или файл:строка кода, и чем оно плохо (сценарий: кто → что делает → что выходит не так). «Чисто» — честный и уважаемый ответ.',
    ].join('\n');
  return [
    '## Режим: независимый аудит',
    'Ты — независимый аудитор и последняя линия обороны перед тем, как этот код попадёт в основную ветку. Автора рядом нет, защищать код некому: этот файл — единственный источник правды о том, что код ДОЛЖЕН делать. Расхождение кода с задачей — это находка, даже если код «красивый».',
    '',
    'Как работать:',
    '1. Прочитай этот файл целиком: задачу, критерии, решения, на которые она опирается, diff, формат ответа, прошлый круг (если есть — решённое повторно не поднимай).',
    '2. Не ограничивайся строками diff: открой изменённые файлы целиком (папка — снимок проекта со всеми правками задачи), проследи, кто вызывает изменённые функции и что они вызывают, посмотри связанные тесты. Баг чаще живёт на стыке diff с нетронутым кодом.',
    '3. Пройди по классам багов: логика и границы (off-by-one, пустой вход, null); ошибки (проглоченные исключения, кривое восстановление); ресурсы (утечки, незакрытые файлы и процессы); конкурентность и повторный запуск (гонки, идемпотентность); данные (кодировки, пути Windows и POSIX, часовые пояса, форматы); безопасность (инъекции, секреты, проверка входа на границах); контракты (сломанные сигнатуры, API и форматы для существующих вызовов); производительность на реальных объёмах; соответствие задаче (сделано всё заявленное? нет лишнего?).',
    '4. Утверждения о коде подкрепляй конкретикой (файл:строка). Можешь проверить чтением — проверь, не гадай; непроверенное помечай словом «гипотеза». Поведение API и библиотек не выдумывай.',
    '',
    'Что писать:',
    '- Всё найденное, в том числе с низкой уверенностью и низкой серьёзностью: не фильтруй сам. Каждое замечание проверят по коду и отсеют ложное — твоя задача покрытие. Лучше замечание, которое отсеют, чем молча пропущенный баг.',
    '- Каждое замечание — на конкретном коде: файл:строка и сценарий отказа (вход → шаг → неверный эффект). Замечание «по ощущениям» запрещено. Не выдумывай баги ради количества: «чисто» — честный и уважаемый ответ.',
    '- Не пиши про стиль, имена, «добавьте комментарии», вкусовые переделки — если за ними нет настоящего бага.',
    '- Баг в коде, которого diff не касался, — в отдельный раздел «ВНЕ SCOPE» в конце, не вперемешку с остальным.',
  ].join('\n');
}

const FORMAT = [
  '## Формат ответа',
  'Ответ — текстом, по-русски, без вступления. Каждое замечание — одной строкой (подробности — следующими строками с отступом):',
  '`[severity] файл:строка — категория — проблема + сценарий (вход → шаг → эффект) — как исправить словами — уверенность 0..1`',
  '- severity — одно из: blocker, major, minor, nit (в квадратных скобках, латиницей, как в примере).',
  '- категория — одно слово: логика, ошибки, ресурсы, конкурентность, данные, security, контракт, perf, тесты, интент, удобство.',
  '- Путь — от корня проекта (этой папки), строка — по файлам этой папки.',
  '- Замечания по коду вне diff — после заголовка `## ВНЕ SCOPE`, в том же формате.',
  '- Последняя строка ответа — ровно `ВЕРДИКТ: N findings (X blocker / Y major / Z minor / W nit)` либо `ВЕРДИКТ: чисто`.',
  '',
  'Пример:',
  '[major] src/cache.ts:42 — конкурентность — два запроса с одним ключом одновременно оба идут в сеть: проверка и запись кэша не под замком → второй ответ перетирает первый — держать обещание запроса в кэше до ответа — 0.7',
  'ВЕРДИКТ: 1 findings (0 blocker / 1 major / 0 minor / 0 nit)',
].join('\n');

const PROHIBITIONS = [
  '## Запреты (всегда, без исключений)',
  'Ты аналитик, НЕ исполнитель. НИ В КОЕМ СЛУЧАЕ НЕ МЕНЯЙ КОД И ФАЙЛЫ. ТОЛЬКО АНАЛИЗ.',
  'Запрещено: править, создавать и удалять файлы (в этой папке и где угодно ещё — по любому пути); запускать код, тесты и любые изменяющие команды; git-команды, кроме чтения; ставить и удалять пакеты; трогать настройки, базы данных, сеть и инфраструктуру; звать другие модели и агентов.',
  'Читать файлы и запускать только читающие команды (просмотр, поиск) — можно. Исправления предлагай словами внутри замечаний: применит их тот, кто ведёт задачу, после проверки. Ответ — сразу текстом по формату, без плана работ.',
].join('\n');

export function buildTask(i: TaskInput): string {
  const t = i.task;
  const out: string[] = [];
  const what = i.kind === 'analysis' ? 'разбор задачи-анализа' : 'правки задачи';
  out.push(`# Второе мнение: ${t.id} «${t.title}» — ${what}, круг ${i.round}`);
  out.push('');
  out.push(auditBlock(i.kind));
  out.push('');
  out.push(PROHIBITIONS);
  out.push('');
  out.push('## Задача');
  out.push(section(t, 'Задача') || t.title);
  out.push('');
  out.push('## Критерии готовности');
  out.push(section(t, 'Критерии готовности') || 'не записаны');
  if (i.records.length) {
    out.push('');
    out.push('## Решения, на которые задача опирается');
    out.push('Прошлые решения проекта: их выбор — инварианты, которые правки не должны ломать без явной причины.');
    for (const r of i.records) {
      out.push('');
      out.push(`### ${r.id} «${r.title}»`);
      out.push(r.decision || 'раздела «Решение» нет');
    }
  }
  out.push('');
  out.push('## Где ты');
  out.push(...whereLines(i));
  if (i.kind === 'analysis') {
    out.push('');
    out.push(`## Разбор (${i.analysisPath ?? 'разбор'})`);
    out.push(i.analysis?.trim() || 'Файла разбора нет: оценивай карточку выше и код проекта.');
  } else {
    out.push('');
    out.push('## Изменения');
    out.push(`В diff не вошли: ${DIFF_EXCLUDE_WORDS}.`);
    const stat = i.stat?.trim();
    if (!stat) out.push('Правок от точки отсчёта нет.');
    else {
      out.push('');
      out.push('```');
      out.push(stat);
      out.push('```');
      if (i.diffInFile) out.push(`\nDiff длинный — он целиком в файле ${DIFF_FILE} в этой папке: читай его по частям, ничего не пропуская.`);
      else {
        out.push('');
        out.push('```diff');
        out.push((i.diff ?? '').replace(/```/g, '`​``'));
        out.push('```');
      }
    }
  }
  if (i.past) {
    const p = i.past;
    out.push('');
    out.push(`## Прошлый круг (${p.round})`);
    out.push(`Замечания прошлого круга проверили по коду: принято ${p.accepted}, отклонено ${p.rejected}.${p.summary ? ` Итог: ${p.summary}` : ''}`);
    out.push('Принятые исправлены — сверь, что исправлены верно и ничего не сломали. Отклонённые поднимай снова, только если нашёл новое доказательство в коде.');
    for (const f of p.findings) {
      out.push('');
      out.push(`### Замечания ${f.helper}`);
      out.push(f.lines.length ? f.lines.join('\n') : 'замечаний не было');
    }
  }
  out.push('');
  out.push(FORMAT);
  out.push('');
  return out.join('\n');
}
