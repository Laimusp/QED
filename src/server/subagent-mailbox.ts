/**
 * Persistent subagent event mailbox and wake coordinator (T-391):
 * stores durable, ordered (`seq`), idempotent subagent lifecycle events per parent session under
 * `<settingsDir>/subagents/mailbox-<parentId>.json` (strictly outside `.qed/sessions/`), tracks
 * delivery state (`queued -> delivering -> delivered`), never swallows disk write errors or
 * overwrites unreadable files, bounds envelope/queue growth, and coalesces wave completions
 * (`barrier` / `each` / `manual` + immediate urgent `question`/`blocker`) into a compact
 * `<qed-subagent-wake>` notification.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_SUBAGENT_WAKE_POLICY,
  isSubagentEventKind,
  isSubagentProgram,
  isSubagentWakePolicy,
  type SubagentEventKind,
  type SubagentProgram,
  type SubagentWakePolicy,
} from '../shared/api.js';
import { AGENT_LABEL, oneLine, shorten } from '../shared/labels.js';
import { SYSTEM_WAKE_TAG, nowIso } from '../shared/schema.js';
import { writeFileAtomic } from '../shared/store.js';

const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const MAILBOX_PREFIX = 'mailbox-';
const MAILBOX_SUFFIX = '.json';
/** Keep up to this many already-delivered historical events per parent (never evicts `queued` or `delivering`). */
const MAX_DELIVERED_HISTORY = 120;
/** Keep up to this many delivered idempotency keys even after trimming historical bodies (P1-20). */
const MAX_DELIVERED_KEYS = 1_000;
/** Max queued non-urgent `update` events retained per `(parentId, childId)` (P1-21). */
const MAX_QUEUED_UPDATES_PER_CHILD = 3;
/** Max unread `manual` events retained per parent so forgotten manual runs never bloat disk (P1-21). */
const MAX_QUEUED_MANUAL_PER_PARENT = 200;
/** Compact excerpt limit per child inside a wake envelope (full output stays accessible via `read_agent`). */
export const MAILBOX_SUMMARY_MAX_CHARS = 1_500;
/** Hard total budget (chars) for a single `<qed-subagent-wake>` envelope across all batched events (P1-18). */
export const MAILBOX_ENVELOPE_MAX_CHARS = 12_000;
const MAILBOX_MAX_FILES_IN_ENVELOPE = 10;
const MAILBOX_MAX_ERROR_CHARS = 400;
/** Default coalescing window (ms) for batching simultaneous barrier completions into one parent wake (300–1200 ms). */
export const MAILBOX_COALESCE_DEFAULT_MS = 500;
/** Shorter coalescing window (ms) for urgent child `question` / `blocker` escalations and `each` policy. */
export const MAILBOX_URGENT_COALESCE_MS = 150;
/** Base retry delay (ms) when a parent wake fails transiently (exponential backoff capped at 15 s). */
export const MAILBOX_RETRY_BASE_MS = 1_000;

export type SubagentDeliveryState = 'queued' | 'delivering' | 'delivered';

export interface SubagentMailboxFileRef {
  name: string;
  path: string;
}

export interface SubagentMailboxNeedsInput {
  who: string;
  what: string;
  where: string;
}

export interface SubagentMailboxEvent {
  id: string;
  idempotencyKey: string;
  seq: number;
  parentId: string;
  childId: string;
  waveId?: string;
  turnGen?: number;
  kind: SubagentEventKind;
  state: SubagentDeliveryState;
  createdAt: string;
  deliveredAt?: string;
  acceptedTurnId?: string;
  acceptedThreadId?: string;
  childDesc: string;
  childAgent: SubagentProgram;
  childModel?: string;
  summary: string;
  truncated?: boolean;
  fullChars?: number;
  files?: SubagentMailboxFileRef[];
  durationMs?: number;
  steps?: number;
  error?: string;
  waitReply?: boolean;
  needsInput?: SubagentMailboxNeedsInput;
  wakePolicy: SubagentWakePolicy;
  urgent: boolean;
  attempts: number;
  exhausted?: boolean;
  lastError?: string;
}

interface PersistedMailboxFile {
  v: 1;
  parentId: string;
  nextSeq: number;
  events: SubagentMailboxEvent[];
  deliveredKeys?: string[];
}

export interface EnqueueMailboxEventInput {
  idempotencyKey: string;
  parentId: string;
  childId: string;
  waveId?: string;
  turnGen?: number;
  kind: SubagentEventKind;
  childDesc: string;
  childAgent: SubagentProgram;
  childModel?: string;
  fullText?: string;
  files?: SubagentMailboxFileRef[];
  durationMs?: number;
  steps?: number;
  error?: string;
  waitReply?: boolean;
  needsInput?: SubagentMailboxNeedsInput;
  wakePolicy?: SubagentWakePolicy;
  urgent?: boolean;
}

export interface MarkChildDeliveredOptions {
  kinds?: readonly SubagentEventKind[];
  turnGen?: number;
  upToSeq?: number;
  includeDelivering?: boolean;
}

interface ParentMailboxState {
  nextSeq: number;
  events: SubagentMailboxEvent[];
  deliveredKeys: string[];
  loaded: boolean;
}

function isSafeId(id: string): boolean {
  return typeof id === 'string' && SAFE_ID_RE.test(id);
}

/** Builds a compact summary from a child result without flooding parent context. */
export function compactEventSummary(raw: string | undefined, maxChars = MAILBOX_SUMMARY_MAX_CHARS): {
  summary: string;
  truncated: boolean;
  fullChars: number;
} {
  const clean = (raw ?? '').trim();
  const fullChars = clean.length;
  if (!clean) return { summary: '', truncated: false, fullChars: 0 };
  if (clean.length <= maxChars) return { summary: clean, truncated: false, fullChars };
  const headChars = Math.max(120, Math.floor(maxChars * 0.7));
  const tailChars = Math.max(60, maxChars - headChars - 32);
  const head = clean.slice(0, headChars).trimEnd();
  const tail = clean.slice(clean.length - tailChars).trimStart();
  return {
    summary: `${head}\n… [обрезано, всего ${fullChars} симв.] …\n${tail}`,
    truncated: true,
    fullChars,
  };
}

/** Whether an event kind can ever trigger an automatic LLM wake of the parent (human `needs_input` never wakes parent LLM). */
export function isWakeEligibleEvent(ev: Pick<SubagentMailboxEvent, 'kind' | 'wakePolicy' | 'urgent'>): boolean {
  if (ev.kind === 'needs_input') return false;
  if (ev.urgent || ev.kind === 'question' || ev.kind === 'blocker' || ev.kind === 'stall_warning') return ev.wakePolicy !== 'manual';
  if (ev.kind === 'update') return false;
  return ev.wakePolicy !== 'manual';
}

function sanitizeEvent(raw: unknown, parentId: string): SubagentMailboxEvent | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const id = typeof o.id === 'string' && o.id ? o.id : '';
  const idempotencyKey = typeof o.idempotencyKey === 'string' && o.idempotencyKey ? o.idempotencyKey : id;
  const seq = typeof o.seq === 'number' && Number.isSafeInteger(o.seq) && o.seq > 0 ? o.seq : 0;
  const childId = typeof o.childId === 'string' && isSafeId(o.childId) ? o.childId : '';
  if (!id || !seq || !childId || !isSubagentEventKind(o.kind)) return null;
  const state: SubagentDeliveryState =
    o.state === 'queued' || o.state === 'delivering' || o.state === 'delivered' ? o.state : 'queued';
  const childAgent: SubagentProgram = isSubagentProgram(o.childAgent) ? o.childAgent : 'claude';
  const wakePolicy: SubagentWakePolicy = isSubagentWakePolicy(o.wakePolicy) ? o.wakePolicy : DEFAULT_SUBAGENT_WAKE_POLICY;
  const files = Array.isArray(o.files)
    ? o.files
        .filter((f): f is SubagentMailboxFileRef => !!f && typeof f === 'object' && typeof (f as { name?: unknown }).name === 'string' && typeof (f as { path?: unknown }).path === 'string')
        .map((f) => ({ name: f.name, path: f.path }))
    : undefined;
  const needsInputRaw = o.needsInput && typeof o.needsInput === 'object' && !Array.isArray(o.needsInput) ? (o.needsInput as Record<string, unknown>) : null;
  const needsInput =
    needsInputRaw && typeof needsInputRaw.who === 'string' && typeof needsInputRaw.what === 'string' && typeof needsInputRaw.where === 'string'
      ? { who: needsInputRaw.who, what: needsInputRaw.what, where: needsInputRaw.where }
      : undefined;
  return {
    id,
    idempotencyKey,
    seq,
    parentId,
    childId,
    ...(typeof o.waveId === 'string' && o.waveId ? { waveId: o.waveId } : {}),
    ...(typeof o.turnGen === 'number' && Number.isSafeInteger(o.turnGen) && o.turnGen > 0 ? { turnGen: o.turnGen } : {}),
    kind: o.kind,
    state,
    createdAt: typeof o.createdAt === 'string' && o.createdAt ? o.createdAt : nowIso(),
    ...(typeof o.deliveredAt === 'string' && o.deliveredAt ? { deliveredAt: o.deliveredAt } : {}),
    ...(typeof o.acceptedTurnId === 'string' && o.acceptedTurnId ? { acceptedTurnId: o.acceptedTurnId } : {}),
    ...(typeof o.acceptedThreadId === 'string' && o.acceptedThreadId ? { acceptedThreadId: o.acceptedThreadId } : {}),
    childDesc: typeof o.childDesc === 'string' ? o.childDesc : 'Субагент',
    childAgent,
    ...(typeof o.childModel === 'string' && o.childModel ? { childModel: o.childModel } : {}),
    summary: typeof o.summary === 'string' ? o.summary : '',
    ...(o.truncated === true ? { truncated: true } : {}),
    ...(typeof o.fullChars === 'number' && Number.isFinite(o.fullChars) ? { fullChars: o.fullChars } : {}),
    ...(files?.length ? { files } : {}),
    ...(typeof o.durationMs === 'number' && Number.isFinite(o.durationMs) ? { durationMs: o.durationMs } : {}),
    ...(typeof o.steps === 'number' && Number.isFinite(o.steps) ? { steps: o.steps } : {}),
    ...(typeof o.error === 'string' && o.error ? { error: o.error } : {}),
    ...(o.waitReply === true ? { waitReply: true } : {}),
    ...(needsInput ? { needsInput } : {}),
    wakePolicy,
    urgent: o.urgent === true || o.kind === 'question' || o.kind === 'blocker' || o.kind === 'stall_warning',
    attempts: typeof o.attempts === 'number' && Number.isInteger(o.attempts) && o.attempts >= 0 ? o.attempts : 0,
    ...(o.exhausted === true ? { exhausted: true } : {}),
    ...(typeof o.lastError === 'string' && o.lastError ? { lastError: o.lastError } : {}),
  };
}

/**
 * Formats a batch of ready subagent mailbox events into a compact `<qed-subagent-wake>` envelope
 * bounded by `MAILBOX_ENVELOPE_MAX_CHARS` (P1-18).
 * Avoids `DONE_MARKER_RE` words so task sessions never misclassify wake envelopes as completion claims.
 */
export function formatMailboxWakeEnvelope(
  events: readonly SubagentMailboxEvent[],
  remainingActiveCount = 0,
  maxTotalChars = MAILBOX_ENVELOPE_MAX_CHARS,
): string {
  // Collapse multiple `update` events per child into the latest update + dropped count so chatty children never flood parent context.
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  const latestUpdateSeqByChild = new Map<string, number>();
  const updateCountsByChild = new Map<string, number>();
  for (const ev of sorted) {
    if (ev.kind === 'update') {
      latestUpdateSeqByChild.set(ev.childId, ev.seq);
      updateCountsByChild.set(ev.childId, (updateCountsByChild.get(ev.childId) ?? 0) + 1);
    }
  }
  const ordered = sorted.filter((ev) => ev.kind !== 'update' || latestUpdateSeqByChild.get(ev.childId) === ev.seq);

  const header =
    ordered.length === 1
      ? 'Системное уведомление QED о субагенте (не сообщение пользователя):'
      : `Системное уведомление QED о группе субагентов (${ordered.length} событий, не сообщение пользователя):`;
  const footer =
    remainingActiveCount > 0
      ? `Остальных активных субагентов в работе: ${remainingActiveCount}. После обработки этого сообщения освободи ход, не вызывая блокирующий wait_agent.`
      : '';
  const overhead = `<${SYSTEM_WAKE_TAG}>\n\n</${SYSTEM_WAKE_TAG}>`.length + header.length + (footer ? footer.length + 2 : 0) + 256;
  const bodyBudget = Math.max(800, maxTotalChars - overhead);
  const perEventSummaryCap = Math.max(
    180,
    Math.min(MAILBOX_SUMMARY_MAX_CHARS, Math.floor(bodyBudget / Math.max(1, ordered.length)) - 220),
  );

  const blocks: string[] = [header];
  let usedChars = header.length;
  let omitted = 0;

  for (let i = 0; i < ordered.length; i++) {
    const ev = ordered[i]!;
    const who = [
      ev.childDesc ? `«${shorten(oneLine(ev.childDesc), 80)}»` : 'Субагент',
      AGENT_LABEL[ev.childAgent],
      ev.childModel && ev.childModel !== AGENT_LABEL[ev.childAgent] ? ev.childModel : '',
    ]
      .filter(Boolean)
      .join(' · ');
    const extraUpdates = ev.kind === 'update' ? (updateCountsByChild.get(ev.childId) ?? 1) - 1 : 0;
    const kindLabel =
      ev.kind === 'completed'
        ? 'итог работы'
        : ev.kind === 'failed'
          ? 'сбой'
          : ev.kind === 'interrupted'
            ? 'остановлен пользователем'
            : ev.kind === 'question'
              ? 'вопрос к родителю'
              : ev.kind === 'blocker'
                ? 'блокер'
                : ev.kind === 'stall_warning'
                  ? 'предупреждение о зацикливании'
                  : ev.kind === 'update'
                  ? extraUpdates > 0
                    ? `промежуточное обновление (+${extraUpdates} пред.)`
                    : 'промежуточное обновление'
                  : 'ждёт подтверждения';
    const meta = [
      `seq=${ev.seq}`,
      `session_id=${ev.childId}`,
      ev.durationMs !== undefined ? `${Math.max(0, Math.round(ev.durationMs / 1000))} с` : '',
      ev.steps !== undefined && ev.steps > 0 ? `шагов: ${ev.steps}` : '',
    ]
      .filter(Boolean)
      .join(' · ');

    const lines = [`- [${kindLabel}] ${who} (${meta})`];
    if (ev.error) {
      lines.push(`  Причина: ${shorten(oneLine(ev.error), MAILBOX_MAX_ERROR_CHARS)}`);
    }
    const summaryBudget = Math.max(180, Math.min(perEventSummaryCap, MAILBOX_SUMMARY_MAX_CHARS));
    const clipped = ev.summary.length > summaryBudget ? compactEventSummary(ev.summary, summaryBudget) : null;
    const shownSummary = clipped ? clipped.summary : ev.summary;
    const wasTruncated = ev.truncated === true || clipped !== null || (ev.fullChars ?? 0) > summaryBudget;
    if (shownSummary) {
      lines.push(`  Сводка:\n${shownSummary.split('\n').map((l) => `    ${l}`).join('\n')}`);
    } else if (ev.kind === 'completed') {
      lines.push('  Сводка: (пустой текст ответа)');
    }
    if (ev.files?.length) {
      const shownFiles = ev.files.slice(0, MAILBOX_MAX_FILES_IN_ENVELOPE);
      const moreFiles = ev.files.length - shownFiles.length;
      const list = shownFiles.map((f) => `${f.name} (${f.path})`).join(', ');
      lines.push(`  Прикреплённые файлы: ${list}${moreFiles > 0 ? ` и ещё ${moreFiles} — см. read_agent(session_id="${ev.childId}")` : ''}`);
    }
    if (ev.kind === 'stall_warning') {
      lines.push(
        `  Субагент продолжает работу (не остановлен автоматически): при необходимости направь его через send_to_agent(session_id="${ev.childId}", message="...") или останови через stop_agent(session_id="${ev.childId}").`,
      );
    } else if (ev.kind === 'question' || ev.kind === 'blocker') {
      lines.push(
        ev.waitReply
          ? `  Субагент поставлен на паузу в ожидании твоего ответа (0 токенов): ответь ему через send_to_agent(session_id="${ev.childId}", message="...") или останови через stop_agent.`
          : `  При необходимости уточни через send_to_agent(session_id="${ev.childId}", message="...").`,
      );
    } else if (wasTruncated) {
      lines.push(`  Полный текст и файлы доступны через read_agent(session_id="${ev.childId}").`);
    } else if (ev.kind === 'interrupted') {
      lines.push('  Не перезапускай этого субагента без прямой просьбы пользователя.');
    }

    const block = lines.join('\n');
    const remainingBudget = bodyBudget - usedChars;
    // Always include at least the first event (trimmed if needed), and compact remaining events if the envelope budget is reached.
    if (i > 0 && block.length + 2 > remainingBudget) {
      const shortLine = `- [${kindLabel}] ${who} (seq=${ev.seq} · session_id=${ev.childId}) — детали через read_agent(session_id="${ev.childId}")`;
      if (shortLine.length + 2 <= remainingBudget) {
        blocks.push(shortLine);
        usedChars += shortLine.length + 2;
      } else {
        omitted = ordered.length - i;
        break;
      }
    } else {
      blocks.push(block);
      usedChars += block.length + 2;
    }
  }

  if (omitted > 0) {
    blocks.push(`… и ещё ${omitted} событий не вошли в лимит сводки — проверь через list_agents(children: true) и read_agent.`);
  }
  if (footer) blocks.push(footer);

  const envelope = `<${SYSTEM_WAKE_TAG}>\n${blocks.join('\n\n')}\n</${SYSTEM_WAKE_TAG}>`;
  if (envelope.length <= maxTotalChars) return envelope;
  const innerLimit = Math.max(200, maxTotalChars - `<${SYSTEM_WAKE_TAG}>\n\n</${SYSTEM_WAKE_TAG}>`.length - 80);
  const clippedBody = blocks.join('\n\n').slice(0, innerLimit).trimEnd();
  return `<${SYSTEM_WAKE_TAG}>\n${clippedBody}\n… [сводка сокращена по лимиту, читай отчёты через read_agent]\n</${SYSTEM_WAKE_TAG}>`;
}

export interface SubagentMailboxOptions {
  /** Custom atomic writer for tests (defaults to `writeFileAtomic`). */
  writeAtomic?: (file: string, content: string) => void;
  log?: (line: string) => void;
}

/**
 * Durable per-parent mailbox store (`<settingsDir>/subagents/mailbox-<parentId>.json`).
 * Persistence errors are NEVER silently swallowed: every mutation throws if atomic write fails
 * and rolls back in-memory state so memory and disk never diverge. Non-ENOENT read errors NEVER
 * cache an empty state or overwrite existing files on disk (P0-7).
 */
export class SubagentMailbox {
  private readonly dir: string;
  private readonly writeAtomic: (file: string, content: string) => void;
  private readonly log?: (line: string) => void;
  private readonly parents = new Map<string, ParentMailboxState>();

  constructor(settingsFile: string, opts: SubagentMailboxOptions = {}) {
    this.dir = path.join(path.dirname(settingsFile), 'subagents');
    this.writeAtomic = opts.writeAtomic ?? writeFileAtomic;
    this.log = opts.log;
  }

  private filePath(parentId: string): string {
    return path.join(this.dir, `${MAILBOX_PREFIX}${parentId}${MAILBOX_SUFFIX}`);
  }

  /**
   * Loads the parent's mailbox from disk.
   * - `ENOENT` creates & caches a clean empty mailbox.
   * - Any other I/O error or corrupt JSON NEVER caches an empty state (protecting against accidental overwrite):
   *   in `strict` mode (used by all mutations & recovery) it throws; in read-only mode it returns an uncached empty snapshot.
   */
  private loadParent(parentId: string, strict: boolean): ParentMailboxState {
    const cached = this.parents.get(parentId);
    if (cached?.loaded) return cached;
    if (!isSafeId(parentId)) {
      if (strict) throw new Error(`почтовый ящик субагентов: некорректный номер родителя ${parentId}`);
      return { nextSeq: 1, events: [], deliveredKeys: [], loaded: false };
    }
    const file = this.filePath(parentId);
    let rawText: string;
    try {
      rawText = fs.readFileSync(file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') {
        const empty: ParentMailboxState = { nextSeq: 1, events: [], deliveredKeys: [], loaded: true };
        this.parents.set(parentId, empty);
        return empty;
      }
      const msg = `почтовый ящик субагентов ${parentId}: не удалось прочитать ${file}: ${(e as Error).message}`;
      this.log?.(msg);
      if (strict) throw new Error(msg);
      return { nextSeq: 1, events: [], deliveredKeys: [], loaded: false };
    }

    let raw: Partial<PersistedMailboxFile>;
    try {
      raw = JSON.parse(rawText) as Partial<PersistedMailboxFile>;
    } catch (e) {
      const msg = `почтовый ящик субагентов ${parentId}: повреждён JSON в ${file}: ${(e as Error).message}`;
      this.log?.(msg);
      if (strict) throw new Error(msg);
      return { nextSeq: 1, events: [], deliveredKeys: [], loaded: false };
    }

    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      const msg = `почтовый ящик субагентов ${parentId}: некорректный формат файла ${file}`;
      this.log?.(msg);
      if (strict) throw new Error(msg);
      return { nextSeq: 1, events: [], deliveredKeys: [], loaded: false };
    }

    const events: SubagentMailboxEvent[] = [];
    let droppedCorrupt = 0;
    if (Array.isArray(raw.events)) {
      for (const item of raw.events) {
        const ev = sanitizeEvent(item, parentId);
        if (ev) events.push(ev);
        else droppedCorrupt++;
      }
      if (raw.events.length > 0 && events.length === 0) {
        const msg = `почтовый ящик субагентов ${parentId}: все ${raw.events.length} записей в ${file} повреждены — перезапись заблокирована`;
        this.log?.(msg);
        if (strict) throw new Error(msg);
        return { nextSeq: 1, events: [], deliveredKeys: [], loaded: false };
      }
      if (droppedCorrupt > 0) {
        this.log?.(`почтовый ящик субагентов ${parentId}: пропущено ${droppedCorrupt} повреждённых записей в ${file}`);
      }
      events.sort((a, b) => a.seq - b.seq);
    }

    const deliveredKeys: string[] = [];
    const seenKeys = new Set<string>();
    if (Array.isArray(raw.deliveredKeys)) {
      for (const k of raw.deliveredKeys) {
        if (typeof k === 'string' && k && !seenKeys.has(k)) {
          seenKeys.add(k);
          deliveredKeys.push(k);
        }
      }
    }
    for (const ev of events) {
      if (ev.state === 'delivered' && !seenKeys.has(ev.idempotencyKey)) {
        seenKeys.add(ev.idempotencyKey);
        deliveredKeys.push(ev.idempotencyKey);
      }
    }
    if (deliveredKeys.length > MAX_DELIVERED_KEYS) {
      deliveredKeys.splice(0, deliveredKeys.length - MAX_DELIVERED_KEYS);
    }

    const maxSeq = events.reduce((m, e) => Math.max(m, e.seq), 0);
    const savedNext =
      typeof raw.nextSeq === 'number' && Number.isSafeInteger(raw.nextSeq) && raw.nextSeq > maxSeq ? raw.nextSeq : maxSeq + 1;
    const state: ParentMailboxState = { nextSeq: savedNext, events, deliveredKeys, loaded: true };
    this.parents.set(parentId, state);
    return state;
  }

  private trimEvents(events: SubagentMailboxEvent[]): SubagentMailboxEvent[] {
    let deliveredCount = 0;
    let manualQueuedCount = 0;
    for (const ev of events) {
      if (ev.state === 'delivered') deliveredCount++;
      else if (ev.state === 'queued' && ev.wakePolicy === 'manual') manualQueuedCount++;
    }
    let dropDelivered = Math.max(0, deliveredCount - MAX_DELIVERED_HISTORY);
    let dropManual = Math.max(0, manualQueuedCount - MAX_QUEUED_MANUAL_PER_PARENT);
    if (!dropDelivered && !dropManual) return events;
    return events.filter((ev) => {
      if (ev.state === 'delivered' && dropDelivered > 0) {
        dropDelivered--;
        return false;
      }
      if (ev.state === 'queued' && ev.wakePolicy === 'manual' && dropManual > 0) {
        dropManual--;
        return false;
      }
      return true;
    });
  }

  private rememberDeliveredKey(st: ParentMailboxState, key: string): void {
    if (!key) return;
    if (!st.deliveredKeys.includes(key)) {
      st.deliveredKeys.push(key);
      if (st.deliveredKeys.length > MAX_DELIVERED_KEYS) {
        st.deliveredKeys.splice(0, st.deliveredKeys.length - MAX_DELIVERED_KEYS);
      }
    }
  }

  /** Atomically persists the parent's mailbox to disk. Throws on any I/O error (never swallows). */
  private persistParent(parentId: string, state: ParentMailboxState): void {
    if (!isSafeId(parentId)) throw new Error(`некорректный номер родителя почтового ящика: ${parentId}`);
    const trimmed = this.trimEvents(state.events);
    const payload: PersistedMailboxFile = {
      v: 1,
      parentId,
      nextSeq: state.nextSeq,
      events: trimmed,
      ...(state.deliveredKeys.length ? { deliveredKeys: state.deliveredKeys } : {}),
    };
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      this.writeAtomic(this.filePath(parentId), JSON.stringify(payload, null, 2));
      state.events = trimmed;
    } catch (e) {
      const err = new Error(`почтовый ящик субагентов ${parentId}: ошибка записи на диск: ${(e as Error).message}`);
      this.log?.(err.message);
      throw err;
    }
  }

  /** True if an event with `idempotencyKey` was already recorded (still present or already delivered). */
  hasEventForKey(parentId: string, idempotencyKey: string): boolean {
    const st = this.loadParent(parentId, false);
    if (st.events.some((e) => e.idempotencyKey === idempotencyKey)) return true;
    return st.deliveredKeys.includes(idempotencyKey);
  }

  /**
   * Enqueues a new event idempotently (`idempotencyKey` per parent) with a strictly monotonic `seq`.
   * Throws if the existing mailbox cannot be read or if persisting to disk fails (rolling back memory state).
   */
  enqueue(input: EnqueueMailboxEventInput): { event: SubagentMailboxEvent; deduplicated: boolean } {
    if (!isSafeId(input.parentId) || !isSafeId(input.childId)) {
      throw new Error('почтовый ящик субагентов: некорректный parentId или childId');
    }
    const st = this.loadParent(input.parentId, true);
    const existing = st.events.find((e) => e.idempotencyKey === input.idempotencyKey);
    if (existing) {
      return { event: { ...existing }, deduplicated: true };
    }
    if (st.deliveredKeys.includes(input.idempotencyKey)) {
      const compact = compactEventSummary(input.fullText);
      return {
        event: {
          id: `delivered:${input.idempotencyKey}`,
          idempotencyKey: input.idempotencyKey,
          seq: Math.max(1, st.nextSeq - 1),
          parentId: input.parentId,
          childId: input.childId,
          ...(input.waveId ? { waveId: input.waveId } : {}),
          ...(input.turnGen ? { turnGen: input.turnGen } : {}),
          kind: input.kind,
          state: 'delivered',
          createdAt: nowIso(),
          deliveredAt: nowIso(),
          childDesc: input.childDesc || 'Субагент',
          childAgent: input.childAgent,
          ...(input.childModel ? { childModel: input.childModel } : {}),
          summary: compact.summary,
          wakePolicy: input.wakePolicy ?? DEFAULT_SUBAGENT_WAKE_POLICY,
          urgent: input.urgent === true || input.kind === 'question' || input.kind === 'blocker',
          attempts: 1,
        },
        deduplicated: true,
      };
    }

    const compact = compactEventSummary(input.fullText);
    const wakePolicy = input.wakePolicy ?? DEFAULT_SUBAGENT_WAKE_POLICY;
    const urgent = input.urgent === true || input.kind === 'question' || input.kind === 'blocker' || input.kind === 'stall_warning';
    const ev: SubagentMailboxEvent = {
      id: randomUUID(),
      idempotencyKey: input.idempotencyKey,
      seq: st.nextSeq,
      parentId: input.parentId,
      childId: input.childId,
      ...(input.waveId ? { waveId: input.waveId } : {}),
      ...(input.turnGen ? { turnGen: input.turnGen } : {}),
      kind: input.kind,
      state: 'queued',
      createdAt: nowIso(),
      childDesc: input.childDesc || 'Субагент',
      childAgent: input.childAgent,
      ...(input.childModel ? { childModel: input.childModel } : {}),
      summary: compact.summary,
      ...(compact.truncated ? { truncated: true } : {}),
      ...(compact.fullChars ? { fullChars: compact.fullChars } : {}),
      ...(input.files?.length ? { files: input.files.map((f) => ({ name: f.name, path: f.path })) } : {}),
      ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
      ...(input.steps !== undefined ? { steps: input.steps } : {}),
      ...(input.error ? { error: input.error } : {}),
      ...(input.waitReply ? { waitReply: true } : {}),
      ...(input.needsInput ? { needsInput: { ...input.needsInput } } : {}),
      wakePolicy,
      urgent,
      attempts: 0,
    };

    const prevEvents = st.events;
    const prevSeq = st.nextSeq;
    let nextEvents = [...prevEvents, ev];
    // Cap queued non-urgent `update` events per child so a chatty subagent cannot bloat disk or wake payloads (P1-21).
    if (ev.kind === 'update' && !ev.urgent) {
      const childUpdates = nextEvents.filter((e) => e.state === 'queued' && e.childId === ev.childId && e.kind === 'update' && !e.urgent);
      if (childUpdates.length > MAX_QUEUED_UPDATES_PER_CHILD) {
        const dropIds = new Set(childUpdates.slice(0, childUpdates.length - MAX_QUEUED_UPDATES_PER_CHILD).map((e) => e.id));
        nextEvents = nextEvents.filter((e) => !dropIds.has(e.id));
      }
    }
    st.events = nextEvents;
    st.nextSeq = prevSeq + 1;
    try {
      this.persistParent(input.parentId, st);
    } catch (e) {
      st.events = prevEvents;
      st.nextSeq = prevSeq;
      throw e;
    }
    return { event: { ...ev }, deduplicated: false };
  }

  /** Transitions specified non-exhausted `queued` events to `delivering` atomically on disk before calling the parent driver. */
  markDelivering(parentId: string, eventIds: readonly string[]): SubagentMailboxEvent[] {
    if (!eventIds.length) return [];
    const st = this.loadParent(parentId, true);
    const wanted = new Set(eventIds);
    const prevEvents = st.events.map((e) => ({ ...e }));
    const claimed: SubagentMailboxEvent[] = [];
    const nextEvents = st.events.map((e) => {
      if (wanted.has(e.id) && e.state === 'queued' && !e.exhausted) {
        const updated: SubagentMailboxEvent = { ...e, state: 'delivering', attempts: e.attempts + 1 };
        claimed.push({ ...updated });
        return updated;
      }
      return e;
    });
    if (!claimed.length) return [];
    st.events = nextEvents;
    try {
      this.persistParent(parentId, st);
    } catch (e) {
      st.events = prevEvents;
      throw e;
    }
    return claimed;
  }

  /** Confirms delivery (`delivering` or `queued` -> `delivered`) atomically on disk, optionally binding driver `turnId`/`threadId`. */
  markDelivered(
    parentId: string,
    eventIds: readonly string[],
    meta?: { turnId?: string; threadId?: string },
  ): number {
    if (!eventIds.length) return 0;
    const st = this.loadParent(parentId, true);
    const wanted = new Set(eventIds);
    const prevEvents = st.events.map((e) => ({ ...e }));
    const prevKeys = [...st.deliveredKeys];
    const at = nowIso();
    let count = 0;
    const nextEvents = st.events.map((e) => {
      if (wanted.has(e.id) && e.state !== 'delivered') {
        count++;
        this.rememberDeliveredKey(st, e.idempotencyKey);
        const { lastError: _dropErr, exhausted: _dropEx, ...rest } = e;
        return {
          ...rest,
          state: 'delivered' as const,
          deliveredAt: at,
          ...(meta?.turnId ? { acceptedTurnId: meta.turnId } : {}),
          ...(meta?.threadId ? { acceptedThreadId: meta.threadId } : {}),
        };
      }
      return e;
    });
    if (!count) return 0;
    st.events = nextEvents;
    try {
      this.persistParent(parentId, st);
    } catch (e) {
      st.events = prevEvents;
      st.deliveredKeys = prevKeys;
      throw e;
    }
    return count;
  }

  /** Reverts in-flight `delivering` events back to `queued` when delivery is deferred or fails transiently. */
  requeue(parentId: string, eventIds: readonly string[], lastError?: string): number {
    if (!eventIds.length) return 0;
    const st = this.loadParent(parentId, true);
    const wanted = new Set(eventIds);
    const prevEvents = st.events.map((e) => ({ ...e }));
    let count = 0;
    const nextEvents = st.events.map((e) => {
      if (wanted.has(e.id) && e.state === 'delivering') {
        count++;
        const { exhausted: _dropEx, ...rest } = e;
        return { ...rest, state: 'queued' as const, ...(lastError ? { lastError } : {}) };
      }
      return e;
    });
    if (!count) return 0;
    st.events = nextEvents;
    try {
      this.persistParent(parentId, st);
    } catch (e) {
      st.events = prevEvents;
      throw e;
    }
    return count;
  }

  /** Marks queued/delivering events as exhausted after max retry failures so the parent unblocks while results stay readable on disk (P0-2). */
  markExhausted(parentId: string, eventIds: readonly string[], lastError: string): number {
    if (!eventIds.length) return 0;
    const st = this.loadParent(parentId, true);
    const wanted = new Set(eventIds);
    const prevEvents = st.events.map((e) => ({ ...e }));
    let count = 0;
    const nextEvents = st.events.map((e) => {
      if (wanted.has(e.id) && e.state !== 'delivered') {
        count++;
        return { ...e, state: 'queued' as const, exhausted: true, lastError };
      }
      return e;
    });
    if (!count) return 0;
    st.events = nextEvents;
    try {
      this.persistParent(parentId, st);
    } catch (e) {
      st.events = prevEvents;
      throw e;
    }
    return count;
  }

  /** Clears `exhausted` flags on queued events (e.g. when parent reconnects, user sends input, or QED restarts). */
  clearExhausted(parentId: string): number {
    const st = this.loadParent(parentId, true);
    const prevEvents = st.events.map((e) => ({ ...e }));
    let count = 0;
    const nextEvents = st.events.map((e) => {
      if (e.state === 'queued' && e.exhausted) {
        count++;
        const { exhausted: _dropEx, ...rest } = e;
        return rest;
      }
      return e;
    });
    if (!count) return 0;
    st.events = nextEvents;
    try {
      this.persistParent(parentId, st);
    } catch (e) {
      st.events = prevEvents;
      throw e;
    }
    return count;
  }

  /**
   * Marks matching undelivered events for a specific child as delivered (e.g. consumed directly by `read_agent` or `wait_agent`).
   * By default never overwrites events currently in `delivering` and scopes by `turnGen`/`upToSeq` when supplied (P1-1, P1-2).
   */
  markChildDelivered(parentId: string, childId: string, opts: MarkChildDeliveredOptions = {}): number {
    const st = this.loadParent(parentId, true);
    const kindSet = opts.kinds ? new Set(opts.kinds) : null;
    const ids = st.events
      .filter((e) => {
        if (e.childId !== childId || e.state === 'delivered') return false;
        if (!opts.includeDelivering && e.state === 'delivering') return false;
        if (kindSet && !kindSet.has(e.kind)) return false;
        if (opts.turnGen !== undefined && e.turnGen !== undefined && e.turnGen !== opts.turnGen) return false;
        if (opts.upToSeq !== undefined && e.seq > opts.upToSeq) return false;
        return true;
      })
      .map((e) => e.id);
    if (!ids.length) return 0;
    return this.markDelivered(parentId, ids);
  }

  /** Lists all events for `parentId` (optionally filtered by delivery state). */
  list(parentId: string, state?: SubagentDeliveryState): SubagentMailboxEvent[] {
    const st = this.loadParent(parentId, false);
    const rows = state ? st.events.filter((e) => e.state === state) : st.events;
    return rows.map((e) => ({ ...e }));
  }

  /** Lists all undelivered (`queued` or `delivering`) events for `parentId`. */
  pending(parentId: string): SubagentMailboxEvent[] {
    const st = this.loadParent(parentId, false);
    return st.events.filter((e) => e.state !== 'delivered').map((e) => ({ ...e }));
  }

  /** True if `parentId` has any non-exhausted undelivered wake-eligible event (`queued` or `delivering`). */
  hasPendingWake(parentId: string, excludeIds?: ReadonlySet<string>): boolean {
    const st = this.loadParent(parentId, false);
    return st.events.some(
      (e) => e.state !== 'delivered' && !e.exhausted && !excludeIds?.has(e.id) && isWakeEligibleEvent(e),
    );
  }

  /** True if `parentId` has any non-exhausted undelivered wake-eligible event from `childId` (T-408). */
  hasPendingWakeForChild(parentId: string, childId: string, excludeIds?: ReadonlySet<string>): boolean {
    const st = this.loadParent(parentId, false);
    return st.events.some(
      (e) =>
        e.childId === childId &&
        e.state !== 'delivered' &&
        !e.exhausted &&
        !excludeIds?.has(e.id) &&
        isWakeEligibleEvent(e),
    );
  }

  /** True if `parentId` has any event currently in `delivering` state. */
  hasDelivering(parentId: string, excludeIds?: ReadonlySet<string>): boolean {
    const st = this.loadParent(parentId, false);
    return st.events.some((e) => e.state === 'delivering' && !excludeIds?.has(e.id));
  }

  /**
   * Computes which non-exhausted `queued` wake-eligible events for `parentId` are currently ready to be delivered,
   * given the set of still-active barrier waves (`activeBarrierWaves`, waves that still have at least one
   * active `barrier` child).
   * - Urgent events (`question`/`blocker`) are ALWAYS ready immediately, bypassing any barrier.
   * - `each` events are ready immediately (without waiting for barrier siblings).
   * - `barrier` events are ready once their `waveId` is NOT in `activeBarrierWaves` (or when they have no `waveId`).
   * - Piggybacked `update` events are included once at least one wake-eligible event is ready (deduplicated by `id`, P1-4).
   */
  readyToDeliver(parentId: string, activeBarrierWaves: ReadonlySet<string>): {
    events: SubagentMailboxEvent[];
    hasUrgent: boolean;
    hasEach: boolean;
  } {
    const st = this.loadParent(parentId, false);
    const readyWake: SubagentMailboxEvent[] = [];
    const readyIds = new Set<string>();
    let hasUrgent = false;
    let hasEach = false;
    for (const ev of st.events) {
      if (ev.state !== 'queued' || ev.exhausted) continue;
      if (!isWakeEligibleEvent(ev)) continue;
      if (ev.urgent) {
        readyWake.push({ ...ev });
        readyIds.add(ev.id);
        hasUrgent = true;
        continue;
      }
      if (ev.wakePolicy === 'each') {
        readyWake.push({ ...ev });
        readyIds.add(ev.id);
        hasEach = true;
        continue;
      }
      if (ev.wakePolicy === 'barrier' && (!ev.waveId || !activeBarrierWaves.has(ev.waveId))) {
        readyWake.push({ ...ev });
        readyIds.add(ev.id);
      }
    }
    if (!readyWake.length) return { events: [], hasUrgent: false, hasEach: false };
    // Include queued `update` events piggybacked onto the wake (strictly deduplicated by id)
    const updates = st.events
      .filter((e) => e.state === 'queued' && !e.exhausted && e.kind === 'update' && e.wakePolicy !== 'manual' && !readyIds.has(e.id))
      .map((e) => ({ ...e }));
    const combined = [...readyWake, ...updates].sort((a, b) => a.seq - b.seq);
    return { events: combined, hasUrgent, hasEach };
  }

  /**
   * Claims ready `queued` events (including previously exhausted ones, since a live human turn gives a fresh chance)
   * to piggyback onto a simultaneous human message. Returns `null` if none are ready.
   */
  claimForUserTurn(
    parentId: string,
    activeBarrierWaves: ReadonlySet<string>,
    remainingActiveCount: number,
  ): { events: SubagentMailboxEvent[]; envelope: string } | null {
    try {
      this.clearExhausted(parentId);
    } catch {
      return null;
    }
    const { events } = this.readyToDeliver(parentId, activeBarrierWaves);
    if (!events.length) return null;
    const claimed = this.markDelivering(
      parentId,
      events.map((e) => e.id),
    );
    if (!claimed.length) return null;
    return {
      events: claimed,
      envelope: formatMailboxWakeEnvelope(claimed, remainingActiveCount),
    };
  }

  /**
   * Scans `<settingsDir>/subagents/mailbox-*.json` after a QED server restart:
   * resets any stuck `delivering` / `exhausted` events back to `queued` on disk and returns parent IDs that still have pending wakes.
   */
  recoverAll(): string[] {
    let entries: string[];
    try {
      entries = fs.readdirSync(this.dir);
    } catch {
      return [];
    }
    const parentsWithPending: string[] = [];
    for (const name of entries) {
      if (!name.startsWith(MAILBOX_PREFIX) || !name.endsWith(MAILBOX_SUFFIX)) continue;
      const parentId = name.slice(MAILBOX_PREFIX.length, -MAILBOX_SUFFIX.length);
      if (!isSafeId(parentId)) continue;
      let st: ParentMailboxState;
      try {
        st = this.loadParent(parentId, true);
      } catch {
        // Corrupt or temporarily unreadable file: never destroy it; skip safely until readable.
        continue;
      }
      const stuck = st.events.filter((e) => e.state === 'delivering').map((e) => e.id);
      if (stuck.length) {
        try {
          this.requeue(parentId, stuck, 'перезапуск сервера QED во время доставки');
        } catch (e) {
          this.log?.(`почтовый ящик субагентов ${parentId}: не удалось вернуть события после перезапуска: ${(e as Error).message}`);
        }
      }
      try {
        this.clearExhausted(parentId);
      } catch {
        /* logged */
      }
      if (this.hasPendingWake(parentId)) parentsWithPending.push(parentId);
    }
    return parentsWithPending;
  }

  /** Drops in-memory cache and disk file for a permanently closed/removed parent session. */
  clearParent(parentId: string): void {
    this.parents.delete(parentId);
    if (!isSafeId(parentId)) return;
    try {
      fs.rmSync(this.filePath(parentId), { force: true });
    } catch {
      /* ignore cleanup error */
    }
  }
}
