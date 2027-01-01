/**
 * Shared model, profile, provider, and reasoning-effort selection across Claude Code, Codex, and Antigravity
 * (T-402, T-419): single source of truth used by both live subagents (`src/server/subagent.ts`) and one-shot
 * session launches (`POST /api/sessions`, `qed open`, `src/server/sessions.ts`).
 *
 * Enforces strict anti-hijack matching (exact model ids never fall into profiles, cold catalogs never fuzzy-hijack
 * model ids into profiles, provider/name collisions return explicit ambiguity) and strict explicit-effort validation
 * without silent downgrade before any state mutation.
 */
import {
  AGY_EFFORTS,
  CODEX_EFFORTS,
  isAgentKind,
  isAgyEffort,
  isCodexEffort,
  isEffortLevel,
  isModelValue,
  isProfileLevel,
  isThinkLevel,
  profileAgent,
  profileCodexEffort,
  type AgentKind,
  type AgyEffort,
  type AgyModel,
  type CodexEffort,
  type CodexModel,
  type CreateSessionRequest,
  type EffortLevel,
  type ModelOption,
  type ModelProfile,
  type ProfileLevel,
} from '../shared/api.js';
import {
  AGENT_LABEL,
  formatEffortCodesWithLabels,
  profileLevelLabel,
  unknownEffortError,
  unsupportedModelEffortError,
} from '../shared/labels.js';
import type { SessionFile } from '../shared/schema.js';
import { readProfiles } from '../shared/settings.js';
import type { DrivenLaunchOverride } from './agent/driver.js';
import {
  agentChoices,
  agentProfileChoices,
  agyChoiceLine,
  choiceLine,
  codexChoiceLine,
  findClaudeModelOption,
  looksLikeModelId,
  pickChoice,
  resolveProviderId,
  validateClaudeEffort,
  type AgentChoice,
} from './agentrun.js';
import { agyModelOf, agySplitChoice, splitAgyLevel } from './agy/models.js';
import type { App } from './app.js';
import { HttpError } from './http-error.js';
import { agyEffortsOf, agyTarget, providerAgyModels } from './providers/agy.js';
import { codexEffortOf, codexTarget, providerCodexModels } from './providers/codex.js';
import { serviceById } from './providers/services.js';
import { readProviders } from './providers/store.js';
import type { ProfileEnv } from './sessionenv.js';
import { profileEnv } from './sessions.js';
import { readSettings } from './settings.js';
import type { SessionInfo } from '../shared/api.js';

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
const words = (s: string) => norm(s).split(/[^\p{L}\p{N}.]+/u).filter(Boolean);

export const PROVIDER_SYNTHETIC_ID_RE = /^m-[0-9a-f]{8}-[0-9a-f]{8}$/i;

export type CodexPickResult =
  | { kind: 'profile'; profile: ModelProfile; choice: AgentChoice }
  | { kind: 'model'; model: string; provider: string | null; label: string; codexModel: CodexModel | null };

export function pickCodexChoice(
  query: string,
  providerId: string | null,
  profiles: readonly AgentChoice[],
  models: readonly CodexModel[],
  opts: { allowColdFallback: boolean },
): CodexPickResult | string[] {
  const raw = query.trim();
  const q = norm(raw);
  if (!q) return ['модель не названа → выбери из списка (list_agents / qed agent --list --agent codex)'];
  const hasNativeCatalog = models.some((m) => !m.provider);
  const toModel = (m: CodexModel): CodexPickResult => ({
    kind: 'model',
    model: m.value,
    provider: m.provider ?? null,
    label: m.name || m.value,
    codexModel: m,
  });
  const toProfile = (c: AgentChoice): CodexPickResult => ({ kind: 'profile', profile: c.profile!, choice: c });
  const fmtAmbiguous = (items: readonly CodexPickResult[]): string[] => [
    `«${raw}» подходит к нескольким ${items.every((it) => it.kind === 'model') ? 'моделям' : 'пунктам'} Codex:`,
    ...items.map((it) => `  ${it.kind === 'profile' ? choiceLine(it.choice) : codexChoiceLine(it.codexModel!)}`),
    'укажи точнее (точный id модели/профиля, provider или provider:model)',
  ];

  if (providerId) {
    const pool = models.filter((m) => m.provider === providerId);
    const byExact = pool.filter((m) => m.value.toLowerCase() === q || `${providerId}:${m.value}`.toLowerCase() === q);
    if (byExact.length === 1) return toModel(byExact[0]);
    if (byExact.length > 1) return fmtAmbiguous(byExact.map(toModel));
    const byName = pool.filter((m) => norm(m.name) === q);
    if (byName.length === 1) return toModel(byName[0]);
    if (byName.length > 1) return fmtAmbiguous(byName.map(toModel));
    const want = words(q);
    const fuzzy = pool.filter((m) => want.length > 0 && want.every((w) => norm(`${m.name} ${m.value}`).includes(w)));
    if (fuzzy.length === 1) return toModel(fuzzy[0]);
    if (fuzzy.length > 1) return fmtAmbiguous(fuzzy.map(toModel));
    return [`модели «${raw}» нет у указанного провайдера для Codex → выбери из списка (list_agents / qed agent --list --agent codex)`];
  }

  // Tier 1a: exact `provider:model` or exact profile id
  const byFull = models.filter((m) => m.provider && `${m.provider}:${m.value}`.toLowerCase() === q);
  if (byFull.length === 1) return toModel(byFull[0]);
  if (byFull.length > 1) return fmtAmbiguous(byFull.map(toModel));

  const byProfId = profiles.filter((c) => c.profile && c.id.toLowerCase() === q);
  if (byProfId.length === 1) return toProfile(byProfId[0]);

  // Tier 1b: exact non-profile model value (never hijacks a profile)
  const byModel = models.filter((m) => m.value.toLowerCase() === q);
  if (byModel.length === 1) return toModel(byModel[0]);
  if (byModel.length > 1) return fmtAmbiguous(byModel.map(toModel));

  // Tier 2: exact normalized display name across models + profiles together
  const byName: CodexPickResult[] = [
    ...models.filter((m) => norm(m.name) === q).map(toModel),
    ...profiles.filter((c) => c.profile && norm(c.name) === q).map(toProfile),
  ];
  const blockedColdName =
    !hasNativeCatalog &&
    byName.length === 1 &&
    byName[0].kind === 'profile' &&
    (norm(byName[0].profile.model) === q || looksLikeModelId(raw));
  if (!blockedColdName) {
    if (byName.length === 1) return byName[0];
    if (byName.length > 1) return fmtAmbiguous(byName);
  }

  // Tier 3: fuzzy words (profiles searched ONLY on `name`, blocked for exact model ids or cold catalog model-like queries)
  const want = words(q);
  const allowProfilesFuzzy = hasNativeCatalog || !looksLikeModelId(raw);
  const fuzzy: CodexPickResult[] = [
    ...models
      .filter((m) => want.length > 0 && want.every((w) => norm(`${m.name} ${m.value} ${m.provider_name ?? ''}`).includes(w)))
      .map(toModel),
    ...(allowProfilesFuzzy
      ? profiles
          .filter((c) => c.profile && norm(c.model) !== q && want.length > 0 && want.every((w) => norm(c.name).includes(w)))
          .map(toProfile)
      : []),
  ];
  if (fuzzy.length === 1) return fuzzy[0];
  if (fuzzy.length > 1) return fmtAmbiguous(fuzzy);

  if (opts.allowColdFallback && !hasNativeCatalog && isModelValue(raw)) {
    return { kind: 'model', model: raw, provider: null, label: raw, codexModel: null };
  }
  return [`модели «${raw}» нет в списке Codex → выбери из списка (list_agents / qed agent --list --agent codex)`];
}

export type AgyPickResult =
  | { kind: 'profile'; profile: ModelProfile; choice: AgentChoice }
  | { kind: 'model'; model: string; provider: string | null; effort?: AgyEffort; label: string; agyModel: AgyModel | null };

export function pickAgyChoice(
  query: string,
  providerId: string | null,
  profiles: readonly AgentChoice[],
  models: readonly AgyModel[],
  opts: { allowColdFallback: boolean },
): AgyPickResult | string[] {
  const raw = query.trim();
  const q = norm(raw);
  if (!q) return ['модель не названа → выбери из списка (list_agents / qed agent --list --agent antigravity)'];
  const own = models.filter((m) => !m.provider);
  const hasNativeCatalog = own.length > 0;
  const toModel = (m: AgyModel, effort?: AgyEffort): AgyPickResult => ({
    kind: 'model',
    model: m.id,
    provider: m.provider ?? null,
    ...(effort ? { effort } : {}),
    label: m.name || m.id,
    agyModel: m,
  });
  const toProfile = (c: AgentChoice): AgyPickResult => ({ kind: 'profile', profile: c.profile!, choice: c });
  const fmtAmbiguous = (items: readonly AgyPickResult[]): string[] => [
    `«${raw}» подходит к нескольким ${items.every((it) => it.kind === 'model') ? 'моделям' : 'пунктам'} Antigravity:`,
    ...items.map((it) => `  ${it.kind === 'profile' ? choiceLine(it.choice) : agyChoiceLine(it.agyModel!)}`),
    'укажи точнее (точный id модели/профиля, provider или provider:model)',
  ];

  if (providerId) {
    const pool = models.filter((m) => m.provider === providerId);
    const byExact = pool.filter((m) => m.id.toLowerCase() === q || `${providerId}:${m.id}`.toLowerCase() === q);
    if (byExact.length === 1) return toModel(byExact[0]);
    if (byExact.length > 1) return fmtAmbiguous(byExact.map((m) => toModel(m)));
    const byName = pool.filter((m) => norm(m.name) === q);
    if (byName.length === 1) return toModel(byName[0]);
    if (byName.length > 1) return fmtAmbiguous(byName.map((m) => toModel(m)));
    const want = words(q);
    const fuzzy = pool.filter((m) => want.length > 0 && want.every((w) => norm(`${m.name} ${m.id}`).includes(w)));
    if (fuzzy.length === 1) return toModel(fuzzy[0]);
    if (fuzzy.length > 1) return fmtAmbiguous(fuzzy.map((m) => toModel(m)));
    return [`модели «${raw}» нет у указанного провайдера для Antigravity → выбери из списка (list_agents / qed agent --list --agent antigravity)`];
  }

  // Tier 1a: exact `provider:model` or exact profile id
  const byFull = models.filter((m) => m.provider && `${m.provider}:${m.id}`.toLowerCase() === q);
  if (byFull.length === 1) return toModel(byFull[0]);
  if (byFull.length > 1) return fmtAmbiguous(byFull.map((m) => toModel(m)));

  const byProfId = profiles.filter((c) => c.profile && c.id.toLowerCase() === q);
  if (byProfId.length === 1) return toProfile(byProfId[0]);

  // Tier 1b: exact non-profile model id, or whole native Antigravity id `<family>-<effort>` (including explicit refusal on unsupported suffix like `gemini-4-carbon-xhigh`)
  const byId = models.filter((m) => m.id.toLowerCase() === q);
  if (byId.length === 1) return toModel(byId[0]);
  if (byId.length > 1) return fmtAmbiguous(byId.map((m) => toModel(m)));

  const splitRaw = splitAgyLevel(raw) ?? splitAgyLevel(q.replace(/\s+/g, '-'));
  if (splitRaw) {
    const fam = own.find((m) => m.id.toLowerCase() === splitRaw.base.toLowerCase());
    if (fam) {
      if (fam.efforts.includes(splitRaw.level)) return toModel(fam, splitRaw.level);
      return [unsupportedModelEffortError(fam.name || fam.id, splitRaw.level, fam.efforts)];
    }
  }

  // Tier 2: exact normalized display name across models + profiles together
  const byName: AgyPickResult[] = [
    ...models.filter((m) => norm(m.name) === q).map((m) => toModel(m)),
    ...profiles.filter((c) => c.profile && norm(c.name) === q).map(toProfile),
  ];
  const blockedColdName =
    !hasNativeCatalog &&
    byName.length === 1 &&
    byName[0].kind === 'profile' &&
    (norm(byName[0].profile.model) === q || looksLikeModelId(raw));
  if (!blockedColdName) {
    if (byName.length === 1) return byName[0];
    if (byName.length > 1) return fmtAmbiguous(byName);
  }

  // Tier 3: fuzzy words (profiles searched ONLY on `name`, blocked for exact model ids or cold catalog model-like queries)
  const want = words(q);
  const allowProfilesFuzzy = hasNativeCatalog || !looksLikeModelId(raw);
  const fuzzy: AgyPickResult[] = [
    ...models
      .filter((m) => want.length > 0 && want.every((w) => norm(`${m.name} ${m.id} ${m.provider_name ?? ''}`).includes(w)))
      .map((m) => toModel(m)),
    ...(allowProfilesFuzzy
      ? profiles
          .filter(
            (c) =>
              c.profile &&
              norm(c.model) !== q &&
              (!splitRaw || c.model.toLowerCase() !== splitRaw.base.toLowerCase()) &&
              want.length > 0 &&
              want.every((w) => norm(c.name).includes(w)),
          )
          .map(toProfile)
      : []),
  ];
  if (fuzzy.length === 1) return fuzzy[0];
  if (fuzzy.length > 1) return fmtAmbiguous(fuzzy);

  if (opts.allowColdFallback && !hasNativeCatalog && isModelValue(raw)) {
    const split = splitAgyLevel(raw);
    return split
      ? { kind: 'model', model: split.base, provider: null, effort: split.level, label: split.base, agyModel: null }
      : { kind: 'model', model: raw, provider: null, label: raw, agyModel: null };
  }
  return [`модели «${raw}» нет в списке Antigravity → выбери из списка (list_agents / qed agent --list --agent antigravity)`];
}

export function validateCodexExplicitEffort(
  effort: ProfileLevel,
  targetModel: string | undefined,
  targetProvider: string | null,
  codexModels: readonly CodexModel[],
  settingsFile: string,
): { effort: CodexEffort } | { error: string } {
  if (targetProvider) {
    const t = codexTarget(targetProvider, targetModel, readProviders(settingsFile), (sid) => serviceById(sid));
    if ('problem' in t) return { error: t.problem };
    if (!t.model) return { error: `модели ${targetModel ?? ''} нет у провайдера ${t.provider.name} → выбери из списка` };
    const allowed = t.model.levels.map(codexEffortOf);
    const mapped = profileCodexEffort(effort);
    if (effort === 'ultra' || !allowed.includes(mapped)) {
      return { error: unsupportedModelEffortError(t.model.name || t.model.id, effort, allowed) };
    }
    return { effort: mapped };
  }
  const cm = targetModel
    ? codexModels.find((m) => !m.provider && m.value === targetModel)
    : codexModels.find((m) => !m.provider && m.is_default);
  if (!isCodexEffort(effort)) {
    if (cm) return { error: unsupportedModelEffortError(cm.name || cm.value, effort, cm.efforts) };
    return { error: `глубина «${profileLevelLabel(effort)}» (${effort}) для Codex не подходит → допустимы: ${formatEffortCodesWithLabels(CODEX_EFFORTS)}` };
  }
  if (cm && !cm.efforts.includes(effort)) {
    return { error: unsupportedModelEffortError(cm.name || cm.value, effort, cm.efforts) };
  }
  return { effort };
}

export function validateAgyExplicitEffort(
  effort: ProfileLevel,
  targetModel: string | undefined,
  targetProvider: string | null,
  agyModels: readonly AgyModel[],
  agyDefaultModel: string | undefined,
  settingsFile: string,
): { effort: AgyEffort } | { error: string } {
  if (targetProvider) {
    const t = agyTarget(targetProvider, targetModel, readProviders(settingsFile));
    if ('problem' in t) return { error: t.problem };
    if (!t.model) return { error: `модели ${targetModel ?? ''} нет у провайдера ${t.provider.name} → выбери из списка` };
    const allowed = agyEffortsOf(t.model.levels);
    if (!isAgyEffort(effort) || !allowed.includes(effort)) {
      return { error: unsupportedModelEffortError(t.model.name || t.model.id, effort, allowed) };
    }
    return { effort };
  }
  const effModel = targetModel || agyDefaultModel;
  const own = agyModels.filter((m) => !m.provider);
  const am = effModel ? agyModelOf(effModel, own, null) : undefined;
  if (am) {
    if (!am.efforts.length) {
      return { error: unsupportedModelEffortError(am.name || am.id, effort, []) };
    }
    if (!isAgyEffort(effort)) {
      return {
        error: `глубина «${profileLevelLabel(effort)}» (${effort}) для Antigravity не подходит (у модели ${am.name || am.id} допустимы: ${formatEffortCodesWithLabels(am.efforts)})`,
      };
    }
    if (!am.efforts.includes(effort)) {
      return { error: unsupportedModelEffortError(am.name || am.id, effort, am.efforts) };
    }
    return { effort };
  }
  if (!isAgyEffort(effort)) {
    return { error: `глубина «${profileLevelLabel(effort)}» (${effort}) для Antigravity не подходит → допустимы: ${formatEffortCodesWithLabels(AGY_EFFORTS)}` };
  }
  return { effort };
}

/**
 * Resolves optional `provider` (exact id or unique display name) to its QED provider id; throws 400 on unknown/ambiguous.
 */
export function resolveProviderHint(settingsFile: string, provider: string | undefined): string | null {
  if (!provider) return null;
  const resolved = resolveProviderId(provider, readProviders(settingsFile));
  if (typeof resolved !== 'string') throw new HttpError(400, { error: resolved.error });
  return resolved;
}

/**
 * When `agent` is omitted, infers the target environment from `model` without hijacking profiles or crossing engines
 * unexpectedly (T-402, T-419):
 * 1) explicit `provider` -> stays on `fallbackAgent` (never jumps engines behind the caller's back);
 * 2) exact synthetic `m-…` id -> `claude`; exact profile id -> that profile's agent;
 * 3) checks `fallbackAgent` first (loading its catalog if cold);
 * 4) checks the other two environments (cached profiles/providers/catalogs first, then cold available catalogs);
 *    if 2 other environments match -> 400 ambiguity error; if 0 match -> falls back to `fallbackAgent`.
 */
export async function inferAgentFromModel(
  app: App,
  model: string,
  provider: string | undefined,
  fallbackAgent: AgentKind,
): Promise<AgentKind> {
  const providerId = resolveProviderHint(app.settingsFile, provider);
  if (providerId) return fallbackAgent;
  const raw = model.trim();
  const q = norm(raw);
  if (PROVIDER_SYNTHETIC_ID_RE.test(raw)) return 'claude';
  const sf = app.settingsFile;
  const exactProfile = readProfiles(sf).find((p) => p.id.toLowerCase() === q);
  if (exactProfile) return profileAgent(exactProfile);

  const matches = async (candidate: AgentKind, loadCatalog: boolean): Promise<boolean> => {
    if (candidate === 'claude') {
      let known = app.models.known();
      if (loadCatalog && !known?.length) {
        known = (await app.models.get()).models;
      }
      const res = pickChoice(raw, agentChoices(sf, known?.length ? known : null), { catalogEmpty: !known?.length });
      return !Array.isArray(res) || res[0].includes('подходит к нескольким');
    }
    if (candidate === 'codex') {
      let list: CodexModel[];
      if (loadCatalog && !app.codexModels.known()?.length) {
        list = (await app.codexModelList()).models;
      } else {
        const own = app.codexModels.known() ?? [];
        list = [...own, ...providerCodexModels(readProviders(sf), (sid) => serviceById(sid))];
      }
      const profiles = agentProfileChoices(sf, 'codex', process.env, list);
      const res = pickCodexChoice(raw, null, profiles, list, { allowColdFallback: false });
      return !Array.isArray(res) || res[0].includes('подходит к нескольким');
    }
    let list: AgyModel[];
    if (loadCatalog && !app.agyModels.known()?.length) {
      list = (await app.agyModelList()).models;
    } else {
      const own = app.agyModels.known() ?? [];
      list = [...own, ...providerAgyModels(readProviders(sf))];
    }
    const profiles = agentProfileChoices(sf, 'antigravity', process.env, list);
    const res = pickAgyChoice(raw, null, profiles, list, { allowColdFallback: false });
    return !Array.isArray(res) || res[0].includes('подходит к нескольким') || res[0].includes('нет глубины') || res[0].includes('нет регулировки');
  };

  if (await matches(fallbackAgent, true)) return fallbackAgent;

  const others = (['claude', 'codex', 'antigravity'] as const).filter((a) => a !== fallbackAgent);
  const cachedHits: AgentKind[] = [];
  for (const other of others) {
    if (await matches(other, false)) cachedHits.push(other);
  }
  if (cachedHits.length === 1) return cachedHits[0];
  if (cachedHits.length > 1) {
    throw new HttpError(400, {
      error: `«${raw}» подходит для нескольких сред (${cachedHits.map((a) => AGENT_LABEL[a]).join(', ')}) → укажи agent (${cachedHits.join(' / ')}) или точный номер профиля`,
    });
  }

  const isCold = (a: AgentKind): boolean =>
    a === 'claude'
      ? app.models.known() === null
      : a === 'codex'
        ? app.codexModels.known() === null
        : app.agyModels.known() === null;
  const coldOthers = others.filter((a) => isCold(a) && (a === 'claude' || app.agents.available(a)));
  if (coldOthers.length) {
    const checks = await Promise.all(coldOthers.map(async (a) => ((await matches(a, true)) ? a : null)));
    const coldHits = checks.filter((a): a is AgentKind => a !== null);
    if (coldHits.length === 1) return coldHits[0];
    if (coldHits.length > 1) {
      throw new HttpError(400, {
        error: `«${raw}» подходит для нескольких сред (${coldHits.map((a) => AGENT_LABEL[a]).join(', ')}) → укажи agent (${coldHits.join(' / ')}) или точный номер профиля`,
      });
    }
  }
  return fallbackAgent;
}

/** Normalized one-shot launch parameters from `CreateSessionRequest` (T-419). */
export interface SessionLaunchInput {
  model?: string;
  provider?: string;
  effort?: ProfileLevel;
}

/**
 * Validates and normalizes `agent`, `model`, `provider`, and `effort` on `CreateSessionRequest` before locks or state
 * changes. Returns normalized `model`/`provider`/`effort` (or `null` when none of those three were provided).
 */
export function parseSessionLaunchInput(req: CreateSessionRequest | null | undefined): SessionLaunchInput | null {
  if (!req || typeof req !== 'object') return null;
  const isResumedChat = req.task === null && req.resume !== undefined;
  const validTarget = typeof req.task === 'string' || req.task === null;

  if (req.agent !== undefined) {
    if (!isAgentKind(req.agent)) {
      throw new HttpError(400, { error: 'Неизвестный агент → выбери агента из установленных программ' });
    }
    if (isResumedChat) {
      throw new HttpError(400, { error: 'Прошлый чат продолжается в своём агенте → открой новый чат, чтобы выбрать другого' });
    }
    if (!validTarget) {
      throw new HttpError(400, { error: 'Разовый выбор агента доступен для задачи или нового чата' });
    }
  }

  let model: string | undefined;
  if (req.model !== undefined) {
    if (typeof req.model !== 'string' || !req.model.trim()) {
      throw new HttpError(400, { error: 'модель (model) — нужна непустая строка (список — list_agents / qed agent --list)' });
    }
    if (isResumedChat) {
      throw new HttpError(400, { error: 'Прошлый чат продолжается со своими параметрами → открой новый чат или смени модель в чате' });
    }
    if (!validTarget) {
      throw new HttpError(400, { error: 'Разовый выбор модели доступен для задачи или нового чата' });
    }
    model = req.model.trim();
  }

  let provider: string | undefined;
  if (req.provider !== undefined) {
    if (typeof req.provider !== 'string' || !req.provider.trim()) {
      throw new HttpError(400, { error: 'провайдер (provider) — нужна непустая строка' });
    }
    if (isResumedChat) {
      throw new HttpError(400, { error: 'Прошлый чат продолжается со своими параметрами → открой новый чат или смени модель в чате' });
    }
    if (!validTarget) {
      throw new HttpError(400, { error: 'Разовый выбор провайдера доступен для задачи или нового чата' });
    }
    if (!model) {
      throw new HttpError(400, { error: 'провайдер (provider) указывается только вместе с моделью (model)' });
    }
    provider = req.provider.trim();
  }

  let effort: ProfileLevel | undefined;
  if (req.effort !== undefined) {
    const raw = typeof req.effort === 'string' ? req.effort.trim().toLowerCase() : '';
    if (!raw || !isProfileLevel(raw)) {
      throw new HttpError(400, { error: unknownEffortError(typeof req.effort === 'string' ? req.effort : String(req.effort)) });
    }
    if (isResumedChat) {
      throw new HttpError(400, { error: 'Прошлый чат продолжается со своими параметрами → открой новый чат или смени модель в чате' });
    }
    if (!validTarget) {
      throw new HttpError(400, { error: 'Разовый выбор глубины доступен для задачи или нового чата' });
    }
    effort = raw;
  }

  if (!model && !provider && !effort) return null;
  return { ...(model ? { model } : {}), ...(provider ? { provider } : {}), ...(effort ? { effort } : {}) };
}

export type ResolvedSessionLaunch =
  | {
      agent: 'claude';
      profile: ModelProfile | null;
      modelArg?: string;
      effort?: EffortLevel;
      profEnv: ProfileEnv | null;
      skipDefaultModel: boolean;
      skipDefaultEffort: boolean;
      profileChanged: boolean;
    }
  | {
      agent: 'codex';
      override: DrivenLaunchOverride;
      /** True when a paused Codex thread cannot be resumed because the requested provider differs from `was.codex_provider`. */
      resetConversation: boolean;
    }
  | {
      agent: 'antigravity';
      override: DrivenLaunchOverride;
    };

/**
 * Checks whether `raw` matches a profile belonging to one of the other two environments so the caller gets an explicit
 * hint to pass `--agent <env>` instead of a generic "not found" refusal.
 */
function crossEngineProfileError(settingsFile: string, raw: string, targetAgent: AgentKind): string | null {
  const others: AgentChoice[] = [];
  if (targetAgent !== 'claude') others.push(...agentChoices(settingsFile, null).filter((c) => c.kind === 'profile'));
  if (targetAgent !== 'codex') others.push(...agentProfileChoices(settingsFile, 'codex'));
  if (targetAgent !== 'antigravity') others.push(...agentProfileChoices(settingsFile, 'antigravity'));
  if (!others.length) return null;
  const matched = pickChoice(raw, others, { catalogEmpty: true });
  if (Array.isArray(matched) || !matched.profile) return null;
  const a = profileAgent(matched.profile);
  return `профиль «${matched.name}» создан для ${AGENT_LABEL[a]}, а не для ${AGENT_LABEL[targetAgent]} → укажи --agent ${a}`;
}

/**
 * Resolves and strictly validates one-shot `model` / `provider` / `effort` parameters for `POST /api/sessions` (T-419)
 * across Claude Code, Codex, and Antigravity BEFORE any worktree creation, `qed start`, or session registration.
 *
 * Inheritance rules when a parameter is omitted:
 * - model/profile omitted -> inherits board settings for `targetAgent` (or `was` when resuming);
 * - effort omitted with explicit model -> inherits the profile's level (if any) or the board effort for `targetAgent`,
 *   falling back to the model's own default when the board setting does not fit that model.
 */
export async function resolveSessionLaunchOverride(
  app: App,
  targetAgent: AgentKind,
  input: SessionLaunchInput,
  opts: { sessionId: string; was?: Partial<SessionInfo> | SessionFile | null; resuming: boolean },
): Promise<ResolvedSessionLaunch> {
  const settingsFile = app.settingsFile;
  const chosen = readSettings(settingsFile);
  const providerIdHint = resolveProviderHint(settingsFile, input.provider);

  if (targetAgent === 'claude') {
    const providers = readProviders(settingsFile);
    let claudeModels: ModelOption[] | null = app.models.known();
    const loadClaudeModels = async (): Promise<ModelOption[] | null> => {
      if (!claudeModels?.length) {
        const list = await app.models.get();
        claudeModels = list.models.length ? list.models : null;
      }
      return claudeModels;
    };

    if (input.model) {
      const raw = input.model;
      const q = norm(raw);
      const coldChoices = agentChoices(settingsFile, claudeModels);
      const exactColdId = !providerIdHint ? coldChoices.filter((c) => c.id.toLowerCase() === q) : [];
      let picked: AgentChoice | string[];
      if (exactColdId.length === 1) {
        picked = exactColdId[0];
      } else {
        await loadClaudeModels();
        const choices = agentChoices(settingsFile, claudeModels);
        picked = pickChoice(raw, choices, { providerId: providerIdHint, catalogEmpty: !claudeModels?.length });
        if (Array.isArray(picked) && !providerIdHint) {
          if (!picked[0].includes('подходит к нескольким')) {
            const cross = crossEngineProfileError(settingsFile, raw, 'claude');
            if (cross) throw new HttpError(400, { error: cross });
            if (!claudeModels?.length && isModelValue(raw)) {
              picked = { id: raw, name: raw, kind: 'claude', model: raw, provider: null, providerId: null, instructions: false };
            }
          }
        }
      }
      if (Array.isArray(picked)) {
        throw new HttpError(400, { error: picked[0], details: picked });
      }
      if (picked.problem) {
        throw new HttpError(409, { error: `модель «${picked.name}» не запустить: ${picked.problem}` });
      }

      if (picked.profile) {
        const baseProfile = picked.profile;
        if (baseProfile.provider) {
          const prov = providers.find((x) => x.id === baseProfile.provider);
          const pm = prov?.models.find((m) => m.id === baseProfile.model) ?? null;
          let chosenLevel: ProfileLevel | undefined;
          if (input.effort !== undefined) {
            const why = validateClaudeEffort(input.effort, {
              isProvider: true,
              providerModel: pm,
              providerName: prov?.name,
              modelId: baseProfile.model,
            });
            if (why) throw new HttpError(400, { error: why });
            chosenLevel = input.effort;
          } else if (picked.kind === 'profile' && baseProfile.level) {
            if (!pm) chosenLevel = baseProfile.level;
            else if (isThinkLevel(baseProfile.level) && pm.levels.includes(baseProfile.level)) chosenLevel = baseProfile.level;
            else chosenLevel = pm.default_level ?? undefined;
          } else if (pm) {
            chosenLevel = chosen.chat_effort && pm.levels.includes(chosen.chat_effort) ? chosen.chat_effort : (pm.default_level ?? undefined);
          } else {
            chosenLevel = chosen.chat_effort ?? undefined;
          }
          const effectiveProfile: ModelProfile = { ...baseProfile, ...(chosenLevel ? { level: chosenLevel } : { level: undefined }) };
          const envRes = profileEnv(app, effectiveProfile, opts.sessionId, { strictEffort: input.effort !== undefined });
          if (envRes && 'problem' in envRes) {
            throw new HttpError(409, { error: `модель «${picked.name}» не запустить: ${envRes.problem}` });
          }
          return {
            agent: 'claude',
            profile: baseProfile,
            profEnv: envRes,
            skipDefaultModel: true,
            skipDefaultEffort: true,
            profileChanged: opts.resuming && (opts.was?.profile ?? null) !== baseProfile.id,
          };
        }

        // Native Claude Code subscription profile
        if (input.effort !== undefined || chosen.chat_effort || baseProfile.level) {
          await loadClaudeModels();
        }
        const opt = findClaudeModelOption(baseProfile.model, claudeModels);
        let chosenLevel: EffortLevel | undefined;
        if (input.effort !== undefined) {
          const why = validateClaudeEffort(input.effort, {
            isProvider: false,
            modelId: baseProfile.model,
            claudeModels,
            claudeOption: opt,
          });
          if (why) throw new HttpError(400, { error: why });
          chosenLevel = input.effort as EffortLevel;
        } else if (baseProfile.level && isEffortLevel(baseProfile.level)) {
          if (!opt || opt.efforts.includes(baseProfile.level)) chosenLevel = baseProfile.level;
        } else if (chosen.chat_effort) {
          if (!opt || opt.efforts.includes(chosen.chat_effort)) chosenLevel = chosen.chat_effort;
        }
        return {
          agent: 'claude',
          profile: baseProfile,
          profEnv: chosenLevel ? { env: { CLAUDE_CODE_EFFORT_LEVEL: chosenLevel }, unset: [] } : null,
          skipDefaultModel: true,
          skipDefaultEffort: !chosenLevel,
          profileChanged: opts.resuming && (opts.was?.profile ?? null) !== baseProfile.id,
        };
      }

      // Plain native Claude Code subscription model (no profile)
      if (input.effort !== undefined || chosen.chat_effort) {
        await loadClaudeModels();
      }
      const opt = findClaudeModelOption(picked.model, claudeModels);
      let chosenLevel: EffortLevel | undefined;
      if (input.effort !== undefined) {
        const why = validateClaudeEffort(input.effort, {
          isProvider: false,
          modelId: picked.model,
          claudeModels,
          claudeOption: opt,
        });
        if (why) throw new HttpError(400, { error: why });
        chosenLevel = input.effort as EffortLevel;
      } else if (chosen.chat_effort) {
        if (!opt || opt.efforts.includes(chosen.chat_effort)) chosenLevel = chosen.chat_effort;
      }
      return {
        agent: 'claude',
        profile: null,
        modelArg: picked.model,
        ...(chosenLevel ? { effort: chosenLevel } : {}),
        profEnv: null,
        skipDefaultModel: true,
        skipDefaultEffort: !chosenLevel,
        profileChanged: opts.resuming && Boolean(opts.was?.profile),
      };
    }

    // Claude with explicit `effort` only (model/profile inherited from resumed session or board settings)
    const inheritedId = opts.resuming ? opts.was?.profile : chosen.chat_profile;
    const foundProf = inheritedId ? app.providers.findProfile(inheritedId) : null;
    const baseProfile = foundProf && profileAgent(foundProf) === 'claude' ? foundProf : null;
    if (baseProfile) {
      if (baseProfile.provider) {
        const prov = providers.find((x) => x.id === baseProfile.provider);
        const pm = prov?.models.find((m) => m.id === baseProfile.model) ?? null;
        const why = validateClaudeEffort(input.effort!, {
          isProvider: true,
          providerModel: pm,
          providerName: prov?.name,
          modelId: baseProfile.model,
        });
        if (why) throw new HttpError(400, { error: why });
        const envRes = profileEnv(app, { ...baseProfile, level: input.effort! }, opts.sessionId, { strictEffort: true });
        if (envRes && 'problem' in envRes) {
          throw new HttpError(409, { error: `профиль «${baseProfile.name}» не запустить: ${envRes.problem}` });
        }
        return {
          agent: 'claude',
          profile: baseProfile,
          profEnv: envRes,
          skipDefaultModel: false,
          skipDefaultEffort: true,
          profileChanged: false,
        };
      }
      await loadClaudeModels();
      const why = validateClaudeEffort(input.effort!, {
        isProvider: false,
        modelId: baseProfile.model,
        claudeModels,
      });
      if (why) throw new HttpError(400, { error: why });
      return {
        agent: 'claude',
        profile: baseProfile,
        profEnv: { env: { CLAUDE_CODE_EFFORT_LEVEL: input.effort! }, unset: [] },
        skipDefaultModel: false,
        skipDefaultEffort: true,
        profileChanged: false,
      };
    }

    await loadClaudeModels();
    const effectiveModel = chosen.chat_model || 'default';
    const why = validateClaudeEffort(input.effort!, {
      isProvider: false,
      modelId: effectiveModel,
      claudeModels,
    });
    if (why) throw new HttpError(400, { error: why });
    return {
      agent: 'claude',
      profile: null,
      effort: input.effort! as EffortLevel,
      profEnv: null,
      skipDefaultModel: false,
      skipDefaultEffort: true,
      profileChanged: false,
    };
  }

  if (targetAgent === 'codex') {
    const codexRes = await app.codexModelList();
    const list = codexRes.models;
    if (input.model) {
      const profiles = agentProfileChoices(settingsFile, 'codex', process.env, list);
      const picked = pickCodexChoice(input.model, providerIdHint, profiles, list, { allowColdFallback: true });
      if (Array.isArray(picked)) {
        if (!providerIdHint && !picked[0].includes('подходит к нескольким')) {
          const cross = crossEngineProfileError(settingsFile, input.model, 'codex');
          if (cross) throw new HttpError(400, { error: cross });
        }
        throw new HttpError(400, { error: picked[0], details: picked });
      }
      let profileId: string | null;
      let targetModel: string;
      let targetProvider: string | null;
      let profileLevel: ProfileLevel | undefined;
      let cm: CodexModel | undefined;
      if (picked.kind === 'profile') {
        if (picked.choice.problem) {
          throw new HttpError(409, { error: `профиль «${picked.choice.name}» не запустить: ${picked.choice.problem}` });
        }
        const why = app.codexChoiceProblem(picked.profile.model, picked.profile.provider ?? null);
        if (why) throw new HttpError(400, { error: why });
        profileId = picked.profile.id;
        targetModel = picked.profile.model;
        targetProvider = picked.profile.provider ?? null;
        profileLevel = picked.profile.level;
        cm = list.find((m) => (m.provider ?? null) === targetProvider && m.value === targetModel);
      } else {
        const why = app.codexChoiceProblem(picked.model, picked.provider);
        if (why) throw new HttpError(400, { error: why });
        profileId = null;
        targetModel = picked.model;
        targetProvider = picked.provider;
        cm = picked.codexModel ?? list.find((m) => (m.provider ?? null) === targetProvider && m.value === targetModel);
      }
      let effort: CodexEffort | null;
      if (input.effort !== undefined) {
        const v = validateCodexExplicitEffort(input.effort, targetModel, targetProvider, list, settingsFile);
        if ('error' in v) throw new HttpError(400, { error: v.error });
        effort = v.effort;
      } else if (profileLevel) {
        const pe = profileCodexEffort(profileLevel);
        effort = !cm || (cm.efforts.length && cm.efforts.includes(pe)) ? pe : (cm.default_effort ?? null);
      } else if (chosen.codex_effort) {
        effort = !cm || cm.efforts.includes(chosen.codex_effort) ? chosen.codex_effort : (cm.default_effort ?? null);
      } else {
        effort = null;
      }
      const resetConversation = opts.resuming && targetProvider !== (opts.was?.codex_provider ?? null);
      return {
        agent: 'codex',
        override: { profileId, model: targetModel, provider: targetProvider, effort },
        resetConversation,
      };
    }

    // Codex with explicit `effort` only
    let effModel: string | undefined;
    let effProvider: string | null;
    if (opts.resuming) {
      const wasProf = opts.was?.profile
        ? (readProfiles(settingsFile).find((p) => p.id === opts.was!.profile && profileAgent(p) === 'codex') ?? null)
        : null;
      effProvider = wasProf ? (wasProf.provider ?? null) : (opts.was?.codex_provider ?? null);
      effModel = wasProf
        ? wasProf.model
        : opts.was?.codex_model ||
          (!effProvider && !chosen.codex_provider ? chosen.codex_model : null) ||
          list.find((m) => !m.provider && m.is_default)?.value;
    } else {
      const defProf = chosen.codex_profile
        ? (readProfiles(settingsFile).find((p) => p.id === chosen.codex_profile && profileAgent(p) === 'codex') ?? null)
        : null;
      effProvider = defProf ? (defProf.provider ?? null) : chosen.codex_model ? (chosen.codex_provider ?? null) : null;
      effModel = defProf ? defProf.model : chosen.codex_model || list.find((m) => !m.provider && m.is_default)?.value;
    }
    const v = validateCodexExplicitEffort(input.effort!, effModel, effProvider, list, settingsFile);
    if ('error' in v) throw new HttpError(400, { error: v.error });
    return {
      agent: 'codex',
      override: { effort: v.effort },
      resetConversation: false,
    };
  }

  // Antigravity
  const agyRes = await app.agyModelList();
  const list = agyRes.models;
  const own = list.filter((m) => !m.provider);
  if (input.model) {
    const profiles = agentProfileChoices(settingsFile, 'antigravity', process.env, list);
    const picked = pickAgyChoice(input.model, providerIdHint, profiles, list, { allowColdFallback: true });
    if (Array.isArray(picked)) {
      if (!providerIdHint && !picked[0].includes('подходит к нескольким')) {
        const cross = crossEngineProfileError(settingsFile, input.model, 'antigravity');
        if (cross) throw new HttpError(400, { error: cross });
      }
      throw new HttpError(400, { error: picked[0], details: picked });
    }
    let profileId: string | null;
    let targetModel: string;
    let targetProvider: string | null;
    let implicitEffort: AgyEffort | undefined;
    let am: AgyModel | undefined;
    if (picked.kind === 'profile') {
      if (picked.choice.problem) {
        throw new HttpError(409, { error: `профиль «${picked.choice.name}» не запустить: ${picked.choice.problem}` });
      }
      const prof = picked.profile;
      const prov = prof.provider ?? null;
      const split =
        !prov && own.length
          ? agySplitChoice(prof.model, isAgyEffort(prof.level) ? prof.level : null, own)
          : { model: prof.model, effort: isAgyEffort(prof.level) ? prof.level : null };
      targetModel = split.model ?? prof.model;
      targetProvider = prov;
      const why = app.agyChoiceProblem(targetModel, targetProvider, null);
      if (why) throw new HttpError(400, { error: why });
      profileId = prof.id;
      implicitEffort = split.effort ?? undefined;
      am = targetProvider ? list.find((m) => m.provider === targetProvider && m.id === targetModel) : agyModelOf(targetModel, own, null);
    } else {
      targetModel = picked.model;
      targetProvider = picked.provider;
      const why = app.agyChoiceProblem(targetModel, targetProvider, null);
      if (why) throw new HttpError(400, { error: why });
      profileId = null;
      implicitEffort = picked.effort;
      am = picked.agyModel ?? (targetProvider ? list.find((m) => m.provider === targetProvider && m.id === targetModel) : agyModelOf(targetModel, own, null));
    }
    let effort: AgyEffort | null;
    if (input.effort !== undefined) {
      const v = validateAgyExplicitEffort(input.effort, targetModel, targetProvider, list, agyRes.default?.model, settingsFile);
      if ('error' in v) throw new HttpError(400, { error: v.error });
      effort = v.effort;
    } else if (implicitEffort) {
      effort = !am || (am.efforts.length && am.efforts.includes(implicitEffort)) ? implicitEffort : (am.default_effort ?? null);
    } else if (chosen.agy_effort) {
      effort = !am || am.efforts.includes(chosen.agy_effort) ? chosen.agy_effort : (am.default_effort ?? null);
    } else {
      effort = null;
    }
    return {
      agent: 'antigravity',
      override: { profileId, model: targetModel, provider: targetProvider, effort },
    };
  }

  // Antigravity with explicit `effort` only
  let effModel: string | undefined;
  let effProvider: string | null;
  if (opts.resuming) {
    const wasProf = opts.was?.profile
      ? (readProfiles(settingsFile).find((p) => p.id === opts.was!.profile && profileAgent(p) === 'antigravity') ?? null)
      : null;
    effProvider = wasProf
      ? (wasProf.provider ?? null)
      : opts.was?.agy_model
        ? (opts.was.agy_provider ?? null)
        : chosen.agy_model
          ? (chosen.agy_provider ?? null)
          : null;
    effModel = wasProf ? wasProf.model : opts.was?.agy_model || chosen.agy_model || agyRes.default?.model;
  } else {
    const defProf = chosen.agy_profile
      ? (readProfiles(settingsFile).find((p) => p.id === chosen.agy_profile && profileAgent(p) === 'antigravity') ?? null)
      : null;
    effProvider = defProf ? (defProf.provider ?? null) : chosen.agy_model ? (chosen.agy_provider ?? null) : null;
    effModel = defProf ? defProf.model : chosen.agy_model || agyRes.default?.model;
  }
  const v = validateAgyExplicitEffort(input.effort!, effModel, effProvider, list, agyRes.default?.model, settingsFile);
  if ('error' in v) throw new HttpError(400, { error: v.error });
  return {
    agent: 'antigravity',
    override: { effort: v.effort },
  };
}
