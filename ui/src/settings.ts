/**
 * Board settings (GET / PATCH /api/settings → `~/.qed/settings.json` on the server, one set for every project): read at
 * start and each time the settings window opens. A choice shows at once and is saved in the background — one request
 * at a time, the last choice of each setting wins (dragging a slider across all steps sends at most two); a refused
 * save puts back what the server holds, so no control shows a value the next session or linking will not get.
 * The model list of «Названия и связи задач» comes from GET /api/models — Claude Code's own list, kept by the server;
 * Codex's (T-229) from GET /api/codex/models.
 */
import { AGENT_KINDS, EFFORT_LEVELS, OPTIONAL_SKILLS, clampEffort, isAgentKind, isAnswerStyle, isLaunchAgentSetting, isLongPasteMode, isValidLimitWindowKey, type AgentKind, type AgyEffort, type AnswerStyle, type CodexEffort, type EffortLevel, type LaunchAgentSetting, type LimitsWindowMap, type LongPasteMode, type ModelOption, type OptionalSkillName, type SettingsResponse, type SettingsUpdate } from '@shared/api';
import { ApiError, rest } from './api';
import { validTimeZone } from '@shared/startat';
import { linkAgentOf } from './lib/agent';
import { parseAgyPick } from './lib/agy';
import { parseCodexPick } from './lib/codex';
import { parsePickKey, type ModelPick } from './lib/modelchoice';
import { addToast, getState, setState } from './store';

/** the server's last answer: the controls return to it when a save fails */
let confirmed: SettingsResponse | null = null;
/** choices not sent yet, merged setting by setting; undefined = none */
let pending: SettingsUpdate | undefined;
let saving = false;
/** bumped by every choice: a read that began before it must not undo it */
let epoch = 0;

export const settingsSaving = () => saving || !!pending;

/** A board newer than its server (only dist/ui was swapped): the route or the field is not there yet. */
export const OLD_SERVER = 'Сервер старой версии не знает этой настройки → перезапусти QED.';

function readError(e: unknown): string {
  if (e instanceof ApiError && e.status === 404) return OLD_SERVER;
  return `Настройки не прочитаны: ${(e as Error).message}`;
}

export async function loadSettings(): Promise<void> {
  const at = epoch;
  try {
    const r = await rest.settings();
    if (at !== epoch || saving) return;
    confirmed = r;
    setState({ settings: r, settingsError: null, settingsSaveError: null });
  } catch (e) {
    if (at !== epoch || saving) return;
    setState({ settingsError: readError(e) });
  }
}

/** Live settings broadcast over WebSocket (`type: 'settings'`, T-364): keeps PC, MacBook and phone boards in sync. */
export function applyServerSettings(r: SettingsResponse): void {
  confirmed = r;
  if (saving || pending) return;
  setState({ settings: r, settingsError: null, settingsSaveError: null });
}

/** Claude Code's model list; the server answers from its copy (the first read starts Claude Code, ~1 s). */
export async function loadModels(): Promise<void> {
  try {
    setState({ models: await rest.models(), modelsError: null });
  } catch (e) {
    const old = e instanceof ApiError && e.status === 404;
    setState({ modelsError: old ? 'Сервер старой версии не знает списка моделей → перезапусти QED.' : `Список моделей не прочитан: ${(e as Error).message}` });
  }
}

/** A server from before the Codex sessions (T-229): it has no list of Codex — the rows say so in one line. */
export const CODEX_OLD_SERVER = 'Сервер старой версии не знает Codex → перезапусти QED.';

/** Codex's model list (T-229); the server answers from its copy (the first read starts Codex's app-server). */
export async function loadCodexModels(): Promise<void> {
  try {
    setState({ codexModels: await rest.getCodexModels(), codexModelsError: null });
  } catch (e) {
    const old = e instanceof ApiError && e.status === 404;
    setState({ codexModelsError: old ? CODEX_OLD_SERVER : `Список моделей Codex не прочитан: ${(e as Error).message}` });
  }
}

/** A server from before the Antigravity sessions (T-251): it has no list of Antigravity — the rows say so in one line. */
export const AGY_OLD_SERVER = 'Сервер старой версии не знает Antigravity → перезапусти QED.';

/** Antigravity's model list (T-251); the server answers from its copy (the first read runs `agy models`, ~6 s). */
export async function loadAgyModels(): Promise<void> {
  try {
    setState({ agyModels: await rest.getAgyModels(), agyModelsError: null });
  } catch (e) {
    const old = e instanceof ApiError && e.status === 404;
    setState({ agyModelsError: old ? AGY_OLD_SERVER : `Список моделей Antigravity не прочитан: ${(e as Error).message}` });
  }
}

/** «Antigravity» → «Модель» (T-251, T-283, T-303): a family id, provider model, or `p:<profile>`; '' — nothing chosen, agy decides. */
export function setAgyModel(key: string): void {
  const parsed = parseAgyPick(key);
  if (parsed.profile) choose({ agy_profile: parsed.profile, agy_model: null, agy_provider: null });
  else choose({ agy_model: parsed.model, agy_provider: parsed.provider, agy_profile: null });
}

/** «Antigravity» → «Глубина размышлений» (T-251). */
export function setAgyEffort(level: AgyEffort): void {
  choose({ agy_effort: level });
}

/** A server from before T-251: its settings have no `agy_model` (it would refuse the field). */
export function noAgyModel(s: SettingsResponse): boolean {
  return s.settings.agy_model === undefined;
}

/** «Основной агент» (T-229): the program every new session and chat starts on; a conversation begun keeps its own. */
export function setChatAgent(agent: AgentKind): void {
  choose({ chat_agent: agent });
}

export function setLaunchAgent(setting: LaunchAgentSetting, agent: AgentKind | null): void {
  choose({ [setting]: agent });
}

/** «Лимиты в шапке по сессии» (T-261): on — active chat/task leads the header; off — fixed agent (`limits_agent`). */
export function setLimitsDynamic(on: boolean): void {
  choose({ limits_dynamic: on });
}

/** «Агент в шапке» (T-261): fixed agent shown in the header when dynamic switching is off. */
export function setLimitsAgent(agent: AgentKind): void {
  choose({ limits_agent: agent });
}

/** A server from before T-261: its settings have no `limits_dynamic` (it would refuse the field). */
export function noHeaderLimits(s: SettingsResponse): boolean {
  return typeof s.settings.limits_dynamic !== 'boolean';
}

/** A server from before T-364: its settings have no per-agent/per-window limits visibility fields. */
export function noLimitsVisibility(s: SettingsResponse): boolean {
  return (
    !Array.isArray(s.settings.limits_hidden_agents) ||
    !s.settings.limits_hidden_windows ||
    typeof s.settings.limits_hidden_windows !== 'object' ||
    !s.settings.limits_header_windows ||
    typeof s.settings.limits_header_windows !== 'object'
  );
}

function cleanWindowMap(map: LimitsWindowMap): LimitsWindowMap {
  const out: LimitsWindowMap = {};
  for (const agent of AGENT_KINDS) {
    const list = map[agent];
    if (!Array.isArray(list)) continue;
    const keys: string[] = [];
    for (const k of list) if (isValidLimitWindowKey(k) && !keys.includes(k)) keys.push(k);
    if (keys.length) out[agent] = keys;
  }
  return out;
}

/** Sets the full list of hidden agents in limits UI (`limits_hidden_agents`, T-364). */
export function setLimitsHiddenAgents(agents: readonly AgentKind[]): void {
  const unique = AGENT_KINDS.filter((a) => agents.includes(a));
  choose({ limits_hidden_agents: unique });
}

/** Sets hidden windows per agent (`limits_hidden_windows`, T-364). */
export function setLimitsHiddenWindows(map: LimitsWindowMap): void {
  choose({ limits_hidden_windows: cleanWindowMap(map) });
}

/** Sets header-pinned windows per agent (`limits_header_windows`, T-364). */
export function setLimitsHeaderWindows(map: LimitsWindowMap): void {
  choose({ limits_header_windows: cleanWindowMap(map) });
}

/** Shows or hides an agent in limits UI without erasing its individual window settings (T-364). */
export function toggleLimitsAgent(agent: AgentKind, visible: boolean): void {
  const s = getState().settings;
  if (!s || noLimitsVisibility(s)) return;
  const cur = s.settings.limits_hidden_agents ?? [];
  const next = visible ? cur.filter((a) => a !== agent) : cur.includes(agent) ? cur : [...cur, agent];
  setLimitsHiddenAgents(next);
}

/** Shows or hides one canonical window of an agent, keeping temporarily absent keys intact (T-364). */
export function toggleLimitsWindow(agent: AgentKind, key: string, visible: boolean): void {
  const s = getState().settings;
  if (!s || noLimitsVisibility(s) || !isValidLimitWindowKey(key)) return;
  const curMap = s.settings.limits_hidden_windows ?? {};
  const cur = curMap[agent] ?? [];
  const nextList = visible ? cur.filter((k) => k !== key) : cur.includes(key) ? cur : [...cur, key];
  const nextMap: LimitsWindowMap = { ...curMap };
  if (nextList.length) nextMap[agent] = nextList;
  else delete nextMap[agent];
  setLimitsHiddenWindows(nextMap);
}

/** Pins or unpins one canonical window of an agent in the wide header bar (T-364). */
export function toggleLimitsHeaderWindow(agent: AgentKind, key: string, pinned: boolean): void {
  const s = getState().settings;
  if (!s || noLimitsVisibility(s) || !isValidLimitWindowKey(key)) return;
  const curMap = s.settings.limits_header_windows ?? {};
  const cur = curMap[agent] ?? [];
  const nextList = pinned ? (cur.includes(key) ? cur : [...cur, key]) : cur.filter((k) => k !== key);
  const nextMap: LimitsWindowMap = { ...curMap };
  if (nextList.length) nextMap[agent] = nextList;
  else delete nextMap[agent];
  setLimitsHeaderWindows(nextMap);
}

/** Clears all hidden agents, hidden windows and header pins back to defaults (T-364). */
export function resetLimitsVisibility(): void {
  const s = getState().settings;
  if (!s || noLimitsVisibility(s)) return;
  choose({ limits_hidden_agents: [], limits_hidden_windows: {}, limits_header_windows: {} });
}

/** A server from before the Codex sessions: its settings have no `chat_agent` (it would refuse the field). */
export function noChatAgent(s: SettingsResponse): boolean {
  return !isAgentKind(s.settings.chat_agent);
}

/** «Codex» → «Модель» (T-229, T-283): '' — nothing chosen, Codex decides; `p:<id>` — a Codex profile. */
export function setCodexModel(key: string): void {
  // a key of the select (`codexPickKey`/`codexProfileKey`): a profile, a provider's model (T-231), or Codex's own
  const parsed = parseCodexPick(key);
  if (parsed.profile) choose({ codex_profile: parsed.profile, codex_model: null, codex_provider: null });
  else choose({ codex_model: parsed.model, codex_provider: parsed.provider, codex_profile: null });
}

/** «Codex» → «Глубина размышлений» (T-229). */
export function setCodexEffort(level: CodexEffort): void {
  choose({ codex_effort: level });
}

/**
 * «Названия и связи задач» → «Кто делает» (T-243): the agent that names new tasks, finds their links and writes the
 * conclusions of closed chats; null — the main agent. Each agent keeps its own model and level.
 */
export function setLinkAgent(agent: AgentKind | null): void {
  choose({ link_agent: agent });
}

/** A server from before T-243: its settings have no `link_agent` — linking runs on Claude whatever the main agent. */
export function noLinkAgent(s: SettingsResponse): boolean {
  return s.settings.link_agent === undefined;
}

/** The agent that does that work now: the chosen one, else the main one (an older server — Claude Code; `linkAgentOf`). */
export const linkAgentShown = (s: SettingsResponse): AgentKind => linkAgentOf(s);

/** Its model on Codex (T-243, T-283): '' — nothing chosen, Codex decides. Only Codex's own models and non-provider profiles. */
export function setLinkCodexModel(key: string): void {
  const parsed = parseCodexPick(key);
  if (parsed.profile) choose({ link_codex_profile: parsed.profile, link_codex_model: null });
  else choose({ link_codex_model: parsed.model, link_codex_profile: null });
}

export function setLinkCodexEffort(level: CodexEffort): void {
  choose({ link_codex_effort: level });
}

/** Its model on Antigravity (T-253, T-283): a family of agy's list or a profile; '' — nothing chosen, agy decides. */
export function setLinkAgyModel(key: string): void {
  const parsed = parseAgyPick(key);
  if (parsed.profile) choose({ link_agy_profile: parsed.profile, link_agy_model: null });
  else choose({ link_agy_model: parsed.model, link_agy_profile: null });
}

export function setLinkAgyEffort(level: AgyEffort): void {
  choose({ link_agy_effort: level });
}

/** A server from before the model of linking: its answer has no `link_inherited`, and it refuses `link_*`. */
export function oldServer(s: SettingsResponse): boolean {
  return !s.link_inherited;
}

/** The model linking runs with now: the board's choice, else the project's config.yaml; '' = Claude Code's own default. */
export function linkModelShown(s: SettingsResponse): string {
  return s.settings.link_model ?? s.link_inherited?.model ?? '';
}

/** The effort linking runs with now: the board's choice, else config.yaml, else the server's environment; null = none. */
export function linkEffortShown(s: SettingsResponse): EffortLevel | null {
  return s.settings.link_effort ?? s.link_inherited?.effort ?? s.inherited_effort;
}

/** The slider moved: shown at once, saved in the background. */
export function setChatEffort(level: EffortLevel): void {
  choose({ chat_effort: level });
}

export function setLinkEffort(level: EffortLevel): void {
  choose({ link_effort: level });
}

/** «Сон у лимита» (T-101): on — at 99 % the agents wait for the reset; applies at once. */
export function setLimitSleep(on: boolean): void {
  choose({ limit_sleep: on });
}

/** A server from before the sleep at the limit: its settings have no `limit_sleep` (it would refuse the field). */
export function noLimitSleep(s: SettingsResponse): boolean {
  return typeof s.settings.limit_sleep !== 'boolean';
}

/** «Сон при простое» (T-312): on — free idle sessions sleep after `idle_sleep_minutes`; applies at once. */
export function setIdleSleep(on: boolean): void {
  choose({ idle_sleep: on });
}

/** «Лимит субагентов на чат» (T-409): maximum concurrent active subagents per parent session; applies live. */
export function setSubagentMaxPerParent(limit: number): void {
  choose({ subagent_max_per_parent: limit });
}

/** A server from before T-409: its settings have no `subagent_max_per_parent` field. */
export function noSubagentMaxPerParent(s: SettingsResponse): boolean {
  return typeof s.settings.subagent_max_per_parent !== 'number';
}

/** Idle duration before a free session goes to sleep, minutes (T-312); applies at once. */
export function setIdleSleepMinutes(minutes: number): void {
  choose({ idle_sleep_minutes: minutes });
}

/** A server from before idle sleep: its settings have no `idle_sleep` (it would refuse the field). */
export function noIdleSleep(s: SettingsResponse): boolean {
  return typeof s.settings.idle_sleep !== 'boolean';
}

/** «Отображать статус в Discord» (T-316): off by default; applies at once. */
export function setDiscordPresence(on: boolean): void {
  choose({ discord_presence: on });
}

export function setDiscordAppId(appId: string | null): void {
  choose({ discord_app_id: appId });
}

export function setDiscordProjectWhitelist(list: string[]): void {
  choose({ discord_project_whitelist: list });
}

export function setDiscordGamesExtra(list: string[]): void {
  choose({ discord_games_extra: list });
}

export function setDiscordGamesIgnore(list: string[]): void {
  choose({ discord_games_ignore: list });
}

/** A server from before T-316: its settings have no `discord_presence` (it would refuse the field). */
export function noDiscordPresence(s: SettingsResponse): boolean {
  return typeof s.settings.discord_presence !== 'boolean';
}

/** «Навыки и инструменты» (T-351, T-385): sets the full list of disabled optional skills. */
export function setDisabledSkills(list: OptionalSkillName[]): void {
  const unique = OPTIONAL_SKILLS.filter((name) => list.includes(name));
  choose({ disabled_skills: unique });
}

/** «Навыки и инструменты» (T-351, T-385): toggles one optional skill on (`enabled = true`) or off (`enabled = false`). */
export function toggleBuiltinSkill(name: OptionalSkillName, enabled: boolean): void {
  const cur = getState().settings?.settings.disabled_skills;
  if (!Array.isArray(cur)) return;
  const next = enabled ? cur.filter((s) => s !== name) : cur.includes(name) ? cur : [...cur, name];
  setDisabledSkills(next);
}

/** A server from before T-351: its settings have no `disabled_skills` array (it would refuse the field). */
export function noDisabledSkills(s: SettingsResponse): boolean {
  return !Array.isArray(s.settings.disabled_skills);
}

/** «Черновик на всех устройствах» (T-148): on — the text typed in a chat field and not sent shows on every board. */
export function setDraftSync(on: boolean): void {
  choose({ draft_sync: on });
}

/** A server from before the shared drafts: its settings have no `draft_sync` (it would refuse the field). */
export function noDraftSync(s: SettingsResponse): boolean {
  return typeof s.settings.draft_sync !== 'boolean';
}

/** «Длинная вставка файлом» (T-406): turn long text pastes into TXT attachments with indivisible `[Файл N]` placeholders. */
export function setLongPasteFile(on: boolean): void {
  choose({ long_paste_file: on });
}

/** Character threshold above which pasted text in chat turns into a TXT file (T-406). */
export function setLongPasteThreshold(chars: number): void {
  choose({ long_paste_threshold: chars });
}

/** Delivery mode for pasted TXT attachments (T-406): `'file'` (saved TXT path) or `'inline'` (original text in prompt). */
export function setLongPasteMode(mode: LongPasteMode): void {
  choose({ long_paste_mode: mode });
}

/** A server from before T-406: its settings have no `long_paste_file` (composer stays plain paste and settings show old server). */
export function noLongPaste(s: SettingsResponse): boolean {
  return (
    typeof s.settings.long_paste_file !== 'boolean' ||
    typeof s.settings.long_paste_threshold !== 'number' ||
    !isLongPasteMode(s.settings.long_paste_mode)
  );
}

/**
 * «Ctrl+Q и «+» открывают чат» (T-200, T-214): on — «Без проекта», a chat that belongs to no project, and Ctrl+W opens one
 * in the project; off — the other way round. Applies to the next chat.
 */
export function setChatLoose(on: boolean): void {
  choose({ chat_loose: on });
}

/** A server from before the chats without a project: its settings have no `chat_loose` (it would refuse the field). */
export function noChatLoose(s: SettingsResponse): boolean {
  return typeof s.settings.chat_loose !== 'boolean';
}

/** «Сообщения агента на телефон» (T-201): off — `qed notify` refuses, Claude says so; applies at once. */
export function setClaudeNotify(on: boolean): void {
  choose({ claude_notify: on });
}

/** A server from before Claude's messages to the phone: its settings have no `claude_notify` (it would refuse the field). */
export function noClaudeNotify(s: SettingsResponse): boolean {
  return typeof s.settings.claude_notify !== 'boolean';
}

/** «Стиль ответов» (T-223): the style every new session and chat starts with; a conversation begun keeps its own. */
export function setAnswerStyle(style: AnswerStyle): void {
  choose({ answer_style: style });
}

/** A server from before the styles of answers: its settings have no `answer_style` (it would refuse the field and the chat's buttons). */
export function noAnswerStyle(s: SettingsResponse): boolean {
  return !isAnswerStyle(s.settings.answer_style);
}

/**
 * Another model of linking. The chosen effort stays as it is: a level the model lacks is only shown as the one Claude
 * Code runs instead (`linkEffortView`) — back on a model that has it, the choice is still there.
 */
export function setLinkModel(value: string): void {
  choose({ link_model: value, link_profile: null });
}

/**
 * A choice of «Названия и связи задач» → «Модель» (T-211, the option key of `pickKey`): a model of Claude Code, or a
 * profile / a provider's model — one of the two is kept, the server clears the other too.
 */
export function setLinkPick(key: string): void {
  const p = parsePickKey(key);
  if (!p) return;
  if ('profile' in p) choose({ link_profile: p.profile, link_model: null });
  else if (p.model) setLinkModel(p.model);
}

/** What linking runs on now (T-211): the board's profile, else its model, else config.yaml's ('' — Claude Code's own). */
export function linkPick(s: SettingsResponse): ModelPick {
  return s.settings.link_profile ? { profile: s.settings.link_profile } : { model: linkModelShown(s) };
}

/** «Сессии Claude» → «Модель» (T-211): '' — nothing chosen, Claude Code decides. */
export function setChatPick(key: string): void {
  const p = parsePickKey(key);
  if (!p) choose({ chat_model: null, chat_profile: null });
  else if ('profile' in p) choose({ chat_profile: p.profile, chat_model: null });
  else if (p.model) choose({ chat_model: p.model, chat_profile: null });
}

/** The default of the board's sessions (T-211); null — nothing chosen. */
export function chatPick(s: SettingsResponse): ModelPick | null {
  if (s.settings.chat_profile) return { profile: s.settings.chat_profile };
  return s.settings.chat_model ? { model: s.settings.chat_model } : null;
}

/** A server from before the model of sessions (T-211): its settings have no `chat_model` (it would refuse the field). */
export function noChatModel(s: SettingsResponse): boolean {
  return s.settings.chat_model === undefined;
}

/** A server from before linking on a profile (T-211): its settings have no `link_profile`. */
export function noLinkProfile(s: SettingsResponse): boolean {
  return s.settings.link_profile === undefined;
}

/**
 * The effort slider of linking for the model shown (`option` — its entry in Claude Code's list, undefined when the list
 * has none): the model's own levels, the level the next linking runs (a level the model lacks → the one Claude Code
 * runs instead, `clampEffort`); a model without effort — no level at all.
 */
export function linkEffortView(s: SettingsResponse | null, option: ModelOption | undefined): { levels: readonly EffortLevel[]; value: EffortLevel | null; noEffort: boolean } {
  const noEffort = !!option && !option.efforts.length;
  const levels = option && !noEffort ? option.efforts : EFFORT_LEVELS;
  const chosen = s ? linkEffortShown(s) : null;
  return { levels, noEffort, value: noEffort || !chosen ? null : clampEffort(chosen, levels) };
}

/** A choice: the settings that really change are shown at once and queued for the server. */
export function choose(update: SettingsUpdate): void {
  const s = getState().settings;
  if (!s) return;
  if (update.time_zone != null && !validTimeZone(update.time_zone)) {
    const message = 'Укажи часовой пояс в формате IANA, например Asia/Tokyo';
    setState({ settingsSaveError: { keys: ['time_zone'], message } });
    addToast('error', message);
    return;
  }
  // a field the server does not have yet reads as null: clearing it is no change (an older server would refuse the key)
  const diff = Object.fromEntries(
    Object.entries(update).filter(([k, v]) => {
      const cur = s.settings[k as keyof SettingsUpdate] ?? null;
      const next = v ?? null;
      if (cur && next && typeof cur === 'object' && typeof next === 'object') return JSON.stringify(cur) !== JSON.stringify(next);
      return cur !== next;
    }),
  ) as SettingsUpdate;
  if (!Object.keys(diff).length) return;
  epoch++;
  setState({ settings: { ...s, settings: { ...s.settings, ...diff } }, settingsSaveError: null });
  pending = { ...pending, ...diff };
  if (!saving) void flush();
}

/** What a refused save was about, for the error toast. */
function whatFailed(u: SettingsUpdate): string {
  const keys = Object.keys(u);
  // a model and its profile/provider go together (T-211, T-231, T-283): one setting for the person
  if (keys.every((k) => k === 'link_model' || k === 'link_profile')) return 'Модель для названий и связей не сохранена';
  if (keys.every((k) => k === 'chat_model' || k === 'chat_profile')) return 'Модель сессий не сохранена';
  if (keys.every((k) => k === 'codex_model' || k === 'codex_provider' || k === 'codex_profile')) return 'Модель Codex не сохранена';
  if (keys.every((k) => k === 'link_codex_model' || k === 'link_codex_profile')) return 'Модель Codex для названий и связей не сохранена';
  if (keys.every((k) => k === 'agy_model' || k === 'agy_provider' || k === 'agy_profile')) return 'Модель Antigravity не сохранена';
  if (keys.every((k) => k === 'link_agy_model' || k === 'link_agy_profile')) return 'Модель Antigravity для названий и связей не сохранена';
  if (keys.every((k) => k === 'limits_hidden_agents' || k === 'limits_hidden_windows' || k === 'limits_header_windows')) return 'Настройка отображения лимитов не сохранена';
  if (keys.length > 1) return 'Настройки не сохранены';
  if ('chat_agent' in u) return 'Основной агент не сохранён';
  if (keys.some(isLaunchAgentSetting)) return 'Агент для запуска не сохранён';
  if ('limits_dynamic' in u) return 'Лимиты в шапке по сессии не сохранены';
  if ('limits_agent' in u) return 'Агент в шапке не сохранён';
  if ('link_agent' in u) return 'Кто называет задачи и ищет связи — не сохранено';
  if ('link_codex_effort' in u) return 'Глубина Codex для названий и связей не сохранена';
  if ('codex_effort' in u) return 'Глубина размышлений Codex не сохранена';
  if ('link_agy_effort' in u) return 'Глубина Antigravity для названий и связей не сохранена';
  if ('agy_effort' in u) return 'Глубина размышлений Antigravity не сохранена';
  if ('answer_style' in u) return 'Стиль ответов не сохранён';
  if ('agent_permissions' in u || 'blocked_mcps' in u) return 'Ограничения агентов не сохранены';
  if ('board_subagents' in u) return 'Приоритет субагентов доски не сохранён';
  if ('subagent_delivery' in u) return 'Режим ожидания субагентов не сохранён';
  if ('subagent_max_per_parent' in u) return 'Лимит субагентов на чат не сохранён';
  if ('disabled_skills' in u) return 'Настройки встроенных навыков не сохранены';
  if ('git_skip_hooks' in u || 'git_trust_directories' in u) return 'Настройки git не сохранены';
  if ('updates_enabled' in u || 'update_source' in u) return 'Настройки обновлений не сохранены';
  if ('auto_restart' in u) return 'Настройка автоперезапуска сервера не сохранена';
  if ('time_zone' in u) return 'Часовой пояс не сохранён';
  if ('agy_bridge_family' in u) return 'Семейство моделей Antigravity не сохранено';
  if ('link_effort' in u) return 'Глубина размышлений для названий и связей не сохранена';
  if ('limit_sleep' in u) return 'Сон у лимита не сохранён';
  if ('idle_sleep' in u || 'idle_sleep_minutes' in u) return 'Сон при простое не сохранён';
  if ('discord_presence' in u || 'discord_app_id' in u || 'discord_project_whitelist' in u || 'discord_games_extra' in u || 'discord_games_ignore' in u)
    return 'Настройка статуса Discord не сохранена';
  if ('draft_sync' in u) return 'Черновик на всех устройствах не сохранён';
  if ('long_paste_file' in u || 'long_paste_threshold' in u || 'long_paste_mode' in u) return 'Настройка длинной вставки не сохранена';
  if ('chat_loose' in u) return 'Чат по Ctrl+Q не сохранён';
  if ('claude_notify' in u) return 'Сообщения на телефон не сохранены';
  return 'Глубина размышлений сессий не сохранена';
}

async function flush(): Promise<void> {
  saving = true;
  let sent: SettingsUpdate = {};
  try {
    while (pending !== undefined) {
      sent = pending;
      pending = undefined;
      confirmed = await rest.patchSettings(sent);
    }
    // every choice is on the server now: show exactly what it holds
    if (confirmed) setState({ settings: confirmed, settingsError: null });
  } catch (e) {
    pending = undefined;
    const message = (e as Error).message;
    // the controls go back to what the server holds; the reason shows in their rows and stays as a toast
    setState({ ...(confirmed ? { settings: confirmed } : {}), settingsSaveError: { keys: Object.keys(sent), message } });
    addToast('error', `${whatFailed(sent)}: ${message}`);
  } finally {
    saving = false;
  }
}

/** test helper */
export function resetSettingsSync(): void {
  confirmed = null;
  pending = undefined;
  saving = false;
  epoch = 0;
}
