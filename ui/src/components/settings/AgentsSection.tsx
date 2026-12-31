/** Settings rows for main/launch agents, Claude Code sessions and Codex sessions (ui/design/settings.md). */
import {
  AGENT_KINDS,
  CODEX_EFFORTS,
  LAUNCH_AGENT_SETTINGS,
  isAgentKind,
  profileAgent,
  profileCodexEffort,
  type AgentKind,
  type CodexEffort,
  type CodexModel,
  type CodexModelsResponse,
  type ModelProfile,
  type ModelsResponse,
  type Provider,
  type SettingsResponse,
} from '@shared/api';
import { AGENT_LABEL, CODEX_EFFORT_LABEL, LAUNCH_AGENT_LABEL, MODEL_UNSET_LABEL } from '@shared/labels';
import { IcHarness } from '../../icons2';
import { installedSessionAgents, mainAgentOf } from '../../lib/agent';
import {
  CODEX_MODEL_UNSET_LABEL,
  codexEffortLacking,
  codexEffortShown,
  codexEffortSteps,
  codexLevels,
  codexModelGone,
  codexModelGroups,
  codexModelLabel,
  codexModelOf,
  codexModelsProblem,
  codexPickKey,
  codexProfileKey,
} from '../../lib/codex';
import { pickGroups, pickKey, pickLevels, pickName } from '../../lib/modelchoice';
import {
  OLD_SERVER,
  chatPick,
  noChatAgent,
  noChatModel,
  setChatAgent,
  setChatEffort,
  setChatPick,
  setCodexEffort,
  setCodexModel,
  setLaunchAgent,
} from '../../settings';
import { useStore } from '../../store';
import { ModelSelect } from '../ModelSelect';
import { StepSlider } from '../StepSlider';
import { EFFORT_STEPS, NO_EFFORT, SettingRow, modelsProblem, pickGone, saveError } from './primitives';

export function AgentLaunchRows() {
  return (
    <>
      <AgentSetting />
      <LaunchAgentSettings />
    </>
  );
}

/** What «Основной агент» draws (T-229): the store in the app, local state in the showcase. */
export interface AgentRowProps {
  /** null — not known yet (the settings are not read, or a server from before Codex) */
  value: AgentKind | null;
  /** why it cannot be changed or was not saved, as a line; null — nothing */
  problem: string | null;
  onChange: (agent: AgentKind) => void;
}

/** «Агенты и модели» → «Основной агент» (T-229, T-249). */
export function AgentRow({ value, problem, onChange }: AgentRowProps) {
  return (
    <SettingRow label="Основной агент" rowKey="mainAgent" hint={problem ? <span className="set-err">{problem}</span> : undefined}>
      <div className="seg seg-agents" role="radiogroup" aria-label="Основной агент">
        {AGENT_KINDS.map((a) => (
          <button key={a} role="radio" aria-checked={value === a} className={value === a ? 'on' : ''} disabled={value === null} onClick={() => onChange(a)}>
            <IcHarness agent={a} size={14} />
            <span>{AGENT_LABEL[a]}</span>
          </button>
        ))}
      </div>
    </SettingRow>
  );
}

function AgentSetting() {
  const settings = useStore((s) => s.settings);
  const error = useStore((s) => s.settingsError);
  const refused = saveError(
    useStore((s) => s.settingsSaveError),
    ['chat_agent'],
  );
  const old = !!settings && noChatAgent(settings);
  return <AgentRow value={settings && !old ? settings.settings.chat_agent : null} problem={error ?? (old ? OLD_SERVER : refused)} onChange={setChatAgent} />;
}

function LaunchAgentSettings() {
  const response = useStore((s) => s.settings);
  const error = useStore((s) => s.settingsError);
  const refused = useStore((s) => s.settingsSaveError);
  if (!Array.isArray(response?.session_agents)) return null;
  const groups = [{ label: null, options: installedSessionAgents(response).map((a) => ({ key: a, label: AGENT_LABEL[a] })) }];
  const inherit = `Основной · ${AGENT_LABEL[mainAgentOf(response)]}`;
  return LAUNCH_AGENT_SETTINGS.map((key) => {
    const label = LAUNCH_AGENT_LABEL[key];
    const choice = response.settings[key];
    const problem = error ?? saveError(refused, [key]);
    return (
      <SettingRow key={key} label={label} rowKey={key} hint={problem && <span className="set-err">{problem}</span>}>
        <ModelSelect
          label={`Агент · ${label}`}
          value={choice ?? ''}
          groups={groups}
          shown={isAgentKind(choice) ? `${AGENT_LABEL[choice]} · недоступен` : 'Неизвестный агент'}
          unset={inherit}
          onChange={(value) => setLaunchAgent(key, isAgentKind(value) ? value : null)}
          disabled={!!error}
        />
      </SettingRow>
    );
  });
}

export interface ChatModelRowProps {
  settings: SettingsResponse | null;
  problem: string | null;
  models: ModelsResponse | null;
  modelsError: string | null;
  profiles: readonly ModelProfile[] | null;
  providers: readonly Provider[] | null;
  onChange: (key: string) => void;
}

export function ChatModelRow({ settings, problem, models, modelsError, profiles, providers, onChange }: ChatModelRowProps) {
  const old = !!settings && noChatModel(settings);
  const ready = settings !== null && !old;
  const list = models?.models ?? [];
  const groups = pickGroups(list, profiles ?? [], providers ?? []);
  const pick = ready ? chatPick(settings) : null;
  const why = old ? OLD_SERVER : (problem ?? pickGone(pick, groups, list, profiles, providers) ?? modelsError ?? modelsProblem(models));
  return (
    <SettingRow label="Модель" rowKey="claudeModel" hint={why ? <span className="set-err">{why}</span> : undefined}>
      <ModelSelect
        value={ready ? pickKey(pick) : null}
        groups={groups}
        shown={pickName(pick, list, profiles ?? undefined, providers ?? undefined)}
        unset={MODEL_UNSET_LABEL}
        onChange={onChange}
        label="Модель сессий"
        disabled={!ready}
      />
    </SettingRow>
  );
}

function ChatModelSetting() {
  const settings = useStore((s) => s.settings);
  const error = useStore((s) => s.settingsError);
  const refused = saveError(
    useStore((s) => s.settingsSaveError),
    ['chat_model', 'chat_profile'],
  );
  const models = useStore((s) => s.models);
  const modelsError = useStore((s) => s.modelsError);
  const profiles = useStore((s) => s.profiles)?.profiles ?? null;
  const providers = useStore((s) => s.providers)?.providers ?? null;
  return <ChatModelRow settings={error ? null : settings} problem={error ?? refused} models={models} modelsError={modelsError} profiles={profiles} providers={providers} onChange={setChatPick} />;
}

/** «Агенты и модели» → «Claude Code»: model and effort of Claude Code sessions. */
export function ClaudeSessions() {
  const settings = useStore((s) => s.settings);
  const error = useStore((s) => s.settingsError);
  const refused = saveError(
    useStore((s) => s.settingsSaveError),
    ['chat_effort'],
  );
  const models = useStore((s) => s.models);
  const modelError = useStore((s) => s.modelsError);
  const profiles = useStore((s) => s.profiles?.profiles);
  const providers = useStore((s) => s.providers?.providers);
  const value = settings ? (settings.settings.chat_effort ?? settings.inherited_effort) : null;
  const problem = error ?? refused;
  const noEffort =
    settings &&
    !noChatModel(settings) &&
    !problem &&
    !modelError &&
    models &&
    !models.problem &&
    pickLevels(chatPick(settings), models.models, profiles, providers).noEffort;
  const hint = problem ? <span className="set-err">{problem}</span> : noEffort ? NO_EFFORT : undefined;
  return (
    <>
      <ChatModelSetting />
      <SettingRow label="Глубина размышлений" hint={hint} rowKey="claudeEffort" wide>
        {!noEffort && <StepSlider steps={EFFORT_STEPS} value={value} onChange={setChatEffort} label="Глубина размышлений" disabled={!settings || !!error} />}
      </SettingRow>
    </>
  );
}

/** What «Агенты и модели» → «Codex» draws from (T-229, T-283): the store in the app, samples in the showcase. */
export interface CodexRowsProps {
  settings: SettingsResponse | null;
  problem: string | null;
  models: CodexModelsResponse | null;
  modelsError: string | null;
  profiles?: readonly ModelProfile[];
  onModel: (value: string) => void;
  onEffort: (level: CodexEffort) => void;
}

export function CodexRows({ settings, problem, models, modelsError, profiles, onModel, onEffort }: CodexRowsProps) {
  const old = !!settings && noChatAgent(settings);
  const ready = settings !== null && !old;
  const list = models?.models ?? [];
  const profile = ready ? (settings.settings.codex_profile ?? null) : null;
  const prof = profile ? profiles?.find((p) => p.id === profile && profileAgent(p) === 'codex') : undefined;
  const value = ready ? settings.settings.codex_model : null;
  const provider = ready ? (settings.settings.codex_provider ?? null) : null;
  const profGone = profile && profiles && !prof ? 'Этого профиля больше нет → выбери другой.' : null;
  const why = old ? OLD_SERVER : (problem ?? profGone ?? codexModelGone(prof ? prof.model : value, list, prof ? (prof.provider ?? null) : provider) ?? modelsError ?? codexModelsProblem(models));
  return (
    <CodexPickRows
      ready={ready}
      value={value}
      provider={provider}
      profile={profile}
      profiles={profiles}
      chosen={ready ? settings.settings.codex_effort : null}
      list={list}
      problem={why}
      onModel={onModel}
      onEffort={onEffort}
      aria={{ model: 'Модель Codex', effort: 'Глубина размышлений Codex' }}
      rowKeys={{ model: 'codexModel', effort: 'codexEffort' }}
    />
  );
}

/** What the two rows of a Codex model and its level draw (T-243, T-283). */
export interface CodexPickProps {
  ready: boolean;
  value: string | null;
  provider: string | null;
  profile?: string | null;
  profiles?: readonly ModelProfile[];
  chosen: CodexEffort | null;
  inherited?: CodexEffort | null;
  list: readonly CodexModel[];
  problem: string | null;
  onModel: (key: string) => void;
  onEffort: (level: CodexEffort) => void;
  aria: { model: string; effort: string };
  rowKeys?: { model?: string; effort?: string };
}

export function CodexPickRows({ ready, value, provider, profile = null, profiles, chosen, inherited = null, list, problem, onModel, onEffort, aria, rowKeys }: CodexPickProps) {
  const prof = profile ? profiles?.find((p) => p.id === profile && profileAgent(p) === 'codex') : undefined;
  const effModel = prof ? prof.model : value;
  const effProvider = prof ? (prof.provider ?? null) : provider;
  const profLevel = prof?.level ? profileCodexEffort(prof.level) : null;
  const levels = codexLevels(effModel, list, effProvider);
  const wanted = chosen ?? profLevel ?? inherited;
  const effort = codexEffortShown(wanted, levels);
  const entry = effModel ? codexModelOf(effModel, list, effProvider) : undefined;
  const shown = profile ? (prof?.name ?? (profiles ? 'Профиля больше нет' : 'Профиль')) : !value ? CODEX_MODEL_UNSET_LABEL : entry ? codexModelLabel(entry) : value;
  const selectValue = ready ? (profile ? codexProfileKey(profile) : value ? codexPickKey(value, provider) : '') : null;
  const noEffort = ready && !problem && levels.noEffort;
  const effortHint = noEffort
    ? NO_EFFORT
    : wanted && codexEffortLacking(wanted, levels)
      ? `Нет «${CODEX_EFFORT_LABEL[wanted]}» — ${effort ? `будет «${CODEX_EFFORT_LABEL[effort]}»` : 'Codex выберет сам'}`
      : undefined;
  return (
    <>
      <SettingRow label="Модель" rowKey={rowKeys?.model} hint={problem ? <span className="set-err">{problem}</span> : undefined}>
        <ModelSelect value={selectValue} groups={codexModelGroups(list, profiles)} shown={shown} unset={CODEX_MODEL_UNSET_LABEL} onChange={onModel} label={aria.model} disabled={!ready} />
      </SettingRow>
      <SettingRow label="Глубина размышлений" rowKey={rowKeys?.effort} hint={effortHint} wide>
        {!noEffort && <StepSlider steps={codexEffortSteps(levels.noEffort ? CODEX_EFFORTS : levels.levels)} value={effort} onChange={onEffort} label={aria.effort} disabled={!ready || levels.noEffort} />}
      </SettingRow>
    </>
  );
}

export function CodexSessions() {
  const settings = useStore((s) => s.settings);
  const error = useStore((s) => s.settingsError);
  const refused = saveError(
    useStore((s) => s.settingsSaveError),
    ['codex_model', 'codex_profile', 'codex_effort', 'codex_provider'],
  );
  const models = useStore((s) => s.codexModels);
  const modelsError = useStore((s) => s.codexModelsError);
  const profiles = useStore((s) => s.profiles)?.profiles;
  return <CodexRows settings={error ? null : settings} problem={error ?? refused} models={models} modelsError={modelsError} profiles={profiles} onModel={setCodexModel} onEffort={setCodexEffort} />;
}
