/** Settings rows for «Названия и связи задач» inside «Агенты и модели» (ui/design/settings.md). */
import { useEffect } from 'react';
import {
  AGENT_KINDS,
  EFFORT_LEVELS,
  isAgentKind,
  isAgyEffort,
  isCodexEffort,
  profileAgent,
  profileCodexEffort,
  type AgentKind,
  type AgyEffort,
  type AgyModelsResponse,
  type CodexEffort,
  type CodexModelsResponse,
  type EffortLevel,
  type ModelProfile,
  type ModelsResponse,
  type Provider,
  type SettingsResponse,
} from '@shared/api';
import { AGENT_LABEL, AGY_EFFORT_LABEL, CODEX_EFFORT_LABEL, EFFORT_LABEL, LINK_AGENT_LABEL } from '@shared/labels';
import { mainAgentOf } from '../../lib/agent';
import {
  AGY_MODEL_UNSET_LABEL,
  agyChoice,
  agyEffortShown,
  agyLevels,
  agyModelGone,
  agyModelLabel,
  agyModelOf,
  agyModelsProblem,
} from '../../lib/agy';
import {
  CODEX_MODEL_UNSET_LABEL,
  codexEffortShown,
  codexLevels,
  codexModelGone,
  codexModelLabel,
  codexModelOf,
  codexModelsProblem,
} from '../../lib/codex';
import { pickEffort, pickGroups, pickKey, pickLevels, pickName, type PickGroup } from '../../lib/modelchoice';
import {
  OLD_SERVER,
  linkAgentShown,
  linkPick,
  loadAgyModels,
  noLinkAgent,
  noLinkProfile,
  oldServer,
  setLinkAgent,
  setLinkAgyEffort,
  setLinkAgyModel,
  setLinkCodexEffort,
  setLinkCodexModel,
  setLinkEffort,
  setLinkPick,
} from '../../settings';
import { useStore } from '../../store';
import { AgyPickRows } from '../AgySettings';
import { ModelSelect } from '../ModelSelect';
import { StepSlider } from '../StepSlider';
import { CodexPickRows } from './AgentsSection';
import { NO_EFFORT, SettingRow, effortSteps, modelsProblem, pickGone, saveError } from './primitives';

export interface LinkAiProps {
  settings: SettingsResponse | null;
  settingsError: string | null;
  saveError?: string | null;
  models: ModelsResponse | null;
  modelsError: string | null;
  profiles?: readonly ModelProfile[] | null;
  providers?: readonly Provider[] | null;
  onModel: (key: string) => void;
  onEffort: (level: EffortLevel) => void;
}

export function LinkAiRows({ settings, settingsError, saveError: refused = null, models, modelsError, profiles = null, providers = null, onModel, onEffort }: LinkAiProps) {
  const old = !!settings && oldServer(settings);
  const ready = settings !== null && !settingsError && !old;
  const list = models?.models ?? [];
  const own = ready && !noLinkProfile(settings);
  const groups = pickGroups(list, own ? (profiles ?? []) : [], own ? (providers ?? []) : []);
  const pick = ready ? linkPick(settings) : null;
  const levels = pickLevels(pick, list, profiles ?? undefined, providers ?? undefined);
  const effort = ready ? pickEffort(settings.settings.link_effort, levels, settings.link_inherited?.effort ?? settings.inherited_effort) : null;

  const problem = old ? OLD_SERVER : (settingsError ?? refused ?? pickGone(pick, groups, list, profiles, providers) ?? modelsError ?? modelsProblem(models));
  const modelHint = problem ? <span className="set-err">{problem}</span> : undefined;
  const noEffort = ready && !problem && !!models && levels.noEffort;
  const effortHint = noEffort ? NO_EFFORT : undefined;
  return (
    <>
      <SettingRow label="Модель" rowKey="linkModel" hint={modelHint}>
        <ModelSelect value={pick ? pickKey(pick) : null} groups={groups} shown={pickName(pick, list, profiles ?? undefined, providers ?? undefined)} onChange={onModel} label="Модель для названий и связей" disabled={!ready || !groups.length} />
      </SettingRow>
      <SettingRow label="Глубина размышлений" rowKey="linkEffort" hint={effortHint} wide>
        {!noEffort && <StepSlider steps={effortSteps(levels.levels.length ? levels.levels : EFFORT_LEVELS)} value={effort} onChange={onEffort} label="Глубина размышлений для названий и связей" disabled={!ready || levels.noEffort} />}
      </SettingRow>
    </>
  );
}

const LINK_AGENT_GROUPS: readonly PickGroup[] = [{ label: null, options: AGENT_KINDS.map((a) => ({ key: a, label: LINK_AGENT_LABEL[a] })) }];

export interface LinkAgentProps extends LinkAiProps {
  codexModels: CodexModelsResponse | null;
  codexModelsError: string | null;
  agyModels?: AgyModelsResponse | null;
  agyModelsError?: string | null;
  agentSaveError?: string | null;
  onAgent: (agent: AgentKind | null) => void;
  onCodexModel: (key: string) => void;
  onCodexEffort: (level: CodexEffort) => void;
  onAgyModel?: (key: string) => void;
  onAgyEffort?: (level: AgyEffort) => void;
}

export function LinkAgentRows(p: LinkAgentProps) {
  const { settings, settingsError, agentSaveError = null } = p;
  const old = !!settings && (oldServer(settings) || noLinkAgent(settings));
  const ready = settings !== null && !settingsError && !old;
  const agent = ready ? linkAgentShown(settings) : 'claude';
  const value = ready ? settings.settings.link_agent : undefined;
  const problem = old ? OLD_SERVER : agentSaveError;
  const main = ready ? `Основной · ${AGENT_LABEL[mainAgentOf(settings)]}` : LINK_AGENT_LABEL.main;
  return (
    <>
      <SettingRow label="Агент" rowKey="linkAgent" hint={problem ? <span className="set-err">{problem}</span> : undefined}>
        <ModelSelect
          value={ready ? (value ?? '') : null}
          groups={LINK_AGENT_GROUPS}
          shown={LINK_AGENT_LABEL.main}
          unset={main}
          onChange={(key) => p.onAgent(isAgentKind(key) ? key : null)}
          label="Кто называет задачи и чаты и ищет связи"
          disabled={!ready}
        />
      </SettingRow>
      {agent === 'codex' && ready ? <LinkCodexRows {...p} /> : agent === 'antigravity' && ready ? <LinkAgyRows {...p} /> : <LinkAiRows {...p} />}
    </>
  );
}

function LinkCodexRows({ settings, agentSaveError = null, codexModels, codexModelsError, profiles = null, onCodexModel, onCodexEffort }: LinkAgentProps) {
  const list = (codexModels?.models ?? []).filter((m) => !m.provider);
  const s = settings!.settings;
  const codexProfiles = profiles ? profiles.filter((p) => profileAgent(p) === 'codex' && !p.provider) : undefined;
  const profile = s.link_codex_profile ?? null;
  const prof = profile ? codexProfiles?.find((p) => p.id === profile) : undefined;
  const value = s.link_codex_model ?? null;
  const inherited = settings!.link_inherited?.effort;
  const profGone = profile && codexProfiles && !prof ? 'Этого профиля больше нет → выбери другой.' : null;
  const problem = agentSaveError ?? profGone ?? codexModelGone(prof ? prof.model : value, list) ?? codexModelsError ?? codexModelsProblem(codexModels);
  return (
    <CodexPickRows
      ready
      value={value}
      provider={null}
      profile={profile}
      profiles={codexProfiles}
      chosen={s.link_codex_effort ?? null}
      inherited={isCodexEffort(inherited) ? inherited : null}
      list={list}
      problem={problem}
      onModel={onCodexModel}
      onEffort={onCodexEffort}
      aria={{ model: 'Модель Codex для названий и связей', effort: 'Глубина размышлений Codex для названий и связей' }}
      rowKeys={{ model: 'linkModel', effort: 'linkEffort' }}
    />
  );
}

function LinkAgyRows({ settings, agentSaveError = null, agyModels = null, agyModelsError = null, profiles = null, onAgyModel, onAgyEffort }: LinkAgentProps) {
  const s = settings!.settings;
  const list = (agyModels?.models ?? []).filter((m) => !m.provider);
  const agyProfiles = profiles ? profiles.filter((p) => profileAgent(p) === 'antigravity' && !p.provider) : undefined;
  const profile = s.link_agy_profile ?? null;
  const prof = profile ? agyProfiles?.find((p) => p.id === profile) : undefined;
  const inherited = settings!.link_inherited?.effort;
  const profGone = profile && agyProfiles && !prof ? 'Этого профиля больше нет → выбери другой.' : null;
  const problem = agentSaveError ?? profGone ?? agyModelGone(prof ? prof.model : s.link_agy_model, list) ?? agyModelsError ?? agyModelsProblem(agyModels);
  return (
    <AgyPickRows
      ready
      value={s.link_agy_model ?? null}
      provider={null}
      profile={profile}
      profiles={agyProfiles}
      chosen={s.link_agy_effort ?? null}
      inherited={isAgyEffort(inherited) ? inherited : null}
      list={list}
      def={agyModels?.default}
      problem={problem}
      onModel={onAgyModel ?? (() => undefined)}
      onEffort={onAgyEffort ?? (() => undefined)}
      aria={{ model: 'Модель Antigravity для названий и связей', effort: 'Глубина размышлений Antigravity для названий и связей' }}
      rowKeys={{ model: 'linkModel', effort: 'linkEffort' }}
    />
  );
}

export function LinkAi() {
  const settings = useStore((s) => s.settings);
  const settingsError = useStore((s) => s.settingsError);
  const saveErrorRaw = useStore((s) => s.settingsSaveError);
  const refused = saveError(saveErrorRaw, ['link_model', 'link_profile', 'link_effort']);
  const agentRefused = saveError(saveErrorRaw, ['link_agent', 'link_codex_model', 'link_codex_profile', 'link_codex_effort', 'link_agy_model', 'link_agy_profile', 'link_agy_effort']);
  const models = useStore((s) => s.models);
  const modelsError = useStore((s) => s.modelsError);
  const codexModels = useStore((s) => s.codexModels);
  const codexModelsError = useStore((s) => s.codexModelsError);
  const agyModels = useStore((s) => s.agyModels);
  const agyModelsError = useStore((s) => s.agyModelsError);
  const profiles = useStore((s) => s.profiles)?.profiles ?? null;
  const providers = useStore((s) => s.providers)?.providers ?? null;
  const onAgy = !!settings && !noLinkAgent(settings) && linkAgentShown(settings) === 'antigravity';
  useEffect(() => {
    if (onAgy) void loadAgyModels();
  }, [onAgy]);
  return (
    <LinkAgentRows
      settings={settings}
      settingsError={settingsError}
      saveError={refused}
      agentSaveError={agentRefused}
      models={models}
      modelsError={modelsError}
      codexModels={codexModels}
      codexModelsError={codexModelsError}
      agyModels={agyModels}
      agyModelsError={agyModelsError}
      profiles={profiles}
      providers={providers}
      onModel={setLinkPick}
      onEffort={setLinkEffort}
      onAgent={setLinkAgent}
      onCodexModel={setLinkCodexModel}
      onCodexEffort={setLinkCodexEffort}
      onAgyModel={setLinkAgyModel}
      onAgyEffort={setLinkAgyEffort}
    />
  );
}

export function linkSummary(
  settings: SettingsResponse | null,
  models: ModelsResponse | null,
  codexModels: CodexModelsResponse | null,
  agyModels: AgyModelsResponse | null,
  profiles: readonly ModelProfile[] | undefined,
  providers: readonly Provider[] | undefined,
): { model: string; effort: string } {
  if (!settings || oldServer(settings)) return { model: '', effort: '' };
  const agent = noLinkAgent(settings) ? 'claude' : linkAgentShown(settings);
  const s = settings.settings;
  const inheritedEffort = settings.link_inherited?.effort ?? null;
  if (agent === 'codex') {
    const list = (codexModels?.models ?? []).filter((m) => !m.provider);
    const profile = s.link_codex_profile ?? null;
    const prof = profile ? profiles?.find((p) => p.id === profile && profileAgent(p) === 'codex' && !p.provider) : undefined;
    const effModel = prof ? prof.model : (s.link_codex_model ?? null);
    const entry = effModel ? codexModelOf(effModel, list) : undefined;
    const model = profile ? (prof?.name ?? 'Профиль') : !effModel ? CODEX_MODEL_UNSET_LABEL : entry ? codexModelLabel(entry) : effModel;
    const levels = codexLevels(effModel, list);
    const profLevel = prof?.level ? profileCodexEffort(prof.level) : null;
    const inh = isCodexEffort(inheritedEffort) ? inheritedEffort : null;
    const shown = codexEffortShown(s.link_codex_effort ?? profLevel ?? inh, levels);
    return { model, effort: levels.noEffort || !shown ? '' : CODEX_EFFORT_LABEL[shown] };
  }
  if (agent === 'antigravity') {
    const list = (agyModels?.models ?? []).filter((m) => !m.provider);
    const profile = s.link_agy_profile ?? null;
    const prof = profile ? profiles?.find((p) => p.id === profile && profileAgent(p) === 'antigravity' && !p.provider) : undefined;
    const effModel = prof ? prof.model : (s.link_agy_model ?? null);
    const pick = agyChoice(effModel, s.link_agy_effort ?? null, list);
    const entry = agyModelOf(pick.model, list);
    const model = profile ? (prof?.name ?? 'Профиль') : !pick.model ? AGY_MODEL_UNSET_LABEL : entry ? agyModelLabel(entry) : pick.model;
    const levels = agyLevels(pick.model, list, agyModels?.default);
    const profLevel = prof?.level && isAgyEffort(prof.level) ? prof.level : null;
    const inh = isAgyEffort(inheritedEffort) ? inheritedEffort : null;
    const shown = agyEffortShown(pick.effort ?? profLevel ?? inh, levels);
    return { model, effort: levels.noEffort || !shown ? '' : AGY_EFFORT_LABEL[shown] };
  }
  const list = models?.models ?? [];
  const pick = linkPick(settings);
  const model = pickName(pick, list, profiles, providers);
  const levels = pickLevels(pick, list, profiles, providers);
  const shown = pickEffort(s.link_effort, levels, inheritedEffort ?? settings.inherited_effort);
  return { model, effort: levels.noEffort || !shown ? '' : EFFORT_LABEL[shown] };
}
