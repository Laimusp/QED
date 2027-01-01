/**
 * HTTP/WS contract between `qed serve` (src/server) and the UI (ui/). SPEC §«HTTP/WS API».
 * From src/ the UI imports only this file and labels.ts (both at runtime) plus schema types.
 */
import type { BuildsOn, DecisionClass, DecisionRecord, LinkConflict, MergeState, QedConfig, RecordStatus, ReleaseConfig, ReleaseMode, ReleaseRun, SessionState, Task, TaskKind, TaskStatus } from './schema.js';
export type { BuildsOn, DecisionClass, DecisionRecord, LinkConflict, MergeState, QedConfig, RecordStatus, ReleaseConfig, ReleaseMode, ReleaseRun, SessionState, Task, TaskKind, TaskStatus };
import type { ChatPeerMeta, PeerMessageIntent, PeerWakeKind } from './peer.js';
export {
  PEER_AUTO_HOP_LIMIT_DEFAULT,
  PEER_CHAIN_DEPTH_MAX,
  PEER_INTENTS,
  PEER_MESSAGE_MAX,
  PEER_MESSAGE_TAG,
  PEER_SENDER_HOURLY_CAP,
  PEER_SUMMARY_MAX_CHARS,
  PEER_WAKE_ENVELOPE_MAX_CHARS,
  PEER_WAKE_KINDS,
  PEER_WAKE_TAG,
  isPeerMessageIntent,
  isPeerWakeKind,
  type ChatPeerMeta,
  type PeerMessageIntent,
  type PeerWakeKind,
} from './peer.js';
export {
  DEFAULT_VOICE_HOTKEY,
  VOICE_HOTKEY_OFF,
  VOICE_HOTKEY_PRESETS,
  captureVoiceHotkey,
  formatVoiceHotkey,
  formatVoiceHotkeyModifiers,
  isModifierKeyEvent,
  isVoiceHotkeyPreset,
  matchesVoiceHotkey,
  parseVoiceHotkey,
  resolveVoiceKeyCode,
  validateVoiceHotkey,
  voiceHotkeyConflict,
  type ParsedVoiceHotkey,
  type VoiceHotkeyEvent,
  type VoiceHotkeyPreset,
} from './voice-hotkey.js';
import type { VoiceChunking, VoiceChunkingUpdate } from './voice-chunking.js';
export {
  DEFAULT_VOICE_CHUNKING,
  DEFAULT_VOICE_CHUNK_SECONDS,
  VOICE_CHUNK_ERROR_CODES,
  VOICE_CHUNK_EVENT_KINDS,
  VOICE_CHUNK_MAX_INFLIGHT,
  VOICE_CHUNK_MAX_SECONDS,
  VOICE_CHUNK_MIN_SECONDS,
  VOICE_CHUNK_TARGET_RE,
  VOICE_FALLBACK_OUTCOMES,
  VOICE_TAIL_SKIP_REASONS,
  chunkBaseFromId,
  chunkIdOf,
  chunkIndexFromId,
  isDefaultVoiceChunking,
  isValidVoiceChunkSeconds,
  normalizeVoiceChunking,
  parseVoiceChunkSecondsInput,
  validateVoiceChunkLogEvent,
  validateVoiceChunkSeconds,
  validateVoiceChunkingUpdate,
  type VoiceChunkErrorCode,
  type VoiceChunkEventKind,
  type VoiceChunkLogEvent,
  type VoiceChunking,
  type VoiceChunkingUpdate,
  type VoiceFallbackOutcome,
  type VoiceTailSkipReason,
} from './voice-chunking.js';
import type { VoiceArchiveStatus, VoiceArchiveUpdate } from './voice-archive.js';
export {
  DEFAULT_VOICE_ARCHIVE,
  DEFAULT_VOICE_ARCHIVE_MAX_MB,
  VOICE_ARCHIVE_BASE_RE,
  VOICE_ARCHIVE_MAX_MB,
  VOICE_ARCHIVE_MIN_MB,
  VOICE_ARCHIVE_MODES,
  formatVoiceArchiveBytes,
  formatVoiceArchiveCount,
  isDefaultVoiceArchive,
  isValidVoiceArchiveMaxMb,
  normalizeVoiceArchive,
  parseVoiceArchiveChunkList,
  parseVoiceArchiveMaxMbInput,
  validateVoiceArchiveMaxMb,
  validateVoiceArchiveUpdate,
  type VoiceArchiveEntry,
  type VoiceArchiveInfo,
  type VoiceArchiveMode,
  type VoiceArchiveSaveResponse,
  type VoiceArchiveSettings,
  type VoiceArchiveStatus,
  type VoiceArchiveUpdate,
} from './voice-archive.js';

/**
 * Models QED runs for review through the program's own login: Codex, Antigravity and Claude Code.
 * Here, not in schema.ts: the UI takes this file at runtime, and schema.ts would bring `yaml` along.
 */
export const HELPER_IDS = ['codex', 'antigravity', 'claude'] as const;
export type HelperId = (typeof HELPER_IDS)[number];
export const isHelperId = (v: unknown): v is HelperId => typeof v === 'string' && (HELPER_IDS as readonly string[]).includes(v);

export const DEFAULT_PORT = 4242;
export const DEFAULT_HOST = '127.0.0.1';

export const ROUTES = {
  state: '/api/state',
  tasks: '/api/tasks', // POST create; /api/tasks/:id GET → TaskResponse (T-227: the card with its body), PATCH, DELETE → DeleteTaskResponse (T-111: the task erased); /api/tasks/:id/link POST LinkTaskRequest (body optional), GET ?repo=&wait= → LinkWaitResponse (T-107); /api/tasks/:id/images/:name GET → a picture of the task (T-094)
  records: '/api/records', // /api/records/:id GET → { record: DecisionRecord }
  sessions: '/api/sessions', // POST spawn; /api/sessions/:id DELETE; /api/sessions/:id/close POST → CloseChatResponse (T-335, PC only: an agent closes its own chat after its turn); /api/sessions/:id/resize POST; /api/sessions/:id/file?path= GET → a file Claude named in the chat (T-206, `chatFileUrl`, optional &ticket= for devices, T-299); /api/sessions/:id/file/open POST ChatFileOpenRequest → 204: the PC opens it in its own program; /api/sessions/:id/file/ticket POST ChatFileTicketRequest → ChatFileTicketResponse (device only, T-299); /api/sessions/:id/file?path= PUT bytes + If-Match → ChatFileSaveResponse (T-309); /api/sessions/:id/file/db GET → ChatFileDbResponse, POST ChatFileDbQueryRequest → ChatFileDbResponse (T-309)
  subagents: '/api/sessions/subagent', // POST CreateSubagentRequest → SubagentStartResponse; /api/sessions/subagent/:id GET → SubagentWaitResponse; /api/sessions/subagent/:id/wait GET → SubagentWaitResponse (T-274, PC only)
  peer: '/api/peer', // PC-only native inter-chat & night-dispatcher API (T-429): /chats, /chats/:id, /send, /watch, /watches
  mcp: '/mcp', // POST/DELETE Streamable HTTP MCP bridge for live board subagents (T-307, PC only)
  chats: '/api/chats', // GET → ChatHistoryResponse: the chats without a task of the open project, the last used first (T-060)
  repos: '/api/repos', // GET recent; POST { path, init? } open (init: run `qed init` when .qed/ is missing)
  repoPick: '/api/repos/pick', // POST → native folder dialog on the server machine → PickRepoResponse
  projects: '/api/projects', // GET → ProjectPrefs; PATCH ProjectsUpdate → ProjectPrefs (~/.qed/projects.json, T-076): pinned projects and own names
  sessionOrder: '/api/session-order', // GET → SessionOrder; PATCH SessionOrderUpdate → SessionOrder (~/.qed/session-order.json, T-324): manual order of sessions per group
  limits: '/api/limits', // GET → LimitsResponse; ?refresh=1 asks Anthropic now (still at most once per LIMITS_REFRESH_MIN_MS)
  limitSleep: '/api/limits/sleep', // DELETE → LimitSleepResponse: «Разбудить сейчас» — the sleep at the limit ends before the reset (T-101)
  diag: '/api/diag', // POST DiagRequest → 204: what froze a terminal for the eye, appended to ~/.qed/diag.jsonl
  settings: '/api/settings', // GET → SettingsResponse; PATCH SettingsUpdate → SettingsResponse (~/.qed/settings.json)
  models: '/api/models', // GET → ModelsResponse: the models Claude Code offers (its `/model` list), kept by the server
  codexModels: '/api/codex/models', // GET → CodexModelsResponse: the models Codex offers (`model/list` of its app-server), kept by the server (T-229)
  codexLimitSleep: '/api/codex/limits/sleep', // DELETE → LimitSleepResponse: «Разбудить сейчас» of the sessions on Codex — the sleep at Codex's limit ends before the reset (T-232)
  // /api/sessions/:id/codex POST SessionCodexRequest → { session }: a session on Codex goes on with another model or level (T-229)
  agyModels: '/api/agy/models', // GET → AgyModelsResponse: the models Antigravity offers, kept by the server (T-249)
  agyLimitSleep: '/api/agy/limits/sleep', // DELETE → LimitSleepResponse: «Разбудить сейчас» of the sessions on Antigravity — the sleep at its limit ends before the reset (T-249)
  // /api/sessions/:id/agy POST SessionAgyRequest → { session }: a session on Antigravity goes on with another model or level (T-249)
  health: '/api/health', // GET → HealthResponse: answers at once, no project needed (QED.exe, a second `qed serve`)
  shutdown: '/api/shutdown', // POST → 202 ShutdownResponse; then the server closes every session and its process exits 0; ?keep=1 — a restart: the sessions stay in the terminal holder (T-173); 409 — already stopping
  update: '/api/update', // POST UpdateRequest → 202 UpdateState: QED updates itself to the newer release (T-184); 409 ErrorResponse — it cannot now (`details`: what is wrong → what to do)
  hook: '/hook', // POST HookIngest (from `qed hook`)
  agents: '/hook/agents', // POST AgentsIngest (from `qed hook agents`, the command of `subagentStatusLine`) → { ok }
  hookLimits: '/hook/limits', // POST LiveLimitsIngest (from `qed hook status`, the command of `statusLine`) → { ok }
  // ---- the chat of a session (T-053): Claude Code's own http hooks of the board's sessions (`chatHooks`) ----
  hookDisplay: '/hook/display', // POST MessageDisplay input (text while it is printed) → `{}` at once: Claude Code waits for it
  hookAsk: '/hook/ask', // POST PreToolUse input of AskUserQuestion / ExitPlanMode → held until the board answers (`ChatAnswerRequest`); PermissionRequest of ExitPlanMode → the board's decision at once; PermissionRequest of any other tool (T-095) → held until the board answers or the terminal's window does
  hookGuard: '/hook/guard', // POST PreToolUse input of Write/Edit/MultiEdit/NotebookEdit/Bash/PowerShell → synchronous home-root/system write guard (T-376)
  hookGate: '/hook/gate', // POST PreToolUse (every tool) / UserPromptSubmit input → `{}` at once; while the agents sleep at the limit — held until they wake (T-101)
  hookSubagent: '/hook/subagent', // POST SubagentStart input → the instructions of the session's profile as the subagent's `additionalContext` at once; no profile, no instructions, a fork — `{}` (T-153)
  hookSubagentCall: '/hook/subagent-call', // POST SubagentCallDeliveryRequest → SubagentCallDeliveryResponse: applies active profile layout_switch / send_mode=file to built-in subagent prompts and records originals (T-367)
  // /api/sessions/:id/chat POST ChatSendRequest → 204: a message pasted into Claude Code's input + Enter, or Esc
  // /api/sessions/:id/wake POST → CreateSessionResponse: wakes an idle-asleep session in place via resume (T-312)
  // /api/sessions/:id/answer POST ChatAnswerRequest → 204: the answer to a question, the plan or a permission the hook holds
  // /api/sessions/:id/commands GET → CommandsResponse: what Claude Code takes after «/» in the session's folder (T-078)
  // /api/sessions/:id/rewind POST ChatRewindRequest → ChatRewindResponse: the conversation back to a message or an item of Claude's (T-078, T-212)
  // /api/sessions/:id/profile POST SessionProfileRequest → { session }: the conversation goes on with another profile (T-081)
  // /api/sessions/:id/style POST SessionStyleRequest → { session }: the conversation goes on in another style of answers (T-223)
  // /api/sessions/:id/move POST MoveChatRequest → { session }: a chat goes into another project or out of every project (T-200)
  // ---- model profiles: a model with a prompt of its own (T-081, SPEC §«Интерфейс» «Модели со своими инструкциями») ----
  profiles: '/api/profiles', // GET → ProfilesResponse; POST ProfileSave → ProfilesResponse; /api/profiles/:id PUT ProfileSave, DELETE → ProfilesResponse
  // ---- agent roles: a subagent on its own model for its own part of the work (T-293, SPEC §«HTTP/WS API» «Роли агентов») ----
  roles: '/api/roles', // GET → RolesResponse; POST RoleSave → RolesResponse (a role of the person's own); /api/roles/:id PUT RoleSave → RolesResponse, DELETE → RolesResponse (own — gone, ready-made — back as it came)
  roleRules: '/api/roles/rules', // POST RoleRulesRequest → RoleRulesResponse: the board's background model writes «Когда звать», «Когда НЕ звать», «Что передать роли» (PC or device with settings permission)
  roleLog: '/api/roles/log', // GET → RoleLogResponse: the latest calls of the roles, newest first
  // ---- model providers: other services' models in the sessions (T-134, SPEC §«HTTP/WS API» «Провайдеры моделей») ----
  providers: '/api/providers', // GET → ProvidersResponse; POST ProviderConnect → ProviderReport («Подключить»)
  // /api/providers/:id PATCH ProviderPatch → Provider; DELETE → ProvidersResponse (409 while a profile is on it)
  // /api/providers/:id/check POST ProviderCheckRequest → ProviderReport
  // /api/providers/:id/catalog GET → ProviderCatalogResponse
  // /api/providers/:id/models POST|PATCH ProviderModelEdit → Provider; DELETE ?model=<id> → Provider
  // /api/providers/:id/docs POST → 202 DocsJob; GET → DocsJob; DELETE → DocsJob
  // /api/providers/:id/endpoints GET ?model=<id> → ProviderEndpointsResponse (T-141, only `hasEndpoints`)
  // /api/providers/:id/usage GET → ProviderUsageResponse (T-371, only `hasUsage`: OpenCode Go 5h/weekly/monthly limits)
  // /api/providers/:id/pending POST ProviderPendingSettle → ProvidersResponse (T-143: «Сохранить» / «Вернуть как было»)
  // /api/providers/ai GET → AiSetupsResponse; POST AiSetupRequest → 202 AiSetup («Пояснить нейронке», T-143); /api/providers/ai/:id DELETE → AiSetupsResponse
  // ---- the translator of the sessions on the OpenAI formats (T-139, SPEC §«HTTP/WS API» «Переходник к форматам OpenAI») ----
  llm: '/llm', // /llm/:provider/v1/messages POST — Claude Code's Anthropic request → Chat Completions / Responses of the provider and back; PC only
  ws: '/ws',
  // ---- access from other devices (T-034): «PC» — the board on 127.0.0.1 only; «device» — the https listener only ----
  me: '/api/me', // GET → MeResponse (both; a device not paired → 401 code 'unpaired'); DELETE → the device unpairs itself (device)
  remote: '/api/remote', // GET → RemoteStatus (PC)
  remoteDnsKey: '/api/remote/dns-key', // PUT DnsKeyRequest → RemoteStatus: checks the key at its registrar (NameSilo, Cloudflare), keeps it, starts the setup; DELETE → forgets it (PC)
  remoteCert: '/api/remote/cert', // POST → RemoteStatus: a certificate now, new or renewed (PC)
  remoteCheck: '/api/remote/check', // POST → RemoteStatus: every check again now (PC)
  remotePairing: '/api/remote/pairing', // POST → RemoteStatus with `pairing` (a window of PAIR_WINDOW_MS); DELETE → closes it (PC)
  remoteDecide: '/api/remote/pairing/decide', // POST PairDecision → RemoteStatus (PC)
  remoteDevices: '/api/remote/devices', // /api/remote/devices/:id DELETE → RemoteStatus: the device loses access at once (PC)
  pairClaim: '/api/pair/claim', // POST PairClaimRequest → PairClaimResponse (device, no login)
  pairStatus: '/api/pair/status', // GET ?request=<PairClaimResponse.request> → PairStatusResponse; `approved` sets the device cookie (device, no login)
  push: '/api/push', // GET → PushKeyResponse; PUT PushSubscriptionJson → 204; DELETE → 204 (device)
  notify: '/api/notify', // POST NotifyRequest → NotifyResponse: a message of Claude to every device with notifications (`qed notify`, T-201; PC)
  ping: '/api/ping', // GET ?n=<nonce> → PingResponse: the PC's self-test through the internet (device listener, no login)
  // ---- the mini-agent of a device (T-314, SPEC §«Доступ с других устройств» «Мини-агент»): files and commands on the device ----
  agentInstall: '/api/agent/install', // POST ?t=<token> → the install script of the token's OS, text (device listener, no login: the token works once); GET → a script that says how to run the line, the token not spent
  agentPoll: '/api/agent/poll', // GET ?v=&os=&host= (Authorization: Bearer <agent key>) → 200 a job (text, `AGENT_JOB_MAGIC`) | 204 none for AGENT_POLL_HOLD_MS | 409 `agent-duplicate` (a newer poll of the key) (device listener)
  agentJobs: '/api/agent/jobs', // /api/agent/jobs/:id/files/:n GET → the bytes of a file of the job; /api/agent/jobs/:id/result POST text → 204; /api/agent/jobs/:id/alive POST → 204 | 410 `job-ended` (device listener, agent key)
  agentScript: '/api/agent/script', // GET ?os= → the agent's own script of this version: the update of an older agent (device listener, agent key)
  meAgent: '/api/me/agent', // POST AgentSetupRequest → AgentSetupResponse; DELETE → 204; /api/me/agent/check POST → AgentCheckResponse (device: its own agent)
  // /api/remote/devices/:id/agent POST AgentSetupRequest → AgentSetupResponse, DELETE → RemoteStatus; /api/remote/devices/:id/agent/check POST → AgentCheckResponse (PC)
  deviceJobs: '/api/device-jobs', // POST DeviceJobRequest → DeviceJobStatus at once (waiting); /api/device-jobs/:id GET ?wait=1 → DeviceJobStatus once the job ends or after DEVICE_JOB_WAIT_MS (PC, `qed device`)
  deviceAgents: '/api/device-agents', // GET ?session= → DeviceAgentsResponse (PC, `qed device list`)
  // /api/sessions/:id/origin GET → SessionOriginResponse: where the person's last message to the session came from (PC, `qed hook`)
  // ---- other models & review: Codex, Antigravity and Claude Code (SPEC §«Интерфейс» «Ревью») ----
  helpers: '/api/helpers', // GET [?check=1] → HelpersResponse (programs found, last check; check=1 also checks installed logins without enabling); /api/helpers/:id PATCH HelperPatchRequest → HelperInfo
  // /api/helpers/:id/connect POST → HelperInfo: enabled + the login checked now («Подключить», «Проверить снова»)
  // /api/helpers/codex/login POST HelperLoginRequest → HelperInfo with `login` (Codex's own login in the browser); DELETE → cancels it
  helperLimits: '/api/helpers/limits', // GET → HelperLimitsResponse (connected models only); ?refresh=1 — now (at most once per LIMITS_REFRESH_MIN_MS)
  // ---- voice input of the chat (T-105, SPEC §«HTTP/WS API» «Голосовой ввод») ----
  voice: '/api/voice', // GET → VoiceStatus; PATCH VoiceUpdate → VoiceStatus (~/.qed/settings.json)
  voiceCheck: '/api/voice/check', // POST VoiceCheckRequest → VoiceCheckResponse: the route, latency and recognition service
  voiceModels: '/api/voice/models', // GET → VoiceModelsResponse: OpenRouter's models of speech to text
  voiceLocal: '/api/voice/local', // GET snapshot, POST install/check/select
  voiceImport: '/api/voice/local/import', // PC only, streamed GGUF
  voiceLocalTranscribe: '/api/voice/local/transcribe', // deliberately unknown to older servers
  voiceLocalCancel: '/api/voice/local/cancel',
  voiceTranscribe: '/api/voice/transcribe', // POST the recording (audio/*) [?id=] → TranscribeResponse
  voiceChunkEvent: '/api/voice/chunk-event', // POST VoiceChunkLogEvent → { ok: true }: chunking diagnostics to server.log without text/audio (T-388)
  voiceArchive: '/api/voice/archive', // GET → VoiceArchiveInfo (fresh disk stats & local folder); DELETE → VoiceArchiveInfo (clears archive; settings permission) (T-421)
  voiceArchiveSave: '/api/voice/archive/save', // POST full WAV of a completed chunked dictation (?id=&target=&chunks=) → VoiceArchiveSaveResponse (T-421)
  // /api/tasks/:id/review POST ReviewRequest → 202 ReviewStartResponse («Ревью» on live subagents: queued automatically if task session is busy, else running); DELETE → { ok: true } («Отменить» / «Остановить»)
  // ---- commands of the project's config.yaml allowed on this PC (T-185, src/shared/trust.ts) ----
  trust: '/api/trust', // POST TrustRequest → TrustResponse (PC): the commands of the open project the person allowed
  // ---- work activity tracker & Discord Rich Presence (T-316) ----
  presence: '/api/presence', // GET → WorkPresenceSnapshot: unified live work state for Settings UI, Discord RPC, and external consumers
  // ---- unified usage statistics across Claude Code, Codex, and Antigravity (T-401) ----
  stats: '/api/stats', // GET ?period=all|90d|30d|7d&harness=all|claude|codex|antigravity[&refresh=1] → StatsResponse
  statsSummary: '/api/stats/summary', // GET → StatsSummaryResponse: lightweight streak & indexing status for the header entry
  // ---- official harness multi-account management & login wizards (T-418) ----
  accounts: '/api/accounts', // GET → AccountsResponse; /:agent/active, /:agent/:id, /:agent/policy, /:agent/import-local, /:agent/login[/submit|/resolve|/commit]
} as const;

// ---------- state --------------------------------------------------------------

export interface RepoInfo {
  root: string;
  /** what the board calls the project: its own name (`ProjectPrefs.names`, T-076), else the folder's name */
  name: string;
  branch: string | null;
  config: QedConfig;
  /** the commands of its config.yaml QED would run, not allowed on this PC yet (T-185); absent on older servers */
  trust?: ProjectTrust;
}

/** What QED runs from a project's config.yaml by itself: a check of the merge result, or the release after the merge. */
export type TrustKind = 'merge' | 'release';
export interface ProjectCommand {
  kind: TrustKind;
  /** the command as config.yaml has it (one line) */
  command: string;
}

/**
 * The commands of the open project's config.yaml the person has not allowed on this PC (T-185, N2): QED does not run
 * them — a merge with checks waits in the queue, a release ends «не выложено». The board asks over itself.
 */
export interface ProjectTrust {
  pending: ProjectCommand[];
  /** something waits for them now: a branch in the merge queue or a release of a closed task */
  waiting: boolean;
}

/** POST /api/trust — «Разрешить»: the commands the board showed; only those still in the project's config.yaml are allowed. */
export interface TrustRequest {
  /** the project the board showed them for (a project switched meanwhile — refused) */
  repo: string;
  commands: ProjectCommand[];
}

export interface TrustResponse {
  /** how many were allowed now */
  trusted: number;
  /** what still waits (changed in config.yaml meanwhile) */
  pending: ProjectCommand[];
  /** releases started again: they stopped at the step «разрешение команды» */
  released: string[];
}

export interface RecordSummary {
  id: string;
  task: string;
  date: string;
  title: string;
  class: DecisionClass;
  status: RecordStatus;
  reusable: boolean;
  human_reviewed: boolean;
  /** some `files` changed after the record's commit */
  stale: boolean;
  files: string[];
  tags: string[];
  /** first lines of «Решение» */
  summary: string;
  /** the write-up of an analysis among `files` (`.qed/analysis/….md`, `analysisFileOf`); null — not an analysis record */
  analysis: string | null;
  /** records it replaces whole (`supersedes`) — with `revises`, what settles a task's conflict (`settledBy`, basis.ts) */
  supersedes: string[];
  /** records a point of which it revises («Пересматривает») */
  revises: string[];
  /** records «Опирался на» names: the panel counts what stands on a record a task disputes */
  built_on: string[];
}

/**
 * Runtime-only closing-turn marker (T-378): `'bg'` — `qed done`/`qed merge` runs in the background of this session;
 * `'turn'` — the session is in or just finished a closing turn (before `endClosedSession` closes it).
 */
export type SessionClosing = 'turn' | 'bg';

/**
 * Runtime-only live review state attached to a task's session (T-395):
 * `'queued'` — ordered while the task agent is busy and will start automatically when the turn finishes;
 * `'running'` — live read-only reviewer subagents are currently inspecting the task.
 * Not written into the session file.
 */
export interface SessionReviewState {
  state: 'queued' | 'running';
  agents: HelperId[];
}

/** A closed task whose branch is actively being merged or running merge checks right now (T-378). */
export interface ActiveMergeEntry {
  task: string;
  /** ISO timestamp when active merging started */
  started: string;
}

export interface SessionInfo {
  session_id: string;
  task: string | null;
  state: SessionState;
  started: string;
  updated: string;
  /**
   * ISO time the session got its `state` (T-180), as the server sent the change (App.publish): the board shows how long
   * it is in it («3 мин»); `updated` moves with every event of the session. Absent — not changed since the server
   * started, or a server older than T-180: `updated` stands for it. Not written into the session file
   */
  state_since?: string;
  ended?: string;
  /** why it ended: Claude Code's SessionEnd reason, `exit N`, `killed`…; {@link END_REASON_TASK_CLOSED} — QED ended it */
  end_reason?: string;
  /** first 300 chars of Claude's last message (Stop hook) */
  last_message?: string;
  /** the line where Claude waits for the user (`extractAsk`), absent when it asks nothing or the user answered */
  last_ask?: string;
  /** state `background`: kinds of the work Claude waits for (`awaitedWork`) — the board says what it waits for
   *  (`sessionStateLabel`); absent in other states and from a `qed hook` before T-077 */
  background_kinds?: string[];
  cwd: string;
  pid?: number;
  cols: number;
  rows: number;
  exit_code?: number;
  /** true if this session runs in a task worktree (SPEC §«Параллельная работа») */
  worktree: boolean;
  /** a chat without a task opened from the board (`POST /api/sessions` with `task: null`, SPEC §«Сессии, обработчики, живое состояние»); its terminal tab is
   *  the only way back to it. Absent for task sessions and for sessions started outside QED */
  chat?: boolean;
  /**
   * a chat without a project (T-200): Claude Code runs in QED's own folder of such chats (`looseChatsRoot`), and the
   * session is on every project's board — «Сессии» lists it under «Без проекта», below the projects. Absent — a session
   * of its project
   */
  loose?: boolean;
  /**
   * a chat dropped on another place while Claude works (T-205, `POST /api/sessions/:id/move`): it goes there once Claude
   * waits for the person — `to` is that project's main checkout, null — out of every project; `name` — the project's
   * name for a person («без проекта» for null). «Сессии» shows the row there at once. Absent — no move waits
   */
  move?: { to: string | null; name: string };
  /** a chat without a task: the name of its conversation as Claude Code keeps it in the journal — `/rename` (or `-n`),
   *  else its own (the one its terminal's title shows), else the first message; absent — not known yet (T-060) */
  chat_title?: string;
  /** rows of Claude Code's agents panel — one per subagent (a nested one too, though the panel folds it into its
   *  parent's row; one finished in the background ~30 s more, though the panel has dropped it) — as its
   *  `subagentStatusLine` last told them (`AgentsIngest`, SPEC §«Сессии, обработчики, живое состояние»); absent — none, or no word for AGENTS_SILENCE_MS.
   *  Only sessions the board started tell it (`sessionSettings`). While it is there, the board gives the pty up to
   *  twice the rows it shows and shows the bottom of Claude Code's screen: its agents panel fits (ui/design/agents.md) */
  agent_rows?: number;
  /**
   * state `needs_input`: the permission Claude Code asks and the chat's hook holds (T-095) — the board answers it with
   * buttons; absent — none held (a window of Claude Code the hook does not see: the answer is in the terminal)
   */
  permission?: SessionPermission;
  /**
   * the model profile the session runs on (T-081, `ModelProfile.id`): every launch of its Claude Code takes the profile's
   * model and appends its prompt to the system prompt; absent — none (Claude Code's own model, no prompt of QED's)
   */
  profile?: string;
  /**
   * the profile of this conversation was changed after its first request (T-081): every launch of it passes
   * `--system-prompt-snapshot off`, else Claude Code would send the system prompt it recorded on that request
   */
  prompt_fresh?: boolean;
  /**
   * the style of Claude's answers its Claude Code runs with (T-223): every launch passes its output style in
   * `--settings`; a new conversation gets the board's (`BoardSettings.answer_style`), the chat's buttons change it
   * (`POST /api/sessions/:id/style`). Absent — a conversation started before T-223: it goes on with Claude Code's own
   * `outputStyle`, as it was started
   */
  answer_style?: AnswerStyle;
  /**
   * the session sleeps at the limit (T-101): the server holds a call of it or of its agents (its tool or the person's
   * message, `ROUTES.hookGate`) until this ISO time — the reset of the limit; absent — nothing of it is held. The state
   * stays the hooks' own (mostly `running`): the board says «спит до сброса лимита» over it (`sessionStateLabel`).
   * Not written into the session file
   */
  asleep?: string;
  /**
   * the agent the session runs on (T-229, T-249, `AgentKind`, `agentOf`): `codex` — its pty holds Codex's app-server and
   * its terminal on one thread, the server speaks to the app-server; `antigravity` — its pty holds `agy acp` (`qed
   * agy-host`), the server speaks ACP to it, the terminal takes the conversation by turns (`AGENT_CAPS`). Absent — Claude
   * Code, as every session before T-229
   */
  agent?: DrivenAgent;
  /** Codex: the thread (conversation) the session shows and goes on with; absent — not started yet */
  codex_thread?: string;
  /** Codex: the model its next turns take (`CodexModel.value`); absent — Codex's own default */
  codex_model?: string;
  /** Codex: the reasoning level of its next turns; absent — the model's default */
  codex_effort?: CodexEffort;
  /**
   * Codex: the QED provider its conversation runs on (T-231, `Provider.id`; `codex_model` — a model of that provider);
   * absent — Codex's own. Codex keeps a conversation on the provider it began on (it refuses another on resume, 0.170)
   */
  codex_provider?: string;
  /** Antigravity (T-249): the ACP session the board shows and goes on with — the id of agy's conversation; absent — not started yet */
  agy_session?: string;
  /** Antigravity: the model family its next turns take (`AgyModel.id`, without the level); absent — agy's own default */
  agy_model?: string;
  /** Antigravity: the thinking level of its next turns (`AgyEffort`); absent — the model's default */
  agy_effort?: AgyEffort;
  /**
   * Antigravity: the QED provider its turns go to (T-303, `Provider.id`; `agy_model` — a model of that provider);
   * absent — Antigravity's own Google login. Switches live between turns via ACP `authenticate`
   */
  agy_provider?: string;
  /** Official harness account id this session was launched on (T-418); preserved on resume/wake so switching active account only affects new launches. */
  account_id?: string;
  /**
   * live child subagent spawned through `qed agent` (T-274): id of its parent session; absent for normal sessions.
   * Child sessions stay out of tabs, cards, SessionList and PastChats and close with their parent
   */
  parent_session?: string;
  /** short description of a live child subagent (`--desc`), shown on the parent chat plaque and live layer header */
  subagent_desc?: string;
  /** nesting depth of a live child subagent (1 = direct child of a normal session, at most SUBAGENT_DEPTH_MAX) */
  subagent_depth?: number;
  /** T-293: the role (`AgentRole.name`) a live child subagent was called by (`qed agent --role`): the badge of its plaque */
  subagent_role?: string;
  /**
   * Runtime-only closing-turn marker (T-378): `'bg'` while `qed done`/`qed merge` runs in background, `'turn'` during
   * or right after a closing turn before auto-close. Keeps merge/release/final checkmark states and silences false calls
   * without hiding manually opened sessions on already-closed tasks. Not written into the session file.
   */
  closing?: SessionClosing;
  /**
   * Runtime-only live review state of this task's session (T-395): queued to start automatically when the agent finishes
   * its current turn, or running live read-only reviewer subagents right now. Not written into the session file.
   */
  review?: SessionReviewState;
}

/**
 * A permission Claude Code asks of the person (its PermissionRequest hook, T-095): the server holds the request while
 * Claude Code shows the same question in its own window in the terminal — the first answer, from a board
 * (`ChatAnswerRequest` with `approve`) or from that window, counts. One of the session at a time: the oldest held.
 */
export interface SessionPermission {
  /** what the board answers with (`ChatAnswerRequest.ask`) */
  ask: string;
  /** Claude Code's name of the tool: `Bash`, `Write`, `mcp__codex__codex`… — the board names it by `toolLabel` */
  tool: string;
  /** one line: the command, the file (relative to the session's folder), the address */
  title: string;
  /** what the call does in full: the whole command with Claude's words on it, the text a file gets; ≤ CHAT_TEXT_MAX */
  detail?: string;
  /** asked by an agent of the session: its description ('' — the agent is not known yet) */
  agent?: string;
}

/**
 * A live session of a project the board does not show (T-030, SPEC §«Интерфейс» «Несколько проектов»): this server runs it in a
 * terminal of its own, and the board counts it in «Ждут тебя», «(N) QED» and the sound, marks the project button while
 * it waits and lists its project in «Открытые»; its row leads to the project first, then the task and the terminal (a
 * task chosen before the switch would be the other project's task of that number).
 * `repo` — the main checkout of its project (what POST /api/repos takes); `repo_name` — its name, the only mark of a
 * project on the board (no colour, no letter — ui/DESIGN.md): the person's own (`ProjectPrefs.names`, T-076), else the
 * folder's; `title` — its task's title in that project ('' — a chat, or the card is gone).
 * `kind` — `analysis` when its task is one (the letter «А» of its row, T-180); absent — none, or a server older than T-180.
 */
export interface AwaySession extends SessionInfo {
  repo: string;
  repo_name: string;
  title: string;
  kind?: TaskKind;
  /** status and merge state of its task's effective card in that project (T-365): tells «ждёт слияния» across projects */
  task_status?: TaskStatus;
  merge?: MergeState;
  /** obstacle in that project's merge queue (`MergeQueue.waitsOf`, T-365): keeps merge obstacles visible */
  merge_wait?: MergeWait;
  /** latest post-merge release state in that project (including pending/running/ok/skipped/failed, T-365, T-378) */
  release?: ReleaseRun;
  /** active merge / merge checks running right now in that project (T-378): tells «идёт слияние» across projects */
  merging?: boolean;
  /** ISO time active merging started in that project (T-378) */
  merging_since?: string;
  /** release mode of that project (`config.yaml`, T-378): tells final pre-close label across projects */
  release_mode?: ReleaseMode;
}

/**
 * `end_reason` of a session QED ended itself: its task got closed in it, and QED typed `/exit` (SPEC §«Сессии, обработчики, живое состояние»). The board
 * shows no tab for such a session: the tab goes, and a green notice says «Задача закрыта: T-… «…»».
 */
export const END_REASON_TASK_CLOSED = 'task closed';
/**
 * `end_reason` of a regular chat without a task closed by the agent itself on the user's request (`close_chat` /
 * `qed close-chat`, T-335): after the agent's final reply QED ends the session cleanly (Claude Code `/exit`, Codex /
 * Antigravity host stop), drops its tab on every board, keeps the conversation in «Прошлые чаты», and triggers
 * `qed chat-notes` for project chats.
 */
export const END_REASON_CHAT_CLOSED = 'chat closed';
/**
 * `end_reason` of a session QED put to sleep after idle timeout (T-312): its process was stopped cleanly to free memory,
 * while its tab stays on the board and wakes transparently through resume on the next message or explicit wake.
 */
export const END_REASON_IDLE = 'idle';
/** `end_reason` of a session dismissed manually (`DELETE /api/sessions/:id`) so other boards drop its tab across restarts. */
export const END_REASON_KILLED = 'killed';
/** `end_reason` of a session stopped cleanly when the QED server shut down. */
export const END_REASON_SHUTDOWN = 'server shutdown';
/** Server-managed terminal end reasons that a late `session-end` hook must not overwrite on disk (T-375). */
export const MANAGED_END_REASONS: ReadonlySet<string> = new Set([
  END_REASON_TASK_CLOSED,
  END_REASON_CHAT_CLOSED,
  END_REASON_IDLE,
  END_REASON_KILLED,
  END_REASON_SHUTDOWN,
]);
/** true when the session is sleeping after idle timeout and can wake transparently on the next message (T-312). */
export function isIdleAsleep(s: { state: SessionState; end_reason?: string } | null | undefined): boolean {
  return !!s && s.state === 'ended' && s.end_reason === END_REASON_IDLE;
}

/** Default idle timeout before a free session goes to sleep, minutes (4 hours, T-312). */
export const IDLE_SLEEP_MINUTES_DEFAULT = 240;
/** Valid bounds of `BoardSettings.idle_sleep_minutes`: 1 minute to 7 days. */
export const IDLE_SLEEP_MINUTES_MIN = 1;
export const IDLE_SLEEP_MINUTES_MAX = 7 * 24 * 60;
/** Presets offered on the board's settings slider, minutes (1 h … 24 h). */
export const IDLE_SLEEP_PRESETS = [60, 120, 240, 360, 720, 1440] as const;

export type GraphEdgeKind = 'parent' | 'depends_on' | 'related' | 'decision' | 'supersedes';
export interface GraphNode {
  id: string;
  kind: 'task' | 'record';
  label: string;
  status: TaskStatus | RecordStatus;
  /** live session state for task nodes */
  live: SessionState | null;
  decisions: number;
}
export interface GraphEdge {
  from: string;
  to: string;
  kind: GraphEdgeKind;
}
export interface Graph {
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export interface AppState {
  repo: RepoInfo | null;
  tasks: Task[];
  records: RecordSummary[];
  sessions: SessionInfo[];
  graph: Graph;
  /** recent repo roots (~/.qed/recent.json), newest first */
  recent: string[];
  /** the pinned projects and the own names of the project menu (~/.qed/projects.json, T-076); absent on older servers */
  projects?: ProjectPrefs;
  /** manual order of sessions per group (`SESSION_ORDER_LOOSE` or project `rootKey`, ~/.qed/session-order.json, T-324); absent on older servers */
  session_order?: SessionOrder;
  /** tasks whose AI linking is in progress */
  linking: string[];
  /**
   * live sessions of the other projects this server runs, oldest first (`sessions` holds the open project's): what
   * «Ждут тебя», «(N) QED», the sound and «Открытые» count beyond the project on screen (T-030)
   */
  away: AwaySession[];
  /**
   * the last release of each closed task of the open project (`.qed/release/T-NNN.json` of its main checkout, T-067):
   * the card in «Готово» says «выложено», «не выложено» or that it is going; a project without releases — []
   */
  releases?: ReleaseRun[];
  /** the models available for review as the server knows them now (HELPER_IDS order; no network to build it); absent on older servers */
  helpers?: HelperInfo[];
  /**
   * the pictures of the open project's tasks (`.qed/images/T-NNN/` of its main checkout, not in git; T-094): a task
   * without pictures is not listed; absent on older servers
   */
  images?: TaskImages[];
  /** the board's sessions sleep at the limit (T-101, `LimitSleep`); null — they do not; absent on older servers */
  limit_sleep?: LimitSleep | null;
  /** the board's sessions on Codex sleep at Codex's own limit (T-232, `LimitSleep` with `agent: 'codex'`); null — they do not; absent on older servers */
  codex_limit_sleep?: LimitSleep | null;
  /** the same of the sessions on Antigravity, at its own limit (T-249, `LimitSleep` with `agent: 'antigravity'`) */
  agy_limit_sleep?: LimitSleep | null;
  /** QED's own version, a newer release and the update going (T-184); absent on older servers */
  update?: UpdateState;
  /**
   * why the open project's branches wait in the merge queue, from the last try of each (T-193): the card says it, a
   * reason this server does not know too; a branch that waits only for a busy main checkout — none; absent on older servers
   */
  merge_waits?: MergeWait[];
  /** tasks of the open project actively merging or running merge checks right now (T-378); absent on older servers */
  merging?: ActiveMergeEntry[];
  /** the build of QED on disk against the code this server runs (T-193): the board asks to restart it; absent on older servers */
  build?: ServerBuild;
  /**
   * the plan notes of the open project's tasks in work (T-239, `qed plan`, `.qed/sessions/coord/plans/`): the card in
   * «В работе» says what its session does; absent on older servers
   */
  plans?: TaskPlan[];
  /**
   * the board's last pass over the branches in work (T-239, `qed overlaps`): the files each task changes, two tasks
   * changing one place, the main branch moved over a task's files; null — no pass yet; absent on older servers
   */
  overlaps?: OverlapsState | null;
  /** the «чиню» marks of the open project (T-239, `qed fixing`): the card says what its session fixes for all; absent on older servers */
  fixing?: FixMark[];
  /** live & recent child subagent sessions belonging to the open project's sessions (T-274); never listed in `sessions` */
  subagents?: SessionInfo[];
  /** Official harness accounts & in-flight logins (T-418); absent on older servers */
  accounts?: AccountsResponse;
}

// ---------- the sessions of one project see each other's work (T-239, `src/shared/coord.ts`) ----------

/** The plan note of a task in work: one or two lines and the files it touches (`qed plan`). */
export interface TaskPlan {
  task: string;
  /** what the session does — one or two lines, ≤ PLAN_TEXT_CHARS */
  text: string;
  /** the files or folders it is going to change, repo-relative with `/` */
  files: string[];
  /** ISO time of the note */
  at: string;
  /** the Claude Code session that wrote it, when known */
  session?: string;
}

/** «чиню тест X» of one task (`qed fixing`): the others see it and do not fix the same. */
export interface FixMark {
  /** {@link fixKey} of `what` */
  key: string;
  /** what is fixed: the test file (or the failure in words) as the session named it */
  what: string;
  task: string;
  /** ISO time the mark was taken */
  at: string;
  /** ISO time it holds till; after that — anyone takes it */
  until: string;
  /** the fix is committed: the others take this commit (`git cherry-pick`) */
  fixed?: { commit: string; subject: string; at: string };
  /** the tasks `qed fixing` refused for this mark: they hear of the fix with the user's next prompt */
  waiters?: string[];
}

/** `conflict` — two tasks in work change one place of a file; `behind` — the main branch moved over the task's files. */
export type OverlapKind = 'conflict' | 'behind';

export interface OverlapAlert {
  /** stable while the overlap is the same: told once (`told/T-NNN.json`) */
  key: string;
  kind: OverlapKind;
  /** the files (repo-relative, `/`), at most OVERLAP_FILES_MAX */
  files: string[];
  /** conflict: the other task */
  with?: string;
  /** behind: the tasks whose merges brought the change, newest first (may be empty — commits outside tasks) */
  by?: string[];
}

/** One task in work as the last pass saw it. */
export interface TaskWork {
  task: string;
  /** its worktree's HEAD */
  head: string;
  /** the files its work changes against its fork point of the main branch — committed and not, outside `.qed/` */
  files: string[];
  alerts: OverlapAlert[];
}

/** The last pass over the project's branches in work (`qed overlaps`). */
export interface OverlapsState {
  /** ISO time of the pass */
  at: string;
  /** the main branch's tip the pass compared with; null — the main checkout has no commit */
  main: string | null;
  /** the main checkout's branch (`main`); null — none */
  branch: string | null;
  tasks: TaskWork[];
}

/** Why a branch of the open project waits in the merge queue (T-193, `AppState.merge_waits`). */
export interface MergeWait {
  task: string;
  /** the command's own reason (`trust`, `deps`, `dirty`, … — one this server may not know) */
  reason: string;
  /** the command's words, one line */
  message: string;
}

/**
 * The build of QED on disk against the server running (T-193, `src/server/build.ts`): a release swapped `dist/` — the
 * commands of qed are new at once, the server runs its old code until restarted.
 */
export interface ServerBuild {
  /** the server's files or the installed packages on disk differ from what this server runs: restart it */
  stale: boolean;
  /** when the server noticed it (ISO); null — not stale */
  since: string | null;
}

/** The pictures of one task (T-094): file names in order (`1.png`, `2.jpg`…), each at `taskImageUrl(task, name)`. */
export interface TaskImages {
  task: string;
  files: string[];
}

/** A picture file of a task: a number and the kind Claude Code reads by path — nothing else is served or listed. */
export const TASK_IMAGE_NAME_RE = /^[1-9]\d{0,2}\.(png|jpg|gif|webp)$/;

/** Where the board takes a picture of a task: `GET`, the PC board and the devices alike. */
export function taskImageUrl(task: string, name: string): string {
  return `${ROUTES.tasks}/${encodeURIComponent(task)}/images/${encodeURIComponent(name)}`;
}

// ---------- REST --------------------------------------------------------------

/**
 * `POST /api/tasks`. `images` (T-094) — pictures pasted into the field of a new task: png, jpeg, gif or webp in base64,
 * ≤ CHAT_IMAGES_MAX and ≤ CHAT_IMAGES_BYTES_MAX together, as in the chat; checked before the card is made (a refusal —
 * 400, no card), kept in `.qed/images/T-NNN/` of the main checkout; the session of the task gets their paths at its
 * start and opens them.
 */
export interface CreateTaskRequest {
  text: string;
  tags?: string[];
  /** skip AI linking */
  noAi?: boolean;
  images?: string[];
}
export interface CreateTaskResponse {
  task: Task;
  /** the pictures kept, file names in order (T-094); absent — none were sent */
  images?: string[];
  /** the card is made, but its pictures did not reach the disk: why (the board says it) */
  images_error?: string;
}

/**
 * `POST /api/tasks/:id/link` — the link search in the background (the board's «повторить»; `qed new` from a session
 * hands its search here, as for a task typed on the board). The body is optional. `repo` — the project the asker
 * means: the board has another one open → 409, nothing started (the asker then searches by itself). Response —
 * `PatchTaskResponse`: «ищу связи…» or «связи уже ищутся».
 */
export interface LinkTaskRequest {
  repo?: string;
}

/**
 * `GET /api/tasks/:id/link?repo=<main checkout>&wait=<s>` (T-107, the PC board only): is a link search of the task
 * running — and with `wait` > 0 the answer is held until it ends, at most `wait` (≤ LINK_WAIT_MAX_SEC) seconds. The hook
 * of the user's prompt asks it for a card without links: Claude gets the links with that prompt. `repo` — the project of
 * the task (another one may be open on the board); absent — the open one.
 */
export interface LinkWaitResponse {
  /** a search of the task is running now */
  linking: boolean;
  /** one was running when asked, and the answer waited for it: it ended (`linking` false) or the wait ran out */
  waited: boolean;
}

/** The longest the server holds `GET /api/tasks/:id/link?wait=`; the hook's own limit in settings.json is above it. */
export const LINK_WAIT_MAX_SEC = 60;

/**
 * `kind` — the board's «…» menu «Сделать анализом» / «Сделать реализацией» (`qed kind T-… <kind>`, chosen by hand:
 * a later link search keeps it); `unuse` — the task no longer builds on a record (`qed unuse T-… D-…`);
 * `edit` — «Редактировать» of a task in the queue: its text is replaced (`qed edit T-… --no-ai`: the title is taken
 * from the first line again, the links the search found are dropped, `linked: false`), then the server runs the link
 * search in the background as for a new task — `linking` in the state, the card and `link-result` over WS;
 * `undefer` — «Не запускать по времени» of a deferred task (T-202, `qed defer T-… --off`): its `start_at` goes, the
 * card stays in the queue as an ordinary one.
 */
export type TaskAction = 'start' | 'pause' | 'drop' | 'done' | 'retry-link' | 'accept' | 'kind' | 'unuse' | 'edit' | 'undefer';
export interface PatchTaskRequest {
  action: TaskAction;
  reason?: string;
  force?: boolean;
  /** action 'accept': record id to mark human_reviewed (`qed accept D-…`); 'unuse': the record to drop from `builds_on` */
  record?: string;
  /** action 'kind': the new kind */
  kind?: TaskKind;
  /** action 'edit': the new text of the task (its «Задача» section), at most TASK_TEXT_MAX characters */
  text?: string;
  /**
   * action 'edit': the text the editor opened with — the task's text then ('' when it had none). The task's text is
   * another one now (changed on another board or by Claude meanwhile, or the server has another project open with a
   * task of this number) → 409, nothing written. Absent — no such check.
   */
  base?: string;
}

/** The longest text of a task the board takes (`POST /api/tasks`, `PATCH {action: 'edit'}`); longer → 400. */
export const TASK_TEXT_MAX = 10_000;
/**
 * `GET /api/tasks/:id?repo=<root>` (T-227): the whole card, its body with it — the board opens a closed card whose body
 * the state left out (`Task.body_cut`). `repo` — the project the board shows: another one open → 409; no such task → 404.
 */
export interface TaskResponse {
  task: Task;
}

export interface PatchTaskResponse {
  task: Task;
  /** human-readable lines (e.g. validation failures) */
  messages: string[];
}

/**
 * `DELETE /api/tasks/:id` (T-111): a task in the queue or in work erased — neither closed nor cancelled, no card left.
 * The server closes its sessions and stops its second opinion, `qed delete` removes the card, the worktree with its
 * branch, the files of its sessions, its links on the other cards; the server removes Claude Code's journals of its
 * sessions. A closed or cancelled task, a deletion git refuses → 409 / 500 `ErrorResponse`; the boards get
 * `task-removed`, then the state.
 */
export interface DeleteTaskResponse {
  id: string;
  /** what went, for a person (`qed delete`), the main fact first */
  messages: string[];
}

export interface CreateSessionRequest {
  /** null = a new chat without a task (Claude Code in the main checkout, no card, no `qed start`); a missing key is a 400 */
  task: string | null;
  /** One task launch. A different agent starts a new conversation on the same card; a live session of another agent returns 409. */
  agent?: AgentKind;
  /** One-shot model id, display name, `provider:model`, or profile id/name for this launch (T-419). */
  model?: string;
  /** One-shot QED provider id or exact display name (used together with `model`, T-419). */
  provider?: string;
  /** One-shot reasoning/thinking effort level for this launch (T-419, validated strictly against the chosen model). */
  effort?: ProfileLevel;
  cols?: number;
  rows?: number;
  /** initial prompt override; default "/qed-task <id>", a chat has none */
  prompt?: string;
  /**
   * with `task: null` — the session id of a past chat to continue (`claude --resume`, the same id, the same journal;
   * T-060): a live one comes back as it is (200); one with no journal of its own or of a task → 404 / 409
   */
  resume?: string;
  /**
   * the project of the task (`qed open` sends its folder's): absent — the one open on the board; another one — the
   * session opens in it, and the board counts it among the other projects' (`AppState.away`); no `.qed/` there → 400
   */
  repo?: string;
  /**
   * with `task: null` (T-200): true — the chat opens (or, with `resume`, goes on) without a project, in QED's folder of
   * such chats; false — in the project (`repo`, else the open one); absent — a new chat by `BoardSettings.chat_loose`,
   * a past one in the project
   */
  loose?: boolean;
  /**
   * true (T-207, T-436, `qed open --now`): the person said in a chat to start the task at once — `qed start --now`: no
   * refusal for the tasks it depends on that are not closed; the card's note marks autostart (same rules as an
   * ordinary task, except no ordinary subagents by default unless directly ordered)
   */
  now?: boolean;
  /**
   * T-207, `qed open --base T-NNN`: a task's worktree made by this request starts on the branch `qed/T-NNN` — that
   * task's committed work — instead of the main branch; `qed start --base` puts it into «зависит от», and `qed done`
   * will not merge before that work is in the main branch. The task with a branch or worktree of its own already → 409;
   * a project whose tasks share one folder has the work there anyway — the field changes nothing
   */
  base?: string;
  /**
   * T-213, a task's session from the board: the answer comes at once with the session `starting` — its worktree, `qed
   * start` and Claude Code follow in the background (a refusal or a failure there: the session goes, a notice says why).
   * A start the server can tell is refused (a queued task with open dependencies, no `now`) is answered after it, as
   * without the field. Absent (`qed open`, tests) — the answer once Claude Code runs
   */
  background?: boolean;
  /**
   * true (T-202, T-436): the server's own start of a deferred task at its time (`DeferredStarts`) — `qed start --timer`:
   * as `now`, the card's `start_at` goes and its note marks autostart by time (same rules as an ordinary task, except
   * no ordinary subagents by default unless directly ordered). A task that does not wait for its time any more → 409
   */
  timer?: boolean;
}
export interface CreateSessionResponse {
  session: SessionInfo;
}

/**
 * A chat without a task of the open project (T-060): a session in its main checkout with no task, one the person wrote
 * in (no journal or not a word of theirs — no chat). `title` — as `SessionInfo.chat_title` ('' — none known: the board
 * shows «Чат» and the time it began); `used` — its last word (the journal's last change); `state` — the registry's
 * (`ended` for one the server no longer keeps).
 */
export interface PastChat {
  session_id: string;
  title: string;
  started: string;
  used: string;
  state: SessionState;
  /** a chat without a project (T-200): it goes on there (`CreateSessionRequest.loose`) */
  loose?: boolean;
}
/** GET /api/chats: at most `CHAT_HISTORY_MAX`, the last used first. */
export interface ChatHistoryResponse {
  chats: PastChat[];
}
export const CHAT_HISTORY_MAX = 200;

export interface ResizeRequest {
  cols: number;
  rows: number;
}

/** `POST /api/sessions/:id/close` (T-335, PC only): an agent asks QED to close its own regular chat after the current turn. */
export interface CloseChatResponse {
  ok: true;
  session_id: string;
  /** true when the close is scheduled after the turn settles (the normal case) */
  scheduled: boolean;
}

export interface OpenRepoRequest {
  path: string;
  /** create `.qed/` (qed init) when the folder has none; default false → 400 with a hint */
  init?: boolean;
}
/** POST /api/repos/pick: shows the OS folder dialog (PowerShell on Windows), opens + inits the chosen folder. */
export interface PickRepoResponse {
  /** null = user cancelled */
  path: string | null;
  /** `.qed/` was created by this call */
  inited: boolean;
  error?: string;
}
/** GET /api/repos */
export interface RecentReposResponse {
  recent: string[];
  current: string | null;
}

/**
 * The person's order and names of the project menu (T-076, `~/.qed/projects.json`) — one set for every board of this
 * server. `pinned` — the pinned projects' roots, top first: the menu shows them above «Открытые» in this order and
 * «Сессии» with «все проекты» puts their groups first. `names` — a project's own name by its root: the board shows it
 * instead of the folder's name everywhere (`RepoInfo.name`, `AwaySession.repo_name` carry it already).
 * Roots are as the server resolved them; compare them by `rootKey` / `projectKey` (case-blind on Windows).
 */
export interface ProjectPrefs {
  pinned: string[];
  names: Record<string, string>;
}

/**
 * PATCH /api/projects: only what changes. `pinned` — the whole new list (a pin, an unpin, a drag: the board knows the
 * order it shows); `name` — a project's own name, '' or null — back to its folder's name.
 */
export interface ProjectsUpdate {
  pinned?: string[];
  name?: { root: string; name: string | null };
}

/** At most this many pinned projects: the menu stays a menu (the list of recent folders is 20 too). */
export const PINNED_MAX = 20;
/** An own name is one line of at most this many characters: it fits the project button and a row of «Ждут тебя». */
export const PROJECT_NAME_MAX = 60;

/** Key in `SessionOrder` for the «Без проекта» group (T-324); never collides with resolved absolute paths. */
export const SESSION_ORDER_LOOSE = 'loose';
/** Maximum session ids stored per group in `~/.qed/session-order.json` (T-324). */
export const SESSION_ORDER_GROUP_MAX = 500;

/**
 * The person's manual order of sessions per group (T-324, `~/.qed/session-order.json`) — one set for every board of
 * this server (PC, Mac, phone). Keys are `SESSION_ORDER_LOOSE` ('loose') or normalized project roots (`rootKey` /
 * `projectKey`); values are ordered lists of `session_id`s. New and unmentioned sessions follow in ascending `started` order.
 */
export type SessionOrder = Record<string, string[]>;

/**
 * PATCH /api/session-order (T-324): replaces the order of one group (`group: null` — «Без проекта», or a project's
 * root path). Unmentioned ids already stored for that group (e.g. idle-asleep sessions of an away project) are preserved
 * at the end until pruned or removed.
 */
export interface SessionOrderUpdate {
  group: string | null;
  ids: string[];
}
/**
 * Error shapes: `PATCH /api/tasks/:id` refusals (exit 1 of the CLI) → HTTP 409 with `PatchTaskResponse`
 * (task + messages); every other failure → `ErrorResponse` (`details` = CLI lines when present).
 * The UI reads `messages ?? details`.
 */

export interface ErrorResponse {
  error: string;
  details?: string[];
  /**
   * machine-readable reason; 'no-qed' = folder has no .qed/ → retry POST /api/repos with init: true;
   * 'unpaired' (401) = a device without access (never paired, unpaired, revoked) → the pairing screen;
   * 'pc-only' (403) = only the board on the PC may do this; 'device-only' (400) = a route of other devices asked on the PC;
   * 'too-many' (429) = too many attempts (wrong pairing codes) → wait or start pairing again on the PC
   */
  code?: 'no-qed' | 'unpaired' | 'pc-only' | 'device-only' | 'too-many' | 'agent-offline' | 'no-agent' | 'refused' | 'agy-model-unavailable';
}

// ---------- Claude subscription limits (SPEC §«HTTP/WS API», GET /api/limits) ------------------------------

/**
 * Usage windows of the Claude subscription — the numbers Claude Code shows in `/usage`. The server reads them from
 * Anthropic with the Claude Code login; the token never leaves the server.
 * `five_hour` — the rolling 5-hour session window; `seven_day` — the week, all models; `seven_day_model` — the weekly
 * window of one model family (`model`: «Fable», «Opus», «Sonnet» — as Anthropic names it), present only when the plan
 * has one.
 */
export type LimitWindowKind = 'five_hour' | 'seven_day' | 'seven_day_model';
export const LIMIT_WINDOW_KINDS: readonly LimitWindowKind[] = ['five_hour', 'seven_day', 'seven_day_model'];
/** Window length, ms: with `resets_at` it gives the elapsed share of the window (the pace forecast). */
export const LIMIT_WINDOW_MS: Record<LimitWindowKind, number> = {
  five_hour: 5 * 3600_000,
  seven_day: 7 * 86_400_000,
  seven_day_model: 7 * 86_400_000,
};

export interface LimitWindow {
  kind: LimitWindowKind;
  /** `seven_day_model` only: the model family as Anthropic shows it */
  model?: string;
  /** used share of the window, % (0…100; Anthropic may report a bit over 100 at the cap) */
  used: number;
  /** ISO time the window resets, rounded to the minute; null = nothing used yet, the window has not started */
  resets_at: string | null;
}

/** Max length of a canonical limit window key (`five_hour`, `seven_day:Gemini`, `seven_day:Opus`, T-364). */
export const LIMIT_WINDOW_KEY_MAX = 120;
/** Max window keys stored per agent in `limits_hidden_windows` / `limits_header_windows` (T-364). */
export const LIMIT_WINDOWS_PER_AGENT_MAX = 64;

/** Per-agent map of canonical limit window keys (`~/.qed/settings.json`, T-364). */
export type LimitsWindowMap = Partial<Record<AgentKind, string[]>>;

/**
 * Canonical window key shared across `/api/limits` (`LimitWindow`) and `/api/helpers/limits` (`HelperLimitWindow`) (T-364):
 * `five_hour`, `seven_day`, `five_hour:Gemini`, `seven_day:Claude и GPT`, `seven_day:Opus` (`seven_day_model` normalises
 * to `seven_day:<model>` so the same key matches Claude in both endpoints).
 */
export function canonicalWindowKey(w: Pick<LimitWindow, 'kind' | 'model'> | Pick<HelperLimitWindow, 'kind' | 'group'>): string {
  const base: 'five_hour' | 'seven_day' = w.kind === 'five_hour' ? 'five_hour' : 'seven_day';
  const raw = 'group' in w ? w.group : w.model;
  const group = raw?.trim() ?? '';
  return group ? `${base}:${group}` : base;
}

/** True when `v` is a well-formed canonical limit window key (`five_hour` | `seven_day`, optional `:<group>`). */
export function isValidLimitWindowKey(v: unknown): v is string {
  if (typeof v !== 'string' || v.length === 0 || v.length > LIMIT_WINDOW_KEY_MAX) return false;
  if (v === 'five_hour' || v === 'seven_day') return true;
  const sep = v.indexOf(':');
  if (sep < 0) return false;
  const base = v.slice(0, sep);
  if (base !== 'five_hour' && base !== 'seven_day') return false;
  const group = v.slice(sep + 1);
  if (!group || group !== group.trim() || /[\r\n\t\0]/.test(group)) return false;
  return true;
}

/**
 * Why there are no fresh numbers: `no-login` — Claude Code is not logged in with a subscription (no OAuth login, or
 * one that may not read usage); `expired` — Anthropic refused the stored login (Claude Code renews it with its next
 * request); `rate-limited` — Anthropic asked to slow down; `offline` — Anthropic unreachable; `failed` — any other
 * refusal or an unreadable answer.
 */
export type LimitsProblem = 'no-login' | 'expired' | 'rate-limited' | 'offline' | 'failed';

/** GET /api/limits */
export interface LimitsResponse {
  /** windows in LIMIT_WINDOW_KINDS order; with `problem` — the last successful read (or empty) */
  windows: LimitWindow[];
  /** ISO time `windows` were read from Anthropic; null = never */
  fetched_at: string | null;
  /** the last read failed; absent = `windows` are fresh */
  problem?: LimitsProblem;
  /**
   * ISO time a session of the board ran into the limit (StopFailure `rate_limit`, T-100) after `windows` were read:
   * the numbers are older than that. Gone once a read started after it succeeds, or a turn ends normally after it.
   */
  limit_hit?: string;
  /** current effective sleep threshold while `limit_sleep` is on (T-273) */
  sleep_threshold?: SleepThresholdInfo;
}

/**
 * Server-side cache of the limits: one request to Anthropic per this many ms, whatever the number of open boards.
 * Claude Code itself asks only on demand (`/usage`); tools that poll keep 3–5 min — Anthropic throttles this address.
 */
export const LIMITS_TTL_MS = 180_000;
/** `?refresh=1` (the «обновить» button, a reset just passed) skips the cache, but not more often than this. */
export const LIMITS_REFRESH_MIN_MS = 60_000;

/**
 * The sleep at the limit (T-101, `BoardSettings.limit_sleep`): the 5-hour window or the week at LIMIT_SLEEP_AT % or more
 * with its reset ahead → every call of the board's sessions and their agents waits at the hook (`ROUTES.hookGate`) until
 * the reset — the turn stops between two steps instead of breaking on the limit, and goes on by itself. The week of one
 * model is not counted: a session on another model works on.
 */
export const LIMIT_SLEEP_AT = 99;
/** From this share of a window on, the server reads the limits every LIMITS_REFRESH_MIN_MS instead of LIMITS_TTL_MS. */
export const LIMIT_SLEEP_NEAR = 90;
/** The windows the sleep watches. */
export const LIMIT_SLEEP_WINDOWS: readonly LimitWindowKind[] = ['five_hour', 'seven_day'];

/**
 * Effective sleep threshold and why it shifted below LIMIT_SLEEP_AT (T-273): active sessions of this agent, their
 * running subagents, and the observed burn rate (%/min) of the watched window.
 */
export interface SleepThresholdInfo {
  /** effective threshold, % (LIMIT_SLEEP_AT = 99 when calm, lower under parallel load or fast burn) */
  at: number;
  /** active sessions of this agent spending its subscription limit */
  sessions: number;
  /** running subagents across those sessions */
  subagents: number;
  /** observed burn rate of the watched window, %/min (rounded to 0.1) */
  burn_per_min: number;
}

/** The board's sessions sleep until the reset (`AppState.limit_sleep`, WS `limit-sleep`). */
export interface LimitSleep {
  /** ISO time the sleep began */
  since: string;
  /** ISO time they wake: the latest reset of `windows` */
  until: string;
  /** the windows at the sleep threshold or more (or the active window on emergency sleep), LIMIT_SLEEP_WINDOWS order */
  windows: Array<{ kind: LimitWindowKind; used: number; resets_at: string }>;
  /**
   * `codex` — the sleep at Codex's own limit (T-232, `AppState.codex_limit_sleep`), `antigravity` — at Antigravity's
   * (T-249, `AppState.agy_limit_sleep`): its sessions start no turn until the reset; absent — Claude's
   */
  agent?: AgentKind;
  /** effective threshold that triggered sleep, when below LIMIT_SLEEP_AT (T-273) */
  threshold?: SleepThresholdInfo;
  /** true when sleep began immediately from a StopFailure rate_limit while usage API was unavailable/stale (T-273) */
  emergency?: boolean;
}

/** DELETE /api/limits/sleep: the agents woke (the same windows put them to sleep again only after their reset). */
export interface LimitSleepResponse {
  sleep: LimitSleep | null;
}

// ---------- board settings (SPEC §«Интерфейс» «Настройки», GET / PATCH /api/settings) -----------------------

/** Effort levels of Claude Code (`--effort`, `CLAUDE_CODE_EFFORT_LEVEL`), shallow to deep — the order of the slider. */
export type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export const EFFORT_LEVELS: readonly EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max'];

export function isEffortLevel(v: unknown): v is EffortLevel {
  return typeof v === 'string' && (EFFORT_LEVELS as readonly string[]).includes(v);
}

/**
 * By default sessions inherit the agent's style. The two QED styles are explicit overrides.
 */
export type AnswerStyle = 'default' | 'sut' | 'adhd';
export const ANSWER_STYLES: readonly AnswerStyle[] = ['default', 'sut', 'adhd'];

export function isAnswerStyle(v: unknown): v is AnswerStyle {
  return typeof v === 'string' && (ANSWER_STYLES as readonly string[]).includes(v);
}

/**
 * The name Claude Code knows each style by — `outputStyle` of its settings, the `name` of the style's file in
 * `~/.claude/output-styles/` (`qed install` puts QED's files there: `output-styles/` of the package). `default` is
 * inherited, without setting an override.
 */
export const OUTPUT_STYLE_NAME: Record<AnswerStyle, string> = { default: 'default', sut: 'Sut', adhd: 'SDVG' };

export const DEFAULT_ANSWER_STYLE: AnswerStyle = 'default';

/** How long pasted texts in the chat field are delivered to the agent (T-406). */
export const LONG_PASTE_MODES = ['file', 'inline'] as const;
export type LongPasteMode = (typeof LONG_PASTE_MODES)[number];
export function isLongPasteMode(v: unknown): v is LongPasteMode {
  return typeof v === 'string' && (LONG_PASTE_MODES as readonly string[]).includes(v);
}
export const DEFAULT_LONG_PASTE_FILE = true;
export const DEFAULT_LONG_PASTE_THRESHOLD = 1024;
export const LONG_PASTE_THRESHOLD_MIN = 100;
export const LONG_PASTE_THRESHOLD_MAX = 50_000;
export const DEFAULT_LONG_PASTE_MODE: LongPasteMode = 'file';

/**
 * The level Claude Code runs when a model does not take the chosen one: the nearest lower level the model has, else its
 * lowest (checked on 2.1.309: `xhigh` on Opus 4.6, which has no `xhigh`, runs `high`). `levels` empty = the model has
 * no effort at all — the level stays as it is (Claude Code ignores it).
 */
export function clampEffort(level: EffortLevel, levels: readonly EffortLevel[]): EffortLevel {
  if (!levels.length || levels.includes(level)) return level;
  const own = EFFORT_LEVELS.filter((l) => levels.includes(l));
  const at = EFFORT_LEVELS.indexOf(level);
  return own.filter((l) => EFFORT_LEVELS.indexOf(l) < at).at(-1) ?? own[0];
}

/**
 * A value `--model` takes: an alias (`opus`, `default`, `sonnet[1m]`) or a full id (`claude-opus-4-6`, a Bedrock or
 * Vertex name with `.` `:` `@` `/`); one word up to 100 characters — it travels as a command-line argument.
 */
export function isModelValue(v: unknown): v is string {
  return typeof v === 'string' && v.length <= 100 && /^[A-Za-z0-9][\w.:@/[\]-]*$/.test(v);
}

/**
 * Settings of the board — one set for every project and every board of this server (`~/.qed/settings.json`).
 * `chat_effort` — the effort of the main chat: the Claude Code sessions the server opens in its terminals; it applies
 * to sessions opened after the change. null = not chosen: Claude Code decides (its environment, its settings).
 * `link_model` / `link_effort` — the background `claude -p` that names a new task and finds its links (`qed link`):
 * a model of the list Claude Code offers (`ModelOption.value`) and its effort; the next linking takes them.
 * null = not chosen: the project's `.qed/config.yaml` decides (`ai.link_model` / `ai.link_effort`, `linkAi`).
 * `link_profile` (T-211) — linking goes on a profile (its model, instructions and provider) or on a model of a provider
 * (`m-…`, `providerModelProfiles`) instead: set, it wins over `link_model`; the server keeps only one of the two.
 * `link_effort` then is the level over the profile's (a level the model of a provider lacks — its default).
 * Recovery (`qed recover`) keeps its own — `ai.model` / `ai.effort`.
 * `chat_model` / `chat_profile` (T-211) — the model of the board's sessions: `chat_model` — a model of Claude Code's list,
 * `ANTHROPIC_MODEL` of every launch without a profile (new and gone on with); `chat_profile` — a profile or a model of a
 * provider every new conversation starts on (a task's first session, a new chat), as if picked in the chat's menu.
 * One of the two at most; null both — Claude Code decides.
 * `limit_sleep` — the sleep at the limit (T-101, LIMIT_SLEEP_AT): off by default; applies at once.
 * `idle_sleep` / `idle_sleep_minutes` (T-312) — automatic sleep of idle sessions with no active work, subagents or
 * schedule/cron: on by default (`IDLE_SLEEP_MINUTES_DEFAULT` = 240 min); applies at once.
 * `draft_sync` — the text typed in a session's chat field and not sent shows on every board (T-148, WS `drafts` /
 * `draft`): off by default; applies at once (off — the server forgets every draft it holds).
 * `chat_loose` — a new chat (Ctrl+Q, «+») opens without a project (T-200, `SessionInfo.loose`): off by default — it
 * opens in the project open on the board, as before; applies to the next chat.
 * `claude_notify` — Claude may send the person a message on the phone when asked (`qed notify`, T-201): on by default
 * (only `false` in the file turns it off); applies at once — off, `POST /api/notify` refuses with 409.
 * `answer_style` — the style of Claude's answers every new conversation starts with (T-223, `AnswerStyle`): a task's
 * first session, a new chat; a conversation gone on with keeps its own (`SessionInfo.answer_style`). Absent or unknown
 * in the file — `DEFAULT_ANSWER_STYLE`.
 * `chat_agent` (T-229, `AgentKind`) — the default program for new conversations without a more specific launch rule;
 * a conversation gone on with keeps its own (`SessionInfo.agent`). `codex_model` / `codex_effort` — the model of Codex's
 * list (`CodexModel.value`) and its level new Codex conversations take; null — Codex decides (its `config.toml`, the
 * model's default). The Claude fields above do not touch Codex sessions, nor these Claude Code's.
 * `agy_model` / `agy_effort` (T-249) — the same of Antigravity: a model family of its list (`AgyModel.id`) and its level
 * (`AgyEffort`) new Antigravity conversations take; null — agy decides (its own default model, the model's level).
 * `chat_agent: 'antigravity'` is taken only while the server has Antigravity's driver (src/server/agent).
 */
/** Optional on the wire for boards running an older server. settingsFromRaw supplies defaults. */
export interface BoardSettings extends Record<LaunchAgentSetting, AgentKind | null> {
  agent_permissions?: 'safe' | 'full';
  blocked_mcps?: string[];
  /** T-351: optional built-in QED skills disabled across Claude Code, Codex and Antigravity; core skills can never be disabled */
  disabled_skills?: OptionalSkillName[];
  /** T-373: route ordinary subagents in Claude Code, Codex and Antigravity through live QED board subagents (MCP `qed`); on by default */
  board_subagents?: boolean;
  /** T-391: how subagent results are delivered to Antigravity and Codex parents ('events' = non-blocking event wake, default; 'wait' = legacy blocking wait_agent). Claude Code stays on compatible wait_agent. */
  subagent_delivery?: SubagentDeliveryMode;
  /** T-409: maximum concurrent active child subagents per parent session (`SUBAGENT_MAX_PER_PARENT_MIN`…`SUBAGENT_MAX_PER_PARENT_MAX`, default `SUBAGENT_PER_PARENT_MAX` = 6); applies live without restart */
  subagent_max_per_parent?: number;
  /** T-376: block writing non-dot files/new 1st-level folders in home root (~) and OS system folders across all 3 engines; on by default */
  protect_home_root?: boolean;
  /** T-376: root folder for new projects; null — auto-detected from projects.json/recent.json or standard candidates */
  projects_dir?: string | null;
  /** T-376: visible folder for agent reports/ and scratch/ outside ~/.qed; null — default ~/qed-files (fallback ~/qed-artifacts) */
  artifacts_dir?: string | null;
  git_skip_hooks?: boolean;
  git_trust_directories?: boolean;
  updates_enabled?: boolean;
  update_source?: string | null;
  /** T-437: automatically restart the QED server in a safe idle window after a server build swap; on by default */
  auto_restart?: boolean;
  time_zone?: string | null;
  agy_bridge_family?: string | null;
  chat_effort: EffortLevel | null;
  link_model: string | null;
  link_effort: EffortLevel | null;
  link_profile: string | null;
  chat_model: string | null;
  chat_profile: string | null;
  limit_sleep: boolean;
  /** T-312: automatically put free idle sessions to sleep after `idle_sleep_minutes` without activity; on by default */
  idle_sleep: boolean;
  /** T-312: idle duration before putting a free session to sleep, minutes (`IDLE_SLEEP_MINUTES_MIN`…`IDLE_SLEEP_MINUTES_MAX`) */
  idle_sleep_minutes: number;
  draft_sync: boolean;
  /** T-406: turn long pasted text in chat into a TXT attachment with an indivisible `[Файл N]` placeholder; on by default */
  long_paste_file: boolean;
  /** T-406: character threshold above which pasted text turns into a TXT attachment (`LONG_PASTE_THRESHOLD_MIN`…`LONG_PASTE_THRESHOLD_MAX`, default 1024) */
  long_paste_threshold: number;
  /** T-406: how pasted TXT attachments are expanded on send: `'file'` (saved TXT path) or `'inline'` (original text in prompt) */
  long_paste_mode: LongPasteMode;
  chat_loose: boolean;
  claude_notify: boolean;
  answer_style: AnswerStyle;
  chat_agent: AgentKind;
  codex_model: string | null;
  codex_effort: CodexEffort | null;
  /**
   * T-231: `codex_model` is a model of this QED provider (`Provider.id`, `CodexModel.provider`); null — of Codex's own
   * list. A PATCH naming `codex_model` without it means Codex's own
   */
  codex_provider: string | null;
  /** T-283: a Codex profile (`ModelProfile.id` with `agent: 'codex'`) new Codex conversations start on; mutually exclusive with `codex_model` */
  codex_profile: string | null;
  /**
   * T-243: who names new tasks, finds their links and writes the conclusions of closed chats (`qed link`,
   * `qed chat-notes`); null — the main agent (`chat_agent`): Claude Code runs `claude -p` on `link_model` /
   * `link_profile` / `link_effort`, Codex runs `codex exec` on `link_codex_model` / `link_codex_profile` / `link_codex_effort`
   */
  link_agent: AgentKind | null;
  /** T-243: the model of Codex for that work, of Codex's own list; null — Codex's own (its config.toml) */
  link_codex_model: string | null;
  /** T-283: a Codex profile (without a QED provider) for that work; mutually exclusive with `link_codex_model` */
  link_codex_profile: string | null;
  /** T-243: its level; null — the effort of config.yaml (`ai.link_effort`) when Codex has it, else the model's own */
  link_codex_effort: CodexEffort | null;
  /** T-249: the model family of new Antigravity conversations (`AgyModel.id`); null — agy's own default */
  agy_model: string | null;
  /**
   * T-303: `agy_model` is a model of this QED provider (`Provider.id`, `AgyModel.provider`); null — of Antigravity's own
   * list. A PATCH naming `agy_model` without it means Antigravity's own
   */
  agy_provider: string | null;
  /** T-283: an Antigravity profile (`ModelProfile.id` with `agent: 'antigravity'`) new Antigravity conversations start on; mutually exclusive with `agy_model` */
  agy_profile: string | null;
  /** T-249: their level; null — the model's own */
  agy_effort: AgyEffort | null;
  /** T-249: the model of Antigravity for the background work (`link_agent` = `antigravity`); null — agy's own default */
  link_agy_model: string | null;
  /** T-283: an Antigravity profile for that work; mutually exclusive with `link_agy_model` */
  link_agy_profile: string | null;
  /** T-249: its level; null — the effort of config.yaml (`ai.link_effort`) when the model has it, else the model's own */
  link_agy_effort: AgyEffort | null;
  /** T-261: dynamic header limits follow the active chat or task; off — fixed to `limits_agent` (else `chat_agent`) */
  limits_dynamic: boolean;
  /** T-261: fixed agent shown in the header when `limits_dynamic` is off; null — the main agent (`chat_agent`) */
  limits_agent: AgentKind | null;
  /** T-364: agents hidden from header limits, cards, tooltips and badge colour; never affects limit sleep or second opinion */
  limits_hidden_agents?: AgentKind[];
  /** T-364: canonical window keys hidden per agent (`five_hour`, `seven_day:Gemini`, `seven_day:Opus`) */
  limits_hidden_windows?: LimitsWindowMap;
  /** T-364: canonical window keys pinned to the wide desktop header per agent; empty falls back to `compactWindows` */
  limits_header_windows?: LimitsWindowMap;
  /** T-316: publish live work status to local Discord Rich Presence (off by default; zero IPC/OS polling while off) */
  discord_presence: boolean;
  /** T-316: Discord Application ID (numeric snowflake) for local IPC handshake; null — not set */
  discord_app_id: string | null;
  /** T-316: explicit allowlist of project roots/names whose name may appear in Discord status; empty by default */
  discord_project_whitelist: string[];
  /** T-316: user-added game executable names (lowercase) treated as games when in foreground */
  discord_games_extra: string[];
  /** T-316: user-excluded executable names (lowercase) never treated as games */
  discord_games_ignore: string[];
}

// ---------- work activity tracker & Discord Rich Presence (T-316) ----------------------------------------

/** Valid Discord Application ID (snowflake: 17–22 ASCII digits). */
export const DISCORD_APP_ID_RE = /^\d{17,22}$/;
/** Max entries kept in `discord_project_whitelist`, `discord_games_extra`, and `discord_games_ignore`. */
export const DISCORD_LIST_MAX = 200;

/** Coarse device/platform kind shown in work status (`PRESENCE_CLIENT_LABEL`). */
export const PRESENCE_CLIENT_KINDS = ['pc', 'mac', 'android', 'ios', 'device'] as const;
export type PresenceClientKind = (typeof PRESENCE_CLIENT_KINDS)[number];
export function isPresenceClientKind(v: unknown): v is PresenceClientKind {
  return typeof v === 'string' && (PRESENCE_CLIENT_KINDS as readonly string[]).includes(v);
}

/** High-level tracked user work mode (`WORK_MODE_LABEL`). */
export type WorkPresenceMode = 'idle' | 'writing' | 'waiting_agents' | 'reviewing' | 'game';

/** Connection status of local Discord IPC (`DISCORD_RPC_STATUS_LABEL`). */
export type DiscordRpcStatus = 'off' | 'no-app-id' | 'connecting' | 'connected' | 'disconnected' | 'unsupported';

/** Whether the configured Discord application has an uploaded icon or Rich Presence Art Asset (T-317). */
export type DiscordIconStatus = 'unknown' | 'ok' | 'missing';

/** Unified live snapshot returned by `GET /api/presence` (single source of truth for Discord RPC, UI, and Telegram). */
export interface WorkPresenceSnapshot {
  enabled: boolean;
  mode: WorkPresenceMode;
  device: PresenceClientKind | null;
  active_chats: number;
  active_agents: number;
  /** Shown project name ONLY when explicitly whitelisted in `discord_project_whitelist`; null otherwise. */
  project: string | null;
  /** Epoch ms start of current continuous work session (preserved across gaps < 15 min); null when idle. */
  session_started_at: number | null;
  /** Live active work time accumulated today (ms), including any current unconfirmed tail. */
  today_active_ms: number;
  /** Clean confirmed daily active time (ms), with unconfirmed tails trimmed. */
  today_committed_ms: number;
  /** Detected foreground game name while `mode === 'game'`; null otherwise. */
  game_name: string | null;
  discord_status: DiscordRpcStatus;
  discord_error: string | null;
  /** T-317: icon resolution status for the configured Discord app (`ok` / `missing` / `unknown`); absent on older servers. */
  discord_icon?: DiscordIconStatus;
  updated_at: string;
}

/** Normalizes a custom game exe / exclusion entry (lowercase filename, strips path/quotes); null when invalid. */
export function normalizeDiscordGameEntry(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .trim()
    .replace(/^["']+|["']+$/g, '')
    .replace(/[\u0000-\u001f\u007f]/g, '');
  if (!cleaned) return null;
  const base = cleaned.split(/[\\/]/).pop()?.trim().toLowerCase() ?? '';
  if (!base || base.length > 120) return null;
  return base;
}

/** Normalizes a whitelisted project entry (trimmed root path or name, no control chars); null when invalid. */
export function normalizeDiscordProjectEntry(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!cleaned || cleaned.length > 260) return null;
  return cleaned;
}

// ---------- the agent of the board's sessions: Claude Code, Codex or Antigravity (T-229, T-249) ---------------

/**
 * The program a board's session runs (T-229, T-249). `claude` — Claude Code in its pty, as before. `codex` — OpenAI's
 * Codex: the pty holds the session's own `codex app-server` and Codex's terminal attached to it (`qed codex-host`); the
 * server of QED is a client of that app-server too — the chat, the messages from the board, the state, QED's hooks
 * (`qed hook …` run by the server, their context put into the thread) go through it. `antigravity` — Google's
 * Antigravity CLI (`agy`, the Gemini models): the pty holds `agy acp` (`qed agy-host`), the server speaks ACP to it the
 * same way; its terminal (`agy --conversation`) takes the conversation by turns — agy refuses two writers on one
 * conversation (`AGENT_CAPS`). A new conversation takes its launch rule or the main agent; one gone on with keeps its own.
 */
export type AgentKind = 'claude' | 'codex' | 'antigravity';
export const AGENT_KINDS: readonly AgentKind[] = ['claude', 'codex', 'antigravity'];
export const DEFAULT_AGENT: AgentKind = 'claude';
/** The agents the server drives itself (src/server/agent): every one but Claude Code — `SessionInfo.agent` names one. */
export type DrivenAgent = Exclude<AgentKind, 'claude'>;
export function isAgentKind(v: unknown): v is AgentKind {
  return typeof v === 'string' && (AGENT_KINDS as readonly string[]).includes(v);
}

/** Independent defaults for new conversations. Null follows the current main agent. */
export const LAUNCH_AGENT_SETTINGS = ['task_agent', 'analysis_agent', 'project_chat_agent', 'loose_chat_agent'] as const;
export type LaunchAgentSetting = (typeof LAUNCH_AGENT_SETTINGS)[number];
export function isLaunchAgentSetting(key: string): key is LaunchAgentSetting {
  return (LAUNCH_AGENT_SETTINGS as readonly string[]).includes(key);
}
export function taskAgentSetting(kind?: TaskKind): LaunchAgentSetting {
  return kind === 'analysis' ? 'analysis_agent' : 'task_agent';
}
export function launchAgent(settings: Partial<BoardSettings> | null | undefined, key: LaunchAgentSetting): AgentKind {
  const choice = settings?.[key];
  return isAgentKind(choice) ? choice : isAgentKind(settings?.chat_agent) ? settings.chat_agent : DEFAULT_AGENT;
}
/** A driven agent (`SessionInfo.agent`): a known agent but Claude Code. */
export function isDrivenAgent(v: unknown): v is DrivenAgent {
  return isAgentKind(v) && v !== 'claude';
}
/** The agent of a session: `SessionInfo.agent` when it is a known agent; absent or unknown (a newer server's) — Claude Code. */
export function agentOf(s: { agent?: unknown } | null | undefined): AgentKind {
  const a = s?.agent;
  return isAgentKind(a) ? a : 'claude';
}

/**
 * What an agent's session can do (T-249): the board and the server ask this table instead of naming an agent, so one
 * more agent is a row here and a driver (src/server/agent). The words name it by `AGENT_LABEL` / `AGENT_WHO`.
 */
export interface AgentCaps {
  /**
   * its terminal and the server work on the same conversation at once (Claude Code: its own pty; Codex: the TUI attached
   * to the app-server); false — by turns: the server lets the conversation go while the terminal is open and takes it
   * back after (agy: a second process on one conversation is a conflict)
   */
  shared_terminal: boolean;
  /** Shift+Tab switches its modes in the terminal (Claude Code's own key): the row of keys has it */
  shift_tab: boolean;
  /** it may ask whether to trust a new folder in its terminal at the start (Claude Code): the card's hint says so */
  trust_prompt: boolean;
  /** QED's model profiles with custom instructions (T-081, T-134, T-283 — all three agents) */
  profiles: boolean;
  /** QED's commands («/qed-done …») are typed into its terminal; false — the server sends them as a chat message (the skill) */
  terminal_commands: boolean;
  /** another style of answers is taken without restarting the session (between turns); false — the session restarts on the same conversation */
  style_live: boolean;
  /**
   * the rewind (T-078, T-212, T-233, T-326): `items` — to any message of the person or item of the agent (Claude Code,
   * Codex, Antigravity); `turns` — to before a message of the person, whole turns, cut by the server
   */
  rewind: 'items' | 'turns';
  /** the rewind to an agent item restarts the agent process (Claude Code: `--resume` on a cut journal; Codex: `codex-host` reloads `app-server` + TUI on a mid-turn rollout cut); false — no restart */
  rewind_restarts: boolean;
  /**
   * the files of the rewound part go back: `checkpoints` — by the agent's own (Claude Code, person's messages only);
   * `diffs` — by the diffs of its edits, undone by the server (`codex/undo.ts`, `agy/undo.ts`, T-233, T-254, T-326 —
   * works for both person's messages and agent items)
   */
  rewind_files: 'checkpoints' | 'diffs';
  /** the server runs QED's hooks (`qed hook …`) by the agent's events (Codex, Antigravity); false — the agent runs them itself (Claude Code) */
  server_hooks: boolean;
}

export const AGENT_CAPS: Readonly<Record<AgentKind, Readonly<AgentCaps>>> = {
  claude: {
    shared_terminal: true,
    shift_tab: true,
    trust_prompt: true,
    profiles: true,
    terminal_commands: true,
    style_live: false,
    rewind: 'items',
    rewind_restarts: true,
    rewind_files: 'checkpoints',
    server_hooks: false,
  },
  codex: {
    shared_terminal: true,
    shift_tab: false,
    trust_prompt: false,
    profiles: true,
    terminal_commands: false,
    style_live: true,
    rewind: 'items',
    rewind_restarts: true,
    rewind_files: 'diffs',
    server_hooks: true,
  },
  // style_live (T-250): another style goes with the next prompt as QED's words (`<qed-context>`), no restart
  antigravity: {
    shared_terminal: false,
    shift_tab: false,
    trust_prompt: false,
    profiles: true,
    terminal_commands: false,
    style_live: true,
    rewind: 'items',
    rewind_restarts: false,
    rewind_files: 'diffs',
    server_hooks: true,
  },
};

/** The capabilities of a session's agent (`agentOf`); absent — Claude Code's. */
export function capsOf(s: { agent?: unknown } | null | undefined): Readonly<AgentCaps> {
  return AGENT_CAPS[agentOf(s)];
}

/** Codex's reasoning levels (`ReasoningEffort` of its app-server), shallow → deep; a model takes some (`CodexModel.efforts`). */
export const CODEX_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
export type CodexEffort = (typeof CODEX_EFFORTS)[number];
export function isCodexEffort(v: unknown): v is CodexEffort {
  return typeof v === 'string' && (CODEX_EFFORTS as readonly string[]).includes(v);
}

/** One model of Codex's list (`model/list` of its app-server: the models of the login, hidden ones left out). */
export interface CodexModel {
  /** what `model` of a thread or a turn takes: `gpt-6-astra` */
  value: string;
  /** Codex's name: «GPT-6-Astra» */
  name: string;
  /** Codex's words on it (English) */
  description: string;
  /** the levels it takes, shallow → deep; [] — none said */
  efforts: CodexEffort[];
  /** its own level when none is chosen; null — not said */
  default_effort: CodexEffort | null;
  /** Codex's default model (what a thread without `model` gets) */
  is_default: boolean;
  /**
   * T-231: a model of a QED provider (`Provider.id`), not of Codex's login: the session's Codex reaches the service
   * through the server's relay (`/llm/<provider>/codex`) in the Responses format; absent — Codex's own model
   */
  provider?: string;
  /** the provider's name, for the menus' group: «OpenRouter» */
  provider_name?: string;
}

/**
 * Why Codex's list is missing or old: `no-codex` — Codex is not installed; `no-login` — Codex has no login (`codex
 * login`); `timeout` — it did not answer in time; `failed` — any other failure.
 */
export type CodexModelsProblem = 'no-codex' | 'no-login' | 'timeout' | 'failed';

/**
 * GET /api/codex/models — kept by the server MODELS_TTL_MS, as Claude Code's. `models` — Codex's own first, then the
 * models of the QED providers Codex can reach (T-231, `CodexModel.provider`; read anew on each request); `problem` is
 * of Codex's own list.
 */
export interface CodexModelsResponse {
  models: CodexModel[];
  fetched_at: string | null;
  problem?: CodexModelsProblem;
}

/**
 * POST /api/sessions/:id/codex (T-229) — a session on Codex goes on with another model or level: its next turns take
 * them (Codex changes them between turns, no restart); a field absent — kept, null — Codex's own. Taken any time the
 * session lives; a session of Claude Code → 409. Answer: `CreateSessionResponse`.
 */
export interface SessionCodexRequest {
  model?: string | null;
  effort?: CodexEffort | null;
  /**
   * T-231: `model` is a model of this QED provider; null or absent with `model` — of Codex's own. Codex keeps a
   * conversation on its provider: another provider is taken only before the first message (a new conversation on it),
   * later → 409
   */
  provider?: string | null;
  /** T-283: a Codex profile (`ModelProfile.id` with `agent: 'codex'`); null clears the current profile */
  profile?: string | null;
}

// ---------- Antigravity's models and levels (T-249) -------------------------------------------------------

/** Antigravity's thinking levels (`--effort`, ACP `thought_level`), shallow → deep; a model takes some (`AgyModel.efforts`). */
export const AGY_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type AgyEffort = (typeof AGY_EFFORTS)[number];
export function isAgyEffort(v: unknown): v is AgyEffort {
  return typeof v === 'string' && (AGY_EFFORTS as readonly string[]).includes(v);
}

/**
 * One model of Antigravity's list: a family without its level (`gemini-4-neon` of `gemini-4-neon-high`…) — the level is
 * chosen apart (`efforts`), as agy takes `--model gemini-4-neon --effort high`.
 */
export interface AgyModel {
  /** the family: what `--model` / ACP `session/set_config_option` `model` takes — `gemini-4-neon`, or with `provider` — `ProviderModel.id` */
  id: string;
  /** agy's name: «Gemini 4 Neon» */
  name: string;
  /** the levels it takes, shallow → deep; [] — none to choose */
  efforts: AgyEffort[];
  /** its own level when none is chosen; absent — not said */
  default_effort?: AgyEffort;
  /** the group of agy's quota it counts against: «Gemini», «Claude и GPT»; absent — not known */
  group?: string;
  /**
   * T-303: a model of a QED provider (`Provider.id`), not of Antigravity's Google login: the session's `agy` reaches
   * the service through the server's Gemini translator (`/llm/agy/<session>`); absent — Antigravity's own model
   */
  provider?: string;
  /** the provider's name, for the menus' group: «OpenRouter», «Ollama» */
  provider_name?: string;
}

/**
 * Why Antigravity's list is missing or old: `no-agy` — agy is not installed; `no-login` — agy has no login; `timeout` —
 * it did not answer in time; `failed` — any other failure.
 */
export type AgyModelsProblem = 'no-agy' | 'no-login' | 'timeout' | 'failed';

/**
 * GET /api/agy/models (T-249) — kept by the server MODELS_TTL_MS, as Claude Code's and Codex's. `default` — what a
 * conversation without a chosen model gets (agy's own default: «Gemini 4 Neon (High)» → `{ model: 'gemini-4-neon',
 * effort: 'high' }`); absent — not known.
 */
export interface AgyModelsResponse {
  models: AgyModel[];
  default?: { model: string; effort: AgyEffort };
  fetched_at: string | null;
  problem?: AgyModelsProblem;
}

/**
 * POST /api/sessions/:id/agy (T-249) — a session on Antigravity goes on with another model or level: its next turns take
 * them (between turns, no restart); a field absent — kept, null — agy's own. A session of another agent → 409. Answer:
 * `CreateSessionResponse`.
 */
export interface SessionAgyRequest {
  model?: string | null;
  effort?: AgyEffort | null;
  /**
   * T-303: `model` is a model of this QED provider; null or absent with `model` — of Antigravity's own.
   * Switches live between turns without restarting the conversation
   */
  provider?: string | null;
  /** T-283: an Antigravity profile (`ModelProfile.id` with `agent: 'antigravity'`); null clears the current profile */
  profile?: string | null;
}

/** GET / PATCH /api/settings */
export interface SettingsResponse {
  /** The board host's zone, even when the device viewing the board uses another one. */
  system_time_zone?: string;
  settings: BoardSettings;
  /** Installed programs this server supports for interactive sessions. Absent on servers without launch rules. */
  session_agents?: AgentKind[];
  /**
   * What a new session gets while `chat_effort` is null: `CLAUDE_CODE_EFFORT_LEVEL` of the server's environment;
   * null = unknown here (Claude Code's own settings or the model default).
   */
  inherited_effort: EffortLevel | null;
  /**
   * What linking runs with while `link_model` / `link_effort` are null: `.qed/config.yaml` of the open project
   * (`DEFAULT_CONFIG` when none is open). `model` '' = no `--model`: Claude Code's own default; `effort` null = none
   * set — the server's environment decides (`inherited_effort`).
   */
  link_inherited: { model: string; effort: EffortLevel | null };
  /** T-376: resolved effective `projects_dir` (including auto-detection when `settings.projects_dir` is null) */
  effective_projects_dir?: string;
  /** T-376: resolved effective `artifacts_dir` (including default `~/qed-files` or fallback `~/qed-artifacts`) */
  effective_artifacts_dir?: string;
}

/** PATCH /api/settings: only the fields to change; null clears a choice. */
export type SettingsUpdate = Partial<BoardSettings>;

// ---------- models Claude Code offers (GET /api/models) ----------------------------------------

/** One model of Claude Code's `/model` list, as its `initialize` answer gives it. */
export interface ModelOption {
  /** what `--model` takes: an alias (`default`, `opus`, `fable`…) or a full id (`claude-opus-4-6`) */
  value: string;
  /** Claude Code's name: «Opus 5.5»; `default` has its own words («Default (recommended)») — the board shows `modelLabel` */
  name: string;
  /** the model the value stands for now (`claude-opus-5-5`); '' = not said */
  resolved: string;
  /** effort levels the model takes, shallow → deep; [] = it has no effort setting */
  efforts: EffortLevel[];
}

/**
 * Why the list is missing or old: `no-claude` — Claude Code is not installed (nothing to ask); `timeout` — it did not
 * answer in time; `old-claude` — it answered without a list (a version before it); `failed` — any other failure.
 */
export type ModelsProblem = 'no-claude' | 'timeout' | 'old-claude' | 'failed';

/** GET /api/models */
export interface ModelsResponse {
  /** in Claude Code's order (the order of its picker); with `problem` — the last list read, or empty */
  models: ModelOption[];
  /** ISO time the list was read; null = never */
  fetched_at: string | null;
  /** the last read failed; absent = `models` are fresh */
  problem?: ModelsProblem;
}

/**
 * The server keeps the list this long, then reads it again in the background while answering with the kept one: it
 * changes only with a Claude Code update or another login. A failed read is not repeated sooner than MODELS_RETRY_MS.
 */
export const MODELS_TTL_MS = 30 * 60_000;
export const MODELS_RETRY_MS = 10_000;

// ---------- model profiles: a model with a prompt of its own (T-081) ---------------------------------------

/** Thinking/reasoning level a profile may keep across Claude Code, QED providers, Codex and Antigravity (T-283). */
export type ProfileLevel = ThinkLevel | CodexEffort;
export const isProfileLevel = (v: unknown): v is ProfileLevel => isThinkLevel(v) || isCodexEffort(v);

/** The agent a model profile runs on (T-283): absent — Claude Code (backward compatibility with T-081 / T-134). */
export function profileAgent(p: { agent?: unknown } | null | undefined): AgentKind {
  return p && isAgentKind(p.agent) ? p.agent : 'claude';
}

/** A profile level in Codex's vocabulary (`off` → `none`). */
export const profileCodexEffort = (l: ProfileLevel): CodexEffort => (l === 'off' ? 'none' : l);

/** A profile level in QED's provider `ThinkLevel` vocabulary (`none` → `off`, `ultra` → `max`). */
export const profileThinkLevel = (l: ProfileLevel): ThinkLevel => (l === 'none' ? 'off' : l === 'ultra' ? 'max' : l);

/**
 * T-321: how a model profile's instructions reach the agent:
 * - `background` (default, absent in storage) — only through the background channel (system prompt / developerInstructions / session rules);
 * - `both` — through the background channel and pre-filled into the input of an empty chat as a first-message draft;
 * - `chat` — not sent in the background; only pre-filled into the input of an empty chat.
 */
export const PROFILE_PROMPT_MODES = ['background', 'both', 'chat'] as const;
export type ProfilePromptMode = (typeof PROFILE_PROMPT_MODES)[number];
export const DEFAULT_PROFILE_PROMPT_MODE: ProfilePromptMode = 'background';
export const isProfilePromptMode = (v: unknown): v is ProfilePromptMode => typeof v === 'string' && (PROFILE_PROMPT_MODES as readonly string[]).includes(v);

/** Effective delivery mode of a profile's instructions (T-321): absent — `'background'` (backward compatibility). */
export function profilePromptMode(p: { prompt_mode?: unknown } | null | undefined): ProfilePromptMode {
  return p && isProfilePromptMode(p.prompt_mode) ? p.prompt_mode : DEFAULT_PROFILE_PROMPT_MODE;
}

/** Whether a profile's non-empty instructions are sent via the background channel (system prompt / developerInstructions / session rules). */
export function profileUsesBackgroundPrompt(p: { prompt?: string; prompt_mode?: unknown } | null | undefined): boolean {
  if (!p?.prompt?.trim()) return false;
  const mode = profilePromptMode(p);
  return mode === 'background' || mode === 'both';
}

/** Whether a profile's non-empty instructions are pre-filled into the input field of an empty chat. */
export function profileUsesChatPrompt(p: { prompt?: string; prompt_mode?: unknown } | null | undefined): boolean {
  if (!p?.prompt?.trim()) return false;
  const mode = profilePromptMode(p);
  return mode === 'chat' || mode === 'both';
}

/**
 * T-328: how a person's outgoing chat messages are delivered when a profile is active:
 * - `text` (default, absent in storage) — sent directly into the chat as text;
 * - `file` — written to a temporary file inside the project's `.qed/sessions/messages/` folder (inside the agent's
 *   workspace sandbox and ignored by git), while the agent gets a short message pointing to that file.
 */
export const PROFILE_SEND_MODES = ['text', 'file'] as const;
export type ProfileSendMode = (typeof PROFILE_SEND_MODES)[number];
export const DEFAULT_PROFILE_SEND_MODE: ProfileSendMode = 'text';
export const isProfileSendMode = (v: unknown): v is ProfileSendMode => typeof v === 'string' && (PROFILE_SEND_MODES as readonly string[]).includes(v);

/** Effective message delivery mode of a profile (T-328): absent — `'text'` (backward compatibility). */
export function profileSendMode(p: { send_mode?: unknown } | null | undefined): ProfileSendMode {
  return p && isProfileSendMode(p.send_mode) ? p.send_mode : DEFAULT_PROFILE_SEND_MODE;
}

/** Whether a profile translates Russian letters to English QWERTY layout on outgoing user messages (T-328). */
export function profileLayoutSwitch(p: { layout_switch?: unknown } | null | undefined): boolean {
  return p?.layout_switch === true;
}

/**
 * A model of Claude Code, Codex or Antigravity (T-081, T-134, T-283) with instructions of its own: Claude Code gets
 * `--model <model>` and `--append-system-prompt-file`, Codex gets `developerInstructions`, Antigravity gets the
 * appended `systemPrompt` — unless `prompt_mode` is `'chat'` (T-321, only pre-filled into an empty chat). Kept in
 * `~/.qed/settings.json` (`profiles`) and `~/.qed/profiles/<id>.md`.
 */
export interface ModelProfile {
  id: string;
  /** what the menu and the settings show */
  name: string;
  /** what the agent takes as model id: Claude `ModelOption.value`, Codex `CodexModel.value`, Antigravity `AgyModel.id`, or with `provider` — `ProviderModel.id` */
  model: string;
  /** the text of the prompt file; '' — none or unreadable (the profile then gives the model only) */
  prompt: string;
  /** T-321: how the instructions are delivered (`background` | `both` | `chat`); absent — `background` */
  prompt_mode?: ProfilePromptMode;
  /** T-328: translate Russian letters to English QWERTY layout on outgoing chat messages; absent — false */
  layout_switch?: boolean;
  /** T-328: how outgoing chat messages reach the agent (`text` | `file`); absent — `text` */
  send_mode?: ProfileSendMode;
  /** T-283: which agent the profile runs on (`claude` | `codex` | `antigravity`); absent — `claude` */
  agent?: AgentKind;
  /**
   * the model provider the session goes to (T-134, T-283, `Provider.id`): for Claude Code or Codex (Responses format);
   * absent — the agent's own login
   */
  provider?: string;
  /**
   * the thinking level of a session on the profile: with `provider` — one of the model's own levels, else a level of the
   * profile's agent (`EffortLevel`, `CodexEffort`, `AgyEffort`); absent — the model's default or the board's setting
   */
  level?: ProfileLevel;
}

/** GET /api/profiles and the answer of every change: in the order the person added them. */
export interface ProfilesResponse {
  profiles: ModelProfile[];
  /** the folder of the prompt files (`~/.qed/profiles`): the settings say where to edit them by hand */
  dir: string;
}

/** POST /api/profiles (a new one), PUT /api/profiles/:id (a change of the whole profile). */
export interface ProfileSave {
  name: string;
  model: string;
  prompt: string;
  /** T-321: absent or null — `background` */
  prompt_mode?: ProfilePromptMode | null;
  /** T-328: absent, null or false — off */
  layout_switch?: boolean | null;
  /** T-328: absent or null — `text` */
  send_mode?: ProfileSendMode | null;
  /** T-283: absent or null — `claude` */
  agent?: AgentKind | null;
  /** T-134: absent or null — the agent's own login */
  provider?: string | null;
  /** absent or null — the default (see `ModelProfile.level`) */
  level?: ProfileLevel | null;
}

/**
 * POST /api/sessions/:id/profile — the session goes on with `profile` (null — without any; `model` then — the model of
 * Claude Code to go on with, absent — Claude Code's own). Its Claude Code is closed and started again on the same
 * conversation (`claude --resume`): a system prompt is set only at launch. Taken only while Claude waits for the person
 * (`waiting`, `limit`); otherwise 409 with the reason. Answer: `CreateSessionResponse` — the session starting again.
 */
export interface SessionProfileRequest {
  profile: string | null;
  model?: string;
}

/**
 * POST /api/sessions/:id/style (T-223) — the session goes on in another style of answers: its Claude Code is closed and
 * started again on the same conversation with the style's output style and `--system-prompt-snapshot off` (the style
 * is a part of the system prompt Claude Code records on the first request). Taken when the profile would be
 * (`SessionProfileRequest`); otherwise 409 with the reason. Answer: `CreateSessionResponse`.
 */
export interface SessionStyleRequest {
  style: AnswerStyle;
}

/**
 * `POST /api/sessions/:id/move` (T-200): a chat without a task goes into the project `to` (its main checkout, with
 * `.qed/`), or out of every project (`to: null` — QED's folder of chats without a project). Its journal moves to the
 * new folder's journals and Claude Code goes on with it there (`claude --resume`, the same id, the same tab); an ended
 * chat only moves. The answer comes at once (T-205): a live chat that waits is the new place's already, its Claude Code
 * goes over in the background; one where Claude works, asks or waits for the background work carries `SessionInfo.move`
 * and goes over once Claude waits. Refused for a session of a task (409), one of a Claude Code the server did not start (409).
 */
export interface MoveChatRequest {
  to: string | null;
  /** 0-based position in the destination group (T-324); omitted — appended to the end */
  index?: number;
  /** desired session id order of the destination group after the move (T-324); overrides `index` when present */
  order?: string[];
}

/**
 * `qed model-launch <id> --json` (T-211, hidden): what a one-answer `claude -p` of `qed link` / `qed chat-notes` needs to
 * run on a profile or a model of a provider — the same build a board's session and `qed agent` get (`launchForProfile`).
 * The context module cannot load the server's providers, so it asks the CLI. Apply in this order: remove `unset` from
 * the environment, add `env`, `--model <model>`, `--effort` + `CLAUDE_CODE_EFFORT_LEVEL` = `effort` when not null (a
 * Claude model; a provider's level rides in `env`), `apiKeyHelper` = `key_helper` in `--settings`,
 * `--append-system-prompt-file <prompt_file>`.
 */
export interface ModelLaunch {
  /** the choice: a profile's id or a provider model's `m-…` */
  id: string;
  /** its name in the menus */
  name: string;
  model: string;
  /** the provider's name; null — Claude Code's own login */
  provider: string | null;
  effort: EffortLevel | null;
  env: Record<string, string>;
  unset: string[];
  key_helper: string | null;
  prompt_file: string | null;
}

/** Profile ids: what the server makes (8 of [a-z0-9]) and what a hand edit may leave — a file name either way. */
export const PROFILE_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const PROFILE_NAME_MAX = 60;
/** The longest prompt a profile keeps: the file goes into every request of the session. */
export const PROFILE_PROMPT_MAX = 100_000;
export const PROFILES_MAX = 20;

// ---------- agent roles (T-293, SPEC §«HTTP/WS API» «Роли агентов») -------------------------------------------

/**
 * When a role is called (T-293): `topic` — the work is of its theme («Когда звать»); `architecture` — a rewrite of the
 * architecture by three objective signs (a past decision of QED revised, a bearing wall changed — a shared data format,
 * a protocol, a contract between modules —, a new layer or subsystem from scratch); `stuck` — a dead end the main agent
 * dug through itself first and hands over with the hypotheses checked and refuted.
 */
export const ROLE_TRIGGERS = ['topic', 'architecture', 'stuck'] as const;
export type RoleTrigger = (typeof ROLE_TRIGGERS)[number];
export const isRoleTrigger = (v: unknown): v is RoleTrigger => typeof v === 'string' && (ROLE_TRIGGERS as readonly string[]).includes(v);

/** `auto` — the main agent calls the role without asking (the person agreed in the settings); `ask` — by the person's consent («Тебе: …»). */
export const ROLE_CALLS = ['auto', 'ask'] as const;
export type RoleCall = (typeof ROLE_CALLS)[number];
export const isRoleCall = (v: unknown): v is RoleCall => typeof v === 'string' && (ROLE_CALLS as readonly string[]).includes(v);

/** `edit` — the role changes files; `advice` — only advice: `qed agent --mode read-only` (or tighter `sandbox`), nothing written. */
export const ROLE_ACCESS = ['edit', 'advice'] as const;
export type RoleAccess = (typeof ROLE_ACCESS)[number];
export const isRoleAccess = (v: unknown): v is RoleAccess => typeof v === 'string' && (ROLE_ACCESS as readonly string[]).includes(v);

/** The ready-made roles (`AgentRole.preset`): each one can be switched on and off, re-pointed and edited, never deleted. */
export const ROLE_PRESETS = ['designer', 'architect', 'oracle', 'researcher', 'tester'] as const;
export type RolePreset = (typeof ROLE_PRESETS)[number];
export const isRolePreset = (v: unknown): v is RolePreset => typeof v === 'string' && (ROLE_PRESETS as readonly string[]).includes(v);

/**
 * A role of the agents (T-293): a subagent on a model of its own for a part of the work — the designer of a big UI task
 * on Opus while the main coding goes on Gemini. Kept in `~/.qed/settings.json` (`roles`); the enabled ones go into the
 * context of every board session of the three agents (the start hook for Claude Code, the thread's instructions for
 * Codex and Antigravity) — a role on the same model as the session is left out. `qed agent --role <name>` calls it.
 */
export interface AgentRole {
  /** a ready-made role — its preset's id; one of the person's own — 8 of [a-z0-9] (`PROFILE_ID_RE`) */
  id: string;
  /** the ready-made role this one is (never deleted: DELETE puts it back as it came) */
  preset?: RolePreset;
  /** off — not in any context, `--role` refuses it */
  enabled: boolean;
  /** ≤ ROLE_NAME_MAX: what the badge of the plaque and `--role` say */
  name: string;
  /** where the subagent runs; with `profile` — the profile's own agent */
  agent: AgentKind;
  /** a profile (`ModelProfile.id`, any agent's) — wins over `model`; null — none */
  profile: string | null;
  /** a model of `agent` (Claude Code's value, Codex's, an Antigravity family); null — the agent's default */
  model: string | null;
  /** the QED provider of `model` (Claude Code's or Codex's); null — the agent's own list */
  provider: string | null;
  /** the thinking level over the profile's and the model's; null — theirs */
  effort: ProfileLevel | null;
  trigger: RoleTrigger;
  call: RoleCall;
  access: RoleAccess;
  /** the role is skipped while its agent's limit is used at this % or more (5 hours or the week); null — no threshold */
  quota: number | null;
  /** «Когда звать», «Когда НЕ звать», «Что передать роли»: each ≤ ROLE_RULE_MAX, plain words */
  when: string;
  not: string;
  handoff: string;
}

export const ROLE_NAME_MAX = 40;
export const ROLE_RULE_MAX = 400;
/** The person's own roles at most (the ready-made ones do not count). */
export const ROLES_OWN_MAX = 12;
/** The quota threshold, %: below this it would skip the role nearly always. */
export const ROLE_QUOTA_MIN = 50;
export const ROLE_QUOTA_MAX = 100;

/** POST /api/roles (one of the person's own), PUT /api/roles/:id (the whole role; `preset` and `id` stay as they are). */
export type RoleSave = Omit<AgentRole, 'id' | 'preset'>;

/** GET /api/roles and the answer of every change: the ready-made ones first (`ROLE_PRESETS` order), then the person's own. */
export interface RolesResponse {
  roles: AgentRole[];
  /** the journal of the calls (`~/.qed/roles-log.jsonl`): the settings say where to read it */
  log: string;
}

/** POST /api/roles/rules: a short description of the role and 1–2 examples of the person → the three fields. */
export interface RoleRulesRequest {
  name: string;
  /** what the role is for, the person's words (≤ ROLE_RULE_MAX) */
  about: string;
  /** 1–2 tasks where the role is wanted (or not), the person's words */
  examples: string[];
  trigger: RoleTrigger;
}

/** The answer of the board's background model: three fields without vague words. */
export interface RoleRulesResponse {
  when: string;
  not: string;
  handoff: string;
  /** who wrote them («Claude Code · opus», «Codex», …) */
  by: string;
}

/** The end of a role's call in the journal: `skipped` — refused before a start (off, same model, quota, agent missing). */
export type RoleCallStatus = 'done' | 'failed' | 'stopped' | 'interrupted' | 'skipped';

/** One line of `~/.qed/roles-log.jsonl` (T-293): what a check of the roles' quality on real tasks reads. */
export interface RoleCallEntry {
  /** ISO time the call started (a skipped one — when it was refused) */
  at: string;
  /** the project's folder; '' — none known */
  project: string;
  /** the task of the parent session; null — a chat */
  task: string | null;
  /** its title when it was read (`taskRef` of the journal's rows) */
  task_title?: string;
  /** the parent session */
  session: string;
  /** the subagent's conversation; absent — skipped */
  child?: string;
  role: string;
  role_name: string;
  agent: AgentKind;
  /** the model or profile it ran on, as the plaque names it */
  model: string;
  /** `plan` for advice, else `edit` */
  mode: 'plan' | 'edit';
  /** the description of the call (`--desc`), else the start of the task */
  reason: string;
  status: RoleCallStatus;
  duration_ms: number;
  /** the start of the answer (≤ 300) or why it failed or was skipped */
  result: string;
}

/** GET /api/roles/log: the latest entries, newest first (at most ROLE_LOG_SHOWN). */
export interface RoleLogResponse {
  entries: RoleCallEntry[];
  file: string;
}
export const ROLE_LOG_SHOWN = 30;

// ---------- model providers: other services' models in Claude Code sessions (T-134) -------------------------------

/**
 * Formats of a service's API. Claude Code speaks `anthropic` only: a session goes to such a service directly; to one of
 * `openai-chat` / `openai-responses` — through the translator of the server (T-139, `/llm/<provider>`), so such a
 * session needs the board's server running.
 */
export const PROVIDER_FORMATS = ['anthropic', 'openai-chat', 'openai-responses'] as const;
export type ProviderFormat = (typeof PROVIDER_FORMATS)[number];
export const isProviderFormat = (v: unknown): v is ProviderFormat => typeof v === 'string' && (PROVIDER_FORMATS as readonly string[]).includes(v);

/**
 * Known services the translator cannot take yet (T-139): GigaChat — its key is traded for a token of 30 minutes, and its
 * tool calls are of the old `functions` kind.
 */
export const BRIDGE_UNFIT_SERVICES: readonly string[] = ['gigachat'];

/** A session can start on the provider's format: Anthropic's directly, OpenAI's through the translator — not for a service it cannot take. */
export const sessionFormatReady = (p: Pick<Provider, 'format' | 'service'>): boolean =>
  p.format === 'anthropic' || (p.format !== null && !(p.service !== null && BRIDGE_UNFIT_SERVICES.includes(p.service)));

/**
 * Thinking levels of a model, shallow → deep. A model has its own subset (`ProviderModel.levels`): DeepSeek V4.1 Flash
 * `off/low/high/max`, GPT-5.5 `off/low/medium/high/xhigh`. `low`…`max` reach the service as Claude Code's effort
 * (`CLAUDE_CODE_EFFORT_LEVEL` → `output_config.effort`); `off` and `minimal` — as fields of the body
 * (`CLAUDE_CODE_EXTRA_BODY`), or as the known service takes them.
 */
export const THINK_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ThinkLevel = (typeof THINK_LEVELS)[number];
export const isThinkLevel = (v: unknown): v is ThinkLevel => typeof v === 'string' && (THINK_LEVELS as readonly string[]).includes(v);

/** The currencies of the services' prices. */
export const PRICE_CURRENCIES = ['USD', 'RUB', 'CNY'] as const;
export type PriceCurrency = (typeof PRICE_CURRENCIES)[number];
export const isPriceCurrency = (v: unknown): v is PriceCurrency => typeof v === 'string' && (PRICE_CURRENCIES as readonly string[]).includes(v);

/** The fields of a model the settings show and the person may set by hand. */
export const MODEL_FIELDS = ['name', 'context', 'output', 'price', 'levels', 'default_level'] as const;
export type ModelField = (typeof MODEL_FIELDS)[number];

/**
 * Where a field of a model came from — the three levels of T-133: `service` — the built-in description of a known
 * service (level 1); `list` — the service's own model list, `models.dev` — the open catalog by the model's name
 * (level 2); `docs` — the documentation parsed by Claude (level 3, not confirmed until «Проверить»); `manual` — by hand.
 */
export type FieldSource = 'service' | 'list' | 'models.dev' | 'docs' | 'manual';

/** Prices for 1M tokens in the provider's currency; null — not known. */
export interface ModelPrice {
  input: number | null;
  output: number | null;
  /** input read from the cache */
  cache_read: number | null;
  /** input written into the cache (where the service takes extra for it) */
  cache_write: number | null;
}

/** The last check of a model («Проверить» on it): a short request per level, then two same long ones for the cache. */
export interface ModelCheck {
  /** ISO time */
  at: string;
  /** the model answered */
  ok: boolean;
  /** why not, in words */
  error?: string;
  /** the levels tried (the lowest, the highest, `off` when the model has it): answered or not */
  levels: { level: ThinkLevel; ok: boolean; error?: string }[];
  /**
   * the cache: `read` of `total` input tokens of the second same request came from the cache; `read` 0 — the cache did
   * not work; absent — not checked (the model did not answer)
   */
  cache?: { read: number; total: number };
}

/**
 * A model of a provider the person added: what the session's Claude Code gets (`--model`, the window, the output, the
 * level) and what QED counts the money by. Any field set by hand is listed in `edited`: «Проверить» keeps it.
 */
export interface ProviderModel {
  /** what goes as `model` to the service: `deepseek/deepseek-v4.1-flash-1017` */
  id: string;
  /** what the menus show: «DeepSeek V4.1 Flash» */
  name: string;
  /** the context window in tokens; null — not known (Claude Code then takes 200K) */
  context: number | null;
  /** the longest answer in tokens; null — not known (Claude Code then asks 32 000) */
  output: number | null;
  price: ModelPrice;
  /** the model's own thinking levels, shallow → deep; [] — none known (the session goes without a level) */
  levels: ThinkLevel[];
  /** the level a session on it takes while its profile names none */
  default_level: ThinkLevel | null;
  /**
   * the levels the service gave (its list, the known service, models.dev, the documentation) while `levels` are set by
   * hand (T-146): the model form offers only these; [] — the service gave none (the person names them). Kept only with
   * `levels` in `edited`; absent then — not known (set by hand before T-146). See `foundLevels`.
   */
  found_levels?: ThinkLevel[];
  /** where each known field came from */
  sources: Partial<Record<ModelField, FieldSource>>;
  /** the fields set by hand */
  edited: ModelField[];
  check?: ModelCheck;
  /**
   * the suppliers of an aggregator that serve it (T-141, `hasEndpoints`): sessions and checks send them as OpenRouter's
   * `provider.order` / `allow_fallbacks`, over the provider's own «Свои параметры запроса»; absent — the service chooses
   */
  route?: ProviderRoute;
}

/**
 * The levels the service gave a model (T-146): its `levels` while they are not set by hand, else `found_levels`;
 * [] — the service gave none; null — not known (set by hand before `found_levels` existed).
 */
export function foundLevels(m: Pick<ProviderModel, 'levels' | 'edited' | 'found_levels'>): ThinkLevel[] | null {
  if (!m.edited.includes('levels')) return [...m.levels];
  return m.found_levels ? [...m.found_levels] : null;
}

/**
 * The levels a person may turn on for a model (T-146), shallow → deep: the service's and those it already has (one set
 * by hand before stays until it is turned off); the service gave none or they are not known — the whole scale.
 */
export function choosableLevels(found: readonly ThinkLevel[] | null, on: readonly ThinkLevel[]): ThinkLevel[] {
  if (!found?.length) return [...THINK_LEVELS];
  const have = new Set<ThinkLevel>([...found, ...on]);
  return THINK_LEVELS.filter((l) => have.has(l));
}

/**
 * Which suppliers of an aggregator serve a model (T-141): the endpoints' tags in the order to try (`wafer/mxfp4`,
 * `deepinfra/fp8`; a bare slug `wafer` takes every endpoint of that supplier — checked on OpenRouter 31.10.2026, both go
 * in `order` and `only`); `fallbacks` — when none of them answers, the service may give the request to any other.
 */
export interface ProviderRoute {
  order: string[];
  fallbacks: boolean;
}

/** The most suppliers a model's route names. */
export const PROVIDER_ROUTE_MAX = 20;
/** A supplier's tag as OpenRouter writes it: `wafer`, `wafer/mxfp4`, `deepinfra/fp8/flex`, `google-vertex/us-east5`. */
export const ROUTE_TAG_RE = /^[a-z0-9][a-z0-9._-]{0,59}(?:\/[a-z0-9][a-z0-9._-]{0,59}){0,3}$/i;

/**
 * Known services whose models have suppliers to choose from (T-141, `GET /api/providers/:id/endpoints`): OpenRouter
 * lists each model's endpoints with their prices, quantization, window and uptime.
 */
export const ENDPOINT_SERVICES: readonly string[] = ['openrouter'];
export const hasEndpoints = (p: Pick<Provider, 'service'>): boolean => !!p.service && ENDPOINT_SERVICES.includes(p.service);

/** A supplier of a model (an endpoint of OpenRouter), as the window «Поставщики» shows it. */
export interface ProviderEndpoint {
  /** what `provider.order` takes: `wafer/mxfp4` */
  tag: string;
  /** the supplier as the service names it: «Wafer» */
  name: string;
  /** `fp8`, `mxfp4`, `bf16`; null — not told */
  quantization: string | null;
  context: number | null;
  output: number | null;
  /** for 1M tokens, in dollars */
  price: ModelPrice;
  /** answered requests over the last 30 minutes, %; null — not known */
  uptime: number | null;
  /** the service marks it as failing now */
  down: boolean;
  /** takes tool calls: Claude Code works only on such a supplier */
  tools: boolean;
  /** takes the thinking levels */
  reasoning: boolean;
  /** keeps the cache by itself */
  cache: boolean;
}

/** GET /api/providers/:id/endpoints?model=<id> — the model's suppliers, cheapest first. */
export interface ProviderEndpointsResponse {
  model: string;
  endpoints: ProviderEndpoint[];
  /** ISO */
  fetched_at: string;
}

/**
 * Known services that expose subscription usage limits via a dedicated endpoint (T-371, `GET /api/providers/:id/usage`):
 * OpenCode Go (`GET /inference/go/v1/usage` — rolling 5h, weekly, monthly).
 */
export const USAGE_SERVICES: readonly string[] = ['opencode-go'];
export const hasUsage = (p: Pick<Provider, 'service'>): boolean => !!p.service && USAGE_SERVICES.includes(p.service);

/**
 * Known services that mandate a session marker on every inference request (T-371, OpenCode Go `x-opencode-session`).
 * The UI renders the sticky switch locked on, and the server always enforces the header.
 */
export const REQUIRED_STICKY_SERVICES: readonly string[] = ['opencode-go'];
export const hasRequiredSticky = (p: Pick<Provider, 'service'>): boolean => !!p.service && REQUIRED_STICKY_SERVICES.includes(p.service);

/** Subscription usage window of a provider (OpenCode Go: rolling 5-hour, weekly, monthly). */
export type ProviderUsageWindowKind = 'five_hour' | 'weekly' | 'monthly';

export interface ProviderUsageWindow {
  kind: ProviderUsageWindowKind;
  status: 'ok' | 'rate-limited';
  /** used share of the window, % (0…100) */
  used: number;
  /** ISO time the window resets, or null when absent */
  resets_at: string | null;
}

/** GET /api/providers/:id/usage — live subscription limits of a provider (`hasUsage`). */
export interface ProviderUsageResponse {
  windows: ProviderUsageWindow[];
  /** ISO */
  fetched_at: string;
}

/**
 * A model of a provider is a choice of the chat's model menu by itself (T-141): a profile without instructions nobody
 * made. Its id — the provider's and a hash of the model's (`m-<provider>-<8 hex>`, FNV-1a) — is a profile id, so a
 * session keeps it across restarts and resumes as it keeps a profile's.
 */
export function providerModelProfileId(provider: string, model: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < model.length; i++) {
    h ^= model.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `m-${provider}-${h.toString(16).padStart(8, '0')}`;
}

/** The models the chat may go to without a profile: of each provider a session can start on (`sessionFormatReady`, a key). */
export function providerModelProfiles(providers: readonly Provider[]): ModelProfile[] {
  const out: ModelProfile[] = [];
  for (const p of providers) {
    if (!sessionFormatReady(p) || !p.key_hint) continue;
    for (const m of p.models) {
      const id = providerModelProfileId(p.id, m.id);
      if (PROFILE_ID_RE.test(id)) out.push({ id, name: m.name, model: m.id, prompt: '', provider: p.id });
    }
  }
  return out;
}

/**
 * Token pool rotation modes for a model provider (T-417):
 * - `failover`: keep one active key until rate-limit/quota/auth failure, then switch to the next healthy key;
 * - `session`: pin each chat/subagent session to the least-loaded healthy key (preserves prompt cache), failover on error;
 * - `round-robin`: advance to the next healthy key on every request (breaks per-key prompt cache).
 */
export const POOL_MODES = ['failover', 'session', 'round-robin'] as const;
export type PoolMode = (typeof POOL_MODES)[number];
export const isPoolMode = (v: unknown): v is PoolMode => typeof v === 'string' && (POOL_MODES as readonly string[]).includes(v);

/** Metadata of one API key in a provider's pool (stored in `~/.qed/settings.json`; secrets stay in KeyStore). */
export interface ProviderKeyMeta {
  /** Stable id: `default` for a legacy key or 8 hex chars `[a-z0-9-]{1,20}` */
  id: string;
  /** Optional human label («Основной», «Рабочий», …), ≤ 40 chars */
  label: string;
  /** Masked tail (`sk-or-v1-…a1b2`) */
  hint: string;
  /** Manual on/off switch (disabled keys are skipped without deleting secrets) */
  enabled: boolean;
  /** ISO time added */
  added_at: string;
  /** True when the secret lives at the legacy Credential Manager target `qed:provider:<providerId>` */
  legacy?: true;
}

/** Rotation configuration of a provider's key pool (stored in `~/.qed/settings.json`). */
export interface ProviderPoolConfig {
  mode: PoolMode;
  /** For `failover`: false (default) stays on the new active key; true returns to the first healthy key in order after cooldown */
  return_to_primary: boolean;
  /** For `round-robin` and `session`: automatically retry on the next healthy key upon key/quota error (default true) */
  fallback_on_error: boolean;
  /** Optional custom cooldown in minutes after 429 when upstream gives no Retry-After (1..1440; null/absent = adaptive backoff) */
  cooldown_minutes?: number | null;
}

export const DEFAULT_POOL_CONFIG: ProviderPoolConfig = {
  mode: 'failover',
  return_to_primary: false,
  fallback_on_error: true,
};

/** Live runtime status of a key in `TokenPoolManager` (in-memory only, never written to settings.json). */
export type ProviderKeyStatus = 'active' | 'ready' | 'cooldown' | 'exhausted' | 'invalid' | 'disabled';

export interface ProviderKeyRuntime {
  id: string;
  status: ProviderKeyStatus;
  /** ISO time cooldown/exhaustion ends, or null */
  cooldown_until: string | null;
  /** Last scrubbed error text, or null */
  last_error: string | null;
  last_error_status: number | null;
  last_used_at: string | null;
  requests: number;
  errors: number;
  in_flight: number;
  /** Number of active sessions pinned to this key (in `session` mode) */
  sessions?: number;
  /** Live subscription usage windows for this key (OpenCode Go) */
  usage?: ProviderUsageWindow[];
  /** Remaining balance in USD if reported by key check (OpenRouter) */
  remaining_usd?: number | null;
}

export interface ProviderPoolEvent {
  at: string;
  kind: 'switch' | 'cooldown' | 'exhausted' | 'invalid' | 'recovered' | 'all_blocked';
  from_key?: string;
  to_key?: string;
  status?: number;
  reason: string;
}

/** Live runtime state of one provider's key pool (`GET /api/providers/:id/keys/status`). */
export interface ProviderPoolSnapshot {
  provider: string;
  active_key: string | null;
  keys: ProviderKeyRuntime[];
  events: ProviderPoolEvent[];
}

export const PROVIDER_KEYS_MAX = 100;
export const PROVIDER_KEY_LABEL_MAX = 40;
export const POOL_EVENTS_MAX = 50;

/**
 * Effective key list for any provider (T-417): explicit `p.keys` when present, else a synthesized single legacy entry
 * from `p.key_hint` so pre-pool providers work seamlessly without migrating `settings.json` on startup.
 */
export function effectiveKeys(p: Pick<Provider, 'key_hint' | 'keys' | 'checked_at'>): ProviderKeyMeta[] {
  if (p.keys && p.keys.length > 0) return p.keys;
  if (p.key_hint) {
    return [{ id: 'default', label: '', hint: p.key_hint, enabled: true, added_at: p.checked_at ?? '', legacy: true }];
  }
  return [];
}

/** Effective pool configuration with defaults applied. */
export function effectivePool(p: Pick<Provider, 'pool'>): ProviderPoolConfig {
  const c = p.pool;
  const mins = typeof c?.cooldown_minutes === 'number' && Number.isInteger(c.cooldown_minutes) && c.cooldown_minutes >= 1 && c.cooldown_minutes <= 1440 ? c.cooldown_minutes : null;
  return {
    mode: c?.mode && isPoolMode(c.mode) ? c.mode : DEFAULT_POOL_CONFIG.mode,
    return_to_primary: c?.return_to_primary === true,
    fallback_on_error: c?.fallback_on_error !== false,
    ...(mins !== null ? { cooldown_minutes: mins } : {}),
  };
}

/** Derives backwards-compatible `Provider.key_hint` from the first enabled key in the pool (or null when none enabled). */
export function syncKeyHint(keys: readonly ProviderKeyMeta[]): string | null {
  return keys.find((k) => k.enabled)?.hint ?? null;
}

/** KeyStore slot identifier: legacy key stays `<providerId>`, pool keys use `<providerId>:<keyId>`. */
export function keyStoreSlot(providerId: string, key: Pick<ProviderKeyMeta, 'id' | 'legacy'>): string {
  return key.legacy ? providerId : `${providerId}:${key.id}`;
}

/**
 * A model provider (T-134, D-2026-10-31-T133): the person gives the address and the key only; the rest comes from the
 * three levels — a known service by its address, the requests of the check, the documentation parsed by Claude. Kept in
 * `~/.qed/settings.json` (`providers`), the keys — in the Windows Credential Manager, never in a file.
 */
export interface Provider {
  /** 8 of [a-z0-9]: the prefix of its keys in the Credential Manager (`qed:provider:<id>[:<kid>]`) */
  id: string;
  /** what the settings and the menus show: the service's name, else the host */
  name: string;
  /**
   * the address Claude Code takes (`ANTHROPIC_BASE_URL`, without `/v1/messages`); for the OpenAI formats — the root of
   * their API (`https://api.openai.com/v1`), where the translator of the server sends the session's requests
   */
  base_url: string;
  /** the known service it was recognized as (`ServiceInfo.id` of the server); null — not known */
  service: string | null;
  /** null — the check found none of the three */
  format: ProviderFormat | null;
  /** the key as the board may see it: `sk-or-v1-…a1b2`; derived from the first enabled pool key; null — no active key */
  key_hint: string | null;
  /** Pool of API keys in priority order (T-417); absent on legacy single-key providers */
  keys?: ProviderKeyMeta[];
  /** Key rotation settings (T-417); absent → `DEFAULT_POOL_CONFIG` */
  pool?: ProviderPoolConfig;
  currency: PriceCurrency;
  /** require the shared network proxy for this provider, even when the global route permits a direct fallback */
  proxy: boolean;
  /** «держать сессию у одного поставщика»: the session's id in each request, so the service keeps it where its cache is */
  sticky: boolean;
  /**
   * «строгий режим»: Claude Code sends no experimental fields (`context_management`, beta headers) — for a service that
   * refuses unknown fields
   */
  strict: boolean;
  /** «Свои параметры запроса»: merged into the body of every request of the session (`CLAUDE_CODE_EXTRA_BODY`) */
  body: Record<string, unknown>;
  /** headers of every request of the session (`ANTHROPIC_CUSTOM_HEADERS`) */
  headers: Record<string, string>;
  models: ProviderModel[];
  /** what the levels 1–2 could not get, in words («цены», «уровни размышлений»): «Не получилось достать: …» and «Разобрать документацию» */
  missing: string[];
  /** facts of the service for the person, a line each: «скидки за кэш нет», «модель надо включить в консоли» */
  notes: string[];
  /** the last check of the connection: ISO time; null — never */
  checked_at: string | null;
  /** the last check of the connection failed: why, in words */
  error?: string;
  /** «Пояснить нейронке» (T-143): what the neural network set and the person has not kept yet */
  pending?: ProviderPending;
}

/**
 * What «Пояснить нейронке» (T-143) set on a provider: the provider works with it at once (the person looks at it in the
 * same rows and may change any field); «Сохранить» drops this mark, «Вернуть как было» puts `before` back — null: the
 * network made the provider, it goes with its key.
 */
export interface ProviderPending {
  /** ISO */
  at: string;
  /** what it set and what QED's own requests found, a line each */
  lines: string[];
  /** what the person must do themselves, a line each — shown first, under «Тебе» (T-182); absent — nothing */
  todo?: string[];
  /** the provider before the first run not kept yet; null — there was none */
  before: Omit<Provider, 'pending'> | null;
}

/** POST /api/providers/:id/pending — `keep` true: «Сохранить»; false: «Вернуть как было». */
export interface ProviderPendingSettle {
  keep: boolean;
}

/**
 * «Пояснить нейронке» (T-143): the person's own words — the service, the models, the suppliers, anything; `claude -p` with
 * the model and the effort of the main chats, WebSearch and WebFetch finds the rest and sets it on the provider, then QED
 * checks the address, the key, the models and the suppliers by its own requests. Runs on the server: the settings may
 * close, the end comes as a notification.
 */
export interface AiSetupRequest {
  text: string;
  /** the open provider the words are about; absent — the network picks one of the list or makes a new one */
  provider?: string;
  /** the key of a new provider (or a new key of the one it picks) */
  key?: string;
  /** require the shared network proxy for this new provider */
  proxy?: boolean;
}

export interface AiSetup {
  id: string;
  /** the person's words */
  text: string;
  state: 'running' | 'done' | 'failed' | 'stopped';
  /** ISO */
  started: string;
  finished?: string;
  /** what it set or why not, a line each */
  lines: string[];
  /** the provider it was asked about while running; the one it set when done; null — a new one, not made yet */
  provider: string | null;
}

/** GET /api/providers/ai: the runs since the server started, the newest last. */
export interface AiSetupsResponse {
  setups: AiSetup[];
}

/** The longest words of «Пояснить нейронке». */
export const AI_SETUP_TEXT_MAX = 4_000;

/** A model of the service's list, as «Добавить модель» offers it: what is known before it is added. */
export interface CatalogModel {
  id: string;
  name: string;
  context: number | null;
  output: number | null;
  price: ModelPrice;
  levels: ThinkLevel[];
}

/** GET /api/providers */
export interface ProvidersResponse {
  providers: Provider[];
  /** the active network proxy, one line without the password; null — none set */
  proxy: string | null;
  /** live runtime state of each provider's token pool (T-417) */
  runtime?: Record<string, ProviderPoolSnapshot>;
}

/** POST /api/providers — «Подключить»: the address and the key; the server finds the rest (levels 1–2). */
export interface ProviderConnect {
  base_url: string;
  key: string;
  /** require the shared network proxy */
  proxy?: boolean;
}

/** What «Подключить» and «Проверить» found, a line each, for the person: «формат Anthropic», «452 модели», «цены — из списка сервиса». */
export interface ProviderReport {
  provider: Provider;
  lines: string[];
}

/** PATCH /api/providers/:id — the fields to change; `key` — a new key (kept in the Credential Manager, never echoed). */
export interface ProviderPatch {
  name?: string;
  base_url?: string;
  format?: ProviderFormat;
  key?: string;
  currency?: PriceCurrency;
  proxy?: boolean;
  sticky?: boolean;
  strict?: boolean;
  body?: Record<string, unknown>;
  headers?: Record<string, string>;
  pool?: Partial<ProviderPoolConfig>;
}

/** POST /api/providers/:id/keys — add one or many keys (single items or multiline `bulk` text). */
export interface ProviderKeyAddItem {
  key: string;
  label?: string;
}

export interface ProviderKeysAddRequest {
  keys?: ProviderKeyAddItem[];
  bulk?: string;
}

export interface ProviderKeysAddResponse {
  provider: Provider;
  added: number;
  skipped_duplicates: number;
  errors: string[];
  runtime?: ProviderPoolSnapshot;
}

/** PATCH /api/providers/:id/keys — edit one key (label, enabled, secret, make active) or reorder the pool. */
export interface ProviderKeysPatchRequest {
  id?: string;
  label?: string;
  enabled?: boolean;
  key?: string;
  /** Make this key the current active key immediately (failover mode). */
  active?: boolean;
  /** Reorder keys by id list. */
  order?: string[];
}

/** POST /api/providers/:id/keys/check — test one key or all enabled keys in the pool. */
export interface ProviderKeysCheckRequest {
  key?: string;
}

export interface ProviderKeyCheckResult {
  id: string;
  ok: boolean;
  status: ProviderKeyStatus;
  message: string;
  usage?: ProviderUsageWindow[];
  remaining_usd?: number | null;
}

export interface ProviderKeysCheckResponse {
  provider: Provider;
  results: ProviderKeyCheckResult[];
  runtime: ProviderPoolSnapshot;
}

/** POST /api/providers/:id/keys/reset — clear cooldown/exhausted/invalid state for one key or the whole pool. */
export interface ProviderKeysResetRequest {
  key?: string;
}

export interface ProviderKeysResetResponse {
  runtime: ProviderPoolSnapshot;
}

/** GET /api/providers/:id/catalog — the service's models for «Добавить модель». */
export interface ProviderCatalogResponse {
  models: CatalogModel[];
  /** ISO time the list was read */
  fetched_at: string;
  /** where the fields came from, in words: «список сервиса», «список сервиса и models.dev» */
  source: string;
}

/**
 * POST /api/providers/:id/models — a model added (its fields from the service's list, models.dev, the known service;
 * `set` — ones given by hand at once); PATCH — fields set by hand (`set`) or given back to the levels (`reset`);
 * DELETE ?model=<id> — removed. Answer: `Provider`.
 */
export interface ProviderModelEdit {
  model: string;
  set?: Partial<Pick<ProviderModel, ModelField>>;
  reset?: ModelField[];
  /**
   * PATCH: the model's suppliers (T-141); null — the service chooses again. The window, the output and the prices of the
   * model follow the first supplier (not the fields set by hand); null gives them back to the list.
   */
  route?: ProviderRoute | null;
}

/**
 * POST /api/providers/:id/check — `model` absent: the connection (format, the list, the fields of the added models,
 * hand-set ones kept); given — that model (levels, cache: a few short requests and two long ones, fractions of a cent).
 * Answer: `ProviderReport`.
 */
export interface ProviderCheckRequest {
  model?: string;
}

/**
 * «Разобрать документацию» (level 3): `claude -p` with WebSearch and WebFetch finds the service's documentation and
 * fills what the levels 1–2 did not get; fields it filled carry the source `docs` until «Проверить» confirms them, and
 * a checked description is kept as a known service (`~/.qed/services/<host>.json`). POST /api/providers/:id/docs → 202
 * `DocsJob`; GET → `DocsJob` (the board asks every few seconds while `running`; 404 — none run since the server
 * started); DELETE → the job stopped.
 */
export interface DocsJob {
  provider: string;
  state: 'running' | 'done' | 'failed' | 'stopped';
  /** ISO */
  started: string;
  finished?: string;
  /** what it filled or why it failed, a line each */
  lines: string[];
}

/** The longest «Свои параметры запроса» (JSON of the body and of the headers, each). */
export const PROVIDER_EXTRA_MAX = 8_000;
export const PROVIDERS_MAX = 20;
export const PROVIDER_MODELS_MAX = 50;
export const PROVIDER_NAME_MAX = 60;

/**
 * The tokens of a conversation per model, as the journal of the session tells them (`message.usage` of each answer):
 * what the money of a session on a provider is counted from — Claude Code counts a model it does not know at Claude's
 * prices (~100× more).
 */
export interface TokenCount {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  /** answers */
  requests: number;
}
export type ChatUsage = Record<string, TokenCount>;

/**
 * The money of `usage` at the prices of `models` (T-134): the tokens of a model the provider has — by its prices; of a
 * model of another name that is not Claude's (a service answers with its own name of the model: `deepseek-v4-flash` for
 * `deepseek/deepseek-v4.1-flash`) — by the prices of `fallback`; Claude's own (`claude-…`, `<synthetic>`) — none: they go by
 * the subscription. `amount` null — some tokens have no price known; `cached` — the share of the input read from the cache.
 */
export function usageMoney(usage: ChatUsage, models: readonly ProviderModel[], fallback?: string): { amount: number | null; cached: number | null; tokens: number } {
  let amount = 0;
  let priced = true;
  let input = 0;
  let read = 0;
  let tokens = 0;
  const per = (n: number, price: number | null) => (n ? (price == null ? null : (n * price) / 1_000_000) : 0);
  for (const [name, t] of Object.entries(usage)) {
    if (/^claude-|^<synthetic>$/.test(name)) continue;
    const m = models.find((x) => x.id === name) ?? models.find((x) => x.id === fallback);
    tokens += t.input + t.output + t.cache_read + t.cache_write;
    input += t.input + t.cache_read + t.cache_write;
    read += t.cache_read;
    if (!m) {
      priced = false;
      continue;
    }
    // a service that takes no extra for the write counts it as the input
    const parts = [per(t.input, m.price.input), per(t.output, m.price.output), per(t.cache_read, m.price.cache_read ?? m.price.input), per(t.cache_write, m.price.cache_write ?? m.price.input)];
    for (const p of parts) {
      if (p == null) priced = false;
      else amount += p;
    }
  }
  return { amount: priced ? amount : null, cached: input ? read / input : null, tokens };
}

// ---------- voice input of the chat (T-105) -------------------------------------------

/**
 * The kinds of proxy the server uses for providers and voice: `http` — CONNECT over plain TCP, `https` — CONNECT over TLS
 * to the proxy, `socks4` — SOCKS4 (the address resolved on the PC), `socks5` — SOCKS5 (the name resolved by the proxy).
 */
export const PROXY_KINDS = ['http', 'https', 'socks4', 'socks5'] as const;
export type ProxyKind = (typeof PROXY_KINDS)[number];
export const isProxyKind = (v: unknown): v is ProxyKind => typeof v === 'string' && (PROXY_KINDS as readonly string[]).includes(v);

/** Only prefer-proxy permits a direct retry when the tunnel cannot open. */
export const NETWORK_MODES = ['direct', 'prefer-proxy', 'strict-proxy'] as const;
export type NetworkMode = (typeof NETWORK_MODES)[number];
export const isNetworkMode = (v: unknown): v is NetworkMode => typeof v === 'string' && (NETWORK_MODES as readonly string[]).includes(v);

/** Whether one route governs every connection (`shared`) or each agent chooses directly vs proxy (`split`). */
export const NETWORK_SCOPES = ['shared', 'split'] as const;
export type NetworkScope = (typeof NETWORK_SCOPES)[number];
export const isNetworkScope = (v: unknown): v is NetworkScope => typeof v === 'string' && (NETWORK_SCOPES as readonly string[]).includes(v);

/** Per-agent route in split mode: directly (no QED proxy) or through the configured QED proxy. */
export const NETWORK_AGENT_MODES = ['direct', 'proxy'] as const;
export type NetworkAgentMode = (typeof NETWORK_AGENT_MODES)[number];
export const isNetworkAgentMode = (v: unknown): v is NetworkAgentMode => typeof v === 'string' && (NETWORK_AGENT_MODES as readonly string[]).includes(v);

/** Per-agent routing table used when `network_scope` is `'split'`. */
export type NetworkAgents = Record<AgentKind, NetworkAgentMode>;

/** A proxy as the board may see it: never the password. `kind` null — the line did not say it; the check finds it. */
export interface ProxyView {
  kind: ProxyKind | null;
  host: string;
  port: number;
  /** a login (and maybe a password) goes with it */
  login: boolean;
}

export const LOCAL_IDLE_MINUTES = [0, 5, 15, 30, -1] as const;
export type LocalSelection = {
  model: string | null;
  device: string | null;
  language: string | null;
  idle: typeof LOCAL_IDLE_MINUTES[number];
};
export interface LocalVoiceStatus {
  recommended: string;
  selection: LocalSelection;
  installed: boolean;
  models: { id: string; name: string; languages: string[] }[];
  devices: { id: string; name: string }[];
  device?: string;
  loaded: boolean;
  shared: boolean;
  legacy: boolean;
  paused: boolean;
  verbaConnected: boolean;
  verbaModel?: string;
  verbaDevice?: string;
  checkMs?: number;
}
export type LocalVoiceAction =
  | { op: 'install' | 'check' | 'continue' }
  | { op: 'select'; selection: LocalSelection };

/**
 * Who turns the recording into words (`voice.engine` of `~/.qed/settings.json`, absent — `openrouter`):
 * `openrouter` — OpenRouter's speech to text by the person's key (T-105);
 * `openai` — an OpenAI-compatible audio/transcriptions URL, including local Whisper;
 * `codex` — experimental ChatGPT's dictation (`chatgpt.com/backend-api/transcribe`) by the login of Codex (`~/.codex/auth.json`),
 * the mechanism of codex-asr (T-169): no key, no model to choose.
 */
export const VOICE_ENGINES = ['openrouter', 'openai', 'codex', 'local'] as const;
export type VoiceEngine = (typeof VOICE_ENGINES)[number];
export const isVoiceEngine = (v: unknown): v is VoiceEngine => typeof v === 'string' && (VOICE_ENGINES as readonly string[]).includes(v);

/**
 * The login of Codex as the voice input reads it from `auth.json`: `ready` — a ChatGPT login with its token (a lapsed
 * token is renewed by Codex itself on the next recording); `none` — no login (no file, no token);
 * `api-key` — Codex logged in with an API key: dictation needs a ChatGPT login.
 */
export type VoiceCodexLogin = 'ready' | 'none' | 'api-key';

export interface VoiceCodex {
  login: VoiceCodexLogin;
  /** the ChatGPT plan as the token names it (`plus`, `pro`…); '' — not told */
  plan: string;
  /** the account's e-mail as the token tells it; '' — not told */
  email: string;
}

/**
 * GET /api/voice — the voice input's settings (`network`, `openrouter` and `voice` of `~/.qed/settings.json`). `key` — the OpenRouter
 * key masked (`sk-or-v1-…a1b2`), null — none: the microphone then asks for one. `model` — the chosen model, null — the
 * server's `default_model`. `proxy` — the configured proxy without credentials. `engine` — who recognizes (T-169); `codex` — the
 * login of Codex, read at this request (the microphone of the `codex` engine needs `ready`). `hotkey` (T-346) — canonical chat
 * recording shortcut (`Alt+KeyQ`, `Ctrl+Shift+Space`, …), null when explicitly disabled, absent on older servers.
 */
export interface VoiceStatus {
  /** Pinned at microphone press. Local recordings always use their own HTTP route. */
  voice_target?: string;
  local?: LocalSelection;
  network_mode?: NetworkMode;
  network_scope?: NetworkScope;
  network_agents?: NetworkAgents;
  /** The full transcription URL. The key is never returned, even partially. */
  openai?: { url: string; model: string; has_key: boolean };
  key: string | null;
  model: string | null;
  default_model: string;
  proxy: ProxyView | null;
  engine: VoiceEngine;
  codex: VoiceCodex;
  /** Chat voice recording shortcut (`Alt+KeyQ`, …); null when disabled; absent on servers older than T-346. */
  hotkey?: string | null;
  /** Chunked voice dictation settings (T-359); absent on servers older than T-359. */
  chunking?: VoiceChunking;
  /**
   * Opaque destination fingerprint confirming chunked dictation is allowed right now (engine, model/account, route).
   * Present when `chunking.enabled`, the selected engine is ready and (for online engines) network config is valid.
   */
  chunk_target?: string;
  /** Local voice recording archive settings & cached stats (T-421); absent on servers older than T-421. */
  archive?: VoiceArchiveStatus;
}

/**
 * PATCH /api/voice → VoiceStatus: only the fields to change; null removes. `key` — a new key as pasted (the board checks
 * it first with POST /api/voice/check); `proxy` — the line as pasted from a site (any of the forms `parseProxy` reads),
 * `proxy_kind` — the kind the check found, for a line that does not say it; `model` — an id of GET /api/voice/models;
 * `engine` — who recognizes (the other's settings are kept: switching back needs nothing new); `hotkey` — canonical chat
 * recording shortcut or null / `'off'` to disable (T-346); `chunking` — optional chunked dictation settings (T-359);
 * `archive` — optional local voice recording archive settings (T-421).
 */
export interface VoiceUpdate {
  network_mode?: NetworkMode;
  network_scope?: NetworkScope;
  network_agents?: Partial<NetworkAgents>;
  /** Stored separately from OpenRouter. Changing the URL clears the old key. */
  openai?: { url?: string; model?: string; key?: string | null };
  key?: string | null;
  model?: string | null;
  proxy?: string | null;
  proxy_kind?: ProxyKind;
  engine?: VoiceEngine;
  hotkey?: string | null;
  chunking?: VoiceChunkingUpdate;
  archive?: VoiceArchiveUpdate;
}

/**
 * POST /api/voice/check — can the server reach OpenRouter, and does it take the key. `proxy` absent — the saved one,
 * null or '' — directly unless strict-proxy, a line — that one (its kind found by trying each when it does not say it); `key` absent — the
 * saved one (none saved — no key check).
 * `engine: 'codex'` or `'openai'` — 0.3 s of silence with the saved settings. Absent — OpenRouter.
 */
export interface VoiceCheckRequest {
  proxy?: string | null;
  key?: string;
  engine?: VoiceEngine;
}

export interface VoiceCheckResponse {
  /** the proxy checked, its kind as found; null — directly */
  proxy: ProxyView | null;
  /** The service answered through it. */
  ok: boolean;
  /** elapsed time until the service answered */
  latency_ms: number | null;
  /** why the service was not reached: «что не так → что сделать» */
  error?: string;
  /** the key's check: absent — no key to check; `ok` null — not known (OpenRouter not reached) */
  key?: { ok: boolean | null; error?: string };
}

/** One model of OpenRouter that turns speech into text (`output_modalities=transcription`). */
export interface VoiceModel {
  id: string;
  name: string;
}

/** GET /api/voice/models — OpenRouter's list, kept by the server MODELS_TTL_MS; `error` — the last read failed. */
export interface VoiceModelsResponse {
  models: VoiceModel[];
  error?: string;
}

/**
 * POST /api/voice/transcribe: the body is the recording itself (`Content-Type: audio/wav`, `audio/webm`, `audio/ogg`,
 * `audio/mp4`…), at most VOICE_AUDIO_BYTES_MAX; the answer — its words. The refusals say what to do (no key, no money,
 * the proxy is down).
 * `?id=` (T-166) — the board's name of the recording: the same id again (the browser dropped the request while the page
 * was hidden, «Повторить» after a lost answer) joins the recognition still going or gets its words, kept VOICE_KEEP_MS,
 * from the server's memory — OpenRouter hears the recording once. A refusal is not kept: the next ask tries anew.
 */
export interface TranscribeResponse {
  text: string;
}

/** The form of `?id=` of POST /api/voice/transcribe (a UUID fits). */
export const VOICE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
/** How long the server keeps the words of a recording asked with `?id=`. */
export const VOICE_KEEP_MS = 10 * 60_000;

/** The longest recording the board takes: 5 min — 9.6 MB of WAV 16 kHz mono, under OpenRouter's 25 MB and 60 s of a provider. */
export const VOICE_MAX_SECONDS = 300;
export const VOICE_AUDIO_BYTES_MAX = 16 * 1024 * 1024;

// ---------- slash commands of a session (GET /api/sessions/:id/commands, T-078) ---------------------------

/**
 * One command Claude Code takes after «/», as its `initialize` answer lists it: its own, a skill or command of the
 * person, the project or a plugin. The words are Claude Code's (a skill's description, «(user)» at its end).
 */
export interface SlashCommand {
  /** without the slash: `compact`, `qed-task`, `anthropic-skills:deep-research` */
  name: string;
  description: string;
  /** what goes after the name (`<model>`, `[issue description]`); '' — the command takes nothing, or says nothing */
  hint: string;
  /** other names that run it (`/cost` → `/usage`) */
  aliases: string[];
  /** Claude Code's own command */
  builtin: boolean;
}

/**
 * GET /api/sessions/:id/commands — the list for the session's folder (its project's skills and commands count). Claude
 * Code gives the commands that run without its screen: those that only open a window of its own (`/resume`, `/status`)
 * are not in it.
 */
export interface CommandsResponse {
  /** Claude Code's order; with `problem` — the last list read for the folder, or empty */
  commands: SlashCommand[];
  /** ISO time the list was read; null = never */
  fetched_at: string | null;
  /** the last read failed (the same reasons as the model list); absent = `commands` are fresh */
  problem?: ModelsProblem;
}

/**
 * The server keeps a folder's list this long, then reads it again in the background while answering with the kept one:
 * a skill added on disk shows up within this time. A read is ~0.5 s of Claude Code without a model call.
 */
export const COMMANDS_TTL_MS = 60_000;
export const COMMANDS_RETRY_MS = 10_000;

// ---------- other models: Codex and Antigravity (T-072, D-2026-10-26-T070) ---------------------------

/**
 * A model of another company that QED runs for the second opinion through the program's own login (`codex`, `agy`):
 * QED never asks for nor keeps passwords and keys. Nothing connected — the board looks as without this feature.
 * `missing` — the program is not found (PATH); `off` — installed, not connected (`helpers.<id>.enabled` false);
 * `checking` — the login is being checked now; `ready` — connected, logged in with a subscription;
 * `no-login` — connected, but the program has no login (what to do — `HELPER_LOGIN_HINT`);
 * `api-key` — Codex (or Claude Code) logged in with an API key: it works, no subscription limits (pays per request);
 * `blocked` — Antigravity: Google refuses in this country (`UNSUPPORTED_LOCATION` and `agy models` failed);
 * `failed` — the check itself failed (`problem` says why).
 */
export type HelperState = 'missing' | 'off' | 'checking' | 'ready' | 'no-login' | 'api-key' | 'blocked' | 'failed';
export const HELPER_STATES: readonly HelperState[] = ['missing', 'off', 'checking', 'ready', 'no-login', 'api-key', 'blocked', 'failed'];
/** The states in which the second opinion may run this model. */
export const HELPER_USABLE: readonly HelperState[] = ['ready', 'api-key'];

export interface HelperLogin {
  /** where to log in: the page of the provider (`chatgpt` — opened in the browser; `device` — typed on any device) */
  url: string;
  /** device login: the code to type on that page */
  code?: string;
  /** ISO time the login offer lapses; absent — unknown */
  expires_at?: string;
}

export interface HelperInfo {
  id: HelperId;
  state: HelperState;
  /** Last known login check state even when `enabled` is false (and `state` is `'off'`); absent until checked (T-395) */
  auth_state?: Extract<HelperState, 'ready' | 'no-login' | 'api-key' | 'blocked' | 'failed'>;
  /** `helpers.<id>.enabled` of ~/.qed/settings.json: whether this model participates in review by default */
  enabled: boolean;
  /** the program's version as it prints it (`codex-cli 0.154.0` → `0.154.0`); '' — unknown or not installed */
  version: string;
  /** the plan as the provider names it (Codex: `plus`, `pro`…; Antigravity: `standard-tier`…); '' — unknown */
  plan: string;
  /** the account's e-mail when the program tells it; '' — not told */
  account: string;
  /** `failed`, `blocked`, `no-login`, a lapsed login: one line for a person (Russian, «что не так → что сделать») */
  problem?: string;
  /**
   * Review model (`helpers.<id>.model`): Antigravity — a family or whole id from `agy models` (null — strongest);
   * Codex — a model from Codex's list (null — its config.toml); Claude — a model from Claude Code's list (null — default).
   */
  model?: string | null;
  /**
   * Review reasoning/thinking effort (`helpers.<id>.effort`): Claude `EffortLevel`, Codex `CodexEffort`,
   * Antigravity `AgyEffort`; null — the model's own default; absent — an older server.
   */
  effort?: string | null;
  /** Antigravity: the models `agy models` listed at the last check, as it names them; absent — not read */
  models?: string[];
  /** Codex: the login started from the board is going — open `url` (and type `code`); gone when it ends */
  login?: HelperLogin;
  /** ISO time of the last login check; null — never checked */
  checked_at: string | null;
}

/** GET /api/helpers */
export interface HelpersResponse {
  helpers: HelperInfo[];
}

/**
 * PATCH /api/helpers/:id — toggle default participation (`enabled`), set review model (`model`), or set review effort (`effort`).
 */
export interface HelperPatchRequest {
  enabled?: boolean;
  model?: string | null;
  effort?: string | null;
}

/** POST /api/helpers/codex/login: `device` — a code to type on any device (a phone has no browser of the PC). */
export interface HelperLoginRequest {
  device?: boolean;
}

/**
 * A usage window of a connected model, as its provider shows it. `group` — which models share the window:
 * Antigravity `Gemini` / `Claude и GPT` (as Google groups them), Codex '' (one group), Claude '' for 5 hours and the week
 * and the model family for the week of one model (`seven_day_model` of LimitsResponse → `seven_day`, `Fable`).
 */
export interface HelperLimitWindow {
  kind: 'five_hour' | 'seven_day';
  group: string;
  /** used share, % (0…100) */
  used: number;
  /** ISO time it resets, to the minute; null — not started or not told */
  resets_at: string | null;
}

/**
 * Why there are no fresh numbers of a model: `no-login` — the program has no login; `api-key` — Codex by API key, no
 * subscription limits; `stale-login` — Antigravity's login lapsed and did not renew: agy renews an expired login when
 * it runs (checked 26.10 on 1.4.7: `agy models` wrote a new token), the server runs it once per token and gave up;
 * `unsupported` — a way of login whose limits QED cannot read (Antigravity through
 * Google Cloud or a token in agy's own file); `blocked` — the provider refuses in this country; `rate-limited`,
 * `offline`, `failed` — as for Claude; `expired` — Claude: Anthropic refused the stored login (LimitsProblem `expired`).
 */
export type HelperLimitsProblem = 'no-login' | 'api-key' | 'stale-login' | 'unsupported' | 'blocked' | 'rate-limited' | 'offline' | 'failed' | 'expired';

export interface HelperLimits {
  id: HelperId;
  /** Codex: 5 h, week; Antigravity: Gemini 5 h, «Claude и GPT» 5 h and week; with `problem` — the last good read or [] */
  windows: HelperLimitWindow[];
  /** ISO time `windows` were read; null — never */
  fetched_at: string | null;
  problem?: HelperLimitsProblem;
  /** current effective sleep threshold of this agent's gate while `limit_sleep` is on (T-273) */
  sleep_threshold?: SleepThresholdInfo;
}

/**
 * GET /api/helpers/limits — the connected models (`enabled`, installed, checked; a lost login stays with `problem`), HELPER_IDS order; none — [].
 * Beside the second opinion (T-241): with Codex the main agent (`chat_agent`) Codex's own limits are here even when it is
 * not connected — the board's main gauge shows them — and Claude's (logged in), which go to «Лимиты других моделей».
 */
export interface HelperLimitsResponse {
  helpers: HelperLimits[];
}

/** The server asks each provider this often while the model is connected (as for Claude, LIMITS_TTL_MS). */
export const HELPER_LIMITS_TTL_MS = LIMITS_TTL_MS;

// ---------- review on live subagents (T-395) -----------------------------------------------------------

/** POST /api/tasks/:id/review — body optional; `repo` — project root; `agents` — one-off override (defaults to enabled helpers). */
export interface ReviewRequest {
  repo?: string;
  agents?: HelperId[];
  /** T-429: top-level dispatcher session that wants an automatic wake event with the structured review verdict. */
  watcher_session?: string;
  /** T-429: optional caller session used to auto-attach an active dispatcher watch without breaking normal reviews. */
  caller_session?: string;
  /** T-429: whether to auto-type `/qed-review T-NNN` into the task session on completion (default true; false in dispatcher `--watch` mode). */
  deliver_to_task?: boolean;
}

/** 202 response of POST /api/tasks/:id/review. */
export interface ReviewStartResponse {
  state: 'queued' | 'running';
  agents: HelperId[];
  /** Live child subagents spawned immediately when `state === 'running'`. */
  children?: Array<{ agent: HelperId; session_id: string }>;
  /** True when a dispatcher chat is subscribed to receive the structured review verdict wake (T-429). */
  watching?: boolean;
}

/** Skill the server types into the task's live session when the review subagents finish: `/qed-review T-NNN`. */
export const SKILL_REVIEW = 'qed-review';

// ---------- the server process: QED.exe, `qed stop`, «Выключить сервер» on the board -------------------

/**
 * GET /api/health — what a launcher needs to know about the server on a port: that it is QED (`app`), which process to
 * wait for (`pid`) and how many sessions a stop or a restart would close (`live`). No project needed, no disk reads.
 */
export interface HealthResponse {
  app: 'qed';
  /** package.json version of the running server */
  version: string;
  /** the server's process id */
  pid: number;
  /** sessions with a live process (Claude Code in a terminal of this server): a stop closes them */
  live: number;
  /** of them, the ones where Claude waits for the user (`waiting` / `needs_input`) */
  waiting: number;
  /**
   * the sessions live in the terminal holder (T-173): a restart (`POST /api/shutdown?keep=1`) keeps them running and the
   * next server takes them back; false or absent (a server before T-173, or one without the holder) — a stop closes them
   */
  keeps?: boolean;
  /** the terminal holder's process id: QED.exe ends it after a full stop that had to kill the server */
  pty_host?: number;
  /**
   * ms since the epoch: a moment `pty_host` surely was the holder (its own word, T-198) — QED.exe ends only a process
   * that started by then: a holder long gone may have left its pid to another program
   */
  pty_host_at?: number;
}

/**
 * POST /api/shutdown → 202: the server stops as on Ctrl+C — closes every session (their files get «сервер
 * остановлен»), stops listening, its process exits with code 0. Under the Origin check like every `/api/*` route.
 * `?keep=1` (a restart, T-173): the sessions stay in the terminal holder, the next server takes them back (`kept`).
 */
export interface ShutdownResponse {
  ok: true;
  /** live sessions being closed — or kept, with `kept` */
  live: number;
  /** the sessions stay running for the next server (asked with `keep=1` and the server has the terminal holder) */
  kept?: boolean;
}

// ---------- the update of QED itself (T-184, SPEC §«HTTP/WS API» «Обновление QED») -------------------------

/*
 * A new version of QED is a release on GitHub (tag vX.Y.Z and its notes) of the repository the QED folder was cloned
 * from (`origin`). The server asks GitHub for the latest one now and then; newer than its package.json → «Обновить до X»
 * at the top of the board. The click starts the update's own process (it outlives the server): git fetch of the tag →
 * fast-forward of the QED folder → scripts/release.mjs (a build in a temporary folder, a check, the swap of `dist`,
 * `qed install`) → POST /api/shutdown?keep=1 → a new QED.exe. The sessions of Claude go on in the terminal holder
 * (T-173); the boards reload by themselves. Anything wrong → the version before back in place and working.
 */

/** The latest release of QED on GitHub, newer than the running one: what «Обновить до X» shows. */
export interface UpdateRelease {
  /** `0.2.0` — the tag without its «v» */
  version: string;
  /** the git tag: `v0.2.0` */
  tag: string;
  /** «что нового»: the points of the release's notes, at most UPDATE_NOTES_MAX */
  notes: string[];
  /** when it was published (ISO); '' — not known */
  published: string;
  /** the release's page on GitHub */
  url: string;
}

/** `running` — the update's process works; `updated` — the new version answers; `failed` — the one before works. */
export type UpdateRunStatus = 'running' | 'updated' | 'failed';

/** Steps of an update, as the button counts them: `UPDATE_STEP_LABEL` (labels.ts) names them. */
export const UPDATE_STEPS = 3;

/** One update: `~/.qed/update.json`, written by the update's own process (the server only reads it). */
export interface UpdateRun {
  /** when it began (ISO): a board tells the outcome of each update once */
  id: string;
  /** the version before */
  from: string;
  /** the version it updates to */
  to: string;
  status: UpdateRunStatus;
  /** the step going — 1…UPDATE_STEPS; when it ended, the last one reached */
  step: number;
  /** `failed`: what went wrong → what to do (the version before works) */
  error?: string;
  /** the sessions of Claude went on through the restart; false — they were closed (another node-pty) */
  kept?: boolean;
  /** when it ended (ISO) */
  ended?: string;
}

export interface UpdateState {
  /** package.json version of the running server */
  version: string;
  /** a newer release; null — none known (not asked yet, the QED folder is not a clone of GitHub, this one is the latest) */
  available: UpdateRelease | null;
  /** why the update cannot go now, a line each — «what is wrong → what to do»; [] — it can */
  blocked: string[];
  /** live sessions of Claude the update would close (the release brings another node-pty, or no terminal holder); 0 — they go on */
  closes: number;
  /** the update going, or the last one if it ended less than UPDATE_SHOWN_MS ago */
  run: UpdateRun | null;
}

/** POST /api/update. */
export interface UpdateRequest {
  /** the version the board offered: another one known meanwhile → 409, the board shows the new one */
  version: string;
  /** the person agreed to close the sessions (`UpdateState.closes` > 0) */
  close?: boolean;
}

/** A finished update stays in the state this long: boards that reconnect within it reload and tell its outcome. */
export const UPDATE_SHOWN_MS = 15 * 60_000;
/** At most this many points of «что нового» under the button. */
export const UPDATE_NOTES_MAX = 8;

// ---------- access from other devices: the phone, the MacBook (T-034) -------------------------------

/*
 * Other devices open the board at https://<domain> (qed.example.com). The VPS passes TLS through by its name without
 * decrypting it (nginx `ssl_preread`) into the PC's channel (`ssh -R`, QED.exe --tunnel); the server answers on a second
 * listener, 127.0.0.1:<listen>, TLS 1.3 with a Let's Encrypt certificate whose key never leaves the PC (DNS-01 through
 * the API of the DNS zone's registrar — NameSilo or Cloudflare, CAA `validationmethods=dns-01`). A device gets in once
 * paired: the one-time code from the PC screen (or its QR), «Разрешить» on the PC, then a cookie of its own
 * (DEVICE_COOKIE, 400 days, renewed while used). The board
 * on the PC (http://127.0.0.1:4242) needs no login and alone manages the access: pairing, devices, the DNS key.
 * A device may not stop the server, open the PC's folder dialog or post hooks.
 */

/** A paired device as the PC lists it. */
export interface DevicePermissions {
  board: boolean;
  files: boolean;
  commands: boolean;
  settings: boolean;
}

export interface DeviceInfo {
  /** Defaults for old and newly paired devices: board only. Changed on the PC via PATCH /api/remote/devices/:id. */
  permissions?: DevicePermissions;
  id: string;
  /** what the device called itself when paired: «Android · Chrome», «Mac · Safari» */
  name: string;
  /** ISO time it was paired */
  added: string;
  /** ISO time of its last request; null — none since pairing */
  last_seen: string | null;
  /** a board of it is connected now (WebSocket) */
  online: boolean;
  /** it gets notifications: a push subscription is kept */
  push: boolean;
  /** its mini-agent (T-314); null or absent — none installed (a server before T-314 does not send it) */
  agent?: DeviceAgentInfo | null;
}

// ---------- the mini-agent of a device (T-314, SPEC §«Доступ с других устройств» «Мини-агент») ----------------------

/**
 * The systems the board gives an install for. The protocol (long poll over HTTPS, a job as lines of text) asks nothing
 * of the system: an agent of another one (Linux, Android) reports its own word in `os`.
 */
export type AgentOs = 'macos' | 'windows';
export const AGENT_OSES: readonly AgentOs[] = ['macos', 'windows'];
/** The version of the agent scripts the server serves: an agent that polls with a lower `v` gets them anew (`update`). */
export const AGENT_VERSION = 2;
/** A poll of the agent waits for a job this long, then 204: under every timeout on the way (the listener's 60 s). */
export const AGENT_POLL_HOLD_MS = 25_000;
/** The agent counts as connected this long after its last poll ended (it polls again at once). */
export const AGENT_ONLINE_GRACE_MS = 40_000;
/** The install line works once and this long. */
export const AGENT_INSTALL_TTL_MS = 15 * 60_000;
/** The first line of a job the agent takes; of its result — AGENT_RESULT_MAGIC. */
export const AGENT_JOB_MAGIC = 'qed-job 1';
export const AGENT_RESULT_MAGIC = 'qed-result 1';
/** `GET /api/device-jobs/:id?wait=1` answers once the job ends or after this long (as it is then); the POST answers at once. */
export const DEVICE_JOB_WAIT_MS = 20_000;
/** The output of a command the agent sends back at most; more — the end is kept, `cut`. */
export const AGENT_OUTPUT_MAX = 256 * 1024;
/** A command the agent runs is stopped after this long unless the job names its own (≤ AGENT_RUN_MAX_S). */
export const AGENT_RUN_DEFAULT_S = 120;
export const AGENT_RUN_MAX_S = 3600;
/** A dangerous action waits this long for «Разрешить» on the device. */
export const AGENT_CONFIRM_S = 60;

/** The mini-agent of a device as the PC lists it. */
export interface DeviceAgentInfo {
  /** it waits for a job now, or asked within AGENT_ONLINE_GRACE_MS */
  online: boolean;
  /** the system it reported: 'macos', 'windows', another word of a future agent; '' — not connected yet */
  os: string;
  /** the computer's own name it reported; '' — not connected yet */
  host: string;
  /** the version of its scripts; 0 — not connected yet */
  version: number;
  /** ISO time its key was made (the install line taken) */
  added: string;
  /** ISO time of its last request; null — it never connected */
  last_seen: string | null;
}

/** POST /api/remote/devices/:id/agent (PC) and /api/me/agent (the device itself): the install line for this system. */
export interface AgentSetupRequest {
  os: AgentOs;
}
export interface AgentSetupResponse {
  os: AgentOs;
  /** the one line to paste: Terminal on macOS; Win+R or PowerShell on Windows — the key comes with it, once */
  command: string;
  /** ISO time the line stops working (AGENT_INSTALL_TTL_MS; taken once — gone at once) */
  expires_at: string;
}
/** POST …/agent/check: the agent answered a check of the connection (or why not). */
export interface AgentCheckResponse {
  ok: boolean;
  /** the round trip, ms; null — no answer */
  ms: number | null;
  /** why not, for a person */
  error?: string;
  agent: DeviceAgentInfo | null;
}

export type DeviceJobKind = 'put' | 'run' | 'ping';
/** A file `qed device put` sends: `src` — the absolute path on the PC; `dest` — its path under the place, `/` between parts. */
export interface DeviceJobFile {
  src: string;
  dest: string;
}
/**
 * POST /api/device-jobs (`qed device`, PC only). `to` — the device's id (the CLI resolves names and system words) or
 * `here`: the device the message of `session` Claude works on came from.
 */
export interface DeviceJobRequest {
  to: string;
  /** env QED_SESSION of a board's pty, else CLAUDE_CODE_SESSION_ID: what `here` means */
  session?: string;
  kind: DeviceJobKind;
  /** put: the place on the device — `desktop`, `downloads`, `documents`, `home` with a path after `/`, `~/…` or an absolute path */
  dest?: string;
  files?: DeviceJobFile[];
  /** put: an existing file is replaced (asked on the device first); without — the new one gets « (2)» */
  replace?: boolean;
  /** run: the command for the device's shell (zsh on macOS, PowerShell on Windows) */
  command?: string;
  /** run: the folder it runs in, a place as `dest`; none — home */
  cwd?: string;
  /** run: stopped after this many seconds (AGENT_RUN_DEFAULT_S; ≤ AGENT_RUN_MAX_S) */
  timeout_s?: number;
  /** ask «Разрешить» on the device even when QED sees nothing dangerous */
  confirm?: boolean;
}
export type DeviceJobState = 'waiting' | 'running' | 'done' | 'failed';
/** Where a file of `put` landed on the device, or why not. */
export interface DevicePlaced {
  path: string;
  ok: boolean;
  error?: string;
}
export interface DeviceJobStatus {
  id: string;
  kind: DeviceJobKind;
  device: { id: string; name: string; os: string };
  state: DeviceJobState;
  /** the reason it asked «Разрешить» on the device; null — it did not ask */
  confirm: string | null;
  /** `failed`: why, for a person; `refused` — the person said no (or nobody answered) on the device */
  error?: string;
  refused?: boolean;
  /** run: the exit code; null — stopped by its time */
  exit?: number | null;
  output?: string;
  /** run: the output was longer than AGENT_OUTPUT_MAX — its end is kept */
  cut?: boolean;
  /** put: the files */
  placed?: DevicePlaced[];
  /** ping: the round trip, ms */
  ms?: number;
}
/** GET /api/device-agents?session= (`qed device list`): the paired devices; `here` — the id of the device the last message came from, null — this PC. */
export interface DeviceAgentsResponse {
  devices: DeviceInfo[];
  here: string | null;
}
/** GET /api/sessions/:id/origin (`qed hook` on a prompt): where the person's last message to the session came from. */
export interface SessionOriginResponse {
  /** null — this PC (or nothing seen since the server started) */
  device: { id: string; name: string; os: string; agent: 'online' | 'offline' | 'none' } | null;
  /** the session should hear it with this prompt: a device, or the PC again after one */
  tell: boolean;
}

/** A device that typed the code and waits for «Разрешить» / «Отклонить» on the PC. */
export interface PairRequest {
  id: string;
  name: string;
  /** ISO time the code was typed */
  at: string;
  /**
   * PAIR_CHECK_DIGITS digits the device shows while it waits (`PairClaimResponse.check` of the same claim): the person
   * allows only the request whose digits match the screen of their own device — a code seen over the shoulder gives a
   * request with other digits
   */
  check: string;
}

/** The pairing window opened on the PC (POST /api/remote/pairing). Only the PC board ever sees it. */
export interface PairingInfo {
  /** the one-time code: PAIR_CODE_DIGITS digits */
  code: string;
  /** what the QR code holds: https://<domain>/#pair=<code> */
  url: string;
  /** ISO time the window closes by itself */
  expires_at: string;
  requests: PairRequest[];
  /** wrong codes typed in this window; PAIR_MAX_FAILURES of them close it */
  failures: number;
}

export const PAIR_CODE_DIGITS = 6;
export const PAIR_WINDOW_MS = 10 * 60_000;
export const PAIR_MAX_FAILURES = 5;
/** Digits of `PairRequest.check`: derived from the claim's secret (sha256), so only that device knows them before the PC shows them. */
export const PAIR_CHECK_DIGITS = 4;
/** The device cookie: `__Host-` — Secure, Path=/, no Domain; HttpOnly, SameSite=Strict, Max-Age 400 days. */
export const DEVICE_COOKIE = '__Host-qed';
/** WebSocket close code: the device has no access (revoked, unpaired) — the board shows the pairing screen. */
export const WS_CLOSE_UNPAIRED = 4401;
/** The board pings the server this often while visible (and at once after waking): no `pong` within 5 s → reconnect. */
export const HEARTBEAT_MS = 25_000;

/**
 * The checks of the access, in this order: `tunnel` — the channel PC → VPS (tunnel.state); `dns` — the domain points to
 * the VPS; `cert` — the certificate; `caa` — only our Let's Encrypt account may issue for the domain, only through DNS;
 * `path` — the whole way works: the PC asks https://<domain>/api/ping through the internet and gets itself.
 */
export type RemoteCheckKind = 'tunnel' | 'dns' | 'cert' | 'caa' | 'path';
export const REMOTE_CHECK_KINDS: readonly RemoteCheckKind[] = ['tunnel', 'dns', 'cert', 'caa', 'path'];
/** `wait` — being checked or done right now; `off` — not applicable yet (an earlier step is missing). */
export type RemoteCheckState = 'ok' | 'warn' | 'fail' | 'wait' | 'off';
export interface RemoteCheck {
  kind: RemoteCheckKind;
  state: RemoteCheckState;
  /** one line for a person: «Канал до VPS работает» */
  text: string;
  /** what to do, one line; '' — nothing */
  hint: string;
}

/** `renewing` — a valid certificate is in use while a new one is being issued. */
export type CertState = 'none' | 'issuing' | 'valid' | 'renewing' | 'expired' | 'failed';
export interface CertInfo {
  state: CertState;
  /** ISO end of the certificate in use; null — none */
  not_after: string | null;
  /** ISO time the next renewal is due; null — none planned */
  renew_at: string | null;
  /** what the issuing does now, one line («жду, пока Cloudflare опубликует запись — до 5 мин»); null — idle */
  step: string | null;
  /** the last failure, one line; null — none */
  problem: string | null;
}

/**
 * A CAA record the domain must have. QED puts them through the registrar's API itself once a certificate exists; a refusal
 * (or records gone later) — the person adds them in the registrar's DNS manager by these values.
 */
export interface CaaRecord {
  /** relative to the zone: 'qed' for qed.example.com in example.com */
  host: string;
  flags: 0;
  tag: 'issue' | 'issuewild';
  /** `letsencrypt.org; validationmethods=dns-01` / `;` */
  value: string;
}

/** GET /api/remote (the PC board): everything the section «Доступ с других устройств» shows. */
export interface RemoteStatus {
  mode?: 'local' | 'reverse-proxy' | 'byo-tls' | 'vps-ssh';
  manual_dns?: boolean;
  /** A DNS-01 challenge waiting for the owner. Never sent to a device. */
  dns_challenge?: { name: string; value: string } | null;
  /** the device listener is configured */
  configured: boolean;
  /** https://qed.example.com; null — not configured */
  url: string | null;
  domain: string | null;
  /** the DNS zone at the registrar: example.com */
  zone: string | null;
  checks: RemoteCheck[];
  /** the registrar's key is kept on the PC; its value never leaves the server */
  dns_key: boolean;
  /** whose key it is (T-186); null — no key */
  dns_provider: DnsProviderId | null;
  cert: CertInfo;
  /**
   * the CAA records the person adds or fixes by hand — only while the check says they are missing or wrong (QED puts
   * them through the API itself first); [] — nothing to add, or not known yet (no Let's Encrypt account)
   */
  caa: CaaRecord[];
  devices: DeviceInfo[];
  pairing: PairingInfo | null;
}

/** Where the DNS zone of the domain is managed (T-186): QED sets its records there through the API. */
export type DnsProviderId = 'namesilo' | 'cloudflare';
export const DNS_PROVIDERS: readonly DnsProviderId[] = ['namesilo', 'cloudflare'];

export interface DnsKeyRequest {
  /** NameSilo: the API key; Cloudflare: an API token with Zone → DNS → Edit for the zone */
  key: string;
  provider: DnsProviderId;
}
export interface PairDecision {
  request: string;
  approve: boolean;
}

/** GET /api/me: the PC board, or which device asks (a device without access gets 401 code 'unpaired'). */
export type MeResponse = { where: 'pc'; remote_url: string | null } | { where: 'device'; device: DeviceInfo; remote_url: string };

export interface PairClaimRequest {
  /** the code from the PC screen; spaces are ignored */
  code: string;
  /** the device's own name for the PC list, ≤ 40 characters */
  name: string;
}
export interface PairClaimResponse {
  /** a secret of this claim: the device asks GET /api/pair/status?request=… until the PC decides */
  request: string;
  /** the digits of this claim, shown on the device («на ПК должно быть: 4821»); the PC shows them by the request */
  check: string;
}
export type PairState = 'waiting' | 'approved' | 'rejected' | 'expired';
export interface PairStatusResponse {
  state: PairState;
  /** `approved`: the device as the PC lists it (the cookie comes with this answer) */
  device?: DeviceInfo;
}

/**
 * POST /api/notify (T-201, `qed notify`): a message Claude was asked to send the person. `session` — the terminal it
 * comes from (env QED_SESSION of a board's pty, else CLAUDE_CODE_SESSION_ID): the push names its task and opens it;
 * `repo` — the project of the command's folder, for a session the server does not know.
 */
export interface NotifyRequest {
  text: string;
  session?: string;
  repo?: string;
}

/** The longest text `POST /api/notify` takes; the push itself shows the first ~200 characters. */
export const NOTIFY_TEXT_MAX = 2000;

/**
 * POST /api/notify → 200: the push went out — `sent` of `devices` took it; `title` — who sent it, short («T-201»,
 * «shop-api · T-004»); `body` — the message as the phone shows it, `cut` — it did not fit (PUSH_BODY_MAX) and ends with «…».
 */
export interface NotifyResponse {
  sent: number;
  devices: number;
  title: string;
  body: string;
  cut: boolean;
}

/** GET /api/push: the VAPID public key (`applicationServerKey`), base64url of the 65-byte P-256 point. */
export interface PushKeyResponse {
  public_key: string;
}
/** `PushSubscription.toJSON()` of the browser. */
export interface PushSubscriptionJson {
  endpoint: string;
  expirationTime?: number | null;
  keys: { p256dh: string; auth: string };
}
/** What a push carries to the service worker (`ui/public/sw.js`), JSON, encrypted (RFC 8291); ≤ 3 KB. */
export interface PushPayload {
  title: string;
  body: string;
  /** the notification tag: a newer push of the same session replaces the older one */
  tag: string;
  /** where a click leads: `/?open=<session id>` */
  url: string;
}

/** GET /api/ping on the device listener: the PC asked itself through the internet and got the same `n` back. */
export interface PingResponse {
  app: 'qed';
  n: string;
}

// ---------- the chat of a session (T-053, SPEC §«Сессии, обработчики, живое состояние» «Чат», §«HTTP/WS API») ---------------------------------------

/*
 * Every board shows a session of its own as a chat — the person's messages, Claude's answers, tool calls folded into
 * rows, agents as a list, a field to write in — and draws it for its own screen; the terminal opens by a button.
 * Claude Code stays as it is: full-screen in its pty. The server reads its journal (`~/.claude/projects/<folder>/
 * <id>.jsonl`) and the journals of its agents (`<id>/subagents/agent-<agentId>.jsonl` + `.meta.json`) as they are
 * written: lines of known kinds only (anything unknown is skipped), the live branch by `parentUuid`. Text while Claude
 * prints it comes from the `MessageDisplay` hook; a question (AskUserQuestion) and the plan (ExitPlanMode) wait in the
 * `PreToolUse` hook for the board's answer. Each board that opens a chat gets a snapshot, then numbered changes.
 * A message from the chat: the server pastes it into Claude Code's input (bracketed paste) and presses Enter.
 */

/** Every item has a stable id and a time. */
interface ChatItemBase {
  /**
   * the journal line's `uuid` (a line of several blocks — `<uuid>:<block index>`); a tool call, an agent, a question and
   * the plan — the call's id (`toolu_…`), the same in the journal and in the hooks; text being printed — `live:<message
   * id of MessageDisplay>`; a message waiting in Claude Code's queue — `queue:<n>`
   */
  id: string;
  /** ISO time the journal (or the hook) gave it */
  at: string;
}

/** One non-blocking quick question attached to an async agent message (Codex `request_user_input_async`, T-353). */
export interface ChatQuickQuestion {
  /** 0-based index in the message's `questions` array (used in Codex `questionItemId`) */
  index: number;
  /** question text shown above the options (or alone when freeform without options) */
  title: string;
  /** suggested quick-answer options; absent when freeform without options */
  options?: string[];
  /** true when the item's `text` already ends with this single question's title inline (avoid repeating `title`) */
  inlineTitle?: boolean;
}

/** One structured answer to a non-blocking quick question parsed from a person's message (T-353). */
export interface ChatQuestionReply {
  /** id of the `ChatTextItem` containing the question */
  itemId: string;
  /** 0-based index of the question inside that item */
  index: number;
  /** question text recorded in the reply */
  question: string;
  /** readable answer chosen by the person */
  answer: string;
}

/** A message of the person: typed in the chat or in the terminal, delivered in the middle of a turn, or still queued. */
export interface ChatUserItem extends ChatItemBase {
  kind: 'user';
  /**
   * as typed; `<pasted_content>` wrappers taken off, and the marks of its pictures (`[Image #1]`) too — `images` counts
   * them ('' — pictures only); a slash command — `/model opus`
   */
  text: string;
  /** a slash command or a skill (`/qed-task T-053`): the board shows it as a command, not as prose */
  command?: boolean;
  /** typed while Claude worked and still waits in Claude Code's queue (`queue-operation`) */
  queued?: boolean;
  /** pictures the message carries (the chat shows only their number) */
  images?: number;
  /** non-image files attached by the person to this message (uploaded files T-405, pasted TXT files T-406): clickable viewer cards */
  files?: ChatFile[];
  /** structured quick-question replies parsed from Codex `<send_user_message_question_reply>` (T-353) */
  questionReplies?: ChatQuestionReply[];
  /** server-verified sender metadata when delivered from another QED chat/task instead of the human user (T-429) */
  peer?: ChatPeerMeta;
}

/** Claude's text: markdown. */
export interface ChatTextItem extends ChatItemBase {
  kind: 'text';
  text: string;
  /** being printed (MessageDisplay batches): more text may come, the journal's block takes its place (`ChatOp.replace`) */
  live?: boolean;
  /**
   * the files the text names that lie on the disk, of a kind a person opens (T-206): the chat shows each as a button
   * under the text. Only the journal's block has them, never the text being printed; ≤ CHAT_FILES_MAX
   */
  files?: ChatFile[];
  /**
   * non-blocking quick-answer questions of an async message (Codex `agentMessage.delivery === 'async'` with
   * `questions`, T-353); shown under the text as warm buttons without blocking the turn or composer
   */
  questions?: ChatQuickQuestion[];
}

/**
 * What a file Claude named is to a person (T-206, T-299, T-309) — the server's coarse kind; the board's viewer picks its
 * format by the extension first (`fileFormat` in ui/src/components/chat/fileview.ts). `image`, `video`, `audio`, `pdf`,
 * `page` (html ≤ 10 MB, in a sandboxed frame), `table` (csv, tsv, a workbook), `doc` (docx, pptx) and `file` (any other
 * file Claude sent with SendUserFile, T-221: a text, code, a note, a SQLite base, a ZIP archive) open in the chat's own
 * viewer, the PC and the devices alike; what the viewer does not draw (an old .doc, .ppt, a workbook too large for a
 * phone) — a `table` or `doc` in its program on the PC, a download on a device; a large `page` — a new tab of the browser
 * (with a short-lived single-file ticket on a device so installed PWAs keep access outside their cookie jar). A `file`
 * never opens in a program of the PC: it could be one that runs.
 */
export type ChatFileKind = 'image' | 'video' | 'audio' | 'table' | 'doc' | 'pdf' | 'page' | 'file';

/**
 * A file Claude named in its text (T-206) or sent with SendUserFile (T-221), as the server found it on the disk when it
 * read the line.
 */
export interface ChatFile {
  /** absolute, as the server resolved it: the key of `GET /api/sessions/:id/file?path=` (`chatFileUrl`) */
  path: string;
  /** its name (`отчёт.xlsx`) */
  name: string;
  /** bytes when the line was read */
  size: number;
  kind: ChatFileKind;
}

/** Files under one text of Claude or one SendUserFile call: the first named; the rest are not shown. */
export const CHAT_FILES_MAX = 8;

/**
 * Where the board takes a file of the chat (T-206, T-299): `GET`, the PC board and the devices alike — only a file the
 * chat of that session names or sent (`ChatTextItem.files`, `ChatToolItem.files`), else 404; `Range` is honoured (a
 * video seeks and plays on a phone).
 * `download` — as a download (`Content-Disposition: attachment`).
 * `ticket` — short-lived single-file access ticket from `POST /api/sessions/:id/file/ticket` (for opening a tab or a
 * large download on a device whose standalone PWA cookie jar is isolated from the external browser).
 */
export function chatFileUrl(session: string, file: string, download = false, ticket?: string, item?: string): string {
  return `${ROUTES.sessions}/${encodeURIComponent(session)}/file?path=${encodeURIComponent(file)}${download ? '&download=1' : ''}${ticket ? `&ticket=${encodeURIComponent(ticket)}` : ''}${item ? `&item=${encodeURIComponent(item)}` : ''}`;
}

/**
 * Where the board takes a picture attached by the person to a chat message (T-329): `GET`, the PC board and paired
 * devices alike — served from the session's journal or saved upload files (`item` — `ChatUserItem.id`, `index` — 0-based).
 */
export function chatImageUrl(session: string, item: string, index: number): string {
  return `${ROUTES.sessions}/${encodeURIComponent(session)}/image?item=${encodeURIComponent(item)}&index=${index}`;
}

/**
 * POST /api/sessions/:id/file/open → 204: open a named file in its associated program on the PC.
 * Only the PC board (a device → 403), only a file the chat names (else 404), only table, doc, video and audio.
 */
export interface ChatFileOpenRequest {
  path: string;
  /** Optional chat item id binding the file to a specific message/call/agent result (T-350). */
  item?: string;
}

/**
 * POST /api/sessions/:id/file/ticket (T-299) → ChatFileTicketResponse: a short-lived ticket bound to this device,
 * session and exact file path so a paired device (iPhone / MacBook / Android PWA) can open a file in an external tab or
 * download a large file without hitting `401 unpaired`. Device listener only (PC → 400 `device-only`).
 */
export interface ChatFileTicketRequest {
  path: string;
  /** Optional chat item id bound into the issued ticket (T-350). */
  item?: string;
}

export interface ChatFileTicketResponse {
  ticket: string;
  expires_at: string;
}

/**
 * PUT /api/sessions/:id/file?path= (T-309) → ChatFileSaveResponse: the board saves a file of the chat it edited (a
 * text, a csv, a workbook's cells) — the body is the file's new bytes, `If-Match` — the `ETag` the board read it with.
 * The PC board and the paired devices alike; only a file the chat names (else 404), only one of `chatFileEditable`
 * (else 400), at most CHAT_FILE_SAVE_BYTES (413). 409 — changed on the disk since (`code: 'changed'`) or held by a
 * program (`code: 'busy'`: Excel keeps an open workbook locked). Written whole to a file beside it, then put in its place.
 */
export interface ChatFileSaveResponse {
  /** the new `ETag` (the next save sends it in `If-Match`) */
  etag: string;
  size: number;
}

/** The largest file the board saves back (T-309): a workbook or a long text; larger ones are edited in their program. */
export const CHAT_FILE_SAVE_BYTES = 25 * 1024 * 1024;

/** The text formats the board opens as text and may edit (T-309), by the extension (lower case, without the dot). */
export const CHAT_TEXT_EXTS: ReadonlySet<string> = new Set([
  'txt', 'text', 'md', 'markdown', 'mdx', 'rst', 'adoc', 'org', 'log', 'out', 'err',
  'json', 'jsonl', 'ndjson', 'json5', 'jsonc', 'geojson', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'properties', 'env', 'editorconfig',
  'xml', 'xsd', 'xsl', 'plist', 'csproj', 'props', 'targets', 'resx',
  'ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs', 'vue', 'svelte', 'astro',
  'py', 'pyi', 'ipynb', 'rb', 'go', 'rs', 'java', 'kt', 'kts', 'scala', 'groovy', 'gradle', 'swift', 'dart', 'lua', 'r', 'jl', 'pl', 'pm', 'php',
  'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh', 'm', 'mm', 'cs', 'fs', 'vb', 'zig', 'nim', 'ex', 'exs', 'erl', 'hs', 'clj', 'elm', 'ml',
  'sh', 'bash', 'zsh', 'fish', 'ps1', 'psm1', 'psd1', 'bat', 'cmd', 'awk', 'sed',
  'sql', 'graphql', 'gql', 'prisma', 'proto', 'tf', 'hcl', 'nix', 'dockerfile', 'makefile', 'cmake', 'mk',
  'css', 'scss', 'sass', 'less', 'styl',
  'diff', 'patch', 'srt', 'vtt', 'ass', 'tex', 'bib', 'csl', 'bas', '1c', 'bsl', 'gitignore', 'gitattributes', 'npmrc', 'lock',
]);

/** Whether the board may save `file` back (T-309): a text format, a csv or tsv, a workbook xlsx or xlsm (its cells; the macros stay). */
export function chatFileEditable(file: string): boolean {
  const ext = chatFileExt(file);
  return ext === 'csv' || ext === 'tsv' || ext === 'xlsx' || ext === 'xlsm' || CHAT_TEXT_EXTS.has(ext);
}

/** Coarse `ChatFileKind` by file extension (shared between server upload/parsing and UI optimistic cards, T-405). */
export const CHAT_FILE_KIND_BY_EXT: Readonly<Record<string, ChatFileKind>> = {
  png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image', avif: 'image', bmp: 'image', svg: 'image',
  mp4: 'video', m4v: 'video', webm: 'video', mov: 'video', ogv: 'video',
  mp3: 'audio', wav: 'audio', ogg: 'audio', oga: 'audio', opus: 'audio', m4a: 'audio', aac: 'audio', flac: 'audio',
  csv: 'table', tsv: 'table', xlsx: 'table', xls: 'table', ods: 'table',
  docx: 'doc', doc: 'doc', odt: 'doc', rtf: 'doc', pptx: 'doc', ppt: 'doc', odp: 'doc',
  pdf: 'pdf',
  html: 'page', htm: 'page',
};

/** Coarse `ChatFileKind` of `file` by its extension; unknown extensions are `'file'`. */
export function chatFileKind(file: string): ChatFileKind {
  return CHAT_FILE_KIND_BY_EXT[chatFileExt(file)] ?? 'file';
}

/** The extension of a file in lower case without the dot (`отчёт.XLSX` → `xlsx`, `Dockerfile` → `dockerfile`); '' — none. */
export function chatFileExt(file: string): string {
  const name = file.slice(Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\')) + 1);
  const dot = name.lastIndexOf('.');
  if (dot > 0) return name.slice(dot + 1).toLowerCase();
  if (dot === 0) return name.slice(1).toLowerCase();
  return /^(dockerfile|makefile)$/i.test(name) ? name.toLowerCase() : '';
}

/**
 * A SQLite database of the chat, read on the PC (T-309): `GET /api/sessions/:id/file/db?path=&table=&offset=&limit=`
 * → ChatFileDbResponse — its tables and views, and the rows of `table` (the first one when none is named), `limit` ≤
 * CHAT_DB_ROWS_MAX from `offset`. `POST /api/sessions/:id/file/db` ChatFileDbQueryRequest → ChatFileDbResponse — the
 * rows of the person's query (read only: the base is opened for reading, a change is refused). The PC board and the
 * devices alike; only a file the chat names (else 404); 400 — not a base or a wrong query (why).
 */
export interface ChatFileDbTable {
  name: string;
  kind: 'table' | 'view';
  /** rows in it; null — a view, not counted */
  rows: number | null;
}

export type ChatDbCell = string | number | null;

export interface ChatDbOptions {
  mode?: 'table' | 'query' | 'cell';
  table?: string;
  offset?: number;
  limit?: number;
  sql?: string;
  sort?: number;
  desc?: boolean;
  search?: string;
  /** Fetch unabridged text for export, or just one row for the inspector. */
  full?: boolean;
  row?: number;
  column?: number;
  meta?: boolean;
}

export interface ChatFileDbResponse {
  types?: string[];
  schema?: { create: string; columns: string[]; keys: string[]; indexes: string[] };
  /** Zero-based positions in this page, before any client-side filtering. */
  clipped?: [number, number][];
  tables: ChatFileDbTable[];
  /** the table whose rows these are; null — a query's rows, or the base has no tables */
  table: string | null;
  columns: string[];
  rows: ChatDbCell[][];
  /** the first row's place in the whole */
  offset: number;
  /** rows in all: of the table, of the query (counted up to CHAT_DB_QUERY_ROWS_MAX + 1); null — unknown */
  total: number | null;
}

export interface ChatFileDbQueryRequest extends ChatDbOptions {
  path: string;
  /** Optional chat item id binding the database file to a specific message/call/agent result (T-350). */
  item?: string;
}

/** Rows of a table one page of the base viewer takes. */
export const CHAT_DB_ROWS_MAX = 500;
/** Rows of a person's query the server gives at most. */
export const CHAT_DB_QUERY_ROWS_MAX = 2000;

/** Where the board reads a SQLite base of the chat (T-309): its tables and a page of rows of one of them. */
export function chatFileDbUrl(session: string, file: string, table?: string, offset = 0, limit = CHAT_DB_ROWS_MAX, item?: string): string {
  return `${ROUTES.sessions}/${encodeURIComponent(session)}/file/db?path=${encodeURIComponent(file)}${table ? `&table=${encodeURIComponent(table)}` : ''}&offset=${offset}&limit=${limit}${item ? `&item=${encodeURIComponent(item)}` : ''}`;
}

export type ChatToolStatus = 'running' | 'ok' | 'error';

/** A tool call folded into one row; its input and result open on a click. */
export interface ChatToolItem extends ChatItemBase {
  kind: 'tool';
  /** Claude Code's name of the tool: `Bash`, `Read`, `Edit`, `mcp__codex__codex`… — the board names it by `toolLabel` */
  name: string;
  /** one line: the command, the file (relative to the session's folder), the pattern, the address */
  title: string;
  status: ChatToolStatus;
  /** what the call does in full (the whole command, a search with its folder), ≤ CHAT_TEXT_MAX characters */
  detail?: string;
  /** a file edit (Edit, Write, MultiEdit): the file and the text it replaced / put, each ≤ CHAT_TEXT_MAX characters */
  diff?: { path: string; removed: string; added: string };
  /** the result, ≤ CHAT_TEXT_MAX characters (a long output — its start and its end with «…» between) */
  result?: string;
  /** ms from the call to its result */
  ms?: number;
  /**
   * SendUserFile (T-221): the files Claude sent the person that lie on the disk, of any kind — the chat shows each as a
   * button under the row, as under a text (`ChatTextItem.files`); the session's own calls only; ≤ CHAT_FILES_MAX
   */
  files?: ChatFile[];
}

/** A call of an agent (the Agent tool): its row in the conversation; the agent itself is in `ChatSnapshot.agents`. */
export interface ChatAgentItem extends ChatItemBase {
  kind: 'agent';
  /** `ChatAgent.id`, once the journal names it */
  agent?: string;
  description: string;
  /** `subagent_type`: general-purpose, Explore… ('' — not said) */
  type: string;
  /** started in the background: the call returned at once, the agent works on */
  background: boolean;
  status: ChatToolStatus;
  /** Confirmed files explicitly attached by an allowed finished live child subagent (T-350), ≤ CHAT_FILES_MAX */
  files?: ChatFile[];
}

export interface ChatQuestionOption {
  label: string;
  description: string;
}
/** One question of AskUserQuestion, as Claude asked it. */
export interface ChatQuestion {
  question: string;
  /** a short label (≤ 12 characters) */
  header: string;
  options: ChatQuestionOption[];
  multiSelect: boolean;
}

/** Claude asks the person (AskUserQuestion): one to four questions with options. */
export interface ChatQuestionItem extends ChatItemBase {
  kind: 'question';
  questions: ChatQuestion[];
  /** the answers given (question → option labels joined by «, », or the person's own words); absent — no answer yet */
  answers?: Record<string, string>;
  /** the person declined it (Esc in the terminal stopped the turn): no answers will come */
  declined?: boolean;
  /**
   * the hook holds the call: the board answers with this id (`ChatAnswerRequest.ask`) and Claude Code shows no window.
   * Absent and no `answers` — the question is open in the terminal (the hook was not there or let it go)
   */
  ask?: string;
}

/** Claude shows its plan and asks to approve it (ExitPlanMode). */
export interface ChatPlanItem extends ChatItemBase {
  kind: 'plan';
  /** markdown */
  plan: string;
  /** what came of it: approved, or sent back to planning; absent — not decided yet */
  outcome?: 'approved' | 'rejected';
  /** the person's words when sent back */
  feedback?: string;
  /** as `ChatQuestionItem.ask` */
  ask?: string;
}

/**
 * A line between messages: `compact` — the conversation was compacted; `clear` — a new conversation in the same
 * terminal (/clear); `interrupted` — the person stopped Claude; `error` — Claude Code's error (an API error…);
 * `command` — what a slash command printed (`/model`, `/cost`…); `info` — anything else worth a line.
 */
export type ChatNoteKind = 'compact' | 'clear' | 'interrupted' | 'error' | 'command' | 'info';
export interface ChatNoteItem extends ChatItemBase {
  kind: 'note';
  note: ChatNoteKind;
  /** one line or a few for a person, Russian (a command's own output — as Claude Code printed it) */
  text: string;
}

export type ChatItem = ChatUserItem | ChatTextItem | ChatToolItem | ChatAgentItem | ChatQuestionItem | ChatPlanItem | ChatNoteItem;
export type ChatItemKind = ChatItem['kind'];

/** `running` — works; `needs_input` — waits for owner's confirmation; `done` — gave its answer; `failed` — ended with an error; `stopped` — stopped (TaskStop, Esc). */
export type ChatAgentState = 'running' | 'needs_input' | 'done' | 'failed' | 'stopped';

/** Redacted permission wait summary surfaced from a live child subagent to its parent plaque and wait_agent (T-349). */
export interface SubagentPermission {
  /** held ask id on the child session, when backed by a chat permission ask */
  ask?: string;
  /** tool name (`Bash`, `Read`, `PowerShell`…) */
  tool: string;
  /** redacted single-line summary (no secrets, tokens, or raw file bodies) */
  title: string;
  /** optional nested subagent description inside the child */
  agent?: string;
}

/** An agent of the session (a subagent Claude started), from its journal and `.meta.json`. */
export interface ChatAgent {
  /** Claude Code's id of the agent: its journal is `agent-<id>.jsonl` */
  id: string;
  /** the Agent call in the session's journal (`toolu_…`); '' — not found there */
  tool_use: string;
  description: string;
  /** `agentType` / `subagent_type`: general-purpose, Explore… */
  type: string;
  state: ChatAgentState;
  started: string;
  /** ISO; absent while it runs */
  ended?: string;
  background: boolean;
  /** tool calls the agent made so far */
  steps: number;
  /** what it does now or did last, one line (the title of its last call, the start of its last text) */
  last?: string;
  /**
   * its final answer, whole (the server cuts only past 100 000 characters); a teammate's answer Claude Code cut to its
   * first 4000 characters — the last text of the agent's own journal (T-058)
   */
  result?: string;
  /** the agent that started this one (a nested agent); absent — the session itself */
  parent?: string;
  /** live child QED session id (`SessionInfo.session_id`, T-274): clicking opens a live interactive chat layer */
  session_id?: string;
  /** environment of a live child subagent (`claude` | `codex` | `antigravity`) */
  program?: AgentKind;
  /** model or profile label of a live child subagent */
  model?: string;
  /** T-293: the role a live child subagent was called by (`qed agent --role`): a badge on its plaque */
  role?: string;
  /** T-349: redacted pending permission while `state === 'needs_input'` on a live child subagent */
  permission?: SubagentPermission;
  /** T-349: short reason while `state === 'needs_input'` without a structured permission */
  needs_input_reason?: string;
  /** T-350: confirmed files explicitly attached by this finished non-read-only live child subagent */
  files?: ChatFile[];
}

// ---------- live inter-environment subagents (T-274, T-275) -----------------------------------------------

/** Environments supported for live child subagents (T-274: Claude Code & Codex; T-275: Antigravity). */
export const SUBAGENT_PROGRAMS = ['claude', 'codex', 'antigravity'] as const;
export type SubagentProgram = (typeof SUBAGENT_PROGRAMS)[number];
export const isSubagentProgram = (v: unknown): v is SubagentProgram =>
  typeof v === 'string' && (SUBAGENT_PROGRAMS as readonly string[]).includes(v);

/** Maximum nesting depth of live child subagents (parent → child = 1, child → grandchild = 2). */
export const SUBAGENT_DEPTH_MAX = 2;
/** Default maximum concurrent live child subagents per parent session (T-274, T-409). */
export const SUBAGENT_PER_PARENT_MAX = 6;
/** Valid bounds of `BoardSettings.subagent_max_per_parent` (T-409). */
export const SUBAGENT_MAX_PER_PARENT_MIN = 1;
export const SUBAGENT_MAX_PER_PARENT_MAX = 50;

export type SubagentStatus = 'running' | 'needs_input' | 'done' | 'interrupted' | 'failed' | 'stopped';

/** T-391: how subagent outcomes reach Antigravity and Codex parents ('events' = non-blocking mailbox wake; 'wait' = legacy blocking wait_agent). */
export const SUBAGENT_DELIVERY_MODES = ['events', 'wait'] as const;
export type SubagentDeliveryMode = (typeof SUBAGENT_DELIVERY_MODES)[number];
export const DEFAULT_SUBAGENT_DELIVERY: SubagentDeliveryMode = 'events';
export const isSubagentDeliveryMode = (v: unknown): v is SubagentDeliveryMode =>
  typeof v === 'string' && (SUBAGENT_DELIVERY_MODES as readonly string[]).includes(v);

/** T-391: wake policy chosen on `start_agent` in event-driven mode (`barrier` default, `each`, or `manual`). */
export const SUBAGENT_WAKE_POLICIES = ['barrier', 'each', 'manual'] as const;
export type SubagentWakePolicy = (typeof SUBAGENT_WAKE_POLICIES)[number];
export const DEFAULT_SUBAGENT_WAKE_POLICY: SubagentWakePolicy = 'barrier';
export const isSubagentWakePolicy = (v: unknown): v is SubagentWakePolicy =>
  typeof v === 'string' && (SUBAGENT_WAKE_POLICIES as readonly string[]).includes(v);

/** T-391: internal assignment lifecycle phase separating model turn end from subagent task completion. */
export const SUBAGENT_PHASES = [
  'running',
  'waiting_children',
  'waiting_parent',
  'finalizing',
  'needs_input',
  'done',
  'interrupted',
  'failed',
  'stopped',
] as const;
export type SubagentPhase = (typeof SUBAGENT_PHASES)[number];
export const isSubagentPhase = (v: unknown): v is SubagentPhase =>
  typeof v === 'string' && (SUBAGENT_PHASES as readonly string[]).includes(v);

/** T-391, T-410: event kinds persisted in the parent's subagent mailbox. */
export const SUBAGENT_EVENT_KINDS = ['completed', 'failed', 'interrupted', 'needs_input', 'question', 'blocker', 'update', 'stall_warning'] as const;
export type SubagentEventKind = (typeof SUBAGENT_EVENT_KINDS)[number];
export const isSubagentEventKind = (v: unknown): v is SubagentEventKind =>
  typeof v === 'string' && (SUBAGENT_EVENT_KINDS as readonly string[]).includes(v);

/** T-410: soft loop / no-progress warning categories for long-running child subagents. */
export const SUBAGENT_STALL_KINDS = ['repeated_error', 'consecutive_errors', 'repeated_call'] as const;
export type SubagentStallKind = (typeof SUBAGENT_STALL_KINDS)[number];

/** T-410: soft warning surfaced to parent when a child repeats errors or stops making progress (child stays running). */
export interface SubagentStallWarning {
  kind: SubagentStallKind;
  count: number;
  detail: string;
  at: string;
}

/** T-391: message kinds a child subagent can send upward via `reply_to_parent`. */
export const SUBAGENT_PARENT_MESSAGE_KINDS = ['update', 'question', 'blocker'] as const;
export type SubagentParentMessageKind = (typeof SUBAGENT_PARENT_MESSAGE_KINDS)[number];
export const isSubagentParentMessageKind = (v: unknown): v is SubagentParentMessageKind =>
  typeof v === 'string' && (SUBAGENT_PARENT_MESSAGE_KINDS as readonly string[]).includes(v);

/**
 * Three-level access restriction model for live QED subagents (T-393):
 * - `'full'` (Level 1, default): runs with board `agent_permissions` settings without extra restriction (never escalates `safe` to `full`).
 * - `'read-only'` (Level 2, «только чтение»): denies file-writing/editing/deleting tools, allows reading paths outside `cwd`
 *   (still blocking sensitive secret files) and running analysis scripts such as Python, with an explicit read-only warning.
 * - `'sandbox'` (Level 3, «только своя папка»): strict `cwd` isolation (`allowNonWorkspaceAccess: false`, `isPathWithinScope`)
 *   and allowlisted simple read-only shell commands only (no Python, no paths outside `cwd`). Legacy `mode: "plan"` maps here.
 */
export const SUBAGENT_ACCESS_LEVELS = ['full', 'read-only', 'sandbox'] as const;
export type SubagentAccessLevel = (typeof SUBAGENT_ACCESS_LEVELS)[number];
export const isSubagentAccessLevel = (v: unknown): v is SubagentAccessLevel =>
  typeof v === 'string' && (SUBAGENT_ACCESS_LEVELS as readonly string[]).includes(v);

const SUBAGENT_ACCESS_RANK: Record<SubagentAccessLevel, number> = {
  sandbox: 0,
  'read-only': 1,
  full: 2,
};

/** Returns the stricter (more restricted) of two subagent access levels: `sandbox < read-only < full`. */
export function narrowSubagentAccess(a: SubagentAccessLevel, b: SubagentAccessLevel): SubagentAccessLevel {
  return SUBAGENT_ACCESS_RANK[a] <= SUBAGENT_ACCESS_RANK[b] ? a : b;
}

/** Maps a requested `--mode` / MCP `mode` string to its canonical `SubagentAccessLevel` (fail-closed for legacy `plan`). */
export function subagentAccessFromMode(mode?: string): SubagentAccessLevel {
  if (mode === 'sandbox' || mode === 'plan') return 'sandbox';
  if (mode === 'read-only') return 'read-only';
  return 'full';
}

/**
 * Explicit system warning injected into Level 2 (`read-only`) subagents across Claude Code, Codex and Antigravity (T-393).
 * Free of `CMD_UNSAFE_RE` characters and `DONE_MARKER_RE` words.
 */
export const SUBAGENT_READONLY_WARNING =
  'Режим «только чтение» QED: инструменты прямой правки, записи и удаления файлов отключены. ' +
  'Чтение файлов вне рабочей папки с защитой секретных файлов и запуск скриптов анализа вроде Python разрешены. ' +
  'Предупреждение: Python и команды оболочки технически могут изменять файлы на диске — используй их аккуратно и строго на чтение, не создавай, не изменяй и не удаляй никаких файлов.';

/**
 * Strict sandbox system instruction for Level 3 (`sandbox`) subagents (T-393).
 * Free of `CMD_UNSAFE_RE` characters and `DONE_MARKER_RE` words.
 */
export const SUBAGENT_SANDBOX_RULE =
  'Режим «только своя папка» — жёсткая песочница QED: разрешено только чтение строго внутри рабочей папки без выхода наружу и без запуска Python и других интерпретаторов. ' +
  'Используй инструменты чтения файлов и простые безопасные команды чтения без блоков { } и перенаправлений. Верни итоговый ответ текстом.';

/** POST /api/sessions/subagent (PC only, `qed agent`): start or continue a live child subagent session. */
export interface CreateSubagentRequest {
  parent_session: string;
  /** CLI correlation id for recovering a lost POST response without submitting the prompt again. */
  request_id?: string;
  agent?: SubagentProgram;
  /** model / profile query or id */
  model?: string;
  /** Codex provider id when model belongs to a QED provider */
  provider?: string;
  /** short description for the parent chat plaque */
  desc?: string;
  prompt: string;
  /** existing child session id to continue */
  resume?: string;
  /** skip profile system prompt instructions */
  no_prompt?: boolean;
  effort?: ProfileLevel;
  mode?: string;
  /** working directory (defaults to parent's cwd) */
  cwd?: string;
  /** start asynchronously (`qed agent start`) */
  detach?: boolean;
  /** T-391: wake policy for event-driven delivery (`barrier` default, `each`, or `manual`) */
  wake_policy?: SubagentWakePolicy;
  /**
   * T-293, T-393: a role of the settings (`AgentRole.id` or its name, `qed agent --role`): its agent, model or profile,
   * level and rights — `agent`, `model`, `provider` then are refused; `effort` goes over the role's; for a role of
   * `advice`, defaults to `read-only` (and accepts `sandbox` / legacy `plan`, refusing writable modes)
   */
  role?: string;
  /** T-307: exact parent `tool_use_id` / Codex `callId` from the built-in MCP bridge for direct LiveAgentLayer plaque binding */
  tool_use_id?: string;
}

/** Response of POST /api/sessions/subagent (201 for new, 200 for resumed live child). */
export interface SubagentStartResponse {
  session: SessionInfo;
  session_id: string;
  agent: SubagentProgram;
  model?: string;
  choice_name?: string;
  instructions?: boolean;
  /** T-293: the role's name, when the subagent was called by a role */
  role?: string;
}

/** Response of GET /api/sessions/subagent/:id and GET /api/sessions/subagent/:id/wait. */
export interface SubagentWaitResponse {
  session_id: string;
  agent: SubagentProgram;
  status: SubagentStatus;
  result: string;
  error?: string;
  duration_ms?: number;
  usage?: ChatUsage;
  model?: string;
  /** T-349: short description of the subagent */
  description?: string;
  /** T-349: observed steps so far */
  steps?: number;
  /** T-349: last step summary */
  last?: string;
  /** T-349: redacted pending permission while `status === 'needs_input'` */
  permission?: SubagentPermission;
  /** T-349: short reason while `status === 'needs_input'` without a structured permission */
  needs_input_reason?: string;
  /** T-350: confirmed files explicitly attached by this finished non-read-only child subagent */
  files?: ChatFile[];
  /** T-391: internal lifecycle phase (`waiting_children`, `waiting_parent`, `finalizing`, etc.) */
  phase?: SubagentPhase;
  /** T-391: pending upward question/blocker when `phase === 'waiting_parent'` */
  pending_question?: { kind: 'question' | 'blocker'; message: string; at: string };
  /** T-391: configured wake policy for this child */
  wake_policy?: SubagentWakePolicy;
  /** T-410: soft loop / no-progress warning while the child keeps running */
  stall_warning?: SubagentStallWarning;
}

/** The chat of a session as the server holds it now: what a board gets when it opens the chat (`chat-open`). */
export interface ChatSnapshot {
  session: string;
  /** the number of the last change in it: a board that reconnects asks `since` it */
  seq: number;
  /** the latest items, at most CHAT_PAGE, oldest first */
  items: ChatItem[];
  /** older items exist (`chat-more`) */
  more: boolean;
  agents: ChatAgent[];
  /**
   * `ok` — the journal is read; `wait` — not there yet (the session has just started); `none` — no journal for this
   * session (Claude Code keeps none, or it is gone)
   */
  journal: ChatJournalState;
  /** the model of the last answer (`claude-opus-5-5`), as the journal tells it */
  model?: string;
  /** the permission mode (`bypassPermissions`, `plan`, `default`…), as the journal tells it */
  mode?: string;
  /** the tokens of the conversation per model (T-134): the money of a session on a provider; absent — no answer yet */
  usage?: ChatUsage;
}
export type ChatJournalState = 'ok' | 'wait' | 'none';

/** A change of a chat. A board applies the changes of one `chat-ops` message in order. */
export type ChatOp =
  /**
   * a new item — added at the end; or a new version of one with the same id — in its place; `replace` — the id of the
   * item this one takes the place of (the journal's text block over the text printed live, a queued message delivered)
   */
  | { op: 'put'; item: ChatItem; replace?: string }
  /**
   * more text of the text item `id` being printed (`live`): appended to its `text`. A board that has no such item, or
   * has one of another kind, skips it — the next `put` of that id carries the whole text
   */
  | { op: 'append'; id: string; text: string }
  /**
   * the item goes. `back` (T-079) — the person's message went back into Claude Code's input: Esc came before Claude
   * answered it, and Claude Code took it out of the conversation; the board that stopped Claude puts its text into the field
   */
  | { op: 'del'; id: string; back?: true }
  /** an agent appeared or changed */
  | { op: 'agent'; agent: ChatAgent }
  /** the model, the mode or the journal's state changed (only the fields given) */
  | { op: 'meta'; model?: string; mode?: string; journal?: ChatJournalState; usage?: ChatUsage };

/** Items in a snapshot and in a page of older ones. */
export const CHAT_PAGE = 200;
/** Items in the initial snapshot sent to a paired device (phone): smaller first payload; scrolling up loads older pages via `chat-more` (T-282). */
export const CHAT_DEVICE_PAGE = 80;
/** Changes the server keeps per chat for a board that reconnects (`chat-open` with `since`); older — a snapshot. */
export const CHAT_RING = 1000;
/** The longest input, result or answer text an item carries; longer — cut with «…». */
export const CHAT_TEXT_MAX = 4000;
/** The longest message the chat sends (`ChatSendRequest.text`). */
export const CHAT_SEND_MAX = 100_000;
/** The longest task prompt accepted by live subagents (`POST /api/sessions/subagent`, `qed agent --prompt-file`, T-306). */
export const SUBAGENT_PROMPT_MAX = 500_000;

/**
 * The drafts of the chat field (T-148, `BoardSettings.draft_sync`): the longest text a board sends as a draft — a longer
 * one stays on its own board; the server keeps at most DRAFTS_MAX sessions' drafts, the one changed longest ago goes first.
 */
export const DRAFT_TEXT_MAX = CHAT_SEND_MAX;
/** Max combined characters of draft text + pasted TXT attachments shared over WS `draft` (T-148, T-406). */
export const DRAFT_PASTES_CHARS_MAX = 250_000;
export const DRAFTS_MAX = 200;

/** A pasted long text attached to a chat draft and synced with its `[Файл N]` placeholder (T-406). */
export interface DraftPaste {
  id: string;
  index: number;
  token: string;
  name: string;
  text: string;
}

/** A pasted long text sent with a chat message (`ChatSendRequest.pastes`, T-406). */
export interface ChatPasteInput {
  token: string;
  name: string;
  text: string;
}

/** Maximum pasted TXT attachments in one chat message (T-406). */
export const CHAT_PASTES_MAX = 8;
/** Maximum UTF-8 bytes of one pasted TXT attachment (T-406). */
export const CHAT_PASTE_BYTES_MAX = 5 * 1024 * 1024;
/** Maximum combined UTF-8 bytes of all pasted TXT attachments in one message (T-406). */
export const CHAT_PASTES_BYTES_MAX = 20 * 1024 * 1024;

/**
 * POST /api/sessions/:id/chat — the person writes to Claude from the chat. `text` — pasted into Claude Code's input
 * as one paste (`ESC[200~ … ESC[201~`), then Enter: a message, a slash command (`/model opus`, `/effort high`,
 * `/compact`) — the same as typed there; while Claude works it waits in Claude Code's queue. `key: 'esc'` — Esc: stops
 * Claude; it goes only while Claude works (`running`) and not twice within 2 s — else nothing is written and the answer
 * is the same 204 (a second Esc in Claude Code clears its input or opens the rewind of the conversation, T-079). Esc
 * before Claude answered puts the message back (`del` with `back`). 409 — the session takes no input (over, or a window of Claude Code is open in the terminal: `needs_input`).
 * `images` (T-064) — pictures pasted into the chat's field: the server keeps each as a file and pastes their paths after
 * the text — Claude Code takes a pasted path of a picture for the picture itself (`[Image #1]`, as dragged in); `text`
 * may then be empty.
 */
/** A non-image file attached by the person to a chat message (T-405). */
export interface ChatUploadFile {
  /** Original file name from the user's device/OS (sanitized on the server). */
  name: string;
  /** Optional browser-reported MIME type (informational only). */
  mime?: string;
  /** Raw file bytes encoded as base64. */
  data: string;
}

export interface ChatSendRequest {
  text?: string;
  /** each — the bytes of a png, jpeg, gif or webp in base64; ≤ CHAT_IMAGES_MAX, together ≤ CHAT_IMAGES_BYTES_MAX */
  images?: string[];
  /** non-image files attached to the message (T-405): saved in the session folder, absolute paths passed to the agent */
  files?: ChatUploadFile[];
  /** pasted long texts referenced by `[Файл N]` placeholders in `text` (T-406) */
  pastes?: ChatPasteInput[];
  /** optional delivery mode override (`'file'` | `'inline'`); defaults to board setting `long_paste_mode` */
  paste_mode?: LongPasteMode;
  key?: 'esc';
}

/**
 * POST /api/sessions/:id/rewind (T-078, T-212, T-326): the conversation rewound to item `to` — to before the person's
 * message (a `ChatUserItem`: it and all after it go), or to an item of the agent (a text, a call, an agent, a question,
 * a plan: it stays with its step — the calls of that answer and their results — and all after it goes). Works across
 * Claude Code, Codex and Antigravity: the erased tail leaves the chat on every board and the model's memory, after any
 * later resume too. While the agent works, a window is open or another rewind is in flight — 409; a non-rewindable row
 * (note, live text, queued message, before /clear) — 409.
 */
export interface ChatRewindRequest {
  to: string;
  /** revert edits made strictly after `to` (`checkpoints` for Claude Code person messages; `diffs` for Codex/Antigravity messages and agent items) */
  files?: boolean;
}

export interface ChatRewindResponse {
  /** the person's message's text — the field takes it; '' — a rewind to an item of the agent */
  text: string;
  /** the files went back too */
  files: boolean;
  /** pasted TXT attachments recovered for the rewound user message when still on disk (T-406) */
  pastes?: DraftPaste[];
  /** non-fatal warning when the conversation was cut, e.g. the chat feed failed to refresh (ВР1) */
  warning?: string;
}

/** The kinds of pictures the chat sends: what Claude Code takes from a pasted path (png, jpg/jpeg, gif, webp). */
export const CHAT_IMAGE_TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
/** Pictures in one message from the chat. */
export const CHAT_IMAGES_MAX = 8;
/** The bytes of all the pictures of one message (Claude Code makes each smaller for Claude itself). */
export const CHAT_IMAGES_BYTES_MAX = 20 * 1024 * 1024;
/** Total attachments (pictures + non-image files) allowed in one chat message (T-405). */
export const CHAT_ATTACHMENTS_MAX = 8;
/** Total bytes of all attachments (pictures + non-image files) in one chat message (T-405). */
export const CHAT_ATTACHMENTS_BYTES_MAX = 25 * 1024 * 1024;

/**
 * POST /api/sessions/:id/answer — the board answers what the `PreToolUse` hook holds (`ChatQuestionItem.ask`,
 * `ChatPlanItem.ask`) or what the `PermissionRequest` hook holds (`SessionPermission.ask`). The first answer counts,
 * from any board; a later one, or one for an ask that is gone → 409. A question: `answers` (question → chosen option
 * labels joined by «, », or own words). The plan: `approve: true`, or `approve: false` with the person's `feedback`.
 * A permission: `approve: true` — allowed; `approve: false` — denied, Claude reads `feedback` (none — a line that it
 * may not go round). `terminal: true` — let it go: Claude Code shows its own window in the terminal, and the person
 * answers there.
 */
export interface ChatAnswerRequest {
  ask: string;
  answers?: Record<string, string>;
  approve?: boolean;
  feedback?: string;
  terminal?: boolean;
}

/** The header Claude Code's http hooks of the board's sessions send: env QED_SESSION of the pty (`chatHooks`). */
export const CHAT_SESSION_HEADER = 'x-qed-session';
/**
 * Claude Code holds each batch of printed text until the MessageDisplay hook answers: the server answers at once, and
 * after this long (s) Claude Code shows the text without it — a busy server does not hold the terminal longer.
 */
export const DISPLAY_HOOK_TIMEOUT_S = 1;
/** The PreToolUse hook of a question or the plan waits for the person this long (s), then Claude Code shows its window. */
export const ASK_HOOK_TIMEOUT_S = 86_400;
/**
 * The PermissionRequest hook (every tool, T-095): a permission waits for the person this long (s) — Claude Code shows
 * its own window in the terminal meanwhile, so a server that hangs holds nothing up. The plan's is answered at once.
 */
export const PERMISSION_HOOK_TIMEOUT_S = 86_400;
/**
 * The sleep gate (T-101): a call waits for the reset of the limit this long at most (s) — the week resets within 7 days.
 * A timed-out hook does not block (Claude Code goes on with the call): the gate holds the next one again.
 */
export const GATE_HOOK_TIMEOUT_S = 8 * 86_400;
/**
 * The SubagentStart hook (T-153): the server answers at once from what it holds in memory; after this long (s) the
 * subagent starts without the profile's instructions.
 */
export const SUBAGENT_HOOK_TIMEOUT_S = 5;
/**
 * The synchronous home-root/system write guard hook (T-376, `POST /hook/guard`): runs only for file-writing and shell
 * tools and answers immediately without holding.
 */
export const GUARD_HOOK_TIMEOUT_S = 10;
/** Claude Code tools inspected by `POST /hook/guard` (separate matchers, never `|`, T-376). */
export const CLAUDE_HOME_GUARD_TOOLS = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Bash', 'PowerShell'] as const;
/**
 * Claude Code's cap of a hook's `additionalContext` (https://code.claude.com/docs/en/hooks «capped at 10,000 characters»): a
 * longer one it saves to a file and gives the model the path and a 2 000-character preview, without asking it to read.
 */
export const HOOK_CONTEXT_MAX = 10_000;

/**
 * POST /hook/subagent-call (T-367, PC only): applies the session's active profile outgoing transform
 * (`layout_switch` and/or `send_mode=file`) to a built-in engine subagent prompt (Antigravity `invoke_subagent`/
 * `send_message`/`swarm` or Claude Code `Agent`/`Task`/`SendMessage`), saving temporary files and recording
 * readable originals in `MessageOriginals`.
 */
export interface SubagentCallDeliveryRequest {
  /** text to send to the subagent (after any engine-specific rules like `agentReportRule`) */
  text: string;
  /** readable original text to store in `MessageOriginals` when transformed (defaults to `text`) */
  original?: string;
  /** fallback working directory when session info lacks cwd */
  cwd?: string;
  /** engine invoking the hook */
  engine?: 'claude' | 'antigravity';
  /** true when target subagent does not inherit parent's system prompt (Antigravity non-`self` subagents) */
  external_system_prompt?: boolean;
  /** T-373: built-in tool name (`invoke_subagent`, `send_message`, `swarm`, `Agent`, `Task`, `SendMessage`) */
  tool?: string;
  /** T-373: built-in subagent type (`TypeName` in Antigravity, `subagent_type` in Claude Code) */
  subagent_type?: string;
}

export interface SubagentCallDeliveryResponse {
  /** true when `text` was transformed by `layout_switch` and/or `send_mode=file` */
  transformed: boolean;
  /** text to hand to the built-in subagent */
  text: string;
  /** temporary file path created when `send_mode=file`, if any */
  file?: string;
  /** T-373: true when ordinary built-in subagents are blocked in favor of live QED board subagents */
  deny?: boolean;
  /** T-373: explanation instructing the model to invoke QED board subagents instead */
  reason?: string;
}

// ---------- hooks → server --------------------------------------------------

/** `stop-failure` — Claude Code's StopFailure: the turn ended on an API error instead of a Stop (T-100). */
export type HookEvent = 'session-start' | 'user-prompt-submit' | 'stop' | 'stop-failure' | 'notification' | 'session-end';

/** Body of POST /hook sent by `qed hook <event>` (SPEC §«Сессии, обработчики, живое состояние»). */
export interface HookIngest {
  event: HookEvent;
  session_id: string;
  task: string | null;
  cwd: string;
  /** raw hook JSON from Claude Code stdin */
  payload: Record<string, unknown>;
  /** derived by `qed hook` */
  state?: SessionState;
  last_message?: string;
  /** Stop: `extractAsk(last_assistant_message)`; '' = Claude asks nothing (clears the previous one) */
  last_ask?: string;
  /** state `background`: kinds of the work Claude waits for (`SessionFile.background_kinds`) */
  background_kinds?: string[];
  /** env QED_SESSION of the pty the hook ran in: after `/clear` Claude Code issues a new session_id,
   *  this lets the server keep the new id on the same terminal tab */
  qed_session?: string;
}

/**
 * Body of POST /hook/agents, sent by `qed hook agents` — the command of `subagentStatusLine` in the settings of the
 * board's sessions (`sessionSettings`, SPEC §«Сессии, обработчики, живое состояние»). Claude Code runs it 0.3 s after its agents panel gets a row and every
 * 5 s while it has any, the rows as JSON on stdin; the command tells how many there are and prints nothing.
 */
export interface AgentsIngest {
  /** Claude Code's session id (`session_id` of its JSON); absent when it sent none */
  session_id?: string;
  /** env QED_SESSION of the pty the command ran in: the board's terminal of the session */
  qed_session?: string;
  /** rows of the panel: the entries of `tasks` in Claude Code's JSON */
  rows: number;
  /** running subagents among `tasks` (excluding completed rows and shell/monitor tasks; T-273) */
  running?: number;
}

/** One window of Claude Code's `statusLine` `rate_limits` (T-273). */
export interface LiveLimitWindow {
  kind: 'five_hour' | 'seven_day';
  /** used share, % (0.1 % precision from Anthropic API response headers) */
  used: number;
  /** ISO time the window resets, rounded to the minute; null when absent */
  resets_at: string | null;
}

/**
 * Body of POST /hook/limits, sent by `qed hook status` — the command of `statusLine` in the settings of the board's
 * sessions (`sessionSettings`, T-273). Claude Code passes `rate_limits.five_hour` and `seven_day` from Anthropic API
 * response headers on every assistant message (300 ms debounce).
 */
export interface LiveLimitsIngest {
  /** Claude Code's session id (`session_id` of its JSON); absent when it sent none */
  session_id?: string;
  /** env QED_SESSION of the pty the command ran in: the board's terminal of the session */
  qed_session?: string;
  /** live windows reported by Claude Code (`five_hour`, `seven_day`) */
  windows: LiveLimitWindow[];
}

/**
 * Claude Code tells its agents panel every 5 s while the panel has rows and never tells an empty one: after the last
 * row goes (~30 s after its agent ended, later while the agent's background commands run) it falls silent, and so it
 * does while a dialog covers the panel. Silence this long means no agents (SPEC §«Сессии, обработчики, живое состояние»).
 */
export const AGENTS_SILENCE_MS = 7_000;

// ---------- WebSocket ---------------------------------------------------------

export type ServerMessage =
  | { type: 'state'; state: AppState; seq?: number }
  /** incremental resume completed (`?since=<seq>&repo=<root>` or wake from hidden parking, T-282): missed deltas went right before this */
  | { type: 'state-sync'; seq: number }
  | { type: 'task'; task: Task }
  | { type: 'task-removed'; id: string }
  | { type: 'record'; record: RecordSummary }
  | { type: 'session'; session: SessionInfo }
  /** `session-removed` serves both lists: session ids are unique across projects */
  | { type: 'session-removed'; id: string }
  /**
   * a session of another project changed (T-030; `session` is the open project's alone — its task ids repeat across
   * projects): live — the board keeps it in `away`, ended or crashed — drops it from there
   */
  | { type: 'away'; session: AwaySession }
  /** manual order of sessions changed (~/.qed/session-order.json, T-324) */
  | { type: 'session-order'; order: SessionOrder }
  /** pty output chunk, base64 of raw bytes */
  | { type: 'term'; session: string; data: string }
  /** sent once after attach, before any `term` of that attach: the screen to write into a reset terminal (snapshot
   *  of the server's mirror: history, alternate screen, modes, cursor; raw recent output when it has none), base64.
   *  `cols`/`rows` — the size of the snapshot: written into a terminal of another size it wraps and scrolls wrong */
  | { type: 'term-scrollback'; session: string; data: string; cols?: number; rows?: number }
  | { type: 'link-result'; task: string; ok: boolean; error?: string }
  /** the release of a task of the open project changed (T-067): `release` null — its state file is gone */
  | { type: 'release'; task: string; release: ReleaseRun | null }
  /** tasks of the open project actively merging or running merge checks changed (T-378) */
  | { type: 'merging'; tasks: ActiveMergeEntry[] }
  /** the pictures of a task of the open project (T-094): its file names in order; [] — none */
  | { type: 'task-images'; task: string; files: string[] }
  /** Codex / Antigravity changed: connected, a check ended, a login from the board went through (T-072) */
  | { type: 'helpers'; helpers: HelperInfo[] }
  /** fresh limits of the connected models (T-072): the board needs not poll while it is connected */
  | { type: 'helper-limits'; limits: HelperLimitsResponse }
  /** Antigravity's model list updated (T-363: plan change in limits, session discovery, or refresh) */
  | { type: 'agy-models'; agy_models: AgyModelsResponse }
  /** Official harness accounts changed (active switch, added, removed, updated quotas, T-418) */
  | { type: 'accounts'; accounts: AccountsResponse }
  /** In-flight account login wizard step changed (T-418) */
  | { type: 'account-login'; agent: AgentKind; login: AccountLoginView | null }
  /** the sleep at the limit began, moved its wake-up or ended (T-101): null — the agents are awake */
  | { type: 'limit-sleep'; sleep: LimitSleep | null }
  /** the same of the sessions on Codex, at Codex's own limit (T-232) */
  | { type: 'codex-limit-sleep'; sleep: LimitSleep | null }
  /** the same of the sessions on Antigravity, at its own limit (T-249) */
  | { type: 'agy-limit-sleep'; sleep: LimitSleep | null }
  /** a newer release found, the update went a step further or ended (T-184) */
  | { type: 'update'; update: UpdateState }
  | { type: 'toast'; level: 'info' | 'warn' | 'error'; message: string }
  | { type: 'error'; message: string }
  /** the answer to the board's `ping` (`seq` on `?slim=1` sockets keeps the board's resume cursor exact) */
  | { type: 'pong'; seq?: number }
  /** to the PC board only: the access from other devices changed (a pairing request, a device online, the certificate) */
  | { type: 'remote'; remote: RemoteStatus }
  /** to this device's own sockets only (T-341): its DeviceInfo changed (permissions, mini-agent, push) */
  | { type: 'me'; device: DeviceInfo }
  /** board settings changed (`PATCH /api/settings`, T-364): live sync across connected PC, MacBook and phone boards */
  | { type: 'settings'; settings: SettingsResponse }
  /** the chat of a session as it is now: the answer to `chat-open` (and after a gap the board cannot fill) */
  | { type: 'chat'; snapshot: ChatSnapshot }
  /**
   * changes of a chat the board opened, `seq` — the number of this message: a board applies it when it is its own seq + 1,
   * otherwise it asks `chat-open` with `since` its own seq (the server sends what is missing or a new snapshot)
   */
  | { type: 'chat-ops'; session: string; seq: number; ops: ChatOp[] }
  /** older items: the answer to `chat-more`, oldest first; `more` — still older ones exist */
  | { type: 'chat-older'; session: string; before: string; items: ChatItem[]; more: boolean }
  /** the conversation of one agent (its journal), the answer to `chat-agent`: at most CHAT_PAGE latest items */
  | { type: 'chat-agent'; session: string; agent: string; items: ChatItem[]; more: boolean }
  /**
   * the drafts of the chat field (T-148): on connect, after `state`, and to every board when `draft_sync` is switched.
   * `on` false — `drafts` is empty and the board sends none. `drafts` — by session; '' — the draft was emptied
   * (sent, wiped) on some board: a board still holding the old text takes '' too
   */
  | { type: 'drafts'; on: boolean; drafts: Record<string, string>; draftPastes?: Record<string, DraftPaste[]> }
  /** another board changed the draft of a session (its `draft`) */
  | { type: 'draft'; session: string; text: string; pastes?: DraftPaste[] }
  /**
   * the server took this board's `draft` (or dropped it: the setting off, the session gone): one per `draft`, in order —
   * a `draft` of another board that comes before it is older than this board's own text
   */
  | { type: 'draft-ack'; session: string };

export type ClientMessage =
  | { type: 'attach'; session: string }
  | { type: 'detach'; session: string }
  /** keystrokes, utf-8 string */
  | { type: 'input'; session: string; data: string }
  | { type: 'resize'; session: string; cols: number; rows: number }
  /** is the connection alive (after the phone wakes, every HEARTBEAT_MS): the server answers `pong` */
  | { type: 'ping' }
  /** the board is visible / hidden (and optionally focused / had trusted user input / client platform, T-316) */
  | { type: 'presence'; visible: boolean; focused?: boolean; active?: boolean; client?: PresenceClientKind }
  /**
   * follow the chat of a session: the server answers with `chat` (a snapshot), or — `since` given and its changes after
   * it still kept (CHAT_RING) — with the `chat-ops` the board missed; then the changes as they come
   */
  | { type: 'chat-open'; session: string; since?: number }
  | { type: 'chat-close'; session: string }
  /** items older than the item `before` (a page of CHAT_PAGE) → `chat-older` */
  | { type: 'chat-more'; session: string; before: string }
  /** the conversation of the agent `agent` → `chat-agent` */
  | { type: 'chat-agent'; session: string; agent: string }
  /**
   * the draft of a session's chat field now (T-148; '' — emptied), at most DRAFT_TEXT_MAX characters; only while the
   * server said `drafts` with `on` true → `draft-ack` to this board, `draft` to the others
   */
  | { type: 'draft'; session: string; text: string; pastes?: DraftPaste[] };

// ---------- terminal stall journal ----------------------------------------------

/**
 * What made a terminal look frozen (POST /api/diag → a line in `~/.qed/diag.jsonl`): a gap between frames of a
 * visible board (`frame-gap`), a long main-thread task (`long-task`), a lost GPU context of a terminal (`webgl-lost`),
 * a WebSocket reconnect (`ws-reconnect`); the server adds stalls of its own event loop (`server-stall`). And how long a
 * page took to show the board with its data (`board-load`, T-041): a slow launch on a phone is a line, not a guess.
 * And how long a page that came back after a while hidden showed what it had before (`wake`, T-227): `ms` — until the
 * server's first word on a connection that lives (a pong of the old one, the state of a new one), `what` — how.
 */
export type DiagKind = 'frame-gap' | 'long-task' | 'webgl-lost' | 'ws-reconnect' | 'server-stall' | 'board-load' | 'wake';

export interface DiagEvent {
  kind: DiagKind;
  /** when it happened, ISO 8601 */
  at: string;
  /** how long it lasted, ms (`board-load`: from the start of the page to its first `state`) */
  ms?: number;
  /** the terminal's session, when one is concerned */
  session?: string;
  /** `board-load`: ms until the board's code ran — the page and its scripts had loaded */
  page?: number;
  /** `board-load`: KB the page and its requests took over the network (0 — all from the browser's cache) */
  kb?: number;
}

export interface DiagRequest {
  events: DiagEvent[];
}

// ---------- helpers ------------------------------------------------------------

/** env of a session's pty; a chat (`task: null`) gets no QED_TASK — its hooks see no task. */
export function sessionEnvFor(task: string | null, sessionId: string, port: number, repo: string): Record<string, string> {
  const env: Record<string, string> = { QED_SESSION: sessionId, QED_PORT: String(port), QED_REPO: repo, QED_CWD: repo };
  return task ? { QED_TASK: task, ...env } : env;
}

/** Skill names as installed in ~/.claude/skills (Claude Code resolves `/<folder>`), SPEC §«Навыки». */
export const SKILL_TASK = 'qed-task';
export const SKILL_DONE = 'qed-done';

/**
 * Built-in QED skills (T-351): core board skills power cards, reviews, closing and releases and can never be disabled;
 * optional skills can be toggled off in Settings → «Навыки и инструменты» without deleting their files in `skills/`.
 */
export const CORE_SKILLS = ['qed-task', 'qed-done', 'qed-review', 'qed-release'] as const;
export type CoreSkillName = (typeof CORE_SKILLS)[number];
export const OPTIONAL_SKILLS = ['qed-visual', 'qed-notify', 'qed-device', 'qed-later', 'qed-agent', 'qed-dispatch'] as const;
export type OptionalSkillName = (typeof OPTIONAL_SKILLS)[number];
/** Canonical order of all built-in skills (matches `SKILL_NAMES` of `qed install`). */
export const BUILTIN_SKILLS = [
  'qed-task',
  'qed-done',
  'qed-release',
  'qed-review',
  'qed-agent',
  'qed-dispatch',
  'qed-notify',
  'qed-later',
  'qed-visual',
  'qed-device',
] as const;
export type BuiltinSkillName = (typeof BUILTIN_SKILLS)[number];

export function isCoreSkill(v: unknown): v is CoreSkillName {
  return typeof v === 'string' && (CORE_SKILLS as readonly string[]).includes(v);
}
export function isOptionalSkill(v: unknown): v is OptionalSkillName {
  return typeof v === 'string' && (OPTIONAL_SKILLS as readonly string[]).includes(v);
}
export function isBuiltinSkill(v: unknown): v is BuiltinSkillName {
  return typeof v === 'string' && (BUILTIN_SKILLS as readonly string[]).includes(v);
}
/** Core skills are always enabled, even if hand-edited into `settings.json`. */
export function isSkillDisabled(settings: Pick<BoardSettings, 'disabled_skills'> | null | undefined, name: BuiltinSkillName): boolean {
  return isOptionalSkill(name) && Array.isArray(settings?.disabled_skills) && settings.disabled_skills.includes(name);
}

/** Only names explicitly blocked in the local board settings. */
export function mcpDenyRules(names: readonly string[] = []): string[] {
  return names.flatMap((name) => [`mcp__${name}`, `mcp__${name}__*`]);
}

/** Built-in QED MCP server name exposed to Claude Code, Codex and Antigravity sessions (T-307). */
export const QED_MCP_SERVER_NAME = 'qed';
/** Tool names exposed by the built-in QED MCP bridge (`/mcp?session=<id>`) to root chats. */
export const QED_MCP_TOOLS = [
  'call_agent',
  'start_agent',
  'wait_agent',
  'send_to_agent',
  'read_agent',
  'stop_agent',
  'list_agents',
  'list_chats',
  'read_chat',
  'send_to_chat',
  'watch_chat',
  'close_chat',
  'attach_file',
] as const;
/** Child-only tools exposed by the built-in QED MCP bridge to subagent sessions (T-391). */
export const QED_MCP_CHILD_TOOLS = ['reply_to_parent'] as const;
/** All tool names handled by the built-in QED MCP bridge (for Codex tool preapproval and non-plaque filtering). */
export const QED_MCP_ALL_TOOLS = [...QED_MCP_TOOLS, ...QED_MCP_CHILD_TOOLS] as const;
export type QedMcpTool = (typeof QED_MCP_ALL_TOOLS)[number];
/** Full MCP tool name for a QED bridge tool (`mcp__qed__call_agent`, etc.). */
export const qedMcpToolName = (tool: QedMcpTool): string => `mcp__${QED_MCP_SERVER_NAME}__${tool}`;
/** Streamable HTTP MCP URL for a live QED session (`http://127.0.0.1:<port>/mcp?session=<id>`). */
export const qedMcpUrl = (port: number, sessionId: string): string => `http://${DEFAULT_HOST}:${port}${ROUTES.mcp}?session=${encodeURIComponent(sessionId)}`;

/** T-410: short launch rule preventing giant full-file / full-log dumps across Claude Code, Codex and Antigravity. */
export const LARGE_OUTPUT_READ_RULE =
  'Крупные файлы и выводы команд читай диапазонами строк или фильтрами и дочитывай по необходимости — не выводи весь файл или длинный лог целиком.';

/** Explain how to launch a visible child without disabling third-party MCP servers (when `board_subagents` is off). */
export const QED_SUBAGENT_RULE =
  'Чтобы открыть субагента в отдельном чате доски QED, используй MCP `qed` (`start_agent`, `call_agent`, `wait_agent`, `send_to_agent`, `read_agent`, `stop_agent`, `list_agents`) или команду `qed agent` (список — `qed agent --list`).';

const QED_EVENT_DRIVEN_CLAUSE =
  'В событийном режиме запускай субагентов через `start_agent` (политика `wake_policy`: `"barrier"` по умолчанию на группу, `"each"` — сразу по каждому, `"manual"` — без автопробуждения) и освобождай ход без блокирующего `wait_agent` — доска сама разбудит тебя скрытым уведомлением со сводкой итогов (полный отчёт — `read_agent`, уточнение — `send_to_agent`, остановка — `stop_agent`). ';

const QED_COMPAT_WAIT_CLAUSE =
  'Для одного субагента используй `call_agent`, для параллельной работы — `start_agent` и `wait_agent` (уточнение — `send_to_agent`, чтение полного отчёта — `read_agent`, остановка — `stop_agent`). ';

/** Mandatory board-subagent rule injected when `board_subagents` is enabled (default, T-373, T-393, T-391). */
export const QED_BOARD_SUBAGENT_RULE =
  'В настройках доски QED включён приоритет субагентов доски: всех обычных субагентов (включая свою модель и свою среду) обязательно запускай через живых субагентов доски — MCP `qed` (`start_agent`, `call_agent`, `wait_agent`, `send_to_agent`, `read_agent`, `stop_agent`, `list_agents`) или команду `qed agent` (список — `qed agent --list`), а не встроенные субагенты программы (`Agent`/`Task`, `invoke_subagent`, `spawn_agent`). ' +
  'Если не указывать `agent` и `model`, откроется живой субагент текущей среды и модели с наследованием профиля. ' +
  'По умолчанию (без `mode`) субагент получает права из настроек доски без урезания — даже для анализа и чтения; не ограничивай его по своей инициативе. ' +
  'Ограничивай `mode` только по прямой просьбе пользователя (или для роли «только совет»): «только чтение / без правок / ничего не меняй» → `mode: "read-only"` (инструменты записи, правки и удаления отключены, но разрешены чтение вне рабочей папки с защитой секретов и скрипты анализа вроде Python; предупреждение: Python и shell-скрипты технически могут менять диск — использовать аккуратно и строго на чтение); «только своя папка / в песочнице / из папки не выходи» → `mode: "sandbox"` (строго своя папка и белый список простых команд чтения без Python). ' +
  'Специальные встроенные субагенты, которые текстовый субагент не заменит (например, `image-generator` в Antigravity), оставляй встроенными.';

/** Returns the session subagent routing rule according to `board_subagents` and active delivery mode (T-391). */
export function qedSubagentRule(boardSubagents = true, opts?: { eventDriven?: boolean }): string {
  const base = boardSubagents ? QED_BOARD_SUBAGENT_RULE : QED_SUBAGENT_RULE;
  const delivery =
    opts?.eventDriven === true
      ? QED_EVENT_DRIVEN_CLAUSE.trimEnd()
      : opts?.eventDriven === false
        ? QED_COMPAT_WAIT_CLAUSE.trimEnd()
        : '';
  return delivery ? `${base} ${delivery}` : base;
}

/** Special built-in Antigravity subagent `TypeName` values that a text board subagent cannot replace (T-373). */
export const AGY_BUILTIN_SUBAGENT_EXCEPTIONS = ['image-generator', 'browser-subagent', 'browser_subagent'] as const;

/** Special built-in Claude Code `subagent_type` values reserved for internal non-general flows (T-373). */
export const CLAUDE_BUILTIN_SUBAGENT_EXCEPTIONS = ['statusline-setup'] as const;

/** True when an Antigravity `invoke_subagent` `TypeName` must always remain built-in (never blocked or transformed). */
export function isAgyBuiltinSubagentException(typeName: string | undefined): boolean {
  const norm = typeName?.trim().toLowerCase() ?? '';
  return !!norm && (AGY_BUILTIN_SUBAGENT_EXCEPTIONS as readonly string[]).includes(norm);
}

/** True when a Claude Code `Agent`/`Task` `subagent_type` must always remain built-in (never blocked by board priority). */
export function isClaudeBuiltinSubagentException(subagentType: string | undefined): boolean {
  const norm = subagentType?.trim().toLowerCase() ?? '';
  return !!norm && (CLAUDE_BUILTIN_SUBAGENT_EXCEPTIONS as readonly string[]).includes(norm);
}

/** Denial explanation for ordinary Antigravity `invoke_subagent` calls when `board_subagents` is enabled (T-373, T-393). */
export const AGY_BOARD_SUBAGENT_DENY_REASON =
  'В настройках доски QED включён приоритет субагентов доски: обычные встроенные субагенты отключены. ' +
  'Запусти живого субагента доски через MCP `qed`: `call_agent` (один запуск с ожиданием), `start_agent` + `wait_agent` (параллельно или в фоне), `list_agents` (модели и роли). ' +
  'Если не указывать `agent` и `model`, откроется субагент текущей среды и модели с наследованием профиля; по умолчанию (без `mode`) он получает права из настроек доски без урезания — ограничивай через `mode: "read-only"` или `mode: "sandbox"` только по прямой просьбе пользователя. ' +
  'Если MCP `qed` недоступен, используй команду `qed agent`. Специальные встроенные субагенты (например, `image-generator`) остаются доступны как обычно.';

/** Denial explanation for ordinary Claude Code `Agent`/`Task` calls when `board_subagents` is enabled (T-373, T-393). */
export const CLAUDE_BOARD_SUBAGENT_DENY_REASON =
  'В настройках доски QED включён приоритет субагентов доски: обычные встроенные субагенты (`Agent`/`Task`) отключены. ' +
  'Запусти живого субагента доски через MCP `qed`: `mcp__qed__call_agent` (запуск с ожиданием), `mcp__qed__start_agent` + `mcp__qed__wait_agent` (параллельно или в фоне), `mcp__qed__list_agents` (модели и роли; при отложенной загрузке найди их через `ToolSearch` по `mcp__qed__`). ' +
  'Если не указывать `agent` и `model`, откроется субагент текущей среды и модели с наследованием профиля; по умолчанию (без `mode`) он получает права из настроек доски без урезания — ограничивай через `mode: "read-only"` или `mode: "sandbox"` только по прямой просьбе пользователя. Запасной вариант — команда `qed agent`.';

/** Denial explanation when a child subagent already reached `SUBAGENT_DEPTH_MAX` (no MCP bridge attached, T-373). */
export const BOARD_SUBAGENT_DEPTH_DENY_REASON =
  `Достигнута максимальная глубина вложенности субагентов доски QED (${SUBAGENT_DEPTH_MAX}): запуск новых встроенных и дочерних субагентов запрещён — выполни задачу напрямую в текущем агенте.`;

/** Per-session hooks, opt-in MCP exclusions and optional QED style. Default leaves the owner's outputStyle alone. */
export function sessionSettings(agentsCommand: string, port?: number, style?: AnswerStyle, statusCommand?: string, blockedMcps?: readonly string[]): string {
  const settings: Record<string, unknown> = {
    subagentStatusLine: { type: 'command', command: agentsCommand },
    permissions: { deny: mcpDenyRules(blockedMcps) },
  };
  if (statusCommand) settings.statusLine = { type: 'command', command: statusCommand };
  if (style && style !== 'default') settings.outputStyle = OUTPUT_STYLE_NAME[style];
  if (port) settings.hooks = chatHooks(port);
  return JSON.stringify(settings);
}

/**
 * Claude Code's own http hooks of the board's sessions (T-053): no process per call, the body is the hook's input.
 * `MessageDisplay` — the text while it is printed (the server answers `{}` at once; DISPLAY_HOOK_TIMEOUT_S);
 * `PreToolUse` of AskUserQuestion / ExitPlanMode — the call waits for the board's answer (ASK_HOOK_TIMEOUT_S), no window
 * in the terminal meanwhile; `PermissionRequest` of every tool (PERMISSION_HOOK_TIMEOUT_S) — of ExitPlanMode it is the
 * plan's decision itself: answered `{}` the held PreToolUse lets Claude Code ask its permission, and the server answers
 * that at once with the board's decision and the permission mode the session had before the plan (`setMode`). An
 * approval through PreToolUse alone would lose the session's previous mode, leaving the choice to Claude Code
 * (checked on 2.1.310). Of AskUserQuestion — `{}` at once (its window is the question). Of any other tool (T-095) — the
 * permission waits for the board's buttons while Claude Code shows the same question in its window: the first answer
 * counts; one given in the window leaves the request open (checked on 2.1.310), the server learns it from the journal.
 * Each request names its terminal: the header CHAT_SESSION_HEADER = env QED_SESSION of the pty (Claude Code puts in
 * only the variables `allowedEnvVars` lists). A server that does not answer — Claude Code goes on as without the hook.
 * The sleep gate (T-101, GATE_HOOK_TIMEOUT_S): `PreToolUse` of every tool — the agents' too, they run in the same
 * process — and `UserPromptSubmit` (the person's message, the return of background work) go to `ROUTES.hookGate`: `{}`
 * at once, held while the agents sleep at the limit. Hooks of one event run side by side: a question held at the gate
 * still shows in the chat, its call waits for both.
 * `SubagentStart` of every agent (T-153, SUBAGENT_HOOK_TIMEOUT_S) → `ROUTES.hookSubagent`: the instructions of the
 * session's profile reach each subagent as context at its start (checked on 2.1.316: the subagent read them).
 */
export function chatHooks(port: number): Record<string, unknown> {
  const base = `http://${DEFAULT_HOST}:${port}`;
  const hook = (route: string, timeout: number) => ({
    type: 'http',
    url: `${base}${route}`,
    timeout,
    headers: { [CHAT_SESSION_HEADER]: '$QED_SESSION' },
    allowedEnvVars: ['QED_SESSION'],
  });
  // one matcher per tool, no `|`: a `claude.cmd` shim runs under `cmd.exe /c`, and the escaped quotes of the JSON leave a
  // `|` outside cmd's quotes — a pipe
  return {
    MessageDisplay: [{ hooks: [hook(ROUTES.hookDisplay, DISPLAY_HOOK_TIMEOUT_S)] }],
    PreToolUse: [
      ...['AskUserQuestion', 'ExitPlanMode', 'Agent', 'Task'].map((matcher) => ({ matcher, hooks: [hook(ROUTES.hookAsk, ASK_HOOK_TIMEOUT_S)] })),
      ...CLAUDE_HOME_GUARD_TOOLS.map((matcher) => ({ matcher, hooks: [hook(ROUTES.hookGuard, GUARD_HOOK_TIMEOUT_S)] })),
      // no matcher — every tool
      { hooks: [hook(ROUTES.hookGate, GATE_HOOK_TIMEOUT_S)] },
    ],
    UserPromptSubmit: [{ hooks: [hook(ROUTES.hookGate, GATE_HOOK_TIMEOUT_S)] }],
    // every tool: no `|` and no «all but» in a matcher — the server tells the plan, the question and the rest apart
    PermissionRequest: [{ hooks: [hook(ROUTES.hookAsk, PERMISSION_HOOK_TIMEOUT_S)] }],
    // every agent type (T-153): a subagent gets the session's model by `CLAUDE_CODE_SUBAGENT_MODEL_FORCE`, its profile's
    // instructions only so — `--append-subagent-system-prompt` works with `--print` alone (2.1.316)
    SubagentStart: [{ hooks: [hook(ROUTES.hookSubagent, SUBAGENT_HOOK_TIMEOUT_S)] }],
  };
}

/** Command line to start a task session (SPEC §«Сессии, обработчики, живое состояние»); `settings` — `--settings` of the board's sessions (`sessionSettings`). */
export function claudeArgsFor(task: string, title: string, sessionId: string, prompt?: string, settings?: string): string[] {
  return ['--session-id', sessionId, '-n', `${task} ${title}`.slice(0, 80), ...(settings ? ['--settings', settings] : []), prompt ?? `/${SKILL_TASK} ${task}`];
}

/** Command line to start a chat without a task: no name (`/resume` then shows its first question), no first message. */
export function claudeChatArgs(sessionId: string, prompt?: string, settings?: string): string[] {
  return ['--session-id', sessionId, ...(settings ? ['--settings', settings] : []), ...(prompt ? [prompt] : [])];
}

/** Command line to continue the past chat `sessionId`: Claude Code keeps its id and writes on in its journal (T-060). */
export function claudeResumeArgs(sessionId: string, settings?: string): string[] {
  return ['--resume', sessionId, ...(settings ? ['--settings', settings] : [])];
}

// ---------- usage statistics (T-401) -----------------------------------------------------------

export const STATS_PERIODS = ['all', '90d', '30d', '7d'] as const;
export type StatsPeriod = (typeof STATS_PERIODS)[number];
export const isStatsPeriod = (v: unknown): v is StatsPeriod =>
  typeof v === 'string' && (STATS_PERIODS as readonly string[]).includes(v);

export const STATS_HARNESSES = ['all', 'claude', 'codex', 'antigravity'] as const;
export type StatsHarnessFilter = (typeof STATS_HARNESSES)[number];
export const isStatsHarnessFilter = (v: unknown): v is StatsHarnessFilter =>
  typeof v === 'string' && (STATS_HARNESSES as readonly string[]).includes(v);

export type StatsTokenMode = 'total' | 'non_cache' | 'io_only';
export type StatsSessionScope = 'single' | 'tree';
/** 0 = activity only, 1 = total tokens only (no 4-bucket breakdown), 2 = full 4-bucket breakdown. */
export type StatsDayQuality = 0 | 1 | 2;

export interface StatsTokens {
  total: number;
  input_uncached: number;
  cache_read: number;
  cache_write: number;
  output_total: number;
  reasoning_thought: number;
}

export interface StatsDayHarness {
  harness: AgentKind;
  tokens: StatsTokens;
  sessions: number;
  active: boolean;
  quality: StatsDayQuality;
}

export interface StatsDay {
  /** Local YYYY-MM-DD */
  day: string;
  parts: StatsDayHarness[];
}

export interface StatsSessionRecord {
  harness: AgentKind;
  value: number;
  own: number;
  children: number;
  has_builtin_sub: boolean;
}

export interface StatsHeaviestByMode {
  single: Record<StatsTokenMode, StatsSessionRecord | null>;
  tree: Record<StatsTokenMode, StatsSessionRecord | null>;
}

export interface StatsStreak {
  current: number;
  record: number;
  record_start: string | null;
  record_end: string | null;
  active_today: boolean;
  active_days: number;
  total_days: number;
  first_day: string | null;
  last_day: string | null;
}

export interface StatsHarnessItem {
  harness: AgentKind;
  tokens: StatsTokens;
  breakdown_complete: boolean;
  user_sessions: number;
  builtin_subagents: number;
  qed_subagents: number;
  /** Length 24: session starts per local hour 00..23 */
  hours: number[];
  streak: StatsStreak;
  longest_active_ms: number;
}

export interface StatsModelRow {
  model: string;
  harnesses: AgentKind[];
  tokens: StatsTokens;
  breakdown_complete: boolean;
}

export interface StatsSummaryResponse {
  streak_current: number;
  streak_record: number;
  active_today: boolean;
  indexing: boolean;
  updated_at: string | null;
}

export interface StatsResponse {
  period: StatsPeriod;
  harness: StatsHarnessFilter;
  today: string;
  range_start: string | null;
  range_end: string;
  indexing: boolean;
  updated_at: string | null;
  tokens: StatsTokens;
  breakdown_complete: boolean;
  user_sessions: number;
  streak: StatsStreak;
  longest_session: { harness: AgentKind; active_ms: number } | null;
  heaviest: StatsHeaviestByMode;
  best_day: Record<StatsTokenMode, { day: string; value: number } | null>;
  best_cache_day: { day: string; hit_pct: number } | null;
  days: StatsDay[];
  /** Length 24 */
  hours: number[];
  harnesses: StatsHarnessItem[];
  all_harnesses_tokens: StatsTokens;
  models: StatsModelRow[];
}

// ---------- official harness multi-account management (T-418) -----------------------------------

export const ACCOUNT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;

export const CLAUDE_AUTH_METHODS = ['claudeai', 'console', 'setup_token', 'anthropic_api_key'] as const;
export type ClaudeAuthMethod = (typeof CLAUDE_AUTH_METHODS)[number];

export const CODEX_AUTH_METHODS = ['chatgpt', 'chatgpt_device', 'openai_api_key', 'access_token'] as const;
export type CodexAuthMethod = (typeof CODEX_AUTH_METHODS)[number];

export const AGY_AUTH_METHODS = ['google_code', 'google_browser', 'gemini_api_key', 'gcp_adc'] as const;
export type AgyAuthMethod = (typeof AGY_AUTH_METHODS)[number];

export type AccountAuthMethod = ClaudeAuthMethod | CodexAuthMethod | AgyAuthMethod;

export const ACCOUNT_AUTH_METHODS_BY_AGENT: Record<AgentKind, readonly AccountAuthMethod[]> = {
  claude: CLAUDE_AUTH_METHODS,
  codex: CODEX_AUTH_METHODS,
  antigravity: AGY_AUTH_METHODS,
};

export function isAccountAuthMethod(agent: AgentKind, v: unknown): v is AccountAuthMethod {
  return typeof v === 'string' && (ACCOUNT_AUTH_METHODS_BY_AGENT[agent] as readonly string[]).includes(v);
}

export type AccountAuthKind = 'subscription' | 'console' | 'setup_token' | 'api_key' | 'access_token' | 'adc';
export type AccountStorage = 'system' | 'isolated' | 'keyring';
export type AccountStatus = 'ready' | 'stale' | 'expired' | 'no-login' | 'blocked' | 'api-key' | 'checking';

export interface AccountQuotaWindow {
  kind: LimitWindowKind;
  group?: string;
  model?: string;
  used: number;
  resets_at: string | null;
}

export interface AccountQuotaSummary {
  /** Highest used % among primary tracked windows; null when limits are unavailable for this auth kind or unread. */
  primary_used: number | null;
  /** Short Russian label of the primary window (e.g. «5 ч», «Gemini»). */
  primary_label: string;
  /** All known quota windows of this account. */
  windows: AccountQuotaWindow[];
  fetched_at: string | null;
  problem?: string;
}

export interface AccountView {
  id: string;
  agent: AgentKind;
  label: string;
  storage: AccountStorage;
  auth_method: AccountAuthMethod;
  auth_kind: AccountAuthKind;
  /** Account email (subscription/OAuth); empty when key/token-based */
  email?: string;
  /** Organization or workspace name, when known */
  org?: string;
  /** Subscription plan (Max, Pro, Plus, Google AI Pro, Console…) */
  plan?: string;
  /** Safe masked suffix for key/token entries (e.g. `sk-…8f2a`), never a usable secret */
  key_hint?: string;
  /** GCP project id for `gcp_adc` */
  project_id?: string;
  status: AccountStatus;
  /** Optional short Russian diagnostic line */
  problem?: string;
  quota: AccountQuotaSummary;
  /** Whether this account participates in opt-in auto-switching at limit */
  auto_eligible: boolean;
  priority: number;
  /** Live sessions currently bound to this account */
  live_sessions: number;
  created_at: string;
  last_used_at?: string;
}

export type AccountLoginPhase =
  | 'starting'
  | 'waiting_browser'
  | 'waiting_device_code'
  | 'waiting_code_paste'
  | 'verifying'
  | 'duplicate_confirm'
  | 'done'
  | 'error';

export interface AccountLoginView {
  agent: AgentKind;
  method: AccountAuthMethod;
  phase: AccountLoginPhase;
  /** OAuth URL to open or copy into an Incognito window (never contains user secrets) */
  url?: string;
  /** Device code verification URL (e.g. `https://auth.openai.com/codex/device`) */
  verification_url?: string;
  /** One-time device code (Codex `chatgpt_device`) */
  user_code?: string;
  /** ISO expiry timestamp for the in-flight attempt */
  expires_at?: string;
  /** True when the server accepts a pasted `http://localhost:<port>/callback?...` URL for safe loopback relay */
  allow_manual_url?: boolean;
  /** True when the server accepts either a bare authorization code or full callback URL (`agy login --no-browser`) */
  accept_code_or_url?: boolean;
  /** True after a duplicate retry to emphasize «Скопировать для Инкогнито» */
  incognito_hint?: boolean;
  /** Whether to activate the account upon completion */
  activate: boolean;
  email_hint?: string;
  sso?: boolean;
  label?: string;
  /** Existing account matched during duplicate detection */
  duplicate?: AccountView;
  /** Newly verified/saved account shown on Step 3 */
  candidate?: AccountView;
  /** Detected local GCP project id for `gcp_adc` */
  adc_project?: string;
  /** Human-readable Russian error («что не так → что сделать») */
  error?: string;
  started_at: string;
}

export interface AccountLocalDetected {
  auth_method: AccountAuthMethod;
  auth_kind: AccountAuthKind;
  label: string;
  email?: string;
  org?: string;
  plan?: string;
  subject_id?: string;
}

export interface AgentAccountsGroup {
  agent: AgentKind;
  active_id: string | null;
  /** Opt-in auto-switch for new launches when active account hits its limit (off by default) */
  auto_switch: boolean;
  accounts: AccountView[];
  /** Unsaved local OS/CLI login detected on the PC, ready for 1-click import */
  local_detected: AccountLocalDetected | null;
  /** Active login wizard state on the server (survives modal close / Safari reload) */
  login: AccountLoginView | null;
  installed: boolean | null;
  /** True while Antigravity holds `agyAuthLock` for an active Google login/swap */
  busy_agy_auth?: boolean;
}

export interface AccountsResponse {
  agents: Record<AgentKind, AgentAccountsGroup>;
  /** True when served to a paired remote device (Mac Safari / phone) */
  remote: boolean;
}

export interface AccountSwitchRequest {
  id: string;
}

export interface AccountSwitchResponse {
  group: AgentAccountsGroup;
  /** Count of live sessions still running on a different account */
  live_other_sessions: number;
}

export interface AccountPatchRequest {
  label?: string;
  auto_eligible?: boolean;
  priority?: number;
}

export interface AccountPolicyPatchRequest {
  auto_switch: boolean;
}

export interface AccountImportLocalRequest {
  label?: string;
  activate?: boolean;
}

export interface AccountLoginStartRequest {
  method: AccountAuthMethod;
  label?: string;
  email?: string;
  sso?: boolean;
  /** Secret input for key/token methods (`setup_token`, `anthropic_api_key`, `openai_api_key`, `access_token`, `gemini_api_key`) */
  secret?: string;
  activate?: boolean;
  /** Target existing account id when re-authenticating («Войти заново») */
  reauth_id?: string;
  /** Internal UI flag after choosing «Войти в другой (Инкогнито)» */
  incognito_hint?: boolean;
}

export interface AccountLoginSubmitRequest {
  /** Pasted callback URL (loopback relay) or Google authorization code (`agy login --no-browser`) */
  code_or_url?: string;
  /** Confirm `gcp_adc` after local check */
  confirm_adc?: boolean;
}

export interface AccountLoginResolveRequest {
  action: 'update' | 'retry_incognito';
}

export interface AccountLoginCommitRequest {
  label?: string;
  activate?: boolean;
}

// ---------- native peer-to-peer chat & night dispatcher (T-429) ----------------------------------------

export interface PeerChatSummary {
  session_id: string;
  is_self: boolean;
  task: string | null;
  task_title?: string;
  task_kind?: TaskKind;
  task_status?: TaskStatus;
  task_merge?: MergeState;
  chat_title?: string;
  loose?: boolean;
  repo: string | null;
  repo_name: string;
  agent: AgentKind;
  model?: string;
  state: SessionState;
  state_label: string;
  idle_asleep?: boolean;
  asleep?: string;
  review?: SessionReviewState;
  last_ask?: string;
  last_message?: string;
  updated: string;
  watching?: boolean;
}

export interface PeerWatchInfo {
  id: string;
  watcher_session: string;
  target_session: string;
  target_label: string;
  target_task?: string;
  target_repo?: string;
  state: 'awaiting_delivery' | 'armed';
  created_at: string;
  source: 'send' | 'watch' | 'review';
}

export interface PeerChatListResponse {
  caller_session: string;
  chats: PeerChatSummary[];
  watches: PeerWatchInfo[];
  auto_close_authorized: boolean;
}

export interface PeerLastReviewView {
  at: string;
  verdict: 'clean' | 'findings' | 'incomplete' | 'failed' | 'stopped';
  reason: string;
  agents: HelperId[];
  answered: HelperId[];
  failed: Array<{ agent: HelperId; reason: string }>;
  stale_code?: boolean;
}

export interface PeerChatTurnExcerpt {
  role: 'user' | 'peer' | 'assistant';
  from_label?: string;
  at: string;
  text: string;
}

export interface PeerChatReadResponse {
  chat: PeerChatSummary;
  last_review?: PeerLastReviewView;
  review_mode?: boolean;
  review_agent?: HelperId;
  text: string;
  total_chars: number;
  offset: number;
  returned_chars: number;
  has_more: boolean;
  recent_turns?: PeerChatTurnExcerpt[];
}

export interface PeerSendRequest {
  from_session: string;
  target: string;
  message: string;
  repo?: string;
  wake_on_finish?: boolean;
  intent?: PeerMessageIntent;
  auto_close_authorized?: boolean;
  /**
   * Optional review gate for `intent: "close_task"` (T-432):
   * - `true`: strictly require a recorded clean, non-stale review;
   * - `false`: skip review verification even if an earlier review failed/had findings/is stale;
   * - omitted: review is optional (closing without review is allowed), but if a review WAS run it must be clean and non-stale.
   */
  require_review?: boolean;
  tests_green?: boolean;
  checks_evidence?: string;
  skip_release?: boolean;
  already_released?: boolean;
  wake_if_asleep?: boolean;
}

export interface PeerSendResponse {
  ok: true;
  message_id: string;
  from_session: string;
  from_label: string;
  target_session: string;
  target_label: string;
  target_task?: string;
  intent: PeerMessageIntent;
  wake_on_finish: boolean;
  watch_id?: string;
  hop: number;
  hop_limit: number;
  close_message?: string;
}

export interface PeerWatchRequest {
  from_session: string;
  target: string;
  repo?: string;
  unwatch?: boolean;
}

export interface PeerWatchResponse {
  ok: true;
  watching: boolean;
  watch_id?: string;
  target_session: string;
  target_label: string;
  target_task?: string;
  target_state: SessionState;
  target_already_idle?: boolean;
}

export interface PeerWakeEventSummary {
  id: string;
  seq: number;
  kind: PeerWakeKind;
  target_session: string;
  target_label: string;
  target_task?: string;
  created_at: string;
  summary: string;
}
