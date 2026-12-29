/**
 * Live inter-environment subagents (T-274, T-275, D-2026-11-23-T269):
 * Child live sessions for Claude Code, Codex and Antigravity spawned through the board server (`POST /api/sessions/subagent`),
 * tracked in memory, projected into the parent session's `ChatHub` as live `ChatAgent` + `ChatAgentItem` cards,
 * isolated from tabs/cards/PastChats/Stop blocks, and cascade-closed with their parent.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { takeChildHook } from '../shared/subagent-hook.js';
import {
  AGY_EFFORTS,
  CODEX_EFFORTS,
  DEFAULT_SUBAGENT_WAKE_POLICY,
  SUBAGENT_DEPTH_MAX,
  SUBAGENT_MAX_PER_PARENT_MAX,
  SUBAGENT_MAX_PER_PARENT_MIN,
  SUBAGENT_PER_PARENT_MAX,
  SUBAGENT_PROMPT_MAX,
  SUBAGENT_READONLY_WARNING,
  agentOf,
  claudeResumeArgs,
  isAgyEffort,
  isCodexEffort,
  isEffortLevel,
  isIdleAsleep,
  isModelValue,
  isProfileLevel,
  isSubagentAccessLevel,
  isSubagentPhase,
  isSubagentProgram,
  isSubagentWakePolicy,
  narrowSubagentAccess,
  profileAgent,
  profileCodexEffort,
  profileLayoutSwitch,
  profileSendMode,
  profileUsesBackgroundPrompt,
  providerModelProfileId,
  subagentAccessFromMode,
  type AgentRole,
  type AgyEffort,
  type AgyModel,
  type ChatAgent,
  type ChatAgentState,
  type ChatFile,
  type ChatItem,
  type ChatUsage,
  type CodexEffort,
  type CodexModel,
  type CreateSubagentRequest,
  type HookEvent,
  type ModelOption,
  type ModelProfile,
  type ProfileLevel,
  type RoleCallEntry,
  type RoleCallStatus,
  type SessionInfo,
  type SessionPermission,
  type SubagentAccessLevel,
  type SubagentDeliveryMode,
  type SubagentEventKind,
  type SubagentParentMessageKind,
  type SubagentPermission,
  type SubagentPhase,
  type SubagentProgram,
  type SubagentStallWarning,
  type SubagentStartResponse,
  type SubagentStatus,
  type SubagentWaitResponse,
  type SubagentWakePolicy,
} from '../shared/api.js';
import {
  AGENT_LABEL,
  formatEffortCodesWithLabels,
  modelLabel,
  oneLine,
  plural,
  profileLevelLabel,
  shorten,
  unknownEffortError,
  unsupportedModelEffortError,
} from '../shared/labels.js';
import { LIMITS, SESSION_ID_RE, nowIso } from '../shared/schema.js';
import { appendRoleCall, roleLogNextTo } from '../shared/rolelog.js';
import { findRole, roleSameAsSession, roleTarget, roleWhere, type SessionChoice } from '../shared/roles.js';
import { profileFile, profilesDir, providerNameOf, readProfiles, readProviderModelProfiles, readRoles } from '../shared/settings.js';
import { writeFileAtomic } from '../shared/store.js';
import {
  AGENT_MODES,
  agyChoiceLine,
  agentChoices,
  agentProfileChoices,
  childPermissionMode,
  choiceLine,
  codexChoiceLine,
  looksLikeModelId,
  pickChoice,
  resolveProviderId,
  validateClaudeEffort,
  type AgentChoice,
} from './agentrun.js';
import { agyProfileText, type AgyDriver } from './agy/driver.js';
import { agyModelOf, agySplitChoice, splitAgyLevel } from './agy/models.js';
import type { AgyTurnOutcome } from './agy/session.js';
import { HttpError, type App } from './app.js';
import { promptShown } from './chat/window.js';
import { codexProfileText } from './codex/driver.js';
import type { CodexTurnOutcome } from './codex/session.js';
import { isLiveState } from './graph.js';
import { agyEffortsOf, agyTarget, providerAgyModels } from './providers/agy.js';
import { codexEffortOf, codexTarget, providerCodexModels } from './providers/codex.js';
import { serviceById } from './providers/services.js';
import { readProviders } from './providers/store.js';
import { DEFAULT_COLS, DEFAULT_ROWS, profileEnv, spawnPty, subagentClaudeSettings } from './sessions.js';
import type { ProfileEnv } from './sessionenv.js';
import { launchAgentUnavailable, readSettings } from './settings.js';
import { cwdIsWorktree, loadTask } from './state.js';
import { SubagentStore, type PersistedSubagent } from './subagent-store.js';
import {
  MAILBOX_COALESCE_DEFAULT_MS,
  MAILBOX_RETRY_BASE_MS,
  MAILBOX_URGENT_COALESCE_MS,
  SubagentMailbox,
  formatMailboxWakeEnvelope,
  type EnqueueMailboxEventInput,
  type MarkChildDeliveredOptions,
} from './subagent-mailbox.js';
import { SubagentLoopTracker } from './subagent-loop.js';

/** Default long-poll slice for `GET /api/sessions/subagent/:id/wait` (ms). */
export const WAIT_SLICE_DEFAULT_MS = 25_000;
/** Max long-poll slice per HTTP request (ms): keeps sockets fresh on long subagent runs. */
export const WAIT_SLICE_MAX_MS = 60_000;
/** How long a Claude Code child may stay silent (no SessionStart hook and no journal) before failing (T-302). */
export const CLAUDE_START_TIMEOUT_MS = 60_000;
/** How long `finishClaudeTurn` polls the transcript for `stop_hook_summary` to detect a third-party Stop block (T-302). */
export const STOP_SETTLE_MAX_MS = 5_000;
const STOP_POLL_MS = 50;
/** Grace period after a synchronous `/wait?sync=1` client drops its socket before cancelling an orphaned child (T-302). */
export const ABORT_CANCEL_GRACE_MS = 3_000;
/** Max wait for Claude Code's TUI input box (`promptShown`) after `SessionStart` before pasting the initial prompt (T-302). */
const PROMPT_READY_WAIT_MS = 5_000;
const PROMPT_SETTLE_MS = 100;
/** Tail chunk size scanned in a transcript to locate the latest assistant message (bytes). */
const STOP_TAIL_BYTES = 64 * 1024;
/** Max characters of a subagent description shown on the plaque. */
const DESC_MAX = 160;
/** Max characters of a final answer projected into `ChatAgent.result`. */
const AGENT_RESULT_MAX = 100_000;

/** Default max consecutive transient wake delivery retries before marking events exhausted (P0-2). */
export const MAX_WAKE_RETRIES = 8;
/** Default retry delay (ms) for retrying failed mailbox disk writes (P0-3, P0-4). */
const DISK_RETRY_MS = 1_000;
const MAX_DISK_RETRIES = 12;

/** Configurable timings for unit tests (`SubagentManager.setTimings`). */
export interface SubagentTimings {
  startTimeoutMs: number;
  stopSettleMaxMs: number;
  stopPollMs: number;
  abortCancelGraceMs: number;
  promptReadyWaitMs: number;
  promptSettleMs: number;
  wakeCoalesceMs: number;
  urgentCoalesceMs: number;
  wakeRetryBaseMs: number;
  maxWakeRetries: number;
  diskRetryMs: number;
}

/** Claude Code's `~/.claude.json` config path (honors `CLAUDE_CONFIG_DIR` and test isolation `QED_CLAUDE_HOME`). */
export function claudeConfigFile(env: NodeJS.ProcessEnv = process.env): string {
  if (env.CLAUDE_CONFIG_DIR) return path.join(path.resolve(env.CLAUDE_CONFIG_DIR), '.claude.json');
  if (env.QED_CLAUDE_HOME) return path.join(path.dirname(path.resolve(env.QED_CLAUDE_HOME)), '.claude.json');
  return path.join(os.homedir(), '.claude.json');
}

/** Normalized `projects` key Claude Code stores in `~/.claude.json` (forward slashes + uppercase Windows drive). */
export function claudeProjectKey(cwd: string): string {
  const resolved = path.resolve(cwd);
  if (process.platform !== 'win32') return resolved;
  return resolved.replace(/\\/g, '/').replace(/^([a-z]):/, (_, d: string) => `${d.toUpperCase()}:`);
}

/**
 * Ensures `projects[cwd].hasTrustDialogAccepted = true` in `~/.claude.json` before spawning a child Claude Code
 * (T-302): otherwise Claude Code blocks indefinitely on its interactive TUI folder-trust prompt in a new git folder.
 * Returns true if the file was updated, false if already trusted or unreadable.
 */
export function ensureClaudeTrust(cwd: string, env: NodeJS.ProcessEnv = process.env, log?: (line: string) => void): boolean {
  const file = claudeConfigFile(env);
  const key = claudeProjectKey(cwd);
  let data: Record<string, unknown> = {};
  if (fs.existsSync(file)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        log?.(`доверие папке Claude Code: ${file} не JSON-объект — пропущено`);
        return false;
      }
      data = parsed as Record<string, unknown>;
    } catch (e) {
      log?.(`доверие папке Claude Code: ${file} не прочитан (${(e as Error).message}) — пропущено`);
      return false;
    }
  }
  const projectsRaw = data.projects;
  const projects: Record<string, unknown> =
    projectsRaw && typeof projectsRaw === 'object' && !Array.isArray(projectsRaw) ? { ...(projectsRaw as Record<string, unknown>) } : {};
  const existing = projects[key];
  const entry: Record<string, unknown> =
    existing && typeof existing === 'object' && !Array.isArray(existing) ? { ...(existing as Record<string, unknown>) } : {};
  if (entry.hasTrustDialogAccepted === true) return false;
  entry.hasTrustDialogAccepted = true;
  projects[key] = entry;
  data.projects = projects;
  try {
    writeFileAtomic(file, JSON.stringify(data, null, 2));
    return true;
  } catch (e) {
    log?.(`доверие папке Claude Code: ${file} не записан (${(e as Error).message})`);
    return false;
  }
}

/**
 * Byte offset in a Claude Code `.jsonl` transcript right after the latest `assistant` message (or start of the last
 * 64 KB chunk when none is present): everything written after it belongs to the current Stop event (T-302).
 */
export function stopScanOffset(file: string): number {
  let fd: number | undefined;
  try {
    const size = fs.statSync(file).size;
    if (size === 0) return 0;
    const start = Math.max(0, size - STOP_TAIL_BYTES);
    const len = size - start;
    const buf = Buffer.allocUnsafe(len);
    fd = fs.openSync(file, 'r');
    const read = fs.readSync(fd, buf, 0, len, start);
    const slice = buf.subarray(0, read);
    let lineStart = start > 0 ? slice.indexOf(0x0a) + 1 : 0;
    if (start > 0 && lineStart === 0) return size;
    let lastAssistantEnd = -1;
    let pos = lineStart;
    while (pos < slice.length) {
      const nl = slice.indexOf(0x0a, pos);
      const end = nl === -1 ? slice.length : nl;
      const raw = slice.subarray(pos, end).toString('utf8').trim();
      const nextPos = nl === -1 ? slice.length : nl + 1;
      if (raw.startsWith('{') && raw.includes('"assistant"')) {
        try {
          const o = JSON.parse(raw) as { type?: unknown };
          if (o.type === 'assistant') lastAssistantEnd = start + nextPos;
        } catch {
          /* ignore partial line */
        }
      }
      pos = nextPos;
    }
    return lastAssistantEnd >= 0 ? lastAssistantEnd : start + lineStart;
  } catch {
    return 0;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * Inspects JSONL lines written at/after `scanFrom` in a Claude Code transcript to tell whether a third-party Stop hook
 * blocked Stop (`'blocked'`), all Stop hooks allowed stopping (`'done'`),
 * or Claude Code has not written `stop_hook_summary` yet (`'pending'`).
 */
export function inspectStopTranscript(file: string, scanFrom: number): 'blocked' | 'done' | 'pending' {
  let fd: number | undefined;
  try {
    const size = fs.statSync(file).size;
    if (size <= scanFrom) return 'pending';
    const len = Math.min(size - scanFrom, 256 * 1024);
    const buf = Buffer.allocUnsafe(len);
    fd = fs.openSync(file, 'r');
    const read = fs.readSync(fd, buf, 0, len, scanFrom);
    const text = buf.subarray(0, read).toString('utf8');
    let blocked = false;
    let summaryDone = false;
    for (const line of text.split(/\r?\n/)) {
      const raw = line.trim();
      if (!raw.startsWith('{')) continue;
      let o: Record<string, unknown>;
      try {
        o = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (o.type === 'attachment' && o.attachment && typeof o.attachment === 'object') {
        const a = o.attachment as Record<string, unknown>;
        if (a.type === 'hook_blocking_error') {
          const ev = typeof a.hookEvent === 'string' ? a.hookEvent : typeof a.hookName === 'string' ? a.hookName : '';
          if (!ev || ev === 'Stop') blocked = true;
        }
      } else if (o.type === 'user') {
        const msg = o.message && typeof o.message === 'object' ? (o.message as Record<string, unknown>) : null;
        const content = msg?.content;
        if (typeof content === 'string' && content.startsWith('Stop hook feedback:')) {
          blocked = true;
        } else if (Array.isArray(content)) {
          for (const b of content) {
            if (b && typeof b === 'object' && typeof (b as { text?: unknown }).text === 'string' && (b as { text: string }).text.startsWith('Stop hook feedback:')) {
              blocked = true;
            }
          }
        }
      } else if (o.type === 'assistant') {
        // Claude Code already produced a follow-up assistant turn after the stopped assistant message
        blocked = true;
      } else if (o.type === 'system' && o.subtype === 'stop_hook_summary') {
        const errs = Array.isArray(o.hookErrors) ? o.hookErrors.filter((x): x is string => typeof x === 'string' && !!x.trim()) : [];
        const failed = Array.isArray(o.failedHookErrorIndexes) ? o.failedHookErrorIndexes.length : 0;
        if (errs.length > failed && o.preventedContinuation !== true) blocked = true;
        else summaryDone = true;
      }
    }
    if (blocked) return 'blocked';
    if (summaryDone) return 'done';
    return 'pending';
  } catch {
    return 'pending';
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Extracts the last host error line (`QED: …`) from a crashed child pty before its buffer is released (T-360). */
export function childExitDetail(scrollback: Buffer): string {
  if (!scrollback.length) return '';
  const text = stripVTControlCharacters(scrollback.toString('utf8'));
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.startsWith('QED:')) continue;
    if (/^QED:\s*Codex запускается/.test(line)) continue;
    return shorten(oneLine(line), 240);
  }
  return '';
}

export { subagentClaudeSettings } from './sessions.js';

/** Only for a planned hand-off to the next server, in the terminal holder's memory.
 * The initial prompt is never written to the plaque history or sent again after submission. */
export interface KeptSubagent {
  startedMs: number;
  status: SubagentStatus;
  /** T-391: internal lifecycle phase (`waiting_children`, `waiting_parent`, `finalizing`, etc.) */
  phase?: SubagentPhase;
  wakePolicy?: SubagentWakePolicy;
  waveId?: string;
  turnGen?: number;
  pendingQuestion?: { kind: 'question' | 'blocker'; message: string; at: string };
  pendingFinalAnswer?: string;
  readOnly: boolean;
  /** T-393: three-level access mode (`full`, `read-only`, `sandbox`); absent on pre-T-393 metadata (fails closed to `sandbox` if `readOnly`). */
  accessLevel?: SubagentAccessLevel;
  startedSeen: boolean;
  requestId?: string;
  toolUses?: string[];
  pendingPrompt?: string;
  pendingStop?: { answer: string; transcript: string; offset: number };
  pendingAgyAnswer?: string;
  result?: string;
  error?: string;
}

export function isKeptSubagent(value: unknown): value is KeptSubagent {
  if (!value || typeof value !== 'object') return false;
  const s = value as Partial<KeptSubagent>;
  const stop = s.pendingStop;
  const pq = s.pendingQuestion;
  return Number.isFinite(s.startedMs) && typeof s.readOnly === 'boolean' && typeof s.startedSeen === 'boolean' &&
    (s.accessLevel === undefined || isSubagentAccessLevel(s.accessLevel)) &&
    (s.phase === undefined || isSubagentPhase(s.phase)) &&
    (s.wakePolicy === undefined || isSubagentWakePolicy(s.wakePolicy)) &&
    (s.waveId === undefined || typeof s.waveId === 'string') &&
    (s.turnGen === undefined || (Number.isSafeInteger(s.turnGen) && s.turnGen >= 1)) &&
    (s.pendingFinalAnswer === undefined || typeof s.pendingFinalAnswer === 'string') &&
    (pq === undefined || (!!pq && (pq.kind === 'question' || pq.kind === 'blocker') && typeof pq.message === 'string' && typeof pq.at === 'string')) &&
    !!s.status && ['running', 'needs_input', 'done', 'interrupted', 'failed', 'stopped'].includes(s.status) &&
    [s.pendingPrompt, s.pendingAgyAnswer, s.result, s.error, s.requestId].every((v) => v === undefined || typeof v === 'string') &&
    (s.toolUses === undefined || (Array.isArray(s.toolUses) && s.toolUses.every((v) => typeof v === 'string'))) &&
    (stop === undefined || (!!stop && typeof stop.answer === 'string' && typeof stop.transcript === 'string' && Number.isSafeInteger(stop.offset) && stop.offset >= 0));
}

export interface SubagentSendResult {
  outcome: 'steered' | 'queued' | 'continued' | 'needs_input' | 'finished';
  wait: SubagentWaitResponse;
  note?: string;
}

export interface SubagentReadResult {
  session_id: string;
  agent: SubagentProgram;
  status: SubagentStatus;
  phase: SubagentPhase;
  model?: string;
  description?: string;
  steps?: number;
  last?: string;
  duration_ms?: number;
  usage?: ChatUsage;
  error?: string;
  pending_question?: { kind: 'question' | 'blocker'; message: string; at: string };
  stall_warning?: SubagentStallWarning;
  files?: ChatFile[];
  total_chars: number;
  offset: number;
  returned_chars: number;
  has_more: boolean;
  text: string;
}

export interface SubagentStopResult {
  session_id: string;
  agent: SubagentProgram;
  status: SubagentStatus;
  already_finished: boolean;
  reason: string;
}

export interface SubagentReplyResult {
  event_id: string;
  seq: number;
  parent_session: string;
  kind: SubagentParentMessageKind;
  wait_reply: boolean;
}

export interface ClaimedUserTurnWake {
  eventIds: string[];
  envelope: string;
  confirm(): void;
  rollback(): void;
}

type DeferredChildTurnEnd =
  | { kind: 'codex'; outcome: CodexTurnOutcome }
  | { kind: 'agy'; outcome: AgyTurnOutcome }
  | { kind: 'claude'; info: SessionInfo; answer: string; payload: Record<string, unknown> };

interface SubagentRun {
  requestId?: string;
  id: string;
  parent: string;
  agent: SubagentProgram;
  description: string;
  modelLabel: string;
  choiceName?: string;
  instructions: boolean;
  /** T-367: child was explicitly launched with `--no-prompt` (skip profile instructions on nested built-in subagents too) */
  noPrompt?: boolean;
  /** T-402: effective Claude Code launch parameters for live `continueLive` change detection */
  claudeModel?: string;
  claudeProvider?: string | null;
  claudeEffort?: ProfileLevel | null;
  background: boolean;
  /** T-313, T-393: true when child runs in a restricted (`read-only` or `sandbox`) mode */
  readOnly: boolean;
  /** T-393: three-level access mode (`full`, `read-only`, `sandbox`) */
  accessLevel: SubagentAccessLevel;
  /** T-349: true only when owner policy was `full` at launch (and caller did not pass `mode: 'default'`) */
  fullAccess: boolean;
  startedIso: string;
  startedMs: number;
  endedIso?: string;
  endedMs?: number;
  status: SubagentStatus;
  /** T-391: internal assignment lifecycle phase separating model turn end from assignment completion. */
  phase: SubagentPhase;
  /** T-391: event wake policy (`barrier` default for detached starts, `each`, or `manual`). */
  wakePolicy: SubagentWakePolicy;
  /** T-391: parent wave identifier grouping barrier children launched within the same parent turn. */
  waveId?: string;
  /** T-391: monotonically incremented per turn of this child for idempotent mailbox event keys. */
  turnGen: number;
  /** T-391: upward question/blocker registered via `reply_to_parent`; when `waitReply` is true, turn end enters `waiting_parent`. */
  pendingQuestion?: { kind: 'question' | 'blocker'; message: string; at: string; waitReply: boolean };
  /** T-391: answer held while an intermediate child (`depth >= 1`) waits on its own descendants (`waiting_children`). */
  pendingFinalAnswer?: string;
  /** T-391 (P1-8): true when an event-driven intermediate child must run a synthesis turn after its own children finish. */
  needsChildSynthesis?: boolean;
  /** T-391 (P0-2): non-empty when wake delivery to this intermediate child exhausted all retries. */
  wakeExhaustedError?: string;
  /** T-391: true when the parent itself explicitly called `stop_agent` (suppress redundant self-wake). */
  stoppedByParent?: boolean;
  /** T-349: status and phase before entering `needs_input`, restored if a terminal window closes while idle */
  statusBeforeInput?: SubagentStatus;
  phaseBeforeInput?: SubagentPhase;
  /** T-349: redacted permission waiting for owner confirmation while `status === 'needs_input'` */
  permission?: SubagentPermission;
  /** T-349: short redacted reason when `status === 'needs_input'` without a structured permission */
  needsInputReason?: string;
  result: string;
  error?: string;
  usage?: ChatUsage;
  steps: number;
  last?: string;
  /** Number of items in child chat when the current turn started (fallback answer extraction). */
  turnItemFloor: number;
  waiters: Set<() => void>;
  /** T-293: the role the current turn was called by; its end goes into the journal of the roles once */
  role?: RoleCallInfo;
  /** T-302: initial prompt queued for delivery via `sendChat` once Claude Code fires `SessionStart` (never passed in argv) */
  pendingPrompt?: string;
  delivering?: boolean;
  pendingStop?: KeptSubagent['pendingStop'];
  pendingAgyAnswer?: string;
  /** T-302: whether Claude Code has shown signs of life (`SessionStart` / any hook / journal output) */
  startedSeen: boolean;
  /** T-302: silent-start watchdog timer for Claude Code children */
  startTimer?: NodeJS.Timeout;
  /** T-302: generation counter invalidating stale async Stop-settle polls */
  stopSeq: number;
  /** T-302: grace timer after a synchronous `/wait?sync=1` client drops mid-request */
  abortCancelTimer?: NodeJS.Timeout;
  /** T-306 / T-307: bound parent `tool_use` id(s) and driven-agent conversation ids */
  toolUse?: string;
  toolUses: Set<string>;
  persistedCodexThread?: string;
  persistedAgySession?: string;
  /** T-350: confirmed files explicitly attached by this finished non-read-only child subagent */
  files?: ChatFile[];
  /** T-390: in-flight mid-turn refinements (`send_to_agent`) protecting against premature `onTurnEnded` before absorption */
  pendingSteers: number;
  /** T-390: refinements queued while a Claude Code child is still starting (`!startedSeen` / `pendingPrompt` / `delivering`) */
  queuedSteers: string[];
  /** T-390: completed turn-end outcome deferred while `pendingSteers > 0` */
  deferredTurnEnd?: DeferredChildTurnEnd;
  /** T-410: active soft loop / no-progress warning (cleared on genuine progress or turn boundary) */
  stallWarning?: SubagentStallWarning;
}

/** A call by a role (T-293): what its line in `~/.qed/roles-log.jsonl` says. */
interface RoleCallInfo {
  id: string;
  name: string;
  mode: 'plan' | 'edit';
  reason: string;
  project: string;
  task: string | null;
  taskTitle?: string;
  /** the turn's end was written */
  logged: boolean;
}

/** How long a role's call waits for its agent's limits before it goes on without the check. */
const ROLE_QUOTA_WAIT_MS = 3000;

function defaultDesc(prompt: string): string {
  const first = oneLine(prompt);
  return first ? shorten(first, DESC_MAX) : 'Субагент';
}

function isActiveSubagentStatus(status: SubagentStatus): boolean {
  return status === 'running' || status === 'needs_input';
}

function storedStatus(rec: PersistedSubagent): SubagentStatus {
  if (rec.agent.state === 'stopped' && rec.status === 'interrupted') return 'interrupted';
  return rec.agent.state;
}

const PERM_TITLE_MAX = 140;

/**
 * Redacts credentials, tokens, passwords, and URL userinfo from a permission summary before surfacing it
 * to the parent chat plaque, parent LLM (`wait_agent`), or CLI output (T-349).
 */
export function redactPermissionText(raw: string): string {
  let s = oneLine(raw);
  if (!s) return '';
  // URL userinfo credentials -> [скрыто]
  s = s.replace(/\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+:[^/\s@]+)@/gi, '$1[скрыто]@');
  // Authorization headers & Bearer/Basic tokens
  s = s.replace(/\b(Authorization\s*:\s*(?:Bearer|Basic|Token)\s+)[^\s"'`;&|]+/gi, '$1[скрыто]');
  s = s.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [скрыто]');
  // Known secret token prefixes & JWTs
  s = s.replace(/\b(?:sk-ant-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16})\b/g, '[скрыто]');
  s = s.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[скрыто]');
  // Key=value / key: value / --flag value assignments for secret-looking parameter names
  s = s.replace(
    /(\b(?:[A-Za-z0-9_-]*?(?:api[_-]?key|access[_-]?key|secret|token|password|passwd|pwd|cookie|private[_-]?key|client[_-]?secret|auth[_-]?token))\b\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s;&|]+)/gi,
    '$1[скрыто]',
  );
  s = s.replace(
    /(--?(?:api[_-]?key|token|secret|password|passwd|auth|cookie)\s+)("[^"]*"|'[^']*'|[^\s;&|]+)/gi,
    '$1[скрыто]',
  );
  return shorten(s, PERM_TITLE_MAX);
}

/** Builds a secret-free single-line permission summary from a child `SessionPermission` (drops `detail` body). */
export function sanitizeSubagentPermission(perm: SessionPermission): SubagentPermission {
  const tool = oneLine(perm.tool || '').slice(0, 80) || 'инструмент';
  const title = redactPermissionText(perm.title || '');
  const agent = perm.agent ? redactPermissionText(perm.agent) : '';
  return {
    ...(perm.ask ? { ask: perm.ask } : {}),
    tool,
    title,
    ...(agent ? { agent } : {}),
  };
}

function sameSubagentPermission(a: SubagentPermission | undefined, b: SubagentPermission | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.ask === b.ask && a.tool === b.tool && a.title === b.title && a.agent === b.agent;
}

function agentStateOf(status: SubagentStatus): ChatAgentState {
  switch (status) {
    case 'running':
      return 'running';
    case 'needs_input':
      return 'needs_input';
    case 'done':
      return 'done';
    case 'failed':
      return 'failed';
    case 'interrupted':
    case 'stopped':
      return 'stopped';
  }
}

function lastStepOf(items: readonly ChatItem[]): { steps: number; last?: string } {
  let steps = 0;
  let last: string | undefined;
  for (const it of items) {
    if (it.kind === 'tool') {
      steps++;
      if (it.title) last = shorten(oneLine(it.title), 120);
    } else if (it.kind === 'agent') {
      steps++;
      if (it.description) last = shorten(oneLine(it.description), 120);
    } else if (it.kind === 'text' && it.text.trim()) {
      const line = oneLine(it.text);
      if (line) last = shorten(line, 120);
    }
  }
  return { steps, ...(last ? { last } : {}) };
}

function latestTextSince(items: readonly ChatItem[], floor: number): string {
  for (let i = items.length - 1; i >= Math.max(0, floor); i--) {
    const it = items[i];
    if (it.kind === 'text' && it.text.trim()) return it.text.trim();
  }
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.kind === 'text' && it.text.trim()) return it.text.trim();
  }
  return '';
}

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
const words = (s: string) => norm(s).split(/[^\p{L}\p{N}.]+/u).filter(Boolean);

const PROVIDER_SYNTHETIC_ID_RE = /^m-[0-9a-f]{8}-[0-9a-f]{8}$/i;

type CodexPickResult =
  | { kind: 'profile'; profile: ModelProfile; choice: AgentChoice }
  | { kind: 'model'; model: string; provider: string | null; label: string; codexModel: CodexModel | null };

function pickCodexChoice(
  query: string,
  providerId: string | null,
  profiles: readonly AgentChoice[],
  models: readonly CodexModel[],
  opts: { allowColdFallback: boolean },
): CodexPickResult | string[] {
  const raw = query.trim();
  const q = norm(raw);
  if (!q) return ['модель не названа → выбери из списка (list_agents / qed agent --list --agent codex)'];
  const hasNativeCatalog = models.some((m) => !m.provider);
  const toModel = (m: CodexModel): CodexPickResult => ({
    kind: 'model',
    model: m.value,
    provider: m.provider ?? null,
    label: m.name || m.value,
    codexModel: m,
  });
  const toProfile = (c: AgentChoice): CodexPickResult => ({ kind: 'profile', profile: c.profile!, choice: c });
  const fmtAmbiguous = (items: readonly CodexPickResult[]): string[] => [
    `«${raw}» подходит к нескольким ${items.every((it) => it.kind === 'model') ? 'моделям' : 'пунктам'} Codex:`,
    ...items.map((it) => `  ${it.kind === 'profile' ? choiceLine(it.choice) : codexChoiceLine(it.codexModel!)}`),
    'укажи точнее (точный id модели/профиля, provider или provider:model)',
  ];

  if (providerId) {
    const pool = models.filter((m) => m.provider === providerId);
    const byExact = pool.filter((m) => m.value.toLowerCase() === q || `${providerId}:${m.value}`.toLowerCase() === q);
    if (byExact.length === 1) return toModel(byExact[0]);
    if (byExact.length > 1) return fmtAmbiguous(byExact.map(toModel));
    const byName = pool.filter((m) => norm(m.name) === q);
    if (byName.length === 1) return toModel(byName[0]);
    if (byName.length > 1) return fmtAmbiguous(byName.map(toModel));
    const want = words(q);
    const fuzzy = pool.filter((m) => want.length > 0 && want.every((w) => norm(`${m.name} ${m.value}`).includes(w)));
    if (fuzzy.length === 1) return toModel(fuzzy[0]);
    if (fuzzy.length > 1) return fmtAmbiguous(fuzzy.map(toModel));
    return [`модели «${raw}» нет у указанного провайдера для Codex → выбери из списка (list_agents / qed agent --list --agent codex)`];
  }

  // Tier 1a: exact `provider:model` or exact profile id
  const byFull = models.filter((m) => m.provider && `${m.provider}:${m.value}`.toLowerCase() === q);
  if (byFull.length === 1) return toModel(byFull[0]);
  if (byFull.length > 1) return fmtAmbiguous(byFull.map(toModel));

  const byProfId = profiles.filter((c) => c.profile && c.id.toLowerCase() === q);
  if (byProfId.length === 1) return toProfile(byProfId[0]);

  // Tier 1b: exact non-profile model value (never hijacks a profile)
  const byModel = models.filter((m) => m.value.toLowerCase() === q);
  if (byModel.length === 1) return toModel(byModel[0]);
  if (byModel.length > 1) return fmtAmbiguous(byModel.map(toModel));

  // Tier 2: exact normalized display name across models + profiles together
  const byName: CodexPickResult[] = [
    ...models.filter((m) => norm(m.name) === q).map(toModel),
    ...profiles.filter((c) => c.profile && norm(c.name) === q).map(toProfile),
  ];
  const blockedColdName =
    !hasNativeCatalog &&
    byName.length === 1 &&
    byName[0].kind === 'profile' &&
    (norm(byName[0].profile.model) === q || looksLikeModelId(raw));
  if (!blockedColdName) {
    if (byName.length === 1) return byName[0];
    if (byName.length > 1) return fmtAmbiguous(byName);
  }

  // Tier 3: fuzzy words (profiles searched ONLY on `name`, blocked for exact model ids or cold catalog model-like queries)
  const want = words(q);
  const allowProfilesFuzzy = hasNativeCatalog || !looksLikeModelId(raw);
  const fuzzy: CodexPickResult[] = [
    ...models
      .filter((m) => want.length > 0 && want.every((w) => norm(`${m.name} ${m.value} ${m.provider_name ?? ''}`).includes(w)))
      .map(toModel),
    ...(allowProfilesFuzzy
      ? profiles
          .filter((c) => c.profile && norm(c.model) !== q && want.length > 0 && want.every((w) => norm(c.name).includes(w)))
          .map(toProfile)
      : []),
  ];
  if (fuzzy.length === 1) return fuzzy[0];
  if (fuzzy.length > 1) return fmtAmbiguous(fuzzy);

  if (opts.allowColdFallback && !hasNativeCatalog && isModelValue(raw)) {
    return { kind: 'model', model: raw, provider: null, label: raw, codexModel: null };
  }
  return [`модели «${raw}» нет в списке Codex → выбери из списка (list_agents / qed agent --list --agent codex)`];
}

function subagentProgramOf(info: Pick<SessionInfo, 'agent'>): SubagentProgram {
  const a = agentOf(info);
  return a === 'codex' ? 'codex' : a === 'antigravity' ? 'antigravity' : 'claude';
}

type AgyPickResult =
  | { kind: 'profile'; profile: ModelProfile; choice: AgentChoice }
  | { kind: 'model'; model: string; provider: string | null; effort?: AgyEffort; label: string; agyModel: AgyModel | null };

function pickAgyChoice(
  query: string,
  providerId: string | null,
  profiles: readonly AgentChoice[],
  models: readonly AgyModel[],
  opts: { allowColdFallback: boolean },
): AgyPickResult | string[] {
  const raw = query.trim();
  const q = norm(raw);
  if (!q) return ['модель не названа → выбери из списка (list_agents / qed agent --list --agent antigravity)'];
  const own = models.filter((m) => !m.provider);
  const hasNativeCatalog = own.length > 0;
  const toModel = (m: AgyModel, effort?: AgyEffort): AgyPickResult => ({
    kind: 'model',
    model: m.id,
    provider: m.provider ?? null,
    ...(effort ? { effort } : {}),
    label: m.name || m.id,
    agyModel: m,
  });
  const toProfile = (c: AgentChoice): AgyPickResult => ({ kind: 'profile', profile: c.profile!, choice: c });
  const fmtAmbiguous = (items: readonly AgyPickResult[]): string[] => [
    `«${raw}» подходит к нескольким ${items.every((it) => it.kind === 'model') ? 'моделям' : 'пунктам'} Antigravity:`,
    ...items.map((it) => `  ${it.kind === 'profile' ? choiceLine(it.choice) : agyChoiceLine(it.agyModel!)}`),
    'укажи точнее (точный id модели/профиля, provider или provider:model)',
  ];

  if (providerId) {
    const pool = models.filter((m) => m.provider === providerId);
    const byExact = pool.filter((m) => m.id.toLowerCase() === q || `${providerId}:${m.id}`.toLowerCase() === q);
    if (byExact.length === 1) return toModel(byExact[0]);
    if (byExact.length > 1) return fmtAmbiguous(byExact.map((m) => toModel(m)));
    const byName = pool.filter((m) => norm(m.name) === q);
    if (byName.length === 1) return toModel(byName[0]);
    if (byName.length > 1) return fmtAmbiguous(byName.map((m) => toModel(m)));
    const want = words(q);
    const fuzzy = pool.filter((m) => want.length > 0 && want.every((w) => norm(`${m.name} ${m.id}`).includes(w)));
    if (fuzzy.length === 1) return toModel(fuzzy[0]);
    if (fuzzy.length > 1) return fmtAmbiguous(fuzzy.map((m) => toModel(m)));
    return [`модели «${raw}» нет у указанного провайдера для Antigravity → выбери из списка (list_agents / qed agent --list --agent antigravity)`];
  }

  // Tier 1a: exact `provider:model` or exact profile id
  const byFull = models.filter((m) => m.provider && `${m.provider}:${m.id}`.toLowerCase() === q);
  if (byFull.length === 1) return toModel(byFull[0]);
  if (byFull.length > 1) return fmtAmbiguous(byFull.map((m) => toModel(m)));

  const byProfId = profiles.filter((c) => c.profile && c.id.toLowerCase() === q);
  if (byProfId.length === 1) return toProfile(byProfId[0]);

  // Tier 1b: exact non-profile model id, or whole native Antigravity id `<family>-<effort>` (including explicit refusal on unsupported suffix like `gemini-4-carbon-xhigh`)
  const byId = models.filter((m) => m.id.toLowerCase() === q);
  if (byId.length === 1) return toModel(byId[0]);
  if (byId.length > 1) return fmtAmbiguous(byId.map((m) => toModel(m)));

  const splitRaw = splitAgyLevel(raw) ?? splitAgyLevel(q.replace(/\s+/g, '-'));
  if (splitRaw) {
    const fam = own.find((m) => m.id.toLowerCase() === splitRaw.base.toLowerCase());
    if (fam) {
      if (fam.efforts.includes(splitRaw.level)) return toModel(fam, splitRaw.level);
      return [unsupportedModelEffortError(fam.name || fam.id, splitRaw.level, fam.efforts)];
    }
  }

  // Tier 2: exact normalized display name across models + profiles together
  const byName: AgyPickResult[] = [
    ...models.filter((m) => norm(m.name) === q).map((m) => toModel(m)),
    ...profiles.filter((c) => c.profile && norm(c.name) === q).map(toProfile),
  ];
  const blockedColdName =
    !hasNativeCatalog &&
    byName.length === 1 &&
    byName[0].kind === 'profile' &&
    (norm(byName[0].profile.model) === q || looksLikeModelId(raw));
  if (!blockedColdName) {
    if (byName.length === 1) return byName[0];
    if (byName.length > 1) return fmtAmbiguous(byName);
  }

  // Tier 3: fuzzy words (profiles searched ONLY on `name`, blocked for exact model ids or cold catalog model-like queries)
  const want = words(q);
  const allowProfilesFuzzy = hasNativeCatalog || !looksLikeModelId(raw);
  const fuzzy: AgyPickResult[] = [
    ...models
      .filter((m) => want.length > 0 && want.every((w) => norm(`${m.name} ${m.id} ${m.provider_name ?? ''}`).includes(w)))
      .map((m) => toModel(m)),
    ...(allowProfilesFuzzy
      ? profiles
          .filter(
            (c) =>
              c.profile &&
              norm(c.model) !== q &&
              (!splitRaw || c.model.toLowerCase() !== splitRaw.base.toLowerCase()) &&
              want.length > 0 &&
              want.every((w) => norm(c.name).includes(w)),
          )
          .map(toProfile)
      : []),
  ];
  if (fuzzy.length === 1) return fuzzy[0];
  if (fuzzy.length > 1) return fmtAmbiguous(fuzzy);

  if (opts.allowColdFallback && !hasNativeCatalog && isModelValue(raw)) {
    const split = splitAgyLevel(raw);
    return split
      ? { kind: 'model', model: split.base, provider: null, effort: split.level, label: split.base, agyModel: null }
      : { kind: 'model', model: raw, provider: null, label: raw, agyModel: null };
  }
  return [`модели «${raw}» нет в списке Antigravity → выбери из списка (list_agents / qed agent --list --agent antigravity)`];
}

function validateCodexExplicitEffort(
  effort: ProfileLevel,
  targetModel: string | undefined,
  targetProvider: string | null,
  codexModels: readonly CodexModel[],
  settingsFile: string,
): { effort: CodexEffort } | { error: string } {
  if (targetProvider) {
    const t = codexTarget(targetProvider, targetModel, readProviders(settingsFile), (sid) => serviceById(sid));
    if ('problem' in t) return { error: t.problem };
    if (!t.model) return { error: `модели ${targetModel ?? ''} нет у провайдера ${t.provider.name} → выбери из списка` };
    const allowed = t.model.levels.map(codexEffortOf);
    const mapped = profileCodexEffort(effort);
    if (effort === 'ultra' || !allowed.includes(mapped)) {
      return { error: unsupportedModelEffortError(t.model.name || t.model.id, effort, allowed) };
    }
    return { effort: mapped };
  }
  const cm = targetModel
    ? codexModels.find((m) => !m.provider && m.value === targetModel)
    : codexModels.find((m) => !m.provider && m.is_default);
  if (!isCodexEffort(effort)) {
    if (cm) return { error: unsupportedModelEffortError(cm.name || cm.value, effort, cm.efforts) };
    return { error: `глубина «${profileLevelLabel(effort)}» (${effort}) для Codex не подходит → допустимы: ${formatEffortCodesWithLabels(CODEX_EFFORTS)}` };
  }
  if (cm && !cm.efforts.includes(effort)) {
    return { error: unsupportedModelEffortError(cm.name || cm.value, effort, cm.efforts) };
  }
  return { effort };
}

function validateAgyExplicitEffort(
  effort: ProfileLevel,
  targetModel: string | undefined,
  targetProvider: string | null,
  agyModels: readonly AgyModel[],
  agyDefaultModel: string | undefined,
  settingsFile: string,
): { effort: AgyEffort } | { error: string } {
  if (targetProvider) {
    const t = agyTarget(targetProvider, targetModel, readProviders(settingsFile));
    if ('problem' in t) return { error: t.problem };
    if (!t.model) return { error: `модели ${targetModel ?? ''} нет у провайдера ${t.provider.name} → выбери из списка` };
    const allowed = agyEffortsOf(t.model.levels);
    if (!isAgyEffort(effort) || !allowed.includes(effort)) {
      return { error: unsupportedModelEffortError(t.model.name || t.model.id, effort, allowed) };
    }
    return { effort };
  }
  const effModel = targetModel || agyDefaultModel;
  const own = agyModels.filter((m) => !m.provider);
  const am = effModel ? agyModelOf(effModel, own, null) : undefined;
  if (am) {
    if (!am.efforts.length) {
      return { error: unsupportedModelEffortError(am.name || am.id, effort, []) };
    }
    if (!isAgyEffort(effort)) {
      return {
        error: `глубина «${profileLevelLabel(effort)}» (${effort}) для Antigravity не подходит (у модели ${am.name || am.id} допустимы: ${formatEffortCodesWithLabels(am.efforts)})`,
      };
    }
    if (!am.efforts.includes(effort)) {
      return { error: unsupportedModelEffortError(am.name || am.id, effort, am.efforts) };
    }
    return { effort };
  }
  if (!isAgyEffort(effort)) {
    return { error: `глубина «${profileLevelLabel(effort)}» (${effort}) для Antigravity не подходит → допустимы: ${formatEffortCodesWithLabels(AGY_EFFORTS)}` };
  }
  return { effort };
}

export class SubagentManager {
  private readonly runs = new Map<string, SubagentRun>();
  private readonly launching = new Map<string, Promise<{ status: number; body: SubagentStartResponse }>>();
  private readonly opening = new Set<Promise<void>>();
  private readonly store: SubagentStore;
  readonly mailbox: SubagentMailbox;
  private readonly loopTracker = new SubagentLoopTracker();
  private readonly parentWaves = new Map<string, { id: string; seq: number; sealed: boolean }>();
  private readonly wakeTimers = new Map<string, { timer: NodeJS.Timeout; urgent: boolean }>();
  private readonly deliveringParents = new Set<string>();
  private readonly wakeRetryAttempts = new Map<string, number>();
  /** T-391 (P0-3): mailbox enqueues whose disk write failed and are scheduled for retry while `run.phase === 'finalizing'`. */
  private readonly pendingEnqueues = new Map<
    string,
    { input: EnqueueMailboxEventInput; runId: string; finalStatus: SubagentStatus; attempts: number }
  >();
  /** T-391 (P0-4): post-driver `markDelivered`/`requeue` disk writes scheduled for retry without re-invoking the parent LLM. */
  private readonly pendingDiskOps = new Map<
    string,
    Array<{
      op: 'delivered' | 'requeue';
      eventIds: string[];
      meta?: { turnId?: string; threadId?: string };
      lastError?: string;
      attempts: number;
    }>
  >();
  /** T-391 (P0-4): event IDs already accepted by the parent driver while disk `markDelivered` is retrying. */
  private readonly deliveredInMemory = new Map<string, Set<string>>();
  private readonly diskRetryTimers = new Map<string, NodeJS.Timeout>();
  private closing: 'restart' | 'stop' | undefined;

  get restarting(): boolean {
    return this.closing === 'restart';
  }

  get shuttingDown(): boolean {
    return !!this.closing;
  }

  /** The terminal exists before its driver knows the conversation id and submits the first message. */
  trackOpening(opening: Promise<void>): void {
    this.opening.add(opening);
    const forget = () => this.opening.delete(opening);
    void opening.then(forget, forget);
  }

  async beginShutdown(keep: boolean): Promise<void> {
    this.closing = keep ? 'restart' : 'stop';
    // Let in-flight submissions settle before taking the snapshot, within the launcher's stop deadline.
    if (keep && this.opening.size) {
      let timeout: ReturnType<typeof setTimeout>;
      const deadline = new Promise<void>((resolve) => { timeout = setTimeout(resolve, 1200); });
      await Promise.race([Promise.allSettled(this.opening), deadline]);
      clearTimeout(timeout!);
    }
  }

  private checkOpen(): void {
    if (this.closing) throw new HttpError(503, { error: 'Сервер QED выключается. Новый запуск не принят.' });
  }
  /** In-flight concurrency slot reservations per parent session to prevent parallel start/resume races (T-409). */
  private readonly pendingSlots = new Map<string, Set<symbol>>();
  /** T-293: the role a request was called by — its run takes it when it is made (`createRun`, `continueLive`) */
  private readonly roleCalls = new WeakMap<CreateSubagentRequest, RoleCallInfo>();
  private readonly onOpsBound: (session: string) => void;
  private timings: SubagentTimings = {
    startTimeoutMs: CLAUDE_START_TIMEOUT_MS,
    stopSettleMaxMs: STOP_SETTLE_MAX_MS,
    stopPollMs: STOP_POLL_MS,
    abortCancelGraceMs: ABORT_CANCEL_GRACE_MS,
    promptReadyWaitMs: PROMPT_READY_WAIT_MS,
    promptSettleMs: PROMPT_SETTLE_MS,
    wakeCoalesceMs: MAILBOX_COALESCE_DEFAULT_MS,
    urgentCoalesceMs: MAILBOX_URGENT_COALESCE_MS,
    wakeRetryBaseMs: MAILBOX_RETRY_BASE_MS,
    maxWakeRetries: MAX_WAKE_RETRIES,
    diskRetryMs: DISK_RETRY_MS,
  };
  private promptReadyOverridden = false;

  constructor(private readonly app: App) {
    this.store = new SubagentStore(app.settingsFile, (l) => app.log(l));
    this.mailbox = new SubagentMailbox(app.settingsFile, { log: (l) => app.log(l) });
    this.onOpsBound = (session: string) => this.onChildChatOps(session);
    this.app.chat.on('ops', this.onOpsBound);
  }

  /**
   * True when `parentId` uses non-blocking event-driven subagent delivery (T-391):
   * enabled for Antigravity and Codex unless `subagent_delivery === 'wait'` in board settings.
   * Claude Code remains on the compatible interruptible `wait_agent` flow from T-390.
   */
  isEventDrivenParent(parentId: string): boolean {
    const owner = this.app.sessions.resolve(parentId);
    const info = this.app.sessions.get(owner);
    if (!info) return false;
    const engine = agentOf(info);
    if (engine !== 'antigravity' && engine !== 'codex') return false;
    if (readSettings(this.app.settingsFile).subagent_delivery === 'wait') return false;
    const driver = this.app.agents.of(info);
    return !!driver?.deliverSystemWake && driver.has(owner);
  }

  /** True when `parentId` has any pending failed-disk enqueue or requeue obligation (P0-3, P0-4). */
  private hasPendingEnqueueFor(owner: string): boolean {
    for (const item of this.pendingEnqueues.values()) {
      if (item.input.parentId === owner) return true;
    }
    return false;
  }

  private hasPendingRequeueFor(owner: string): boolean {
    const ops = this.pendingDiskOps.get(owner);
    return !!ops?.some((o) => o.op === 'requeue');
  }

  private noteDeliveredInMemory(owner: string, eventIds: readonly string[]): void {
    let set = this.deliveredInMemory.get(owner);
    if (!set) {
      set = new Set();
      this.deliveredInMemory.set(owner, set);
    }
    for (const id of eventIds) set.add(id);
  }

  private dropDeliveredInMemory(owner: string, eventIds: readonly string[]): void {
    const set = this.deliveredInMemory.get(owner);
    if (!set) return;
    for (const id of eventIds) set.delete(id);
    if (!set.size) this.deliveredInMemory.delete(owner);
  }

  private recordDiskOp(
    owner: string,
    op: 'delivered' | 'requeue',
    eventIds: readonly string[],
    opts?: { meta?: { turnId?: string; threadId?: string }; lastError?: string },
  ): void {
    if (!eventIds.length) return;
    if (op === 'delivered') this.noteDeliveredInMemory(owner, eventIds);
    const list = this.pendingDiskOps.get(owner) ?? [];
    list.push({ op, eventIds: [...eventIds], ...(opts?.meta ? { meta: opts.meta } : {}), ...(opts?.lastError ? { lastError: opts.lastError } : {}), attempts: 0 });
    this.pendingDiskOps.set(owner, list);
    this.scheduleDiskRetry(owner);
  }

  private scheduleDiskRetry(owner: string): void {
    if (this.closing === 'stop' || this.diskRetryTimers.has(owner)) return;
    const timer = setTimeout(() => {
      this.diskRetryTimers.delete(owner);
      this.flushDiskRetries(owner);
    }, Math.max(10, this.timings.diskRetryMs));
    timer.unref?.();
    this.diskRetryTimers.set(owner, timer);
  }

  private flushDiskRetries(owner: string): void {
    if (this.closing === 'stop') return;
    let moreNeeded = false;
    let shouldWake = false;

    // 1. Retry pending post-driver `markDelivered` / `requeue` disk writes (P0-4).
    const ops = this.pendingDiskOps.get(owner);
    if (ops?.length) {
      const remaining: typeof ops = [];
      for (const item of ops) {
        try {
          if (item.op === 'delivered') {
            this.mailbox.markDelivered(owner, item.eventIds, item.meta);
            this.dropDeliveredInMemory(owner, item.eventIds);
          } else {
            this.mailbox.requeue(owner, item.eventIds, item.lastError);
            shouldWake = true;
          }
        } catch {
          item.attempts++;
          if (item.attempts < MAX_DISK_RETRIES) {
            remaining.push(item);
            moreNeeded = true;
          } else if (item.op === 'delivered') {
            this.app.log(`почтовый ящик субагентов ${owner}: не удалось подтвердить доставку на диске после ${MAX_DISK_RETRIES} попыток`);
          } else {
            this.app.log(`почтовый ящик субагентов ${owner}: не удалось вернуть событие в очередь после ${MAX_DISK_RETRIES} попыток`);
          }
        }
      }
      if (remaining.length) this.pendingDiskOps.set(owner, remaining);
      else this.pendingDiskOps.delete(owner);
    }

    // 2. Retry pending child completion enqueues whose initial disk write failed (P0-3).
    for (const [key, item] of [...this.pendingEnqueues]) {
      if (item.input.parentId !== owner) continue;
      try {
        this.mailbox.enqueue(item.input);
        this.pendingEnqueues.delete(key);
        const run = this.runs.get(item.runId);
        if (run && run.phase === 'finalizing') {
          run.phase = item.finalStatus;
          this.syncParent(run, { persist: true });
        }
        shouldWake = true;
      } catch {
        item.attempts++;
        if (item.attempts < MAX_DISK_RETRIES) {
          moreNeeded = true;
        } else {
          this.pendingEnqueues.delete(key);
          const run = this.runs.get(item.runId);
          if (run && run.phase === 'finalizing') {
            run.phase = item.finalStatus;
            this.syncParent(run, { persist: true });
          }
          this.app.log(`почтовый ящик субагентов ${owner}: событие ${key} не записано на диск после ${MAX_DISK_RETRIES} попыток (отчёт доступен через read_agent)`);
        }
      }
    }

    this.app.syncParentSubagentState(owner);
    if (shouldWake && !this.closing) this.scheduleWake(owner);
    if (moreNeeded) this.scheduleDiskRetry(owner);
  }

  /** True when `parentId` has undelivered wake-eligible mailbox events, pending disk obligations, or an in-flight wake delivery (T-391). */
  hasPendingWake(parentId: string): boolean {
    const owner = this.app.sessions.resolve(parentId);
    if (!this.isEventDrivenParent(owner)) return false;
    return (
      this.deliveringParents.has(owner) ||
      this.hasPendingEnqueueFor(owner) ||
      this.hasPendingRequeueFor(owner) ||
      this.mailbox.hasPendingWake(owner, this.deliveredInMemory.get(owner))
    );
  }

  /** True when `childId` has an undelivered wake-eligible event waiting in `parentId`'s mailbox or retry queue (T-408). */
  hasUndeliveredEventFromChild(parentId: string, childId: string): boolean {
    const owner = this.app.sessions.resolve(parentId);
    const sid = this.app.sessions.resolve(childId);
    if (!this.isEventDrivenParent(owner)) return false;
    for (const item of this.pendingEnqueues.values()) {
      if (item.input.parentId === owner && item.input.childId === sid) return true;
    }
    return this.mailbox.hasPendingWakeForChild(owner, sid, this.deliveredInMemory.get(owner));
  }

  /**
   * Non-null reason why child subagent `id` must NOT be idle-slept right now (T-408):
   * protects active turns, `needs_input`, `waiting_children`, `waiting_parent`, `finalizing`, pending steers/stops/prompts,
   * live long-poll waiters, active descendants, pending wakes from grandchildren, and undelivered wakes to a live parent.
   */
  idleProtectReason(id: string, opts: { parentDead?: boolean } = {}): string | null {
    const sid = this.app.sessions.resolve(id);
    const run = this.runs.get(sid);
    if (!run) {
      // Untracked live child: protect conservatively while parent is live (matches `hasRunningSubagents`), allow orphan cleanup if dead.
      return opts.parentDead ? null : 'subagent';
    }
    if (
      run.phase === 'waiting_children' ||
      run.phase === 'waiting_parent' ||
      run.phase === 'finalizing'
    ) {
      return `subagent-${run.phase}`;
    }
    if (isActiveSubagentStatus(run.status)) return 'subagent-active';
    if (run.phase === 'running' || run.phase === 'needs_input') {
      return `subagent-${run.phase}`;
    }
    if (
      run.pendingSteers > 0 ||
      run.queuedSteers.length > 0 ||
      run.delivering ||
      run.pendingPrompt !== undefined ||
      run.pendingStop !== undefined ||
      run.pendingAgyAnswer !== undefined ||
      run.deferredTurnEnd !== undefined
    ) {
      return 'subagent-pending';
    }
    if (run.waiters.size > 0) return 'subagent-waiter';
    const view = this.branch(run);
    if (isActiveSubagentStatus(view.status)) return 'subagent-descendant';
    if (this.activeCount(sid) > 0 || this.hasPendingWake(sid) || this.deliveringParents.has(sid)) {
      return 'subagent-children';
    }
    if (!opts.parentDead && this.hasUndeliveredEventFromChild(run.parent, sid)) {
      return 'subagent-pending-wake';
    }
    return null;
  }

  /** Minimal run state for `App.idleProtectReason` / `sleepIdleSession` (T-408). */
  idleRunInfo(id: string): { status: SubagentStatus; startedSeen: boolean } | null {
    const run = this.runs.get(this.app.sessions.resolve(id));
    return run ? { status: run.status, startedSeen: run.startedSeen } : null;
  }

  /**
   * Synchronizes and persists resume metadata (`codex_thread`, `agy_session`, `transcript`, model/effort/no_prompt,
   * result and files) right before stopping a finished subagent process for idle sleep (T-408).
   */
  prepareIdleSleep(id: string): void {
    const sid = this.app.sessions.resolve(id);
    const info = this.app.sessions.get(sid);
    const run = this.runs.get(sid);
    const saved = this.store.getChild(sid);
    if (info) {
      const agent = subagentProgramOf(info);
      if (agent === 'codex') {
        const thread = info.codex_thread || this.app.codex.get(sid)?.threadId || run?.persistedCodexThread || saved?.codex_thread;
        if (thread) {
          info.codex_thread = thread;
          if (run) run.persistedCodexThread = thread;
        }
      } else if (agent === 'antigravity') {
        const agyDriver = this.app.agents.get('antigravity') as AgyDriver | undefined;
        const agySid = info.agy_session || agyDriver?.sessions.get(sid)?.sessionId || run?.persistedAgySession || saved?.agy_session;
        if (agySid) {
          info.agy_session = agySid;
          if (run) run.persistedAgySession = agySid;
        }
      }
    }
    if (run) this.persistRun(run, info);
  }

  /** True when the parent session has exited, crashed, or been removed (prevents spawning orphans after async awaits). */
  private isParentGone(parentId: string): boolean {
    const owner = this.app.sessions.resolve(parentId);
    const p = this.app.sessions.get(owner);
    if (!p) return true;
    return !isLiveState(p.state) || p.exit_code !== undefined;
  }

  /** Applies live changes to `subagent_max_per_parent`: trims excess finished unprotected idle children without killing active ones (T-409). */
  onMaxPerParentChanged(): void {
    const limit = this.maxPerParent();
    const parents = new Set<string>();
    for (const r of this.runs.values()) parents.add(r.parent);
    for (const pid of parents) this.trimIdleChildren(pid, limit);
  }

  /** Applies live switching of `subagent_delivery` (`events <-> wait`) across active parent sessions (T-391, P1-22). */
  onDeliveryModeChanged(mode: SubagentDeliveryMode): void {
    const parents = new Set<string>();
    for (const r of this.runs.values()) parents.add(r.parent);
    for (const s of this.app.sessions.list()) {
      if (s.exit_code === undefined) parents.add(s.session_id);
    }
    for (const pid of parents) {
      if (mode === 'wait') {
        this.cancelWakeTimer(pid);
        this.app.syncParentSubagentState(pid);
        const parentRun = this.runs.get(pid);
        if (parentRun?.phase === 'waiting_children' && this.activeCount(pid) === 0 && !this.deliveringParents.has(pid)) {
          const ans = parentRun.pendingFinalAnswer ?? '';
          delete parentRun.pendingFinalAnswer;
          delete parentRun.needsChildSynthesis;
          this.finishRun(parentRun, 'done', ans);
        }
      } else {
        if (this.isEventDrivenParent(pid)) {
          try {
            this.mailbox.clearExhausted(pid);
          } catch {
            /* logged */
          }
          this.wakeRetryAttempts.delete(pid);
          this.app.syncParentSubagentState(pid);
          if (this.hasPendingWake(pid)) this.scheduleWake(pid);
        }
      }
    }
  }

  /** Called when an agent's limit sleep gate wakes (reset / manual wake / setting off) to resume queued wakes (T-391, P1-14). */
  onAgentLimitWoke(agent: 'codex' | 'antigravity'): void {
    if (this.closing) return;
    for (const s of this.app.sessions.list()) {
      if (s.exit_code !== undefined || agentOf(s) !== agent) continue;
      if (!this.isEventDrivenParent(s.session_id)) continue;
      try {
        this.mailbox.clearExhausted(s.session_id);
      } catch {
        /* logged */
      }
      this.wakeRetryAttempts.delete(s.session_id);
      if (this.hasPendingWake(s.session_id)) {
        this.app.syncParentSubagentState(s.session_id);
        this.scheduleWake(s.session_id);
      }
    }
  }

  /** Seals the parent's current barrier wave when a new human turn or wake turn begins (idempotent, T-391, P1-6). */
  onParentHumanTurnStarted(parentId: string): void {
    const owner = this.app.sessions.resolve(parentId);
    this.markParentTurnBoundary(owner);
    this.wakeRetryAttempts.delete(owner);
    try {
      this.mailbox.clearExhausted(owner);
    } catch {
      /* logged */
    }
  }

  /** Called when a parent driver becomes idle, clears an open ask, exits limit sleep/TUI, or reconnects after restart (T-391). */
  onParentIdleForWake(parentId: string): void {
    if (this.closing) return;
    const owner = this.app.sessions.resolve(parentId);
    const parentRun = this.runs.get(owner);
    if (
      parentRun &&
      parentRun.phase === 'waiting_children' &&
      this.activeCount(owner) === 0 &&
      !this.hasPendingWake(owner) &&
      !this.deliveringParents.has(owner)
    ) {
      if (parentRun.wakeExhaustedError) {
        const err = parentRun.wakeExhaustedError;
        delete parentRun.wakeExhaustedError;
        delete parentRun.pendingFinalAnswer;
        delete parentRun.needsChildSynthesis;
        this.finishRun(parentRun, 'failed', '', err);
        return;
      }
      if (!this.isEventDrivenParent(owner) || !parentRun.needsChildSynthesis) {
        const ans = parentRun.pendingFinalAnswer ?? '';
        delete parentRun.pendingFinalAnswer;
        delete parentRun.needsChildSynthesis;
        this.finishRun(parentRun, 'done', ans);
        return;
      }
    }
    if (this.isEventDrivenParent(owner) && this.hasPendingWake(owner)) {
      this.scheduleWake(owner);
    }
  }

  /**
   * Claims ready `queued` wake events to piggyback onto a simultaneous human message (priority always goes to the human, T-391).
   * Returns null if no wake events are currently ready for `parentId`.
   */
  claimWakeForUserTurn(parentId: string): ClaimedUserTurnWake | null {
    if (this.closing) return null;
    const owner = this.app.sessions.resolve(parentId);
    if (!this.isEventDrivenParent(owner) || this.deliveringParents.has(owner)) return null;
    const activeWaves = this.activeBarrierWavesOf(owner);
    let claimed;
    try {
      claimed = this.mailbox.claimForUserTurn(owner, activeWaves, this.runningCount(owner));
    } catch {
      return null;
    }
    if (!claimed) return null;
    this.cancelWakeTimer(owner);
    const eventIds = claimed.events.map((e) => e.id);
    let settled = false;
    return {
      eventIds,
      envelope: claimed.envelope,
      confirm: () => {
        if (settled) return;
        settled = true;
        this.wakeRetryAttempts.delete(owner);
        try {
          this.mailbox.markDelivered(owner, eventIds);
        } catch {
          // Driver already accepted this human+wake turn: retry confirming on disk without re-sending to LLM (P0-4).
          this.recordDiskOp(owner, 'delivered', eventIds);
        }
        this.markParentTurnBoundary(owner);
        for (const cid of new Set(claimed.events.map((e) => e.childId))) this.app.noteActivity(cid);
        this.app.syncParentSubagentState(owner);
        if (this.hasPendingWake(owner)) this.scheduleWake(owner);
      },
      rollback: () => {
        if (settled) return;
        settled = true;
        try {
          this.mailbox.requeue(owner, eventIds);
        } catch {
          this.recordDiskOp(owner, 'requeue', eventIds);
        }
        this.app.syncParentSubagentState(owner);
        this.scheduleWake(owner);
      },
    };
  }

  /** Latest known `turnGen` of `childId` (for scoped event acknowledgment, P1-2). */
  turnGenOf(childId: string): number | undefined {
    const sid = this.app.sessions.resolve(childId);
    return this.runs.get(sid)?.turnGen ?? this.store.getChild(sid)?.turn_gen;
  }

  /** Marks matching undelivered mailbox events for `childId` as delivered when explicitly consumed by `wait_agent`/`read_agent` (T-391, P1-1, P1-2). */
  acknowledgeChildEvents(parentId: string, childId: string, opts: MarkChildDeliveredOptions = {}): void {
    const owner = this.app.sessions.resolve(parentId);
    const sid = this.app.sessions.resolve(childId);
    const scoped: MarkChildDeliveredOptions =
      opts.turnGen !== undefined ? opts : { ...opts, ...(this.turnGenOf(sid) !== undefined ? { turnGen: this.turnGenOf(sid) } : {}) };
    try {
      const count = this.mailbox.markChildDelivered(owner, sid, scoped);
      if (count > 0) {
        this.app.noteActivity(sid);
        this.app.syncParentSubagentState(owner);
      }
    } catch {
      /* logged by mailbox */
    }
  }

  /** MCP `read_agent`: returns paginated full report (including >100k persisted reports, P1-19), status/phase, pending question and verified files (T-391). */
  readChild(parentId: string, childId: string, opts: { offset?: number; maxChars?: number } = {}): SubagentReadResult {
    const owner = this.app.sessions.resolve(parentId);
    const sid = this.app.sessions.resolve(childId);
    const wait = this.statusOrPersisted(sid, owner);
    const run = this.runs.get(sid);
    const rec = run ? null : this.store.getChild(sid);
    const phase: SubagentPhase = run ? run.phase : wait.phase ?? wait.status;
    let full = run ? run.result : wait.result || '';
    if (!run && rec?.full_result_chars && rec.full_result_chars > full.length) {
      const persistedFull = this.store.readFullReport(sid);
      if (persistedFull !== null) full = persistedFull;
    }
    if (!full && run && this.app.pty.isLive(sid)) {
      full = latestTextSince(this.app.chat.items(sid), run.turnItemFloor);
    }
    const maxChars = Math.min(Math.max(500, Math.floor(opts.maxChars ?? 32_000)), 120_000);
    const offset = Math.min(Math.max(0, Math.floor(opts.offset ?? 0)), full.length);
    const slice = full.slice(offset, offset + maxChars);
    // Reading a settled or `waiting_parent` child acknowledges its matching queued mailbox events (all policies, preventing redundant wakes, P1-1).
    const turnGen = run?.turnGen ?? rec?.turn_gen;
    if (!isActiveSubagentStatus(wait.status)) {
      this.acknowledgeChildEvents(owner, sid, { ...(turnGen ? { turnGen } : {}) });
    } else if (phase === 'waiting_parent') {
      this.acknowledgeChildEvents(owner, sid, {
        kinds: ['question', 'blocker', 'update'],
        ...(turnGen ? { turnGen } : {}),
      });
    }
    return {
      session_id: wait.session_id,
      agent: wait.agent,
      status: wait.status,
      phase,
      ...(wait.model ? { model: wait.model } : {}),
      ...(wait.description ? { description: wait.description } : {}),
      ...(wait.steps !== undefined ? { steps: wait.steps } : {}),
      ...(wait.last ? { last: wait.last } : {}),
      ...(wait.duration_ms !== undefined ? { duration_ms: wait.duration_ms } : {}),
      ...(wait.usage ? { usage: wait.usage } : {}),
      ...(wait.error ? { error: wait.error } : {}),
      ...(wait.pending_question ? { pending_question: wait.pending_question } : {}),
      ...(wait.stall_warning ? { stall_warning: wait.stall_warning } : {}),
      ...(wait.files?.length ? { files: wait.files } : {}),
      total_chars: full.length,
      offset,
      returned_chars: slice.length,
      has_more: offset + slice.length < full.length,
      text: slice,
    };
  }

  /** MCP `stop_agent`: parent explicitly stops an active child subagent, advancing any barrier waiting on it (T-391, P1-7). */
  stopChild(parentId: string, childId: string, reason?: string): SubagentStopResult {
    this.checkOpen();
    const owner = this.app.sessions.resolve(parentId);
    const sid = this.app.sessions.resolve(childId);
    const childOwner = this.parentOf(sid);
    if (!childOwner) throw new HttpError(404, { error: 'субагент не найден — возможно, уже закрыт' });
    if (childOwner !== owner) throw new HttpError(409, { error: 'этот субагент принадлежит другой родительской сессии' });
    const run = this.runs.get(sid);
    const info = this.app.sessions.get(sid);
    const currentWait = run ? this.waitPayload(run) : this.statusOrPersisted(sid, owner);
    const agent = run?.agent ?? (info ? subagentProgramOf(info) : currentWait.agent);
    const why = reason?.trim() || 'остановлен родителем через stop_agent';
    const alreadyFinished = !run || (!isActiveSubagentStatus(run.status) && run.phase !== 'waiting_parent' && run.phase !== 'waiting_children');
    if (alreadyFinished) {
      // P1-7: preserve unread results and actual terminal status when the child already finished before `stop_agent`.
      return {
        session_id: sid,
        agent,
        status: currentWait.status,
        already_finished: true,
        reason: why,
      };
    }
    run.stoppedByParent = true;
    try {
      this.cancel(sid, why);
    } catch (e) {
      if (!(e instanceof HttpError && e.status === 404)) throw e;
    }
    this.acknowledgeChildEvents(owner, sid, { turnGen: run.turnGen, includeDelivering: false });
    this.app.syncParentSubagentState(owner);
    // If stopping this child unblocked a barrier wave of sibling completions, schedule delivery now.
    this.scheduleWake(owner);
    return {
      session_id: sid,
      agent,
      status: 'stopped',
      already_finished: false,
      reason: why,
    };
  }

  /**
   * MCP `reply_to_parent` (child-only upward channel, T-391):
   * strictly bound on the server to `childId`'s direct parent (`parent_session`).
   * `question` / `blocker` (or `waitReply: true`) urgently wakes the parent over barriers;
   * when `waitReply` is true, the child enters `waiting_parent` (0 tokens) when its turn ends.
   */
  replyToParent(
    childId: string,
    params: { kind: SubagentParentMessageKind; message: string; waitReply?: boolean; toolUseId?: string },
  ): SubagentReplyResult {
    this.checkOpen();
    const sid = this.app.sessions.resolve(childId);
    const run = this.runs.get(sid);
    const info = this.app.sessions.get(sid);
    const parentId = run?.parent ?? info?.parent_session;
    if (!parentId) {
      throw new HttpError(409, { error: 'инструмент reply_to_parent доступен только дочерним субагентам' });
    }
    const text = params.message.trim();
    if (!text) throw new HttpError(400, { error: 'сообщение родителю пустое → передай текст в поле message' });
    if (text.length > SUBAGENT_PROMPT_MAX) throw new HttpError(400, { error: `сообщение родителю длиннее ${SUBAGENT_PROMPT_MAX} символов` });
    const waitReply = params.waitReply !== undefined ? params.waitReply : params.kind === 'question' || params.kind === 'blocker';
    // P1-4: normalize `update` + `waitReply: true` to `question` so mailbox kind and `pendingQuestion` semantics always match.
    const effectiveKind: SubagentParentMessageKind = params.kind === 'update' && waitReply ? 'question' : params.kind;
    const urgent = effectiveKind === 'question' || effectiveKind === 'blocker' || waitReply;
    const at = nowIso();
    const idempotencyKey = params.toolUseId?.trim()
      ? `${sid}:reply:${params.toolUseId.trim()}`
      : `${sid}:reply:${randomUUID()}`;
    const { event } = this.mailbox.enqueue({
      idempotencyKey,
      parentId,
      childId: sid,
      waveId: run?.waveId,
      turnGen: run?.turnGen,
      kind: effectiveKind,
      childDesc: run?.description || info?.subagent_desc || 'Субагент',
      childAgent: run?.agent ?? (info ? subagentProgramOf(info) : 'claude'),
      childModel: run?.modelLabel,
      fullText: text,
      steps: run?.steps,
      waitReply,
      wakePolicy: run?.wakePolicy ?? DEFAULT_SUBAGENT_WAKE_POLICY,
      urgent,
    });
    if (run) {
      if (waitReply || effectiveKind === 'question' || effectiveKind === 'blocker') {
        run.pendingQuestion = {
          kind: effectiveKind === 'blocker' ? 'blocker' : 'question',
          message: text,
          at,
          waitReply,
        };
        run.last = shorten(oneLine(`${effectiveKind === 'blocker' ? 'блокер' : 'вопрос родителю'}: ${text}`), 120);
      } else {
        run.last = shorten(oneLine(text), 120);
      }
      this.syncParent(run, { persist: true });
      if (urgent) {
        for (const w of [...run.waiters]) w();
      }
    } else {
      this.app.syncParentSubagentState(parentId);
    }
    if (urgent) {
      this.wakeRetryAttempts.delete(parentId);
      this.scheduleWake(parentId);
    }
    return {
      event_id: event.id,
      seq: event.seq,
      parent_session: parentId,
      kind: effectiveKind,
      wait_reply: waitReply,
    };
  }

  /** Overrides watchdog/settle timings (tests). */
  setTimings(patch: Partial<SubagentTimings>): void {
    this.timings = { ...this.timings, ...patch };
    if (patch.promptReadyWaitMs !== undefined) this.promptReadyOverridden = true;
  }

  /** `POST /api/sessions/subagent`: create or continue a live child session for Claude Code, Codex or Antigravity. */
  async start(raw: Record<string, unknown>, bindingHint?: string): Promise<{ status: number; body: SubagentStartResponse; replay?: boolean }> {
    this.checkOpen();
    const req = this.parseRequest(raw);
    const parentId = this.app.sessions.resolve(req.parent_session);
    const parentInfo = this.app.sessions.get(parentId);
    if (!parentInfo) throw new HttpError(404, { error: 'родительская сессия не найдена — возможно, уже закрыта' });
    const depth = (parentInfo.subagent_depth ?? 0) + 1;
    if (depth > SUBAGENT_DEPTH_MAX) {
      throw new HttpError(409, { error: `достигнута максимальная глубина вложенности субагентов (${SUBAGENT_DEPTH_MAX}) → выполни работу в этом агенте` });
    }
    // A transport retry can arrive before the first launch returns or after a restart. Never
    // deduplicate by prompt, model or JSON-RPC sequence number: parallel equal jobs are legitimate.
    const toolId = req.tool_use_id;
    const requestId = req.request_id;
    // A best-effort match in the chat history is for display only.
    if (!toolId) req.tool_use_id = bindingHint;
    if (!toolId && !requestId) return this.launch(req, parentInfo, depth);
    const key = JSON.stringify([parentId, toolId, requestId]);
    const inFlight = this.launching.get(key);
    if (inFlight) return inFlight;
    const prior = this.store.listForParent(parentId).find((r) =>
      toolId ? r.agent.tool_use === toolId || r.tool_uses?.includes(toolId) : r.request_id === requestId);
    if (prior) {
      const session = this.app.sessions.get(prior.agent.id) ?? this.historicalSession(prior.agent.id);
      if (!session || session.parent_session !== parentId) throw new HttpError(409, { error: 'этот субагент принадлежит другой родительской сессии' });
      return { status: 200, replay: true, body: {
        session, session_id: session.session_id, agent: subagentProgramOf(session), model: prior.agent.model, role: prior.agent.role,
      } };
    }
    const start = this.launch(req, parentInfo, depth);
    this.launching.set(key, start);
    try {
      return await start;
    } finally {
      this.launching.delete(key);
    }
  }

  /** Only the caller's direct children, including an answer returned while its connection was down. */
  children(parent: string): ChatAgent[] {
    const children = new Map(this.store.listForParent(parent).map((r) => [r.agent.id, r.agent]));
    for (const run of this.runs.values()) {
      if (run.parent === parent) children.set(run.id, this.buildChatAgent(run));
    }
    return [...children.values()].reverse();
  }

  recoverStart(parent: string, request: string): Pick<SubagentStartResponse, 'session_id' | 'agent' | 'model'> {
    const owner = this.app.sessions.resolve(parent);
    if (!SESSION_ID_RE.test(request) || !this.app.sessions.get(owner)) throw new HttpError(404, { error: 'запуск не найден' });
    if (this.launching.has(JSON.stringify([owner, undefined, request]))) throw new HttpError(503, { error: 'субагент ещё запускается' });
    const record = this.store.listForParent(owner).find((r) => r.request_id === request);
    if (!record || this.parentOf(record.agent.id) !== owner) throw new HttpError(404, { error: 'запуск не найден' });
    return { session_id: record.agent.id, agent: record.agent.program ?? 'claude', model: record.agent.model };
  }

  private async launch(req: CreateSubagentRequest, parentInfo: SessionInfo, depth: number) {
    const parentId = parentInfo.session_id;
    // Monotonic cap (T-393): a restricted child cannot widen rights for nested children or resumed runs, even via an editing role.
    const parentCap: SubagentAccessLevel = parentInfo.parent_session ? this.accessLevelOf(parentId) : 'full';
    const resumeCap: SubagentAccessLevel = req.resume ? this.accessLevelOf(req.resume) : 'full';
    const cap = narrowSubagentAccess(parentCap, resumeCap);
    const reqLevel = subagentAccessFromMode(req.mode);
    if (narrowSubagentAccess(reqLevel, cap) !== reqLevel) {
      req.mode = cap;
    }
    const desc = req.desc ? shorten(oneLine(req.desc), DESC_MAX) : defaultDesc(req.prompt);
    // a call by a role (T-293): the role picks the agent, the model or profile, the level and the rights
    const role = req.role ? await this.applyRole(req, parentInfo, desc) : null;
    const parentProf = !req.resume && !role ? this.parentProfileOf(parentInfo) : null;
    const parentAgent: SubagentProgram = parentProf ? profileAgent(parentProf) : subagentProgramOf(parentInfo);
    const agent: SubagentProgram =
      req.agent ?? (!req.resume && req.model ? await this.inferAgentFromModel(req.model, req.provider, parentAgent) : parentAgent);
    if (role) this.roleCalls.set(req, role);
    const r = await this.startOrResume(req, parentInfo, depth, agent, desc);
    if (role) r.body.role = role.name;
    return r;
  }

  private async startOrResume(
    req: CreateSubagentRequest,
    parentInfo: SessionInfo,
    depth: number,
    agent: SubagentProgram,
    desc: string,
  ): Promise<{ status: number; body: SubagentStartResponse }> {
    this.checkOpen();
    if (req.resume) {
      if (this.app.idleSleep.isSleeping(req.resume)) {
        await this.app.idleSleep.waitExit(req.resume);
        this.checkOpen();
      }
      const existing = this.app.sessions.get(req.resume) ?? this.historicalSession(req.resume);
      if (existing) {
        if (!existing.parent_session) {
          throw new HttpError(409, { error: 'эта сессия — основная сессия доски, а не дочерний субагент → укажи номер разговора субагента' });
        }
        if (existing.parent_session !== parentInfo.session_id) {
          throw new HttpError(409, { error: 'этот субагент принадлежит другой родительской сессии' });
        }
        const existingAgent = subagentProgramOf(existing);
        if (req.agent && req.agent !== existingAgent) {
          throw new HttpError(409, { error: `разговор ${req.resume} идёт в ${AGENT_LABEL[existingAgent]}, а не в ${AGENT_LABEL[req.agent]}` });
        }
        if (this.app.pty.isLive(existing.session_id)) {
          // A live process already has its launch-time permissions and tools: cannot tighten live.
          const existingLevel = this.accessLevelOf(existing.session_id);
          const wantLevel = subagentAccessFromMode(req.mode);
          if (narrowSubagentAccess(existingLevel, wantLevel) !== existingLevel) {
            if (existingLevel === 'full') {
              const targetLabel = wantLevel === 'sandbox' ? 'только своя папка' : 'только чтение';
              throw new HttpError(409, { error: `У этого субагента ${AGENT_LABEL[existingAgent]} есть право записи → для режима «${targetLabel}» запусти нового без --resume` });
            }
            throw new HttpError(409, { error: `Этот субагент ${AGENT_LABEL[existingAgent]} запущен в режиме «только чтение» → для жёсткой песочницы запусти нового без --resume` });
          }
          if (this.isChildActive(existing.session_id)) {
            return this.continueLive(existing, existingAgent, req, desc);
          }
          const slot = this.reserveSlot(parentInfo.session_id);
          try {
            this.trimIdleChildren(parentInfo.session_id, slot.limit, existing.session_id);
            return await this.continueLive(existing, existingAgent, req, desc, slot.release);
          } finally {
            slot.release();
          }
        }
        const slot = this.reserveSlot(parentInfo.session_id);
        try {
          this.trimIdleChildren(parentInfo.session_id, slot.limit, existing.session_id);
          return await this.spawnChild(parentInfo, depth, existingAgent, req, desc, existing, slot.release);
        } finally {
          slot.release();
        }
      }
    }

    // T-302 / T-409: count only actively running children against the live concurrency cap from settings (finished `waiting` children do not block new calls)
    const slot = this.reserveSlot(parentInfo.session_id);
    try {
      this.trimIdleChildren(parentInfo.session_id, slot.limit);
      return await this.spawnChild(parentInfo, depth, agent, req, desc, null, slot.release);
    } finally {
      slot.release();
    }
  }

  /** `GET /api/sessions/subagent/:id`: current status and result without blocking. */
  status(id: string): SubagentWaitResponse {
    const run = this.requireRun(id);
    return this.waitPayload(run);
  }

  /** Whether child `id` has an active in-memory run (used by MCP `wait_agent`). */
  hasRun(id: string): boolean {
    return this.runs.has(this.app.sessions.resolve(id));
  }

  /** Exact access level of child `id` (`full`, `read-only`, `sandbox`); legacy `read_only: true` fails closed to `sandbox` (T-393). */
  accessLevelOf(id: string): SubagentAccessLevel {
    const sid = this.app.sessions.resolve(id);
    const run = this.runs.get(sid);
    if (run) return run.accessLevel;
    const saved = this.store.getChild(sid);
    if (!saved) return 'full';
    if (saved.access_level && isSubagentAccessLevel(saved.access_level)) return saved.access_level;
    return saved.read_only === true ? 'sandbox' : 'full';
  }

  /** Whether child `id` runs in a restricted (`read-only` or `sandbox`) mode (T-313, T-393). */
  isReadOnly(id: string): boolean {
    return this.accessLevelOf(id) !== 'full';
  }

  /** Whether child `id` was launched with explicit `no_prompt: true` (T-367). */
  isNoPrompt(id: string): boolean {
    const sid = this.app.sessions.resolve(id);
    return this.runs.get(sid)?.noPrompt === true;
  }

  /** Active profile of `parentInfo` matching its agent, if any (T-367: inherited recursively by child subagents). */
  private parentProfileOf(parentInfo: SessionInfo): ModelProfile | null {
    if (!parentInfo.profile) return null;
    const agent = subagentProgramOf(parentInfo);
    const found =
      agent === 'claude'
        ? this.app.providers.findProfile(parentInfo.profile)
        : readProfiles(this.app.settingsFile).find((p) => p.id === parentInfo.profile);
    return found && profileAgent(found) === agent ? found : null;
  }

  /**
   * Whether a read-only child `id` may auto-approve proven in-scope read permissions without prompting (T-349):
   * requires BOTH launch-time full policy (`run.fullAccess`) AND live `agent_permissions === 'full'` (immediate tightening).
   */
  canAutoAllowReadOnly(id: string): boolean {
    const sid = this.app.sessions.resolve(id);
    const run = this.runs.get(sid);
    if (!run || !run.readOnly || !run.fullAccess) return false;
    return readSettings(this.app.settingsFile).agent_permissions === 'full';
  }

  /** Parent session id of child `id` (live run, live session, or persisted history). */
  parentOf(id: string): string | undefined {
    const sid = this.app.sessions.resolve(id);
    return this.runs.get(sid)?.parent ?? this.app.sessions.get(sid)?.parent_session ?? this.store.getChild(sid)?.parent;
  }

  /** Current status from live RAM run or persisted disk history (for MCP `wait_agent` after restarts). */
  statusOrPersisted(id: string, parentId?: string): SubagentWaitResponse {
    const sid = this.app.sessions.resolve(id);
    const run = this.runs.get(sid);
    if (run) {
      if (parentId && run.parent !== parentId) throw new HttpError(409, { error: 'этот субагент принадлежит другой родительской сессии' });
      return this.waitPayload(run);
    }
    const rec = this.store.getChild(sid);
    if (!rec) throw new HttpError(404, { error: 'субагент не найден — возможно, родительская сессия уже закрыта' });
    if (parentId && rec.parent !== parentId) throw new HttpError(409, { error: 'этот субагент принадлежит другой родительской сессии' });
    const saved = storedStatus(rec);
    const status: SubagentStatus = isActiveSubagentStatus(saved) ? 'stopped' : saved;
    const startMs = Date.parse(rec.agent.started);
    const endMs = rec.agent.ended ? Date.parse(rec.agent.ended) : NaN;
    return {
      session_id: rec.agent.id,
      agent: rec.agent.program === 'codex' || rec.agent.program === 'antigravity' ? rec.agent.program : 'claude',
      status,
      result: status === 'done' ? (rec.agent.result ?? '') : '',
      ...(status !== 'done' && rec.agent.result ? { error: rec.agent.result } : {}),
      ...(Number.isFinite(startMs) && Number.isFinite(endMs) ? { duration_ms: Math.max(0, endMs - startMs) } : {}),
      ...(rec.agent.model ? { model: rec.agent.model } : {}),
      ...(rec.agent.description ? { description: rec.agent.description } : {}),
      ...(typeof rec.agent.steps === 'number' ? { steps: rec.agent.steps } : {}),
      ...(rec.agent.last ? { last: rec.agent.last } : {}),
      ...(status === 'done' && rec.read_only !== true && rec.agent.files?.length ? { files: rec.agent.files } : {}),
      ...(rec.phase ? { phase: status === 'stopped' && (rec.phase === 'running' || rec.phase === 'waiting_children' || rec.phase === 'waiting_parent' || rec.phase === 'finalizing') ? 'stopped' : rec.phase } : {}),
      ...(rec.wake_policy ? { wake_policy: rec.wake_policy } : {}),
      ...(rec.pending_question && rec.phase === 'waiting_parent' ? { pending_question: rec.pending_question } : {}),
    };
  }

  /**
   * Authorizes a parent session to access a file surfaced on one of its finished child agent plaques (T-350).
   * Requires strict parent ownership, non-read-only child, `done` state, and presence in the child's verified result files.
   */
  canParentAccessChildFile(parentId: string, childId: string, filePath: string): { allowed: boolean; expectedRealPath?: string } {
    const cid = this.app.sessions.resolve(childId);
    const pid = this.app.sessions.resolve(parentId);
    const run = this.runs.get(cid);
    if (run) {
      if (run.parent !== pid || run.readOnly || run.status !== 'done' || !run.files?.length) return { allowed: false };
      if (!run.files.some((f) => f.path === filePath)) return { allowed: false };
      const grant = this.app.attachments.findGrantForFile(cid, filePath);
      if (grant) return { allowed: true, expectedRealPath: grant.file.realPath };
      // Allow confirmed SendUserFile from the child's own chat (status === 'ok')
      const sent = this.app.chat.composedItems(cid).some(
        (it) => it.kind === 'tool' && it.name === 'SendUserFile' && it.status === 'ok' && !!it.files?.some((f) => f.path === filePath),
      );
      return { allowed: sent };
    }
    const rec = this.store.getChild(cid);
    if (!rec || rec.parent !== pid || rec.read_only === true || rec.agent.state !== 'done' || !rec.agent.files?.length) {
      return { allowed: false };
    }
    if (!rec.agent.files.some((f) => f.path === filePath)) return { allowed: false };
    const grant = this.app.attachments.findGrantForFile(cid, filePath);
    if (grant) return { allowed: true, expectedRealPath: grant.file.realPath };
    return { allowed: true };
  }

  /** `DELETE /api/sessions/subagent/:id`: cancel and stop a child subagent (with `onlyUnstarted`, never kills an already-working child — T-306). */
  cancel(id: string, reason = 'вызов субагента отменён', opts: { onlyUnstarted?: boolean } = {}): { session_id: string; status: SubagentStatus } {
    const sid = this.app.sessions.resolve(id);
    const run = this.runs.get(sid);
    const info = this.app.sessions.get(sid);
    if (!run && !info?.parent_session) {
      throw new HttpError(404, { error: 'субагент не найден — возможно, уже закрыт' });
    }
    if (opts.onlyUnstarted && run?.startedSeen) {
      this.app.log(`субагент ${sid}: ожидание qed agent прервано, но дочерняя сессия уже работает — не останавливаю`);
      return { session_id: sid, status: run.status };
    }
    if (run) {
      this.clearRunTimers(run);
      if (isActiveSubagentStatus(run.status)) this.finishRun(run, 'stopped', '', reason);
    }
    if (info?.parent_session) {
      this.app.killSession(sid);
    }
    return { session_id: sid, status: 'stopped' };
  }

  /**
   * Synchronous `qed agent` dropped its `/wait?sync=1` socket before a response was sent (e.g. `TerminateProcess`,
   * Bash 2-minute timeout, or parent turn Esc). Only cancel a silent unstarted launch (`!startedSeen`); never kill
   * a child that has already started working (T-306).
   */
  onSyncWaitAborted(id: string): void {
    if (this.closing) return;
    const sid = this.app.sessions.resolve(id);
    const run = this.runs.get(sid);
    if (!run || run.status !== 'running' || run.background || run.waiters.size > 0) return;
    if (run.startedSeen) {
      this.app.log(`субагент ${run.id}: ожидание qed agent прервано после старта — субагент продолжает работу`);
      return;
    }
    if (run.abortCancelTimer) clearTimeout(run.abortCancelTimer);
    run.abortCancelTimer = setTimeout(() => {
      run.abortCancelTimer = undefined;
      if (this.closing || run.status !== 'running' || run.background || run.waiters.size > 0 || run.startedSeen) return;
      this.app.log(`субагент ${run.id}: ожидание qed agent прервано до старта — останавливаю дочерний процесс`);
      try {
        this.cancel(run.id, 'команда qed agent прервана');
      } catch {
        /* already removed */
      }
    }, this.timings.abortCancelGraceMs);
    run.abortCancelTimer.unref?.();
  }

  /** `GET /api/sessions/subagent/:id/wait`: long-poll until the active turn ends or `timeoutMs` elapses. */
  async wait(id: string, timeoutMs = WAIT_SLICE_DEFAULT_MS, onAbort?: (stop: () => void) => void, parentId?: string): Promise<SubagentWaitResponse> {
    const sid = this.app.sessions.resolve(id);
    const run = this.runs.get(sid);
    if (!run || (parentId && run.parent !== parentId)) {
      if (parentId) return this.statusOrPersisted(sid, parentId);
      throw new HttpError(404, { error: 'субагент не найден — возможно, родительская сессия уже закрыта' });
    }
    if (run.abortCancelTimer) {
      clearTimeout(run.abortCancelTimer);
      run.abortCancelTimer = undefined;
    }
    if (this.restarting || this.branch(run).status !== 'running' || run.phase === 'waiting_parent') return this.waitPayload(run);
    const slice = Number.isFinite(timeoutMs) ? Math.min(Math.max(100, Math.floor(timeoutMs)), WAIT_SLICE_MAX_MS) : WAIT_SLICE_DEFAULT_MS;
    return new Promise<SubagentWaitResponse>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        run.waiters.delete(done);
        // Snapshot before another caller can resume the same conversation or dispose clears the manager.
        resolve(this.waitPayload(run));
      };
      const timer = setTimeout(done, slice);
      timer.unref?.();
      run.waiters.add(done);
      onAbort?.(done);
    });
  }

  keptState(id: string): KeptSubagent | undefined {
    const r = this.runs.get(id);
    if (!r) return;
    return {
      startedMs: r.startedMs,
      status: r.status, phase: r.phase, wakePolicy: r.wakePolicy, waveId: r.waveId, turnGen: r.turnGen,
      ...(r.pendingQuestion ? { pendingQuestion: { kind: r.pendingQuestion.kind, message: r.pendingQuestion.message, at: r.pendingQuestion.at } } : {}),
      ...(r.pendingFinalAnswer !== undefined ? { pendingFinalAnswer: r.pendingFinalAnswer } : {}),
      readOnly: r.readOnly, accessLevel: r.accessLevel, startedSeen: r.startedSeen,
      requestId: r.requestId, toolUses: [...r.toolUses],
      pendingPrompt: r.pendingPrompt, pendingStop: r.pendingStop, pendingAgyAnswer: r.pendingAgyAnswer,
      result: r.result, error: r.error,
    };
  }

  recoverClaudeHook(id: string): void {
    const run = this.runs.get(id);
    const info = this.app.sessions.get(id);
    if (this.closing || run?.agent !== 'claude' || !info?.parent_session || !this.app.pty.isLive(id)) return;
    try {
      // The request may have left Claude before shutdown and reached a closing socket afterwards.
      const hook = takeChildHook(this.app.settingsFile, id, info.cwd, run.startedMs);
      if (hook && isActiveSubagentStatus(run.status)) this.app.ingestHook(hook);
    } catch (e) {
      this.app.log(`субагент ${id}: не удалось прочитать событие перезапуска: ${(e as Error).message}`);
    }
  }

  /** Register the entire tree before projecting any parent state or waking a pending Stop. */
  adoptAll(children: SessionInfo[], kept: Map<string, KeptSubagent>): void {
    const recoveredParents = new Set(this.mailbox.recoverAll());
    const restored = children.map((info) => this.restoreRun(info, kept.get(info.session_id)));
    // Restore active barrier waves so parents restarted mid-turn keep sibling grouping intact (P1-6).
    for (const run of restored) {
      if (!run || !run.waveId || run.wakePolicy !== 'barrier' || !isActiveSubagentStatus(run.status)) continue;
      const m = /^w-(\d+)-/.exec(run.waveId);
      const seq = m ? Number(m[1]) : 1;
      const prev = this.parentWaves.get(run.parent);
      if (!prev || seq >= prev.seq) {
        this.parentWaves.set(run.parent, { id: run.waveId, seq, sealed: !this.isParentBusy(run.parent) });
      }
    }
    // Reconcile children that finished during the restart gap (between `beginShutdown(true)` and `adoptAll`, P0-6).
    for (const run of restored) {
      if (!run) continue;
      const state = kept.get(run.id);
      if (
        !isActiveSubagentStatus(run.status) &&
        state &&
        (isActiveSubagentStatus(state.status) || state.phase === 'finalizing') &&
        this.isEventDrivenParent(run.parent)
      ) {
        const kind: SubagentEventKind =
          run.status === 'done' ? 'completed' : run.status === 'interrupted' ? 'interrupted' : 'failed';
        const key = `${run.id}:t${run.turnGen}:${kind}`;
        if (!this.mailbox.hasEventForKey(run.parent, key)) {
          try {
            this.mailbox.enqueue({
              idempotencyKey: key,
              parentId: run.parent,
              childId: run.id,
              waveId: run.waveId,
              turnGen: run.turnGen,
              kind,
              childDesc: run.description,
              childAgent: run.agent,
              childModel: run.modelLabel,
              fullText: run.result,
              files: run.files?.map((f) => ({ name: f.name, path: f.path })),
              durationMs: run.endedMs ? Math.max(0, run.endedMs - run.startedMs) : undefined,
              steps: run.steps,
              error: run.error,
              wakePolicy: run.wakePolicy,
              urgent: false,
            });
            recoveredParents.add(run.parent);
          } catch {
            /* logged by mailbox */
          }
        }
      }
    }
    for (const run of restored) if (run) this.syncParent(run, { persist: true });
    for (const run of restored) {
      if (!run || !isActiveSubagentStatus(run.status)) continue;
      if (run.phase === 'waiting_parent' || run.phase === 'waiting_children') continue;
      const state = kept.get(run.id);
      if (run.agent === 'claude') {
        this.recoverClaudeHook(run.id);
        const info = this.app.sessions.get(run.id);
        if (info && state?.pendingStop && !run.stopSeq) {
          void this.finishClaudeTurn(run, info, state.pendingStop.answer, {}, state.pendingStop);
        }
        if (run.pendingPrompt && !run.delivering) {
          if (!run.startedSeen) this.armStartTimer(run);
          else void this.deliverInitialPrompt(run, run.pendingPrompt);
        }
      }
      if (run.agent === 'antigravity' && state?.pendingAgyAnswer !== undefined) {
        this.onAgyTurnEnded(run.id, { status: 'completed', answer: state.pendingAgyAnswer });
      }
    }
    // Re-sync and schedule pending mailbox wakes that survived the server restart (T-391)
    for (const pid of recoveredParents) {
      this.app.syncParentSubagentState(pid);
      this.scheduleWake(pid);
    }
  }

  adopt(info: SessionInfo): void {
    this.adoptAll([info], new Map());
  }

  /** A terminal may stay live long after Esc, failure or a final answer. */
  private restoreRun(info: SessionInfo, kept?: KeptSubagent): SubagentRun | undefined {
    if (!info.parent_session) return;
    const rec = this.store.getChild(info.session_id);
    const saved = rec?.parent === info.parent_session ? rec : undefined;
    const agent = subagentProgramOf(info);
    const keptPhase = kept?.phase ?? saved?.phase;
    const previous = kept?.status ?? (saved && storedStatus(saved));
    const exited = info.exit_code !== undefined;
    let status: SubagentStatus;
    if (previous && !isActiveSubagentStatus(previous) && (kept || !info.permission)) status = previous;
    else if (exited) status = info.state === 'crashed' ? 'failed' : 'stopped';
    else if (info.state === 'needs_input' || kept?.status === 'needs_input') status = 'needs_input';
    else if (info.state === 'crashed' || info.state === 'limit') status = 'failed';
    else if (keptPhase === 'waiting_children' || keptPhase === 'waiting_parent') status = 'running';
    else if (info.state === 'waiting' && !kept?.pendingStop && kept?.pendingAgyAnswer === undefined && !kept?.pendingPrompt) status = 'done';
    else status = 'running';
    const active = isActiveSubagentStatus(status);
    const needsInput = status === 'needs_input';
    const accessLevel: SubagentAccessLevel =
      kept?.accessLevel ??
      (saved?.access_level && isSubagentAccessLevel(saved.access_level) ? saved.access_level : undefined) ??
      (kept?.readOnly === true || saved?.read_only === true ? 'sandbox' : 'full');
    const readOnly = accessLevel !== 'full';
    const ended = saved?.agent.ended || info.ended || info.updated;
    const priorResult = previous === status ? (kept?.result ?? saved?.agent.result) : undefined;
    if (!active && !exited && (info.state === 'starting' || info.state === 'running' || info.state === 'needs_input')) {
      info.state = 'waiting';
      delete info.permission;
    }
    const roleName = info.subagent_role || saved?.agent.role;
    const perm = needsInput
      ? info.permission
        ? sanitizeSubagentPermission(info.permission)
        : saved?.agent.permission
      : undefined;
    const reason =
      needsInput && !perm
        ? redactPermissionText(info.last_ask || saved?.agent.needs_input_reason || 'требуется подтверждение в чате или терминале субагента')
        : undefined;
    const restoredPhase: SubagentPhase =
      status === 'running' && (keptPhase === 'waiting_parent' || keptPhase === 'waiting_children' || keptPhase === 'finalizing')
        ? keptPhase
        : status;
    const restoredPendingQ = kept?.pendingQuestion ?? saved?.pending_question;
    const run: SubagentRun = {
      id: info.session_id,
      parent: info.parent_session,
      requestId: kept?.requestId ?? saved?.request_id,
      agent,
      description: info.subagent_desc || saved?.agent.description || 'Субагент',
      modelLabel: saved?.agent.model || this.modelLabelOf(info, agent),
      ...(saved?.choice_name ? { choiceName: saved.choice_name } : {}),
      instructions: saved?.instructions ?? false,
      ...(saved?.no_prompt ? { noPrompt: true } : {}),
      ...(saved?.claude_model ? { claudeModel: saved.claude_model } : {}),
      ...(saved?.claude_effort ? { claudeEffort: saved.claude_effort } : {}),
      background: saved?.agent.background ?? false,
      readOnly,
      accessLevel,
      fullAccess: saved?.read_full_access === true,
      startedIso: saved?.agent.started || info.started,
      startedMs: kept?.startedMs ?? (Date.parse(saved?.agent.started || info.started) || Date.now()),
      ...(active ? {} : { endedIso: ended, endedMs: Date.parse(ended) || Date.now() }),
      status,
      phase: restoredPhase,
      wakePolicy: kept?.wakePolicy ?? saved?.wake_policy ?? (saved?.agent.background ? DEFAULT_SUBAGENT_WAKE_POLICY : 'manual'),
      ...(kept?.waveId ?? saved?.wave_id ? { waveId: kept?.waveId ?? saved?.wave_id } : {}),
      turnGen: kept?.turnGen ?? saved?.turn_gen ?? 1,
      ...(restoredPendingQ && restoredPhase === 'waiting_parent'
        ? { pendingQuestion: { ...restoredPendingQ, waitReply: true } }
        : {}),
      ...(kept?.pendingFinalAnswer !== undefined ? { pendingFinalAnswer: kept.pendingFinalAnswer } : {}),
      ...(needsInput ? { statusBeforeInput: 'running' as const } : {}),
      ...(perm ? { permission: perm } : {}),
      ...(reason ? { needsInputReason: reason } : {}),
      result: status === 'done' ? (priorResult ?? info.last_message ?? '') : '',
      ...(!active && status !== 'done' ? { error: kept?.error || (previous === status && saved?.agent.result) || info.end_reason || info.last_message } : {}),
      steps: saved?.agent.steps ?? 0,
      ...(saved?.agent.last ? { last: saved.agent.last } : {}),
      turnItemFloor: 0,
      waiters: new Set(),
      startedSeen: kept?.startedSeen ?? true,
      ...(active && agent === 'claude' && kept?.pendingPrompt ? { pendingPrompt: kept.pendingPrompt } : {}),
      stopSeq: 0,
      toolUse: saved?.agent.tool_use || kept?.toolUses?.at(-1),
      toolUses: new Set([...(kept?.toolUses ?? []), ...(saved?.tool_uses ?? []), ...(saved?.agent.tool_use ? [saved.agent.tool_use] : [])]),
      ...(info.codex_thread ? { persistedCodexThread: info.codex_thread } : {}),
      ...(info.agy_session ? { persistedAgySession: info.agy_session } : {}),
      ...(!readOnly && status === 'done' && saved?.agent.files?.length ? { files: saved.agent.files } : {}),
      ...(roleName ? { role: { id: '', name: roleName, mode: 'edit' as const, reason: '', project: '', task: null, logged: true } } : {}),
      pendingSteers: 0,
      queuedSteers: [],
    };
    this.runs.set(info.session_id, run);
    this.app.chat.hydrateLiveAgent(run.parent, saved?.agent ?? this.buildChatAgent(run), [...run.toolUses]);
    return run;
  }

  /** Called by `ChatHub` when a parent tool row binds to child `childId`: persists `tool_use` across restarts (T-306, T-307). */
  onAgentBound(parent: string, childId: string, toolUse: string): void {
    const run = this.runs.get(childId);
    if (run) {
      if (!run.toolUse) run.toolUse = toolUse;
      run.toolUses.add(toolUse);
    }
    this.store.patchToolUse(parent, childId, toolUse);
  }

  /**
   * Restores persisted historical child plaques for `parentId` into `ChatHub` (T-306, T-307) so plaques remain
   * visible and clickable after server restarts and when reopening past chats.
   */
  hydrateParent(parentId: string): void {
    const list = this.store.listForParent(parentId);
    for (const rec of list) {
      if (this.runs.has(rec.agent.id)) continue;
      const normalizedState = rec.agent.state === 'running' || rec.agent.state === 'needs_input' ? 'stopped' : rec.agent.state;
      const allowFiles = normalizedState === 'done' && rec.read_only !== true && !!rec.agent.files?.length;
      const { permission: _p, needs_input_reason: _r, files: _oldFiles, ...restAgent } = rec.agent;
      const agent: ChatAgent = {
        ...restAgent,
        // Not live in `this.runs`: normalize any stale active state (`running`/`needs_input`) from an unexpected crash/restart
        state: normalizedState,
        ...(allowFiles ? { files: rec.agent.files } : {}),
      };
      this.app.chat.hydrateLiveAgent(parentId, agent, rec.tool_uses);
    }
  }

  /** Builds a read-only ended `SessionInfo` for a persisted historical child subagent so `LiveAgentLayer` can open its chat (T-306). */
  historicalSession(childId: string): SessionInfo | undefined {
    const rec = this.store.getChild(childId);
    if (!rec) return undefined;
    const ended = rec.agent.ended || rec.updated || rec.agent.started;
    return {
      session_id: rec.agent.id,
      task: null,
      state: rec.agent.state === 'failed' ? 'crashed' : 'ended',
      started: rec.agent.started,
      updated: ended,
      ended,
      cwd: rec.cwd,
      cols: DEFAULT_COLS,
      rows: DEFAULT_ROWS,
      worktree: cwdIsWorktree(rec.cwd),
      ...(rec.agent.program && rec.agent.program !== 'claude' ? { agent: rec.agent.program } : {}),
      ...(rec.codex_thread ? { codex_thread: rec.codex_thread } : {}),
      ...(rec.agy_session ? { agy_session: rec.agy_session } : {}),
      ...(rec.profile ? { profile: rec.profile } : {}),
      ...(rec.codex_model ? { codex_model: rec.codex_model } : {}),
      ...(rec.codex_effort ? { codex_effort: rec.codex_effort } : {}),
      ...(rec.codex_provider ? { codex_provider: rec.codex_provider } : {}),
      ...(rec.agy_model ? { agy_model: rec.agy_model } : {}),
      ...(rec.agy_effort ? { agy_effort: rec.agy_effort } : {}),
      ...(rec.agy_provider ? { agy_provider: rec.agy_provider } : {}),
      ...(rec.account_id ? { account_id: rec.account_id } : {}),
      parent_session: rec.parent,
      subagent_desc: rec.agent.description,
      ...(rec.agent.role ? { subagent_role: rec.agent.role } : {}),
      subagent_depth: rec.subagent_depth ?? 1,
    };
  }

  /** Saved Claude Code transcript path for a persisted historical child, if any (T-306). */
  historicalTranscript(childId: string): string | undefined {
    return this.store.getChild(childId)?.transcript;
  }

  /** Hook arrived for a child Claude Code session (`App.ingestHook`). */
  onHook(info: SessionInfo, event: HookEvent, payload: Record<string, unknown>): void {
    const run = this.runs.get(info.session_id);
    if (!run) return;
    this.noteStarted(run);
    if (event === 'session-start') {
      if (run.pendingPrompt !== undefined && !run.delivering) void this.deliverInitialPrompt(run, run.pendingPrompt);
      return;
    }
    if (event === 'user-prompt-submit') {
      run.stopSeq++;
      delete run.pendingPrompt;
      delete run.pendingStop;
      delete run.deferredTurnEnd;
      delete run.pendingQuestion;
      delete run.pendingFinalAnswer;
      delete run.stallWarning;
      this.loopTracker.reset(run.id);
      if (run.status !== 'running' || run.phase !== 'running') {
        const wasEnded = run.status !== 'running';
        run.status = 'running';
        run.phase = 'running';
        run.turnGen++;
        delete run.statusBeforeInput;
        delete run.permission;
        delete run.needsInputReason;
        if (wasEnded) {
          run.startedMs = Date.now();
          delete run.endedIso;
          delete run.endedMs;
          delete run.error;
          run.turnItemFloor = this.app.chat.items(run.id).length;
          run.result = '';
          delete run.files;
        }
        this.syncParent(run, { persist: true });
      }
      return;
    }
    if (event === 'stop') {
      delete run.pendingPrompt;
      if (info.state === 'background') return; // still waiting on its own background tasks
      const msg = typeof payload.last_assistant_message === 'string' && payload.last_assistant_message.trim() ? payload.last_assistant_message.trim() : '';
      if (run.pendingSteers > 0) {
        run.deferredTurnEnd = { kind: 'claude', info, answer: msg, payload };
        return;
      }
      void this.finishClaudeTurn(run, info, msg, payload);
      return;
    }
    if (event === 'stop-failure') {
      run.stopSeq++;
      const details = typeof payload.error_details === 'string' && payload.error_details.trim() ? payload.error_details.trim() : '';
      const last = typeof payload.last_assistant_message === 'string' && payload.last_assistant_message.trim() ? payload.last_assistant_message.trim() : '';
      const err = info.last_message || last || details || 'ошибка выполнения';
      this.finishRun(run, 'failed', '', err);
      return;
    }
    if (event === 'session-end' && isActiveSubagentStatus(run.status)) {
      run.stopSeq++;
      this.finishRun(run, 'stopped', '', 'сессия субагента закрылась');
    }
  }

  /** Codex main turn ended (`CodexSession.turnEnded`). */
  onCodexTurnEnded(id: string, outcome: CodexTurnOutcome): void {
    const run = this.runs.get(id);
    if (!run || !isActiveSubagentStatus(run.status)) return;
    if (outcome.status === 'interrupted') {
      this.finishRun(run, 'interrupted', '', 'остановлено пользователем');
      return;
    }
    if (outcome.status === 'failed') {
      this.finishRun(run, 'failed', '', outcome.error || 'ошибка Codex');
      return;
    }
    if (run.pendingSteers > 0) {
      run.deferredTurnEnd = { kind: 'codex', outcome };
      return;
    }
    const answer = outcome.answer.trim() || latestTextSince(this.app.chat.items(id), run.turnItemFloor);
    this.completeChildTurn(run, answer);
  }

  /** Antigravity main turn ended (`AgySession.turnEnded` / `finishSelfTurn`). */
  onAgyTurnEnded(id: string, outcome: AgyTurnOutcome): void {
    const run = this.runs.get(id);
    if (!run || !isActiveSubagentStatus(run.status)) return;
    if (outcome.status === 'interrupted') {
      this.finishRun(run, 'interrupted', '', 'остановлено пользователем');
      return;
    }
    if (outcome.status === 'failed') {
      this.finishRun(run, 'failed', '', outcome.error || 'ошибка Antigravity');
      return;
    }
    if (run.pendingSteers > 0) {
      run.deferredTurnEnd = { kind: 'agy', outcome };
      return;
    }
    // ACP supplies the answer for this turn. Chat history can include an earlier turn or a pre-tool message.
    const answer = outcome.answer.trim();
    if (!answer && !run.pendingQuestion?.waitReply) {
      this.finishRun(run, 'failed', '', 'Antigravity не вернул ответ → повтори запрос.');
      return;
    }
    if (this.app.attachments.hasGrants(id) && !run.pendingQuestion?.waitReply) {
      const seq = ++run.stopSeq;
      run.pendingAgyAnswer = answer;
      void this.app.chat
        .readNow(id)
        .catch(() => undefined)
        .finally(() => {
          if (run.stopSeq === seq && run.status === 'running') this.completeChildTurn(run, answer);
        });
      return;
    }
    this.completeChildTurn(run, answer);
  }

  /** User interrupted a child session with Esc (`App.escStopped`, `App.onChatInterrupted`, `App.permissionAsks`). */
  onInterrupted(id: string): void {
    const run = this.runs.get(id);
    if (!run || !isActiveSubagentStatus(run.status)) return;
    this.finishRun(run, 'interrupted', '', 'остановлено пользователем');
  }

  /** Async start of a child Codex session failed (`CodexDriver.spawn`). */
  onStartFailed(id: string, why: string): void {
    const run = this.runs.get(id);
    if (!run || !isActiveSubagentStatus(run.status)) return;
    this.finishRun(run, 'failed', '', why);
  }

  /** Live child session state changed (`App.publish`). */
  onSessionChanged(info: SessionInfo): void {
    const run = this.runs.get(info.session_id);
    if (!run) return;
    const nextModel = this.modelLabelOf(info, run.agent);
    let dirty = false;
    let wake = false;
    if (nextModel && nextModel !== run.modelLabel) {
      run.modelLabel = nextModel;
      dirty = true;
    }

    const openAsks = this.app.chat.asks.ofSession(info.session_id);
    const waitingAsk = info.state === 'waiting' && openAsks.length > 0;
    if (info.state === 'needs_input' || waitingAsk) {
      this.noteStarted(run);
      const nextPerm = info.permission ? sanitizeSubagentPermission(info.permission) : undefined;
      const nextReason = nextPerm
        ? undefined
        : redactPermissionText(
            info.last_ask || (waitingAsk ? 'субагент ждёт ответ на вопрос' : 'требуется подтверждение в чате или терминале субагента'),
          );
      if (run.status !== 'needs_input' || !sameSubagentPermission(run.permission, nextPerm) || run.needsInputReason !== nextReason) {
        if (run.status !== 'needs_input') {
          run.statusBeforeInput = run.status;
          run.phaseBeforeInput = run.phase;
        }
        run.status = 'needs_input';
        run.phase = 'needs_input';
        if (nextPerm) run.permission = nextPerm;
        else delete run.permission;
        if (nextReason) run.needsInputReason = nextReason;
        else delete run.needsInputReason;
        delete run.endedIso;
        delete run.endedMs;
        delete run.error;
        dirty = true;
        wake = true;
      }
    } else if (info.state === 'running' || info.state === 'background') {
      if (run.status === 'needs_input') {
        // Resumed mid-turn after confirmation/denial: preserve startedMs, turnItemFloor, and prior specialized phase
        run.status = 'running';
        run.phase = run.phaseBeforeInput && run.phaseBeforeInput !== 'needs_input' ? run.phaseBeforeInput : 'running';
        delete run.statusBeforeInput;
        delete run.phaseBeforeInput;
        delete run.permission;
        delete run.needsInputReason;
        dirty = true;
      } else if (info.state === 'running' && (run.status !== 'running' || run.phase === 'waiting_parent' || run.phase === 'waiting_children')) {
        const wasEnded = run.status !== 'running';
        run.status = 'running';
        run.phase = 'running';
        run.turnGen++;
        delete run.pendingQuestion;
        delete run.pendingFinalAnswer;
        delete run.needsChildSynthesis;
        delete run.wakeExhaustedError;
        delete run.statusBeforeInput;
        delete run.phaseBeforeInput;
        delete run.permission;
        delete run.needsInputReason;
        if (wasEnded) {
          run.result = '';
          delete run.files;
          run.startedMs = Date.now();
          delete run.endedIso;
          delete run.endedMs;
          delete run.error;
          run.turnItemFloor = this.app.chat.items(run.id).length;
        }
        dirty = true;
      }
    } else if (info.state === 'waiting' && run.status === 'needs_input' && openAsks.length === 0) {
      // Permission/prompt cleared without returning to `running`: restore prior status & phase (never stay stuck in needs_input)
      const prev = run.statusBeforeInput && run.statusBeforeInput !== 'needs_input' ? run.statusBeforeInput : 'running';
      run.status = prev;
      run.phase = run.phaseBeforeInput && run.phaseBeforeInput !== 'needs_input' ? run.phaseBeforeInput : prev;
      delete run.statusBeforeInput;
      delete run.phaseBeforeInput;
      delete run.permission;
      delete run.needsInputReason;
      dirty = true;
    }

    const metaChanged =
      (!!info.codex_thread && info.codex_thread !== run.persistedCodexThread) ||
      (!!info.agy_session && info.agy_session !== run.persistedAgySession);
    if (dirty) this.syncParent(run, { persist: true });
    else if (metaChanged) this.persistRun(run, info);
    if (wake) {
      for (const w of [...run.waiters]) w();
      run.waiters.clear();
    }
  }

  /** Child pty exited (`App.onPtyExit`). */
  onPtyExit(id: string, code: number, killed: boolean): void {
    const run = this.runs.get(id);
    if (!run) return;
    if (isActiveSubagentStatus(run.status)) {
      const info = this.app.sessions.get(id);
      if (killed) this.finishRun(run, 'stopped', '', 'субагент остановлен');
      else {
        const base = info?.end_reason || `процесс субагента вышел (код ${code})`;
        const detail = code !== 0 ? childExitDetail(this.app.pty.scrollback(id)) : '';
        this.finishRun(run, 'failed', '', detail ? `${detail} (${base})` : base);
      }
    }
  }

  /** Child or parent session was removed (`App.killSession`). */
  onSessionRemoved(id: string): void {
    this.cancelWakeTimer(id);
    const diskTimer = this.diskRetryTimers.get(id);
    if (diskTimer) {
      clearTimeout(diskTimer);
      this.diskRetryTimers.delete(id);
    }
    this.pendingDiskOps.delete(id);
    this.deliveredInMemory.delete(id);
    for (const [k, v] of [...this.pendingEnqueues]) {
      if (v.input.parentId === id || v.runId === id) this.pendingEnqueues.delete(k);
    }
    this.parentWaves.delete(id);
    this.wakeRetryAttempts.delete(id);
    this.loopTracker.reset(id);
    const run = this.runs.get(id);
    if (run) {
      this.clearRunTimers(run);
      if (isActiveSubagentStatus(run.status)) this.finishRun(run, 'stopped', '', 'субагент закрыт');
      this.runs.delete(id);
    }
    let removedChild = false;
    for (const [cid, r] of [...this.runs]) {
      if (r.parent !== id) continue;
      removedChild = true;
      this.loopTracker.reset(cid);
      this.clearRunTimers(r);
      r.stoppedByParent = true;
      if (isActiveSubagentStatus(r.status)) this.finishRun(r, 'stopped', '', 'родительская сессия закрыта');
      this.runs.delete(cid);
    }
    if (!this.closing) {
      this.mailbox.clearParent(id);
      if (removedChild) this.app.syncParentSubagentState(id);
    }
  }

  dispose(): void {
    this.app.chat.off('ops', this.onOpsBound);
    for (const entry of this.wakeTimers.values()) clearTimeout(entry.timer);
    this.wakeTimers.clear();
    for (const t of this.diskRetryTimers.values()) clearTimeout(t);
    this.diskRetryTimers.clear();
    this.pendingDiskOps.clear();
    this.pendingEnqueues.clear();
    this.deliveredInMemory.clear();
    this.deliveringParents.clear();
    this.wakeRetryAttempts.clear();
    this.loopTracker.clearAll();
    for (const run of this.runs.values()) {
      this.clearRunTimers(run);
      run.stopSeq++;
      if (this.closing === 'stop' && isActiveSubagentStatus(run.status)) {
        this.finishRun(run, 'stopped', '', 'сервер QED выключен');
      }
      for (const w of [...run.waiters]) w();
      run.waiters.clear();
    }
    this.runs.clear();
  }

  // ---------- internals ----------------------------------------------------------------------------

  private requireRun(id: string): SubagentRun {
    const run = this.runs.get(this.app.sessions.resolve(id));
    if (!run) throw new HttpError(404, { error: 'субагент не найден — возможно, родительская сессия уже закрыта' });
    return run;
  }

  private parseRequest(raw: Record<string, unknown>): CreateSubagentRequest {
    const parent = typeof raw.parent_session === 'string' ? raw.parent_session.trim() : '';
    if (!parent) throw new HttpError(400, { error: 'не указана родительская сессия (поле parent_session)' });
    const agentRaw = raw.agent;
    if (agentRaw !== undefined && agentRaw !== null && agentRaw !== '') {
      if (!isSubagentProgram(agentRaw)) {
        throw new HttpError(400, { error: `среда субагента «${String(agentRaw)}» не поддерживается → укажи claude, codex или antigravity (флаг --agent)` });
      }
    }
    const prompt = typeof raw.prompt === 'string' ? raw.prompt.trim() : '';
    if (!prompt) throw new HttpError(400, { error: 'задача субагента пустая → передай текст в поле prompt' });
    if (prompt.length > SUBAGENT_PROMPT_MAX) throw new HttpError(400, { error: `задача субагента длиннее ${SUBAGENT_PROMPT_MAX} символов` });
    const resume = typeof raw.resume === 'string' && raw.resume.trim() ? raw.resume.trim().toLowerCase() : undefined;
    if (resume && !SESSION_ID_RE.test(resume)) {
      throw new HttpError(400, { error: 'номер разговора субагента (resume) должен быть UUID' });
    }
    const effort = typeof raw.effort === 'string' && raw.effort.trim() ? raw.effort.trim() : undefined;
    if (effort !== undefined && !isProfileLevel(effort)) {
      throw new HttpError(400, { error: unknownEffortError(effort) });
    }
    const mode = typeof raw.mode === 'string' && raw.mode.trim() ? raw.mode.trim() : undefined;
    if (mode !== undefined && !(AGENT_MODES as readonly string[]).includes(mode)) {
      throw new HttpError(400, { error: `режим разрешений «${mode}» не знаю → один из: ${AGENT_MODES.join(', ')}` });
    }
    const wakeRaw = typeof raw.wake_policy === 'string' && raw.wake_policy.trim() ? raw.wake_policy.trim() : undefined;
    if (wakeRaw !== undefined && !isSubagentWakePolicy(wakeRaw)) {
      throw new HttpError(400, { error: `политику пробуждения «${wakeRaw}» не знаю → укажи barrier, each или manual` });
    }
    const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
    const model = str(raw.model);
    const provider = str(raw.provider);
    const role = str(raw.role);
    if (provider && !model && !role) {
      throw new HttpError(400, { error: 'провайдер (provider) указывается только вместе с моделью (model)' });
    }
    return {
      parent_session: parent,
      request_id: typeof raw.request_id === 'string' && SESSION_ID_RE.test(raw.request_id) ? raw.request_id : undefined,
      agent: isSubagentProgram(agentRaw) ? agentRaw : undefined,
      model,
      provider,
      desc: str(raw.desc),
      prompt,
      resume,
      no_prompt: raw.no_prompt === true,
      effort: effort as ProfileLevel | undefined,
      mode,
      cwd: str(raw.cwd),
      detach: raw.detach === true,
      wake_policy: wakeRaw,
      role,
      tool_use_id: str(raw.tool_use_id),
    };
  }

  /**
   * A call by a role (T-293): the role of the settings named by `req.role` sets the request's agent, model or profile,
   * level and rights (`--mode plan` for advice). Refused — and written into the journal of the roles as skipped — when
   * the role is off, its profile gone, the parent session already on its model, its program missing, or its agent's
   * limit at the role's threshold: the main agent does the work itself then.
   */
  private async applyRole(req: CreateSubagentRequest, parentInfo: SessionInfo, desc: string): Promise<RoleCallInfo> {
    const sf = this.app.settingsFile;
    const roles = readRoles(sf);
    const role = findRole(req.role ?? '', roles);
    if (!role) {
      const on = roles.filter((r) => r.enabled).map((r) => `«${r.name}»`);
      throw new HttpError(400, { error: `роли «${req.role}» нет в настройках → ${on.length ? `включены: ${on.join(', ')}` : 'включи роль в настройках доски («Роли и субагенты»)'}` });
    }
    if (req.agent || req.model || req.provider) throw new HttpError(400, { error: `роль «${role.name}» сама выбирает среду и модель → убери --agent и --model` });
    const reqLevel = subagentAccessFromMode(req.mode);
    if (role.access === 'advice' && req.mode && reqLevel === 'full') {
      throw new HttpError(400, { error: `роль «${role.name}» только советует → без --mode или --mode read-only / sandbox` });
    }
    const targetAccess: SubagentAccessLevel =
      role.access === 'advice'
        ? reqLevel === 'sandbox'
          ? 'sandbox'
          : 'read-only'
        : reqLevel;
    const mode: 'plan' | 'edit' = targetAccess !== 'full' ? 'plan' : 'edit';
    const info: RoleCallInfo = {
      id: role.id,
      name: role.name,
      mode,
      reason: desc,
      project: this.app.sessions.rootOf(parentInfo.session_id) ?? this.app.root ?? parentInfo.cwd,
      task: parentInfo.task ?? null,
      logged: false,
    };
    if (info.task) {
      try {
        const t = loadTask(info.project, info.task);
        if (t?.title) info.taskTitle = t.title;
      } catch {
        // the journal names the task by its number alone
      }
    }
    const skip = (why: string): never => {
      this.logRole(info, role, parentInfo.session_id, undefined, 'skipped', 0, why);
      throw new HttpError(409, { error: `роль «${role.name}» пропущена: ${why} → сделай работу сам` });
    };
    if (!role.enabled) skip('она выключена в настройках');
    const boardSettings = readSettings(sf);
    const profiles = [...readProfiles(sf), ...readProviderModelProfiles(sf)];
    const target = roleTarget(role, profiles, boardSettings);
    if (target.missing) skip('её профиль удалён — выбери модель роли в настройках');
    if (roleSameAsSession(role, this.parentChoice(parentInfo), profiles, boardSettings)) skip('сессия уже идёт на модели роли');
    if (!process.env.QED_PTY_CMD && !this.app.agents.available(target.agent)) skip(`${AGENT_LABEL[target.agent]} не установлен на этом компьютере`);
    if (role.quota !== null) {
      const used = await this.usedOf(target.agent);
      if (used !== null && used >= role.quota) skip(`лимит ${AGENT_LABEL[target.agent]} израсходован на ${Math.round(used)} % — порог роли ${role.quota} %`);
    }
    // the role's agent even when a conversation goes on: one of another agent is refused as a plain `--resume` would be
    req.agent = target.agent;
    if (!req.resume) {
      if (role.profile) req.model = role.profile;
      else if (role.model) {
        // a model of a provider in Claude Code is a choice by itself (`m-…`, T-141); Codex and Antigravity name their provider with the model
        if (target.agent === 'claude' && role.provider) req.model = providerModelProfileId(role.provider, role.model);
        else {
          req.model = role.model;
          if (role.provider) req.provider = role.provider;
        }
      }
      if (!req.effort && role.effort) req.effort = role.effort;
    }
    if (targetAccess !== 'full') req.mode = targetAccess;
    return info;
  }

  /** What the parent session runs on, for the same-model check of a role. */
  private parentChoice(info: SessionInfo): SessionChoice {
    const agent = agentOf(info);
    if (agent === 'codex') return { agent, profile: info.profile ?? null, model: info.codex_model ?? null, provider: info.codex_provider ?? null };
    if (agent === 'antigravity') return { agent, profile: info.profile ?? null, model: info.agy_model ?? null, provider: info.agy_provider ?? null };
    return { agent: 'claude', profile: info.profile ?? null, model: this.app.chat.snapshot(info.session_id)?.model ?? null };
  }

  /** The most used window of `agent`'s limits, %; null — not known in ROLE_QUOTA_WAIT_MS (the call goes on unchecked). */
  private async usedOf(agent: AgentRole['agent']): Promise<number | null> {
    const src = agent === 'codex' ? this.app.codexLimits : agent === 'antigravity' ? this.app.agyLimits : this.app.limits;
    let timer: NodeJS.Timeout | undefined;
    try {
      const r = await Promise.race([
        src.get(false),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), ROLE_QUOTA_WAIT_MS);
          timer.unref?.();
        }),
      ]);
      if (!r || !r.windows.length) return null;
      return Math.max(...r.windows.map((w) => w.used));
    } catch {
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** One line of the journal of the roles (T-293, T-302: fills `model` on `skipped` via `roleWhere`). */
  private logRole(info: RoleCallInfo, role: AgentRole | null, parent: string, run: SubagentRun | undefined, status: RoleCallStatus, durationMs: number, result: string): void {
    const sf = this.app.settingsFile;
    const model = run?.modelLabel || (role ? roleWhere(role, readProfiles(sf), providerNameOf(sf)) : '');
    const entry: RoleCallEntry = {
      at: run?.startedIso && status !== 'skipped' ? new Date(run.startedMs).toISOString() : nowIso(),
      project: info.project,
      task: info.task,
      ...(info.taskTitle ? { task_title: info.taskTitle } : {}),
      session: parent,
      ...(run ? { child: run.id } : {}),
      role: info.id,
      role_name: info.name,
      agent: run?.agent ?? role?.agent ?? 'claude',
      model,
      mode: info.mode,
      reason: info.reason,
      status,
      duration_ms: Math.max(0, Math.round(durationMs)),
      result,
    };
    appendRoleCall(entry, roleLogNextTo(sf));
  }

  /**
   * Resolves optional `req.provider` (exact id or unique display name) to its QED provider id; throws 400 on unknown/ambiguous.
   */
  private resolveProviderHint(provider: string | undefined): string | null {
    if (!provider) return null;
    const resolved = resolveProviderId(provider, readProviders(this.app.settingsFile));
    if (typeof resolved !== 'string') throw new HttpError(400, { error: resolved.error });
    return resolved;
  }

  /**
   * When `agent` is omitted, infers the target environment from `model` without hijacking profiles or crossing engines
   * unexpectedly (T-402):
   * 1) exact synthetic `m-…` id -> `claude`; exact profile id -> that profile's agent;
   * 2) explicit `provider` -> stays on `parentAgent` (never jumps engines behind the caller's back);
   * 3) checks `parentAgent` first (loading its catalog if cold);
   * 4) checks the other two environments (cached profiles/providers/catalogs first, then cold available catalogs);
   *    if 2 other environments match -> 400 ambiguity error; if 0 match -> falls back to `parentAgent`.
   */
  private async inferAgentFromModel(model: string, provider: string | undefined, parentAgent: SubagentProgram): Promise<SubagentProgram> {
    const providerId = this.resolveProviderHint(provider);
    if (providerId) return parentAgent;
    const raw = model.trim();
    const q = norm(raw);
    if (PROVIDER_SYNTHETIC_ID_RE.test(raw)) return 'claude';
    const sf = this.app.settingsFile;
    const exactProfile = readProfiles(sf).find((p) => p.id.toLowerCase() === q);
    if (exactProfile) return profileAgent(exactProfile);

    const matches = async (candidate: SubagentProgram, loadCatalog: boolean): Promise<boolean> => {
      if (candidate === 'claude') {
        let known = this.app.models.known();
        if (loadCatalog && !known?.length) {
          known = (await this.app.models.get()).models;
        }
        const res = pickChoice(raw, agentChoices(sf, known?.length ? known : null), { catalogEmpty: !known?.length });
        return !Array.isArray(res) || res[0].includes('подходит к нескольким');
      }
      if (candidate === 'codex') {
        let list: CodexModel[];
        if (loadCatalog && !this.app.codexModels.known()?.length) {
          list = (await this.app.codexModelList()).models;
        } else {
          const own = this.app.codexModels.known() ?? [];
          list = [...own, ...providerCodexModels(readProviders(sf), (sid) => serviceById(sid))];
        }
        const profiles = agentProfileChoices(sf, 'codex', process.env, list);
        const res = pickCodexChoice(raw, null, profiles, list, { allowColdFallback: false });
        return !Array.isArray(res) || res[0].includes('подходит к нескольким');
      }
      let list: AgyModel[];
      if (loadCatalog && !this.app.agyModels.known()?.length) {
        list = (await this.app.agyModelList()).models;
      } else {
        const own = this.app.agyModels.known() ?? [];
        list = [...own, ...providerAgyModels(readProviders(sf))];
      }
      const profiles = agentProfileChoices(sf, 'antigravity', process.env, list);
      const res = pickAgyChoice(raw, null, profiles, list, { allowColdFallback: false });
      return !Array.isArray(res) || res[0].includes('подходит к нескольким') || res[0].includes('нет глубины') || res[0].includes('нет регулировки');
    };

    if (await matches(parentAgent, true)) return parentAgent;

    const others = (['claude', 'codex', 'antigravity'] as const).filter((a) => a !== parentAgent);
    const cachedHits: SubagentProgram[] = [];
    for (const other of others) {
      if (await matches(other, false)) cachedHits.push(other);
    }
    if (cachedHits.length === 1) return cachedHits[0];
    if (cachedHits.length > 1) {
      throw new HttpError(400, {
        error: `«${raw}» подходит для нескольких сред (${cachedHits.map((a) => AGENT_LABEL[a]).join(', ')}) → укажи agent (${cachedHits.join(' / ')}) или точный номер профиля`,
      });
    }

    const isCold = (a: SubagentProgram): boolean =>
      a === 'claude'
        ? this.app.models.known() === null
        : a === 'codex'
          ? this.app.codexModels.known() === null
          : this.app.agyModels.known() === null;
    const coldOthers = others.filter((a) => isCold(a) && (a === 'claude' || this.app.agents.available(a)));
    if (coldOthers.length) {
      const checks = await Promise.all(coldOthers.map(async (a) => ((await matches(a, true)) ? a : null)));
      const coldHits = checks.filter((a): a is SubagentProgram => a !== null);
      if (coldHits.length === 1) return coldHits[0];
      if (coldHits.length > 1) {
        throw new HttpError(400, {
          error: `«${raw}» подходит для нескольких сред (${coldHits.map((a) => AGENT_LABEL[a]).join(', ')}) → укажи agent (${coldHits.join(' / ')}) или точный номер профиля`,
        });
      }
    }
    return parentAgent;
  }

  /**
   * Resolves & validates a Claude Code subagent's model, profile, provider, instructions and effort BEFORE any state
   * mutation (shared by `spawnClaudeChild` and live `continueLive`).
   */
  private async resolveClaudeTarget(
    sessionId: string,
    parentInfo: SessionInfo | null,
    prev: SessionInfo | null,
    req: CreateSubagentRequest,
    live?: {
      profileId?: string;
      model?: string;
      provider?: string | null;
      effort?: ProfileLevel | null;
      instructions: boolean;
      noPrompt: boolean;
    },
  ): Promise<{
    choice: AgentChoice | null;
    profile: ModelProfile | null;
    prof: ProfileEnv | null;
    modelArg: string | undefined;
    providerId: string | null;
    effort: ProfileLevel | null;
    extraEnv: Record<string, string>;
    instructions: boolean;
    noPrompt: boolean;
    modelLabelText: string;
    choiceName: string | undefined;
  }> {
    const settingsFile = this.app.settingsFile;
    const providerIdHint = this.resolveProviderHint(req.provider);
    let claudeModels: ModelOption[] | null = this.app.models.known();
    let choice: AgentChoice | null = null;
    if (req.model) {
      const raw = req.model.trim();
      const q = norm(raw);
      const coldChoices = agentChoices(settingsFile, claudeModels);
      const exactColdId = !providerIdHint ? coldChoices.filter((c) => c.id.toLowerCase() === q) : [];
      let picked: AgentChoice | string[];
      if (exactColdId.length === 1) {
        picked = exactColdId[0];
      } else {
        if (!claudeModels?.length) {
          const list = await this.app.models.get();
          claudeModels = list.models.length ? list.models : null;
        }
        const choices = agentChoices(settingsFile, claudeModels);
        picked = pickChoice(raw, choices, { providerId: providerIdHint, catalogEmpty: !claudeModels?.length });
        if (Array.isArray(picked) && !providerIdHint) {
          const other = pickChoice(raw, [...agentProfileChoices(settingsFile, 'codex'), ...agentProfileChoices(settingsFile, 'antigravity')], {
            catalogEmpty: true,
          });
          if (!Array.isArray(other) && other.profile && !picked[0].includes('подходит к нескольким')) {
            const a = profileAgent(other.profile);
            throw new HttpError(400, { error: `профиль «${other.name}» создан для ${AGENT_LABEL[a]}, а не для Claude Code → укажи --agent ${a}` });
          }
          if (!claudeModels?.length && isModelValue(raw) && !picked[0].includes('подходит к нескольким')) {
            picked = { id: raw, name: raw, kind: 'claude', model: raw, provider: null, providerId: null, instructions: false };
          }
        }
      }
      if (Array.isArray(picked)) {
        throw new HttpError(400, { error: picked[0], details: picked });
      }
      if (picked.problem) throw new HttpError(409, { error: `агент «${picked.name}» не запустить: ${picked.problem}` });
      choice = picked;
    }

    const reqAccess = subagentAccessFromMode(req.mode);
    const isRestricted = reqAccess !== 'full';
    let profile: ModelProfile | null = choice?.profile ?? null;
    if (!choice) {
      if (live) {
        const curProf = live.profileId ? this.app.providers.findProfile(live.profileId) : null;
        if (curProf && profileAgent(curProf) === 'claude') profile = curProf;
      } else {
        const prevProf = prev?.profile ? this.app.providers.findProfile(prev.profile) : null;
        const parentProf = !prev && !req.role && parentInfo ? this.parentProfileOf(parentInfo) : null;
        if (prevProf && profileAgent(prevProf) === 'claude') {
          profile = prevProf;
        } else if (parentProf && profileAgent(parentProf) === 'claude') {
          // T-410: restricted technical subagents (read-only/sandbox, e.g. review/audit) do not pull a parent profile
          // without explicit model/profile selection; normal same-engine children still inherit parent profile (T-367).
          if (!isRestricted) profile = parentProf;
        }
        // T-410: never fall back to board default `chat_profile` for child subagents without explicit model/profile.
      }
    }

    const prevRun = !live && prev ? this.runs.get(sessionId) : undefined;
    const prevRec = !live && prev ? this.store.getChild(sessionId) : null;
    const modelArg = choice?.model ?? profile?.model ?? (live && !req.model ? live.model : !req.model && prev ? (prevRun?.claudeModel ?? prevRec?.claude_model) : undefined);
    const providerId = profile?.provider ?? null;

    if (req.effort) {
      if (providerId) {
        const prov = readProviders(settingsFile).find((x) => x.id === providerId);
        const pm = prov?.models.find((m) => m.id === modelArg) ?? null;
        const why = validateClaudeEffort(req.effort, { isProvider: true, providerModel: pm, providerName: prov?.name, modelId: modelArg });
        if (why) throw new HttpError(400, { error: why });
      } else {
        if (!claudeModels?.length) {
          const list = await this.app.models.get();
          claudeModels = list.models.length ? list.models : null;
        }
        const effectiveModelId =
          modelArg ||
          (live ? this.app.chat.snapshot(sessionId)?.model : parentInfo ? this.app.chat.snapshot(parentInfo.session_id)?.model : undefined) ||
          readSettings(settingsFile).chat_model ||
          'default';
        const why = validateClaudeEffort(req.effort, {
          isProvider: false,
          modelId: effectiveModelId,
          claudeModels,
        });
        if (why) throw new HttpError(400, { error: why });
      }
    }

    const effectiveProfile = profile ? { ...profile, ...(req.effort ? { level: req.effort } : {}) } : null;
    let prof: ProfileEnv | null = null;
    if (effectiveProfile) {
      const envRes = profileEnv(this.app, effectiveProfile, sessionId, { strictEffort: Boolean(req.effort) });
      if (envRes && 'problem' in envRes) {
        if (choice || req.effort || live) {
          throw new HttpError(409, { error: `агент «${choice?.name ?? profile?.name ?? modelArg ?? 'Claude Code'}» не запустить: ${envRes.problem}` });
        }
        profile = null;
      } else {
        prof = envRes;
      }
    }

    const effectiveEffort: ProfileLevel | null =
      req.effort ??
      (choice
        ? (profile?.level ?? null)
        : live
          ? (live.effort ?? profile?.level ?? null)
          : (prevRun?.claudeEffort ?? prevRec?.claude_effort ?? profile?.level ?? null));
    const extraEnv: Record<string, string> = {};
    if (!effectiveProfile && effectiveEffort && isEffortLevel(effectiveEffort)) {
      extraEnv.CLAUDE_CODE_EFFORT_LEVEL = effectiveEffort;
    }

    const noPrompt =
      req.no_prompt === true ||
      (!!live && !req.model && live.noPrompt) ||
      (!live && !req.model && !!prev && (prevRun?.noPrompt === true || prevRec?.no_prompt === true));
    const pFile = profile ? profileFile(profilesDir(settingsFile), profile.id) : '';
    const instructions = !!profile && !noPrompt && profileUsesBackgroundPrompt(profile) && fs.existsSync(pFile);
    const modelLabelText = choice?.name ?? (profile?.name || (modelArg ? modelLabel(modelArg, claudeModels ?? []) : 'Claude Code'));
    const choiceName = choice?.name ?? profile?.name;
    return {
      choice,
      profile,
      prof,
      modelArg,
      providerId: profile?.provider ?? null,
      effort: effectiveEffort,
      extraEnv,
      instructions,
      noPrompt,
      modelLabelText,
      choiceName,
    };
  }

  private async continueLive(
    info: SessionInfo,
    agent: SubagentProgram,
    req: CreateSubagentRequest,
    desc: string,
    onClaimed?: () => void,
  ): Promise<{ status: number; body: SubagentStartResponse }> {
    const id = info.session_id;
    const existingRun = this.runs.get(id);
    if (existingRun?.status === 'needs_input' || info.state === 'needs_input') {
      throw new HttpError(409, { error: 'субагент ждёт подтверждения пользователя → открой его плашку в чате и ответь на запрос' });
    }
    const sf = this.app.settingsFile;
    const saved = existingRun ? null : this.store.getChild(id);
    const savedAccess: SubagentAccessLevel = existingRun
      ? existingRun.accessLevel
      : saved?.access_level && isSubagentAccessLevel(saved.access_level)
        ? saved.access_level
        : saved?.read_only === true
          ? 'sandbox'
          : 'full';
    const nextAccessLevel = existingRun ? existingRun.accessLevel : narrowSubagentAccess(savedAccess, subagentAccessFromMode(req.mode));
    const nextReadOnly = nextAccessLevel !== 'full';

    // Validate & plan ALL model/provider/effort/profile changes BEFORE mutating `run` or `info` (so errors never corrupt state).
    let codexPlan: {
      setModel?: { model: string | undefined; effort: CodexEffort | null | undefined };
      nextProfileId?: string | null;
      restyleNote?: string;
      modelLabel?: string;
      choiceName?: string;
      instructions?: boolean;
      noPrompt?: boolean;
    } | null = null;
    let agyPlan: {
      setModel?: { model: string | undefined; effort: AgyEffort | null | undefined; provider?: string | null };
      nextProfileId?: string | null;
      restyleNote?: string;
      modelLabel?: string;
      choiceName?: string;
      instructions?: boolean;
      noPrompt?: boolean;
    } | null = null;
    let claudeRestartPlan: {
      target: Awaited<ReturnType<SubagentManager['resolveClaudeTarget']>>;
    } | null = null;

    if (agent === 'codex' && (req.model || req.effort || req.provider)) {
      const providerId = this.resolveProviderHint(req.provider);
      const codexRes = await this.app.codexModelList();
      const list = codexRes.models;
      const profiles = agentProfileChoices(sf, 'codex', process.env, list);
      if (req.model) {
        const prevProf = info.profile ? (readProfiles(sf).find((p) => p.id === info.profile && profileAgent(p) === 'codex') ?? null) : null;
        const picked = pickCodexChoice(req.model, providerId, profiles, list, { allowColdFallback: true });
        if (Array.isArray(picked)) throw new HttpError(400, { error: picked[0], details: picked });
        if (picked.kind === 'profile') {
          if (picked.choice.problem) throw new HttpError(409, { error: `агент «${picked.choice.name}» не запустить: ${picked.choice.problem}` });
          const prof = picked.profile;
          if ((prof.provider ?? null) !== (info.codex_provider ?? null)) {
            throw new HttpError(409, { error: 'Codex не меняет провайдера начатого разговора → запусти нового субагента без --resume' });
          }
          const whyModel = this.app.codexChoiceProblem(prof.model, prof.provider ?? null);
          if (whyModel) throw new HttpError(400, { error: whyModel });
          let effort: CodexEffort | null | undefined;
          if (req.effort) {
            const v = validateCodexExplicitEffort(req.effort, prof.model, prof.provider ?? null, list, sf);
            if ('error' in v) throw new HttpError(400, { error: v.error });
            effort = v.effort;
          } else if (prof.level) {
            effort = profileCodexEffort(prof.level);
          } else if (info.codex_effort) {
            const cm = list.find((m) => (m.provider ?? null) === (prof.provider ?? null) && m.value === prof.model);
            if (cm && !cm.efforts.includes(info.codex_effort)) effort = cm.default_effort ?? null;
          }
          const allowSubagents = !nextReadOnly && (info.subagent_depth ?? 0) < SUBAGENT_DEPTH_MAX;
          const hadCustomDelivery = !!prevProf && (profileLayoutSwitch(prevProf) || profileSendMode(prevProf) === 'file');
          const boardSubagents = readSettings(sf).board_subagents !== false;
          const note = codexProfileText(prof, profileUsesBackgroundPrompt(prevProf), { hadCustomDelivery, noPrompt: req.no_prompt, allowSubagents, boardSubagents });
          codexPlan = {
            setModel: { model: prof.model, effort },
            nextProfileId: prof.id,
            restyleNote: note ?? undefined,
            modelLabel: prof.name,
            choiceName: prof.name,
            instructions: !req.no_prompt && profileUsesBackgroundPrompt(prof),
            noPrompt: req.no_prompt === true,
          };
        } else {
          if ((picked.provider ?? null) !== (info.codex_provider ?? null)) {
            throw new HttpError(409, { error: 'Codex не меняет провайдера начатого разговора → запусти нового субагента без --resume' });
          }
          const whyModel = this.app.codexChoiceProblem(picked.model, picked.provider);
          if (whyModel) throw new HttpError(400, { error: whyModel });
          let effort: CodexEffort | null | undefined;
          if (req.effort) {
            const v = validateCodexExplicitEffort(req.effort, picked.model, picked.provider, list, sf);
            if ('error' in v) throw new HttpError(400, { error: v.error });
            effort = v.effort;
          } else if (info.codex_effort) {
            const cm = picked.codexModel ?? list.find((m) => (m.provider ?? null) === picked.provider && m.value === picked.model);
            if (cm && !cm.efforts.includes(info.codex_effort)) effort = cm.default_effort ?? null;
          }
          const hadCustomDelivery = !!prevProf && (profileLayoutSwitch(prevProf) || profileSendMode(prevProf) === 'file');
          const note =
            profileUsesBackgroundPrompt(prevProf) || hadCustomDelivery
              ? codexProfileText(null, profileUsesBackgroundPrompt(prevProf), {
                  hadCustomDelivery,
                  boardSubagents: readSettings(sf).board_subagents !== false,
                })
              : null;
          codexPlan = {
            setModel: { model: picked.model, effort },
            nextProfileId: null,
            restyleNote: note ?? undefined,
            modelLabel: picked.label,
            choiceName: picked.label,
            instructions: false,
            noPrompt: req.no_prompt === true,
          };
        }
      } else if (req.effort) {
        const effModel = info.codex_model || readSettings(sf).codex_model || list.find((m) => !m.provider && m.is_default)?.value;
        const v = validateCodexExplicitEffort(req.effort, effModel, info.codex_provider ?? null, list, sf);
        if ('error' in v) throw new HttpError(400, { error: v.error });
        codexPlan = { setModel: { model: undefined, effort: v.effort } };
      }
    }

    if (agent === 'antigravity' && (req.model || req.effort || req.provider)) {
      const providerId = this.resolveProviderHint(req.provider);
      const agyRes = await this.app.agyModelList();
      const list = agyRes.models;
      const own = list.filter((m) => !m.provider);
      const profiles = agentProfileChoices(sf, 'antigravity', process.env, list);
      if (req.model) {
        const prevProf = info.profile ? (readProfiles(sf).find((p) => p.id === info.profile && profileAgent(p) === 'antigravity') ?? null) : null;
        const picked = pickAgyChoice(req.model, providerId, profiles, list, { allowColdFallback: true });
        if (Array.isArray(picked)) throw new HttpError(400, { error: picked[0], details: picked });
        if (picked.kind === 'profile') {
          if (picked.choice.problem) throw new HttpError(409, { error: `агент «${picked.choice.name}» не запустить: ${picked.choice.problem}` });
          const prof = picked.profile;
          const prov = prof.provider ?? null;
          const split = !prov && own.length ? agySplitChoice(prof.model, isAgyEffort(prof.level) ? prof.level : null, own) : { model: prof.model, effort: isAgyEffort(prof.level) ? prof.level : null };
          const nextModel = split.model ?? prof.model;
          const whyModel = this.app.agyChoiceProblem(nextModel, prov, null);
          if (whyModel) throw new HttpError(400, { error: whyModel });
          let nextEffort: AgyEffort | null | undefined;
          if (req.effort) {
            const v = validateAgyExplicitEffort(req.effort, nextModel, prov, list, agyRes.default?.model, sf);
            if ('error' in v) throw new HttpError(400, { error: v.error });
            nextEffort = v.effort;
          } else if (split.effort) {
            nextEffort = split.effort;
          } else if (info.agy_effort) {
            const am = prov ? list.find((m) => m.provider === prov && m.id === nextModel) : agyModelOf(nextModel, own, null);
            if (am && (!am.efforts.length || !am.efforts.includes(info.agy_effort))) nextEffort = am.default_effort ?? null;
          }
          const note = agyProfileText(req.no_prompt ? null : prof, profileUsesBackgroundPrompt(prevProf));
          agyPlan = {
            setModel: { model: nextModel, effort: nextEffort, provider: prov },
            nextProfileId: prof.id,
            restyleNote: note ?? undefined,
            modelLabel: prof.name,
            choiceName: prof.name,
            instructions: !req.no_prompt && profileUsesBackgroundPrompt(prof),
            noPrompt: req.no_prompt === true,
          };
        } else {
          const nextModel = picked.model;
          const prov = picked.provider;
          const whyModel = this.app.agyChoiceProblem(nextModel, prov, null);
          if (whyModel) throw new HttpError(400, { error: whyModel });
          let nextEffort: AgyEffort | null | undefined;
          if (req.effort) {
            const v = validateAgyExplicitEffort(req.effort, nextModel, prov, list, agyRes.default?.model, sf);
            if ('error' in v) throw new HttpError(400, { error: v.error });
            nextEffort = v.effort;
          } else if (picked.effort) {
            nextEffort = picked.effort;
          } else if (info.agy_effort) {
            const am = picked.agyModel ?? (prov ? list.find((m) => m.provider === prov && m.id === nextModel) : agyModelOf(nextModel, own, null));
            if (am && (!am.efforts.length || !am.efforts.includes(info.agy_effort))) nextEffort = am.default_effort ?? null;
          }
          const note = profileUsesBackgroundPrompt(prevProf) ? agyProfileText(null, true) : null;
          agyPlan = {
            setModel: { model: nextModel, effort: nextEffort, provider: prov },
            nextProfileId: null,
            restyleNote: note ?? undefined,
            modelLabel: picked.label,
            choiceName: picked.label,
            instructions: false,
            noPrompt: req.no_prompt === true,
          };
        }
      } else if (req.effort) {
        const effModel = info.agy_model || readSettings(sf).agy_model || agyRes.default?.model;
        const v = validateAgyExplicitEffort(req.effort, effModel, info.agy_provider ?? null, list, agyRes.default?.model, sf);
        if ('error' in v) throw new HttpError(400, { error: v.error });
        agyPlan = { setModel: { model: undefined, effort: v.effort } };
      }
    }

    if (agent === 'claude' && (req.model !== undefined || req.effort !== undefined || req.no_prompt === true || req.provider !== undefined)) {
      const prevProfileId = info.profile;
      const prevProvider = existingRun?.claudeProvider ?? (prevProfileId ? (this.app.providers.findProfile(prevProfileId)?.provider ?? null) : null);
      const liveState = {
        profileId: prevProfileId,
        model: existingRun?.claudeModel,
        provider: prevProvider,
        effort: existingRun?.claudeEffort ?? null,
        instructions: existingRun?.instructions ?? saved?.instructions ?? false,
        noPrompt: existingRun?.noPrompt ?? false,
      };
      const target = await this.resolveClaudeTarget(id, null, info, req, liveState);
      const nextProfileId = target.profile?.id;
      const needsRestart =
        nextProfileId !== liveState.profileId ||
        target.providerId !== liveState.provider ||
        (req.model !== undefined && target.modelArg !== liveState.model) ||
        (req.effort !== undefined && req.effort !== liveState.effort) ||
        target.instructions !== liveState.instructions ||
        target.noPrompt !== liveState.noPrompt;
      if (needsRestart) {
        if (existingRun && existingRun.status === 'running' && existingRun.phase === 'running') {
          throw new HttpError(409, { error: 'субагент Claude Code сейчас выполняет ход → дождись ответа или запусти нового без --resume' });
        }
        claudeRestartPlan = { target };
      }
    }

    // All validation passed — now safely create/reset `run` and apply the prepared plan.
    let run = existingRun;
    if (!run) {
      const wakePolicy: SubagentWakePolicy = req.wake_policy ?? (req.detach ? DEFAULT_SUBAGENT_WAKE_POLICY : 'manual');
      run = {
        id,
        parent: info.parent_session!,
        agent,
        description: info.subagent_desc || desc,
        modelLabel: this.modelLabelOf(info, agent),
        instructions: saved?.instructions === true,
        background: req.detach === true,
        readOnly: nextReadOnly,
        accessLevel: nextAccessLevel,
        fullAccess: saved?.read_full_access === true && readSettings(sf).agent_permissions === 'full' && req.mode !== 'default',
        startedIso: info.started,
        startedMs: Date.now(),
        status: 'running',
        phase: 'running',
        wakePolicy,
        ...(wakePolicy === 'barrier' ? { waveId: this.currentWaveId(info.parent_session!) } : {}),
        turnGen: (saved?.turn_gen ?? 0) + 1,
        result: '',
        steps: 0,
        turnItemFloor: this.app.chat.items(id).length,
        waiters: new Set(),
        startedSeen: true,
        stopSeq: 0,
        ...(req.tool_use_id ? { toolUse: req.tool_use_id } : {}),
        toolUses: new Set(req.tool_use_id ? [req.tool_use_id] : []),
        pendingSteers: 0,
        queuedSteers: [],
      };
      this.runs.set(id, run);
    } else {
      delete run.pendingAgyAnswer;
      delete run.pendingStop;
      delete run.deferredTurnEnd;
      delete run.pendingQuestion;
      delete run.pendingFinalAnswer;
      delete run.stoppedByParent;
      delete run.stallWarning;
      this.loopTracker.reset(run.id);
      run.pendingSteers = 0;
      run.queuedSteers.length = 0;
      if (req.desc) {
        run.description = desc;
        info.subagent_desc = desc;
      }
      if (req.tool_use_id) {
        run.toolUse = req.tool_use_id;
        run.toolUses.add(req.tool_use_id);
      }
      run.background = req.detach === true;
      run.wakePolicy = req.wake_policy ?? (req.detach ? run.wakePolicy || DEFAULT_SUBAGENT_WAKE_POLICY : 'manual');
      if (run.wakePolicy === 'barrier') run.waveId = this.currentWaveId(run.parent);
      else delete run.waveId;
      run.turnGen++;
      run.status = 'running';
      run.phase = 'running';
      delete run.statusBeforeInput;
      delete run.permission;
      delete run.needsInputReason;
      run.startedMs = Date.now();
      run.stopSeq++;
      this.clearRunTimers(run);
      delete run.pendingPrompt;
      delete run.endedIso;
      delete run.endedMs;
      delete run.error;
      run.result = '';
      run.turnItemFloor = this.app.chat.items(id).length;
      // a turn gone on with by plain `--resume` is no call of a role; one by `--role` gets its own line
      delete run.role;
    }
    onClaimed?.();
    run.requestId = req.request_id;
    const roleCall = this.roleCalls.get(req);
    if (roleCall) {
      run.role = roleCall;
      info.subagent_role = roleCall.name;
    }

    if (claudeRestartPlan) {
      const { target } = claudeRestartPlan;
      if (target.profile) info.profile = target.profile.id;
      else delete info.profile;
      run.modelLabel = target.modelLabelText;
      run.choiceName = target.choiceName;
      run.instructions = target.instructions;
      run.noPrompt = target.noPrompt;
      run.claudeModel = target.modelArg;
      run.claudeProvider = target.providerId;
      run.claudeEffort = target.effort;
      run.pendingPrompt = req.prompt;
      run.startedSeen = false;
      const root = this.app.sessions.rootOf(id) ?? this.app.sessions.rootOf(run.parent) ?? this.app.root ?? info.cwd;
      const who = `субагент «${shorten(run.description, 40)}»`;
      const fullNow = readSettings(sf).agent_permissions === 'full';
      const permissionMode = childPermissionMode(fullNow && run.fullAccess, run.readOnly, req.mode);
      const extraEnv: Record<string, string> = { ...target.extraEnv };
      if (run.readOnly) extraEnv.QED_SUBAGENT_ACCESS = run.accessLevel;
      const conv = this.app.conversationOf(id);
      const settings = subagentClaudeSettings(this.app.port, run.readOnly, process.env, sf, permissionMode === 'bypassPermissions', 'default', run.accessLevel);
      const args: string[] = [...claudeResumeArgs(conv, settings), '--system-prompt-snapshot', 'off'];
      if (target.modelArg) args.push('--model', target.modelArg);
      const pFile = target.profile ? profileFile(profilesDir(sf), target.profile.id) : '';
      if (target.instructions && pFile) args.push('--append-system-prompt-file', pFile);
      else if (run.accessLevel === 'read-only') args.push('--append-system-prompt', SUBAGENT_READONLY_WARNING);
      args.push('--permission-mode', permissionMode);
      if (permissionMode === 'bypassPermissions') {
        ensureClaudeTrust(info.cwd, { ...process.env, ...this.app.accounts.envForSync('claude', info.account_id) }, (l) => this.app.log(l));
      }
      this.syncParent(run, { persist: true });
      try {
        this.checkOpen();
        await this.app.restartPty(
          id,
          async () => {
            info.state = 'starting';
            info.updated = nowIso();
            delete info.pid;
            await spawnPty(this.app, root, info, args, who, target.prof, false, {
              extraEnv,
              silent: true,
              skipDefaultModel: !!target.modelArg,
              readOnly: run.readOnly,
              accessLevel: run.accessLevel,
            });
          },
          'параметры субагента не изменены',
        );
      } catch (e) {
        this.finishRun(run, 'failed', '', (e as Error).message);
        throw e;
      }
      this.armStartTimer(run);
      this.app.publish(info);
      this.syncParent(run, { persist: true });
      return {
        status: 200,
        body: {
          session: info,
          session_id: id,
          agent: 'claude',
          model: run.modelLabel,
          ...(run.choiceName ? { choice_name: run.choiceName } : {}),
          instructions: run.instructions,
        },
      };
    }

    if (codexPlan) {
      const codex = this.app.codex.get(id);
      if (codexPlan.nextProfileId === null) delete info.profile;
      else if (codexPlan.nextProfileId !== undefined) info.profile = codexPlan.nextProfileId;
      if (codexPlan.setModel) codex?.setModel(codexPlan.setModel.model, codexPlan.setModel.effort);
      if (codexPlan.restyleNote && codex) await codex.restyle(codexPlan.restyleNote).catch(() => undefined);
      if (codexPlan.modelLabel !== undefined) run.modelLabel = codexPlan.modelLabel;
      if (codexPlan.choiceName !== undefined) run.choiceName = codexPlan.choiceName;
      if (codexPlan.instructions !== undefined) run.instructions = codexPlan.instructions;
      if (codexPlan.noPrompt !== undefined) run.noPrompt = codexPlan.noPrompt;
    }

    if (agyPlan) {
      const agy = (this.app.agents.get('antigravity') as AgyDriver | undefined)?.sessions.get(id);
      if (agyPlan.nextProfileId === null) delete info.profile;
      else if (agyPlan.nextProfileId !== undefined) info.profile = agyPlan.nextProfileId;
      if (agyPlan.setModel) agy?.setModel(agyPlan.setModel.model, agyPlan.setModel.effort, agyPlan.setModel.provider);
      if (agyPlan.restyleNote && agy) await agy.restyle(agyPlan.restyleNote);
      if (agyPlan.modelLabel !== undefined) run.modelLabel = agyPlan.modelLabel;
      if (agyPlan.choiceName !== undefined) run.choiceName = agyPlan.choiceName;
      if (agyPlan.instructions !== undefined) run.instructions = agyPlan.instructions;
      if (agyPlan.noPrompt !== undefined) run.noPrompt = agyPlan.noPrompt;
    }

    this.syncParent(run, { persist: true });
    try {
      this.checkOpen();
      const submission = this.app.sendChat(id, { text: req.prompt });
      this.trackOpening(submission);
      await submission;
    } catch (e) {
      this.finishRun(run, 'failed', '', (e as Error).message);
      throw e;
    }
    return {
      status: 200,
      body: {
        session: info,
        session_id: id,
        agent,
        ...(run.modelLabel ? { model: run.modelLabel } : {}),
        ...(run.choiceName ? { choice_name: run.choiceName } : {}),
        instructions: run.instructions,
      },
    };
  }

  private async spawnChild(
    parentInfo: SessionInfo,
    depth: number,
    agent: SubagentProgram,
    req: CreateSubagentRequest,
    desc: string,
    prev: SessionInfo | null,
    onClaimed?: () => void,
  ): Promise<{ status: number; body: SubagentStartResponse }> {
    let cwd = parentInfo.cwd;
    if (req.cwd) {
      const resolved = path.resolve(req.cwd);
      let isDir = false;
      try {
        isDir = fs.statSync(resolved).isDirectory();
      } catch {
        isDir = false;
      }
      if (!isDir) throw new HttpError(400, { error: `папка субагента не найдена: ${resolved}` });
      cwd = resolved;
    }
    const root = this.app.sessions.rootOf(parentInfo.session_id) ?? this.app.root ?? cwd;
    const id = prev?.session_id ?? req.resume ?? randomUUID();
    const now = nowIso();
    const inheritedAccountId = agentOf(parentInfo) === agent ? parentInfo.account_id : undefined;
    const info: SessionInfo = {
      session_id: id,
      task: null,
      state: 'starting',
      started: prev?.started ?? now,
      updated: now,
      cwd,
      cols: DEFAULT_COLS,
      rows: DEFAULT_ROWS,
      worktree: cwdIsWorktree(cwd),
      parent_session: parentInfo.session_id,
      subagent_desc: desc,
      subagent_depth: depth,
      ...(prev?.account_id ?? inheritedAccountId ? { account_id: prev?.account_id ?? inheritedAccountId } : {}),
    };
    const who = `субагент «${shorten(desc, 40)}»`;

    if (agent === 'codex') {
      return this.spawnCodexChild(root, parentInfo, info, req, desc, prev, who, onClaimed);
    }
    if (agent === 'antigravity') {
      return this.spawnAgyChild(root, parentInfo, info, req, desc, prev, who, onClaimed);
    }
    return this.spawnClaudeChild(root, parentInfo, info, req, desc, prev, !!prev || !!req.resume, who, onClaimed);
  }

  private async spawnClaudeChild(
    root: string,
    parentInfo: SessionInfo,
    info: SessionInfo,
    req: CreateSubagentRequest,
    desc: string,
    prev: SessionInfo | null,
    resuming: boolean,
    who: string,
    onClaimed?: () => void,
  ): Promise<{ status: number; body: SubagentStartResponse }> {
    const settingsFile = this.app.settingsFile;
    const target = await this.resolveClaudeTarget(info.session_id, parentInfo, prev, req);
    if (target.profile) info.profile = target.profile.id;
    const extraEnv: Record<string, string> = { ...target.extraEnv };

    const accessLevel = narrowSubagentAccess(subagentAccessFromMode(req.mode), this.accessLevelOf(info.session_id));
    const readOnly = accessLevel !== 'full';
    const fullNow = readSettings(settingsFile).agent_permissions === 'full';
    const prevRec = resuming ? this.store.getChild(info.session_id) : null;
    const prevFull = resuming && (this.runs.has(info.session_id) || prevRec?.read_only === true)
      ? (this.runs.get(info.session_id)?.fullAccess ?? prevRec?.read_full_access === true)
      : true;
    const fullAccess = fullNow && prevFull && req.mode !== 'default';
    if (readOnly) extraEnv.QED_SUBAGENT_ACCESS = accessLevel;
    const permissionMode = childPermissionMode(fullNow, readOnly, req.mode);
    const settings = subagentClaudeSettings(this.app.port, readOnly, process.env, settingsFile, permissionMode === 'bypassPermissions', 'default', accessLevel);
    const conv = resuming ? this.app.conversationOf(info.session_id) : info.session_id;
    const args: string[] = resuming ? [...claudeResumeArgs(conv, settings), '--system-prompt-snapshot', 'off'] : ['--session-id', info.session_id, '--settings', settings];
    if (target.modelArg) args.push('--model', target.modelArg);
    const pFile = target.profile ? profileFile(profilesDir(settingsFile), target.profile.id) : '';
    if (target.instructions && pFile) args.push('--append-system-prompt-file', pFile);
    else if (accessLevel === 'read-only') args.push('--append-system-prompt', SUBAGENT_READONLY_WARNING);
    args.push('--permission-mode', permissionMode);
    // T-302: never pass multi-line/long `req.prompt` via argv (Win32 CreateProcess / ConPTY hang); deliver via `sendChat` on `SessionStart`
    // A caller can supply a new working directory. Leave the owner's global trust list alone in safe mode.
    if (permissionMode === 'bypassPermissions') ensureClaudeTrust(info.cwd, process.env, (l) => this.app.log(l));
    if (this.isParentGone(parentInfo.session_id)) {
      throw new HttpError(409, { error: 'родительская сессия уже закрыта' });
    }

    const run = this.createRun(info, 'claude', desc, target.modelLabelText, target.choiceName, target.instructions, req.detach === true, accessLevel, fullAccess, req, onClaimed);
    run.noPrompt = target.noPrompt;
    run.claudeModel = target.modelArg;
    run.claudeProvider = target.providerId;
    run.claudeEffort = target.effort;
    run.pendingPrompt = req.prompt;
    run.startedSeen = false;
    try {
      await spawnPty(this.app, root, info, args, who, target.prof, true, { extraEnv, silent: true, skipDefaultModel: !!target.modelArg, readOnly, accessLevel });
    } catch (e) {
      this.finishRun(run, 'failed', '', (e as Error).message);
      throw e;
    }
    this.armStartTimer(run);
    this.app.publish(info);
    this.syncParent(run, { persist: true });
    return {
      status: 201,
      body: {
        session: info,
        session_id: info.session_id,
        agent: 'claude',
        model: run.modelLabel,
        ...(run.choiceName ? { choice_name: run.choiceName } : {}),
        instructions: target.instructions,
      },
    };
  }

  private async spawnCodexChild(
    root: string,
    parentInfo: SessionInfo,
    info: SessionInfo,
    req: CreateSubagentRequest,
    desc: string,
    prev: SessionInfo | null,
    who: string,
    onClaimed?: () => void,
  ): Promise<{ status: number; body: SubagentStartResponse }> {
    const driver = this.app.agents.get('codex');
    if (!driver) throw new HttpError(409, { error: 'Codex не подключён в этой версии QED' });
    if (!process.env.QED_PTY_CMD && !this.app.agents.available('codex')) {
      throw new HttpError(409, { error: launchAgentUnavailable('codex') });
    }
    info.agent = 'codex';
    const settingsFile = this.app.settingsFile;
    const providerId = this.resolveProviderHint(req.provider);
    const list = req.model || req.effort ? (await this.app.codexModelList()).models : [];
    let modelLabelText = '';
    let prof: ModelProfile | null = null;
    let inheritedParent = false;
    if (req.model) {
      const profiles = agentProfileChoices(settingsFile, 'codex', process.env, list);
      const picked = pickCodexChoice(req.model, providerId, profiles, list, { allowColdFallback: true });
      if (Array.isArray(picked)) throw new HttpError(400, { error: picked[0], details: picked });
      if (picked.kind === 'profile') {
        if (picked.choice.problem) throw new HttpError(409, { error: `агент «${picked.choice.name}» не запустить: ${picked.choice.problem}` });
        const why = this.app.codexChoiceProblem(picked.profile.model, picked.profile.provider ?? null);
        if (why) throw new HttpError(400, { error: why });
        prof = picked.profile;
        info.profile = prof.id;
        info.codex_model = prof.model;
        if (prof.provider) info.codex_provider = prof.provider;
        modelLabelText = prof.name;
      } else {
        const why = this.app.codexChoiceProblem(picked.model, picked.provider);
        if (why) throw new HttpError(400, { error: why });
        info.codex_model = picked.model;
        if (picked.provider) info.codex_provider = picked.provider;
        modelLabelText = picked.label;
      }
    } else if (prev) {
      if (prev.profile) {
        prof = readProfiles(settingsFile).find((p) => p.id === prev.profile && profileAgent(p) === 'codex') ?? null;
        if (prof) {
          info.profile = prof.id;
          modelLabelText = prof.name;
        }
      }
      if (prev.codex_model) {
        info.codex_model = prev.codex_model;
        if (prev.codex_provider) info.codex_provider = prev.codex_provider;
        if (!modelLabelText) modelLabelText = prev.codex_model;
      }
    } else {
      const isRestricted = subagentAccessFromMode(req.mode) !== 'full';
      const parentProf = !req.role ? this.parentProfileOf(parentInfo) : null;
      if (!isRestricted && parentProf && profileAgent(parentProf) === 'codex' && !this.app.codexChoiceProblem(parentProf.model, parentProf.provider ?? null)) {
        prof = parentProf;
        inheritedParent = true;
        info.profile = prof.id;
        info.codex_model = prof.model;
        if (prof.provider) info.codex_provider = prof.provider;
        modelLabelText = prof.name;
      } else if (!req.role && !(isRestricted && req.no_prompt) && subagentProgramOf(parentInfo) === 'codex' && parentInfo.codex_model && !this.app.codexChoiceProblem(parentInfo.codex_model, parentInfo.codex_provider ?? null)) {
        inheritedParent = true;
        info.codex_model = parentInfo.codex_model;
        if (parentInfo.codex_provider) info.codex_provider = parentInfo.codex_provider;
        modelLabelText = parentInfo.codex_model;
      }
      // T-410: never fall back to board default `codex_profile` for technical child subagents without explicit model/profile.
    }
    if (req.effort) {
      const effModel = info.codex_model || readSettings(settingsFile).codex_model || list.find((m) => !m.provider && m.is_default)?.value;
      const v = validateCodexExplicitEffort(req.effort, effModel, info.codex_provider ?? null, list, settingsFile);
      if ('error' in v) throw new HttpError(400, { error: v.error });
      info.codex_effort = v.effort;
    } else if (prof?.level) {
      info.codex_effort = profileCodexEffort(prof.level);
    } else if (prev?.codex_effort && !req.model) {
      info.codex_effort = prev.codex_effort;
    } else if (inheritedParent && parentInfo.codex_effort) {
      info.codex_effort = parentInfo.codex_effort;
    }

    const instructions = !!prof && !req.no_prompt && profileUsesBackgroundPrompt(prof);
    const accessLevel = narrowSubagentAccess(subagentAccessFromMode(req.mode), this.accessLevelOf(info.session_id));
    const readOnly = accessLevel !== 'full';
    const fullNow = readSettings(settingsFile).agent_permissions === 'full';
    const prevRec = prev ? this.store.getChild(info.session_id) : null;
    const prevFull = prev && (this.runs.has(info.session_id) || prevRec?.read_only === true)
      ? (this.runs.get(info.session_id)?.fullAccess ?? prevRec?.read_full_access === true)
      : true;
    const fullAccess = fullNow && prevFull && req.mode !== 'default';
    const sandbox = readOnly ? 'read-only' : undefined;
    const prevThread = prev?.codex_thread ?? this.runs.get(info.session_id)?.persistedCodexThread ?? prevRec?.codex_thread;
    if (this.isParentGone(parentInfo.session_id)) {
      throw new HttpError(409, { error: 'родительская сессия уже закрыта' });
    }
    const run = this.createRun(info, 'codex', desc, modelLabelText || info.codex_model || 'Codex', modelLabelText || undefined, instructions, req.detach === true, accessLevel, fullAccess, req, onClaimed);
    try {
      const spawned = await driver.spawn(
        this.app,
        root,
        info,
        {
          conversation: prevThread,
          gone: () => this.shuttingDown || this.isParentGone(parentInfo.session_id),
          prompt: req.prompt,
          was: info,
          headless: true,
          sandbox,
          ...(readOnly ? { accessLevel } : {}),
          ...(req.no_prompt ? { noPrompt: true } : {}),
        },
        who,
      );
      if (!spawned) {
        this.checkOpen();
        if (this.isParentGone(parentInfo.session_id)) throw new HttpError(409, { error: 'родительская сессия уже закрыта' });
      }
    } catch (e) {
      this.finishRun(run, 'failed', '', (e as Error).message);
      throw e;
    }
    const finalModel = prof ? prof.name : (info.codex_model || run.modelLabel);
    if (finalModel) run.modelLabel = finalModel;
    this.app.publish(info);
    this.syncParent(run, { persist: true });
    return {
      status: 201,
      body: {
        session: info,
        session_id: info.session_id,
        agent: 'codex',
        ...(run.modelLabel ? { model: run.modelLabel } : {}),
        ...(run.choiceName ? { choice_name: run.choiceName } : {}),
        instructions,
      },
    };
  }

  private async spawnAgyChild(
    root: string,
    parentInfo: SessionInfo,
    info: SessionInfo,
    req: CreateSubagentRequest,
    desc: string,
    prev: SessionInfo | null,
    who: string,
    onClaimed?: () => void,
  ): Promise<{ status: number; body: SubagentStartResponse }> {
    const driver = this.app.agents.get('antigravity');
    if (!driver) throw new HttpError(409, { error: 'Antigravity не подключён в этой версии QED' });
    if (!process.env.QED_PTY_CMD && !this.app.agents.available('antigravity')) {
      throw new HttpError(409, { error: launchAgentUnavailable('antigravity') });
    }
    info.agent = 'antigravity';
    const settingsFile = this.app.settingsFile;
    const providerId = this.resolveProviderHint(req.provider);
    const agyRes = req.model || req.effort ? await this.app.agyModelList() : null;
    const list = agyRes?.models ?? [];
    const own = list.filter((m) => !m.provider);
    let modelLabelText = '';
    let implicitEffort: AgyEffort | undefined;
    let prof: ModelProfile | null = null;
    if (req.model) {
      const profiles = agentProfileChoices(settingsFile, 'antigravity', process.env, list);
      const picked = pickAgyChoice(req.model, providerId, profiles, list, { allowColdFallback: true });
      if (Array.isArray(picked)) throw new HttpError(400, { error: picked[0], details: picked });
      if (picked.kind === 'profile') {
        if (picked.choice.problem) throw new HttpError(409, { error: `агент «${picked.choice.name}» не запустить: ${picked.choice.problem}` });
        prof = picked.profile;
        const prov = prof.provider ?? null;
        const split = !prov && own.length ? agySplitChoice(prof.model, isAgyEffort(prof.level) ? prof.level : null, own) : { model: prof.model, effort: isAgyEffort(prof.level) ? prof.level : null };
        const nextModel = split.model ?? prof.model;
        const whyModel = this.app.agyChoiceProblem(nextModel, prov, null);
        if (whyModel) throw new HttpError(400, { error: whyModel });
        if (split.effort) implicitEffort = split.effort;
        info.profile = prof.id;
        info.agy_model = nextModel;
        if (prov) info.agy_provider = prov;
        modelLabelText = prof.name;
      } else {
        const whyModel = this.app.agyChoiceProblem(picked.model, picked.provider, null);
        if (whyModel) throw new HttpError(400, { error: whyModel });
        if (picked.effort) implicitEffort = picked.effort;
        info.agy_model = picked.model;
        if (picked.provider) info.agy_provider = picked.provider;
        modelLabelText = picked.label;
      }
    } else if (prev) {
      if (prev.profile) {
        prof = readProfiles(settingsFile).find((p) => p.id === prev.profile && profileAgent(p) === 'antigravity') ?? null;
        if (prof) {
          info.profile = prof.id;
          modelLabelText = prof.name;
        }
      }
      if (prev.agy_model) {
        info.agy_model = prev.agy_model;
        if (prev.agy_provider) info.agy_provider = prev.agy_provider;
        if (!modelLabelText) modelLabelText = prev.agy_model;
      }
    } else {
      const isRestricted = subagentAccessFromMode(req.mode) !== 'full';
      const parentProf = !req.role ? this.parentProfileOf(parentInfo) : null;
      if (!isRestricted && parentProf && profileAgent(parentProf) === 'antigravity') {
        const prov = parentProf.provider ?? null;
        const split = !prov ? splitAgyLevel(parentProf.model) : null;
        const modelId = split ? split.base : parentProf.model;
        const eff = isAgyEffort(parentProf.level) ? parentProf.level : split?.level ?? parentInfo.agy_effort;
        if (!this.app.agyChoiceProblem(modelId, prov, null)) {
          prof = parentProf;
          info.profile = prof.id;
          info.agy_model = modelId;
          if (prov) info.agy_provider = prov;
          if (eff) implicitEffort = eff;
          modelLabelText = prof.name;
        }
      } else if (!req.role && !(isRestricted && req.no_prompt) && subagentProgramOf(parentInfo) === 'antigravity' && parentInfo.agy_model) {
        const prov = parentInfo.agy_provider ?? null;
        if (!this.app.agyChoiceProblem(parentInfo.agy_model, prov, null)) {
          info.agy_model = parentInfo.agy_model;
          if (prov) info.agy_provider = prov;
          if (parentInfo.agy_effort) implicitEffort = parentInfo.agy_effort;
          modelLabelText = parentInfo.agy_model;
        }
      }
      // T-410: never fall back to board default `agy_profile` for technical child subagents without explicit model/profile.
    }

    if (req.effort !== undefined) {
      const effModel = info.agy_model || readSettings(settingsFile).agy_model || agyRes?.default?.model;
      const v = validateAgyExplicitEffort(req.effort, effModel, info.agy_provider ?? null, list, agyRes?.default?.model, settingsFile);
      if ('error' in v) throw new HttpError(400, { error: v.error });
      info.agy_effort = v.effort;
    } else if (implicitEffort) {
      // Implicit (profile/inherited/suffix) effort: drop cleanly if incompatible with target model
      const am = info.agy_model
        ? info.agy_provider
          ? list.find((m) => m.provider === info.agy_provider && m.id === info.agy_model)
          : own.length
            ? agyModelOf(info.agy_model, own, null)
            : undefined
        : undefined;
      if (!am || (am.efforts.length && am.efforts.includes(implicitEffort))) info.agy_effort = implicitEffort;
    } else if (prev?.agy_effort && !req.model) {
      info.agy_effort = prev.agy_effort;
    }

    const instructions = !!prof && !req.no_prompt && profileUsesBackgroundPrompt(prof);
    const accessLevel = narrowSubagentAccess(subagentAccessFromMode(req.mode), this.accessLevelOf(info.session_id));
    const readOnly = accessLevel !== 'full';
    const fullNow = readSettings(settingsFile).agent_permissions === 'full';
    const prevRec = prev ? this.store.getChild(info.session_id) : null;
    const prevFull = prev && (this.runs.has(info.session_id) || prevRec?.read_only === true)
      ? (this.runs.get(info.session_id)?.fullAccess ?? prevRec?.read_full_access === true)
      : true;
    const fullAccess = fullNow && prevFull && req.mode !== 'default';
    const sandbox = readOnly ? 'read-only' : undefined;
    // A second cold resume can race model lookup and profile preparation. Do not replace a reader's gate.
    // A child already parked in `waiting_parent` / `waiting_children` whose process exited is safely resumable.
    const existingRun = this.runs.get(info.session_id);
    const existingActiveStarting =
      !!existingRun &&
      isActiveSubagentStatus(existingRun.status) &&
      existingRun.phase !== 'waiting_parent' &&
      existingRun.phase !== 'waiting_children';
    if (existingActiveStarting || this.app.pty.isLive(info.session_id)) {
      throw new HttpError(409, { error: 'Субагент Antigravity уже запускается → дождись ответа и продолжи разговор' });
    }
    const prevAgy = prev?.agy_session ?? existingRun?.persistedAgySession ?? prevRec?.agy_session;
    if (this.isParentGone(parentInfo.session_id)) {
      throw new HttpError(409, { error: 'родительская сессия уже закрыта' });
    }
    const run = this.createRun(
      info,
      'antigravity',
      desc,
      modelLabelText || info.agy_model || 'Antigravity',
      modelLabelText || undefined,
      instructions,
      req.detach === true,
      accessLevel,
      fullAccess,
      req,
      onClaimed,
    );
    try {
      const spawned = await driver.spawn(
        this.app,
        root,
        info,
        {
          conversation: prevAgy,
          gone: () => this.shuttingDown || this.isParentGone(parentInfo.session_id),
          prompt: req.prompt,
          was: info,
          headless: true,
          sandbox,
          ...(readOnly ? { accessLevel } : {}),
          ...(req.no_prompt ? { noPrompt: true } : {}),
        },
        who,
      );
      if (!spawned) {
        this.checkOpen();
        if (this.isParentGone(parentInfo.session_id)) throw new HttpError(409, { error: 'родительская сессия уже закрыта' });
      }
    } catch (e) {
      this.finishRun(run, 'failed', '', (e as Error).message);
      throw e;
    }
    const finalModel = prof ? prof.name : (info.agy_model || run.modelLabel);
    if (finalModel && (!modelLabelText || run.modelLabel === 'Antigravity')) run.modelLabel = finalModel;
    this.app.publish(info);
    this.syncParent(run, { persist: true });
    return {
      status: 201,
      body: {
        session: info,
        session_id: info.session_id,
        agent: 'antigravity',
        ...(run.modelLabel ? { model: run.modelLabel } : {}),
        ...(run.choiceName ? { choice_name: run.choiceName } : {}),
        instructions,
      },
    };
  }

  /**
   * Sends a refinement/instruction to an owned child subagent without creating a new plaque (T-390):
   * - `needs_input` / open ask: refuses cleanly without disturbing the human confirmation modal;
   * - `running` (live PTY): delivers straight into the active turn (`turn/steer` / `SendUserCascadeMessage` / `session/prompt` / `ChatInput.send`)
   *   without `continueLive` or resetting turn state, guarded by `pendingSteers` against premature `onTurnEnded`;
   * - finished turn (live PTY, idle-asleep, or resumable historical conversation): continues the same live conversation;
   * - unresumable finished child: returns explicit `finished` outcome.
   */
  async sendToChild(parentId: string, childId: string, message: string): Promise<SubagentSendResult> {
    this.checkOpen();
    const ownerParent = this.app.sessions.resolve(parentId);
    const sid = this.app.sessions.resolve(childId);
    const text = message.trim();
    if (!text) throw new HttpError(400, { error: 'текст уточнения пустой → передай сообщение в поле message' });
    if (text.length > SUBAGENT_PROMPT_MAX) throw new HttpError(400, { error: `текст уточнения длиннее ${SUBAGENT_PROMPT_MAX} символов` });

    const info0 = this.app.sessions.get(sid);
    const owner = this.parentOf(sid);
    if (!owner) {
      if (info0 && !info0.parent_session) {
        throw new HttpError(409, { error: 'эта сессия — основная сессия доски, а не дочерний субагент → укажи номер разговора субагента' });
      }
      throw new HttpError(404, { error: 'субагент не найден — возможно, родительская сессия уже закрыта' });
    }
    if (owner !== ownerParent) {
      throw new HttpError(409, { error: 'этот субагент принадлежит другой родительской сессии' });
    }

    const needsInputNow = (curRun: SubagentRun | undefined, curInfo: SessionInfo | undefined): boolean => {
      if (curRun && this.branch(curRun).status === 'needs_input') return true;
      if (curInfo?.state === 'needs_input') return true;
      if (this.app.chat.asks.ofSession(sid).length > 0) return true;
      if (curInfo && this.app.agents.of(curInfo)?.hasOpenAsk?.(sid) === true) return true;
      return false;
    };

    const run0 = this.runs.get(sid);
    if (needsInputNow(run0, info0)) {
      return { outcome: 'needs_input', wait: run0 ? this.waitPayload(run0) : this.statusOrPersisted(sid, ownerParent) };
    }

    // 1. Live running child (model turn actively in flight): deliver straight into the running turn without `continueLive` or resume.
    // Note: children paused in `waiting_parent` or `waiting_children` have finished their model turn (0 tokens) and continue via `continueLive` below.
    if (run0 && run0.status === 'running' && run0.phase === 'running' && this.app.pty.isLive(sid)) {
      if (run0.agent === 'claude' && (!run0.startedSeen || run0.pendingPrompt !== undefined || run0.delivering)) {
        run0.queuedSteers.push(text);
        run0.pendingSteers++;
        delete run0.pendingQuestion;
        if (run0.startedSeen && run0.pendingPrompt === undefined && !run0.delivering) {
          void this.drainQueuedSteers(run0);
        }
        return { outcome: 'queued', wait: this.waitPayload(run0) };
      }
      // P1-3: clear `pendingQuestion` only after delivery is confirmed; restore on error so child still enters `waiting_parent`.
      const prevQuestion = run0.pendingQuestion;
      try {
        await this.steerRunningChild(run0, text);
        if (run0.pendingQuestion === prevQuestion) delete run0.pendingQuestion;
      } catch (e) {
        if (!run0.pendingQuestion && prevQuestion) run0.pendingQuestion = prevQuestion;
        throw e;
      }
      return { outcome: 'steered', wait: this.waitPayload(run0) };
    }

    // 2. Finished / waiting_parent / waiting_children / idle-asleep child: wait if currently entering idle sleep, then continue or report `finished`
    if (this.app.idleSleep.isSleeping(sid)) await this.app.idleSleep.waitExit(sid);
    this.checkOpen();
    const curInfo = this.app.sessions.get(sid);
    const curRun = this.runs.get(sid);
    if (needsInputNow(curRun, curInfo)) {
      return { outcome: 'needs_input', wait: curRun ? this.waitPayload(curRun) : this.statusOrPersisted(sid, ownerParent) };
    }
    if (curRun && curRun.status === 'running' && curRun.phase === 'running' && this.app.pty.isLive(sid)) {
      const prevQuestion = curRun.pendingQuestion;
      try {
        await this.steerRunningChild(curRun, text);
        if (curRun.pendingQuestion === prevQuestion) delete curRun.pendingQuestion;
      } catch (e) {
        if (!curRun.pendingQuestion && prevQuestion) curRun.pendingQuestion = prevQuestion;
        throw e;
      }
      return { outcome: 'steered', wait: this.waitPayload(curRun) };
    }

    const accessLevel = this.accessLevelOf(sid);
    const saved = this.store.getChild(sid);
    const resumeReq: CreateSubagentRequest = {
      parent_session: ownerParent,
      prompt: text,
      resume: sid,
      detach: true,
      wake_policy: curRun?.wakePolicy ?? saved?.wake_policy,
      ...(curRun?.noPrompt || saved?.no_prompt ? { no_prompt: true } : {}),
      ...(accessLevel !== 'full' ? { mode: accessLevel } : {}),
    };

    if (curInfo && this.app.pty.isLive(sid)) {
      const desc = curInfo.subagent_desc || curRun?.description || defaultDesc(text);
      if (this.isChildActive(sid)) {
        await this.continueLive(curInfo, subagentProgramOf(curInfo), resumeReq, desc);
      } else {
        const slot = this.reserveSlot(ownerParent);
        try {
          this.trimIdleChildren(ownerParent, slot.limit, sid);
          await this.continueLive(curInfo, subagentProgramOf(curInfo), resumeReq, desc, slot.release);
        } finally {
          slot.release();
        }
      }
      return { outcome: 'continued', wait: this.waitPayload(this.runs.get(sid)!) };
    }

    const existing = curInfo ?? this.historicalSession(sid);
    const parentInfo = this.app.sessions.get(ownerParent);
    if (!parentInfo || !existing || !this.canResumeFinishedChild(sid, existing, curRun)) {
      const wait = curRun ? this.waitPayload(curRun) : this.statusOrPersisted(sid, ownerParent);
      return { outcome: 'finished', wait };
    }
    const slot = this.reserveSlot(ownerParent);
    try {
      this.trimIdleChildren(ownerParent, slot.limit, sid);
      const depth = Math.min(SUBAGENT_DEPTH_MAX, existing.subagent_depth ?? (parentInfo.subagent_depth ?? 0) + 1);
      const desc = existing.subagent_desc || curRun?.description || defaultDesc(text);
      await this.spawnChild(parentInfo, depth, subagentProgramOf(existing), resumeReq, desc, existing, slot.release);
    } finally {
      slot.release();
    }
    return { outcome: 'continued', wait: this.waitPayload(this.runs.get(sid)!) };
  }

  private canResumeFinishedChild(sid: string, existing: SessionInfo, run: SubagentRun | undefined): boolean {
    if (!existing.cwd || !fs.existsSync(existing.cwd)) return false;
    const saved = this.store.getChild(sid);
    const agent = subagentProgramOf(existing);
    if (agent === 'codex') return Boolean(existing.codex_thread || run?.persistedCodexThread || saved?.codex_thread);
    if (agent === 'antigravity') return Boolean(existing.agy_session || run?.persistedAgySession || saved?.agy_session);
    if (isIdleAsleep(existing)) return true;
    if (run?.startedSeen || saved?.transcript) return true;
    const st = run?.status ?? (saved ? storedStatus(saved) : undefined);
    return st === 'done' || st === 'interrupted';
  }

  private async steerRunningChild(run: SubagentRun, message: string): Promise<void> {
    run.pendingSteers++;
    await this.deliverRunningSteer(run, message);
  }

  private async deliverRunningSteer(run: SubagentRun, message: string): Promise<void> {
    let settled = false;
    const settle = (confirmed: boolean) => {
      if (settled) return;
      settled = true;
      run.pendingSteers = Math.max(0, run.pendingSteers - 1);
      if (confirmed) {
        delete run.stallWarning;
        this.loopTracker.reset(run.id);
        if (run.deferredTurnEnd) {
          delete run.deferredTurnEnd;
          run.turnItemFloor = this.app.chat.items(run.id).length;
        }
      } else {
        this.flushDeferredTurnEnd(run);
      }
    };
    try {
      this.checkOpen();
      if (run.agent === 'claude') {
        await this.app.sendClaudeSteer(run.id, message, (outcome) => {
          settle(outcome === 'confirmed');
        });
        return;
      }
      await this.app.sendDrivenSteer(run.id, message, {
        onAccepted: () => settle(true),
        strictDelivery: true,
      });
      if (!settled) {
        settle(false);
        throw new HttpError(409, { error: 'субагент не принял уточнение сейчас (возможно, ждёт сброса лимита) → повтори позже' });
      }
    } catch (e) {
      settle(false);
      throw e;
    }
  }

  private async drainQueuedSteers(run: SubagentRun): Promise<void> {
    while (run.queuedSteers.length > 0) {
      const next = run.queuedSteers.shift()!;
      if (this.closing || !isActiveSubagentStatus(run.status) || !this.app.pty.isLive(run.id)) {
        run.pendingSteers = Math.max(0, run.pendingSteers - 1);
        this.flushDeferredTurnEnd(run);
        continue;
      }
      try {
        await this.deliverRunningSteer(run, next);
      } catch (e) {
        this.app.log(`субагент ${run.id}: отложенное уточнение не доставлено: ${(e as Error).message}`);
      }
    }
  }

  private flushDeferredTurnEnd(run: SubagentRun): void {
    if (run.pendingSteers > 0 || !run.deferredTurnEnd || !isActiveSubagentStatus(run.status) || this.runs.get(run.id) !== run) return;
    const deferred = run.deferredTurnEnd;
    delete run.deferredTurnEnd;
    if (deferred.kind === 'codex') this.onCodexTurnEnded(run.id, deferred.outcome);
    else if (deferred.kind === 'agy') this.onAgyTurnEnded(run.id, deferred.outcome);
    else void this.finishClaudeTurn(run, deferred.info, deferred.answer, deferred.payload);
  }

  private createRun(
    info: SessionInfo,
    agent: SubagentProgram,
    description: string,
    modelLabelText: string,
    choiceName: string | undefined,
    instructions: boolean,
    background: boolean,
    accessLevel: SubagentAccessLevel,
    fullAccess: boolean,
    req?: CreateSubagentRequest,
    onClaimed?: () => void,
  ): SubagentRun {
    this.checkOpen();
    const role = req ? this.roleCalls.get(req) : undefined;
    if (role) info.subagent_role = role.name;
    const prevRun = this.runs.get(info.session_id);
    const prevRec = !prevRun ? this.store.getChild(info.session_id) : undefined;
    const carriedToolUse = req?.tool_use_id ?? prevRun?.toolUse ?? prevRec?.agent.tool_use;
    const carriedToolUses = new Set<string>([
      ...(prevRun ? prevRun.toolUses : prevRec?.tool_uses ?? []),
      ...(prevRun?.toolUse ? [prevRun.toolUse] : prevRec?.agent.tool_use ? [prevRec.agent.tool_use] : []),
      ...(req?.tool_use_id ? [req.tool_use_id] : []),
    ]);
    const wakePolicy: SubagentWakePolicy = req?.wake_policy ?? (background ? DEFAULT_SUBAGENT_WAKE_POLICY : 'manual');
    const persistedCodexThread = info.codex_thread ?? prevRun?.persistedCodexThread ?? prevRec?.codex_thread;
    const persistedAgySession = info.agy_session ?? prevRun?.persistedAgySession ?? prevRec?.agy_session;
    const carriedNoPrompt = req?.no_prompt === true || (!req?.model && (prevRun?.noPrompt === true || prevRec?.no_prompt === true));
    const run: SubagentRun = {
      id: info.session_id,
      parent: info.parent_session!,
      agent,
      description,
      requestId: req?.request_id,
      modelLabel: modelLabelText,
      choiceName,
      instructions,
      ...(carriedNoPrompt ? { noPrompt: true } : {}),
      background,
      readOnly: accessLevel !== 'full',
      accessLevel,
      fullAccess,
      startedIso: info.started,
      startedMs: Date.now(),
      status: 'running',
      phase: 'running',
      wakePolicy,
      ...(wakePolicy === 'barrier' ? { waveId: this.currentWaveId(info.parent_session!) } : {}),
      turnGen: (prevRun?.turnGen ?? prevRec?.turn_gen ?? 0) + 1,
      result: '',
      steps: 0,
      turnItemFloor: prevRun || prevRec ? this.app.chat.items(info.session_id).length : 0,
      waiters: new Set(),
      startedSeen: agent !== 'claude',
      stopSeq: 0,
      ...(carriedToolUse ? { toolUse: carriedToolUse } : {}),
      toolUses: carriedToolUses,
      ...(persistedCodexThread ? { persistedCodexThread } : {}),
      ...(persistedAgySession ? { persistedAgySession } : {}),
      ...(role ? { role } : {}),
      pendingSteers: 0,
      queuedSteers: [],
    };
    this.runs.set(info.session_id, run);
    onClaimed?.();
    return run;
  }

  /** The stored outcome belongs to one turn. Its projection also accounts for work below it:
   * a nested confirmation wakes each ancestor, without granting access to the descendant's wait or files.
   * Also tracks live descendants even if an intermediate branch was interrupted/failed (P1-9). */
  private branch(run: SubagentRun, depth = 1): SubagentRun {
    if (depth >= SUBAGENT_DEPTH_MAX) return run;
    let running = false;
    for (const child of this.runs.values()) {
      if (child.parent !== run.id) continue;
      const nested = this.branch(child, depth + 1);
      if (nested.status === 'needs_input') {
        return {
          ...run, status: 'needs_input', result: '', endedIso: undefined, endedMs: undefined,
          needsInputReason: 'вложенный субагент ждёт ответа в своём чате',
        };
      }
      if (nested.status === 'running' && nested.phase !== 'waiting_parent') running = true;
    }
    if (!running) return run;
    if (run.status === 'done') {
      return { ...run, status: 'running', phase: 'waiting_children', endedIso: undefined, endedMs: undefined, result: '' };
    }
    if (run.status !== 'running' && run.status !== 'needs_input') {
      return { ...run, status: 'running', phase: 'waiting_children' };
    }
    return run;
  }

  /** Project a detached descendant into the intermediate chat without changing its driver's own turn state. */
  sessionView(info: SessionInfo): SessionInfo {
    if (info.state !== 'waiting') return info;
    const run = this.runs.get(info.session_id);
    if (!run) return info;
    const view = this.branch(run);
    if (view === run && run.phase !== 'waiting_children') return info;
    if (view.status === 'needs_input') return { ...info, state: 'needs_input', last_ask: view.needsInputReason };
    if (view.phase === 'waiting_parent') return info;
    return { ...info, state: 'background', background_kinds: ['subagent'] };
  }

  /** Count each direct branch actively working (excluding `waiting_parent` once its escalation is delivered so the parent can ask the user). */
  runningCount(parentId: string): number {
    const owner = this.app.sessions.resolve(parentId);
    let n = 0;
    for (const r of this.runs.values()) {
      if (r.parent !== owner) continue;
      const v = this.branch(r);
      if (v.status === 'running' && v.phase !== 'waiting_parent') n++;
    }
    return n;
  }

  /** Direct children currently paused in `waiting_parent` awaiting an answer from their parent or user (T-391). */
  waitingParentCount(parentId: string): number {
    const owner = this.app.sessions.resolve(parentId);
    let n = 0;
    for (const r of this.runs.values()) {
      if (r.parent === owner && r.status === 'running' && r.phase === 'waiting_parent') n++;
    }
    return n;
  }

  /** Direct children of `parentId` currently waiting for human confirmation (`needs_input`, T-349). */
  needsInputCount(parentId: string): number {
    const owner = this.app.sessions.resolve(parentId);
    let n = 0;
    for (const r of this.runs.values()) {
      if (r.parent === owner && this.branch(r).status === 'needs_input') n++;
    }
    return n;
  }

  /** Active direct children (`running`, `waiting_children`, `waiting_parent`, `finalizing`, and `needs_input`). */
  activeCount(parentId: string): number {
    return this.runningCount(parentId) + this.waitingParentCount(parentId) + this.needsInputCount(parentId);
  }

  /** Live concurrency cap per parent read dynamically from board settings (T-409). */
  private maxPerParent(): number {
    const v = readSettings(this.app.settingsFile).subagent_max_per_parent;
    return typeof v === 'number' && Number.isInteger(v) && v >= SUBAGENT_MAX_PER_PARENT_MIN && v <= SUBAGENT_MAX_PER_PARENT_MAX
      ? v
      : SUBAGENT_PER_PARENT_MAX;
  }

  /** True when child `sid` is already counted in its parent's `activeCount`. */
  private isChildActive(sid: string): boolean {
    const run = this.runs.get(this.app.sessions.resolve(sid));
    if (!run) return false;
    const v = this.branch(run);
    return v.status === 'running' || v.status === 'needs_input';
  }

  private pendingSlotCount(parentId: string): number {
    return this.pendingSlots.get(this.app.sessions.resolve(parentId))?.size ?? 0;
  }

  /** Reserves one active concurrency slot under `parentId` against the current settings cap, rejecting with 409 when full (T-409). */
  private reserveSlot(parentId: string): { limit: number; release: () => void } {
    const owner = this.app.sessions.resolve(parentId);
    const limit = this.maxPerParent();
    const active = this.activeCount(owner) + this.pendingSlotCount(owner);
    if (active >= limit) {
      throw new HttpError(409, { error: subagentLimitError(active, limit) });
    }
    const token = Symbol('subagent-slot');
    let set = this.pendingSlots.get(owner);
    if (!set) {
      set = new Set();
      this.pendingSlots.set(owner, set);
    }
    set.add(token);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const cur = this.pendingSlots.get(owner);
      if (!cur) return;
      cur.delete(token);
      if (cur.size === 0) this.pendingSlots.delete(owner);
    };
    return { limit, release };
  }

  /** Keeps idle live child processes bounded per parent: gracefully sleeps the oldest unprotected finished child once > `limit` idle children stay alive (T-408, T-409). */
  private trimIdleChildren(parentId: string, limit = this.maxPerParent(), excludeId?: string): void {
    const idle: SubagentRun[] = [];
    for (const r of this.runs.values()) {
      if (r.parent !== parentId || r.id === excludeId || !this.app.pty.isLive(r.id) || this.app.idleSleep.isSleeping(r.id)) continue;
      const info = this.app.sessions.get(r.id);
      if (!info || this.app.idleProtectReason(info) !== null) continue;
      idle.push(r);
    }
    if (idle.length <= limit) return;
    idle.sort((a, b) => (a.endedMs ?? a.startedMs) - (b.endedMs ?? b.startedMs));
    while (idle.length > limit) {
      const oldest = idle.shift()!;
      this.app.sleepSubagentNow(oldest.id);
    }
  }

  private clearRunTimers(run: SubagentRun): void {
    if (run.startTimer) {
      clearTimeout(run.startTimer);
      run.startTimer = undefined;
    }
    if (run.abortCancelTimer) {
      clearTimeout(run.abortCancelTimer);
      run.abortCancelTimer = undefined;
    }
  }

  private noteStarted(run: SubagentRun): void {
    if (run.startedSeen) return;
    run.startedSeen = true;
    if (run.startTimer) {
      clearTimeout(run.startTimer);
      run.startTimer = undefined;
    }
  }

  private armStartTimer(run: SubagentRun): void {
    if (run.startTimer) clearTimeout(run.startTimer);
    run.startTimer = setTimeout(() => {
      run.startTimer = undefined;
      this.onSilentStart(run);
    }, this.timings.startTimeoutMs);
    run.startTimer.unref?.();
  }

  private onSilentStart(run: SubagentRun): void {
    if (run.status !== 'running' || run.startedSeen) return;
    const snap = this.app.chat.snapshot(run.id);
    if (snap?.journal === 'ok' || this.app.chat.items(run.id).length > 0) {
      run.startedSeen = true;
      return;
    }
    const secs = Math.max(1, Math.round(this.timings.startTimeoutMs / 1000));
    const why = `Claude Code не ответил за ${secs} с после запуска → открой Claude Code в папке проекта и проверь запрос доверия`;
    this.app.log(`субагент ${run.id}: немой старт — ${why}`);
    if (this.app.pty.isLive(run.id)) this.app.pty.kill(run.id);
    this.finishRun(run, 'failed', '', why);
  }

  private async deliverInitialPrompt(run: SubagentRun, prompt: string): Promise<void> {
    run.delivering = true;
    try {
      const maxWait = !this.promptReadyOverridden && process.env.QED_CLAUDE_BIN ? Math.min(this.timings.promptReadyWaitMs, 200) : this.timings.promptReadyWaitMs;
      const deadline = Date.now() + maxWait;
      while (!this.closing && run.status === 'running' && this.app.pty.isLive(run.id)) {
        const lines = await this.app.pty.screen(run.id).catch(() => null);
        if (lines === null) break;
        if (promptShown(lines)) {
          if (this.timings.promptSettleMs > 0) await sleep(this.timings.promptSettleMs);
          break;
        }
        if (Date.now() >= deadline) break;
        await sleep(100);
      }
      if (this.closing || run.pendingPrompt !== prompt || run.status !== 'running' || !this.app.pty.isLive(run.id)) return;
      delete run.pendingPrompt;
      const submission = this.app.sendChat(run.id, { text: prompt });
      this.trackOpening(submission);
      await submission;
    } catch (e) {
      if (!this.closing && run.status === 'running') {
        this.finishRun(run, 'failed', '', `не удалось передать задачу субагенту: ${(e as Error).message}`);
      }
    } finally {
      delete run.delivering;
      if (run.queuedSteers.length > 0 && run.status === 'running' && this.app.pty.isLive(run.id) && !this.closing) {
        void this.drainQueuedSteers(run);
      }
    }
  }

  private async finishClaudeTurn(run: SubagentRun, info: SessionInfo, hookMsg: string, payload: Record<string, unknown>, pending?: KeptSubagent['pendingStop']): Promise<void> {
    const seq = ++run.stopSeq;
    const tp = pending?.transcript || (typeof payload.transcript_path === 'string' && payload.transcript_path.trim()) || this.app.chat.transcriptOf(run.id) || '';
    run.pendingStop = pending ?? { answer: hookMsg, transcript: tp, offset: tp ? stopScanOffset(tp) : 0 };
    if (tp && fs.existsSync(tp)) {
      const scanFrom = run.pendingStop.offset;
      const deadline = Date.now() + this.timings.stopSettleMaxMs;
      for (;;) {
        if (run.stopSeq !== seq || !isActiveSubagentStatus(run.status)) return;
        const outcome = inspectStopTranscript(tp, scanFrom);
        if (outcome === 'blocked') {
          delete run.pendingStop;
          // A third-party Stop hook blocked Stop: keep waiting for the second pass (T-302)
          if (info.state === 'waiting') {
            info.state = 'running';
            info.updated = nowIso();
            this.app.publish(info);
          }
          return;
        }
        if (outcome === 'done') break;
        if (Date.now() >= deadline) break;
        await sleep(this.timings.stopPollMs);
      }
    }
    if (run.stopSeq !== seq || !isActiveSubagentStatus(run.status)) return;
    let answer = hookMsg;
    if (!answer || this.app.attachments.hasGrants(run.id)) {
      await this.app.chat.readNow(run.id).catch(() => undefined);
      if (run.stopSeq !== seq || !isActiveSubagentStatus(run.status)) return;
      if (!answer) answer = latestTextSince(this.app.chat.items(run.id), run.turnItemFloor);
    }
    this.completeChildTurn(run, answer);
  }

  /**
   * Separates model turn completion from subagent assignment completion (T-391):
   * - If the child called `reply_to_parent(..., wait_reply: true)`, pause in `waiting_parent` (0 tokens) instead of `done`.
   * - If an intermediate child (`depth >= 1`) still has active descendants or undelivered mailbox wakes, hold in `waiting_children`
   *   so its parent still sees it as `running` until descendants finish and the child runs its final synthesis turn.
   * - Otherwise enter `finalizing` and complete the assignment via `finishRun`.
   */
  private completeChildTurn(run: SubagentRun, answer: string): void {
    if (!isActiveSubagentStatus(run.status) || this.runs.get(run.id) !== run) return;
    if (run.pendingQuestion?.waitReply) {
      delete run.pendingAgyAnswer;
      delete run.pendingStop;
      run.phase = 'waiting_parent';
      run.status = 'running';
      run.last = shorten(oneLine(`ждёт ответа родителя: ${run.pendingQuestion.message}`), 120);
      this.syncParent(run, { persist: true });
      for (const w of [...run.waiters]) w();
      this.scheduleWake(run.parent);
      return;
    }
    if (this.activeCount(run.id) > 0 || this.hasPendingWake(run.id) || this.deliveringParents.has(run.id)) {
      delete run.pendingAgyAnswer;
      delete run.pendingStop;
      run.phase = 'waiting_children';
      run.status = 'running';
      run.pendingFinalAnswer = answer;
      run.needsChildSynthesis = this.isEventDrivenParent(run.id) && this.hasNonManualChildrenOrWakes(run.id);
      run.last = 'ждёт вложенных субагентов';
      this.syncParent(run, { persist: true });
      this.onParentIdleForWake(run.id);
      return;
    }
    run.phase = 'finalizing';
    this.finishRun(run, 'done', answer);
  }

  private hasNonManualChildrenOrWakes(parentId: string): boolean {
    if (this.hasPendingWake(parentId)) return true;
    for (const r of this.runs.values()) {
      if (r.parent === parentId && isActiveSubagentStatus(r.status) && r.wakePolicy !== 'manual') return true;
    }
    return false;
  }

  private currentWaveId(parentId: string): string {
    const owner = this.app.sessions.resolve(parentId);
    const existing = this.parentWaves.get(owner);
    if (existing && !existing.sealed) {
      return existing.id;
    }
    const nextSeq = (existing?.seq ?? 0) + 1;
    const id = `w-${nextSeq}-${randomUUID().slice(0, 8)}`;
    this.parentWaves.set(owner, { id, seq: nextSeq, sealed: false });
    return id;
  }

  /** Idempotently seals the previous turn's barrier wave so a subsequent turn allocates a fresh wave lazily (P1-6). */
  private markParentTurnBoundary(parentId: string): void {
    const owner = this.app.sessions.resolve(parentId);
    const existing = this.parentWaves.get(owner);
    if (existing && !existing.sealed) {
      existing.sealed = true;
    }
  }

  private activeBarrierWavesOf(parentId: string): Set<string> {
    const owner = this.app.sessions.resolve(parentId);
    const waves = new Set<string>();
    for (const r of this.runs.values()) {
      if (r.parent !== owner || r.wakePolicy !== 'barrier' || !r.waveId) continue;
      const view = this.branch(r);
      if (view.status === 'needs_input') {
        waves.add(r.waveId);
        continue;
      }
      if (view.status === 'running' && view.phase !== 'waiting_parent') {
        waves.add(r.waveId);
      }
    }
    return waves;
  }

  private isParentBusy(parentId: string): boolean {
    const owner = this.app.sessions.resolve(parentId);
    const info = this.app.sessions.get(owner);
    if (!info) return false;
    const driver = this.app.agents.of(info);
    if (driver?.busy(owner)) return true;
    return info.state === 'running' || info.state === 'starting';
  }

  private cancelWakeTimer(parentId: string): void {
    const owner = this.app.sessions.resolve(parentId);
    const existing = this.wakeTimers.get(owner);
    if (!existing) return;
    clearTimeout(existing.timer);
    this.wakeTimers.delete(owner);
  }

  private scheduleWake(parentId: string, opts: { retryDelayMs?: number } = {}): void {
    if (this.closing) return;
    const owner = this.app.sessions.resolve(parentId);
    if (!this.isEventDrivenParent(owner)) return;
    if (this.deliveringParents.has(owner)) return;
    const activeWaves = this.activeBarrierWavesOf(owner);
    const { events, hasUrgent, hasEach } = this.mailbox.readyToDeliver(owner, activeWaves);
    if (!events.length) {
      this.cancelWakeTimer(owner);
      return;
    }
    // Wait for a safe turn boundary while the parent is actively executing its current turn (e.g. launching siblings in the same wave).
    if (this.isParentBusy(owner)) {
      this.cancelWakeTimer(owner);
      return;
    }
    const fast = hasUrgent || hasEach;
    const existing = this.wakeTimers.get(owner);
    if (existing) {
      if (opts.retryDelayMs === undefined && (existing.urgent || !fast)) return;
      clearTimeout(existing.timer);
      this.wakeTimers.delete(owner);
    }
    const delayMs =
      opts.retryDelayMs !== undefined
        ? opts.retryDelayMs
        : fast
          ? this.timings.urgentCoalesceMs
          : this.timings.wakeCoalesceMs;
    const timer = setTimeout(() => {
      this.wakeTimers.delete(owner);
      void this.flushParentWake(owner);
    }, Math.max(0, delayMs));
    timer.unref?.();
    this.wakeTimers.set(owner, { timer, urgent: fast });
  }

  private async flushParentWake(parentId: string): Promise<void> {
    if (this.closing) return;
    const owner = this.app.sessions.resolve(parentId);
    if (!this.isEventDrivenParent(owner) || this.deliveringParents.has(owner)) return;
    if (this.isParentBusy(owner)) return;
    const activeWaves = this.activeBarrierWavesOf(owner);
    const { events } = this.mailbox.readyToDeliver(owner, activeWaves);
    if (!events.length) {
      this.app.syncParentSubagentState(owner);
      return;
    }
    let claimed;
    try {
      claimed = this.mailbox.markDelivering(
        owner,
        events.map((e) => e.id),
      );
    } catch {
      this.scheduleRetryWake(owner);
      return;
    }
    if (!claimed.length) return;
    const claimedIds = claimed.map((e) => e.id);
    this.deliveringParents.add(owner);
    let needRetry = false;
    let failureError = '';
    try {
      const envelope = formatMailboxWakeEnvelope(claimed, this.runningCount(owner));
      const res = await this.app.deliverSystemWake(owner, envelope);
      if (res.status === 'delivered') {
        this.wakeRetryAttempts.delete(owner);
        const meta = res.turnId || res.threadId ? { turnId: res.turnId, threadId: res.threadId } : undefined;
        try {
          this.mailbox.markDelivered(owner, claimedIds, meta);
        } catch {
          // P0-4: driver already started the wake turn — retry confirming on disk without triggering a duplicate LLM wake.
          this.recordDiskOp(owner, 'delivered', claimedIds, { meta });
        }
        this.markParentTurnBoundary(owner);
        for (const cid of new Set(claimed.map((e) => e.childId))) this.app.noteActivity(cid);
        const parentRun = this.runs.get(owner);
        if (parentRun && parentRun.phase === 'waiting_children') {
          parentRun.phase = 'running';
          delete parentRun.pendingFinalAnswer;
          delete parentRun.needsChildSynthesis;
          delete parentRun.wakeExhaustedError;
          this.syncParent(parentRun, { persist: true });
        }
        this.app.syncParentSubagentState(owner);
      } else if (res.status === 'deferred') {
        try {
          this.mailbox.requeue(owner, claimedIds);
        } catch {
          this.recordDiskOp(owner, 'requeue', claimedIds);
        }
        this.app.syncParentSubagentState(owner);
        if (res.reason === 'not_ready' || res.reason === 'rewinding') {
          needRetry = true;
        }
      } else {
        failureError = res.error;
        try {
          this.mailbox.requeue(owner, claimedIds, res.error);
        } catch {
          this.recordDiskOp(owner, 'requeue', claimedIds, { lastError: res.error });
        }
        this.app.log(`пробуждение родителя ${owner}: доставка событий не удалась — ${res.error}`);
        this.app.syncParentSubagentState(owner);
        if (this.app.pty.isLive(owner)) needRetry = true;
      }
    } catch (e) {
      failureError = (e as Error).message || 'ошибка доставки событий';
      try {
        this.mailbox.requeue(owner, claimedIds, failureError);
      } catch {
        this.recordDiskOp(owner, 'requeue', claimedIds, { lastError: failureError });
      }
      this.app.log(`пробуждение родителя ${owner}: ошибка доставки событий — ${failureError}`);
      this.app.syncParentSubagentState(owner);
      if (this.app.pty.isLive(owner)) needRetry = true;
    } finally {
      // P0-2: ALWAYS release `deliveringParents` BEFORE reconciling parent overlay or scheduling retries!
      this.deliveringParents.delete(owner);
      this.app.syncParentSubagentState(owner);
    }

    if (this.closing) return;
    if (needRetry) {
      const attempt = (this.wakeRetryAttempts.get(owner) ?? 0) + 1;
      if (attempt > this.timings.maxWakeRetries) {
        this.wakeRetryAttempts.delete(owner);
        const errText = failureError || 'превышен лимит попыток доставки итогов субагента';
        try {
          this.mailbox.markExhausted(owner, claimedIds, errText);
        } catch {
          /* logged by mailbox */
        }
        this.app.log(`пробуждение родителя ${owner}: исчерпаны попытки (${this.timings.maxWakeRetries}) — ${errText} (отчёт доступен через read_agent)`);
        const ownerInfo = this.app.sessions.get(owner);
        if (ownerInfo && !ownerInfo.parent_session) {
          this.app.toast('error', `Не удалось разбудить чат с итогом субагента: ${shorten(oneLine(errText), 120)}`);
        }
        const parentRun = this.runs.get(owner);
        if (parentRun && parentRun.phase === 'waiting_children') {
          parentRun.wakeExhaustedError = `не удалось доставить итог вложенного субагента: ${errText}`;
          this.onParentIdleForWake(owner);
        }
        this.app.syncParentSubagentState(owner);
      } else {
        this.wakeRetryAttempts.set(owner, attempt);
        const delayMs = Math.min(this.timings.wakeRetryBaseMs * 2 ** Math.min(attempt - 1, 4), 15_000);
        this.scheduleWake(owner, { retryDelayMs: delayMs });
      }
      return;
    }
    if (this.hasPendingWake(owner) && !this.isParentBusy(owner)) {
      const stillReady = this.mailbox.readyToDeliver(owner, this.activeBarrierWavesOf(owner)).events;
      if (stillReady.some((e) => !claimedIds.includes(e.id))) {
        this.scheduleWake(owner);
      }
    }
  }

  private scheduleRetryWake(parentId: string): void {
    if (this.closing) return;
    const owner = this.app.sessions.resolve(parentId);
    const attempt = (this.wakeRetryAttempts.get(owner) ?? 0) + 1;
    if (attempt > this.timings.maxWakeRetries) return;
    this.wakeRetryAttempts.set(owner, attempt);
    const delayMs = Math.min(this.timings.wakeRetryBaseMs * 2 ** Math.min(attempt - 1, 4), 15_000);
    this.scheduleWake(owner, { retryDelayMs: delayMs });
  }

  private finishRun(run: SubagentRun, status: SubagentStatus, result: string, error?: string): void {
    if (!isActiveSubagentStatus(run.status) || this.runs.get(run.id) !== run) return;
    this.clearRunTimers(run);
    delete run.pendingPrompt;
    delete run.pendingStop;
    delete run.pendingAgyAnswer;
    delete run.statusBeforeInput;
    delete run.phaseBeforeInput;
    delete run.permission;
    delete run.needsInputReason;
    delete run.deferredTurnEnd;
    delete run.pendingQuestion;
    delete run.pendingFinalAnswer;
    delete run.needsChildSynthesis;
    delete run.wakeExhaustedError;
    delete run.stallWarning;
    this.loopTracker.reset(run.id);
    run.pendingSteers = 0;
    run.queuedSteers.length = 0;
    run.stopSeq++;
    run.status = status;
    run.phase = 'finalizing';
    run.endedMs = Date.now();
    run.endedIso = new Date(run.endedMs).toISOString();
    run.result = result;
    if (error) run.error = error;
    else delete run.error;
    if (status === 'done' && !run.readOnly) {
      const files = this.app.attachments.collectConfirmedFiles(run.id, this.app.chat.composedItems(run.id), this.app.attachSecurityContext(run.id));
      if (files.length) run.files = files;
      else delete run.files;
    } else {
      delete run.files;
    }
    const snap = this.app.chat.snapshot(run.id);
    if (snap?.usage) run.usage = snap.usage;
    if (snap?.model && !run.modelLabel) run.modelLabel = snap.model;
    const stats = lastStepOf(this.app.chat.items(run.id));
    if (stats.steps > run.steps) run.steps = stats.steps;
    if (stats.last) run.last = stats.last;
    if (run.role && !run.role.logged && !isActiveSubagentStatus(status)) {
      run.role.logged = true;
      this.logRole(run.role, null, run.parent, run, status as RoleCallStatus, run.endedMs - run.startedMs, result || error || '');
    }

    // P0-6: keep registering completions during graceful restart (`closing === 'restart'`); suppress only on explicit `stop_agent` or full shutdown (`stop`).
    const suppressMailbox = run.stoppedByParent === true || this.closing === 'stop';
    let enqueueFailed = false;
    if (!suppressMailbox && this.isEventDrivenParent(run.parent)) {
      const kind: SubagentEventKind = status === 'done' ? 'completed' : status === 'interrupted' ? 'interrupted' : 'failed';
      const input: EnqueueMailboxEventInput = {
        idempotencyKey: `${run.id}:t${run.turnGen}:${kind}`,
        parentId: run.parent,
        childId: run.id,
        waveId: run.waveId,
        turnGen: run.turnGen,
        kind,
        childDesc: run.description,
        childAgent: run.agent,
        childModel: run.modelLabel,
        fullText: result,
        files: run.files?.map((f) => ({ name: f.name, path: f.path })),
        durationMs: Math.max(0, run.endedMs - run.startedMs),
        steps: run.steps,
        error,
        wakePolicy: run.wakePolicy,
        urgent: false,
      };
      try {
        // P1-2: do NOT pre-mark delivered merely because `run.waiters.size > 0`; the waiter acknowledges once it actually builds/sends the response.
        this.mailbox.enqueue(input);
      } catch {
        // P0-3: keep `run.phase = 'finalizing'` and retry disk enqueue while holding parent in `background`.
        enqueueFailed = true;
        this.pendingEnqueues.set(input.idempotencyKey, { input, runId: run.id, finalStatus: status, attempts: 0 });
        this.scheduleDiskRetry(run.parent);
      }
      const parentRun = this.runs.get(run.parent);
      if (parentRun && parentRun.phase === 'waiting_children' && run.wakePolicy !== 'manual') {
        parentRun.needsChildSynthesis = true;
      }
    }
    if (!enqueueFailed) {
      run.phase = status;
    }

    this.syncParent(run, { persist: true });
    // Start idle clocks cleanly from turn completion (not from start time) for both the finished child and its parent (T-408).
    this.app.noteActivity(run.id);
    this.app.noteActivity(run.parent);
    if (this.branch(run).status !== 'running') for (const w of [...run.waiters]) w();
    if (!suppressMailbox && !this.closing) {
      this.wakeRetryAttempts.delete(run.parent);
      if (!enqueueFailed) this.scheduleWake(run.parent);
      // If the parent is itself an intermediate subagent in `waiting_children` with no remaining children/wakes (e.g. `manual`), unblock it.
      const parentRun = this.runs.get(run.parent);
      if (parentRun?.phase === 'waiting_children') this.onParentIdleForWake(run.parent);
    }
  }

  private onChildChatOps(sessionId: string): void {
    const run = this.runs.get(sessionId);
    if (!run) return;
    const items = this.app.chat.items(sessionId);
    if (items.length > 0) this.noteStarted(run);
    const { steps, last } = lastStepOf(items);
    const snap = this.app.chat.snapshot(sessionId);
    const model = snap?.model;
    const changedMeta = !(steps === run.steps && last === run.last && (!model || model === run.modelLabel));
    if (changedMeta) {
      run.steps = steps;
      if (last !== undefined) run.last = last;
      if (model && (!run.modelLabel || run.modelLabel === 'Claude Code' || run.modelLabel === 'Codex' || run.modelLabel === 'Antigravity')) {
        run.modelLabel = model;
      }
      this.syncParent(run);
    }
    if (run.status === 'running' && run.phase === 'running' && !this.closing) {
      const check = this.loopTracker.evaluate(run.id, run.turnGen, items, run.turnItemFloor);
      if (check.cleared) {
        delete run.stallWarning;
      } else if (check.emit) {
        const { detection, warning } = check.emit;
        run.stallWarning = warning;
        this.app.log(`субагент ${run.id} («${shorten(run.description, 40)}»): мягкое предупреждение о зацикливании — ${detection.detail}`);
        if (this.isEventDrivenParent(run.parent) && run.wakePolicy !== 'manual') {
          try {
            this.mailbox.enqueue({
              idempotencyKey: `${run.id}:t${run.turnGen}:stall:${detection.key}:${detection.completedTools}`,
              parentId: run.parent,
              childId: run.id,
              waveId: run.waveId,
              turnGen: run.turnGen,
              kind: 'stall_warning',
              childDesc: run.description,
              childAgent: run.agent,
              childModel: run.modelLabel,
              fullText: `Возможный цикл без прогресса: ${detection.detail}.`,
              steps: run.steps,
              wakePolicy: run.wakePolicy,
              urgent: true,
            });
            this.scheduleWake(run.parent);
          } catch {
            /* logged by mailbox; non-fatal soft warning */
          }
        }
      } else if (check.active) {
        run.stallWarning = check.active;
      }
    }
  }

  private buildChatAgent(run: SubagentRun): ChatAgent {
    const prev = this.app.chat.liveAgentOf(run.parent, run.id);
    return {
      id: run.id,
      session_id: run.id,
      program: run.agent,
      ...(run.modelLabel ? { model: run.modelLabel } : {}),
      ...(run.role ? { role: run.role.name } : prev?.role ? { role: prev.role } : {}),
      tool_use: run.toolUse || prev?.tool_use || '',
      description: run.description,
      type: '',
      state: agentStateOf(run.status),
      started: run.startedIso,
      ...(run.endedIso ? { ended: run.endedIso } : {}),
      background: run.background,
      steps: run.steps,
      ...(run.last ? { last: run.last } : {}),
      ...(run.status === 'needs_input' && run.permission ? { permission: run.permission } : {}),
      ...(run.status === 'needs_input' && run.needsInputReason ? { needs_input_reason: run.needsInputReason } : {}),
      ...(run.result ? { result: run.result.slice(0, AGENT_RESULT_MAX) } : run.error && !isActiveSubagentStatus(run.status) ? { result: run.error.slice(0, LIMITS.lastMessageChars) } : {}),
      ...(run.status === 'done' && !run.readOnly && run.files?.length ? { files: run.files } : {}),
    };
  }

  private persistRun(run: SubagentRun, info?: SessionInfo, chatAgent?: ChatAgent): void {
    const s = info ?? this.app.sessions.get(run.id);
    const parentInfo = this.app.sessions.get(run.parent);
    const cwd = s?.cwd ?? parentInfo?.cwd ?? this.app.root ?? '';
    if (!cwd) return;
    const root = this.app.sessions.rootOf(run.id) ?? this.app.sessions.rootOf(run.parent) ?? undefined;
    const transcript = run.agent === 'claude' ? this.app.chat.transcriptOf(run.id) ?? undefined : undefined;
    const agent = chatAgent ?? this.buildChatAgent(run);
    const codexThread = s?.codex_thread ?? run.persistedCodexThread;
    const agySession = s?.agy_session ?? run.persistedAgySession;
    if (codexThread) run.persistedCodexThread = codexThread;
    if (agySession) run.persistedAgySession = agySession;
    if (run.result.length > AGENT_RESULT_MAX) {
      this.store.saveFullReport(run.id, run.result);
    }
    const rec: PersistedSubagent = {
      parent: run.parent,
      request_id: run.requestId,
      status: run.status,
      phase: run.phase,
      wake_policy: run.wakePolicy,
      ...(run.waveId ? { wave_id: run.waveId } : {}),
      turn_gen: run.turnGen,
      ...(run.result.length > AGENT_RESULT_MAX ? { full_result_chars: run.result.length } : {}),
      ...(run.pendingQuestion && run.phase === 'waiting_parent'
        ? { pending_question: { kind: run.pendingQuestion.kind, message: run.pendingQuestion.message, at: run.pendingQuestion.at } }
        : {}),
      agent,
      ...(run.toolUses.size ? { tool_uses: [...run.toolUses] } : {}),
      cwd,
      ...(root ? { root } : {}),
      ...(transcript ? { transcript } : {}),
      ...(codexThread ? { codex_thread: codexThread } : {}),
      ...(agySession ? { agy_session: agySession } : {}),
      ...(s?.profile ? { profile: s.profile } : {}),
      ...(s?.codex_model ? { codex_model: s.codex_model } : {}),
      ...(s?.codex_effort ? { codex_effort: s.codex_effort } : {}),
      ...(s?.codex_provider ? { codex_provider: s.codex_provider } : {}),
      ...(s?.agy_model ? { agy_model: s.agy_model } : {}),
      ...(s?.agy_effort ? { agy_effort: s.agy_effort } : {}),
      ...(s?.agy_provider ? { agy_provider: s.agy_provider } : {}),
      ...(run.claudeModel ? { claude_model: run.claudeModel } : {}),
      ...(run.claudeEffort ? { claude_effort: run.claudeEffort } : {}),
      ...(run.noPrompt ? { no_prompt: true } : {}),
      ...(s?.subagent_depth ? { subagent_depth: s.subagent_depth } : {}),
      ...(run.choiceName ? { choice_name: run.choiceName } : {}),
      ...(run.instructions ? { instructions: true } : {}),
      read_only: run.readOnly,
      ...(run.readOnly ? { access_level: run.accessLevel, read_full_access: run.fullAccess } : {}),
      updated: nowIso(),
    };
    this.store.upsert(rec);
  }

  private syncParent(run: SubagentRun, opts?: { persist?: boolean }): void {
    const view = this.branch(run);
    const chatAgent = this.buildChatAgent(view);
    this.app.chat.upsertLiveAgent(run.parent, chatAgent);
    // Pick up any `tool_use` just discovered by `upsertLiveAgent` before writing to disk
    const bound = this.app.chat.liveAgentOf(run.parent, run.id)?.tool_use;
    if (bound) {
      run.toolUse = bound;
      run.toolUses.add(bound);
      chatAgent.tool_use = bound;
    }
    if (opts?.persist) this.persistRun(run, undefined, view === run ? chatAgent : undefined);
    this.app.syncParentSubagentState(run.parent);
    // The branch changed, but the intermediate process itself may not have emitted any event.
    let ancestor = this.runs.get(run.parent);
    for (let depth = 1; ancestor && depth < SUBAGENT_DEPTH_MAX; depth++) {
      const projected = this.branch(ancestor);
      this.app.chat.upsertLiveAgent(ancestor.parent, this.buildChatAgent(projected));
      if (projected.status !== 'running') for (const wake of [...ancestor.waiters]) wake();
      this.app.syncParentSubagentState(ancestor.parent);
      ancestor = this.runs.get(ancestor.parent);
    }
  }

  private modelLabelOf(info: SessionInfo, agent: SubagentProgram): string {
    if (info.profile) {
      const found = readProfiles(this.app.settingsFile).find((p) => p.id === info.profile && profileAgent(p) === agent);
      if (found) return found.name;
    }
    if (agent === 'codex') return info.codex_model || 'Codex';
    if (agent === 'antigravity') return info.agy_model || this.app.chat.snapshot(info.session_id)?.model || 'Antigravity';
    if (info.profile) return this.app.providers.findProfile(info.profile)?.name ?? info.profile;
    return this.app.chat.snapshot(info.session_id)?.model ?? '';
  }

  private waitPayload(child: SubagentRun): SubagentWaitResponse {
    const run = this.branch(child);
    const snap = this.app.chat.snapshot(run.id);
    const usage = run.usage ?? snap?.usage;
    const duration_ms = (run.endedMs ?? Date.now()) - run.startedMs;
    return {
      session_id: run.id,
      agent: run.agent,
      status: run.status,
      result: run.result,
      ...(run.error ? { error: run.error } : {}),
      duration_ms: Math.max(0, duration_ms),
      ...(usage ? { usage } : {}),
      ...(run.modelLabel ? { model: run.modelLabel } : {}),
      ...(run.description ? { description: run.description } : {}),
      steps: run.steps,
      ...(run.last ? { last: run.last } : {}),
      ...(run.status === 'needs_input' && run.permission ? { permission: run.permission } : {}),
      ...(run.status === 'needs_input' && run.needsInputReason ? { needs_input_reason: run.needsInputReason } : {}),
      ...(run.status === 'done' && !run.readOnly && run.files?.length ? { files: run.files } : {}),
      phase: run.phase,
      wake_policy: run.wakePolicy,
      ...(run.phase === 'waiting_parent' && run.pendingQuestion
        ? { pending_question: { kind: run.pendingQuestion.kind, message: run.pendingQuestion.message, at: run.pendingQuestion.at } }
        : {}),
      ...(run.status === 'running' && run.stallWarning ? { stall_warning: run.stallWarning } : {}),
    };
  }
}

function subagentLimitError(active: number, limit: number): string {
  const word = plural(active, ['субагент', 'субагента', 'субагентов']);
  if (active > limit) {
    return `у этой сессии уже работает ${active} ${word} при лимите ${limit} → дождись окончания лишних`;
  }
  return limit === 1
    ? 'у этой сессии уже работает 1 субагент → дождись его окончания'
    : `у этой сессии уже работает ${limit} ${word} → дождись окончания одного из них`;
}
