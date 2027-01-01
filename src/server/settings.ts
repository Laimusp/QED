/**
 * Board settings (SPEC §«Интерфейс» «Настройки», api.ts `BoardSettings`): `~/.qed/settings.json` — one file for every project
 * and every board of this server; the reading side is shared (src/shared/settings.ts: `qed link` reads it too). A
 * session reads it when it opens and a linking when it starts, so a change applies to the next one without a restart;
 * a missing, broken or hand-edited file never stops them: a value this server does not know reads as «not chosen»,
 * keys it does not know are kept on write.
 */
import { AGENT_KINDS, AGY_EFFORTS, ANSWER_STYLES, CODEX_EFFORTS, DISCORD_APP_ID_RE, DISCORD_LIST_MAX, EFFORT_LEVELS, IDLE_SLEEP_MINUTES_MAX, IDLE_SLEEP_MINUTES_MIN, LAUNCH_AGENT_SETTINGS, LIMIT_SLEEP_AT, LIMIT_WINDOWS_PER_AGENT_MAX, LONG_PASTE_MODES, LONG_PASTE_THRESHOLD_MAX, LONG_PASTE_THRESHOLD_MIN, PROFILE_ID_RE, SUBAGENT_MAX_PER_PARENT_MAX, SUBAGENT_MAX_PER_PARENT_MIN, SUBAGENT_PER_PARENT_MAX, isAgentKind, isAgyEffort, isAnswerStyle, isCodexEffort, isCoreSkill, isEffortLevel, isLaunchAgentSetting, isLongPasteMode, isModelValue, isOptionalSkill, isSubagentDeliveryMode, isValidLimitWindowKey, normalizeDiscordGameEntry, normalizeDiscordProjectEntry, type AgentKind, type AgyEffort, type AgyModel, type BoardSettings, type CodexModel, type EffortLevel, type HelperId, type LimitsWindowMap, type ModelOption, type OptionalSkillName, type QedConfig, type SettingsResponse, type SettingsUpdate } from '../shared/api.js';
import { AGENT_LABEL, AGY_EFFORT_LABEL, ANSWER_STYLE_LABEL, CODEX_EFFORT_LABEL, EFFORT_LABEL, LAUNCH_AGENT_LABEL, LONG_PASTE_MODE_LABEL, idleSleepDuration } from '../shared/labels.js';
import { agyChoiceProblem, agySplitChoice } from './agy/models.js';
import { linkAi } from '../shared/schema.js';
import { resolveStorageDirs, storageDirProblem, type ResolveStorageOptions } from '../shared/homeguard.js';
import { helperSettingsFromRaw, readSettings, readSettingsFile, settingsFromRaw, settingsPath, validBridgeFamily, validMcpName, validTimeZone, validUpdateSource, type HelperSettings } from '../shared/settings.js';
import { writeFileAtomic } from '../shared/store.js';

export { readSettings, settingsPath };

/** A model and a profile of one purpose (T-211, T-283): the file keeps one of the two. */
const PAIRS = [
  ['link_model', 'link_profile'],
  ['chat_model', 'chat_profile'],
  ['codex_model', 'codex_profile'],
  ['link_codex_model', 'link_codex_profile'],
  ['agy_model', 'agy_profile'],
  ['link_agy_model', 'link_agy_profile'],
] as const;

export type ProfileSettingKey = (typeof PAIRS)[number][1];

/**
 * PATCH body → the fields to change, or what is wrong with it in words. `models` — the list Claude Code offers, when the
 * server has read it: a model outside the list is refused (the next linking would fail on it); without the list any
 * well-formed name passes. `profileProblem` — why a profile or a provider's model cannot be chosen for `key`
 * («что не так → что сделать»); null — it can; absent — any well-formed id passes. A model chosen clears the
 * profile of its pair and back (`PAIRS`), unless the body sets both. `agyModels` — Antigravity's families (T-251, GET
 * /api/agy/models) when read: a model outside them is refused, a whole id of agy (`gemini-4-neon-high`) is kept as its
 * family and its level, a level the chosen family lacks is refused; without the list any well-formed name passes.
 */
export function parseSettingsUpdate(
  body: unknown,
  models?: readonly ModelOption[] | null,
  profileProblem?: (id: string, key: ProfileSettingKey) => string | null,
  codexModels?: readonly CodexModel[] | null,
  codexProblem?: (model: string, provider: string | null) => string | null,
  agyModels?: readonly AgyModel[] | null,
  agyProblem?: (model: string, provider: string | null, effort?: AgyEffort | null) => string | null,
  storageOpts?: ResolveStorageOptions,
): SettingsUpdate | string {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'тело должно быть JSON-объектом';
  const out: SettingsUpdate = {};
  for (const [k, v] of Object.entries(body)) {
    if (k === 'agent_permissions') {
      if (v !== 'safe' && v !== 'full') return 'выбери ограниченный или полный доступ';
      out[k] = v;
    } else if (k === 'blocked_mcps') {
      if (!Array.isArray(v) || v.length > 100 || !v.every(validMcpName))
        return 'укажи до 100 имён MCP из латинских букв, цифр, дефиса и подчёркивания. Встроенный MCP QED отключить нельзя';
      out[k] = [...new Set(v)];
    } else if (k === 'disabled_skills') {
      if (!Array.isArray(v)) return 'отключённые встроенные навыки — нужен список имён';
      const seen = new Set<OptionalSkillName>();
      const list: OptionalSkillName[] = [];
      for (const item of v) {
        if (typeof item !== 'string') return 'отключённые встроенные навыки — каждое имя должно быть строкой';
        if (isCoreSkill(item)) return `базовый навык /${item} отключить нельзя — на нём держатся кнопки доски`;
        if (!isOptionalSkill(item)) return `неизвестный встроенный навык ${JSON.stringify(item)}`;
        if (!seen.has(item)) {
          seen.add(item);
          list.push(item);
        }
      }
      out.disabled_skills = list;
    } else if (k === 'board_subagents') {
      if (typeof v !== 'boolean') return `приоритет субагентов доски ${JSON.stringify(v)} — нужно true или false`;
      out.board_subagents = v;
    } else if (k === 'subagent_delivery') {
      if (!isSubagentDeliveryMode(v)) return `режим доставки субагентов ${JSON.stringify(v)} — нужно events или wait`;
      out.subagent_delivery = v;
    } else if (k === 'subagent_max_per_parent') {
      if (
        typeof v !== 'number' ||
        !Number.isInteger(v) ||
        v < SUBAGENT_MAX_PER_PARENT_MIN ||
        v > SUBAGENT_MAX_PER_PARENT_MAX
      )
        return `лимит субагентов на чат ${JSON.stringify(v)} — нужно целое число от ${SUBAGENT_MAX_PER_PARENT_MIN} до ${SUBAGENT_MAX_PER_PARENT_MAX}`;
      out.subagent_max_per_parent = v;
    } else if (k === 'protect_home_root') {
      if (typeof v !== 'boolean') return `защита корня домашней папки ${JSON.stringify(v)} — нужно true или false`;
      out.protect_home_root = v;
    } else if (k === 'projects_dir' || k === 'artifacts_dir') {
      if (v === null || (typeof v === 'string' && !v.trim())) {
        out[k] = null;
      } else if (typeof v === 'string') {
        const trimmed = v.trim();
        const why = storageDirProblem(trimmed, k === 'projects_dir' ? 'projects' : 'artifacts', storageOpts);
        if (why) return why;
        out[k] = trimmed;
      } else {
        return `${k === 'projects_dir' ? 'папка проектов' : 'папка отчётов и черновиков'} — нужна строка с путём или null`;
      }
    } else if (k === 'git_skip_hooks' || k === 'git_trust_directories' || k === 'updates_enabled' || k === 'auto_restart') {
      if (typeof v !== 'boolean') return 'выбери, включить настройку или выключить';
      out[k] = v;
    } else if (k === 'update_source') {
      if (v !== null && !validUpdateSource(v)) return 'укажи проект GitHub в виде владелец/проект';
      out[k] = v;
    } else if (k === 'time_zone') {
      if (v !== null && !validTimeZone(v)) return 'укажи часовой пояс из справочника IANA, например Asia/Tokyo';
      out[k] = v;
    } else if (k === 'agy_bridge_family') {
      if (v !== null && !validBridgeFamily(v)) return 'укажи семейство моделей Antigravity одним словом';
      out[k] = v;
    } else if (k === 'chat_effort' || k === 'link_effort') {
      if (v !== null && !isEffortLevel(v)) return `глубина размышлений ${JSON.stringify(v)} — нужна одна из: ${EFFORT_LEVELS.join(', ')} (null — не выбрана)`;
      out[k] = v;
    } else if (k === 'link_model' || k === 'chat_model') {
      if (v !== null && !isModelValue(v)) return `модель ${JSON.stringify(v)} — нужно имя модели Claude Code одним словом (null — не выбрана)`;
      if (v !== null && models?.length && !models.some((m) => m.value === v)) return `модели ${v} нет в списке Claude Code — выбери из списка`;
      out[k] = v;
    } else if (k === 'link_profile' || k === 'chat_profile' || k === 'codex_profile' || k === 'link_codex_profile' || k === 'agy_profile' || k === 'link_agy_profile') {
      if (v !== null && (typeof v !== 'string' || !PROFILE_ID_RE.test(v))) return `профиль ${JSON.stringify(v)} — нужен номер профиля или модели провайдера (null — не выбран)`;
      const why = v !== null && profileProblem ? profileProblem(v, k) : null;
      if (why) return why;
      out[k] = v;
    } else if (k === 'limit_sleep') {
      if (typeof v !== 'boolean') return `сон у лимита ${JSON.stringify(v)} — нужно true или false`;
      out.limit_sleep = v;
    } else if (k === 'idle_sleep') {
      if (typeof v !== 'boolean') return `сон при простое ${JSON.stringify(v)} — нужно true или false`;
      out.idle_sleep = v;
    } else if (k === 'idle_sleep_minutes') {
      if (typeof v !== 'number' || !Number.isInteger(v) || v < IDLE_SLEEP_MINUTES_MIN || v > IDLE_SLEEP_MINUTES_MAX)
        return `время простоя ${JSON.stringify(v)} — нужно целое число минут от ${IDLE_SLEEP_MINUTES_MIN} до ${IDLE_SLEEP_MINUTES_MAX}`;
      out.idle_sleep_minutes = v;
    } else if (k === 'draft_sync') {
      if (typeof v !== 'boolean') return `черновик на всех устройствах ${JSON.stringify(v)} — нужно true или false`;
      out.draft_sync = v;
    } else if (k === 'long_paste_file') {
      if (typeof v !== 'boolean') return `длинная вставка файлом ${JSON.stringify(v)} — нужно true или false`;
      out.long_paste_file = v;
    } else if (k === 'long_paste_threshold') {
      if (typeof v !== 'number' || !Number.isInteger(v) || v < LONG_PASTE_THRESHOLD_MIN || v > LONG_PASTE_THRESHOLD_MAX)
        return `порог длинной вставки ${JSON.stringify(v)} — нужно целое число символов от ${LONG_PASTE_THRESHOLD_MIN} до ${LONG_PASTE_THRESHOLD_MAX}`;
      out.long_paste_threshold = v;
    } else if (k === 'long_paste_mode') {
      if (!isLongPasteMode(v)) return `режим длинной вставки ${JSON.stringify(v)} — нужен один из: ${LONG_PASTE_MODES.join(', ')}`;
      out.long_paste_mode = v;
    } else if (k === 'chat_loose') {
      if (typeof v !== 'boolean') return `новый чат без проекта ${JSON.stringify(v)} — нужно true или false`;
      out.chat_loose = v;
    } else if (k === 'claude_notify') {
      if (typeof v !== 'boolean') return `сообщения агента на телефон ${JSON.stringify(v)} — нужно true или false`;
      out.claude_notify = v;
    } else if (k === 'answer_style') {
      if (!isAnswerStyle(v)) return `стиль ответов ${JSON.stringify(v)} — нужен один из: ${ANSWER_STYLES.join(', ')}`;
      out.answer_style = v;
    } else if (k === 'chat_agent') {
      if (!isAgentKind(v)) return `основной агент ${JSON.stringify(v)} — нужен один из: ${AGENT_KINDS.join(', ')}`;
      out.chat_agent = v;
    } else if (isLaunchAgentSetting(k)) {
      if (v !== null && !isAgentKind(v)) return `для «${LAUNCH_AGENT_LABEL[k]}» выбери агента из списка или основной агент`;
      out[k] = v;
    } else if (k === 'codex_model') {
      if (v !== null && !isModelValue(v)) return `модель Codex ${JSON.stringify(v)} — нужно имя модели одним словом (null — как решит Codex)`;
      out.codex_model = v;
    } else if (k === 'codex_provider') {
      if (v !== null && (typeof v !== 'string' || !PROFILE_ID_RE.test(v))) return `провайдер модели Codex ${JSON.stringify(v)} — нужен номер провайдера QED (null — модель Codex)`;
      out.codex_provider = v;
    } else if (k === 'codex_effort' || k === 'link_codex_effort') {
      if (v !== null && !isCodexEffort(v)) return `глубина Codex ${JSON.stringify(v)} — нужна одна из: ${CODEX_EFFORTS.join(', ')} (null — как у модели)`;
      out[k] = v;
    } else if (k === 'link_agent') {
      if (v !== null && !isAgentKind(v)) return `кто называет задачи и ищет связи ${JSON.stringify(v)} — нужен один из: ${AGENT_KINDS.join(', ')} (null — основной агент)`;
      out.link_agent = v;
    } else if (k === 'link_codex_model') {
      if (v !== null && !isModelValue(v)) return `модель Codex ${JSON.stringify(v)} — нужно имя модели одним словом (null — как решит Codex)`;
      // only Codex's own models: a provider's goes through the board's relay, which a background run does not have
      if (v !== null && codexModels?.length && !codexModels.some((m) => m.value === v && !m.provider)) return `модели ${v} нет в списке Codex — выбери из списка`;
      out.link_codex_model = v;
    } else if (k === 'agy_model' || k === 'link_agy_model') {
      if (v !== null && !isModelValue(v)) return `модель Antigravity ${JSON.stringify(v)} — нужно имя модели одним словом (null — как решит Antigravity)`;
      out[k] = v;
    } else if (k === 'agy_provider') {
      if (v !== null && (typeof v !== 'string' || !PROFILE_ID_RE.test(v))) return `провайдер модели Antigravity ${JSON.stringify(v)} — нужен номер провайдера QED (null — модель Antigravity)`;
      out.agy_provider = v;
    } else if (k === 'agy_effort' || k === 'link_agy_effort') {
      if (v !== null && !isAgyEffort(v)) return `глубина Antigravity ${JSON.stringify(v)} — нужна одна из: ${AGY_EFFORTS.join(', ')} (null — как у модели)`;
      out[k] = v;
    } else if (k === 'limits_dynamic') {
      if (typeof v !== 'boolean') return `лимиты в шапке по открытой сессии ${JSON.stringify(v)} — нужно true или false`;
      out.limits_dynamic = v;
    } else if (k === 'limits_agent') {
      if (v !== null && !isAgentKind(v)) return `агент лимитов в шапке ${JSON.stringify(v)} — нужен один из: ${AGENT_KINDS.join(', ')} (null — основной агент)`;
      out.limits_agent = v;
    } else if (k === 'limits_hidden_agents') {
      if (!Array.isArray(v)) return 'скрытые агенты лимитов — нужен список агентов';
      const list: AgentKind[] = [];
      for (const item of v) {
        if (!isAgentKind(item)) return `скрытый агент лимитов ${JSON.stringify(item)} — нужен один из: ${AGENT_KINDS.join(', ')}`;
        if (!list.includes(item)) list.push(item);
      }
      out.limits_hidden_agents = list;
    } else if (k === 'limits_hidden_windows' || k === 'limits_header_windows') {
      const label = k === 'limits_hidden_windows' ? 'скрытые окна лимитов' : 'закреплённые окна лимитов в шапке';
      const parsed = parseLimitsWindowMap(v, label);
      if (typeof parsed === 'string') return parsed;
      out[k] = parsed;
    } else if (k === 'discord_presence') {
      if (typeof v !== 'boolean') return `статус в Discord ${JSON.stringify(v)} — нужно true или false`;
      out.discord_presence = v;
    } else if (k === 'discord_app_id') {
      if (v === null || v === '') {
        out.discord_app_id = null;
      } else if (typeof v === 'string' && DISCORD_APP_ID_RE.test(v.trim())) {
        out.discord_app_id = v.trim();
      } else {
        return 'Discord Application ID — нужно число из 17–22 цифр из Discord Developer Portal (или пусто)';
      }
    } else if (k === 'discord_project_whitelist') {
      const parsed = parseStringList(v, normalizeDiscordProjectEntry, 'белый список проектов Discord');
      if (typeof parsed === 'string') return parsed;
      out.discord_project_whitelist = parsed;
    } else if (k === 'discord_games_extra' || k === 'discord_games_ignore') {
      const label = k === 'discord_games_extra' ? 'список игр Discord' : 'список исключений игр Discord';
      const parsed = parseStringList(v, normalizeDiscordGameEntry, label);
      if (typeof parsed === 'string') return parsed;
      out[k] = parsed;
    } else return `неизвестная настройка ${k}`;
  }
  // T-251, T-303: Antigravity's model against its list or QED provider — `agy_provider` travels with `agy_model`
  if ('agy_provider' in out && !('agy_model' in out)) return 'провайдер модели Antigravity — только вместе с моделью (agy_model)';
  if ('agy_model' in out) {
    const v = out.agy_model ?? null;
    if (v === null && out.agy_provider != null) return 'провайдер модели Antigravity — только вместе с моделью (agy_model)';
    out.agy_provider ??= null;
    if (v !== null) {
      if (out.agy_provider) {
        const why = agyProblem ? agyProblem(v, out.agy_provider, out.agy_effort ?? null) : null;
        if (why) return why;
      } else if (agyModels?.length) {
        const why = agyProblem ? agyProblem(v, null, out.agy_effort ?? null) : agyChoiceProblem({ model: v, effort: out.agy_effort ?? null }, agyModels);
        if (why) return why;
        const split = agySplitChoice(v, out.agy_effort ?? null, agyModels);
        out.agy_model = split.model;
        if (split.effort !== (out.agy_effort ?? null)) out.agy_effort = split.effort;
      }
    }
  }
  if (out.link_agy_model && agyModels?.length) {
    const why = agyChoiceProblem({ model: out.link_agy_model, effort: out.link_agy_effort ?? null }, agyModels);
    if (why) return why;
    const split = agySplitChoice(out.link_agy_model, out.link_agy_effort ?? null, agyModels);
    out.link_agy_model = split.model;
    if (split.effort !== (out.link_agy_effort ?? null)) out.link_agy_effort = split.effort;
  }
  // T-231: a model of Codex names its provider with it — none named is Codex's own list
  if ('codex_provider' in out && !('codex_model' in out)) return 'провайдер модели Codex — только вместе с моделью (codex_model)';
  if ('codex_model' in out) {
    const v = out.codex_model ?? null;
    if (v === null && out.codex_provider != null) return 'провайдер модели Codex — только вместе с моделью (codex_model)';
    out.codex_provider ??= null;
    if (v !== null) {
      const why = codexProblem
        ? codexProblem(v, out.codex_provider)
        : !out.codex_provider && codexModels?.length && !codexModels.some((m) => m.value === v && !m.provider)
          ? `модели ${v} нет в списке Codex — выбери из списка`
          : null;
      if (why) return why;
    }
  }
  for (const [model, profile] of PAIRS) {
    if (out[model] != null && out[profile] != null) return `${model} и ${profile} — что-то одно: модель или профиль`;
    if (out[model] != null && !(profile in out)) out[profile] = null;
    if (out[profile] != null && !(model in out)) {
      out[model] = null;
      if (profile === 'codex_profile' && !('codex_provider' in out)) out.codex_provider = null;
      if (profile === 'agy_profile' && !('agy_provider' in out)) out.agy_provider = null;
    }
  }
  return out;
}

/**
 * Why the main agent of `update` cannot be chosen (T-249): an agent this server has no driver of (`ready` false — Claude
 * Code always is) — «что не так → что сделать», naming the ones it can take; null — it can, or no main agent in it.
 */
export function agentChoiceProblem(update: SettingsUpdate, ready: (agent: AgentKind) => boolean, available = ready): string | null {
  const a = update.chat_agent;
  if (a && !ready(a)) {
    const can = AGENT_KINDS.filter((k) => ready(k)).map((k) => AGENT_LABEL[k]);
    return `${AGENT_LABEL[a]} основным агентом в этой версии QED ещё не подключён → выбери ${can.join(' или ')}`;
  }
  for (const k of LAUNCH_AGENT_SETTINGS) {
    const choice = update[k];
    if (choice && !available(choice)) return launchAgentUnavailable(choice);
  }
  return null;
}

export const launchAgentUnavailable = (agent: AgentKind): string =>
  `${AGENT_LABEL[agent]} недоступен для запуска на этом компьютере → выбери другого агента или проверь установку программы`;

/** Applies `update` (null removes the choice) over the file, keeps the keys it does not know, writes atomically. */
export function writeSettings(update: SettingsUpdate, file: string = settingsPath()): BoardSettings {
  const raw = readSettingsFile(file);
  for (const [k, v] of Object.entries(update)) {
    if (v == null) delete raw[k];
    else raw[k] = v;
  }
  writeFileAtomic(file, JSON.stringify(raw, null, 2) + '\n');
  return settingsFromRaw(raw);
}

/**
 * `helpers.<id>` of the file (T-072, T-395): `enabled`, `model`, and `effort`;
 * every other key of the file and of `helpers` is kept, the write is atomic. A malformed `helpers` is replaced.
 */
export function writeHelperSettings(id: HelperId, patch: { enabled?: boolean; model?: string | null; effort?: string | null }, file: string = settingsPath()): HelperSettings {
  const raw = readSettingsFile(file);
  const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? { ...(v as Record<string, unknown>) } : {});
  const helpers = obj(raw.helpers);
  const entry = obj(helpers[id]);
  if (patch.enabled !== undefined) entry.enabled = patch.enabled;
  if ('model' in patch) {
    if (patch.model == null) delete entry.model;
    else entry.model = patch.model;
  }
  // the level of Claude, Codex (T-243) or Antigravity (T-251) in review; null — the model's own
  if ('effort' in patch) {
    if (patch.effort == null) delete entry.effort;
    else entry.effort = patch.effort;
  }
  helpers[id] = entry;
  raw.helpers = helpers;
  writeFileAtomic(file, JSON.stringify(raw, null, 2) + '\n');
  return helperSettingsFromRaw(raw);
}

/**
 * The server's log after a saved change: a line per changed setting — what the next session or linking takes.
 * `nameOf` — a profile's or a provider model's name by its id (the id itself when absent).
 */
export function settingsLog(update: SettingsUpdate, s: BoardSettings, nameOf: (id: string) => string = (id) => id): string[] {
  const out: string[] = [];
  if ('agent_permissions' in update) out.push(s.agent_permissions === 'full' ? 'агентам разрешён полный доступ' : 'доступ агентов ограничен');
  if ('blocked_mcps' in update) out.push(`отключено серверов MCP — ${s.blocked_mcps?.length ?? 0}`);
  if ('disabled_skills' in update)
    out.push(`отключённые встроенные навыки: ${s.disabled_skills?.length ? s.disabled_skills.map((n) => `/${n}`).join(', ') : 'нет — все включены'}`);
  if ('board_subagents' in update)
    out.push(`субагенты через доску QED: ${s.board_subagents !== false ? 'включены — обычные субагенты идут в живые чаты доски' : 'выключены — своя модель использует встроенных субагентов'}`);
  if ('subagent_delivery' in update)
    out.push(
      `доставка ответов субагентов (Antigravity и Codex): ${s.subagent_delivery === 'wait' ? 'ожидание через wait_agent' : 'события без блокировки хода'}`,
    );
  if ('subagent_max_per_parent' in update)
    out.push(`лимит одновременных субагентов на чат: ${s.subagent_max_per_parent ?? SUBAGENT_PER_PARENT_MAX}`);
  if ('protect_home_root' in update)
    out.push(`защита корня домашней папки: ${s.protect_home_root !== false ? 'включена — запись в корень ~ и системные папки блокируется' : 'выключена'}`);
  if ('projects_dir' in update)
    out.push(`папка проектов: ${s.projects_dir ?? 'автовыбор'}`);
  if ('artifacts_dir' in update)
    out.push(`папка отчётов и черновиков: ${s.artifacts_dir ?? 'по умолчанию (~/qed-files)'}`);
  if ('git_skip_hooks' in update) out.push(s.git_skip_hooks ? 'проверки git пропускаются' : 'проверки git включены');
  if ('git_trust_directories' in update) out.push(s.git_trust_directories ? 'включено автоматическое доверие папкам git' : 'автоматическое доверие папкам git отключено');
  if ('updates_enabled' in update) out.push(s.updates_enabled ? 'проверка обновлений включена' : 'проверка обновлений отключена');
  if ('update_source' in update) out.push('изменён источник обновлений');
  if ('auto_restart' in update) out.push(s.auto_restart !== false ? 'автоперезапуск сервера после выкладки включён' : 'автоперезапуск сервера после выкладки выключен');
  if ('time_zone' in update) out.push(`часовой пояс задач — ${s.time_zone ?? 'как на компьютере'}`);
  if ('agy_bridge_family' in update) out.push('изменено семейство моделей Antigravity');
  if ('chat_effort' in update) out.push(`глубина размышлений новых сессий: ${s.chat_effort ? EFFORT_LABEL[s.chat_effort] : 'не выбрана, как в окружении'}`);
  if ('chat_model' in update || 'chat_profile' in update)
    out.push(`модель сессий: ${s.chat_profile ? `«${nameOf(s.chat_profile)}» — у новых сессий и чатов` : (s.chat_model ?? 'не выбрана, как решит Claude Code')}`);
  if ('link_model' in update || 'link_profile' in update) out.push(`модель названий и связей: ${s.link_profile ? `«${nameOf(s.link_profile)}»` : (s.link_model ?? 'не выбрана, как в config.yaml проекта')}`);
  if ('link_effort' in update) out.push(`глубина размышлений названий и связей: ${s.link_effort ? EFFORT_LABEL[s.link_effort] : 'не выбрана, как в config.yaml проекта'}`);
  if ('limit_sleep' in update) out.push(`сон у лимита: ${s.limit_sleep ? `включён — при ${LIMIT_SLEEP_AT} % агенты ждут сброса` : 'выключен'}`);
  if ('idle_sleep' in update || 'idle_sleep_minutes' in update)
    out.push(`сон при простое: ${s.idle_sleep ? `включён — через ${idleSleepDuration(s.idle_sleep_minutes)} бездействия` : 'выключен'}`);
  if ('draft_sync' in update) out.push(`черновик поля чата на всех устройствах: ${s.draft_sync ? 'включён' : 'выключен — черновики остаются на своих устройствах'}`);
  if ('long_paste_file' in update || 'long_paste_threshold' in update || 'long_paste_mode' in update)
    out.push(
      s.long_paste_file
        ? `длинная вставка файлом: включена — от ${s.long_paste_threshold} симв., отправка «${LONG_PASTE_MODE_LABEL[s.long_paste_mode]}»`
        : 'длинная вставка файлом: выключена',
    );
  if ('chat_loose' in update) out.push(`новый чат: ${s.chat_loose ? 'без проекта' : 'в открытом проекте'}`);
  if ('claude_notify' in update) out.push(`сообщения агента на телефон: ${s.claude_notify ? 'включены' : 'выключены — qed notify отказывает'}`);
  if ('answer_style' in update) out.push(`стиль ответов новых сессий: «${ANSWER_STYLE_LABEL[s.answer_style]}»`);
  if ('chat_agent' in update) out.push(`основной агент новых сессий и чатов: ${AGENT_LABEL[s.chat_agent]}`);
  for (const key of LAUNCH_AGENT_SETTINGS) {
    if (key in update) out.push(`${LAUNCH_AGENT_LABEL[key]} — ${s[key] ? AGENT_LABEL[s[key]] : `основной агент (${AGENT_LABEL[s.chat_agent]})`}`);
  }
  if ('codex_model' in update || 'codex_profile' in update)
    out.push(`модель Codex: ${s.codex_profile ? `«${nameOf(s.codex_profile)}»` : s.codex_model ? `${s.codex_model}${s.codex_provider ? ` у провайдера ${nameOf(s.codex_provider)}` : ''}` : 'не выбрана, как решит Codex'}`);
  if ('codex_effort' in update) out.push(`глубина Codex: ${s.codex_effort ? CODEX_EFFORT_LABEL[s.codex_effort] : 'не выбрана, как у модели'}`);
  if ('link_agent' in update) out.push(`названия, связи и выводы чатов делает: ${s.link_agent ? AGENT_LABEL[s.link_agent] : `основной агент (${AGENT_LABEL[s.chat_agent]})`}`);
  if ('link_codex_model' in update || 'link_codex_profile' in update)
    out.push(`модель Codex для названий и связей: ${s.link_codex_profile ? `«${nameOf(s.link_codex_profile)}»` : (s.link_codex_model ?? 'не выбрана, как решит Codex')}`);
  if ('link_codex_effort' in update) out.push(`глубина Codex для названий и связей: ${s.link_codex_effort ? CODEX_EFFORT_LABEL[s.link_codex_effort] : 'не выбрана, как в config.yaml проекта'}`);
  if ('agy_model' in update || 'agy_profile' in update)
    out.push(`модель Antigravity: ${s.agy_profile ? `«${nameOf(s.agy_profile)}»` : s.agy_model ? `${s.agy_model}${s.agy_provider ? ` у провайдера ${nameOf(s.agy_provider)}` : ''}` : 'не выбрана, как решит Antigravity'}`);
  if ('agy_effort' in update) out.push(`глубина Antigravity: ${s.agy_effort ? AGY_EFFORT_LABEL[s.agy_effort] : 'не выбрана, как у модели'}`);
  if ('link_agy_model' in update || 'link_agy_profile' in update)
    out.push(`модель Antigravity для названий и связей: ${s.link_agy_profile ? `«${nameOf(s.link_agy_profile)}»` : (s.link_agy_model ?? 'не выбрана, как решит Antigravity')}`);
  if ('link_agy_effort' in update) out.push(`глубина Antigravity для названий и связей: ${s.link_agy_effort ? AGY_EFFORT_LABEL[s.link_agy_effort] : 'не выбрана, как в config.yaml проекта'}`);
  if ('limits_dynamic' in update) out.push(`лимиты в шапке по открытой сессии: ${s.limits_dynamic ? 'включены' : 'выключены'}`);
  if ('limits_agent' in update) out.push(`агент лимитов в шапке: ${s.limits_agent ? AGENT_LABEL[s.limits_agent] : `основной агент (${AGENT_LABEL[s.chat_agent]})`}`);
  if ('limits_hidden_agents' in update)
    out.push(`скрытые агенты в лимитах: ${s.limits_hidden_agents?.length ? s.limits_hidden_agents.map((a) => AGENT_LABEL[a]).join(', ') : 'нет — видны все'}`);
  if ('limits_hidden_windows' in update) {
    const n = countWindowMap(s.limits_hidden_windows);
    out.push(`скрытые окна лимитов: ${n ? `${n} шт.` : 'нет — видны все'}`);
  }
  if ('limits_header_windows' in update) {
    const n = countWindowMap(s.limits_header_windows);
    out.push(`закреплённые окна в шапке: ${n ? `${n} шт.` : 'автовыбор'}`);
  }
  if ('discord_presence' in update) out.push(`статус работы в Discord: ${s.discord_presence ? 'включён' : 'выключен'}`);
  if ('discord_app_id' in update) out.push(`Discord Application ID: ${s.discord_app_id ?? 'не задан'}`);
  if ('discord_project_whitelist' in update)
    out.push(`белый список проектов для Discord: ${s.discord_project_whitelist.length ? `${s.discord_project_whitelist.length} шт.` : 'пуст — названия скрыты'}`);
  if ('discord_games_extra' in update) out.push(`дополнительные игры для Discord: ${s.discord_games_extra.length} шт.`);
  if ('discord_games_ignore' in update) out.push(`исключения игр для Discord: ${s.discord_games_ignore.length} шт.`);
  return out;
}

function countWindowMap(map: LimitsWindowMap | undefined): number {
  if (!map) return 0;
  let total = 0;
  for (const list of Object.values(map)) if (Array.isArray(list)) total += list.length;
  return total;
}

function parseLimitsWindowMap(v: unknown, label: string): LimitsWindowMap | string {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return `${label} — нужен объект по агентам`;
  const out: LimitsWindowMap = {};
  for (const [agent, list] of Object.entries(v as Record<string, unknown>)) {
    if (!isAgentKind(agent)) return `${label}: неизвестный агент ${JSON.stringify(agent)} — нужен один из: ${AGENT_KINDS.join(', ')}`;
    if (!Array.isArray(list)) return `${label} (${AGENT_LABEL[agent]}) — нужен список ключей окон`;
    if (list.length > LIMIT_WINDOWS_PER_AGENT_MAX) return `${label} (${AGENT_LABEL[agent]}) — не больше ${LIMIT_WINDOWS_PER_AGENT_MAX} окон`;
    const keys: string[] = [];
    for (const item of list) {
      if (!isValidLimitWindowKey(item)) return `${label} (${AGENT_LABEL[agent]}): неверный ключ окна ${JSON.stringify(item)}`;
      if (!keys.includes(item)) keys.push(item);
    }
    if (keys.length) out[agent] = keys;
  }
  return out;
}

function parseStringList(v: unknown, normalize: (item: unknown) => string | null, label: string): string[] | string {
  if (!Array.isArray(v)) return `${label} — нужен список строк`;
  if (v.length > DISCORD_LIST_MAX) return `${label} — не больше ${DISCORD_LIST_MAX} записей`;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of v) {
    if (typeof item !== 'string') return `${label} — каждый элемент должен быть строкой`;
    const norm = normalize(item);
    if (!norm) continue;
    const key = norm.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(norm);
  }
  return out;
}

/**
 * The effort a session gets while nothing is chosen: `CLAUDE_CODE_EFFORT_LEVEL` the server inherited (its sessions
 * inherit it too — `scrubEnv` keeps it). `auto` or anything else → null: Claude Code's settings or the model decide.
 */
export function inheritedEffort(env: NodeJS.ProcessEnv = process.env): EffortLevel | null {
  const v = env.CLAUDE_CODE_EFFORT_LEVEL;
  return isEffortLevel(v) ? v : null;
}

/** `ai` — config of the open project (DEFAULT_CONFIG without one): what linking takes while the board chooses nothing. */
export function settingsResponse(
  settings: BoardSettings,
  ai: QedConfig['ai'],
  env: NodeJS.ProcessEnv = process.env,
  storageOpts?: ResolveStorageOptions,
): SettingsResponse {
  const link = linkAi(ai);
  const dirs = resolveStorageDirs(settings, { env, ...storageOpts });
  return {
    settings,
    system_time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    inherited_effort: inheritedEffort(env),
    link_inherited: { model: link.model, effort: isEffortLevel(link.effort) ? link.effort : null },
    effective_projects_dir: dirs.projectsDir,
    effective_artifacts_dir: dirs.artifactsDir,
  };
}

/**
 * Env of a new main-chat session: the chosen effort as `CLAUDE_CODE_EFFORT_LEVEL`. Claude Code ranks that variable above
 * `--effort`, `/effort` and its `effortLevel` settings (https://code.claude.com/docs/en/env-vars), so a flag would lose to the
 * one the owner's environment pins (Windows user variables: max) — checked on 2.1.308: the variable medium with
 * `--effort low` → the session runs medium. Nothing chosen → nothing set: the session inherits the server's value.
 */
export function chatEffortEnv(s: BoardSettings): Record<string, string> {
  return s.chat_effort ? { CLAUDE_CODE_EFFORT_LEVEL: s.chat_effort } : {};
}

/**
 * Env of a session's launch without a profile (T-211): the model chosen in the board's settings as `ANTHROPIC_MODEL` —
 * Claude Code takes it below `--model` and above its own `model` setting (https://code.claude.com/docs/en/model-config),
 * so a conversation gone on with gets it too, and `/model` in the session still changes it for the session. A launch on
 * a profile has its own `--model` and never gets it. Nothing chosen → nothing set: Claude Code decides.
 */
export function chatModelEnv(s: BoardSettings): Record<string, string> {
  return s.chat_model ? { ANTHROPIC_MODEL: s.chat_model } : {};
}
