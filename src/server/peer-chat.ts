/**
 * Native peer-to-peer chat communication and night-dispatcher coordinator (T-429).
 *
 * Responsibilities:
 * - Cryptographic HMAC signing & verification of `<qed-peer-message>` envelopes bound to `targetSessionId`
 *   (prevents spoofing sender identity or replaying envelopes across chats).
 * - Discovery (`listChats`) and paginated reading (`readChat`, including full review reports via `review: true`)
 *   of open/idle top-level chats and task sessions (strictly excludes child subagents).
 * - Two send modes via `send` (serialized per caller to prevent concurrent limit/watch races):
 *     1. fire-and-forget (`wake_on_finish: false`, default);
 *     2. subscribe-and-wake (`wake_on_finish: true`) — durable event mailbox + silent board wake on turn completion,
 *        user question, needs_input, limit sleep, failure, session exit, or task closure.
 * - Explicit watch subscriptions (`watch` / `unwatch`) for monitoring a newly opened task (`qed open --now`)
 *   or live review (`qed review --watch`) without sending an extra prompt.
 * - Server-enforced guards:
 *     - anti-ping-pong per-pair hop cap, transitive chain cap, and hourly cap (all reset on human message);
 *     - anti-close-bypass (text filter + execution-boundary lock in `qed done` until human input or signed `close_task`);
 *     - auto-close stop-cock on `intent: "close_task"` (scoped human authorization by project/tasks,
 *       optional review with clean/non-stale check when a review exists unless `require_review: false`,
 *       category-aware green checks after last edit, and live re-verification + re-signing on MergeQueue retries);
 *     - persisted turn-generation + settle barrier guarding against late turn-end callbacks and restarts.
 */
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  PEER_AUTO_HOP_LIMIT_DEFAULT,
  PEER_CHAIN_DEPTH_MAX,
  PEER_MESSAGE_MAX,
  PEER_SENDER_HOURLY_CAP,
  PEER_SUMMARY_MAX_CHARS,
  PEER_WAKE_ENVELOPE_MAX_CHARS,
  PEER_WAKE_TAG,
  agentOf,
  isHelperId,
  isIdleAsleep,
  isPeerMessageIntent,
  type ChatItem,
  type ChatPeerMeta,
  type ChatUserItem,
  type HelperId,
  type PeerChatListResponse,
  type PeerChatReadResponse,
  type PeerChatSummary,
  type PeerChatTurnExcerpt,
  type PeerLastReviewView,
  type PeerMessageIntent,
  type PeerSendRequest,
  type PeerSendResponse,
  type PeerWakeKind,
  type PeerWatchInfo,
  type PeerWatchRequest,
  type PeerWatchResponse,
  type SessionInfo,
  type Task,
} from '../shared/api.js';
import { asksPerson } from '../shared/asks.js';
import {
  AGENT_LABEL,
  HELPER_LABEL,
  LOOSE_REF,
  oneLine,
  sessionStateLabel,
  shorten,
  taskRef,
} from '../shared/labels.js';
import {
  detectHumanClosePermission,
  formatPeerEnvelope,
  isPeerCloseDirective,
  parsePeerEnvelope,
  peerSigningPayload,
  sanitizePeerBody,
} from '../shared/peer.js';
import { SESSION_ID_RE, TASK_ID_RE, nowIso } from '../shared/schema.js';
import { clearPeerCloseLock, writeFileAtomic, writePeerCloseLock } from '../shared/store.js';
import type { SystemWakeResult } from './agent/driver.js';
import { HttpError } from './http-error.js';
import { CHAT_MESSAGE_MAX, clip } from './chat/parse.js';
import { isLiveState } from './graph.js';
import { isReviewStale, type ReviewOutcomeSummary } from './review-brief.js';
import { rootKey, sameRoot } from './state.js';

const PEER_DIR_NAME = 'peer-chat';
const SECRET_FILE_NAME = 'secret';
const STATE_FILE_NAME = 'state.json';
const MAX_DELIVERED_HISTORY = 120;
const MAX_DELIVERED_KEYS = 1_000;
const MAX_REVIEWS_STORED = 200;
const MAX_REVIEW_REPLY_STORED = 64_000;
const MAX_TURN_SEQS_STORED = 500;
const HOURLY_WINDOW_MS = 3_600_000;
const DEFAULT_WAKE_COALESCE_MS = 400;
const DEFAULT_URGENT_COALESCE_MS = 150;
const DEFAULT_SETTLE_MS = 400;
const DEFAULT_RETRY_BASE_MS = 1_000;
const DEFAULT_MAX_WAKE_RETRIES = 5;
const PERSIST_RETRY_MS = 1_500;

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);

type CheckCategory = 'test' | 'typecheck' | 'build' | 'lint' | 'check';

const CHECK_CATEGORY_PATTERNS: ReadonlyArray<{ cat: CheckCategory; re: RegExp }> = [
  {
    cat: 'test',
    re: /\b(?:vitest|jest|pytest|mocha|ava|tap|unittest|npm\s+(?:run\s+)?test(?::[\w-]+)?|pnpm\s+(?:run\s+)?test(?::[\w-]+)?|yarn\s+test(?::[\w-]+)?|cargo\s+test|go\s+test|dotnet\s+test|gradle\s+test|mvn\s+test)\b/i,
  },
  {
    cat: 'typecheck',
    re: /\b(?:npm\s+run\s+typecheck|pnpm\s+(?:run\s+)?typecheck|yarn\s+typecheck|tsc\b)\b/i,
  },
  {
    cat: 'build',
    re: /\b(?:npm\s+run\s+build|pnpm\s+(?:run\s+)?build|yarn\s+build|vite\s+build|cargo\s+build|dotnet\s+build)\b/i,
  },
  {
    cat: 'lint',
    re: /\b(?:npm\s+run\s+lint|pnpm\s+(?:run\s+)?lint|yarn\s+lint|eslint\b|biome\b|ruff\b)\b/i,
  },
  {
    cat: 'check',
    re: /\b(?:npm\s+run\s+check|pnpm\s+(?:run\s+)?check|yarn\s+check|cargo\s+check)\b/i,
  },
];

function classifyCheckCategories(cmd: string): CheckCategory[] {
  const cats: CheckCategory[] = [];
  for (const { cat, re } of CHECK_CATEGORY_PATTERNS) {
    if (re.test(cmd)) cats.push(cat);
  }
  return cats;
}

export interface PeerChatTimings {
  wakeCoalesceMs: number;
  urgentCoalesceMs: number;
  turnSettleMs: number;
  wakeRetryBaseMs: number;
  maxWakeRetries: number;
  maxPairHops: number;
}

export interface PeerChatHost {
  settingsFile: string;
  log: (line: string) => void;
  toast: (level: 'info' | 'warn' | 'error', message: string) => void;
  root: () => string | null;
  projectName: (root: string) => string;
  resolveSession: (id: string) => string;
  getSession: (id: string) => SessionInfo | undefined;
  sessionRoot: (id: string) => string | undefined;
  listSessionsEverywhere: () => Array<{ info: SessionInfo; root: string | null }>;
  findTaskSession: (root: string, taskId: string, includeEnded?: boolean) => SessionInfo | null;
  effectiveTask: (root: string, taskId: string) => Task | null;
  taskCwd: (root: string, taskId: string) => string;
  isLive: (id: string) => boolean;
  /** True when a target session is busy (used for watch idle checks & stop-cock; includes `background`). */
  isSessionBusy: (info: SessionInfo) => boolean;
  /**
   * True when a watcher session is actively executing a turn and cannot receive a silent wake right now.
   * Crucially excludes `state === 'background'` (like `SubagentManager.isParentBusy`) so the peer-watch overlay
   * itself never deadlocks wake delivery!
   */
  isWatcherBusyForWake?: (info: SessionInfo) => boolean;
  hasOpenAsk: (info: SessionInfo) => boolean;
  isReadOnly: (id: string) => boolean;
  hasActiveReview: (root: string, taskId: string) => boolean;
  /** True while `watcherId` is waiting on a queued or running watched review in `ReviewService`. */
  hasWatchedReview?: (watcherId: string) => boolean;
  wakeIdleSession: (id: string) => Promise<SessionInfo>;
  openChatHistory: (id: string) => void;
  chatItems: (id: string) => readonly ChatItem[];
  deliverPeerMessage: (targetId: string, envelope: string) => Promise<void>;
  requestTaskClose: (root: string, taskId: string, flags: string[], prompt: string) => Promise<string>;
  deliverSystemWake: (watcherId: string, envelope: string) => Promise<SystemWakeResult>;
  deliverClaudePeerWake: (watcherId: string, envelope: string) => Promise<SystemWakeResult>;
  syncSessionOverlay: (sessionId: string) => void;
  noteActivity: (sessionId: string) => void;
  isClosing: () => boolean;
}

interface PeerWatchRecord {
  id: string;
  watcherId: string;
  targetId: string;
  targetLabel: string;
  targetTask?: string;
  targetRepo?: string;
  state: 'awaiting_delivery' | 'armed';
  createdAt: string;
  armedAt?: string;
  armedTurnSeq: number;
  source: 'send' | 'watch' | 'review';
  lastMessageId?: string;
}

type PeerDeliveryState = 'queued' | 'delivering' | 'delivered';

export interface PeerWakeEvent {
  id: string;
  idempotencyKey: string;
  seq: number;
  watcherId: string;
  targetId: string;
  targetLabel: string;
  targetTask?: string;
  targetRepo?: string;
  kind: PeerWakeKind;
  state: PeerDeliveryState;
  createdAt: string;
  deliveredAt?: string;
  summary: string;
  truncated?: boolean;
  fullChars?: number;
  error?: string;
  urgent: boolean;
  attempts: number;
  exhausted?: boolean;
  lastError?: string;
  reviewVerdict?: ReviewOutcomeSummary['verdict'];
  reviewAgents?: HelperId[];
}

interface WatcherMailboxState {
  nextSeq: number;
  events: PeerWakeEvent[];
  deliveredKeys: string[];
}

interface PairHopState {
  count: number;
  lastAt: string;
}

interface ChainState {
  depth: number;
  lastFrom?: string;
  lastAt: string;
}

interface SenderWindowState {
  count: number;
  windowStart: number;
}

interface CloseAuthState {
  allowed: boolean;
  at: string;
  excerpt: string;
  /** Project root this authorization is scoped to (`null` for loose dispatcher chats). */
  repo?: string | null;
  /** Explicit task IDs authorized when `broad` is false. */
  tasks?: string[];
  /** True when the user explicitly enabled broad auto-close (e.g. «включи автозакрытие» / «все задачи»). */
  broad?: boolean;
}

interface PendingPeerClose {
  callerId: string;
  root: string;
  taskId: string;
  rawMsg: string;
  autoCloseAuthorized: boolean;
  requireReview?: boolean;
  testsGreen: boolean;
  checksEvidence?: string;
  wakeOnFinish: boolean;
  hop: number;
  createdAt: string;
}

interface PersistedPeerState {
  v: 1;
  watches: PeerWatchRecord[];
  mailboxes: Record<string, WatcherMailboxState>;
  pairHops: Record<string, PairHopState>;
  chains: Record<string, ChainState>;
  senderWindow: Record<string, SenderWindowState>;
  closeAuth: Record<string, CloseAuthState>;
  reviews: Record<string, ReviewOutcomeSummary>;
  turnSeqs?: Record<string, number>;
  pendingCloses?: Record<string, PendingPeerClose>;
}

export interface ClaimedPeerUserTurnWake {
  eventIds: string[];
  envelope: string;
  confirm: () => void;
  rollback: () => void;
}

export interface FormattedPeerWakeEnvelope {
  envelope: string;
  includedIds: string[];
  omittedCount: number;
}

function pairKeyOf(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

function taskKeyOf(root: string, taskId: string): string {
  return `${rootKey(root)}|${taskId.toUpperCase()}`;
}

function compactSummary(raw: string | undefined, maxChars = PEER_SUMMARY_MAX_CHARS): {
  summary: string;
  truncated: boolean;
  fullChars: number;
} {
  const clean = (raw ?? '').trim();
  const fullChars = clean.length;
  if (!clean) return { summary: '', truncated: false, fullChars: 0 };
  if (clean.length <= maxChars) return { summary: clean, truncated: false, fullChars };
  const headChars = Math.max(120, Math.floor(maxChars * 0.7));
  const tailChars = Math.max(60, maxChars - headChars - 36);
  return {
    summary: `${clean.slice(0, headChars).trimEnd()}\n… [обрезано, всего ${fullChars} симв.] …\n${clean.slice(clean.length - tailChars).trimStart()}`,
    truncated: true,
    fullChars,
  };
}

/**
 * Formats ready peer-wake events into a compact `<qed-peer-wake>` envelope bounded by `PEER_WAKE_ENVELOPE_MAX_CHARS`.
 * Returns the exact `includedIds` that actually fit inside the envelope so omitted events remain queued for the next
 * delivery pass instead of being falsely confirmed!
 * Strictly avoids `DONE_MARKER_RE` words so task sessions never misclassify wake envelopes as completion claims.
 */
export function formatPeerWakeEnvelope(
  events: readonly PeerWakeEvent[],
  remainingWatches = 0,
  maxTotalChars = PEER_WAKE_ENVELOPE_MAX_CHARS,
): FormattedPeerWakeEnvelope {
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  const header =
    sorted.length === 1
      ? 'Системное уведомление QED о другом чате/задаче (не сообщение пользователя):'
      : `Системное уведомление QED о других чатах/задачах (${sorted.length} событий, не сообщение пользователя):`;
  const footer =
    remainingWatches > 0
      ? `Остальных активных подписок на чаты/задачи: ${remainingWatches}. Если ждёшь их итога — освободи ход без опроса в цикле.`
      : '';
  const overhead = `<${PEER_WAKE_TAG}>\n\n</${PEER_WAKE_TAG}>`.length + header.length + (footer ? footer.length + 2 : 0) + 256;
  const bodyBudget = Math.max(800, maxTotalChars - overhead);
  const perEventCap = Math.max(200, Math.min(PEER_SUMMARY_MAX_CHARS, Math.floor(bodyBudget / Math.max(1, sorted.length)) - 220));

  const kindLabelOf = (ev: PeerWakeEvent): string => {
    switch (ev.kind) {
      case 'completed':
        return 'ход окончен';
      case 'question':
        return 'вопрос к пользователю';
      case 'needs_input':
        return 'ждёт подтверждения';
      case 'limit_sleep':
        return 'сон по лимиту';
      case 'failed':
        return 'ошибка';
      case 'ended':
        return 'сессия закрылась';
      case 'task_closed':
        return 'задача закрыта';
      case 'review_completed':
        return ev.reviewVerdict === 'clean' ? 'ревью чистое' : 'итог ревью: есть замечания';
      case 'review_failed':
        return 'ревью не пройдено';
    }
  };

  const blocks: string[] = [header];
  const includedIds: string[] = [];
  let usedChars = header.length;
  let omitted = 0;

  for (let i = 0; i < sorted.length; i++) {
    const ev = sorted[i]!;
    const meta = [
      `seq=${ev.seq}`,
      ev.targetTask ? `task=${ev.targetTask}` : '',
      `session_id=${ev.targetId}`,
      ev.reviewVerdict ? `verdict=${ev.reviewVerdict}` : '',
    ]
      .filter(Boolean)
      .join(' · ');

    const lines = [`- [${kindLabelOf(ev)}] ${ev.targetLabel} (${meta})`];
    if (ev.error) {
      lines.push(`  Причина: ${shorten(oneLine(ev.error), 400)}`);
    }
    const clipped = ev.summary.length > perEventCap ? compactSummary(ev.summary, perEventCap) : null;
    const shown = clipped ? clipped.summary : ev.summary;
    const truncated = ev.truncated === true || clipped !== null || (ev.fullChars ?? 0) > perEventCap;
    if (shown) {
      lines.push(`  Сводка:\n${shown.split('\n').map((l) => `    ${l}`).join('\n')}`);
    }
    const targetRef = ev.targetTask ?? ev.targetId;
    if (ev.kind === 'question' || ev.kind === 'needs_input') {
      lines.push('  В целевом чате нужен ответ или подтверждение человека — останови автоматическую цепочку и позови пользователя.');
    } else if (ev.kind === 'limit_sleep') {
      lines.push('  Целевой чат ушёл в сон по лимиту — дождись сброса или сообщи пользователю.');
    } else if (ev.kind === 'review_failed') {
      lines.push(
        `  Ревью не является чистым (сбой, неполный или пустой ответ) — автозакрытие запрещено; полный отчёт доступен через read_chat(target="${targetRef}", review=true).`,
      );
    } else if (ev.kind === 'review_completed' && ev.reviewVerdict === 'clean') {
      lines.push(
        `  Чистое ревью зафиксировано сервером (полный отчёт: read_chat(target="${targetRef}", review=true)). При зелёных проверках и явном разрешении пользователя можно отправить подписанную команду закрытия через send_to_chat(target="${targetRef}", intent="close_task", ...).`,
      );
    } else if (ev.kind === 'review_completed') {
      lines.push(
        `  Полный текст всех замечаний читай через read_chat(target="${targetRef}", review=true), затем передай конкретные правки через send_to_chat(target="${targetRef}", message="...", wake_on_finish=true) или останови цепочку при споре.`,
      );
    } else if (truncated) {
      lines.push(`  Полный ответ доступен через read_chat(target="${targetRef}").`);
    }

    const block = lines.join('\n');
    const remaining = bodyBudget - usedChars;
    if (i > 0 && block.length + 2 > remaining) {
      omitted = sorted.length - i;
      break;
    }
    blocks.push(block);
    includedIds.push(ev.id);
    usedChars += block.length + 2;
  }

  if (omitted > 0) {
    blocks.push(`… ещё ${omitted} событий остались в очереди и придут следующим пробуждением (или читай сразу через read_chat).`);
  }
  if (footer) blocks.push(footer);

  let envelope = `<${PEER_WAKE_TAG}>\n${blocks.join('\n\n')}\n</${PEER_WAKE_TAG}>`;
  if (envelope.length > maxTotalChars) {
    const innerLimit = Math.max(200, maxTotalChars - `<${PEER_WAKE_TAG}>\n\n</${PEER_WAKE_TAG}>`.length - 80);
    envelope = `<${PEER_WAKE_TAG}>\n${blocks.join('\n\n').slice(0, innerLimit).trimEnd()}\n… [сводка сокращена по лимиту, читай ответы через read_chat]\n</${PEER_WAKE_TAG}>`;
  }
  return { envelope, includedIds, omittedCount: omitted };
}

/** Extracts the latest assistant text from `ChatItem[]` (falling back to `info.last_message`). */
function latestAssistantText(items: readonly ChatItem[], fallback?: string): string {
  const texts: string[] = [];
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!;
    if (it.kind === 'user') break;
    if (it.kind === 'text' && it.text.trim()) texts.push(it.text.trim());
  }
  if (texts.length) return texts.reverse().join('\n\n');
  return (fallback ?? '').trim();
}

/**
 * Verifies shell test/check tool calls strictly after the last code edit (fail-closed, T-429):
 * - Tracks each check category (`test`, `typecheck`, `build`, `lint`, `check`) independently so a passing `typecheck`
 *   cannot mask a failed `npm test`.
 * - Requires at least one passing check after the last code edit (zero checks after edit is rejected).
 * - Rejects any category whose latest run after the last edit failed or is still running.
 */
export function verifyChecksAfterLastEdit(items: readonly ChatItem[]): { ok: true } | { ok: false; reason: string } {
  let lastEditIdx = -1;
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!;
    if (it.kind === 'tool' && EDIT_TOOLS.has(it.name)) {
      lastEditIdx = i;
      break;
    }
  }

  const latestByCat = new Map<CheckCategory, { status: string; cmd: string }>();
  let passedAny = false;

  for (let i = lastEditIdx + 1; i < items.length; i++) {
    const it = items[i]!;
    if (it.kind !== 'tool' || !SHELL_TOOLS.has(it.name)) continue;
    const rawCmd = `${it.title ?? ''}\n${it.detail ?? ''}`;
    const cats = classifyCheckCategories(rawCmd);
    if (!cats.length) continue;
    const label = shorten(oneLine(it.title || rawCmd), 120);
    for (const cat of cats) {
      latestByCat.set(cat, { status: it.status, cmd: label });
    }
    if (it.status === 'ok') passedAny = true;
  }

  for (const [cat, rec] of latestByCat) {
    if (rec.status === 'error') {
      return {
        ok: false,
        reason: `последняя проверка (${cat}) в задаче упала («${rec.cmd}») → исправь и повторно прогони её до зелёного результата`,
      };
    }
    if (rec.status === 'running') {
      return {
        ok: false,
        reason: `проверка (${cat}) в задаче ещё выполняется («${rec.cmd}») → дождись её результата`,
      };
    }
  }

  if (!passedAny) {
    return {
      ok: false,
      reason:
        lastEditIdx >= 0
          ? 'после последней правки кода в сессии задачи не зафиксировано ни одной успешной проверки/теста → прогони проверки в задаче'
          : 'в сессии задачи не зафиксировано ни одной успешной проверки/теста → прогони проверки в задаче',
    };
  }

  return { ok: true };
}

function formatFullReviewReport(outcome: ReviewOutcomeSummary, filterAgent?: HelperId): string {
  const rows = filterAgent ? outcome.results.filter((r) => r.agent === filterAgent) : outcome.results;
  if (!rows.length) {
    return filterAgent ? `Проверяющий ${HELPER_LABEL[filterAgent]} не участвовал в последнем ревью.` : 'Отчётов проверяющих нет.';
  }
  const blocks: string[] = [
    `Вердикт: ${outcome.verdict} — ${outcome.reason} (${outcome.at})`,
  ];
  for (const r of rows) {
    const who = HELPER_LABEL[r.agent];
    const meta = [
      r.model ? `модель: ${r.model}` : '',
      r.sessionId ? `session_id: ${r.sessionId}` : '',
      `статус: ${r.status}`,
    ]
      .filter(Boolean)
      .join(' · ');
    const body = r.status === 'done' && r.result?.trim() ? r.result.trim() : r.error?.trim() || 'Ответа нет.';
    blocks.push(`### ${who} (${meta})\n\n${body}`);
  }
  return blocks.join('\n\n');
}

export class PeerChatManager {
  private readonly dir: string;
  private readonly secretFile: string;
  private readonly stateFile: string;
  private secretCache: string | null = null;
  private state: PersistedPeerState;
  private timings: PeerChatTimings = {
    wakeCoalesceMs: DEFAULT_WAKE_COALESCE_MS,
    urgentCoalesceMs: DEFAULT_URGENT_COALESCE_MS,
    turnSettleMs: DEFAULT_SETTLE_MS,
    wakeRetryBaseMs: DEFAULT_RETRY_BASE_MS,
    maxWakeRetries: DEFAULT_MAX_WAKE_RETRIES,
    maxPairHops: PEER_AUTO_HOP_LIMIT_DEFAULT,
  };
  private readonly turnSeq = new Map<string, number>();
  private readonly settleTimers = new Map<string, NodeJS.Timeout>();
  private readonly wakeTimers = new Map<string, { timer: NodeJS.Timeout; urgent: boolean }>();
  private readonly deliveringWatchers = new Set<string>();
  private readonly wakeRetryAttempts = new Map<string, number>();
  private readonly sendLocks = new Map<string, Promise<void>>();
  private persistDirty = false;
  private persistRetryTimer: NodeJS.Timeout | null = null;
  private disposed = false;

  constructor(private readonly host: PeerChatHost, timings?: Partial<PeerChatTimings>) {
    this.dir = path.join(path.dirname(host.settingsFile), PEER_DIR_NAME);
    this.secretFile = path.join(this.dir, SECRET_FILE_NAME);
    this.stateFile = path.join(this.dir, STATE_FILE_NAME);
    if (timings) this.timings = { ...this.timings, ...timings };
    this.state = this.loadState();
  }

  setTimings(patch: Partial<PeerChatTimings>): void {
    this.timings = { ...this.timings, ...patch };
  }

  dispose(): void {
    this.disposed = true;
    for (const t of this.settleTimers.values()) clearTimeout(t);
    this.settleTimers.clear();
    for (const entry of this.wakeTimers.values()) clearTimeout(entry.timer);
    this.wakeTimers.clear();
    if (this.persistRetryTimer) {
      clearTimeout(this.persistRetryTimer);
      this.persistRetryTimer = null;
    }
    if (this.persistDirty) this.persist();
  }

  private isWatcherBusy(info: SessionInfo): boolean {
    if (this.host.isWatcherBusyForWake) return this.host.isWatcherBusyForWake(info);
    return (
      info.state === 'starting' ||
      info.state === 'running' ||
      info.state === 'limit' ||
      info.state === 'needs_input'
    );
  }

  /** Serializes concurrent `send()` operations per caller so hop/chain/hourly limits and watches never race. */
  private async withSendLock<T>(callerId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.sendLocks.get(callerId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const tail = prev.then(() => gate);
    this.sendLocks.set(callerId, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.sendLocks.get(callerId) === tail) this.sendLocks.delete(callerId);
    }
  }

  // ---------- HMAC signing & verification -----------------------------------------------------

  private secret(): string {
    if (this.secretCache) return this.secretCache;
    try {
      const existing = fs.readFileSync(this.secretFile, 'utf8').trim();
      if (/^[0-9a-f]{32,128}$/i.test(existing)) {
        this.secretCache = existing;
        return existing;
      }
    } catch {
      /* generate below */
    }
    const fresh = randomBytes(32).toString('hex');
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(this.secretFile, `${fresh}\n`, { mode: 0o600 });
    } catch (e) {
      this.host.log(`peer-chat: не удалось сохранить секрет подписи: ${(e as Error).message}`);
    }
    this.secretCache = fresh;
    return fresh;
  }

  signEnvelope(meta: ChatPeerMeta, targetSessionId: string, body: string): string {
    const cleanBody = sanitizePeerBody(body);
    const payload = peerSigningPayload(meta, targetSessionId, cleanBody);
    return createHmac('sha256', this.secret()).update(payload).digest('hex').slice(0, 24);
  }

  verifyEnvelope(targetSessionId: string, meta: ChatPeerMeta, body: string, sig: string): boolean {
    if (!sig || !/^[0-9a-f]{16,64}$/i.test(sig)) return false;
    const owner = this.host.resolveSession(targetSessionId);
    const expected = this.signEnvelope(meta, owner, body);
    const a = Buffer.from(sig.toLowerCase(), 'utf8');
    const b = Buffer.from(expected.toLowerCase(), 'utf8');
    if (a.length === b.length && timingSafeEqual(a, b)) return true;
    if (owner !== targetSessionId) {
      const alt = this.signEnvelope(meta, targetSessionId, body);
      const c = Buffer.from(alt.toLowerCase(), 'utf8');
      if (a.length === c.length && timingSafeEqual(a, c)) return true;
    }
    return false;
  }

  /**
   * Projects a raw `ChatUserItem` inside `ChatHub`: if `item.text` is a valid HMAC-verified `<qed-peer-message>`
   * bound to `sessionId`, strips the XML wrapper, clips only the displayed body to `CHAT_MESSAGE_MAX`, and populates
   * `item.peer` so the UI renders the honest sender block.
   * Forged or cross-chat replayed tags fail verification and stay ordinary user text (clipped) without `item.peer`.
   */
  projectUserItem(sessionId: string, item: ChatUserItem): ChatUserItem {
    if (!item.text || !item.text.includes('<qed-peer-message')) return item;
    const parsed = parsePeerEnvelope(item.text);
    if (!parsed || !this.verifyEnvelope(sessionId, parsed.meta, parsed.body, parsed.sig)) {
      return item.text.length > CHAT_MESSAGE_MAX ? { ...item, text: clip(item.text, CHAT_MESSAGE_MAX) } : item;
    }
    const { command: _dropCommand, ...rest } = item;
    return {
      ...rest,
      text: clip(parsed.body, CHAT_MESSAGE_MAX),
      peer: parsed.meta,
    };
  }

  // ---------- persistence ---------------------------------------------------------------------

  private emptyState(): PersistedPeerState {
    return {
      v: 1,
      watches: [],
      mailboxes: {},
      pairHops: {},
      chains: {},
      senderWindow: {},
      closeAuth: {},
      reviews: {},
      turnSeqs: {},
      pendingCloses: {},
    };
  }

  private loadState(): PersistedPeerState {
    try {
      const raw = fs.readFileSync(this.stateFile, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedPeerState>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return this.emptyState();
      const mailboxes: Record<string, WatcherMailboxState> = {};
      if (parsed.mailboxes && typeof parsed.mailboxes === 'object') {
        for (const [wid, mb] of Object.entries(parsed.mailboxes)) {
          if (!mb || typeof mb !== 'object') continue;
          const events = Array.isArray(mb.events)
            ? mb.events.map((ev) => (ev.state === 'delivering' ? { ...ev, state: 'queued' as const } : ev))
            : [];
          const deliveredKeys = Array.isArray(mb.deliveredKeys)
            ? mb.deliveredKeys.filter((k): k is string => typeof k === 'string')
            : [];
          const maxSeq = events.reduce((m, e) => Math.max(m, e.seq ?? 0), 0);
          mailboxes[wid] = {
            nextSeq: typeof mb.nextSeq === 'number' && mb.nextSeq > maxSeq ? mb.nextSeq : maxSeq + 1,
            events,
            deliveredKeys: deliveredKeys.slice(-MAX_DELIVERED_KEYS),
          };
        }
      }
      const watches = Array.isArray(parsed.watches) ? parsed.watches.filter((w) => w && w.state === 'armed') : [];

      // Restore persisted turnSeqs AND ensure every persisted armed watch's target starts at >= armedTurnSeq (T-429).
      if (parsed.turnSeqs && typeof parsed.turnSeqs === 'object') {
        for (const [tid, seq] of Object.entries(parsed.turnSeqs)) {
          if (typeof seq === 'number' && Number.isFinite(seq) && seq >= 0) {
            this.turnSeq.set(tid, Math.floor(seq));
          }
        }
      }
      for (const w of watches) {
        const cur = this.turnSeq.get(w.targetId) ?? 0;
        if (w.armedTurnSeq > cur) this.turnSeq.set(w.targetId, w.armedTurnSeq);
      }

      return {
        v: 1,
        watches,
        mailboxes,
        pairHops: parsed.pairHops && typeof parsed.pairHops === 'object' ? { ...parsed.pairHops } : {},
        chains: parsed.chains && typeof parsed.chains === 'object' ? { ...parsed.chains } : {},
        senderWindow: parsed.senderWindow && typeof parsed.senderWindow === 'object' ? { ...parsed.senderWindow } : {},
        closeAuth: parsed.closeAuth && typeof parsed.closeAuth === 'object' ? { ...parsed.closeAuth } : {},
        reviews: parsed.reviews && typeof parsed.reviews === 'object' ? { ...parsed.reviews } : {},
        turnSeqs: Object.fromEntries(this.turnSeq),
        pendingCloses: parsed.pendingCloses && typeof parsed.pendingCloses === 'object' ? { ...parsed.pendingCloses } : {},
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        this.host.log(`peer-chat: не удалось прочитать ${this.stateFile}: ${(e as Error).message}`);
      }
      return this.emptyState();
    }
  }

  private persist(): void {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      for (const mb of Object.values(this.state.mailboxes)) {
        let delivered = mb.events.filter((e) => e.state === 'delivered').length;
        if (delivered > MAX_DELIVERED_HISTORY) {
          let drop = delivered - MAX_DELIVERED_HISTORY;
          mb.events = mb.events.filter((e) => {
            if (e.state === 'delivered' && drop > 0) {
              drop--;
              return false;
            }
            return true;
          });
        }
        if (mb.deliveredKeys.length > MAX_DELIVERED_KEYS) {
          mb.deliveredKeys = mb.deliveredKeys.slice(-MAX_DELIVERED_KEYS);
        }
      }
      const reviewKeys = Object.keys(this.state.reviews);
      if (reviewKeys.length > MAX_REVIEWS_STORED) {
        const sorted = reviewKeys.sort((a, b) => (this.state.reviews[a]?.at ?? '').localeCompare(this.state.reviews[b]?.at ?? ''));
        for (const old of sorted.slice(0, reviewKeys.length - MAX_REVIEWS_STORED)) {
          delete this.state.reviews[old];
        }
      }
      // Keep persisted turnSeqs bounded while always retaining every watched target.
      const watchedTargets = new Set(this.state.watches.map((w) => w.targetId));
      const seqEntries = [...this.turnSeq.entries()];
      if (seqEntries.length > MAX_TURN_SEQS_STORED) {
        const kept = seqEntries.filter(([tid]) => watchedTargets.has(tid));
        const extra = seqEntries.filter(([tid]) => !watchedTargets.has(tid)).slice(-(MAX_TURN_SEQS_STORED - kept.length));
        this.state.turnSeqs = Object.fromEntries([...kept, ...extra]);
      } else {
        this.state.turnSeqs = Object.fromEntries(seqEntries);
      }

      writeFileAtomic(this.stateFile, JSON.stringify(this.state, null, 2));
      this.persistDirty = false;
      if (this.persistRetryTimer) {
        clearTimeout(this.persistRetryTimer);
        this.persistRetryTimer = null;
      }
    } catch (e) {
      this.persistDirty = true;
      this.host.log(`peer-chat: ошибка сохранения состояния: ${(e as Error).message}`);
      if (!this.disposed && !this.persistRetryTimer) {
        this.persistRetryTimer = setTimeout(() => {
          this.persistRetryTimer = null;
          if (this.persistDirty && !this.disposed) this.persist();
        }, PERSIST_RETRY_MS);
        this.persistRetryTimer.unref?.();
      }
    }
  }

  // ---------- helpers -------------------------------------------------------------------------

  private requireTopLevelCaller(rawSessionId: string): { id: string; info: SessionInfo; root: string | null } {
    const trimmed = (rawSessionId ?? '').trim();
    if (!trimmed) throw new HttpError(400, { error: 'сессия отправителя не указана (from_session)' });
    const id = this.host.resolveSession(trimmed);
    const info = this.host.getSession(id);
    if (!info) throw new HttpError(404, { error: 'сессия отправителя не найдена — возможно, уже закрыта' });
    if (info.parent_session) {
      throw new HttpError(403, { error: 'дочерние субагенты не могут обращаться к другим чатам — используй reply_to_parent' });
    }
    if (this.host.isReadOnly(id)) {
      throw new HttpError(403, { error: 'в режиме чтения обмен с другими чатами недоступен' });
    }
    return { id, info, root: this.host.sessionRoot(id) ?? null };
  }

  /** Human-readable sender label in genitive case for «От …» (`задачи T-429 «…»`, `чата «Ночной диспетчер»`, `чата без задачи`). */
  labelFor(info: SessionInfo, root: string | null): string {
    if (info.task) {
      const card = root ? this.host.effectiveTask(root, info.task) : null;
      return `задачи ${taskRef(info.task, card?.title, 60)}`;
    }
    if (info.chat_title?.trim()) return `чата «${shorten(oneLine(info.chat_title), 60)}»`;
    if (info.loose) return `чата (${LOOSE_REF})`;
    return 'чата без задачи';
  }

  /** Short model label for discovery output. */
  private modelOf(info: SessionInfo): string | undefined {
    const a = agentOf(info);
    if (a === 'codex') return info.codex_model || undefined;
    if (a === 'antigravity') return info.agy_model || undefined;
    return info.profile || undefined;
  }

  private summarizeSession(info: SessionInfo, root: string | null, callerId: string): PeerChatSummary {
    const card = info.task && root ? this.host.effectiveTask(root, info.task) : null;
    const watching = this.state.watches.some((w) => w.watcherId === callerId && w.targetId === info.session_id);
    const repoName = info.loose ? LOOSE_REF : root ? this.host.projectName(root) : LOOSE_REF;
    const model = this.modelOf(info);
    return {
      session_id: info.session_id,
      is_self: info.session_id === callerId,
      task: info.task,
      ...(card?.title ? { task_title: card.title } : {}),
      ...(card?.kind ? { task_kind: card.kind } : {}),
      ...(card?.status ? { task_status: card.status } : {}),
      ...(card?.merge && card.merge !== 'none' ? { task_merge: card.merge } : {}),
      ...(info.chat_title ? { chat_title: info.chat_title } : {}),
      ...(info.loose ? { loose: true } : {}),
      repo: info.loose ? null : root,
      repo_name: repoName,
      agent: agentOf(info),
      ...(model ? { model } : {}),
      state: info.state,
      state_label: sessionStateLabel(info) ?? info.state,
      ...(isIdleAsleep(info) ? { idle_asleep: true } : {}),
      ...(info.asleep ? { asleep: info.asleep } : {}),
      ...(info.review ? { review: info.review } : {}),
      ...(info.last_ask ? { last_ask: info.last_ask } : {}),
      ...(info.last_message ? { last_message: shorten(oneLine(info.last_message), 240) } : {}),
      updated: info.updated,
      ...(watching ? { watching: true } : {}),
    };
  }

  private resolveTarget(
    caller: { id: string; root: string | null },
    rawTarget: string,
    opts: { repo?: string; includeEnded?: boolean } = {},
  ): { id: string; info: SessionInfo; root: string | null } {
    const target = (rawTarget ?? '').trim();
    if (!target) throw new HttpError(400, { error: 'укажи целевой чат или задачу (session_id или T-NNN)' });
    const explicitRepo = opts.repo?.trim() || undefined;

    const upper = target.toUpperCase();
    if (TASK_ID_RE.test(upper)) {
      // When `repo` is explicitly specified, strictly confine resolution to that project (never cross-project fallback).
      if (explicitRepo) {
        const found = this.host.findTaskSession(explicitRepo, upper, opts.includeEnded);
        if (found && !found.parent_session) {
          return { id: found.session_id, info: found, root: this.host.sessionRoot(found.session_id) ?? explicitRepo };
        }
        throw new HttpError(404, {
          error: `в проекте ${this.host.projectName(explicitRepo)} у задачи ${upper} нет открытой сессии → сначала открой её через qed open ${upper} --now`,
        });
      }

      const repoCandidates: string[] = [];
      if (caller.root) repoCandidates.push(caller.root);
      const openRoot = this.host.root();
      if (openRoot && !repoCandidates.some((r) => sameRoot(r, openRoot))) repoCandidates.push(openRoot);
      for (const r of repoCandidates) {
        const found = this.host.findTaskSession(r, upper, opts.includeEnded);
        if (found) {
          if (found.parent_session) continue;
          return { id: found.session_id, info: found, root: this.host.sessionRoot(found.session_id) ?? r };
        }
      }
      // Fallback: search all known sessions across projects if unique
      const everywhere = this.host
        .listSessionsEverywhere()
        .filter(
          ({ info }) =>
            !info.parent_session &&
            info.task === upper &&
            (opts.includeEnded || isLiveState(info.state) || isIdleAsleep(info)),
        );
      if (everywhere.length === 1) {
        return { id: everywhere[0]!.info.session_id, info: everywhere[0]!.info, root: everywhere[0]!.root };
      }
      if (everywhere.length > 1) {
        throw new HttpError(409, { error: `задача ${upper} открыта сразу в нескольких проектах → укажи repo или точный session_id` });
      }
      throw new HttpError(404, {
        error: `у задачи ${upper} нет открытой сессии → сначала открой её через qed open ${upper} --now`,
      });
    }

    if (!SESSION_ID_RE.test(target)) {
      throw new HttpError(400, { error: `некорректный target «${target}» → укажи UUID сессии из list_chats или номер задачи T-NNN` });
    }
    const id = this.host.resolveSession(target);
    const info = this.host.getSession(id);
    if (!info) throw new HttpError(404, { error: `чат ${target} не найден — возможно, уже закрыт` });
    if (info.parent_session) {
      throw new HttpError(409, {
        error: 'это дочерний субагент, а не независимый чат → используй send_to_agent / read_agent / wait_agent',
      });
    }
    const sessionRoot = this.host.sessionRoot(id) ?? null;
    if (explicitRepo && (!sessionRoot || !sameRoot(sessionRoot, explicitRepo))) {
      throw new HttpError(404, {
        error: `чат ${target} не относится к указанному проекту ${this.host.projectName(explicitRepo)}`,
      });
    }
    return { id, info, root: sessionRoot };
  }

  private mailboxOf(watcherId: string): WatcherMailboxState {
    let mb = this.state.mailboxes[watcherId];
    if (!mb) {
      mb = { nextSeq: 1, events: [], deliveredKeys: [] };
      this.state.mailboxes[watcherId] = mb;
    }
    return mb;
  }

  // ---------- human authorization & loop reset ------------------------------------------------

  private applyCloseDirective(
    prev: CloseAuthState | undefined,
    dir: ReturnType<typeof detectHumanClosePermission>,
    text: string,
    scopeRepo: string | null,
  ): CloseAuthState | null {
    if (!dir) return null;
    const at = nowIso();
    const excerpt = shorten(oneLine(text), 160);
    if (dir.action === 'deny') {
      return { allowed: false, at, excerpt, repo: null, tasks: [], broad: true };
    }
    const sameProject = prev?.allowed && (!prev.repo || !scopeRepo || sameRoot(prev.repo, scopeRepo));
    const prevTasks = sameProject ? (prev?.tasks ?? []) : [];
    const mergedTasks = [...new Set([...prevTasks, ...dir.tasks])];
    const broad = dir.broad || (sameProject && prev?.broad === true);
    return {
      allowed: true,
      at,
      excerpt,
      repo: scopeRepo,
      tasks: mergedTasks,
      broad,
    };
  }

  /**
   * Called whenever a genuine human message arrives in a top-level chat:
   * - resets anti-ping-pong counters involving `sessionId`;
   * - clears any `peer-close-lock` on that task session (human input restores normal closing ability);
   * - updates explicit scoped auto-close authorization if granted or revoked.
   */
  onHumanMessage(sessionId: string, text: string): void {
    const id = this.host.resolveSession(sessionId);
    const info = this.host.getSession(id);
    const root = this.host.sessionRoot(id) ?? null;
    if (info?.task && root) {
      clearPeerCloseLock(root, info.task);
    }

    let dirty = false;

    for (const key of Object.keys(this.state.pairHops)) {
      if (key.startsWith(`${id}|`) || key.endsWith(`|${id}`)) {
        delete this.state.pairHops[key];
        dirty = true;
      }
    }
    if (this.state.chains[id]) {
      delete this.state.chains[id];
      dirty = true;
    }
    if (this.state.senderWindow[id]) {
      delete this.state.senderWindow[id];
      dirty = true;
    }

    const scopeRepo = info?.loose ? null : root;
    const nextAuth = this.applyCloseDirective(this.state.closeAuth[id], detectHumanClosePermission(text), text, scopeRepo);
    if (nextAuth) {
      this.state.closeAuth[id] = nextAuth;
      dirty = true;
    }

    // Clear exhausted wakes on human interaction so pending peer summaries can deliver again.
    const mb = this.state.mailboxes[id];
    if (mb) {
      let cleared = false;
      for (const ev of mb.events) {
        if (ev.state === 'queued' && ev.exhausted) {
          delete ev.exhausted;
          cleared = true;
        }
      }
      if (cleared) dirty = true;
    }
    this.wakeRetryAttempts.delete(id);

    if (dirty) this.persist();
  }

  /**
   * Checks whether the user explicitly authorized `callerId` to auto-close tasks.
   * When `scope` (`root`, `taskId`) is supplied, enforces project and task-list scoping (fail-closed).
   */
  hasHumanCloseAuthorization(callerId: string, scope?: { root?: string | null; taskId?: string }): boolean {
    const id = this.host.resolveSession(callerId);
    let auth: CloseAuthState | undefined = this.state.closeAuth[id];

    if (!auth) {
      const info = this.host.getSession(id);
      const root = this.host.sessionRoot(id) ?? null;
      const scopeRepo = info?.loose ? null : root;
      this.host.openChatHistory(id);
      for (const it of this.host.chatItems(id)) {
        if (it.kind !== 'user' || it.peer) continue;
        const next = this.applyCloseDirective(auth, detectHumanClosePermission(it.text), it.text, scopeRepo);
        if (next) auth = next;
      }
    }

    if (!auth || !auth.allowed) return false;
    if (scope?.root && auth.repo && !sameRoot(auth.repo, scope.root)) return false;
    if (scope?.taskId) {
      if (auth.broad === true) return true;
      const allowedTasks = auth.tasks ?? [];
      if (!allowedTasks.length) return false;
      return allowedTasks.includes(scope.taskId.toUpperCase());
    }
    return true;
  }

  // ---------- discovery & read ----------------------------------------------------------------

  listChats(callerRaw: string, opts: { allProjects?: boolean; includeEnded?: boolean } = {}): PeerChatListResponse {
    const caller = this.requireTopLevelCaller(callerRaw);
    const callerRoot = caller.root ?? this.host.root();
    const chats: PeerChatSummary[] = [];
    for (const { info, root } of this.host.listSessionsEverywhere()) {
      if (info.parent_session) continue;
      const alive = isLiveState(info.state) || isIdleAsleep(info);
      if (!alive && !opts.includeEnded && info.session_id !== caller.id) continue;
      if (!opts.allProjects && !info.loose && callerRoot && root && !sameRoot(root, callerRoot) && info.session_id !== caller.id) {
        continue;
      }
      chats.push(this.summarizeSession(info, root, caller.id));
    }
    chats.sort((a, b) => {
      if (a.is_self !== b.is_self) return a.is_self ? -1 : 1;
      return b.updated.localeCompare(a.updated);
    });
    const watches = this.watchesOf(caller.id);
    return {
      caller_session: caller.id,
      chats,
      watches,
      auto_close_authorized: this.hasHumanCloseAuthorization(caller.id),
    };
  }

  watchesOf(callerRaw: string): PeerWatchInfo[] {
    const id = this.host.resolveSession(callerRaw);
    return this.state.watches
      .filter((w) => w.watcherId === id)
      .map((w) => ({
        id: w.id,
        watcher_session: w.watcherId,
        target_session: w.targetId,
        target_label: w.targetLabel,
        ...(w.targetTask ? { target_task: w.targetTask } : {}),
        ...(w.targetRepo ? { target_repo: w.targetRepo } : {}),
        state: w.state,
        created_at: w.createdAt,
        source: w.source,
      }));
  }

  /** True when `watcherId` has an active watch on `taskId` in `root` (used by `ReviewService.resolveAutoWatcher`). */
  isWatchingTask(watcherRaw: string, root: string, taskId: string): boolean {
    const id = this.host.resolveSession(watcherRaw);
    const upper = taskId.toUpperCase();
    return this.state.watches.some(
      (w) => w.watcherId === id && w.targetTask === upper && (!w.targetRepo || sameRoot(w.targetRepo, root)),
    );
  }

  readChat(
    callerRaw: string,
    targetRaw: string,
    opts: { repo?: string; offset?: number; maxChars?: number; lastTurns?: number; review?: boolean; reviewAgent?: string } = {},
  ): PeerChatReadResponse {
    const caller = this.requireTopLevelCaller(callerRaw);
    const target = this.resolveTarget(caller, targetRaw, { repo: opts.repo, includeEnded: true });
    let filterAgent: HelperId | undefined;
    if (opts.reviewAgent !== undefined && opts.reviewAgent !== '') {
      const low = opts.reviewAgent.trim().toLowerCase();
      if (!isHelperId(low)) {
        throw new HttpError(400, { error: `неизвестный проверяющий «${opts.reviewAgent}» → укажи codex, antigravity или claude` });
      }
      filterAgent = low;
    }

    this.host.openChatHistory(target.id);
    const items = this.host.chatItems(target.id);
    const maxChars = Math.min(Math.max(500, Math.floor(opts.maxChars ?? 32_000)), 120_000);

    let lastReview: PeerLastReviewView | undefined;
    let storedReview: ReviewOutcomeSummary | undefined;
    if (target.info.task && target.root) {
      storedReview = this.state.reviews[taskKeyOf(target.root, target.info.task)];
      if (storedReview) {
        const card = this.host.effectiveTask(target.root, target.info.task);
        const stale = card
          ? isReviewStale({
              mainRoot: target.root,
              task: card,
              cwdOverride: this.host.taskCwd(target.root, target.info.task),
              treeHash: storedReview.treeHash,
              analysisHash: storedReview.analysisHash,
            })
          : undefined;
        lastReview = {
          at: storedReview.at,
          verdict: storedReview.verdict,
          reason: storedReview.reason,
          agents: [...storedReview.agents],
          answered: [...storedReview.answered],
          failed: storedReview.failed.map((f) => ({ ...f })),
          ...(stale !== undefined ? { stale_code: stale } : {}),
        };
      }
    }

    let full: string;
    if (opts.review) {
      if (!target.info.task || !target.root) {
        throw new HttpError(400, { error: 'режим review=true применим только к сессии задачи T-NNN' });
      }
      if (!storedReview) {
        throw new HttpError(404, { error: `для задачи ${target.info.task} ещё нет сохранённого отчёта ревью` });
      }
      full = formatFullReviewReport(storedReview, filterAgent);
    } else {
      full = latestAssistantText(items, target.info.last_message);
    }

    const offset = Math.min(Math.max(0, Math.floor(opts.offset ?? 0)), full.length);
    const slice = full.slice(offset, offset + maxChars);

    let recentTurns: PeerChatTurnExcerpt[] | undefined;
    if (opts.lastTurns && opts.lastTurns > 0) {
      const limit = Math.min(Math.floor(opts.lastTurns), 20);
      const turns: PeerChatTurnExcerpt[] = [];
      for (const it of items) {
        if (it.kind === 'user') {
          turns.push({
            role: it.peer ? 'peer' : 'user',
            ...(it.peer ? { from_label: it.peer.from_label } : {}),
            at: it.at,
            text: shorten(it.text, 600),
          });
        } else if (it.kind === 'text' && it.text.trim()) {
          turns.push({
            role: 'assistant',
            at: it.at,
            text: shorten(it.text, 800),
          });
        }
      }
      recentTurns = turns.slice(-limit);
    }

    // Reading a settled target acknowledges its unread queued wakes for this caller.
    if (!this.host.isSessionBusy(target.info)) {
      this.acknowledgeTargetEvents(caller.id, target.id);
    }

    return {
      chat: this.summarizeSession(target.info, target.root, caller.id),
      ...(lastReview ? { last_review: lastReview } : {}),
      ...(opts.review ? { review_mode: true } : {}),
      ...(opts.review && filterAgent ? { review_agent: filterAgent } : {}),
      text: slice,
      total_chars: full.length,
      offset,
      returned_chars: slice.length,
      has_more: offset + slice.length < full.length,
      ...(recentTurns ? { recent_turns: recentTurns } : {}),
    };
  }

  // ---------- send & watch --------------------------------------------------------------------

  async send(req: PeerSendRequest): Promise<PeerSendResponse> {
    if (this.host.isClosing()) throw new HttpError(503, { error: 'сервер останавливается' });
    const caller = this.requireTopLevelCaller(req.from_session);
    return this.withSendLock(caller.id, () => this.sendLocked(caller, req));
  }

  private async sendLocked(
    caller: { id: string; info: SessionInfo; root: string | null },
    req: PeerSendRequest,
  ): Promise<PeerSendResponse> {
    if (this.host.isClosing()) throw new HttpError(503, { error: 'сервер останавливается' });
    const intent: PeerMessageIntent = req.intent ?? 'message';
    if (!isPeerMessageIntent(intent)) {
      throw new HttpError(400, { error: `неизвестный intent «${String(req.intent)}» → укажи message или close_task` });
    }
    if (req.require_review !== undefined && typeof req.require_review !== 'boolean') {
      throw new HttpError(400, { error: 'require_review должен быть логическим значением (true или false)' });
    }
    const rawMsg = typeof req.message === 'string' ? req.message.trim() : '';
    if (!rawMsg) throw new HttpError(400, { error: 'текст сообщения пустой → передай message' });
    if (rawMsg.length > PEER_MESSAGE_MAX) {
      throw new HttpError(400, { error: `сообщение длиннее ${PEER_MESSAGE_MAX} символов` });
    }

    let target = this.resolveTarget(caller, req.target, { repo: req.repo, includeEnded: false });
    if (target.id === caller.id) {
      throw new HttpError(409, { error: 'нельзя отправить peer-сообщение самому себе' });
    }

    // Wake idle-asleep target transparently unless explicitly disabled.
    if (isIdleAsleep(target.info)) {
      if (req.wake_if_asleep === false) {
        throw new HttpError(409, { error: `целевой чат (${this.labelFor(target.info, target.root)}) спит в простое` });
      }
      const woke = await this.host.wakeIdleSession(target.id);
      target = { id: woke.session_id, info: woke, root: this.host.sessionRoot(woke.session_id) ?? target.root };
    }
    if (!isLiveState(target.info.state) || !this.host.isLive(target.id)) {
      throw new HttpError(409, {
        error: `целевой чат (${this.labelFor(target.info, target.root)}) не запущен → сначала открой его`,
      });
    }

    // Guard 1: prevent sneaking task-close commands through ordinary `intent: "message"`.
    if (intent === 'message' && target.info.task && isPeerCloseDirective(rawMsg)) {
      throw new HttpError(409, {
        error:
          'команду закрытия задачи нельзя передавать обычным сообщением → используй intent: "close_task" (проходит серверный стоп-кран: разрешение пользователя и зелёные проверки; ревью необязательно)',
      });
    }

    // Guard 2: anti-ping-pong & cycle limits (serialized per caller).
    const pairKey = pairKeyOf(caller.id, target.id);
    const pairCount = this.state.pairHops[pairKey]?.count ?? 0;
    const maxHops = this.timings.maxPairHops;
    if (pairCount >= maxHops) {
      throw new HttpError(409, {
        error: `достигнут лимит автоматических обменов между этими чатами (${maxHops}) → останови цепочку и позови пользователя строкой «Тебе: …»`,
      });
    }
    const senderChain = this.state.chains[caller.id];
    const nextChainDepth = (senderChain?.depth ?? 0) + 1;
    if (nextChainDepth > PEER_CHAIN_DEPTH_MAX) {
      throw new HttpError(409, {
        error: `достигнут предел глубины автоматической цепочки между чатами (${PEER_CHAIN_DEPTH_MAX}) → останови цепочку и позови пользователя`,
      });
    }
    const nowMs = Date.now();
    const win = this.state.senderWindow[caller.id];
    const curWinCount = win && nowMs - win.windowStart < HOURLY_WINDOW_MS ? win.count : 0;
    if (curWinCount >= PEER_SENDER_HOURLY_CAP) {
      throw new HttpError(409, {
        error: `превышен часовой лимит автоматических сообщений без участия человека (${PEER_SENDER_HOURLY_CAP}) → останови цепочку и позови пользователя`,
      });
    }

    // Guard 3: server-side stop-cock for `intent: "close_task"`.
    let closeCard: Task | null = null;
    if (intent === 'close_task') {
      closeCard = this.verifyAutoCloseStopCock(caller.id, target, req);
    }

    const fromLabel = this.labelFor(caller.info, caller.root);
    const targetLabel = this.labelFor(target.info, target.root);
    const fromRepo = caller.root && target.root && !sameRoot(caller.root, target.root) ? this.host.projectName(caller.root) : undefined;
    const wakeOnFinish = req.wake_on_finish === true;
    const msgId = randomUUID();
    const nextHop = pairCount + 1;

    const meta: ChatPeerMeta = {
      id: msgId,
      from_session: caller.id,
      from_label: fromLabel,
      ...(caller.info.task ? { from_task: caller.info.task } : {}),
      ...(fromRepo ? { from_repo: fromRepo } : {}),
      intent,
      ...(wakeOnFinish ? { wake_on_finish: true } : {}),
      hop: nextHop,
    };

    const bodyForTarget =
      intent === 'close_task' && closeCard
        ? `/qed-done ${closeCard.id}\n${rawMsg}\n(Выполни закрытие задачи ${closeCard.id} по навыку qed-done.)`
        : rawMsg;
    const sig = this.signEnvelope(meta, target.id, bodyForTarget);
    const envelope = formatPeerEnvelope(meta, bodyForTarget, sig);

    // Snapshot any existing watch BEFORE transitioning to `awaiting_delivery` so a failed send restores it intact (#13).
    let watch: PeerWatchRecord | undefined;
    let prevWatchSnapshot: PeerWatchRecord | null = null;
    if (wakeOnFinish) {
      const existing = this.state.watches.find((w) => w.watcherId === caller.id && w.targetId === target.id);
      if (existing) prevWatchSnapshot = { ...existing };
      watch = this.upsertWatch({
        watcherId: caller.id,
        targetId: target.id,
        targetLabel,
        targetTask: target.info.task ?? undefined,
        targetRepo: target.root ?? undefined,
        state: 'awaiting_delivery',
        armedTurnSeq: this.turnSeq.get(target.id) ?? 0,
        source: 'send',
        lastMessageId: msgId,
      });
    }

    // Execution-boundary lock (#4): set before delivering ordinary `message` to a task; clear before `close_task`.
    const closeKey = intent === 'close_task' && closeCard && target.root ? taskKeyOf(target.root, closeCard.id) : null;
    const prevPendingClose = closeKey ? this.state.pendingCloses?.[closeKey] : undefined;
    let closeMessage: string | undefined;
    try {
      if (intent === 'close_task' && closeCard && target.root && closeKey) {
        clearPeerCloseLock(target.root, closeCard.id);
        this.state.pendingCloses ??= {};
        this.state.pendingCloses[closeKey] = {
          callerId: caller.id,
          root: target.root,
          taskId: closeCard.id,
          rawMsg,
          autoCloseAuthorized: req.auto_close_authorized === true,
          ...(typeof req.require_review === 'boolean' ? { requireReview: req.require_review } : {}),
          testsGreen: req.tests_green === true,
          ...(req.checks_evidence?.trim() ? { checksEvidence: req.checks_evidence.trim() } : {}),
          wakeOnFinish,
          hop: nextHop,
          createdAt: nowIso(),
        };
        this.persist();
        const flags: string[] = [];
        if (req.skip_release) flags.push('--skip-release');
        else if (req.already_released) flags.push('--already-released');
        closeMessage = await this.host.requestTaskClose(target.root, closeCard.id, flags, envelope);
      } else {
        if (target.info.task && target.root) {
          writePeerCloseLock(target.root, target.info.task, {
            session: target.id,
            from_label: fromLabel,
            at: nowIso(),
          });
        }
        await this.host.deliverPeerMessage(target.id, envelope);
      }
    } catch (e) {
      if (closeKey && this.state.pendingCloses) {
        if (prevPendingClose) this.state.pendingCloses[closeKey] = prevPendingClose;
        else delete this.state.pendingCloses[closeKey];
        this.persist();
      }
      if (watch) {
        if (prevWatchSnapshot) {
          const idx = this.state.watches.findIndex((w) => w.id === watch!.id);
          if (idx >= 0) this.state.watches[idx] = prevWatchSnapshot;
        } else {
          this.removeWatchById(watch.id);
        }
        this.host.syncSessionOverlay(caller.id);
      }
      throw e;
    }

    // Delivery succeeded: advance counters, chain, and arm the watch against the new turn boundary.
    const at = nowIso();
    this.state.pairHops[pairKey] = { count: nextHop, lastAt: at };
    this.state.chains[target.id] = { depth: nextChainDepth, lastFrom: caller.id, lastAt: at };
    this.state.senderWindow[caller.id] =
      win && nowMs - win.windowStart < HOURLY_WINDOW_MS
        ? { count: win.count + 1, windowStart: win.windowStart }
        : { count: 1, windowStart: nowMs };

    if (watch) {
      const nextTurn = (this.turnSeq.get(target.id) ?? 0) + 1;
      this.turnSeq.set(target.id, nextTurn);
      watch.state = 'armed';
      watch.armedAt = at;
      watch.armedTurnSeq = nextTurn;
      this.cancelSettleTimer(target.id);
    }
    this.persist();
    this.host.noteActivity(caller.id);
    this.host.noteActivity(target.id);
    if (watch) this.host.syncSessionOverlay(caller.id);

    this.host.log(
      `peer-chat: ${fromLabel} → ${targetLabel} (${intent}${wakeOnFinish ? ', wake' : ''}, hop ${nextHop}/${maxHops})`,
    );

    return {
      ok: true,
      message_id: msgId,
      from_session: caller.id,
      from_label: fromLabel,
      target_session: target.id,
      target_label: targetLabel,
      ...(target.info.task ? { target_task: target.info.task } : {}),
      intent,
      wake_on_finish: wakeOnFinish,
      ...(watch ? { watch_id: watch.id } : {}),
      hop: nextHop,
      hop_limit: maxHops,
      ...(closeMessage ? { close_message: closeMessage } : {}),
    };
  }

  /**
   * Called by `MergeQueue.advanceClose` right before delivering a queued close request (both initial and retries, #15).
   * Re-verifies the full auto-close stop-cock against live state/auth/code/checks and signs a fresh envelope bound to
   * the ACTUAL target session. Returns `null` for normal human board closes (no pending peer close).
   */
  prepareClosePrompt(root: string, taskId: string, sessionId: string | null): { prompt: string } | { abort: string } | null {
    const key = taskKeyOf(root, taskId);
    const pending = this.state.pendingCloses?.[key];
    if (!pending) return null;

    const callerId = this.host.resolveSession(pending.callerId);
    const callerInfo = this.host.getSession(callerId);
    const callerRoot = this.host.sessionRoot(callerId) ?? null;
    if (!callerInfo) {
      this.clearPendingClose(root, taskId);
      return { abort: 'сессия диспетчера закрылась — автозакрытие отменено' };
    }

    const targetInfo =
      (sessionId ? this.host.getSession(this.host.resolveSession(sessionId)) : undefined) ??
      this.host.findTaskSession(root, taskId, true);
    if (!targetInfo) {
      this.clearPendingClose(root, taskId);
      const reason = `сессия задачи ${taskId} не найдена для подписанной доставки закрытия`;
      this.notifyAbortedClose(pending, root, taskId, reason);
      return { abort: reason };
    }

    try {
      const card = this.verifyAutoCloseStopCock(
        callerId,
        { id: targetInfo.session_id, info: targetInfo, root },
        {
          from_session: callerId,
          target: taskId,
          message: pending.rawMsg,
          intent: 'close_task',
          auto_close_authorized: pending.autoCloseAuthorized,
          ...(typeof pending.requireReview === 'boolean' ? { require_review: pending.requireReview } : {}),
          tests_green: pending.testsGreen,
          checks_evidence: pending.checksEvidence,
        },
        { skipTargetBusyCheck: sessionId !== null },
      );

      clearPeerCloseLock(root, card.id);
      const fromLabel = this.labelFor(callerInfo, callerRoot);
      const fromRepo = callerRoot && !sameRoot(callerRoot, root) ? this.host.projectName(callerRoot) : undefined;
      const meta: ChatPeerMeta = {
        id: randomUUID(),
        from_session: callerId,
        from_label: fromLabel,
        ...(callerInfo.task ? { from_task: callerInfo.task } : {}),
        ...(fromRepo ? { from_repo: fromRepo } : {}),
        intent: 'close_task',
        ...(pending.wakeOnFinish ? { wake_on_finish: true } : {}),
        hop: pending.hop,
      };
      const bodyForTarget = `/qed-done ${card.id}\n${pending.rawMsg}\n(Выполни закрытие задачи ${card.id} по навыку qed-done.)`;
      const sig = this.signEnvelope(meta, targetInfo.session_id, bodyForTarget);
      return { prompt: formatPeerEnvelope(meta, bodyForTarget, sig) };
    } catch (e) {
      const reason = e instanceof HttpError ? String((e.body as { error?: unknown })?.error ?? e.message) : (e as Error).message;
      this.clearPendingClose(root, taskId);
      this.notifyAbortedClose(pending, root, taskId, reason);
      return { abort: reason };
    }
  }

  private notifyAbortedClose(pending: PendingPeerClose, root: string, taskId: string, reason: string): void {
    if (this.disposed || this.host.isClosing()) return;
    const card = this.host.effectiveTask(root, taskId);
    const targetSession = this.host.findTaskSession(root, taskId, true);
    this.enqueueWake({
      watcherId: pending.callerId,
      targetId: targetSession?.session_id ?? `task:${taskId}`,
      targetLabel: `задачи ${taskRef(taskId, card?.title, 60)}`,
      targetTask: taskId,
      targetRepo: root,
      kind: 'failed',
      idempotencyKey: `close-abort:${rootKey(root)}:${taskId}:${nowIso()}`,
      fullText: `Автозакрытие ${taskId} отменено при повторной доставке.`,
      error: reason,
      urgent: true,
    });
  }

  /** Clears a pending peer close entry (called after delivery, task closure, or human board «Готово» click). */
  clearPendingClose(root: string, taskId: string, opts: { clearLock?: boolean } = {}): void {
    if (opts.clearLock) clearPeerCloseLock(root, taskId);
    const key = taskKeyOf(root, taskId);
    if (this.state.pendingCloses && key in this.state.pendingCloses) {
      delete this.state.pendingCloses[key];
      this.persist();
    }
  }

  /** Subscribes to or cancels automatic board wake notifications for a target chat/task without sending a message. */
  watch(req: PeerWatchRequest): PeerWatchResponse {
    if (this.host.isClosing()) throw new HttpError(503, { error: 'сервер останавливается' });
    const caller = this.requireTopLevelCaller(req.from_session);
    const target = this.resolveTarget(caller, req.target, { repo: req.repo, includeEnded: req.unwatch === true });
    if (target.id === caller.id) {
      throw new HttpError(409, { error: 'нельзя подписаться на собственный чат' });
    }
    const targetLabel = this.labelFor(target.info, target.root);

    if (req.unwatch === true) {
      const before = this.state.watches.length;
      this.state.watches = this.state.watches.filter((w) => !(w.watcherId === caller.id && w.targetId === target.id));
      if (this.state.watches.length !== before) {
        this.persist();
        this.host.syncSessionOverlay(caller.id);
      }
      return {
        ok: true,
        watching: false,
        target_session: target.id,
        target_label: targetLabel,
        ...(target.info.task ? { target_task: target.info.task } : {}),
        target_state: target.info.state,
      };
    }

    const busy = this.host.isSessionBusy(target.info);
    const w = this.upsertWatch({
      watcherId: caller.id,
      targetId: target.id,
      targetLabel,
      targetTask: target.info.task ?? undefined,
      targetRepo: target.root ?? undefined,
      state: 'armed',
      armedAt: nowIso(),
      armedTurnSeq: this.turnSeq.get(target.id) ?? 0,
      source: 'watch',
    });
    this.persist();
    this.host.syncSessionOverlay(caller.id);

    return {
      ok: true,
      watching: true,
      watch_id: w.id,
      target_session: target.id,
      target_label: targetLabel,
      ...(target.info.task ? { target_task: target.info.task } : {}),
      target_state: target.info.state,
      ...(busy ? {} : { target_already_idle: true }),
    };
  }

  private verifyAutoCloseStopCock(
    callerId: string,
    target: { id: string; info: SessionInfo; root: string | null },
    req: PeerSendRequest,
    opts: { skipTargetBusyCheck?: boolean } = {},
  ): Task {
    if (!target.info.task || !target.root) {
      throw new HttpError(409, {
        error: 'стоп-кран автозакрытия: команда закрытия применима только к сессии задачи T-NNN',
      });
    }
    const card = this.host.effectiveTask(target.root, target.info.task);
    if (!card || card.status !== 'doing') {
      throw new HttpError(409, {
        error: `стоп-кран автозакрытия: задача ${target.info.task} не находится в статусе «в работе»`,
      });
    }
    if ((!opts.skipTargetBusyCheck && this.host.isSessionBusy(target.info)) || this.host.hasOpenAsk(target.info)) {
      throw new HttpError(409, {
        error: `стоп-кран автозакрытия: сессия задачи ${card.id} ещё занята или ждёт подтверждения → дождись окончания хода`,
      });
    }
    if (this.host.hasActiveReview(target.root, card.id)) {
      throw new HttpError(409, {
        error: `стоп-кран автозакрытия: ревью задачи ${card.id} ещё идёт или стоит в очереди → дождись его итога или останови qed review ${card.id} --stop`,
      });
    }
    if (asksPerson(target.info.last_ask)) {
      throw new HttpError(409, {
        error: `стоп-кран автозакрытия: задача ${card.id} ждёт ответа пользователя на вопрос («${shorten(target.info.last_ask ?? '', 80)}») → останови цепочку и позови пользователя`,
      });
    }

    // Condition 1: scoped human authorization in dispatcher chat (project + task scope).
    if (
      req.auto_close_authorized !== true ||
      !this.hasHumanCloseAuthorization(callerId, { root: target.root, taskId: card.id })
    ) {
      throw new HttpError(409, {
        error:
          `стоп-кран автозакрытия: нет явного разрешения пользователя на закрытие ${card.id} в этом чате → останови цепочку и спроси пользователя строкой «Тебе: …»`,
      });
    }

    // Condition 2: review is optional by default (T-432).
    // - require_review === false: skip review checks (e.g. user asked «закрой без ревью»).
    // - require_review === true: strictly require a clean, non-stale review.
    // - undefined (default): no review is required; if a review WAS recorded, verify it is clean and non-stale.
    if (req.require_review !== false) {
      const review = this.state.reviews[taskKeyOf(target.root, card.id)];
      if (!review) {
        if (req.require_review === true) {
          throw new HttpError(409, {
            error: `стоп-кран автозакрытия: для ${card.id} не зафиксировано ревью → сначала запусти qed review ${card.id} --watch или передай require_review: false`,
          });
        }
      } else {
        if (review.verdict !== 'clean') {
          throw new HttpError(409, {
            error: `стоп-кран автозакрытия: последнее ревью ${card.id} не чистое (${review.verdict}: ${review.reason}) → исправь замечания и проведи повторное ревью (или передай require_review: false, если пользователь разрешил закрыть без ревью)`,
          });
        }
        const stale = isReviewStale({
          mainRoot: target.root,
          task: card,
          cwdOverride: this.host.taskCwd(target.root, card.id),
          treeHash: review.treeHash,
          analysisHash: review.analysisHash,
        });
        if (stale) {
          throw new HttpError(409, {
            error: `стоп-кран автозакрытия: файлы задачи ${card.id} менялись после последнего чистого ревью → проведи повторное ревью (или передай require_review: false, если пользователь разрешил закрыть без ревью)`,
          });
        }
      }
    }

    // Condition 3: verified green tests / checks after last edit for implementation tasks.
    if (card.kind !== 'analysis') {
      if (req.tests_green !== true || !req.checks_evidence?.trim()) {
        throw new HttpError(409, {
          error:
            'стоп-кран автозакрытия: укажи tests_green: true и checks_evidence (какие проверки/тесты прошли зелёными)',
        });
      }
      this.host.openChatHistory(target.id);
      const checkRes = verifyChecksAfterLastEdit(this.host.chatItems(target.id));
      if (!checkRes.ok) {
        throw new HttpError(409, {
          error: `стоп-кран автозакрытия: ${checkRes.reason}`,
        });
      }
    }

    return card;
  }

  private upsertWatch(input: Omit<PeerWatchRecord, 'id' | 'createdAt'>): PeerWatchRecord {
    const existing = this.state.watches.find((w) => w.watcherId === input.watcherId && w.targetId === input.targetId);
    if (existing) {
      Object.assign(existing, input);
      return existing;
    }
    const rec: PeerWatchRecord = {
      id: randomUUID(),
      createdAt: nowIso(),
      ...input,
    };
    this.state.watches.push(rec);
    return rec;
  }

  private removeWatchById(id: string): void {
    const before = this.state.watches.length;
    this.state.watches = this.state.watches.filter((w) => w.id !== id);
    if (this.state.watches.length !== before) this.persist();
  }

  private cancelSettleTimer(targetId: string): void {
    const t = this.settleTimers.get(targetId);
    if (!t) return;
    clearTimeout(t);
    this.settleTimers.delete(targetId);
  }

  // ---------- target lifecycle hooks ----------------------------------------------------------

  onTargetTurnStarted(targetRaw: string): void {
    const id = this.host.resolveSession(targetRaw);
    this.turnSeq.set(id, (this.turnSeq.get(id) ?? 0) + 1);
    this.cancelSettleTimer(id);
  }

  onTargetTurnEnded(
    targetRaw: string,
    outcome: { status: 'completed' | 'failed' | 'interrupted'; answer?: string; error?: string },
  ): void {
    if (this.disposed || this.host.isClosing()) return;
    const id = this.host.resolveSession(targetRaw);
    const armed = this.state.watches.filter((w) => w.targetId === id && w.state === 'armed');
    if (!armed.length) return;
    const seqAtEnd = this.turnSeq.get(id) ?? 0;

    if (outcome.status === 'failed' || outcome.status === 'interrupted') {
      this.cancelSettleTimer(id);
      this.fireTargetEvent(id, {
        kind: 'failed',
        urgent: true,
        error: outcome.error || (outcome.status === 'interrupted' ? 'ход остановлен пользователем' : 'ошибка хода'),
        summary: outcome.answer,
        seqAtEnd,
      });
      return;
    }

    // Settle window protects against late turn-end callbacks overwriting an already-started new turn (Memory Note #1).
    this.cancelSettleTimer(id);
    const timer = setTimeout(() => {
      this.settleTimers.delete(id);
      if (this.disposed || this.host.isClosing()) return;
      if ((this.turnSeq.get(id) ?? 0) !== seqAtEnd) return;
      const info = this.host.getSession(id);
      if (!info) return;
      if (info.state === 'running' || info.state === 'starting' || info.state === 'background') return;
      if (this.host.isSessionBusy(info)) return;

      const root = this.host.sessionRoot(id) ?? null;
      const card = info.task && root ? this.host.effectiveTask(root, info.task) : null;
      if (card?.status === 'done') {
        this.fireTargetEvent(id, {
          kind: 'task_closed',
          urgent: false,
          summary: outcome.answer || latestAssistantText(this.host.chatItems(id), info.last_message),
          seqAtEnd,
        });
        return;
      }

      if (info.state === 'limit' || !!info.asleep) {
        this.fireTargetEvent(id, {
          kind: 'limit_sleep',
          urgent: true,
          error: info.asleep ? `спит до сброса лимита (${info.asleep})` : 'достигнут лимит',
          summary: outcome.answer || info.last_message,
          seqAtEnd,
        });
        return;
      }

      if (info.state === 'needs_input' || this.host.hasOpenAsk(info)) {
        this.fireTargetEvent(id, {
          kind: 'needs_input',
          urgent: true,
          error: info.permission?.title || info.last_ask || 'нужен ответ или подтверждение человека',
          summary: outcome.answer || info.last_message,
          seqAtEnd,
        });
        return;
      }

      const full = outcome.answer?.trim() || latestAssistantText(this.host.chatItems(id), info.last_message);
      const hasQuestion = asksPerson(info.last_ask);
      this.fireTargetEvent(id, {
        kind: hasQuestion ? 'question' : 'completed',
        urgent: hasQuestion,
        ...(hasQuestion && info.last_ask ? { error: `вопрос: ${info.last_ask}` } : {}),
        summary: full,
        seqAtEnd,
      });
    }, this.timings.turnSettleMs);
    timer.unref?.();
    this.settleTimers.set(id, timer);
  }

  onTargetNeedsInput(targetRaw: string, detail?: string): void {
    if (this.disposed || this.host.isClosing()) return;
    const id = this.host.resolveSession(targetRaw);
    this.cancelSettleTimer(id);
    this.fireTargetEvent(id, {
      kind: 'needs_input',
      urgent: true,
      error: detail || 'нужно подтверждение пользователя',
      seqAtEnd: this.turnSeq.get(id) ?? 0,
    });
  }

  onTargetLimitSleep(targetRaw: string, until?: string): void {
    if (this.disposed || this.host.isClosing()) return;
    const id = this.host.resolveSession(targetRaw);
    this.cancelSettleTimer(id);
    this.fireTargetEvent(id, {
      kind: 'limit_sleep',
      urgent: true,
      error: until ? `спит до сброса лимита (${until})` : 'ушёл в сон по лимиту',
      seqAtEnd: this.turnSeq.get(id) ?? 0,
    });
  }

  onTargetSessionEnded(targetRaw: string, reason?: string): void {
    if (this.disposed || this.host.isClosing()) return;
    const id = this.host.resolveSession(targetRaw);
    this.cancelSettleTimer(id);

    // Clean up any watches OWNED by the ended watcher session.
    const ownedRemoved = this.state.watches.some((w) => w.watcherId === id);
    if (ownedRemoved) {
      this.state.watches = this.state.watches.filter((w) => w.watcherId !== id);
    }

    // Wake watchers monitoring `id` regardless of turnSeq (session ended!).
    const info = this.host.getSession(id);
    const root = this.host.sessionRoot(id) ?? null;
    const card = info?.task && root ? this.host.effectiveTask(root, info.task) : null;
    const closed = reason === 'task closed' || card?.status === 'done';
    const fired = this.fireTargetEvent(id, {
      kind: closed ? 'task_closed' : 'ended',
      urgent: !closed,
      error: closed ? undefined : reason ? `сессия закрылась (${reason})` : 'сессия закрылась',
      summary: info ? latestAssistantText(this.host.chatItems(id), info.last_message) : undefined,
      seqAtEnd: this.turnSeq.get(id) ?? 0,
      ignoreTurnSeq: true,
    });
    if (ownedRemoved && !fired) this.persist();
  }

  onTaskClosed(root: string, taskId: string): void {
    clearPeerCloseLock(root, taskId);
    this.clearPendingClose(root, taskId);
    if (this.disposed || this.host.isClosing()) return;
    const upper = taskId.toUpperCase();
    const matching = this.state.watches.filter(
      (w) => w.state === 'armed' && w.targetTask === upper && (!w.targetRepo || sameRoot(w.targetRepo, root)),
    );
    const seenTargets = new Set<string>();
    for (const w of matching) {
      if (seenTargets.has(w.targetId)) continue;
      seenTargets.add(w.targetId);
      this.fireTargetEvent(w.targetId, {
        kind: 'task_closed',
        urgent: false,
        summary: `Задача ${upper} закрыта.`,
        seqAtEnd: this.turnSeq.get(w.targetId) ?? 0,
        ignoreTurnSeq: true,
      });
    }
  }

  /**
   * Called by `ReviewService.onCompleted` whenever a live review settles (clean, findings, incomplete, failed, stopped).
   * Always persists the verified outcome for the auto-close stop-cock and full-text `read_chat(..., review=true)`,
   * and wakes any subscribed dispatcher watcher.
   */
  onReviewCompleted(
    root: string,
    task: Task,
    outcome: ReviewOutcomeSummary,
    meta: { watcherSession?: string; deliveredToTask: boolean },
  ): void {
    const stored: ReviewOutcomeSummary = {
      ...outcome,
      results: outcome.results.map((r) => ({
        ...r,
        ...(r.result && r.result.length > MAX_REVIEW_REPLY_STORED
          ? { result: r.result.slice(0, MAX_REVIEW_REPLY_STORED) }
          : {}),
      })),
    };
    this.state.reviews[taskKeyOf(root, task.id)] = stored;

    if (this.disposed || this.host.isClosing()) {
      this.persist();
      return;
    }
    const watcherIds = new Set<string>();
    if (meta.watcherSession) {
      watcherIds.add(this.host.resolveSession(meta.watcherSession));
    }
    if (!meta.deliveredToTask) {
      for (const w of this.state.watches) {
        if (w.state === 'armed' && w.targetTask === task.id && (!w.targetRepo || sameRoot(w.targetRepo, root))) {
          watcherIds.add(w.watcherId);
        }
      }
    }
    if (!watcherIds.size) {
      this.persist();
      return;
    }

    const targetSession = this.host.findTaskSession(root, task.id, true);
    const targetId = targetSession?.session_id ?? `task:${task.id}`;
    const targetLabel = `задачи ${taskRef(task.id, task.title, 60)}`;
    const kind: PeerWakeKind =
      outcome.verdict === 'clean' || outcome.verdict === 'findings' ? 'review_completed' : 'review_failed';
    const summaryLines: string[] = [
      `Вердикт: ${outcome.verdict} — ${outcome.reason}`,
      ...outcome.results.map((r) => {
        const who = HELPER_LABEL[r.agent];
        if (r.status === 'done' && r.result?.trim()) {
          const excerpt = compactSummary(r.result, 700).summary;
          return `[${who}${r.sessionId ? ` · session_id=${r.sessionId}` : ''}]:\n${excerpt}`;
        }
        return `[${who} · ${r.status}]: ${r.error || 'ответа нет'}`;
      }),
    ];
    const fullText = summaryLines.join('\n\n');
    const idem = `review:${rootKey(root)}:${task.id}:${outcome.at}:${outcome.verdict}`;

    const toSchedule: string[] = [];
    for (const watcherId of watcherIds) {
      if (watcherId === targetId) continue;
      const added = this.enqueueWake(
        {
          watcherId,
          targetId,
          targetLabel,
          targetTask: task.id,
          targetRepo: root,
          kind,
          idempotencyKey: idem,
          fullText,
          error: kind === 'review_failed' ? outcome.reason : undefined,
          urgent: true,
          reviewVerdict: outcome.verdict,
          reviewAgents: outcome.agents,
        },
        { deferPersist: true },
      );
      if (added) toSchedule.push(watcherId);
    }
    this.persist();
    for (const watcherId of toSchedule) {
      this.host.syncSessionOverlay(watcherId);
      this.scheduleWake(watcherId);
    }
  }

  /** Atomically transitions matched watches into mailbox wake events with a single `persist()` (#17). */
  private fireTargetEvent(
    targetId: string,
    opts: {
      kind: PeerWakeKind;
      urgent: boolean;
      summary?: string;
      error?: string;
      seqAtEnd: number;
      ignoreTurnSeq?: boolean;
    },
  ): boolean {
    const matched = this.state.watches.filter(
      (w) => w.targetId === targetId && w.state === 'armed' && (opts.ignoreTurnSeq || opts.seqAtEnd >= w.armedTurnSeq),
    );
    if (!matched.length) return false;

    const firedIds = new Set(matched.map((w) => w.id));
    this.state.watches = this.state.watches.filter((w) => !firedIds.has(w.id));

    const toNotify = new Set<string>();
    for (const w of matched) {
      const idem = `${w.id}:${targetId}:s${opts.seqAtEnd}:${opts.kind}`;
      this.enqueueWake(
        {
          watcherId: w.watcherId,
          targetId: w.targetId,
          targetLabel: w.targetLabel,
          targetTask: w.targetTask,
          targetRepo: w.targetRepo,
          kind: opts.kind,
          idempotencyKey: idem,
          fullText: opts.summary ?? '',
          error: opts.error,
          urgent: opts.urgent,
        },
        { deferPersist: true },
      );
      toNotify.add(this.host.resolveSession(w.watcherId));
    }

    this.persist();
    for (const watcherId of toNotify) {
      this.host.syncSessionOverlay(watcherId);
      this.scheduleWake(watcherId);
    }
    return true;
  }

  // ---------- mailbox & silent wake delivery --------------------------------------------------

  private enqueueWake(
    input: {
      watcherId: string;
      targetId: string;
      targetLabel: string;
      targetTask?: string;
      targetRepo?: string;
      kind: PeerWakeKind;
      idempotencyKey: string;
      fullText: string;
      error?: string;
      urgent: boolean;
      reviewVerdict?: ReviewOutcomeSummary['verdict'];
      reviewAgents?: HelperId[];
    },
    opts: { deferPersist?: boolean } = {},
  ): boolean {
    const watcherId = this.host.resolveSession(input.watcherId);
    const mb = this.mailboxOf(watcherId);
    if (mb.events.some((e) => e.idempotencyKey === input.idempotencyKey) || mb.deliveredKeys.includes(input.idempotencyKey)) {
      return false;
    }
    const compact = compactSummary(input.fullText);
    const ev: PeerWakeEvent = {
      id: randomUUID(),
      idempotencyKey: input.idempotencyKey,
      seq: mb.nextSeq++,
      watcherId,
      targetId: input.targetId,
      targetLabel: input.targetLabel,
      ...(input.targetTask ? { targetTask: input.targetTask } : {}),
      ...(input.targetRepo ? { targetRepo: input.targetRepo } : {}),
      kind: input.kind,
      state: 'queued',
      createdAt: nowIso(),
      summary: compact.summary,
      ...(compact.truncated ? { truncated: true } : {}),
      ...(compact.fullChars ? { fullChars: compact.fullChars } : {}),
      ...(input.error ? { error: input.error } : {}),
      urgent: input.urgent,
      attempts: 0,
      ...(input.reviewVerdict ? { reviewVerdict: input.reviewVerdict } : {}),
      ...(input.reviewAgents?.length ? { reviewAgents: [...input.reviewAgents] } : {}),
    };
    mb.events.push(ev);
    this.wakeRetryAttempts.delete(watcherId);
    if (!opts.deferPersist) {
      this.persist();
      this.host.syncSessionOverlay(watcherId);
      this.scheduleWake(watcherId);
    }
    return true;
  }

  activeWatchCount(sessionRaw: string): number {
    const id = this.host.resolveSession(sessionRaw);
    const watches = this.state.watches.filter((w) => w.watcherId === id).length;
    const watchedReview = this.host.hasWatchedReview?.(id) ? 1 : 0;
    return watches + watchedReview;
  }

  hasPendingWake(sessionRaw: string): boolean {
    const id = this.host.resolveSession(sessionRaw);
    if (this.deliveringWatchers.has(id)) return true;
    const mb = this.state.mailboxes[id];
    if (!mb) return false;
    return mb.events.some((e) => (e.state === 'queued' && !e.exhausted) || e.state === 'delivering');
  }

  /** Called when a watcher session becomes idle / clears an ask / exits limit sleep / reconnects after restart. */
  onWatcherIdleForWake(sessionRaw: string): void {
    if (this.disposed || this.host.isClosing()) return;
    const id = this.host.resolveSession(sessionRaw);
    if (this.hasPendingWake(id)) {
      this.scheduleWake(id);
    }
  }

  /** Called when an agent's limit sleep wakes so queued peer wakes can deliver immediately. */
  onAgentLimitWoke(agent: 'claude' | 'codex' | 'antigravity'): void {
    if (this.disposed || this.host.isClosing()) return;
    for (const watcherId of Object.keys(this.state.mailboxes)) {
      const info = this.host.getSession(watcherId);
      if (!info || info.exit_code !== undefined || agentOf(info) !== agent) continue;
      const mb = this.state.mailboxes[watcherId];
      if (!mb) continue;
      let cleared = false;
      for (const ev of mb.events) {
        if (ev.state === 'queued' && ev.exhausted) {
          delete ev.exhausted;
          cleared = true;
        }
      }
      if (cleared) this.persist();
      this.wakeRetryAttempts.delete(watcherId);
      if (this.hasPendingWake(watcherId)) {
        this.host.syncSessionOverlay(watcherId);
        this.scheduleWake(watcherId);
      }
    }
  }

  /** Piggybacks ready peer-wake events onto a simultaneous human message (confirms ONLY events that fit the envelope). */
  claimWakeForUserTurn(sessionRaw: string): ClaimedPeerUserTurnWake | null {
    if (this.disposed || this.host.isClosing()) return null;
    const id = this.host.resolveSession(sessionRaw);
    if (this.deliveringWatchers.has(id)) return null;
    const mb = this.state.mailboxes[id];
    if (!mb) return null;
    const ready = mb.events.filter((e) => e.state === 'queued' && !e.exhausted);
    if (!ready.length) return null;

    this.cancelWakeTimer(id);
    const formatted = formatPeerWakeEnvelope(ready, this.activeWatchCount(id));
    const included = new Set(formatted.includedIds);
    for (const ev of ready) {
      if (!included.has(ev.id)) continue;
      ev.state = 'delivering';
      ev.attempts++;
    }
    this.persist();
    const eventIds = formatted.includedIds;
    let settled = false;
    return {
      eventIds,
      envelope: formatted.envelope,
      confirm: () => {
        if (settled) return;
        settled = true;
        this.markEventsDelivered(id, eventIds);
        this.wakeRetryAttempts.delete(id);
        this.host.syncSessionOverlay(id);
        if (this.hasPendingWake(id)) this.scheduleWake(id);
      },
      rollback: () => {
        if (settled) return;
        settled = true;
        this.requeueEvents(id, eventIds);
        this.host.syncSessionOverlay(id);
        this.scheduleWake(id);
      },
    };
  }

  private acknowledgeTargetEvents(watcherId: string, targetId: string): void {
    const mb = this.state.mailboxes[watcherId];
    if (!mb) return;
    const ids = mb.events
      .filter((e) => e.targetId === targetId && e.state === 'queued')
      .map((e) => e.id);
    if (!ids.length) return;
    this.markEventsDelivered(watcherId, ids);
    this.host.syncSessionOverlay(watcherId);
  }

  private markEventsDelivered(watcherId: string, eventIds: readonly string[]): void {
    const mb = this.state.mailboxes[watcherId];
    if (!mb) return;
    const wanted = new Set(eventIds);
    const at = nowIso();
    let changed = false;
    for (const ev of mb.events) {
      if (wanted.has(ev.id) && ev.state !== 'delivered') {
        ev.state = 'delivered';
        ev.deliveredAt = at;
        delete ev.lastError;
        delete ev.exhausted;
        if (!mb.deliveredKeys.includes(ev.idempotencyKey)) mb.deliveredKeys.push(ev.idempotencyKey);
        changed = true;
      }
    }
    if (changed) this.persist();
  }

  private requeueEvents(watcherId: string, eventIds: readonly string[], lastError?: string): void {
    const mb = this.state.mailboxes[watcherId];
    if (!mb) return;
    const wanted = new Set(eventIds);
    let changed = false;
    for (const ev of mb.events) {
      if (wanted.has(ev.id) && ev.state === 'delivering') {
        ev.state = 'queued';
        delete ev.exhausted;
        if (lastError) ev.lastError = lastError;
        changed = true;
      }
    }
    if (changed) this.persist();
  }

  private markEventsExhausted(watcherId: string, eventIds: readonly string[], lastError: string): void {
    const mb = this.state.mailboxes[watcherId];
    if (!mb) return;
    const wanted = new Set(eventIds);
    let changed = false;
    for (const ev of mb.events) {
      if (wanted.has(ev.id) && ev.state !== 'delivered') {
        ev.state = 'queued';
        ev.exhausted = true;
        ev.lastError = lastError;
        changed = true;
      }
    }
    if (changed) this.persist();
  }

  private cancelWakeTimer(watcherId: string): void {
    const existing = this.wakeTimers.get(watcherId);
    if (!existing) return;
    clearTimeout(existing.timer);
    this.wakeTimers.delete(watcherId);
  }

  private scheduleWake(watcherId: string, opts: { retryDelayMs?: number } = {}): void {
    if (this.disposed || this.host.isClosing()) return;
    const id = this.host.resolveSession(watcherId);
    if (this.deliveringWatchers.has(id)) return;
    const mb = this.state.mailboxes[id];
    const ready = mb?.events.filter((e) => e.state === 'queued' && !e.exhausted) ?? [];
    if (!ready.length) {
      this.cancelWakeTimer(id);
      return;
    }
    const info = this.host.getSession(id);
    if (!info) return;
    const canWakeIdle = isIdleAsleep(info);
    if (!this.host.isLive(id) && !canWakeIdle) return;
    if (!canWakeIdle && (this.isWatcherBusy(info) || this.host.hasOpenAsk(info))) {
      this.cancelWakeTimer(id);
      return;
    }
    const urgent = ready.some((e) => e.urgent);
    const existing = this.wakeTimers.get(id);
    if (existing) {
      if (opts.retryDelayMs === undefined && (existing.urgent || !urgent)) return;
      clearTimeout(existing.timer);
      this.wakeTimers.delete(id);
    }
    const delayMs =
      opts.retryDelayMs !== undefined
        ? opts.retryDelayMs
        : urgent
          ? this.timings.urgentCoalesceMs
          : this.timings.wakeCoalesceMs;
    const timer = setTimeout(() => {
      this.wakeTimers.delete(id);
      void this.flushWake(id);
    }, Math.max(0, delayMs));
    timer.unref?.();
    this.wakeTimers.set(id, { timer, urgent });
  }

  private async flushWake(watcherId: string): Promise<void> {
    if (this.disposed || this.host.isClosing()) return;
    const id = this.host.resolveSession(watcherId);
    if (this.deliveringWatchers.has(id)) return;
    let info = this.host.getSession(id);
    if (!info) return;
    const wasIdleAsleep = !this.host.isLive(id) && isIdleAsleep(info);
    if (!this.host.isLive(id) && !wasIdleAsleep) return;
    if (!wasIdleAsleep && (this.isWatcherBusy(info) || this.host.hasOpenAsk(info))) return;

    const mb = this.state.mailboxes[id];
    const ready = mb?.events.filter((e) => e.state === 'queued' && !e.exhausted) ?? [];
    if (!ready.length) {
      this.host.syncSessionOverlay(id);
      return;
    }

    const formatted = formatPeerWakeEnvelope(ready, this.activeWatchCount(id));
    const claimedIds = formatted.includedIds;
    const claimedSet = new Set(claimedIds);
    for (const ev of ready) {
      if (!claimedSet.has(ev.id)) continue;
      ev.state = 'delivering';
      ev.attempts++;
    }
    this.persist();
    this.deliveringWatchers.add(id);

    let needRetry = false;
    let failureError = '';
    try {
      if (wasIdleAsleep) {
        info = await this.host.wakeIdleSession(id);
      }
      if (!info || !this.host.isLive(id)) {
        failureError = 'сессия наблюдателя не активна';
        this.requeueEvents(id, claimedIds, failureError);
        needRetry = false;
      } else {
        const res =
          agentOf(info) === 'claude'
            ? await this.host.deliverClaudePeerWake(id, formatted.envelope)
            : await this.host.deliverSystemWake(id, formatted.envelope);
        if (res.status === 'delivered') {
          this.wakeRetryAttempts.delete(id);
          this.markEventsDelivered(id, claimedIds);
          this.host.noteActivity(id);
        } else if (res.status === 'deferred') {
          this.requeueEvents(id, claimedIds);
          if (res.reason === 'not_ready' || res.reason === 'rewinding') needRetry = true;
        } else {
          failureError = res.error;
          this.requeueEvents(id, claimedIds, res.error);
          this.host.log(`peer-chat wake ${id}: ошибка доставки — ${res.error}`);
          if (this.host.isLive(id)) needRetry = true;
        }
      }
    } catch (e) {
      failureError = (e as Error).message || 'ошибка доставки уведомления';
      this.requeueEvents(id, claimedIds, failureError);
      this.host.log(`peer-chat wake ${id}: сбой доставки — ${failureError}`);
      if (this.host.isLive(id) || isIdleAsleep(this.host.getSession(id))) needRetry = true;
    } finally {
      this.deliveringWatchers.delete(id);
      this.host.syncSessionOverlay(id);
    }

    if (this.disposed || this.host.isClosing()) return;
    if (needRetry) {
      const attempt = (this.wakeRetryAttempts.get(id) ?? 0) + 1;
      if (attempt > this.timings.maxWakeRetries) {
        this.wakeRetryAttempts.delete(id);
        const errText = failureError || 'превышен лимит попыток доставки события другого чата';
        this.markEventsExhausted(id, claimedIds, errText);
        this.host.toast('error', `Не удалось разбудить чат по событию другого чата: ${shorten(oneLine(errText), 120)}`);
        this.host.syncSessionOverlay(id);
      } else {
        this.wakeRetryAttempts.set(id, attempt);
        const delayMs = Math.min(this.timings.wakeRetryBaseMs * 2 ** Math.min(attempt - 1, 4), 15_000);
        this.scheduleWake(id, { retryDelayMs: delayMs });
      }
      return;
    }

    if (this.hasPendingWake(id)) {
      const cur = this.host.getSession(id);
      if (cur && !this.isWatcherBusy(cur)) this.scheduleWake(id);
    }
  }
}
