/**
 * UI state: one immutable object + useSyncExternalStore. No Redux/Zustand.
 * Server data (tasks/records/sessions) is replaced wholesale on `state` and patched by deltas;
 * pty bytes never pass through here (see terminals.ts).
 */
import { useSyncExternalStore } from 'react';
import { setStartAtTimeZoneReader } from '@shared/startat';
import { END_REASON_CHAT_CLOSED, END_REASON_TASK_CLOSED, isIdleAsleep } from '@shared/api';
import type {
  AccountLoginView,
  AccountsResponse,
  AccountView,
  AgentAccountsGroup,
  AgentKind,
  AiSetup,
  AppState,
  AwaySession,
  AgyModelsResponse,
  CodexModelsResponse,
  DocsJob,
  Graph,
  HelperInfo,
  HelperLimitsResponse,
  LimitSleep,
  LimitsResponse,
  MergeWait,
  ModelsResponse,
  ProfilesResponse,
  RolesResponse,
  ProjectPrefs,
  ProviderPoolSnapshot,
  ProvidersResponse,
  RecordSummary,
  ReleaseRun,
  RemoteStatus,
  RepoInfo,
  ServerBuild,
  ServerMessage,
  SessionInfo,
  SessionOrder,
  SessionState,
  SettingsResponse,
  StatsSummaryResponse,
  Task,
  TaskStatus,
  UpdateState,
  VoiceModelsResponse,
  VoiceStatus,
} from '@shared/api';
import { taskRef, type SessionsOrder } from '@shared/labels';
import { neighbourTab, parseDockPlace, sessionOnScreen, startDockWidth, type DockPlace } from './lib/dockplace';
import { PHONE_QUERY, matches, parseBoardTab, type BoardTab } from './lib/mobile';
import { parseOrders, type ColumnOrder, type ColumnOrders } from './lib/order';
import { nextTabAfterClose } from './lib/phonesessions';
import { NO_PREFS, orderProjects, prefsOf, projectKey, sameRoot } from './lib/projects';
import { parseSessionsOrder, startSessListWidth, startSessPanelWidth } from './lib/sessionlist';
import { NO_SESSION_ORDER, orderListFor, orderTabs, sessionOrderOf, sortByOrder } from './lib/sessionorder';
import { share, shareMap, shareSet } from './lib/share';
import { crossingsOf, fixingOf } from './lib/plans';
import type { OverlapAlert, TaskPlan } from '@shared/api';
import { keepBodies } from './lib/taskbody';
import { callsPerson, taskHoldOf, type BoardHolds, type TaskHold } from './lib/sessionstate';
import { isChat } from './lib/text';

/** «Сессии» (T-108): the sessions over the whole screen under the header — the list, the chat or terminal, the task. */
export type View = 'board' | 'graph' | 'sessions';
export type Conn = 'connecting' | 'open' | 'closed';
export interface Toast {
  id: number;
  /** success — green: a task closed by itself (its session ended, the tab went) */
  level: 'info' | 'success' | 'warn' | 'error';
  message: string;
  /** fading out (ui/design/motion.md); removed after --t-base */
  leaving?: boolean;
}
/** What a tab of the dock shows: the session's chat (T-053) or its terminal. */
export type TabView = 'chat' | 'term';

export interface DockState {
  open: boolean;
  height: number;
  /** where the PC keeps the panel (T-108, lib/dockplace.ts), kept by the browser; the phone ignores it */
  place: DockPlace;
  /** the right column's width as dragged; the window clamps it when drawn (`clampDockWidth`) */
  width: number;
  active: string | null;
  /** session ids in tab order */
  tabs: string[];
  /**
   * by session id: the tabs switched to the terminal (or back to the chat); absent — the chat. Kept by session, not by
   * project: the tabs of a project left and come back keep theirs (`projectDocks`); a closed tab forgets its own
   */
  views: Readonly<Record<string, TabView>>;
}

/** The tabs a project had when the board left it, and the active one: they come back with the project (T-030). */
export interface ProjectDock {
  tabs: string[];
  active: string | null;
}

export interface UiState {
  conn: Conn;
  /** first `state` message received */
  loaded: boolean;
  repo: RepoInfo | null;
  recent: string[];
  tasks: Task[];
  records: RecordSummary[];
  sessions: SessionInfo[];
  /** live & recent child subagent sessions (`AppState.subagents`, WS `session` with `parent_session`; T-274): never in tabs, cards or SessionList */
  childSessions: ReadonlyMap<string, SessionInfo>;
  /**
   * live sessions of the other projects (`AppState.away`, WS `away`): the server's terminals of the projects not on
   * screen — counted in «Ждут тебя», «(N) QED» and the sound, never mixed into `sessions` (task ids repeat across projects)
   */
  away: AwaySession[];
  /** «Открытые» of the project menu: keys of the projects with live sessions, in the order they opened (`orderProjects`) */
  projectOrder: readonly string[];
  /** the pinned projects and own names (`AppState.projects`, T-076): what the menu shows at once after a change */
  projects: ProjectPrefs;
  /**
   * changes of `projects` the server has not answered yet: while any is out, a state from the server keeps the board's
   * `projects` — a state sent before the change landed would put the old order back for a moment
   */
  projectsHold: number;
  /** manual session order per group (`AppState.session_order`, WS `session-order`; T-324) */
  sessionOrder: SessionOrder;
  /** changes of `sessionOrder` the server has not answered yet (same pattern as `projectsHold`) */
  sessionOrderHold: number;
  /** by project key: the tabs of the projects left during this visit — they come back on return (`applyState`) */
  projectDocks: ReadonlyMap<string, ProjectDock>;
  graph: Graph;
  linking: ReadonlySet<string>;
  /** task id → the last release after its closing (`AppState.releases`, WS `release`; T-067): the card in «Готово» shows it */
  releases: ReadonlyMap<string, ReleaseRun>;
  /** task id → why its branch waits in the merge queue (`AppState.merge_waits`, T-193): the card says it */
  mergeWaits: ReadonlyMap<string, MergeWait>;
  /** task id → ISO start time while actively merging or running merge checks (`AppState.merging`, WS `merging`, T-378) */
  merging: ReadonlyMap<string, string>;
  /** task id → the plan note of its session (`AppState.plans`, T-239): the card in «В работе» says what it does */
  plans: ReadonlyMap<string, TaskPlan>;
  /** task id → where it and other tasks in work change one place (`AppState.overlaps`, T-239) */
  crossings: ReadonlyMap<string, readonly OverlapAlert[]>;
  /** task id → «Чинит для всех: …» (`AppState.fixing`, T-239) */
  fixing: ReadonlyMap<string, string>;
  /** the build of QED on disk against the server (`AppState.build`, T-193): «Перезапусти сервер QED»; null — an older server */
  build: ServerBuild | null;
  /**
   * task id → its pictures, file names in order (`AppState.images`, WS `task-images`; T-094): the card shows their
   * number, the panel the pictures themselves; a task without pictures is not here
   */
  images: ReadonlyMap<string, readonly string[]>;
  /**
   * Review models as the server knows them (`AppState.helpers`, WS `helpers`; T-395): «Ревью» in
   * settings and on the task panel; null — the server is older than them (hidden)
   */
  helpers: HelperInfo[] | null;
  /**
   * the board's sessions sleep at the limit until the reset (`AppState.limit_sleep`, WS `limit-sleep`; T-101): the window
   * «Агенты спят» and the line in the limits card; null — they do not (or the server is older than it)
   */
  limitSleep: LimitSleep | null;
  /** `since` of the sleep whose window was closed on this board: the same sleep does not open it again */
  limitSleepSeen: string | null;
  /**
   * the board's sessions on Codex sleep at Codex's own limit (`AppState.codex_limit_sleep`, WS `codex-limit-sleep`;
   * T-232): its own window and line, as Claude's; null — they do not (or the server is older than it)
   */
  codexLimitSleep: LimitSleep | null;
  /** the same as `limitSleepSeen`, of the sleep at Codex's limit */
  codexLimitSleepSeen: string | null;
  /** the board's sessions on Antigravity sleep at Antigravity's own limit (`AppState.agy_limit_sleep`, WS `agy-limit-sleep`; T-252, T-283) */
  agyLimitSleep: LimitSleep | null;
  /** the same as `limitSleepSeen`, of the sleep at Antigravity's limit */
  agyLimitSleepSeen: string | null;
  /**
   * QED's own version, a newer release and the update going (`AppState.update`, WS `update`; T-184): «Обновить до X» in
   * the header, the reload after an update; null — the server is older than it
   */
  update: UpdateState | null;
  /** limits of the connected models (GET /api/helpers/limits, WS `helper-limits`); null until the first answer */
  helperLimits: HelperLimitsResponse | null;
  /** official harness accounts across Claude Code, Codex and Antigravity (`AppState.accounts`, WS `accounts` / `account-login`; T-418) */
  accounts: AccountsResponse | null;
  /** the server could not be asked for them (it is down): the gauge and the card mark the numbers as old */
  helperLimitsDown: boolean;
  /** Date.now() of the last fresh limits of the models (an answer or a WS push): the poll asks only when older */
  helperLimitsAt: number;
  /** task id → last link error */
  linkErrors: ReadonlyMap<string, string>;
  /** task id → 409 lines from PATCH done */
  doneErrors: ReadonlyMap<string, string[]>;
  view: View;
  graphVisible: boolean;
  /** «все проекты» in «Сессии» (T-112): the list shows the other projects' live sessions too; kept by the browser */
  sessionsAll: boolean;
  /** the order of the list of «Сессии» (T-180, lib/sessionlist.ts): by state, by projects, in one run; kept by the browser */
  sessionsOrder: SessionsOrder;
  /** the width of the list of «Сессии» as dragged (T-180; the window clamps it when drawn); kept by the browser */
  sessListWidth: number;
  /** the width of the task panel in «Сессии» as dragged (T-361; the window clamps it when drawn); kept by the browser */
  sessPanelWidth: number;
  /**
   * «Смена проекта ведёт на доску» (T-127): another project chosen in the header's menu while «Сессии» is shown opens
   * the board; this PC's choice, off by default, kept by the browser
   */
  boardOnSwitch: boolean;
  search: string;
  /** the order of the cards in each board column (lib/order.ts), kept by the browser */
  order: ColumnOrders;
  /** the column the phone's board shows (its tabs, ui/design/phone.md §«Вёрстка телефона»), kept by the browser */
  boardTab: BoardTab;
  /** the phone's sheet «Новая задача» (NewTask.tsx) is open over the board */
  newTaskOpen: boolean;
  /** task shown in the side panel */
  selected: string | null;
  /**
   * the panel came without its entrance: the phone opened it from the number over a session (T-135) — fading in, it
   * would let the board show through for a moment between the session and the card
   */
  panelInstant: boolean;
  /**
   * the phone's list of sessions (T-135, ui/design/phone-sessions.md) is open: it drops from the strip over a session,
   * rises from the summary under the board
   */
  pickerOpen: boolean;
  /** record opened inside the panel */
  panelRecord: string | null;
  /** a card was dropped on «Отменённые»: the panel of this task opens its cancel-reason row */
  dropAsk: string | null;
  /** «Удалить задачу» of the card's menu (T-111): the panel of this task opens its row that asks to confirm */
  deleteAsk: string | null;
  /** tasks with a board/panel action in flight (start, pause, «Готово», cancel): every entry point refuses a second one */
  busy: ReadonlySet<string>;
  /** the menu of the right mouse button (CardActions.tsx) is open for this card, its corner at the pointer; null — closed */
  cardMenu: CardMenuAt | null;
  dock: DockState;
  /** session ids that turned waiting/needs_input and were not looked at yet */
  attention: ReadonlySet<string>;
  /** tab briefly highlighted after the UI typed into it (e.g. «Готово» → /qed-done) */
  flash: string | null;
  toasts: Toast[];
  sound: boolean;
  /** the settings window (Settings.tsx) is open over the screen */
  settingsOpen: boolean;
  /**
   * the theme the settings window shows (T-188, ui/design/settings.md); null — none chosen: the PC shows the last one,
   * the phone its list of themes. Closing the window clears it — the phone opens on the list again
   */
  settingsTheme: string | null;
  /**
   * the edit window (EditTask.tsx) is open for this task of the open project; null — closed. It closes with the task:
   * a removed task, another project (its T-003 is another task) — a save must never land on a task it was not opened for
   */
  editing: string | null;
  /** board settings (GET /api/settings, settings.ts) as the slider shows them; null until the first answer */
  settings: SettingsResponse | null;
  /** why the settings could not be read (server down, server too old); null = read */
  settingsError: string | null;
  /** the last save the server refused: which settings and why — shown in their rows (a toast stays under the window) */
  settingsSaveError: { keys: string[]; message: string } | null;
  /** the models Claude Code offers (GET /api/models, settings.ts) — the list of «Модель» in the settings window */
  models: ModelsResponse | null;
  /** why the list could not be asked for at all (server down, server too old); null = asked */
  modelsError: string | null;
  /** the models Codex offers (T-229, GET /api/codex/models, settings.ts) — «Codex» → «Модель» and a Codex session's menu */
  codexModels: CodexModelsResponse | null;
  /** why Codex's list could not be asked for at all (server down, server too old); null = asked */
  codexModelsError: string | null;
  /** the models Antigravity offers (T-251, GET /api/agy/models, settings.ts) — «Antigravity» → «Модель» and its session's menu */
  agyModels: AgyModelsResponse | null;
  /** why Antigravity's list could not be asked for at all (server down, server too old); null = asked */
  agyModelsError: string | null;
  /**
   * the model profiles (T-081, profiles.ts): a model with a prompt of its own — rows of the settings and the top of the
   * chat's model menu; null — not read yet (or a server older than them: then there are none)
   */
  profiles: ProfilesResponse | null;
  /** the agent roles (T-293, roles.ts): rows of «Роли агентов»; null — not read yet (or a server older than them: none) */
  roles: RolesResponse | null;
  /**
   * the model providers (T-134, providers.ts): other services' models for the sessions — rows of the settings, the
   * models a profile may take, the prices of a session's money; null — not read yet
   */
  providers: ProvidersResponse | null;
  /** live in-memory token pool status & switch events per provider id (T-417) */
  providerRuntime: Readonly<Record<string, ProviderPoolSnapshot>>;
  /** why the list could not be read (`PROVIDERS_OLD` — a server older than the providers); null = read */
  providersError: string | null;
  /** «Разобрать документацию» of a provider (by its id): the job as the server told it last; the board asks while it runs */
  docsJobs: Readonly<Record<string, DocsJob>>;
  /** «Пояснить нейронке» (T-143, providers.ts): the network's runs as the server told them last; the board asks while one runs */
  aiSetups: readonly AiSetup[];
  /**
   * the voice input of the chat (T-105, voice/settings.ts): the key (masked), the model and the proxy of OpenRouter;
   * null — not read yet, or a server older than the voice input (the chat then shows no microphone)
   */
  voice: VoiceStatus | null;
  /** OpenRouter's models of speech to text (GET /api/voice/models), read when the settings window opens */
  voiceModels: VoiceModelsResponse | null;
  /** Claude subscription limits (GET /api/limits); null until the first answer */
  limits: LimitsResponse | null;
  /** the server could not be asked at all (it is down): the limits block says so instead of old numbers */
  limitsDown: boolean;
  /** full-width usage statistics screen open under the header (T-401) */
  statsOpen: boolean;
  /** lightweight streak & indexing summary for the header button and LimitsCard footer (T-401) */
  statsSummary: StatsSummaryResponse | null;
  /**
   * the server was switched off from this board (Settings → «Сервер QED»): the board gives way to «Сервер QED выключен»
   * until the server is back — the first `state` of a connection opened after the stop (`markServerStopped`)
   */
  serverStopped: boolean;
  /**
   * the access from other devices as the PC board sees it (GET /api/remote, WS `remote` — only the PC board gets it):
   * the section «Доступ с других устройств» and a pairing request while the settings are closed; null until read
   */
  remote: RemoteStatus | null;
}

const LS = {
  sound: 'qed.sound',
  dockHeight: 'qed.dockHeight',
  /** `2`: the saved height was looked at once after the chat came (T-053) — a low one raised, the ones after it kept */
  dockHeightVersion: 'qed.dockHeight.v',
  view: 'qed.view',
  graphVisible: 'qed.graphVisible',
  dockPlace: 'qed.dockPlace',
  dockWidth: 'qed.dockWidth',
  order: 'qed.order',
  boardTab: 'qed.boardTab',
  sessionsAll: 'qed.sessionsAll',
  sessionsOrder: 'qed.sessionsOrder',
  sessListWidth: 'qed.sessListWidth',
  sessPanelWidth: 'qed.sessPanelWidth',
  boardOnSwitch: 'qed.boardOnSwitch',
};

function lsGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function lsSet(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* private mode etc. */
  }
}

export const DOCK_MIN = 120;
/**
 * The dock's height while none is saved: 45 % of the window within these bounds — the chat (T-053) reads as a
 * conversation, not a strip (the old 280 showed a few messages).
 */
export const DOCK_DEFAULT_MIN = 360;
export const DOCK_DEFAULT_MAX = 520;
const DOCK_HEIGHT_VERSION = '2';

export function dockDefault(windowHeight: number): number {
  return Math.min(DOCK_DEFAULT_MAX, Math.max(DOCK_DEFAULT_MIN, Math.round(0.45 * windowHeight)));
}

/**
 * The dock's height at start: the one the person dragged (`saved`); none or broken — the default for this window. A
 * saved one from before the chat (no `version` mark) lower than DOCK_DEFAULT_MIN gets the default once — `save`: keep it
 * as the saved one; a height dragged lower after that stays.
 */
export function startDockHeight(saved: string | null, version: string | null, windowHeight: number): { height: number; save: boolean } {
  const h = saved === null ? NaN : Number(saved);
  if (!Number.isFinite(h) || h < DOCK_MIN) return { height: dockDefault(windowHeight), save: false };
  if (version !== DOCK_HEIGHT_VERSION && h < DOCK_DEFAULT_MIN) return { height: dockDefault(windowHeight), save: true };
  return { height: h, save: false };
}

function initial(): UiState {
  const version = lsGet(LS.dockHeightVersion);
  const dockHeight = startDockHeight(lsGet(LS.dockHeight), version, typeof window !== 'undefined' ? window.innerHeight : 0);
  if (dockHeight.save) lsSet(LS.dockHeight, String(dockHeight.height));
  // from now on a saved height is the person's: the next start keeps it, however low
  if (version !== DOCK_HEIGHT_VERSION) lsSet(LS.dockHeightVersion, DOCK_HEIGHT_VERSION);
  const view = lsGet(LS.view);
  const graphVisible = lsGet(LS.graphVisible) !== '0';
  return {
    conn: 'connecting',
    loaded: false,
    repo: null,
    recent: [],
    tasks: [],
    records: [],
    sessions: [],
    childSessions: new Map(),
    away: [],
    projectOrder: [],
    projects: NO_PREFS,
    projectsHold: 0,
    sessionOrder: NO_SESSION_ORDER,
    sessionOrderHold: 0,
    projectDocks: new Map(),
    graph: { nodes: [], edges: [] },
    linking: new Set(),
    releases: new Map(),
    mergeWaits: new Map(),
    merging: new Map(),
    plans: new Map(),
    crossings: new Map(),
    fixing: new Map(),
    build: null,
    images: new Map(),
    helpers: null,
    limitSleep: null,
    limitSleepSeen: null,
    codexLimitSleep: null,
    codexLimitSleepSeen: null,
    agyLimitSleep: null,
    agyLimitSleepSeen: null,
    update: null,
    helperLimits: null,
    accounts: null,
    helperLimitsDown: false,
    helperLimitsAt: 0,
    linkErrors: new Map(),
    doneErrors: new Map(),
    graphVisible,
    view: (graphVisible && view === 'graph') || view === 'sessions' ? view : 'board',
    sessionsAll: lsGet(LS.sessionsAll) === '1',
    sessionsOrder: parseSessionsOrder(lsGet(LS.sessionsOrder)),
    sessListWidth: startSessListWidth(lsGet(LS.sessListWidth)),
    sessPanelWidth: startSessPanelWidth(lsGet(LS.sessPanelWidth)),
    boardOnSwitch: lsGet(LS.boardOnSwitch) === '1',
    search: '',
    order: parseOrders(lsGet(LS.order)),
    boardTab: parseBoardTab(lsGet(LS.boardTab)),
    newTaskOpen: false,
    selected: null,
    panelInstant: false,
    pickerOpen: false,
    panelRecord: null,
    dropAsk: null,
    deleteAsk: null,
    busy: new Set(),
    cardMenu: null,
    dock: {
      open: true,
      height: dockHeight.height,
      place: parseDockPlace(lsGet(LS.dockPlace)),
      width: startDockWidth(lsGet(LS.dockWidth)),
      active: null,
      tabs: [],
      views: {},
    },
    attention: new Set(),
    flash: null,
    toasts: [],
    sound: lsGet(LS.sound) === '1',
    settingsOpen: false,
    settingsTheme: null,
    editing: null,
    settings: null,
    settingsError: null,
    settingsSaveError: null,
    models: null,
    modelsError: null,
    codexModels: null,
    codexModelsError: null,
    agyModels: null,
    agyModelsError: null,
    profiles: null,
    roles: null,
    providers: null,
    providerRuntime: {},
    providersError: null,
    docsJobs: {},
    aiSetups: [],
    voice: null,
    voiceModels: null,
    limits: null,
    limitsDown: false,
    statsOpen: false,
    statsSummary: null,
    serverStopped: false,
    remote: null,
  };
}

let state: UiState = initial();
// The server supplies its own system zone for browsers on another device.
setStartAtTimeZoneReader(() => state.settings?.settings.time_zone ?? state.settings?.system_time_zone);
const listeners = new Set<() => void>();

export function getState(): UiState {
  return state;
}
export function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
export function setState(patch: Partial<UiState> | ((s: UiState) => Partial<UiState>)): void {
  const p = typeof patch === 'function' ? patch(state) : patch;
  let changed = false;
  for (const k in p) {
    if (!Object.is(state[k as keyof UiState], p[k as keyof UiState])) {
      changed = true;
      break;
    }
  }
  if (!changed) return;
  state = { ...state, ...p };
  for (const l of listeners) l();
}
export function useStore<T>(selector: (s: UiState) => T): T {
  return useSyncExternalStore(subscribe, () => selector(state), () => selector(state));
}
/**
 * How many link results (WS `link-result`) came per task. An action that starts a search (the edit window) notes it
 * before its request: one more by the time the answer comes — the search already ended, and the board holds a newer
 * card than the answer's.
 */
const linkResults = new Map<string, number>();
export const linkResultCount = (id: string): number => linkResults.get(id) ?? 0;

/**
 * WebSocket connections opened so far, and the one that was open when the server was switched off: `state` messages
 * still coming over that connection (the server closes its sessions) do not bring the board back — only a connection
 * opened later, that is, the server running again.
 */
let opened = 0;
let stoppedAt = -1;

/**
 * Sessions the board knows from the answer to its own request (`upsertSession`: «В работу», «Открыть сессию», «+ Чат»)
 * and not yet from the WebSocket, with the time they stop being kept (T-123). The server sends a session's `session`
 * message before that answer, so a `state` coming over the WebSocket before that message was built before the session
 * existed: it must not take the tab just opened away — the phone showed the old session again, the new one came back as
 * a plate behind it. The session's own message, or a state that has it, settles it; one never settled goes after FRESH_MS.
 */
const fresh = new Map<string, number>();
export const FRESH_MS = 15_000;

/** Tabs being closed right now (`closeSessionTab`): an incoming `state` / `session` must not reopen them mid-kill. */
const closing = new Set<string>();
export function markTabClosing(sessionId: string, on: boolean): void {
  if (on) closing.add(sessionId);
  else closing.delete(sessionId);
}
export function closingTabs(): ReadonlySet<string> {
  return closing;
}

/**
 * Target session of an in-flight cross-project `goToSession` switch (T-369): consumed inside `applyState` as soon as
 * the target project's `state` lands so the clicked session and its task become active on the very first commit
 * instead of flashing another tab for a frame.
 */
interface PendingSwitch {
  token: number;
  repo: string;
  sessionId: string;
  select: boolean;
}
let switchSeq = 0;
let pendingSwitch: PendingSwitch | null = null;
export function beginSessionSwitch(repo: string, sessionId: string, select: boolean): number {
  const token = ++switchSeq;
  pendingSwitch = { token, repo, sessionId, select };
  return token;
}
export function clearSessionSwitch(token: number): void {
  if (pendingSwitch?.token === token) pendingSwitch = null;
}

/** test/dev helper */
export function resetStore(): void {
  for (const id of [...attentionTimers.keys()]) cancelAttentionTimer(id);
  for (const c of toastClocks.values()) if (c.timer) clearTimeout(c.timer);
  toastClocks.clear();
  toastHolds.clear();
  linkResults.clear();
  fresh.clear();
  closing.clear();
  busyTokens.clear();
  pendingSwitch = null;
  opened = 0;
  stoppedAt = -1;
  state = initial();
  for (const l of listeners) l();
}

// ---------- derived (memoized on array identity) -----------------------------------------------

export const LIVE_STATES: readonly SessionState[] = ['starting', 'running', 'waiting', 'background', 'limit', 'needs_input'];
export const isLive = (s: SessionInfo | null | undefined): boolean => !!s && LIVE_STATES.includes(s.state);

/**
 * The session had ended and runs again under the same id: a past conversation gone on with (`claude --resume` — a chat,
 * T-060; a task's, T-075). Its terminal attaches anew: the ended screen is not the new process's.
 */
export const revived = (prev: SessionInfo | null | undefined, next: SessionInfo): boolean => !!prev && !isLive(prev) && isLive(next);

/**
 * QED ended this session itself: its task got closed in it (SPEC §«Сессии, обработчики, живое состояние»). Such a session has no tab — a grey one would
 * take no input and could not be opened again (the task is closed).
 */
export const closedWithTask = (s: SessionInfo | null | undefined): s is SessionInfo & { task: string } =>
  !!s && !!s.task && !isLive(s) && s.end_reason === END_REASON_TASK_CLOSED;

/**
 * QED ended this regular chat on the agent's own request after its turn finished (`close_chat` / `qed close-chat`, T-335):
 * drop its tab cleanly without leaving a grey ended tab (the conversation stays in «Прошлые чаты»).
 */
export const closedByChat = (s: SessionInfo | null | undefined): boolean =>
  !!s && !s.task && !isLive(s) && s.end_reason === END_REASON_CHAT_CLOSED;

/**
 * A session that should not keep a tab (T-277, T-335):
 * - QED ended it with its task closed (`closedWithTask`) or chat closed by agent (`closedByChat`);
 * - someone closed it manually (`end_reason === 'killed'`), even if a later server restart reloaded its session file;
 * - on the phone, any cleanly ended session (`state === 'ended'`) — chats live in «Прошлые чаты», tasks on their cards,
 *   so closed sessions never pile up in the phone's list. Crashed sessions (`state === 'crashed'`) still stay visible.
 */
export const tabDropped = (s: SessionInfo | null | undefined, phone = phoneNow()): boolean =>
  !!s && !isLive(s) && !isIdleAsleep(s) && (closedWithTask(s) || closedByChat(s) || s.end_reason === 'killed' || (phone && s.state === 'ended'));

/** The terminal of `id` may send keys and focus reports — unless its session is over (an unknown one: the server says). */
export function acceptsInput(sessions: SessionInfo[], id: string): boolean {
  const s = sessionsById(sessions).get(id);
  return !s || isLive(s);
}

/**
 * Live sessions without a tab — a task's or a chat's — oldest first. A live session is always on a tab (T-080): after a
 * page reload, on another device or in a second board window, on return to a project its tab comes back by itself — the
 * phone's bar under the board shows it at once, no way through the card. A task-less session from outside QED gets none.
 * `skip` — tabs being closed right now (their pty is still being stopped).
 */
export function tabsToOpen(
  sessions: readonly SessionInfo[],
  tabs: readonly string[],
  skip: ReadonlySet<string> = new Set(),
  repoRoot?: string | null,
  sessionOrder?: SessionOrder,
): string[] {
  const missing = sessions.filter((s) => !s.parent_session && (!!s.task || isChat(s)) && (isLive(s) || isIdleAsleep(s)) && !tabs.includes(s.session_id) && !skip.has(s.session_id));
  if (!sessionOrder) {
    return missing.sort((a, b) => (Date.parse(a.started) || 0) - (Date.parse(b.started) || 0)).map((s) => s.session_id);
  }
  const proj = sortByOrder(
    missing.filter((s) => s.loose !== true),
    (s) => s.session_id,
    (s) => s.started,
    orderListFor(sessionOrder, repoRoot),
  );
  const loose = sortByOrder(
    missing.filter((s) => s.loose === true),
    (s) => s.session_id,
    (s) => s.started,
    orderListFor(sessionOrder, null),
  );
  return [...proj, ...loose].map((s) => s.session_id);
}

const byTaskCache = new WeakMap<SessionInfo[], Map<string, SessionInfo>>();
/** The session to show per task: a live one (latest `updated`), else the latest finished one. */
export function sessionsByTask(sessions: SessionInfo[]): Map<string, SessionInfo> {
  let m = byTaskCache.get(sessions);
  if (m) return m;
  m = new Map();
  for (const s of sessions) {
    if (!s.task || s.parent_session) continue;
    const cur = m.get(s.task);
    if (!cur) {
      m.set(s.task, s);
      continue;
    }
    const curLive = isLive(cur);
    const sLive = isLive(s);
    if (sLive !== curLive) {
      if (sLive) m.set(s.task, s);
      continue;
    }
    if (s.updated > cur.updated) m.set(s.task, s);
  }
  byTaskCache.set(sessions, m);
  return m;
}

const byIdCache = new WeakMap<SessionInfo[], Map<string, SessionInfo>>();
export function sessionsById(sessions: SessionInfo[]): Map<string, SessionInfo> {
  let m = byIdCache.get(sessions);
  if (m) return m;
  m = new Map(sessions.map((s) => [s.session_id, s]));
  byIdCache.set(sessions, m);
  return m;
}

/** Looks up a session by id across top-level sessions and live child subagent sessions (T-274). */
export function sessionById(s: Pick<UiState, 'sessions' | 'childSessions'>, id: string): SessionInfo | undefined {
  return sessionsById(s.sessions).get(id) ?? s.childSessions.get(id);
}

const recCache = new WeakMap<RecordSummary[], Map<string, RecordSummary[]>>();
export function recordsByTask(records: RecordSummary[]): Map<string, RecordSummary[]> {
  let m = recCache.get(records);
  if (m) return m;
  m = new Map();
  for (const r of records) {
    const arr = m.get(r.task);
    if (arr) arr.push(r);
    else m.set(r.task, [r]);
  }
  for (const arr of m.values()) arr.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : a.id < b.id ? 1 : -1));
  recCache.set(records, m);
  return m;
}

const taskCache = new WeakMap<Task[], Map<string, Task>>();
export function tasksById(tasks: Task[]): Map<string, Task> {
  let m = taskCache.get(tasks);
  if (m) return m;
  m = new Map(tasks.map((t) => [t.id, t]));
  taskCache.set(tasks, m);
  return m;
}

const recByIdCache = new WeakMap<RecordSummary[], Map<string, RecordSummary>>();
export function recordsById(records: RecordSummary[]): Map<string, RecordSummary> {
  let m = recByIdCache.get(records);
  if (m) return m;
  m = new Map(records.map((r) => [r.id, r]));
  recByIdCache.set(records, m);
  return m;
}

export function liveCount(sessions: SessionInfo[]): number {
  let n = 0;
  for (const s of sessions) if (!s.parent_session && isLive(s)) n++;
  return n;
}

// ---------- helpers ------------------------------------------------------------------------------

const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

function upsert<T extends { id: string }>(arr: T[], item: T, sort = true): T[] {
  const i = arr.findIndex((x) => x.id === item.id);
  if (i < 0) {
    const next = [...arr, item];
    return sort ? next.sort(byId) : next;
  }
  const next = arr.slice();
  next[i] = item;
  return next;
}

let toastSeq = 0;

// ---------- actions -------------------------------------------------------------------------------

export function setConn(conn: Conn): void {
  if (conn === 'open') opened++;
  setState({ conn });
}

/** POST /api/shutdown was accepted: the board gives way to «Сервер QED выключен», the settings window goes with it. */
export function markServerStopped(): void {
  stoppedAt = opened;
  setState({ serverStopped: true, settingsOpen: false, settingsTheme: null });
}

/**
 * A full state from the server (WS `state`, `GET /api/state`). Another project than the board showed (switched here,
 * on another board, or the server came back with another one, T-030): its task ids are not the ones on screen — the
 * chosen task, the open record, the cancel row, the errors by task number, the search and the marks of actions in
 * flight go; the tabs of the project left are kept (`projectDocks`) and the new project's come back as it left them.
 * What the state says that the board knows already keeps the board's own objects (`share`, T-208): a state that
 * changes one card redraws that card, not the board.
 */
export function applyState(app: AppState): void {
  const afterApply: { waiting?: Set<string>; cancelTimers: string[]; follow: Array<{ id: string; before: CallKind; after: CallKind }> } = { cancelTimers: [], follow: [] };
  setState((s) => {
    // a server older than T-030 sends no `away`
    const away = share(s.away, Array.isArray(app.away) ? app.away : []);
    const sameRepo = sameRoot(s.repo?.root, app.repo?.root);
    let projectDocks = s.projectDocks;
    let dock: ProjectDock = { tabs: s.dock.tabs, active: s.dock.active };
    if (!sameRepo) {
      const next = new Map(projectDocks);
      if (s.repo) {
        // loose chats belong to the board across every project, not to the project being left
        const prevById = sessionsById(s.sessions);
        const ownTabs = s.dock.tabs.filter((id) => prevById.get(id)?.loose !== true);
        const ownActive = s.dock.active && ownTabs.includes(s.dock.active) ? s.dock.active : null;
        next.set(projectKey(s.repo.root), { tabs: ownTabs, active: ownActive });
      }
      dock = (app.repo && next.get(projectKey(app.repo.root))) || { tabs: [], active: null };
      if (app.repo) next.delete(projectKey(app.repo.root));
      projectDocks = next;
    }
    const topSessions = app.sessions.filter((x) => !x.parent_session);
    const sessions = share(s.sessions, withFresh(topSessions, s.sessions, sameRepo));
    const nextChildren = new Map((Array.isArray(app.subagents) ? app.subagents : []).map((x) => [x.session_id, x]));
    // Keep historical ended/crashed child sessions loaded on demand via `chat-open` while viewing them in LiveAgentLayer (T-306)
    if (sameRepo) {
      for (const [cid, prev] of s.childSessions) {
        if (!nextChildren.has(cid) && (prev.state === 'ended' || prev.state === 'crashed')) nextChildren.set(cid, prev);
      }
    }
    const childSessions = shareMap(s.childSessions, nextChildren);
    // a card the board has whole keeps its body when the state cut it (T-227): equal, it is not drawn again
    const tasks = share(s.tasks, keepBodies(sameRepo ? s.tasks : [], [...app.tasks].sort(byId)));
    // a server older than T-067 sends none
    const releases = shareMap(s.releases, new Map((Array.isArray(app.releases) ? app.releases : []).map((r) => [r.task, r])));
    // a server older than T-193 sends neither: no reason on the cards, no card «Перезапусти сервер»
    const mergeWaits = shareMap(
      s.mergeWaits,
      new Map((Array.isArray(app.merge_waits) ? app.merge_waits : []).filter((w) => !!w && typeof w.task === 'string').map((w) => [w.task, w])),
    );
    const merging = shareMap(
      s.merging,
      new Map(
        (Array.isArray(app.merging) ? app.merging : [])
          .filter((m) => !!m && typeof m.task === 'string' && typeof m.started === 'string')
          .map((m) => [m.task, m.started]),
      ),
    );
    const nextHolds: BoardHolds = { tasks: tasksById(tasks), mergeWaits, releases, merging, releaseMode: app.repo?.config?.release?.mode };
    // a session QED ended with its task closed, killed manually, or ended on the phone loses its tab here too (T-277)
    const sessionOrder = s.sessionOrderHold ? s.sessionOrder : share(s.sessionOrder, sessionOrderOf(app.session_order));
    const byNext = sessionsById(sessions);
    const tabbed = new Set(sessions.filter((x) => !tabDropped(x)).map((x) => x.session_id));
    // keep loose tabs across project switches and open every live/idle-asleep session atomically here (T-080, T-369)
    // so neither `startChats` nor HTTP fallbacks ever see an empty/partial `dock.tabs`
    const looseCarry = !sameRepo
      ? s.dock.tabs.filter((id) => byNext.get(id)?.loose === true && tabbed.has(id) && !closing.has(id))
      : [];
    const keptTabs: string[] = [];
    const seenTab = new Set<string>();
    for (const id of [...dock.tabs, ...looseCarry]) {
      if (!tabbed.has(id) || closing.has(id) || seenTab.has(id)) continue;
      seenTab.add(id);
      keptTabs.push(id);
    }
    const autoTabs = tabsToOpen(sessions, keptTabs, closing, app.repo?.root, sessionOrder);
    let rawTabs = autoTabs.length ? [...keptTabs, ...autoTabs] : keptTabs;
    const phone = phoneNow();
    const matchedSwitch = pendingSwitch && app.repo && sameRoot(pendingSwitch.repo, app.repo.root) ? pendingSwitch : null;
    if (matchedSwitch) pendingSwitch = null;
    const switchTarget = matchedSwitch ? byNext.get(matchedSwitch.sessionId) : undefined;
    const switchHit = !!matchedSwitch && !!switchTarget && !tabDropped(switchTarget);
    if (switchHit && !rawTabs.includes(matchedSwitch.sessionId)) rawTabs = [...rawTabs, matchedSwitch.sessionId];
    const tabs = share(s.dock.tabs, orderTabs(rawTabs, byNext, app.repo?.root, sessionOrder));
    let active: string | null;
    if (switchHit) {
      active = matchedSwitch.sessionId;
    } else {
      active = dock.active && tabs.includes(dock.active) ? dock.active : null;
      if (!active && tabs.length) {
        if (dock.active) {
          if (sameRepo && phone) {
            const prev = byNext.get(dock.active) ?? sessionsById(s.sessions).get(dock.active);
            if (prev) {
              const loose = prev.loose === true;
              const same = tabs.filter((id) => (byNext.get(id)?.loose === true) === loose);
              if (same.length) active = same[same.length - 1];
            }
          }
          active ??= tabs[tabs.length - 1];
        } else {
          active = tabs[0];
        }
      }
    }
    const dockOpen = switchHit ? true : tabs.length === 0 && phone ? false : s.dock.open;
    const nextView: View = switchHit && s.dock.place === 'tab' && s.view !== 'sessions' && !phone ? 'sessions' : s.view;
    if (nextView !== s.view) lsSet(LS.view, nextView);
    // a call for attention lasts while its session waits — as with a single session message: after a restart the
    // sessions it called for are over, and «(N) QED» must not come back for them; another project's waits count too;
    // one that waits only for automatic merge queue or active release (T-365) calls nobody
    const waiting = new Set(
      [...sessions, ...away].filter((x) => callsPerson(x, taskHoldOf(x, nextHolds))).map((x) => x.session_id),
    );
    afterApply.waiting = waiting;
    // If an obstacle (merge_waits) arrived in `state` for an already-open silent waiting session in the same repo, start its call
    if (sameRepo) {
      const prevHolds = holdsOf(s);
      const prevById = sessionsById(s.sessions);
      for (const x of sessions) {
        const prev = prevById.get(x.session_id);
        if (!prev || prev.state !== 'waiting' || x.state !== 'waiting') continue;
        const before = callKind(prev, taskHoldOf(prev, prevHolds));
        const after = callKind(x, taskHoldOf(x, nextHolds));
        if (before === null && after !== null) afterApply.follow.push({ id: x.session_id, before, after });
      }
      const prevAway = new Map(s.away.map((a) => [a.session_id, a]));
      for (const a of away) {
        const prev = prevAway.get(a.session_id);
        if (!prev || prev.state !== 'waiting' || a.state !== 'waiting') continue;
        const before = callKind(prev, taskHoldOf(prev));
        const after = callKind(a, taskHoldOf(a));
        if (before === null && after !== null) afterApply.follow.push({ id: a.session_id, before, after });
      }
    }
    const attention = new Set<string>();
    for (const id of s.attention) if (waiting.has(id)) attention.add(id);
    if (switchHit) {
      attention.delete(matchedSwitch.sessionId);
      afterApply.cancelTimers.push(matchedSwitch.sessionId);
    }
    const keep = (id: string | null) => sameRepo && !!id && app.tasks.some((t) => t.id === id);
    const switchSelected =
      switchHit && matchedSwitch.select && switchTarget.task && app.tasks.some((t) => t.id === switchTarget.task)
        ? switchTarget.task
        : null;
    if (switchSelected) {
      const live = sessionsByTask(sessions).get(switchSelected);
      if (live) {
        attention.delete(live.session_id);
        afterApply.cancelTimers.push(live.session_id);
      }
    }
    const baseSelected = switchSelected ?? (keep(s.selected) ? s.selected : null);
    const basePanelRecord = switchSelected ? null : keep(s.selected) ? s.panelRecord : null;
    const panelPatch =
      active !== s.dock.active || !sameRepo || nextView !== s.view
        ? panelFor({ ...s, sessions, tasks: app.tasks, selected: baseSelected }, nextView, active)
        : {};
    return {
      loaded: true,
      serverStopped: s.serverStopped && opened === stoppedAt,
      repo: share(s.repo, app.repo),
      // another repo: its task ids are not ours — drop the in-flight marks and invalidate stale tokens (T-427)
      busy: sameRepo ? s.busy : (busyTokens.clear(), new Set<string>()),
      editing: keep(s.editing) ? s.editing : null,
      cardMenu: s.cardMenu && keep(s.cardMenu.task) ? s.cardMenu : null,
      recent: share(s.recent, app.recent),
      tasks,
      records: share(s.records, app.records),
      sessions,
      childSessions,
      away,
      projectOrder: share(s.projectOrder, orderProjects(s.projectOrder, app.repo, sessions, away)),
      projects: s.projectsHold ? s.projects : share(s.projects, prefsOf(app.projects)),
      sessionOrder,
      projectDocks,
      graph: share(s.graph, app.graph),
      linking: shareSet(s.linking, new Set(app.linking)),
      releases,
      mergeWaits,
      merging,
      build: share(s.build, app.build ?? null),
      // a server older than T-239 sends none: no plans, no crossings on the cards
      plans: shareMap(s.plans, new Map((Array.isArray(app.plans) ? app.plans : []).filter((p) => !!p && typeof p.task === 'string' && typeof p.text === 'string').map((p) => [p.task, p]))),
      crossings: shareMap(s.crossings, crossingsOf(app.overlaps)),
      fixing: shareMap(s.fixing, fixingOf(app.fixing)),
      // a server older than T-094 sends none: no pictures
      images: shareMap(s.images, new Map((Array.isArray(app.images) ? app.images : []).filter((x) => x.files.length).map((x) => [x.task, x.files]))),
      helpers: share(s.helpers, Array.isArray(app.helpers) ? app.helpers : null),
      accounts: share(s.accounts, app.accounts ?? s.accounts),
      // a server older than T-101 sends none: no sleep
      limitSleep: share(s.limitSleep, app.limit_sleep ?? null),
      // a server older than T-232 sends none: Codex's sessions do not sleep
      codexLimitSleep: share(s.codexLimitSleep, app.codex_limit_sleep ?? null),
      // a server older than T-252/T-283 sends none: Antigravity's sessions do not sleep
      agyLimitSleep: share(s.agyLimitSleep, app.agy_limit_sleep ?? null),
      // a server older than T-184 sends none: no button
      update: share(s.update, app.update ?? null),
      ...(nextView !== s.view ? { view: nextView } : {}),
      dock: tabs === s.dock.tabs && active === s.dock.active && dockOpen === s.dock.open ? s.dock : { ...s.dock, tabs, active, open: dockOpen },
      attention: shareSet(s.attention, attention),
      selected: baseSelected,
      panelRecord: basePanelRecord,
      ...(sameRepo ? {} : { dropAsk: null, deleteAsk: null, linkErrors: new Map(), doneErrors: new Map(), search: '', flash: null }),
      // «Сессии» of another project (or a tab gone): the panel shows the task of the session now in the middle
      ...panelPatch,
    };
  });
  if (afterApply.waiting) {
    for (const id of [...attentionTimers.keys()]) if (!afterApply.waiting.has(id)) cancelAttentionTimer(id);
  }
  for (const id of afterApply.cancelTimers) cancelAttentionTimer(id);
  for (const x of afterApply.follow) followAttention(x.id, x.before, x.after);
}

/**
 * How a wait for a project's state ended (`waitForRepo`): `shown` — the board shows it; `moved` — a state of a third
 * project came (another board switched again: the board shows what the server has); `late` — the WebSocket is not open
 * or `ms` passed: nothing will bring it by itself.
 */
export type RepoWait = 'shown' | 'moved' | 'late';

/**
 * Waits for the state of the project `root` that the server has just opened: after a switch it sends the state to every
 * board over the WebSocket (T-208). `from` — the project the board showed when the switch began: a state of it still
 * on the way (sent before the switch) is not the end of the wait.
 */
export function waitForRepo(root: string, ms: number, from: string | null = state.repo?.root ?? null): Promise<RepoWait> {
  const look = (): RepoWait | null => {
    if (state.loaded && sameRoot(state.repo?.root, root)) return 'shown';
    if (state.loaded && state.repo && !sameRoot(state.repo.root, from)) return 'moved';
    return state.conn === 'open' ? null : 'late';
  };
  const now = look();
  if (now) return Promise.resolve(now);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (r: RepoWait): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      off();
      resolve(r);
    };
    const off = subscribe(() => {
      const r = look();
      if (r) finish(r);
    });
    const timer = setTimeout(() => finish('late'), ms);
  });
}

/**
 * The sessions of a state with the `fresh` ones it was built too early to have (`had` — the board's sessions before it).
 * A state that has one settles it; another project's state, or the time run out, lets it go.
 */
function withFresh(sessions: SessionInfo[], had: SessionInfo[], sameRepo: boolean): SessionInfo[] {
  if (!fresh.size) return sessions;
  const now = Date.now();
  const inState = sessionsById(sessions);
  const before = sessionsById(had);
  const kept: SessionInfo[] = [];
  for (const [id, until] of fresh) {
    const x = before.get(id);
    if (!sameRepo || until <= now || inState.has(id) || !x) fresh.delete(id);
    else kept.push(x);
  }
  return kept.length ? [...sessions, ...kept] : sessions;
}

/** Applies structured server messages (not pty bytes). */
export function applyServer(msg: ServerMessage): void {
  switch (msg.type) {
    case 'state':
      applyState(msg.state);
      return;
    case 'task': {
      // merge=waiting / conflict / failed / none changes whether its task's sessions call the person (T-365)
      const prevHolds = holdsOf(state);
      const mine = state.sessions.filter((x) => x.task === msg.task.id);
      const before = new Map(mine.map((x) => [x.session_id, callKind(x, taskHoldOf(x, prevHolds))]));
      setState((s) => {
        const tasks = upsert(s.tasks, msg.task);
        const nextHolds: BoardHolds = { tasks: tasksById(tasks), mergeWaits: s.mergeWaits, releases: s.releases, merging: s.merging, releaseMode: s.repo?.config?.release?.mode };
        let attention = s.attention;
        for (const x of s.sessions) if (x.task === msg.task.id) attention = settledAttention(attention, x, taskHoldOf(x, nextHolds));
        return { tasks, attention };
      });
      const nextHolds = holdsOf(state);
      for (const x of mine) followAttention(x.session_id, before.get(x.session_id), callKind(x, taskHoldOf(x, nextHolds)));
      return;
    }
    case 'task-removed':
      setState((s) => ({
        tasks: s.tasks.filter((t) => t.id !== msg.id),
        selected: s.selected === msg.id ? null : s.selected,
        panelRecord: s.selected === msg.id ? null : s.panelRecord,
        editing: s.editing === msg.id ? null : s.editing,
        cardMenu: s.cardMenu?.task === msg.id ? null : s.cardMenu,
      }));
      return;
    case 'record':
      setState((s) => ({ records: upsert(s.records, msg.record) }));
      return;
    case 'session': {
      const next = msg.session;
      // live child subagent sessions (T-274) live in `childSessions` only — never in tabs, cards, attention or toasts
      if (next.parent_session) {
        setState((s) => {
          const childSessions = new Map(s.childSessions);
          childSessions.set(next.session_id, next);
          return { childSessions };
        });
        return;
      }
      const prev = sessionsById(state.sessions).get(next.session_id);
      // the WebSocket has it: a state after this message knows it (`upsertSession` marks its own answer again)
      fresh.delete(next.session_id);
      const curHolds = holdsOf(state);
      const before = prev ? callKind(prev, taskHoldOf(prev, curHolds)) : undefined;
      setState((s) => {
        const sessions = upsertSessionIn(s.sessions, next);
        const tabs =
          s.dock.tabs.includes(next.session_id) && (!prev || prev.loose !== next.loose)
            ? share(s.dock.tabs, orderTabs(s.dock.tabs, sessionsById(sessions), s.repo?.root, s.sessionOrder))
            : s.dock.tabs;
        return {
          sessions,
          attention: settledAttention(s.attention, next, taskHoldOf(next, holdsOf(s))),
          projectOrder: orderProjects(s.projectOrder, s.repo, sessions, s.away),
          ...(tabs !== s.dock.tabs ? { dock: { ...s.dock, tabs } } : {}),
        };
      });
      // its tab goes (boot.ts): the board says why — once, on the end itself, not on a repeat of it
      if (isLive(prev) && closedWithTask(next)) addToast('success', `Задача закрыта: ${taskRef(next.task, tasksById(state.tasks).get(next.task)?.title)}`);
      else if (isLive(prev) && closedByChat(next)) addToast('info', next.chat_title ? `Чат закрыт: «${next.chat_title}»` : 'Чат закрыт');
      followAttention(next.session_id, before, callKind(next, taskHoldOf(next, holdsOf(state))));
      return;
    }
    case 'away': {
      // a terminal of another project (T-030): live — kept for «Ждут тебя», «(N) QED», the sound, the dot, «Открытые»;
      // over — gone from there. It calls for attention by the same rules as the project's own sessions
      const next = msg.session;
      const prev = state.away.find((x) => x.session_id === next.session_id);
      setState((s) => {
        const rest = s.away.filter((x) => x.session_id !== next.session_id);
        const away = isLive(next) ? [...rest, next].sort((a, b) => (Date.parse(a.started) || 0) - (Date.parse(b.started) || 0)) : rest;
        return {
          away,
          attention: settledAttention(s.attention, next, taskHoldOf(next)),
          projectOrder: orderProjects(s.projectOrder, s.repo, s.sessions, away),
        };
      });
      if (isLive(prev) && closedWithTask(next)) addToast('success', `Задача закрыта: ${next.repo_name} · ${taskRef(next.task, next.title || undefined)}`);
      else if (isLive(prev) && closedByChat(next)) addToast('info', next.chat_title ? `Чат закрыт: ${next.repo_name} · «${next.chat_title}»` : `Чат закрыт: ${next.repo_name}`);
      followAttention(next.session_id, prev ? callKind(prev, taskHoldOf(prev)) : undefined, callKind(next, taskHoldOf(next)));
      return;
    }
    case 'session-order':
      setState((s) => {
        if (s.sessionOrderHold) return {};
        const sessionOrder = share(s.sessionOrder, sessionOrderOf(msg.order));
        const tabs = share(s.dock.tabs, orderTabs(s.dock.tabs, sessionsById(s.sessions), s.repo?.root, sessionOrder));
        return sessionOrder === s.sessionOrder && tabs === s.dock.tabs ? {} : { sessionOrder, ...(tabs !== s.dock.tabs ? { dock: { ...s.dock, tabs } } : {}) };
      });
      return;
    case 'session-removed':
      // session ids are unique across projects: one message serves both lists
      cancelAttentionTimer(msg.id);
      fresh.delete(msg.id);
      setState((s) => {
        const attention = new Set(s.attention);
        attention.delete(msg.id);
        const sessions = s.sessions.filter((x) => x.session_id !== msg.id);
        const away = s.away.filter((x) => x.session_id !== msg.id);
        let childSessions = s.childSessions;
        if (childSessions.has(msg.id)) {
          const next = new Map(childSessions);
          next.delete(msg.id);
          childSessions = next;
        }
        let projectDocks: Map<string, ProjectDock> | null = null;
        for (const [key, d] of s.projectDocks) {
          const idx = d.tabs.indexOf(msg.id);
          if (idx < 0) continue;
          if (!projectDocks) projectDocks = new Map(s.projectDocks);
          const tabs = d.tabs.filter((t) => t !== msg.id);
          const active = d.active === msg.id ? (tabs[Math.min(idx, tabs.length - 1)] ?? null) : d.active;
          projectDocks.set(key, { tabs, active });
        }
        return { sessions, childSessions, away, attention, projectDocks: projectDocks ?? s.projectDocks, projectOrder: orderProjects(s.projectOrder, s.repo, sessions, away) };
      });
      return;
    case 'link-result':
      linkResults.set(msg.task, linkResultCount(msg.task) + 1);
      setState((s) => {
        const linking = new Set(s.linking);
        linking.delete(msg.task);
        const linkErrors = new Map(s.linkErrors);
        if (msg.ok) linkErrors.delete(msg.task);
        else linkErrors.set(msg.task, msg.error || 'связи не определены');
        return { linking, linkErrors };
      });
      return;
    case 'release': {
      // active release silences calls («идёт выкладка»), failed/finished resumes normal calling rules (T-365)
      const prevHolds = holdsOf(state);
      const mine = state.sessions.filter((x) => x.task === msg.task);
      const before = new Map(mine.map((x) => [x.session_id, callKind(x, taskHoldOf(x, prevHolds))]));
      setState((s) => {
        const releases = new Map(s.releases);
        if (msg.release) releases.set(msg.task, msg.release);
        else releases.delete(msg.task);
        const nextHolds: BoardHolds = { tasks: tasksById(s.tasks), mergeWaits: s.mergeWaits, releases, merging: s.merging, releaseMode: s.repo?.config?.release?.mode };
        let attention = s.attention;
        for (const x of s.sessions) if (x.task === msg.task) attention = settledAttention(attention, x, taskHoldOf(x, nextHolds));
        return { releases, attention };
      });
      const nextHolds = holdsOf(state);
      for (const x of mine) followAttention(x.session_id, before.get(x.session_id), callKind(x, taskHoldOf(x, nextHolds)));
      return;
    }
    case 'merging': {
      // active merge / merge-checks transitions silence or resume calls immediately (T-378)
      const prevHolds = holdsOf(state);
      const nextMap = new Map(
        (Array.isArray(msg.tasks) ? msg.tasks : [])
          .filter((m) => !!m && typeof m.task === 'string' && typeof m.started === 'string')
          .map((m) => [m.task, m.started]),
      );
      const touched = new Set<string>([...state.merging.keys(), ...nextMap.keys()]);
      const mine = state.sessions.filter((x) => !!x.task && touched.has(x.task));
      const before = new Map(mine.map((x) => [x.session_id, callKind(x, taskHoldOf(x, prevHolds))]));
      setState((s) => {
        const merging = shareMap(s.merging, nextMap);
        const nextHolds: BoardHolds = { tasks: tasksById(s.tasks), mergeWaits: s.mergeWaits, releases: s.releases, merging, releaseMode: s.repo?.config?.release?.mode };
        let attention = s.attention;
        for (const x of s.sessions) if (x.task && touched.has(x.task)) attention = settledAttention(attention, x, taskHoldOf(x, nextHolds));
        return { merging, attention };
      });
      const nextHolds = holdsOf(state);
      for (const x of mine) followAttention(x.session_id, before.get(x.session_id), callKind(x, taskHoldOf(x, nextHolds)));
      return;
    }
    case 'task-images':
      setTaskImages(msg.task, msg.files);
      return;
    case 'helpers':
      setState({ helpers: msg.helpers });
      return;
    case 'accounts':
      setState({ accounts: msg.accounts });
      return;
    case 'account-login':
      setAccountLogin(msg.agent, msg.login);
      return;
    case 'helper-limits':
      setHelperLimits(msg.limits);
      return;
    case 'agy-models':
      setState({ agyModels: msg.agy_models, agyModelsError: null });
      return;
    case 'limit-sleep':
      setState({ limitSleep: msg.sleep });
      return;
    case 'codex-limit-sleep':
      setState({ codexLimitSleep: msg.sleep });
      return;
    case 'agy-limit-sleep':
      setState({ agyLimitSleep: msg.sleep });
      return;
    case 'update':
      setState({ update: msg.update });
      return;
    case 'toast':
      addToast(msg.level, msg.message);
      return;
    case 'error':
      addToast('error', msg.message);
      return;
    // ---- access from other devices (T-034): the PC board only; the section and the pairing window read it ----
    case 'remote':
      setState({ remote: msg.remote });
      return;
  }
}
/**
 * A session that turned `waiting` calls for attention (stripe, «(N) QED», click) only when it still waits this much
 * later: a turn that ends just as a background subagent reports back starts again within a second, and the «ждёт тебя»
 * it passes through must not ring. `needs_input` calls at once — Claude Code already holds it back a few seconds.
 */
export const ATTENTION_DELAY_MS = 2000;
const attentionTimers = new Map<string, ReturnType<typeof setTimeout>>();

export function holdsOf(s: Pick<UiState, 'tasks' | 'mergeWaits' | 'releases' | 'merging' | 'repo'>): BoardHolds {
  return { tasks: tasksById(s.tasks), mergeWaits: s.mergeWaits, releases: s.releases, merging: s.merging, releaseMode: s.repo?.config?.release?.mode };
}

/** How a session calls for the person (`callsPerson`): a question at once, a wait after ATTENTION_DELAY_MS; null — it does not. */
type CallKind = 'waiting' | 'needs_input' | null;
const callKind = (x: SessionInfo | AwaySession, hold?: TaskHold | null): CallKind =>
  callsPerson(x, hold) ? (x.state as 'waiting' | 'needs_input') : null;

function cancelAttentionTimer(id: string): void {
  const t = attentionTimers.get(id);
  if (t === undefined) return;
  clearTimeout(t);
  attentionTimers.delete(id);
}

/** A session no longer waiting for the user — or waiting only for merge/release (T-365) — ends its call. */
function settledAttention(
  attention: ReadonlySet<string>,
  next: SessionInfo | AwaySession,
  hold?: TaskHold | null,
): ReadonlySet<string> {
  if (callsPerson(next, hold) || !attention.has(next.session_id)) return attention;
  const cleared = new Set(attention);
  cleared.delete(next.session_id);
  return cleared;
}

/**
 * How a session calls changed (its own project's or another's; its state, or its task's merge/release — T-365):
 * any change ends a pending call; `needs_input` calls at once, `waiting` — if it still waits ATTENTION_DELAY_MS later.
 * `before` undefined — a session seen for the first time.
 */
function followAttention(id: string, before: CallKind | undefined, after: CallKind): void {
  if (before === after) return;
  cancelAttentionTimer(id);
  if (after === 'needs_input') callAttention(id);
  else if (after === 'waiting')
    attentionTimers.set(
      id,
      setTimeout(() => {
        attentionTimers.delete(id);
        callAttention(id);
      }, ATTENTION_DELAY_MS),
    );
}

/**
 * Marks the session for attention if it still waits for the user and its terminal is not in front of the user. A
 * session of another project is never in front: its terminal is not on this screen.
 */
function callAttention(id: string): void {
  setState((s) => {
    const cur = sessionsById(s.sessions).get(id) ?? s.away.find((x) => x.session_id === id);
    if (!cur || !callsPerson(cur, taskHoldOf(cur, holdsOf(s))) || s.attention.has(id)) return {};
    const here = sessionsById(s.sessions).has(id);
    const visible = here && shownSession(s) === id && typeof document !== 'undefined' && typeof document.hasFocus === 'function' && document.hasFocus();
    return visible ? {} : { attention: new Set(s.attention).add(id) };
  });
}

function upsertSessionIn(arr: SessionInfo[], item: SessionInfo): SessionInfo[] {
  const i = arr.findIndex((x) => x.session_id === item.session_id);
  if (i < 0) return [...arr, item];
  const next = arr.slice();
  next[i] = item;
  return next;
}

export function clearAttention(sessionId: string): void {
  cancelAttentionTimer(sessionId); // the user is at it already: a call due later must not ring
  setState((s) => {
    if (!s.attention.has(sessionId)) return {};
    const attention = new Set(s.attention);
    attention.delete(sessionId);
    return { attention };
  });
}

/** The pictures of a task as the server keeps them (T-094); [] — none. */
export function setTaskImages(taskId: string, files: readonly string[]): void {
  setState((s) => {
    const images = new Map(s.images);
    if (files.length) images.set(taskId, [...files]);
    else images.delete(taskId);
    return { images };
  });
}

export function addTask(task: Task, linking: boolean): void {
  setState((s) => ({
    tasks: upsert(s.tasks, task),
    linking: linking ? new Set(s.linking).add(task.id) : s.linking,
  }));
}
export function markLinking(id: string): void {
  setState((s) => {
    const linkErrors = new Map(s.linkErrors);
    linkErrors.delete(id);
    return { linking: new Set(s.linking).add(id), linkErrors };
  });
}
/**
 * A session from the answer to the board's own request (a spawn) made while the board showed the project `root`. Not
 * known yet — the WebSocket has not brought its `session` message: until it does, a state without it does not take its
 * tab (`fresh`). The board went to another project while the request ran (here or on another board, T-167): the
 * session is that project's — its row comes over the WebSocket as `away`; taken here it would sit among this project's
 * tabs as «запускается» for good, its later messages going to `away` → false, not taken.
 */
export function upsertSession(session: SessionInfo, root: string | null | undefined): boolean {
  if (!sameRoot(state.repo?.root, root)) return false;
  if (session.parent_session) {
    applyServer({ type: 'session', session });
    return true;
  }
  const known = sessionsById(state.sessions).has(session.session_id);
  applyServer({ type: 'session', session });
  if (!known) fresh.set(session.session_id, Date.now() + FRESH_MS);
  return true;
}

/** The phone's layout is on: it has no «Сессии» and no place of the panel (lib/dockplace.ts). */
const phoneNow = (): boolean => matches(PHONE_QUERY);

/** The session whose chat or terminal is on screen now (`sessionOnScreen`); null — none. */
export function shownSession(s: UiState, phone = phoneNow()): string | null {
  return sessionOnScreen({ active: s.dock.active, open: s.dock.open, place: s.dock.place, sessions: s.view === 'sessions', phone });
}

/** «Сессии» is on screen: the phone has none — the choice made on the PC shows the board there. */
export function inSessions(s: UiState, phone = phoneNow()): boolean {
  return !phone && s.view === 'sessions';
}

/**
 * The session Esc stops in «Сессии» outside the chat's field and the terminal (T-220): the shown one, while Claude works
 * in it. «Сессии» is a section, not a layer — Esc never closes the task on its right; on the board and the graph it does.
 */
export function escStopsSession(s: UiState, phone = phoneNow()): string | null {
  if (!inSessions(s, phone)) return null;
  const id = shownSession(s, phone);
  return id && sessionsById(s.sessions).get(id)?.state === 'running' ? id : null;
}

/**
 * «Сессии» shows the task of its session on the right — the panel of the board: the panel follows the session chosen
 * there (a chat has no task — no panel). Elsewhere, and on the phone, the panel stays the person's.
 */
function panelFor(s: UiState, view: View, active: string | null): Partial<UiState> {
  if (view !== 'sessions' || phoneNow()) return {};
  const task = active ? (sessionsById(s.sessions).get(active)?.task ?? null) : null;
  const selected = task && tasksById(s.tasks).has(task) ? task : null;
  return selected === s.selected ? {} : { selected, panelRecord: null, dropAsk: null, deleteAsk: null };
}

function applyGraphVisibility(graphVisible: boolean): void {
  setState((s) => !graphVisible && s.view === 'graph' ? { graphVisible, view: 'board' } : { graphVisible });
}

export function setGraphVisible(visible: boolean): void {
  lsSet(LS.graphVisible, visible ? '1' : '0');
  if (!visible && lsGet(LS.view) === 'graph') lsSet(LS.view, 'board');
  applyGraphVisibility(visible);
}

export function setView(view: View): void {
  if (view === 'graph' && !state.graphVisible) return;
  lsSet(LS.view, view);
  setState((s) => ({ view, statsOpen: false, ...(view !== s.view ? panelFor(s, view, s.dock.active) : {}) }));
}
/** Ctrl+Tab, Ctrl+Shift+F: the board ↔ «Сессии»; the graph is not in the round — from it «Сессии», back to the board. */
export function toggleSessions(): void {
  setView(state.view === 'sessions' ? 'board' : 'sessions');
}
/**
 * The person asked to see a session (a card, the panel, «Ждут тебя», a notice, Ctrl+1..9): with the panel «Только
 * вкладка» there is nowhere on the board to show it — «Сессии» opens. The phone has its own panel.
 */
export function revealSessions(): void {
  if (state.dock.place === 'tab' && state.view !== 'sessions' && !phoneNow()) setView('sessions');
}
export function setSearch(search: string): void {
  setState({ search });
}
/** The order of one board column; the browser keeps it for the next visit. */
export function setColumnOrder(status: TaskStatus, order: ColumnOrder): void {
  if (state.order[status] === order) return;
  const next = { ...state.order, [status]: order };
  lsSet(LS.order, JSON.stringify(next));
  setState({ order: next });
}
/** The column the phone's board shows; the browser keeps it for the next visit. */
export function setBoardTab(tab: BoardTab): void {
  if (state.boardTab === tab) return;
  lsSet(LS.boardTab, tab);
  setState({ boardTab: tab });
}
/** The phone's sheet «Новая задача» opens (the floating button) or closes (its <dialog> closed). */
export function setNewTaskOpen(newTaskOpen: boolean): void {
  setState((s) => (s.newTaskOpen === newTaskOpen ? {} : { newTaskOpen }));
}
// another board window of this browser chose an order, the place of the panel or «все проекты» (the event comes only
// from other windows): this one follows; key null — the browser's data was cleared
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key === LS.graphVisible || e.key === null) applyGraphVisibility(lsGet(LS.graphVisible) !== '0');
    if (e.key === LS.order || e.key === null) setState({ order: parseOrders(lsGet(LS.order)) });
    // the place of the panel is this PC's: a board window that chose it moves the others' panel too
    if (e.key === LS.dockPlace || e.key === null) {
      const place = parseDockPlace(lsGet(LS.dockPlace));
      setState((s) => (s.dock.place === place ? {} : { dock: { ...s.dock, place } }));
    }
    if (e.key === LS.sessionsAll || e.key === null) setState({ sessionsAll: lsGet(LS.sessionsAll) === '1' });
    if (e.key === LS.sessionsOrder || e.key === null) setState({ sessionsOrder: parseSessionsOrder(lsGet(LS.sessionsOrder)) });
    if (e.key === LS.sessListWidth || e.key === null) setState({ sessListWidth: startSessListWidth(lsGet(LS.sessListWidth)) });
    if (e.key === LS.sessPanelWidth || e.key === null) setState({ sessPanelWidth: startSessPanelWidth(lsGet(LS.sessPanelWidth)) });
    if (e.key === LS.boardOnSwitch || e.key === null) setState({ boardOnSwitch: lsGet(LS.boardOnSwitch) === '1' });
  });
}

/** `instant` — the panel shows without its entrance (the phone, from the number over a session: T-135). */
export function selectTask(id: string | null, instant = false): void {
  setState((s) => {
    let attention = s.attention;
    if (id) {
      const live = sessionsByTask(s.sessions).get(id);
      if (live) cancelAttentionTimer(live.session_id);
      if (live && attention.has(live.session_id)) {
        const cleared = new Set(attention);
        cleared.delete(live.session_id);
        attention = cleared;
      }
    }
    const panelInstant = !!id && (instant || (!!s.selected && s.panelInstant));
    const dropAsk = s.dropAsk === id ? s.dropAsk : null;
    const deleteAsk = s.deleteAsk === id ? s.deleteAsk : null;
    if (
      s.selected === id &&
      s.panelInstant === panelInstant &&
      s.panelRecord === null &&
      attention === s.attention &&
      s.dropAsk === dropAsk &&
      s.deleteAsk === deleteAsk
    ) {
      return {};
    }
    return {
      selected: id,
      // kept while the panel stays open: another task in it must not bring the entrance back (its class going away
      // would start the fade-in on the shown panel)
      panelInstant,
      panelRecord: null,
      attention,
      dropAsk,
      deleteAsk,
    };
  });
}
export function openRecord(id: string | null): void {
  setState({ panelRecord: id });
}
/** Card dropped on «Отменённые»: open its panel with the reason row (a drop needs a reason, SPEC §«Карточка задачи»). */
export function askDrop(id: string): void {
  selectTask(id);
  setState({ dropAsk: id });
}
export function clearDropAsk(): void {
  setState((s) => (s.dropAsk ? { dropAsk: null } : {}));
}
/** «Удалить задачу» of the card's menu: open its panel with the row that asks to confirm — a deletion cannot be undone. */
export function askDelete(id: string): void {
  selectTask(id);
  setState({ deleteAsk: id });
}
export function clearDeleteAsk(): void {
  setState((s) => (s.deleteAsk ? { deleteAsk: null } : {}));
}
/** The menu of the right mouse button on a card: `x`, `y` — the pointer; `keys` — opened from the keyboard (Shift+F10). */
export interface CardMenuAt {
  task: string;
  x: number;
  y: number;
  keys: boolean;
  /** opened by «…» of the card on a phone (no right button there): the box of «…» — the menu stands under it, not at a pointer */
  anchor?: { top: number; bottom: number; right: number };
}
export function openCardMenu(at: CardMenuAt): void {
  setState({ cardMenu: at });
}
export function closeCardMenu(): void {
  setState((s) => (s.cardMenu ? { cardMenu: null } : {}));
}
/** Active lock token per task id so a stale `finally` from another project never unlocks a new operation (T-427). */
const busyTokens = new Map<string, symbol>();
/** Marks task `id` busy and returns its lock token; null = an action for it already runs and the caller must not start another. */
export function beginBusy(id: string): symbol | null {
  if (state.busy.has(id)) return null;
  const token = Symbol(id);
  busyTokens.set(id, token);
  setState((s) => ({ busy: new Set(s.busy).add(id) }));
  return token;
}
export function endBusy(id: string, token?: symbol): void {
  if (token !== undefined && busyTokens.get(id) !== token) return;
  busyTokens.delete(id);
  setState((s) => {
    if (!s.busy.has(id)) return {};
    const busy = new Set(s.busy);
    busy.delete(id);
    return { busy };
  });
}
export function setDoneErrors(id: string, lines: string[] | null): void {
  setState((s) => {
    const doneErrors = new Map(s.doneErrors);
    if (lines && lines.length) doneErrors.set(id, lines);
    else doneErrors.delete(id);
    return { doneErrors };
  });
}

/**
 * The calls for attention without `sessionId`: the same set when it has none — a new one would draw the board and all
 * its cards again (and make it measure every card for its motion) on each switch of tabs.
 */
function withoutAttention(attention: ReadonlySet<string>, sessionId: string): ReadonlySet<string> {
  if (!attention.has(sessionId)) return attention;
  const next = new Set(attention);
  next.delete(sessionId);
  return next;
}

// dock
export function openTab(sessionId: string, activate = true): void {
  setState((s) => {
    const raw = s.dock.tabs.includes(sessionId) ? s.dock.tabs : [...s.dock.tabs, sessionId];
    const tabs = share(s.dock.tabs, orderTabs(raw, sessionsById(s.sessions), s.repo?.root, s.sessionOrder));
    const active = activate ? sessionId : (s.dock.active ?? sessionId);
    const open = activate ? true : s.dock.open;
    const attention = activate ? withoutAttention(s.attention, sessionId) : s.attention;
    const panel = active !== s.dock.active ? panelFor(s, s.view, active) : {};
    const dockChanged = tabs !== s.dock.tabs || active !== s.dock.active || open !== s.dock.open;
    if (!dockChanged && attention === s.attention && Object.keys(panel).length === 0) return {};
    return {
      ...(dockChanged ? { dock: { ...s.dock, tabs, active, open } } : {}),
      ...(attention !== s.attention ? { attention } : {}),
      ...panel,
    };
  });
}
/** Batched non-activating tab open for `restoreTabs` — one store commit for any number of sessions. */
export function openTabs(sessionIds: readonly string[]): void {
  if (!sessionIds.length) return;
  setState((s) => {
    const add = sessionIds.filter((id) => !s.dock.tabs.includes(id));
    if (!add.length) return {};
    const tabs = share(s.dock.tabs, orderTabs([...s.dock.tabs, ...add], sessionsById(s.sessions), s.repo?.root, s.sessionOrder));
    const active = s.dock.active ?? tabs[0] ?? add[0];
    const panel = active !== s.dock.active ? panelFor(s, s.view, active) : {};
    return {
      dock: { ...s.dock, tabs, active },
      ...panel,
    };
  });
}
/** A tab chosen by the person: in «Сессии» its task comes back on the right even after the panel was closed. */
export function activateTab(sessionId: string): void {
  setState((s) => {
    if (!s.dock.tabs.includes(sessionId)) return {};
    return { dock: { ...s.dock, active: sessionId, open: true }, attention: withoutAttention(s.attention, sessionId), ...panelFor(s, s.view, sessionId) };
  });
}
export function activateTabIndex(i: number): void {
  const id = state.dock.tabs[i];
  if (id) activateTab(id);
}
/** Ctrl+PgUp / Ctrl+PgDn: the tab before or after the active one, round the ends. */
export function activateNeighbour(step: 1 | -1): void {
  const id = neighbourTab(state.dock.tabs, state.dock.active, step);
  if (id) activateTab(id);
}
/**
 * Double click on a terminal tab, the number over a phone's session (T-135): the panel of the tab's task, the one a
 * click on its card opens. A chat has no task — nothing opens (false). `instant` — as `selectTask`.
 */
export function openTabTask(sessionId: string, instant = false): boolean {
  const task = sessionsById(state.sessions).get(sessionId)?.task;
  if (!task || !tasksById(state.tasks).has(task)) return false;
  selectTask(task, instant);
  return true;
}
/** The phone's list of sessions opens or closes (T-135). */
export function setPickerOpen(pickerOpen: boolean): void {
  setState((s) => (s.pickerOpen === pickerOpen ? {} : { pickerOpen }));
}
export function closeTab(sessionId: string): void {
  cancelAttentionTimer(sessionId);
  setState((s) => {
    const idx = s.dock.tabs.indexOf(sessionId);
    if (idx < 0) return {};
    const tabs = s.dock.tabs.filter((t) => t !== sessionId);
    const phone = phoneNow();
    let active = s.dock.active;
    if (active === sessionId) active = nextTabAfterClose(s.dock.tabs, sessionsById(s.sessions), sessionId, phone);
    const open = tabs.length === 0 && phone ? false : s.dock.open;
    const attention = withoutAttention(s.attention, sessionId);
    const views = { ...s.dock.views };
    delete views[sessionId];
    return { dock: { ...s.dock, tabs, active, open, views }, attention, ...(active !== s.dock.active ? panelFor(s, s.view, active) : {}) };
  });
}
/** The tab shows the session's chat or its terminal (the switch over the dock, «Ответить в чате», «Терминал» in the chat). */
export function setTabView(sessionId: string, view: TabView): void {
  setState((s) => {
    // the map holds only the tabs switched to the terminal: the chat is its absence
    if ((s.dock.views[sessionId] ?? 'chat') === view) return {};
    const views = { ...s.dock.views };
    if (view === 'chat') delete views[sessionId];
    else views[sessionId] = view;
    return { dock: { ...s.dock, views } };
  });
}
export function toggleDock(): void {
  setState((s) => ({ dock: { ...s.dock, open: !s.dock.open } }));
}
export function setDockOpen(open: boolean): void {
  setState((s) => (s.dock.open === open ? {} : { dock: { ...s.dock, open } }));
}
export function setDockHeight(height: number): void {
  const h = Math.max(DOCK_MIN, Math.round(height));
  lsSet(LS.dockHeight, String(h));
  setState((s) => ({ dock: { ...s.dock, height: h } }));
}
/** The place of the panel on this PC (the settings); the browser keeps it. */
export function setDockPlace(place: DockPlace): void {
  lsSet(LS.dockPlace, place);
  setState((s) => (s.dock.place === place ? {} : { dock: { ...s.dock, place } }));
}
/** «все проекты» in «Сессии» (T-112): this PC's choice, as the place of the panel; the browser keeps it. */
export function setSessionsAll(on: boolean): void {
  lsSet(LS.sessionsAll, on ? '1' : '0');
  setState((s) => (s.sessionsAll === on ? {} : { sessionsAll: on }));
}
/** The order of the list of «Сессии» (T-180): this PC's choice, as «все проекты»; the browser keeps it. */
export function setSessionsOrder(order: SessionsOrder): void {
  lsSet(LS.sessionsOrder, order);
  setState((s) => (s.sessionsOrder === order ? {} : { sessionsOrder: order }));
}
/** The list of «Сессии» as wide as dragged (T-180; the caller clamps it to the window); the browser keeps it. */
export function setSessListWidth(width: number): void {
  const w = Math.round(width);
  lsSet(LS.sessListWidth, String(w));
  setState((s) => (s.sessListWidth === w ? {} : { sessListWidth: w }));
}
/** The task panel in «Сессии» as wide as dragged (T-361; the caller clamps it to the window); the browser keeps it. */
export function setSessPanelWidth(width: number): void {
  const w = Math.round(width);
  lsSet(LS.sessPanelWidth, String(w));
  setState((s) => (s.sessPanelWidth === w ? {} : { sessPanelWidth: w }));
}
/** «Смена проекта ведёт на доску» (T-127): this PC's choice, as «все проекты»; the browser keeps it. */
export function setBoardOnSwitch(on: boolean): void {
  lsSet(LS.boardOnSwitch, on ? '1' : '0');
  setState((s) => (s.boardOnSwitch === on ? {} : { boardOnSwitch: on }));
}
/**
 * The person opened a project from the header's menu (a row, «Открыть папку…», a pasted path) and the server took it;
 * `before` — the open project's root at the click. With «Смена проекта ведёт на доску» on, «Сессии» gives way to the
 * board — the person came to change something in that project. The same project again, the graph, the phone (no
 * «Сессии» there) stay as they are; a session of another project opened from «Сессии» or «Ждут тебя» does not come here.
 */
export function projectOpened(before: string | null): void {
  const s = state;
  if (!s.boardOnSwitch || s.view !== 'sessions' || phoneNow()) return;
  if (!s.repo || s.repo.root === before) return;
  setView('board');
}
/** The right column's width as dragged (the caller clamps it to the window); the browser keeps it. */
export function setDockWidth(width: number): void {
  const w = Math.round(width);
  lsSet(LS.dockWidth, String(w));
  setState((s) => ({ dock: { ...s.dock, width: w } }));
}
let flashTimer: ReturnType<typeof setTimeout> | null = null;
/** Highlights a tab for `ms` (one background step, no motion). */
export function flashTab(sessionId: string, ms = 1500): void {
  if (flashTimer) clearTimeout(flashTimer);
  setState({ flash: sessionId });
  flashTimer = setTimeout(() => {
    flashTimer = null;
    setState((s) => (s.flash === sessionId ? { flash: null } : {}));
  }, ms);
}

// toasts
/** How long a toast lives by its level (DESIGN.md §«Правила» п.16): errors stay until closed — they are read, not glanced at; a
 *  closed task comes by itself, maybe while nobody looks at the board — longer than the answer to a click. */
export const TOAST_TTL_MS: Record<Toast['level'], number> = { info: 4000, success: 10_000, warn: 4000, error: 0 };
/** On screen at once. A newer one sends the oldest away the way a closed one goes — an error last of all: it stays
 *  until it is read and closed. */
export const TOAST_MAX = 5;
const TOAST_FADING_MAX = 3;
/** A toast whose time stood still lives at least this long after the hold: the one just read does not vanish the moment
 *  the pointer leaves it. */
export const TOAST_AFTER_HOLD_MS = 1500;
/** Why the toasts' time stands still (DESIGN.md §«Правила» п.16): the pointer is over them, the board is not on screen. */
export type ToastHold = 'hover' | 'hidden';

interface ToastClock {
  /** ms left to live */
  left: number;
  /** when the clock last started (Date.now) */
  since: number;
  timer: ReturnType<typeof setTimeout> | null;
}
const toastClocks = new Map<number, ToastClock>();
const toastHolds = new Set<ToastHold>();

function runToastClock(id: number, c: ToastClock): void {
  c.since = Date.now();
  c.timer = setTimeout(() => dismissToast(id), c.left);
}

/** ttl 0 = stays until closed. */
export function addToast(level: Toast['level'], message: string, ttl = TOAST_TTL_MS[level]): void {
  const id = ++toastSeq;
  setState((s) => {
    const toasts = [...s.toasts, { id, level, message }];
    // a burst never piles up: beyond a few, the oldest of the ones still fading go at once (a shown one never does)
    let fading = toasts.filter((t) => t.leaving).length;
    return { toasts: fading > TOAST_FADING_MAX ? toasts.filter((t) => !t.leaving || --fading < TOAST_FADING_MAX) : toasts };
  });
  const older = state.toasts.filter((t) => !t.leaving && t.id !== id);
  const extra = older.length + 1 - TOAST_MAX;
  if (extra > 0) {
    const order = [...older.filter((t) => t.level !== 'error'), ...older.filter((t) => t.level === 'error')];
    for (const t of order.slice(0, extra)) dismissToast(t.id);
  }
  if (ttl > 0) {
    const c: ToastClock = { left: ttl, since: Date.now(), timer: null };
    toastClocks.set(id, c);
    if (!toastHolds.size) runToastClock(id, c);
  }
}

/** Stops (`on`) the toasts' time for one reason or lets it go; the time runs again when no reason is left. */
export function holdToasts(why: ToastHold, on: boolean): void {
  const held = toastHolds.size > 0;
  if (on) toastHolds.add(why);
  else toastHolds.delete(why);
  if (held === toastHolds.size > 0) return;
  const now = Date.now();
  for (const [id, c] of toastClocks) {
    if (held) {
      c.left = Math.max(c.left, TOAST_AFTER_HOLD_MS);
      runToastClock(id, c);
    } else if (c.timer) {
      clearTimeout(c.timer);
      c.timer = null;
      c.left -= now - c.since;
    }
  }
}

/** --t-base: the fade of a dismissed toast (it ignores the pointer meanwhile). */
const TOAST_FADE_MS = 160;
/** Fades the toast out (`.toast.leaving`), then removes it. */
export function dismissToast(id: number): void {
  const c = toastClocks.get(id);
  if (c?.timer) clearTimeout(c.timer);
  toastClocks.delete(id);
  const t = state.toasts.find((x) => x.id === id);
  if (!t || t.leaving) return;
  setState((s) => ({ toasts: s.toasts.map((x) => (x.id === id ? { ...x, leaving: true } : x)) }));
  setTimeout(() => setState((s) => (s.toasts.some((x) => x.id === id) ? { toasts: s.toasts.filter((x) => x.id !== id) } : {})), TOAST_FADE_MS);
}

export function setSound(sound: boolean): void {
  lsSet(LS.sound, sound ? '1' : '0');
  setState({ sound });
}

/** The answer of «Обновить до X» (T-184): the update going, before its first message comes. */
export function setUpdate(update: UpdateState): void {
  setState({ update });
}

export function setSettingsOpen(settingsOpen: boolean): void {
  setState((s) => (s.settingsOpen === settingsOpen ? {} : settingsOpen ? { settingsOpen } : { settingsOpen, settingsTheme: null }));
}

/** The theme of the settings window (T-188): a row of its column or of the phone's list; null — the phone's list. */
export function setSettingsTheme(settingsTheme: string | null): void {
  setState((s) => (s.settingsTheme === settingsTheme ? {} : { settingsTheme }));
}

/** Opens the settings window directly on the chosen theme (e.g. from the header limits card → «Настроить аккаунты»). */
export function openSettingsTheme(theme: string): void {
  setState({ settingsOpen: true, settingsTheme: theme });
}

export function setAccounts(accounts: AccountsResponse | null): void {
  setState({ accounts });
}

export function upsertAccountGroup(group: AgentAccountsGroup): void {
  setState((s) => {
    if (!s.accounts) return {};
    return {
      accounts: {
        ...s.accounts,
        agents: {
          ...s.accounts.agents,
          [group.agent]: group,
        },
      },
    };
  });
}

export function upsertAccountView(account: AccountView): void {
  setState((s) => {
    const cur = s.accounts?.agents[account.agent];
    if (!s.accounts || !cur) return {};
    const i = cur.accounts.findIndex((a) => a.id === account.id);
    const list = i < 0 ? [...cur.accounts, account] : cur.accounts.map((a, idx) => (idx === i ? account : a));
    return {
      accounts: {
        ...s.accounts,
        agents: {
          ...s.accounts.agents,
          [account.agent]: { ...cur, accounts: list },
        },
      },
    };
  });
}

export function setAccountLogin(agent: AgentKind, login: AccountLoginView | null): void {
  setState((s) => {
    const cur = s.accounts?.agents[agent];
    if (!s.accounts || !cur) return {};
    return {
      accounts: {
        ...s.accounts,
        agents: {
          ...s.accounts.agents,
          [agent]: {
            ...cur,
            login,
            ...(agent === 'antigravity'
              ? {
                  busy_agy_auth:
                    !!login &&
                    (login.method === 'google_code' || login.method === 'google_browser') &&
                    login.phase !== 'done' &&
                    login.phase !== 'error',
                }
              : {}),
          },
        },
      },
    };
  });
}

/** Opens the edit window for a task (the «…» menus) or closes it (null). */
export function setEditing(editing: string | null): void {
  setState((s) => (s.editing === editing ? {} : { editing }));
}

/** null = the server did not answer: the last numbers stay, the block marks them as not refreshed. */
export function setLimits(limits: LimitsResponse | null): void {
  setState((s) => (limits ? { limits, limitsDown: false } : { limitsDown: true, limits: s.limits }));
}

export function setStatsOpen(statsOpen: boolean): void {
  setState((s) => (s.statsOpen === statsOpen ? {} : { statsOpen }));
}

export function toggleStatsOpen(): void {
  setState((s) => ({ statsOpen: !s.statsOpen }));
}

export function setStatsSummary(statsSummary: StatsSummaryResponse | null): void {
  setState({ statsSummary });
}

/** Fresh limits of the connected models; null = the server did not answer: the last numbers stay, marked as old. */
export function setHelperLimits(limits: HelperLimitsResponse | null): void {
  setState((s) => (limits ? { helperLimits: limits, helperLimitsDown: false, helperLimitsAt: Date.now() } : { helperLimitsDown: true }));
}

/** A model as an answer of a REST call (connect, disconnect, login) returned it: the row shows it before the WS echo. */
export function upsertHelper(helper: HelperInfo): void {
  setState((s) => {
    const list = s.helpers ?? [];
    const i = list.findIndex((h) => h.id === helper.id);
    if (i < 0) return { helpers: [...list, helper] };
    const next = list.slice();
    next[i] = helper;
    return { helpers: next };
  });
}
