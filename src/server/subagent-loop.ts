/**
 * Soft loop / no-progress detector for long-running live child subagents (T-410).
 *
 * Design invariants:
 * - Never kills or interrupts a child subagent automatically: emits a soft warning so the parent can steer
 *   (`send_to_agent`) or stop (`stop_agent`) when needed.
 * - Never fires on silence/pause duration (Antigravity pauses between steps caused false positives before)
 *   and never fires on a raw step counter (productive 40-step subagents stay completely undisturbed).
 * - Triggers ONLY on concrete completed tool-call stall signals:
 *   1. `repeated_error`: >= 4 consecutive tool errors with the same normalized `(tool, error)` signature;
 *   2. `consecutive_errors`: >= 5 consecutive tool errors of any kind with no successful step in between;
 *   3. `repeated_call`: >= 5 consecutive identical non-progressing tool calls `(tool, title, resultHash)`
 *      OR >= 3 full A-B-A-B ping-pong cycles (6 calls) with identical outputs and no forward progress.
 * - Resets immediately on genuine forward progress, turn boundary, or parent steer, and applies cooldown so
 *   a parent is never spammed repeatedly for the same ongoing streak.
 */
import { createHash } from 'node:crypto';
import type { ChatItem, ChatToolItem, SubagentStallKind, SubagentStallWarning } from '../shared/api.js';
import { oneLine, shorten } from '../shared/labels.js';
import { nowIso } from '../shared/schema.js';

export const REPEATED_ERROR_THRESHOLD = 4;
export const CONSECUTIVE_ERRORS_THRESHOLD = 5;
export const REPEATED_CALL_THRESHOLD = 5;
export const PING_PONG_CYCLES = 3;
export const STALL_COOLDOWN_STEPS = 6;

export interface SubagentStallDetection {
  kind: SubagentStallKind;
  count: number;
  /** Stable signature key for deduplication / idempotency within a turn. */
  key: string;
  /** Human-readable Russian one-line summary of the repeating error or loop (no closing markers). */
  detail: string;
  /** Total completed tool calls observed since `floor`. */
  completedTools: number;
}

function hashShort(text: string): string {
  return createHash('sha1').update(text).digest('hex').slice(0, 10);
}

/** Strips volatile numbers, UUIDs, hashes, timestamps and temp suffixes so identical failure causes match cleanly. */
export function normalizeSignatureText(raw: string | undefined): string {
  const line = oneLine(raw ?? '').slice(0, 300);
  if (!line) return '';
  return line
    .toLowerCase()
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, '<uuid>')
    .replace(/\b20\d\d-\d\d-\d\d[t ]\d\d:\d\d:\d\d(?:\.\d+)?(?:z|[+-]\d\d:?\d\d)?\b/g, '<ts>')
    .replace(/\b[0-9a-f]{7,40}\b/g, '<hex>')
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|sec|m|min|kb|mb|gb|bytes?)\b/g, '<num>')
    .replace(/(?::\d+){1,2}\b/g, ':<n>')
    .replace(/\b\d+\b/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim();
}

function firstMeaningfulLine(raw: string | undefined): string {
  if (!raw) return '';
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    if (/^(?:error|err|fatal|exception|traceback|command failed|exit code|ошибка|сбой)/i.test(t) || t.length >= 8) {
      return t;
    }
  }
  return oneLine(raw);
}

function errorSignature(item: ChatToolItem): { sig: string; preview: string } {
  const rawErr = firstMeaningfulLine(item.result) || item.title || item.name;
  const normErr = normalizeSignatureText(rawErr) || normalizeSignatureText(item.title) || 'error';
  const tool = (item.name || 'tool').trim().toLowerCase();
  return {
    sig: `${tool}:${hashShort(normErr)}`,
    preview: shorten(oneLine(rawErr), 120),
  };
}

function callSignature(item: ChatToolItem): { sig: string; preview: string } {
  const tool = (item.name || 'tool').trim().toLowerCase();
  const titleNorm = normalizeSignatureText(item.title || item.detail || '');
  const resultNorm = normalizeSignatureText((item.result ?? '').slice(0, 2_000));
  const sig = `${tool}:${hashShort(`${titleNorm}\n${resultNorm}`)}`;
  const preview = shorten(oneLine(item.title || item.name), 100);
  return { sig, preview };
}

/**
 * Inspects completed `ChatToolItem`s starting at `floor` and returns a soft stall detection if the trailing steps
 * exhibit repeated identical errors, a streak of consecutive errors, or an identical non-progressing tool call loop.
 * Returns `null` for healthy long-running work or in-flight (`running`) tools.
 */
export function detectSubagentStall(items: readonly ChatItem[], floor = 0): SubagentStallDetection | null {
  const completed: ChatToolItem[] = [];
  for (let i = Math.max(0, floor); i < items.length; i++) {
    const it = items[i];
    if (it && it.kind === 'tool' && (it.status === 'ok' || it.status === 'error')) {
      completed.push(it);
    }
  }
  const n = completed.length;
  if (n < REPEATED_ERROR_THRESHOLD) return null;

  const last = completed[n - 1]!;

  // 1. Consecutive tool errors (same normalized cause first, then any consecutive error streak)
  if (last.status === 'error') {
    const lastErr = errorSignature(last);
    let sameErrCount = 0;
    for (let i = n - 1; i >= 0; i--) {
      const cur = completed[i]!;
      if (cur.status !== 'error') break;
      if (errorSignature(cur).sig !== lastErr.sig) break;
      sameErrCount++;
    }
    if (sameErrCount >= REPEATED_ERROR_THRESHOLD) {
      return {
        kind: 'repeated_error',
        count: sameErrCount,
        key: `err:${lastErr.sig}`,
        detail: `${sameErrCount} одинаковых ошибок подряд (${last.name}: ${lastErr.preview})`,
        completedTools: n,
      };
    }

    let anyErrCount = 0;
    for (let i = n - 1; i >= 0; i--) {
      if (completed[i]!.status !== 'error') break;
      anyErrCount++;
    }
    if (anyErrCount >= CONSECUTIVE_ERRORS_THRESHOLD) {
      return {
        kind: 'consecutive_errors',
        count: anyErrCount,
        key: `errs:${last.name.toLowerCase()}`,
        detail: `${anyErrCount} ошибок инструментов подряд без успешного шага (последняя — ${last.name}: ${lastErr.preview})`,
        completedTools: n,
      };
    }
    return null;
  }

  // 2. Identical non-progressing tool calls in a row (same tool, normalized args, and normalized output)
  const lastCall = callSignature(last);
  let sameCallCount = 0;
  for (let i = n - 1; i >= 0; i--) {
    const cur = completed[i]!;
    if (cur.status !== 'ok') break;
    if (callSignature(cur).sig !== lastCall.sig) break;
    sameCallCount++;
  }
  if (sameCallCount >= REPEATED_CALL_THRESHOLD) {
    return {
      kind: 'repeated_call',
      count: sameCallCount,
      key: `call:${lastCall.sig}`,
      detail: `${sameCallCount} одинаковых вызовов подряд без изменений (${last.name}: ${lastCall.preview})`,
      completedTools: n,
    };
  }

  // 3. Short A-B-A-B-A-B ping-pong loop (identical calls & outputs cycling between two steps)
  const cycleLen = PING_PONG_CYCLES * 2;
  if (n >= cycleLen) {
    const a = callSignature(completed[n - 2]!);
    const b = callSignature(completed[n - 1]!);
    if (a.sig !== b.sig) {
      let ok = true;
      for (let i = 0; i < cycleLen; i++) {
        const cur = completed[n - cycleLen + i]!;
        const expected = i % 2 === 0 ? a.sig : b.sig;
        if (cur.status !== 'ok' || callSignature(cur).sig !== expected) {
          ok = false;
          break;
        }
      }
      if (ok) {
        return {
          kind: 'repeated_call',
          count: cycleLen,
          key: `ab:${hashShort(`${a.sig}|${b.sig}`)}`,
          detail: `повторяющийся цикл из двух вызовов (${PING_PONG_CYCLES} раза подряд без изменений: ${a.preview} ↔ ${b.preview})`,
          completedTools: n,
        };
      }
    }
  }

  return null;
}

interface TrackedState {
  turnGen: number;
  lastWarnedKey?: string;
  lastWarnedTools?: number;
  active?: SubagentStallWarning;
}

export interface LoopEvaluation {
  /** Present only when a new (non-cooled-down) warning should be emitted to the parent. */
  emit?: { detection: SubagentStallDetection; warning: SubagentStallWarning };
  /** True when a previously active warning was cleared by genuine forward progress. */
  cleared?: boolean;
  /** Current active stall warning (if any). */
  active?: SubagentStallWarning;
}

/** Per-subagent stateful wrapper enforcing turn boundaries, progress resets, and cooldown against warning spam. */
export class SubagentLoopTracker {
  private readonly states = new Map<string, TrackedState>();

  evaluate(runId: string, turnGen: number, items: readonly ChatItem[], floor: number): LoopEvaluation {
    let st = this.states.get(runId);
    if (!st || st.turnGen !== turnGen) {
      st = { turnGen };
      this.states.set(runId, st);
    }
    const detection = detectSubagentStall(items, floor);
    if (!detection) {
      if (st.active) {
        delete st.active;
        return { cleared: true };
      }
      return {};
    }
    const alreadyWarnedSame =
      st.lastWarnedKey === detection.key &&
      st.lastWarnedTools !== undefined &&
      detection.completedTools - st.lastWarnedTools < STALL_COOLDOWN_STEPS;
    if (alreadyWarnedSame) {
      if (st.active) {
        st.active = { ...st.active, count: detection.count, detail: detection.detail };
      }
      return { active: st.active };
    }
    const warning: SubagentStallWarning = {
      kind: detection.kind,
      count: detection.count,
      detail: detection.detail,
      at: nowIso(),
    };
    st.lastWarnedKey = detection.key;
    st.lastWarnedTools = detection.completedTools;
    st.active = warning;
    return { emit: { detection, warning }, active: warning };
  }

  reset(runId: string): void {
    this.states.delete(runId);
  }

  clearAll(): void {
    this.states.clear();
  }
}
