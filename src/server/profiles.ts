/**
 * Model profiles (T-081, api.ts `ModelProfile`, SPEC §«Интерфейс» «Модели со своими инструкциями»): `profiles` of
 * `~/.qed/settings.json` (id, name, model) and the prompt of each in `~/.qed/profiles/<id>.md`. The reading side is
 * shared (src/shared/settings.ts); only the server writes them, one change at a time (each is synchronous). A session
 * reads its profile when its Claude Code starts: an edit applies to the next start of a session on it.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import {
  AGENT_KINDS,
  DEFAULT_PROFILE_PROMPT_MODE,
  DEFAULT_PROFILE_SEND_MODE,
  PROFILE_PROMPT_MODES,
  PROFILE_SEND_MODES,
  isAgentKind,
  isAgyEffort,
  isEffortLevel,
  isModelValue,
  isProfileLevel,
  isProfilePromptMode,
  isProfileSendMode,
  isThinkLevel,
  profileCodexEffort,
  PROFILE_NAME_MAX,
  PROFILE_PROMPT_MAX,
  PROFILES_MAX,
  sessionFormatReady,
  type AgentKind,
  type AgyModel,
  type CodexModel,
  type ModelOption,
  type ModelProfile,
  type ProfilePromptMode,
  type ProfileSendMode,
  type ProfileSave,
  type ProfilesResponse,
  type Provider,
} from '../shared/api.js';
import { CODEX_EFFORT_LABEL, PROVIDER_BRIDGE_UNFIT, THINK_LEVEL_LABEL, profileLevelLabel } from '../shared/labels.js';
import { profileEntriesFromRaw, profileFile, profilesDir, readProfiles, readSettingsFile, type ProfileEntry } from '../shared/settings.js';
import { writeFileAtomic } from '../shared/store.js';
import { agyChoiceProblem, agySplitChoice } from './agy/models.js';
import { agyEffortsOf } from './providers/agy.js';
import { codexEffortOf, responsesRoot } from './providers/codex.js';
import type { ServiceInfo } from './providers/types.js';

export interface ProfileSaveContext {
  codexModels?: readonly CodexModel[] | null;
  agyModels?: readonly AgyModel[] | null;
  serviceOf?: (id: string | null) => ServiceInfo | null;
}

/**
 * A body of POST / PUT → the profile to keep, or what is wrong with it in words. Supports Claude Code, Codex and
 * Antigravity (T-081, T-134, T-283). Without a known model list for the chosen agent, any well-formed model name passes.
 */
export function parseProfileSave(
  body: unknown,
  models?: readonly ModelOption[] | null,
  providers: readonly Provider[] = [],
  ctx: ProfileSaveContext = {},
): ProfileSave | string {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'тело должно быть JSON-объектом';
  const { name, model, prompt, agent: rawAgent, provider, level, prompt_mode: rawPromptMode, layout_switch: rawLayoutSwitch, send_mode: rawSendMode } = body as Record<string, unknown>;
  const shown = typeof name === 'string' ? name.trim() : '';
  if (!shown) return 'нужно название профиля';
  if (shown.length > PROFILE_NAME_MAX) return `название длиннее ${PROFILE_NAME_MAX} знаков → сократи его`;
  if (rawAgent !== undefined && rawAgent !== null && !isAgentKind(rawAgent)) return `агент ${JSON.stringify(rawAgent)} — нужен один из: ${AGENT_KINDS.join(', ')}`;
  const agent: AgentKind = isAgentKind(rawAgent) ? rawAgent : 'claude';
  if (rawPromptMode !== undefined && rawPromptMode !== null && !isProfilePromptMode(rawPromptMode))
    return `режим инструкций ${JSON.stringify(rawPromptMode)} — нужен один из: ${PROFILE_PROMPT_MODES.join(', ')}`;
  const promptMode: ProfilePromptMode = isProfilePromptMode(rawPromptMode) ? rawPromptMode : DEFAULT_PROFILE_PROMPT_MODE;
  if (rawLayoutSwitch !== undefined && rawLayoutSwitch !== null && typeof rawLayoutSwitch !== 'boolean')
    return `смена раскладки ${JSON.stringify(rawLayoutSwitch)} — нужна настройка да или нет`;
  const layoutSwitch = rawLayoutSwitch === true;
  if (rawSendMode !== undefined && rawSendMode !== null && !isProfileSendMode(rawSendMode))
    return `режим отправки ${JSON.stringify(rawSendMode)} — нужен один из: ${PROFILE_SEND_MODES.join(', ')}`;
  const sendMode: ProfileSendMode = isProfileSendMode(rawSendMode) ? rawSendMode : DEFAULT_PROFILE_SEND_MODE;
  if (!isModelValue(model)) return `модель ${JSON.stringify(model ?? null)} — нужно имя модели одним словом`;
  if (provider !== undefined && provider !== null && typeof provider !== 'string') return 'провайдер — его номер строкой или null';
  if (level !== undefined && level !== null && !isProfileLevel(level)) return `уровень размышлений ${JSON.stringify(level)} — нужен один из уровней модели или null`;
  const out: ProfileSave = {
    name: shown,
    model,
    prompt: '',
    ...(promptMode !== DEFAULT_PROFILE_PROMPT_MODE ? { prompt_mode: promptMode } : {}),
    ...(layoutSwitch ? { layout_switch: true } : {}),
    ...(sendMode !== DEFAULT_PROFILE_SEND_MODE ? { send_mode: sendMode } : {}),
    ...(agent !== 'claude' ? { agent } : {}),
  };
  if (agent === 'antigravity') {
    if (isProfileLevel(level) && !isAgyEffort(level)) return `уровень «${profileLevelLabel(level)}» Antigravity не знает → выбери от низкой до максимальной`;
    const eff = isAgyEffort(level) ? level : null;
    if (typeof provider === 'string' && provider) {
      const p = providers.find((x) => x.id === provider);
      if (!p) return 'провайдера нет — его удалили, обнови окно настроек';
      if (!sessionFormatReady(p)) return `${p.name}: ${p.format ? PROVIDER_BRIDGE_UNFIT : 'формат не определён — проверь подключение в настройках'}`;
      const m = p.models.find((x) => x.id === model);
      if (!m) return `у провайдера ${p.name} нет модели ${model} → добавь её в настройках провайдера`;
      const allowed = agyEffortsOf(m.levels);
      if (eff && allowed.length && !allowed.includes(eff)) return `уровня «${profileLevelLabel(eff)}» нет у ${m.name} → выбери из её уровней`;
      out.provider = p.id;
      if (eff) out.level = eff;
    } else {
      const why = agyChoiceProblem({ model, effort: eff }, ctx.agyModels ?? null);
      if (why) return why;
      if (ctx.agyModels?.length) {
        const split = agySplitChoice(model, eff, ctx.agyModels);
        if (split.model) out.model = split.model;
        if (split.effort) out.level = split.effort;
      } else if (eff) {
        out.level = eff;
      }
    }
  } else if (agent === 'codex') {
    const eff = isProfileLevel(level) ? profileCodexEffort(level) : null;
    if (typeof provider === 'string' && provider) {
      const p = providers.find((x) => x.id === provider);
      if (!p) return 'провайдера нет — его удалили, обнови окно настроек';
      const service = ctx.serviceOf ? ctx.serviceOf(p.service) : null;
      if (!responsesRoot(p, service)) return `${p.name}: у сервиса нет адреса формата Responses, а Codex говорит только им → выбери другой провайдер или Claude Code`;
      const m = p.models.find((x) => x.id === model);
      if (!m) return `у провайдера ${p.name} нет модели ${model} → добавь её в настройках провайдера`;
      const allowed = m.levels.map(codexEffortOf);
      if (eff && allowed.length && !allowed.includes(eff)) return `уровня «${CODEX_EFFORT_LABEL[eff]}» нет у ${m.name} → выбери из её уровней`;
      out.provider = p.id;
    } else {
      const own = ctx.codexModels?.filter((m) => !m.provider) ?? [];
      if (own.length) {
        const m = own.find((x) => x.value === model);
        if (!m) return `модели ${model} нет в списке Codex — выбери из списка`;
        if (eff && m.efforts.length && !m.efforts.includes(eff)) return `уровня «${CODEX_EFFORT_LABEL[eff]}» нет у ${m.name} → выбери из её уровней`;
      }
    }
    if (eff) out.level = eff;
  } else if (typeof provider === 'string' && provider) {
    const p = providers.find((x) => x.id === provider);
    if (!p) return 'провайдера нет — его удалили, обнови окно настроек';
    if (!sessionFormatReady(p)) return `${p.name}: ${p.format ? PROVIDER_BRIDGE_UNFIT : 'формат не определён — проверь подключение в настройках'}`;
    const m = p.models.find((x) => x.id === model);
    if (!m) return `у провайдера ${p.name} нет модели ${model} → добавь её в настройках провайдера`;
    if (isProfileLevel(level) && !isThinkLevel(level)) return `уровень «${profileLevelLabel(level)}» не подходит для этой модели → выбери из её уровней`;
    if (isThinkLevel(level) && m.levels.length && !m.levels.includes(level)) return `уровня «${THINK_LEVEL_LABEL[level]}» нет у ${m.name} → выбери из её уровней`;
    out.provider = p.id;
    if (isThinkLevel(level)) out.level = level;
  } else {
    if (models?.length && !models.some((m) => m.value === model)) return `модели ${model} нет в списке Claude Code — выбери из списка`;
    if (isProfileLevel(level) && !isEffortLevel(level)) return `уровень «${profileLevelLabel(level)}» Claude Code не знает → выбери от низкой до максимальной`;
    if (isEffortLevel(level)) out.level = level;
  }
  if (typeof prompt !== 'string') return 'инструкции должны быть текстом (пусто — без них)';
  if (prompt.length > PROFILE_PROMPT_MAX) return `инструкции длиннее ${PROFILE_PROMPT_MAX.toLocaleString('ru-RU')} знаков → сократи их`;
  out.prompt = prompt.replace(/\r\n?/g, '\n');
  return out;
}

/** The entry a save keeps in the file: non-default modes, agent (when not Claude), provider and level only when set. */
function entryOf(id: string, save: ProfileSave): ProfileEntry {
  return {
    id,
    name: save.name,
    model: save.model,
    ...(save.prompt_mode && save.prompt_mode !== DEFAULT_PROFILE_PROMPT_MODE ? { prompt_mode: save.prompt_mode } : {}),
    ...(save.layout_switch === true ? { layout_switch: true } : {}),
    ...(save.send_mode && save.send_mode !== DEFAULT_PROFILE_SEND_MODE ? { send_mode: save.send_mode } : {}),
    ...(save.agent && save.agent !== 'claude' ? { agent: save.agent } : {}),
    ...(save.provider ? { provider: save.provider } : {}),
    ...(save.level ? { level: save.level } : {}),
  };
}

/** The profile as the API gives it back. */
function profileOf(id: string, save: ProfileSave): ModelProfile {
  return { ...entryOf(id, save), prompt: save.prompt };
}

/** A profile operation refused by the rules: the HTTP status and the words for the person. */
export class ProfileRefusal extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function profilesResponse(file: string): ProfilesResponse {
  return { profiles: readProfiles(file), dir: profilesDir(file) };
}

/** A new profile: its prompt file first, then its entry — a listed profile always has its file. */
export function createProfile(save: ProfileSave, file: string): ModelProfile {
  const raw = readSettingsFile(file);
  const list = profileEntriesFromRaw(raw);
  if (list.length >= PROFILES_MAX) throw new ProfileRefusal(409, `профилей уже ${PROFILES_MAX} → удали ненужный`);
  const taken = new Set(list.map((p) => p.id));
  let id = newId();
  while (taken.has(id)) id = newId();
  const dir = profilesDir(file);
  writeFileAtomic(profileFile(dir, id), save.prompt);
  writeList(raw, [...list, entryOf(id, save)], file);
  return profileOf(id, save);
}

/** The whole profile replaced (name, model, prompt); its id and place in the list stay. */
export function updateProfile(id: string, save: ProfileSave, file: string): ModelProfile {
  const raw = readSettingsFile(file);
  const list = profileEntriesFromRaw(raw);
  const at = list.findIndex((p) => p.id === id);
  if (at < 0) throw new ProfileRefusal(404, 'профиля нет — его удалили, обнови окно настроек');
  writeFileAtomic(profileFile(profilesDir(file), id), save.prompt);
  list[at] = entryOf(id, save);
  writeList(raw, list, file);
  return profileOf(id, save);
}

/**
 * The profile leaves the list, then its file goes. A session on it goes on as it runs; its next start is without the
 * profile (`profileLaunch`).
 */
export function deleteProfile(id: string, file: string): ProfileEntry {
  const raw = readSettingsFile(file);
  const list = profileEntriesFromRaw(raw);
  const gone = list.find((p) => p.id === id);
  if (!gone) throw new ProfileRefusal(404, 'профиля нет — его уже удалили');
  writeList(
    raw,
    list.filter((p) => p.id !== id),
    file,
  );
  try {
    fs.rmSync(profileFile(profilesDir(file), id), { force: true });
  } catch {
    // a file held open by an editor: the entry is gone, the file is only a leftover
  }
  return gone;
}

/** Every other key of the file is kept, the write is atomic; an empty list removes the key. */
function writeList(raw: Record<string, unknown>, list: ProfileEntry[], file: string): void {
  if (list.length)
    raw.profiles = list.map((p) => ({
      id: p.id,
      name: p.name,
      model: p.model,
      ...(p.prompt_mode && p.prompt_mode !== DEFAULT_PROFILE_PROMPT_MODE ? { prompt_mode: p.prompt_mode } : {}),
      ...(p.layout_switch === true ? { layout_switch: true } : {}),
      ...(p.send_mode && p.send_mode !== DEFAULT_PROFILE_SEND_MODE ? { send_mode: p.send_mode } : {}),
      ...(p.agent && p.agent !== 'claude' ? { agent: p.agent } : {}),
      ...(p.provider ? { provider: p.provider } : {}),
      ...(p.level ? { level: p.level } : {}),
    }));
  else delete raw.profiles;
  writeFileAtomic(file, JSON.stringify(raw, null, 2) + '\n');
}

function newId(): string {
  return randomBytes(4).toString('hex');
}
