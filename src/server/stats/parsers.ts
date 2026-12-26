/**
 * Pure incremental parsers for Claude Code, Codex, and Antigravity usage logs & databases (T-401).
 * Implements all canonical token formulas and edge-case guards from the specification.
 */
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  decodeAgyGenMeta,
  decodeAgyStepMeta,
  isExcludedModel,
  normalizeAgyModelName,
  preferAgySlug,
} from './proto.js';
import { localDayHour, localMidnightEndMs, parseTimestampMs } from './time.js';

export interface ParsedCall {
  dedupKey: string;
  harness: 'claude' | 'codex' | 'antigravity';
  sessionId: string;
  ownId: string;
  isSubagent: boolean;
  model: string;
  tsMs: number;
  localDay: string;
  localHour: number;
  inUncached: number;
  cacheRead: number;
  cacheWrite: number;
  outputTotal: number;
  reasoningThought: number | null;
}

export interface ClaudeBaseline {
  countedBeforeMs: number;
  lastComputedDate: string;
  firstSessionDate: string | null;
  totalSessions: number;
  modelUsage: Record<string, { inUncached: number; cacheRead: number; cacheWrite: number; outputTotal: number }>;
  dailyActivity: Record<string, { sessions: number; messages: number }>;
  dailyModelTokens: Record<string, Record<string, number>>;
  hourCounts: number[];
}

const num0 = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0);

// ---------- A. Claude Code ---------------------------------------------------------------------

/** Parses `~/.claude/stats-cache.json` into the normalized historical baseline. */
export function parseClaudeStatsCache(text: string, timeZone?: string): ClaudeBaseline | null {
  let raw: Record<string, unknown>;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    raw = parsed as Record<string, unknown>;
  } catch {
    return null;
  }

  const lastComputedDate = typeof raw.lastComputedDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.lastComputedDate)
    ? raw.lastComputedDate
    : '';
  let countedBeforeMs = parseTimestampMs(raw.countedBefore);
  if (countedBeforeMs === null && lastComputedDate) {
    const fallback = localMidnightEndMs(lastComputedDate, timeZone);
    if (Number.isFinite(fallback)) countedBeforeMs = fallback;
  }
  if (countedBeforeMs === null || !lastComputedDate) return null;

  const firstSessionDate = typeof raw.firstSessionDate === 'string' ? raw.firstSessionDate : null;
  const totalSessions = num0(raw.totalSessions);

  const modelUsage: ClaudeBaseline['modelUsage'] = {};
  if (raw.modelUsage && typeof raw.modelUsage === 'object' && !Array.isArray(raw.modelUsage)) {
    for (const [model, entry] of Object.entries(raw.modelUsage as Record<string, unknown>)) {
      if (isExcludedModel(model) || !entry || typeof entry !== 'object') continue;
      const e = entry as Record<string, unknown>;
      const inUncached = num0(e.inputTokens);
      const cacheRead = num0(e.cacheReadInputTokens);
      const cacheWrite = num0(e.cacheCreationInputTokens);
      const outputTotal = num0(e.outputTokens);
      if (inUncached + cacheRead + cacheWrite + outputTotal > 0) {
        modelUsage[model.trim()] = { inUncached, cacheRead, cacheWrite, outputTotal };
      }
    }
  }

  const dailyActivity: ClaudeBaseline['dailyActivity'] = {};
  if (Array.isArray(raw.dailyActivity)) {
    for (const item of raw.dailyActivity) {
      if (!item || typeof item !== 'object') continue;
      const o = item as Record<string, unknown>;
      if (typeof o.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.date)) continue;
      dailyActivity[o.date] = {
        sessions: num0(o.sessionCount),
        messages: num0(o.messageCount),
      };
    }
  }

  const dailyModelTokens: ClaudeBaseline['dailyModelTokens'] = {};
  if (Array.isArray(raw.dailyModelTokens)) {
    for (const item of raw.dailyModelTokens) {
      if (!item || typeof item !== 'object') continue;
      const o = item as Record<string, unknown>;
      if (typeof o.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.date)) continue;
      if (!o.tokensByModel || typeof o.tokensByModel !== 'object' || Array.isArray(o.tokensByModel)) continue;
      const byModel: Record<string, number> = {};
      for (const [m, tok] of Object.entries(o.tokensByModel as Record<string, unknown>)) {
        if (isExcludedModel(m)) continue;
        const v = num0(tok);
        if (v > 0) byModel[m.trim()] = v;
      }
      if (Object.keys(byModel).length) dailyModelTokens[o.date] = byModel;
    }
  }

  const hourCounts = Array.from({ length: 24 }, () => 0);
  if (raw.hourCounts && typeof raw.hourCounts === 'object' && !Array.isArray(raw.hourCounts)) {
    for (const [hk, cnt] of Object.entries(raw.hourCounts as Record<string, unknown>)) {
      const h = Number(hk);
      if (Number.isInteger(h) && h >= 0 && h < 24) hourCounts[h] = num0(cnt);
    }
  }

  return {
    countedBeforeMs,
    lastComputedDate,
    firstSessionDate,
    totalSessions,
    modelUsage,
    dailyActivity,
    dailyModelTokens,
    hourCounts,
  };
}

const BUF_USAGE = Buffer.from('"usage"');
const BUF_ASSISTANT = Buffer.from('"assistant"');
const BUF_USER = Buffer.from('"user"');
const BUF_TIMESTAMP = Buffer.from('"timestamp"');
const BUF_SKIP_SNAPSHOT = Buffer.from('"file-history-snapshot"');
const BUF_SKIP_BLOB = Buffer.from('"api-request-blob"');
const BUF_SKIP_PROGRESS = Buffer.from('"type":"progress"');
const BUF_SKIP_PROGRESS_SP = Buffer.from('"type": "progress"');

/** Extracts ISO `"timestamp"` directly from raw bytes without JSON-parsing multi-MB base64 lines. */
function extractTimestampFast(lineBuf: Buffer): number | null {
  const idx = lineBuf.indexOf(BUF_TIMESTAMP);
  if (idx < 0) return null;
  const slice = lineBuf.subarray(idx + BUF_TIMESTAMP.length, Math.min(lineBuf.length, idx + BUF_TIMESTAMP.length + 48)).toString('ascii');
  const m = /^\s*:\s*"([^"]{10,40})"/.exec(slice);
  return m ? parseTimestampMs(m[1]) : null;
}

export interface ClaudeChunkResult {
  calls: ParsedCall[];
  events: Array<[number, number]>;
  activeDays: Set<string>;
  firstTsMs: number | null;
  lastTsMs: number | null;
  nextOffset: number;
}

/**
 * Incrementally parses a byte chunk of a Claude Code `.jsonl` file (main session or subagent).
 * Uses a fast byte pre-filter so `api-request-blob`, `file-history-snapshot`, `progress`, and large base64 lines
 * never hit `JSON.parse`, while never truncating the start of `"assistant"` lines.
 */
export function parseClaudeJsonlChunk(
  buf: Buffer,
  startOffset: number,
  meta: { sessionId: string; ownId: string; isSubagent: boolean; fallbackTsMs: number },
  timeZone?: string,
): ClaudeChunkResult {
  const calls: ParsedCall[] = [];
  const events: Array<[number, number]> = [];
  const activeDays = new Set<string>();
  let firstTsMs: number | null = null;
  let lastTsMs: number | null = null;

  const noteTs = (tsMs: number, countDay: boolean) => {
    events.push([tsMs, tsMs]);
    if (firstTsMs === null || tsMs < firstTsMs) firstTsMs = tsMs;
    if (lastTsMs === null || tsMs > lastTsMs) lastTsMs = tsMs;
    if (countDay) activeDays.add(localDayHour(tsMs, timeZone).day);
  };

  let pos = 0;
  while (pos < buf.length) {
    const nl = buf.indexOf(0x0a, pos);
    if (nl < 0) break; // trailing partial line waits for next incremental read
    const lineStart = pos;
    pos = nl + 1;
    let lineEnd = nl;
    if (lineEnd > lineStart && buf[lineEnd - 1] === 0x0d) lineEnd--;
    if (lineEnd <= lineStart) continue;

    const lineBuf = buf.subarray(lineStart, lineEnd);
    if (
      lineBuf.indexOf(BUF_SKIP_BLOB) >= 0 ||
      lineBuf.indexOf(BUF_SKIP_SNAPSHOT) >= 0 ||
      lineBuf.indexOf(BUF_SKIP_PROGRESS) >= 0 ||
      lineBuf.indexOf(BUF_SKIP_PROGRESS_SP) >= 0
    ) {
      continue;
    }

    const hasUsage = lineBuf.indexOf(BUF_USAGE) >= 0;
    const hasAssistant = hasUsage && lineBuf.indexOf(BUF_ASSISTANT) >= 0;

    if (hasAssistant) {
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(lineBuf.toString('utf8')) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (obj.type !== 'assistant') continue;
      const msg = obj.message && typeof obj.message === 'object' ? (obj.message as Record<string, unknown>) : null;
      if (!msg) continue;
      const usage = msg.usage && typeof msg.usage === 'object' ? (msg.usage as Record<string, unknown>) : null;
      if (!usage) continue;
      const model = typeof msg.model === 'string' ? msg.model.trim() : '';
      const tsMs = parseTimestampMs(obj.timestamp) ?? meta.fallbackTsMs;
      if (tsMs > 0) noteTs(tsMs, true);
      if (isExcludedModel(model)) continue;

      const inUncached = num0(usage.input_tokens);
      const cacheRead = num0(usage.cache_read_input_tokens);
      const cacheWrite = num0(usage.cache_creation_input_tokens);
      const outputTotal = num0(usage.output_tokens);
      if (inUncached + cacheRead + cacheWrite + outputTotal === 0) continue;

      const msgId = (typeof msg.id === 'string' && msg.id.trim()) || (typeof obj.uuid === 'string' && obj.uuid.trim()) || `${meta.ownId}:${startOffset + lineStart}`;
      const { day, hour } = localDayHour(tsMs, timeZone);
      calls.push({
        dedupKey: `claude:${msgId}`,
        harness: 'claude',
        sessionId: meta.sessionId,
        ownId: meta.ownId,
        isSubagent: meta.isSubagent,
        model,
        tsMs,
        localDay: day,
        localHour: hour,
        inUncached,
        cacheRead,
        cacheWrite,
        outputTotal,
        reasoningThought: null,
      });
      continue;
    }

    // Lightweight timestamp extraction for user messages (Active Session Time + session start) without full JSON.parse.
    if (lineBuf.indexOf(BUF_USER) >= 0) {
      const tsMs = extractTimestampFast(lineBuf);
      if (tsMs !== null) noteTs(tsMs, true);
    }
  }

  return {
    calls,
    events,
    activeDays,
    firstTsMs,
    lastTsMs,
    nextOffset: startOffset + pos,
  };
}

// ---------- B. Codex ---------------------------------------------------------------------------

export interface CodexTokenTuple {
  input: number;
  cached: number;
  cacheWrite: number;
  output: number;
  reasoning: number;
}

export interface CodexFileState {
  metaRead: boolean;
  threadId: string;
  isBuiltinSub: boolean;
  parentNativeId: string | null;
  model: string;
  hasTur: boolean;
  hadLegacyCalls: boolean;
  prevTu: CodexTokenTuple | null;
}

export interface CodexChunkResult {
  calls: ParsedCall[];
  upgradedFromLegacy: boolean;
  events: Array<[number, number]>;
  activeDays: Set<string>;
  firstTsMs: number | null;
  lastTsMs: number | null;
  state: CodexFileState;
  nextOffset: number;
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** Extracts `<threadUuid>` from `rollout-<ts>-<threadUuid>.jsonl` or `rollout-<ts>-<threadUuid>_<branchUuid>.jsonl`. */
export function codexThreadIdFromFilename(filePath: string): string {
  const base = path.basename(filePath);
  if (!base.toLowerCase().endsWith('.jsonl')) return base;
  const stem = base.slice(0, -6);
  const under = stem.lastIndexOf('_');
  const head = under >= 0 ? stem.slice(0, under) : stem;
  const m = new RegExp(`(${UUID_RE.source})$`, 'i').exec(head);
  return m ? m[1].toLowerCase() : stem;
}

/** Unique projection key for legacy dedup (`<branchUuid>` or `<threadUuid>`). */
export function codexFileKey(filePath: string): string {
  const base = path.basename(filePath);
  const stem = base.toLowerCase().endsWith('.jsonl') ? base.slice(0, -6) : base;
  const under = stem.lastIndexOf('_');
  if (under >= 0) {
    const tail = stem.slice(under + 1);
    if (UUID_RE.test(tail)) return tail.toLowerCase();
  }
  return codexThreadIdFromFilename(filePath);
}

function readCodexTuple(raw: unknown): CodexTokenTuple | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  return {
    input: num0(o.input_tokens),
    cached: num0(o.cached_input_tokens),
    cacheWrite: num0(o.cache_write_input_tokens),
    output: num0(o.output_tokens),
    reasoning: num0(o.reasoning_output_tokens),
  };
}

function tupleEqual(a: CodexTokenTuple, b: CodexTokenTuple): boolean {
  return (
    a.input === b.input &&
    a.cached === b.cached &&
    a.cacheWrite === b.cacheWrite &&
    a.output === b.output &&
    a.reasoning === b.reasoning
  );
}

function codexTupleToBuckets(t: CodexTokenTuple): {
  inUncached: number;
  cacheRead: number;
  cacheWrite: number;
  outputTotal: number;
  reasoningThought: number;
} {
  const cacheRead = Math.max(0, t.cached);
  const inUncached = Math.max(0, t.input - cacheRead);
  const cacheWrite = Math.max(0, t.cacheWrite);
  const outputTotal = Math.max(0, t.output);
  const reasoningThought = Math.min(Math.max(0, t.reasoning), outputTotal);
  return { inUncached, cacheRead, cacheWrite, outputTotal, reasoningThought };
}

function extractCodexSubagent(source: unknown): { isSub: boolean; parentId: string | null } {
  if (!source) return { isSub: false, parentId: null };
  if (typeof source === 'string') {
    return { isSub: source.toLowerCase() === 'subagent', parentId: null };
  }
  if (typeof source !== 'object' || Array.isArray(source)) return { isSub: false, parentId: null };
  const s = source as Record<string, unknown>;
  if (!('subagent' in s) || s.subagent == null) return { isSub: false, parentId: null };
  const sub = s.subagent;
  if (typeof sub === 'object' && sub !== null && !Array.isArray(sub)) {
    const so = sub as Record<string, unknown>;
    const spawn = so.thread_spawn && typeof so.thread_spawn === 'object' ? (so.thread_spawn as Record<string, unknown>) : null;
    const pid =
      (typeof spawn?.parent_thread_id === 'string' && spawn.parent_thread_id) ||
      (typeof so.parent_thread_id === 'string' && so.parent_thread_id) ||
      null;
    return { isSub: true, parentId: pid ? pid.toLowerCase() : null };
  }
  return { isSub: true, parentId: null };
}

const BUF_CX_META = Buffer.from('"session_meta"');
const BUF_CX_TURN_CTX = Buffer.from('"turn_context"');
const BUF_CX_TUR = Buffer.from('"token_usage_record"');
const BUF_CX_TC = Buffer.from('"token_count"');
const BUF_CX_USER_MSG = Buffer.from('"user_message"');
const BUF_CX_USER_ROLE = Buffer.from('"user"');
const BUF_CX_ITEM_COMP = Buffer.from('"item_completed"');

export function initialCodexFileState(filePath: string): CodexFileState {
  return {
    metaRead: false,
    threadId: codexThreadIdFromFilename(filePath),
    isBuiltinSub: false,
    parentNativeId: null,
    model: 'codex',
    hasTur: false,
    hadLegacyCalls: false,
    prevTu: null,
  };
}

/**
 * Incrementally parses a byte chunk of a Codex `rollout-*.jsonl` file.
 * Implements all Codex guards: first `session_meta` only, primary `token_usage_record` with global `response_id`
 * dedup, legacy `token_count` positive delta without placeholders/dupes, reasoning clamp, and post-Sept-2026 activity.
 */
export function parseCodexRolloutChunk(
  buf: Buffer,
  startOffset: number,
  prevState: CodexFileState,
  fileMeta: { filePath: string; fallbackTsMs: number },
  timeZone?: string,
): CodexChunkResult {
  const state: CodexFileState = {
    ...prevState,
    prevTu: prevState.prevTu ? { ...prevState.prevTu } : null,
  };
  const fileThreadId = codexThreadIdFromFilename(fileMeta.filePath);
  const fKey = codexFileKey(fileMeta.filePath);

  const turCalls: ParsedCall[] = [];
  const legacyCalls: ParsedCall[] = [];
  const events: Array<[number, number]> = [];
  const activeDays = new Set<string>();
  let firstTsMs: number | null = null;
  let lastTsMs: number | null = null;
  let upgradedFromLegacy = false;

  const noteEvent = (tsMs: number, countDay: boolean) => {
    if (tsMs <= 0) return;
    events.push([tsMs, tsMs]);
    if (firstTsMs === null || tsMs < firstTsMs) firstTsMs = tsMs;
    if (lastTsMs === null || tsMs > lastTsMs) lastTsMs = tsMs;
    if (countDay) activeDays.add(localDayHour(tsMs, timeZone).day);
  };

  let pos = 0;
  while (pos < buf.length) {
    const nl = buf.indexOf(0x0a, pos);
    if (nl < 0) break;
    const lineStart = pos;
    pos = nl + 1;
    let lineEnd = nl;
    if (lineEnd > lineStart && buf[lineEnd - 1] === 0x0d) lineEnd--;
    if (lineEnd <= lineStart) continue;

    const lineBuf = buf.subarray(lineStart, lineEnd);
    const maybeRelevant =
      lineBuf.indexOf(BUF_CX_TUR) >= 0 ||
      lineBuf.indexOf(BUF_CX_TC) >= 0 ||
      (!state.metaRead && lineBuf.indexOf(BUF_CX_META) >= 0) ||
      lineBuf.indexOf(BUF_CX_TURN_CTX) >= 0 ||
      lineBuf.indexOf(BUF_CX_USER_MSG) >= 0 ||
      lineBuf.indexOf(BUF_CX_ITEM_COMP) >= 0 ||
      lineBuf.indexOf(BUF_CX_USER_ROLE) >= 0;
    if (!maybeRelevant) continue;

    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(lineBuf.toString('utf8')) as Record<string, unknown>;
    } catch {
      continue;
    }

    const type = typeof obj.type === 'string' ? obj.type : '';
    const payload = obj.payload && typeof obj.payload === 'object' && !Array.isArray(obj.payload)
      ? (obj.payload as Record<string, unknown>)
      : null;
    const tsMs = parseTimestampMs(obj.timestamp) ?? parseTimestampMs(payload?.timestamp) ?? fileMeta.fallbackTsMs;

    if (type === 'session_meta') {
      // Strictly use ONLY the first session_meta (line 0); subsequent session_meta lines in subagents belong to the parent!
      if (!state.metaRead && payload) {
        state.metaRead = true;
        const metaId = typeof payload.id === 'string' && UUID_RE.test(payload.id) ? payload.id.toLowerCase() : '';
        // Cross-check with filename thread UUID before '_'; prefer metaId when valid (and matching or when filename lacks UUID).
        if (metaId && (!UUID_RE.test(fileThreadId) || metaId === fileThreadId)) {
          state.threadId = metaId;
        } else if (UUID_RE.test(fileThreadId)) {
          state.threadId = fileThreadId;
        } else if (metaId) {
          state.threadId = metaId;
        }
        const sub = extractCodexSubagent(payload.source);
        if (sub.isSub) {
          state.isBuiltinSub = true;
          if (sub.parentId) state.parentNativeId = sub.parentId;
        }
        if (typeof payload.model === 'string' && payload.model.trim() && !isExcludedModel(payload.model)) {
          state.model = payload.model.trim();
        }
        if (tsMs > 0 && (firstTsMs === null || tsMs < firstTsMs)) firstTsMs = tsMs;
      }
      continue;
    }

    if (type === 'turn_context' && payload) {
      if (typeof payload.model === 'string' && payload.model.trim() && !isExcludedModel(payload.model)) {
        state.model = payload.model.trim();
      }
      continue;
    }

    if (type === 'token_usage_record' && payload) {
      if (!state.hasTur) {
        state.hasTur = true;
        if (state.hadLegacyCalls || legacyCalls.length > 0) {
          upgradedFromLegacy = true;
          legacyCalls.length = 0;
        }
      }
      const usage = readCodexTuple(payload.usage);
      if (!usage) continue;
      if (usage.input === 0 && usage.output === 0) continue;
      if (tsMs > 0) noteEvent(tsMs, true);

      const rawModel = typeof payload.model === 'string' && payload.model.trim() ? payload.model.trim() : state.model;
      if (isExcludedModel(rawModel)) continue;
      const b = codexTupleToBuckets(usage);
      if (b.inUncached + b.cacheRead + b.cacheWrite + b.outputTotal === 0) continue;

      const respId = typeof payload.response_id === 'string' && payload.response_id.trim() ? payload.response_id.trim() : '';
      const dedupKey = respId ? `codex:resp:${respId}` : `codex:tur:${state.threadId}:${fKey}:${startOffset + lineStart}`;
      const { day, hour } = localDayHour(tsMs, timeZone);
      turCalls.push({
        dedupKey,
        harness: 'codex',
        sessionId: state.threadId,
        ownId: state.threadId,
        isSubagent: state.isBuiltinSub,
        model: rawModel,
        tsMs,
        localDay: day,
        localHour: hour,
        inUncached: b.inUncached,
        cacheRead: b.cacheRead,
        cacheWrite: b.cacheWrite,
        outputTotal: b.outputTotal,
        reasoningThought: b.reasoningThought,
      });
      continue;
    }

    if (type === 'event_msg' && payload) {
      const pType = typeof payload.type === 'string' ? payload.type : '';
      if (pType === 'user_message') {
        noteEvent(tsMs, true);
        continue;
      }
      if (pType === 'token_count') {
        const info = payload.info && typeof payload.info === 'object' && !Array.isArray(payload.info)
          ? (payload.info as Record<string, unknown>)
          : null;
        if (!info) continue;
        const cur = readCodexTuple(info.total_token_usage);
        if (!cur) continue;
        // Skip placeholder {in:0, out:0, total:950000} resets
        if (cur.input === 0 && cur.output === 0) continue;

        if (state.hasTur) {
          // Activity timestamp still valid, tokens come exclusively from token_usage_record
          noteEvent(tsMs, true);
          continue;
        }
        if (state.prevTu && tupleEqual(cur, state.prevTu)) continue;

        let delta: CodexTokenTuple;
        if (!state.prevTu) {
          delta = cur;
        } else if (cur.input < state.prevTu.input || cur.output < state.prevTu.output) {
          const last = readCodexTuple(info.last_token_usage);
          delta = last && last.input + last.output > 0 ? last : cur;
        } else {
          delta = {
            input: Math.max(0, cur.input - state.prevTu.input),
            cached: Math.max(0, cur.cached - state.prevTu.cached),
            cacheWrite: Math.max(0, cur.cacheWrite - state.prevTu.cacheWrite),
            output: Math.max(0, cur.output - state.prevTu.output),
            reasoning: Math.max(0, cur.reasoning - state.prevTu.reasoning),
          };
        }
        state.prevTu = cur;
        noteEvent(tsMs, true);

        const rawModel = state.model || 'codex';
        if (isExcludedModel(rawModel)) continue;
        const b = codexTupleToBuckets(delta);
        if (b.inUncached + b.cacheRead + b.cacheWrite + b.outputTotal === 0) continue;

        state.hadLegacyCalls = true;
        const { day, hour } = localDayHour(tsMs, timeZone);
        legacyCalls.push({
          dedupKey: `codex:legacy:${fKey}:${startOffset + lineStart}`,
          harness: 'codex',
          sessionId: state.threadId,
          ownId: state.threadId,
          isSubagent: state.isBuiltinSub,
          model: rawModel,
          tsMs,
          localDay: day,
          localHour: hour,
          inUncached: b.inUncached,
          cacheRead: b.cacheRead,
          cacheWrite: b.cacheWrite,
          outputTotal: b.outputTotal,
          reasoningThought: b.reasoningThought,
        });
      }
      continue;
    }

    if (type === 'response_item' && payload && payload.type === 'message' && payload.role === 'user') {
      noteEvent(tsMs, true);
      continue;
    }

    if (type === 'item_completed' && payload) {
      const item = payload.item && typeof payload.item === 'object' ? (payload.item as Record<string, unknown>) : null;
      const iType = typeof item?.type === 'string' ? item.type.toLowerCase() : '';
      if (iType === 'usermessage') noteEvent(tsMs, true);
    }
  }

  return {
    calls: state.hasTur ? turCalls : legacyCalls,
    upgradedFromLegacy,
    events,
    activeDays,
    firstTsMs,
    lastTsMs,
    state,
    nextOffset: startOffset + pos,
  };
}

// ---------- C. Antigravity ---------------------------------------------------------------------

export interface AgyDbParseResult {
  convId: string;
  enumUpdates: Map<number, { slug: string; displayName: string | null; fromSlugField: boolean }>;
  calls: ParsedCall[];
  events: Array<[number, number]>;
  activeDays: Set<string>;
  firstTsMs: number | null;
  lastTsMs: number | null;
  maxStepIdx: number;
  reset: boolean;
  parentNativeId: string | null;
  isBuiltinSub: boolean;
}

/**
 * Incrementally parses one Antigravity conversation `.db` (read-only).
 * Returns null if the database is not a trajectory DB (e.g. `conversation_summaries.db` without `trajectory_meta`).
 */
export function parseAgyDbIncremental(
  dbPath: string,
  lastStepIdx: number,
  knownEnums: ReadonlyMap<number, string>,
  fallbackTsMs: number,
  timeZone?: string,
): AgyDbParseResult | null {
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 2000 });
  } catch {
    return null;
  }
  try {
    const hasMeta = db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'trajectory_meta'")
      .get();
    if (!hasMeta) return null;

    const metaRow = db.prepare('SELECT cascade_id FROM trajectory_meta LIMIT 1').get() as { cascade_id?: unknown } | undefined;
    const stem = path.basename(dbPath, path.extname(dbPath));
    const convId = typeof metaRow?.cascade_id === 'string' && metaRow.cascade_id.trim() ? metaRow.cascade_id.trim() : stem;

    const enumUpdates = new Map<number, { slug: string; displayName: string | null; fromSlugField: boolean }>();
    const localEnums = new Map<number, string>();
    let parentNativeId: string | null = null;
    let isBuiltinSub = false;
    let fallbackModel = 'other';

    const hasGm = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'gen_metadata'").get();
    if (hasGm) {
      const gmRows = db.prepare('SELECT data FROM gen_metadata ORDER BY idx ASC').all() as Array<{ data?: unknown }>;
      for (const r of gmRows) {
        if (!(r.data instanceof Uint8Array)) continue;
        const gm = decodeAgyGenMeta(r.data);
        if (gm.parentCascadeId && gm.parentCascadeId !== convId) {
          parentNativeId = gm.parentCascadeId;
          isBuiltinSub = true;
        }
        if (gm.subagentType) isBuiltinSub = true;
        const normalized = normalizeAgyModelName(gm.modelSlug, gm.displayName);
        if (normalized !== 'other') fallbackModel = normalized;
        if (gm.modelEnum !== null) {
          const fromSlug = Boolean(gm.modelSlug);
          const prevLocal = localEnums.get(gm.modelEnum) ?? knownEnums.get(gm.modelEnum) ?? null;
          const best = preferAgySlug(prevLocal, normalized, fromSlug);
          localEnums.set(gm.modelEnum, best);
          enumUpdates.set(gm.modelEnum, { slug: best, displayName: gm.displayName, fromSlugField: fromSlug });
        }
      }
    }

    const hasSteps = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'steps'").get();
    if (!hasSteps) {
      return {
        convId,
        enumUpdates,
        calls: [],
        events: [],
        activeDays: new Set(),
        firstTsMs: null,
        lastTsMs: null,
        maxStepIdx: lastStepIdx,
        reset: false,
        parentNativeId,
        isBuiltinSub,
      };
    }

    const maxRow = db.prepare('SELECT MAX(idx) AS m FROM steps').get() as { m?: unknown } | undefined;
    const dbMaxIdx = typeof maxRow?.m === 'number' ? maxRow.m : -1;
    // If RevertToCascadeStep truncated steps below our watermark, rescan from 0 (existing responseIds stay eternal in stats.sqlite).
    const reset = dbMaxIdx < lastStepIdx;
    const fromIdx = reset ? -1 : lastStepIdx;

    const stepRows = db
      .prepare('SELECT idx, metadata FROM steps WHERE idx > ? AND metadata IS NOT NULL ORDER BY idx ASC')
      .all(fromIdx) as Array<{ idx: number; metadata?: unknown }>;

    const calls: ParsedCall[] = [];
    const events: Array<[number, number]> = [];
    const activeDays = new Set<string>();
    let firstTsMs: number | null = null;
    let lastTsMs: number | null = null;

    for (const row of stepRows) {
      if (!(row.metadata instanceof Uint8Array)) continue;
      const meta = decodeAgyStepMeta(row.metadata);
      const startMs = meta.createdAtMs;
      const endMs = meta.completedAtMs ?? startMs;
      if (startMs !== null) {
        events.push([startMs, endMs ?? startMs]);
        if (firstTsMs === null || startMs < firstTsMs) firstTsMs = startMs;
        if (lastTsMs === null || (endMs ?? startMs) > lastTsMs) lastTsMs = endMs ?? startMs;
        activeDays.add(localDayHour(startMs, timeZone).day);
      }

      if (!meta.usage) continue;
      const u = meta.usage;
      const total = u.inputUncached + u.cacheRead + u.cacheWrite + u.outputTotal;
      if (total === 0) continue;

      const model =
        (u.modelEnum !== null ? localEnums.get(u.modelEnum) ?? knownEnums.get(u.modelEnum) : null) ??
        fallbackModel ??
        'other';
      if (isExcludedModel(model)) continue;

      const tsMs = startMs ?? fallbackTsMs;
      const { day, hour } = localDayHour(tsMs, timeZone);
      activeDays.add(day);
      const dedupKey = u.responseId ? `agy:resp:${u.responseId}` : `agy:step:${convId}:${row.idx}`;
      calls.push({
        dedupKey,
        harness: 'antigravity',
        sessionId: convId,
        ownId: convId,
        isSubagent: isBuiltinSub,
        model,
        tsMs,
        localDay: day,
        localHour: hour,
        inUncached: u.inputUncached,
        cacheRead: u.cacheRead,
        cacheWrite: u.cacheWrite,
        outputTotal: u.outputTotal,
        reasoningThought: u.thoughtTokens,
      });
    }

    return {
      convId,
      enumUpdates,
      calls,
      events,
      activeDays,
      firstTsMs,
      lastTsMs,
      maxStepIdx: dbMaxIdx,
      reset,
      parentNativeId,
      isBuiltinSub,
    };
  } finally {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }
}

export interface AgyJournalState {
  convId: string | null;
  modelBase: string | null;
  thoughtLevel: string | null;
  inUncached: number;
  cacheRead: number;
  cacheWrite: number;
  outputTotal: number;
  reasoningThought: number;
  firstTsMs: number | null;
  lastTsMs: number | null;
}

export interface AgyJournalChunkResult {
  state: AgyJournalState;
  events: Array<[number, number]>;
  activeDays: Set<string>;
  nextOffset: number;
}

export function initialAgyJournalState(): AgyJournalState {
  return {
    convId: null,
    modelBase: null,
    thoughtLevel: null,
    inUncached: 0,
    cacheRead: 0,
    cacheWrite: 0,
    outputTotal: 0,
    reasoningThought: 0,
    firstTsMs: null,
    lastTsMs: null,
  };
}

/**
 * Incrementally parses `<QED_HOME>/agy-main/journal/<qedId>.jsonl`:
 * extracts `conv_id`, active model, timestamps, and per-turn `result.usage` so deleted `.db` files
 * or pre-index `RevertToCascadeStep` losses are recovered without double counting.
 */
export function parseAgyJournalChunk(
  buf: Buffer,
  startOffset: number,
  prevState: AgyJournalState,
  timeZone?: string,
): AgyJournalChunkResult {
  const state: AgyJournalState = { ...prevState };
  const events: Array<[number, number]> = [];
  const activeDays = new Set<string>();

  const noteTs = (tsMs: number, countDay: boolean) => {
    if (tsMs <= 0) return;
    events.push([tsMs, tsMs]);
    if (state.firstTsMs === null || tsMs < state.firstTsMs) state.firstTsMs = tsMs;
    if (state.lastTsMs === null || tsMs > state.lastTsMs) state.lastTsMs = tsMs;
    if (countDay) activeDays.add(localDayHour(tsMs, timeZone).day);
  };

  let pos = 0;
  while (pos < buf.length) {
    const nl = buf.indexOf(0x0a, pos);
    if (nl < 0) break;
    const lineStart = pos;
    pos = nl + 1;
    let lineEnd = nl;
    if (lineEnd > lineStart && buf[lineEnd - 1] === 0x0d) lineEnd--;
    if (lineEnd <= lineStart) continue;

    const lineBuf = buf.subarray(lineStart, lineEnd);
    const maybeUseful =
      lineBuf.indexOf('"usage"') >= 0 ||
      lineBuf.indexOf('"usage_update"') >= 0 ||
      lineBuf.indexOf('"sessionId"') >= 0 ||
      lineBuf.indexOf('"set_config_option"') >= 0 ||
      lineBuf.indexOf('"session/prompt"') >= 0;
    if (!maybeUseful) continue;

    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(lineBuf.toString('utf8')) as Record<string, unknown>;
    } catch {
      continue;
    }
    const tsMs = typeof entry.t === 'number' && Number.isFinite(entry.t) ? entry.t : 0;
    const m = entry.m && typeof entry.m === 'object' && !Array.isArray(entry.m) ? (entry.m as Record<string, unknown>) : null;
    if (!m) continue;

    const result = m.result && typeof m.result === 'object' && !Array.isArray(m.result) ? (m.result as Record<string, unknown>) : null;
    const params = m.params && typeof m.params === 'object' && !Array.isArray(m.params) ? (m.params as Record<string, unknown>) : null;
    const method = typeof m.method === 'string' ? m.method : '';

    if (typeof result?.sessionId === 'string' && result.sessionId.trim()) {
      state.convId = result.sessionId.trim();
    } else if (!state.convId && typeof params?.sessionId === 'string' && params.sessionId.trim()) {
      state.convId = params.sessionId.trim();
    }

    if (result && Array.isArray(result.configOptions)) {
      for (const opt of result.configOptions) {
        if (!opt || typeof opt !== 'object') continue;
        const o = opt as Record<string, unknown>;
        if (o.id === 'model' && typeof o.currentValue === 'string' && o.currentValue.trim()) {
          state.modelBase = o.currentValue.trim();
        } else if (o.id === 'thought_level' && typeof o.currentValue === 'string' && o.currentValue.trim()) {
          state.thoughtLevel = o.currentValue.trim();
        }
      }
    }
    if (result && result.models && typeof result.models === 'object') {
      const cur = (result.models as Record<string, unknown>).currentModelId;
      if (!state.modelBase && typeof cur === 'string' && cur.trim()) state.modelBase = cur.trim();
    }

    if (method === 'session/set_config_option' && params) {
      if (params.configId === 'model' && typeof params.value === 'string' && params.value.trim()) {
        state.modelBase = params.value.trim();
      } else if (params.configId === 'thought_level' && typeof params.value === 'string' && params.value.trim()) {
        state.thoughtLevel = params.value.trim();
      }
    }

    if (method === 'session/prompt') {
      noteTs(tsMs, true);
    }

    const update = params?.update && typeof params.update === 'object' ? (params.update as Record<string, unknown>) : null;
    if (update?.sessionUpdate === 'usage_update') {
      noteTs(tsMs, true);
    }

    if (result?.usage && typeof result.usage === 'object' && !Array.isArray(result.usage)) {
      const u = result.usage as Record<string, unknown>;
      const inUncached = num0(u.inputTokens);
      const outputTotal = num0(u.outputTokens);
      const cacheRead = num0(u.cachedReadTokens);
      const cacheWrite = num0(u.cachedWriteTokens);
      const thought = Math.min(num0(u.thoughtTokens), outputTotal);
      if (inUncached + outputTotal + cacheRead + cacheWrite > 0) {
        state.inUncached += inUncached;
        state.outputTotal += outputTotal;
        state.cacheRead += cacheRead;
        state.cacheWrite += cacheWrite;
        state.reasoningThought += thought;
        noteTs(tsMs, true);
      }
    }
  }

  return { state, events, activeDays, nextOffset: startOffset + pos };
}
