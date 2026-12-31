/**
 * «Сессии» → «Antigravity» (T-251, ui/design/antigravity-models.md): the model and the level new Antigravity
 * conversations take — agy's own list (GET /api/agy/models) as families with «Как решит Antigravity» (nothing chosen:
 * agy's default, «Gemini 4 Neon · высокая» on 22.11), the slider over the chosen family's levels. `AgyPickRows` is the
 * pair of rows any setting of an Antigravity model draws (the sessions; «Названия и связи задач» on Antigravity, T-253).
 */
import { useEffect } from 'react';
import { AGY_EFFORTS, isAgyEffort, profileAgent, type AgyEffort, type AgyModel, type AgyModelsResponse, type ModelProfile, type SettingsResponse } from '@shared/api';
import { AGY_EFFORT_LABEL } from '@shared/labels';
import {
  AGY_MODEL_UNSET_LABEL,
  agyChoice,
  agyEffortLacking,
  agyEffortShown,
  agyEffortSteps,
  agyLevels,
  agyModelGone,
  agyModelGroups,
  agyModelLabel,
  agyModelOf,
  agyModelsProblem,
  agyPickKey,
  agyProfileKey,
} from '../lib/agy';
import { loadProfiles } from '../profiles';
import { AGY_OLD_SERVER, loadAgyModels, noAgyModel, setAgyEffort, setAgyModel } from '../settings';
import { useStore, type UiState } from '../store';
import { ModelSelect } from './ModelSelect';
import { SettingRow } from './settings/primitives';
import { StepSlider } from './StepSlider';

/** What the two rows of an Antigravity model and its level draw (T-251, T-283). */
export interface AgyPickProps {
  /** false — the values are not known yet (the settings not read, an older server): the controls wait */
  ready: boolean;
  /** the family's id (a whole id of agy reads as its family and level); null — nothing chosen («Как решит Antigravity») */
  value: string | null;
  /** its QED provider (T-303); null — Antigravity's own */
  provider?: string | null;
  /** a profile id for Antigravity (T-283); null — plain model */
  profile?: string | null;
  /** all profiles (Antigravity profiles are filtered inside); undefined — not read yet */
  profiles?: readonly ModelProfile[];
  /** the chosen level; null — none */
  chosen: AgyEffort | null;
  /** the level the run takes while none is chosen, when it is not the family's own (config.yaml's of linking); null — the family's */
  inherited?: AgyEffort | null;
  list: readonly AgyModel[];
  /** agy's own default (`AgyModelsResponse.default`): the levels of «Как решит Antigravity» */
  def?: AgyModelsResponse['default'];
  /** the line of the model's row: why it cannot be chosen or was not saved; null — none */
  problem: string | null;
  /** the family's id or `p:<profile>`; '' — nothing chosen */
  onModel: (key: string) => void;
  onEffort: (level: AgyEffort) => void;
  /** what a screen reader hears of the two controls */
  aria: { model: string; effort: string };
  /** optional `data-row` keys for live search jumps */
  rowKeys?: { model?: string; effort?: string };
}

/**
 * The model and the level of Antigravity: profiles and agy's families with «Как решит Antigravity», a group per quota
 * group; the slider over the chosen family's levels (nothing chosen — agy's default family's). A level the family lacks
 * shows as the one a turn takes (the deepest below it); a family without levels shows only the reason.
 */
export function AgyPickRows({ ready, value, provider = null, profile = null, profiles, chosen, inherited = null, list, def, problem, onModel, onEffort, aria, rowKeys }: AgyPickProps) {
  const prof = profile ? profiles?.find((p) => p.id === profile && profileAgent(p) === 'antigravity') : undefined;
  const effectiveModel = prof ? prof.model : value;
  const effProvider = prof ? (prof.provider ?? null) : provider;
  const profLevel = prof?.level && isAgyEffort(prof.level) ? prof.level : null;
  // an older choice — a whole id of agy (`gemini-4-neon-high`) — reads as its family and its level
  const pick = agyChoice(effectiveModel, chosen, list, effProvider);
  const levels = agyLevels(pick.model, list, def, effProvider);
  const wanted = pick.effort ?? profLevel ?? inherited;
  const effort = agyEffortShown(wanted, levels);
  const entry = agyModelOf(pick.model, list, effProvider);
  const shown = profile ? (prof?.name ?? (profiles ? 'Профиля больше нет' : 'Профиль')) : !pick.model ? AGY_MODEL_UNSET_LABEL : entry ? agyModelLabel(entry) : pick.model;
  const selectValue = ready ? (profile ? agyProfileKey(profile) : pick.model ? agyPickKey(pick.model, provider) : '') : null;
  const modelHint = problem ? <span className="set-err">{problem}</span> : undefined;
  const noEffort = ready && !problem && levels.noEffort;
  const effortHint = noEffort
    ? 'У модели нет глубины'
    : wanted && agyEffortLacking(wanted, levels)
      ? `Нет «${AGY_EFFORT_LABEL[wanted]}» — ${effort ? `будет «${AGY_EFFORT_LABEL[effort]}»` : 'Antigravity выберет сам'}`
      : undefined;
  return (
    <>
      <SettingRow label="Модель" rowKey={rowKeys?.model} hint={modelHint}>
        <ModelSelect value={selectValue} groups={agyModelGroups(list, profiles)} shown={shown} unset={AGY_MODEL_UNSET_LABEL} onChange={onModel} label={aria.model} disabled={!ready} />
      </SettingRow>
      <SettingRow label="Глубина размышлений" rowKey={rowKeys?.effort} hint={effortHint} wide>
        {!noEffort && <StepSlider steps={agyEffortSteps(levels.noEffort ? AGY_EFFORTS.slice(0, 4) : levels.levels)} value={effort} onChange={onEffort} label={aria.effort} disabled={!ready || levels.noEffort} />}
      </SettingRow>
    </>
  );
}

/** What «Сессии» → «Antigravity» draws from (T-251): the store in the app, samples in the showcase. */
export interface AgyRowsProps {
  settings: SettingsResponse | null;
  /** why the settings cannot be shown or the last save of these rows was refused, as a line; null — nothing */
  problem: string | null;
  models: AgyModelsResponse | null;
  /** why agy's list could not be asked for (an old server — one line, not an error box) */
  modelsError: string | null;
  profiles?: readonly ModelProfile[];
  onModel: (key: string) => void;
  onEffort: (level: AgyEffort) => void;
}

/**
 * «Сессии» → «Antigravity»: the model and the level new Antigravity conversations take. Shown whichever agent is the main
 * one, as Codex's rows: the window does not jump when the agent is switched, and a conversation on agy goes on with them.
 */
export function AgyRows({ settings, problem, models, modelsError, profiles, onModel, onEffort }: AgyRowsProps) {
  const old = !!settings && noAgyModel(settings);
  const ready = settings !== null && !old;
  const list = models?.models ?? [];
  const profile = ready ? (settings.settings.agy_profile ?? null) : null;
  const prof = profile ? profiles?.find((p) => p.id === profile && profileAgent(p) === 'antigravity') : undefined;
  const value = ready ? settings.settings.agy_model : null;
  const provider = ready ? (settings.settings.agy_provider ?? null) : null;
  const profGone = profile && profiles && !prof ? 'Этого профиля больше нет → выбери другой.' : null;
  const why = old ? AGY_OLD_SERVER : (problem ?? profGone ?? agyModelGone(prof ? prof.model : value, list, prof ? (prof.provider ?? null) : provider) ?? modelsError ?? agyModelsProblem(models));
  return (
    <AgyPickRows
      ready={ready}
      value={value}
      provider={provider}
      profile={profile}
      profiles={profiles}
      chosen={ready ? settings.settings.agy_effort : null}
      list={list}
      def={models?.default}
      problem={why}
      onModel={onModel}
      onEffort={onEffort}
      aria={{ model: 'Модель Antigravity', effort: 'Глубина размышлений Antigravity' }}
      rowKeys={{ model: 'agyModel', effort: 'agyEffort' }}
    />
  );
}

/** The refused save of one of `keys`, as a line for its row (as Settings.tsx's); null — none. */
function saveError(e: UiState['settingsSaveError'], keys: string[]): string | null {
  return e && e.keys.some((k) => keys.includes(k)) ? `Не сохранено: ${e.message}` : null;
}

/** The section of the app: the store's settings and list (asked when the section opens: a login may have changed it). */
export function AgySessions() {
  useEffect(() => {
    void loadAgyModels();
    void loadProfiles();
  }, []);
  const settings = useStore((s) => s.settings);
  const error = useStore((s) => s.settingsError);
  const refused = saveError(
    useStore((s) => s.settingsSaveError),
    ['agy_model', 'agy_profile', 'agy_effort', 'agy_provider'],
  );
  const models = useStore((s) => s.agyModels);
  const modelsError = useStore((s) => s.agyModelsError);
  const profiles = useStore((s) => s.profiles)?.profiles;
  return <AgyRows settings={error ? null : settings} problem={error ?? refused} models={models} modelsError={modelsError} profiles={profiles} onModel={setAgyModel} onEffort={setAgyEffort} />;
}
