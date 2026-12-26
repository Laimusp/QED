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
  DEFAULT_SUBAGENT_WAKE_POLICY,
  SUBAGENT_DEPTH_MAX,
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
  isThinkLevel,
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
  type SubagentStartResponse,
  type SubagentStatus,
  type SubagentWaitResponse,
  type SubagentWakePolicy,
  type ThinkLevel,
} from '../shared/api.js';
import { AGENT_LABEL, modelLabel, oneLine, profileLevelLabel, shorten } from '../shared/labels.js';
import { LIMITS, SESSION_ID_RE, nowIso } from '../shared/schema.js';
import { appendRoleCall, roleLogNextTo } from '../shared/rolelog.js';
import { findRole, roleSameAsSession, roleTarget, roleWhere, type SessionChoice } from '../shared/roles.js';
import { profileFile, profilesDir, providerNameOf, readProfiles, readProviderModelProfiles, readRoles } from '../shared/settings.js';
import { writeFileAtomic } from '../shared/store.js';
import { AGENT_MODES, childPermissionMode, agentChoices, agentProfileChoices, pickChoice, type AgentChoice } from './agentrun.js';
import { agyProfileText, type AgyDriver } from './agy/driver.js';
import { agyChoiceProblem, agyModelOf, agySplitChoice, splitAgyLevel } from './agy/models.js';
import type { AgyTurnOutcome } from './agy/session.js';
import { HttpError, type App } from './app.js';
import { promptShown } from './chat/window.js';
import { codexProfileText } from './codex/driver.js';
import type { CodexTurnOutcome } from './codex/session.js';
import { isLiveState } from './graph.js';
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

function pickCodexModel(
  query: string,
  providerHint: string | undefined,
  models: readonly CodexModel[],
): { model: string; provider: string | null; label: string } | string[] {
  const q = norm(query);
  const pool = providerHint ? models.filter((m) => m.provider === providerHint) : models;
  const byValue = pool.filter((m) => m.value.toLowerCase() === q);
  if (byValue.length === 1) return { model: byValue[0].value, provider: byValue[0].provider ?? null, label: byValue[0].name || byValue[0].value };
  const byFull = pool.filter((m) => m.provider && `${m.provider}:${m.value}`.toLowerCase() === q);
  if (byFull.length === 1) return { model: byFull[0].value, provider: byFull[0].provider ?? null, label: byFull[0].name || byFull[0].value };
  const byName = pool.filter((m) => norm(m.name) === q);
  if (byName.length === 1) return { model: byName[0].value, provider: byName[0].provider ?? null, label: byName[0].name || byName[0].value };
  const want = words(q);
  const found =
    byName.length > 1
      ? byName
      : pool.filter((m) => want.length > 0 && want.every((w) => norm(`${m.name} ${m.value} ${m.provider_name ?? ''}`).includes(w)));
  if (found.length === 1) return { model: found[0].value, provider: found[0].provider ?? null, label: found[0].name || found[0].value };
  if (found.length > 1) {
    return [
      `«${query.trim()}» подходит к нескольким моделям Codex:`,
      ...found.map((m) => `  ${m.value}${m.provider ? ` (${m.provider_name ?? m.provider})` : ''} «${m.name}»`),
      'укажи точнее (флаг --model)',
    ];
  }
  if (!models.length && !providerHint && isModelValue(query.trim())) {
    return { model: query.trim(), provider: null, label: query.trim() };
  }
  return [`модели «${query.trim()}» нет в списке Codex → выбери из списка (qed agent --list --agent codex)`];
}

function subagentProgramOf(info: Pick<SessionInfo, 'agent'>): SubagentProgram {
  const a = agentOf(info);
  return a === 'codex' ? 'codex' : a === 'antigravity' ? 'antigravity' : 'claude';
}

function pickAgyModel(
  query: string,
  providerHint: string | undefined,
  models: readonly AgyModel[],
): { model: string; provider: string | null; effort?: AgyEffort; label: string } | string[] {
  const raw = query.trim();
  const q = norm(raw);
  const pool = providerHint ? models.filter((m) => m.provider === providerHint) : models;
  if (!providerHint) {
    const exactOwn = agyModelOf(raw, pool, null) ?? agyModelOf(q.replace(/\s+/g, '-'), pool, null);
    if (exactOwn) {
      const split = agySplitChoice(raw, null, pool);
      const level = split.effort ?? (exactOwn.id !== raw ? splitAgyLevel(raw)?.level : undefined);
      return { model: exactOwn.id, provider: null, ...(level ? { effort: level } : {}), label: exactOwn.name || exactOwn.id };
    }
  }
  const byId = pool.filter((m) => m.id.toLowerCase() === q);
  if (byId.length === 1) return { model: byId[0].id, provider: byId[0].provider ?? null, label: byId[0].name || byId[0].id };
  const byFull = pool.filter((m) => m.provider && `${m.provider}:${m.id}`.toLowerCase() === q);
  if (byFull.length === 1) return { model: byFull[0].id, provider: byFull[0].provider ?? null, label: byFull[0].name || byFull[0].id };
  const byName = pool.filter((m) => norm(m.name) === q);
  if (byName.length === 1) return { model: byName[0].id, provider: byName[0].provider ?? null, label: byName[0].name || byName[0].id };
  const want = words(q);
  const found =
    byName.length > 1
      ? byName
      : pool.filter((m) => want.length > 0 && want.every((w) => norm(`${m.name} ${m.id} ${m.provider_name ?? ''}`).includes(w)));
  if (found.length === 1) return { model: found[0].id, provider: found[0].provider ?? null, label: found[0].name || found[0].id };
  if (found.length > 1) {
    return [
      `«${raw}» подходит к нескольким моделям Antigravity:`,
      ...found.map((m) => `  ${m.id}${m.provider ? ` (${m.provider_name ?? m.provider})` : ''} «${m.name}»`),
      'укажи точнее (флаг --model)',
    ];
  }
  if (!models.length && !providerHint && isModelValue(raw)) {
    const split = splitAgyLevel(raw);
    return split ? { model: split.base, provider: null, effort: split.level, label: split.base } : { model: raw, provider: null, label: raw };
  }
  return [`модели «${raw}» нет в списке Antigravity → выбери из списка (qed agent --list --agent antigravity)`];
}

export class SubagentManager {
  private readonly runs = new Map<string, SubagentRun>();
  private readonly launching = new Map<string, Promise<{ status: number; body: SubagentStartResponse }>>();
  private readonly opening = new Set<Promise<void>>();
  private readonly store: SubagentStore;
  readonly mailbox: SubagentMailbox;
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
      if (count > 0) this.app.syncParentSubagentState(owner);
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
    const agent: SubagentProgram =
      req.agent ??
      (!req.resume && req.model
        ? this.inferAgentFromModel(req.model)
        : parentProf
          ? profileAgent(parentProf)
          : subagentProgramOf(parentInfo));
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
          return this.continueLive(existing, existingAgent, req, desc);
        }
        return this.spawnChild(parentInfo, depth, existingAgent, req, desc, existing);
      }
    }

    // T-302: count only actively running children against the concurrency cap (finished `waiting` children do not block new calls)
    if (this.activeCount(parentInfo.session_id) >= SUBAGENT_PER_PARENT_MAX) {
      throw new HttpError(409, { error: `у этой сессии уже работает ${SUBAGENT_PER_PARENT_MAX} субагентов → дождись окончания одного из них` });
    }
    this.trimIdleChildren(parentInfo.session_id);
    return this.spawnChild(parentInfo, depth, agent, req, desc, null);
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
      throw new HttpError(400, { error: `уровень размышлений «${effort}» не знаю → один из: low, medium, high, xhigh, max (у провайдеров и Codex ещё none, off, minimal)` });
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
    return {
      parent_session: parent,
      request_id: typeof raw.request_id === 'string' && SESSION_ID_RE.test(raw.request_id) ? raw.request_id : undefined,
      agent: isSubagentProgram(agentRaw) ? agentRaw : undefined,
      model: str(raw.model),
      provider: str(raw.provider),
      desc: str(raw.desc),
      prompt,
      resume,
      no_prompt: raw.no_prompt === true,
      effort: effort as ProfileLevel | undefined,
      mode,
      cwd: str(raw.cwd),
      detach: raw.detach === true,
      wake_policy: wakeRaw,
      role: str(raw.role),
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
        // a model of a provider in Claude Code is a choice by itself (`m-…`, T-141); Codex names its provider with the model
        if (target.agent === 'claude' && role.provider) req.model = providerModelProfileId(role.provider, role.model);
        else {
          req.model = role.model;
          if (target.agent === 'codex' && role.provider) req.provider = role.provider;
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

  /** When `--agent` is omitted, route `--model` that uniquely matches a Codex or Antigravity profile to its agent (T-283). */
  private inferAgentFromModel(model: string): SubagentProgram {
    const sf = this.app.settingsFile;
    const claudePick = pickChoice(model, agentChoices(sf, this.app.models.known()));
    if (!Array.isArray(claudePick)) return 'claude';
    const other = pickChoice(model, [...agentProfileChoices(sf, 'codex'), ...agentProfileChoices(sf, 'antigravity')]);
    if (!Array.isArray(other) && other.profile) return profileAgent(other.profile);
    return 'claude';
  }

  private async continueLive(
    info: SessionInfo,
    agent: SubagentProgram,
    req: CreateSubagentRequest,
    desc: string,
  ): Promise<{ status: number; body: SubagentStartResponse }> {
    const id = info.session_id;
    let run = this.runs.get(id);
    if (run?.status === 'needs_input' || info.state === 'needs_input') {
      throw new HttpError(409, { error: 'субагент ждёт подтверждения пользователя → открой его плашку в чате и ответь на запрос' });
    }
    if (!run) {
      const saved = this.store.getChild(id);
      const savedAccess: SubagentAccessLevel =
        saved?.access_level && isSubagentAccessLevel(saved.access_level)
          ? saved.access_level
          : saved?.read_only === true
            ? 'sandbox'
            : 'full';
      const accessLevel = narrowSubagentAccess(savedAccess, subagentAccessFromMode(req.mode));
      const wakePolicy: SubagentWakePolicy = req.wake_policy ?? (req.detach ? DEFAULT_SUBAGENT_WAKE_POLICY : 'manual');
      run = {
        id,
        parent: info.parent_session!,
        agent,
        description: info.subagent_desc || desc,
        modelLabel: this.modelLabelOf(info, agent),
        instructions: false,
        background: req.detach === true,
        readOnly: accessLevel !== 'full',
        accessLevel,
        fullAccess: saved?.read_full_access === true && readSettings(this.app.settingsFile).agent_permissions === 'full' && req.mode !== 'default',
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
    run.requestId = req.request_id;
    const roleCall = this.roleCalls.get(req);
    if (roleCall) {
      run.role = roleCall;
      info.subagent_role = roleCall.name;
    }
    if (agent === 'codex' && (req.model || req.effort)) {
      const codex = this.app.codex.get(id);
      let effort: CodexEffort | undefined = req.effort ? profileCodexEffort(req.effort) : undefined;
      if (req.model) {
        const sf = this.app.settingsFile;
        const prevProf = info.profile ? (readProfiles(sf).find((p) => p.id === info.profile && profileAgent(p) === 'codex') ?? null) : null;
        const profHit = !req.provider ? pickChoice(req.model, agentProfileChoices(sf, 'codex')) : [];
        if (!Array.isArray(profHit) && profHit.profile) {
          if (profHit.problem) throw new HttpError(409, { error: `агент «${profHit.name}» не запустить: ${profHit.problem}` });
          const prof = profHit.profile;
          if ((prof.provider ?? null) !== (info.codex_provider ?? null)) {
            throw new HttpError(409, { error: 'Codex не меняет провайдера начатого разговора → запусти нового субагента без --resume' });
          }
          if (!effort && prof.level) effort = profileCodexEffort(prof.level);
          info.profile = prof.id;
          codex?.setModel(prof.model, effort);
          const allowSubagents = !run.readOnly && (info.subagent_depth ?? 0) < SUBAGENT_DEPTH_MAX;
          const hadCustomDelivery = !!prevProf && (profileLayoutSwitch(prevProf) || profileSendMode(prevProf) === 'file');
          const boardSubagents = readSettings(sf).board_subagents !== false;
          const note = codexProfileText(prof, profileUsesBackgroundPrompt(prevProf), { hadCustomDelivery, noPrompt: req.no_prompt, allowSubagents, boardSubagents });
          if (note && codex) await codex.restyle(note).catch(() => undefined);
          run.modelLabel = prof.name;
          run.choiceName = prof.name;
          run.instructions = !req.no_prompt && profileUsesBackgroundPrompt(prof);
          run.noPrompt = req.no_prompt === true;
        } else {
          const list = (await this.app.codexModelList()).models;
          const picked = pickCodexModel(req.model, req.provider, list);
          if (Array.isArray(picked)) throw new HttpError(400, { error: picked[0], details: picked });
          if ((picked.provider ?? null) !== (info.codex_provider ?? null)) {
            throw new HttpError(409, { error: 'Codex не меняет провайдера начатого разговора → запусти нового субагента без --resume' });
          }
          delete info.profile;
          codex?.setModel(picked.model, effort);
          const hadCustomDelivery = !!prevProf && (profileLayoutSwitch(prevProf) || profileSendMode(prevProf) === 'file');
          if ((profileUsesBackgroundPrompt(prevProf) || hadCustomDelivery) && codex) {
            const note = codexProfileText(null, profileUsesBackgroundPrompt(prevProf), {
              hadCustomDelivery,
              boardSubagents: readSettings(sf).board_subagents !== false,
            });
            if (note) await codex.restyle(note).catch(() => undefined);
          }
          run.modelLabel = picked.label;
          run.choiceName = picked.label;
          run.instructions = false;
          run.noPrompt = req.no_prompt === true;
        }
      } else if (effort) {
        codex?.setModel(undefined, effort);
      }
    }
    if (agent === 'antigravity' && (req.model || req.effort)) {
      const sf = this.app.settingsFile;
      const list = (await this.app.agyModelList()).models;
      let nextModel: string | undefined;
      let nextEffort: AgyEffort | undefined;
      if (req.effort !== undefined) {
        if (!isAgyEffort(req.effort)) {
          throw new HttpError(400, { error: `глубина «${req.effort}» для Antigravity не подходит → выбери одну из: ${AGY_EFFORTS.join(', ')}` });
        }
        nextEffort = req.effort;
      }
      const agy = (this.app.agents.get('antigravity') as AgyDriver | undefined)?.sessions.get(id);
      if (req.model) {
        const prevProf = info.profile ? (readProfiles(sf).find((p) => p.id === info.profile && profileAgent(p) === 'antigravity') ?? null) : null;
        const profHit = !req.provider ? pickChoice(req.model, agentProfileChoices(sf, 'antigravity')) : [];
        if (!Array.isArray(profHit) && profHit.profile) {
          if (profHit.problem) throw new HttpError(409, { error: `агент «${profHit.name}» не запустить: ${profHit.problem}` });
          const prof = profHit.profile;
          const prov = prof.provider ?? null;
          const own = list.filter((m) => !m.provider);
          const split = !prov && own.length ? agySplitChoice(prof.model, nextEffort ?? (isAgyEffort(prof.level) ? prof.level : null), own) : { model: prof.model, effort: nextEffort ?? (isAgyEffort(prof.level) ? prof.level : null) };
          nextModel = split.model ?? prof.model;
          nextEffort = split.effort ?? undefined;
          const why = this.app.agyChoiceProblem(nextModel, prov, nextEffort ?? info.agy_effort ?? null);
          if (why) throw new HttpError(400, { error: why });
          info.profile = prof.id;
          agy?.setModel(nextModel, nextEffort, prov);
          const note = agyProfileText(req.no_prompt ? null : prof, profileUsesBackgroundPrompt(prevProf));
          if (note && agy) await agy.restyle(note);
          run.modelLabel = prof.name;
          run.choiceName = prof.name;
          run.instructions = !req.no_prompt && profileUsesBackgroundPrompt(prof);
          run.noPrompt = req.no_prompt === true;
        } else {
          const picked = pickAgyModel(req.model, req.provider, list);
          if (Array.isArray(picked)) throw new HttpError(400, { error: picked[0], details: picked });
          nextModel = picked.model;
          if (!nextEffort && picked.effort) nextEffort = picked.effort;
          const why = this.app.agyChoiceProblem(nextModel, picked.provider, nextEffort ?? info.agy_effort ?? null);
          if (why) throw new HttpError(400, { error: why });
          delete info.profile;
          agy?.setModel(nextModel, nextEffort, picked.provider);
          if (profileUsesBackgroundPrompt(prevProf) && agy) {
            const note = agyProfileText(null, true);
            if (note) await agy.restyle(note);
          }
          run.modelLabel = picked.label;
          run.choiceName = picked.label;
          run.instructions = false;
          run.noPrompt = req.no_prompt === true;
        }
      } else if (nextEffort) {
        const why = info.agy_model ? this.app.agyChoiceProblem(info.agy_model, info.agy_provider ?? null, nextEffort) : agyChoiceProblem({ model: info.agy_model, effort: nextEffort }, list.length ? list : null);
        if (why) throw new HttpError(400, { error: why });
        agy?.setModel(undefined, nextEffort);
      }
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
    };
    const who = `субагент «${shorten(desc, 40)}»`;

    if (agent === 'codex') {
      return this.spawnCodexChild(root, parentInfo, info, req, desc, prev, who);
    }
    if (agent === 'antigravity') {
      return this.spawnAgyChild(root, parentInfo, info, req, desc, prev, who);
    }
    return this.spawnClaudeChild(root, parentInfo, info, req, desc, prev, !!prev || !!req.resume, who);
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
  ): Promise<{ status: number; body: SubagentStartResponse }> {
    const settingsFile = this.app.settingsFile;
    let choice: AgentChoice | null = null;
    if (req.model) {
      let choices = agentChoices(settingsFile, this.app.models.known());
      let picked = pickChoice(req.model, choices);
      if (Array.isArray(picked)) {
        const list = await this.app.models.get();
        choices = agentChoices(settingsFile, list.models.length ? list.models : null);
        picked = pickChoice(req.model, choices);
        if (Array.isArray(picked) && !list.models.length && isModelValue(req.model)) {
          picked = { id: req.model, name: req.model, kind: 'claude', model: req.model, provider: null, instructions: false };
        }
      }
      if (Array.isArray(picked)) {
        const other = pickChoice(req.model, [...agentProfileChoices(settingsFile, 'codex'), ...agentProfileChoices(settingsFile, 'antigravity')]);
        if (!Array.isArray(other) && other.profile) {
          const a = profileAgent(other.profile);
          throw new HttpError(400, { error: `профиль «${other.name}» создан для ${AGENT_LABEL[a]}, а не для Claude Code → укажи --agent ${a}` });
        }
        throw new HttpError(400, { error: picked[0], details: picked });
      }
      if (picked.problem) throw new HttpError(409, { error: `агент «${picked.name}» не запустить: ${picked.problem}` });
      choice = picked;
    }

    let profile: ModelProfile | null = choice?.profile ?? null;
    if (!choice) {
      const prevProf = prev?.profile ? this.app.providers.findProfile(prev.profile) : null;
      const parentProf = !prev && !req.role ? this.parentProfileOf(parentInfo) : null;
      if (prevProf && profileAgent(prevProf) === 'claude') {
        profile = prevProf;
      } else if (parentProf && profileAgent(parentProf) === 'claude') {
        profile = parentProf;
      } else if (!prev) {
        const defProfileId = readSettings(settingsFile).chat_profile;
        const found = defProfileId ? this.app.providers.findProfile(defProfileId) : null;
        if (found && profileAgent(found) === 'claude') profile = found;
      }
    }
    if (req.effort && (!isThinkLevel(req.effort) || (!isEffortLevel(req.effort) && !profile?.provider))) {
      throw new HttpError(400, { error: `уровень «${profileLevelLabel(req.effort)}» Claude Code не знает → выбери от low до max` });
    }
    const effectiveProfile = profile ? { ...profile, ...(req.effort ? { level: req.effort } : {}) } : null;
    let prof: ProfileEnv | null = null;
    if (effectiveProfile) {
      const envRes = profileEnv(this.app, effectiveProfile, info.session_id);
      if (envRes && 'problem' in envRes) {
        if (choice) throw new HttpError(409, { error: `агент «${choice.name}» не запустить: ${envRes.problem}` });
        profile = null;
      } else {
        prof = envRes;
      }
    }
    if (profile) info.profile = profile.id;

    const extraEnv: Record<string, string> = {};
    if (!effectiveProfile && req.effort && isEffortLevel(req.effort)) {
      extraEnv.CLAUDE_CODE_EFFORT_LEVEL = req.effort;
    }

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
    const args: string[] = resuming ? [...claudeResumeArgs(info.session_id, settings), '--system-prompt-snapshot', 'off'] : ['--session-id', info.session_id, '--settings', settings];
    const modelArg = choice?.model ?? profile?.model;
    if (modelArg) args.push('--model', modelArg);
    const pFile = profile ? profileFile(profilesDir(settingsFile), profile.id) : '';
    const instructions = !!profile && !req.no_prompt && profileUsesBackgroundPrompt(profile) && fs.existsSync(pFile);
    if (instructions) args.push('--append-system-prompt-file', pFile);
    else if (accessLevel === 'read-only') args.push('--append-system-prompt', SUBAGENT_READONLY_WARNING);
    args.push('--permission-mode', permissionMode);
    // T-302: never pass multi-line/long `req.prompt` via argv (Win32 CreateProcess / ConPTY hang); deliver via `sendChat` on `SessionStart`
    // A caller can supply a new working directory. Leave the owner's global trust list alone in safe mode.
    if (permissionMode === 'bypassPermissions') ensureClaudeTrust(info.cwd, process.env, (l) => this.app.log(l));

    const modelName = choice?.name ?? (profile?.name || (modelArg ? modelLabel(modelArg, this.app.models.known() ?? []) : 'Claude Code'));
    const run = this.createRun(info, 'claude', desc, modelName, choice?.name ?? profile?.name, instructions, req.detach === true, accessLevel, fullAccess, req);
    run.pendingPrompt = req.prompt;
    run.startedSeen = false;
    try {
      await spawnPty(this.app, root, info, args, who, prof, true, { extraEnv, silent: true, skipDefaultModel: !!modelArg, readOnly, accessLevel });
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
        instructions,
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
  ): Promise<{ status: number; body: SubagentStartResponse }> {
    const driver = this.app.agents.get('codex');
    if (!driver) throw new HttpError(409, { error: 'Codex не подключён в этой версии QED' });
    if (!process.env.QED_PTY_CMD && !this.app.agents.available('codex')) {
      throw new HttpError(409, { error: launchAgentUnavailable('codex') });
    }
    info.agent = 'codex';
    const settingsFile = this.app.settingsFile;
    let modelLabelText = '';
    let prof: ModelProfile | null = null;
    let inheritedParent = false;
    if (req.model) {
      const profHit = !req.provider ? pickChoice(req.model, agentProfileChoices(settingsFile, 'codex')) : [];
      if (!Array.isArray(profHit) && profHit.profile) {
        if (profHit.problem) throw new HttpError(409, { error: `агент «${profHit.name}» не запустить: ${profHit.problem}` });
        const why = this.app.codexChoiceProblem(profHit.profile.model, profHit.profile.provider ?? null);
        if (why) throw new HttpError(400, { error: why });
        prof = profHit.profile;
        info.profile = prof.id;
        info.codex_model = prof.model;
        if (prof.provider) info.codex_provider = prof.provider;
        modelLabelText = prof.name;
      } else {
        const list = (await this.app.codexModelList()).models;
        const picked = pickCodexModel(req.model, req.provider, list);
        if (Array.isArray(picked)) throw new HttpError(400, { error: picked[0], details: picked });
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
      const parentProf = !req.role ? this.parentProfileOf(parentInfo) : null;
      if (parentProf && profileAgent(parentProf) === 'codex' && !this.app.codexChoiceProblem(parentProf.model, parentProf.provider ?? null)) {
        prof = parentProf;
        inheritedParent = true;
        info.profile = prof.id;
        info.codex_model = prof.model;
        if (prof.provider) info.codex_provider = prof.provider;
        modelLabelText = prof.name;
      } else if (!req.role && subagentProgramOf(parentInfo) === 'codex' && parentInfo.codex_model && !this.app.codexChoiceProblem(parentInfo.codex_model, parentInfo.codex_provider ?? null)) {
        inheritedParent = true;
        info.codex_model = parentInfo.codex_model;
        if (parentInfo.codex_provider) info.codex_provider = parentInfo.codex_provider;
        modelLabelText = parentInfo.codex_model;
      } else {
        const defId = readSettings(settingsFile).codex_profile;
        if (defId) {
          const defProf = readProfiles(settingsFile).find((p) => p.id === defId && profileAgent(p) === 'codex') ?? null;
          if (defProf && !this.app.codexChoiceProblem(defProf.model, defProf.provider ?? null)) {
            prof = defProf;
            info.profile = prof.id;
            info.codex_model = prof.model;
            if (prof.provider) info.codex_provider = prof.provider;
            modelLabelText = prof.name;
          }
        }
      }
    }
    if (req.effort) {
      const e: CodexEffort = profileCodexEffort(req.effort);
      if (!isCodexEffort(e)) throw new HttpError(400, { error: `глубина «${req.effort}» для Codex не подходит` });
      info.codex_effort = e;
    } else if (prof?.level) {
      info.codex_effort = profileCodexEffort(prof.level);
    } else if (prev?.codex_effort) {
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
    const run = this.createRun(info, 'codex', desc, modelLabelText || info.codex_model || 'Codex', modelLabelText || undefined, instructions, req.detach === true, accessLevel, fullAccess, req);
    try {
      const spawned = await driver.spawn(
        this.app,
        root,
        info,
        {
          conversation: prev?.codex_thread,
          gone: () => this.shuttingDown,
          prompt: req.prompt,
          was: info,
          headless: true,
          sandbox,
          ...(readOnly ? { accessLevel } : {}),
          ...(req.no_prompt ? { noPrompt: true } : {}),
        },
        who,
      );
      if (!spawned) this.checkOpen();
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
  ): Promise<{ status: number; body: SubagentStartResponse }> {
    const driver = this.app.agents.get('antigravity');
    if (!driver) throw new HttpError(409, { error: 'Antigravity не подключён в этой версии QED' });
    if (!process.env.QED_PTY_CMD && !this.app.agents.available('antigravity')) {
      throw new HttpError(409, { error: launchAgentUnavailable('antigravity') });
    }
    info.agent = 'antigravity';
    const settingsFile = this.app.settingsFile;
    let modelLabelText = '';
    let pickedEffort: AgyEffort | undefined;
    let prof: ModelProfile | null = null;
    const list = req.model || req.effort ? (await this.app.agyModelList()).models : [];
    if (req.effort !== undefined) {
      if (!isAgyEffort(req.effort)) {
        throw new HttpError(400, { error: `глубина «${req.effort}» для Antigravity не подходит → выбери одну из: ${AGY_EFFORTS.join(', ')}` });
      }
      pickedEffort = req.effort;
    }
    if (req.model) {
      const profHit = !req.provider ? pickChoice(req.model, agentProfileChoices(settingsFile, 'antigravity')) : [];
      if (!Array.isArray(profHit) && profHit.profile) {
        if (profHit.problem) throw new HttpError(409, { error: `агент «${profHit.name}» не запустить: ${profHit.problem}` });
        prof = profHit.profile;
        const prov = prof.provider ?? null;
        const own = list.filter((m) => !m.provider);
        const split = !prov && own.length ? agySplitChoice(prof.model, pickedEffort ?? (isAgyEffort(prof.level) ? prof.level : null), own) : { model: prof.model, effort: pickedEffort ?? (isAgyEffort(prof.level) ? prof.level : null) };
        if (!pickedEffort && split.effort) pickedEffort = split.effort;
        const why = this.app.agyChoiceProblem(split.model ?? prof.model, prov, pickedEffort ?? null);
        if (why) throw new HttpError(400, { error: why });
        info.profile = prof.id;
        info.agy_model = split.model ?? prof.model;
        if (prov) info.agy_provider = prov;
        modelLabelText = prof.name;
      } else {
        const picked = pickAgyModel(req.model, req.provider, list);
        if (Array.isArray(picked)) throw new HttpError(400, { error: picked[0], details: picked });
        if (!pickedEffort && picked.effort) pickedEffort = picked.effort;
        const why = this.app.agyChoiceProblem(picked.model, picked.provider, pickedEffort ?? null);
        if (why) throw new HttpError(400, { error: why });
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
      const parentProf = !req.role ? this.parentProfileOf(parentInfo) : null;
      let inheritedParentModel = false;
      if (parentProf && profileAgent(parentProf) === 'antigravity') {
        const prov = parentProf.provider ?? null;
        const split = !prov ? splitAgyLevel(parentProf.model) : null;
        const modelId = split ? split.base : parentProf.model;
        const eff = pickedEffort ?? (isAgyEffort(parentProf.level) ? parentProf.level : split?.level ?? parentInfo.agy_effort);
        if (!this.app.agyChoiceProblem(modelId, prov, eff ?? null)) {
          prof = parentProf;
          inheritedParentModel = true;
          info.profile = prof.id;
          info.agy_model = modelId;
          if (prov) info.agy_provider = prov;
          if (!pickedEffort && eff) pickedEffort = eff;
          modelLabelText = prof.name;
        }
      } else if (!req.role && subagentProgramOf(parentInfo) === 'antigravity' && parentInfo.agy_model) {
        const prov = parentInfo.agy_provider ?? null;
        const eff = pickedEffort ?? parentInfo.agy_effort;
        if (!this.app.agyChoiceProblem(parentInfo.agy_model, prov, eff ?? null)) {
          inheritedParentModel = true;
          info.agy_model = parentInfo.agy_model;
          if (prov) info.agy_provider = prov;
          if (!pickedEffort && eff) pickedEffort = eff;
          modelLabelText = parentInfo.agy_model;
        }
      }
      if (!prof && !inheritedParentModel) {
        const defId = readSettings(settingsFile).agy_profile;
        if (defId) {
          const defProf = readProfiles(settingsFile).find((p) => p.id === defId && profileAgent(p) === 'antigravity') ?? null;
          if (defProf && !this.app.agyChoiceProblem(defProf.model, defProf.provider ?? null)) {
            prof = defProf;
            info.profile = prof.id;
            info.agy_model = prof.model;
            if (prof.provider) info.agy_provider = prof.provider;
            if (!pickedEffort && isAgyEffort(prof.level)) pickedEffort = prof.level;
            modelLabelText = prof.name;
          }
        }
      }
    }
    if (pickedEffort) {
      const why = !req.model
        ? info.agy_model
          ? this.app.agyChoiceProblem(info.agy_model, info.agy_provider ?? null, pickedEffort)
          : agyChoiceProblem({ model: info.agy_model, effort: pickedEffort }, list.length ? list : null)
        : null;
      if (why) throw new HttpError(400, { error: why });
      info.agy_effort = pickedEffort;
    } else if (prev?.agy_effort) {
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
    );
    try {
      const spawned = await driver.spawn(
        this.app,
        root,
        info,
        {
          conversation: prev?.agy_session,
          gone: () => this.shuttingDown,
          prompt: req.prompt,
          was: info,
          headless: true,
          sandbox,
          ...(readOnly ? { accessLevel } : {}),
          ...(req.no_prompt ? { noPrompt: true } : {}),
        },
        who,
      );
      if (!spawned) this.checkOpen();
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
    const resumeReq: CreateSubagentRequest = {
      parent_session: ownerParent,
      prompt: text,
      resume: sid,
      detach: true,
      wake_policy: curRun?.wakePolicy,
      ...(accessLevel !== 'full' ? { mode: accessLevel } : {}),
    };

    if (curInfo && this.app.pty.isLive(sid)) {
      const desc = curInfo.subagent_desc || curRun?.description || defaultDesc(text);
      await this.continueLive(curInfo, subagentProgramOf(curInfo), resumeReq, desc);
      return { outcome: 'continued', wait: this.waitPayload(this.runs.get(sid)!) };
    }

    const existing = curInfo ?? this.historicalSession(sid);
    const parentInfo = this.app.sessions.get(ownerParent);
    if (!parentInfo || !existing || !this.canResumeFinishedChild(sid, existing, curRun)) {
      const wait = curRun ? this.waitPayload(curRun) : this.statusOrPersisted(sid, ownerParent);
      return { outcome: 'finished', wait };
    }
    if (this.activeCount(ownerParent) >= SUBAGENT_PER_PARENT_MAX) {
      throw new HttpError(409, { error: `у этой сессии уже работает ${SUBAGENT_PER_PARENT_MAX} субагентов → дождись окончания одного из них` });
    }
    this.trimIdleChildren(ownerParent);
    const depth = Math.min(SUBAGENT_DEPTH_MAX, existing.subagent_depth ?? (parentInfo.subagent_depth ?? 0) + 1);
    const desc = existing.subagent_desc || curRun?.description || defaultDesc(text);
    await this.spawnChild(parentInfo, depth, subagentProgramOf(existing), resumeReq, desc, existing);
    return { outcome: 'continued', wait: this.waitPayload(this.runs.get(sid)!) };
  }

  private canResumeFinishedChild(sid: string, existing: SessionInfo, run: SubagentRun | undefined): boolean {
    if (!existing.cwd || !fs.existsSync(existing.cwd)) return false;
    const agent = subagentProgramOf(existing);
    if (agent === 'codex') return Boolean(existing.codex_thread || run?.persistedCodexThread);
    if (agent === 'antigravity') return Boolean(existing.agy_session || run?.persistedAgySession);
    if (isIdleAsleep(existing)) return true;
    const saved = this.store.getChild(sid);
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
    const run: SubagentRun = {
      id: info.session_id,
      parent: info.parent_session!,
      agent,
      description,
      requestId: req?.request_id,
      modelLabel: modelLabelText,
      choiceName,
      instructions,
      ...(req?.no_prompt ? { noPrompt: true } : {}),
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
      turnItemFloor: 0,
      waiters: new Set(),
      startedSeen: agent !== 'claude',
      stopSeq: 0,
      ...(carriedToolUse ? { toolUse: carriedToolUse } : {}),
      toolUses: carriedToolUses,
      ...(role ? { role } : {}),
      pendingSteers: 0,
      queuedSteers: [],
    };
    this.runs.set(info.session_id, run);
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

  /** Keeps idle live child processes bounded per parent: stops the oldest finished child PTY once > `SUBAGENT_PER_PARENT_MAX` idle children stay alive. */
  private trimIdleChildren(parentId: string): void {
    const idle: SubagentRun[] = [];
    for (const r of this.runs.values()) {
      if (r.parent === parentId && !isActiveSubagentStatus(this.branch(r).status) && this.app.pty.isLive(r.id)) idle.push(r);
    }
    if (idle.length <= SUBAGENT_PER_PARENT_MAX) return;
    idle.sort((a, b) => (a.endedMs ?? a.startedMs) - (b.endedMs ?? b.startedMs));
    while (idle.length > SUBAGENT_PER_PARENT_MAX) {
      const oldest = idle.shift()!;
      this.app.pty.kill(oldest.id);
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
      // P0-2: ALWAYS release `deliveringParents` BEFORE scheduling a retry or checking for newer events!
      this.deliveringParents.delete(owner);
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
    if (steps === run.steps && last === run.last && (!model || model === run.modelLabel)) return;
    run.steps = steps;
    if (last !== undefined) run.last = last;
    if (model && (!run.modelLabel || run.modelLabel === 'Claude Code' || run.modelLabel === 'Codex' || run.modelLabel === 'Antigravity')) {
      run.modelLabel = model;
    }
    this.syncParent(run);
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
    if (s?.codex_thread) run.persistedCodexThread = s.codex_thread;
    if (s?.agy_session) run.persistedAgySession = s.agy_session;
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
      ...(s?.codex_thread ? { codex_thread: s.codex_thread } : {}),
      ...(s?.agy_session ? { agy_session: s.agy_session } : {}),
      ...(s?.profile ? { profile: s.profile } : {}),
      ...(s?.codex_model ? { codex_model: s.codex_model } : {}),
      ...(s?.codex_effort ? { codex_effort: s.codex_effort } : {}),
      ...(s?.codex_provider ? { codex_provider: s.codex_provider } : {}),
      ...(s?.agy_model ? { agy_model: s.agy_model } : {}),
      ...(s?.agy_effort ? { agy_effort: s.agy_effort } : {}),
      ...(s?.agy_provider ? { agy_provider: s.agy_provider } : {}),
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
    };
  }
}
