/**
 * Русские подписи машинных значений QED — один словарь для CLI, сервера, UI, текстов карточек и навыков.
 * Ключи и значения в файлах `.qed/` и в API остаются английскими; человек видит только эти подписи.
 * Только `import type`: UI берёт файл по значению через алиас `@shared`, и `yaml` из schema.ts сюда не попадает.
 * Подписи не содержат «готово», «сделано», «заверш…»: Stop-обработчик принимает их за заявление о закрытии задачи
 * (`DONE_MARKER_RE` в schema.ts), а Claude пересказывает вывод CLI.
 */
import type {
  AccountAuthKind,
  AccountAuthMethod,
  AccountLoginPhase,
  AccountStatus,
  AgentKind,
  AgentOs,
  BuiltinSkillName,
  DeviceJobKind,
  DiscordRpcStatus,
  PresenceClientKind,
  RoleAccess,
  RoleCall,
  RoleCallStatus,
  RoleTrigger,
  WorkPresenceMode,
  LaunchAgentSetting,
  AgyEffort,
  AgyModelsProblem,
  AnswerStyle,
  CertState,
  CodexEffort,
  CodexModelsProblem,
  ChatAgentState,
  ChatFileKind,
  DnsProviderId,
  EffortLevel,
  GraphEdgeKind,
  HelperId,
  HelperLimitsProblem,
  HelperState,
  LimitWindowKind,
  LimitsProblem,
  LongPasteMode,
  SleepThresholdInfo,
  FieldSource,
  ModelField,
  ModelOption,
  ModelsProblem,
  PoolMode,
  PriceCurrency,
  ProfileLevel,
  ProfilePromptMode,
  ProfileSendMode,
  ProviderFormat,
  ProviderKeyStatus,
  ProviderPoolEvent,
  ProviderUsageWindowKind,
  ThinkLevel,
  PairState,
  ProxyKind,
  ProxyView,
  RemoteCheckKind,
  TaskAction,
  UpdateRunStatus,
  VoiceEngine,
  NetworkAgentMode,
  NetworkMode,
  NetworkScope,
} from './api.js';
import type {
  Confidence,
  EvidenceType,
  MergeState,
  RecordFrontmatter,
  RecordStatus,
  ReleaseMode,
  ReleaseStatus,
  SessionState,
  TaskFrontmatter,
  TaskKind,
  TaskStatus,
} from './schema.js';
import type { BasisKind } from './basis.js';

// ---------- задачи ------------------------------------------------------------

/** Статус задачи внутри фразы: «T-002 в работе». */
export const TASK_STATUS_LABEL: Record<TaskStatus, string> = {
  backlog: 'в очереди',
  doing: 'в работе',
  done: 'готова',
  dropped: 'отменена',
};

/** Колонки доски. */
export const TASK_COLUMN_LABEL: Record<TaskStatus, string> = {
  backlog: 'Очередь',
  doing: 'В работе',
  done: 'Готово',
  dropped: 'Отменённые',
};

/**
 * Вид задачи: реализация — Claude меняет проект; анализ — выясняет, сравнивает, выбирает, а итог пишет в разбор и
 * запись решения. На доске помечается только анализ; «реализация» видна в тексте для Claude и в выводе CLI.
 */
export const TASK_KIND_LABEL: Record<TaskKind, string> = {
  task: 'реализация',
  analysis: 'анализ',
};

/** Действия над задачей (PATCH /api/tasks/:id) — в уведомлениях об отказе: «T-002: старт отклонён». */
export const TASK_ACTION_LABEL: Record<TaskAction, string> = {
  start: 'старт',
  pause: 'пауза',
  drop: 'отмена',
  done: 'закрытие',
  'retry-link': 'поиск связей',
  accept: 'отметка «проверено»',
  kind: 'смена вида',
  unuse: 'отвязка записи',
  edit: 'правка текста',
  undefer: 'отмена запуска по времени',
};

/** Слияние ветки закрытой задачи (SPEC §«Параллельная работа», T-117): пометка на карточке «Готово». */
export const MERGE_LABEL: Record<MergeState, string> = {
  none: '',
  pending: 'ветка не влита',
  waiting: 'ждёт очереди на слияние',
  conflict: 'конфликт с основной веткой',
  failed: 'слияние не прошло проверку',
};

/** Подсказка к пометке слияния: что будет дальше и кто это делает. */
export const MERGE_HINT: Record<MergeState, string> = {
  none: '',
  pending: 'git отказал — «Влить ветку» повторит',
  waiting: 'основная папка занята — доска повторит сама',
  conflict: 'основная ветка влита в копию задачи — конфликт разрешает её сессия',
  failed: 'проверки не прошли на результате слияния — чинит сессия задачи',
};

/**
 * Почему ветка ждёт в очереди слияний (T-193, `AppState.merge_waits`), когда команда не дала своих слов: по её причине.
 * Причина, которой здесь нет, — `MERGE_WAIT_OTHER`: сервер показывает слова команды, а не своё знание причин.
 */
export const MERGE_WAIT_LABEL: Readonly<Record<string, string>> = {
  trust: 'проверки слияния из .qed/config.yaml не разрешены на этом ПК → разреши их на доске',
  deps: 'пакеты основной папки не сходятся с package-lock.json → нужен npm ci в основной папке',
  dirty: 'в основной папке не закоммичены правки в тех же файлах',
  exit: 'повтор слияния упал без объяснения',
};
export const MERGE_WAIT_OTHER = 'команда слияния не сказала почему';
/** Строка на карточке: почему её ветка ждёт очереди. */
export const MERGE_WAIT_PREFIX = 'слияние ждёт';

/** Сервер доски старше сборки QED на диске (T-193, `AppState.build`): карточка над доской. */
export const BUILD_STALE_TITLE = 'Перезапусти сервер QED';
export const BUILD_STALE_TEXT = 'Команды qed уже из новой сборки, а сервер доски работает на прежней: слияния и кнопки могут вести себя по-старому.';
export const BUILD_STALE_HOW = 'На ПК: значок QED у часов → «Перезапустить сервер». Сессии работают дальше.';

/** Итог выкладки после закрытия задачи (`.qed/release/T-NNN.json`, SPEC §«Классы и настройки»): пометка на карточке «Готово». */
export const RELEASE_STATUS_LABEL: Record<ReleaseStatus, string> = {
  running: 'выкладываю…',
  ok: 'выложено',
  failed: 'не выложено',
  skipped: 'без выкладки',
};
/** Итог ok, выложенный руками мимо команды выкладки (`ReleaseRun.manual`, T-192): «уже залил». */
export const RELEASE_MANUAL_LABEL = 'выложено вручную';

/** Шаги обновления QED (T-184) по порядку — их называет кнопка «Обновить до X», пока оно идёт: «Собираю · 2 из 3». */
export const UPDATE_STEP_LABEL = ['Скачиваю', 'Собираю', 'Перезапускаю'] as const;

/** Итог обновления QED (`~/.qed/update.json`, T-184). */
export const UPDATE_STATUS_LABEL: Record<UpdateRunStatus, string> = {
  running: 'обновляется',
  updated: 'обновлён',
  failed: 'не обновился',
};

/** Что делает «Готово» после слияния (раздел `release` в config.yaml) — строка «Выкладка: …». */
export const RELEASE_MODE_LABEL: Record<ReleaseMode, string> = {
  unset: 'не настроена — первый «Готово» спросит, что делать',
  merge: 'только слияние',
  command: 'команда выкладки',
};

/** Одна строка «что делает выкладка проекта»: описание шагов, без него — сама команда. */
export function releaseSummary(r: { mode: ReleaseMode; summary: string; command: string }): string {
  if (r.mode !== 'command') return RELEASE_MODE_LABEL[r.mode];
  return r.summary || r.command;
}

/**
 * Виды связей — глагол от лица карточки, за ним номер и название: «входит в T-002 «Кэш ответов API»».
 * child и blocks — обратные связи (их пишет другая карточка), conflict — противоречие прошлому решению,
 * builds_on — задача опирается на запись решения (обычно закрытого анализа): мягкая связь, старт не держит.
 */
export const RELATION_LABEL = {
  parent: 'входит в',
  child: 'подзадача',
  depends_on: 'зависит от',
  blocks: 'блокирует',
  related: 'связана с',
  conflict: 'противоречит решению',
  builds_on: 'опирается на',
} as const;
export type RelationKind = keyof typeof RELATION_LABEL;

/** Заголовки групп связей в панели задачи — в порядке важности. */
export const RELATION_GROUP_LABEL: Record<RelationKind, string> = {
  conflict: 'Противоречит решениям',
  builds_on: 'Опирается на',
  depends_on: 'Зависит от',
  parent: 'Входит в',
  blocks: 'Блокирует',
  child: 'Подзадачи',
  related: 'Связана с',
};

/** Легенда графа. */
export const GRAPH_EDGE_LABEL: Record<GraphEdgeKind, string> = {
  parent: 'входит в',
  depends_on: 'зависит от',
  related: 'связана с',
  decision: 'решение задачи',
  supersedes: 'заменяет',
};

/** Поля карточки — в тексте для Claude (контекст сессии) и в подсказках человеку. */
export const TASK_FIELD_LABEL: Record<keyof TaskFrontmatter, string> = {
  id: 'номер',
  title: 'название',
  status: 'статус',
  created: 'создана',
  updated: 'обновлена',
  kind: 'вид',
  kind_manual: 'вид выбран вручную',
  start_at: 'запуск по времени',
  parent: RELATION_LABEL.parent,
  depends_on: RELATION_LABEL.depends_on,
  related: RELATION_LABEL.related,
  tags: 'теги',
  files: 'файлы',
  decisions: 'решения',
  sessions: 'сессии',
  linked: 'связи найдены',
  merge: 'слияние ветки',
  link_reasons: 'причины связей',
  link_conflicts: 'противоречия решениям',
  builds_on: RELATION_LABEL.builds_on,
};

// ---------- записи решений ----------------------------------------------------

export const RECORD_STATUS_LABEL: Record<RecordStatus, string> = {
  draft: 'черновик',
  accepted: 'действует',
  provisional: 'временная',
  superseded: 'заменена',
  rejected: 'отклонена',
};

export const CONFIDENCE_LABEL: Record<Confidence, string> = { low: 'низкая', medium: 'средняя', high: 'высокая' };

/**
 * Основа пункта записи (раздел «На чём стоит», T-177) — как её зовут доска и контекст сессии. В самой записи строка
 * начинается словом из `BASIS_LINE_WORDS` (basis.ts): «вкус:», «факт:», «допущение:»; вкус — выбор человека, на доске он «твой выбор».
 */
export const BASIS_LABEL: Record<BasisKind, string> = { fact: 'факт', assumption: 'догадка', taste: 'твой выбор' };

/** Пометка противоречия по основе пункта, с которым спорит задача: карточка, панель, «Связи», старт сессии. */
export const CONFLICT_BASIS_LABEL: Record<BasisKind, string> = { fact: 'спорит с фактом', assumption: 'проверит догадку', taste: 'меняет твой выбор' };

/** Откуда пункт, когда в конце его строки нет источника в скобках. */
export const BASIS_NO_SOURCE_LABEL: Record<BasisKind, string> = { fact: 'источник не назван', assumption: 'оценка агента, не проверена', taste: 'выбрал ты' };

/** Противоречие, которое уже снято: запись, с которой спорила задача, заменила или пересмотрела другая — за ней номер. */
export const CONFLICT_SETTLED_LABEL = 'уже пересмотрено в';
/** Та же пометка, когда запись говорит, что её заменили, а кем — здесь не видно. */
export const CONFLICT_SETTLED_UNKNOWN = 'уже пересмотрено';
/** Группа снятых противоречий в панели задачи — под «Противоречит решениям». */
export const CONFLICT_SETTLED_GROUP = 'Тревога снята';

/**
 * Пометка противоречия после номера записи: снято — «уже пересмотрено в D-… «…»» (`by` — запись, которая его сняла,
 * '' — неизвестно какая); живое — по основе пункта («спорит с фактом»); '' — пункт не назван (старая запись без основы).
 */
export function conflictMark(c: { basis?: BasisKind }, by: string | undefined, titleOf: (id: string) => string | undefined = () => undefined): string {
  if (by !== undefined) return by ? `${CONFLICT_SETTLED_LABEL} ${taskRef(by, titleOf(by))}` : CONFLICT_SETTLED_UNKNOWN;
  return c.basis ? CONFLICT_BASIS_LABEL[c.basis] : '';
}

/** Сколько задач стоит на решении, с которым спорит задача: опоры карточек и «Опирался на» записей. */
export function standingLine(n: number): string {
  return `на нём ${n % 10 === 1 && n % 100 !== 11 ? 'стоит' : 'стоят'} ${n} ${plural(n, ['задача', 'задачи', 'задач'])}`;
}

/** Вид доказательства по префиксу строки (`test:` / `code:` / `doc:` остаются в файле как есть). */
export const EVIDENCE_LABEL: Record<EvidenceType, string> = { test: 'тест', code: 'код', doc: 'документ' };

/** `reusable: true` — решение пригодится вне этого проекта (уходит в общий журнал `~/.qed/log.md`). */
export const REUSABLE_LABEL = 'для других проектов';
/** `human_reviewed: true` — человек просмотрел запись (кнопка «Принять»). */
export const REVIEWED_LABEL = 'проверено тобой';
/** Флаг stale сводки записи: файлы решения менялись после его коммита. */
export const STALE_LABEL = 'устарела';
/** Строка оглавления решений о работе без задачи (`qed log`): стоит на месте задачи. */
export const OUTSIDE_TASKS_LABEL = 'вне задач';
/**
 * Раздел карточки с последним ответом агента человеку (T-066): его пишет `qed done`, панель задачи показывает его первым.
 * Имя раздела в файле карточки осталось прежним — по нему его находят в сотнях карточек; человеку панель показывает
 * `ANSWER_TITLE` (T-241): закрыть задачу может и Codex.
 */
export const ANSWER_SECTION = 'Ответ Claude';
/** Заголовок того же раздела на панели задачи (T-241). */
export const ANSWER_TITLE = 'Ответ агента';

export const RECORD_FIELD_LABEL: Record<keyof RecordFrontmatter, string> = {
  id: 'номер',
  task: 'задача',
  date: 'дата',
  title: 'выбор',
  class: 'класс',
  status: 'статус',
  supersedes: 'заменяет',
  files: 'файлы',
  tags: 'теги',
  keywords: 'ключевые слова',
  reusable: REUSABLE_LABEL,
  revisit_when: 'когда пересмотреть',
  model: 'модель',
  confidence: 'уверенность',
  human_reviewed: REVIEWED_LABEL,
};

// ---------- сессии ------------------------------------------------------------

export const SESSION_STATE_LABEL: Record<SessionState, string> = {
  starting: 'запускается',
  running: 'Claude работает',
  waiting: 'ждёт тебя',
  background: 'ждёт фоновую работу',
  limit: 'кончился лимит',
  needs_input: 'нужен твой ответ',
  ended: 'сессия закончилась',
  crashed: 'процесс упал',
};

/**
 * Виды фоновой работы QED сверх `type` записей `background_tasks` Claude Code (`backgroundKinds` в schema.ts):
 * команда, которая сама не кончится (сервер разработки, наблюдение за файлами), подписка, которая сама не кончится
 * (страница, опубликованная инструментом Artifact, и наблюдатель старше любого монитора Claude, T-215), и пробуждение,
 * которое Claude запланировал сам (`session_crons`). Сервер и подписку Claude не ждёт — на доске их подписи нет.
 */
export const BACKGROUND_SERVER = 'server';
export const BACKGROUND_WATCH = 'watch';
export const BACKGROUND_WAKEUP = 'wakeup';
export const BACKGROUND_PEER = 'peer';

const AGENT_KINDS: ReadonlySet<string> = new Set(['subagent', 'workflow', 'teammate', 'cloud session']);
const COMMAND_KINDS: ReadonlySet<string> = new Set(['shell', 'monitor']);

/**
 * Что ждёт Claude в состоянии background — по видам работы (`background_kinds`): только субагенты — «ждёт субагентов»,
 * только команды — «ждёт фоновую команду» / «ждёт фоновые команды», только пробуждение — «ждёт таймер»; смесь,
 * вызов MCP или виды не известны — «ждёт фоновую работу».
 */
export function backgroundLabel(kinds?: readonly string[] | null): string {
  const k = Array.isArray(kinds) ? kinds : [];
  if (!k.length) return SESSION_STATE_LABEL.background;
  if (k.every((x) => AGENT_KINDS.has(x))) return 'ждёт субагентов';
  if (k.every((x) => COMMAND_KINDS.has(x))) return k.length > 1 ? 'ждёт фоновые команды' : 'ждёт фоновую команду';
  if (k.every((x) => x === BACKGROUND_WAKEUP)) return 'ждёт таймер';
  if (k.every((x) => x === BACKGROUND_PEER)) return 'ждёт другой чат';
  return SESSION_STATE_LABEL.background;
}

/** Сессия спит у лимита (T-101, `SessionInfo.asleep`): её ход ждёт сброса между двумя шагами. */
export const ASLEEP_LABEL = 'спит до сброса лимита';
/** Сессия усыплена после простоя (T-312, `state: 'ended'`, `end_reason: 'idle'`): процесс остановлен, просыпается при сообщении. */
export const IDLE_ASLEEP_LABEL = 'спит после простоя';
/** Состояния, поверх которых видно, что сессия спит: «ждёт тебя» и «нужен твой ответ» важнее — они зовут человека. */
const ASLEEP_OVER: ReadonlySet<SessionState> = new Set<SessionState>(['starting', 'running', 'background', 'limit']);

/** Сессия спит у лимита, и это главное о ней сейчас. */
export function sessionAsleep(s: { state: SessionState; asleep?: string }): boolean {
  return !!s.asleep && ASLEEP_OVER.has(s.state);
}

/**
 * Сессия закрытой задачи ждёт в автоматической очереди слияния без препятствий и вопросов (T-365, `waitsForMerge`):
 * сиреневый знак сходящихся веток, не зовёт.
 */
export const MERGE_WAIT_SESSION_LABEL = 'ждёт слияния';
/**
 * Сессия закрытой задачи прямо сейчас сливает ветку или прогоняет проверки слияния (T-378, `isMergingSession`):
 * тот же статичный сиреневый знак сходящихся веток, не зовёт.
 */
export const MERGE_ACTIVE_SESSION_LABEL = 'идёт слияние';
/**
 * Сессия закрытой задачи ждёт окончания активной выкладки после слияния без вопросов (T-365, T-378, `waitsForRelease`):
 * статичная бирюзовая стрелка выкладки, не зовёт.
 */
export const RELEASE_WAIT_SESSION_LABEL = 'идёт выкладка';
/**
 * Финальное состояние сессии закрытой задачи после успешной выкладки, до автозакрытия сессии (T-378):
 * статичная зелёная галочка, не зовёт. Только для интерфейса (не печатать в CLI — содержит «заверш…» из `DONE_MARKER_RE`).
 */
export const RELEASE_DONE_SESSION_LABEL = 'выкладка завершена';
/**
 * Финальное состояние сессии закрытой задачи без команды выкладки (анализ, «только слияние», «без выкладки»),
 * до автозакрытия сессии (T-378): статичная зелёная галочка, не зовёт.
 */
export const TASK_CLOSED_SESSION_LABEL = 'задача закрыта';
/** Подписи активной починки сбоя слияния или выкладки во 2-й строке списка сессий (T-378): обычный зелёный круг работы. */
export const REPAIR_CONFLICT_LABEL = 'чинит конфликт';
export const REPAIR_MERGE_CHECK_LABEL = 'чинит проверку слияния';
export const REPAIR_RELEASE_LABEL = 'чинит выкладку';

/** Порядок списка «Сессии» (T-180): переключатель над списком; выбор хранит этот браузер. */
export const SESSIONS_ORDER_LABEL = { state: 'по состоянию', project: 'по проектам', flat: 'без групп' } as const;
export type SessionsOrder = keyof typeof SESSIONS_ORDER_LABEL;

/** Группы списка «Сессии» в порядке «по состоянию» (T-180), сверху вниз; пустой группы нет. */
export const SESSIONS_GROUP_LABEL = { calls: 'Ждут тебя', work: 'Работают', still: 'Стоят' } as const;
export type SessionsGroup = keyof typeof SESSIONS_GROUP_LABEL;

/** Основной агент сессий (T-229, T-249, `AgentKind`): выбор в настройках и пометка сессии не на Claude Code. */
export const AGENT_LABEL: Record<AgentKind, string> = { claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity' };

// ---------- роли агентов (T-293) ----------------------------------------------

/** Когда зовут роль: по теме её «Когда звать», при переписи архитектуры по трём признакам, в глухом тупике. */
export const ROLE_TRIGGER_LABEL: Record<RoleTrigger, string> = { topic: 'по теме', architecture: 'перепись архитектуры', stuck: 'глухой тупик' };
/** Как зовут: без вопроса (согласие дано в настройках) или после ответа человека. */
export const ROLE_CALL_LABEL: Record<RoleCall, string> = { auto: 'автовызов', ask: 'по согласию' };
/** Права роли: правит файлы или только советует (режим плана). */
export const ROLE_ACCESS_LABEL: Record<RoleAccess, string> = { edit: 'правит файлы', advice: 'только совет' };
/** Чем кончился вызов роли — журнал вызовов. */
export const ROLE_CALL_STATUS_LABEL: Record<RoleCallStatus, string> = {
  done: 'ответила',
  failed: 'упала',
  stopped: 'остановлена',
  interrupted: 'остановлена человеком',
  skipped: 'пропущена',
};
export const LAUNCH_AGENT_LABEL: Record<LaunchAgentSetting, string> = {
  task_agent: 'Реализация',
  analysis_agent: 'Анализ',
  project_chat_agent: 'Чат в проекте',
  loose_chat_agent: 'Чат без проекта',
};
/** Агент как его называет предложение (T-243): «Claude не ответил», «Codex не запустился» — фоновые вызовы и их отказы. */
export const AGENT_WHO: Record<AgentKind, string> = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity' };
/** Кто называет задачи и ищет связи (T-243, `BoardSettings.link_agent`): null — основной агент. */
export const LINK_AGENT_LABEL = { main: 'Основной агент', claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity' } as const;
/** «Работает» сессии на агенте не Claude Code (T-249): «Codex работает», «Antigravity работает»; у Claude Code — общая подпись состояния. */
export function agentRunningLabel(agent: AgentKind): string {
  return agent === 'claude' ? SESSION_STATE_LABEL.running : `${AGENT_WHO[agent]} работает`;
}
/** «Работает» сессии на Codex (T-229): то же, что `agentRunningLabel('codex')`. */
export const CODEX_RUNNING_LABEL = 'Codex работает';

/**
 * Подпись состояния сессии; у background — что именно Claude ждёт (`backgroundLabel`); спит у лимита — `ASLEEP_LABEL`;
 * усыплена после простоя — `IDLE_ASLEEP_LABEL`; сессия на другом агенте (`agent`: Codex, Antigravity) работает — `agentRunningLabel`.
 */
export function sessionStateLabel(s: { state: SessionState; background_kinds?: readonly string[] | null; asleep?: string; agent?: string; end_reason?: string }): string {
  if (sessionAsleep(s)) return ASLEEP_LABEL;
  if (s.state === 'ended' && s.end_reason === 'idle') return IDLE_ASLEEP_LABEL;
  if (s.state === 'running' && (s.agent === 'codex' || s.agent === 'antigravity')) return agentRunningLabel(s.agent);
  return s.state === 'background' ? backgroundLabel(s.background_kinds) : SESSION_STATE_LABEL[s.state];
}

/** Время простоя для настроек и журнала сервера (T-312): 240 → «4 ч», 90 → «1 ч 30 мин», 45 → «45 мин». */
export function idleSleepDuration(minutes: number): string {
  const m = Math.max(1, Math.round(minutes));
  const h = Math.floor(m / 60);
  const rem = m % 60;
  if (!h) return `${rem} мин`;
  if (!rem) return `${h} ч`;
  return `${h} ч ${rem} мин`;
}

/** Чат без задачи (`SessionInfo.chat`) на вкладке доски — со временем начала: «Чат 21:40». */
export const CHAT_LABEL = 'Чат';
/** Он же в уведомлениях и выводе CLI: «чат без задачи: процесс Claude упал …». */
export const CHAT_REF = 'чат без задачи';

/**
 * Чат без проекта (T-200, `SessionInfo.loose`): заголовок его группы внизу «Сессий» — «Без проекта»; в строке, в
 * уведомлениях и в выводе сервера на месте имени проекта — «без проекта · чат без задачи: …».
 */
export const LOOSE_HEAD = 'Без проекта';
export const LOOSE_REF = 'без проекта';

/**
 * Выводы закрытого чата в оглавлении решений (T-176, `qed chat-notes`): строка вне задач начинается так —
 * «из чата «Почему не пришёл товар»: факт: …». Слово основы — как в разделе «На чём стоит» записи (T-136).
 */
export const CHAT_NOTE_FROM = 'из чата';
export const CHAT_NOTE_BASIS_WORD = { fact: 'факт', assumption: 'допущение', taste: 'вкус' } as const;
/** Чат без названия в строке вывода. */
export const CHAT_UNTITLED = 'без названия';

// ---------- чат сессии (T-053) -------------------------------------------------

/** Действие инструмента Claude Code в строке чата: «Команда · npm test», «Правка · src/app.ts». */
export const CHAT_TOOL_LABEL: Record<string, string> = {
  Bash: 'Команда',
  PowerShell: 'Команда',
  Read: 'Чтение',
  Write: 'Запись',
  Edit: 'Правка',
  MultiEdit: 'Правка',
  NotebookEdit: 'Правка',
  Glob: 'Поиск файлов',
  Grep: 'Поиск',
  WebFetch: 'Страница',
  WebSearch: 'Поиск в сети',
  Agent: 'Агент',
  Task: 'Агент',
  mcp__qed__call_agent: 'Агент',
  mcp__qed__start_agent: 'Агент',
  mcp__qed__wait_agent: 'Ожидание агента',
  mcp__qed__send_to_agent: 'Сообщение агенту',
  mcp__qed__read_agent: 'Чтение отчёта агента',
  mcp__qed__stop_agent: 'Остановка агента',
  mcp__qed__reply_to_parent: 'Ответ родителю',
  mcp__qed__list_agents: 'Список агентов',
  mcp__qed__list_chats: 'Список чатов',
  mcp__qed__read_chat: 'Чтение чата',
  mcp__qed__send_to_chat: 'Сообщение в чат',
  mcp__qed__watch_chat: 'Подписка на чат',
  mcp__qed__close_chat: 'Закрытие чата',
  mcp__qed__attach_file: 'Файлы',
  Skill: 'Навык',
  ToolSearch: 'Инструменты',
  AskUserQuestion: 'Вопрос',
  ExitPlanMode: 'План',
  EnterPlanMode: 'Режим плана',
  TodoWrite: 'Список дел',
  TaskCreate: 'Список дел',
  TaskUpdate: 'Список дел',
  TaskList: 'Список дел',
  TaskGet: 'Список дел',
  TaskOutput: 'Вывод',
  BashOutput: 'Вывод',
  TaskStop: 'Остановка',
  KillShell: 'Остановка',
  SendMessage: 'Сообщение агенту',
  Monitor: 'Наблюдение',
  ScheduleWakeup: 'Ожидание',
  Workflow: 'Сценарий',
  EnterWorktree: 'Рабочая копия',
  ExitWorktree: 'Рабочая копия',
  SendUserFile: 'Файлы',
  // Codex (T-229, T-348): a picture it made and extra permission requests
  ImageGeneration: 'Картинка',
  Permissions: 'Права доступа',
  // Antigravity (T-250): the model's thought, folded into a row
  Thinking: 'Размышление',
};

/**
 * Подпись инструмента: из словаря; инструмент сервера MCP `mcp__antigravity__ask-gemini` — «antigravity · ask-gemini»,
 * а с именем, как у сервера (`mcp__codex__codex`), — просто «codex»; незнакомый — его имя.
 */
export function toolLabel(name: string): string {
  const known = CHAT_TOOL_LABEL[name];
  if (known) return known;
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
  if (!mcp) return name;
  return mcp[1] === mcp[2] ? mcp[1] : `${mcp[1]} · ${mcp[2]}`;
}

/** Состояние агента в списке агентов чата. */
export const CHAT_AGENT_STATE_LABEL: Record<ChatAgentState, string> = {
  running: 'работает',
  needs_input: 'нужен твой ответ',
  done: 'закончил',
  failed: 'упал',
  stopped: 'остановлен',
};

/** Вид файла, который Claude назвал в чате (T-206): вторая строка кнопки файла — «Таблица · 24 КБ». */
export const CHAT_FILE_KIND_LABEL: Record<ChatFileKind, string> = {
  image: 'Картинка',
  video: 'Видео',
  audio: 'Звук',
  table: 'Таблица',
  doc: 'Документ',
  pdf: 'PDF',
  page: 'Страница',
  file: 'Файл',
};

/**
 * Вид отправленного файла без вида чата по его формату в просмотрщике (T-309, `FileFormat` в ui/src/components/chat/fileview.ts):
 * вторая строка кнопки — «Текст · 2 КБ», «База данных · 4 МБ»; формата нет здесь — «Файл».
 */
export const CHAT_FILE_FORMAT_LABEL: Readonly<Record<string, string>> = {
  text: 'Текст',
  markdown: 'Заметка',
  sqlite: 'База данных',
  zip: 'Архив',
};

/** Режим разрешений Claude Code (`permission-mode` журнала) в шапке чата; незнакомый — как есть. */
export const PERMISSION_MODE_LABEL: Record<string, string> = {
  bypassPermissions: 'всё разрешено',
  acceptEdits: 'правки разрешены',
  default: 'спрашивает разрешения',
  plan: 'режим плана',
  auto: 'автоматический',
  dontAsk: 'без разрешений',
};

/** Известные `end_reason`: свои (state.ts) и причины SessionEnd от Claude Code (https://code.claude.com/docs/en/hooks). */
const END_REASON_LABEL: Record<string, string> = {
  'server restart': 'сервер перезапустился',
  'server shutdown': 'сервер остановлен',
  killed: 'остановлена вручную',
  idle: 'усыплена из-за простоя',
  'task closed': 'задача закрыта',
  'chat closed': 'чат закрыт агентом',
  exit: 'процесс вышел',
  'session-end': 'сессия закончилась',
  clear: 'очищена командой /clear',
  resume: 'переключена командой /resume',
  logout: 'выход из аккаунта',
  prompt_input_exit: 'выход из Claude Code',
  bypass_permissions_disabled: 'выход из Claude Code',
  other: 'другая причина',
};

/** «exit 1» → «код выхода 1»; «killed (exit 137)» → «остановлена вручную, код выхода 137»; незнакомое — как есть. */
export function endReasonLabel(reason: string | undefined | null): string {
  const r = (reason ?? '').trim();
  if (!r) return '';
  if (END_REASON_LABEL[r]) return END_REASON_LABEL[r];
  const exit = /^exit (\d+)$/.exec(r);
  if (exit) return `код выхода ${exit[1]}`;
  const tail = /^(.+?) \(exit (\d+)\)$/.exec(r);
  if (tail) return `${endReasonLabel(tail[1])}, код выхода ${tail[2]}`;
  return r;
}

// ---------- лимиты Claude -----------------------------------------------------

/** Окна лимитов подписки Claude — в подробностях: «5 часов · 34 %». Окно одной модели — `limitWindowLabel`. */
export const LIMIT_WINDOW_LABEL: Record<LimitWindowKind, string> = {
  five_hour: '5 часов',
  seven_day: 'Неделя',
  seven_day_model: 'Неделя',
};

/** Те же окна коротко — на полосе, где места мало: «5 ч 34 %». */
export const LIMIT_WINDOW_SHORT_LABEL: Record<LimitWindowKind, string> = {
  five_hour: '5 ч',
  seven_day: 'неделя',
  seven_day_model: 'модель',
};

/** Подпись окна с моделью: «Неделя, Fable» / коротко «Fable»; у остальных окон — подписи выше. */
export function limitWindowLabel(w: { kind: LimitWindowKind; model?: string }, short = false): string {
  const model = oneLine(w.model ?? '');
  if (w.kind === 'seven_day_model' && model) return short ? model : `${LIMIT_WINDOW_LABEL.seven_day_model}, ${model}`;
  return short ? LIMIT_WINDOW_SHORT_LABEL[w.kind] : LIMIT_WINDOW_LABEL[w.kind];
}

/** Окно, из-за которого агенты спят (T-101): «лимит на 5 часов», «недельный лимит» — как в ошибке Claude Code. */
export const LIMIT_SLEEP_WINDOW_LABEL: Record<LimitWindowKind, string> = {
  five_hour: 'лимит на 5 часов',
  seven_day: 'недельный лимит',
  seven_day_model: 'недельный лимит модели',
};

/** То же у сна сессий на Codex (T-232): у Codex свои лимиты, не лимиты Claude. */
export const CODEX_LIMIT_SLEEP_WINDOW_LABEL: Record<LimitWindowKind, string> = {
  five_hour: 'лимит Codex на 5 часов',
  seven_day: 'недельный лимит Codex',
  seven_day_model: 'недельный лимит модели Codex',
};

/** То же у сна сессий на Antigravity (T-249): у него свои лимиты, по группам моделей Google. */
export const AGY_LIMIT_SLEEP_WINDOW_LABEL: Record<LimitWindowKind, string> = {
  five_hour: 'лимит Antigravity на 5 часов',
  seven_day: 'недельный лимит Antigravity',
  seven_day_model: 'недельный лимит модели Antigravity',
};

/** Окна сна у лимита по агенту (T-249): у каждого агента свои лимиты. */
export const LIMIT_SLEEP_WINDOW_LABELS: Record<AgentKind, Record<LimitWindowKind, string>> = {
  claude: LIMIT_SLEEP_WINDOW_LABEL,
  codex: CODEX_LIMIT_SLEEP_WINDOW_LABEL,
  antigravity: AGY_LIMIT_SLEEP_WINDOW_LABEL,
};

/** Причина снижения порога сна у лимита (T-273): «работают 6 сессий и 2 субагента, темп 2,3 %/мин»; '' — спокойная работа. */
export function sleepThresholdReason(t: SleepThresholdInfo): string {
  const parts: string[] = [];
  const load: string[] = [];
  if (t.sessions > 0) load.push(`${t.sessions} ${plural(t.sessions, ['сессия', 'сессии', 'сессий'])}`);
  if (t.subagents > 0) load.push(`${t.subagents} ${plural(t.subagents, ['субагент', 'субагента', 'субагентов'])}`);
  if (load.length && (t.sessions + t.subagents > 1 || t.subagents > 0)) {
    const count = t.sessions > 0 ? t.sessions : t.subagents;
    const single = load.length === 1 && count % 10 === 1 && count % 100 !== 11;
    parts.push(`${single ? 'работает' : 'работают'} ${load.join(' и ')}`);
  }
  if (t.burn_per_min >= 0.5) {
    parts.push(`темп ${t.burn_per_min.toFixed(1).replace('.', ',')} %/мин`);
  }
  return parts.join(', ');
}

/** Короткая строка действующего порога сна (T-273): «порог 95 % — работают 6 сессий» / «порог 99 %». */
export function sleepThresholdText(t: SleepThresholdInfo): string {
  const why = sleepThresholdReason(t);
  return why ? `порог ${t.at} % — ${why}` : `порог ${t.at} %`;
}

/** Пояснение аварийного сна после остановки сессии на лимите (T-273). */
export const LIMIT_SLEEP_EMERGENCY_TEXT = 'сессия остановилась на лимите';

/** Почему цифр нет или они старые: «что не так → что сделать» (или что доска сделает сама). */
export const LIMITS_PROBLEM_LABEL: Record<LimitsProblem, string> = {
  'no-login': 'Claude Code не вошёл по подписке → войди в Claude Code с подпиской Pro или Max',
  expired: 'вход Claude Code истёк → напиши что-нибудь в любой сессии Claude: он обновит вход, и цифры вернутся',
  'rate-limited': 'Anthropic просит спрашивать реже — повторю позже сам',
  offline: 'нет связи с Anthropic — повторю через несколько минут',
  failed: 'Anthropic не отдал лимиты — повторю через несколько минут',
};

// ---------- голосовой ввод и сеть (T-105) -------------------------------

/** Виды прокси — названиями протоколов, как их пишут сайты прокси. */
export const PROXY_KIND_LABEL: Record<ProxyKind, string> = { http: 'HTTP', https: 'HTTPS', socks4: 'SOCKS4', socks5: 'SOCKS5' };

/** Кто распознаёт запись (T-169) — сегмент «Распознаёт» в настройках. */
export const VOICE_ENGINE_LABEL: Record<VoiceEngine, string> = { local: 'Локально на ПК', openrouter: 'OpenRouter', openai: 'OpenAI и совместимые', codex: 'ChatGPT через Codex (экспериментально)' };

export const NETWORK_MODE_LABEL: Record<NetworkMode, string> = {
  direct: 'Напрямую',
  'prefer-proxy': 'Сначала через прокси',
  'strict-proxy': 'Только через прокси',
};

export const NETWORK_SCOPE_LABEL: Record<NetworkScope, string> = {
  shared: 'Общий',
  split: 'Раздельный',
};

export const NETWORK_AGENT_MODE_LABEL: Record<NetworkAgentMode, string> = {
  direct: 'Напрямую',
  proxy: 'Через прокси',
};

/** Прокси одной строкой без пароля: «SOCKS5 1.2.3.4:1080, с логином»; вид не назван — «1.2.3.4:1080». */
export function proxyLabel(p: ProxyView): string {
  const host = p.host.includes(':') ? `[${p.host}]` : p.host;
  return `${p.kind ? `${PROXY_KIND_LABEL[p.kind]} ` : ''}${host}:${p.port}${p.login ? ', с логином' : ''}`;
}

// ---------- другие модели и второе мнение (T-072) ---------------------------------

/** Названия моделей других компаний — как их пишут сами компании. */
export const HELPER_LABEL: Record<HelperId, string> = { codex: 'Codex', antigravity: 'Antigravity', claude: 'Claude' };

/** Кто стоит за моделью: строка настроек «что даёт модель и куда уйдут правки». */
export const HELPER_VENDOR_LABEL: Record<HelperId, string> = { codex: 'OpenAI', antigravity: 'Google', claude: 'Anthropic' };

/** Состояние подключения — после названия: «Codex — подключён». */
export const HELPER_STATE_LABEL: Record<HelperState, string> = {
  missing: 'не установлен',
  off: 'не подключён',
  checking: 'проверяю вход…',
  ready: 'подключён',
  'no-login': 'не выполнен вход',
  'api-key': 'подключён по ключу API',
  blocked: 'недоступен в твоей стране',
  failed: 'вход не проверен',
};

/** Как войти, когда входа нет: «что сделать» одной строкой (у Codex рядом ещё кнопка «Войти»). */
export const HELPER_LOGIN_HINT: Record<HelperId, string> = {
  codex: 'войди кнопкой «Войти» или командой codex login в терминале',
  antigravity: 'набери agy в терминале и войди в аккаунт Google',
  claude: 'набери claude в терминале и войди командой /login',
};

/** Как поставить программу, когда её нет. */
export const HELPER_INSTALL_HINT: Record<HelperId, string> = {
  codex: 'поставь Codex CLI: npm install -g @openai/codex',
  antigravity: 'поставь Antigravity CLI — команда agy должна запускаться в терминале',
  claude: 'поставь Claude Code с claude.ai — команда claude должна запускаться в терминале',
};

/** Почему у подключённой модели нет свежих лимитов: «что не так → что сделать» (или что доска сделает сама). */
export const HELPER_LIMITS_PROBLEM_LABEL: Record<HelperLimitsProblem, string> = {
  'no-login': 'не выполнен вход → войди и нажми «Проверить снова» в настройках',
  'api-key': 'вход по ключу API — лимитов подписки нет, платишь за запросы',
  'stale-login': 'вход Antigravity истёк и сам не обновился → набери agy в терминале',
  unsupported: 'при этом способе входа лимиты Antigravity не видны',
  blocked: 'недоступен в твоей стране — так ответил Google',
  'rate-limited': 'просят спрашивать реже — повторю позже сам',
  offline: 'нет связи — повторю через несколько минут',
  failed: 'лимиты не получены — повторю через несколько минут',
  expired: 'вход Claude Code истёк → напиши что-нибудь в любой сессии Claude: он обновит вход, и цифры вернутся',
};

/** Кнопка и заголовок: проверка правок задачи живыми субагентами (T-395). */
export const REVIEW_LABEL = 'Ревью';

// ---------- настройки ---------------------------------------------------------

/** Глубина размышлений Claude (уровни `--effort` Claude Code) — деления ползунка в настройках, от быстрой к самой вдумчивой. */
export const EFFORT_LABEL: Record<EffortLevel, string> = {
  low: 'низкая',
  medium: 'средняя',
  high: 'высокая',
  xhigh: 'очень высокая',
  max: 'максимальная',
};

/** Режим передачи инструкций профиля модели (T-321) — сегмент в форме профиля. */
export const PROFILE_PROMPT_MODE_LABEL: Record<ProfilePromptMode, string> = {
  background: 'В фоне',
  both: 'В фоне и в чат',
  chat: 'Только в чат',
};

/** Режим отправки сообщений пользователя в профиле модели (T-328) — сегмент в форме профиля. */
export const PROFILE_SEND_MODE_LABEL: Record<ProfileSendMode, string> = {
  text: 'Текстом',
  file: 'Через файл',
};

/** Глубина размышлений Codex (T-229, его уровни `ReasoningEffort`) — деления ползунка, от быстрой к самой вдумчивой. */
export const CODEX_EFFORT_LABEL: Record<CodexEffort, string> = {
  none: 'без размышлений',
  minimal: 'минимальная',
  low: 'низкая',
  medium: 'средняя',
  high: 'высокая',
  xhigh: 'очень высокая',
  max: 'максимальная',
  ultra: 'предельная',
};

/** Почему списка моделей Codex нет или он старый (T-229): «что не так → что сделать». */
export const CODEX_MODELS_PROBLEM_LABEL: Record<CodexModelsProblem, string> = {
  'no-codex': 'Codex не найден → установи его (npm install -g @openai/codex), и список моделей появится',
  'no-login': 'Codex не вошёл → набери в терминале codex login, и список моделей появится',
  timeout: 'Codex не ответил вовремя → закрой настройки и открой снова через несколько секунд',
  failed: 'список моделей Codex не получен → закрой настройки и открой снова через несколько секунд',
};

/** «Ничего не выбрано» у модели Codex (T-229): настройки и меню сессии. */
export const CODEX_MODEL_UNSET_LABEL = 'Как решит Codex';
/** «Ничего не выбрано» у глубины Codex в меню сессии: уровень модели. */
export const CODEX_EFFORT_UNSET_LABEL = 'Как у модели';
/** Почему нет списка команд сессии на Codex (T-229): коды — те же, что у Claude Code. */
export const CODEX_COMMANDS_PROBLEM_LABEL: Record<ModelsProblem, string> = {
  'no-claude': 'Codex не найден → установи его, и команды появятся',
  timeout: 'Codex не ответил вовремя → сотри «/» и набери снова через несколько секунд',
  'old-claude': 'эта версия Codex не отдаёт список команд → обнови Codex',
  failed: 'список команд не получен → сотри «/» и набери снова через несколько секунд',
};

/** Глубина размышлений Antigravity (T-249, его `--effort`) — деления ползунка, от быстрой к самой вдумчивой. */
export const AGY_EFFORT_LABEL: Record<AgyEffort, string> = {
  low: 'низкая',
  medium: 'средняя',
  high: 'высокая',
  xhigh: 'очень высокая',
  max: 'максимальная',
};

/** Почему списка моделей Antigravity нет или он старый (T-249): «что не так → что сделать». */
export const AGY_MODELS_PROBLEM_LABEL: Record<AgyModelsProblem, string> = {
  'no-agy': 'Antigravity не найден → установи Antigravity CLI (agy), и список моделей появится',
  'no-login': 'Antigravity не вошёл → набери в терминале agy и войди в Google, и список моделей появится',
  timeout: 'Antigravity не ответил вовремя → закрой настройки и открой снова через несколько секунд',
  failed: 'список моделей Antigravity не получен → закрой настройки и открой снова через несколько секунд',
};

/** «Ничего не выбрано» у модели Antigravity (T-249): настройки и меню сессии. */
export const AGY_MODEL_UNSET_LABEL = 'Как решит Antigravity';
/** Почему нет списка команд сессии на Antigravity (T-249): коды — те же, что у Claude Code. */
export const AGY_COMMANDS_PROBLEM_LABEL: Record<ModelsProblem, string> = {
  'no-claude': 'Antigravity не найден → установи его, и команды появятся',
  timeout: 'Antigravity не ответил вовремя → сотри «/» и набери снова через несколько секунд',
  'old-claude': 'эта версия Antigravity не отдаёт список команд → обнови Antigravity',
  failed: 'список команд не получен → сотри «/» и набери снова через несколько секунд',
};

/** Почему нет списка команд по агенту сессии (T-249): у Claude Code — `COMMANDS_PROBLEM_LABEL`. */
export function commandsProblemLabel(agent: AgentKind): Record<ModelsProblem, string> {
  return agent === 'codex' ? CODEX_COMMANDS_PROBLEM_LABEL : agent === 'antigravity' ? AGY_COMMANDS_PROBLEM_LABEL : COMMANDS_PROBLEM_LABEL;
}

/** Стиль ответов Claude (T-223): кнопки над чатом и в настройках, от самого подробного к самому короткому. */
export const ANSWER_STYLE_LABEL: Record<AnswerStyle, string> = {
  default: 'Обычный',
  sut: 'Суть',
  adhd: 'СДВГ',
};

/** Чем стили отличаются — подсказка кнопки: что человек увидит в ответе. */
export const ANSWER_STYLE_HINT: Record<AnswerStyle, string> = {
  default: 'как пишет агент сам',
  sut: 'главное первой строкой, детали списком',
  adhd: 'итог, твоё действие и главная оговорка, до 3 строк',
};

/** Почему списка моделей Claude Code нет или он старый: «что не так → что сделать». */
export const MODELS_PROBLEM_LABEL: Record<ModelsProblem, string> = {
  'no-claude': 'Claude Code не найден → установи его, и список моделей появится',
  timeout: 'Claude Code не ответил вовремя → закрой настройки и открой снова через несколько секунд',
  'old-claude': 'эта версия Claude Code не отдаёт список моделей → обнови Claude Code',
  failed: 'список моделей не получен → закрой настройки и открой снова через несколько секунд',
};

/** Почему списка команд Claude Code под набранной «/» нет (T-078): «что не так → что сделать». */
export const COMMANDS_PROBLEM_LABEL: Record<ModelsProblem, string> = {
  'no-claude': 'Claude Code не найден → установи его, и команды появятся',
  timeout: 'Claude Code не ответил вовремя → сотри «/» и набери снова через несколько секунд',
  'old-claude': 'эта версия Claude Code не отдаёт список команд → обнови Claude Code',
  failed: 'список команд не получен → сотри «/» и набери снова через несколько секунд',
};

/** `default` в списке моделей Claude Code: модель, которую он выбирает сам. */
export const MODEL_DEFAULT_LABEL = 'По умолчанию';
/** Модель не задана вовсе (пустая в config.yaml): Claude Code берёт свою — из своих настроек или по умолчанию. */
export const MODEL_UNSET_LABEL = 'Как в настройках Claude Code';

/**
 * Модель для человека: имя из списка Claude Code («Opus 5.5»); `default` — «По умолчанию · Opus 5.5» (модель, за которой
 * он сейчас стоит); '' — «Как в настройках Claude Code». Модели нет в списке — её имя как есть, у короткого имени из одних
 * букв — с заглавной («Opus»).
 */
export function modelLabel(value: string, models: readonly ModelOption[]): string {
  if (!value) return MODEL_UNSET_LABEL;
  const m = models.find((x) => x.value === value);
  if (value === 'default') {
    const now = m?.resolved ? models.find((x) => x.value !== 'default' && x.resolved === m.resolved)?.name : undefined;
    return now ? `${MODEL_DEFAULT_LABEL} · ${now}` : MODEL_DEFAULT_LABEL;
  }
  if (m) return m.name;
  return /^[a-z]+$/.test(value) ? value[0].toUpperCase() + value.slice(1) : value;
}

// ---------- провайдеры моделей (T-134) ----------------------------------------

/** Формат API сервиса. Сессии доски ходят через локальный переходник сервера (T-139, T-417). */
export const PROVIDER_FORMAT_LABEL: Record<ProviderFormat, string> = {
  anthropic: 'формат Anthropic',
  'openai-chat': 'формат OpenAI Chat',
  'openai-responses': 'формат OpenAI Responses',
};

/** Режимы ротации пула ключей провайдера (T-417). */
export const POOL_MODE_LABEL: Record<PoolMode, string> = {
  failover: 'До ошибки',
  session: 'По сессиям',
  'round-robin': 'Каждый запрос',
};

/** Короткая честная подсказка под выбранным режимом ротации пула (T-417). */
export const POOL_MODE_HINT: Record<PoolMode, string> = {
  failover: 'Все запросы идут через один ключ. Кэш сохраняется до смены ключа.',
  session: 'Каждая сессия и субагент получают самый свободный ключ и сохраняют кэш до его смены.',
  'round-robin': 'Ключи чередуются на каждый запрос. При смене ключа кэш подсказок теряется и расход может вырасти.',
};

/** Живое состояние одного ключа в пуле (T-417). */
export const PROVIDER_KEY_STATUS_LABEL: Record<ProviderKeyStatus, string> = {
  active: 'Активен',
  ready: 'В резерве',
  cooldown: 'Пауза',
  exhausted: 'Исчерпан',
  invalid: 'Ошибка',
  disabled: 'Выключен',
};

/** Вид события в журнале переключений пула (T-417). */
export const PROVIDER_POOL_EVENT_LABEL: Record<ProviderPoolEvent['kind'], string> = {
  switch: 'Переключение',
  cooldown: 'Пауза',
  exhausted: 'Исчерпан',
  invalid: 'Не принят',
  recovered: 'Восстановлен',
  all_blocked: 'Все ключи заняты',
};

/** Окна лимитов подписки провайдера (T-371, OpenCode Go: 5 часов, неделя, месяц). */
export const PROVIDER_USAGE_WINDOW_LABEL: Record<ProviderUsageWindowKind, string> = {
  five_hour: '5 ч',
  weekly: 'неделя',
  monthly: 'месяц',
};

/** Сервис, который переходник пока не берёт (`BRIDGE_UNFIT_SERVICES`): что не так. */
export const PROVIDER_BRIDGE_UNFIT = 'переходник его пока не берёт: ключ меняется на токен на 30 минут, а вызов инструментов — старого вида';

/** Сессии провайдера формата OpenAI: как они ходят к сервису. */
export const PROVIDER_VIA_BRIDGE = 'сессии идут через переходник сервера QED: Claude Code говорит форматом Anthropic, сервер переводит в формат OpenAI';

/** Уровни размышлений модели провайдера — как на ползунке. */
export const THINK_LEVEL_LABEL: Record<ThinkLevel, string> = {
  off: 'без размышлений',
  minimal: 'минимальная',
  low: 'низкая',
  medium: 'средняя',
  high: 'высокая',
  xhigh: 'очень высокая',
  max: 'максимальная',
};

/** Подпись уровня размышлений профиля для любого агента (T-283): объединяет шкалы Claude Code, Codex и провайдеров. */
export function profileLevelLabel(level: ProfileLevel): string {
  return level in THINK_LEVEL_LABEL ? THINK_LEVEL_LABEL[level as ThinkLevel] : CODEX_EFFORT_LABEL[level as CodexEffort];
}

/** Код уровня вместе с русской подписью (единый источник для подсказок, списков и отказов): «ultra (предельная)». */
export function effortCodeWithLabel(level: ProfileLevel): string {
  return `${level} (${profileLevelLabel(level)})`;
}

/** Список кодов уровней с русскими подписями: «low (низкая), …, ultra (предельная)». */
export function formatEffortCodesWithLabels(levels: readonly ProfileLevel[]): string {
  return levels.map(effortCodeWithLabel).join(', ');
}

/** Явное соответствие верхних русских названий и кодов глубины (T-402). */
export const EFFORT_SCALE_MAP_HINT = 'предельная=ultra, максимальная=max, очень высокая=xhigh';

/** Единое описание параметра глубины размышлений для MCP, CLI и инструкций субагентов (T-402). */
export const SUBAGENT_EFFORT_HINT =
  'Глубина размышлений в пределах уровней выбранной модели (см. list_agents / qed agent --list): ' +
  'low (низкая), medium (средняя), high (высокая), xhigh (очень высокая), max (максимальная); ' +
  'у поддерживающих моделей Codex также ultra (предельная), none (без размышлений), minimal (минимальная); ' +
  'у моделей провайдеров также off (без размышлений), minimal (минимальная). ' +
  `Различие: ${EFFORT_SCALE_MAP_HINT}.`;

/** Подсказка в конце списков list_agents и qed agent --list (без слов-маркеров закрытия задачи). */
export const LIST_AGENTS_EFFORT_LEGEND =
  `Глубина размышлений (effort): ${EFFORT_SCALE_MAP_HINT} — передавай код из строки «уровни: …» выбранной модели.`;

/** Отказ на неизвестный код уровня размышлений (единый для CLI, HTTP и MCP). */
export function unknownEffortError(raw: string): string {
  return (
    `уровень размышлений «${raw}» не знаю → передай код из уровней выбранной модели (list_agents / qed agent --list): ` +
    'low (низкая), medium (средняя), high (высокая), xhigh (очень высокая), max (максимальная); ' +
    'у Codex также ultra (предельная), none (без размышлений), minimal (минимальная); ' +
    'у провайдеров также off (без размышлений), minimal (минимальная)'
  );
}

/** Отказ на уровень, которого нет у конкретной модели (или у модели вовсе нет регулировки). */
export function unsupportedModelEffortError(modelName: string, requested: ProfileLevel, supported: readonly ProfileLevel[]): string {
  if (!supported.length) {
    return `у модели ${modelName} нет регулировки глубины размышлений → убери параметр effort`;
  }
  return `у модели ${modelName} нет глубины «${profileLevelLabel(requested)}» (${requested}) → допустимы: ${formatEffortCodesWithLabels(supported)}`;
}

/** Строка уровней модели для list_agents и qed agent --list: реальные уровни, без регулировки или неизвестный каталог. */
export function formatModelEffortsText(
  efforts: readonly ProfileLevel[] | null | undefined,
  opts?: { defaultEffort?: ProfileLevel | null; prefix?: string },
): string {
  const prefix = opts?.prefix ?? 'уровни';
  if (efforts == null) return `${prefix}: каталог не загружен`;
  if (!efforts.length) return `${prefix}: без регулировки`;
  const def = opts?.defaultEffort && efforts.includes(opts.defaultEffort) ? ` (по умолчанию: ${opts.defaultEffort})` : '';
  return `${prefix}: ${efforts.join(', ')}${def}`;
}

/** Строка настройки уровня самого профиля (отдельно от допустимых уровней его модели). */
export function formatProfileLevelText(level: ProfileLevel | undefined): string {
  return level ? `уровень профиля: ${effortCodeWithLabel(level)}` : 'уровень профиля: не задан';
}

/** Откуда взято поле модели — три уровня подключения и ручная правка. */
export const FIELD_SOURCE_LABEL: Record<FieldSource, string> = {
  service: 'из описания сервиса',
  list: 'из списка сервиса',
  'models.dev': 'из каталога models.dev',
  docs: 'от нейросети, не проверено',
  manual: 'вписано вручную',
};

/** Поля модели провайдера. */
export const MODEL_FIELD_LABEL: Record<ModelField, string> = {
  name: 'название',
  context: 'окно',
  output: 'выход',
  price: 'цены',
  levels: 'уровни размышлений',
  default_level: 'уровень по умолчанию',
};

export const CURRENCY_SIGN: Record<PriceCurrency, string> = { USD: '$', RUB: '₽', CNY: '¥' };

/** Деньги сессии: «$0.0123», «4,20 ₽»; меньше сотой — четыре знака, чтобы копейки не пропадали. */
export function moneyLabel(amount: number, currency: PriceCurrency): string {
  const digits = amount !== 0 && Math.abs(amount) < 0.01 ? 4 : 2;
  if (currency === 'USD') return `$${amount.toFixed(digits)}`;
  return `${amount.toFixed(digits).replace('.', ',')} ${CURRENCY_SIGN[currency]}`;
}

/** Окно и выход модели: «1M», «393K», «200K»; null — «?». */
export function tokensLabel(n: number | null): string {
  if (n == null) return '?';
  if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}K`;
  return String(n);
}

// ---------- канал до VPS (T-033) ----------------------------------------------

/** Состояние канала ПК → VPS: его пишет `QED.exe --tunnel` в `~/.qed/remote/tunnel.state` (src/skills/remote.ts). */
export type TunnelState = 'connecting' | 'up' | 'waiting' | 'off' | 'failed';

/** «Канал до VPS: работает». Те же слова — в меню QED.exe у часов (src/skills/launcher/QED.cs). */
export const TUNNEL_STATE_LABEL: Record<TunnelState, string> = {
  connecting: 'подключается',
  up: 'работает',
  waiting: 'нет связи',
  off: 'выключен',
  failed: 'ошибка',
};

// ---------- доступ с других устройств (T-034) --------------------------------

/** Пункты проверки доступа — раздел «Доступ с других устройств» в настройках доски (`RemoteStatus.checks`). */
export const REMOTE_CHECK_LABEL: Record<RemoteCheckKind, string> = {
  tunnel: 'Канал до VPS',
  dns: 'Адрес',
  cert: 'Сертификат',
  caa: 'Защита адреса',
  path: 'Вход снаружи',
};

/** Сертификат адреса: «Сертификат: действует до 21.01». */
export const CERT_STATE_LABEL: Record<CertState, string> = {
  none: 'нет',
  issuing: 'получаю',
  valid: 'действует',
  renewing: 'продлеваю',
  expired: 'истёк',
  failed: 'не получен',
};

/** Где правят записи DNS домена (T-186) — названия продуктов как есть. */
export const DNS_PROVIDER_LABEL: Record<DnsProviderId, string> = {
  namesilo: 'NameSilo',
  cloudflare: 'Cloudflare',
};

/** Система устройства с мини-агентом (T-314) — названия систем как есть. */
export const AGENT_OS_LABEL: Record<AgentOs, string> = {
  macos: 'macOS',
  windows: 'Windows',
};

/** Подпись системы, которую назвал агент: известная — из AGENT_OS_LABEL, другая — как есть, пустая — «система неизвестна». */
export function agentOsLabel(os: string): string {
  return (AGENT_OS_LABEL as Record<string, string>)[os] ?? (os || 'система неизвестна');
}

/** Что просили у мини-агента (T-314): строки `qed device` и журнала сервера. */
export const DEVICE_JOB_KIND_LABEL: Record<DeviceJobKind, string> = {
  put: 'передача файлов',
  run: 'команда',
  ping: 'проверка связи',
};

/** Где взять ключ: путь по сайту самого регистратора (Cloudflare: токен с правом Zone → DNS → Edit на зону). */
export const DNS_KEY_SOURCE: Record<DnsProviderId, string> = {
  namesilo: 'NameSilo → API Manager → Generate',
  cloudflare: 'Cloudflare → My Profile → API Tokens → Create Token → шаблон «Edit zone DNS»',
};

/** За сколько регистратор публикует изменённую запись на всех своих серверах имён. */
export const DNS_PUBLISH_TIME: Record<DnsProviderId, string> = {
  namesilo: 'до 15 мин',
  cloudflare: 'до 5 мин',
};

/** Привязка устройства — что видит само устройство, пока ПК решает. */
export const PAIR_STATE_LABEL: Record<PairState, string> = {
  waiting: 'ждёт разрешения на ПК',
  approved: 'привязано',
  rejected: 'отклонено на ПК',
  expired: 'время вышло',
};

// ---------- статус работы и Discord Rich Presence (T-316) ---------------------

/** Режим работы пользователя для статуса в Discord и окна настроек. */
export const WORK_MODE_LABEL: Record<WorkPresenceMode, string> = {
  idle: 'не активен',
  writing: 'Пишет в QED',
  waiting_agents: 'Ждёт агентов',
  reviewing: 'Разбирает ответы',
  game: 'В игре',
};

/** Название устройства в статусе работы (без эмодзи — для интерфейса QED). */
export const PRESENCE_CLIENT_LABEL: Record<PresenceClientKind, string> = {
  pc: 'ПК',
  mac: 'Mac',
  android: 'Android',
  ios: 'iPhone',
  device: 'Устройство',
};

/** Состояние локального подключения к Discord Desktop. */
export const DISCORD_RPC_STATUS_LABEL: Record<DiscordRpcStatus, string> = {
  off: 'выключен',
  'no-app-id': 'не указан Application ID',
  connecting: 'подключаюсь к Discord…',
  connected: 'подключён к Discord',
  disconnected: 'Discord не запущен',
  unsupported: 'недоступно на этой системе',
};

/** Формат времени работы за день: 5400000 → «1 ч 30 мин», 45000 → «< 1 мин». */
export function formatWorkDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0 мин';
  const totalMin = Math.floor(ms / 60_000);
  if (totalMin < 1) return '< 1 мин';
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (!h) return `${m} мин`;
  if (!m) return `${h} ч`;
  return `${h} ч ${m} мин`;
}

// ---------- встроенные навыки (T-351, T-385) ----------------------------------

/** Короткие названия встроенных навыков QED в настройках («Для всех проектов» → «Навыки и инструменты»). */
export const BUILTIN_SKILL_LABEL: Record<BuiltinSkillName, string> = {
  'qed-task': 'Старт и ведение задач',
  'qed-done': 'Закрытие задач',
  'qed-review': 'Ревью',
  'qed-release': 'Выкладка проекта',
  'qed-visual': 'Макеты и HTML-отчёты',
  'qed-notify': 'Уведомления на телефон',
  'qed-device': 'Файлы и команды на устройстве',
  'qed-later': 'Отложенные задачи',
  'qed-agent': 'Субагенты в других средах',
  'qed-dispatch': 'Связь чатов и диспетчер задач',
};

/** Краткое пояснение к каждому встроенному навыку (без слов-маркеров закрытия задачи). */
export const BUILTIN_SKILL_HINT: Record<BuiltinSkillName, string> = {
  'qed-task': 'Открытие карточки, опоры и сводка на старте',
  'qed-done': 'Запись решения, слияние ветки и кнопка «Готово»',
  'qed-review': 'Проверка правок задачи живыми субагентами',
  'qed-release': 'Настройка выкладки после слияния ветки',
  'qed-visual': 'Схемы, интервью и адаптивные HTML-файлы',
  'qed-notify': 'Сообщения от агента на привязанные устройства',
  'qed-device': 'Передача файлов и запуск команд через мини-агента',
  'qed-later': 'Запуск задач из очереди по расписанию',
  'qed-agent': 'Запуск Claude Code, Codex, Antigravity и ролей',
  'qed-dispatch': 'Общение чатов, подписка на итог и ночной диспетчер',
};

/** Пометка защищённых базовых навыков, на которых держатся кнопки карточек и доски. */
export const CORE_SKILL_BADGE_LABEL = 'Всегда включён';

/** Режим отправки длинной вставки в чате (T-406, `BoardSettings.long_paste_mode`). */
export const LONG_PASTE_MODE_LABEL: Record<LongPasteMode, string> = {
  file: 'Файлом',
  inline: 'Текстом',
};

// ---------- текст -------------------------------------------------------------

/** Схлопывает пробелы и переводы строк в один пробел. */
export function oneLine(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

/** Одна строка не длиннее `max`: режет по слову, ставит «…». */
export function shorten(s: string, max: number): string {
  const one = oneLine(s);
  if (one.length <= max) return one;
  const cut = one.slice(0, Math.max(1, max - 1));
  const sp = cut.lastIndexOf(' ');
  const head = sp > max / 2 ? cut.slice(0, sp) : cut;
  return `${head.replace(/[\s,.;:—–-]+$/u, '')}…`;
}

// ---------- ошибки Claude Code -------------------------------------------------

const MONTHS: Record<string, string> = { jan: 'янв', feb: 'фев', mar: 'мар', apr: 'апр', may: 'мая', jun: 'июн', jul: 'июл', aug: 'авг', sep: 'сен', oct: 'окт', nov: 'ноя', dec: 'дек' };
const WEEKDAYS: Record<string, string> = { mon: 'пн', tue: 'вт', wed: 'ср', thu: 'чт', fri: 'пт', sat: 'сб', sun: 'вс' };

/**
 * Время сброса, как его пишет Claude Code («6:20pm (Europe/Moscow)», «Nov 1, 12am»), — по-русски: часы 24-часовые,
 * без пояса в скобках (Claude Code пишет время в поясе машины), месяц и день недели — по-русски, «Nov 1» → «1 ноя».
 */
export function resetTimeText(s: string): string {
  let t = s.replace(/\s*\([A-Za-z_]+(?:\/[A-Za-z_+-]+)+\)\s*$/, '').trim();
  t = t.replace(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/gi, (_m, h: string, mm: string | undefined, ap: string) => {
    const hour = (Number(h) % 12) + (ap.toLowerCase() === 'pm' ? 12 : 0);
    return `${String(hour).padStart(2, '0')}:${mm ?? '00'}`;
  });
  t = t.replace(/\b([A-Z][a-z]{2})[a-z]*\.? (\d{1,2})\b/g, (m, mon: string, d: string) => (MONTHS[mon.toLowerCase()] ? `${d} ${MONTHS[mon.toLowerCase()]}` : m));
  return t.replace(/\b([A-Z][a-z]{2})[a-z]*\b/g, (m, day: string) => WEEKDAYS[day.toLowerCase()] ?? m);
}

/**
 * Ошибка API, как Claude Code пишет её в разговор (запись `isApiErrorMessage` журнала, `last_assistant_message`
 * обработчика StopFailure), — по-русски для частых: лимит подписки («You've hit your session limit · resets 6:20pm») —
 * «Claude Code: кончился лимит на 5 часов, сброс в 18:20»; остальное — «Ошибка Claude Code: …». Ошибку сессии на Codex
 * сервер присылает уже словами «Ошибка Codex: …» (codex/session.ts) — она остаётся как есть, без второй приставки (T-241);
 * так же у Antigravity: «Ошибка Antigravity: …», «Antigravity: кончился лимит» (T-249).
 */
export function apiErrorText(s: string): string {
  const one = oneLine(s);
  if (/^(Ошибка (Codex|Antigravity)|Codex|Antigravity):/.test(one)) return shorten(one, 400);
  const m = /^You've hit your (.+?) limit(?: · resets (.+))?$/.exec(one);
  if (m) {
    const what = m[1] === 'session' ? 'лимит на 5 часов' : m[1] === 'weekly' ? 'недельный лимит' : `лимит ${m[1]}`;
    const when = m[2] ? resetTimeText(m[2]) : '';
    return `Claude Code: кончился ${what}${when ? (/^\d{2}:\d{2}$/.test(when) ? `, сброс в ${when}` : `, сброс — ${when}`) : ''}`;
  }
  if (/^API Error: Connection (lost|dropped|refused)|ECONNRESET|ECONNREFUSED/.test(one)) return 'Ошибка Claude Code: связь с Anthropic оборвалась';
  if (/^API Error: \d* ?Overloaded/.test(one)) return 'Ошибка Claude Code: серверы Anthropic перегружены';
  if (/^API Error: Rate limit reached/.test(one)) return 'Ошибка Claude Code: Anthropic ограничил частоту запросов';
  if (/safeguards flagged/.test(one)) return 'Ошибка Claude Code: защита модели отклонила запрос';
  if (/^Please run \/login/.test(one)) return 'Ошибка Claude Code: вход не действует — набери /login';
  return `Ошибка Claude Code: ${shorten(one || 'нет ответа', 400)}`;
}

/** Номер задачи всегда вместе с названием: «T-002 «Кэш ответов API»». Без названия — один номер. */
export function taskRef(id: string, title?: string | null, max = 48): string {
  const t = oneLine(title ?? '');
  return t ? `${id} «${shorten(t, max)}»` : id;
}

/** Русское число: plural(3, ['решение', 'решения', 'решений']) → «решения». */
export function plural(n: number, forms: readonly [string, string, string]): string {
  const a = Math.abs(n) % 100;
  const b = a % 10;
  if (a > 10 && a < 20) return forms[2];
  if (b === 1) return forms[0];
  if (b >= 2 && b <= 4) return forms[1];
  return forms[2];
}

// ---------- аккаунты харнесов (T-418) -----------------------------------------

export const ACCOUNT_STATUS_LABEL: Record<AccountStatus, string> = {
  ready: 'готов',
  stale: 'токен устарел',
  expired: 'вход истёк',
  'no-login': 'вход не выполнен',
  blocked: 'недоступен в стране',
  'api-key': 'по ключу API',
  checking: 'проверяю…',
};

export const ACCOUNT_AUTH_KIND_LABEL: Record<AccountAuthKind, string> = {
  subscription: 'Подписка',
  console: 'Console',
  setup_token: 'Токен на год',
  api_key: 'Ключ API',
  access_token: 'Организация',
  adc: 'Google Cloud',
};

export const ACCOUNT_AUTH_METHOD_LABEL: Record<AccountAuthMethod, string> = {
  claudeai: 'Подписка Claude',
  console: 'Anthropic Console',
  setup_token: 'Токен setup-token',
  anthropic_api_key: 'Ключ API Anthropic',
  chatgpt: 'ChatGPT в браузере',
  chatgpt_device: 'ChatGPT по коду устройства',
  openai_api_key: 'Ключ API OpenAI',
  access_token: 'Токен доступа организации',
  google_code: 'Google по ссылке и коду',
  google_browser: 'Google в браузере',
  gemini_api_key: 'Ключ Gemini API',
  gcp_adc: 'Google Cloud ADC',
};

export const ACCOUNT_LOGIN_PHASE_LABEL: Record<AccountLoginPhase, string> = {
  starting: 'Запуск входа…',
  waiting_browser: 'Идёт вход',
  waiting_device_code: 'Ждёт код устройства',
  waiting_code_paste: 'Ждёт код Google',
  verifying: 'Проверяю аккаунт…',
  duplicate_confirm: 'Повторный вход',
  done: 'Подтвердите аккаунт',
  error: 'Ошибка входа',
};
