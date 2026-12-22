/**
 * Samples of the chat (ui/design/chat.md) for the showcase: a session of T-053 at work — the person's messages, Claude's
 * text with a table and code, calls in a row, an edit, a failed test, agents (done, working, nested), a question, a
 * plan, lines between messages. Times are relative to now, so «2 мин 10 с» reads right on any day.
 */
import type { ChatAgent, ChatItem, ChatPlanItem, ChatQuestionItem, SessionInfo, SlashCommand } from '@shared/api';

const now = Date.now();
/** ISO moment `sec` seconds ago */
export const ago = (sec: number) => new Date(now - sec * 1000).toISOString();

export const SESSION: SessionInfo = {
  session_id: 'b1c2d3e4-0000-4000-8000-000000000053',
  task: 'T-053',
  state: 'running',
  started: ago(52 * 60),
  updated: ago(47),
  cwd: 'C:\\Users\\dev\\qed\\.qed\\wt\\T-053',
  cols: 120,
  rows: 32,
  worktree: true,
};

const EDIT_BEFORE = `export interface ChatToolItem extends ChatItemBase {
  kind: 'tool';
  name: string;
  title: string;
  status: ChatToolStatus;
  result?: string;
}`;
const EDIT_AFTER = `export interface ChatToolItem extends ChatItemBase {
  kind: 'tool';
  /** Claude Code's name of the tool: \`Bash\`, \`Read\`, \`Edit\`… — the board names it by \`toolLabel\` */
  name: string;
  /** one line: the command, the file, the pattern, the address */
  title: string;
  status: ChatToolStatus;
  /** a file edit: the file and the text it replaced / put */
  diff?: { path: string; removed: string; added: string };
  result?: string;
  /** ms from the call to its result */
  ms?: number;
}`;

const JOURNAL_BEFORE = `for (const line of lines) {
  const row = JSON.parse(line);
  const meta = readMeta(row.agentId);
  agents.set(row.agentId, { ...meta, steps: meta.steps + 1 });
}`;
const JOURNAL_AFTER = `for (const line of lines) {
  const row = parseLine(line);
  if (!row) continue; // a line of an unknown kind: skipped, not a crash
  const meta = readMeta(row.agentId);
  if (!meta) continue; // the agent's .meta.json is not written yet
  agents.set(row.agentId, { ...meta, steps: meta.steps + 1 });
}`;

const TEST_FAIL = ` FAIL  src/server/journal.test.ts > agents > an agent without .meta.json
TypeError: Cannot read properties of undefined (reading 'steps')
 ❯ readAgents src/server/journal.ts:142:41
 ❯ src/server/journal.test.ts:88:20

 Test Files  1 failed | 11 passed (12)
      Tests  1 failed | 214 passed (215)`;

const GIST = `Подтянул анализы: T-049 «Провести анализ, может полностью уйти от оригинального» (24.10): чат поверх настоящего Claude Code вместо терминала.

**Делаем:** сессия задачи видна чатом на ПК, Mac и телефоне; терминал — по кнопке.
**Уже решено:** лента — из журнала сессии; вопросы и план — через обработчик PreToolUse.
**Под вопросом:** где жить списку агентов на узком экране.
**Начну с:** контракта чата в \`src/shared/api.ts\`.
**Затронет:** доску и сервер — сам Claude Code не меняется.`;

const COMPARE = `Сравнил три места для списка агентов:

| Где | Плюсы | Минусы |
|---|---|---|
| над полем ввода | под пальцем, видно на любом экране | занимает строку, пока агенты есть |
| боковая колонка | видно всё сразу | на телефоне и MacBook места нет |
| только в ленте | ничего лишнего | уезжает вверх при прокрутке |

Беру **над полем ввода**: кнопка «Агенты · 2 работают», список — по нажатию. В ленте строка агента остаётся там, где Claude его запустил.`;

const FIX = `### Что нашёл

Один тест упал: журнал агента без \`.meta.json\` (агент только что стартовал, файла ещё нет). Чиню разбор — такие строки пропускаю, а не падаю:

\`\`\`ts
// the agent's .meta.json is not written yet: skip the row, read it on the next pass
export function readAgents(rows: Row[], limit = 50): Agent[] {
  const out: Agent[] = [];
  for (const row of rows) {
    const meta = readMeta(row.agentId);
    if (!meta) continue;
    out.push(new Agent(meta, \`agent-\${row.agentId}\`));
  }
  return out.slice(0, limit);
}
\`\`\`

- первые секунды после старта агента строки нет;
- следующий проход её подхватит.

> Если файл не появится за минуту — это уже другая ошибка.

Потом прогоню все тесты.`;

const AGENT_RESULT = `Журналы агентов лежат рядом с журналом сессии:

- \`<id>/subagents/agent-<agentId>.jsonl\` — шаги агента, те же строки, что у сессии
- \`agent-<agentId>.meta.json\` — описание, тип, время старта

**Вывод:** ход агента читается тем же разбором, что и сессия; итог — последний текст агента. Файл \`.meta.json\` появляется через 0,1–0,5 с после первой строки журнала — разбор должен это пережить.`;

export const AGENTS: ChatAgent[] = [
  {
    id: 'a7f3c1',
    tool_use: 'toolu_agent_explore',
    description: 'Исследовать журналы агентов Claude Code',
    type: 'Explore',
    state: 'done',
    started: ago(31 * 60),
    ended: ago(28 * 60 - 50),
    background: false,
    steps: 14,
    last: 'Чтение agent-a7f3c1.meta.json',
    result: AGENT_RESULT,
  },
  {
    id: 'b19e44',
    tool_use: 'toolu_agent_screens',
    description: 'Собрать образцы экранов Claude Code 2.1.310',
    type: 'general-purpose',
    state: 'running',
    started: ago(4 * 60 + 12),
    background: true,
    steps: 23,
    last: 'Команда node fixtures/capture.mjs --dialogs',
  },
  {
    id: 'c55d02',
    tool_use: 'toolu_agent_nested',
    description: 'Снять экран вопроса с четырьмя вариантами',
    type: 'general-purpose',
    state: 'running',
    started: ago(58),
    background: false,
    steps: 4,
    last: 'Чтение fixtures/screens/question-4.txt',
    parent: 'b19e44',
  },
  {
    id: 'd0aa91',
    tool_use: 'toolu_agent_old',
    description: 'Проверить ширину знаков в ConPTY',
    type: 'general-purpose',
    state: 'failed',
    started: ago(44 * 60),
    ended: ago(43 * 60),
    background: false,
    steps: 3,
    last: 'Команда conhost --headless',
  },
];

/** The conversation of the session at work: oldest first. */
/** What Claude Code gives for «/» (T-078): rows of its real answer (2.1.312), descriptions as long as they come. */
export const SLASH_COMMANDS: SlashCommand[] = [
  { name: 'qed-task', description: 'Старт и заведение задач QED в проекте с папкой .qed/. Активируй, когда пользователь (или первое сообщение сессии) пишет «/task T-NNN» (user)', hint: '', aliases: [], builtin: false },
  { name: 'qed-done', description: 'Закрытие задачи QED записью решения. Активируй на «/done», «/qed-done T-NNN», «закрой задачу» (user)', hint: '', aliases: [], builtin: false },
  { name: 'code-review', description: 'Review the current diff, or a PR number/branch/path target, for correctness bugs', hint: '[low|medium|high|xhigh|max|ultra] [--fix] [--comment] [<pr#>|<branch>|<path>] [--max-findings <n>|all]', aliases: ['review'], builtin: true },
  { name: 'clear', description: 'Start a new session with empty context; previous session stays on disk (resumable with /resume)', hint: '[name]', aliases: ['reset', 'new'], builtin: true },
  { name: 'compact', description: 'Free up context by summarizing the conversation so far', hint: '<optional custom summarization instructions>', aliases: [], builtin: true },
  { name: 'context', description: 'Show current context usage', hint: '', aliases: [], builtin: true },
  { name: 'model', description: 'Set the AI model for Claude Code', hint: '<model>', aliases: [], builtin: true },
  { name: 'usage', description: "Show session cost, plan usage, and what's contributing to your limits", hint: '', aliases: ['cost', 'stats'], builtin: true },
  { name: 'init', description: 'Initialize a new CLAUDE.md file with codebase documentation', hint: '', aliases: [], builtin: true },
  { name: 'anthropic-skills:deep-research', description: "Use this skill when the user's prompt requires (1) researching a topic across multiple sources", hint: '', aliases: [], builtin: false },
];

export function workItems(): ChatItem[] {
  return [
    { kind: 'user', id: 'u1', at: ago(52 * 60), text: '/qed-task T-053', command: true },
    { kind: 'tool', id: 't1', at: ago(52 * 60 - 3), name: 'Bash', title: 'qed start T-053', status: 'ok', result: 'T-053 «Показывать сессию задачи чатом вместо терминала»: в работе', ms: 1200 },
    { kind: 'tool', id: 't2', at: ago(52 * 60 - 6), name: 'Bash', title: 'qed related T-053', status: 'ok', result: 'T-049 — анализ, 24.10\nD-2026-10-24-T049 — Чат поверх настоящего Claude Code вместо терминала', ms: 2400 },
    { kind: 'text', id: 'x1', at: ago(51 * 60), text: GIST },
    { kind: 'user', id: 'u2', at: ago(50 * 60), text: 'Давай. Только сначала покажи, как будет выглядеть список агентов на телефоне — мне важно видеть, что они делают.' },
    {
      kind: 'tool',
      id: 't3',
      at: ago(49 * 60 + 40),
      name: 'Grep',
      title: 'subagentStatusLine  src/',
      status: 'ok',
      detail: 'Поиск «subagentStatusLine» в src/ (*.ts)',
      result: 'src/shared/api.ts:1049\nsrc/server/hook.ts:212\nsrc/server/sessions.ts:388',
      ms: 300,
    },
    { kind: 'tool', id: 't4', at: ago(49 * 60 + 35), name: 'Read', title: 'src/server/journal.ts', status: 'ok', ms: 100 },
    { kind: 'tool', id: 't5', at: ago(49 * 60 + 30), name: 'Read', title: 'src/shared/api.ts', status: 'ok', ms: 100 },
    { kind: 'tool', id: 't6', at: ago(49 * 60 + 25), name: 'Glob', title: 'ui/src/components/**/*.tsx', status: 'ok', result: '31 файл', ms: 200 },
    { kind: 'tool', id: 't7', at: ago(49 * 60 + 20), name: 'mcp__codex__codex', title: 'Ревью разбора журнала: строки неизвестных видов', status: 'ok', ms: 94_000, result: 'Нашёл 2 места: строка без uuid и строка с пустым content — обе роняют разбор.' },
    { kind: 'text', id: 'x2', at: ago(47 * 60), text: COMPARE },
    { kind: 'agent', id: 'toolu_agent_explore', agent: 'a7f3c1', at: ago(31 * 60), description: 'Исследовать журналы агентов Claude Code', type: 'Explore', background: false, status: 'ok' },
    { kind: 'note', id: 'n1', at: ago(30 * 60), note: 'compact', text: 'Разговор сжат — Claude продолжил с пересказа' },
    { kind: 'agent', id: 'toolu_agent_screens', agent: 'b19e44', at: ago(4 * 60 + 12), description: 'Собрать образцы экранов Claude Code 2.1.310', type: 'general-purpose', background: true, status: 'ok' },
    { kind: 'text', id: 'x3', at: ago(4 * 60), text: 'Пока агент собирает образцы экранов, правлю контракт чата.' },
    {
      kind: 'tool',
      id: 't8',
      at: ago(3 * 60 + 50),
      name: 'Edit',
      title: 'src/shared/api.ts',
      status: 'ok',
      diff: { path: 'src/shared/api.ts', removed: EDIT_BEFORE, added: EDIT_AFTER },
      ms: 200,
    },
    { kind: 'tool', id: 't9', at: ago(3 * 60 + 40), name: 'Bash', title: 'npm run typecheck', status: 'ok', detail: 'npm run typecheck', result: '> qed@0.1.0 typecheck\n> tsc -p tsconfig.json --noEmit', ms: 8400 },
    { kind: 'tool', id: 't10', at: ago(3 * 60 + 20), name: 'Bash', title: 'npm test -- --run src/server/journal.test.ts', status: 'error', result: TEST_FAIL, ms: 12_100 },
    { kind: 'text', id: 'x4', at: ago(2 * 60 + 50), text: FIX },
    {
      kind: 'text',
      id: 'x5',
      at: ago(2 * 60 + 45),
      text: 'Снимок экрана, запись и замеры — открой прямо здесь:',
      // T-206: the files the text names, as the server found them on the disk
      files: [
        { path: 'C:/Users/dev/qed/docs/readme/shot-phone.webp', name: 'shot-phone.webp', size: 93_806, kind: 'image' },
        { path: 'C:/Users/dev/qed/out/запись экрана.mp4', name: 'запись экрана.mp4', size: 14_300_000, kind: 'video' },
        { path: 'C:/Users/dev/qed/out/замеры.csv', name: 'замеры.csv', size: 3_200, kind: 'table' },
        { path: 'C:/Users/dev/qed/out/Итоги квартала по всем отделам.xlsx', name: 'Итоги квартала по всем отделам.xlsx', size: 48_000, kind: 'table' },
      ],
    },
    {
      kind: 'tool',
      id: 't11',
      at: ago(2 * 60 + 30),
      name: 'Edit',
      title: 'src/server/journal.ts',
      status: 'ok',
      diff: { path: 'src/server/journal.ts', removed: JOURNAL_BEFORE, added: JOURNAL_AFTER },
      ms: 150,
    },
    { kind: 'tool', id: 't12', at: ago(47), name: 'Bash', title: 'npm test', status: 'running', detail: 'npm test' },
    { kind: 'text', id: 'live:1', at: ago(40), text: 'Прогоняю все тесты — это около сорока секунд. Если что-то упадёт, ', live: true },
  ];
}

export const QUESTION: ChatQuestionItem = {
  kind: 'question',
  id: 'toolu_question',
  at: ago(20),
  ask: 'ask-1',
  questions: [
    {
      question: 'Где показывать список агентов на телефоне?',
      header: 'Агенты',
      multiSelect: false,
      options: [
        { label: 'Над полем ввода', description: 'Кнопка «Агенты · 2 работают», список — по нажатию' },
        { label: 'Отдельной вкладкой', description: 'Своя вкладка рядом с чатом и терминалом' },
        { label: 'Только в ленте', description: 'Строки агентов там, где Claude их запустил' },
      ],
    },
    {
      question: 'Показывать итог агента в ленте сразу?',
      header: 'Итог',
      multiSelect: false,
      options: [
        { label: 'Сразу, коротко', description: 'Первые строки итога под строкой агента' },
        { label: 'По нажатию', description: 'Строка агента раскрывается в итог' },
      ],
    },
    {
      question: 'Где проверить вид перед выкаткой?',
      header: 'Проверка',
      multiSelect: true,
      options: [
        { label: 'Телефон', description: '' },
        { label: 'MacBook', description: '' },
        { label: 'ПК', description: '' },
      ],
    },
  ],
};

export const QUESTION_SINGLE: ChatQuestionItem = {
  kind: 'question',
  id: 'toolu_question_single',
  at: ago(18),
  ask: 'ask-single',
  questions: [
    {
      question: 'Установить недостающие пакеты в основную папку и повторить сборку?',
      header: 'Пакеты',
      multiSelect: false,
      options: [
        { label: 'Установить и повторить', description: 'Добавит зависимости и сразу прогонит проверку.' },
        { label: 'Поставлю сам', description: 'Оставит ветку как есть и дождётся команды.' },
      ],
    },
  ],
};

export const QUESTION_MULTI: ChatQuestionItem = {
  kind: 'question',
  id: 'toolu_question_multi',
  at: ago(16),
  ask: 'ask-multi',
  questions: [
    {
      question: 'Где проверить вид перед выкаткой?',
      header: 'Проверка',
      multiSelect: true,
      options: [
        { label: 'Телефон', description: '' },
        { label: 'MacBook', description: '' },
        { label: 'ПК', description: '' },
      ],
    },
  ],
};

export function codexQuickItems(): ChatItem[] {
  return [
    { kind: 'user', id: 'cx-u1', at: ago(180), text: 'Проверь раскладку чата и при необходимости подправь отступы.' },
    {
      kind: 'text',
      id: 'cx-q1',
      at: ago(150),
      text: 'Наткнулся на два набора стилей для кнопок. Какой оставить базовым?',
      questions: [
        {
          index: 0,
          title: 'Какой оставить базовым?',
          options: ['Тёплая подсветка', 'Нейтральные рамки'],
          inlineTitle: true,
        },
      ],
    },
    {
      kind: 'user',
      id: 'cx-u2',
      at: ago(140),
      text: 'Тёплая подсветка',
      questionReplies: [{ itemId: 'cx-q1', index: 0, question: 'Какой оставить базовым?', answer: 'Тёплая подсветка' }],
    },
    { kind: 'tool', id: 'cx-t1', at: ago(90), name: 'Read', title: 'ui/src/styles/chat.css', status: 'ok', ms: 120 },
    {
      kind: 'text',
      id: 'cx-q2',
      at: ago(30),
      text: 'Перед запуском проверки можно включить подробный лог в консоли. Включать его сейчас?',
      questions: [
        {
          index: 0,
          title: 'Включать его сейчас?',
          options: ['Да, включить', 'Оставить только краткий итог'],
          inlineTitle: true,
        },
      ],
    },
    { kind: 'tool', id: 'cx-t2', at: ago(12), name: 'Bash', title: 'npm run typecheck', status: 'running' },
  ];
}

export const PLAN_TEXT = `## План: чат вместо терминала

### 1. Сервер
- читать журнал сессии и журналы агентов по мере записи
- белый список видов строк, незнакомое — пропускать
- снимок и правки с номером каждому устройству

### 2. Доска
- лента: сообщения, текст Claude, вызовы свёрнутыми строками
- агенты списком над полем ввода
- вопросы и план — карточками с кнопками

### 3. Проверка
1. ПК 1440×900 и MacBook 1280×800
2. Телефон 390×844 и 360×780
3. Отдельный взгляд со стороны

**Не трогаю:** состояния из обработчиков, доску, вход устройств.`;

export const PLAN: ChatPlanItem = { kind: 'plan', id: 'toolu_plan', at: ago(15), plan: PLAN_TEXT, ask: 'ask-plan' };

/** The person's conversation with an agent opened: what it was asked, its steps, its answer. */
export function agentConversation(): ChatItem[] {
  return [
    { kind: 'user', id: 'ag-u', at: ago(31 * 60), text: 'Найди, где Claude Code пишет журналы агентов и что в них есть. Ответ — пути и поля, коротко.' },
    { kind: 'tool', id: 'ag-1', at: ago(31 * 60 - 5), name: 'Glob', title: '~/.claude/projects/**/subagents/*.jsonl', status: 'ok', result: '12 файлов', ms: 400 },
    { kind: 'tool', id: 'ag-2', at: ago(31 * 60 - 9), name: 'Read', title: 'agent-a7f3c1.jsonl', status: 'ok', ms: 100 },
    { kind: 'tool', id: 'ag-3', at: ago(31 * 60 - 12), name: 'Read', title: 'agent-a7f3c1.meta.json', status: 'ok', ms: 100 },
    { kind: 'text', id: 'ag-x', at: ago(28 * 60 - 50), text: AGENT_RESULT },
  ];
}

/** A long session for the scroll: `n` entries of every kind in turn. */
export function longItems(n: number): ChatItem[] {
  const out: ChatItem[] = [];
  for (let i = 0; i < n; i++) {
    const at = ago(n * 20 - i * 20);
    switch (i % 6) {
      case 0:
        out.push({ kind: 'user', id: `l${i}`, at, text: `Сообщение ${i}: проверь ещё один случай и скажи, что нашёл.` });
        break;
      case 1:
      case 2:
      case 3:
        out.push({ kind: 'tool', id: `l${i}`, at, name: i % 2 ? 'Read' : 'Bash', title: i % 2 ? `src/server/file-${i}.ts` : `npm test -- case ${i}`, status: 'ok', ms: 1200 });
        break;
      case 4:
        out.push({ kind: 'text', id: `l${i}`, at, text: `Ответ ${i}. Проверил: **работает**. Причина была в \`file-${i}.ts\` — разбор падал на пустой строке.\n\n- исправил разбор\n- добавил тест` });
        break;
      default:
        out.push({ kind: 'text', id: `l${i}`, at, text: `Короткий итог ${i}.` });
    }
  }
  return out;
}
