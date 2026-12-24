/**
 * The settings window (ui/design/settings.md): the gear at the right end of the header opens it over the whole screen —
 * a modal <dialog>, so the board behind is inert. Esc, × and a click outside close it; the browser then hands the
 * focus back to the gear.
 *
 * Since T-188 the window is a column of themes (SETTINGS_THEMES) under the headings of what they act on — «Вся
 * программа», «Этот компьютер», «Проект <имя>» — and one theme on the right; on a phone the column is a list of themes
 * and a theme opens over it with «назад». With no theme it says so in one line.
 *
 * A new setting = a row in a theme here:
 *   { id: 'view', title: 'Внешний вид', scope: 'local', sections: [{ id: 'winter', Body: WinterAppearance }, { id: 'view', title: 'Панели и звук', Body: ViewSettings }] }
 *   function ClaudeSessions() { return <SettingRow label="…">{control}</SettingRow>; }
 * A hint under the label only where the label and the control leave a wrong guess (ui/design/settings.md §«Подсказка под настройкой»).
 */
import { useEffect, useId, useLayoutEffect, useRef, useState, type ComponentType, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { AGENT_KINDS, ANSWER_STYLES, CODEX_EFFORTS, EFFORT_LEVELS, IDLE_SLEEP_PRESETS, LAUNCH_AGENT_SETTINGS, isAgentKind, isAgyEffort, isCodexEffort, profileAgent, profileCodexEffort, type AgentKind, type AgyEffort, type AgyModelsResponse, type AnswerStyle, type CodexEffort, type CodexModel, type CodexModelsResponse, type EffortLevel, type ModelOption, type ModelProfile, type ModelsResponse, type Provider, type ReleaseConfig, type SettingsResponse } from '@shared/api';
import { AGENT_LABEL, ANSWER_STYLE_LABEL, CODEX_EFFORT_LABEL, EFFORT_LABEL, LAUNCH_AGENT_LABEL, LINK_AGENT_LABEL, MODELS_PROBLEM_LABEL, MODEL_UNSET_LABEL, idleSleepDuration, releaseSummary } from '@shared/labels';
import { installedSessionAgents, mainAgentOf } from '../lib/agent';
import { openChat } from '../actions';
import { loadHelpers } from '../helpers';
import { loadProfiles } from '../profiles';
import { loadProviders } from '../providers';
import { IcArrowLeft, IcChevronRight, IcClose } from '../icons2';
import { projectName } from '../lib/projects';
import { getAccess, isDevice, setMe, useAccess } from '../remote/access';
import { remoteRest } from '../remote/api';
import { DeviceAccess, PcAccess, useCanSettings, usePcBoard } from '../remote/RemoteSection';
import { pickEffort, pickGroups, pickKey, pickLevels, pickName, type ModelPick, type PickGroup } from '../lib/modelchoice';
import { CODEX_MODEL_UNSET_LABEL, codexEffortLacking, codexEffortShown, codexEffortSteps, codexLevels, codexModelGone, codexModelGroups, codexModelLabel, codexModelOf, codexModelsProblem, codexPickKey, codexProfileKey } from '../lib/codex';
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
  noChatAgent,
  noChatLoose,
  noChatModel,
  noClaudeNotify,
  noDraftSync,
  noHeaderLimits,
  noIdleSleep,
  noLimitSleep,
  noLinkAgent,
  noLinkProfile,
  oldServer,
  setChatAgent,
  setLaunchAgent,
  setChatEffort,
  setChatLoose,
  setAnswerStyle,
  noAnswerStyle,
  setChatPick,
  setClaudeNotify,
  setCodexEffort,
  setCodexModel,
  setDraftSync,
  setIdleSleep,
  setIdleSleepMinutes,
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
} from '../settings';
import { liveToClose, stopQuestion, stopServer } from '../shutdown';
import { PHONE_QUERY } from '../lib/mobile';
import { styleTitle } from './chat/StyleSwitch';
import type { DockPlace } from '../lib/dockplace';
import { setBoardOnSwitch, setDockPlace, setGraphVisible, setSettingsOpen, setSettingsTheme, setSound, useStore, type UiState } from '../store';
import { OtherModels, useOtherModelsShown } from './Helpers';
import { AgyPickRows, AgySessions } from './AgySettings';
import { LimitsCustomize } from './LimitsCustomize';
import { Switch, canTriggerRowToggle } from './Switch';
import { limitsSummary, limitsVisibilityOf } from '../lib/limits';
import { noLimitsVisibility } from '../settings';
import { agyModelGone, agyModelsProblem } from '../lib/agy';
import { ModelSelect } from './ModelSelect';
import { ProfilesSettings } from './ProfilesSettings';
import { OwnRoles, PresetRoles, RoleCallLog, RolesAvailability, RolesContextPreview } from './RolesSettings';
import { ProvidersSettings } from './ProvidersSettings';
import { StepSlider, type Step } from './StepSlider';
import { useMedia } from './useMedia';
import { ProxyRow, VoiceSettings, useVoiceShown } from './VoiceSettings';
import { DiscordSettings } from './DiscordSettings';
import { CoreSkillsRows, OptionalSkillsRows } from './SkillsSettings';
import { WinterAppearance } from './Winter';
import { isVoiceHotkeyCapturing } from '../voice/hotkey';
import { loadVoice, loadVoiceModels } from '../voice/settings';

export interface SettingsSection {
  /** stable key */
  id: string;
  /** section label above the rows; none — the theme's only list (the theme's title names it) */
  title?: string;
  /** one line between the label and the rows: what the section is about (most sections need none) */
  note?: string;
  /** the rows of the section: one or more <SettingRow> (a component, so it can read the store) */
  Body: ComponentType;
  /** a hook: false — the section is not drawn at all (the PC's sections on a device, a part not set up yet); absent — always */
  useShown?: () => boolean;
  /** the list of one agent's own rows (T-243, T-249): the theme draws the main agent's first (`agentOrder`) */
  agent?: AgentKind;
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

/** What a theme acts on: the whole program (`~/.qed/settings.json`), this computer (its browser), the open project. */
export type SettingsScope = 'app' | 'local' | 'project';
/** The groups of the column, top to bottom. */
export const SETTINGS_SCOPES: readonly SettingsScope[] = ['app', 'local', 'project'];

/** One theme of the window: a row of the column (of the phone's list), its sections on the right. */
export interface SettingsTheme {
  /** stable key (the store's `settingsTheme`) */
  id: string;
  /** the row in the column, the heading of the page */
  title: string;
  scope: SettingsScope;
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
const sentence = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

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

/** «Вид и звук» → где панель терминала: the row itself, without the store (the showcase renders it on local state). */
export function DockPlaceRow({ place, onChange }: { place: DockPlace; onChange: (place: DockPlace) => void }) {
  return (
    <SettingRow label="Панель терминала">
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

/**
 * «Вид и звук» → «Смена проекта ведёт на доску» (T-127): another project chosen in the menu at the top left while
 * «Сессии» is shown opens the board — the sessions of every project are seen there, a change is made on the board.
 */
export function BoardOnSwitchRow({ on, onChange }: { on: boolean; onChange: (on: boolean) => void }) {
  return <DisplaySwitch label="Смена проекта ведёт на доску" on={on} onChange={onChange} />;
}

/**
 * «Вид и звук» → «Звук, когда сессия ждёт» (T-188): the same switch as the button in the header — the click the
 * board plays when a session starts waiting for the person (notify.ts). The phone hides that button: this row is its only one.
 */
export function SoundRow({ on, onChange }: { on: boolean; onChange: (on: boolean) => void }) {
  return <DisplaySwitch label="Звук, когда сессия ждёт" on={on} onChange={onChange} />;
}

export function GraphRow({ on, onChange }: { on: boolean; onChange: (on: boolean) => void }) {
  return <DisplaySwitch label="Вкладка «Граф»" on={on} onChange={onChange} />;
}

function DisplaySwitch({ label, on, onChange }: { label: string; on: boolean; onChange: (on: boolean) => void }) {
  return (
    <SettingRow label={label} className="has-switch" onToggle={() => onChange(!on)}>
      <Switch checked={on} label={label} onChange={onChange} />
    </SettingRow>
  );
}

/** «Вид и звук»: where the panel is and where a change of project leads — the PC's layout only — and the sound. */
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

/**
 * «Сессии» (T-229, ui/design/codex.md): the rows of every session whatever its agent — the agent new conversations start
 * on, the style of answers, the sleep at the limit (T-232: Codex sleeps by it too — T-243 moved it here), the draft on
 * every device, where Ctrl+Q opens a chat, the messages to the phone. Each agent's own rows are the lists under it —
 * the main agent's first (T-243).
 */
function SessionRows() {
  return (
    <>
      <AgentSetting />
      <LaunchAgentSettings />
      <HeaderLimitsSetting />
      <AnswerStyleSetting />
      <SessionPolicy />
      <LimitSleepSetting />
      <IdleSleepSetting />
      <DraftSyncSetting />
      <ChatLooseSetting />
      <ClaudeNotifySetting />
    </>
  );
}

/**
 * «Сессии» → «Claude Code»: the model, the effort of the Claude Code sessions the board opens in
 * its terminals (the main chat; linking and recovery keep their own). Nothing chosen → the slider shows what sessions inherit.
 */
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
  const noEffort = settings && !noChatModel(settings) && !problem && !modelError && models && !models.problem &&
    pickLevels(chatPick(settings), models.models, profiles, providers).noEffort;
  const hint = problem ? <span className="set-err">{problem}</span> : noEffort ? NO_EFFORT : undefined;
  return (
    <>
      <ChatModelSetting />
      <SettingRow label="Глубина размышлений" hint={hint} wide>
        {!noEffort && <StepSlider steps={EFFORT_STEPS} value={value} onChange={setChatEffort} label="Глубина размышлений" disabled={!settings || !!error} />}
      </SettingRow>
    </>
  );
}

/** The main agent of the board (T-243): its list of «Сессии» goes first (`agentOrder`). */
const useMainAgent = (): AgentKind => useStore((s) => mainAgentOf(s.settings));


/** What «Основной агент» draws (T-229): the store in the app, local state in the showcase. */
export interface AgentRowProps {
  /** null — not known yet (the settings are not read, or a server from before Codex) */
  value: AgentKind | null;
  /** why it cannot be changed or was not saved, as a line; null — nothing */
  problem: string | null;
  onChange: (agent: AgentKind) => void;
}

/**
 * «Сессии» → «Основной агент» (T-229, T-249, ui/design/codex.md): the program every new session and chat starts on —
 * Claude Code (as before), Codex or Antigravity (`AGENT_KINDS`); a conversation begun goes on with its own. No hint
 * (T-300); an agent the server has no driver of is refused by it in words (the hint).
 */
export function AgentRow({ value, problem, onChange }: AgentRowProps) {
  return (
    <SettingRow label="Основной агент" hint={problem ? <span className="set-err">{problem}</span> : undefined}>
      <div className="seg" role="radiogroup" aria-label="Основной агент">
        {AGENT_KINDS.map((a) => (
          <button key={a} role="radio" aria-checked={value === a} className={value === a ? 'on' : ''} disabled={value === null} onClick={() => onChange(a)}>
            {AGENT_LABEL[a]}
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

/**
 * «Сессии» → «Лимиты в шапке» (T-261): «По сессии» (default) — the header shows the agent of the open chat or task
 * (fallback: the main agent); «Один агент» — a chosen agent stays fixed in the header, the rest remain behind the gauge beside it.
 */
export function HeaderLimitsRow({ dynamic, agent, problem, onDynamic, onAgent }: HeaderLimitsRowProps) {
  return (
    <>
      <SettingRow label="Лимиты в шапке" hint={problem ? <span className="set-err">{problem}</span> : undefined}>
        <div className="seg" role="radiogroup" aria-label="Лимиты в шапке">
          {HEADER_LIMITS_STEPS.map((p) => (
            <button key={String(p.value)} role="radio" aria-checked={dynamic === p.value} className={dynamic === p.value ? 'on' : ''} disabled={dynamic === null} onClick={() => onDynamic(p.value)}>
              {p.label}
            </button>
          ))}
        </div>
      </SettingRow>
      {dynamic === false && (
        <SettingRow label="Агент в шапке">
          <div className="seg" role="radiogroup" aria-label="Агент в шапке">
            {AGENT_KINDS.map((a) => (
              <button key={a} role="radio" aria-checked={agent === a} className={agent === a ? 'on' : ''} onClick={() => onAgent(a)}>
                {AGENT_LABEL[a]}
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
  const [open, setOpen] = useState(false);
  const old = !!settings && noHeaderLimits(settings);
  const oldVis = !!settings && noLimitsVisibility(settings);
  const ready = !!settings && !error && !old;
  const fixed = ready && isAgentKind(settings.settings.limits_agent) ? settings.settings.limits_agent : mainAgentOf(settings);
  const visibility = limitsVisibilityOf(settings);
  const visProblem = error ?? (oldVis ? OLD_SERVER : visRefused);
  const summary = visProblem && !open ? <span className="set-err">{visProblem}</span> : limitsSummary(visibility);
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
          <SettingRow label="Агенты и окна в лимитах" hint={summary}>
            <button
              type="button"
              className="btn"
              aria-expanded={open}
              aria-label="Настроить агентов и окна в лимитах"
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
      <SettingRow key={key} label={label} hint={problem && <span className="set-err">{problem}</span>}>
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

/** What «Сессии» → «Codex» draws from (T-229, T-283): the store in the app, samples in the showcase. */
export interface CodexRowsProps {
  settings: SettingsResponse | null;
  /** why the settings cannot be shown or the last save of these rows was refused, as a line; null — nothing */
  problem: string | null;
  models: CodexModelsResponse | null;
  /** why Codex's list could not be asked for (an old server — one line, not an error box) */
  modelsError: string | null;
  /** all profiles (Codex profiles are filtered inside); undefined — not read yet */
  profiles?: readonly ModelProfile[];
  /** the model's value or `p:<profile>`; '' — nothing chosen */
  onModel: (value: string) => void;
  onEffort: (level: CodexEffort) => void;
}

/**
 * «Сессии» → «Codex» (T-229, T-283, ui/design/codex.md): the model and the level new Codex conversations take — Codex
 * profiles, Codex's own list (GET /api/codex/models) with «Как решит Codex» (nothing chosen: its config.toml, its
 * default model), and QED providers; the slider over the chosen model's levels (nothing chosen — Codex's default
 * model's). A level the model lacks shows as the model's own; a model without levels greys the slider out. Shown
 * whichever agent is the main one: a Codex conversation may start from it any time, and the window does not jump when
 * the agent is switched.
 */
export function CodexRows({ settings, problem, models, modelsError, profiles, onModel, onEffort }: CodexRowsProps) {
  const old = !!settings && noChatAgent(settings);
  const ready = settings !== null && !old;
  const list = models?.models ?? [];
  const profile = ready ? (settings.settings.codex_profile ?? null) : null;
  const prof = profile ? profiles?.find((p) => p.id === profile && profileAgent(p) === 'codex') : undefined;
  const value = ready ? settings.settings.codex_model : null;
  // a model of a QED provider (T-231): the provider names it with its value; a server before T-231 has none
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
    />
  );
}

/** What the two rows of a Codex model and its level draw (T-243, T-283): «Сессии» → «Codex», «Названия и связи задач» on Codex. */
export interface CodexPickProps {
  /** false — the values are not known yet (the settings not read, an older server): the controls wait */
  ready: boolean;
  /** the model's value; null — nothing chosen («Как решит Codex») */
  value: string | null;
  /** its QED provider (T-231); null — Codex's own */
  provider: string | null;
  /** a profile id for Codex (T-283); null — plain model */
  profile?: string | null;
  /** profiles offered for this select (Codex profiles filtered inside); undefined — not read yet */
  profiles?: readonly ModelProfile[];
  /** the chosen level; null — none */
  chosen: CodexEffort | null;
  /** the level the run takes while none is chosen, when it is not the model's own (config.yaml's of linking); null — the model's */
  inherited?: CodexEffort | null;
  list: readonly CodexModel[];
  /** the line of the model's row: why it cannot be chosen or was not saved; null — none */
  problem: string | null;
  onModel: (key: string) => void;
  onEffort: (level: CodexEffort) => void;
  /** what a screen reader hears of the two controls */
  aria: { model: string; effort: string };
}

/**
 * The model and the level of Codex: profiles and Codex's list with «Как решит Codex» (nothing chosen), the slider over
 * the chosen model's levels (nothing chosen — Codex's default model's). A level the model lacks shows as the model's
 * own; a known model without levels only needs a reason.
 */
export function CodexPickRows({ ready, value, provider, profile = null, profiles, chosen, inherited = null, list, problem, onModel, onEffort, aria }: CodexPickProps) {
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
      <SettingRow label="Модель" hint={problem ? <span className="set-err">{problem}</span> : undefined}>
        <ModelSelect value={selectValue} groups={codexModelGroups(list, profiles)} shown={shown} unset={CODEX_MODEL_UNSET_LABEL} onChange={onModel} label={aria.model} disabled={!ready} />
      </SettingRow>
      <SettingRow label="Глубина размышлений" hint={effortHint} wide>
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
  /** null — not known yet (the settings are not read, or a server from before the styles) */
  value: AnswerStyle | null;
  /** why it cannot be changed or was not saved, as a line; null — nothing */
  problem: string | null;
  onChange: (style: AnswerStyle) => void;
}

/**
 * «Сессии Claude» → «Стиль ответов» (T-223, ui/design/answer-style.md): the style of Claude's answers every new session and
 * chat starts with; a conversation begun keeps its own, the buttons over the chat change it.
 */
export function AnswerStyleRow({ value, problem, onChange }: AnswerStyleRowProps) {
  return (
    <SettingRow label="Стиль ответов" hint={problem ? <span className="set-err">{problem}</span> : undefined}>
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
  /** null — not known yet (the settings are not read) */
  on: boolean | null;
  /** why it cannot be changed or was not saved, as a line; null — nothing */
  problem: string | null;
  onChange: (on: boolean) => void;
}

/**
 * «Сессии» → «Сон у лимита» (T-101): at LIMIT_SLEEP_AT % of the 5 hours or the week the board's sessions and
 * their agents wait for the reset between two steps instead of breaking on the limit. Off by default.
 */
export function LimitSleepRow({ on, problem, onChange }: LimitSleepRowProps) {
  return (
    <SettingRow
      label="Сон у лимита"
      hint={problem ? <span className="set-err">{problem}</span> : 'Сессии ждут сброса и продолжают сами'}
      className="has-switch"
      onToggle={on !== null ? () => onChange(!on) : undefined}
    >
      <Switch checked={on} label="Сон у лимита" onChange={onChange} />
    </SettingRow>
  );
}

/** «Лимиты в шапке» (T-261, T-300): the value is `limits_dynamic` — «По сессии» (on, the default) · «Один агент» (off). */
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

/** Ordered steps of «Время бездействия» for StepSlider (T-312): 6 presets matching MANY_STEPS. */
export const IDLE_SLEEP_STEPS: readonly Step<string>[] = IDLE_SLEEP_PRESETS.map((m) => ({ value: String(m), label: idleSleepDuration(m) }));

export interface IdleSleepRowProps {
  /** null = loading or server older than idle sleep */
  on: boolean | null;
  minutes: number | null;
  problem: string | null;
  onToggle: (on: boolean) => void;
  onMinutes: (minutes: number) => void;
}

/**
 * «Сессии» → «Сон при простое» (T-312): stops processes of free idle sessions without active work, subagents or
 * schedule/cron after `minutes`, keeping their tabs on the board to resume transparently on the next message.
 */
export function IdleSleepRow({ on, minutes, problem, onToggle, onMinutes }: IdleSleepRowProps) {
  const preset = minutes !== null && IDLE_SLEEP_STEPS.some((s) => s.value === String(minutes)) ? String(minutes) : null;
  const customHint = minutes !== null && !preset ? `Сейчас: ${idleSleepDuration(minutes)}` : undefined;
  return (
    <>
      <SettingRow
        label="Сон при простое"
        hint={problem ? <span className="set-err">{problem}</span> : 'Усыпляет свободные сессии без работы и расписания'}
        className="has-switch"
        onToggle={on !== null ? () => onToggle(!on) : undefined}
      >
        <Switch checked={on} label="Сон при простое" onChange={onToggle} />
      </SettingRow>
      {on && (
        <SettingRow label="Время бездействия" hint={customHint} wide>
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

/**
 * «Сессии Claude» → «Черновик на всех устройствах» (T-148, ui/design/draft-sync.md): the text typed in a session's chat
 * field and not sent shows on the PC, the phone and every other board. Off by default; applies at once.
 */
export function DraftSyncRow({ on, problem, onChange }: LimitSleepRowProps) {
  return (
    <SettingRow
      label="Черновик на всех устройствах"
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

/** «Новый чат по Ctrl+Q и «+»» (T-214): the value is `chat_loose` — «В проекте» (off, the default) · «Без проекта» (on). */
const CHAT_PLACE_STEPS: ReadonlyArray<{ value: boolean; label: string }> = [
  { value: false, label: 'В проекте' },
  { value: true, label: 'Без проекта' },
];

/**
 * «Сессии» → «Новый чат по Ctrl+Q и «+»» (T-200, T-214, ui/design/loose-chats.md): «Без проекта» — a chat that
 * belongs to no project — «Сессии» lists it under «Без проекта», below the projects, on every project's board; dragged
 * onto a project, it goes on there. «В проекте» by default, as before. Ctrl+W opens the other kind, so the choice swaps
 * the two keys. Applies to the next chat.
 */
export function ChatLooseRow({ on, problem, onChange }: LimitSleepRowProps) {
  return (
    <SettingRow label="Новый чат по Ctrl+Q и «+»" hint={problem ? <span className="set-err">{problem}</span> : undefined}>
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

/**
 * «Сессии» → «Сообщения агента на телефон» (T-201, ui/design/claude-notify.md): Claude sends the person a message on the
 * phone when asked («напиши, когда тесты пройдут») — the skill qed-notify, `qed notify`. On by default; applies at once.
 * The call «ждёт тебя» does not depend on it — the label says «агента» for that (T-300: no hint).
 */
export function ClaudeNotifyRow({ on, problem, onChange }: LimitSleepRowProps) {
  return (
    <SettingRow
      label="Сообщения агента на телефон"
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

/** What «Названия и связи задач» draws from: the store in the app, samples on local state in the showcase. */
export interface LinkAiProps {
  settings: SettingsResponse | null;
  settingsError: string | null;
  /** the last refused save of `link_model` / `link_profile` / `link_effort`, as a line; null — none */
  saveError?: string | null;
  models: ModelsResponse | null;
  modelsError: string | null;
  /** the person's profiles and the providers (T-211): choices next to Claude Code's models; null — not read yet */
  profiles?: readonly ModelProfile[] | null;
  providers?: readonly Provider[] | null;
  /** the option key (`pickKey`) chosen */
  onModel: (key: string) => void;
  onEffort: (level: EffortLevel) => void;
}

/** The words of a list Claude Code did not give, when there is nothing to show instead. */
function modelsProblem(models: ModelsResponse | null): string | null {
  return models?.problem && !models.models.length ? sentence(MODELS_PROBLEM_LABEL[models.problem] ?? MODELS_PROBLEM_LABEL.failed) : null;
}

/**
 * Why the chosen pick is not one of the list: a profile or a provider's model gone from the settings (the lists are
 * read), a model Claude Code no longer offers (its list is read); null — it is there, or the lists are not read yet.
 */
function pickGone(pick: ModelPick | null, groups: readonly PickGroup[], models: readonly ModelOption[], profiles: readonly ModelProfile[] | null, providers: readonly Provider[] | null): string | null {
  if (!pick) return null;
  const key = pickKey(pick);
  if (groups.some((g) => g.options.some((o) => o.key === key))) return null;
  if ('profile' in pick) return profiles && providers ? 'Этой модели больше нет в выборе → выбери другую.' : null;
  return models.length && pick.model ? 'Этой модели нет в списке Claude Code → выбери другую.' : null;
}

/**
 * «Названия и связи задач»: the model and effort of the background Claude run that names a new task and finds its links.
 * The list is the chat menu's (T-211, `pickGroups`): the profiles, the providers' models, Claude Code's own (GET
 * /api/models); the slider only appears for models with levels or while the list is unavailable. Nothing chosen
 * → what the project's config.yaml gives (opus, medium by default).
 */
export function LinkAiRows({ settings, settingsError, saveError: refused = null, models, modelsError, profiles = null, providers = null, onModel, onEffort }: LinkAiProps) {
  const old = !!settings && oldServer(settings);
  const ready = settings !== null && !settingsError && !old;
  const list = models?.models ?? [];
  // a server before T-211 takes no profile for linking: its choices are Claude Code's models alone
  const own = ready && !noLinkProfile(settings);
  const groups = pickGroups(list, own ? (profiles ?? []) : [], own ? (providers ?? []) : []);
  // a model '' = no --model at all: Claude Code takes its own (its settings, else its default) — an entry of its own, not `default`
  const pick = ready ? linkPick(settings) : null;
  const levels = pickLevels(pick, list, profiles ?? undefined, providers ?? undefined);
  const effort = ready ? pickEffort(settings.settings.link_effort, levels, settings.link_inherited?.effort ?? settings.inherited_effort) : null;

  const problem = old ? OLD_SERVER : (settingsError ?? refused ?? pickGone(pick, groups, list, profiles, providers) ?? modelsError ?? modelsProblem(models));
  const modelHint = problem ? <span className="set-err">{problem}</span> : undefined;
  const noEffort = ready && !problem && !!models && levels.noEffort;
  const effortHint = noEffort ? NO_EFFORT : undefined;
  return (
    <>
      <SettingRow label="Модель" hint={modelHint}>
        <ModelSelect value={pick ? pickKey(pick) : null} groups={groups} shown={pickName(pick, list, profiles ?? undefined, providers ?? undefined)} onChange={onModel} label="Модель для названий и связей" disabled={!ready || !groups.length} />
      </SettingRow>
      <SettingRow label="Глубина размышлений" hint={effortHint} wide>
        {!noEffort && <StepSlider steps={effortSteps(levels.levels.length ? levels.levels : EFFORT_LEVELS)} value={effort} onChange={onEffort} label="Глубина размышлений для названий и связей" disabled={!ready || levels.noEffort} />}
      </SettingRow>
    </>
  );
}

/**
 * «Агент» (T-243, T-253): the main agent ('' — `link_agent` null), or one of them for this work whatever the main
 * one is — a list, not a segment: four names would be ~410 px, a row of the phone ~300 (ui/design/background-agent.md).
 */
const LINK_AGENT_GROUPS: readonly PickGroup[] = [{ label: null, options: AGENT_KINDS.map((a) => ({ key: a, label: LINK_AGENT_LABEL[a] })) }];

/** What «Названия и связи задач» draws on Codex and Antigravity as well (T-243, T-253): their lists, the choice of the agent. */
export interface LinkAgentProps extends LinkAiProps {
  codexModels: CodexModelsResponse | null;
  codexModelsError: string | null;
  /** agy's list (T-253, `AgyModelsResponse`); absent — not asked for (a showcase of Claude's and Codex's rows) */
  agyModels?: AgyModelsResponse | null;
  agyModelsError?: string | null;
  /** the last refused save of `link_agent` / `link_codex_*` / `link_agy_*`, as a line; null — none */
  agentSaveError?: string | null;
  onAgent: (agent: AgentKind | null) => void;
  onCodexModel: (key: string) => void;
  onCodexEffort: (level: CodexEffort) => void;
  onAgyModel?: (key: string) => void;
  onAgyEffort?: (level: AgyEffort) => void;
}

/**
 * «Названия и связи задач» (T-243, ui/design/background-agent.md): who names new tasks, finds their links and writes the
 * conclusions of closed chats — the main agent by default («Если я использую Codex, то всё делает Codex») — and the model
 * and level of that agent: Claude Code's rows as before (`LinkAiRows`), or Codex's list — its own models only (a
 * background run has no relay of the board for a provider) — and its levels, or Antigravity's families and levels
 * (T-253, `AgyPickRows`). Each agent keeps its own choice.
 */
export function LinkAgentRows(p: LinkAgentProps) {
  const { settings, settingsError, agentSaveError = null } = p;
  const old = !!settings && (oldServer(settings) || noLinkAgent(settings));
  const ready = settings !== null && !settingsError && !old;
  const agent = ready ? linkAgentShown(settings) : 'claude';
  const value = ready ? settings.settings.link_agent : undefined;
  const problem = old ? OLD_SERVER : agentSaveError;
  // the main agent named in the choice itself, as the launch agents do: «Основной · Codex» (T-300)
  const main = ready ? `Основной · ${AGENT_LABEL[mainAgentOf(settings)]}` : LINK_AGENT_LABEL.main;
  return (
    <>
      <SettingRow label="Агент" hint={problem ? <span className="set-err">{problem}</span> : undefined}>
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

/** The model and level of Codex for that work: its own models and non-provider profiles; nothing chosen — config.yaml's level when Codex has it. */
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
    />
  );
}

/** The model and level of Antigravity for that work (T-253, T-283): agy's own families and non-provider profiles; nothing chosen — config.yaml's level when the family has it. */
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
  // agy's list only when Antigravity does the work: its first read may start agy (T-251)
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

/** What «Сессии Claude» → «Модель» draws from (T-211): the store in the app, samples in the showcase. */
export interface ChatModelRowProps {
  settings: SettingsResponse | null;
  /** why the settings cannot be shown or the last save of this row was refused, as a line; null — nothing */
  problem: string | null;
  models: ModelsResponse | null;
  modelsError: string | null;
  profiles: readonly ModelProfile[] | null;
  providers: readonly Provider[] | null;
  onChange: (key: string) => void;
}

/**
 * «Сессии Claude» → «Модель» (T-211): what the board's sessions start on — the chat menu's list and «Как в настройках
 * Claude Code» (nothing chosen). A profile or a provider's model — every new session and chat starts on it; a model of
 * Claude Code — every launch without a profile, a conversation gone on with too.
 */
export function ChatModelRow({ settings, problem, models, modelsError, profiles, providers, onChange }: ChatModelRowProps) {
  const old = !!settings && noChatModel(settings);
  const ready = settings !== null && !old;
  const list = models?.models ?? [];
  const groups = pickGroups(list, profiles ?? [], providers ?? []);
  const pick = ready ? chatPick(settings) : null;
  const why = old ? OLD_SERVER : (problem ?? pickGone(pick, groups, list, profiles, providers) ?? modelsError ?? modelsProblem(models));
  return (
    <SettingRow label="Модель" hint={why ? <span className="set-err">{why}</span> : undefined}>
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

/** What «Сервер и сеть» → «Выключить сервер» draws: `phase` of the stop (asking — the question is open, stopping — the request is out), why the last one was refused. */
export interface ServerRowsProps {
  phase: 'idle' | 'asking' | 'stopping';
  /** why the server refused the last stop (or could not be asked); null — none */
  refused: string | null;
  onStop: () => void;
}

/** «Сервер и сеть» → «Выключить сервер»: the row itself, without the action (the showcase renders it on local state). */
export function ServerRows({ phase, refused, onStop }: ServerRowsProps) {
  const hint = refused ? <span className="set-err">Не выключен: {refused}</span> : 'Закроет все сессии';
  return (
    <SettingRow label="Выключить сервер" hint={hint}>
      <button className="btn danger framed" disabled={phase !== 'idle'} onClick={onStop}>
        {phase === 'stopping' ? 'Выключаю…' : 'Выключить'}
      </button>
    </SettingRow>
  );
}

/**
 * «Сервер и сеть» → «Выключить сервер»: stops the server from the board. Live sessions (the server's count, every project) → a question first;
 * accepted → the board gives way to «Сервер QED выключен» (App.tsx) and this window closes with it; refused → why, in
 * the row (and a toast).
 */
function ServerQed() {
  const [phase, setPhase] = useState<ServerRowsProps['phase']>('idle');
  const [refused, setRefused] = useState<string | null>(null);
  // a second click before the first one re-renders must not send a second stop
  const running = useRef(false);
  // the window can close while the server counts its sessions: then no question pops up over the board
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

/** The first prompt of the chat «Изменить» opens: the skill that changes the project's release with Claude (T-067). */
export const RELEASE_CHAT_PROMPT = '/qed-release';

/** What «Задачи и выкладка» → «Выкладка» draws: the release section of the open project (undefined — a server older than it). */
export interface ReleaseRowsProps {
  release: ReleaseConfig | undefined;
  onChange: () => void;
}

/**
 * «Задачи и выкладка» → «Выкладка» (T-067): what «Готово» does in the open project after the merge — the `release` section of its
 * config.yaml in one line. Nobody edits it by hand: «Изменить» opens a chat with Claude of this project already on it.
 */
export function ReleaseRows({ release, onChange }: ReleaseRowsProps) {
  const hint = release ? (
    `${sentence(releaseSummary(release))}.`
  ) : (
    <span className="set-err">{OLD_SERVER}</span>
  );
  return (
    <SettingRow label={hint}>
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

type TextPreference = 'blocked_mcps' | 'time_zone' | 'agy_bridge_family' | 'update_source';

function PreferenceText({ field, label, hint, placeholder }: { field: TextPreference; label: string; hint: string; placeholder?: string }) {
  const saved = useStore((s) => s.settings?.settings[field]);
  const error = saveError(useStore((s) => s.settingsSaveError), [field]);
  const [draft, setDraft] = useState<string | null>(null);
  if (saved === undefined) return null;
  const value = Array.isArray(saved) ? saved.join(', ') : saved ?? '';
  return (
    <SettingRow label={label} wide hint={error ? <span className="set-err">{error}</span> : hint}>
      <form className="remote-key" onSubmit={(event) => {
        event.preventDefault();
        if (draft === null) return;
        const next = draft.trim();
        if (field === 'blocked_mcps') choose({ blocked_mcps: [...new Set(next.split(/[,\s]+/).filter(Boolean))] });
        else choose({ [field]: next || null });
        setDraft(null);
      }}>
        <input aria-label={label} className="input" placeholder={placeholder} autoComplete="off" spellCheck={false}
          value={draft ?? value} onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && draft !== null) {
              e.stopPropagation();
              setDraft(null);
            }
          }} />
        <button className="btn" type="submit" disabled={draft === null || draft.trim() === value}>Сохранить</button>
      </form>
    </SettingRow>
  );
}

type StorageDirPreference = 'projects_dir' | 'artifacts_dir';

function StorageDirInput({ field, effectiveField, label, defaultHint }: { field: StorageDirPreference; effectiveField: 'effective_projects_dir' | 'effective_artifacts_dir'; label: string; defaultHint: string }) {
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
    `Пустое поле возвращает автовыбор${suffix ? `; внутри reports/ и scratch/` : ''}`
  );
  return (
    <SettingRow label={label} wide hint={hint}>
      <form className="remote-key" onSubmit={(event) => {
        event.preventDefault();
        if (draft === null) return;
        const next = draft.trim();
        choose({ [field]: next || null });
        setDraft(null);
      }}>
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
        <button className="btn" type="submit" disabled={draft === null || draft.trim() === value}>Сохранить</button>
      </form>
    </SettingRow>
  );
}

type SwitchPreference = 'git_skip_hooks' | 'git_trust_directories' | 'updates_enabled' | 'agent_permissions' | 'board_subagents' | 'protect_home_root';
function PreferenceSwitch({ field, label, hint, rowToggle = false }: { field: SwitchPreference; label: string; hint?: string; rowToggle?: boolean }) {
  const saved = useStore((s) => s.settings?.settings[field]);
  const settingsError = useStore((s) => s.settingsError);
  const error = settingsError ?? saveError(useStore((s) => s.settingsSaveError), [field]);
  if (saved === undefined) return null;
  const on = settingsError ? null : saved === true || saved === 'full';
  const apply = (next: boolean) => choose(field === 'agent_permissions' ? { agent_permissions: next ? 'full' : 'safe' } : { [field]: next });
  return (
    <SettingRow
      label={label}
      hint={error ? <span className="set-err">{error}</span> : hint}
      className="has-switch"
      onToggle={rowToggle && on !== null ? () => apply(!on) : undefined}
    >
      <Switch checked={on} label={label} onChange={apply} />
    </SettingRow>
  );
}

function SessionPolicy() {
  const canSettings = useCanSettings();
  if (!canSettings) return null;
  return (
    <>
      <PreferenceSwitch field="agent_permissions" label="Полный доступ агентов" hint="Позволяет менять файлы и выполнять команды без подтверждения в новых сессиях" />
      <PreferenceSwitch
        field="board_subagents"
        label="Субагенты через доску QED"
        hint="Обычные субагенты всех сред идут в живые чаты доски, спец-инструменты остаются встроенными"
        rowToggle
      />
      <PreferenceSwitch
        field="protect_home_root"
        label="Защита корня домашней папки"
        hint="Запрещает агентам писать файлы и новые папки в корень ~ и системные папки ОС"
        rowToggle
      />
      <StorageDirInput field="projects_dir" effectiveField="effective_projects_dir" label="Папка проектов" defaultHint="Автовыбор" />
      <StorageDirInput field="artifacts_dir" effectiveField="effective_artifacts_dir" label="Папка отчётов и черновиков" defaultHint="По умолчанию" />
      <PreferenceText field="blocked_mcps" label="Отключённые серверы MCP" hint="Укажи имена через запятую. Пустое поле оставляет все серверы включёнными" />
      <PreferenceText field="time_zone" label="Часовой пояс задач" hint="Укажи город в формате IANA или оставь пустым для времени компьютера" placeholder="Например, Asia/Tokyo" />
      <PreferenceText field="agy_bridge_family" label="Семейство моделей Antigravity" hint="Для подключения сторонних моделей через Antigravity" placeholder="По умолчанию" />
    </>
  );
}

/** Program-wide network, update and git policies; stopping the server stays PC-only. */
function NetworkRows() {
  const proxy = useVoiceShown();
  const pc = usePcBoard();
  const canSettings = useCanSettings();
  return (
    <>
      {proxy && <ProxyRow />}
      {canSettings && (
        <>
          <PreferenceSwitch field="updates_enabled" label="Проверять обновления QED на GitHub" rowToggle />
          <PreferenceText field="update_source" label="Источник обновлений" hint="Укажи доверенный проект GitHub. По умолчанию используется источник установленной копии" placeholder="владелец/проект" />
          <PreferenceSwitch field="git_trust_directories" label="Доверять папкам других владельцев" hint="Добавляет такие проекты в доверенные для всех программ, работающих с git" />
          <PreferenceSwitch field="git_skip_hooks" label="Пропускать проверки git" hint="При записи изменений QED пропускает проверки проекта перед коммитом" />
        </>
      )}
      {pc && <ServerQed />}
    </>
  );
}

/** A paired device without the «Настройки» right sees where network preferences are managed. */
function useDeviceNetworkShown(): boolean {
  const canSettings = useCanSettings();
  const proxy = useVoiceShown();
  return !canSettings && proxy;
}
const useDeviceShown = () => !usePcBoard();

/**
 * The themes of the window (T-188, the analysis T-102), in the order of the column; each setting comes with its own task.
 * The PC has «Телефон и другие устройства» (pairing, the devices, the address in one line, ui/design/devices.md) and
 * «Сервер и сеть»; a paired device manages its own notifications and pairing.
 */
export const SETTINGS_THEMES: SettingsTheme[] = [
  // the sessions of every agent (T-229, T-249): the common rows, then each agent's own list; the id stays — the theme chosen last
  {
    id: 'claude',
    title: 'Сессии',
    scope: 'app',
    // the main agent's list first (T-243, T-249): `agentOrder` by `agent`
    sections: [
      { id: 'sessions', Body: SessionRows },
      { id: 'claude', title: 'Claude Code', Body: ClaudeSessions, agent: 'claude' },
      { id: 'codex', title: 'Codex', Body: CodexSessions, agent: 'codex' },
      // T-251: its model and level (AgySettings.tsx), shown whichever agent is the main one, as Codex's
      { id: 'antigravity', title: 'Antigravity', Body: AgySessions, agent: 'antigravity' },
    ],
  },
  {
    id: 'models',
    title: 'Модели',
    scope: 'app',
    sections: [
      // other services' models for the sessions, through a profile (T-134)
      { id: 'providers', title: 'Провайдеры', Body: ProvidersSettings },
      // a model with instructions of its own, chosen in the chat's model menu (T-081)
      { id: 'profiles', title: 'Профили', Body: ProfilesSettings },
    ],
  },
  // a subagent on a model of its own for a part of the work, by the topic, a rewrite of the architecture or a dead end (T-293)
  {
    id: 'roles',
    title: 'Роли агентов',
    scope: 'app',
    sections: [
      { id: 'presets', title: 'Готовые', Body: PresetRoles },
      { id: 'own', title: 'Свои', Body: OwnRoles },
      { id: 'context', title: 'Контекст сессии', Body: RolesContextPreview },
      { id: 'log', title: 'Журнал вызовов', Body: RoleCallLog },
    ],
  },
  // built-in QED skills: temporary off/on switch for optional skills without deleting files, core skills protected (T-351)
  {
    id: 'skills',
    title: 'Встроенные скиллы',
    scope: 'app',
    sections: [
      { id: 'optional', title: 'Дополнительные', Body: OptionalSkillsRows },
      { id: 'core', title: 'Базовые', Body: CoreSkillsRows },
    ],
  },
  { id: 'link', title: 'Названия и связи', scope: 'app', sections: [{ id: 'link', Body: LinkAi }] },
  // Codex and Antigravity for the second opinion (T-072): there while the server knows them
  { id: 'review', title: 'Второе мнение', scope: 'app', sections: [{ id: 'helpers', Body: OtherModels }], useShown: useOtherModelsShown },
  // the voice input of the chat through OpenRouter or Codex (T-105, T-169): there while the server knows it
  { id: 'voice', title: 'Голосовой ввод', scope: 'app', sections: [{ id: 'voice', Body: VoiceSettings }], useShown: useVoiceShown },
  // optional work activity tracker & local Discord Rich Presence (T-316, off by default)
  { id: 'discord', title: 'Статус в Discord', scope: 'app', sections: [{ id: 'discord', Body: DiscordSettings }] },
  { id: 'devices', title: 'Устройства', scope: 'app', sections: [{ id: 'devices', Body: PcAccess }], useShown: usePcBoard },
  { id: 'network', title: 'Сервер и сеть', scope: 'app', sections: [{ id: 'network', Body: NetworkRows }], useShown: useCanSettings },
  { id: 'net', title: 'Сеть', scope: 'app', sections: [{ id: 'network', Body: NetworkRows }], useShown: useDeviceNetworkShown },
  {
    id: 'view',
    title: 'Внешний вид',
    scope: 'local',
    sections: [
      { id: 'winter', Body: WinterAppearance },
      { id: 'view', title: 'Панели и звук', Body: ViewSettings },
    ],
  },
  { id: 'device', title: 'Устройства', scope: 'local', sections: [{ id: 'device', Body: DeviceAccess }], useShown: useDeviceShown },
  { id: 'project', title: 'Выкладка', scope: 'project', sections: [{ id: 'project', Body: ProjectRelease }], useShown: useProjectShown },
];

/** The headings of the column: this computer is «это устройство» on a paired one; the project — by the board's name for it. */
function useScopeTitles(): Record<SettingsScope, string> {
  const device = useAccess(isDevice);
  const prefs = useStore((s) => s.projects);
  const root = useStore((s) => s.repo?.root ?? null);
  return {
    app: 'Вся программа',
    local: device ? 'Это устройство' : 'Этот компьютер',
    project: root ? `Проект ${projectName(prefs, root)}` : 'Проект',
  };
}

/**
 * The themes shown: one `useShown` per theme, in the same order on every render — the list is a constant of the module
 * (or of a showcase sheet), so the hooks never change places.
 */
function useShownThemes(themes: readonly SettingsTheme[]): SettingsTheme[] {
  const shown = themes.map((t) => (t.useShown ?? always)());
  return themes.filter((_, i) => shown[i]);
}

/**
 * One setting: what it is and what it changes on the left, its control on the right (under the text when narrow).
 * `wide` — a control that needs the width (a slider): always under the text, across the row. The hint describes the
 * group, so a screen reader reads it — an error in it too — on the way into the control.
 */
export function SettingRow({ label, hint, wide = false, className, onToggle, children }: { label: ReactNode; hint?: ReactNode; wide?: boolean; className?: string; onToggle?: () => void; children?: ReactNode }) {
  const id = useId();
  const hintId = useId();
  return (
    <div
      className={`set-row${wide ? ' wide' : ''}${onToggle ? ' clickable' : ''}${className ? ` ${className}` : ''}`}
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
    <button className="btn icon ghost" onClick={onClose} title="Закрыть (Esc)" aria-label="Закрыть настройки">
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

/** One section; its own component, so the section's `useShown` hook is called in the same place on every render. */
function SectionBlock({ section: { title, note, Body, useShown = always } }: { section: SettingsSection }) {
  if (!useShown()) return null;
  return (
    <section>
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

/** The window itself without the <dialog>: the column of themes and one theme, or the phone's list and one theme. */
export function ThemesView({ themes, scopeTitles, current, narrow, onSelect, onClose }: ThemesViewProps) {
  if (!themes.length) return <SettingsView sections={[]} onClose={onClose} />;
  const groups: ThemeGroup[] = SETTINGS_SCOPES.map((scope) => ({ scope, title: scopeTitles[scope], themes: themes.filter((t) => t.scope === scope) })).filter((g) => g.themes.length > 0);
  const page = themes.find((t) => t.id === current) ?? null;
  return narrow ? (
    <ThemeList groups={groups} page={page} onSelect={onSelect} onClose={onClose} />
  ) : (
    <ThemeColumn groups={groups} page={page ?? themes[0]} onSelect={onSelect} onClose={onClose} />
  );
}

/** A theme's sections, one under another; the agents' own lists — the main agent's first (`agentOrder`). */
function ThemeBody({ theme }: { theme: SettingsTheme }) {
  const main = useMainAgent();
  const pc = usePcBoard();
  const canSettings = useCanSettings();
  // Match deviceRoutes: an authenticated device needs the «Настройки» right to edit host settings,
  // while PC device management stays strictly on the PC.
  if ((!canSettings && theme.scope === 'app') || (!pc && theme.id === 'devices')) {
    const name = theme.id === 'net' ? 'Сервер и сеть' : theme.title;
    return <div className="empty-line">Открой на компьютере «Настройки» → «{name}»</div>;
  }
  const sections = (
    <>
      {agentOrder(theme.sections, main).map((s) => (
        <SectionBlock key={s.id} section={s} />
      ))}
    </>
  );
  return theme.id === 'roles' ? <RolesAvailability>{sections}</RolesAvailability> : sections;
}

interface ThemePartProps {
  groups: ThemeGroup[];
  onSelect: (id: string | null) => void;
  onClose?: () => void;
}

/**
 * The PC: the column of themes on the left under the headings of their groups, the chosen theme on the right. The
 * column is one stop of Tab (the chosen row); ↑ ↓ Home End go along it and open the theme at once. A theme opens at its
 * top, its rows afresh (`key`).
 */
function ThemeColumn({ groups, page, onSelect, onClose }: ThemePartProps & { page: SettingsTheme }) {
  const nav = useRef<HTMLElement>(null);
  const titleId = useId();
  const keys = (e: KeyboardEvent<HTMLElement>) => {
    const items = [...(nav.current?.querySelectorAll<HTMLButtonElement>('.set-nav-item') ?? [])];
    const at = items.findIndex((b) => b === document.activeElement);
    if (at < 0) return;
    const last = items.length - 1;
    const to = e.key === 'ArrowDown' ? Math.min(at + 1, last) : e.key === 'ArrowUp' ? Math.max(at - 1, 0) : e.key === 'Home' ? 0 : e.key === 'End' ? last : -1;
    if (to < 0) return;
    e.preventDefault();
    items[to].focus();
    const id = items[to].dataset.id;
    if (id) onSelect(id);
  };
  return (
    <div className="modal-box">
      <div className="modal-head">
        <h2>Настройки</h2>
        <span className="spacer" />
        <CloseButton onClose={onClose} />
      </div>
      <div className="set-split">
        <nav ref={nav} className="set-nav" aria-label="Темы настроек" onKeyDown={keys}>
          {groups.map((g) => (
            <div key={g.scope} className="set-nav-group" role="group" aria-label={g.title}>
              <div className="set-nav-cap" title={g.title} aria-hidden>
                {g.title}
              </div>
              {g.themes.map((t) => {
                const on = t.id === page.id;
                return (
                  <button key={t.id} type="button" className={`set-nav-item${on ? ' on' : ''}`} aria-current={on ? 'true' : undefined} tabIndex={on ? 0 : -1} data-id={t.id} onClick={() => onSelect(t.id)}>
                    {t.title}
                  </button>
                );
              })}
            </div>
          ))}
        </nav>
        <div key={page.id} className="modal-body set-page" role="region" aria-labelledby={titleId}>
          <h3 className="set-page-title" id={titleId}>
            {page.title}
          </h3>
          <ThemeBody theme={page} />
        </div>
      </div>
    </div>
  );
}

/**
 * The phone: the themes as a list under the headings of their groups; a theme takes the window with «назад» in its
 * head. The focus follows: into a theme — on «назад», back — on the theme's row (not on the first open: the dialog puts
 * it on «закрыть» itself).
 */
function ThemeList({ groups, page, onSelect, onClose }: ThemePartProps & { page: SettingsTheme | null }) {
  const back = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  /** the theme of the last render; undefined — none yet */
  const was = useRef<string | null | undefined>(undefined);
  const id = page?.id ?? null;
  useEffect(() => {
    const from = was.current;
    was.current = id;
    if (from === undefined || from === id) return;
    if (id) back.current?.focus();
    else if (from) list.current?.querySelector<HTMLButtonElement>(`[data-id="${CSS.escape(from)}"]`)?.focus();
  }, [id]);
  if (page) {
    return (
      <div className="modal-box">
        <div className="modal-head set-back">
          <button ref={back} className="btn icon ghost" onClick={() => onSelect(null)} title="К темам" aria-label="Назад к темам настроек">
            <IcArrowLeft />
          </button>
          <h2>{page.title}</h2>
          <span className="spacer" />
          <CloseButton onClose={onClose} />
        </div>
        <div key={page.id} className="modal-body">
          <ThemeBody theme={page} />
        </div>
      </div>
    );
  }
  return (
    <div className="modal-box">
      <div className="modal-head">
        <h2>Настройки</h2>
        <span className="spacer" />
        <CloseButton onClose={onClose} />
      </div>
      <div className="modal-body" ref={list}>
        {groups.map((g) => (
          <section key={g.scope}>
            <h3 className="section-label">{g.title}</h3>
            <div className="set-list">
              {g.themes.map((t) => (
                <button key={t.id} type="button" className="set-row set-theme" data-id={t.id} onClick={() => onSelect(t.id)}>
                  <span className="set-label">{t.title}</span>
                  <IcChevronRight size={16} />
                </button>
              ))}
            </div>
          </section>
        ))}
      </div>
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
  /** the press closed an open list: its click must not reach what lies under it */
  const swallowClick = useRef(false);
  // before the first paint: a <dialog> that is not open yet is not shown at all (no flash in the page flow)
  useLayoutEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
  }, []);
  // the copy read at start may be old (another board changed it, the server restarted): read again on every open
  useEffect(() => {
    void loadSettings();
    void loadModels();
    void loadCodexModels();
    void loadProfiles();
    void loadProviders();
    // the server looks again whether Codex and Antigravity are installed (one may have been installed meanwhile)
    void loadHelpers();
    void loadVoice();
    void loadVoiceModels();
    if (isDevice(getAccess())) {
      void remoteRest
        .me()
        .then((m) => {
          if (m.where === 'device') setMe(m);
        })
        .catch(() => undefined);
    }
  }, []);
  // every way out closes the <dialog> itself: the browser returns the focus to the gear, then `close` updates the store
  const close = () => ref.current?.close();
  return (
    <dialog
      ref={ref}
      className="modal settings"
      aria-label="Настройки"
      onCancel={(e) => {
        if (isVoiceHotkeyCapturing()) e.preventDefault();
      }}
      onClose={() => setSettingsOpen(false)}
      // A press outside an open model list only closes the list (the browser does it): Chrome lets the press through, so
      // it would also move the slider under it or, on the backdrop, close the window. Esc already closes only the list.
      onPointerDownCapture={(e) => {
        const open = openSelect(ref.current);
        swallowClick.current = !!open && !open.contains(e.target as Node);
        if (swallowClick.current) {
          e.preventDefault();
          e.stopPropagation();
        }
      }}
      onPointerUpCapture={() => {
        // a press released without a click (dragged away) must not eat the next click
        if (swallowClick.current) setTimeout(() => (swallowClick.current = false), 0);
      }}
      onClickCapture={(e) => {
        if (!swallowClick.current) return;
        swallowClick.current = false;
        e.preventDefault();
        e.stopPropagation();
      }}
      // a click outside closes; a text selection dragged out of the window does not
      onMouseDown={(e) => {
        pressedOutside.current = outside(e);
      }}
      onClick={(e) => {
        if (pressedOutside.current && outside(e)) close();
        pressedOutside.current = false;
      }}
    >
      <SettingsThemes onClose={close} />
    </dialog>
  );
}

/** The theme chosen last in this page's life: the PC's window opens on it again. */
let lastTheme: string | null = null;

/** The window's content from the store: the PC opens on the last theme, the phone on its list (closing clears the store's theme). */
function SettingsThemes({ onClose }: { onClose: () => void }) {
  const themes = useShownThemes(SETTINGS_THEMES);
  const scopeTitles = useScopeTitles();
  const narrow = useMedia(PHONE_QUERY);
  const current = useStore((s) => s.settingsTheme);
  const select = (id: string | null) => {
    if (id) lastTheme = id;
    setSettingsTheme(id);
  };
  return <ThemesView themes={themes} scopeTitles={scopeTitles} current={narrow ? current : (current ?? lastTheme)} narrow={narrow} onSelect={select} onClose={onClose} />;
}
