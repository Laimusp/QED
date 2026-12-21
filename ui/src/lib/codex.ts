/**
 * Codex's models and levels for the board (T-229, ui/design/codex.md): the list is Codex's own (`GET /api/codex/models`,
 * `model/list` of its app-server), then the models of QED's providers Codex can reach (T-231, `CodexModel.provider`),
 * as the settings and a Codex session's model menu show it. A model is its value and its provider (none — Codex's own);
 * it has its own levels (`CodexModel.efforts`); nothing chosen — Codex decides (its `config.toml`, the model's default).
 */
import { CODEX_EFFORTS, profileAgent, type CodexEffort, type CodexModel, type CodexModelsResponse, type ModelProfile } from '@shared/api';
import { CODEX_EFFORT_LABEL, CODEX_EFFORT_UNSET_LABEL, CODEX_MODEL_UNSET_LABEL, CODEX_MODELS_PROBLEM_LABEL } from '@shared/labels';
import type { PickGroup } from './modelchoice';

export { CODEX_EFFORT_UNSET_LABEL, CODEX_MODEL_UNSET_LABEL };

/** A line of words: a sentence starts with a capital. */
const sentence = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** The same provider: absent and null are Codex's own. */
const sameProvider = (m: Pick<CodexModel, 'provider'>, provider: string | null | undefined) => (m.provider ?? null) === (provider ?? null);

/**
 * The entry of `value` of `provider` (null — Codex's own) in the list; nothing chosen — the model Codex calls its
 * default (`is_default`).
 */
export function codexModelOf(value: string | null | undefined, models: readonly CodexModel[], provider: string | null = null): CodexModel | undefined {
  return value ? models.find((m) => m.value === value && sameProvider(m, provider)) : models.find((m) => m.is_default && !m.provider);
}

/** A model for a person: its name from the list, else the value as it is; nothing chosen — «Как решит Codex». */
export function codexModelName(value: string | null | undefined, models: readonly CodexModel[], provider: string | null = null): string {
  if (!value) return CODEX_MODEL_UNSET_LABEL;
  return codexModelOf(value, models, provider)?.name ?? value;
}

/** A row of a list where the provider is not said by a group: «DeepSeek V4.1 Flash · OpenRouter». */
export function codexModelLabel(m: CodexModel): string {
  return m.provider ? `${m.name} · ${m.provider_name ?? m.provider}` : m.name;
}

/** The key of a Codex profile in a select: `p:<id>` (never collides with model values). */
export const codexProfileKey = (id: string): string => `p:${id}`;

/** The key of a choice in a select: the value of Codex's own; «<provider> <value>» of a provider's (no space in either). */
export function codexPickKey(value: string, provider: string | null | undefined): string {
  return provider ? `${provider} ${value}` : value;
}

/** A key of `codexPickKey` or `codexProfileKey` back: '' — nothing chosen. */
export function parseCodexPick(key: string): { model: string | null; provider: string | null; profile?: string } {
  if (!key) return { model: null, provider: null };
  if (key.startsWith('p:') && key.length > 2) return { model: null, provider: null, profile: key.slice(2) };
  const i = key.indexOf(' ');
  return i > 0 ? { model: key.slice(i + 1), provider: key.slice(0, i) } : { model: key, provider: null };
}

/** The providers of the list in its order, with their models: the groups of the menus. */
export function codexProviderGroups(models: readonly CodexModel[]): Array<{ id: string; name: string; models: CodexModel[] }> {
  const out: Array<{ id: string; name: string; models: CodexModel[] }> = [];
  for (const m of models) {
    if (!m.provider) continue;
    let g = out.find((x) => x.id === m.provider);
    if (!g) out.push((g = { id: m.provider, name: m.provider_name ?? m.provider, models: [] }));
    g.models.push(m);
  }
  return out;
}

/** The levels a model takes, for the slider and the menu. */
export interface CodexLevels {
  /** shallow → deep */
  levels: readonly CodexEffort[];
  /** the model takes no level at all (its entry lists none) */
  noEffort: boolean;
  /** the model's own level, when none is chosen or the chosen one it lacks; null — not said */
  fallback: CodexEffort | null;
}

/**
 * The levels of the model `value` names (nothing chosen — Codex's default model): its own; a model the list does not
 * hold, or the list not read yet — every level of Codex.
 */
export function codexLevels(value: string | null | undefined, models: readonly CodexModel[], provider: string | null = null): CodexLevels {
  const m = codexModelOf(value, models, provider);
  if (!m) return { levels: CODEX_EFFORTS, noEffort: false, fallback: null };
  const levels = CODEX_EFFORTS.filter((l) => m.efforts.includes(l));
  return { levels, noEffort: levels.length === 0, fallback: m.default_effort && levels.includes(m.default_effort) ? m.default_effort : null };
}

/**
 * The level shown for the choice `chosen`: itself while the model has it; a level the model lacks — the model's own,
 * which a turn of Codex takes instead [Codex's terminal does so, `config_persistence.rs`]; null — nothing chosen, or
 * the model has no levels.
 */
export function codexEffortShown(chosen: CodexEffort | null | undefined, l: CodexLevels): CodexEffort | null {
  if (!chosen || l.noEffort) return null;
  return l.levels.includes(chosen) ? chosen : l.fallback;
}

/** The chosen level is not one of the model's: the slider shows another — the hint says why. */
export function codexEffortLacking(chosen: CodexEffort | null | undefined, l: CodexLevels): boolean {
  return !!chosen && !l.noEffort && !l.levels.includes(chosen);
}

/** The steps of the slider: each level by its name. */
export function codexEffortSteps(levels: readonly CodexEffort[]): Array<{ value: CodexEffort; label: string }> {
  return levels.map((value) => ({ value, label: CODEX_EFFORT_LABEL[value] }));
}

/**
 * The settings' select: Codex profiles (if any), then Codex's models in its order, then a group per provider (T-231)
 * — as Claude Code's select names them, «модель · провайдер» (the key — `codexPickKey`/`codexProfileKey`; '' — nothing chosen).
 */
export function codexModelGroups(models: readonly CodexModel[], profiles: readonly ModelProfile[] = []): PickGroup[] {
  const profs = profiles.filter((p) => profileAgent(p) === 'codex');
  const own = models.filter((m) => !m.provider);
  const groups = codexProviderGroups(models);
  const out: PickGroup[] = [];
  if (profs.length) out.push({ label: 'Профили', options: profs.map((p) => ({ key: codexProfileKey(p.id), label: p.name })) });
  if (own.length) out.push({ label: groups.length || profs.length ? 'Codex' : null, options: own.map((m) => ({ key: m.value, label: m.name })) });
  for (const g of groups) out.push({ label: g.name, options: g.models.map((m) => ({ key: codexPickKey(m.value, m.provider), label: codexModelLabel(m) })) });
  return out;
}

/** Why there is no list of Codex's own to choose from, as a line; null — there is one (an old copy with a problem still is). */
export function codexModelsProblem(r: CodexModelsResponse | null): string | null {
  return r?.problem && !r.models.some((m) => !m.provider) ? sentence(CODEX_MODELS_PROBLEM_LABEL[r.problem] ?? CODEX_MODELS_PROBLEM_LABEL.failed) : null;
}

/**
 * The chosen model is not in the list (the list is read): the line that says so; null — it is, or nothing chosen. A
 * provider's model — gone from the provider, or the provider cannot be reached by Codex (no key, no address of its format).
 */
export function codexModelGone(value: string | null | undefined, models: readonly CodexModel[], provider: string | null = null): string | null {
  if (!value || !models.length || codexModelOf(value, models, provider)) return null;
  // Codex's own list not read (only the providers'): nothing to say of its model
  if (!provider && !models.some((m) => !m.provider)) return null;
  return provider ? 'Этой модели провайдера нет среди доступных Codex → выбери другую.' : 'Этой модели нет в списке Codex → выбери другую.';
}
