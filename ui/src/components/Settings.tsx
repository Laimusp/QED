/**
 * The settings window (T-385, ui/design/settings.md): modal <dialog> with an islands sidebar of 13 scoped sections,
 * 16 px icons2 glyphs, live search with synonyms & EN→RU layout fix, auto-expanding jump targets with soft highlight,
 * and dedicated paired-device & phone (≤ 760 px) layouts.
 *
 * A new setting = a row in a theme here, plus an entry in `ui/src/lib/settings-search.ts`.
 * A hint under the label only where the label and the control leave a wrong guess (D-2026-11-28-T300).
 */
import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type KeyboardEvent,
  type MouseEvent,
  type MutableRefObject,
  type ReactNode,
} from 'react';
import {
  AGENT_KINDS,
  ANSWER_STYLES,
  CODEX_EFFORTS,
  EFFORT_LEVELS,
  IDLE_SLEEP_PRESETS,
  LAUNCH_AGENT_SETTINGS,
  LONG_PASTE_MODES,
  LONG_PASTE_THRESHOLD_MAX,
  LONG_PASTE_THRESHOLD_MIN,
  SUBAGENT_MAX_PER_PARENT_MAX,
  SUBAGENT_MAX_PER_PARENT_MIN,
  isAgentKind,
  isAgyEffort,
  isCodexEffort,
  profileAgent,
  profileCodexEffort,
  type AgentKind,
  type AgyEffort,
  type AgyModelsResponse,
  type AnswerStyle,
  type CodexEffort,
  type CodexModel,
  type CodexModelsResponse,
  type EffortLevel,
  type LongPasteMode,
  type ModelOption,
  type ModelProfile,
  type ModelsResponse,
  type Provider,
  type ReleaseConfig,
  type SettingsResponse,
} from '@shared/api';
import {
  AGENT_LABEL,
  AGY_EFFORT_LABEL,
  ANSWER_STYLE_LABEL,
  CODEX_EFFORT_LABEL,
  EFFORT_LABEL,
  LAUNCH_AGENT_LABEL,
  LINK_AGENT_LABEL,
  LONG_PASTE_MODE_LABEL,
  MODELS_PROBLEM_LABEL,
  MODEL_UNSET_LABEL,
  idleSleepDuration,
  releaseSummary,
} from '@shared/labels';
import { installedSessionAgents, mainAgentOf } from '../lib/agent';
import { openChat } from '../actions';
import { loadAccounts } from '../accounts';
import { loadHelpers } from '../helpers';
import { loadProfiles } from '../profiles';
import { loadProviders } from '../providers';
import { loadRoles } from '../roles';
import {
  IcArrowLeft,
  IcBroadcast,
  IcChat,
  IcChevronRight,
  IcClose,
  IcDevices,
  IcGlobe,
  IcHarness,
  IcLink,
  IcMic,
  IcModels,
  IcPalette,
  IcRelease,
  IcReview,
  IcRoles,
  IcSearch,
  IcShield,
  IcTerminal,
  IcTool,
  type IconProps,
} from '../icons2';
import { projectName } from '../lib/projects';
import { getAccess, isDevice, setMe, useAccess } from '../remote/access';
import { remoteRest } from '../remote/api';
import { loadRemote } from '../remote/pc';
import { DeviceAccess, PcAccess, useCanSettings, usePcBoard } from '../remote/RemoteSection';
import { pickEffort, pickGroups, pickKey, pickLevels, pickName, type ModelPick, type PickGroup } from '../lib/modelchoice';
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
} from '../lib/codex';
import {
  AGY_MODEL_UNSET_LABEL,
  agyChoice,
  agyEffortShown,
  agyLevels,
  agyModelGone,
  agyModelLabel,
  agyModelOf,
  agyModelsProblem,
} from '../lib/agy';
import {
  buildSettingsSearchIndex,
  searchSettings,
  type SettingsSearchItem,
} from '../lib/settings-search';
import { useWinterPrefs } from '../lib/winter';
import {
  OLD_SERVER,
  chatPick,
  choose,
  linkAgentShown,
  linkPick,
  loadAgyModels,
  loadCodexModels,
  loadModels,
  loadSettings,
  noAnswerStyle,
  noChatAgent,
  noChatLoose,
  noChatModel,
  noClaudeNotify,
  noDraftSync,
  noHeaderLimits,
  noIdleSleep,
  noLimitSleep,
  noLimitsVisibility,
  noLinkAgent,
  noLinkProfile,
  noLongPaste,
  oldServer,
  setAnswerStyle,
  setChatAgent,
  setChatEffort,
  setChatLoose,
  setChatPick,
  setClaudeNotify,
  setCodexEffort,
  setCodexModel,
  setDraftSync,
  setIdleSleep,
  setIdleSleepMinutes,
  setLaunchAgent,
  setLimitSleep,
  setLimitsAgent,
  setLimitsDynamic,
  setLinkAgent,
  setLinkAgyEffort,
  setLinkAgyModel,
  setLinkCodexEffort,
  setLinkCodexModel,
  setLinkEffort,
  setLinkPick,
  setLongPasteFile,
  setLongPasteMode,
  setLongPasteThreshold,
  setSubagentMaxPerParent,
} from '../settings';
import { liveToClose, stopQuestion, stopServer } from '../shutdown';
import { PHONE_QUERY } from '../lib/mobile';
import { styleTitle } from './chat/StyleSwitch';
import type { DockPlace } from '../lib/dockplace';
import { setBoardOnSwitch, setDockPlace, setGraphVisible, setSettingsOpen, setSettingsTheme, setSound, useStore, type UiState } from '../store';
import { OtherModels, useOtherModelsShown } from './Helpers';
import { AccountsSettings } from './AccountsSettings';
import { IcAccount } from './HarnessBrandIcon';
import { AgyPickRows, AgySessions } from './AgySettings';
import { LimitsCustomize } from './LimitsCustomize';
import { Switch, canTriggerRowToggle } from './Switch';
import { limitsSummary, limitsVisibilityOf } from '../lib/limits';
import { ModelSelect } from './ModelSelect';
import { ProfilesSettings } from './ProfilesSettings';
import { OwnRoles, PresetRoles, RoleCallLog, RolesAvailability, RolesContextPreview } from './RolesSettings';
import { ProvidersSettings } from './ProvidersSettings';
import { SettingsNavContext, useExpandOnJump, type SettingsJump } from './settingsNav';
import { StepSlider, type Step } from './StepSlider';
import { useMedia } from './useMedia';
import { ArchiveRows, ChunkingRows, HotkeyRow, ProxyRow, VoiceRecognitionRows, useVoiceShown } from './VoiceSettings';
import { DiscordSettings } from './DiscordSettings';
import { CoreSkillsRows, OptionalSkillsRows } from './SkillsSettings';
import { WinterAppearance } from './Winter';
import { isVoiceHotkeyCapturing } from '../voice/hotkey';
import { loadVoice, loadVoiceModels } from '../voice/settings';

export interface SettingsSection {
  /** stable key */
  id: string;
  /** section label above the rows; none — an untitled card */
  title?: string;
  /** one line between the label and the rows: what the section is about (most sections need none) */
  note?: string;
  /** the rows of the section: one or more <SettingRow> (a component, so it can read the store) */
  Body: ComponentType;
  /** a hook: false — the section is not drawn at all; absent — always */
  useShown?: () => boolean;
  /** the list of one agent's own rows (T-243, T-249): `agentOrder` places the main agent's first */
  agent?: AgentKind;
  /** true when `Body` renders its own `.set-list` / `<section>` cards directly */
  bare?: boolean;
}

/**
 * The sections in the order they are drawn (T-249): the agents' own lists take their places in the order the main agent
 * first, then the order of `AGENT_KINDS`; every other section stays where it is.
 */
export function agentOrder(sections: readonly SettingsSection[], main: AgentKind): SettingsSection[] {
  const rank = (a: AgentKind) => (a === main ? -1 : AGENT_KINDS.indexOf(a));
  const agents = sections.filter((s) => s.agent).sort((a, b) => rank(a.agent!) - rank(b.agent!));
  let i = 0;
  return sections.map((s) => (s.agent ? agents[i++] : s));
}

/** Order of collapsible model/effort summary rows in «Агенты и модели»: main agent first, remaining agents, then «Названия и связи задач». */
export function agentSummaryOrder(main: AgentKind): Array<AgentKind | 'link'> {
  const rest = AGENT_KINDS.filter((a) => a !== main);
  return [main, ...rest, 'link'];
}

/** What a theme acts on: all projects (`~/.qed/settings.json`), this computer/device (browser), the open project. */
export type SettingsScope = 'app' | 'local' | 'project';
/** Default order of sidebar groups on PC and permitted devices. */
export const SETTINGS_SCOPES: readonly SettingsScope[] = ['app', 'local', 'project'];

/** Sidebar scope order: paired devices without the «Настройки» right put editable local & project settings first. */
export function scopesFor(canSettings: boolean): readonly SettingsScope[] {
  return canSettings ? SETTINGS_SCOPES : ['local', 'project', 'app'];
}

/** One theme of the window: a row of the column (of the phone's list), its sections on the right. */
export interface SettingsTheme {
  /** stable key (the store's `settingsTheme`) */
  id: string;
  /** the row in the column, the heading of the page */
  title: string;
  scope: SettingsScope;
  /** 16 px icons2 glyph shown beside the title in the sidebar and phone list */
  icon?: ComponentType<IconProps>;
  /** one or more lists of rows; a theme of one list gives it no title */
  sections: SettingsSection[];
  /** a hook: false — no row in the column (a part this board does not have); absent — always */
  useShown?: () => boolean;
}

const effortSteps = (levels: readonly EffortLevel[]) => levels.map((value) => ({ value, label: EFFORT_LABEL[value] }));
export const EFFORT_STEPS = effortSteps(EFFORT_LEVELS);

/** Why a slider of effort is greyed out: the chosen model has no levels. */
const NO_EFFORT = 'У модели нет глубины';

/** A line of words for a hint: a sentence starts with a capital. */
const sentence = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

/** The refused save of one of `keys`, as a line for its row; null — none. */
function saveError(e: UiState['settingsSaveError'], keys: string[]): string | null {
  return e && e.keys.some((k) => keys.includes(k)) ? `Не сохранено: ${e.message}` : null;
}

/** «Панель терминала» (T-108): the three places, as the segment shows them. */
export const DOCK_PLACE_STEPS: ReadonlyArray<{ value: DockPlace; label: string }> = [
  { value: 'bottom', label: 'Снизу' },
  { value: 'right', label: 'Справа' },
  { value: 'tab', label: 'Только вкладка' },
];

/** «Внешний вид и звук» → где панель терминала: the row itself, without the store (the showcase renders it on local state). */
export function DockPlaceRow({ place, onChange }: { place: DockPlace; onChange: (place: DockPlace) => void }) {
  return (
    <SettingRow label="Панель терминала" rowKey="dockPlace">
      <div className="seg" role="radiogroup" aria-label="Панель терминала">
        {DOCK_PLACE_STEPS.map((p) => (
          <button key={p.value} role="radio" aria-checked={place === p.value} className={place === p.value ? 'on' : ''} onClick={() => onChange(p.value)}>
            {p.label}
          </button>
        ))}
      </div>
    </SettingRow>
  );
}

/** «Внешний вид и звук» → «Открывать доску при смене проекта» (T-127, T-385). */
export function BoardOnSwitchRow({ on, onChange }: { on: boolean; onChange: (on: boolean) => void }) {
  return <DisplaySwitch label="Открывать доску при смене проекта" rowKey="boardOnSwitch" on={on} onChange={onChange} />;
}

/** «Внешний вид и звук» → «Звук, когда сессия ждёт» (T-188). */
export function SoundRow({ on, onChange }: { on: boolean; onChange: (on: boolean) => void }) {
  return <DisplaySwitch label="Звук, когда сессия ждёт" rowKey="soundWait" on={on} onChange={onChange} />;
}

export function GraphRow({ on, onChange }: { on: boolean; onChange: (on: boolean) => void }) {
  return <DisplaySwitch label="Вкладка «Граф»" rowKey="graphVisible" on={on} onChange={onChange} />;
}

function DisplaySwitch({ label, rowKey, on, onChange }: { label: string; rowKey?: string; on: boolean; onChange: (on: boolean) => void }) {
  return (
    <SettingRow label={label} rowKey={rowKey} className="has-switch" onToggle={() => onChange(!on)}>
      <Switch checked={on} label={label} onChange={onChange} />
    </SettingRow>
  );
}

/** «Внешний вид и звук»: layout switches (PC only), Graph tab visibility and wait sound. */
function ViewSettings() {
  const place = useStore((s) => s.dock.place);
  const boardOnSwitch = useStore((s) => s.boardOnSwitch);
  const graphVisible = useStore((s) => s.graphVisible);
  const sound = useStore((s) => s.sound);
  const pc = usePcShown();
  return (
    <>
      {pc && <DockPlaceRow place={place} onChange={setDockPlace} />}
      {pc && <BoardOnSwitchRow on={boardOnSwitch} onChange={setBoardOnSwitch} />}
      <GraphRow on={graphVisible} onChange={setGraphVisible} />
      <SoundRow on={sound} onChange={setSound} />
    </>
  );
}

/** The place of the panel and «Сессии» are the PC's: the phone has its own panel (it takes the whole screen). */
function usePcShown(): boolean {
  return !useMedia(PHONE_QUERY);
}

// ---------- 1. Агенты и модели -------------------------------------------------------------------------------------

function AgentLaunchRows() {
  return (
    <>
      <AgentSetting />
      <LaunchAgentSettings />
    </>
  );
}

/** «Агенты и модели» → «Claude Code»: model and effort of Claude Code sessions. */
function ClaudeSessions() {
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

/** The main agent of the board (T-243). */
const useMainAgent = (): AgentKind => useStore((s) => mainAgentOf(s.settings));

/** Keeps a freshly expanded collapsible block visible inside `.set-page` without hiding its header. */
function revealExpanded(button: HTMLButtonElement | null): void {
  if (!button) return;
  requestAnimationFrame(() => {
    const page = button.closest<HTMLElement>('.set-page');
    const detail = button.nextElementSibling as HTMLElement | null;
    if (!page || !detail) return;
    const pageRect = page.getBoundingClientRect();
    const detailRect = detail.getBoundingClientRect();
    if (detailRect.bottom <= pageRect.bottom) return;
    const headerRect = button.getBoundingClientRect();
    const needed = detailRect.bottom - pageRect.bottom + 12;
    page.scrollTop += Math.max(0, Math.min(needed, headerRect.top - pageRect.top - 8));
  });
}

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

function linkSummary(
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

type SummaryId = AgentKind | 'link';

const SUMMARY_TITLE: Record<SummaryId, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
  link: 'Названия и связи задач',
};

/**
 * «Агенты и модели» → «Модели и глубина размышлений» (T-385): four collapsed summary rows (main agent first, then the
 * remaining agents, then «Названия и связи задач») expanding in place on click or search jump.
 */
function AgentModelSummaries() {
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

// ---------- 3. Чаты и лимиты ---------------------------------------------------------------------------------------

function ChatRows() {
  return (
    <>
      <AnswerStyleSetting />
      <ChatLooseSetting />
      <DraftSyncSetting />
      <ClaudeNotifySetting />
    </>
  );
}

function SleepRows() {
  return (
    <>
      <LimitSleepSetting />
      <IdleSleepSetting />
    </>
  );
}

/** What «Лимиты в шапке» draws (T-261): the store in the app, local state in the showcase. */
export interface HeaderLimitsRowProps {
  /** null — not known yet (the settings are not read, or a server from before T-261) */
  dynamic: boolean | null;
  /** fixed agent shown when `dynamic` is false */
  agent: AgentKind;
  problem: string | null;
  onDynamic: (on: boolean) => void;
  onAgent: (agent: AgentKind) => void;
}

/** «Чаты и лимиты» → «Лимиты в шапке» (T-261). */
export function HeaderLimitsRow({ dynamic, agent, problem, onDynamic, onAgent }: HeaderLimitsRowProps) {
  return (
    <>
      <SettingRow label="Лимиты в шапке" rowKey="limitsMode" hint={problem ? <span className="set-err">{problem}</span> : undefined}>
        <div className="seg" role="radiogroup" aria-label="Лимиты в шапке">
          {HEADER_LIMITS_STEPS.map((p) => (
            <button key={String(p.value)} role="radio" aria-checked={dynamic === p.value} className={dynamic === p.value ? 'on' : ''} disabled={dynamic === null} onClick={() => onDynamic(p.value)}>
              {p.label}
            </button>
          ))}
        </div>
      </SettingRow>
      {dynamic === false && (
        <SettingRow label="Агент в шапке" rowKey="limitsAgent">
          <div className="seg seg-agents" role="radiogroup" aria-label="Агент в шапке">
            {AGENT_KINDS.map((a) => (
              <button key={a} role="radio" aria-checked={agent === a} className={agent === a ? 'on' : ''} onClick={() => onAgent(a)}>
                <IcHarness agent={a} size={14} />
                <span>{AGENT_LABEL[a]}</span>
              </button>
            ))}
          </div>
        </SettingRow>
      )}
    </>
  );
}

function HeaderLimitsSetting() {
  const settings = useStore((s) => s.settings);
  const error = useStore((s) => s.settingsError);
  const saveErr = useStore((s) => s.settingsSaveError);
  const refused = saveError(saveErr, ['limits_dynamic', 'limits_agent']);
  const visRefused = saveError(saveErr, ['limits_hidden_agents', 'limits_hidden_windows', 'limits_header_windows']);
  const jump = useContext(SettingsNavContext);
  const [open, setOpen] = useState(() => jump?.expand?.kind === 'limits');
  useExpandOnJump(
    (e) => e.kind === 'limits',
    () => setOpen(true),
  );
  const old = !!settings && noHeaderLimits(settings);
  const oldVis = !!settings && noLimitsVisibility(settings);
  const ready = !!settings && !error && !old;
  const fixed = ready && isAgentKind(settings.settings.limits_agent) ? settings.settings.limits_agent : mainAgentOf(settings);
  const visibility = limitsVisibilityOf(settings);
  const visProblem = error ?? (oldVis ? OLD_SERVER : visRefused);
  const summary = visProblem && !open ? <span className="set-err">{visProblem}</span> : open ? undefined : limitsSummary(visibility);
  return (
    <>
      <HeaderLimitsRow
        dynamic={ready ? settings.settings.limits_dynamic : null}
        agent={fixed}
        problem={error ?? (old ? OLD_SERVER : refused)}
        onDynamic={setLimitsDynamic}
        onAgent={setLimitsAgent}
      />
      {!old && (
        <>
          <SettingRow label="Агенты и периоды" rowKey="limitsOpen" hint={summary}>
            <button
              type="button"
              className="btn"
              aria-expanded={open}
              aria-label="Настроить агентов и периоды в лимитах"
              onClick={() => setOpen((v) => !v)}
            >
              {open ? 'Свернуть' : 'Настроить'}
            </button>
          </SettingRow>
          {open && (
            <div className="set-sub">
              <div className="set-row wide lc-sub-row">
                <div className="set-control">
                  <LimitsCustomize showHeaderMode={false} />
                </div>
              </div>
            </div>
          )}
        </>
      )}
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

function CodexSessions() {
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

/** What «Стиль ответов» draws (T-223): the store in the app, local state in the showcase. */
export interface AnswerStyleRowProps {
  value: AnswerStyle | null;
  problem: string | null;
  onChange: (style: AnswerStyle) => void;
}

export function AnswerStyleRow({ value, problem, onChange }: AnswerStyleRowProps) {
  return (
    <SettingRow label="Стиль ответов" rowKey="answerStyle" hint={problem ? <span className="set-err">{problem}</span> : undefined}>
      <div className="seg" role="radiogroup" aria-label="Стиль ответов">
        {ANSWER_STYLES.map((s) => (
          <button key={s} role="radio" aria-checked={value === s} className={value === s ? 'on' : ''} title={styleTitle(s)} disabled={value === null || !!problem} onClick={() => onChange(s)}>
            {ANSWER_STYLE_LABEL[s]}
          </button>
        ))}
      </div>
    </SettingRow>
  );
}

function AnswerStyleSetting() {
  const settings = useStore((s) => s.settings);
  const error = useStore((s) => s.settingsError);
  const refused = saveError(
    useStore((s) => s.settingsSaveError),
    ['answer_style'],
  );
  const old = !!settings && noAnswerStyle(settings);
  return <AnswerStyleRow value={settings && !old ? settings.settings.answer_style : null} problem={error ?? (old ? OLD_SERVER : refused)} onChange={setAnswerStyle} />;
}

/** What «Сон у лимита» draws: the store in the app, local state in the showcase. */
export interface LimitSleepRowProps {
  on: boolean | null;
  problem: string | null;
  onChange: (on: boolean) => void;
}

export function LimitSleepRow({ on, problem, onChange }: LimitSleepRowProps) {
  return (
    <SettingRow
      label="Сон у лимита"
      rowKey="limitSleep"
      hint={problem ? <span className="set-err">{problem}</span> : 'После сброса лимита сессия продолжит работу'}
      className="has-switch"
      onToggle={on !== null ? () => onChange(!on) : undefined}
    >
      <Switch checked={on} label="Сон у лимита" onChange={onChange} />
    </SettingRow>
  );
}

const HEADER_LIMITS_STEPS: ReadonlyArray<{ value: boolean; label: string }> = [
  { value: true, label: 'По сессии' },
  { value: false, label: 'Один агент' },
];

function LimitSleepSetting() {
  const settings = useStore((s) => s.settings);
  const error = useStore((s) => s.settingsError);
  const refused = saveError(
    useStore((s) => s.settingsSaveError),
    ['limit_sleep'],
  );
  const old = !!settings && noLimitSleep(settings);
  return <LimitSleepRow on={settings && !error && !old ? settings.settings.limit_sleep : null} problem={error ?? (old ? OLD_SERVER : refused)} onChange={setLimitSleep} />;
}

export const IDLE_SLEEP_STEPS: readonly Step<string>[] = IDLE_SLEEP_PRESETS.map((m) => ({ value: String(m), label: idleSleepDuration(m) }));

export interface IdleSleepRowProps {
  on: boolean | null;
  minutes: number | null;
  problem: string | null;
  onToggle: (on: boolean) => void;
  onMinutes: (minutes: number) => void;
}

export function IdleSleepRow({ on, minutes, problem, onToggle, onMinutes }: IdleSleepRowProps) {
  const preset = minutes !== null && IDLE_SLEEP_STEPS.some((s) => s.value === String(minutes)) ? String(minutes) : null;
  const customHint = minutes !== null && !preset ? `Сейчас: ${idleSleepDuration(minutes)}` : undefined;
  return (
    <>
      <SettingRow
        label="Сон при простое"
        rowKey="idleSleep"
        hint={problem ? <span className="set-err">{problem}</span> : 'Только для сессий без работы и расписания'}
        className="has-switch"
        onToggle={on !== null ? () => onToggle(!on) : undefined}
      >
        <Switch checked={on} label="Сон при простое" onChange={onToggle} />
      </SettingRow>
      {on && (
        <SettingRow label="Время бездействия" rowKey="idleHoursIdx" hint={customHint} wide>
          <StepSlider
            steps={IDLE_SLEEP_STEPS}
            value={preset}
            onChange={(v) => onMinutes(Number(v))}
            label="Время бездействия"
            disabled={minutes === null}
          />
        </SettingRow>
      )}
    </>
  );
}

function IdleSleepSetting() {
  const settings = useStore((s) => s.settings);
  const error = useStore((s) => s.settingsError);
  const refused = saveError(
    useStore((s) => s.settingsSaveError),
    ['idle_sleep', 'idle_sleep_minutes'],
  );
  const old = !!settings && noIdleSleep(settings);
  return (
    <IdleSleepRow
      on={settings && !error && !old ? settings.settings.idle_sleep : null}
      minutes={settings && !error && !old ? settings.settings.idle_sleep_minutes : null}
      problem={error ?? (old ? OLD_SERVER : refused)}
      onToggle={setIdleSleep}
      onMinutes={setIdleSleepMinutes}
    />
  );
}

export interface LongPasteRowProps {
  on: boolean | null;
  threshold: number | null;
  mode: LongPasteMode | null;
  problem: string | null;
  thresholdProblem?: string | null;
  modeProblem?: string | null;
  onToggle: (on: boolean) => void;
  onThreshold: (chars: number) => void;
  onMode: (mode: LongPasteMode) => void;
}

export function LongPasteRow({
  on,
  threshold,
  mode,
  problem,
  thresholdProblem = null,
  modeProblem = null,
  onToggle,
  onThreshold,
  onMode,
}: LongPasteRowProps) {
  const [draft, setDraft] = useState<string | null>(null);
  const savedText = threshold !== null ? String(threshold) : '';
  const shown = draft ?? savedText;
  const parsed = /^\d+$/.test(shown.trim()) ? Number(shown.trim()) : NaN;
  const invalid =
    draft !== null &&
    (!Number.isInteger(parsed) || parsed < LONG_PASTE_THRESHOLD_MIN || parsed > LONG_PASTE_THRESHOLD_MAX);
  const rangeErr = invalid
    ? `Укажи целое число от ${LONG_PASTE_THRESHOLD_MIN} до ${LONG_PASTE_THRESHOLD_MAX.toLocaleString('ru-RU')}`
    : null;
  const canSave = draft !== null && !invalid && threshold !== null && parsed !== threshold;
  const modeHint = modeProblem ? (
    <span className="set-err">{modeProblem}</span>
  ) : mode === 'inline' ? (
    'Исходный текст подставляется в сообщение на место заглушки'
  ) : (
    'Путь к сохранённому TXT-файлу подставляется на место заглушки'
  );
  return (
    <>
      <SettingRow
        label="Длинная вставка файлом"
        rowKey="longPasteFile"
        hint={problem ? <span className="set-err">{problem}</span> : 'Длинный текст из буфера становится [Файл 1] и карточкой TXT'}
        className="has-switch"
        onToggle={on !== null ? () => onToggle(!on) : undefined}
      >
        <Switch checked={on} label="Длинная вставка файлом" onChange={onToggle} />
      </SettingRow>
      {on && (
        <>
          <SettingRow
            label="Порог длины"
            rowKey="longPasteThreshold"
            hint={
              rangeErr || thresholdProblem ? (
                <span className="set-err">{rangeErr ?? thresholdProblem}</span>
              ) : (
                'Вставка длиннее этого числа символов превращается в файл'
              )
            }
          >
            <form
              className="set-num"
              onSubmit={(event) => {
                event.preventDefault();
                if (!canSave) return;
                onThreshold(parsed);
                setDraft(null);
              }}
            >
              <input
                type="number"
                inputMode="numeric"
                min={LONG_PASTE_THRESHOLD_MIN}
                max={LONG_PASTE_THRESHOLD_MAX}
                step={1}
                aria-label="Порог длины в символах"
                className="input"
                disabled={threshold === null}
                value={shown}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && draft !== null) {
                    e.stopPropagation();
                    setDraft(null);
                  }
                }}
              />
              <span className="set-num-unit">симв.</span>
              <button className="btn" type="submit" disabled={!canSave}>
                Сохранить
              </button>
            </form>
          </SettingRow>
          <SettingRow label="Отправлять агенту" rowKey="longPasteMode" hint={modeHint}>
            <div className="seg" role="radiogroup" aria-label="Отправлять агенту">
              {LONG_PASTE_MODES.map((m) => (
                <button
                  key={m}
                  type="button"
                  role="radio"
                  aria-checked={mode === m}
                  className={mode === m ? 'on' : ''}
                  disabled={mode === null}
                  onClick={() => onMode(m)}
                >
                  {LONG_PASTE_MODE_LABEL[m]}
                </button>
              ))}
            </div>
          </SettingRow>
        </>
      )}
    </>
  );
}

function LongPasteSetting() {
  const settings = useStore((s) => s.settings);
  const error = useStore((s) => s.settingsError);
  const saveErr = useStore((s) => s.settingsSaveError);
  const toggleRefused = saveError(saveErr, ['long_paste_file']);
  const thresholdRefused = saveError(saveErr, ['long_paste_threshold']);
  const modeRefused = saveError(saveErr, ['long_paste_mode']);
  const old = !!settings && noLongPaste(settings);
  const ready = !!settings && !error && !old;
  return (
    <LongPasteRow
      on={ready ? settings.settings.long_paste_file : null}
      threshold={ready ? settings.settings.long_paste_threshold : null}
      mode={ready ? settings.settings.long_paste_mode : null}
      problem={error ?? (old ? OLD_SERVER : toggleRefused)}
      thresholdProblem={thresholdRefused}
      modeProblem={modeRefused}
      onToggle={setLongPasteFile}
      onThreshold={setLongPasteThreshold}
      onMode={setLongPasteMode}
    />
  );
}

export function DraftSyncRow({ on, problem, onChange }: LimitSleepRowProps) {
  return (
    <SettingRow
      label="Черновик на всех устройствах"
      rowKey="draftSync"
      hint={problem ? <span className="set-err">{problem}</span> : undefined}
      className="has-switch"
      onToggle={on !== null ? () => onChange(!on) : undefined}
    >
      <Switch checked={on} label="Черновик на всех устройствах" onChange={onChange} />
    </SettingRow>
  );
}

function DraftSyncSetting() {
  const settings = useStore((s) => s.settings);
  const error = useStore((s) => s.settingsError);
  const refused = saveError(
    useStore((s) => s.settingsSaveError),
    ['draft_sync'],
  );
  const old = !!settings && noDraftSync(settings);
  return <DraftSyncRow on={settings && !error && !old ? settings.settings.draft_sync : null} problem={error ?? (old ? OLD_SERVER : refused)} onChange={setDraftSync} />;
}

const CHAT_PLACE_STEPS: ReadonlyArray<{ value: boolean; label: string }> = [
  { value: false, label: 'В проекте' },
  { value: true, label: 'Без проекта' },
];

export function ChatLooseRow({ on, problem, onChange }: LimitSleepRowProps) {
  return (
    <SettingRow label="Новый чат по Ctrl+Q и «+»" rowKey="newChatScope" hint={problem ? <span className="set-err">{problem}</span> : undefined}>
      <div className="seg" role="radiogroup" aria-label="Новый чат по Ctrl+Q и «+»">
        {CHAT_PLACE_STEPS.map((p) => (
          <button key={String(p.value)} role="radio" aria-checked={on === p.value} className={on === p.value ? 'on' : ''} disabled={on === null} onClick={() => onChange(p.value)}>
            {p.label}
          </button>
        ))}
      </div>
    </SettingRow>
  );
}

function ChatLooseSetting() {
  const settings = useStore((s) => s.settings);
  const error = useStore((s) => s.settingsError);
  const refused = saveError(
    useStore((s) => s.settingsSaveError),
    ['chat_loose'],
  );
  const old = !!settings && noChatLoose(settings);
  return <ChatLooseRow on={settings && !error && !old ? settings.settings.chat_loose : null} problem={error ?? (old ? OLD_SERVER : refused)} onChange={setChatLoose} />;
}

export function ClaudeNotifyRow({ on, problem, onChange }: LimitSleepRowProps) {
  return (
    <SettingRow
      label="Сообщения агента на телефон"
      rowKey="agentNotify"
      hint={problem ? <span className="set-err">{problem}</span> : undefined}
      className="has-switch"
      onToggle={on !== null ? () => onChange(!on) : undefined}
    >
      <Switch checked={on} label="Сообщения агента на телефон" onChange={onChange} />
    </SettingRow>
  );
}

function ClaudeNotifySetting() {
  const settings = useStore((s) => s.settings);
  const error = useStore((s) => s.settingsError);
  const refused = saveError(
    useStore((s) => s.settingsSaveError),
    ['claude_notify'],
  );
  const old = !!settings && noClaudeNotify(settings);
  return <ClaudeNotifyRow on={settings && !error && !old ? settings.settings.claude_notify : null} problem={error ?? (old ? OLD_SERVER : refused)} onChange={setClaudeNotify} />;
}

// ---------- Названия и связи задач (внутри «Агенты и модели») ------------------------------------------------------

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

function modelsProblem(models: ModelsResponse | null): string | null {
  return models?.problem && !models.models.length ? sentence(MODELS_PROBLEM_LABEL[models.problem] ?? MODELS_PROBLEM_LABEL.failed) : null;
}

function pickGone(
  pick: ModelPick | null,
  groups: readonly PickGroup[],
  models: readonly ModelOption[],
  profiles: readonly ModelProfile[] | null,
  providers: readonly Provider[] | null,
): string | null {
  if (!pick) return null;
  const key = pickKey(pick);
  if (groups.some((g) => g.options.some((o) => o.key === key))) return null;
  if ('profile' in pick) return profiles && providers ? 'Этой модели больше нет в выборе → выбери другую.' : null;
  return models.length && pick.model ? 'Этой модели нет в списке Claude Code → выбери другую.' : null;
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

function LinkAi() {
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

// ---------- Сервер QED и Выкладка ----------------------------------------------------------------------------------

export interface ServerRowsProps {
  phase: 'idle' | 'asking' | 'stopping';
  refused: string | null;
  onStop: () => void;
}

export function ServerRows({ phase, refused, onStop }: ServerRowsProps) {
  const hint = refused ? <span className="set-err">Не выключен: {refused}</span> : 'Закроет все сессии';
  return (
    <SettingRow label="Сервер QED" rowKey="shutdown" hint={hint}>
      <button className="btn danger framed" disabled={phase !== 'idle'} onClick={onStop}>
        {phase === 'stopping' ? 'Выключаю…' : 'Выключить'}
      </button>
    </SettingRow>
  );
}

function ServerQed() {
  const [phase, setPhase] = useState<ServerRowsProps['phase']>('idle');
  const [refused, setRefused] = useState<string | null>(null);
  const running = useRef(false);
  const shown = useRef(true);
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);
  const stop = async () => {
    if (running.current) return;
    running.current = true;
    setPhase('asking');
    setRefused(null);
    try {
      const question = stopQuestion(await liveToClose());
      if (!shown.current || (question && !window.confirm(question))) return;
      setPhase('stopping');
      setRefused(await stopServer());
    } finally {
      running.current = false;
      setPhase('idle');
    }
  };
  return <ServerRows phase={phase} refused={refused} onStop={() => void stop()} />;
}

export const RELEASE_CHAT_PROMPT = '/qed-release';

export interface ReleaseRowsProps {
  release: ReleaseConfig | undefined;
  onChange: () => void;
}

export function ReleaseRows({ release, onChange }: ReleaseRowsProps) {
  const hint = release ? (
    sentence(releaseSummary(release))
  ) : (
    <span className="set-err">{OLD_SERVER}</span>
  );
  return (
    <SettingRow label="Выкладка после «Готово»" rowKey="release" hint={hint}>
      <button className="btn" aria-label="Изменить способ выкладки" disabled={!release} onClick={onChange}>
        Изменить
      </button>
    </SettingRow>
  );
}

function ProjectRelease() {
  const release = useStore((s) => s.repo?.config.release);
  return (
    <ReleaseRows
      release={release}
      onChange={() => {
        setSettingsOpen(false);
        void openChat(RELEASE_CHAT_PROMPT);
      }}
    />
  );
}

const useProjectShown = () => useStore((s) => s.repo !== null);

// ---------- Политики, папки, MCP, обновления -----------------------------------------------------------------------

type TextPreference = 'blocked_mcps' | 'time_zone' | 'agy_bridge_family' | 'update_source';

function PreferenceText({ field, rowKey, label, hint, placeholder }: { field: TextPreference; rowKey: string; label: string; hint: string; placeholder?: string }) {
  const saved = useStore((s) => s.settings?.settings[field]);
  const error = saveError(useStore((s) => s.settingsSaveError), [field]);
  const [draft, setDraft] = useState<string | null>(null);
  if (saved === undefined) return null;
  const value = Array.isArray(saved) ? saved.join(', ') : (saved ?? '');
  return (
    <SettingRow label={label} rowKey={rowKey} wide hint={error ? <span className="set-err">{error}</span> : hint}>
      <form
        className="remote-key"
        onSubmit={(event) => {
          event.preventDefault();
          if (draft === null) return;
          const next = draft.trim();
          if (field === 'blocked_mcps') choose({ blocked_mcps: [...new Set(next.split(/[,\s]+/).filter(Boolean))] });
          else choose({ [field]: next || null });
          setDraft(null);
        }}
      >
        <input
          aria-label={label}
          className="input"
          placeholder={placeholder}
          autoComplete="off"
          spellCheck={false}
          value={draft ?? value}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && draft !== null) {
              e.stopPropagation();
              setDraft(null);
            }
          }}
        />
        <button className="btn" type="submit" disabled={draft === null || draft.trim() === value}>
          Сохранить
        </button>
      </form>
    </SettingRow>
  );
}

type StorageDirPreference = 'projects_dir' | 'artifacts_dir';

function StorageDirInput({
  field,
  rowKey,
  effectiveField,
  label,
  defaultHint,
}: {
  field: StorageDirPreference;
  rowKey: string;
  effectiveField: 'effective_projects_dir' | 'effective_artifacts_dir';
  label: string;
  defaultHint: string;
}) {
  const saved = useStore((s) => s.settings?.settings[field]);
  const effective = useStore((s) => s.settings?.[effectiveField]);
  const error = saveError(useStore((s) => s.settingsSaveError), [field]);
  const [draft, setDraft] = useState<string | null>(null);
  if (saved === undefined) return null;
  const value = saved ?? '';
  const suffix = field === 'artifacts_dir' ? ' (reports/ и scratch/)' : '';
  const hint = error ? (
    <span className="set-err">{error}</span>
  ) : !value && effective ? (
    `${defaultHint}: ${effective}${suffix}`
  ) : effective && effective !== value ? (
    `Сейчас: ${effective}${suffix}. Пустое поле возвращает автовыбор`
  ) : (
    `Пустое поле возвращает автовыбор${suffix ? '; внутри reports/ и scratch/' : ''}`
  );
  return (
    <SettingRow label={label} rowKey={rowKey} wide hint={hint}>
      <form
        className="remote-key"
        onSubmit={(event) => {
          event.preventDefault();
          if (draft === null) return;
          const next = draft.trim();
          choose({ [field]: next || null });
          setDraft(null);
        }}
      >
        <input
          aria-label={label}
          className="input"
          placeholder={effective ?? 'Автовыбор'}
          autoComplete="off"
          spellCheck={false}
          value={draft ?? value}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && draft !== null) {
              e.stopPropagation();
              setDraft(null);
            }
          }}
        />
        <button className="btn" type="submit" disabled={draft === null || draft.trim() === value}>
          Сохранить
        </button>
      </form>
    </SettingRow>
  );
}

type SwitchPreference = 'git_skip_hooks' | 'git_trust_directories' | 'updates_enabled' | 'agent_permissions' | 'board_subagents' | 'subagent_delivery' | 'protect_home_root';

function PreferenceSwitch({ field, rowKey, label, hint, rowToggle = false }: { field: SwitchPreference; rowKey: string; label: string; hint?: string; rowToggle?: boolean }) {
  const saved = useStore((s) => s.settings?.settings[field]);
  const settingsError = useStore((s) => s.settingsError);
  const error = settingsError ?? saveError(useStore((s) => s.settingsSaveError), [field]);
  if (saved === undefined) return null;
  const on = settingsError ? null : saved === true || saved === 'full' || saved === 'events';
  const apply = (next: boolean) =>
    choose(
      field === 'agent_permissions'
        ? { agent_permissions: next ? 'full' : 'safe' }
        : field === 'subagent_delivery'
          ? { subagent_delivery: next ? 'events' : 'wait' }
          : { [field]: next },
    );
  return (
    <SettingRow
      label={label}
      rowKey={rowKey}
      hint={error ? <span className="set-err">{error}</span> : hint}
      className="has-switch"
      onToggle={rowToggle && on !== null ? () => apply(!on) : undefined}
    >
      <Switch checked={on} label={label} onChange={apply} />
    </SettingRow>
  );
}

function useAgyBridgeShown(): boolean {
  const can = useCanSettings();
  const has = useStore((s) => s.settings?.settings.agy_bridge_family !== undefined);
  return can && has;
}
function AgyBridgeFamilyRow() {
  return (
    <PreferenceText
      field="agy_bridge_family"
      rowKey="agyBridgeFamily"
      label="Семейство моделей Antigravity"
      hint="Для подключения сторонних моделей"
      placeholder="По умолчанию"
    />
  );
}

function useBoardSubagentsShown(): boolean {
  const can = useCanSettings();
  const has = useStore(
    (s) =>
      s.settings?.settings.board_subagents !== undefined ||
      s.settings?.settings.subagent_delivery !== undefined ||
      s.settings?.settings.subagent_max_per_parent !== undefined,
  );
  return can && has;
}

function SubagentMaxPerParentRow() {
  const saved = useStore((s) => s.settings?.settings.subagent_max_per_parent);
  const settingsError = useStore((s) => s.settingsError);
  const refused = saveError(useStore((s) => s.settingsSaveError), ['subagent_max_per_parent']);
  const [draft, setDraft] = useState<string | null>(null);
  if (typeof saved !== 'number') return null;
  const shown = draft ?? String(saved);
  const parsed = /^\d+$/.test(shown.trim()) ? Number(shown.trim()) : NaN;
  const invalid =
    draft !== null &&
    (!Number.isInteger(parsed) || parsed < SUBAGENT_MAX_PER_PARENT_MIN || parsed > SUBAGENT_MAX_PER_PARENT_MAX);
  const rangeErr = invalid
    ? `Укажи целое число от ${SUBAGENT_MAX_PER_PARENT_MIN} до ${SUBAGENT_MAX_PER_PARENT_MAX}`
    : null;
  const error = rangeErr ?? settingsError ?? refused;
  const canSave = !settingsError && draft !== null && !invalid && parsed !== saved;
  return (
    <SettingRow
      label="Лимит субагентов на чат"
      rowKey="subagentMaxPerParent"
      hint={error ? <span className="set-err">{error}</span> : 'Одновременно работающих субагентов у одной сессии'}
    >
      <form
        className="set-num"
        onSubmit={(event) => {
          event.preventDefault();
          if (!canSave) return;
          setSubagentMaxPerParent(parsed);
          setDraft(null);
        }}
      >
        <input
          type="number"
          inputMode="numeric"
          min={SUBAGENT_MAX_PER_PARENT_MIN}
          max={SUBAGENT_MAX_PER_PARENT_MAX}
          step={1}
          aria-label="Лимит субагентов на чат"
          className="input"
          disabled={Boolean(settingsError)}
          value={shown}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && draft !== null) {
              e.stopPropagation();
              setDraft(null);
            }
          }}
        />
        <button className="btn" type="submit" disabled={!canSave}>
          Сохранить
        </button>
      </form>
    </SettingRow>
  );
}

function BoardSubagentsRow() {
  return (
    <>
      <PreferenceSwitch
        field="board_subagents"
        rowKey="boardSubagents"
        label="Субагенты через доску QED"
        hint="Для каждого субагента откроется свой чат"
        rowToggle
      />
      <PreferenceSwitch
        field="subagent_delivery"
        rowKey="subagentDelivery"
        label="Не блокировать чат при ожидании субагентов"
        hint="Antigravity и Codex отвечают сразу, итоги субагентов приходят скрытым событием"
        rowToggle
      />
      <SubagentMaxPerParentRow />
    </>
  );
}

function RoleSessionInfo() {
  return (
    <>
      <RolesContextPreview />
      <RoleCallLog />
    </>
  );
}

function useBlockedMcpsShown(): boolean {
  const can = useCanSettings();
  const has = useStore((s) => s.settings?.settings.blocked_mcps !== undefined);
  return can && has;
}
function BlockedMcpsRow() {
  return (
    <PreferenceText
      field="blocked_mcps"
      rowKey="blockedMcps"
      label="Отключённые серверы MCP"
      placeholder="browser, analytics"
      hint="Имена через запятую. Пустое поле включит все серверы"
    />
  );
}

function useAgentPermsShown(): boolean {
  const can = useCanSettings();
  const has = useStore((s) => s.settings?.settings.agent_permissions !== undefined || s.settings?.settings.protect_home_root !== undefined);
  return can && has;
}
function AgentPermissionsRows() {
  return (
    <>
      <PreferenceSwitch
        field="agent_permissions"
        rowKey="fullAccess"
        label="Полный доступ агентов"
        hint="Могут менять файлы и запускать команды без подтверждения"
      />
      <PreferenceSwitch
        field="protect_home_root"
        rowKey="protectHome"
        label="Защита корня домашней папки"
        hint="Также защищает системные папки от записи"
      />
    </>
  );
}

function useGitPolicyShown(): boolean {
  const can = useCanSettings();
  const has = useStore((s) => s.settings?.settings.git_trust_directories !== undefined || s.settings?.settings.git_skip_hooks !== undefined);
  return can && has;
}
function GitPolicyRows() {
  return (
    <>
      <PreferenceSwitch
        field="git_trust_directories"
        rowKey="gitTrust"
        label="Доверять папкам других владельцев"
        hint="Для всех программ, которые используют git"
      />
      <PreferenceSwitch
        field="git_skip_hooks"
        rowKey="gitSkipHooks"
        label="Пропускать проверки перед коммитом"
        hint="Только для коммитов QED"
      />
    </>
  );
}

function useStorageAndTimeShown(): boolean {
  const can = useCanSettings();
  const has = useStore(
    (s) =>
      s.settings?.settings.projects_dir !== undefined ||
      s.settings?.settings.artifacts_dir !== undefined ||
      s.settings?.settings.time_zone !== undefined,
  );
  return can && has;
}
function StorageAndTimeRows() {
  return (
    <>
      <StorageDirInput field="projects_dir" rowKey="projectsDir" effectiveField="effective_projects_dir" label="Папка проектов" defaultHint="Автовыбор" />
      <StorageDirInput field="artifacts_dir" rowKey="artifactsDir" effectiveField="effective_artifacts_dir" label="Папка отчётов и черновиков" defaultHint="По умолчанию" />
      <PreferenceText
        field="time_zone"
        rowKey="timeZone"
        label="Часовой пояс задач"
        hint="Пустое поле оставит время компьютера"
        placeholder="Asia/Tokyo"
      />
    </>
  );
}

function useUpdatesShown(): boolean {
  const can = useCanSettings();
  const has = useStore((s) => s.settings?.settings.updates_enabled !== undefined || s.settings?.settings.update_source !== undefined);
  return can && has;
}
function UpdatesRows() {
  return (
    <>
      <PreferenceSwitch field="updates_enabled" rowKey="updatesOn" label="Проверять обновления на GitHub" rowToggle />
      <PreferenceText
        field="update_source"
        rowKey="updateSource"
        label="Источник обновлений"
        hint="Оставьте пустым для источника установленной версии"
        placeholder="владелец/проект"
      />
    </>
  );
}

const useDeviceShown = () => !usePcBoard();

/**
 * The 13 themes of the redesigned settings window (T-385, ui/design/settings.md), in sidebar order.
 * On a paired device, PC «Устройства» gives way to local «Это устройство», with no duplicate «Сеть» theme.
 */
export const SETTINGS_THEMES: SettingsTheme[] = [
  {
    id: 'agents',
    title: 'Агенты и модели',
    scope: 'app',
    icon: IcTerminal,
    sections: [
      { id: 'launch', Body: AgentLaunchRows },
      { id: 'models', title: 'Модели и глубина размышлений', Body: AgentModelSummaries },
    ],
  },
  {
    id: 'providers',
    title: 'Провайдеры и профили',
    scope: 'app',
    icon: IcModels,
    sections: [
      { id: 'providers', title: 'Провайдеры', Body: ProvidersSettings, bare: true },
      { id: 'profiles', title: 'Профили', Body: ProfilesSettings },
      { id: 'agy-bridge', Body: AgyBridgeFamilyRow, useShown: useAgyBridgeShown },
    ],
  },
  {
    id: 'accounts',
    title: 'Аккаунты',
    scope: 'app',
    icon: IcAccount,
    sections: [{ id: 'accounts', Body: AccountsSettings, bare: true }],
  },
  {
    id: 'chats',
    title: 'Чаты и лимиты',
    scope: 'app',
    icon: IcChat,
    sections: [
      { id: 'chats', Body: ChatRows },
      { id: 'long-paste', Body: LongPasteSetting },
      { id: 'limits', Body: HeaderLimitsSetting },
      { id: 'sleep', Body: SleepRows },
    ],
  },
  {
    id: 'roles',
    title: 'Роли и субагенты',
    scope: 'app',
    icon: IcRoles,
    sections: [
      { id: 'subagents', Body: BoardSubagentsRow, useShown: useBoardSubagentsShown },
      { id: 'presets', title: 'Готовые роли', Body: PresetRoles },
      { id: 'own', title: 'Свои роли', Body: OwnRoles },
      { id: 'session-roles', Body: RoleSessionInfo },
    ],
  },
  {
    id: 'review',
    title: 'Ревью',
    scope: 'app',
    icon: IcReview,
    sections: [{ id: 'helpers', Body: OtherModels, bare: true }],
    useShown: useOtherModelsShown,
  },
  {
    id: 'skills',
    title: 'Навыки и инструменты',
    scope: 'app',
    icon: IcTool,
    sections: [
      { id: 'optional', title: 'Дополнительные навыки', Body: OptionalSkillsRows },
      { id: 'core', title: 'Всегда включены', Body: CoreSkillsRows },
      { id: 'mcp', Body: BlockedMcpsRow, useShown: useBlockedMcpsShown },
    ],
  },
  {
    id: 'voice',
    title: 'Голосовой ввод',
    scope: 'app',
    icon: IcMic,
    sections: [
      { id: 'recognition', Body: VoiceRecognitionRows, bare: true },
      { id: 'chunking', Body: ChunkingRows },
      { id: 'archive', Body: ArchiveRows },
      { id: 'hotkey', Body: HotkeyRow },
    ],
    useShown: useVoiceShown,
  },
  {
    id: 'discord',
    title: 'Статус в Discord',
    scope: 'app',
    icon: IcBroadcast,
    sections: [{ id: 'discord', Body: DiscordSettings, bare: true }],
  },
  {
    id: 'devices',
    title: 'Устройства',
    scope: 'app',
    icon: IcDevices,
    sections: [{ id: 'devices', Body: PcAccess, bare: true }],
    useShown: usePcBoard,
  },
  {
    id: 'system',
    title: 'Права и папки',
    scope: 'app',
    icon: IcShield,
    sections: [
      { id: 'perms', Body: AgentPermissionsRows, useShown: useAgentPermsShown },
      { id: 'git', title: 'Git', Body: GitPolicyRows, useShown: useGitPolicyShown },
      { id: 'dirs', Body: StorageAndTimeRows, useShown: useStorageAndTimeShown },
    ],
  },
  {
    id: 'network',
    title: 'Сервер и сеть',
    scope: 'app',
    icon: IcGlobe,
    sections: [
      { id: 'proxy', Body: ProxyRow, useShown: useVoiceShown },
      { id: 'updates', Body: UpdatesRows, useShown: useUpdatesShown },
      { id: 'server', Body: ServerQed, useShown: usePcBoard },
    ],
  },
  {
    id: 'view',
    title: 'Внешний вид и звук',
    scope: 'local',
    icon: IcPalette,
    sections: [
      { id: 'view', Body: ViewSettings },
      { id: 'winter', Body: WinterAppearance },
    ],
  },
  {
    id: 'device',
    title: 'Это устройство',
    scope: 'local',
    icon: IcDevices,
    sections: [{ id: 'device', Body: DeviceAccess }],
    useShown: useDeviceShown,
  },
  {
    id: 'release',
    title: 'Выкладка',
    scope: 'project',
    icon: IcRelease,
    sections: [{ id: 'project', Body: ProjectRelease }],
    useShown: useProjectShown,
  },
];

/** The scope headings of the sidebar: «Для всех проектов», «Этот компьютер» / «Это устройство», «Проект «<имя>»». */
function useScopeTitles(): Record<SettingsScope, string> {
  const device = useAccess(isDevice);
  const prefs = useStore((s) => s.projects);
  const root = useStore((s) => s.repo?.root ?? null);
  return {
    app: 'Для всех проектов',
    local: device ? 'Это устройство' : 'Этот компьютер',
    project: root ? `Проект «${projectName(prefs, root)}»` : 'Проект',
  };
}

function useShownThemes(themes: readonly SettingsTheme[]): SettingsTheme[] {
  const shown = themes.map((t) => (t.useShown ?? always)());
  return themes.filter((_, i) => shown[i]);
}

/**
 * One setting: label and optional hint on the left, control on the right (under the text when narrow or `wide`).
 * `rowKey` attaches `data-row` for search navigation, scrolling and soft highlight.
 */
export function SettingRow({
  label,
  hint,
  wide = false,
  className,
  rowKey,
  onToggle,
  children,
}: {
  label: ReactNode;
  hint?: ReactNode;
  wide?: boolean;
  className?: string;
  rowKey?: string;
  onToggle?: () => void;
  children?: ReactNode;
}) {
  const id = useId();
  const hintId = useId();
  return (
    <div
      className={`set-row${wide ? ' wide' : ''}${onToggle ? ' clickable' : ''}${className ? ` ${className}` : ''}`}
      data-row={rowKey}
      role="group"
      aria-labelledby={id}
      aria-describedby={hint ? hintId : undefined}
      onClick={
        onToggle
          ? (e) => {
              if (canTriggerRowToggle(e)) onToggle();
            }
          : undefined
      }
    >
      <div className="set-text">
        <span className="set-label" id={id}>
          {label}
        </span>
        {hint && (
          <span className="set-hint" id={hintId}>
            {hint}
          </span>
        )}
      </div>
      {children && <div className="set-control">{children}</div>}
    </div>
  );
}

function CloseButton({ onClose }: { onClose?: () => void }) {
  return (
    <button type="button" className="btn icon ghost" onClick={onClose} title="Закрыть (Esc)" aria-label="Закрыть настройки">
      <IcClose />
    </button>
  );
}

/** Sections one under another in a plain window: the showcase draws rows with it; with none — «Настроек пока нет». */
export function SettingsView({ sections, onClose }: { sections: SettingsSection[]; onClose?: () => void }) {
  return (
    <div className="modal-box">
      <div className="modal-head">
        <h2>Настройки</h2>
        <span className="spacer" />
        <CloseButton onClose={onClose} />
      </div>
      <div className="modal-body">
        {sections.length === 0 ? <div className="empty-line">Настроек пока нет</div> : sections.map((s) => <SectionBlock key={s.id} section={s} />)}
      </div>
    </div>
  );
}

const always = () => true;

/** One section; its own component so `useShown` is called in the same place on every render. */
function SectionBlock({ section: { title, note, Body, useShown = always, bare = false } }: { section: SettingsSection }) {
  if (!useShown()) return null;
  if (bare) return <Body />;
  return (
    <section className="set-section">
      {title && <h3 className="section-label">{title}</h3>}
      {note && <p className="set-note">{note}</p>}
      <div className="set-list">
        <Body />
      </div>
    </section>
  );
}

/** What the window with themes draws from: the store in the app, local state in the showcase. */
export interface ThemesViewProps {
  /** the themes to show, in the order of the column (the hidden ones already left out) */
  themes: readonly SettingsTheme[];
  /** the headings of the column's groups */
  scopeTitles: Readonly<Record<SettingsScope, string>>;
  /** order of scope groups; defaults to `SETTINGS_SCOPES` (paired devices without settings right put `local` first) */
  scopeOrder?: readonly SettingsScope[];
  /** live search catalog; when provided, renders the search box and enables Ctrl+F / `/` / arrows / Enter / Esc */
  searchIndex?: readonly SettingsSearchItem[];
  /** hook for the parent <dialog> `onCancel` to clear an active search query on the first Esc instead of closing */
  clearSearchRef?: MutableRefObject<(() => boolean) | null>;
  /** the open theme; null or not among `themes` — the PC shows the first, the phone its list of themes */
  current: string | null;
  /** the phone's layout: the list of themes, a theme over it with «назад» */
  narrow: boolean;
  onSelect: (id: string | null) => void;
  onClose?: () => void;
}

interface ThemeGroup {
  scope: SettingsScope;
  title: string;
  themes: SettingsTheme[];
}

function SearchBox({
  inputRef,
  query,
  onChange,
  onClear,
}: {
  inputRef: MutableRefObject<HTMLInputElement | null>;
  query: string;
  onChange: (value: string) => void;
  onClear: () => void;
}) {
  return (
    <div className="set-search" role="search">
      <IcSearch size={16} />
      <input
        ref={inputRef}
        type="text"
        aria-label="Поиск по настройкам"
        placeholder="Поиск по настройкам"
        autoComplete="off"
        spellCheck={false}
        maxLength={160}
        value={query}
        onChange={(e) => onChange(e.currentTarget.value)}
      />
      {query && (
        <button type="button" className="set-search-clear" aria-label="Очистить поиск" onClick={onClear}>
          <IcClose size={16} />
        </button>
      )}
    </div>
  );
}

function SearchResults({
  results,
  cursor,
  onJump,
}: {
  results: readonly SettingsSearchItem[];
  cursor: number;
  onJump: (item: SettingsSearchItem) => void;
}) {
  if (!results.length) {
    return (
      <p className="empty-line" role="status">
        Ничего не найдено
      </p>
    );
  }
  const active = Math.min(cursor, results.length - 1);
  return (
    <section className="set-section">
      <div className="set-list">
        {results.map((item, i) => {
          const sub = [item.where, item.reason].filter(Boolean).join('. ');
          return (
            <button
              key={`${item.themeId}:${item.key}`}
              type="button"
              className={`set-row set-result${i === active ? ' sel' : ''}`}
              data-result-index={i}
              onClick={() => onJump(item)}
            >
              <span className="set-text">
                <span className="set-label">{item.label}</span>
                {sub && <span className="set-hint">{sub}</span>}
              </span>
              <IcChevronRight size={16} />
            </button>
          );
        })}
      </div>
    </section>
  );
}

/** Scrolls the jumped-to `[data-row]` into view, applies a 1.5 s soft highlight and moves focus. */
function useJumpHighlight(pageRef: MutableRefObject<HTMLDivElement | null>, jump: SettingsJump | null): void {
  useEffect(() => {
    if (!jump) return;
    let cancelled = false;
    let hitTimer: ReturnType<typeof setTimeout> | null = null;
    let attempts = 0;
    const locate = () => {
      if (cancelled) return;
      const host = pageRef.current;
      const el = host?.querySelector<HTMLElement>(`[data-row="${CSS.escape(jump.rowKey)}"]`);
      if (!el) {
        if (++attempts < 10) requestAnimationFrame(locate);
        return;
      }
      for (const prev of host?.querySelectorAll('.is-hit') ?? []) prev.classList.remove('is-hit');
      el.scrollIntoView({ block: 'center' });
      el.classList.add('is-hit');
      hitTimer = setTimeout(() => el.classList.remove('is-hit'), 1500);
      if (el.tagName !== 'BUTTON') el.tabIndex = -1;
      el.focus({ preventScroll: true });
    };
    requestAnimationFrame(locate);
    return () => {
      cancelled = true;
      if (hitTimer) clearTimeout(hitTimer);
    };
  }, [jump?.seq]);
}

/** The window itself without the <dialog>: islands sidebar + page on PC, theme list + detail on phone, plus live search. */
export function ThemesView({
  themes,
  scopeTitles,
  scopeOrder = SETTINGS_SCOPES,
  searchIndex,
  clearSearchRef,
  current,
  narrow,
  onSelect,
  onClose,
}: ThemesViewProps) {
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState(0);
  const [jump, setJump] = useState<SettingsJump | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const pageRef = useRef<HTMLDivElement | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const jumpSeqRef = useRef(0);

  const searchEnabled = searchIndex !== undefined;
  const results = useMemo(() => (searchEnabled && query.trim() ? searchSettings(searchIndex, query) : []), [searchEnabled, searchIndex, query]);
  const searching = searchEnabled && query.trim().length > 0;

  useEffect(() => {
    setCursor(0);
  }, [query]);

  useEffect(
    () => () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    },
    [],
  );

  const notify = useCallback((message: string) => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast(message);
    toastTimerRef.current = setTimeout(() => setToast(null), 2400);
  }, []);

  const clearSearch = useCallback(() => {
    setQuery('');
    setCursor(0);
  }, []);

  useEffect(() => {
    if (!clearSearchRef) return;
    clearSearchRef.current = () => {
      if (!query) return false;
      clearSearch();
      requestAnimationFrame(() => searchRef.current?.focus());
      return true;
    };
    return () => {
      clearSearchRef.current = null;
    };
  }, [clearSearchRef, query, clearSearch]);

  const selectTheme = useCallback(
    (id: string | null) => {
      clearSearch();
      onSelect(id);
    },
    [clearSearch, onSelect],
  );

  const jumpTo = useCallback(
    (item: SettingsSearchItem) => {
      if (item.parentKey && item.reason) notify(item.reason);
      const targetKey = item.parentKey ?? item.key;
      const expand = item.expand;
      clearSearch();
      onSelect(item.themeId);
      setJump({ seq: ++jumpSeqRef.current, rowKey: targetKey, expand });
    },
    [clearSearch, notify, onSelect],
  );

  // Keyboard shortcuts inside the open Settings view: Ctrl/Cmd+F, `/`, arrows, Enter, first Esc clears search
  useEffect(() => {
    if (!searchEnabled) return;
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented || isVoiceHotkeyCapturing()) return;
      if (e.key === 'Escape' && query) {
        e.preventDefault();
        e.stopPropagation();
        clearSearch();
        requestAnimationFrame(() => searchRef.current?.focus());
        return;
      }
      const target = e.target as HTMLElement | null;
      const inField = !!target && (target.tagName === 'INPUT' || target.tagName === 'SELECT' || target.tagName === 'TEXTAREA' || target.isContentEditable);
      const find = (e.ctrlKey || e.metaKey) && e.code === 'KeyF';
      if (find || (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey && !inField)) {
        e.preventDefault();
        if (narrow && current) onSelect(null);
        requestAnimationFrame(() => {
          searchRef.current?.focus();
          searchRef.current?.select();
        });
        return;
      }
      if (target !== searchRef.current || !searching || !results.length) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        const picked = results[Math.min(cursor, results.length - 1)];
        if (picked) jumpTo(picked);
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const next = (cursor + (e.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length;
        setCursor(next);
        requestAnimationFrame(() => {
          pageRef.current?.querySelector<HTMLElement>(`[data-result-index="${next}"]`)?.scrollIntoView({ block: 'nearest' });
        });
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [searchEnabled, query, searching, results, cursor, narrow, current, clearSearch, onSelect, jumpTo]);

  useJumpHighlight(pageRef, jump);

  if (!themes.length) return <SettingsView sections={[]} onClose={onClose} />;
  const groups: ThemeGroup[] = scopeOrder
    .map((scope) => ({ scope, title: scopeTitles[scope], themes: themes.filter((t) => t.scope === scope) }))
    .filter((g) => g.themes.length > 0);
  const firstTheme = groups[0]?.themes[0] ?? themes[0];
  const page = themes.find((t) => t.id === current) ?? null;

  const content = narrow ? (
    <ThemeList
      groups={groups}
      page={page}
      pageRef={pageRef}
      searchEnabled={searchEnabled}
      searchRef={searchRef}
      query={query}
      searching={searching}
      results={results}
      cursor={cursor}
      onQuery={setQuery}
      onClearSearch={() => {
        clearSearch();
        searchRef.current?.focus();
      }}
      onJump={jumpTo}
      onSelect={selectTheme}
      onClose={onClose}
    />
  ) : (
    <ThemeColumn
      groups={groups}
      page={page ?? firstTheme}
      pageRef={pageRef}
      searchEnabled={searchEnabled}
      searchRef={searchRef}
      query={query}
      searching={searching}
      results={results}
      cursor={cursor}
      onQuery={setQuery}
      onClearSearch={() => {
        clearSearch();
        searchRef.current?.focus();
      }}
      onJump={jumpTo}
      onSelect={selectTheme}
      onClose={onClose}
    />
  );

  return (
    <SettingsNavContext.Provider value={jump}>
      {content}
      {toast && (
        <div className="set-toast" role="status">
          {toast}
        </div>
      )}
    </SettingsNavContext.Provider>
  );
}

/** A theme's sections, one under another; paired devices without the «Настройки» right are guided to the PC. */
function ThemeBody({ theme }: { theme: SettingsTheme }) {
  const main = useMainAgent();
  const pc = usePcBoard();
  const canSettings = useCanSettings();
  if ((!canSettings && theme.scope === 'app') || (!pc && theme.id === 'devices')) {
    return <div className="empty-line">Открой на компьютере «Настройки» → «{theme.title}»</div>;
  }
  if (theme.id === 'roles') {
    const sub = theme.sections.filter((s) => s.id === 'subagents');
    const rest = theme.sections.filter((s) => s.id !== 'subagents');
    return (
      <>
        {sub.map((s) => (
          <SectionBlock key={s.id} section={s} />
        ))}
        <RolesAvailability>
          {rest.map((s) => (
            <SectionBlock key={s.id} section={s} />
          ))}
        </RolesAvailability>
      </>
    );
  }
  return (
    <>
      {agentOrder(theme.sections, main).map((s) => (
        <SectionBlock key={s.id} section={s} />
      ))}
    </>
  );
}

interface ThemePartProps {
  groups: ThemeGroup[];
  pageRef: MutableRefObject<HTMLDivElement | null>;
  searchEnabled: boolean;
  searchRef: MutableRefObject<HTMLInputElement | null>;
  query: string;
  searching: boolean;
  results: readonly SettingsSearchItem[];
  cursor: number;
  onQuery: (value: string) => void;
  onClearSearch: () => void;
  onJump: (item: SettingsSearchItem) => void;
  onSelect: (id: string | null) => void;
  onClose?: () => void;
}

/**
 * The PC: islands sidebar on the left with 16 px icons under scope captions, active page or live search results on the
 * right. The sidebar is one Tab stop (the selected theme); ↑ ↓ Home End move across it and open themes immediately.
 */
function ThemeColumn({
  groups,
  page,
  pageRef,
  searchEnabled,
  searchRef,
  query,
  searching,
  results,
  cursor,
  onQuery,
  onClearSearch,
  onJump,
  onSelect,
  onClose,
}: ThemePartProps & { page: SettingsTheme }) {
  const nav = useRef<HTMLElement>(null);
  const titleId = useId();
  const keys = (e: KeyboardEvent<HTMLElement>) => {
    const items = [...(nav.current?.querySelectorAll<HTMLButtonElement>('.set-nav-item') ?? [])];
    const at = items.findIndex((b) => b === document.activeElement);
    if (at < 0) return;
    const last = items.length - 1;
    const to =
      e.key === 'ArrowDown'
        ? (at + 1) % items.length
        : e.key === 'ArrowUp'
          ? (at - 1 + items.length) % items.length
          : e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? last
              : -1;
    if (to < 0) return;
    e.preventDefault();
    items[to]!.focus();
    const id = items[to]!.dataset.id;
    if (id) onSelect(id);
  };
  return (
    <div className="modal-box">
      <div className="modal-head">
        <h2>Настройки</h2>
        {searchEnabled ? <SearchBox inputRef={searchRef} query={query} onChange={onQuery} onClear={onClearSearch} /> : <span className="spacer" />}
        <CloseButton onClose={onClose} />
      </div>
      <div className="set-split">
        <nav ref={nav} className="set-nav" aria-label="Разделы настроек" onKeyDown={keys}>
          {groups.map((g) => (
            <section key={g.scope} className="set-nav-group" aria-label={g.title}>
              <h3 className="set-nav-cap" title={g.title}>
                {g.title}
              </h3>
              <div className="set-nav-items">
                {g.themes.map((t) => {
                  const selected = t.id === page.id;
                  const active = !searching && selected;
                  const Icon = t.icon;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      className={`set-nav-item${active ? ' on' : ''}`}
                      aria-current={active ? 'page' : undefined}
                      tabIndex={selected ? 0 : -1}
                      data-id={t.id}
                      onClick={() => onSelect(t.id)}
                    >
                      {Icon && <Icon size={16} className="nav-ic" />}
                      <span className="set-nav-label">{t.title}</span>
                    </button>
                  );
                })}
              </div>
            </section>
          ))}
        </nav>
        <div ref={pageRef} key={searching ? 'search' : page.id} className="modal-body set-page" role="region" aria-labelledby={searching ? undefined : titleId} aria-label={searching ? 'Результаты поиска' : undefined}>
          {searching ? (
            <SearchResults results={results} cursor={cursor} onJump={onJump} />
          ) : (
            <>
              <h3 className="set-page-title" id={titleId}>
                {page.title}
              </h3>
              <ThemeBody theme={page} />
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * The phone (≤ 760 px): search bar beneath the title on the theme list view; tapping a theme opens its page with
 * «назад» in the header (hiding the search box); typing in search replaces the list with live results.
 */
function ThemeList({
  groups,
  page,
  pageRef,
  searchEnabled,
  searchRef,
  query,
  searching,
  results,
  cursor,
  onQuery,
  onClearSearch,
  onJump,
  onSelect,
  onClose,
}: ThemePartProps & { page: SettingsTheme | null }) {
  const back = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const was = useRef<string | null | undefined>(undefined);
  const detail = page && !searching ? page : null;
  const id = detail?.id ?? null;

  useEffect(() => {
    const from = was.current;
    was.current = id;
    if (from === undefined || from === id) return;
    if (id) back.current?.focus();
    else if (from) list.current?.querySelector<HTMLButtonElement>(`[data-id="${CSS.escape(from)}"]`)?.focus();
  }, [id]);

  if (detail) {
    return (
      <div className="modal-box">
        <div className="modal-head set-back">
          <button ref={back} type="button" className="btn icon ghost" onClick={() => onSelect(null)} title="К разделам" aria-label="Назад к разделам настроек">
            <IcArrowLeft />
          </button>
          <h2>{detail.title}</h2>
          <CloseButton onClose={onClose} />
        </div>
        <div ref={pageRef} key={detail.id} className="modal-body set-page">
          <ThemeBody theme={detail} />
        </div>
      </div>
    );
  }
  return (
    <div className="modal-box">
      <div className={`modal-head${searchEnabled ? ' has-search' : ''}`}>
        <h2>Настройки</h2>
        <CloseButton onClose={onClose} />
        {searchEnabled && <SearchBox inputRef={searchRef} query={query} onChange={onQuery} onClear={onClearSearch} />}
      </div>
      {searching ? (
        <div ref={pageRef} className="modal-body set-page" role="region" aria-label="Результаты поиска">
          <SearchResults results={results} cursor={cursor} onJump={onJump} />
        </div>
      ) : (
        <div className="modal-body set-phone-list" ref={list}>
          {groups.map((g) => (
            <section key={g.scope} className="set-section">
              <h3 className="section-label">{g.title}</h3>
              <div className="set-list">
                {g.themes.map((t) => {
                  const Icon = t.icon;
                  return (
                    <button key={t.id} type="button" className="set-row set-theme" data-id={t.id} onClick={() => onSelect(t.id)}>
                      {Icon && <Icon size={16} className="nav-ic" />}
                      <span className="set-label">{t.title}</span>
                      <IcChevronRight size={16} className="nav-chev" />
                    </button>
                  );
                })}
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}

/** A press outside the window's box lands on the dialog element itself (its ::backdrop). The edit window (EditTask.tsx) uses it too. */
export function outside(e: MouseEvent<HTMLDialogElement>): boolean {
  if (e.target !== e.currentTarget) return false;
  const r = e.currentTarget.getBoundingClientRect();
  return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
}

/** The select whose list is open (Chrome draws it over the window, `appearance: base-select`); `:open` is new — older browsers throw. */
function openSelect(root: HTMLElement | null): HTMLSelectElement | null {
  try {
    return root?.querySelector<HTMLSelectElement>('select:open') ?? null;
  } catch {
    return null;
  }
}

export function Settings() {
  const ref = useRef<HTMLDialogElement>(null);
  const pressedOutside = useRef(false);
  const swallowClick = useRef(false);
  const clearSearchRef = useRef<(() => boolean) | null>(null);

  useLayoutEffect(() => {
    const d = ref.current;
    if (d && !d.open) {
      d.showModal();
      // Keep initial focus on «Закрыть» (ui/design/settings.md) instead of letting showModal autofocus the search input.
      d.querySelector<HTMLButtonElement>('[aria-label="Закрыть настройки"]')?.focus();
    }
  }, []);

  useEffect(() => {
    void loadSettings();
    void loadModels();
    void loadCodexModels();
    void loadAgyModels();
    void loadProfiles();
    void loadProviders();
    void loadRoles();
    void loadHelpers();
    void loadAccounts();
    void loadVoice();
    void loadVoiceModels();
    if (isDevice(getAccess())) {
      void remoteRest
        .me()
        .then((m) => {
          if (m.where === 'device') setMe(m);
        })
        .catch(() => undefined);
    } else {
      void loadRemote();
    }
  }, []);

  const close = () => ref.current?.close();
  return (
    <dialog
      ref={ref}
      className="modal settings"
      aria-label="Настройки"
      onCancel={(e) => {
        if (isVoiceHotkeyCapturing()) {
          e.preventDefault();
          return;
        }
        if (clearSearchRef.current?.()) e.preventDefault();
      }}
      onClose={() => setSettingsOpen(false)}
      onPointerDownCapture={(e) => {
        const open = openSelect(ref.current);
        swallowClick.current = !!open && !open.contains(e.target as Node);
        if (swallowClick.current) {
          e.preventDefault();
          e.stopPropagation();
        }
      }}
      onPointerUpCapture={() => {
        if (swallowClick.current) setTimeout(() => (swallowClick.current = false), 0);
      }}
      onClickCapture={(e) => {
        if (!swallowClick.current) return;
        swallowClick.current = false;
        e.preventDefault();
        e.stopPropagation();
      }}
      onMouseDown={(e) => {
        pressedOutside.current = outside(e);
      }}
      onClick={(e) => {
        if (pressedOutside.current && outside(e)) close();
        pressedOutside.current = false;
      }}
    >
      <SettingsThemes onClose={close} clearSearchRef={clearSearchRef} />
    </dialog>
  );
}

/** The theme chosen last in this page's life: the PC's window opens on it again. */
let lastTheme: string | null = null;

/** The window's content from the store: builds the live search index, orders scopes by device rights. */
function SettingsThemes({ onClose, clearSearchRef }: { onClose: () => void; clearSearchRef: MutableRefObject<(() => boolean) | null> }) {
  const themes = useShownThemes(SETTINGS_THEMES);
  const scopeTitles = useScopeTitles();
  const narrow = useMedia(PHONE_QUERY);
  const pc = usePcBoard();
  const canSettings = useCanSettings();
  const current = useStore((s) => s.settingsTheme);
  const settings = useStore((s) => s.settings);
  const models = useStore((s) => s.models);
  const codexModels = useStore((s) => s.codexModels);
  const agyModels = useStore((s) => s.agyModels);
  const providers = useStore((s) => s.providers?.providers ?? null);
  const profiles = useStore((s) => s.profiles?.profiles ?? null);
  const roles = useStore((s) => s.roles);
  const helpers = useStore((s) => s.helpers);
  const accounts = useStore((s) => s.accounts);
  const voice = useStore((s) => s.voice);
  const remote = useStore((s) => s.remote);
  const repo = useStore((s) => s.repo);
  const projects = useStore((s) => s.projects);
  const recent = useStore((s) => s.recent);
  const me = useAccess((a) => a.me);
  const winter = useWinterPrefs();

  const shownIds = useMemo(() => new Set(themes.map((t) => t.id)), [themes]);
  const searchIndex = useMemo(
    () =>
      buildSettingsSearchIndex({
        pc,
        canSettings,
        narrow,
        shownThemeIds: shownIds,
        settings,
        models,
        codexModels,
        agyModels,
        providers,
        profiles,
        roles,
        helpers,
        accounts,
        voice,
        remote,
        device: me?.where === 'device' ? me.device : null,
        repoRoot: repo?.root ?? null,
        release: repo?.config.release,
        projects,
        recent,
        winter,
      }),
    [pc, canSettings, narrow, shownIds, settings, models, codexModels, agyModels, providers, profiles, roles, helpers, voice, remote, me, repo, projects, recent, winter],
  );

  const select = (id: string | null) => {
    if (id) lastTheme = id;
    setSettingsTheme(id);
  };

  return (
    <ThemesView
      themes={themes}
      scopeTitles={scopeTitles}
      scopeOrder={scopesFor(canSettings)}
      searchIndex={searchIndex}
      clearSearchRef={clearSearchRef}
      current={narrow ? current : (current ?? lastTheme)}
      narrow={narrow}
      onSelect={select}
      onClose={onClose}
    />
  );
}
