/**
 * Transport: REST (fetch) + WebSocket with auto-reconnect (backoff 0.5 s → 5 s) and a heartbeat (a phone that slept
 * keeps a socket that says «open» and carries nothing).
 * Strictly follows src/shared/api.ts. No UI state here — handlers are injected by boot.ts.
 */
import {
  HEARTBEAT_MS,
  ROUTES,
  WS_CLOSE_UNPAIRED,
  type AppState,
  type ChatAnswerRequest,
  type ChatFileOpenRequest,
  type ChatFileDbQueryRequest,
  type ChatFileDbResponse,
  chatFileDbUrl,
  type ChatFileTicketRequest,
  type ChatFileTicketResponse,
  type ChatHistoryResponse,
  type ChatSendRequest,
  type ClientMessage,
  type CodexModelsResponse,
  type AgyModelsResponse,
  type SessionAgyRequest,
  type CreateSessionRequest,
  type CreateSessionResponse,
  type CreateTaskRequest,
  type CreateTaskResponse,
  type DecisionRecord,
  type DeleteTaskResponse,
  type DiagEvent,
  type DocsJob,
  type DiagRequest,
  type MoveChatRequest,
  type HealthResponse,
  type HelperId,
  type HelperInfo,
  type HelperLimitsResponse,
  type HelperLoginRequest,
  type HelperPatchRequest,
  type HelpersResponse,
  type TrustRequest,
  type TrustResponse,
  type LimitSleepResponse,
  type LimitsResponse,
  type ModelsResponse,
  type CommandsResponse,
  type ChatRewindRequest,
  type AiSetup,
  type AiSetupRequest,
  type AiSetupsResponse,
  type ChatRewindResponse,
  type OpenRepoRequest,
  type PatchTaskRequest,
  type PatchTaskResponse,
  type TaskResponse,
  type PickRepoResponse,
  type ProjectPrefs,
  type ProjectsUpdate,
  type ProfileSave,
  type ProfilesResponse,
  type Provider,
  type ProviderCatalogResponse,
  type ProviderCheckRequest,
  type ProviderConnect,
  type ProviderEndpointsResponse,
  type ProviderKeysAddRequest,
  type ProviderKeysAddResponse,
  type ProviderKeysCheckRequest,
  type ProviderKeysCheckResponse,
  type ProviderKeysPatchRequest,
  type ProviderKeysResetRequest,
  type ProviderKeysResetResponse,
  type ProviderModelEdit,
  type ProviderPatch,
  type ProviderPendingSettle,
  type ProviderPoolSnapshot,
  type ProviderReport,
  type ProviderUsageResponse,
  type ProvidersResponse,
  type RecentReposResponse,
  type ResizeRequest,
  type ReviewRequest,
  type ReviewStartResponse,
  type ServerMessage,
  type SessionInfo,
  type SessionOrder,
  type SessionOrderUpdate,
  type SessionCodexRequest,
  type SessionProfileRequest,
  type SessionStyleRequest,
  type SettingsResponse,
  type SettingsUpdate,
  type ShutdownResponse,
  type StatsHarnessFilter,
  type StatsPeriod,
  type StatsResponse,
  type StatsSummaryResponse,
  type TranscribeResponse,
  type UpdateRequest,
  type UpdateState,
  type LocalVoiceAction,
  type LocalVoiceStatus,
  type VoiceArchiveInfo,
  type VoiceArchiveSaveResponse,
  type VoiceCheckRequest,
  type VoiceCheckResponse,
  type VoiceChunkLogEvent,
  type VoiceModelsResponse,
  type VoiceStatus,
  type VoiceUpdate,
  type RoleLogResponse,
  type RoleRulesRequest,
  type RoleRulesResponse,
  type RoleSave,
  type RolesResponse,
  type PresenceClientKind,
  type WorkPresenceSnapshot,
  type AgentKind,
  type AccountsResponse,
  type AccountView,
  type AgentAccountsGroup,
  type AccountLoginView,
  type AccountSwitchRequest,
  type AccountSwitchResponse,
  type AccountPatchRequest,
  type AccountPolicyPatchRequest,
  type AccountImportLocalRequest,
  type AccountLoginStartRequest,
  type AccountLoginSubmitRequest,
  type AccountLoginResolveRequest,
  type AccountLoginCommitRequest,
} from '@shared/api';
import { base64ToBytes } from './lib/bytes';
import { noteMessage } from './lib/trail';

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    /** ErrorResponse.details or PatchTaskResponse.messages */
    public readonly lines: string[] = [],
    public readonly body: unknown = null,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

async function request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  return (await send<T>(method, path, body, signal)).data;
}

async function send<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<{ status: number; data: T }> {
  let res: Response;
  try {
    res = await fetch(path, {
      method, signal,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (e) {
    throw new ApiError(0, `сервер недоступен (${(e as Error).message})`);
  }
  const text = await res.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { error: text.slice(0, 200) };
    }
  }
  if (!res.ok) {
    const d = (data ?? {}) as { error?: string; details?: string[]; messages?: string[] };
    const lines = Array.isArray(d.messages) && d.messages.length ? d.messages : Array.isArray(d.details) ? d.details : [];
    throw new ApiError(res.status, d.error || (lines[0] ?? `HTTP ${res.status}`), lines, data);
  }
  return { status: res.status, data: data as T };
}

/** `/api/providers/:id` and its routes below. */
const providerPath = (id: string, tail = '') => `${ROUTES.providers}/${encodeURIComponent(id)}${tail}`;

export const rest = {
  state: (records = false) => request<AppState>('GET', records ? `${ROUTES.state}?records=1` : ROUTES.state),
  repos: () => request<RecentReposResponse>('GET', ROUTES.repos),
  /** Opens a folder; `init` creates `.qed/` when missing (otherwise the server answers 400 with a hint). Response body differs by backend → ignored. */
  openRepo: (path: string, init = false) => request<unknown>('POST', ROUTES.repos, { path, init } satisfies OpenRepoRequest),
  /** Native folder dialog on the server machine; `path: null` = cancelled. The chosen folder is opened (+ inited) by the server. */
  pickRepo: () => request<PickRepoResponse>('POST', ROUTES.repoPick),
  /** Pins, unpins, reorders or renames projects of the menu (T-076): the prefs as the server keeps them now. */
  patchProjects: (update: ProjectsUpdate) => request<ProjectPrefs>('PATCH', ROUTES.projects, update),
  /** Saves the manual session order of one group (`null` — «Без проекта», or project root; T-324). */
  patchSessionOrder: (update: SessionOrderUpdate) => request<SessionOrder>('PATCH', ROUTES.sessionOrder, update),
  /** `images` — the pictures pasted into the field, base64 (T-094) */
  createTask: (text: string, tags?: string[], images?: string[]) =>
    request<CreateTaskResponse>('POST', ROUTES.tasks, { text, tags, ...(images?.length ? { images } : {}) } satisfies CreateTaskRequest),
  link: (id: string) => request<unknown>('POST', `${ROUTES.tasks}/${encodeURIComponent(id)}/link`),
  patchTask: (id: string, body: PatchTaskRequest) => request<PatchTaskResponse>('PATCH', `${ROUTES.tasks}/${encodeURIComponent(id)}`, body),
  requestClose: (id: string, repo: string) => request<PatchTaskResponse>('POST', `${ROUTES.tasks}/${encodeURIComponent(id)}/close`, { repo }),
  /** «Удалить задачу» (T-111): the task erased — its sessions close, its card, worktree and branch go */
  deleteTask: (id: string) => request<DeleteTaskResponse>('DELETE', `${ROUTES.tasks}/${encodeURIComponent(id)}`),
  /**
   * `created`: 201 = a new pty, started with `prompt`; 200 = the task's live session came back unchanged (`prompt`
   * ignored). The server announces a new session over WS before it answers, so «already in the store» cannot tell them apart.
   */
  spawn: async (body: CreateSessionRequest): Promise<CreateSessionResponse & { created: boolean }> => {
    const r = await send<CreateSessionResponse>('POST', ROUTES.sessions, body);
    return { ...r.data, created: r.status === 201 };
  },
  kill: (id: string) => request<unknown>('DELETE', `${ROUTES.sessions}/${encodeURIComponent(id)}`),
  /** A chat into the project `to`, or out of every project (null, T-200); optional `index` / `order` sets its slot (T-324). */
  moveChat: (id: string, to: string | null, opts?: { index?: number; order?: string[] }) =>
    request<CreateSessionResponse>('POST', `${ROUTES.sessions}/${encodeURIComponent(id)}/move`, {
      to,
      ...(opts?.index !== undefined ? { index: opts.index } : {}),
      ...(opts?.order !== undefined ? { order: opts.order } : {}),
    } satisfies MoveChatRequest),
  /** The past chats without a task of the open project, the last used first (T-060). */
  chats: () => request<ChatHistoryResponse>('GET', ROUTES.chats),
  resize: (id: string, body: ResizeRequest) => request<unknown>('POST', `${ROUTES.sessions}/${encodeURIComponent(id)}/resize`, body),
  /** The chat (T-053): a message pasted into Claude Code's input + Enter, or Esc; 409 — the session takes no input. */
  chat: (id: string, body: ChatSendRequest) => request<unknown>('POST', `${ROUTES.sessions}/${encodeURIComponent(id)}/chat`, body),
  /** Wakes an idle-asleep session explicitly without sending a message (T-312). */
  wakeSession: (id: string) => request<CreateSessionResponse>('POST', `${ROUTES.sessions}/${encodeURIComponent(id)}/wake`),
  /** The rewind to a message or an item of Claude's (T-078, T-212): answered once Claude Code started again on the cut conversation (a few seconds); 409 — not now. */
  rewind: (id: string, body: ChatRewindRequest) => request<ChatRewindResponse>('POST', `${ROUTES.sessions}/${encodeURIComponent(id)}/rewind`, body),
  /** What Claude Code takes after «/» in the session's folder (T-078); the server keeps it per folder (~0.5 s the first time). */
  commands: (id: string) => request<CommandsResponse>('GET', `${ROUTES.sessions}/${encodeURIComponent(id)}/commands`),
  /** A table or a document Claude named opens in its program on the PC (T-206); a device → 403. */
  openFile: (id: string, body: ChatFileOpenRequest) => request<unknown>('POST', `${ROUTES.sessions}/${encodeURIComponent(id)}/file/open`, body),
  /** Short-lived single-file ticket for an external tab or large download on a device (T-299); PC → 400. */
  fileTicket: (id: string, body: ChatFileTicketRequest) => request<ChatFileTicketResponse>('POST', `${ROUTES.sessions}/${encodeURIComponent(id)}/file/ticket`, body),
  /** A SQLite base of the chat (T-309): its tables and a page of rows of one. */
  fileDb: (id: string, file: string, table: string | undefined, offset: number | undefined, limit: number | undefined, item?: string) => request<ChatFileDbResponse>('GET', chatFileDbUrl(id, file, table, offset, limit, item)),
  /** The rows of a read-only query of a SQLite base of the chat (T-309). */
  fileDbQuery: (id: string, body: ChatFileDbQueryRequest, signal?: AbortSignal) => request<ChatFileDbResponse>('POST', `${ROUTES.sessions}/${encodeURIComponent(id)}/file/db`, body, signal),
  /** The answer to a question or the plan the hook holds; 409 — answered already (another board) or gone. */
  answer: (id: string, body: ChatAnswerRequest) => request<unknown>('POST', `${ROUTES.sessions}/${encodeURIComponent(id)}/answer`, body),
  record: (id: string) => request<{ record: DecisionRecord }>('GET', `${ROUTES.records}/${encodeURIComponent(id)}`),
  /** The whole card (T-227): a closed one the state sent without its body; `repo` — the project the board shows. */
  task: (id: string, repo: string) => request<TaskResponse>('GET', `${ROUTES.tasks}/${encodeURIComponent(id)}?repo=${encodeURIComponent(repo)}`),
  /** Claude subscription windows; `refresh` asks Anthropic now instead of the server's minute-old copy. */
  limits: (refresh = false) => request<LimitsResponse>('GET', refresh ? `${ROUTES.limits}?refresh=1` : ROUTES.limits),
  /** Lightweight usage stats summary for the header entry button (T-401). */
  statsSummary: () => request<StatsSummaryResponse>('GET', ROUTES.statsSummary),
  /** Full unified usage statistics across Claude Code, Codex and Antigravity (T-401). */
  stats: (period: StatsPeriod = 'all', harness: StatsHarnessFilter = 'all', refresh = false) => {
    const qs = new URLSearchParams({ period, harness });
    if (refresh) qs.set('refresh', '1');
    return request<StatsResponse>('GET', `${ROUTES.stats}?${qs.toString()}`);
  },
  /** «Разбудить сейчас» (T-101): the agents asleep at the limit go on before the reset. */
  wakeAgents: () => request<LimitSleepResponse>('DELETE', ROUTES.limitSleep),
  /** …and the sessions on Codex asleep at Codex's own limit (T-232). */
  wakeCodexAgents: () => request<LimitSleepResponse>('DELETE', ROUTES.codexLimitSleep),
  /** …and the sessions on Antigravity asleep at Antigravity's own limit (T-252, T-283). */
  wakeAgyAgents: () => request<LimitSleepResponse>('DELETE', ROUTES.agyLimitSleep),
  /** Terminal stalls the board saw → the server's journal (diag.ts). */
  diag: (events: DiagEvent[]) => request<unknown>('POST', ROUTES.diag, { events } satisfies DiagRequest),
  /** Board settings, the same for every project (~/.qed/settings.json on the server). */
  settings: () => request<SettingsResponse>('GET', ROUTES.settings),
  patchSettings: (update: SettingsUpdate) => request<SettingsResponse>('PATCH', ROUTES.settings, update),
  /** Unified live work status snapshot (T-316, T-317: Settings UI & Discord Rich Presence; `refresh` re-checks app icon). */
  presence: (refresh = false) => request<WorkPresenceSnapshot>('GET', refresh ? `${ROUTES.presence}?refresh=1` : ROUTES.presence),
  /** The models Claude Code offers; the server keeps the list (the first read takes ~1 s). */
  models: () => request<ModelsResponse>('GET', ROUTES.models),
  /** The models Codex offers (T-229, `model/list` of its app-server); the server keeps the list. 404 — a server older than Codex sessions. */
  getCodexModels: () => request<CodexModelsResponse>('GET', ROUTES.codexModels),
  /** The models Antigravity offers (T-251, `agy models` as families with their levels); the server keeps the list. 404 — a server older than Antigravity. */
  getAgyModels: () => request<AgyModelsResponse>('GET', ROUTES.agyModels),
  // ---- model profiles: a model with a prompt of its own (T-081) ----
  profiles: () => request<ProfilesResponse>('GET', ROUTES.profiles),
  createProfile: (body: ProfileSave) => request<ProfilesResponse>('POST', ROUTES.profiles, body),
  updateProfile: (id: string, body: ProfileSave) => request<ProfilesResponse>('PUT', `${ROUTES.profiles}/${encodeURIComponent(id)}`, body),
  deleteProfile: (id: string) => request<ProfilesResponse>('DELETE', `${ROUTES.profiles}/${encodeURIComponent(id)}`),
  // ---- agent roles (T-293) ----
  roles: () => request<RolesResponse>('GET', ROUTES.roles),
  createRole: (body: RoleSave) => request<RolesResponse>('POST', ROUTES.roles, body),
  updateRole: (id: string, body: RoleSave) => request<RolesResponse>('PUT', `${ROUTES.roles}/${encodeURIComponent(id)}`, body),
  /** a role of the person's own goes; a ready-made one comes back as it came */
  deleteRole: (id: string) => request<RolesResponse>('DELETE', `${ROUTES.roles}/${encodeURIComponent(id)}`),
  /** «Сгенерировать условия»: the board's background model, up to a few minutes */
  roleRules: (body: RoleRulesRequest) => request<RoleRulesResponse>('POST', ROUTES.roleRules, body),
  roleLog: () => request<RoleLogResponse>('GET', ROUTES.roleLog),
  // ---- model providers: other services' models in the sessions (T-134) ----
  providers: () => request<ProvidersResponse>('GET', ROUTES.providers),
  /** «Подключить»: the address and the key; the server finds the rest (up to ~30 s) */
  connectProvider: (body: ProviderConnect) => request<ProviderReport>('POST', ROUTES.providers, body),
  patchProvider: (id: string, body: ProviderPatch) => request<Provider>('PATCH', providerPath(id), body),
  /** 409 while a profile is on it (the server's words) */
  deleteProvider: (id: string) => request<ProvidersResponse>('DELETE', providerPath(id)),
  /** `model` absent — the connection; given — that model (levels, the cache: a few requests, fractions of a cent) */
  checkProvider: (id: string, body: ProviderCheckRequest) => request<ProviderReport>('POST', providerPath(id, '/check'), body),
  providerCatalog: (id: string) => request<ProviderCatalogResponse>('GET', providerPath(id, '/catalog')),
  /** model ids hold «/» and «:» — always in the body or the query, never in the path */
  addProviderModel: (id: string, body: ProviderModelEdit) => request<Provider>('POST', providerPath(id, '/models'), body),
  editProviderModel: (id: string, body: ProviderModelEdit) => request<Provider>('PATCH', providerPath(id, '/models'), body),
  removeProviderModel: (id: string, model: string) => request<Provider>('DELETE', `${providerPath(id, '/models')}?model=${encodeURIComponent(model)}`),
  /** the suppliers of a model (T-141, OpenRouter); `refresh` — read from the service again */
  providerEndpoints: (id: string, model: string, refresh = false) =>
    request<ProviderEndpointsResponse>('GET', `${providerPath(id, '/endpoints')}?model=${encodeURIComponent(model)}${refresh ? '&refresh=1' : ''}`),
  /** «Разобрать документацию»: 202 and the job; GET — the job (404 — none since the server started); DELETE — stopped */
  startDocs: (id: string) => request<DocsJob>('POST', providerPath(id, '/docs')),
  docsJob: (id: string) => request<DocsJob>('GET', providerPath(id, '/docs')),
  stopDocs: (id: string) => request<DocsJob>('DELETE', providerPath(id, '/docs')),
  /** «Пояснить нейронке» (T-143): the runs; 202 and the run; DELETE — a run going stopped, one that ended forgotten */
  aiSetups: () => request<AiSetupsResponse>('GET', `${ROUTES.providers}/ai`),
  startAiSetup: (body: AiSetupRequest) => request<AiSetup>('POST', `${ROUTES.providers}/ai`, body),
  dropAiSetup: (id: string) => request<AiSetupsResponse>('DELETE', `${ROUTES.providers}/ai/${encodeURIComponent(id)}`),
  /** «Сохранить» (`keep`) or «Вернуть как было» of what the network set */
  settlePending: (id: string, body: ProviderPendingSettle) => request<ProvidersResponse>('POST', providerPath(id, '/pending'), body),
  /** Key pool management (T-417): add 1 or many keys, patch/reorder, delete, check, reset pauses, read live status */
  addProviderKeys: (id: string, body: ProviderKeysAddRequest) => request<ProviderKeysAddResponse>('POST', providerPath(id, '/keys'), body),
  patchProviderKeys: (id: string, body: ProviderKeysPatchRequest) => request<Provider>('PATCH', providerPath(id, '/keys'), body),
  removeProviderKey: (id: string, key: string) => request<Provider>('DELETE', `${providerPath(id, '/keys')}?key=${encodeURIComponent(key)}`),
  checkProviderKeys: (id: string, body: ProviderKeysCheckRequest = {}) => request<ProviderKeysCheckResponse>('POST', providerPath(id, '/keys/check'), body),
  resetProviderKeys: (id: string, body: ProviderKeysResetRequest = {}) => request<ProviderKeysResetResponse>('POST', providerPath(id, '/keys/reset'), body),
  providerKeysStatus: (id: string) => request<ProviderPoolSnapshot>('GET', providerPath(id, '/keys/status')),
  providerUsage: (id: string, opts?: { refresh?: boolean; key?: string }) => {
    const qs = new URLSearchParams();
    if (opts?.refresh) qs.set('refresh', '1');
    if (opts?.key) qs.set('key', opts.key);
    const tail = qs.toString();
    return request<ProviderUsageResponse>('GET', `${providerPath(id, '/usage')}${tail ? `?${tail}` : ''}`);
  },
  /** The conversation goes on with another profile in a new Claude Code (a few seconds); 409 — not now, with the reason. */
  sessionProfile: (id: string, body: SessionProfileRequest) => request<CreateSessionResponse>('POST', `${ROUTES.sessions}/${encodeURIComponent(id)}/profile`, body),
  /** The conversation goes on in another style of answers in a new Claude Code (T-223, a few seconds); 409 — not now, with the reason. */
  sessionStyle: (id: string, body: SessionStyleRequest) => request<CreateSessionResponse>('POST', `${ROUTES.sessions}/${encodeURIComponent(id)}/style`, body),
  /** A session on Codex goes on with another model or level (T-229): its next turns take them, no restart; 409 — a session of Claude Code. */
  setSessionCodex: (id: string, body: SessionCodexRequest) => request<CreateSessionResponse>('POST', `${ROUTES.sessions}/${encodeURIComponent(id)}/codex`, body),
  /** A session on Antigravity goes on with another model or level (T-251): its next turn takes them, no restart; 409 — another agent's session. */
  setSessionAgy: (id: string, body: SessionAgyRequest) => request<CreateSessionResponse>('POST', `${ROUTES.sessions}/${encodeURIComponent(id)}/agy`, body),
  /** The server process: how many live sessions of every project a stop would close (`live`). */
  health: () => request<HealthResponse>('GET', ROUTES.health),
  /** Stops the server: 202, then it closes every session and exits; 409 — it is stopping already. */
  shutdown: () => request<ShutdownResponse>('POST', ROUTES.shutdown),
  /** «Обновить до X» (T-184): 202 — the update's process started; 409 — it cannot now (ApiError.lines: what to do) */
  update: (body: UpdateRequest) => request<UpdateState>('POST', ROUTES.update, body),
  // ---- review models: Codex, Antigravity and Claude Code (T-395) ----
  /** Installed review models and their check status (`check=1` checks installed logins without flipping `enabled`). */
  helpers: (check = false) => request<HelpersResponse>('GET', check ? `${ROUTES.helpers}?check=1` : ROUTES.helpers),
  /** Toggle default participation (`enabled`), review model (`model`) or depth (`effort`). */
  patchHelper: (id: HelperId, body: HelperPatchRequest) => request<HelperInfo>('PATCH', `${ROUTES.helpers}/${id}`, body),
  /** «Разрешить» the commands of the open project's config.yaml the board showed (T-185). */
  trust: (body: TrustRequest) => request<TrustResponse>('POST', ROUTES.trust, body),
  /** Enable and check login now (or recheck). */
  connectHelper: (id: HelperId) => request<HelperInfo>('POST', `${ROUTES.helpers}/${id}/connect`),
  /** «Войти» of Codex: its own login — a page for the browser, or (`device`) a code to type on any device. */
  codexLogin: (device: boolean) => request<HelperInfo>('POST', `${ROUTES.helpers}/codex/login`, { device } satisfies HelperLoginRequest),
  cancelCodexLogin: () => request<HelperInfo>('DELETE', `${ROUTES.helpers}/codex/login`),
  // ---- official harness multi-account management (T-418) ----
  accounts: () => request<AccountsResponse>('GET', ROUTES.accounts),
  switchAccount: (agent: AgentKind, id: string) =>
    request<AccountSwitchResponse>('POST', `${ROUTES.accounts}/${agent}/active`, { id } satisfies AccountSwitchRequest),
  patchAccount: (agent: AgentKind, id: string, body: AccountPatchRequest) =>
    request<AccountView>('PATCH', `${ROUTES.accounts}/${agent}/${encodeURIComponent(id)}`, body),
  setAccountPolicy: (agent: AgentKind, auto_switch: boolean) =>
    request<AgentAccountsGroup>('PATCH', `${ROUTES.accounts}/${agent}/policy`, { auto_switch } satisfies AccountPolicyPatchRequest),
  removeAccount: (agent: AgentKind, id: string, keepHistory = false) =>
    request<AgentAccountsGroup>(
      'DELETE',
      `${ROUTES.accounts}/${agent}/${encodeURIComponent(id)}${keepHistory ? '?keep_history=1' : ''}`,
    ),
  importLocalAccount: (agent: AgentKind, body: AccountImportLocalRequest = {}) =>
    request<{ account: AccountView; group: AgentAccountsGroup }>('POST', `${ROUTES.accounts}/${agent}/import-local`, body),
  refreshAccount: (agent: AgentKind, id: string) =>
    request<AccountView>('POST', `${ROUTES.accounts}/${agent}/${encodeURIComponent(id)}/refresh`),
  startAccountLogin: (agent: AgentKind, body: AccountLoginStartRequest) =>
    request<AccountLoginView>('POST', `${ROUTES.accounts}/${agent}/login`, body),
  submitAccountLogin: (agent: AgentKind, body: AccountLoginSubmitRequest) =>
    request<AccountLoginView>('POST', `${ROUTES.accounts}/${agent}/login/submit`, body),
  resolveAccountLogin: (agent: AgentKind, body: AccountLoginResolveRequest) =>
    request<AccountLoginView>('POST', `${ROUTES.accounts}/${agent}/login/resolve`, body),
  commitAccountLogin: (agent: AgentKind, body: AccountLoginCommitRequest) =>
    request<{ login: AccountLoginView | null; group: AgentAccountsGroup }>('POST', `${ROUTES.accounts}/${agent}/login/commit`, body),
  cancelAccountLogin: (agent: AgentKind) =>
    request<AgentAccountsGroup>('DELETE', `${ROUTES.accounts}/${agent}/login`),
  /** Limits of the connected models; `refresh` asks the providers now instead of the server's copy. */
  helperLimits: (refresh = false) => request<HelperLimitsResponse>('GET', refresh ? `${ROUTES.helperLimits}?refresh=1` : ROUTES.helperLimits),
  /** «Ревью» on live subagents (T-395): 202 — `{ state: 'queued' | 'running', agents, children? }`; 409 — why not. */
  review: (task: string, repo?: string, agents?: HelperId[]) =>
    request<ReviewStartResponse>('POST', `${ROUTES.tasks}/${encodeURIComponent(task)}/review`, {
      ...(repo ? { repo } : {}),
      ...(agents?.length ? { agents } : {}),
    } satisfies ReviewRequest),
  /** «Отменить» / «Остановить»: cancels a queued review or stops running reviewer subagents. */
  stopReview: (task: string) => request<{ ok: true }>('DELETE', `${ROUTES.tasks}/${encodeURIComponent(task)}/review`),
  // ---- the voice input of the chat through OpenRouter (T-105) ----
  /** The key (masked), the model and the proxy (no password) as the server keeps them. */
  /** `warm` — the microphone is pressed: the server opens the way to the recognition meanwhile (T-195) */
  voice: (warm = false) => request<VoiceStatus>('GET', warm ? `${ROUTES.voice}?warm=1` : ROUTES.voice),
  localVoice: (action?: LocalVoiceAction) => request<LocalVoiceStatus>(action ? 'POST' : 'GET', ROUTES.voiceLocal, action),
  importVoice: async (file: File, signal: AbortSignal): Promise<LocalVoiceStatus> => {
    const res = await fetch(ROUTES.voiceImport, {
      method: 'POST', headers: { 'x-gguf-name': encodeURIComponent(file.name) }, body: file, signal, redirect: 'error',
    });
    const data = await res.json();
    if (!res.ok) throw new ApiError(res.status, data.error || 'Не удалось добавить модель');
    return data;
  },
  cancelLocalVoice: (id: string) => request('POST', ROUTES.voiceLocalCancel, { id }),
  patchVoice: (body: VoiceUpdate) => request<VoiceStatus>('PATCH', ROUTES.voice, body),
  /** OpenRouter through the proxy: reached or why not, the latency, the key taken or not (never a refusal for the network). */
  checkVoice: (body: VoiceCheckRequest) => request<VoiceCheckResponse>('POST', ROUTES.voiceCheck, body),
  voiceModels: () => request<VoiceModelsResponse>('GET', ROUTES.voiceModels),
  /**
   * The recording as it is (its type in Content-Type) → its words; `signal` — «отмена» while OpenRouter listens; `id` —
   * the recording's name (T-166): asked again with it, the server joins the recognition going or answers from memory.
   * A connection that broke (before the answer or in its middle) — ApiError 0; so is a 502–504 of a proxy on the way
   * (the dev server, the remote access) that lost the server: the server's own refusals are JSON with `error`.
   */
  voiceChunkEvent: (event: VoiceChunkLogEvent) => request<{ ok: boolean }>('POST', ROUTES.voiceChunkEvent, event),
  voiceArchive: () => request<VoiceArchiveInfo>('GET', ROUTES.voiceArchive),
  clearVoiceArchive: () => request<VoiceArchiveInfo>('DELETE', ROUTES.voiceArchive),
  saveVoiceArchive: async (audio: Blob, baseId: string, target: string, chunks: number[]): Promise<VoiceArchiveSaveResponse> => {
    const params = new URLSearchParams({ id: baseId, target, chunks: chunks.join(',') });
    const res = await fetch(`${ROUTES.voiceArchiveSave}?${params.toString()}`, {
      method: 'POST',
      headers: { 'content-type': audio.type || 'audio/wav' },
      body: audio,
      redirect: 'error',
    });
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!res.ok) throw new ApiError(res.status, (data as { error?: string } | null)?.error || `HTTP ${res.status}`, [], data);
    return (data as VoiceArchiveSaveResponse) ?? { saved: false };
  },
  transcribe: async (audio: Blob, signal?: AbortSignal, id?: string, chunk?: { target: string; chunk?: boolean; fallback?: boolean; local?: boolean }): Promise<TranscribeResponse> => {
    let res: Response;
    let text: string;
    try {
      const params = new URLSearchParams();
      if (id) params.set('id', id);
      if (chunk) {
        if (chunk.fallback) params.set('fallback', '1');
        else if (chunk.chunk || chunk.local === undefined) params.set('chunk', '1');
        params.set('target', chunk.target);
      }
      const qs = params.toString();
      const path = chunk?.local ? ROUTES.voiceLocalTranscribe : ROUTES.voiceTranscribe;
      const url = qs ? path + '?' + qs : path;
      res = await fetch(url, { method: 'POST', headers: { 'content-type': audio.type || 'application/octet-stream' }, body: audio, signal, redirect: 'error' });
      text = await res.text();
    } catch (e) {
      if ((e as Error).name === 'AbortError') throw e;
      throw new ApiError(0, `сервер недоступен (${(e as Error).message})`);
    }
    let data: unknown = null;
    let own = false;
    try {
      data = text ? JSON.parse(text) : null;
      own = typeof (data as { error?: unknown } | null)?.error === 'string';
    } catch {
      data = { error: text.slice(0, 200) };
    }
    if (!res.ok && !own && res.status >= 502 && res.status <= 504) throw new ApiError(0, `сервер недоступен (HTTP ${res.status})`);
    if (!res.ok) throw new ApiError(res.status, (data as { error?: string } | null)?.error || `HTTP ${res.status}`, [], data);
    return data as TranscribeResponse;
  },
};

// ---------- websocket --------------------------------------------------------------------------

/** The chat of a session (T-053): what the board applies to its chats (chat/store.ts), not to the board's state. */
export type ChatServerMessage = Extract<ServerMessage, { type: 'chat' | 'chat-ops' | 'chat-older' | 'chat-agent' }>;

export interface WsHandlers {
  onOpen?: () => void;
  onClose?: () => void;
  /** full state arrived (initial or after reconnect) */
  onState?: (state: AppState) => void;
  /** incremental resume finished (`?since=&repo=` or hidden wake, T-282): all missed deltas arrived right before this */
  onStateSync?: (seq: number) => void;
  onServer?: (msg: ServerMessage) => void;
  onTerm?: (session: string, bytes: Uint8Array) => void;
  /** `cols`/`rows` — the size the snapshot was taken at (absent for the raw-output fallback) */
  onScrollback?: (session: string, bytes: Uint8Array, cols?: number, rows?: number) => void;
  /** a snapshot, changes, older items or an agent's conversation of a chat the board opened */
  onChat?: (msg: ChatServerMessage) => void;
  /** the server does not know the chat (`NO_CHAT_ERROR_RE`): the board shows terminals */
  onChatUnsupported?: () => void;
  /**
   * The server closed the connection with WS_CLOSE_UNPAIRED: this device has no access any more (revoked on the PC,
   * unpaired). The client stops reconnecting; the board shows the pairing screen. Once per connection.
   */
  onUnpaired?: () => void;
  /**
   * The page came back after SUSPECT_HIDDEN_MS or longer hidden and the server spoke on a connection that lives (T-227):
   * `ms` — how long the board showed only what it had, `what` — how long it was hidden and how the connection came back.
   */
  onWake?: (ms: number, what: string) => void;
}

export type WsStatus = 'connecting' | 'open' | 'closed';

/**
 * No message this long after a ping → the connection is gone though the socket says «open» (a phone that slept, a
 * network that changed): the client drops it and connects again at once, without the reconnect pause.
 */
export const PONG_TIMEOUT_MS = 5000;
/** A connection that does not open this long is given up (a phone just woken, its radio not up yet) and tried again. */
export const CONNECT_TIMEOUT_MS = 10_000;
/** A pong timer that fires this much later than due measured nothing: the page was frozen — the board asks again. */
const LATE_MS = 1000;
/**
 * Hidden this long, a page may have been frozen past the server's look at its socket (src/server/ws.ts PING_INTERVAL_MS,
 * 30 s): Android freezes an app in the background within seconds, the server drops a socket that does not answer, and the
 * page learns it only when a ping goes unanswered (PONG_TIMEOUT_MS) or the close comes in. Back from such a while, the
 * board opens a second connection at once beside the ping of the old one (T-227): whichever answers first is kept.
 */
export const SUSPECT_HIDDEN_MS = 15_000;
/**
 * Wait this long after waking from a medium background absence before opening a parallel spare socket (T-282):
 * with quiet hidden parking on the server, live sockets answer `pong` in ~400–600 ms and dead ones deliver buffered
 * `onclose` in ~10 ms — delaying the spare avoids wasting a duplicate TLS handshake on healthy wakes while still
 * beating PONG_TIMEOUT_MS by >4 s on silent half-open zombies.
 */
export const SPARE_DELAY_MS = 750;
/** Past the server's quiet hidden parking window (10 min): the old socket was reclaimed, so open a spare at once. */
export const STALE_HIDDEN_MS = 10 * 60_000;
/** A close this soon after the page came back is the one it lost while away: quick reconnects go without the pause. */
export const QUICK_RETRY_MS = 10_000;
/** Pause before the second quick retry when Android's network is still waking up (`ERR_NETWORK_IO_SUSPENDED`). */
export const QUICK_RETRY_SECOND_MS = 150;

const STATE_DELTA_TYPES = new Set<ServerMessage['type']>([
  'task',
  'task-removed',
  'record',
  'session',
  'session-removed',
  'away',
  'session-order',
  'link-result',
  'release',
  'task-images',
  'helpers',
  'helper-limits',
  'limit-sleep',
  'codex-limit-sleep',
  'agy-limit-sleep',
  'accounts',
  'account-login',
  'update',
]);

/** A page back from a while hidden, until the server speaks on a connection that lives (`onWake`). */
interface Waking {
  at: number;
  hidden: number;
  /** the socket the page came back with, and what it said of itself */
  old: WebSocket | null;
  was: string;
  /** how the connection came back: the spare opened beside the ping, or a new one after the old was given up */
  via: 'spare' | 'reconnect' | null;
}
/**
 * A bridge for «the board is new, its server is old»: `dist` rebuilt while the running server waits for a restart
 * (the owner restarts it only with no live sessions) — the new page then talks to the old process. That server answers
 * `ping` / `presence` with this error (src/server/ws.ts `validate`: they carry no `session`), and an error notice stays
 * until closed: one every 25 s would bury the board. The board sends no other message without `session`, so this
 * exact text means only «the server does not know ping»: it counts as the answer (the connection lives) and shows
 * nothing. Can go once every server in use knows `ping` (T-034).
 */
export const NO_SESSION_ERROR = 'в сообщении не указана сессия (поле session)';
/**
 * The same bridge for the chat (T-053): a server from before it answers `chat-open` and the other `chat-*` messages with
 * this error (src/server/ws.ts `validate`). The board shows no notice — one per tab and connection would bury it — and
 * shows the terminals instead of the chats. Can go once every server in use knows the chat.
 */
export const NO_CHAT_ERROR_RE = /^неизвестный тип сообщения «chat-(?:open|close|more|agent)»$/;

const CONNECTING = 0;
const OPEN = 1;

/** What a socket said of itself when the page came back (the journal's `wake` line). */
function socketWord(sock: WebSocket | null): string {
  if (!sock) return 'none';
  return ['connecting', 'open', 'closing', 'closed'][sock.readyState] ?? 'unknown';
}

/** Minimum gap between lightweight trusted UI activity pulses over WebSocket (T-316). */
export const UI_PRESENCE_PULSE_MS = 15_000;

/** Coarse platform identifier sent in WS `presence` so the server shows the right device icon (T-316). */
export function detectPresenceClient(): PresenceClientKind {
  try {
    const host = typeof location !== 'undefined' ? location.hostname.toLowerCase() : '';
    if (host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]') return 'pc';
    const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
    if (/android/i.test(ua)) return 'android';
    if (/iphone|ipad|ipod/i.test(ua)) return 'ios';
    if (/macintosh|mac os x/i.test(ua)) return 'mac';
    return 'device';
  } catch {
    return 'pc';
  }
}

export class WsClient {
  private sock: WebSocket | null = null;
  private attempt = 0;
  /** the pause before the next connect */
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** gives up a connect that hangs */
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  /** a ping every HEARTBEAT_MS while the page is visible */
  private beat: ReturnType<typeof setInterval> | null = null;
  /** a ping waits for an answer: no message till it fires → the connection is gone */
  private pongTimer: ReturnType<typeof setTimeout> | null = null;
  private pingAt = 0;
  private visible = true;
  private focused = typeof document !== 'undefined' ? document.hasFocus() : true;
  private lastActivePulseAt = 0;
  private stopped = false;
  /** when the page went hidden; null — visible */
  private hiddenAt: number | null = null;
  /** a second connection opened beside the ping after a long while hidden (`SUSPECT_HIDDEN_MS`): the first answer wins */
  private spare: WebSocket | null = null;
  /** delays opening the spare on medium background wakes so live sockets answer `pong` first */
  private spareTimer: ReturnType<typeof setTimeout> | null = null;
  /** when the page last came back: quick reconnects go without the pause (`QUICK_RETRY_MS`), up to 2 attempts */
  private wokeAt = -Infinity;
  private quickRetries = 0;
  private waking: Waking | null = null;
  /** latest state sequence & repo root synced from the server: sent as `?since=&repo=` on reconnect (T-282) */
  private stateSeq: number | null = null;
  private stateRepo: string | null = null;
  status: WsStatus = 'closed';
  handlers: WsHandlers = {};

  /** `url` — `/ws` of the page's own server when absent; `open` — tests hand in a fake WebSocket. */
  constructor(
    private readonly url?: string,
    private readonly open: (url: string) => WebSocket = (u) => new WebSocket(u),
  ) {}

  private connectUrl(): string {
    const base = this.url ?? `${wsUrl()}?slim=1`;
    if (this.stateSeq === null) return base;
    const sep = base.includes('?') ? '&' : '?';
    return `${base}${sep}since=${this.stateSeq}&repo=${encodeURIComponent(this.stateRepo ?? '')}`;
  }

  connect(): void {
    this.stopped = false;
    if (this.sock && (this.sock.readyState === OPEN || this.sock.readyState === CONNECTING)) return;
    this.clearTimer();
    this.clearSpareTimer();
    // the spare opened beside the ping is on its way already: it is the new connection
    const spare = this.spare;
    if (spare) {
      this.spare = null;
      if (spare.readyState === OPEN || spare.readyState === CONNECTING) {
        if (this.waking) this.waking.via ??= 'spare';
        this.take(spare);
        return;
      }
    }
    this.status = 'connecting';
    let sock: WebSocket;
    try {
      sock = this.open(this.connectUrl());
    } catch {
      this.status = 'closed';
      this.scheduleReconnect();
      return;
    }
    if (this.waking) this.waking.via ??= 'reconnect';
    this.take(sock);
  }

  /** `sock` becomes the connection: its events drive the client; one already open counts as opened now. */
  private take(sock: WebSocket): void {
    this.sock = sock;
    this.status = 'connecting';
    this.clearConnectTimer();
    this.connectTimer = setTimeout(() => {
      this.connectTimer = null;
      if (this.sock !== sock || sock.readyState !== CONNECTING) return;
      this.drop(sock);
      this.scheduleReconnect();
    }, CONNECT_TIMEOUT_MS);
    sock.onopen = () => {
      if (this.sock === sock) this.opened();
    };
    sock.onmessage = (ev) => {
      if (this.sock !== sock) return;
      // any message is a sign of life, a broken one too
      this.alive();
      const at = performance.now();
      const text = String(ev.data);
      let msg: ServerMessage;
      try {
        msg = JSON.parse(text) as ServerMessage;
      } catch {
        return;
      }
      // keep the resume cursor aligned with the server's delta ring (T-282)
      if (msg.type === 'state') {
        this.stateSeq = typeof msg.seq === 'number' ? msg.seq : null;
        this.stateRepo = msg.state?.repo?.root ?? null;
      } else if (msg.type === 'state-sync') {
        this.stateSeq = msg.seq;
      } else if (msg.type === 'pong') {
        if (typeof msg.seq === 'number') this.stateSeq = msg.seq;
      } else if (this.stateSeq !== null && STATE_DELTA_TYPES.has(msg.type)) {
        this.stateSeq++;
      }
      // the old connection answers the ping after a long while hidden: it lives — the spare is not needed
      if (msg.type === 'pong') this.ponged(sock);
      this.dispatch(msg);
      // a new connection's first state or incremental sync: the board has the server's word again
      if ((msg.type === 'state' || msg.type === 'state-sync') && this.waking && this.waking.old !== sock) this.woke(this.waking.via ?? 'reconnect');
      // a heavy one goes to the board's trail (T-208, lib/trail.ts) with the drawing it caused: React draws in a
      // microtask queued during the handling, this one comes after it
      queueMicrotask(() => noteMessage(msg.type, text.length, at));
    };
    sock.onclose = (ev) => {
      if (this.sock !== sock) return;
      this.sock = null;
      this.clearConnectTimer();
      this.clearSpareTimer();
      this.stopBeat();
      this.clearPong();
      const was = this.status;
      this.status = 'closed';
      if (ev.code === WS_CLOSE_UNPAIRED) {
        // no access: knocking again changes nothing — the pairing screen takes over. It hears first: a guard set on
        // `onClose` (remote/access.ts re-asks /api/me after a close) then finds the screen shown and asks nothing
        this.stopped = true;
        this.clearTimer();
        this.handlers.onUnpaired?.();
        if (was !== 'closed') this.handlers.onClose?.();
        return;
      }
      if (was !== 'closed') this.handlers.onClose?.();
      this.scheduleReconnect();
    };
    sock.onerror = () => {
      /* onclose follows */
    };
    if (sock.readyState === OPEN) this.opened();
  }

  private opened(): void {
    this.clearConnectTimer();
    this.attempt = 0;
    this.quickRetries = 0;
    this.status = 'open';
    this.presence();
    this.startBeat();
    this.handlers.onOpen?.();
  }

  /**
   * After a long while hidden, a second connection beside the ping of the old one (T-227, T-282): the old may be dead
   * though it says «open», and the ping would show it only in PONG_TIMEOUT_MS. The spare opens first → it is the
   * connection, the old one goes; the old answers first → the spare goes before it opens.
   */
  private openSpare(): void {
    if (this.spare || this.stopped) return;
    let spare: WebSocket;
    try {
      spare = this.open(this.connectUrl());
    } catch {
      return;
    }
    this.spare = spare;
    spare.onopen = () => {
      if (this.spare !== spare) return;
      this.spare = null;
      if (this.waking) this.waking.via = 'spare';
      const old = this.sock;
      if (old) this.drop(old);
      this.take(spare);
    };
    spare.onclose = () => {
      if (this.spare === spare) this.spare = null;
    };
    spare.onerror = () => {
      /* onclose follows */
    };
  }

  private scheduleSpare(delayMs: number): void {
    if (this.spare || this.spareTimer || this.stopped) return;
    if (delayMs <= 0) {
      this.openSpare();
      return;
    }
    this.spareTimer = setTimeout(() => {
      this.spareTimer = null;
      if (this.visible && !this.stopped && this.sock?.readyState === OPEN) this.openSpare();
    }, delayMs);
  }

  private clearSpareTimer(): void {
    if (this.spareTimer) clearTimeout(this.spareTimer);
    this.spareTimer = null;
  }

  private dropSpare(): void {
    this.clearSpareTimer();
    const spare = this.spare;
    if (!spare) return;
    this.spare = null;
    spare.onopen = null;
    spare.onmessage = null;
    spare.onclose = null;
    spare.onerror = null;
    try {
      spare.close();
    } catch {
      /* closing already */
    }
  }

  /** A pong on `sock`: the connection lives — a spare on its way is not needed; a page back from a while hidden is current. */
  private ponged(sock: WebSocket): void {
    if (sock !== this.sock) return;
    this.dropSpare();
    if (this.waking && this.waking.old === sock) this.woke('pong');
  }

  /** The page back from a while hidden heard the server on a connection that lives: the journal learns how long it took. */
  private woke(how: string): void {
    const w = this.waking;
    if (!w) return;
    this.waking = null;
    this.handlers.onWake?.(Math.max(0, Date.now() - w.at), `hidden ${Math.round(w.hidden / 1000)}s socket ${w.was} ${how}`);
  }

  private dispatch(msg: ServerMessage): void {
    switch (msg.type) {
      case 'term':
        this.handlers.onTerm?.(msg.session, base64ToBytes(msg.data));
        return;
      case 'term-scrollback':
        this.handlers.onScrollback?.(msg.session, base64ToBytes(msg.data), msg.cols, msg.rows);
        return;
      case 'state':
        this.handlers.onServer?.(msg);
        this.handlers.onState?.(msg.state);
        return;
      case 'state-sync':
        this.handlers.onStateSync?.(msg.seq);
        return;
      case 'pong':
        return; // done its job in `alive`
      case 'chat':
      case 'chat-ops':
      case 'chat-older':
      case 'chat-agent':
        this.handlers.onChat?.(msg);
        return;
      case 'error':
        if (msg.message === NO_SESSION_ERROR) return;
        if (NO_CHAT_ERROR_RE.test(msg.message)) {
          this.handlers.onChatUnsupported?.();
          return;
        }
        this.handlers.onServer?.(msg);
        return;
      default:
        this.handlers.onServer?.(msg);
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.timer) return;
    // the close of the connection the page lost while away: quick reconnects (0 ms, then 150 ms if network is still waking)
    if (this.quickRetries > 0 && Date.now() - this.wokeAt < QUICK_RETRY_MS) {
      const delay = this.quickRetries >= 2 ? 0 : QUICK_RETRY_SECOND_MS;
      this.quickRetries--;
      this.timer = setTimeout(() => {
        this.timer = null;
        this.connect();
      }, delay);
      return;
    }
    const base = Math.min(5000, 500 * 2 ** this.attempt);
    const jitter = base * (Math.random() * 0.4 - 0.2);
    const delay = Math.max(250, Math.round(base + jitter));
    this.attempt = Math.min(this.attempt + 1, 6);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.connect();
    }, delay);
  }

  /**
   * The page came back (visible again, `pageshow`, `resume`, `online`, `focus`, a launch of the installed app): a closed
   * connection connects now, without the pause; an open one is asked whether it still lives. `suspect` — the page may
   * have lost it while away (hidden SUSPECT_HIDDEN_MS or longer, unfrozen, back from the cache of pages, a new network):
   * a second connection opens beside the ping (immediately on explicit wake/stale absence, or after SPARE_DELAY_MS so
   * quietly-parked live sockets answer `pong` without wasting a TLS handshake, T-282).
   */
  wake(suspect = false, spareDelayMs = 0): void {
    if (this.stopped) return;
    this.wokeAt = Date.now();
    this.quickRetries = 2;
    if (!this.sock) {
      this.connect();
      return;
    }
    if (this.sock.readyState === OPEN) {
      this.ping();
      this.startBeat();
      if (suspect) this.scheduleSpare(spareDelayMs);
    } else if (this.sock.readyState !== CONNECTING) {
      // closing or closed, its `close` not delivered yet (a frozen page gets it late, or never): a new one now
      this.drop(this.sock);
      this.connect();
    }
  }

  /**
   * The page became visible / hidden (`visibilitychange`). The server learns it (`presence`: a device looking at its
   * board gets no notifications); pings go only while the page is visible — a hidden one is frozen by the browser
   * anyway, and the first look after it asks at once.
   */
  setVisible(visible: boolean): void {
    if (visible === this.visible) {
      if (visible) this.wake();
      return;
    }
    this.visible = visible;
    if (!visible) this.focused = false;
    else this.focused = typeof document !== 'undefined' ? document.hasFocus() : true;
    this.presence();
    if (visible) {
      const hidden = this.hiddenAt === null ? 0 : Date.now() - this.hiddenAt;
      this.hiddenAt = null;
      const suspect = hidden >= SUSPECT_HIDDEN_MS;
      const spareDelay = hidden >= STALE_HIDDEN_MS ? 0 : SPARE_DELAY_MS;
      if (suspect && !this.stopped) this.waking = { at: Date.now(), hidden, old: this.sock, was: socketWord(this.sock), via: null };
      this.wake(suspect, spareDelay);
    } else {
      this.hiddenAt = Date.now();
      this.waking = null;
      this.dropSpare();
      this.stopBeat();
      this.clearPong();
    }
  }

  /** true if sent; false when not connected (message dropped). */
  send(msg: ClientMessage): boolean {
    const sock = this.sock;
    if (!sock || sock.readyState !== OPEN) return false;
    try {
      sock.send(JSON.stringify(msg));
    } catch {
      return false;
    }
    return true;
  }

  close(): void {
    this.stopped = true;
    this.dropSpare();
    this.waking = null;
    this.clearTimer();
    this.clearConnectTimer();
    this.stopBeat();
    this.clearPong();
    const sock = this.sock;
    this.sock = null;
    try {
      sock?.close();
    } catch {
      /* closing already */
    }
    this.status = 'closed';
  }

  /** Any message: the connection lives. */
  private alive(): void {
    this.clearPong();
  }

  /** One ping at a time; no message within PONG_TIMEOUT_MS → the socket is dropped and a new one opens at once. */
  private ping(): void {
    const sock = this.sock;
    if (!sock || sock.readyState !== OPEN || this.pongTimer) return;
    try {
      sock.send(JSON.stringify({ type: 'ping' } satisfies ClientMessage));
    } catch {
      return;
    }
    this.pingAt = Date.now();
    this.pongTimer = setTimeout(() => {
      this.pongTimer = null;
      if (this.sock !== sock) return;
      if (Date.now() - this.pingAt > PONG_TIMEOUT_MS + LATE_MS) {
        this.ping();
        return;
      }
      this.drop(sock);
      this.connect();
    }, PONG_TIMEOUT_MS);
  }

  /** Window focus / blur (T-316): sends a lightweight presence update while visible. */
  setFocused(focused: boolean): void {
    if (focused === this.focused) return;
    this.focused = focused;
    if (this.visible) this.presence(false);
  }

  /**
   * Trusted UI interaction pulse (T-316): throttled to at most once per `UI_PRESENCE_PULSE_MS` while visible.
   * Never sends while hidden (preserves quiet hidden mobile socket parking, D-2026-11-24-T282).
   */
  noteTrustedActivity(): void {
    if (!this.visible) return;
    const now = Date.now();
    if (now - this.lastActivePulseAt < UI_PRESENCE_PULSE_MS) return;
    this.lastActivePulseAt = now;
    this.presence(true);
  }

  private presence(active = false): void {
    const sock = this.sock;
    if (!sock || sock.readyState !== OPEN) return;
    try {
      const msg: Extract<ClientMessage, { type: 'presence' }> = {
        type: 'presence',
        visible: this.visible,
        focused: this.visible ? this.focused : false,
        client: detectPresenceClient(),
        ...(active && this.visible ? { active: true } : {}),
      };
      sock.send(JSON.stringify(msg));
    } catch {
      /* closing: the next connection says it */
    }
  }

  /** Gives the socket up without waiting for its `close`: a dead connection may take minutes to report it. */
  private drop(sock: WebSocket): void {
    sock.onopen = null;
    sock.onmessage = null;
    sock.onclose = null;
    sock.onerror = null;
    try {
      sock.close();
    } catch {
      /* closing already */
    }
    if (this.sock === sock) this.sock = null;
    this.clearConnectTimer();
    this.clearSpareTimer();
    this.stopBeat();
    this.clearPong();
    const was = this.status;
    this.status = 'closed';
    if (was !== 'closed') this.handlers.onClose?.();
  }

  private startBeat(): void {
    this.stopBeat();
    if (!this.visible || this.status !== 'open') return;
    this.beat = setInterval(() => this.ping(), HEARTBEAT_MS);
  }

  private stopBeat(): void {
    if (this.beat) clearInterval(this.beat);
    this.beat = null;
  }

  private clearPong(): void {
    if (this.pongTimer) clearTimeout(this.pongTimer);
    this.pongTimer = null;
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private clearConnectTimer(): void {
    if (this.connectTimer) clearTimeout(this.connectTimer);
    this.connectTimer = null;
  }
}

function wsUrl(): string {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}${ROUTES.ws}`;
}

export const ws = new WsClient();

export type { SessionInfo };
