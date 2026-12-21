/**
 * Antigravity's models and levels for the board (T-251, T-303, ui/design/antigravity-models.md): the list is agy's own
 * (`GET /api/agy/models`, `agy models` read by the server) as families — `gemini-4-neon` with its levels apart
 * (`AgyModel.efforts`), as agy's live session takes them — followed by the models of QED's providers (`AgyModel.provider`).
 * A choice is a family (or a provider's model id with its provider) and a level; a whole id of agy
 * (`gemini-4-neon-high` — what a conversation reports, an older setting of the second opinion) is read as its family and
 * its level. Nothing chosen — agy decides (its default: `AgyModelsResponse.default`, the family's own level).
 */
import { AGY_EFFORTS, profileAgent, type AgyEffort, type AgyModel, type AgyModelsResponse, type ModelProfile } from '@shared/api';
import { AGY_EFFORT_LABEL, AGY_MODEL_UNSET_LABEL, AGY_MODELS_PROBLEM_LABEL, CODEX_EFFORT_UNSET_LABEL } from '@shared/labels';
import type { PickGroup } from './modelchoice';

export { AGY_MODEL_UNSET_LABEL };
/** «Как у модели»: no level chosen — the family's own (the same words as Codex's). */
export const AGY_EFFORT_UNSET_LABEL = CODEX_EFFORT_UNSET_LABEL;

/** A line of words: a sentence starts with a capital. */
const sentence = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** The same provider: absent and null are Antigravity's own. */
const sameProvider = (m: Pick<AgyModel, 'provider'>, provider: string | null | undefined) => (m.provider ?? null) === (provider ?? null);

/** `gemini-4-neon-high` → the family's id and the level; null — no level in the id. */
export function splitAgyLevel(id: string): { base: string; level: AgyEffort } | null {
  const m = /^(.+)-(low|medium|high|xhigh|max)$/i.exec(id);
  return m ? { base: m[1], level: m[2].toLowerCase() as AgyEffort } : null;
}

/** The model `value` of `provider` (null — agy's own family or whole id) names; undefined — not in the list. */
export function agyModelOf(value: string | null | undefined, models: readonly AgyModel[], provider: string | null = null): AgyModel | undefined {
  if (!value) return undefined;
  const own = models.find((m) => m.id === value && sameProvider(m, provider));
  if (own) return own;
  if (provider) return undefined;
  const s = splitAgyLevel(value);
  return s ? models.find((m) => !m.provider && m.id === s.base && m.efforts.includes(s.level)) : undefined;
}

/** The level in a whole id of agy that names a family of the list (`gemini-4-neon-high` → high); null — none. */
export function agyLevelIn(value: string | null | undefined, models: readonly AgyModel[], provider: string | null = null): AgyEffort | null {
  if (provider) return null;
  const m = agyModelOf(value, models, null);
  return value && m && m.id !== value ? (splitAgyLevel(value)?.level ?? null) : null;
}

/** A model for a person: its name from the list, else the value as it is; nothing chosen — «Как решит Antigravity». */
export function agyModelName(value: string | null | undefined, models: readonly AgyModel[], provider: string | null = null): string {
  if (!value) return AGY_MODEL_UNSET_LABEL;
  return agyModelOf(value, models, provider)?.name ?? value;
}

/** A row of a list where the provider is not said by a group: «DeepSeek V4.1 Flash · Ollama». */
export function agyModelLabel(m: AgyModel): string {
  return m.provider ? `${m.name} · ${m.provider_name ?? m.provider}` : m.name;
}

/** The levels of a family, for the slider and the menu. */
export interface AgyLevels {
  /** shallow → deep */
  levels: readonly AgyEffort[];
  /** the family has no levels to choose (`gpt-oss-120b-medium`, an orchestrator) */
  noEffort: boolean;
  /** its own level, when none is chosen; null — not said */
  fallback: AgyEffort | null;
}

/**
 * The levels of the model `value` of `provider` names (nothing chosen — agy's default model, `def`): its own; a model
 * the list does not hold, or the list not read yet — every level of agy.
 */
export function agyLevels(value: string | null | undefined, models: readonly AgyModel[], def?: AgyModelsResponse['default'], provider: string | null = null): AgyLevels {
  const m = agyModelOf(value ?? (provider ? undefined : def?.model), models, provider);
  if (!m) return { levels: AGY_EFFORTS, noEffort: false, fallback: value ? null : (def?.effort ?? null) };
  const levels = AGY_EFFORTS.filter((l) => m.efforts.includes(l));
  const own = m.default_effort && levels.includes(m.default_effort) ? m.default_effort : null;
  return { levels, noEffort: levels.length === 0, fallback: own };
}

/**
 * The level a turn takes for the choice `chosen`: itself while the family has it; one it lacks — the deepest below it,
 * else its own (as the server's `agyEffortFor`: Flash has no xhigh); null — nothing chosen, or the family has no levels.
 */
export function agyEffortShown(chosen: AgyEffort | null | undefined, l: AgyLevels): AgyEffort | null {
  if (!chosen || l.noEffort) return null;
  if (l.levels.includes(chosen)) return chosen;
  const below = l.levels.filter((e) => AGY_EFFORTS.indexOf(e) < AGY_EFFORTS.indexOf(chosen));
  return below.length ? below[below.length - 1] : l.fallback;
}

/** The chosen level is not one of the family's: the slider shows another — the hint says why. */
export function agyEffortLacking(chosen: AgyEffort | null | undefined, l: AgyLevels): boolean {
  return !!chosen && !l.noEffort && !l.levels.includes(chosen);
}

/** The steps of the slider: each level by its name. */
export function agyEffortSteps(levels: readonly AgyEffort[]): Array<{ value: AgyEffort; label: string }> {
  return levels.map((value) => ({ value, label: AGY_EFFORT_LABEL[value] }));
}

/** The groups of agy's own quota in the list's order («Gemini», «Claude и GPT»), excluding QED providers. */
export function agyModelGroupsOf(models: readonly AgyModel[]): Array<{ name: string | null; models: AgyModel[] }> {
  const out: Array<{ name: string | null; models: AgyModel[] }> = [];
  for (const m of models) {
    if (m.provider) continue;
    const name = m.group ?? null;
    let g = out.find((x) => x.name === name);
    if (!g) out.push((g = { name, models: [] }));
    g.models.push(m);
  }
  // one group only: no label (as Codex's list without providers)
  if (out.length === 1) out[0].name = null;
  return out;
}

/** The QED providers of the list in its order, with their models: the provider groups of the menus (T-303). */
export function agyProviderGroups(models: readonly AgyModel[]): Array<{ id: string; name: string; models: AgyModel[] }> {
  const out: Array<{ id: string; name: string; models: AgyModel[] }> = [];
  for (const m of models) {
    if (!m.provider) continue;
    let g = out.find((x) => x.id === m.provider);
    if (!g) out.push((g = { id: m.provider, name: m.provider_name ?? m.provider, models: [] }));
    g.models.push(m);
  }
  return out;
}

/**
 * Families out of whole ids alone (`HelperInfo.models` of the second opinion while the list of GET /api/agy/models is not
 * read): the ids of two levels or more of one base are a family named by its id, its own level the first one; a line
 * alone stays whole, as the server's `parseAgyModelList`.
 */
export function agyFamiliesOfIds(ids: readonly string[]): AgyModel[] {
  const out: AgyModel[] = [];
  const bases = new Map<string, string[]>();
  for (const id of ids) {
    const s = splitAgyLevel(id);
    if (s) bases.set(s.base, [...(bases.get(s.base) ?? []), id]);
  }
  const seen = new Set<string>();
  for (const id of ids) {
    const s = splitAgyLevel(id);
    const group = /gemini/i.test(id) ? 'Gemini' : /claude|gpt/i.test(id) ? 'Claude и GPT' : undefined;
    const g = s ? bases.get(s.base)! : [];
    if (!s || g.length < 2) {
      out.push({ id, name: id, efforts: [], ...(group ? { group } : {}) });
      continue;
    }
    if (seen.has(s.base)) continue;
    seen.add(s.base);
    const efforts = AGY_EFFORTS.filter((e) => g.some((x) => splitAgyLevel(x)?.level === e));
    out.push({ id: s.base, name: s.base, efforts, default_effort: s.level, ...(group ? { group } : {}) });
  }
  return out;
}

/** The key of an Antigravity profile in a select: `p:<id>`. */
export const agyProfileKey = (id: string): string => `p:${id}`;

/** The key of a choice in a select: the family id of agy's own; «<provider> <id>» of a provider's (no space in either). */
export function agyPickKey(id: string, provider: string | null | undefined): string {
  return provider ? `${provider} ${id}` : id;
}

/** Parse a select value from `agyModelGroups`: profile id, provider model, or family id (null = agy's own). */
export function parseAgyPick(key: string): { model: string | null; provider: string | null; profile?: string } {
  if (!key) return { model: null, provider: null };
  if (key.startsWith('p:') && key.length > 2) return { model: null, provider: null, profile: key.slice(2) };
  const i = key.indexOf(' ');
  return i > 0 ? { model: key.slice(i + 1), provider: key.slice(0, i) } : { model: key, provider: null };
}

/** The settings' select: Antigravity profiles (if any), agy's quota groups, then a group per QED provider (T-303). */
export function agyModelGroups(models: readonly AgyModel[], profiles: readonly ModelProfile[] = []): PickGroup[] {
  const profs = profiles.filter((p) => profileAgent(p) === 'antigravity');
  const own = agyModelGroupsOf(models);
  const prov = agyProviderGroups(models);
  const out: PickGroup[] = [];
  if (profs.length) out.push({ label: 'Профили', options: profs.map((p) => ({ key: agyProfileKey(p.id), label: p.name })) });
  for (const g of own) {
    out.push({ label: g.name ?? (profs.length || prov.length ? 'Antigravity' : null), options: g.models.map((m) => ({ key: m.id, label: m.name })) });
  }
  for (const g of prov) {
    out.push({ label: g.name, options: g.models.map((m) => ({ key: agyPickKey(m.id, m.provider), label: agyModelLabel(m) })) });
  }
  return out;
}

/** Why there is no list of agy's own to choose from, as a line; null — there is one (an old copy with a problem still is). */
export function agyModelsProblem(r: AgyModelsResponse | null): string | null {
  return r?.problem && !r.models.some((m) => !m.provider) ? sentence(AGY_MODELS_PROBLEM_LABEL[r.problem] ?? AGY_MODELS_PROBLEM_LABEL.failed) : null;
}

/** The chosen model is not in the list (the list is read): the line that says so; null — it is, or nothing chosen. */
export function agyModelGone(value: string | null | undefined, models: readonly AgyModel[], provider: string | null = null): string | null {
  if (!value || !models.length || agyModelOf(value, models, provider)) return null;
  // agy's own list not read (only QED providers'): nothing to say of an agy model
  if (!provider && !models.some((m) => !m.provider)) return null;
  return provider ? 'Этой модели провайдера нет среди доступных Antigravity → выбери другую.' : 'Этой модели нет в списке Antigravity → выбери другую.';
}

/**
 * The family and the level a choice shows: a whole id of agy (an older choice) reads as its family and its level unless
 * a level is chosen apart.
 */
export function agyChoice(
  value: string | null | undefined,
  effort: AgyEffort | null | undefined,
  models: readonly AgyModel[],
  provider: string | null = null,
): { model: string | null; effort: AgyEffort | null } {
  const m = agyModelOf(value, models, provider);
  if (!value || !m) return { model: value ?? null, effort: effort ?? null };
  return { model: m.id, effort: effort ?? agyLevelIn(value, models, provider) };
}
