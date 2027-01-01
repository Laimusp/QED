/**
 * Built-in stateless Streamable HTTP MCP bridge for QED board sessions (`/mcp?session=<id>`, T-307, D-2026-12-07-T305):
 * exposes `call_agent`, `start_agent`, `wait_agent`, and `list_agents` directly on top of `SubagentManager` (`App.subagents`),
 * so Claude Code, Codex, and Antigravity sessions all call live inter-environment subagents without shell wrappers.
 *
 * Stateless design: no server-side MCP session table that vanishes on QED server restarts — live Claude Code, Codex, and
 * Antigravity sessions keep calling `/mcp?session=<id>` seamlessly after a server restart.
 * Long-running `call_agent` / `wait_agent` calls stream SSE (`text/event-stream`) keepalive comments + progress updates
 * when the client accepts SSE (all three environments do), preventing HTTP header/idle timeouts on 10–60 min runs.
 */
import fs from 'node:fs';
import type http from 'node:http';
import path from 'node:path';
import {
  CHAT_FILES_MAX,
  CHAT_SESSION_HEADER,
  DEFAULT_SUBAGENT_WAKE_POLICY,
  PEER_INTENTS,
  PEER_MESSAGE_MAX,
  QED_MCP_SERVER_NAME,
  SUBAGENT_DEPTH_MAX,
  SUBAGENT_PARENT_MESSAGE_KINDS,
  SUBAGENT_PROMPT_MAX,
  SUBAGENT_WAKE_POLICIES,
  agentOf,
  isPeerMessageIntent,
  isSubagentParentMessageKind,
  isSubagentProgram,
  isSubagentWakePolicy,
  type AgyModel,
  type CodexModel,
  type ModelOption,
  type PeerSendRequest,
  type SubagentProgram,
  type SubagentWaitResponse,
} from '../../shared/api.js';
import {
  AGENT_LABEL,
  CHAT_REF,
  LIST_AGENTS_EFFORT_LEGEND,
  ROLE_ACCESS_LABEL,
  ROLE_CALL_LABEL,
  ROLE_TRIGGER_LABEL,
  SUBAGENT_EFFORT_HINT,
  taskRef,
  toolLabel,
} from '../../shared/labels.js';
import { roleWhere } from '../../shared/roles.js';
import { SESSION_ID_RE, nowIso } from '../../shared/schema.js';
import { providerNameOf, readProfiles, readRoles } from '../../shared/settings.js';
import {
  AGENT_MODES,
  AGENT_TIMEOUT_MAX_MIN,
  AGENT_TIMEOUT_MIN,
  agyChoiceLine,
  agentChoices,
  agentProfileChoices,
  choiceLine,
  codexChoiceLine,
  tokensLine,
} from '../agentrun.js';
import type { App } from '../app.js';
import { packageVersion } from '../app-context.js';
import { HttpError } from '../http-error.js';
import { readHostSpec } from '../agy/launch.js';
import {
  formatAttachmentMarker,
  newGrantId,
  validateAttachPath,
  type StoredAttachmentFile,
} from '../chat/attachments.js';
import { WAIT_SLICE_DEFAULT_MS } from '../subagent.js';

const DEFAULT_PROTOCOL_VERSION = '2025-03-26';

/** True when a blocking `wait_agent`/`call_agent` call must return immediately (terminal status or child paused waiting for parent, P0-1). */
function isWaitSettled(st: Pick<SubagentWaitResponse, 'status' | 'phase'>): boolean {
  return st.status !== 'running' || st.phase === 'waiting_parent';
}
/** Interval for SSE keepalive comments / progress heartbeats during long `call_agent` / `wait_agent` waits. */
export const MCP_SSE_KEEPALIVE_MS = 15_000;
/**
 * Safe single-call wait ceiling for Antigravity callers without an elevated `timeoutSeconds` in `mcp_config.json`
 * (agy defaults to 3m0s): return a non-error progress reply before that cutoff so the caller calls `wait_agent` again (T-337).
 */
export const AGY_MCP_WAIT_CAP_MS = 150_000;
const AGY_MCP_DEFAULT_TIMEOUT_SEC = 180;
const AGY_MCP_TIMEOUT_MARGIN_SEC = 30;

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: string | number | null;
  method?: unknown;
  params?: unknown;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

interface McpToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  };
}

export const QED_MCP_TOOL_DEFS: readonly McpToolDef[] = [
  {
    name: 'call_agent',
    description:
      'Запустить живого дочернего субагента QED (Claude Code, Codex или Antigravity) с кликабельной плашкой и живым чатом на доске и дождаться его итогового ответа. Для длинных параллельных запусков используй start_agent + wait_agent.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Самодостаточный текст задачи для субагента (UTF-8, до 500 000 символов). Взаимоисключающе с prompt_file.' },
        prompt_file: { type: 'string', description: 'Путь к UTF-8 файлу с текстом задачи (относительно рабочей папки или абсолютный). Взаимоисключающе с prompt.' },
        agent: { type: 'string', enum: ['claude', 'codex', 'antigravity'], description: 'Среда субагента: claude, codex или antigravity. Если не указывать, берётся среда текущей сессии. Не указывай вместе с role.' },
        model: { type: 'string', description: 'Точный идентификатор или название модели/профиля из list_agents (точное имя/id модели запускает чистую модель, а не профиль). Если не указывать, наследуются модель и профиль текущей сессии. Не указывай вместе с role.' },
        provider: { type: 'string', description: 'Идентификатор или точное название провайдера QED (указывается вместе с model, когда модель принадлежит провайдеру).' },
        role: { type: 'string', description: 'Название или id роли из настроек доски («Роли и субагенты»): сама выбирает среду, модель, глубину и права.' },
        desc: { type: 'string', description: 'Короткое описание работы для плашки субагента в чате родителя.' },
        effort: { type: 'string', description: SUBAGENT_EFFORT_HINT },
        mode: {
          type: 'string',
          enum: [...AGENT_MODES],
          description:
            'Уровень прав субагента во всех трёх средах: без mode или full — обычные права из настроек доски (по умолчанию, в том числе для анализа и чтения); read-only («только чтение / без правок / ничего не меняй») — запрет инструментов записи и MCP, но открыто чтение внешних путей без секретов и скрипты анализа вроде Python (предупреждение: Python/shell технически могут менять файлы, субагент обязан не вносить изменений); sandbox («только своя папка / в песочнице / из папки не выходи»; синоним plan) — строгая изоляция в рабочей папке и короткий список команд чтения без Python и внешних путей. Ограничивай только по явной просьбе пользователя.',
        },
        resume: { type: 'string', description: 'UUID дочернего разговора. Уровень ограничений (read-only / sandbox) сохраняется даже после остановки.' },
        no_prompt: { type: 'boolean', description: 'Использовать только модель профиля без его системных инструкций.' },
        cwd: { type: 'string', description: 'Рабочая папка субагента (по умолчанию папка родительской сессии).' },
        timeout_minutes: { type: 'number', description: `Сколько минут ждать ответа (по умолчанию ${AGENT_TIMEOUT_MIN}, максимум ${AGENT_TIMEOUT_MAX_MIN}).` },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'start_agent',
    description:
      'Запустить живого дочернего субагента QED асинхронно: сразу создаёт кликабельную плашку живого чата и возвращает session_id. В событийном режиме (Antigravity и Codex по умолчанию) после запуска не вызывай блокирующий wait_agent — освободи ход, и доска сама разбудит тебя скрытым уведомлением, когда группа субагентов закончит работу.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Самодостаточный текст задачи для субагента (UTF-8, до 500 000 символов). Взаимоисключающе с prompt_file.' },
        prompt_file: { type: 'string', description: 'Путь к UTF-8 файлу с текстом задачи. Взаимоисключающе с prompt.' },
        agent: { type: 'string', enum: ['claude', 'codex', 'antigravity'], description: 'Среда субагента: claude, codex или antigravity. Если не указывать, берётся среда текущей сессии. Не указывай вместе с role.' },
        model: { type: 'string', description: 'Точный идентификатор или название модели/профиля из list_agents (точное имя/id модели запускает чистую модель, а не профиль). Если не указывать, наследуются модель и профиль текущей сессии. Не указывай вместе с role.' },
        provider: { type: 'string', description: 'Идентификатор или точное название провайдера QED (указывается вместе с model, когда модель принадлежит провайдеру).' },
        role: { type: 'string', description: 'Название или id роли из настроек доски («Роли и субагенты»).' },
        desc: { type: 'string', description: 'Короткое описание работы для плашки субагента в чате родителя.' },
        effort: { type: 'string', description: SUBAGENT_EFFORT_HINT },
        mode: {
          type: 'string',
          enum: [...AGENT_MODES],
          description:
            'Уровень прав субагента во всех трёх средах: без mode или full — обычные права из настроек доски (по умолчанию, в том числе для анализа и чтения); read-only («только чтение / без правок / ничего не меняй») — запрет инструментов записи и MCP, но открыто чтение внешних путей без секретов и скрипты анализа вроде Python (предупреждение: Python/shell технически могут менять файлы, субагент обязан не вносить изменений); sandbox («только своя папка / в песочнице / из папки не выходи»; синоним plan) — строгая изоляция в рабочей папке и короткий список команд чтения без Python и внешних путей. Ограничивай только по явной просьбе пользователя.',
        },
        wake_policy: {
          type: 'string',
          enum: [...SUBAGENT_WAKE_POLICIES],
          description:
            'Политика автоматического пробуждения родителя в событийном режиме (Antigravity и Codex): barrier (по умолчанию — одно скрытое пробуждение после окончания всей группы субагентов этого хода), each (пробуждение по мере окончания каждого субагента), manual (без автопробуждения, забирать через read_agent или wait_agent). Срочные question/blocker от субагента будят поверх barrier.',
        },
        resume: { type: 'string', description: 'UUID дочернего разговора. Уровень ограничений (read-only / sandbox) сохраняется даже после остановки.' },
        no_prompt: { type: 'boolean', description: 'Использовать только модель профиля без его системных инструкций.' },
        cwd: { type: 'string', description: 'Рабочая папка субагента (по умолчанию папка родительской сессии).' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'wait_agent',
    description:
      'Дождаться окончания живого субагента, запущенного через start_agent (или прерванного ожидания call_agent), либо проверить его текущий статус без ожидания (non_blocking: true). В событийном режиме Antigravity и Codex используй только non_blocking: true или жди автоматического уведомления без wait_agent.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'UUID разговора субагента из start_agent или call_agent.' },
        timeout_minutes: { type: 'number', description: `Сколько минут ждать (по умолчанию ${AGENT_TIMEOUT_MIN}, максимум ${AGENT_TIMEOUT_MAX_MIN}).` },
        non_blocking: { type: 'boolean', description: 'Если true — сразу вернуть текущий статус и последний шаг без ожидания.' },
      },
      required: ['session_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'send_to_agent',
    description:
      'Отправить уточнение, ответ на вопрос или новое указание живому дочернему субагенту по session_id прямо в текущий ход без остановки (или продолжить тот же разговор, если ход кончился или субагент ждёт ответа родителя). Новой плашки не создаёт.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'UUID разговора субагента из start_agent, call_agent или list_agents(children: true).' },
        message: { type: 'string', description: 'Текст уточнения или ответа для субагента (UTF-8, до 500 000 символов).' },
      },
      required: ['session_id', 'message'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'read_agent',
    description:
      'Прочитать полный отчёт, статус, открытый вопрос и прикреплённые файлы дочернего субагента по session_id без блокировки (поддерживает постраничное чтение offset / max_chars, чтобы не раздувать контекст).',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'UUID разговора субагента из start_agent, call_agent или list_agents(children: true).' },
        offset: { type: 'number', description: 'Смещение в символах для чтения длинного ответа частями (по умолчанию 0).' },
        max_chars: { type: 'number', description: 'Максимум символов за один вызов (от 500 до 120000, по умолчанию 32000).' },
      },
      required: ['session_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'stop_agent',
    description:
      'Остановить дочернего субагента по session_id (например, если задача больше не актуальна или нужно снять ожидание группы barrier).',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'UUID разговора субагента из start_agent, call_agent или list_agents(children: true).' },
        reason: { type: 'string', description: 'Короткая причина остановки (необязательно).' },
      },
      required: ['session_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'list_agents',
    description: 'Показать роли, профили и модели для call_agent / start_agent. При потере ответа на запуск укажи children: true, чтобы узнать номера уже запущенных субагентов.',
    inputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string', enum: ['claude', 'codex', 'antigravity'], description: 'Показать список только для указанной среды (необязательно).' },
        children: { type: 'boolean', description: 'Показать только субагентов этого чата и их session_id для wait_agent.' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'list_chats',
    description:
      'Показать открытые независимые чаты и сессии задач доски QED (их session_id, статус, задачи, открытые вопросы), твои активные подписки на итог и статус разрешения пользователя на автозакрытие.',
    inputSchema: {
      type: 'object',
      properties: {
        all_projects: { type: 'boolean', description: 'Показать открытые чаты всех проектов (по умолчанию — текущий проект и чаты без проекта).' },
        include_ended: { type: 'boolean', description: 'Включить недавно закрытые сессии.' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'read_chat',
    description:
      'Прочитать статус, итог последнего ревью и последний ответ любого открытого/недавнего чата или сессии задачи по session_id или номеру задачи T-NNN (поддерживает offset / max_chars, last_turns и review: true для полного текста замечаний ревью).',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'UUID сессии чата (из list_chats) или номер задачи (например T-429).' },
        repo: { type: 'string', description: 'Путь к проекту, если задача относится к другому проекту (необязательно).' },
        offset: { type: 'number', description: 'Смещение в символах для длинного ответа или отчёта ревью (по умолчанию 0).' },
        max_chars: { type: 'number', description: 'Максимум символов за один вызов (от 500 до 120000, по умолчанию 32000).' },
        last_turns: { type: 'number', description: 'Дополнительно вернуть последние N реплик переписки (от 1 до 20).' },
        review: { type: 'boolean', description: 'true — вернуть полный текст последнего ревью задачи (с постраничным offset / max_chars) вместо последнего ответа чата.' },
        review_agent: { type: 'string', enum: ['codex', 'antigravity', 'claude'], description: 'С review: true — читать отчёт только одного проверяющего.' },
      },
      required: ['target'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'send_to_chat',
    description:
      'Отправить честно подписанное сообщение в другой открытый чат или сессию задачи QED (отображается с подписью отправителя, а не как сообщение человека). Два режима: по умолчанию wake_on_finish: false («отправить и забыть»); с wake_on_finish: true доска сама разбудит этот чат сводкой, когда получатель закончит ход, задаст вопрос, уйдёт в лимит или упадёт. Для закрытия задачи используй intent: "close_task" (проверяется серверный стоп-кран: разрешение пользователя и зелёные проверки; ревью необязательно — управляется флагом require_review).',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'UUID целевого чата (из list_chats) или номер задачи T-NNN.' },
        message: { type: 'string', description: `Текст сообщения (UTF-8, до ${PEER_MESSAGE_MAX} символов).` },
        wake_on_finish: {
          type: 'boolean',
          description: 'false (по умолчанию) — отправить и забыть; true — подписаться на автопробуждение доски, когда целевой чат закончит ход, задаст вопрос, уйдёт в сон по лимиту или упадёт.',
        },
        intent: {
          type: 'string',
          enum: [...PEER_INTENTS],
          description: 'message (по умолчанию) — обычное подписанное сообщение; close_task — подписанная команда закрытия задачи через стоп-кран QED.',
        },
        auto_close_authorized: {
          type: 'boolean',
          description: 'Для intent: "close_task" — подтверждение, что пользователь разрешил закрытие задач в этом чате (дополнительно сверяется сервером).',
        },
        require_review: {
          type: 'boolean',
          description:
            'Для intent: "close_task" — необязательно: true строго требует чистое актуальное ревью; false пропускает проверку ревью (например по просьбе «закрой без ревью»); без флага ревью не обязательно, но если ревью уже запускалось, проверяется его чистота и актуальность.',
        },
        tests_green: {
          type: 'boolean',
          description: 'Для intent: "close_task" (задачи реализации) — подтверждение, что проверки и тесты прошли зелёными.',
        },
        checks_evidence: {
          type: 'string',
          description: 'Для intent: "close_task" — короткая сводка зелёных проверок (например «npm run typecheck и npm test зелёные»).',
        },
        skip_release: { type: 'boolean', description: 'Для intent: "close_task" — закрыть задачу без запуска выкладки.' },
        already_released: { type: 'boolean', description: 'Для intent: "close_task" — задача уже выложена вручную.' },
        wake_if_asleep: { type: 'boolean', description: 'Разбудить целевой чат из сна по простою перед отправкой (по умолчанию true).' },
        repo: { type: 'string', description: 'Путь к проекту при обращении по номеру задачи T-NNN в другом проекте (необязательно).' },
      },
      required: ['target', 'message'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'watch_chat',
    description:
      'Подписаться на автопробуждение доски по окончанию хода/вопросу/лимиту/ошибке другого чата или сессии задачи без отправки сообщения (например сразу после qed open T-NNN --now). С unwatch: true — снять подписку.',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'UUID целевого чата или номер задачи T-NNN.' },
        unwatch: { type: 'boolean', description: 'Если true — отменить активную подписку на указанный чат/задачу.' },
        repo: { type: 'string', description: 'Путь к проекту при обращении по T-NNN в другом проекте (необязательно).' },
      },
      required: ['target'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'close_chat',
    description:
      'Закрыть этот обычный чат (без задачи) после конца текущего хода — только когда пользователь сам явно попросил закрыть чат (например, после создания и запуска задачи). Вызывай в самом конце работы, когда все запрошенные действия выполнены и проверены; после вызова напиши короткий итог без вопросов и закончи ответ. В сессии задачи и у дочернего субагента инструмент не работает.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'attach_file',
    description:
      'Явно прикрепить существующие файлы с диска (TXT, логи, заметки, таблицы, документы, PDF, HTML, архивы, картинки и др.) кнопками в текущий чат доски QED. Случайные пути в тексте не прикрепляют TXT и служебные файлы. Сообщай пользователю, что файл прикреплён, только после успешного ответа этого инструмента.',
    inputSchema: {
      type: 'object',
      properties: {
        files: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: CHAT_FILES_MAX,
          description: `Список путей к существующим файлам на диске (абсолютные, ~/… или относительно рабочей папки; от 1 до ${CHAT_FILES_MAX}).`,
        },
        caption: {
          type: 'string',
          description: 'Короткая подпись к вложению для строки вызова в чате (необязательно).',
        },
      },
      required: ['files'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
];

const QED_MCP_REPLY_TO_PARENT_DEF: McpToolDef = {
  name: 'reply_to_parent',
  description:
    'Передать своему непосредственному родительскому агенту промежуточное обновление (update), вопрос (question) или блокер (blocker). При wait_reply: true (по умолчанию для question/blocker) субагент после конца текущего хода встанет на паузу с нулевым расходом токенов до ответа родителя через send_to_agent или ответа пользователя.',
  inputSchema: {
    type: 'object',
    properties: {
      kind: {
        type: 'string',
        enum: [...SUBAGENT_PARENT_MESSAGE_KINDS],
        description: 'Тип сообщения родителю: update (статус), question (вопрос, будит родителя сразу), blocker (блокер, будит родителя сразу).',
      },
      message: { type: 'string', description: 'Короткий и конкретный текст сообщения родителю.' },
      wait_reply: {
        type: 'boolean',
        description: 'Поставить этого субагента в ожидание ответа родителя после окончания текущего хода (по умолчанию true для question/blocker, false для update).',
      },
    },
    required: ['kind', 'message'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
};

const PEER_CHAT_TOOL_NAMES = new Set(['list_chats', 'read_chat', 'send_to_chat', 'watch_chat']);

const SERVER_INSTRUCTIONS =
  'После обрыва связи продолжай ждать через wait_agent по прежнему session_id. Если номер потерян, вызови list_agents с children: true. Не повторяй запуск. ' +
  'Если во время ожидания пользователь написал сообщение в чат, wait_agent / call_agent вернёт управление без остановки субагента — сначала обработай сообщение пользователя, затем продолжи через wait_agent или уточни субагенту через send_to_agent. ' +
  'Единый MCP-мост доски QED: call_agent и start_agent открывают живой дочерний чат с кликабельной плашкой — без agent и model субагент запускается на среде, модели и профиле текущей сессии, без mode действуют обычные права из настроек доски (другие модели и роли — list_agents, параллельная работа — start_agent + wait_agent, уточнение на лету — send_to_agent, чтение полного отчёта — read_agent, остановка — stop_agent, продолжить — resume); ограничения прав ставь только по явной просьбе пользователя («только чтение / без правок / ничего не меняй» → mode: "read-only", запрет инструментов записи, но открыты чтение внешних путей без секретов и Python/shell для анализа без изменения диска; «только своя папка / в песочнице / из папки не выходи» → mode: "sandbox", строгая папка и короткий список команд чтения без Python; plan — синоним sandbox); для общения между независимыми чатами и диспетчеризации задач используй list_chats, read_chat, send_to_chat (по умолчанию без пробуждения, wake_on_finish: true — с пробуждением доски) и watch_chat вместо прямых HTTP-запросов к /api/sessions; attach_file явно прикрепляет файлы с диска (включая TXT) кнопками в чат; close_chat закрывает текущий обычный чат без задачи по явной просьбе пользователя после конца хода.';

const EVENT_DRIVEN_INSTRUCTIONS =
  'Событийный режим субагентов QED активен: запускай дочерних субагентов через start_agent (wake_policy: "barrier" по умолчанию на группу, "each" на каждого, "manual" без автопробуждения) и освобождай ход без блокирующего wait_agent — доска сама разбудит тебя скрытым уведомлением со сводкой, когда группа закончит работу или пришлёт срочный вопрос/блокер. ' +
  'Для чтения полного отчёта и файлов используй read_agent, для уточнений и ответов на вопросы субагента — send_to_agent, для остановки — stop_agent, для проверки статуса без ожидания — wait_agent(non_blocking: true). ' +
  'Для связи между независимыми чатами и диспетчеризации задач (навык qed-dispatch) используй list_chats, read_chat, send_to_chat (wake_on_finish: false — отправить и забыть; wake_on_finish: true — доска разбудит тебя сводкой по окончании хода/вопросу/лимиту/ошибке) и watch_chat, а для ревью — qed review T-NNN --watch (освободи ход, доска разбудит по итогам). ' +
  'После обрыва связи или перезапуска доски не запускай субагента повторно — потерянные номера можно посмотреть через list_agents(children: true). ' +
  'Без agent и model субагент запускается на среде, модели и профиле текущей сессии, без mode действуют обычные права из настроек доски; ограничения прав (mode: "read-only" / "sandbox") ставь только по явной просьбе пользователя; attach_file прикрепляет файлы с диска кнопками в чат; close_chat закрывает обычный чат без задачи по явной просьбе пользователя.';

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function okTool(text: string): McpToolResult {
  return { content: [{ type: 'text', text }] };
}

function errTool(text: string): McpToolResult {
  return { content: [{ type: 'text', text }], isError: true };
}

function httpErrorText(e: HttpError): string {
  const b = e.body as { error?: unknown; details?: unknown };
  const details = Array.isArray(b.details) ? b.details.filter((d): d is string => typeof d === 'string' && !!d.trim()) : [];
  if (details.length) return details.join('\n');
  return typeof b.error === 'string' && b.error.trim() ? b.error.trim() : `ошибка (HTTP ${e.status})`;
}

/** Extracts the parent call's exact `tool_use_id` from MCP `_meta` (Claude Code `claudecode/toolUseId`, Codex `callId`). */
export function extractMcpToolUseId(params: Record<string, unknown>): string | undefined {
  const meta = isObj(params._meta) ? params._meta : null;
  if (!meta) return undefined;
  for (const key of ['claudecode/toolUseId', 'callId', 'toolUseId', 'tool_use_id']) {
    const v = meta[key];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return undefined;
}

function extractProgressToken(params: Record<string, unknown>): string | number | undefined {
  const meta = isObj(params._meta) ? params._meta : null;
  if (!meta) return undefined;
  const pt = meta.progressToken;
  return typeof pt === 'string' || typeof pt === 'number' ? pt : undefined;
}

function acceptsSse(req: http.IncomingMessage): boolean {
  const accept = req.headers.accept;
  const raw = Array.isArray(accept) ? accept.join(',') : (accept ?? '');
  return /\btext\/event-stream\b/i.test(raw);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} Б`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} КБ`;
  const mb = (bytes / (1024 * 1024)).toFixed(2).replace('.', ',').replace(/,00$/, '');
  return `${mb} МБ`;
}

const AGY_PROBLEM_TEXT: Record<string, string> = {
  'no-agy': 'Antigravity не найден',
  'no-login': 'не выполнен вход в Antigravity',
  timeout: 'Antigravity не ответил вовремя',
  failed: 'не удалось получить список',
};

const KIND_TITLE = {
  profile: 'Профили Claude Code (модель и, если есть, свои инструкции)',
  provider: 'Модели провайдеров для Claude Code (без инструкций)',
  claude: 'Модели Claude Code по подписке (без инструкций)',
} as const;

export interface QedMcpOptions {
  /** Override SSE keepalive interval (ms, tests). */
  keepaliveMs?: number;
  /** Override long-poll wait slice (ms, tests). */
  waitSliceMs?: number;
  /** Override Antigravity single-call wait cap (ms, tests). */
  agyWaitCapMs?: number;
}

export interface UserInputTicket {
  /** Confirm the harness accepted the user's message: interrupts active blocking waits of the parent. */
  confirm(): void;
  /** Cancel/abandon this pending input (error, slash command, Esc) without interrupting active waits. */
  cancel(): void;
}

interface ActiveParentWait {
  interruptedByUser: boolean;
  wake: () => void;
}

interface ParentInputState {
  waits: Set<ActiveParentWait>;
  inFlightInputs: number;
  confirmedSeq: number;
  inputSettledWaiters: Set<() => void>;
}

export class QedMcpBridge {
  private readonly keepaliveMs: number;
  private readonly waitSliceMs: number;
  private readonly agyWaitCapMs?: number;
  private readonly parentInputs = new Map<string, ParentInputState>();

  constructor(
    private readonly app: App,
    opts: QedMcpOptions = {},
  ) {
    this.keepaliveMs = opts.keepaliveMs ?? MCP_SSE_KEEPALIVE_MS;
    this.waitSliceMs = opts.waitSliceMs ?? WAIT_SLICE_DEFAULT_MS;
    this.agyWaitCapMs = opts.agyWaitCapMs;
  }

  /**
   * Registers an intent to deliver user input to `parentRaw` before `prepareOutgoing` / saving images (T-390):
   * prevents a brand-new long wait from blocking past delivery and interrupts active waits once `confirm()` fires.
   */
  beginUserInput(parentRaw: string): UserInputTicket {
    const parentId = this.app.sessions.resolve(parentRaw);
    const st = this.getOrCreateParentState(parentId);
    st.inFlightInputs++;
    let settled = false;
    return {
      confirm: () => {
        if (settled) return;
        settled = true;
        st.inFlightInputs = Math.max(0, st.inFlightInputs - 1);
        this.triggerUserInterrupt(st);
      },
      cancel: () => {
        if (settled) return;
        settled = true;
        st.inFlightInputs = Math.max(0, st.inFlightInputs - 1);
        this.notifyInputSettled(st);
      },
    };
  }

  /** Interrupts active blocking waits for `parentRaw` after a direct terminal user input was accepted (T-390). */
  confirmUserInput(parentRaw: string): void {
    const parentId = this.app.sessions.resolve(parentRaw);
    const st = this.getOrCreateParentState(parentId);
    this.triggerUserInterrupt(st);
  }

  /** Releases per-parent wait tracking when a session is closed. */
  forgetParent(parentRaw: string): void {
    const parentId = this.app.sessions.resolve(parentRaw);
    this.parentInputs.delete(parentId);
  }

  /** Whether `parentRaw` currently has at least one active blocking `wait_agent` / `call_agent` call. */
  hasActiveWaits(parentRaw: string): boolean {
    const parentId = this.app.sessions.resolve(parentRaw);
    return (this.parentInputs.get(parentId)?.waits.size ?? 0) > 0;
  }

  /** Whether `parentRaw` currently has an in-flight user input delivery registered via `beginUserInput`. */
  hasPendingUserInput(parentRaw: string): boolean {
    const parentId = this.app.sessions.resolve(parentRaw);
    return (this.parentInputs.get(parentId)?.inFlightInputs ?? 0) > 0;
  }

  private getOrCreateParentState(parentId: string): ParentInputState {
    let st = this.parentInputs.get(parentId);
    if (!st) {
      st = { waits: new Set(), inFlightInputs: 0, confirmedSeq: 0, inputSettledWaiters: new Set() };
      this.parentInputs.set(parentId, st);
    }
    return st;
  }

  private parentInputSeq(parentId: string): number {
    return this.parentInputs.get(parentId)?.confirmedSeq ?? 0;
  }

  private triggerUserInterrupt(st: ParentInputState): void {
    st.confirmedSeq++;
    for (const w of [...st.waits]) {
      w.interruptedByUser = true;
      w.wake();
    }
    this.notifyInputSettled(st);
  }

  private notifyInputSettled(st: ParentInputState): void {
    for (const wake of [...st.inputSettledWaiters]) wake();
  }

  /** Handles `POST /mcp`, `GET /mcp`, `DELETE /mcp` (PC-only, loopback checked by `http.ts`). */
  async handle(req: http.IncomingMessage, res: http.ServerResponse, url: URL, rawBody?: Buffer): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    if (method === 'GET') {
      res.writeHead(405, { Allow: 'POST, DELETE', 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'используй POST /mcp' }));
      return;
    }
    if (method === 'DELETE') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (method !== 'POST') {
      res.writeHead(405, { Allow: 'POST, DELETE', 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'только POST или DELETE' }));
      return;
    }

    const sessionParam = url.searchParams.get('session')?.trim() || '';
    const headerRaw = req.headers[CHAT_SESSION_HEADER.toLowerCase()];
    const headerSession = typeof headerRaw === 'string' ? headerRaw.trim() : '';
    const parentRaw = sessionParam || headerSession;

    let parsed: unknown;
    try {
      const text = rawBody ? rawBody.toString('utf8') : '';
      parsed = text.trim() ? JSON.parse(text) : null;
    } catch {
      this.sendJsonRpc(res, 400, { jsonrpc: '2.0', id: 0, error: { code: -32700, message: 'Parse error: некорректный JSON' } });
      return;
    }

    if (Array.isArray(parsed)) {
      if (!parsed.length) {
        this.sendJsonRpc(res, 400, { jsonrpc: '2.0', id: 0, error: { code: -32600, message: 'Invalid Request: пустой пакет' } });
        return;
      }
      const replies: JsonRpcResponse[] = [];
      for (const item of parsed) {
        const reply = await this.dispatchMessage(item, parentRaw, req, res);
        if (reply) replies.push(reply);
      }
      if (!replies.length) {
        if (!res.writableEnded && !res.destroyed) {
          res.writeHead(202);
          res.end();
        }
        return;
      }
      this.sendJsonRpc(res, 200, replies);
      return;
    }

    if (!isObj(parsed)) {
      this.sendJsonRpc(res, 400, { jsonrpc: '2.0', id: 0, error: { code: -32600, message: 'Invalid Request: ожидался JSON-объект' } });
      return;
    }

    // Streamable HTTP SSE mode for long-running single `tools/call` (`call_agent` / blocking `wait_agent`)
    if (this.shouldStreamSse(parsed, req)) {
      await this.handleStreamingToolCall(parsed, parentRaw, req, res);
      return;
    }

    const reply = await this.dispatchMessage(parsed, parentRaw, req, res);
    if (!reply) {
      if (!res.writableEnded && !res.destroyed) {
        res.writeHead(202);
        res.end();
      }
      return;
    }
    this.sendJsonRpc(res, 200, reply);
  }

  private shouldStreamSse(msg: Record<string, unknown>, req: http.IncomingMessage): boolean {
    if (!acceptsSse(req)) return false;
    if (msg.id === undefined || msg.id === null) return false;
    if (msg.method !== 'tools/call') return false;
    const params = isObj(msg.params) ? msg.params : null;
    const name = typeof params?.name === 'string' ? params.name : '';
    if (name === 'call_agent') return true;
    if (name === 'wait_agent') {
      const args = isObj(params?.arguments) ? params.arguments : {};
      return args.non_blocking !== true;
    }
    return false;
  }

  private async handleStreamingToolCall(
    msg: Record<string, unknown>,
    parentRaw: string,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const id = msg.id as string | number;
    const params = isObj(msg.params) ? msg.params : {};
    const progressToken = extractProgressToken(params);

    req.setTimeout(0);
    res.setTimeout(0);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.flushHeaders?.();
    res.write(': connected\n\n');

    let progressSeq = 0;
    const sendProgress = (message?: string) => {
      if (res.writableEnded || res.destroyed) return;
      if (progressToken !== undefined) {
        progressSeq++;
        const note = {
          jsonrpc: '2.0',
          method: 'notifications/progress',
          params: { progressToken, progress: progressSeq, ...(message ? { message } : {}) },
        };
        res.write(`event: message\ndata: ${JSON.stringify(note)}\n\n`);
      } else {
        res.write(': keepalive\n\n');
      }
    };

    const keepalive = setInterval(() => sendProgress(), this.keepaliveMs);
    keepalive.unref?.();

    try {
      const reply = await this.dispatchMessage(msg, parentRaw, req, res, sendProgress);
      if (reply && !res.writableEnded && !res.destroyed) {
        res.write(`event: message\ndata: ${JSON.stringify(reply)}\n\n`);
        res.end();
      } else if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    } catch (e) {
      if (!res.writableEnded && !res.destroyed) {
        const errResp: JsonRpcResponse = {
          jsonrpc: '2.0',
          id,
          error: { code: -32603, message: (e as Error).message || 'внутренняя ошибка MCP' },
        };
        res.write(`event: message\ndata: ${JSON.stringify(errResp)}\n\n`);
        res.end();
      }
    } finally {
      clearInterval(keepalive);
    }
  }

  private async dispatchMessage(
    raw: unknown,
    parentRaw: string,
    req: http.IncomingMessage,
    res: http.ServerResponse,
    onProgress?: (msg?: string) => void,
  ): Promise<JsonRpcResponse | null> {
    if (!isObj(raw)) return null;
    const msg = raw as JsonRpcRequest;
    const hasId = msg.id !== undefined && msg.id !== null && (typeof msg.id === 'string' || typeof msg.id === 'number');
    const method = typeof msg.method === 'string' ? msg.method : '';
    // JSON-RPC notifications have no `id` and require no response
    if (!hasId) return null;
    const id = msg.id as string | number;
    if (!method) {
      return { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request: нет method' } };
    }
    const params = isObj(msg.params) ? msg.params : {};

    switch (method) {
      case 'initialize': {
        const clientVersion = typeof params.protocolVersion === 'string' && params.protocolVersion.trim() ? params.protocolVersion.trim() : DEFAULT_PROTOCOL_VERSION;
        const sid = parentRaw ? this.app.sessions.resolve(parentRaw) : '';
        const eventDriven = !!sid && this.app.subagents.isEventDrivenParent(sid);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: clientVersion,
            capabilities: { tools: {} },
            serverInfo: {
              name: QED_MCP_SERVER_NAME,
              title: 'QED Board Subagents',
              version: packageVersion() || '0.1.0',
            },
            instructions: eventDriven ? EVENT_DRIVEN_INSTRUCTIONS : SERVER_INSTRUCTIONS,
          },
        };
      }
      case 'ping':
        return { jsonrpc: '2.0', id, result: {} };
      case 'tools/list': {
        const sid = parentRaw ? this.app.sessions.resolve(parentRaw) : '';
        const info = sid ? this.app.sessions.get(sid) : undefined;
        const isChild = !!info?.parent_session;
        if (sid && this.app.subagents.isReadOnly(sid)) {
          // Safe upward-only communication channel for read-only / sandbox children without loosening write/spawn blocks (T-391).
          return { jsonrpc: '2.0', id, result: { tools: isChild ? [QED_MCP_REPLY_TO_PARENT_DEF] : [] } };
        }
        // Children at max nesting depth still keep `reply_to_parent` and `attach_file` while hiding spawn tools (T-391).
        if (isChild && (info.subagent_depth ?? 0) >= SUBAGENT_DEPTH_MAX) {
          const attachDef = QED_MCP_TOOL_DEFS.find((t) => t.name === 'attach_file');
          return { jsonrpc: '2.0', id, result: { tools: attachDef ? [QED_MCP_REPLY_TO_PARENT_DEF, attachDef] : [QED_MCP_REPLY_TO_PARENT_DEF] } };
        }
        const hideClose = !!info && (!!info.task || isChild);
        const base = QED_MCP_TOOL_DEFS.filter((t) => {
          if (hideClose && t.name === 'close_chat') return false;
          if (isChild && PEER_CHAT_TOOL_NAMES.has(t.name)) return false;
          return true;
        });
        const tools = isChild ? [...base, QED_MCP_REPLY_TO_PARENT_DEF] : base;
        return { jsonrpc: '2.0', id, result: { tools } };
      }
      case 'resources/list':
        return { jsonrpc: '2.0', id, result: { resources: [] } };
      case 'resources/templates/list':
        return { jsonrpc: '2.0', id, result: { resourceTemplates: [] } };
      case 'prompts/list':
        return { jsonrpc: '2.0', id, result: { prompts: [] } };
      case 'tools/call': {
        const toolResult = await this.callTool(params, parentRaw, req, res, onProgress);
        return { jsonrpc: '2.0', id, result: toolResult };
      }
      default:
        return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
    }
  }

  private async callTool(
    params: Record<string, unknown>,
    parentRaw: string,
    req: http.IncomingMessage,
    res: http.ServerResponse,
    onProgress?: (msg?: string) => void,
  ): Promise<McpToolResult> {
    const name = typeof params.name === 'string' ? params.name.trim() : '';
    const args = isObj(params.arguments) ? params.arguments : {};
    if (parentRaw && this.app.subagents.isReadOnly(parentRaw)) {
      const sid = this.app.sessions.resolve(parentRaw);
      const info = this.app.sessions.get(sid);
      if (info?.parent_session && (name === 'reply_to_parent' || name === 'message_parent')) {
        return this.toolReplyToParent(args, params, parentRaw);
      }
      return errTool('В режиме чтения инструменты MCP недоступны.');
    }
    switch (name) {
      case 'list_agents':
        return this.toolListAgents(args, parentRaw);
      case 'list_chats':
        return this.toolListChats(args, parentRaw);
      case 'read_chat':
        return this.toolReadChat(args, parentRaw);
      case 'send_to_chat':
        return this.toolSendToChat(args, parentRaw);
      case 'watch_chat':
        return this.toolWatchChat(args, parentRaw);
      case 'start_agent':
        return this.toolStartOrCall(args, params, parentRaw, req, res, true, onProgress);
      case 'call_agent':
        return this.toolStartOrCall(args, params, parentRaw, req, res, false, onProgress);
      case 'wait_agent':
        return this.toolWaitAgent(args, parentRaw, req, res, onProgress);
      case 'send_to_agent':
        return this.toolSendToAgent(args, parentRaw);
      case 'read_agent':
        return this.toolReadAgent(args, parentRaw);
      case 'stop_agent':
        return this.toolStopAgent(args, parentRaw);
      case 'reply_to_parent':
      case 'message_parent':
        return this.toolReplyToParent(args, params, parentRaw);
      case 'close_chat':
        return this.toolCloseChat(parentRaw);
      case 'attach_file':
        return this.toolAttachFile(args, params, parentRaw);
      default:
        return errTool(
          `неизвестный инструмент «${name}» → доступны: call_agent, start_agent, wait_agent, send_to_agent, read_agent, stop_agent, list_agents, list_chats, read_chat, send_to_chat, watch_chat, close_chat, attach_file, reply_to_parent`,
        );
    }
  }

  private async toolListAgents(args: Record<string, unknown>, parentRaw: string): Promise<McpToolResult> {
    let wantAgent: SubagentProgram | undefined;
    if (args.agent !== undefined && args.agent !== null && args.agent !== '') {
      if (!isSubagentProgram(args.agent)) {
        return errTool(`среда «${String(args.agent)}» не поддерживается → укажи claude, codex или antigravity`);
      }
      wantAgent = args.agent;
    }
    if (args.children === true) {
      const parent = this.resolveParent(parentRaw);
      if ('error' in parent) return errTool(parent.error);
      const rows = this.app.subagents.children(parent.parentId)
        .filter((child) => !wantAgent || child.program === wantAgent)
        .map((child) => `${child.started} · ${child.model || child.program} · ${child.description} · wait_agent с session_id="${child.id}"`);
      return okTool(rows.length ? rows.join('\n') : 'В этом чате субагентов нет.');
    }
    const sf = this.app.settingsFile;
    const roles = readRoles(sf);
    const profilesAll = readProfiles(sf);
    const providerName = providerNameOf(sf);
    const showClaude = !wantAgent || wantAgent === 'claude';
    const showCodex = !wantAgent || wantAgent === 'codex';
    const showAgy = !wantAgent || wantAgent === 'antigravity';

    const [claudeRes, codexRes, agyRes] = await Promise.all([
      showClaude
        ? this.app.models.get().catch(() => ({ models: this.app.models.known() ?? ([] as ModelOption[]), problem: undefined }))
        : Promise.resolve({ models: [] as ModelOption[], problem: undefined }),
      showCodex ? this.app.codexModelList().catch(() => ({ models: [] as CodexModel[], problem: undefined })) : Promise.resolve({ models: [] as CodexModel[], problem: undefined }),
      showAgy ? this.app.agyModelList().catch(() => ({ models: [] as AgyModel[], problem: undefined })) : Promise.resolve({ models: [] as AgyModel[], problem: undefined }),
    ]);

    const choices = showClaude ? agentChoices(sf, claudeRes.models.length ? claudeRes.models : null) : [];
    const codexProfiles = showCodex ? agentProfileChoices(sf, 'codex', process.env, codexRes.models) : [];
    const agyProfiles = showAgy ? agentProfileChoices(sf, 'antigravity', process.env, agyRes.models) : [];

    const lines: string[] = [];
    const enabledRoles = roles.filter((r) => r.enabled);
    if (enabledRoles.length) {
      lines.push(
        'Роли из настроек доски (поле role):',
        ...enabledRoles.map(
          (r) =>
            `  «${r.name}» — ${[ROLE_TRIGGER_LABEL[r.trigger], ROLE_CALL_LABEL[r.call], ROLE_ACCESS_LABEL[r.access], roleWhere(r, profilesAll, providerName)].join(' · ')}`,
        ),
      );
    }
    if (showClaude) {
      for (const kind of ['profile', 'provider', 'claude'] as const) {
        const of = choices.filter((c) => c.kind === kind);
        if (!of.length) continue;
        lines.push(`${KIND_TITLE[kind]}:`, ...of.map((c) => `  ${choiceLine(c)}`));
      }
      if (!claudeRes.models.length && claudeRes.problem) lines.push(`модели Claude Code не прочитаны: ${claudeRes.problem}`);
    }
    if (codexProfiles.length) {
      lines.push('Профили Codex (agent: "codex"):', ...codexProfiles.map((c) => `  ${choiceLine(c)}`));
    }
    if (showCodex) {
      if (codexRes.models.length) {
        lines.push('Модели Codex (agent: "codex"):', ...codexRes.models.map((m) => `  ${codexChoiceLine(m)}`));
      } else if (wantAgent === 'codex' && !codexProfiles.length) {
        lines.push(`модели Codex не прочитаны${codexRes.problem ? `: ${codexRes.problem}` : ''}`);
      }
    }
    if (agyProfiles.length) {
      lines.push('Профили Antigravity (agent: "antigravity"):', ...agyProfiles.map((c) => `  ${choiceLine(c)}`));
    }
    if (showAgy) {
      if (agyRes.models.length) {
        lines.push('Модели Antigravity (agent: "antigravity"):', ...agyRes.models.map((m) => `  ${agyChoiceLine(m)}`));
      } else if (wantAgent === 'antigravity' && !agyProfiles.length) {
        const p = agyRes.problem ? (AGY_PROBLEM_TEXT[agyRes.problem] ?? agyRes.problem) : '';
        lines.push(`модели Antigravity не прочитаны${p ? `: ${p}` : ''}`);
      }
    }
    if (!lines.length) lines.push('выбирать не из чего: нет ни профилей, ни провайдеров, ни списка моделей');
    else lines.push(LIST_AGENTS_EFFORT_LEGEND);
    return okTool(lines.join('\n'));
  }

  private toolListChats(args: Record<string, unknown>, parentRaw: string): McpToolResult {
    const parent = this.resolveParent(parentRaw);
    if ('error' in parent) return errTool(parent.error);
    try {
      const res = this.app.peerChat.listChats(parent.parentId, {
        allProjects: args.all_projects === true,
        includeEnded: args.include_ended === true,
      });
      const lines: string[] = [];
      if (!res.chats.length) {
        lines.push('Открытых независимых чатов и задач нет.');
      } else {
        for (const c of res.chats) {
          const who = c.task ? taskRef(c.task, c.task_title, 50) : c.chat_title ? `Чат «${c.chat_title}»` : CHAT_REF;
          const tags = [
            c.is_self ? 'текущий чат' : '',
            AGENT_LABEL[c.agent],
            c.model ?? '',
            c.state_label,
            c.task_status ? `карточка: ${c.task_status}` : '',
            c.review ? `ревью: ${c.review.state}` : '',
            c.watching ? 'подписан' : '',
            c.repo_name,
          ]
            .filter(Boolean)
            .join(' · ');
          lines.push(`- ${who} [${tags}] · session_id=${c.session_id}`);
          if (c.last_ask) lines.push(`  ждёт ответа: ${c.last_ask}`);
        }
      }
      if (res.watches.length) {
        lines.push(
          '',
          `Активные подписки на пробуждение (${res.watches.length}): ${res.watches.map((w) => `${w.target_label} (${w.target_task ?? w.target_session})`).join(', ')}`,
        );
      }
      lines.push(`Разрешение пользователя на автозакрытие в этом чате: ${res.auto_close_authorized ? 'есть' : 'нет'}`);
      return okTool(lines.join('\n'));
    } catch (e) {
      if (e instanceof HttpError) return errTool(httpErrorText(e));
      return errTool((e as Error).message || 'не удалось получить список чатов');
    }
  }

  private toolReadChat(args: Record<string, unknown>, parentRaw: string): McpToolResult {
    const parent = this.resolveParent(parentRaw);
    if ('error' in parent) return errTool(parent.error);
    const target = typeof args.target === 'string' ? args.target.trim() : '';
    if (!target) return errTool('укажи target — UUID сессии из list_chats или номер задачи T-NNN');
    const offset = args.offset !== undefined && args.offset !== null ? Number(args.offset) : 0;
    const maxChars = args.max_chars !== undefined && args.max_chars !== null ? Number(args.max_chars) : 32_000;
    const lastTurns = args.last_turns !== undefined && args.last_turns !== null ? Number(args.last_turns) : undefined;
    if (!Number.isFinite(offset) || offset < 0) return errTool('offset должен быть неотрицательным числом');
    if (!Number.isFinite(maxChars) || maxChars < 500 || maxChars > 120_000) return errTool('max_chars должен быть числом от 500 до 120000');
    if (lastTurns !== undefined && (!Number.isFinite(lastTurns) || lastTurns < 1 || lastTurns > 20)) {
      return errTool('last_turns должен быть числом от 1 до 20');
    }
    try {
      const res = this.app.peerChat.readChat(parent.parentId, target, {
        repo: typeof args.repo === 'string' ? args.repo.trim() : undefined,
        offset,
        maxChars,
        lastTurns,
        ...(args.review === true ? { review: true } : {}),
        ...(typeof args.review_agent === 'string' && args.review_agent.trim() ? { reviewAgent: args.review_agent.trim() } : {}),
      });
      const c = res.chat;
      const who = c.task ? taskRef(c.task, c.task_title, 60) : c.chat_title ? `Чат «${c.chat_title}»` : CHAT_REF;
      const head = [
        who,
        `session_id=${c.session_id}`,
        AGENT_LABEL[c.agent],
        c.model ?? '',
        `состояние: ${c.state_label}`,
        c.task_status ? `задача: ${c.task_status}` : '',
        c.task_merge ? `слияние: ${c.task_merge}` : '',
        c.review ? `ревью: ${c.review.state}` : '',
      ]
        .filter(Boolean)
        .join(' · ');
      const lines: string[] = [`[QED read_chat: ${head}]`];
      if (c.last_ask) lines.push(`Открытый вопрос: ${c.last_ask}`);
      if (res.last_review) {
        lines.push(
          `Последнее ревью: ${res.last_review.verdict} — ${res.last_review.reason}${res.last_review.stale_code ? ' (код менялся после ревью — требуется повторное ревью)' : ''}`,
        );
      }
      if (res.recent_turns?.length) {
        lines.push('', 'Последние реплики:');
        for (const t of res.recent_turns) {
          const prefix = t.role === 'peer' ? `[от ${t.from_label ?? 'чата'}]` : t.role === 'user' ? '[пользователь]' : '[ответ]';
          lines.push(`${prefix} ${t.text}`);
        }
      }
      if (res.text) {
        lines.push('', res.review_mode ? 'Полный отчёт ревью:' : 'Последний ответ:', res.text);
        if (res.has_more) {
          const nextOffset = res.offset + res.returned_chars;
          const revPart = res.review_mode
            ? `, review=true${res.review_agent ? `, review_agent="${res.review_agent}"` : ''}`
            : '';
          lines.push(
            '',
            `[Показано ${res.offset}..${nextOffset} из ${res.total_chars} симв. Для продолжения вызови read_chat(target="${target}"${revPart}, offset=${nextOffset}).]`,
          );
        }
      } else {
        lines.push('', res.review_mode ? '(текст ревью пока пуст)' : '(последний ответ пока пуст)');
      }
      return okTool(lines.join('\n'));
    } catch (e) {
      if (e instanceof HttpError) return errTool(httpErrorText(e));
      return errTool((e as Error).message || 'не удалось прочитать чат');
    }
  }

  private async toolSendToChat(args: Record<string, unknown>, parentRaw: string): Promise<McpToolResult> {
    const parent = this.resolveParent(parentRaw);
    if ('error' in parent) return errTool(parent.error);
    const target = typeof args.target === 'string' ? args.target.trim() : '';
    if (!target) return errTool('укажи target — UUID целевого чата или номер задачи T-NNN');
    const message = typeof args.message === 'string' ? args.message.trim() : '';
    if (!message) return errTool('текст сообщения пустой → передай message');
    if (args.intent !== undefined && !isPeerMessageIntent(args.intent)) {
      return errTool(`неизвестный intent «${String(args.intent)}» → укажи message или close_task`);
    }
    const payload: PeerSendRequest = {
      from_session: parent.parentId,
      target,
      message,
      ...(typeof args.repo === 'string' && args.repo.trim() ? { repo: args.repo.trim() } : {}),
      ...(args.wake_on_finish === true ? { wake_on_finish: true } : {}),
      ...(args.intent ? { intent: args.intent } : {}),
      ...(args.auto_close_authorized === true ? { auto_close_authorized: true } : {}),
      ...(typeof args.require_review === 'boolean' ? { require_review: args.require_review } : {}),
      ...(args.tests_green === true ? { tests_green: true } : {}),
      ...(typeof args.checks_evidence === 'string' && args.checks_evidence.trim() ? { checks_evidence: args.checks_evidence.trim() } : {}),
      ...(args.skip_release === true ? { skip_release: true } : {}),
      ...(args.already_released === true ? { already_released: true } : {}),
      ...(args.wake_if_asleep === false ? { wake_if_asleep: false } : {}),
    };
    try {
      const sent = await this.app.peerChat.send(payload);
      const lines = [
        `Подписанное сообщение доставлено в ${sent.target_label} (от ${sent.from_label} · обмен ${sent.hop}/${sent.hop_limit}${sent.intent === 'close_task' ? ' · команда закрытия задачи' : ''}).`,
      ];
      if (sent.close_message) lines.push(`Закрытие: ${sent.close_message}`);
      if (sent.wake_on_finish) {
        lines.push(
          'Подписка на итог включена: не опрашивай чат в цикле — освободи ход, и доска сама разбудит тебя сводкой по окончании хода, вопросу, лимиту или ошибке.',
        );
      } else {
        lines.push('Режим «отправить и забыть»: подписка на пробуждение не создавалась.');
      }
      return okTool(lines.join('\n'));
    } catch (e) {
      if (e instanceof HttpError) return errTool(httpErrorText(e));
      return errTool((e as Error).message || 'не удалось отправить сообщение в чат');
    }
  }

  private toolWatchChat(args: Record<string, unknown>, parentRaw: string): McpToolResult {
    const parent = this.resolveParent(parentRaw);
    if ('error' in parent) return errTool(parent.error);
    const target = typeof args.target === 'string' ? args.target.trim() : '';
    if (!target) return errTool('укажи target — UUID целевого чата или номер задачи T-NNN');
    try {
      const res = this.app.peerChat.watch({
        from_session: parent.parentId,
        target,
        ...(typeof args.repo === 'string' && args.repo.trim() ? { repo: args.repo.trim() } : {}),
        ...(args.unwatch === true ? { unwatch: true } : {}),
      });
      if (!res.watching) {
        return okTool(`Подписка на ${res.target_label} снята.`);
      }
      if (res.target_already_idle) {
        return okTool(
          `Подписка на ${res.target_label} (session_id=${res.target_session}) оформлена, но целевой чат сейчас не занят (${res.target_state}) — проверь его текущий ответ через read_chat(target="${res.target_task ?? res.target_session}").`,
        );
      }
      return okTool(
        `Подписка на ${res.target_label} (session_id=${res.target_session}) оформлена: освободи ход, и доска сама разбудит тебя сводкой по окончании хода, вопросу, лимиту или ошибке.`,
      );
    } catch (e) {
      if (e instanceof HttpError) return errTool(httpErrorText(e));
      return errTool((e as Error).message || 'не удалось оформить подписку на чат');
    }
  }

  private toolCloseChat(parentRaw: string): McpToolResult {
    const parent = this.resolveParent(parentRaw);
    if ('error' in parent) return errTool(parent.error);
    try {
      this.app.requestCloseChat(parent.parentId);
    } catch (e) {
      if (e instanceof HttpError) return errTool(httpErrorText(e));
      return errTool((e as Error).message || 'не удалось закрыть чат');
    }
    return okTool(
      'Закрытие этого чата запланировано: доска закроет его сразу после конца твоего ответа. Напиши пользователю короткий итог без вопросов и строки «Тебе: …» и закончи ответ.',
    );
  }

  private toolAttachFile(args: Record<string, unknown>, params: Record<string, unknown>, parentRaw: string): McpToolResult {
    const parent = this.resolveParent(parentRaw);
    if ('error' in parent) return errTool(parent.error);
    if (this.app.subagents.isReadOnly(parent.parentId)) return errTool('В режиме чтения инструменты MCP недоступны.');

    const rawFiles = args.files;
    if (!Array.isArray(rawFiles) || rawFiles.length === 0) {
      return errTool('передай непустой список путей к файлам в поле files');
    }
    if (rawFiles.length > CHAT_FILES_MAX) {
      return errTool(`за один вызов можно прикрепить не больше ${CHAT_FILES_MAX} файлов`);
    }
    if (args.caption !== undefined && typeof args.caption !== 'string') {
      return errTool('поле caption должно быть строкой');
    }
    const caption = typeof args.caption === 'string' && args.caption.trim() ? args.caption.trim().slice(0, 200) : undefined;

    const ctx = this.app.attachSecurityContext(parent.parentId);
    const platform = ctx.platform ?? process.platform;
    const verified: StoredAttachmentFile[] = [];
    const seen = new Set<string>();
    for (const raw of rawFiles) {
      if (typeof raw !== 'string') return errTool('каждый элемент files должен быть строкой с путём к файлу');
      const res = validateAttachPath(raw, ctx);
      if (!res.ok) return errTool(`файл не прикреплён: ${res.reason}`);
      const key = platform === 'win32' || platform === 'darwin' ? res.file.realPath.toLowerCase() : res.file.realPath;
      if (seen.has(key)) continue;
      seen.add(key);
      verified.push(res.file);
    }
    if (!verified.length) return errTool('нет файлов для прикрепления');

    const grantId = newGrantId();
    const mcpToolUseId = extractMcpToolUseId(params);
    this.app.attachments.record({
      id: grantId,
      sessionId: parent.parentId,
      ...(mcpToolUseId ? { mcpToolUseId } : {}),
      at: nowIso(),
      ...(caption ? { caption } : {}),
      files: verified,
    });
    this.app.log(`вложения чата ${parent.parentId}: прикреплено ${verified.length} (${verified.map((f) => f.name).join(', ')})`);

    const lines = verified.map((f) => `- ${f.name} (${formatBytes(f.size)}) — ${f.path}`);
    return okTool(`Прикреплено в чат (${verified.length}):\n${lines.join('\n')}\n${formatAttachmentMarker(grantId)}`);
  }

  private resolveParent(parentRaw: string): { parentId: string; cwd: string } | { error: string } {
    if (!parentRaw) return { error: 'родительская сессия не передана в MCP-мост (?session=<id>)' };
    const parentId = this.app.sessions.resolve(parentRaw);
    const info = this.app.sessions.get(parentId);
    if (!info) return { error: 'родительская сессия не найдена — возможно, уже закрыта' };
    return { parentId, cwd: info.cwd };
  }

  private resolvePrompt(args: Record<string, unknown>, baseCwd: string): { prompt: string } | { error: string } {
    const hasPrompt = typeof args.prompt === 'string' && args.prompt.trim().length > 0;
    const hasFile = typeof args.prompt_file === 'string' && args.prompt_file.trim().length > 0;
    if (hasPrompt && hasFile) return { error: 'укажи одно: prompt или prompt_file' };
    if (!hasPrompt && !hasFile) return { error: 'задача субагента пустая → передай текст в поле prompt или путь в prompt_file' };
    if (hasFile) {
      const target = path.isAbsolute(args.prompt_file as string)
        ? path.resolve(args.prompt_file as string)
        : path.resolve(typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : baseCwd, (args.prompt_file as string).trim());
      let raw: string;
      try {
        raw = fs.readFileSync(target, 'utf8').replace(/^\uFEFF/, '');
      } catch (e) {
        return { error: `не удалось прочитать prompt_file «${target}»: ${(e as Error).message}` };
      }
      if (!raw.trim()) return { error: `файл задачи «${target}» пустой` };
      if (raw.length > SUBAGENT_PROMPT_MAX) return { error: `задача субагента длиннее ${SUBAGENT_PROMPT_MAX} символов` };
      return { prompt: raw.trim() };
    }
    const text = (args.prompt as string).trim();
    if (text.length > SUBAGENT_PROMPT_MAX) return { error: `задача субагента длиннее ${SUBAGENT_PROMPT_MAX} символов` };
    return { prompt: text };
  }

  private parseTimeoutMinutes(v: unknown): { minutes: number } | { error: string } {
    if (v === undefined || v === null || v === '') return { minutes: AGENT_TIMEOUT_MIN };
    const n = typeof v === 'number' ? v : Number(v);
    if (!Number.isFinite(n) || n <= 0 || n > AGENT_TIMEOUT_MAX_MIN) {
      return { error: `timeout_minutes должен быть числом от 1 до ${AGENT_TIMEOUT_MAX_MIN}` };
    }
    return { minutes: n };
  }

  private async toolStartOrCall(
    args: Record<string, unknown>,
    params: Record<string, unknown>,
    parentRaw: string,
    req: http.IncomingMessage,
    res: http.ServerResponse,
    detach: boolean,
    onProgress?: (msg?: string) => void,
  ): Promise<McpToolResult> {
    const parent = this.resolveParent(parentRaw);
    if ('error' in parent) return errTool(parent.error);

    const promptRes = this.resolvePrompt(args, parent.cwd);
    if ('error' in promptRes) return errTool(promptRes.error);

    let timeoutMs = AGENT_TIMEOUT_MIN * 60_000;
    if (!detach) {
      const t = this.parseTimeoutMinutes(args.timeout_minutes);
      if ('error' in t) return errTool(t.error);
      timeoutMs = t.minutes * 60_000;
    }

    const inputSeqAtEntry = detach ? 0 : this.parentInputSeq(parent.parentId);
    const toolName = detach ? 'start_agent' : 'call_agent';
    const explicitToolUseId = extractMcpToolUseId(params);
    const bindingHint = explicitToolUseId ? undefined : this.app.chat.findUnboundMcpTool(parent.parentId, toolName, args);

    const payload: Record<string, unknown> = {
      parent_session: parent.parentId,
      prompt: promptRes.prompt,
      detach,
      ...(args.agent !== undefined ? { agent: args.agent } : {}),
      ...(args.model !== undefined ? { model: args.model } : {}),
      ...(args.provider !== undefined ? { provider: args.provider } : {}),
      ...(args.role !== undefined ? { role: args.role } : {}),
      ...(args.desc !== undefined ? { desc: args.desc } : {}),
      ...(args.effort !== undefined ? { effort: args.effort } : {}),
      ...(args.mode !== undefined ? { mode: args.mode } : {}),
      ...(args.wake_policy !== undefined ? { wake_policy: args.wake_policy } : {}),
      ...(args.resume !== undefined ? { resume: args.resume } : {}),
      ...(args.no_prompt === true ? { no_prompt: true } : {}),
      ...(args.cwd !== undefined ? { cwd: args.cwd } : {}),
      ...(explicitToolUseId ? { tool_use_id: explicitToolUseId } : {}),
    };

    let started;
    try {
      started = await this.app.subagents.start(payload, bindingHint);
    } catch (e) {
      if (e instanceof HttpError) return errTool(httpErrorText(e));
      return errTool((e as Error).message || 'не удалось запустить субагента');
    }

    const childId = started.body.session_id;
    const modelInfo = [AGENT_LABEL[started.body.agent], started.body.model, started.body.role ? `роль «${started.body.role}»` : ''].filter(Boolean).join(', ');
    if (detach) {
      const eventDriven = this.app.subagents.isEventDrivenParent(parent.parentId);
      const wakePolicy = isSubagentWakePolicy(args.wake_policy) ? args.wake_policy : DEFAULT_SUBAGENT_WAKE_POLICY;
      if (eventDriven) {
        const wakeHint =
          wakePolicy === 'manual'
            ? `Политика пробуждения: manual (без автопробуждения) — проверяй через read_agent(session_id="${childId}") или wait_agent(session_id="${childId}", non_blocking: true).`
            : wakePolicy === 'each'
              ? `Политика пробуждения: each — не вызывай блокирующий wait_agent; освободи ход, и QED сам разбудит тебя скрытым уведомлением сразу после окончания этого субагента.`
              : `Политика пробуждения: barrier — не вызывай блокирующий wait_agent; запусти остальных субагентов этой группы и освободи ход, а QED сам разбудит тебя одним скрытым уведомлением со сводкой всех итогов.`;
        return okTool(
          [
            started.replay ? `Повторный вызов относится к прежнему субагенту (${modelInfo}).` : `Субагент запущен в фоне (${modelInfo}).`,
            `session_id: ${childId}`,
            wakeHint,
            `Уточнить задачу — send_to_agent, прочитать полный отчёт — read_agent, остановить — stop_agent.`,
          ].join('\n'),
        );
      }
      return okTool(
        [
          started.replay ? `Повторный вызов относится к прежнему субагенту (${modelInfo}).` : `Субагент запущен в фоне (${modelInfo}).`,
          `session_id: ${childId}`,
          `Для ожидания результата вызови wait_agent с session_id="${childId}".`,
        ].join('\n'),
      );
    }

    onProgress?.(`субагент запущен (${modelInfo}), session_id=${childId}`);
    return this.waitForChild(childId, parent.parentId, timeoutMs, req, res, true, inputSeqAtEntry, onProgress);
  }

  private async toolWaitAgent(
    args: Record<string, unknown>,
    parentRaw: string,
    req: http.IncomingMessage,
    res: http.ServerResponse,
    onProgress?: (msg?: string) => void,
  ): Promise<McpToolResult> {
    const parent = this.resolveParent(parentRaw);
    if ('error' in parent) return errTool(parent.error);

    const rawId = typeof args.session_id === 'string' ? args.session_id.trim().toLowerCase() : '';
    if (!SESSION_ID_RE.test(rawId)) return errTool('session_id должен быть UUID разговора субагента из start_agent или call_agent');

    const owner = this.app.subagents.parentOf(rawId);
    if (owner && owner !== parent.parentId) {
      return errTool('этот субагент принадлежит другой родительской сессии');
    }

    if (this.app.subagents.restarting && owner) return this.restartWait(rawId);
    if (args.non_blocking === true) {
      try {
        const st = this.app.subagents.statusOrPersisted(rawId, parent.parentId);
        // P1-1: polling a settled or `waiting_parent` child acknowledges its queued mailbox events so no duplicate wake fires afterwards.
        if (st.status !== 'running') {
          this.app.subagents.acknowledgeChildEvents(parent.parentId, rawId);
        } else if (st.phase === 'waiting_parent') {
          this.app.subagents.acknowledgeChildEvents(parent.parentId, rawId, { kinds: ['question', 'blocker', 'update'] });
        }
        return this.formatWaitResult(st, true, false, parent.parentId);
      } catch (e) {
        if (e instanceof HttpError) return errTool(httpErrorText(e));
        return errTool((e as Error).message || 'субагент не найден');
      }
    }

    const t = this.parseTimeoutMinutes(args.timeout_minutes);
    if ('error' in t) return errTool(t.error);

    const inputSeqAtEntry = this.parentInputSeq(parent.parentId);
    return this.waitForChild(rawId, parent.parentId, t.minutes * 60_000, req, res, false, inputSeqAtEntry, onProgress);
  }

  private async toolSendToAgent(args: Record<string, unknown>, parentRaw: string): Promise<McpToolResult> {
    const parent = this.resolveParent(parentRaw);
    if ('error' in parent) return errTool(parent.error);

    const rawId = typeof args.session_id === 'string' ? args.session_id.trim().toLowerCase() : '';
    if (!SESSION_ID_RE.test(rawId)) return errTool('session_id должен быть UUID разговора субагента из start_agent, call_agent или list_agents');

    const msg = typeof args.message === 'string' ? args.message.trim() : '';
    if (!msg) return errTool('текст уточнения пустой → передай сообщение в поле message');
    if (msg.length > SUBAGENT_PROMPT_MAX) return errTool(`текст уточнения длиннее ${SUBAGENT_PROMPT_MAX} символов`);

    if (this.app.subagents.restarting) {
      return okTool(
        `Сервер QED перезапускается. Повтори отправку уточнения через send_to_agent с session_id="${rawId}" после подключения.`,
      );
    }

    let sent;
    try {
      sent = await this.app.subagents.sendToChild(parent.parentId, rawId, msg);
    } catch (e) {
      if (e instanceof HttpError) return errTool(httpErrorText(e));
      return errTool((e as Error).message || 'не удалось отправить уточнение субагенту');
    }

    const last = sent.wait;
    const meta = this.formatSubagentMeta(last);
    const eventDriven = this.app.subagents.isEventDrivenParent(parent.parentId);
    const nextHint = eventDriven
      ? `Не вызывай блокирующий wait_agent — освободи ход, и QED сам разбудит тебя скрытым уведомлением, когда субагент закончит работу.`
      : `Для ожидания ответа вызови wait_agent с session_id="${last.session_id}".`;
    if (sent.outcome === 'needs_input') {
      const { who, what, where } = this.describeNeedsInput(last);
      return okTool(
        [
          `Уточнение не отправлено: субагент ждёт подтверждения пользователя (${who} · ${meta}).`,
          `Что просит: ${what}.`,
          `Где подтвердить пользователю: ${where}.`,
          eventDriven
            ? `Не отправляй уточнение повторно до ответа человека; сообщи пользователю коротко, что ждёт подтверждения, и освободи ход.`
            : `Не отправляй уточнение повторно до ответа человека; сообщи пользователю коротко, что ждёт подтверждения, а после ответа продолжи через send_to_agent или wait_agent с session_id="${last.session_id}".`,
        ].join('\n'),
      );
    }
    if (sent.outcome === 'steered') {
      return okTool(
        [
          `Уточнение передано работающему субагенту без остановки текущего хода (${meta}).`,
          nextHint,
        ].join('\n'),
      );
    }
    if (sent.outcome === 'queued') {
      return okTool(
        [
          `Субагент ещё запускается: уточнение поставлено в очередь и уйдёт сразу после старта (${meta}).`,
          nextHint,
        ].join('\n'),
      );
    }
    if (sent.outcome === 'continued') {
      return okTool(
        [
          `Прошлый ход субагента уже кончился — уточнение отправлено продолжением того же живого разговора (${meta}).`,
          nextHint,
        ].join('\n'),
      );
    }
    const reason =
      last.status === 'interrupted'
        ? 'остановлен пользователем'
        : last.status === 'failed' || last.status === 'stopped'
          ? last.error || 'работа остановлена'
          : 'разговор закрыт и не может быть продолжен';
    const tail = last.result?.trim() ? `\nПоследний ответ субагента:\n${last.result.trim().slice(0, 1000)}` : '';
    return okTool(
      `Уточнение не отправлено: субагент уже не принимает сообщения (${reason} · ${meta}). При необходимости запусти нового субагента через call_agent или start_agent.${tail}`,
    );
  }

  private toolReadAgent(args: Record<string, unknown>, parentRaw: string): McpToolResult {
    const parent = this.resolveParent(parentRaw);
    if ('error' in parent) return errTool(parent.error);
    const rawId = typeof args.session_id === 'string' ? args.session_id.trim().toLowerCase() : '';
    if (!SESSION_ID_RE.test(rawId)) return errTool('session_id должен быть UUID разговора субагента из start_agent, call_agent или list_agents');
    const offset = args.offset !== undefined && args.offset !== null ? Number(args.offset) : 0;
    const maxChars = args.max_chars !== undefined && args.max_chars !== null ? Number(args.max_chars) : 32_000;
    if (!Number.isFinite(offset) || offset < 0) return errTool('offset должен быть неотрицательным числом');
    if (!Number.isFinite(maxChars) || maxChars < 500 || maxChars > 120_000) return errTool('max_chars должен быть числом от 500 до 120000');

    let res;
    try {
      res = this.app.subagents.readChild(parent.parentId, rawId, { offset, maxChars });
    } catch (e) {
      if (e instanceof HttpError) return errTool(httpErrorText(e));
      return errTool((e as Error).message || 'субагент не найден');
    }

    const header = [
      `session_id=${res.session_id}`,
      `agent=${res.agent}`,
      res.model ? `model=${res.model}` : '',
      `status=${res.status}`,
      res.phase !== res.status ? `phase=${res.phase}` : '',
      res.steps !== undefined ? `steps=${res.steps}` : '',
      res.duration_ms !== undefined ? `${Math.round(res.duration_ms / 1000)} с` : '',
    ]
      .filter(Boolean)
      .join(' · ');

    const lines: string[] = [`[QED read_agent: ${header}]`];
    if (res.description) lines.push(`Описание: ${res.description}`);
    if (res.error) lines.push(`Ошибка: ${res.error}`);
    if (res.pending_question) {
      lines.push(
        `Открытый ${res.pending_question.kind === 'blocker' ? 'блокер' : 'вопрос'} родителю (ждёт ответа, 0 токенов): ${res.pending_question.message}`,
      );
      lines.push(`Ответь через send_to_agent(session_id="${res.session_id}", message="...") или останови через stop_agent.`);
    }
    if (res.stall_warning) {
      lines.push(
        `Предупреждение о зацикливании (субагент не остановлен): ${res.stall_warning.detail}. При необходимости направь через send_to_agent(session_id="${res.session_id}", message="...") или останови через stop_agent.`,
      );
    }
    if (res.text) {
      lines.push('', res.text);
      if (res.has_more) {
        const nextOffset = res.offset + res.returned_chars;
        lines.push(
          '',
          `[Показано ${res.offset}..${nextOffset} из ${res.total_chars} симв. Для продолжения вызови read_agent(session_id="${res.session_id}", offset=${nextOffset}).]`,
        );
      }
    } else if (!res.error && !res.pending_question) {
      lines.push(res.last ? `Последний шаг: ${res.last}` : '(текст ответа пока пуст)');
    }
    if (res.files?.length) {
      lines.push('', `Прикреплённые файлы: ${res.files.map((f) => `${f.name} (${f.path})`).join(', ')}`);
    }
    return okTool(lines.join('\n'));
  }

  private toolStopAgent(args: Record<string, unknown>, parentRaw: string): McpToolResult {
    const parent = this.resolveParent(parentRaw);
    if ('error' in parent) return errTool(parent.error);
    const rawId = typeof args.session_id === 'string' ? args.session_id.trim().toLowerCase() : '';
    if (!SESSION_ID_RE.test(rawId)) return errTool('session_id должен быть UUID разговора субагента из start_agent, call_agent или list_agents');
    if (args.reason !== undefined && typeof args.reason !== 'string') return errTool('reason должен быть строкой');

    let stopped;
    try {
      stopped = this.app.subagents.stopChild(parent.parentId, rawId, typeof args.reason === 'string' ? args.reason : undefined);
    } catch (e) {
      if (e instanceof HttpError) return errTool(httpErrorText(e));
      return errTool((e as Error).message || 'не удалось остановить субагента');
    }
    return okTool(
      stopped.already_finished
        ? `Субагент (${AGENT_LABEL[stopped.agent]}, session_id=${stopped.session_id}) уже завершил работу со статусом ${stopped.status} — результат сохранён и доступен через read_agent(session_id="${stopped.session_id}").`
        : `Субагент остановлен (${AGENT_LABEL[stopped.agent]}, session_id=${stopped.session_id}): ${stopped.reason}.`,
    );
  }

  private toolReplyToParent(
    args: Record<string, unknown>,
    params: Record<string, unknown>,
    parentRaw: string,
  ): McpToolResult {
    const self = this.resolveParent(parentRaw);
    if ('error' in self) return errTool(self.error);
    const kind = args.kind;
    if (!isSubagentParentMessageKind(kind)) {
      return errTool(`неизвестный тип сообщения «${String(kind ?? '')}» → укажи update, question или blocker`);
    }
    const message = typeof args.message === 'string' ? args.message.trim() : '';
    if (!message) return errTool('сообщение родителю пустое → передай текст в поле message');
    if (args.wait_reply !== undefined && typeof args.wait_reply !== 'boolean') {
      return errTool('поле wait_reply должно быть true или false');
    }
    const toolUseId = extractMcpToolUseId(params);

    let res;
    try {
      res = this.app.subagents.replyToParent(self.parentId, {
        kind,
        message,
        ...(args.wait_reply !== undefined ? { waitReply: args.wait_reply } : {}),
        ...(toolUseId ? { toolUseId } : {}),
      });
    } catch (e) {
      if (e instanceof HttpError) return errTool(httpErrorText(e));
      return errTool((e as Error).message || 'не удалось отправить сообщение родителю');
    }

    if (res.wait_reply) {
      return okTool(
        `Сообщение (${res.kind}, seq=${res.seq}) передано родителю. Закончи текущий ход без дальнейших действий — QED переведёт тебя в ожидание ответа родителя (0 токенов) и продолжит этот разговор, когда поступит ответ.`,
      );
    }
    return okTool(`Сообщение (${res.kind}, seq=${res.seq}) передано родителю. Продолжай работу.`);
  }

  private restartWait(childId: string): McpToolResult {
    return okTool(
      `Сервер QED перезапускается. Не запускай субагента повторно. После подключения продолжи ожидание через wait_agent с session_id="${childId}".`,
    );
  }

  /**
   * Returns the maximum safe wait duration (ms) for a single MCP call from `parentId`, or `null` if no client-side cap applies.
   * For Antigravity sessions whose `mcp_config.json` sets `timeoutSeconds > 180` (e.g. `7200`), caps 30 s below that value;
   * for legacy ACP / child / pre-upgrade sessions without `timeoutSeconds`, caps at `AGY_MCP_WAIT_CAP_MS` (2.5 min < 3m0s).
   */
  private agyWaitLimitMs(parentId: string): number | null {
    const info = this.app.sessions.get(parentId);
    if (!info || agentOf(info) !== 'antigravity') return null;
    if (this.agyWaitCapMs !== undefined) return this.agyWaitCapMs;
    const home = readHostSpec(parentId)?.server?.home;
    if (home) {
      try {
        const cfg = JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'config', 'mcp_config.json'), 'utf8')) as {
          mcpServers?: Record<string, { timeoutSeconds?: unknown }>;
        };
        const t = cfg?.mcpServers?.[QED_MCP_SERVER_NAME]?.timeoutSeconds;
        if (typeof t === 'number' && Number.isFinite(t)) {
          if (t < 0) return null;
          if (t > AGY_MCP_DEFAULT_TIMEOUT_SEC) {
            return Math.max(AGY_MCP_WAIT_CAP_MS, (t - AGY_MCP_TIMEOUT_MARGIN_SEC) * 1_000);
          }
        }
      } catch {
        /* missing or unreadable mcp_config.json → fall back to safe cap below agy's 3m0s default */
      }
    }
    return AGY_MCP_WAIT_CAP_MS;
  }

  private safeChildStatus(childId: string, parentId: string): SubagentWaitResponse | null {
    try {
      return this.app.subagents.statusOrPersisted(childId, parentId);
    } catch {
      return null;
    }
  }

  private async waitForChild(
    childId: string,
    parentId: string,
    timeoutMs: number,
    req: http.IncomingMessage,
    res: http.ServerResponse,
    syncCall: boolean,
    inputSeqAtEntry: number,
    onProgress?: (msg?: string) => void,
  ): Promise<McpToolResult> {
    req.setTimeout(0);
    res.setTimeout(0);
    const clientCapMs = this.agyWaitLimitMs(parentId);
    const cappedByClient = clientCapMs !== null && clientCapMs < timeoutMs;
    const effectiveMs = cappedByClient ? clientCapMs : timeoutMs;
    const deadline = Date.now() + effectiveMs;
    const st = this.getOrCreateParentState(parentId);
    let aborted = res.destroyed;
    let activeStop: (() => void) | null = null;
    const waitEntry: ActiveParentWait = {
      interruptedByUser: st.confirmedSeq > inputSeqAtEntry,
      wake: () => {
        activeStop?.();
      },
    };
    st.waits.add(waitEntry);
    const onClose = () => {
      if (!res.writableEnded) {
        aborted = true;
        activeStop?.();
      }
    };
    res.once('close', onClose);

    let last: SubagentWaitResponse | null = null;
    try {
      // Hold here while user input for this parent is being prepared/delivered so a new long wait never starts past it (T-390).
      while (st.inFlightInputs > 0 && !waitEntry.interruptedByUser && !aborted && !this.app.subagents.restarting) {
        const cur = this.safeChildStatus(childId, parentId);
        if (cur && isWaitSettled(cur)) {
          last = cur;
          break;
        }
        const left = deadline - Date.now();
        if (left <= 0) break;
        let settledStop: (() => void) | null = null;
        const wakeSettled = () => settledStop?.();
        st.inputSettledWaiters.add(wakeSettled);
        try {
          const slice = Math.min(this.waitSliceMs, left);
          last = await this.app.subagents.wait(
            childId,
            slice,
            (stop) => {
              activeStop = stop;
              settledStop = stop;
              if (aborted || waitEntry.interruptedByUser || st.inFlightInputs === 0) stop();
            },
            parentId,
          );
        } catch (e) {
          if (e instanceof HttpError) return errTool(httpErrorText(e));
          return errTool((e as Error).message || 'ошибка ожидания субагента');
        } finally {
          st.inputSettledWaiters.delete(wakeSettled);
          activeStop = null;
          settledStop = null;
        }
        if (isWaitSettled(last)) break;
      }

      for (;;) {
        if (aborted || waitEntry.interruptedByUser) break;
        if (last && isWaitSettled(last)) break;
        if (this.app.subagents.restarting) return this.restartWait(childId);
        const left = deadline - Date.now();
        if (left <= 0) {
          if (cappedByClient) {
            const cur = last ?? this.app.subagents.statusOrPersisted(childId, parentId);
            return this.formatWaitResult(cur, true, true, parentId);
          }
          const mins = Math.max(1, Math.round(timeoutMs / 60_000));
          return errTool(
            `субагент не ответил за ${mins} мин, но продолжает работу (session_id: ${childId}; продолжить ожидание — wait_agent с session_id="${childId}")`,
          );
        }
        const slice = Math.min(this.waitSliceMs, left);
        try {
          last = await this.app.subagents.wait(
            childId,
            slice,
            (stop) => {
              activeStop = stop;
              if (aborted || waitEntry.interruptedByUser) stop();
            },
            parentId,
          );
        } catch (e) {
          if (e instanceof HttpError) return errTool(httpErrorText(e));
          return errTool((e as Error).message || 'ошибка ожидания субагента');
        } finally {
          activeStop = null;
        }
        if (isWaitSettled(last)) break;
        if (waitEntry.interruptedByUser) break;
        if (this.app.subagents.restarting) return this.restartWait(childId);
        if (onProgress && !aborted) {
          const snap = this.app.chat.liveAgentOf(this.app.subagents.parentOf(childId) ?? '', childId);
          onProgress(snap?.last ? `${snap.steps} ш.: ${snap.last}` : undefined);
        }
      }
    } finally {
      st.waits.delete(waitEntry);
      res.off('close', onClose);
    }

    // Explicitly distinguish user-input interruption from HTTP disconnect (`aborted`): NEVER call `onSyncWaitAborted` on user input (T-390).
    if (waitEntry.interruptedByUser) {
      const cur = (last && isWaitSettled(last) ? last : null) ?? this.safeChildStatus(childId, parentId) ?? last;
      if (cur && isWaitSettled(cur)) {
        if (cur.status !== 'running') this.app.subagents.acknowledgeChildEvents(parentId, childId);
        else if (cur.phase === 'waiting_parent') this.app.subagents.acknowledgeChildEvents(parentId, childId, { kinds: ['question', 'blocker', 'update'] });
        return this.formatWaitResult(cur, false, false, parentId);
      }
      return this.formatUserInputInterrupt(childId, cur);
    }
    if (aborted) {
      // T-306 invariant: on a synchronous call disconnect, cancel ONLY an unstarted silent launch (`!startedSeen`); never kill a working child.
      if (syncCall) this.app.subagents.onSyncWaitAborted(childId);
      return errTool(`ожидание субагента прервано (session_id: ${childId})`);
    }
    if (!last) return errTool(`субагент не дал ответа (session_id: ${childId})`);
    if (last.status !== 'running') {
      this.app.subagents.acknowledgeChildEvents(parentId, childId);
    } else if (last.phase === 'waiting_parent') {
      this.app.subagents.acknowledgeChildEvents(parentId, childId, { kinds: ['question', 'blocker', 'update'] });
    }
    return this.formatWaitResult(last, false, false, parentId);
  }

  private formatSubagentMeta(last: SubagentWaitResponse): string {
    const secs = last.duration_ms != null ? `${Math.round(last.duration_ms / 1000)} с` : '';
    const tok = last.usage && Object.keys(last.usage).length ? tokensLine(last.usage) : '';
    return [
      `session_id=${last.session_id}`,
      `agent=${last.agent}`,
      last.model ? `model=${last.model}` : '',
      tok,
      secs,
    ]
      .filter(Boolean)
      .join(' · ');
  }

  private describeNeedsInput(last: SubagentWaitResponse): { who: string; what: string; where: string } {
    const parent = this.app.subagents.parentOf(last.session_id);
    const live = parent ? this.app.chat.liveAgentOf(parent, last.session_id) : undefined;
    const desc = last.description || live?.description || '';
    const who = [desc ? `«${desc}»` : '', AGENT_LABEL[last.agent], last.model && last.model !== AGENT_LABEL[last.agent] ? last.model : '']
      .filter(Boolean)
      .join(' · ');
    const perm = last.permission ?? live?.permission;
    const what = perm
      ? `${toolLabel(perm.tool)}${perm.title ? `: ${perm.title}` : ''}${perm.agent ? ` (вложенный агент: ${perm.agent})` : ''}`
      : last.needs_input_reason || live?.needs_input_reason || 'подтверждение действия';
    const where =
      last.agent === 'claude'
        ? 'открой плашку субагента в этом чате (кнопки «Разрешить» / «Запретить» или вкладка «Терминал»)'
        : 'открой плашку субагента в этом чате и ответь на запрос';
    return { who, what, where };
  }

  private formatUserInputInterrupt(childId: string, cur: SubagentWaitResponse | null): McpToolResult {
    const parent = this.app.subagents.parentOf(childId);
    const live = parent ? this.app.chat.liveAgentOf(parent, childId) : undefined;
    const meta = cur ? this.formatSubagentMeta(cur) : `session_id=${childId}`;
    const progress = live ? `шагов: ${live.steps}${live.last ? `, последний шаг: ${live.last}` : ''}` : '';
    return okTool(
      [
        `Ожидание прервано из-за нового сообщения пользователя. Субагент продолжает работу в фоне (${meta}${progress ? ` · ${progress}` : ''}).`,
        `Сначала обработай сообщение пользователя, а затем при необходимости продолжи ожидание через wait_agent с session_id="${childId}" или уточни задачу субагенту через send_to_agent с session_id="${childId}".`,
      ].join('\n'),
    );
  }

  private formatWaitResult(
    last: SubagentWaitResponse,
    nonBlocking: boolean,
    continueHint = false,
    parentId?: string,
  ): McpToolResult {
    const meta = this.formatSubagentMeta(last);
    const resolvedParent = parentId ?? this.app.subagents.parentOf(last.session_id);
    const eventDriven = !!resolvedParent && this.app.subagents.isEventDrivenParent(resolvedParent);

    if (last.status === 'needs_input') {
      const { who, what, where } = this.describeNeedsInput(last);
      return okTool(
        [
          `Субагент ждёт подтверждения пользователя (${who} · ${meta}).`,
          `Что просит: ${what}.`,
          `Где подтвердить пользователю: ${where}.`,
          eventDriven
            ? `Сообщи пользователю коротко, кто и что ждёт подтверждения и где нажать, и освободи ход.`
            : `Сообщи пользователю коротко, кто и что ждёт подтверждения и где нажать; после его ответа продолжи ожидание через wait_agent с session_id="${last.session_id}".`,
        ].join('\n'),
      );
    }
    if (last.phase === 'waiting_parent' && last.pending_question) {
      return okTool(
        [
          `Субагент на паузе и ждёт ответа родителя (${last.pending_question.kind === 'blocker' ? 'блокер' : 'вопрос'} · ${meta}).`,
          `Сообщение субагента: ${last.pending_question.message}`,
          `Ответь ему через send_to_agent(session_id="${last.session_id}", message="...") или останови через stop_agent.`,
        ].join('\n'),
      );
    }
    if (last.status === 'running') {
      const live = resolvedParent ? this.app.chat.liveAgentOf(resolvedParent, last.session_id) : undefined;
      const progress = live ? `шагов: ${live.steps}${live.last ? `, последний шаг: ${live.last}` : ''}` : '';
      const stallLine = last.stall_warning
        ? `Предупреждение о зацикливании (субагент продолжает работу): ${last.stall_warning.detail}. При необходимости направь через send_to_agent(session_id="${last.session_id}", message="...") или останови через stop_agent.`
        : '';
      return okTool(
        [
          `Субагент ещё работает (${meta}${progress ? ` · ${progress}` : ''}).`,
          stallLine,
          eventDriven && !continueHint
            ? `Не вызывай блокирующий wait_agent — освободи ход, и QED сам разбудит тебя скрытым уведомлением, когда субагент закончит работу.`
            : continueHint
              ? `Для продолжения ожидания вызови wait_agent с session_id="${last.session_id}" — окно одного вызова MCP подошло к пределу, субагент продолжает работу.`
              : nonBlocking
                ? `Для ожидания вызови wait_agent с session_id="${last.session_id}".`
                : '',
        ]
          .filter(Boolean)
          .join('\n'),
      );
    }
    if (last.status === 'interrupted') {
      return okTool(
        `Субагент остановлен пользователем (session_id=${last.session_id}). Не перезапускай его без просьбы пользователя.\n[QED subagent: ${meta}]`,
      );
    }
    if (last.status === 'failed' || last.status === 'stopped') {
      return errTool(`субагент (${AGENT_LABEL[last.agent]}) не дал ответа: ${last.error || last.status} (session_id=${last.session_id})`);
    }
    const body = last.result?.trim() ? last.result.trim() : '(пустой ответ)';
    const attached = last.files?.length ? `\n\nПрикреплённые файлы результата: ${last.files.map((f) => `${f.name} (${f.path})`).join(', ')}` : '';
    return okTool(`${body}${attached}\n\n[QED subagent: ${meta}]`);
  }

  private sendJsonRpc(res: http.ServerResponse, status: number, payload: unknown): void {
    if (res.writableEnded || res.destroyed) return;
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
    });
    res.end(body);
  }
}
