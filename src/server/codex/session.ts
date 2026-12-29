/**
 * The server's side of a board's session on Codex (T-229, the design: SPEC §«Сессии, обработчики, живое состояние»
 * «Сессия на Codex»). The pty runs `qed codex-host` (host.ts): the session's own `codex app-server` on a local WebSocket
 * and Codex's terminal attached to it. Here the server connects to the same app-server (rpc.ts) and
 * - starts the conversation (`thread/start`) or takes up the one the session goes on with (`thread/resume`), and names
 *   it to the host (the thread file): the terminal opens on it;
 * - sends the person's messages (`turn/start`; while a turn runs — `turn/steer`, Codex takes it into that turn), Esc
 *   (`turn/interrupt`), rewinds (`thread/revert`), compaction, another model or level for the next turns;
 * - feeds the chat (`CodexChat`, codex/chat.ts) with every notification of the thread and of its subagents' threads;
 * - runs QED's hooks itself (hooks.ts) on the events, puts their context into the thread as a developer message the
 *   model reads and the chat does not show (`thread/inject_items`, checked live 18.11), and a block of the Stop as such a
 *   message followed by a turn without input (the model goes on, no message of the person appears; checked live);
 * - answers the app-server's own requests: a question of the model (`item/tool/requestUserInput`) waits in the chat
 *   for the board. Extra access is declined unless full access is explicitly enabled;
 * - sleeps at Codex's limit (T-232): while the gate of Codex's limit holds (`CodexApp.sleepHold`), no turn starts — a
 *   message of the person waits as a queued row, a Stop's going on waits — and a turn that failed on the limit goes on by
 *   itself once the limit is back (a developer note and a turn without input). The turn under way is not stopped: Esc
 *   would cut it on a half-done step, and Codex ends it on the limit itself.
 * The session's id stays QED's own (the pty, the card, `.qed/sessions/<id>.json`); the thread is its attribute
 * (`SessionInfo.codex_thread`).
 */
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChatQuestion, ChatQuestionItem, ChatUserItem, CodexEffort, HookEvent, OptionalSkillName, SessionInfo, SessionPermission, SubagentAccessLevel } from '../../shared/api.js';
import { PERMISSION_HOOK_TIMEOUT_S, QED_MCP_CHILD_TOOLS, QED_MCP_SERVER_NAME, isCodexEffort, isOptionalSkill, narrowSubagentAccess, qedMcpUrl } from '../../shared/api.js';
import { codexHome } from '../../shared/journal.js';
import { shorten } from '../../shared/labels.js';
import { parseCodexQuestionReplyText } from '../../shared/quick-reply.js';
import { LIMITS, nowIso } from '../../shared/schema.js';
import { PACKAGE_ROOT } from '../../shared/self.js';
import { qedHome } from '../../shared/settings.js';
import { qedProviderOf } from '../providers/codex.js';
import { writeFileAtomic } from '../../shared/store.js';
import type { DriverSendOptions, SystemWakeResult } from '../agent/driver.js';
import { ChatRefusal } from '../chat/asks.js';
import { SEND_NOT_LIVE } from '../chat/input.js';
import { relPath } from '../chat/parse.js';
import { extractAttachedFiles, hasAttachedFiles } from '../chat/uploads.js';
import { REWIND_GONE } from '../chat/rewind.js';
import { CODEX_CHAT_UNNAMED, codexThreadName, shownCodexTitle } from '../chats.js';
import { isLiveState } from '../graph.js';
import {
  approvalClosedMessage,
  approvalDedupeKey,
  approvalItemId,
  approvalOutcomeLog,
  approvalThreadId,
  approvalTurnId,
  approvalWireResponse,
  buildApprovalView,
  checkCodexApprovalHomeGuard,
  classifyCodexReadOnlyApproval,
  extractFileChangesFromItem,
  hasAcceptDecision,
  isCodexApprovalMethod,
  sanitizeGrantedPermissions,
  type CachedFileChange,
  type CodexApprovalMethod,
  type CodexApprovalOutcome,
} from './approvals.js';
import { checkCodexFileChanges, type HomeGuardContext } from '../../shared/homeguard.js';
import { sortTurnsChronologically, type CodexChat, type CodexHistory, type CodexRewindPlan, type CodexThreadSource, type ReloadExpectation } from './chat.js';
import { hookPayload, type HookOutput, type HookRun } from './hooks.js';
import { readHostAck } from './host.js';
import {
  approvalPolicyOf,
  liveThreadExceedsSandbox,
  narrowSandbox,
  parseSessionFlagsPolicy,
  reconcileLiveServerSandbox,
  sandboxPolicyOf,
  type CodexSandbox,
} from './policy.js';
import {
  RolloutCutStateError,
  applyRolloutCut,
  hasPerPromptDeveloperBeforeTurn,
  hasSignificantTailInTurn,
  loadRolloutChain,
  planRolloutCut,
  readThreadRolloutPath,
  replaceFileAtomic,
  rolloutToHistory,
  stripWinExtended,
  type AppliedRolloutCut,
  type RolloutChain,
  type RolloutCutPlan,
  type RolloutCutState,
} from './rolloutcut.js';
import { CodexRpc, CodexRpcError, type ServerRequest } from './rpc.js';
import { changesAfterCut, changesFrom, fileHash, itemChanges, planRestore, readFile, writeRestore, type FileChange, type Restored } from './undo.js';

/** The app-server answers `readyz` within this after the pty started (a cold start reads plugins and MCP config). */
export const READY_WAIT_MS = 60_000;
const READY_POLL_MS = 200;
/** A subagent ended while the main thread waits: this long for Codex to start a turn of its own on it, then the state is told again. */
const AGENT_SETTLE_MS = 2_000;
/**
 * A new thread reaches Codex's disk with its first item, and its terminal's `resume` of one with none fails («no
 * rollout found for thread id», 0.170 — the terminal exits and the session with it; seen 18.11 when the SessionStart
 * hook ran longer than the terminal's start). So the host is named a new thread only after the hook's context is in
 * it, and a hook with nothing to say puts this line in.
 */
export const OPENED_NOTE = 'QED: разговор открыт с доски.';
/** Pages of the history: Codex gives at most this many per call. */
const HISTORY_PAGE = 200;
/** The model reads it before the turn that goes on after a turn failed on Codex's limit (T-232). */
export const LIMIT_BACK_NOTE = 'QED: лимит Codex снова есть. Прошлый ход прервался на лимите — продолжи работу с того места, где остановился.';
/** The id of the chat's row of a message held at Codex's limit. */
const WAIT_ROW_PREFIX = 'codex-wait:';
/** Files kept as Codex's edits left them (`seen`): more — the oldest go (their rewind checks the diffs alone). */
const SEEN_MAX = 5_000;
/** The files a note of a rewind names; more — «и ещё N». */
const KEPT_NAMED = 5;
/** Settled approval records kept for redelivery dedupe and accurate HTTP 409 reasons (T-348). */
const SETTLED_APPROVALS_MAX = 500;
/** Pending file-change items cached for `item/fileChange/requestApproval` display (T-348). */
const FILE_CHANGES_CACHE_MAX = 200;
/** Default wait limit for an interactive Codex approval request on the board. */
const DEFAULT_APPROVAL_TIMEOUT_MS = PERMISSION_HOOK_TIMEOUT_S * 1_000;

/** QED's skills in the package the server runs (`skills/<name>/SKILL.md`): Codex reads the same files Claude Code gets installed. */
export function qedSkillsDir(): string {
  return path.join(PACKAGE_ROOT, 'skills');
}

/** Managed staging folder under `~/.qed/codex-skills` used when optional built-in skills are disabled (T-351). */
export function codexSkillsStageDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(qedHome(env), 'codex-skills');
}

function copyTreeIfChanged(srcDir: string, dstDir: string): void {
  const keep = new Set<string>();
  const walk = (src: string, dst: string) => {
    fs.mkdirSync(dst, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      const from = path.join(src, entry.name);
      const to = path.join(dst, entry.name);
      keep.add(to);
      if (entry.isDirectory()) {
        walk(from, to);
      } else if (entry.isFile()) {
        const data = fs.readFileSync(from);
        let same = false;
        try {
          same = fs.readFileSync(to).equals(data);
        } catch {
          same = false;
        }
        if (!same) {
          const tmp = `${to}.${process.pid}.${Date.now()}.tmp`;
          fs.writeFileSync(tmp, data);
          try {
            fs.renameSync(tmp, to);
          } catch {
            fs.copyFileSync(tmp, to);
            fs.rmSync(tmp, { force: true });
          }
        }
      }
    }
  };
  walk(srcDir, dstDir);
  const prune = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (!keep.has(full)) fs.rmSync(full, { recursive: true, force: true });
      else if (entry.isDirectory()) prune(full);
    }
  };
  prune(dstDir);
}

/**
 * Extra skill roots passed to Codex `skills/extraRoots/set` (T-351):
 * - when all built-in skills are enabled, passes `<PACKAGE_ROOT>/skills` directly;
 * - when any optional skill is disabled, syncs only the enabled skills into a dedicated staging directory
 *   (`<QED_HOME>/codex-skills`) without deleting anything in `skills/`, and returns `[stageDir]`.
 */
export function codexSkillRoots(
  disabledSkills: readonly OptionalSkillName[] = [],
  opts: { skillsSource?: string; stageDir?: string; env?: NodeJS.ProcessEnv } = {},
): string[] {
  const srcRoot = opts.skillsSource ?? qedSkillsDir();
  const disabled = new Set<string>(disabledSkills.filter(isOptionalSkill));
  if (!disabled.size) return [srcRoot];

  const stageDir = opts.stageDir ?? codexSkillsStageDir(opts.env);
  fs.mkdirSync(stageDir, { recursive: true });
  const enabled = new Set<string>();
  let names: string[] = [];
  try {
    names = fs.readdirSync(srcRoot);
  } catch {
    return [srcRoot];
  }
  for (const name of names) {
    if (disabled.has(name)) continue;
    const dir = path.join(srcRoot, name);
    try {
      if (fs.statSync(dir).isDirectory() && fs.existsSync(path.join(dir, 'SKILL.md'))) {
        enabled.add(name);
        copyTreeIfChanged(dir, path.join(stageDir, name));
      }
    } catch {
      /* unreadable entry */
    }
  }
  try {
    for (const existing of fs.readdirSync(stageDir)) {
      if (!enabled.has(existing)) fs.rmSync(path.join(stageDir, existing), { recursive: true, force: true });
    }
  } catch {
    /* cleaned up on next sync */
  }
  return [stageDir];
}

/** Where the server and the host of a session meet: the spec and the thread file (temp dir, per session). */
export function codexHostDir(): string {
  return path.join(os.tmpdir(), 'qed-codex');
}

export function hostFiles(id: string): { spec: string; thread: string; ack: string; rewind: string; catalog: string; log: string } {
  const dir = codexHostDir();
  return {
    spec: path.join(dir, `${id}.spec.json`),
    thread: path.join(dir, `${id}.thread.json`),
    ack: path.join(dir, `${id}.host.json`),
    rewind: path.join(dir, `${id}.rewind.json`),
    catalog: path.join(dir, `${id}.catalog.json`),
    log: path.join(dir, `${id}.log`),
  };
}

interface RewindRecoveryFileEntry {
  path: string;
  wasBase64: string | null;
  wroteHash: string | null;
}

interface RewindRecoveryRecord {
  id: string;
  thread: string;
  cwd: string;
  home: string;
  phase: 'files' | 'cut' | 'unknown';
  originalRollout: string | null;
  cutRollout: string | null;
  files: RewindRecoveryFileEntry[];
}

function sameFsPath(a: string, b: string): boolean {
  const pa = path.resolve(stripWinExtended(a));
  const pb = path.resolve(stripWinExtended(b));
  return process.platform === 'win32' ? pa.toLowerCase() === pb.toLowerCase() : pa === pb;
}

/**
 * Recovers an interrupted file-rewind journal left on disk if QED crashed between `writeRestore` and rollout cut
 * completion (КР3). Must run in `CodexSessions.rejoin()` BEFORE `clearStaleReload()` releases `codex-host`.
 */
export async function recoverInterruptedRewind(id: string, log?: (line: string) => void): Promise<void> {
  const file = hostFiles(id).rewind;
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return;
  }
  let rec: RewindRecoveryRecord;
  try {
    const raw = JSON.parse(text) as Partial<RewindRecoveryRecord>;
    if (
      !raw ||
      typeof raw.thread !== 'string' ||
      !Array.isArray(raw.files) ||
      (raw.phase !== 'files' && raw.phase !== 'cut' && raw.phase !== 'unknown')
    ) {
      fs.rmSync(file, { force: true });
      return;
    }
    rec = {
      id: typeof raw.id === 'string' ? raw.id : id,
      thread: raw.thread,
      cwd: typeof raw.cwd === 'string' ? raw.cwd : process.cwd(),
      home: typeof raw.home === 'string' && raw.home ? raw.home : codexHome(),
      phase: raw.phase,
      originalRollout: typeof raw.originalRollout === 'string' ? raw.originalRollout : null,
      cutRollout: typeof raw.cutRollout === 'string' ? raw.cutRollout : null,
      files: raw.files.filter(
        (e): e is RewindRecoveryFileEntry =>
          !!e &&
          typeof e === 'object' &&
          typeof e.path === 'string' &&
          (typeof e.wroteHash === 'string' || e.wroteHash === null) &&
          (typeof e.wasBase64 === 'string' || e.wasBase64 === null),
      ),
    };
  } catch {
    fs.rmSync(file, { force: true });
    return;
  }

  if (rec.phase === 'unknown') {
    log?.(`сессия ${id}: прошлый откат Codex закончился с неопределённым состоянием — файлы и журнал восстановления оставлены для ручной сверки`);
    return;
  }

  let shouldRestoreFiles = false;
  if (rec.phase === 'cut') {
    if (rec.cutRollout) {
      const active = readThreadRolloutPath(rec.home, rec.thread);
      if (active && sameFsPath(active, rec.cutRollout)) {
        // Cut committed and SQLite points to the new branch: files and history are consistent!
        fs.rmSync(file, { force: true });
        return;
      }
      if (active && rec.originalRollout && sameFsPath(active, rec.originalRollout)) {
        // Cut was reverted before QED crashed: files must be restored to match originalRollout.
        shouldRestoreFiles = true;
      } else {
        log?.(`сессия ${id}: при восстановлении после прерванного отката не удалось проверить активную ветку Codex — файлы оставлены как есть`);
        return;
      }
    } else {
      // Legacy in-place cut or `thread/revert` committed: files match the cut.
      fs.rmSync(file, { force: true });
      return;
    }
  } else {
    // phase === 'files': cut had not committed yet (unless SQLite already moved to another branch)
    const active = rec.originalRollout ? readThreadRolloutPath(rec.home, rec.thread) : null;
    if (rec.originalRollout && active && !sameFsPath(active, rec.originalRollout)) {
      fs.rmSync(file, { force: true });
      return;
    }
    shouldRestoreFiles = true;
  }

  if (!shouldRestoreFiles) {
    fs.rmSync(file, { force: true });
    return;
  }

  let ioErrors = 0;
  const restoredPaths: string[] = [];
  const skippedPaths: string[] = [];
  for (let i = rec.files.length - 1; i >= 0; i--) {
    const entry = rec.files[i];
    try {
      let curBytes: Buffer | null;
      try {
        curBytes = await fs.promises.readFile(entry.path);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') curBytes = null;
        else throw e;
      }
      if (fileHash(curBytes) !== entry.wroteHash) {
        skippedPaths.push(relPath(entry.path, rec.cwd));
        continue;
      }
      if (entry.wasBase64 === null) {
        await fs.promises.rm(entry.path, { force: true });
      } else {
        await replaceFileAtomic(entry.path, Buffer.from(entry.wasBase64, 'base64'));
      }
      restoredPaths.push(relPath(entry.path, rec.cwd));
    } catch (e) {
      ioErrors++;
      log?.(`сессия ${id}: при восстановлении после прерванного отката файл ${relPath(entry.path, rec.cwd)} не возвращён: ${(e as Error).message}`);
    }
  }
  if (restoredPaths.length || skippedPaths.length) {
    log?.(
      `сессия ${id}: восстановление после прерванного отката Codex — возвращены: ${restoredPaths.join(', ') || 'нет'}${skippedPaths.length ? `; изменены человеком: ${skippedPaths.join(', ')}` : ''}`,
    );
  }
  if (ioErrors === 0) {
    try {
      fs.rmSync(file, { force: true });
    } catch {
      /* ignore */
    }
  }
}

/** What a thread is started or taken up with (`thread/start`, `thread/resume`). */
export interface ThreadParams {
  cwd: string;
  model?: string;
  /** Codex's id of the QED provider the thread runs on (T-231, `qed-<id>`); absent — Codex's own */
  modelProvider?: string;
  developerInstructions?: string;
  sandbox?: 'danger-full-access' | 'workspace-write' | 'read-only';
  config?: Record<string, unknown>;
}

export interface CodexTurnOutcome {
  status: 'completed' | 'interrupted' | 'failed';
  answer: string;
  error?: string;
}

/** What the session needs of the App (implemented by app.ts). */
export interface CodexApp {
  log(line: string): void;
  version: string;
  info(id: string): SessionInfo | undefined;
  /** the session changed: its file and the boards */
  changed(info: SessionInfo): void;
  /** the env of the session's `qed hook` runs */
  hookEnv(info: SessionInfo): NodeJS.ProcessEnv;
  /** the pty of the session still runs */
  live(id: string): boolean;
  /** a chat opened with no message: its first SessionStart leaves it waiting (App.markIdleChat) */
  markIdle(id: string): void;
  runHook: HookRun;
  /** what a thread of the session starts with now: its folder, model, style (launch.ts `threadParams`) */
  threadParams(info: SessionInfo): ThreadParams;
  /** extra skill roots for `skills/extraRoots/set` (T-351: filters disabled optional skills); omitted — `[qedSkillsDir()]` */
  skillRoots?(): string[];
  /** per-session `model_catalog_json` path for a QED provider thread (T-323); undefined — built-in Codex models or no known window */
  providerCatalog?(info: SessionInfo): string | undefined;
  /**
   * The sleep at Codex's limit (T-232, app.ts): asleep — the session's turn waits, `respond` is called once they wake
   * (the board says «спит до сброса лимита» on the session meanwhile); awake — null, `respond` is never called.
   */
  sleepHold?(id: string, respond: () => void): { drop(): void } | null;
  /** a turn of the main thread failed on Codex's limit: its numbers are read past the cache; resolves once they are */
  limitHit?(): Promise<void>;
  /** `account/rateLimits/updated` of the session's app-server: Codex's numbers after a model answer */
  limitsUpdated?(params: unknown, accountId?: string): void;
  /** Env overlay (`CODEX_HOME`) for a Codex account id when reading history of ended sessions (T-418) */
  accountEnv?(accountId?: string): NodeJS.ProcessEnv;
  /** main turn finished (T-274): lets live subagent waiters collect the final answer or interruption */
  onTurnEnded?(id: string, outcome: CodexTurnOutcome): void;
  /** User submitted a message directly in Codex's native terminal (T-390). */
  onTerminalUserInput?(id: string): void;
  /** Server HTTP port for verifying QED's built-in child MCP bridge URL in read-only mode (T-391). */
  port?(): number;
  /** Parent session became idle and eligible to receive queued subagent mailbox wake events (T-391). */
  onParentIdleForWake?(id: string): void;
  /** Hidden system wake turn started on this session (T-391: never treat as human action). */
  onSystemWakeStarted?(id: string): void;
  /** current maximum sandbox allowed for this session by owner settings & read-only status (T-348) */
  policyCeiling?(info: SessionInfo): CodexSandbox;
  /** T-393: three-level subagent access level (`full`, `read-only`, `sandbox`) */
  accessLevel?(info: SessionInfo): SubagentAccessLevel;
  /** T-393: true when owner policy is `full` so Level 2 (`read-only`) may auto-approve safe analysis commands */
  canAutoAllowReadOnly?(info: SessionInfo): boolean;
  /** notified whenever the session's trusted sandbox changes or tightens so PtyMeta stays in sync (T-348) */
  onPolicyChanged?(id: string, sandbox: CodexSandbox): void;
  /** extra writable roots granted in `workspace-write` sandbox mode (e.g. `artifactsDir`, T-376) */
  writableRoots?(info: SessionInfo): string[];
  /** active home-root/OS-system write guard context for approval filtering & full-mode watchdog; null when disabled (T-376) */
  homeGuard?(cwd?: string): HomeGuardContext | null;
  /** override interactive approval wait limit, ms (tests) */
  approvalTimeoutMs?: number;
}

export interface CodexSessionOptions {
  /** trusted initial sandbox mode (from spawn or verified PtyMeta on adopt; never from untrusted disk files) */
  sandbox?: CodexSandbox;
  /** T-393: trusted three-level subagent access level (`full`, `read-only`, `sandbox`) */
  accessLevel?: SubagentAccessLevel;
  /** override interactive approval wait limit, ms (tests) */
  approvalTimeoutMs?: number;
}

interface HeldQuestion {
  req: ServerRequest;
  /** the card in the chat: without `ask` once the person sent it to the terminal */
  item: ChatQuestionItem;
  /** Codex's ids of the questions, by the question's text */
  ids: Map<string, string>;
}

interface HeldPermission {
  ask: string;
  key: string;
  method: CodexApprovalMethod;
  req: ServerRequest;
  reqIds: Set<number | string>;
  threadId: string | null;
  turnId: string | null;
  itemId: string | null;
  view: SessionPermission;
  timer: ReturnType<typeof setTimeout> | null;
}

interface SettledApproval {
  outcome: CodexApprovalOutcome;
  reqIds: Set<number | string>;
  confirmed: boolean;
}

/** A turn's end as `qed hook stop` gets it. */
interface TurnEnd {
  id: string;
  status: string;
  error?: { message?: string; codexErrorInfo?: unknown } | null;
}

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

const seenKey = (item: string, file: string) => `${item}\n${process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file)}`;

/** The chat's note of a rewind's files that stayed: changed since Codex's edit (T-233). */
export function keptNote(kept: readonly string[]): string {
  const named = kept.slice(0, KEPT_NAMED).join(', ');
  const more = kept.length > KEPT_NAMED ? ` и ещё ${kept.length - KEPT_NAMED}` : '';
  return kept.length === 1
    ? `Файл ${named} не вернулся: его меняли после правки Codex — остался как есть`
    : `Файлы ${named}${more} не вернулись: их меняли после правок Codex — остались как есть`;
}

/** Attaches `model_catalog_json` to `params.config` for provider threads when not already set (T-323). */
function withCatalog(params: ThreadParams, catalog: string | undefined): ThreadParams {
  if (!catalog || params.config?.model_catalog_json) return params;
  return { ...params, config: { ...(params.config ?? {}), model_catalog_json: catalog } };
}

/** Strips `model_catalog_json` from `thread/start` / `thread/resume` params for graceful fallback if Codex rejects the catalog. */
function withoutCatalog(payload: Record<string, unknown>): Record<string, unknown> | null {
  const cfg = obj(payload.config);
  if (!('model_catalog_json' in cfg)) return null;
  const rest = { ...cfg };
  delete rest.model_catalog_json;
  return { ...payload, config: rest };
}

function isCatalogError(e: unknown): boolean {
  return e instanceof Error && /model_catalog_json/i.test(e.message);
}

/** `thread/start` / `thread/resume` params of a session: full sessions run without approvals; read-only asks QED to filter commands (T-306). */
export function threadStartParams(params: ThreadParams): Record<string, unknown> {
  const sandbox: CodexSandbox = params.sandbox ?? 'workspace-write';
  return {
    cwd: params.cwd,
    approvalPolicy: approvalPolicyOf(sandbox),
    sandbox,
    ...(params.model ? { model: params.model } : {}),
    // Codex keeps a thread on its provider: a resume names the same one (another is refused, 0.170)
    ...(params.modelProvider ? { modelProvider: params.modelProvider } : {}),
    ...(params.developerInstructions ? { developerInstructions: params.developerInstructions } : {}),
    ...(params.config ? { config: params.config } : {}),
  };
}

/** A developer message of the thread: the model reads it, the chat and Codex's terminal show nothing of it. */
export function developerItem(text: string): Record<string, unknown> {
  return { type: 'message', role: 'developer', content: [{ type: 'input_text', text }] };
}

/** A turn's error → `error` of StopFailure as Claude Code names it: the limit of the plan is `rate_limit` (T-100). */
export function failureKind(err: TurnEnd['error']): string {
  const info = err?.codexErrorInfo;
  const key = typeof info === 'string' ? info : info && typeof info === 'object' ? Object.keys(info)[0] : '';
  if (key === 'usageLimitExceeded' || key === 'rateLimitExceeded') return 'rate_limit';
  if (key === 'unauthorized') return 'authentication_failed';
  if (key === 'serverOverloaded' || key === 'internalServerError') return 'server_error';
  return 'unknown';
}

/**
 * The person's message → the input of a turn: a skill named by «/name …» or «$name …» (one Codex knows) goes as a
 * skill part with its text (as Codex's own terminal sends it), pictures as local images.
 */
export function turnInput(text: string, images: readonly string[], skills: ReadonlyMap<string, string>): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  const m = /^[/$]([A-Za-z0-9][\w:.-]*)(\s[\s\S]*)?$/.exec(text.trim());
  const skill = m ? skills.get(m[1]) : undefined;
  if (m && skill) {
    out.push({ type: 'skill', name: m[1], path: skill });
    out.push({ type: 'text', text: `$${m[1]}${m[2] ?? ''}`, text_elements: [] });
  } else if (text) out.push({ type: 'text', text, text_elements: [] });
  for (const p of images) out.push({ type: 'localImage', path: p });
  return out;
}

/** A request to some app-server: the session's WebSocket, or the server's short-lived one over stdio (an ended session). */
export type CodexRequest = (method: string, params: unknown) => Promise<unknown>;

/**
 * The history of a thread as an app-server keeps it on disk — readable from any app-server, the thread need not be
 * loaded (checked live 18.11): its turns (Codex lists the newest first — sorted here oldest first) and its items.
 */
export async function readHistory(request: CodexRequest, threadId: string): Promise<CodexHistory> {
  try {
    return await readPages(request, threadId);
  } catch (e) {
    // a thread just started has no history yet: «not materialized yet … unavailable before first user message» (0.170)
    if (/not materialized|before first user message/i.test((e as Error).message)) return { turns: [], items: [] };
    throw e;
  }
}

/**
 * Reads thread history via app-server RPC, falling back to parsing the local rollout file ONLY when `thread/items/list`
 * is unsupported for a genuine legacy (non-paginated) rollout (ВР2).
 */
export async function readHistoryWithLegacyFallback(
  request: CodexRequest,
  threadId: string,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<CodexHistory> {
  try {
    return await readHistory(request, threadId);
  } catch (e) {
    if (/only supports paginated|not supported/i.test((e as Error).message)) {
      const home = codexHome(env);
      const file = readThreadRolloutPath(home, threadId);
      if (file && fs.existsSync(file)) {
        const chain = loadRolloutChain(file, home);
        if (!chain.paginated) return rolloutToHistory(chain, cwd);
      }
    }
    throw e;
  }
}

async function readPages(request: CodexRequest, threadId: string): Promise<CodexHistory> {
  const turns: CodexHistory['turns'] = [];
  let cursor: string | null = null;
  do {
    const r = obj(await request('thread/turns/list', { threadId, limit: HISTORY_PAGE, ...(cursor ? { cursor } : {}) }));
    for (const t of Array.isArray(r.data) ? r.data : []) {
      const o = obj(t);
      if (typeof o.id === 'string') turns.push({ id: o.id, status: String(o.status ?? ''), error: (o.error as CodexHistory['turns'][number]['error']) ?? null, startedAt: typeof o.startedAt === 'number' ? o.startedAt : null, completedAt: typeof o.completedAt === 'number' ? o.completedAt : null });
    }
    cursor = typeof r.nextCursor === 'string' && r.nextCursor ? r.nextCursor : null;
  } while (cursor);
  const items: CodexHistory['items'] = [];
  cursor = null;
  do {
    const r = obj(await request('thread/items/list', { threadId, limit: HISTORY_PAGE, ...(cursor ? { cursor } : {}) }));
    for (const e of Array.isArray(r.data) ? r.data : []) {
      const o = obj(e);
      if (typeof o.turnId === 'string' && o.item) items.push({ turnId: o.turnId, item: o.item });
    }
    cursor = typeof r.nextCursor === 'string' && r.nextCursor ? r.nextCursor : null;
  } while (cursor);
  // ВР9: `thread/turns/list` is newest-first; tie-break equal `startedAt` using chronological `items` order + reverse.
  return { turns: sortTurnsChronologically(turns, items, true), items };
}

type CutState = RolloutCutState;

class RewindCutError extends Error {
  constructor(
    message: string,
    readonly cutState: CutState,
    readonly httpStatus?: 400 | 404 | 409,
  ) {
    super(message);
  }
}

/** Low-level host I/O operations for `reloadWithCut` — replaceable in tests without bypassing reload/rollback logic (K3). */
export interface CodexHostReloadOps {
  writeSignal?: (file: string, content: string) => void;
  writeRecovery?: (file: string, content: string) => void;
  waitAck?: (ackFile: string, field: 'stopped' | 'server', nonce: string, timeoutMs: number) => Promise<{ ok: boolean; error?: string }>;
  waitReady?: (timeoutMs: number) => Promise<boolean>;
  connect?: () => Promise<void>;
  /** Heartbeat interval for refreshing `reload.ts` during long cut/resume phases (default 5 s, КР4). */
  heartbeatMs?: number;
}

export class CodexSession {
  readonly id: string;
  readonly port: number;
  rpc: CodexRpc | null = null;
  thread: string | null = null;
  /** developer notes requested before `thread/start` finished (e.g., profile switch during startup, T-321) */
  private readonly pendingRestyles: string[] = [];
  private chatRef: CodexChat | null = null;
  /** notifications that came before the chat was opened: given to it once it is */
  private early: Array<[string, unknown]> = [];
  /** the main thread's turn under way */
  private active: string | null = null;
  /** turns QED started (a message of the chat, a stop's going on): their prompt hook ran before */
  private readonly ours = new Set<string>();
  /** turns that go on after a Stop's block: their Stop never blocks again (`stop_hook_active`) */
  private readonly goingOn = new Set<string>();
  /** turns started by a hidden QED system wake (subagent mailbox delivery): never set `stop_hook_active` (T-391) */
  private readonly systemWakes = new Set<string>();
  /** completed turn IDs on the current thread so an early `turn/completed` before `turn/start` resolves cannot leave stale `active` (P1-12) */
  private readonly completedTurns = new Set<string>();
  /** `${thread}:${sha256}` digests already injected via `thread/inject_items` so retries never double-inject (P1-11) */
  private readonly injectedWakeDigests = new Set<string>();
  /** true once `turn/start` rejected `toolOutput` on this app-server (falls back to strict `thread/inject_items` + `startTurn([])`, T-391) */
  private toolOutputUnsupported = false;
  /** human `send()` calls currently queued or in flight: gives human input strict priority over system wakes (T-391) */
  private pendingSends = 0;
  /** true when a hidden system wake deferred into `sleepWait` so `woke()` re-notifies the mailbox coordinator (T-391) */
  private parkedSystemWake = false;
  /** our messages' ids (`clientUserMessageId`): a message with another id was typed in Codex's terminal */
  private readonly sent = new Set<string>();
  private readonly held = new Map<string, HeldQuestion>();
  private readonly heldPerms = new Map<string, HeldPermission>();
  private readonly heldPermByKey = new Map<string, HeldPermission>();
  private readonly settledApprovals = new Map<string, SettledApproval>();
  private readonly closedAsks = new Map<string, CodexApprovalOutcome>();
  private readonly fileChanges = new Map<string, CachedFileChange[]>();
  private readonly approvalTimeoutMs: number;
  private queue: Promise<unknown> = Promise.resolve();
  private skillsCache: { at: number; map: Map<string, string> } | null = null;
  private agentTimer: NodeJS.Timeout | null = null;
  private closed = false;
  /** the model of the thread as Codex named it (`thread/start` / `thread/resume`): the chat counts tokens by it */
  model: string | null = null;
  /** sandbox mode of this session's turns (`read-only` / `workspace-write` / `danger-full-access`, strictly monotonic) */
  private sandbox: CodexSandbox = 'workspace-write';
  /** T-393: three-level subagent access level (`full` / `read-only` / `sandbox`, strictly monotonic) */
  private accessLevel: SubagentAccessLevel = 'full';
  /** last final answer text when waiting for nested Codex subagents to settle */
  private pendingAnswer = '';
  /** the connection broke while the pty lives: one reconnection at a time */
  private reconnecting: Promise<void> | null = null;
  /** a rewind is in flight (409 for a second concurrent rewind; holds idle sleep and server restart) */
  private rewinding = false;
  /** incremented on every confirmed rewind / new conversation so stale limit-wakeup callbacks bail out (ВР5) */
  private rewindGen = 0;
  /** intentional app-server reload during a mid-turn rollout-cut rewind: suppresses `rpc.on('close')` reconnect */
  private reloading = false;
  /** true ONLY when `this.thread` is actually loaded on the current `this.rpc` (`thread/start` / `thread/resume` succeeded, КР1) */
  private threadLoaded = false;
  /** low-level host I/O seam for tests so `reloadWithCut` runs its real control flow & rollback branches (K3) */
  hostOps?: CodexHostReloadOps;
  /** a `thread/start` of ours is under way: its `thread/started` is no new conversation of the terminal */
  private creating = 0;
  /** the last turn of the main thread failed on Codex's limit and none started since: it goes on once the limit is back (T-232) */
  private limitStop = false;
  /** what waits for Codex's limit: the person's messages (their turn input, their chat rows) in order, a Stop's going on */
  private parked: Array<{ text: string; input: Array<Record<string, unknown>>; client: string; row: string }> = [];
  /** count of formerly parked user messages currently queued in `this.lifecycle` for delivery after wake-up (ВР5) */
  private deliveringParked = 0;
  private parkedGoOn = false;
  /** the session's place at the sleep of Codex's limit; null — nothing of it waits */
  private sleepWait: { drop(): void } | null = null;
  /**
   * The files as Codex's edits of the main thread left them, right after each (`<item>\n<path>` → the hash of the
   * bytes, null — no file): a rewind brings a file back only if it is still that (T-233, codex/undo.ts).
   */
  private readonly seen = new Map<string, string | null>();
  /** startup / resume readiness gate (T-312): resolves once the thread is loaded and ready for `send` */
  private readySettled = false;
  private resolveStarted!: () => void;
  private rejectStarted!: (err: Error) => void;
  private readonly startedPromise: Promise<void>;

  constructor(
    private readonly app: CodexApp,
    id: string,
    port: number,
    opts: CodexSessionOptions = {},
  ) {
    this.id = id;
    this.port = port;
    if (opts.sandbox) this.sandbox = opts.sandbox;
    if (opts.accessLevel) this.accessLevel = opts.accessLevel;
    else if (this.sandbox === 'read-only') this.accessLevel = 'sandbox';
    const timeoutMs = opts.approvalTimeoutMs ?? app.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS;
    this.approvalTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_APPROVAL_TIMEOUT_MS;
    this.startedPromise = new Promise<void>((resolve, reject) => {
      this.resolveStarted = resolve;
      this.rejectStarted = reject;
    });
    this.startedPromise.catch(() => undefined);
  }

  /** Current effective trusted sandbox mode of this session (for `PtyMeta` persistence and diagnostics). */
  currentSandbox(): CodexSandbox {
    return this.sandbox;
  }

  /** Current effective three-level subagent access level of this session (strictly monotonic, T-393). */
  private effectiveAccessLevel(): SubagentAccessLevel {
    const info = this.app.info(this.id);
    if (info && this.app.accessLevel) {
      this.accessLevel = narrowSubagentAccess(this.accessLevel, this.app.accessLevel(info));
    }
    if (this.sandbox === 'read-only' && this.accessLevel === 'full') {
      // Fail closed: any read-only sandbox without an explicit Level 2 (`read-only`) level stays in strict `sandbox`.
      this.accessLevel = 'sandbox';
    }
    return this.accessLevel;
  }

  private canAutoAllowReadOnlyNow(): boolean {
    const info = this.app.info(this.id);
    return !!(info && this.app.canAutoAllowReadOnly?.(info));
  }

  /** Most recent settled outcome recorded for a logical approval key (diagnostics and tests). */
  approvalOutcome(key: string): CodexApprovalOutcome | undefined {
    return this.settledApprovals.get(key)?.outcome;
  }

  private policyCeiling(): CodexSandbox {
    const info = this.app.info(this.id);
    if (!info) return this.sandbox;
    if (this.app.policyCeiling) return this.app.policyCeiling(info);
    const tp = this.app.threadParams(info);
    if (tp.sandbox === 'read-only') return 'read-only';
    return this.sandbox;
  }

  /** Strictly monotonic tightening: never widens `this.sandbox`. */
  private applySandbox(next: CodexSandbox): boolean {
    const narrowed = narrowSandbox(this.sandbox, next);
    if (narrowed === this.sandbox) return false;
    this.sandbox = narrowed;
    this.app.onPolicyChanged?.(this.id, this.sandbox);
    return true;
  }

  /** Computes the effective sandbox intersected with current owner/subagent restrictions, pushing tightening live if needed. */
  private effectiveSandbox(): CodexSandbox {
    if (this.applySandbox(this.policyCeiling())) {
      void this.pushThreadSettings();
    }
    return this.sandbox;
  }

  /** Enforces live owner tightening (e.g. `agent_permissions: 'full' -> 'safe'`) on an already-connected session. */
  tightenPolicy(): void {
    const prev = this.sandbox;
    const next = this.effectiveSandbox();
    const prevLevel = this.accessLevel;
    const nextLevel = this.effectiveAccessLevel();
    if ((next !== prev || nextLevel !== prevLevel) && next === 'read-only') {
      const rpc = this.rpc;
      const restricted = nextLevel === 'read-only' ? 'read-only' : 'sandbox';
      const cwd = this.app.info(this.id)?.cwd;
      for (const p of [...this.heldPerms.values()]) {
        if (classifyCodexReadOnlyApproval(p.method, p.req.params, { level: restricted, cwd, allowFull: false }) !== 'deny') continue;
        this.heldPerms.delete(p.ask);
        this.heldPermByKey.delete(p.key);
        if (p.timer) clearTimeout(p.timer);
        if (rpc) this.sendApprovalWire(rpc, p.req.id, p.method, p.req.params, 'policy_denied', next);
        this.rememberSettled(p.key, 'policy_denied', p.reqIds, false);
        this.rememberClosedAsk(p.ask, 'policy_denied');
      }
      this.syncAskState();
    }
  }

  private sandboxWritableRoots(sandbox: CodexSandbox): string[] {
    if (sandbox !== 'workspace-write') return [];
    const info = this.app.info(this.id);
    return info ? (this.app.writableRoots?.(info) ?? []) : [];
  }

  private async pushThreadSettings(): Promise<void> {
    const rpc = this.rpc;
    const thread = this.thread;
    if (!rpc || !thread || !this.threadLoaded) return;
    const target = this.sandbox;
    await rpc
      .request('thread/settings/update', {
        threadId: thread,
        approvalPolicy: approvalPolicyOf(target),
        sandboxPolicy: sandboxPolicyOf(target, this.sandboxWritableRoots(target)),
      })
      .catch(() => undefined);
  }

  private markStarted(): void {
    if (this.readySettled) return;
    this.readySettled = true;
    this.resolveStarted();
  }

  private failStarted(why: string): void {
    if (this.readySettled) return;
    this.readySettled = true;
    this.rejectStarted(new ChatRefusal(409, why.trim() || SEND_NOT_LIVE));
  }

  /** True when the RPC transport is connected AND the active thread is genuinely loaded on it (КР1). */
  isReady(): boolean {
    return !!this.rpc && !!this.thread && this.threadLoaded && !this.reloading;
  }

  /** Waits until `begin` / `rejoin` has loaded the thread and the session accepts `send` (T-312). */
  async waitStarted(timeoutMs = READY_WAIT_MS): Promise<void> {
    if (this.closed) throw new ChatRefusal(409, SEND_NOT_LIVE);
    if (this.readySettled && this.isReady()) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.startedPromise,
        new Promise<never>((_r, reject) => {
          timer = setTimeout(() => reject(new ChatRefusal(409, 'Codex не успел запуститься → отправь сообщение снова')), timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (this.closed || !this.isReady()) throw new ChatRefusal(409, SEND_NOT_LIVE);
  }

  get url(): string {
    return `ws://127.0.0.1:${this.port}`;
  }

  /** The chat of the session (made by the hub through `createJournal`): what came before it is replayed. */
  bindChat(chat: CodexChat | null): void {
    this.chatRef = chat;
    if (!chat) return;
    // the chat is made with the thread known now (registry.ts `chatFor`); one named later reaches it by `setThread`
    const early = this.early;
    this.early = [];
    for (const [m, p] of early) chat.notify(m, p);
  }

  chat(): CodexChat | null {
    return this.chatRef;
  }

  /** The history of a thread, read from this app-server (the chat's source). */
  readonly source: CodexThreadSource = {
    history: (threadId: string) => this.history(threadId),
  };

  history(threadId: string): Promise<CodexHistory> {
    const rpc = this.rpc;
    if (!rpc) return Promise.reject(new Error('Codex не подключён'));
    const info = this.app.info(this.id);
    const cwd = info?.cwd ?? process.cwd();
    const env = info ? { ...process.env, ...this.app.hookEnv(info) } : process.env;
    return readHistoryWithLegacyFallback((m, p) => rpc.request(m, p), threadId, cwd, env);
  }

  /** The app-server answers `readyz`; false — the pty ended or it did not answer in READY_WAIT_MS. */
  async waitReady(timeoutMs = READY_WAIT_MS): Promise<boolean> {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      if (this.closed || !this.app.live(this.id)) return false;
      try {
        const r = await fetch(`http://127.0.0.1:${this.port}/readyz`, { signal: AbortSignal.timeout(2_000) });
        if (r.ok) return true;
      } catch {
        /* not up yet */
      }
      await new Promise((r) => setTimeout(r, READY_POLL_MS));
    }
    return false;
  }

  /** Connects to the app-server (once it answers), listens to it. */
  async connect(): Promise<void> {
    const rpc = await CodexRpc.connect(this.url, { version: this.app.version });
    if (this.closed) {
      rpc.close();
      throw new Error(SEND_NOT_LIVE);
    }
    this.rpc = rpc;
    // QED's own skills (/qed-task, /qed-done…) from the package this server runs: main sessions see them in any
    // folder; child live subagents skip board workflow skills to keep their startup context lean (T-410).
    if (!this.isSubagent()) {
      try {
        const extraRoots = this.app.skillRoots ? this.app.skillRoots() : [qedSkillsDir()];
        await rpc.request('skills/extraRoots/set', { extraRoots });
      } catch (e) {
        if (!this.closed) this.app.log(`сессия ${this.id}: навыки QED не переданы Codex: ${(e as Error).message}`);
      }
    }
    if (this.closed) return;
    rpc.on('notification', (m, p) => this.onNote(m, p));
    rpc.on('request', (req) => this.onRequest(req));
    rpc.on('close', (why) => {
      if (this.rpc !== rpc) return;
      this.rpc = null;
      this.threadLoaded = false;
      for (const q of this.held.values()) this.dropQuestion(q, true);
      this.failPendingApprovalsOnDisconnect();
      if (this.closed || this.reloading) return;
      this.app.log(`сессия ${this.id}: связь с Codex прервалась (${why}) — подключаюсь снова`);
      this.reconnect();
    });
  }

  /**
   * The connection broke while the session's app-server may still run (review T-229): connect again and take up the
   * thread — a turn that ended meanwhile is told then (`rejoin`). Tries while the pty lives, a few times.
   */
  private reconnect(): void {
    if (this.reconnecting || this.closed) return;
    this.reconnecting = (async () => {
      for (let attempt = 1; attempt <= 5 && !this.closed && this.app.live(this.id); attempt++) {
        await new Promise((r) => setTimeout(r, Math.min(500 * 2 ** (attempt - 1), 5_000)));
        try {
          if (!(await this.waitReady(5_000))) continue;
          await this.connect();
          if (this.thread) await this.rejoin(this.thread);
          this.app.log(`сессия ${this.id}: связь с Codex восстановлена`);
          return;
        } catch (e) {
          if (!this.closed) this.app.log(`сессия ${this.id}: Codex не отвечает (${(e as Error).message})`);
        }
      }
    })().finally(() => {
      this.reconnecting = null;
    });
  }

  /** Calls `thread/start` or `thread/resume`, falling back without `model_catalog_json` if a newer Codex rejects its schema. */
  private async openThread(
    rpc: CodexRpc,
    method: 'thread/start' | 'thread/resume',
    payload: Record<string, unknown>,
  ): Promise<{ thread?: { id?: unknown }; model?: unknown; modelProvider?: unknown }> {
    try {
      return await rpc.request(method, payload);
    } catch (e) {
      if (isCatalogError(e)) {
        const fallback = withoutCatalog(payload);
        if (fallback) {
          this.app.log(`сессия ${this.id}: каталог моделей Codex не принят (${(e as Error).message}) — запуск без него`);
          return await rpc.request(method, fallback);
        }
      }
      throw e;
    }
  }

  /**
   * A new conversation or the one to go on with: started / taken up on the app-server, named to the host, its hooks
   * run (SessionStart: the card, the rules — as context), then the first message, if any.
   */
  async begin(params: ThreadParams, opts: { thread?: string; prompt?: string; onPromptFailed?: () => Promise<void> }): Promise<void> {
    let promptSent = false;
    try {
      const rpc = this.rpc;
      if (!rpc) throw new Error('Codex не подключён');
      const info = this.app.info(this.id);
      const requested: CodexSandbox = params.sandbox ?? this.sandbox;
      const ceiling: CodexSandbox = this.app.policyCeiling && info ? this.app.policyCeiling(info) : requested;
      const initial = narrowSandbox(requested, ceiling);
      if (initial !== this.sandbox) {
        this.sandbox = initial;
        this.app.onPolicyChanged?.(this.id, this.sandbox);
      }
      this.effectiveAccessLevel();
      const effectiveParams: ThreadParams = { ...params, sandbox: this.sandbox };
      const catalog = info?.codex_provider && !effectiveParams.config?.model_catalog_json ? this.app.providerCatalog?.(info) : undefined;
      const common = threadStartParams(withCatalog(effectiveParams, catalog));
      this.creating++;
      let r: { thread?: { id?: unknown }; model?: unknown; modelProvider?: unknown };
      let resumed = !!opts.thread;
      try {
        try {
          r = opts.thread ? await this.openThread(rpc, 'thread/resume', { threadId: opts.thread, excludeTurns: true, ...common }) : await this.openThread(rpc, 'thread/start', common);
        } catch (e) {
          if (!opts.thread) throw e;
          // the conversation cannot be gone on with (a thread with no message never reaches the disk): a new one, as
          // Claude Code's session that could not resume (review T-229)
          this.app.log(`сессия ${this.id}: разговор Codex ${opts.thread} не продолжить (${(e as Error).message}) — начат новый`);
          resumed = false;
          r = await this.openThread(rpc, 'thread/start', common);
        }
      } finally {
        this.creating--;
      }
      const thread = typeof r.thread?.id === 'string' ? r.thread.id : null;
      if (!thread) throw new Error('Codex не назвал разговор');
      this.threadLoaded = true;
      this.setThread(thread, typeof r.model === 'string' ? r.model : undefined);
      this.syncProvider(r.modelProvider, r.model);
      const prompt = opts.prompt ?? (!resumed && opts.thread ? this.lostPrompt() : undefined);
      if (!prompt) this.app.markIdle(this.id);
      const subagent = this.isSubagent();
      const h = await this.hook('session-start', { source: resumed ? 'resume' : 'startup', idle: !prompt });
      // the host opens the terminal on the thread only now: a new one is on Codex's disk from its first item
      if (!subagent || h.context) await this.inject(h.context || (resumed ? '' : OPENED_NOTE));
      for (const note of this.pendingRestyles.splice(0)) await this.inject(note);
      if (!resumed && !subagent) await this.reserveChatName(thread);
      writeFileAtomic(hostFiles(this.id).thread, JSON.stringify({ thread }));
      this.markStarted();
      if (prompt) {
        await this.send(prompt, []);
        promptSent = true;
      } else {
        this.app.onParentIdleForWake?.(this.id);
      }
    } catch (e) {
      if (!promptSent && opts.prompt) await opts.onPromptFailed?.().catch(() => undefined);
      throw e;
    }
  }

  /** The server restarted while the pty ran on (T-173): connect again and take up the thread the session shows. */
  async rejoin(thread: string): Promise<void> {
    const rpc = this.rpc;
    if (!rpc) throw new Error('Codex не подключён');
    const current = this.app.info(this.id);
    // Reconcile policy against owner ceiling and the live app-server's immutable CLI `sessionFlags` BEFORE `thread/resume`
    // so any redelivered approval request during resume already sees the tightened policy (T-348).
    const cfgRaw = await rpc.request('config/read', { includeLayers: true, ...(current?.cwd ? { cwd: current.cwd } : {}) }).catch(() => null);
    const sessionFlags = parseSessionFlagsPolicy(cfgRaw);
    this.applySandbox(
      reconcileLiveServerSandbox({
        current: this.sandbox,
        ownerCap: this.policyCeiling(),
        sessionFlags,
      }),
    );
    const r: { model?: unknown; sandbox?: unknown; approvalPolicy?: unknown } = await rpc.request('thread/resume', this.resumePayload(thread));
    this.applySandbox(
      reconcileLiveServerSandbox({
        current: this.sandbox,
        ownerCap: this.policyCeiling(),
        sessionFlags,
        threadSandbox: r.sandbox,
        threadApprovalPolicy: r.approvalPolicy,
      }),
    );
    this.effectiveAccessLevel();
    this.threadLoaded = true;
    this.setThread(thread, typeof r.model === 'string' ? r.model : undefined);
    // An already-loaded live thread ignores looser/tighter overrides in `thread/resume`: actively push tightening (T-348).
    if (liveThreadExceedsSandbox(this.sandbox, r.sandbox, r.approvalPolicy)) {
      await this.pushThreadSettings();
    }
    this.markStarted();
    // a turn under way: the newest one in progress; one that ended while nobody listened (the server restarted, the
    // connection broke) — its Stop is run now, once: else the session stays «working» (review T-229)
    let last: Record<string, unknown> = {};
    try {
      const l: { data?: unknown[] } = await rpc.request('thread/turns/list', { threadId: thread, limit: 1 });
      last = obj(Array.isArray(l.data) ? l.data[0] : null);
    } catch {
      /* the state comes with the next turn */
    }
    const id = typeof last.id === 'string' ? last.id : '';
    if (!id) {
      this.active = null;
      this.app.onParentIdleForWake?.(this.id);
      return;
    }
    if (last.status === 'inProgress') {
      this.active = id;
      return;
    }
    // P1-16: latest turn finished while disconnected — clear any stale pre-disconnect `active` id before running `turnEnded`.
    this.active = null;
    const info = this.app.info(this.id);
    // the server restarted while the session slept at Codex's limit: it goes on once the limit is back (T-232)
    if (info?.state === 'limit' && last.status === 'failed' && failureKind((last.error as TurnEnd['error']) ?? null) === 'rate_limit') {
      this.limitStop = true;
      this.sleepBegan();
      return;
    }
    if (!info || (info.state !== 'running' && info.state !== 'starting' && !(info.state === 'needs_input' && this.heldPerms.size === 0))) {
      this.app.onParentIdleForWake?.(this.id);
      return;
    }
    let text = '';
    try {
      const items: { data?: unknown[] } = await rpc.request('thread/items/list', { threadId: thread, turnId: id, limit: 200 });
      for (const e of Array.isArray(items.data) ? items.data : []) {
        const it = obj(obj(e).item);
        if (it.type === 'agentMessage' && it.phase === 'final_answer' && typeof it.text === 'string' && it.text) text = it.text;
      }
    } catch {
      /* the stop goes without the answer */
    }
    this.lifecycle(() => this.turnEnded({ id, status: String(last.status ?? ''), error: (last.error as TurnEnd['error']) ?? null }, text));
  }

  /** The first message of a task's conversation that could not be gone on with: its new one starts the task again. */
  private lostPrompt(): string | undefined {
    const info = this.app.info(this.id);
    return info?.task ? `/qed-task ${info.task}` : undefined;
  }

  /**
   * The hooks of the turns run one after another, in the queue of the messages (review T-229): a Stop of the turn before
   * never lands after the prompt hook of the next message and overwrites its state.
   */
  private lifecycle(fn: () => Promise<unknown>): void {
    const run = this.queue.then(fn);
    this.queue = run.catch((e: unknown) => this.app.log(`сессия ${this.id}: обработчик Codex: ${(e as Error).message}`));
  }

  /** The host failed to get a thread: it says why on the terminal and exits. */
  failHost(why: string): void {
    this.failStarted(why);
    try {
      writeFileAtomic(hostFiles(this.id).thread, JSON.stringify({ error: why }));
    } catch {
      /* the host gives up after its own wait */
    }
  }

  private setThread(thread: string, model?: string): void {
    this.thread = thread;
    if (model) this.model = model;
    const info = this.app.info(this.id);
    if (info && info.codex_thread !== thread) {
      info.codex_thread = thread;
      if (!info.task) delete info.chat_title;
      this.app.changed(info);
    }
    void this.chatRef?.setThread(thread, model ?? this.model ?? undefined);
  }

  /** Only for a newly created thread. The actual QED title is stored separately so /rename always wins. */
  private async reserveChatName(thread: string): Promise<void> {
    const info = this.app.info(this.id);
    if (!info || info.task || thread !== this.thread || codexThreadName(thread)) return;
    try {
      await this.rpc?.request('thread/name/set', { threadId: thread, name: CODEX_CHAT_UNNAMED });
    } catch (e) {
      this.app.log(`чат ${this.id}: исходное название Codex не задано: ${(e as Error).message}`);
    }
  }

  close(): void {
    this.closed = true;
    this.failStarted(SEND_NOT_LIVE);
    if (this.agentTimer) clearTimeout(this.agentTimer);
    this.sleepWait?.drop();
    this.sleepWait = null;
    for (const q of this.held.values()) this.dropQuestion(q, true);
    // Never send wire cancel/decline on close(): during a QED server restart `codex app-server` keeps pending approvals
    // alive and automatically redelivers them when the new server calls `thread/resume` (T-348).
    this.clearPendingApprovalsLocally('failed');
    this.rpc?.close();
    this.rpc = null;
    this.threadLoaded = false;
  }

  /** Live Codex conversation thread id, if opened (`SessionInfo.codex_thread`). */
  get threadId(): string | null {
    return this.thread;
  }

  isWorking(): boolean {
    return this.active !== null;
  }

  isRewinding(): boolean {
    return this.rewinding;
  }

  hasPendingInput(): boolean {
    return this.parked.length > 0 || this.deliveringParked > 0;
  }

  /** True while Codex is starting, working, rewinding, waiting at limit sleep, holding a question/permission or running subagents (T-312). */
  holdsIdle(): boolean {
    return (
      !this.readySettled ||
      this.isWorking() ||
      this.rewinding ||
      this.reloading ||
      this.hasPendingInput() ||
      this.sleepWait !== null ||
      this.parkedGoOn ||
      this.parkedSystemWake ||
      this.held.size > 0 ||
      this.heldPerms.size > 0 ||
      this.runningAgentCount() > 0 ||
      this.reconnecting !== null
    );
  }

  // ---------- the person's input --------------------------------------------------------------------------

  /**
   * A message of the person (or of the board: `/qed-review T-NNN`, `/qed-done T-NNN`): its prompt hook, its context into
   * the thread, then a turn — or, while one runs, into that very turn (Codex takes it in between two steps). One at a
   * time: the next waits for the one before it.
   */
  send(text: string, images: readonly string[], opts?: DriverSendOptions): Promise<void> {
    this.pendingSends++;
    const run = this.queue.then(async () => {
      try {
        await this.sendNow(text, images, opts);
      } finally {
        this.pendingSends = Math.max(0, this.pendingSends - 1);
      }
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  /**
   * Delivers a hidden QED system wake (subagent mailbox batch) into an idle Codex thread (T-391):
   * - Never interrupts an active turn (`active`), queued human input (`pendingSends` / `parked`), open asks/approvals (`held` / `heldPerms`), rewind, or limit sleep.
   * - Primary path (verified live on codex-cli 0.177.3): atomic `turn/start` with `input: []` and `toolOutput` (zero fake `userMessage`, zero `stop_hook_active`).
   * - Fallback path (older app-server rejecting `toolOutput`): strict `thread/inject_items` (errors checked, never swallowed) + `startTurn([])` with `systemWake: true` (strictly `goesOn = false`).
   */
  deliverSystemWake(payload: string): Promise<SystemWakeResult> {
    const text = payload.trim();
    if (!text) return Promise.resolve({ status: 'delivered' });
    const run = this.queue.then(() => this.deliverSystemWakeNow(text));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private isToolOutputUnsupportedError(e: unknown): boolean {
    if (!(e instanceof CodexRpcError)) return false;
    if (e.code === -32602 || e.code === -32601) return true;
    return /toolOutput|tool_output|unknown field|invalid params|unsupported/i.test(e.message);
  }

  private async deliverSystemWakeNow(payload: string): Promise<SystemWakeResult> {
    const rpc = this.rpc;
    const thread = this.thread;
    if (this.closed || !rpc || (typeof rpc.isOpen === 'function' && !rpc.isOpen()) || !thread || !this.threadLoaded) {
      return { status: 'deferred', reason: 'not_ready' };
    }
    if (this.rewinding || this.reloading) {
      return { status: 'deferred', reason: 'rewinding' };
    }
    if (this.active !== null || this.pendingSends > 0 || this.deliveringParked > 0 || this.parked.length > 0) {
      return { status: 'deferred', reason: 'busy' };
    }
    if (this.held.size > 0 || this.heldPerms.size > 0) {
      return { status: 'deferred', reason: 'open_ask' };
    }
    if (this.sleepWait !== null || this.park()) {
      this.parkedSystemWake = true;
      return { status: 'deferred', reason: 'limit_sleep' };
    }

    const WAKE_RPC_TIMEOUT_MS = 10_000;
    try {
      let turnId = '';
      if (!this.toolOutputUnsupported) {
        try {
          turnId = await this.startTurn([], undefined, false, {
            systemWake: true,
            rpcTimeoutMs: WAKE_RPC_TIMEOUT_MS,
            toolOutput: {
              name: 'qed_subagent_event',
              namespace: QED_MCP_SERVER_NAME,
              output: payload,
              retain: true,
            },
          });
        } catch (e) {
          if (!this.isToolOutputUnsupportedError(e)) throw e;
          this.toolOutputUnsupported = true;
        }
      }
      if (!turnId) {
        await this.injectWakeOnce(payload, WAKE_RPC_TIMEOUT_MS);
        turnId = await this.startTurn([], undefined, false, { systemWake: true, rpcTimeoutMs: WAKE_RPC_TIMEOUT_MS });
      }
      const info = this.app.info(this.id);
      if (info && info.state !== 'running') {
        info.state = 'running';
        delete info.background_kinds;
        info.updated = nowIso();
        this.app.changed(info);
      }
      this.app.onSystemWakeStarted?.(this.id);
      return { status: 'delivered', turnId, threadId: thread };
    } catch (e) {
      return { status: 'failed', error: (e as Error).message || 'не удалось доставить пробуждение Codex' };
    }
  }

  private async sendNow(text: string, images: readonly string[], opts?: DriverSendOptions): Promise<void> {
    const rpc = this.rpc;
    const thread = this.thread;
    if (!rpc || !thread || !this.threadLoaded) throw new ChatRefusal(409, 'Codex ещё не готов — подожди, пока запустится, и отправь снова');
    const trimmed = text.trim();
    if (trimmed.startsWith('/') && !images.length && !hasAttachedFiles(trimmed)) {
      const done = await this.command(trimmed);
      if (done) return;
    }
    const input = turnInput(text, images, await this.skills());
    if (!input.length) return;
    // asleep at Codex's limit with no turn to take it in (T-232): its prompt hook runs now, as Claude Code's does next to
    // the gate (the state, the context), and the message waits as a queued row until they wake
    const asleep = !this.active && this.park();
    const parsedReply = parseCodexQuestionReplyText(text);
    const h = await this.hook('user-prompt-submit', { prompt: parsedReply.replies.length ? parsedReply.text : text });
    await this.inject(h.context);
    const clientUserMessageId = randomUUID();
    this.sent.add(clientUserMessageId);
    // still asleep after the hook (it may wait for the link search): else they woke meanwhile and it goes now
    if (asleep && this.sleepWait) {
      opts?.onWakeSkipped?.();
      this.holdMessage(text, input, clientUserMessageId, images.length);
      return;
    }
    if (opts?.systemWakeContext?.trim()) {
      // P1-10 & P1-11: never inject onto an active `turn/steer` and never let a wake injection failure block human input.
      if (this.active) {
        opts.onWakeSkipped?.();
      } else {
        try {
          await this.injectWakeOnce(opts.systemWakeContext, 10_000);
        } catch (e) {
          this.app.log(`сессия ${this.id}: не удалось прикрепить сводку субагентов к сообщению пользователя — доставлю отдельно: ${(e as Error).message}`);
          opts.onWakeSkipped?.();
        }
      }
    }
    await this.deliver(input, clientUserMessageId, opts);
  }

  /** True only when `turn/steer` received an explicit JSON-RPC error proving the expected turn is no longer active (T-390). */
  private isConfirmedTurnEndedForSteer(e: unknown, expectedTurnId: string, rpc: CodexRpc): boolean {
    if (!(e instanceof CodexRpcError)) return false;
    if (this.rpc !== rpc || (typeof rpc.isOpen === 'function' && !rpc.isOpen())) return false;
    if (/thread\s+not\s+loaded/i.test(e.message)) return false;
    if (this.active !== expectedTurnId) return true;
    return /\b(?:no active turn|expected(?:\s+active)?\s+turn|turn\s+(?:id\s+)?(?:mismatch|not\s+found|not\s+active|not\s+in\s+progress|already\s+(?:ended|completed|finished|interrupted)|ended|completed|finished))\b/i.test(
      e.message,
    );
  }

  /** A message into the turn under way (`turn/steer`), or a turn of its own. */
  private async deliver(input: Array<Record<string, unknown>>, clientUserMessageId: string, opts?: DriverSendOptions): Promise<void> {
    const rpc = this.rpc;
    const thread = this.thread;
    if (!rpc || !thread) return;
    if (this.active) {
      if (this.sandbox === 'read-only') await this.requireNoMcp(rpc);
      const expectedTurnId = this.active;
      try {
        await rpc.request('turn/steer', { threadId: thread, expectedTurnId, input, clientUserMessageId });
        opts?.onAccepted?.();
        return;
      } catch (e) {
        // Distinguish a lost reply (disconnect/timeout) from a confirmed turn-end RPC error: never duplicate on lost reply (T-390).
        if (!this.isConfirmedTurnEndedForSteer(e, expectedTurnId, rpc)) throw e;
        if (this.active === expectedTurnId) this.active = null;
      }
    }
    await this.startTurn(input, clientUserMessageId);
    opts?.onAccepted?.();
  }

  /**
   * Plugins, built-in apps (`codex_apps`), or config changes since launch can add MCP servers outside Codex's
   * filesystem sandbox (T-349). Cross-checks paginated `mcpServerStatus/list` (with `threadId`) against `config/read`:
   * allows only when zero active/unconfirmed MCP servers exist and every listed entry is explicitly proven disabled
   * (`runtimeStatus === 'disabled'`, empty tools/resources/templates, no `pluginId`/`toolsError`, AND `enabled === false`
   * in `config/read`). Empty `tools: {}` alone is NEVER proof of disablement (e.g. `mcp_lazy_stdio_startup`).
   */
  private async requireNoMcp(rpc: CodexRpc): Promise<void> {
    const MAX_PAGES = 20;
    const threadId = this.thread;
    const cwd = this.app.info(this.id)?.cwd;

    const classifyRpcError = (method: string, e: unknown): ChatRefusal => {
      if (e instanceof CodexRpcError && e.code === -32601) {
        return new ChatRefusal(409, `Codex не поддерживает проверку MCP (метод ${method} отсутствует) → обнови Codex CLI`);
      }
      const msg = String((e as Error)?.message ?? e ?? '').replace(/\s+/g, ' ').trim();
      if (/не ответил на/i.test(msg)) {
        return new ChatRefusal(409, `Codex не ответил на проверку MCP (таймаут ${method}) → проверь зависшие серверы MCP и запусти субагента снова`);
      }
      return new ChatRefusal(409, `Ошибка проверки MCP в Codex (${method}: ${msg || 'неизвестная ошибка'}) → проверь серверы MCP и запусти субагента снова`);
    };

    const isPlainObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

    // 1. Read effective Codex config to confirm `mcp_servers.*.enabled === false` and app/plugin features are not active.
    let cfgRaw: unknown;
    try {
      cfgRaw = await rpc.request('config/read', { ...(cwd ? { cwd } : {}), includeLayers: false });
    } catch (e) {
      throw classifyRpcError('config/read', e);
    }
    if (!isPlainObj(cfgRaw) || !isPlainObj(cfgRaw.config)) {
      throw new ChatRefusal(409, 'Codex вернул неполный ответ при проверке конфигурации MCP (config/read) → запуск для чтения заблокирован');
    }
    const cfg = cfgRaw.config;
    if (cfg.features !== undefined && cfg.features !== null) {
      if (!isPlainObj(cfg.features)) {
        throw new ChatRefusal(409, 'Codex вернул некорректный раздел features при проверке MCP (config/read) → запуск для чтения заблокирован');
      }
      const activeFeatures = ['apps', 'plugins', 'remote_plugin'].filter((k) => cfg.features && (cfg.features as Record<string, unknown>)[k] === true);
      if (activeFeatures.length) {
        throw new ChatRefusal(
          409,
          `В Codex активны функции, подключающие MCP (${activeFeatures.join(', ')}) → отключи их и запусти субагента снова`,
        );
      }
    }
    const configDisabled = new Set<string>();
    const configEnabled: string[] = [];
    const port = this.app.port?.() ?? 0;
    const expectedQedUrl = this.isSubagent() && port > 0 ? qedMcpUrl(port, this.id) : null;
    let allowedQedChildMcp = false;
    if (cfg.mcp_servers !== undefined && cfg.mcp_servers !== null) {
      if (!isPlainObj(cfg.mcp_servers)) {
        throw new ChatRefusal(409, 'Codex вернул некорректный раздел mcp_servers при проверке MCP (config/read) → запуск для чтения заблокирован');
      }
      for (const [name, entry] of Object.entries(cfg.mcp_servers)) {
        if (isPlainObj(entry) && entry.enabled === false) {
          configDisabled.add(name);
        } else if (
          expectedQedUrl &&
          name === QED_MCP_SERVER_NAME &&
          isPlainObj(entry) &&
          entry.enabled === true &&
          typeof entry.url === 'string' &&
          entry.url === expectedQedUrl
        ) {
          // T-391: read-only / sandbox child subagent may keep QED's local upward-only `reply_to_parent` bridge.
          allowedQedChildMcp = true;
        } else {
          configEnabled.push(name);
        }
      }
    }
    if (configEnabled.length) {
      throw new ChatRefusal(
        409,
        `В конфигурации Codex остались включённые MCP-серверы (${configEnabled.join(', ')}) — расхождение со списком отключённых → отключи серверы MCP и запусти субагента снова`,
      );
    }

    // 2. Paginate `mcpServerStatus/list` with `threadId` so Codex reports concrete per-server `runtimeStatus`.
    const rows: unknown[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      let res: unknown;
      try {
        res = await rpc.request('mcpServerStatus/list', {
          limit: 100,
          detail: 'toolsAndAuthOnly',
          ...(threadId ? { threadId } : {}),
          ...(cursor ? { cursor } : {}),
        });
      } catch (e) {
        throw classifyRpcError('mcpServerStatus/list', e);
      }
      if (!isPlainObj(res) || !Array.isArray(res.data)) {
        throw new ChatRefusal(409, 'Codex вернул неполный ответ при проверке MCP (mcpServerStatus/list) → запуск для чтения заблокирован');
      }
      rows.push(...res.data);
      const next = res.nextCursor;
      if (next === undefined || next === null || next === '') {
        cursor = undefined;
        break;
      }
      if (typeof next !== 'string' || seenCursors.has(next)) {
        throw new ChatRefusal(409, 'Codex вернул неполный список MCP (некорректный или повторяющийся курсор) → запуск для чтения заблокирован');
      }
      seenCursors.add(next);
      cursor = next;
    }
    if (cursor !== undefined) {
      throw new ChatRefusal(409, 'Codex вернул неполный список MCP (превышен лимит страниц mcpServerStatus/list) → запуск для чтения заблокирован');
    }

    // 3. Verify every reported server is strictly proven disabled (never trust empty `tools: {}` alone).
    for (const raw of rows) {
      if (!isPlainObj(raw) || typeof raw.name !== 'string' || !raw.name.trim()) {
        throw new ChatRefusal(409, 'Codex вернул некорректную запись MCP-сервера (mcpServerStatus/list) → запуск для чтения заблокирован');
      }
      const name = raw.name.trim();
      const hasTools = raw.tools !== undefined && raw.tools !== null && (!isPlainObj(raw.tools) || Object.keys(raw.tools).length > 0);
      const hasResources = raw.resources !== undefined && raw.resources !== null && (!Array.isArray(raw.resources) || raw.resources.length > 0);
      const hasTemplates =
        raw.resourceTemplates !== undefined && raw.resourceTemplates !== null && (!Array.isArray(raw.resourceTemplates) || raw.resourceTemplates.length > 0);
      const hasPlugin = raw.pluginId !== undefined && raw.pluginId !== null && raw.pluginId !== '';
      const hasToolsError = raw.toolsError !== undefined && raw.toolsError !== null && raw.toolsError !== '';
      const runtime = typeof raw.runtimeStatus === 'string' ? raw.runtimeStatus : null;

      if (allowedQedChildMcp && name === QED_MCP_SERVER_NAME) {
        const toolKeys = isPlainObj(raw.tools) ? Object.keys(raw.tools) : null;
        const onlyChildTools = toolKeys !== null && toolKeys.every((k) => (QED_MCP_CHILD_TOOLS as readonly string[]).includes(k));
        if (!onlyChildTools || hasResources || hasTemplates || hasPlugin || hasToolsError) {
          throw new ChatRefusal(
            409,
            `Встроенный MCP «${name}» в режиме чтения содержит лишние инструменты или ресурсы → запуск для чтения заблокирован`,
          );
        }
        continue;
      }

      if (!configDisabled.has(name)) {
        throw new ChatRefusal(
          409,
          `Codex вернул MCP-сервер «${name}», не подтверждённый как отключённый в конфигурации (расхождение списков MCP${hasTools ? ', есть активные инструменты' : ''}) → отключи серверы MCP и запусти субагента снова`,
        );
      }
      if (hasTools || hasResources || hasTemplates || hasPlugin || hasToolsError || (runtime !== null && runtime !== 'disabled')) {
        const why = hasTools
          ? 'активные инструменты'
          : hasPlugin
            ? 'плагин MCP'
            : hasToolsError
              ? 'попытка запуска MCP'
              : runtime
                ? `состояние ${runtime}`
                : 'активные ресурсы MCP';
        throw new ChatRefusal(
          409,
          `В Codex активен или не отключён MCP-сервер «${name}» (${why}) → отключи серверы MCP и запусти субагента снова`,
        );
      }
      if (runtime !== 'disabled') {
        throw new ChatRefusal(
          409,
          `Codex не подтвердил отключение MCP-сервера «${name}» (нет runtimeStatus="disabled"; пустой список tools не доказывает отключение) → отключи серверы MCP и запусти субагента снова`,
        );
      }
    }
  }

  private async startTurn(
    input: Array<Record<string, unknown>>,
    clientUserMessageId?: string,
    goesOn = false,
    wake?: {
      systemWake?: boolean;
      rpcTimeoutMs?: number;
      toolOutput?: { name: string; namespace: string | null; output: string; retain?: boolean };
    },
  ): Promise<string> {
    const rpc = this.rpc;
    const thread = this.thread;
    if (this.closed || !rpc || (typeof rpc.isOpen === 'function' && !rpc.isOpen()) || !thread || !this.threadLoaded) {
      throw new Error('Codex не готов к запуску хода');
    }
    const info = this.app.info(this.id);
    const sandbox = this.effectiveSandbox();
    if (sandbox === 'read-only') await this.requireNoMcp(rpc);
    const r: { turn?: { id?: unknown } } = await rpc.request(
      'turn/start',
      {
        threadId: thread,
        input,
        ...(clientUserMessageId ? { clientUserMessageId } : {}),
        ...(wake?.toolOutput ? { toolOutput: wake.toolOutput } : {}),
        approvalPolicy: approvalPolicyOf(sandbox),
        sandboxPolicy: sandboxPolicyOf(sandbox, this.sandboxWritableRoots(sandbox)),
        ...(info?.codex_model ? { model: info.codex_model } : {}),
        ...(info?.codex_effort ? { effort: info.codex_effort } : {}),
      },
      wake?.rpcTimeoutMs,
    );
    const id = typeof r.turn?.id === 'string' && r.turn.id.trim() ? r.turn.id.trim() : null;
    if (!id) {
      throw new Error('Codex не вернул идентификатор хода (turn/start)');
    }
    this.ours.add(id);
    if (goesOn) this.goingOn.add(id);
    if (wake?.systemWake) this.systemWakes.add(id);
    // P1-12: never re-activate a turn whose `turn/completed` notification arrived before the `turn/start` RPC response resolved.
    if (!this.completedTurns.has(id)) {
      this.active ??= id;
    }
    this.limitStop = false;
    return id;
  }

  /** Esc of the chat: cancels held approvals and stops the turn under way; none — what waits for Codex's limit is called off (T-232, T-348). */
  async interrupt(): Promise<void> {
    const rpc = this.rpc;
    if (!this.active && this.sleepWait) {
      this.callOff(true);
      return;
    }
    const hadPerms = this.heldPerms.size > 0;
    if (hadPerms) {
      this.cancelHeldApprovals(null, true);
    }
    if (!rpc || !this.thread || !this.active) return;
    try {
      await rpc.request('turn/interrupt', { threadId: this.thread, turnId: this.active });
    } catch (e) {
      // If cancelling the pending approval already interrupted the turn, do not surface a redundant error.
      if (!hadPerms) throw e;
    }
  }

  /**
   * A slash command typed in the chat: what Codex's terminal does with it, done through the app-server; false — not
   * a command of QED's (a skill «/name» goes as a skill; anything else as text, as typed).
   */
  private async command(text: string): Promise<boolean> {
    const rpc = this.rpc;
    const thread = this.thread;
    if (!rpc || !thread) return false;
    const [name, ...rest] = text.slice(1).split(/\s+/);
    const arg = rest.join(' ').trim();
    switch (name.toLowerCase()) {
      case 'compact':
        await rpc.request('thread/compact/start', { threadId: thread });
        return true;
      case 'model': {
        const [model, effort] = arg.split(/\s+/);
        if (!model) throw new ChatRefusal(400, 'модель не названа → /model <модель> [глубина]');
        this.setModel(model, isCodexEffort(effort) ? effort : undefined);
        return true;
      }
      case 'new':
      case 'clear': {
        if (this.active) throw new ChatRefusal(409, 'Codex работает → новый разговор — когда он закончит, или останови его');
        await this.fresh();
        return true;
      }
      case 'review': {
        await rpc.request('review/start', { threadId: thread, target: arg ? { type: 'custom', instructions: arg } : { type: 'uncommittedChanges' }, delivery: 'inline' });
        return true;
      }
      default:
        return false;
    }
  }

  /**
   * A new conversation in the same terminal with the session's model now (`threadParams`): a model of another
   * provider chosen before the first message (T-231) — Codex keeps a thread on the provider it began on.
   */
  async startOver(): Promise<void> {
    await this.fresh();
  }

  /**
   * The conversation has a turn (the person or the board wrote in it): Codex has it on its disk, and its provider is
   * fixed. A turn under way counts; a failed look — begun (nothing is thrown away on a guess).
   */
  async begun(): Promise<boolean> {
    const rpc = this.rpc;
    const thread = this.thread;
    if (this.active) return true;
    if (!rpc || !thread) return false;
    try {
      const l: { data?: unknown[] } = await rpc.request('thread/turns/list', { threadId: thread, limit: 1 });
      return Array.isArray(l.data) && l.data.length > 0;
    } catch {
      return true;
    }
  }

  /**
   * The provider Codex names for the main thread (`modelProvider` of a thread, its settings) → the session's
   * `codex_provider` (T-231): a conversation started in Codex's terminal (its /new) runs on the terminal's default.
   */
  private syncProvider(codexProvider: unknown, model: unknown): void {
    const p = qedProviderOf(codexProvider);
    if (p === undefined) return;
    const info = this.app.info(this.id);
    if (!info || (info.codex_provider ?? null) === p) return;
    if (p) {
      info.codex_provider = p;
      if (typeof model === 'string' && model) info.codex_model = model;
    } else {
      delete info.codex_provider;
      // a model of the provider left behind would be asked of Codex's own service
      if (typeof model === 'string' && model) info.codex_model = model;
      else delete info.codex_model;
    }
    this.app.changed(info);
  }

  /** `/new` in the chat: a new conversation in the same terminal (as /clear of Claude Code). */
  private async fresh(): Promise<void> {
    const rpc = this.rpc;
    const info = this.app.info(this.id);
    if (!rpc || !info) return;
    const sandbox = this.effectiveSandbox();
    const base = { ...this.app.threadParams(info), sandbox };
    const catalog = info.codex_provider && !base.config?.model_catalog_json ? this.app.providerCatalog?.(info) : undefined;
    const params = withCatalog(base, catalog);
    this.creating++;
    let r: { thread?: { id?: unknown }; model?: unknown; modelProvider?: unknown };
    try {
      r = await this.openThread(rpc, 'thread/start', threadStartParams(params));
    } finally {
      this.creating--;
    }
    const thread = typeof r.thread?.id === 'string' ? r.thread.id : null;
    if (!thread) return;
    this.threadLoaded = true;
    this.rewindGen++;
    this.cancelHeldApprovals(null, false);
    this.fileChanges.clear();
    this.callOff(false);
    this.pendingRestyles.splice(0);
    this.setThread(thread, typeof r.model === 'string' ? r.model : undefined);
    this.syncProvider(r.modelProvider, r.model);
    this.app.markIdle(this.id);
    const h = await this.hook('session-start', { source: 'clear' });
    await this.inject(h.context || OPENED_NOTE);
    await this.reserveChatName(thread);
    // the host opens the terminal on it — once it is on Codex's disk
    writeFileAtomic(hostFiles(this.id).thread, JSON.stringify({ thread }));
  }

  /**
   * The model and the level of the next turns (`null` — Codex's own). `provider` (T-231) — the QED provider of the model
   * (null — Codex's own, undefined — kept): it reaches Codex only with a new conversation (`startOver`).
   */
  setModel(model: string | null | undefined, effort: CodexEffort | null | undefined, provider?: string | null): SessionInfo | undefined {
    const info = this.app.info(this.id);
    if (!info) return undefined;
    if (model !== undefined) {
      if (model) info.codex_model = model;
      else delete info.codex_model;
    }
    if (provider !== undefined) {
      if (provider) info.codex_provider = provider;
      else delete info.codex_provider;
    }
    if (effort !== undefined) {
      if (effort) info.codex_effort = effort;
      else delete info.codex_effort;
    }
    this.app.changed(info);
    return info;
  }

  /** Another style of answers or profile instructions in the conversation going on: the model gets the new rules as a developer message. */
  async restyle(text: string): Promise<void> {
    if (!text.trim()) return;
    if (!this.rpc || !this.thread) {
      this.pendingRestyles.push(text);
      return;
    }
    await this.inject(text);
  }

  /**
   * Rewinds the conversation to any rewindable item `itemId` (T-078, T-233, T-326):
   * - first user message of a turn, or final item of a completed non-last turn (verified to have no hidden rollout
   *   tail, V7) → native `thread/revert {beforeTurnId}` (zero restart, also strips subsequent compactions);
   * - steer user message inside a turn, any mid-turn agent item (text, tool, multi-file fileChange, agent, answered
   *   question, plan, or before an in-turn compaction), or legacy thread → rollout cut (`rolloutcut.ts`) with a
   *   two-phase `codex-host` reload (~300 ms, same pty/tab) so both memory and TUI reload cleanly from disk.
   * `files`: reverts Codex's `fileChange` edits strictly after the cut point (`undo.ts`), preserving edits made since by
   * the user (including concurrent edits, K4) with a chat note, and rolls files back safely on any rewind failure (V10).
   */
  async rewind(itemId: string, files = false): Promise<{ files: boolean; kept: string[]; warning?: string }> {
    if (this.rewinding) throw new ChatRefusal(409, 'откат уже идёт — подожди пару секунд');
    this.checkCanRewind();
    this.rewinding = true;
    const run = this.queue.then(() => this.rewindNow(itemId, files));
    this.queue = run.catch(() => undefined);
    try {
      return await run;
    } finally {
      this.rewinding = false;
      // P1-15: re-check pending subagent wake queue once rewind completes or fails.
      if (!this.closed && !this.active && !this.sleepWait && !this.held.size && !this.heldPerms.size) {
        this.app.onParentIdleForWake?.(this.id);
      }
    }
  }

  /** Pre-flight & pre-cut guard (V2, V3, K6, КР1): refuses rewind while working, holding a question/permission, queueing a message, or switching thread. */
  private checkCanRewind(expectedThread?: string): void {
    if (this.active) throw new ChatRefusal(409, 'Codex работает → останови его или дождись конца, потом откатывай');
    if (this.hasPendingInput()) throw new ChatRefusal(409, 'в очереди есть отложенное сообщение → дождись отправки или останови ожидание, потом откатывай');
    if (this.heldPerms.size > 0) throw new ChatRefusal(409, 'Codex ждёт разрешения → ответь или отмени запрос, потом откатывай');
    if (this.held.size > 0) throw new ChatRefusal(409, 'Codex ждёт ответ на вопрос → ответь или отмени вопрос, потом откатывай');
    if (!this.rpc || !this.thread || !this.threadLoaded || !this.chatRef) throw new ChatRefusal(409, 'Codex ещё не готов');
    if (expectedThread && this.thread !== expectedThread) throw new ChatRefusal(409, 'разговор Codex сменился во время отката → повтори откат');
  }

  private resolveRewindPlan(chat: CodexChat, itemId: string): CodexRewindPlan {
    if (typeof chat.rewindPlan === 'function') return chat.rewindPlan(itemId);
    // Fallback for lightweight test doubles implementing only `turnOf`.
    const turn = chat.turnOf(itemId);
    return turn ? { ok: true, mode: 'before-turn', turnId: turn, beforeTurnId: turn, rawId: itemId, isUser: true } : { ok: false, reason: 'not-here' };
  }

  private writeRecoveryJournal(rec: RewindRecoveryRecord, strict = false): void {
    const file = hostFiles(this.id).rewind;
    const content = JSON.stringify(rec);
    try {
      if (this.hostOps?.writeRecovery) {
        this.hostOps.writeRecovery(file, content);
      } else {
        fs.mkdirSync(codexHostDir(), { recursive: true });
        writeFileAtomic(file, content);
      }
    } catch (e) {
      if (strict) {
        throw new ChatRefusal(
          409,
          `файлы не вернулись: не удалось записать журнал восстановления (${(e as Error).message}) → откати без файлов; разговор не тронут`,
        );
      }
      this.app.log(`сессия ${this.id}: не удалось записать журнал восстановления файлов отката: ${(e as Error).message}`);
    }
  }

  private clearRecoveryJournal(): void {
    try {
      fs.rmSync(hostFiles(this.id).rewind, { force: true });
    } catch {
      /* ignore */
    }
  }

  private async applyFileUndo(
    changes: readonly FileChange[],
    cwd: string,
    checkBusy: () => void,
    recoveryCtx?: { thread: string; home: string; originalRollout: string | null },
  ): Promise<{ restored: Restored; back: boolean; kept: string[]; recovery: RewindRecoveryRecord | null }> {
    let plan: Awaited<ReturnType<typeof planRestore>>;
    try {
      plan = await planRestore(changes, readFile, (item, file) => this.seen.get(seenKey(item, file)));
    } catch (e) {
      throw new ChatRefusal(409, `файлы не вернулись: правки Codex не прочитаны (${(e as Error).message}) → откати без файлов; разговор не тронут`);
    }
    checkBusy();

    // КР3: persist a crash-recovery journal BEFORE mutating working files on disk so a QED restart mid-rewind
    // restores files cleanly without leaving disk and rollout out of sync.
    let recovery: RewindRecoveryRecord | null = null;
    if (recoveryCtx && plan.writes.size > 0) {
      const preEntries: RewindRecoveryFileEntry[] = [];
      for (const [file, content] of plan.writes) {
        let wasBase64: string | null = null;
        try {
          wasBase64 = (await fs.promises.readFile(file)).toString('base64');
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') continue;
        }
        const wroteHash = fileHash(content === null ? null : Buffer.from(content, 'utf8'));
        preEntries.push({ path: file, wasBase64, wroteHash });
      }
      if (preEntries.length > 0) {
        recovery = {
          id: this.id,
          thread: recoveryCtx.thread,
          cwd,
          home: recoveryCtx.home,
          phase: 'files',
          originalRollout: recoveryCtx.originalRollout,
          cutRollout: null,
          files: preEntries,
        };
        this.writeRecoveryJournal(recovery, true);
      }
    }

    let restored: Restored;
    try {
      restored = await writeRestore(plan.writes, plan.expected);
    } catch (e) {
      this.clearRecoveryJournal();
      throw new ChatRefusal(409, `файлы не вернулись: ${(e as Error).message} → откати без файлов; разговор не тронут`);
    }

    if (recovery) {
      const entries = (restored.entries ?? []).map((en) => ({
        path: en.file,
        wasBase64: en.was ? en.was.toString('base64') : null,
        wroteHash: en.wroteHash,
      }));
      if (entries.length > 0) {
        recovery = { ...recovery, files: entries };
        this.writeRecoveryJournal(recovery);
      } else {
        recovery = null;
        this.clearRecoveryJournal();
      }
    }

    const allKept = [...plan.kept, ...restored.skipped.filter((f) => !plan.kept.includes(f))];
    const back = plan.writes.size - restored.skipped.length > 0;
    return { restored, back, kept: allKept.map((f) => relPath(f, cwd)), recovery };
  }

  private async rollbackFiles(restored: Restored | null, cwd: string): Promise<{ conflicts: string[]; errors: Array<{ file: string; error: string }> }> {
    if (!restored) return { conflicts: [], errors: [] };
    try {
      const notRestored = await restored.undo();
      const errs = (restored.undoErrors ?? []).map((er) => ({ file: relPath(er.file, cwd), error: er.error }));
      const errSet = new Set((restored.undoErrors ?? []).map((er) => er.file));
      const conflicts = notRestored.filter((f) => !errSet.has(f)).map((f) => relPath(f, cwd));
      if (conflicts.length) {
        this.app.log(`сессия ${this.id}: при отмене отката файлы не возвращены, их успели изменить: ${conflicts.join(', ')}`);
      }
      if (errs.length) {
        this.app.log(
          `сессия ${this.id}: при отмене отката не удалось вернуть файлы: ${errs.map((er) => `${er.file} (${er.error})`).join(', ')}`,
        );
      }
      return { conflicts, errors: errs };
    } catch (u) {
      this.app.log(`сессия ${this.id}: файлы после неудачного отката не возвращены как были: ${(u as Error).message}`);
      return { conflicts: [], errors: [{ file: '', error: (u as Error).message }] };
    }
  }

  private async finishRewind(
    chat: CodexChat,
    thread: string,
    cwd: string,
    keptItemIds: ReadonlySet<string> | null,
    opts: { model?: string; restarted: boolean; legacyRolloutFile?: string | null; expect?: ReloadExpectation },
  ): Promise<string | undefined> {
    this.rewindGen++;
    // V3: remove any stale held questions and approvals cleanly from both `held` and `chat`'s foreign maps.
    for (const q of [...this.held.values()]) {
      this.held.delete(q.item.ask ?? '');
      chat.dropItem(q.item.id, false);
    }
    this.cancelHeldApprovals(null, false);
    this.syncAskState();
    this.limitStop = false;
    this.parkedGoOn = false;
    this.pendingAnswer = '';
    chat.pruneRewind?.(keptItemIds, { stopRunningAgents: opts.restarted });

    // V1, ВР1: confirm the chat history actually reloaded AND matches expected rewind boundary (legacy threads fall back to cut rollout).
    let warning: string | undefined;
    let synced = true;
    if (typeof chat.reloadThread === 'function') {
      synced = await chat.reloadThread(thread, opts.model, opts.expect);
    } else {
      await chat.setThread(thread, opts.model);
    }
    if (!synced) {
      if (opts.legacyRolloutFile && fs.existsSync(opts.legacyRolloutFile)) {
        const info = this.app.info(this.id);
        const home = codexHome(info ? { ...process.env, ...this.app.hookEnv(info) } : process.env);
        const freshChain = loadRolloutChain(opts.legacyRolloutFile, home);
        chat.applyDirectHistory?.(thread, rolloutToHistory(freshChain, cwd), opts.model);
      } else {
        // ВР1: the conversation is already rewound — return a warning (HTTP 200) instead of 409 so the user's message
        // text still returns to the input box instead of being lost!
        warning = 'разговор откачен, но лента чата не обновилась → обнови страницу';
      }
    }

    // V5: sync `info.last_message` and `background_kinds` with the post-rewind conversation state.
    const info = this.app.info(this.id);
    if (info) {
      const last = chat.finalText();
      if (last) info.last_message = last.slice(0, LIMITS.lastMessageChars);
      else delete info.last_message;
      if (this.runningAgentCount() === 0) {
        delete info.background_kinds;
        if (info.state === 'background') info.state = 'waiting';
      }
      this.app.changed(info);
    }
    this.leaveIfIdle();
    return warning;
  }

  private resumePayload(thread: string): Record<string, unknown> {
    const info = this.app.info(this.id);
    const params = info ? this.app.threadParams(info) : { cwd: process.cwd() };
    const effective = { ...params, sandbox: this.effectiveSandbox() };
    const catalog = info?.codex_provider && !effective.config?.model_catalog_json ? this.app.providerCatalog?.(info) : undefined;
    return { threadId: thread, excludeTurns: true, ...threadStartParams(withCatalog(effective, catalog)) };
  }

  private async waitForHostAck(ackFile: string, field: 'stopped' | 'server', nonce: string, timeoutMs: number): Promise<{ ok: boolean; error?: string }> {
    if (this.hostOps?.waitAck) return this.hostOps.waitAck(ackFile, field, nonce, timeoutMs);
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      if (this.closed || !this.app.live(this.id)) return { ok: false, error: 'сессия закрыта' };
      const ack = readHostAck(ackFile);
      if (ack?.errorId === nonce) return { ok: false, error: ack.error || 'хост Codex отказал в перезагрузке' };
      if (ack?.[field] === nonce) return { ok: true };
      await new Promise((r) => setTimeout(r, 50));
    }
    return { ok: false };
  }

  /**
   * Two-phase reload through `qed codex-host` (T-326, K2, K3, K5, K6, КР1, КР2, КР4): stops TUI and app-server so the
   * rollout cut runs without open file handles or in-memory thread caches, starts a fresh app-server, reconnects and runs
   * `thread/resume`, then signals `reloadDone` so the host reopens TUI strictly after resume. Always classifies the
   * resulting `CutState` (`original_restored` | `cut_active` | `unknown`) and closes any unloaded transport on error.
   */
  private async reloadWithCut(
    thread: string,
    home: string,
    originalRollout: string | null,
    applyCut: () => Promise<AppliedRolloutCut>,
    beforeStop: () => void,
    onCutCommitted?: (applied: AppliedRolloutCut) => void,
    onCutRestored?: () => void,
  ): Promise<{ model?: string; applied: AppliedRolloutCut }> {
    const files = hostFiles(this.id);
    const writeSignal = (content: string) => {
      if (this.hostOps?.writeSignal) this.hostOps.writeSignal(files.thread, content);
      else writeFileAtomic(files.thread, content);
    };
    const clearSignalSafe = () => {
      try {
        writeSignal(JSON.stringify({ thread }));
      } catch (e) {
        this.app.log(`сессия ${this.id}: не удалось снять сигнал перезагрузки Codex: ${(e as Error).message}`);
      }
    };
    const waitReadyOp = (ms: number) => (this.hostOps?.waitReady ? this.hostOps.waitReady(ms) : this.waitReady(ms));
    const connectOp = () => (this.hostOps?.connect ? this.hostOps.connect() : this.connect());

    const dropTransport = () => {
      const cur = this.rpc;
      this.rpc = null;
      this.threadLoaded = false;
      cur?.close();
    };

    const resumeFresh = async (): Promise<{ model?: string }> => {
      const rpc = this.rpc;
      if (!rpc) throw new Error('Codex не подключён');
      try {
        const r = await this.openThread(rpc, 'thread/resume', this.resumePayload(thread));
        this.threadLoaded = true;
        this.syncProvider(r.modelProvider, r.model);
        return { model: typeof r.model === 'string' ? r.model : undefined };
      } catch (e) {
        // КР1: never leave a connected transport whose thread failed to load!
        if (this.rpc === rpc) dropTransport();
        else this.threadLoaded = false;
        throw e;
      }
    };

    const heartbeatMs = Math.max(20, this.hostOps?.heartbeatMs ?? 5_000);
    const startHeartbeat = (curNonce: string, phase: 'stop' | 'server'): (() => void) => {
      let stopped = false;
      const timer = setInterval(() => {
        if (stopped || this.closed) return;
        try {
          writeSignal(JSON.stringify({ thread, reload: { id: curNonce, phase, ts: Date.now() } }));
        } catch {
          /* ignore transient heartbeat write failure */
        }
      }, heartbeatMs);
      timer.unref?.();
      return () => {
        stopped = true;
        clearInterval(timer);
      };
    };

    const stopHost = async (nonce: string): Promise<{ ok: boolean; error?: string }> => {
      writeSignal(JSON.stringify({ thread, reload: { id: nonce, phase: 'stop', ts: Date.now() } }));
      dropTransport();
      return this.waitForHostAck(files.ack, 'stopped', nonce, 15_000);
    };

    const startServer = async (nonce: string): Promise<void> => {
      writeSignal(JSON.stringify({ thread, reload: { id: nonce, phase: 'server', ts: Date.now() } }));
      const ack = await this.waitForHostAck(files.ack, 'server', nonce, 10_000);
      if (!ack.ok) throw new Error(ack.error || 'хост Codex не подтвердил запуск сервера после отката');
      const stopHb = startHeartbeat(nonce, 'server');
      try {
        if (!(await waitReadyOp(READY_WAIT_MS))) throw new Error('сервер Codex не ответил после отката');
        await connectOp();
      } finally {
        stopHb();
      }
    };

    const ensureConnected = async (): Promise<boolean> => {
      if (this.closed || !this.app.live(this.id)) return false;
      if (this.rpc && this.threadLoaded) return true;
      if (this.rpc) dropTransport();
      try {
        if (await waitReadyOp(5_000)) {
          await connectOp();
          if (this.rpc) {
            await resumeFresh();
            return this.threadLoaded;
          }
        }
      } catch (e) {
        this.app.log(`сессия ${this.id}: не удалось вернуть связь с Codex после ошибки отката: ${(e as Error).message}`);
      }
      return false;
    };

    // K6: re-verify right before signaling stop that no turn/question/thread switch occurred during planning.
    beforeStop();
    this.reloading = true;
    const nonce = randomUUID();
    let applied: AppliedRolloutCut | null = null;
    try {
      let stopRes: { ok: boolean; error?: string };
      try {
        stopRes = await stopHost(nonce);
      } catch (e) {
        clearSignalSafe();
        await ensureConnected();
        throw new RewindCutError(`не удалось перезагрузить хост Codex (${(e as Error).message}) → повтори откат`, 'original_restored', 409);
      }

      if (!stopRes.ok) {
        clearSignalSafe();
        await ensureConnected();
        throw new RewindCutError(
          stopRes.error
            ? `перезагрузка Codex не прошла: ${stopRes.error} → перезапусти сессию Codex и повтори откат`
            : 'хост Codex не ответил на перезагрузку → перезапусти сессию Codex и повтори откат',
          'original_restored',
          409,
        );
      }

      // КР4: check right before touching disk that the host did NOT time out and abort this nonce!
      if (!this.hostOps?.waitAck) {
        const ackNow = readHostAck(files.ack);
        if (ackNow?.errorId === nonce) {
          clearSignalSafe();
          await ensureConnected();
          throw new RewindCutError(
            `перезагрузка Codex отменена хостом: ${ackNow.error || 'превышено время ожидания'} → повтори откат`,
            'original_restored',
            409,
          );
        }
      }

      // КР4: refresh `reload.ts` heartbeat while `applyCut()` runs so long cuts never race the host's idle timeout!
      const stopCutHb = startHeartbeat(nonce, 'stop');
      try {
        applied = await applyCut();
        onCutCommitted?.(applied);
      } catch (e) {
        stopCutHb();
        // КР2: preserve typed `cutState` from `applyRolloutCut` (e.g. legacy double-fault `'unknown'`).
        const errState: CutState = e instanceof RolloutCutStateError ? e.cutState : 'original_restored';
        await startServer(nonce).catch((se: unknown) => this.app.log(`сессия ${this.id}: не удалось перезапустить Codex после сбоя среза: ${(se as Error).message}`));
        if (this.rpc) await resumeFresh().catch((re: unknown) => this.app.log(`сессия ${this.id}: не удалось возобновить разговор Codex после сбоя среза: ${(re as Error).message}`));
        clearSignalSafe();
        throw new RewindCutError((e as Error).message, errState, e instanceof ChatRefusal ? e.status : undefined);
      } finally {
        stopCutHb();
      }

      try {
        await startServer(nonce);
        const stopResumeHb = startHeartbeat(nonce, 'server');
        let resumed: { model?: string };
        try {
          resumed = await resumeFresh();
        } finally {
          stopResumeHb();
        }
        // КР4: explicitly confirm resume finished BEFORE host spawns TUI.
        writeSignal(JSON.stringify({ thread, reloadDone: nonce }));
        return { ...resumed, applied };
      } catch (e) {
        // K2, КР1, КР2: ALWAYS attempt `applied.restore()` and clean transport recovery, then classify actual CutState.
        const rollbackNonce = randomUUID();
        let stoppedAgain = false;
        try {
          const rStop = await stopHost(rollbackNonce);
          stoppedAgain = rStop.ok;
        } catch (se) {
          this.app.log(`сессия ${this.id}: не удалось остановить Codex для отмены среза: ${(se as Error).message}`);
        }
        let restoreErr: Error | null = null;
        try {
          await applied.restore();
          onCutRestored?.();
        } catch (r) {
          restoreErr = r as Error;
          this.app.log(`сессия ${this.id}: откат файла разговора не возвращён: ${restoreErr.message}`);
        }
        if (stoppedAgain) {
          await startServer(rollbackNonce).catch((se: unknown) => this.app.log(`сессия ${this.id}: сервер Codex не поднялся после отмены среза: ${(se as Error).message}`));
          if (this.rpc) await resumeFresh().catch((re: unknown) => this.app.log(`сессия ${this.id}: разговор Codex не возобновлён после отмены среза: ${(re as Error).message}`));
        } else {
          await ensureConnected();
        }
        clearSignalSafe();
        if (restoreErr) {
          let cutState: CutState = 'unknown';
          if (applied.branchPath) {
            const actual = readThreadRolloutPath(home, thread);
            if (actual && sameFsPath(actual, applied.branchPath)) cutState = 'cut_active';
            else if (actual && originalRollout && sameFsPath(actual, originalRollout)) cutState = 'original_restored';
          }
          throw new RewindCutError(`${(e as Error).message}; отмена среза не удалась: ${restoreErr.message}`, cutState);
        }
        throw new RewindCutError((e as Error).message, 'original_restored', e instanceof ChatRefusal ? e.status : undefined);
      }
    } finally {
      this.reloading = false;
      // K2, КР1: never leave a live session permanently disconnected or without a loaded thread after a failed reload.
      if (!this.closed && this.app.live(this.id) && (!this.rpc || !this.threadLoaded)) {
        if (this.rpc && !this.threadLoaded) dropTransport();
        this.reconnect();
      }
    }
  }

  private async locateActiveRollout(rpc: CodexRpc, thread: string, home: string): Promise<string | null> {
    try {
      const rd = obj(await rpc.request('thread/read', { threadId: thread }));
      const p = obj(rd.thread).path;
      if (typeof p === 'string' && p) {
        const cleaned = stripWinExtended(p);
        if (fs.existsSync(cleaned)) return cleaned;
      }
    } catch {
      /* fall back to state DB / filesystem lookup */
    }
    const fromDb = readThreadRolloutPath(home, thread);
    return fromDb && fs.existsSync(fromDb) ? fromDb : null;
  }

  private async rewindNow(itemId: string, files: boolean): Promise<{ files: boolean; kept: string[]; warning?: string }> {
    this.checkCanRewind();
    const rpc = this.rpc!;
    const thread = this.thread!;
    const chat = this.chatRef!;
    const checkBusy = () => this.checkCanRewind(thread);

    let plan = this.resolveRewindPlan(chat, itemId);
    if (!plan.ok) {
      throw new ChatRefusal(409, plan.reason === 'gone' ? REWIND_GONE : 'это место откатить нельзя → выбери сообщение или ответ рядом');
    }

    const info = this.app.info(this.id);
    const cwd = info?.cwd ?? process.cwd();
    const env = info ? { ...process.env, ...this.app.hookEnv(info) } : process.env;
    const home = codexHome(env);

    // V7, ВР3, ВР4: inspect the real rollout before taking a fast path (`noop` or native `thread/revert`) so
    // hidden post-`task_complete` compactions, `developer` records, unclosed calls, and per-prompt QED developer
    // injections right before `beforeTurnId` are never skipped or left orphaned.
    let preloaded: { chain: RolloutChain; cutPlan: RolloutCutPlan } | null = null;
    let cachedChain: RolloutChain | null = null;
    let originalRollout: string | null = null;
    let forceRolloutCut = false;

    const loadActiveChain = async (): Promise<RolloutChain | null> => {
      if (cachedChain) return cachedChain;
      originalRollout = await this.locateActiveRollout(rpc, thread, home);
      if (!originalRollout) return null;
      cachedChain = loadRolloutChain(originalRollout, home);
      return cachedChain;
    };

    const unclosedError = (p: RolloutCutPlan) =>
      new ChatRefusal(
        409,
        p.unclosedReason === 'steer-open-call'
          ? 'перед этим сообщением ещё выполнялся параллельный вызов инструмента → выбери точку до или после него'
          : 'это место нельзя безопасно откатить: в этом ходе есть незавершённый вызов инструмента → выбери сообщение или шаг рядом',
      );

    if ((plan.mode === 'before-turn' || plan.mode === 'noop') && !plan.isUser) {
      const chain = await loadActiveChain();
      if (chain) {
        const probe = planRolloutCut(chain, { mode: 'through-item', turnId: plan.turnId, itemId: plan.rawId });
        if (probe?.unclosedCall) throw unclosedError(probe);
        if (probe && hasSignificantTailInTurn(chain, plan.turnId, probe.cutIdx)) {
          plan = { ok: true, mode: 'through-item', turnId: plan.turnId, rawId: plan.rawId, isUser: false };
          preloaded = { chain, cutPlan: probe };
        }
      }
    }

    if (plan.mode === 'noop') return { files: false, kept: [] };

    if (plan.mode === 'before-turn') {
      const chain = await loadActiveChain();
      if (chain && hasPerPromptDeveloperBeforeTurn(chain, plan.beforeTurnId)) {
        const planned = planRolloutCut(chain, { mode: 'before-turn', turnId: plan.beforeTurnId });
        if (planned) {
          preloaded = { chain, cutPlan: planned };
          forceRolloutCut = true;
        }
      }
    }

    let restored: Restored | null = null;
    let recovery: RewindRecoveryRecord | null = null;
    let back = false;
    let kept: string[] = [];
    let conversationCut = false;

    // V10, КР2, КР3: outer catch rolls back files ONLY when `cutState === 'original_restored'` (never overwriting
    // files when a SQLite/branch cut stayed active), and keeps `<id>.rewind.json` in sync across phases.
    try {
      // Fast path: whole-turn boundary via native `thread/revert` (no restart, handles `/compact` and empty chat too).
      if (plan.mode === 'before-turn' && !forceRolloutCut) {
        let legacyFallback = false;
        if (files) {
          let history: CodexHistory | null = null;
          try {
            history = await readHistory((m, p) => rpc.request(m, p), thread);
          } catch (e) {
            const msg = (e as Error).message;
            if (/only supports paginated|not supported/i.test(msg)) {
              legacyFallback = true;
            } else {
              throw new ChatRefusal(409, `файлы не вернулись: правки Codex не прочитаны (${msg}) → откати без файлов; разговор не тронут`);
            }
          }
          if (history) {
            const undone = await this.applyFileUndo(changesFrom(history, plan.beforeTurnId, cwd), cwd, checkBusy, {
              thread,
              home,
              originalRollout,
            });
            restored = undone.restored;
            recovery = undone.recovery;
            back = undone.back;
            kept = undone.kept;
          }
        }
        if (!legacyFallback) {
          checkBusy();
          const preRevertRollout = originalRollout ?? readThreadRolloutPath(home, thread);
          try {
            await rpc.request('thread/revert', { threadId: thread, beforeTurnId: plan.beforeTurnId });
            conversationCut = true;
            if (recovery) {
              recovery = { ...recovery, phase: 'cut' };
              this.writeRecoveryJournal(recovery);
            }
          } catch (e) {
            const msg = (e as Error).message;
            if (/only supports paginated threads/i.test(msg)) {
              legacyFallback = true;
            } else {
              // КР2: before rolling back working files on a `thread/revert` RPC error/disconnect/timeout, verify
              // whether SQLite or the thread history actually switched to the reverted branch!
              let revertState: CutState = 'original_restored';
              const postRollout = readThreadRolloutPath(home, thread);
              if (preRevertRollout) {
                if (postRollout && !sameFsPath(postRollout, preRevertRollout)) {
                  revertState = 'cut_active';
                } else if (!postRollout) {
                  revertState = 'unknown';
                }
              } else if (this.rpc !== rpc || /закрыт|прерван|timeout|таймаут|closed|disconnect/i.test(msg)) {
                revertState = 'unknown';
              }
              if (revertState === 'original_restored' && this.rpc === rpc && preRevertRollout === null) {
                try {
                  const checkHist = await readHistory((m, p) => rpc.request(m, p), thread);
                  if (!checkHist.turns.some((t) => t.id === plan.beforeTurnId)) revertState = 'cut_active';
                } catch {
                  /* explicit RPC rejection with no rollout on disk -> stays original_restored */
                }
              }
              if (revertState === 'cut_active') {
                conversationCut = true;
                if (recovery) {
                  recovery = { ...recovery, phase: 'cut' };
                  this.writeRecoveryJournal(recovery);
                }
              }
              throw new RewindCutError(msg, revertState);
            }
          }
        }
        if (!legacyFallback) {
          this.clearRecoveryJournal();
          const warning = await this.finishRewind(chat, thread, cwd, null, {
            restarted: false,
            expect: { droppedTurnId: plan.beforeTurnId },
          });
          if (kept.length) chat.noteNow({ kind: 'note', id: `rewind-kept:${randomUUID()}`, at: new Date().toISOString(), note: 'info', text: keptNote(kept) });
          return { files: back, kept, ...(warning ? { warning } : {}) };
        }
      }

      // Mid-turn / arbitrary-item path (or legacy thread / ВР4 developer-strip fallback): cut the rollout and reload via `codex-host`.
      let chain: RolloutChain;
      let cutPlan: RolloutCutPlan;
      if (preloaded) {
        chain = preloaded.chain;
        cutPlan = preloaded.cutPlan;
      } else {
        const loaded = await loadActiveChain();
        if (!loaded) {
          throw new ChatRefusal(409, 'файл разговора Codex не найден → это место сейчас откатить нельзя');
        }
        chain = loaded;
        const cutTarget =
          plan.mode === 'before-turn'
            ? ({ mode: 'before-turn', turnId: plan.beforeTurnId } as const)
            : plan.mode === 'before-user'
              ? ({ mode: 'before-user', turnId: plan.turnId, itemId: plan.rawId } as const)
              : ({ mode: 'through-item', turnId: plan.turnId, itemId: plan.rawId } as const);
        const planned = planRolloutCut(chain, cutTarget);
        if (!planned) {
          throw new ChatRefusal(409, 'это место не найдено в файле разговора Codex → выбери сообщение или ответ рядом');
        }
        cutPlan = planned;
      }
      if (cutPlan.unclosedCall) {
        throw unclosedError(cutPlan);
      }
      if (cutPlan.isNoop) {
        if (restored) {
          const rb = await this.rollbackFiles(restored, cwd);
          if (!rb.errors.length) this.clearRecoveryJournal();
        } else {
          this.clearRecoveryJournal();
        }
        return { files: false, kept: [] };
      }

      if (files && !restored) {
        let changes: FileChange[];
        try {
          const history = await readHistory((m, p) => rpc.request(m, p), thread);
          changes = cutPlan.toEmpty
            ? changesAfterCut(history, null, cutPlan.keptItemIds, cwd)
            : plan.mode === 'before-turn'
              ? changesFrom(history, plan.beforeTurnId, cwd)
              : changesAfterCut(history, cutPlan.turnId, cutPlan.keptItemIds, cwd);
        } catch {
          // Legacy threads do not support `thread/items/list`: extract FileChange diffs directly from the rollout chain.
          changes = cutPlan.droppedRolloutChanges(cwd);
        }
        const undone = await this.applyFileUndo(changes, cwd, checkBusy, {
          thread,
          home,
          originalRollout: chain.activeFile,
        });
        restored = undone.restored;
        recovery = undone.recovery;
        back = undone.back;
        kept = undone.kept;
      }

      const reloaded = await this.reloadWithCut(
        thread,
        home,
        chain.activeFile,
        () => applyRolloutCut(home, thread, chain, cutPlan),
        checkBusy,
        (applied) => {
          if (recovery) {
            recovery = { ...recovery, phase: 'cut', cutRollout: applied.branchPath };
            this.writeRecoveryJournal(recovery);
          }
        },
        () => {
          if (recovery) {
            recovery = { ...recovery, phase: 'files', cutRollout: null };
            this.writeRecoveryJournal(recovery);
          }
        },
      );
      conversationCut = true;
      this.clearRecoveryJournal();
      const expect: ReloadExpectation | undefined = cutPlan.toEmpty
        ? { maxTurns: 0 }
        : plan.mode === 'before-turn'
          ? { droppedTurnId: plan.beforeTurnId }
          : cutPlan.droppedItemIds.size > 0
            ? { droppedIds: cutPlan.droppedItemIds }
            : undefined;
      const warning = await this.finishRewind(chat, thread, cwd, cutPlan.keptItemIds, {
        model: reloaded.model ?? this.model ?? undefined,
        restarted: true,
        legacyRolloutFile: reloaded.applied.branchPath ? null : chain.activeFile,
        expect,
      });
      if (kept.length) chat.noteNow({ kind: 'note', id: `rewind-kept:${randomUUID()}`, at: new Date().toISOString(), note: 'info', text: keptNote(kept) });
      return { files: back, kept, ...(warning ? { warning } : {}) };
    } catch (e) {
      const cutState: CutState = e instanceof RewindCutError ? e.cutState : conversationCut ? 'cut_active' : 'original_restored';
      if (cutState === 'original_restored') {
        if (restored) {
          const rb = await this.rollbackFiles(restored, cwd);
          if (!rb.errors.length) this.clearRecoveryJournal();
          const extras: string[] = [];
          if (rb.conflicts.length) extras.push(`файлы ${rb.conflicts.join(', ')} успели измениться на диске и не были перезаписаны`);
          if (rb.errors.length) extras.push(`не удалось вернуть: ${rb.errors.map((er) => `${er.file || 'файл'} (${er.error})`).join(', ')}`);
          if (extras.length) {
            const suffix = extras.join('; ');
            if (e instanceof ChatRefusal) throw new ChatRefusal(e.status, `${e.message} (${suffix})`);
            if (e instanceof RewindCutError && e.httpStatus) throw new ChatRefusal(e.httpStatus, `${e.message} (${suffix})`);
            throw new Error(`${(e as Error).message} (${suffix})`);
          }
        } else {
          this.clearRecoveryJournal();
        }
        if (e instanceof RewindCutError && e.httpStatus) throw new ChatRefusal(e.httpStatus, e.message);
        throw e;
      }
      if (cutState === 'cut_active') {
        this.clearRecoveryJournal();
        if (e instanceof ChatRefusal) throw e;
        void chat.reloadThread?.(thread).catch(() => undefined);
        throw new ChatRefusal(409, `разговор урезан, но восстановить исходную ветку не удалось (${(e as Error).message}) → обнови страницу`);
      }
      // cutState === 'unknown': do not blindly overwrite user files when active branch cannot be determined,
      // and persist `phase: 'unknown'` so `recoverInterruptedRewind()` after restart never treats an earlier
      // `phase: 'files'` record as an uncommitted cut and reverts files behind the user's back.
      if (recovery) {
        recovery = { ...recovery, phase: 'unknown' };
        this.writeRecoveryJournal(recovery);
      }
      throw new ChatRefusal(409, `состояние отката Codex не определено (${(e as Error).message}) → проверь файлы и обнови страницу`);
    }
  }

  // ---------- the model's questions and approval requests (T-229, T-348) -----------------------------------

  /** The board answered a question held (`ChatAnswerRequest`): true — it was this session's. */
  answer(ask: string, answers: Record<string, unknown> | undefined): boolean {
    const q = this.held.get(ask);
    if (!q) return false;
    // checked before the question is let go: a malformed answer leaves it waiting (review T-229)
    if (answers !== undefined && (typeof answers !== 'object' || answers === null || Object.values(answers).some((v) => typeof v !== 'string'))) {
      throw new ChatRefusal(400, 'ответ: по вопросу — строка');
    }
    this.held.delete(ask);
    const out: Record<string, { answers: string[] }> = {};
    for (const [question, value] of Object.entries((answers ?? {}) as Record<string, string>)) {
      const id = q.ids.get(question);
      // one choice per question (`multiSelect: false`): the person's words go whole, commas and all
      if (id) out[id] = { answers: value ? [value] : [] };
    }
    this.rpc?.respond(q.req.id, { answers: out });
    const item: ChatQuestionItem = { ...q.item, answers: (answers ?? {}) as Record<string, string> };
    delete item.ask;
    this.chatRef?.putItem(item);
    this.syncAskState();
    return true;
  }

  /**
   * The board approved or denied a held Codex permission request (`ChatAnswerRequest.approve`, T-348).
   * Enforces exactly-once delivery, re-checks policy tightening, and distinguishes prior outcomes with 409.
   */
  permit(ask: string, approve: boolean, _feedback?: string): boolean {
    const p = this.heldPerms.get(ask);
    if (!p) {
      const closed = this.closedAsks.get(ask);
      if (closed !== undefined) throw new ChatRefusal(409, approvalClosedMessage(closed));
      return false;
    }
    const sandbox = this.effectiveSandbox();
    if (approve && sandbox === 'read-only') {
      const restricted = this.effectiveAccessLevel() === 'read-only' ? 'read-only' : 'sandbox';
      const cwd = this.app.info(this.id)?.cwd;
      if (classifyCodexReadOnlyApproval(p.method, p.req.params, { level: restricted, cwd, allowFull: false }) === 'deny') {
        this.heldPerms.delete(ask);
        this.heldPermByKey.delete(p.key);
        if (p.timer) clearTimeout(p.timer);
        if (this.rpc) this.sendApprovalWire(this.rpc, p.req.id, p.method, p.req.params, 'policy_denied', sandbox);
        this.rememberSettled(p.key, 'policy_denied', p.reqIds, false);
        this.rememberClosedAsk(ask, 'policy_denied');
        this.syncAskState();
        throw new ChatRefusal(409, approvalClosedMessage('policy_denied'));
      }
    }
    if (approve && (p.method === 'item/commandExecution/requestApproval' || p.method === 'item/fileChange/requestApproval') && !hasAcceptDecision(p.req.params)) {
      this.heldPerms.delete(ask);
      this.heldPermByKey.delete(p.key);
      if (p.timer) clearTimeout(p.timer);
      if (this.rpc) this.sendApprovalWire(this.rpc, p.req.id, p.method, p.req.params, 'unavailable', sandbox);
      this.rememberSettled(p.key, 'unavailable', p.reqIds, false);
      this.rememberClosedAsk(ask, 'unavailable');
      this.syncAskState();
      throw new ChatRefusal(409, approvalClosedMessage('unavailable'));
    }
    // Exactly-once atomic removal BEFORE wire send so concurrent board clicks get 409.
    this.heldPerms.delete(ask);
    this.heldPermByKey.delete(p.key);
    if (p.timer) clearTimeout(p.timer);
    const outcome: CodexApprovalOutcome = approve ? 'approved' : 'user_denied';
    const sent = this.rpc ? this.sendApprovalWire(this.rpc, p.req.id, p.method, p.req.params, outcome, sandbox) : false;
    if (!sent) {
      this.rememberSettled(p.key, 'failed', p.reqIds, false);
      this.rememberClosedAsk(ask, 'failed');
      this.app.log(`сессия ${this.id}: ответ на запрос разрешения Codex (${p.method}) не доставлен — сбой связи`);
      this.syncAskState();
      throw new ChatRefusal(409, approvalClosedMessage('failed'));
    }
    this.rememberSettled(p.key, outcome, p.reqIds, false);
    this.rememberClosedAsk(ask, outcome);
    this.syncAskState();
    return true;
  }

  /**
   * «Ответить в терминале»: Codex's terminal got the same question/approval (every client of the thread does) — the
   * first answer counts. For a question, the chat card lets it go; for a permission, the prompt stays open on both
   * until either client resolves it (headless child subagents have no terminal).
   */
  toTerminal(ask: string): boolean {
    const q = this.held.get(ask);
    if (q) {
      const item: ChatQuestionItem = { ...q.item };
      delete item.ask;
      q.item = item;
      this.chatRef?.putItem(item);
      return true;
    }
    if (this.heldPerms.has(ask)) {
      if (this.isSubagent()) throw new ChatRefusal(409, 'у субагента Codex нет окна терминала — ответь кнопками в чате');
      return true;
    }
    const closed = this.closedAsks.get(ask);
    if (closed !== undefined) throw new ChatRefusal(409, approvalClosedMessage(closed));
    return false;
  }

  /** The first question held, for the session's `last_ask`; null — none. */
  heldQuestion(): string | null {
    const first = [...this.held.values()].find((q) => !!q.item.ask);
    return first ? (first.item.questions[0]?.question ?? 'Codex спрашивает') : null;
  }

  /** The oldest interactive permission held for this session (`SessionInfo.permission`); null — none. */
  heldPermission(): SessionPermission | null {
    const first = this.heldPerms.values().next().value;
    return first ? { ...first.view } : null;
  }

  /** True while this session holds an open question or approval request waiting for the owner. */
  hasOpenAsk(): boolean {
    return this.heldPerms.size > 0 || !!this.heldQuestion();
  }

  private dropQuestion(q: HeldQuestion, gone: boolean): void {
    for (const [k, v] of this.held) if (v === q) this.held.delete(k);
    if (!gone) return;
    const item: ChatQuestionItem = { ...q.item, declined: true };
    delete item.ask;
    this.chatRef?.putItem(item);
  }

  private syncAskState(): void {
    const info = this.app.info(this.id);
    if (!info) return;
    if (!isLiveState(info.state)) {
      if (info.permission !== undefined) {
        delete info.permission;
        this.app.changed(info);
      }
      return;
    }
    const perm = this.heldPermission();
    if (perm) {
      info.state = 'needs_input';
      info.permission = perm;
      delete info.background_kinds;
      delete info.last_ask;
      this.app.changed(info);
      return;
    }
    const hadPerm = info.permission !== undefined;
    delete info.permission;
    const ask = this.heldQuestion();
    if (ask) {
      info.state = 'waiting';
      delete info.background_kinds;
      info.last_ask = shorten(ask, 200);
      this.app.changed(info);
    } else if (info.state === 'needs_input' || info.state === 'waiting') {
      info.state = this.active ? 'running' : 'waiting';
      delete info.last_ask;
      this.app.changed(info);
      if (!this.active && !this.sleepWait && !this.held.size && !this.heldPerms.size) {
        this.app.onParentIdleForWake?.(this.id);
      }
    } else if (hadPerm) {
      this.app.changed(info);
      if (!this.active && !this.sleepWait && !this.held.size && !this.heldPerms.size) {
        this.app.onParentIdleForWake?.(this.id);
      }
    }
  }

  private rememberSettled(key: string, outcome: CodexApprovalOutcome, reqIds: Iterable<number | string>, confirmed: boolean): void {
    this.settledApprovals.delete(key);
    this.settledApprovals.set(key, { outcome, reqIds: new Set(reqIds), confirmed });
    while (this.settledApprovals.size > SETTLED_APPROVALS_MAX) {
      const oldest = this.settledApprovals.keys().next().value;
      if (oldest === undefined) break;
      this.settledApprovals.delete(oldest);
    }
  }

  private rememberClosedAsk(ask: string, outcome: CodexApprovalOutcome): void {
    this.closedAsks.delete(ask);
    this.closedAsks.set(ask, outcome);
    while (this.closedAsks.size > SETTLED_APPROVALS_MAX) {
      const oldest = this.closedAsks.keys().next().value;
      if (oldest === undefined) break;
      this.closedAsks.delete(oldest);
    }
  }

  private sendApprovalWire(
    rpc: CodexRpc,
    reqId: number | string,
    method: CodexApprovalMethod,
    params: unknown,
    outcome: CodexApprovalOutcome,
    sandbox: CodexSandbox,
  ): boolean {
    const wire = approvalWireResponse(method, params, outcome, sandbox);
    if (wire.kind === 'respond') return rpc.respond(reqId, wire.result);
    if (wire.kind === 'fail') return rpc.fail(reqId, wire.message, wire.code);
    return true;
  }

  private settleImmediate(
    rpc: CodexRpc,
    req: ServerRequest,
    method: CodexApprovalMethod,
    key: string,
    outcome: CodexApprovalOutcome,
    sandbox: CodexSandbox,
  ): void {
    const sent = this.sendApprovalWire(rpc, req.id, method, req.params, outcome, sandbox);
    const finalOutcome: CodexApprovalOutcome = sent ? outcome : 'failed';
    this.rememberSettled(key, finalOutcome, [req.id], false);
    if (finalOutcome !== 'approved') {
      this.app.log(`сессия ${this.id}: запрос Codex (${method}) — ${approvalOutcomeLog(finalOutcome)}`);
    }
  }

  private expirePermission(ask: string): void {
    const p = this.heldPerms.get(ask);
    if (!p) return;
    this.heldPerms.delete(ask);
    this.heldPermByKey.delete(p.key);
    if (p.timer) clearTimeout(p.timer);
    const rpc = this.rpc;
    const sent = rpc ? this.sendApprovalWire(rpc, p.req.id, p.method, p.req.params, 'timed_out', this.sandbox) : false;
    const outcome: CodexApprovalOutcome = sent ? 'timed_out' : 'failed';
    this.rememberSettled(p.key, outcome, p.reqIds, false);
    this.rememberClosedAsk(ask, outcome);
    this.app.log(`сессия ${this.id}: запрос Codex (${p.method}) — ${approvalOutcomeLog(outcome)}`);
    this.syncAskState();
  }

  private cancelHeldApprovals(turnId: string | null, sendWire: boolean): void {
    const rpc = sendWire ? this.rpc : null;
    let changed = false;
    for (const p of [...this.heldPerms.values()]) {
      if (turnId !== null && p.turnId !== turnId && !(p.turnId === null && p.threadId === this.thread)) continue;
      this.heldPerms.delete(p.ask);
      this.heldPermByKey.delete(p.key);
      if (p.timer) clearTimeout(p.timer);
      const sent = rpc ? this.sendApprovalWire(rpc, p.req.id, p.method, p.req.params, 'cancelled', this.sandbox) : true;
      const outcome: CodexApprovalOutcome = sent ? 'cancelled' : 'failed';
      this.rememberSettled(p.key, outcome, p.reqIds, !sendWire);
      this.rememberClosedAsk(p.ask, outcome);
      this.app.log(`сессия ${this.id}: запрос Codex (${p.method}) — ${approvalOutcomeLog(outcome)}`);
      changed = true;
    }
    if (changed) this.syncAskState();
  }

  private clearPendingApprovalsLocally(outcome: CodexApprovalOutcome): void {
    for (const p of this.heldPerms.values()) {
      if (p.timer) clearTimeout(p.timer);
      this.rememberSettled(p.key, outcome, p.reqIds, false);
      this.rememberClosedAsk(p.ask, outcome);
    }
    this.heldPerms.clear();
    this.heldPermByKey.clear();
    const info = this.app.info(this.id);
    if (info && info.permission !== undefined) {
      delete info.permission;
      this.app.changed(info);
    }
  }

  private failPendingApprovalsOnDisconnect(): void {
    const hadPending = this.heldPerms.size > 0;
    for (const p of this.heldPerms.values()) {
      if (p.timer) clearTimeout(p.timer);
      this.rememberSettled(p.key, 'failed', p.reqIds, false);
      this.rememberClosedAsk(p.ask, 'failed');
      this.app.log(`сессия ${this.id}: запрос Codex (${p.method}) — ${approvalOutcomeLog('failed')}`);
    }
    this.heldPerms.clear();
    this.heldPermByKey.clear();
    // Unconfirmed user decisions sent right before socket drop become `failed` so reconnect redelivery prompts safely.
    for (const entry of this.settledApprovals.values()) {
      if (!entry.confirmed && (entry.outcome === 'approved' || entry.outcome === 'user_denied')) {
        entry.outcome = 'failed';
      }
    }
    if (hadPending) this.syncAskState();
  }

  private cacheFileChange(itemId: string, changes: CachedFileChange[]): void {
    if (!itemId || !changes.length) return;
    this.fileChanges.delete(itemId);
    this.fileChanges.set(itemId, changes);
    while (this.fileChanges.size > FILE_CHANGES_CACHE_MAX) {
      const oldest = this.fileChanges.keys().next().value;
      if (oldest === undefined) break;
      this.fileChanges.delete(oldest);
    }
    const cwd = this.app.info(this.id)?.cwd ?? process.cwd();
    const guard = this.app.homeGuard?.(cwd) ?? null;
    const sandbox = this.effectiveSandbox();
    let updated = false;
    for (const p of [...this.heldPerms.values()]) {
      if (p.method !== 'item/fileChange/requestApproval' || p.itemId !== itemId) continue;
      if (guard) {
        const verdict = checkCodexApprovalHomeGuard(p.method, p.req.params, changes, cwd, guard);
        if (!verdict.allow) {
          this.heldPerms.delete(p.ask);
          this.heldPermByKey.delete(p.key);
          if (p.timer) clearTimeout(p.timer);
          if (this.rpc) this.sendApprovalWire(this.rpc, p.req.id, p.method, p.req.params, 'policy_denied', sandbox);
          this.rememberSettled(p.key, 'policy_denied', p.reqIds, false);
          this.rememberClosedAsk(p.ask, 'policy_denied');
          this.app.log(`сессия ${this.id}: запрос Codex (${p.method}) запрещён защитой домашней папки (${verdict.target})`);
          void this.inject(verdict.reason);
          updated = true;
          continue;
        }
      }
      p.view = buildApprovalView({
        ask: p.ask,
        method: p.method,
        params: p.req.params,
        cwd,
        cachedFiles: changes,
        ...(p.view.agent !== undefined ? { agent: p.view.agent } : {}),
      });
      updated = true;
    }
    if (updated) this.syncAskState();
  }

  private async hydrateFileChangeView(perm: HeldPermission): Promise<void> {
    const rpc = this.rpc;
    if (!rpc || !perm.threadId || !perm.turnId || !perm.itemId) return;
    try {
      const res: { data?: unknown[] } = await rpc.request('thread/items/list', {
        threadId: perm.threadId,
        turnId: perm.turnId,
        limit: HISTORY_PAGE,
      });
      if (!this.heldPerms.has(perm.ask)) return;
      for (const entry of Array.isArray(res.data) ? res.data : []) {
        const it = obj(obj(entry).item);
        if (it.type === 'fileChange' && it.id === perm.itemId) {
          const changes = extractFileChangesFromItem(it.changes);
          if (changes.length) this.cacheFileChange(perm.itemId, changes);
          return;
        }
      }
    } catch {
      /* best-effort enrichment */
    }
  }

  private handleApprovalRequest(method: CodexApprovalMethod, req: ServerRequest): void {
    const rpc = this.rpc;
    if (!rpc) return;
    const key = approvalDedupeKey(req);

    // 1. Redelivery while already pending on the board: update active wire id, never double-prompt.
    const existing = this.heldPermByKey.get(key);
    if (existing) {
      if (!existing.reqIds.has(req.id)) {
        existing.req = req;
        existing.reqIds.add(req.id);
      }
      return;
    }

    const sandbox = this.effectiveSandbox();

    // 2. Redelivery of a previously settled logical request: preserve exact distinct disposition without double-applying.
    const prior = this.settledApprovals.get(key);
    if (prior) {
      if (prior.outcome === 'failed') {
        this.settledApprovals.delete(key);
        this.app.log(`сессия ${this.id}: повторная доставка запроса Codex (${method}) после сбоя связи — проверяю снова`);
      } else {
        prior.reqIds.add(req.id);
        if (prior.outcome === 'approved' || prior.outcome === 'resolved_elsewhere') {
          // Never auto-re-approve an already applied/externally-resolved request on redelivery.
          rpc.fail(
            req.id,
            prior.outcome === 'approved' ? 'QED: approval already applied' : 'QED: approval already resolved elsewhere',
            -32000,
          );
          this.app.log(`сессия ${this.id}: повторный запрос Codex (${method}) отклонён — ${approvalOutcomeLog(prior.outcome)}`);
        } else {
          this.sendApprovalWire(rpc, req.id, method, req.params, prior.outcome, sandbox);
          this.app.log(`сессия ${this.id}: повторный запрос Codex (${method}) — ${approvalOutcomeLog(prior.outcome)}`);
        }
        return;
      }
    }

    // 3. Enforce restricted subagent policy (T-393: Level 2 `read-only` vs Level 3 `sandbox`).
    if (sandbox === 'read-only') {
      const restricted = this.effectiveAccessLevel() === 'read-only' ? 'read-only' : 'sandbox';
      const cwd = this.app.info(this.id)?.cwd;
      const decision = classifyCodexReadOnlyApproval(method, req.params, {
        level: restricted,
        cwd,
        allowFull: this.canAutoAllowReadOnlyNow(),
      });
      if (decision === 'deny') {
        this.settleImmediate(rpc, req, method, key, 'policy_denied', sandbox);
        return;
      }
      if (decision === 'approve') {
        if (restricted === 'read-only') {
          const itemIdRo = approvalItemId(req.params);
          const cachedRo = itemIdRo ? this.fileChanges.get(itemIdRo) : undefined;
          const guardCwd = cwd ?? process.cwd();
          const guard = this.app.homeGuard?.(guardCwd) ?? null;
          if (guard) {
            const verdict = checkCodexApprovalHomeGuard(method, req.params, cachedRo, guardCwd, guard);
            if (!verdict.allow) {
              this.settleImmediate(rpc, req, method, key, 'policy_denied', sandbox);
              this.app.log(`сессия ${this.id}: запрос Codex (${method}) запрещён защитой домашней папки (${verdict.target})`);
              void this.inject(verdict.reason);
              return;
            }
          }
        }
        this.settleImmediate(rpc, req, method, key, 'approved', sandbox);
        return;
      }
      // decision === 'ask' (Level 2 `read-only` under `safe` owner policy): fall through to steps 4 / 4.5 / 6
      // so the board holds the request (`needs_input`) and waits for the owner's decision.
    }

    // 4. Reject non-approvable / empty permission requests as `unavailable` (distinct from user/policy denial).
    if ((method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') && !hasAcceptDecision(req.params)) {
      this.settleImmediate(rpc, req, method, key, 'unavailable', sandbox);
      return;
    }
    if (method === 'item/permissions/requestApproval' && sanitizeGrantedPermissions(obj(req.params).permissions).empty) {
      this.settleImmediate(rpc, req, method, key, 'unavailable', sandbox);
      return;
    }

    // 4.5. Enforce QED home-root & OS-system write guard (`policy_denied`, T-376) before auto-approval or board prompt.
    const itemIdEarly = approvalItemId(req.params);
    const cachedFilesEarly = itemIdEarly ? this.fileChanges.get(itemIdEarly) : undefined;
    const cwdEarly = this.app.info(this.id)?.cwd ?? process.cwd();
    const homeGuard = this.app.homeGuard?.(cwdEarly) ?? null;
    if (homeGuard) {
      const guardVerdict = checkCodexApprovalHomeGuard(method, req.params, cachedFilesEarly, cwdEarly, homeGuard);
      if (!guardVerdict.allow) {
        this.settleImmediate(rpc, req, method, key, 'policy_denied', sandbox);
        this.app.log(`сессия ${this.id}: запрос Codex (${method}) запрещён защитой домашней папки (${guardVerdict.target})`);
        void this.inject(guardVerdict.reason);
        return;
      }
    }

    // 5. Verified full-access sessions run without interactive prompts.
    if (sandbox === 'danger-full-access') {
      this.settleImmediate(rpc, req, method, key, 'approved', sandbox);
      return;
    }

    // 6. Workspace-write mode: never auto-approve commands/files/permissions — show on board and wait for owner decision.
    const ask = `codex-perm:${randomUUID()}`;
    const threadId = approvalThreadId(req.params);
    const turnId = approvalTurnId(req.params);
    const itemId = approvalItemId(req.params);
    const cachedFiles = itemId ? this.fileChanges.get(itemId) : undefined;
    const agent =
      threadId && this.thread && threadId !== this.thread
        ? (this.chatRef?.agents().find((a) => a.id === threadId)?.description ?? '')
        : undefined;
    const cwd = this.app.info(this.id)?.cwd ?? process.cwd();
    const view = buildApprovalView({
      ask,
      method,
      params: req.params,
      cwd,
      cachedFiles,
      ...(agent !== undefined ? { agent } : {}),
    });
    const timer = setTimeout(() => this.expirePermission(ask), this.approvalTimeoutMs);
    timer.unref?.();
    const perm: HeldPermission = {
      ask,
      key,
      method,
      req,
      reqIds: new Set([req.id]),
      threadId,
      turnId,
      itemId,
      view,
      timer,
    };
    this.heldPerms.set(ask, perm);
    this.heldPermByKey.set(key, perm);
    this.syncAskState();
    if (method === 'item/fileChange/requestApproval' && !cachedFiles?.length && threadId && turnId && itemId) {
      void this.hydrateFileChangeView(perm);
    }
  }

  private onRequest(req: ServerRequest): void {
    const rpc = this.rpc;
    if (!rpc) return;
    const p = obj(req.params);
    if (req.method === 'item/tool/requestUserInput') {
      const questions: ChatQuestion[] = [];
      const ids = new Map<string, string>();
      for (const raw of Array.isArray(p.questions) ? p.questions : []) {
        const q = obj(raw);
        const question = typeof q.question === 'string' ? q.question : '';
        if (!question) continue;
        ids.set(question, typeof q.id === 'string' ? q.id : question);
        const options = Array.isArray(q.options) ? q.options.map((o) => ({ label: String(obj(o).label ?? ''), description: String(obj(o).description ?? '') })).filter((o) => o.label) : [];
        questions.push({ question, header: typeof q.header === 'string' ? q.header.slice(0, 12) : '', options, multiSelect: false });
      }
      if (!questions.length) {
        rpc.respond(req.id, { answers: {} });
        return;
      }
      const ask = `codex-ask:${randomUUID()}`;
      const item: ChatQuestionItem = { id: typeof p.itemId === 'string' ? p.itemId : ask, at: new Date().toISOString(), kind: 'question', questions, ask };
      this.held.set(ask, { req, item, ids });
      this.chatRef?.putItem(item, typeof p.turnId === 'string' ? p.turnId : undefined);
      this.syncAskState();
      return;
    }
    if (isCodexApprovalMethod(req.method)) {
      this.handleApprovalRequest(req.method, req);
      return;
    }
    if (req.method === 'mcpServer/elicitation/request') {
      this.app.log(`сессия ${this.id}: сервер MCP просит ввод — в чате доски его не ответить, отклонено`);
      rpc.respond(req.id, { action: 'decline', content: null, _meta: null });
      return;
    }
    rpc.fail(req.id, 'QED не выполняет этот запрос Codex', -32601);
  }

  // ---------- the app-server's notifications ---------------------------------------------------------------

  private onNote(method: string, params: unknown): void {
    if (this.chatRef) this.chatRef.notify(method, params);
    else if (this.early.length < 10_000) this.early.push([method, params]);
    const p = obj(params);
    const thread = typeof p.threadId === 'string' ? p.threadId : typeof obj(p.thread).id === 'string' ? (obj(p.thread).id as string) : null;
    const main = thread !== null && thread === this.thread;
    if (method === 'serverRequest/resolved') {
      const reqId = p.requestId as number | string;
      // answered in Codex's terminal (every client of the thread gets the request; the first answer counts)
      let askDirty = false;
      for (const [ask, q] of this.held) {
        if (q.req.id !== reqId) continue;
        this.held.delete(ask);
        const item: ChatQuestionItem = { ...q.item, answers: q.item.answers ?? {} };
        delete item.ask;
        this.chatRef?.putItem(item);
        askDirty = true;
      }
      for (const [ask, perm] of this.heldPerms) {
        if (!perm.reqIds.has(reqId)) continue;
        this.heldPerms.delete(ask);
        this.heldPermByKey.delete(perm.key);
        if (perm.timer) clearTimeout(perm.timer);
        this.rememberSettled(perm.key, 'resolved_elsewhere', perm.reqIds, true);
        this.rememberClosedAsk(ask, 'resolved_elsewhere');
        askDirty = true;
      }
      for (const settled of this.settledApprovals.values()) {
        if (settled.reqIds.has(reqId)) settled.confirmed = true;
      }
      if (askDirty) this.syncAskState();
      return;
    }
    if (method === 'account/rateLimits/updated') {
      this.app.limitsUpdated?.(params, this.app.info(this.id)?.account_id);
      return;
    }
    if (method === 'turn/started' && main) {
      const id = obj(p.turn).id;
      if (typeof id === 'string' && !this.completedTurns.has(id)) this.active = id;
      // a turn of its own (the terminal's, ours): the one that failed on the limit does not go on by itself
      this.limitStop = false;
      this.leaveIfIdle();
      return;
    }
    if (method === 'item/started') {
      const item = obj(p.item);
      if (item.type === 'fileChange' && typeof item.id === 'string') {
        const changes = extractFileChangesFromItem(item.changes);
        if (changes.length) this.cacheFileChange(item.id, changes);
      }
      if (main) {
        // a message typed in Codex's terminal: its prompt hook after the fact, its context in the next step of the turn
        if (item.type === 'userMessage' && !(typeof item.clientId === 'string' && this.sent.has(item.clientId)) && !this.ours.has(String(p.turnId ?? ''))) {
          const text = (Array.isArray(item.content) ? item.content : [])
            .map((c) => obj(c))
            .filter((c) => c.type === 'text' && typeof c.text === 'string')
            .map((c) => c.text as string)
            .join('\n');
          this.app.onTerminalUserInput?.(this.id);
          this.lifecycle(() => this.hook('user-prompt-submit', { prompt: text }).then((h) => this.inject(h.context)));
        }
      }
      return;
    }
    if (method === 'item/fileChange/patchUpdated') {
      if (typeof p.itemId === 'string' && Array.isArray(p.changes)) {
        const changes = extractFileChangesFromItem(p.changes);
        if (changes.length) this.cacheFileChange(p.itemId, changes);
      }
      return;
    }
    if (method === 'item/completed' && main && obj(p.item).type === 'fileChange') {
      void this.observe(p.item);
      return;
    }
    if (method === 'turn/completed' && main) {
      const t = obj(p.turn);
      const end: TurnEnd = { id: String(t.id ?? ''), status: String(t.status ?? ''), error: (t.error as TurnEnd['error']) ?? null };
      if (end.id) {
        this.completedTurns.add(end.id);
        if (this.completedTurns.size > 100) this.completedTurns.delete(this.completedTurns.values().next().value!);
      }
      if (this.active === end.id) this.active = null;
      if (end.id) this.cancelHeldApprovals(end.id, false);
      // the answer of the turn is read now, before later notifications change the chat
      const text = end.status === 'completed' ? (this.chatRef?.finalText(end.id) ?? '') : '';
      this.lifecycle(() => this.turnEnded(end, text));
      return;
    }
    if (method === 'turn/completed' && thread && !main) {
      const endId = typeof obj(p.turn).id === 'string' ? (obj(p.turn).id as string) : '';
      if (endId) this.cancelHeldApprovals(endId, false);
      // a subagent ended: the main thread waiting with nothing under way — its state is told anew
      this.agentEnded();
      return;
    }
    if (method === 'thread/started' && !main && this.thread && !this.creating) {
      // a new conversation started in Codex's terminal (its /new): the session goes on with it, as after /clear
      const t = obj(p.thread);
      const id = typeof t.id === 'string' ? t.id : '';
      // not a conversation of the person: Codex's own one-turn thread that names the chat (`ephemeral`, `threadSource:
      // thread_title`, seen live 18.11), a subagent's
      const own = t.ephemeral === true || t.threadSource === 'thread_title' || !!t.parentThreadId || !!obj(t.source).subAgent;
      if (id && !own) {
        this.threadLoaded = true;
        this.rewindGen++;
        this.cancelHeldApprovals(null, false);
        this.fileChanges.clear();
        this.callOff(false);
        this.setThread(id);
        this.syncProvider(t.modelProvider, t.model);
        this.app.markIdle(this.id);
        this.lifecycle(async () => {
          const h = await this.hook('session-start', { source: 'clear' });
          if (id !== this.thread) return;
          await this.inject(h.context || OPENED_NOTE);
          await this.reserveChatName(id);
        });
      }
      return;
    }
    if (method === 'thread/settings/updated' && main) {
      const st = obj(p.threadSettings);
      const info = this.app.info(this.id);
      const model = typeof st.model === 'string' && st.model ? st.model : undefined;
      // `effort` in Codex 0.170's ThreadSettings (its schema); `reasoningEffort` — as T-229 read it
      const effort = isCodexEffort(st.effort) ? st.effort : isCodexEffort(st.reasoningEffort) ? st.reasoningEffort : undefined;
      this.syncProvider(st.modelProvider, model);
      // Respect live tightening made from Codex TUI (monotonic: never widens).
      this.applySandbox(
        reconcileLiveServerSandbox({
          current: this.sandbox,
          ownerCap: this.policyCeiling(),
          threadSandbox: st.sandboxPolicy,
          threadApprovalPolicy: st.approvalPolicy,
        }),
      );
      if (info && ((model && info.codex_model !== model) || (effort && info.codex_effort !== effort))) {
        if (model) info.codex_model = model;
        if (effort) info.codex_effort = effort;
        this.app.changed(info);
      }
      return;
    }
    if (method === 'thread/name/updated' && main) {
      const info = this.app.info(this.id);
      const name = shownCodexTitle(typeof p.threadName === 'string' ? p.threadName : typeof p.name === 'string' ? p.name : '', '');
      if (info && !info.task && name && info.chat_title !== name) {
        info.chat_title = name;
        this.app.changed(info);
      }
    }
  }

  /** An edit of Codex applied: its files as it left them, for the rewind's check (`seen`), plus full-mode homeguard watchdog (T-376). */
  private async observe(item: unknown): Promise<void> {
    const cwd = this.app.info(this.id)?.cwd ?? process.cwd();
    const changes = itemChanges(item, cwd);
    for (const c of changes) {
      // what the edit left: its file (none once deleted), or the file at its new place and none at the old one
      const at = c.move && c.move !== c.path ? [c.path, c.move] : [c.path];
      for (const file of at) {
        const gone = c.kind === 'delete' || (c.move !== null && c.move !== c.path && file === c.path);
        const now = gone ? null : await readFile(file);
        // a file that does not read as UTF-8 text: no check of the whole — the rewind leaves it anyway
        if (now === undefined) continue;
        this.seen.set(seenKey(c.item, file), now ? now.hash : fileHash(null));
        while (this.seen.size > SEEN_MAX) this.seen.delete(this.seen.keys().next().value!);
      }
    }
    // T-376: in danger-full-access Codex bypasses requestApproval, so watch completed itemChanges live and inject a developerItem
    if (changes.length && this.effectiveSandbox() === 'danger-full-access') {
      const guard = this.app.homeGuard?.(cwd) ?? null;
      if (guard) {
        const watch = checkCodexFileChanges(changes, guard);
        if (watch.message) {
          this.app.log(`сессия ${this.id}: сторож домашней папки Codex — запись вне разрешённых путей: ${watch.violations.map((v) => v.target).join(', ')}`);
          await this.inject(watch.message);
        }
      }
    }
  }

  private async turnEnded(end: TurnEnd, answer: string): Promise<void> {
    const goesOn = this.goingOn.delete(end.id);
    const wasSystemWake = this.systemWakes.delete(end.id);
    this.ours.delete(end.id);
    if (end.status === 'failed') {
      const kind = failureKind(end.error);
      if (wasSystemWake) {
        this.app.log(`сессия ${this.id}: системное пробуждение Codex (${end.id}) завершилось сбоем (${kind}): ${end.error?.message || 'без описания'}`);
      }
      await this.hook('stop-failure', { error: kind, error_details: end.error?.message ?? '', last_assistant_message: end.error?.message ? `Ошибка Codex: ${end.error.message}` : '' });
      if (kind === 'rate_limit') await this.limitStopped();
      if (!this.active) {
        this.app.onTurnEnded?.(this.id, { status: 'failed', answer: '', ...(end.error?.message ? { error: end.error.message } : {}) });
        if (!this.sleepWait && !this.held.size && !this.heldPerms.size) this.app.onParentIdleForWake?.(this.id);
      }
      return;
    }
    const last = end.status === 'interrupted' ? '' : answer;
    const agents = this.runningAgents();
    const h = await this.hook('stop', { last_assistant_message: last, stop_hook_active: goesOn || end.status === 'interrupted', background_tasks: agents });
    if (this.active) {
      // A newer turn already started while this completed turn waited in `this.queue` (T-390): do not overwrite `running` or fire stale `onTurnEnded`.
      const info = this.app.info(this.id);
      if (info && info.state === 'waiting' && !this.held.size && !this.heldPerms.size) {
        info.state = 'running';
        delete info.background_kinds;
        this.app.changed(info);
      }
      return;
    }
    if (h.block && end.status === 'completed' && !goesOn && !this.active) {
      await this.inject(h.block);
      // asleep at Codex's limit: the going on waits for the reset (the block is in the thread already)
      if (this.park()) {
        this.parkedGoOn = true;
        return;
      }
      await this.startTurn([], undefined, true).catch((e: unknown) => this.app.log(`сессия ${this.id}: ход после блока не начат: ${(e as Error).message}`));
      return;
    }
    if (end.status === 'interrupted') {
      this.pendingAnswer = '';
      this.app.onTurnEnded?.(this.id, { status: 'interrupted', answer: '' });
    } else if (agents.length === 0) {
      this.pendingAnswer = '';
      this.app.onTurnEnded?.(this.id, { status: 'completed', answer: last });
    } else {
      this.pendingAnswer = last;
    }
    if (!this.active && !this.sleepWait && !this.held.size && !this.heldPerms.size) {
      this.app.onParentIdleForWake?.(this.id);
    }
  }

  // ---------- the sleep at Codex's limit (T-232) -------------------------------------------------------------

  /**
   * The turn failed on Codex's limit: the numbers are read now; asleep on them — it goes on once the limit is back. Not
   * asleep (no window at the cap: credits, a limit of its own) — it stays «кончился лимит», as before: no reset to wait for.
   */
  private async limitStopped(): Promise<void> {
    this.limitStop = true;
    await this.app.limitHit?.().catch(() => undefined);
    if (this.limitStop && !this.active) this.park();
  }

  /** The gate of Codex's limit fell asleep (app.ts): a turn that failed on the limit before waits for its reset. */
  sleepBegan(): void {
    if (this.closed || this.active || this.sleepWait || !this.limitStop) return;
    this.park();
  }

  /** Asleep at Codex's limit — the session takes its place at the gate (once); true — the turn is not to start now. */
  private park(): boolean {
    if (this.closed) return false;
    if (this.sleepWait) return true;
    const h = this.app.sleepHold?.(this.id, () => this.woke()) ?? null;
    this.sleepWait = h;
    return h !== null;
  }

  /** A message of the person held at Codex's limit: a queued row in the chat (its echo for the board that sent it). */
  private holdMessage(text: string, input: Array<Record<string, unknown>>, client: string, images: number): void {
    const row = `${WAIT_ROW_PREFIX}${randomUUID()}`;
    this.parked.push({ text, input, client, row });
    const parsed = parseCodexQuestionReplyText(text);
    const extracted = extractAttachedFiles(parsed.text);
    const item: ChatUserItem = {
      kind: 'user',
      id: row,
      at: new Date().toISOString(),
      text: extracted.text,
      queued: true,
      ...(parsed.replies.length ? { questionReplies: parsed.replies } : {}),
      ...(!parsed.replies.length && !extracted.files.length && extracted.text.trim().startsWith('/') ? { command: true } : {}),
      ...(images ? { images } : {}),
      ...(extracted.files.length ? { files: extracted.files } : {}),
    };
    this.chatRef?.putItem(item);
  }

  /**
   * They woke (the reset, «Разбудить сейчас», the setting off): the turn that failed on the limit goes on — a note to
   * the model first — and the messages held go in their order (the first starts the turn, the next ones join it); none —
   * a turn without input; a Stop's going on — the same.
   */
  private woke(): void {
    this.sleepWait = null;
    if (this.closed || this.rewinding) return;
    const gen = this.rewindGen;
    const thr = this.thread;
    const goOn = this.limitStop;
    const stopGoOn = this.parkedGoOn;
    const systemWake = this.parkedSystemWake;
    const parked = this.parked;
    this.limitStop = false;
    this.parkedGoOn = false;
    this.parkedSystemWake = false;
    this.parked = [];
    if (goOn) {
      this.lifecycle(async () => {
        if (this.closed || this.rewinding || gen !== this.rewindGen || thr !== this.thread) return;
        await this.inject(LIMIT_BACK_NOTE);
      });
    }
    if (parked.length) {
      // ВР5: keep `hasPendingInput()` true while woke-up user messages are queued for delivery, and never drop them on
      // `rewindGen` (only auto-resume `goOn` is suppressed on rewind).
      this.deliveringParked += parked.length;
      for (const m of parked) {
        this.lifecycle(async () => {
          try {
            if (this.closed || thr !== this.thread) return;
            this.chatRef?.dropItem(m.row);
            await this.deliver(m.input, m.client).catch((e: unknown) => this.app.log(`сессия ${this.id}: сообщение после сна у лимита не отправлено: ${(e as Error).message}`));
          } finally {
            this.deliveringParked = Math.max(0, this.deliveringParked - 1);
            // P1-14: if all parked human sends finished (or failed) without starting a turn, re-check pending subagent wakes.
            if (this.deliveringParked === 0 && !this.closed && !this.rewinding && thr === this.thread && !this.active && !this.sleepWait && !this.held.size && !this.heldPerms.size) {
              this.app.onParentIdleForWake?.(this.id);
            }
          }
        });
      }
      return;
    }
    if (!goOn && !stopGoOn) {
      if (systemWake) {
        this.lifecycle(async () => {
          if (this.closed || this.rewinding || thr !== this.thread || this.active || this.sleepWait) return;
          this.app.onParentIdleForWake?.(this.id);
        });
      }
      return;
    }
    this.lifecycle(async () => {
      if (this.closed || this.rewinding || gen !== this.rewindGen || thr !== this.thread || this.active) return;
      const info = this.app.info(this.id);
      // «кончился лимит» → «Codex работает»: no prompt hook runs for a turn without input
      if (goOn && info && info.state === 'limit') {
        info.state = 'running';
        this.app.changed(info);
      }
      await this.startTurn([], undefined, stopGoOn && !goOn).catch((e: unknown) => this.app.log(`сессия ${this.id}: ход после сна у лимита не начат: ${(e as Error).message}`));
    });
  }

  /** Nothing of the session waits for Codex's limit any more: it leaves the gate (the board no longer says it sleeps). */
  private leaveIfIdle(): void {
    if (!this.sleepWait || this.limitStop || this.parkedGoOn || this.parkedSystemWake || this.parked.length) return;
    this.sleepWait.drop();
    this.sleepWait = null;
  }

  /**
   * Nothing waits for Codex's limit any more (Esc, a new conversation): the held messages go — back into the field with
   * Esc, and their turn that never started ends as a stopped one (its Stop: the session waits for the person again).
   */
  private callOff(back: boolean): void {
    this.sleepWait?.drop();
    this.sleepWait = null;
    this.limitStop = false;
    this.parkedGoOn = false;
    this.parkedSystemWake = false;
    const parked = this.parked;
    this.parked = [];
    for (const m of parked) this.chatRef?.dropItem(m.row, back);
    if (back && parked.length) this.lifecycle(() => this.hook('stop', { last_assistant_message: '', stop_hook_active: true, background_tasks: this.runningAgents() }));
  }

  /** Count of subagents currently running inside this Codex session (for adaptive sleep threshold, T-273). */
  runningAgentCount(): number {
    return (this.chatRef?.agents() ?? []).filter((a) => a.state === 'running').length;
  }

  /** The subagents still at work, as Claude Code's Stop lists its background agents. */
  private runningAgents(): Array<Record<string, unknown>> {
    return (this.chatRef?.agents() ?? []).filter((a) => a.state === 'running').map((a) => ({ id: a.id, type: 'subagent', status: 'running', description: a.description }));
  }

  private agentEnded(): void {
    if (this.agentTimer) clearTimeout(this.agentTimer);
    this.agentTimer = setTimeout(() => {
      this.agentTimer = null;
      const info = this.app.info(this.id);
      if (this.active || !info || info.state !== 'background') return;
      const agents = this.runningAgents();
      void this.hook('stop', { last_assistant_message: this.pendingAnswer, stop_hook_active: true, background_tasks: agents }).then(() => {
        if (!agents.length && !this.active) {
          const ans = this.pendingAnswer;
          this.pendingAnswer = '';
          this.app.onTurnEnded?.(this.id, { status: 'completed', answer: ans });
        }
      });
    }, AGENT_SETTLE_MS);
    this.agentTimer.unref?.();
  }

  // ---------- QED's hooks ------------------------------------------------------------------------------------

  private isSubagent(): boolean {
    return !!this.app.info(this.id)?.parent_session;
  }

  /** Runs `qed hook <event>` for the session; child subagents update state directly without task hooks (T-274). */
  async hook(event: HookEvent, extra: Record<string, unknown>): Promise<HookOutput> {
    const info = this.app.info(this.id);
    if (!info) return { context: '', block: null };
    if (info.parent_session) {
      const now = nowIso();
      switch (event) {
        case 'session-start':
          info.state = extra.idle === true ? 'waiting' : 'running';
          break;
        case 'user-prompt-submit':
          info.state = 'running';
          delete info.background_kinds;
          delete info.last_ask;
          break;
        case 'stop': {
          const bg = Array.isArray(extra.background_tasks) && extra.background_tasks.length > 0;
          info.state = this.active ? 'running' : bg ? 'background' : 'waiting';
          if (bg && info.state === 'background') info.background_kinds = ['subagent'];
          else delete info.background_kinds;
          if (typeof extra.last_assistant_message === 'string' && extra.last_assistant_message) {
            info.last_message = extra.last_assistant_message.slice(0, LIMITS.lastMessageChars);
          }
          break;
        }
        case 'stop-failure':
          info.state = extra.error === 'rate_limit' ? 'limit' : 'waiting';
          delete info.background_kinds;
          if (typeof extra.last_assistant_message === 'string' && extra.last_assistant_message) {
            info.last_message = extra.last_assistant_message.slice(0, LIMITS.lastMessageChars);
          }
          break;
        case 'session-end':
          info.state = 'ended';
          info.ended = now;
          if (typeof extra.reason === 'string' && extra.reason) info.end_reason = extra.reason;
          delete info.background_kinds;
          delete info.permission;
          break;
        default:
          break;
      }
      info.updated = now;
      this.app.changed(info);
      return { context: '', block: null };
    }
    return this.app.runHook(event, hookPayload(event, this.id, info.cwd, extra), this.app.hookEnv(info), info.cwd);
  }

  /** Text into the thread as a developer message (the model reads it; nothing shows). */
  async inject(text: string): Promise<void> {
    const rpc = this.rpc;
    if (!rpc || !this.thread || !text.trim()) return;
    try {
      await rpc.request('thread/inject_items', { threadId: this.thread, items: [developerItem(text)] });
    } catch (e) {
      this.app.log(`сессия ${this.id}: указание QED не передано Codex: ${(e as Error).message}`);
    }
  }

  /** Strict developer-message injection that propagates errors to the caller (never swallows, T-391). */
  async injectStrict(text: string, timeoutMs?: number): Promise<void> {
    const rpc = this.rpc;
    if (!rpc || !this.thread) throw new Error('Codex не подключён к потоку для доставки события');
    if (!text.trim()) return;
    await rpc.request('thread/inject_items', { threadId: this.thread, items: [developerItem(text)] }, timeoutMs);
  }

  /** Idempotent strict developer injection per thread so a failed `turn/start` after `thread/inject_items` never double-injects on retry (P1-11). */
  private async injectWakeOnce(text: string, timeoutMs?: number): Promise<void> {
    const thread = this.thread;
    const trimmed = text.trim();
    if (!thread || !trimmed) return;
    const digest = `${thread}:${createHash('sha256').update(trimmed).digest('hex')}`;
    if (this.injectedWakeDigests.has(digest)) return;
    await this.injectStrict(trimmed, timeoutMs);
    this.injectedWakeDigests.add(digest);
    if (this.injectedWakeDigests.size > 100) {
      this.injectedWakeDigests.delete(this.injectedWakeDigests.values().next().value!);
    }
  }

  /** The skills Codex sees in the session's folder: name → its SKILL.md (kept a minute). */
  async skills(): Promise<Map<string, string>> {
    const now = Date.now();
    if (this.skillsCache && now - this.skillsCache.at < 60_000) return this.skillsCache.map;
    const map = new Map<string, string>();
    const info = this.app.info(this.id);
    try {
      const r: { data?: unknown[] } = (await this.rpc?.request('skills/list', { cwds: info ? [info.cwd] : [] })) ?? {};
      for (const entry of Array.isArray(r.data) ? r.data : []) {
        for (const s of Array.isArray(obj(entry).skills) ? (obj(entry).skills as unknown[]) : []) {
          const o = obj(s);
          if (typeof o.name === 'string' && typeof o.path === 'string' && o.enabled !== false && !map.has(o.name)) map.set(o.name, o.path);
        }
      }
      this.skillsCache = { at: now, map };
    } catch {
      /* none known: «/name» goes as text */
    }
    return map;
  }

  /** The skills list for the chat's «/» (name, description). */
  async skillList(): Promise<Array<{ name: string; description: string }>> {
    const info = this.app.info(this.id);
    try {
      const r: { data?: unknown[] } = (await this.rpc?.request('skills/list', { cwds: info ? [info.cwd] : [] })) ?? {};
      const out: Array<{ name: string; description: string }> = [];
      for (const entry of Array.isArray(r.data) ? r.data : []) {
        for (const s of Array.isArray(obj(entry).skills) ? (obj(entry).skills as unknown[]) : []) {
          const o = obj(s);
          if (typeof o.name === 'string' && o.enabled !== false && !out.some((x) => x.name === o.name)) out.push({ name: o.name, description: typeof o.description === 'string' ? o.description : '' });
        }
      }
      return out;
    } catch {
      return [];
    }
  }
}

/** Removes the files the host of a session read (a session that ended): they hold nothing of value. */
export function dropHostFiles(id: string): void {
  const f = hostFiles(id);
  for (const p of [f.spec, f.thread, f.ack, f.rewind, f.catalog]) {
    try {
      fs.rmSync(p, { force: true });
    } catch {
      /* gone already */
    }
  }
}
