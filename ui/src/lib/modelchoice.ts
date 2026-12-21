/**
 * What a setting of the board runs on (T-211): a model of Claude Code, a profile (a model with instructions of its own,
 * T-081) or a model of a provider (T-141) — the same choices as the chat's model menu (`chat/Composer.tsx`
 * `CommandMenu`), in the same order. «Названия и связи задач» → «Модель» (`link_model` / `link_profile`) and «Сессии
 * Claude» → «Модель» (`chat_model` / `chat_profile`) draw from here.
 */
import { EFFORT_LEVELS, clampEffort, isEffortLevel, profileAgent, providerModelProfiles, type EffortLevel, type ModelOption, type ModelProfile, type Provider } from '@shared/api';
import { modelLabel } from '@shared/labels';
import { sessionProfile } from './providers';

/** A choice: a model of Claude Code by its value, or a profile / a provider's model by its id. */
export type ModelPick = { profile: string } | { model: string };

/** The <option> value of a pick: `p:<id>` / `m:<value>` (a profile id may look like a model's name); '' — nothing chosen. */
export function pickKey(p: ModelPick | null): string {
  if (!p) return '';
  return 'profile' in p ? `p:${p.profile}` : `m:${p.model}`;
}

export function parsePickKey(key: string): ModelPick | null {
  if (key.startsWith('p:') && key.length > 2) return { profile: key.slice(2) };
  if (key.startsWith('m:')) return { model: key.slice(2) };
  return null;
}

export interface PickOption {
  key: string;
  label: string;
}

export interface PickGroup {
  /** null — no label: Claude Code's latest models when nothing else is listed */
  label: string | null;
  options: PickOption[];
}

/** A full id names one model version: Claude Code resolves it to itself; an alias resolves to the newest one. */
const pinned = (m: ModelOption): boolean => m.resolved !== '' && m.value === m.resolved;

/**
 * The choices: the person's profiles, a group per provider a session can start on (each model a choice by itself), then
 * Claude Code's latest models and «Прежние версии» — the chat menu's order. A provider's model names its provider too:
 * the closed select shows the option alone, and two providers may sell one model.
 */
export function pickGroups(models: readonly ModelOption[], profiles: readonly ModelProfile[], providers: readonly Provider[]): PickGroup[] {
  const groups: PickGroup[] = [];
  const claudeProfiles = profiles.filter((p) => profileAgent(p) === 'claude');
  if (claudeProfiles.length) groups.push({ label: 'Профили', options: claudeProfiles.map((p) => ({ key: pickKey({ profile: p.id }), label: p.name })) });
  const autos = providerModelProfiles(providers);
  for (const pr of providers) {
    const rows = autos.filter((a) => a.provider === pr.id);
    if (rows.length) groups.push({ label: pr.name, options: rows.map((a) => ({ key: pickKey({ profile: a.id }), label: `${a.name} · ${pr.name}` })) });
  }
  const latest = models.filter((m) => !pinned(m)).map((m) => ({ key: pickKey({ model: m.value }), label: modelLabel(m.value, models) }));
  groups.push({ label: groups.length ? 'Claude Code' : null, options: latest });
  groups.push({ label: 'Прежние версии', options: models.filter(pinned).map((m) => ({ key: pickKey({ model: m.value }), label: m.name })) });
  return groups.filter((g) => g.options.length > 0);
}

/** The profile a pick names: the person's own, else a provider's model; undefined — a model, or none (gone, not read yet). */
export function pickProfile(p: ModelPick | null, profiles: readonly ModelProfile[] | undefined, providers: readonly Provider[] | undefined): ModelProfile | undefined {
  return p && 'profile' in p ? sessionProfile(p.profile, profiles, providers) : undefined;
}

/** The name of a pick, for the closed select when the list does not hold it (not read yet, gone). */
export function pickName(p: ModelPick | null, models: readonly ModelOption[], profiles: readonly ModelProfile[] | undefined, providers: readonly Provider[] | undefined): string {
  if (!p) return modelLabel('', models);
  if ('model' in p) return modelLabel(p.model, models);
  return pickProfile(p, profiles, providers)?.name ?? (profiles && providers ? 'Профиля больше нет' : 'Профиль');
}

/**
 * The levels of the slider for a pick: a model of Claude Code (a profile's too) — its efforts (all while the list is not
 * read; none — `noEffort`); a provider's model — its own levels Claude Code has a step for (low…max), taken only as they
 * are (`exact`: a level it lacks goes as the model's default, `sessionLevel` on the server). `own` — the profile's level,
 * `fallback` — the model's default (a provider's).
 */
export interface PickLevels {
  levels: readonly EffortLevel[];
  noEffort: boolean;
  exact: boolean;
  own: EffortLevel | null;
  fallback: EffortLevel | null;
}

export function pickLevels(p: ModelPick | null, models: readonly ModelOption[], profiles: readonly ModelProfile[] | undefined, providers: readonly Provider[] | undefined): PickLevels {
  const prof = pickProfile(p, profiles, providers);
  const own = prof?.level && isEffortLevel(prof.level) ? prof.level : null;
  if (prof?.provider) {
    const m = providers?.find((x) => x.id === prof.provider)?.models.find((x) => x.id === prof.model);
    if (!m) return { levels: EFFORT_LEVELS, noEffort: false, exact: true, own, fallback: null };
    const levels = EFFORT_LEVELS.filter((l) => m.levels.includes(l));
    return { levels, noEffort: !levels.length, exact: true, own, fallback: m.default_level && isEffortLevel(m.default_level) ? m.default_level : null };
  }
  const value = prof ? prof.model : p && 'model' in p ? p.model : '';
  const option = models.find((m) => m.value === value);
  if (option && !option.efforts.length) return { levels: [], noEffort: true, exact: false, own, fallback: null };
  return { levels: option?.efforts ?? EFFORT_LEVELS, noEffort: false, exact: false, own, fallback: null };
}

/**
 * The level the slider shows: the setting's own choice, else the profile's, else `inherited` (config.yaml, the
 * environment); a level the model lacks — the one it runs on instead: Claude Code's nearest (`clampEffort`), a
 * provider's default. null — none (no effort, or nothing chosen anywhere).
 */
export function pickEffort(chosen: EffortLevel | null, l: PickLevels, inherited: EffortLevel | null): EffortLevel | null {
  if (l.noEffort) return null;
  const want = chosen ?? l.own ?? inherited;
  if (!want) return null;
  if (!l.exact) return clampEffort(want, l.levels.length ? l.levels : EFFORT_LEVELS);
  return l.levels.includes(want) ? want : l.fallback;
}
