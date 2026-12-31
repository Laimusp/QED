/**
 * «Агенты и модели» → «Модели и глубина размышлений» (T-385): four collapsed summary rows (main agent first, then the
 * remaining agents, then «Названия и связи задач») expanding in place on click or search jump.
 */
import { useContext, useState } from 'react';
import {
  isAgyEffort,
  profileAgent,
  profileCodexEffort,
  type AgentKind,
  type AgyModelsResponse,
  type CodexModelsResponse,
  type ModelProfile,
  type ModelsResponse,
  type Provider,
  type SettingsResponse,
} from '@shared/api';
import { AGY_EFFORT_LABEL, CODEX_EFFORT_LABEL, EFFORT_LABEL } from '@shared/labels';
import { IcChevronRight, IcHarness, IcLink } from '../../icons2';
import { AGY_MODEL_UNSET_LABEL, agyChoice, agyEffortShown, agyLevels, agyModelLabel, agyModelOf } from '../../lib/agy';
import { CODEX_MODEL_UNSET_LABEL, codexEffortShown, codexLevels, codexModelLabel, codexModelOf } from '../../lib/codex';
import { pickLevels, pickName } from '../../lib/modelchoice';
import { chatPick, noChatAgent, noChatModel } from '../../settings';
import { useStore } from '../../store';
import { AgySessions } from '../AgySettings';
import { SettingsNavContext, useExpandOnJump } from '../settingsNav';
import { ClaudeSessions, CodexSessions } from './AgentsSection';
import { LinkAi, linkSummary } from './LinkAiSection';
import { agentSummaryOrder, revealExpanded, useMainAgent } from './primitives';

function claudeSummary(
  settings: SettingsResponse | null,
  models: ModelsResponse | null,
  profiles: readonly ModelProfile[] | undefined,
  providers: readonly Provider[] | undefined,
): { model: string; effort: string } {
  if (!settings) return { model: '', effort: '' };
  const list = models?.models ?? [];
  const pick = noChatModel(settings) ? null : chatPick(settings);
  const model = pickName(pick, list, profiles, providers);
  const levels = pickLevels(pick, list, profiles, providers);
  const effortVal = settings.settings.chat_effort ?? settings.inherited_effort;
  const effort = levels.noEffort || !effortVal ? '' : EFFORT_LABEL[effortVal];
  return { model, effort };
}

function codexSummary(
  settings: SettingsResponse | null,
  models: CodexModelsResponse | null,
  profiles: readonly ModelProfile[] | undefined,
): { model: string; effort: string } {
  if (!settings || noChatAgent(settings)) return { model: '', effort: '' };
  const list = models?.models ?? [];
  const s = settings.settings;
  const profile = s.codex_profile ?? null;
  const prof = profile ? profiles?.find((p) => p.id === profile && profileAgent(p) === 'codex') : undefined;
  const value = s.codex_model ?? null;
  const provider = s.codex_provider ?? null;
  const effModel = prof ? prof.model : value;
  const effProvider = prof ? (prof.provider ?? null) : provider;
  const entry = effModel ? codexModelOf(effModel, list, effProvider) : undefined;
  const model = profile ? (prof?.name ?? 'Профиль') : !value ? CODEX_MODEL_UNSET_LABEL : entry ? codexModelLabel(entry) : value;
  const levels = codexLevels(effModel, list, effProvider);
  const profLevel = prof?.level ? profileCodexEffort(prof.level) : null;
  const shown = codexEffortShown(s.codex_effort ?? profLevel ?? null, levels);
  return { model, effort: levels.noEffort || !shown ? '' : CODEX_EFFORT_LABEL[shown] };
}

function agySummary(
  settings: SettingsResponse | null,
  models: AgyModelsResponse | null,
  profiles: readonly ModelProfile[] | undefined,
): { model: string; effort: string } {
  if (!settings || noChatAgent(settings)) return { model: '', effort: '' };
  const list = models?.models ?? [];
  const s = settings.settings;
  const profile = s.agy_profile ?? null;
  const prof = profile ? profiles?.find((p) => p.id === profile && profileAgent(p) === 'antigravity') : undefined;
  const effModel = prof ? prof.model : (s.agy_model ?? null);
  const effProvider = prof ? (prof.provider ?? null) : (s.agy_provider ?? null);
  const pick = agyChoice(effModel, s.agy_effort ?? null, list, effProvider);
  const entry = agyModelOf(pick.model, list, effProvider);
  const model = profile ? (prof?.name ?? 'Профиль') : !pick.model ? AGY_MODEL_UNSET_LABEL : entry ? agyModelLabel(entry) : pick.model;
  const levels = agyLevels(pick.model, list, models?.default, effProvider);
  const profLevel = prof?.level && isAgyEffort(prof.level) ? prof.level : null;
  const shown = agyEffortShown(pick.effort ?? profLevel ?? null, levels);
  return { model, effort: levels.noEffort || !shown ? '' : AGY_EFFORT_LABEL[shown] };
}

type SummaryId = AgentKind | 'link';

const SUMMARY_TITLE: Record<SummaryId, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
  link: 'Названия и связи задач',
};

export function AgentModelSummaries() {
  const settings = useStore((s) => s.settings);
  const models = useStore((s) => s.models);
  const codexModels = useStore((s) => s.codexModels);
  const agyModels = useStore((s) => s.agyModels);
  const profiles = useStore((s) => s.profiles?.profiles);
  const providers = useStore((s) => s.providers?.providers);
  const main = useMainAgent();
  const jump = useContext(SettingsNavContext);
  const [open, setOpen] = useState<Partial<Record<SummaryId, boolean>>>(() =>
    jump?.expand?.kind === 'agent-summary' ? { [jump.expand.id]: true } : {},
  );

  useExpandOnJump(
    (e) => e.kind === 'agent-summary',
    (e) => {
      if (e.kind === 'agent-summary') setOpen((prev) => ({ ...prev, [e.id]: true }));
    },
  );

  const summaries: Record<SummaryId, { model: string; effort: string }> = {
    claude: claudeSummary(settings, models, profiles, providers),
    codex: codexSummary(settings, codexModels, profiles),
    antigravity: agySummary(settings, agyModels, profiles),
    link: linkSummary(settings, models, codexModels, agyModels, profiles, providers),
  };

  const toggle = (id: SummaryId, button: HTMLButtonElement) => {
    const next = !open[id];
    setOpen((prev) => ({ ...prev, [id]: next }));
    if (next) revealExpanded(button);
  };

  return (
    <>
      {agentSummaryOrder(main).map((id) => {
        const isOpen = !!open[id];
        const sum = summaries[id];
        return (
          <div key={id} className="set-summary-group">
            <button
              type="button"
              className="set-row summary"
              data-row={id}
              aria-expanded={isOpen}
              onClick={(e) => toggle(id, e.currentTarget)}
            >
              <span className={`harness-mark${id === 'link' ? ' harness-mark-muted' : ''}`}>
                {id === 'link' ? <IcLink size={16} /> : <IcHarness agent={id} size={20} />}
              </span>
              <span className="set-text set-label">{SUMMARY_TITLE[id]}</span>
              <span className="summary-values">
                <span>{sum.model}</span>
                <span className="summary-effort">{sum.effort}</span>
              </span>
              <IcChevronRight size={16} />
            </button>
            {isOpen && (
              <div className="set-sub">
                {id === 'claude' ? (
                  <ClaudeSessions />
                ) : id === 'codex' ? (
                  <CodexSessions />
                ) : id === 'antigravity' ? (
                  <AgySessions />
                ) : (
                  <LinkAi />
                )}
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}
