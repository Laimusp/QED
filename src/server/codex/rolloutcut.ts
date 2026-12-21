/**
 * Rollout-level rewind for Codex sessions (T-326): cuts a Codex conversation at any item (including mid-turn edits,
 * tool calls, answers, steer user messages, answered questions, plans, or before an in-turn compaction) so that both
 * the board chat and Codex's memory drop everything after the cut — immediately and after any later `thread/resume`.
 *
 * Verified live against codex-cli 0.177.3:
 * - Paginated threads (`history_mode: 'paginated'`, default since 0.170) store immutable rollout files linked via
 *   `session_meta.payload.history_base = { thread_id, end_ordinal_exclusive, end_byte_offset }`. `thread/revert` creates
 *   a new branch file `rollout-<localTs>-<threadId>_<branchUuid>.jsonl` with `history_base` and updates `rollout_path`
 *   in `state_*.sqlite`; `thread_history_*.sqlite` projects each file by its suffix UUID and automatically slices parent
 *   files by `end_ordinal_exclusive`. Creating a branch file with `history_base` pointing mid-turn plus a synthetic
 *   `event_msg: task_complete` leaves the parent rollout untouched on disk, works across arbitrary chain depths (and
 *   jumping back into an ancestor), works across compactions, and stays compatible with subsequent `thread/revert` calls.
 * - Legacy threads (`history_mode: 'legacy'`, no `ordinal`s) do not support `thread/revert` or `history_base`: those are
 *   cut in-place atomically (temp file + rename with Windows EPERM/EBUSY/EACCES retries, as `chat/journalcut.ts`), with
 *   a backup saved under `<codexHome>/qed-rewound/<threadId>/` outside `sessions/`, and any projection rows cleared from
 *   `thread_history_*.sqlite`.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { codexRollout, codexRolloutSegment, findCodexStateDb, stripWinExtended } from '../../shared/journal.js';
import type { FileChange } from '../agent/undo.js';
import type { CodexHistory } from './chat.js';

export { stripWinExtended };

/** Folder under `codexHome` where legacy in-place cut backups go (outside `sessions/` so Codex never indexes them). */
export const CODEX_REWOUND_DIR = 'qed-rewound';

const REPLACE_TRIES = 20;
const REPLACE_PAUSE_MS = 100;
const MAX_CHAIN_DEPTH = 64;
const READ_CHUNK_BYTES = 4 * 1024 * 1024;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const CALL_OPEN_TYPES = new Set(['function_call', 'custom_tool_call', 'local_shell_call']);
const CALL_CLOSE_TYPES = new Set(['function_call_output', 'custom_tool_call_output', 'local_shell_call_output']);
const PAIRED_RESPONSE_ITEMS = new Set(['AgentMessage', 'WebSearch', 'Plan', 'Reasoning']);
const CONVERSATION_ITEMS = new Set([
  'UserMessage',
  'AgentMessage',
  'Plan',
  'CommandExecution',
  'FileChange',
  'McpToolCall',
  'DynamicToolCall',
  'WebSearch',
  'ImageView',
  'ImageGeneration',
  'Sleep',
  'CollabAgentToolCall',
  'SubAgentActivity',
  'EnteredReviewMode',
  'ExitedReviewMode',
  'ContextCompaction',
]);

type Obj = Record<string, unknown>;

function obj(v: unknown): Obj {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {};
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const sameFsPath = (a: string, b: string): boolean => {
  const pa = path.resolve(stripWinExtended(a));
  const pb = path.resolve(stripWinExtended(b));
  return process.platform === 'win32' ? pa.toLowerCase() === pb.toLowerCase() : pa === pb;
};

/** Persistent QED developer instructions (style, profile, session-opened) that must NEVER be stripped as per-prompt hook context (V6). */
const PERSISTENT_QED_DEV_RE = /^QED:\s*(?:с этого сообщения|прежние инструкции профиля|разговор открыт с доски)/i;

function isPerPromptQedDeveloper(l: RolloutLine): boolean {
  if (l.type !== 'response_item' || l.payloadType !== 'message' || l.role !== 'developer') return false;
  const text = (l.devText ?? '').trim();
  if (!text) return false;
  if (PERSISTENT_QED_DEV_RE.test(text)) return false;
  return /^(?:QED\b|<qed[-_])/i.test(text);
}

/** Extracts the rollout projection key UUID: `<branchId>` from `..._<branchId>.jsonl`, else `<threadId>` from `...-<threadId>.jsonl`. */
export function rolloutKeyOf(filePath: string): string | null {
  const base = path.basename(stripWinExtended(filePath));
  if (!base.toLowerCase().endsWith('.jsonl')) return null;
  const stem = base.slice(0, -6);
  const under = stem.lastIndexOf('_');
  if (under >= 0) {
    const tail = stem.slice(under + 1);
    if (UUID_RE.test(tail) && tail.length === 36) return tail.toLowerCase();
  }
  const m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(stem);
  return m ? m[1].toLowerCase() : null;
}

/** Finds the highest-versioned Codex SQLite file (`state_<N>.sqlite` or `thread_history_<N>.sqlite`) in `home`. */
export function findCodexDb(home: string, prefix: 'state' | 'thread_history'): string | null {
  return findCodexStateDb(home, prefix);
}

/** Reads the active `rollout_path` for `threadId` from `state_*.sqlite`, falling back to `codexRollout`. */
export function readThreadRolloutPath(home: string, threadId: string): string | null {
  return codexRollout(threadId, { CODEX_HOME: home });
}

/** Finds a parent rollout file by its `history_base.thread_id` key (same folder first, then `codexRolloutSegment`). */
export function findParentRollout(home: string, currentFile: string, key: string): string | null {
  const dir = path.dirname(stripWinExtended(currentFile));
  const low = key.toLowerCase();
  const ends = [`-${low}.jsonl`, `_${low}.jsonl`];
  try {
    const hit = fs.readdirSync(dir).find((n) => n.startsWith('rollout-') && ends.some((e) => n.toLowerCase().endsWith(e)));
    if (hit) return path.join(dir, hit);
  } catch {
    /* directory not readable */
  }
  return codexRolloutSegment(low, { CODEX_HOME: home });
}

/** Generates a valid RFC 9562 UUIDv7 embedding `nowMs` so Codex's date-folder lookup finds it in O(1). */
export function uuidv7(nowMs = Date.now()): string {
  const bytes = randomBytes(16);
  const ms = BigInt(nowMs);
  bytes[0] = Number((ms >> 40n) & 0xffn);
  bytes[1] = Number((ms >> 32n) & 0xffn);
  bytes[2] = Number((ms >> 24n) & 0xffn);
  bytes[3] = Number((ms >> 16n) & 0xffn);
  bytes[4] = Number((ms >> 8n) & 0xffn);
  bytes[5] = Number(ms & 0xffn);
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const h = bytes.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Local timestamp + `sessions/YYYY/MM/DD` directory matching Codex's own rollout naming convention. */
function branchRolloutPath(home: string, threadId: string, branchId: string, nowMs: number): string {
  const d = new Date(nowMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  const yyyy = String(d.getFullYear());
  const mm = pad(d.getMonth() + 1);
  const dd = pad(d.getDate());
  const ts = `${yyyy}-${mm}-${dd}T${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
  return path.join(home, 'sessions', yyyy, mm, dd, `rollout-${ts}-${threadId}_${branchId}.jsonl`);
}

async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      await fs.promises.rename(from, to);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (i + 1 >= REPLACE_TRIES || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) {
        await fs.promises.rm(from, { force: true }).catch(() => undefined);
        throw e;
      }
      await sleep(REPLACE_PAUSE_MS);
    }
  }
}

/** Atomic write via sibling temp file + rename with retries for transient Windows EPERM/EBUSY/EACCES locks. */
export async function replaceFileAtomic(file: string, data: Buffer | string): Promise<void> {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.qed-cut-${randomUUID().slice(0, 8)}`;
  try {
    await fs.promises.writeFile(tmp, data);
  } catch (e) {
    await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
    throw e;
  }
  await renameWithRetry(tmp, file);
}

/** Atomic file replacement by streaming from `srcFile` into a sibling temp file + rename with retries (Ж2). */
async function replaceFileFromCopyAtomic(targetFile: string, srcFile: string): Promise<void> {
  await fs.promises.mkdir(path.dirname(targetFile), { recursive: true });
  const tmp = `${targetFile}.qed-cut-${randomUUID().slice(0, 8)}`;
  try {
    await fs.promises.copyFile(srcFile, tmp);
  } catch (e) {
    await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
    throw e;
  }
  await renameWithRetry(tmp, targetFile);
}

/** Streams `[0, maxBytes)` of `srcFile` (optionally skipping its first line) into open file descriptor `outFd` (Ж2). */
function appendFilePrefixSync(outFd: number, srcFile: string, maxBytes: number, skipFirstLine: boolean, chunkBytes = READ_CHUNK_BYTES): boolean {
  const inFd = fs.openSync(srcFile, 'r');
  let endsWithNl = false;
  let wroteAny = false;
  try {
    const stat = fs.fstatSync(inFd);
    const limit = Number.isFinite(maxBytes) ? Math.min(stat.size, Math.max(0, Math.floor(maxBytes))) : stat.size;
    if (limit <= 0) return true;
    const buf = Buffer.allocUnsafe(Math.min(Math.max(1024, chunkBytes), limit));
    let pos = 0;
    let skipping = skipFirstLine;
    while (pos < limit) {
      const toRead = Math.min(buf.length, limit - pos);
      const n = fs.readSync(inFd, buf, 0, toRead, pos);
      if (n <= 0) break;
      pos += n;
      let start = 0;
      if (skipping) {
        const nl = buf.subarray(0, n).indexOf(0x0a);
        if (nl < 0) continue;
        skipping = false;
        start = nl + 1;
        if (start >= n) continue;
      }
      const slice = buf.subarray(start, n);
      let written = 0;
      while (written < slice.length) {
        written += fs.writeSync(outFd, slice, written, slice.length - written);
      }
      wroteAny = true;
      endsWithNl = slice[slice.length - 1] === 0x0a;
    }
  } finally {
    fs.closeSync(inFd);
  }
  return !wroteAny || endsWithNl;
}

// ---------- Rollout chain parsing ----------------------------------------------------------------------------------

export interface HistoryBase {
  thread_id: string;
  end_ordinal_exclusive?: number;
  end_byte_offset?: number;
}

export interface RolloutSegment {
  file: string;
  key: string;
  /** byte limit read from this segment (Infinity for active leaf) */
  limitBytes: number;
  /** exclusive ordinal limit from child's `history_base` (Infinity for active leaf) */
  limitOrdinal: number;
  metaPayload: Obj;
  historyBase: HistoryBase | null;
}

export interface RolloutLine {
  seg: number;
  lineIdx: number;
  startByte: number;
  /** byte offset immediately after this line (including trailing `\n` when present) */
  endByte: number;
  ordinal: number | null;
  type: string;
  payloadType: string;
  role: string;
  /** `payload.id` (e.g. `msg_…`, `ws_…`, `fc_…`, `ctc_…`) */
  id: string;
  /** `payload.call_id` (for tool calls and outputs) */
  callId: string;
  /** `payload.name` (e.g. `exec`, `apply_patch`, `request_user_input`) */
  name: string;
  /** `payload.turn_id` */
  turnId: string;
  /** `payload.item.type` on `event_msg: item_completed` */
  itemType: string;
  /** `payload.item.id` on `event_msg: item_completed` */
  itemId: string;
  /** assistant text on `event_msg: item_completed` (`AgentMessage`) for synthetic `task_complete` */
  agentText?: string;
  /** developer message text on `response_item: message` (`role === 'developer'`) for V6 per-prompt filtering */
  devText?: string;
  /** `payload.num_turns` on `event_msg: thread_rolled_back` (legacy rollouts, V11) */
  rollbackTurns?: number;
  /** true for legacy `event_msg: user_message` */
  legacyUser?: boolean;
  /** text on legacy `event_msg: user_message` or `response_item: message` (`role === 'user'`) for fallback history (ВР2) */
  legacyUserText?: string;
  /** text on `response_item: message` (`role === 'assistant'`) for legacy fallback history (ВР2) */
  legacyAssistantText?: string;
  /** raw arguments/input on `response_item: function_call|custom_tool_call|local_shell_call` for legacy fallback (ВР2) */
  legacyCallInput?: unknown;
  /** raw output string on `response_item: *_output` for legacy fallback (ВР2) */
  legacyCallOutput?: string;
  /** raw FileChange payload on `event_msg: item_completed` (`FileChange`) for legacy fallback file undo */
  rawFileChange?: Obj;
  /** raw item payload on `event_msg: item_completed` for legacy fallback chat synchronization (V1) */
  rawCompletedItem?: Obj;
  /** record timestamp (ms) when parsed */
  timestampMs?: number;
}

export interface RolloutChain {
  segments: RolloutSegment[];
  /** flattened chronological live records across `[seg_0, ..., seg_k]` (child `session_meta` & rolled-back legacy turns omitted) */
  lines: RolloutLine[];
  paginated: boolean;
  activeFile: string;
  /** exact byte size of `activeFile` when `loadRolloutChain` read it (used by K6 to detect concurrent writes) */
  activeSize: number;
  activeMeta: Obj;
}

function extractAgentText(item: Obj): string | undefined {
  if (typeof item.text === 'string' && item.text.trim()) return item.text;
  if (Array.isArray(item.content)) {
    const parts = item.content
      .map((c) => obj(c))
      .map((c) => str(c.text))
      .filter(Boolean);
    if (parts.length) return parts.join('\n');
  }
  return undefined;
}

function parseHistoryBase(metaPayload: Obj): HistoryBase | null {
  const hb = obj(metaPayload.history_base);
  const tid = str(hb.thread_id);
  if (!tid) return null;
  const ord = num(hb.end_ordinal_exclusive);
  const off = num(hb.end_byte_offset);
  return {
    thread_id: tid,
    ...(ord !== null ? { end_ordinal_exclusive: ord } : {}),
    ...(off !== null ? { end_byte_offset: off } : {}),
  };
}

/**
 * Streams a single rollout file in `chunkBytes` (default 4 MiB) chunks without ever allocating a whole-file Buffer
 * (Ж2 — safe for rollouts >512 MiB). Preserves exact `startByte`/`endByte` offsets and stops at `limitBytes`/`limitOrdinal`.
 */
function parseSegmentFile(
  file: string,
  segIdx: number,
  limitBytes: number,
  limitOrdinal: number,
  chunkBytes = READ_CHUNK_BYTES,
): { lines: RolloutLine[]; metaPayload: Obj; fileSize: number } {
  const out: RolloutLine[] = [];
  let metaPayload: Obj = {};
  let lineIdx = 0;
  let stopped = false;

  const parseOneLine = (lineBuf: Buffer, startByte: number, endByte: number): void => {
    const raw = lineBuf.toString('utf8').replace(/\r$/, '').trim();
    if (!raw.startsWith('{')) return;
    let rec: Obj;
    try {
      rec = obj(JSON.parse(raw));
    } catch {
      return;
    }
    const ordinal = num(rec.ordinal);
    if (Number.isFinite(limitOrdinal) && ordinal !== null && ordinal >= limitOrdinal) {
      stopped = true;
      return;
    }
    const type = str(rec.type);
    const p = obj(rec.payload);
    if (type === 'session_meta' && Object.keys(metaPayload).length === 0) metaPayload = p;
    const payloadType = str(p.type);
    const role = str(p.role);
    const item = payloadType === 'item_completed' ? obj(p.item) : {};
    const itemType = str(item.type);
    const itemId = str(item.id);
    const legacyUser = type === 'event_msg' && payloadType === 'user_message';
    const legacyUserText = legacyUser
      ? str(p.message) || extractAgentText(p)
      : type === 'response_item' && payloadType === 'message' && role === 'user'
        ? extractAgentText(p)
        : undefined;
    const legacyAssistantText = type === 'response_item' && payloadType === 'message' && role === 'assistant' ? extractAgentText(p) : undefined;
    const legacyCallInput =
      type === 'response_item' && CALL_OPEN_TYPES.has(payloadType)
        ? p.arguments !== undefined
          ? p.arguments
          : p.input !== undefined
            ? p.input
            : p.action !== undefined
              ? p.action
              : undefined
        : undefined;
    const legacyCallOutput = type === 'response_item' && CALL_CLOSE_TYPES.has(payloadType) && typeof p.output === 'string' ? p.output : undefined;
    const line: RolloutLine = {
      seg: segIdx,
      lineIdx: lineIdx++,
      startByte,
      endByte,
      ordinal,
      type,
      payloadType,
      role,
      id: str(p.id),
      callId: str(p.call_id),
      name: str(p.name),
      turnId: str(p.turn_id),
      itemType,
      itemId,
      ...(itemType === 'AgentMessage' ? { agentText: extractAgentText(item) } : {}),
      ...(type === 'response_item' && payloadType === 'message' && role === 'developer' ? { devText: extractAgentText(p) } : {}),
      ...(type === 'event_msg' && payloadType === 'thread_rolled_back' && num(p.num_turns) !== null ? { rollbackTurns: num(p.num_turns)! } : {}),
      ...(legacyUser ? { legacyUser: true } : {}),
      ...(legacyUserText ? { legacyUserText } : {}),
      ...(legacyAssistantText ? { legacyAssistantText } : {}),
      ...(legacyCallInput !== undefined ? { legacyCallInput } : {}),
      ...(legacyCallOutput !== undefined ? { legacyCallOutput } : {}),
      ...(itemType === 'FileChange' ? { rawFileChange: item } : {}),
      ...(type === 'event_msg' && payloadType === 'item_completed' && itemType ? { rawCompletedItem: item } : {}),
      ...(typeof rec.timestamp === 'string' && Number.isFinite(Date.parse(rec.timestamp)) ? { timestampMs: Date.parse(rec.timestamp) } : {}),
    };
    out.push(line);
  };

  const fd = fs.openSync(file, 'r');
  try {
    const fileSize = fs.fstatSync(fd).size;
    const maxBytes = Number.isFinite(limitBytes) ? Math.min(fileSize, Math.max(0, Math.floor(limitBytes))) : fileSize;
    if (maxBytes <= 0) return { lines: out, metaPayload, fileSize };

    const chunkLen = Math.min(Math.max(16, Math.floor(chunkBytes)), maxBytes);
    const chunkBuf = Buffer.allocUnsafe(chunkLen);
    let carry: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let pos = 0;

    while (pos < maxBytes && !stopped) {
      const toRead = Math.min(chunkLen, maxBytes - pos);
      const n = fs.readSync(fd, chunkBuf, 0, toRead, pos);
      if (n <= 0) break;
      const view = chunkBuf.subarray(0, n);
      const bufBase = pos - carry.length;
      const combined = carry.length > 0 ? Buffer.concat([carry, view]) : view;
      pos += n;

      let s = 0;
      while (s < combined.length) {
        const nl = combined.indexOf(0x0a, s);
        if (nl < 0) break;
        parseOneLine(combined.subarray(s, nl), bufBase + s, bufBase + nl + 1);
        s = nl + 1;
        if (stopped) break;
      }
      carry = !stopped && s < combined.length ? Buffer.from(combined.subarray(s)) : Buffer.alloc(0);
    }

    if (!stopped && carry.length > 0) {
      parseOneLine(carry, pos - carry.length, pos);
    }
    return { lines: out, metaPayload, fileSize };
  } finally {
    fs.closeSync(fd);
  }
}

/** Drops the last `n` turns from `liveLines` for a legacy `event_msg: thread_rolled_back` record (V11). */
function applyLegacyRollback(liveLines: RolloutLine[], n: number): void {
  if (!Number.isInteger(n) || n <= 0) return;
  const starts: number[] = [];
  for (let i = 0; i < liveLines.length; i++) {
    const l = liveLines[i];
    if (l.type === 'event_msg' && l.payloadType === 'task_started') starts.push(i);
  }
  if (!starts.length) {
    for (let i = 0; i < liveLines.length; i++) {
      const l = liveLines[i];
      if (l.legacyUser || (l.type === 'event_msg' && l.payloadType === 'item_completed' && l.itemType === 'UserMessage')) {
        let start = i;
        if (start > 0 && liveLines[start - 1].type === 'response_item' && liveLines[start - 1].payloadType === 'message' && liveLines[start - 1].role === 'user') {
          start--;
        }
        starts.push(start);
      }
    }
  }
  if (!starts.length) return;
  const cutAt = n >= starts.length ? starts[0] : starts[starts.length - n];
  liveLines.length = cutAt;
}

/**
 * Loads the active rollout file and walks its `history_base` chain back to the root, returning the exact chronological
 * live records currently in the conversation.
 */
export function loadRolloutChain(activeFile: string, home: string, chunkBytes = READ_CHUNK_BYTES): RolloutChain {
  const cleanActive = stripWinExtended(activeFile);
  const visited = new Set<string>();
  const rawSegs: Array<{ seg: RolloutSegment; lines: RolloutLine[]; size: number }> = [];

  let curFile: string | null = cleanActive;
  let limitBytes = Infinity;
  let limitOrdinal = Infinity;

  for (let depth = 0; curFile && depth < MAX_CHAIN_DEPTH; depth++) {
    const resolved = path.resolve(curFile);
    const normKey = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (visited.has(normKey)) break;
    visited.add(normKey);

    const { lines, metaPayload, fileSize } = parseSegmentFile(resolved, 0, limitBytes, limitOrdinal, chunkBytes);
    const historyBase = parseHistoryBase(metaPayload);
    const key = rolloutKeyOf(resolved) ?? str(metaPayload.id).toLowerCase();
    rawSegs.push({
      seg: { file: resolved, key, limitBytes, limitOrdinal, metaPayload, historyBase },
      lines,
      size: fileSize,
    });

    if (!historyBase) break;
    const parentFile = findParentRollout(home, resolved, historyBase.thread_id);
    if (!parentFile) break;
    curFile = parentFile;
    limitBytes = historyBase.end_byte_offset ?? Infinity;
    limitOrdinal = historyBase.end_ordinal_exclusive ?? Infinity;
  }

  const activeSize = rawSegs[0]?.size ?? 0;
  rawSegs.reverse();
  const segments: RolloutSegment[] = [];
  const allLines: RolloutLine[] = [];
  for (let s = 0; s < rawSegs.length; s++) {
    segments.push(rawSegs[s].seg);
    for (const line of rawSegs[s].lines) {
      // Child branch files start with their own `session_meta` marker; omit it from the linearized event stream.
      if (s > 0 && line.type === 'session_meta') continue;
      if (line.type === 'event_msg' && line.payloadType === 'thread_rolled_back') {
        if (line.rollbackTurns) applyLegacyRollback(allLines, line.rollbackTurns);
        continue;
      }
      allLines.push({ ...line, seg: s });
    }
  }

  const activeMeta = segments.at(-1)?.metaPayload ?? {};
  const hasOrdinals = allLines.some((l) => l.ordinal !== null);
  const paginated = str(activeMeta.history_mode) === 'paginated' && hasOrdinals;
  return { segments, lines: allLines, paginated, activeFile: path.resolve(cleanActive), activeSize, activeMeta };
}

// ---------- Cut planning -------------------------------------------------------------------------------------------

export interface RolloutCutTarget {
  mode: 'before-turn' | 'before-user' | 'through-item';
  turnId?: string;
  itemId?: string;
}

export interface RolloutCutPlan {
  /** true when reverting to an empty conversation (nothing before the first turn) */
  toEmpty: boolean;
  /** true when nothing comes after the cut point (nothing to remove) */
  isNoop: boolean;
  /** index in `chain.lines` of the last line kept (-1 when `toEmpty`) */
  cutIdx: number;
  /** turn id owning the cut point (when mid-turn or closing a turn) */
  turnId: string | null;
  /** true when the cut stops inside a turn that has no `task_complete`/`turn_aborted` yet */
  needsTaskComplete: boolean;
  /** true when an open tool call in the current turn could not be closed before turn end / compaction (K1, КР7) */
  unclosedCall: boolean;
  /** specific reason when `unclosedCall` is true (`steer-open-call` when a parallel call was still running before a steer) */
  unclosedReason?: 'steer-open-call' | 'open-call';
  lastAgentMessage: string | null;
  /** all item ids (and request_user_input call_ids) kept at or before `cutIdx` */
  keptItemIds: Set<string>;
  /** all item ids (and request_user_input call_ids) dropped strictly after `cutIdx` */
  droppedItemIds: Set<string>;
  /** FileChange items dropped strictly after `cutIdx` (used as fallback when `thread/items/list` is unavailable) */
  droppedRolloutChanges: (cwd: string) => FileChange[];
}

function collectKnownIds(lines: readonly RolloutLine[]): Set<string> {
  const s = new Set<string>();
  for (const l of lines) {
    if (l.itemId) s.add(l.itemId);
    if (l.id) s.add(l.id);
    if (l.callId) s.add(l.callId);
  }
  return s;
}

/** Maps a chat row id (`<rawId>:<n>` for multi-file FileChange, `<rawId>:text` for review output) back to its rollout id. */
export function resolveRawItemId(itemId: string, knownIds: ReadonlySet<string>): string {
  if (knownIds.has(itemId)) return itemId;
  const m = /^(.+):(?:\d+|text)$/.exec(itemId);
  if (m && knownIds.has(m[1])) return m[1];
  return itemId;
}

function isCallOpen(l: RolloutLine): boolean {
  return l.type === 'response_item' && CALL_OPEN_TYPES.has(l.payloadType) && !!l.callId;
}

function isCallClose(l: RolloutLine): boolean {
  return l.type === 'response_item' && CALL_CLOSE_TYPES.has(l.payloadType) && !!l.callId;
}

function isTurnBoundary(l: RolloutLine): boolean {
  return (
    l.type === 'compacted' ||
    (l.type === 'event_msg' && (l.payloadType === 'task_started' || l.payloadType === 'task_complete' || l.payloadType === 'turn_aborted'))
  );
}

/**
 * Tracks unmatched tool `call_id`s in the CURRENT turn through index `upto` (K1): resets at every turn boundary
 * (`task_started`, `task_complete`, `turn_aborted`) and at `compacted` so an unclosed call from an earlier interrupted
 * turn can never leak into a later turn's rewind.
 */
function openCallsThrough(lines: readonly RolloutLine[], upto: number, fromIdx = 0): Set<string> {
  const open = new Set<string>();
  const start = Math.max(0, fromIdx);
  for (let i = start; i <= upto && i < lines.length; i++) {
    const l = lines[i];
    if (isTurnBoundary(l)) {
      open.clear();
      continue;
    }
    if (isCallOpen(l)) open.add(l.callId);
    else if (isCallClose(l)) open.delete(l.callId);
  }
  return open;
}

function turnOfLine(lines: readonly RolloutLine[], idx: number): string | null {
  for (let i = idx; i >= 0; i--) {
    if (lines[i].turnId) return lines[i].turnId;
  }
  const buckets = collectTurnBuckets(lines);
  for (let b = buckets.length - 1; b >= 0; b--) {
    if (buckets[b].startIdx <= idx) return buckets[b].id;
  }
  return null;
}

function turnStartIndex(lines: readonly RolloutLine[], turnId: string): number {
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.type === 'event_msg' && l.payloadType === 'task_started' && l.turnId === turnId) return i;
  }
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].turnId === turnId) return i;
  }
  const bucket = collectTurnBuckets(lines).find((b) => b.id === turnId);
  return bucket ? bucket.startIdx : -1;
}

function isTurnClose(l: RolloutLine, turnId: string): boolean {
  return l.type === 'event_msg' && (l.payloadType === 'task_complete' || l.payloadType === 'turn_aborted') && (!l.turnId || l.turnId === turnId);
}

function isMetadataLine(l: RolloutLine): boolean {
  return l.type === 'token_usage_record' || (l.type === 'event_msg' && (l.payloadType === 'token_count' || l.payloadType === 'thread_settings_applied'));
}

function extractRolloutFileChanges(lines: readonly RolloutLine[], afterIdx: number, cwd: string): FileChange[] {
  const out: FileChange[] = [];
  for (let i = afterIdx + 1; i < lines.length; i++) {
    const raw = lines[i].rawFileChange;
    if (!raw || raw.status !== 'completed') continue;
    const id = str(raw.id);
    const changes = raw.changes;
    if (Array.isArray(changes)) {
      for (const c of changes) {
        const co = obj(c);
        if (!str(co.path)) continue;
        const kind = typeof co.kind === 'object' && co.kind !== null ? str(obj(co.kind).type) : str(co.kind);
        if (kind !== 'add' && kind !== 'delete' && kind !== 'update') continue;
        const move = kind === 'update' && typeof co.kind === 'object' && co.kind !== null && str(obj(co.kind).move_path) ? path.resolve(cwd, str(obj(co.kind).move_path)) : null;
        out.push({ item: id, path: path.resolve(cwd, str(co.path)), kind, diff: str(co.diff), move });
      }
    } else if (changes && typeof changes === 'object') {
      // Raw rollout `FileChange.changes` is a map `{ [absPath]: { type: 'add'|'delete'|'update', content|unified_diff, move_path } }`
      for (const [filePath, entry] of Object.entries(obj(changes))) {
        const co = obj(entry);
        const kind = str(co.type);
        if (kind !== 'add' && kind !== 'delete' && kind !== 'update') continue;
        const diff = kind === 'update' ? str(co.unified_diff || co.diff) : str(co.content || co.diff);
        const move = kind === 'update' && str(co.move_path) ? path.resolve(cwd, str(co.move_path)) : null;
        out.push({ item: id, path: path.resolve(cwd, filePath), kind, diff, move });
      }
    }
  }
  return out;
}

function buildPlan(
  chain: RolloutChain,
  cutIdx: number,
  turnId: string | null,
  toEmpty: boolean,
  unclosedCall = false,
  unclosedReason?: 'steer-open-call' | 'open-call',
): RolloutCutPlan {
  const { lines } = chain;
  const keptItemIds = new Set<string>();
  const droppedItemIds = new Set<string>();
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const target = i <= cutIdx ? keptItemIds : droppedItemIds;
    if (l.itemId) target.add(l.itemId);
    if (l.type === 'response_item' && l.callId && l.name === 'request_user_input') target.add(l.callId);
    if (l.legacyUser) target.add(l.id || `legacy-u-${l.seg}-${l.lineIdx}`);
    if (l.legacyAssistantText) target.add(l.id || `legacy-a-${l.seg}-${l.lineIdx}`);
  }

  let needsTaskComplete = false;
  let lastAgentMessage: string | null = null;
  if (!toEmpty && cutIdx >= 0 && turnId) {
    const start = turnStartIndex(lines, turnId);
    const hasExplicitStart = start >= 0 && lines[start].type === 'event_msg' && lines[start].payloadType === 'task_started';
    let closed = !hasExplicitStart;
    for (let i = Math.max(0, start); i <= cutIdx; i++) {
      const l = lines[i];
      if (isTurnClose(l, turnId)) closed = true;
      const msg = l.itemType === 'AgentMessage' ? l.agentText : l.legacyAssistantText;
      if (msg && (!l.turnId || l.turnId === turnId)) lastAgentMessage = msg;
    }
    needsTaskComplete = !closed;
  }

  const isNoop = !toEmpty && !unclosedCall && cutIdx === lines.length - 1 && !needsTaskComplete;
  return {
    toEmpty,
    isNoop,
    cutIdx,
    turnId,
    needsTaskComplete,
    unclosedCall,
    ...(unclosedCall ? { unclosedReason: unclosedReason ?? 'open-call' } : {}),
    lastAgentMessage,
    keptItemIds,
    droppedItemIds,
    droppedRolloutChanges: (cwd: string) => extractRolloutFileChanges(lines, cutIdx, cwd),
  };
}

/**
 * True when `chain` contains significant records strictly after `afterIdx` and before the next turn's `task_started`
 * (or EOF) — catches post-`task_complete` `compacted`, `developer`, tool calls, and messages (V7, ВР3).
 */
export function hasSignificantTailInTurn(chain: RolloutChain, turnId: string, afterIdx: number): boolean {
  const { lines } = chain;
  for (let i = afterIdx + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l.type === 'event_msg' && l.payloadType === 'task_started' && (!l.turnId || l.turnId !== turnId)) break;
    if (l.type === 'compacted') return true;
    if (l.type === 'event_msg' && l.payloadType === 'item_completed' && CONVERSATION_ITEMS.has(l.itemType)) return true;
    if (
      l.type === 'response_item' &&
      (CALL_OPEN_TYPES.has(l.payloadType) ||
        CALL_CLOSE_TYPES.has(l.payloadType) ||
        (l.payloadType === 'message' && (l.role === 'assistant' || l.role === 'user' || l.role === 'developer')))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * True when a per-prompt QED developer hook record sits immediately before `turnId`'s `task_started` (skipping
 * metadata / `turn_context`). `thread/revert` leaves such injections behind, so `session.ts` routes through `rolloutcut` (ВР4).
 */
export function hasPerPromptDeveloperBeforeTurn(chain: RolloutChain, turnId: string): boolean {
  const { lines } = chain;
  const start = turnStartIndex(lines, turnId);
  if (start <= 0) return false;
  let prev = start - 1;
  while (prev >= 0 && (isMetadataLine(lines[prev]) || lines[prev].type === 'turn_context')) prev--;
  return prev >= 0 && isPerPromptQedDeveloper(lines[prev]);
}

/**
 * Computes the exact line boundary in `chain` for `target` without losing paired `response_item`s or leaving any
 * unmatched `function_call` / `custom_tool_call` / `local_shell_call` open. Returns `null` when `target` is absent.
 */
export function planRolloutCut(chain: RolloutChain, target: RolloutCutTarget): RolloutCutPlan | null {
  const { lines } = chain;
  if (!lines.length) return null;
  const known = collectKnownIds(lines);
  const rawId = target.itemId ? resolveRawItemId(target.itemId, known) : '';

  if (target.mode === 'before-turn') {
    if (!target.turnId) return null;
    const start = turnStartIndex(lines, target.turnId);
    if (start < 0) return null;
    // If nothing before `start` except `session_meta` (and optional pre-turn settings/initial messages before turn 1), empty conversation!
    const hasEarlierTurn = lines.slice(0, start).some((l) => l.type === 'event_msg' && (l.payloadType === 'task_started' || l.payloadType === 'item_completed' || l.legacyUser));
    if (!hasEarlierTurn) return buildPlan(chain, -1, null, true);
    let cutBefore = start;
    // Drop at most ONE immediately preceding per-prompt QED hook developer note injected right before `turn/start` (V6),
    // never touching persistent restyle/profile/system developer messages or crossing into the previous turn.
    let prev = cutBefore - 1;
    while (prev > 0 && (isMetadataLine(lines[prev]) || lines[prev].type === 'turn_context')) prev--;
    if (prev >= 0 && isPerPromptQedDeveloper(lines[prev])) cutBefore = prev;
    const cutIdx = cutBefore - 1;
    const prevTurn = turnOfLine(lines, cutIdx);
    return buildPlan(chain, cutIdx, prevTurn, false);
  }

  if (target.mode === 'before-user') {
    if (!rawId) return null;
    let uIdx = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      const l = lines[i];
      if (l.type === 'event_msg' && l.payloadType === 'item_completed' && l.itemType === 'UserMessage' && l.itemId === rawId) {
        uIdx = i;
        break;
      }
      if (l.legacyUser && (l.id === rawId || `legacy-u-${l.seg}-${l.lineIdx}` === rawId)) {
        uIdx = i;
        break;
      }
    }
    if (uIdx < 0) return null;
    const effTurn = target.turnId || lines[uIdx].turnId || turnOfLine(lines, uIdx);
    const tStart = effTurn ? turnStartIndex(lines, effTurn) : -1;
    const turnFloor = Math.max(0, tStart);
    // Check whether any conversation item appeared earlier inside the same turn -> if not, cut before the whole turn.
    let hasEarlierInTurn = false;
    if (tStart >= 0) {
      for (let i = tStart; i < uIdx; i++) {
        const l = lines[i];
        if (
          (l.type === 'event_msg' && l.payloadType === 'item_completed' && CONVERSATION_ITEMS.has(l.itemType)) ||
          (l.type === 'response_item' && l.name === 'request_user_input') ||
          l.legacyUser ||
          !!l.legacyAssistantText
        ) {
          hasEarlierInTurn = true;
          break;
        }
      }
    }
    if (!hasEarlierInTurn && effTurn) return planRolloutCut(chain, { mode: 'before-turn', turnId: effTurn });

    // Steer user message mid-turn: drop the paired `response_item` (`role=user`) right before it and AT MOST ONE
    // immediately preceding per-prompt QED developer hook note (V6 — never stripping system/restyle/profile instructions).
    let cutBefore = uIdx;
    for (let j = cutBefore - 1; j >= turnFloor; j--) {
      const l = lines[j];
      if (isMetadataLine(l)) continue;
      if (l.type === 'response_item' && l.payloadType === 'message' && l.role === 'user') {
        cutBefore = j;
      }
      break;
    }
    if (cutBefore > turnFloor) {
      let prev = cutBefore - 1;
      while (prev > turnFloor && (isMetadataLine(lines[prev]) || lines[prev].type === 'turn_context')) prev--;
      if (prev >= turnFloor && isPerPromptQedDeveloper(lines[prev])) cutBefore = prev;
    }

    const cutIdx = cutBefore - 1;
    // Safety (K1, КР7): if a parallel tool call opened earlier in this turn is still open right before this steer
    // message, NEVER walk `cutIdx` backward over already-completed visible items / FileChanges — refuse cleanly!
    const open = openCallsThrough(lines, cutIdx, turnFloor);
    if (open.size > 0 || cutIdx < turnFloor) {
      return buildPlan(chain, Math.max(turnFloor, cutIdx), effTurn, false, true, 'steer-open-call');
    }
    return buildPlan(chain, cutIdx, effTurn, false);
  }

  // mode === 'through-item'
  if (!rawId) return null;
  let targetIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].type === 'event_msg' && lines[i].payloadType === 'item_completed' && lines[i].itemId === rawId) {
      targetIdx = i;
      break;
    }
  }
  if (targetIdx < 0) {
    for (let i = lines.length - 1; i >= 0; i--) {
      const l = lines[i];
      if (
        (l.type === 'response_item' && (l.id === rawId || l.callId === rawId)) ||
        (l.legacyAssistantText && `legacy-a-${l.seg}-${l.lineIdx}` === rawId) ||
        (isCallOpen(l) && `legacy-c-${l.seg}-${l.lineIdx}` === rawId)
      ) {
        targetIdx = i;
        break;
      }
    }
  }
  if (targetIdx < 0) return null;

  const effTurn = target.turnId || lines[targetIdx].turnId || turnOfLine(lines, targetIdx);
  const tStart = effTurn ? turnStartIndex(lines, effTurn) : -1;
  const turnFloor = Math.max(0, tStart);
  let cutIdx = targetIdx;

  // For AgentMessage / WebSearch / Plan / Reasoning, Codex emits `event_msg item_completed` right BEFORE the matching
  // `response_item` with the same `id` — include that `response_item` so the model remembers its own item.
  const targetLine = lines[targetIdx];
  if (targetLine.type === 'event_msg' && targetLine.payloadType === 'item_completed' && PAIRED_RESPONSE_ITEMS.has(targetLine.itemType)) {
    for (let j = targetIdx + 1; j < lines.length; j++) {
      const n = lines[j];
      if (n.type === 'response_item' && n.id === rawId) {
        cutIdx = j;
        break;
      }
      if (isTurnBoundary(n) || (n.type === 'event_msg' && n.payloadType === 'item_completed')) {
        break;
      }
    }
  }

  // Responses API invariant (K1): close every tool call opened in the CURRENT turn at or before `cutIdx` without ever
  // crossing into `compacted` or a turn boundary (`task_started` / `task_complete` / `turn_aborted`).
  const open = openCallsThrough(lines, cutIdx, turnFloor);
  while (open.size > 0 && cutIdx + 1 < lines.length) {
    const next = lines[cutIdx + 1];
    if (isTurnBoundary(next)) break;
    cutIdx++;
    if (isCallOpen(next)) open.add(next.callId);
    else if (isCallClose(next)) open.delete(next.callId);
  }
  if (open.size > 0) return buildPlan(chain, cutIdx, effTurn, false, true, 'open-call');

  // ВР8: for every closed call kept in `[turnFloor..cutIdx]` whose `item_completed` has NOT yet appeared, scan past
  // intervening metadata (`token_count`, `turn_context`, `world_state`, `reasoning`, etc.) within the current turn so
  // its `FileChange`/`CommandExecution` `item_completed` is included in `keptItemIds` (avoiding disk-vs-API drift!).
  const openIdByCall = new Map<string, string>();
  const pendingCompleted = new Set<string>();
  const completedSeen = new Set<string>();
  for (let i = turnFloor; i <= cutIdx && i < lines.length; i++) {
    const l = lines[i];
    if (isTurnBoundary(l)) {
      openIdByCall.clear();
      pendingCompleted.clear();
      completedSeen.clear();
      continue;
    }
    if (isCallOpen(l) && l.id) openIdByCall.set(l.callId, l.id);
    if (isCallClose(l)) {
      if (!completedSeen.has(l.callId)) pendingCompleted.add(l.callId);
      const pid = openIdByCall.get(l.callId);
      if (pid && !completedSeen.has(pid)) pendingCompleted.add(pid);
    }
    if (l.type === 'event_msg' && l.payloadType === 'item_completed' && l.itemId) {
      completedSeen.add(l.itemId);
      pendingCompleted.delete(l.itemId);
    }
  }
  if (pendingCompleted.size > 0) {
    for (let j = cutIdx + 1; j < lines.length && pendingCompleted.size > 0; j++) {
      const next = lines[j];
      if (isTurnBoundary(next)) break;
      if (isCallOpen(next) || isCallClose(next)) break;
      if (next.type === 'response_item' && next.payloadType === 'message' && (next.role === 'user' || next.role === 'assistant')) break;
      if (next.type === 'event_msg' && next.payloadType === 'item_completed') {
        if (next.itemId && pendingCompleted.has(next.itemId)) {
          pendingCompleted.delete(next.itemId);
          cutIdx = j;
          continue;
        }
        if (CONVERSATION_ITEMS.has(next.itemType)) break;
      }
    }
  }

  return buildPlan(chain, cutIdx, effTurn, false);
}

// ---------- Applying the cut on disk -------------------------------------------------------------------------------

export type RolloutCutState = 'original_restored' | 'cut_active' | 'unknown';

/** Typed error carrying the verified rollout cut state when `applyRolloutCut` fails after touching disk (КР2). */
export class RolloutCutStateError extends Error {
  constructor(
    message: string,
    readonly cutState: RolloutCutState,
  ) {
    super(message);
  }
}

export interface AppliedRolloutCut {
  /** Path to the newly created branch rollout file (paginated mode), or null (legacy in-place mode) */
  branchPath: string | null;
  /** Path to the backup copy of the original rollout file (legacy in-place mode), or null (paginated mode keeps parent untouched) */
  backupPath: string | null;
  /** Reverts disk and SQLite state back to exactly what it was before `applyRolloutCut`. */
  restore(): Promise<void>;
}

function clearThreadHistoryProjection(home: string, keys: readonly string[]): void {
  const histDb = findCodexDb(home, 'thread_history');
  if (!histDb || !keys.length) return;
  let db: DatabaseSync | null = null;
  let inTx = false;
  try {
    db = new DatabaseSync(histDb);
    db.exec('PRAGMA busy_timeout = 5000');
    // Atomic transaction (K8): never leave projection tables partially cleared on error.
    db.exec('BEGIN IMMEDIATE');
    inTx = true;
    const delItems = db.prepare('DELETE FROM thread_items WHERE thread_id = ?');
    const delTurns = db.prepare('DELETE FROM thread_turns WHERE thread_id = ?');
    const delState = db.prepare('DELETE FROM thread_history_projection_state WHERE thread_id = ?');
    for (const key of keys) {
      delItems.run(key);
      delTurns.run(key);
      delState.run(key);
    }
    db.exec('COMMIT');
    inTx = false;
  } catch (e) {
    if (db && inTx) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* ignore rollback failure */
      }
    }
    throw e;
  } finally {
    db?.close();
  }
}

/**
 * Persists `plan` for `threadId`:
 * - On paginated threads (`chain.paginated`), requires an exact matching `state_*.sqlite` row (V9, K7), writes a new
 *   immutable branch rollout file with `history_base` (identical to Codex's own `thread/revert`), and conditionally
 *   updates `threads.rollout_path` (preserving `NULL` `updated_at_ms` on rollback).
 * - On legacy threads (`!chain.paginated`), backs up the original file under `<codexHome>/qed-rewound/<tid>/`,
 *   atomically replaces the rollout file, and clears stale rows in `thread_history_*.sqlite` inside a transaction (K8).
 */
export async function applyRolloutCut(home: string, threadId: string, chain: RolloutChain, plan: RolloutCutPlan, nowMs = Date.now()): Promise<AppliedRolloutCut> {
  if (plan.unclosedCall) {
    throw new Error(
      plan.unclosedReason === 'steer-open-call'
        ? 'перед этим сообщением ещё выполнялся параллельный вызов инструмента → выбери точку до или после него'
        : 'это место нельзя безопасно откатить: незавершённый вызов инструмента в этом ходе',
    );
  }
  // Guard (K6): verify the active rollout file has not grown since planning (e.g. a turn started from the terminal).
  let currentSize: number;
  try {
    currentSize = (await fs.promises.stat(chain.activeFile)).size;
  } catch (e) {
    throw new Error(`файл разговора Codex недоступен: ${(e as Error).message}`);
  }
  if (currentSize !== chain.activeSize) {
    throw new Error('разговор Codex изменился на диске во время отката — повтори откат');
  }

  const stateDbPath = findCodexDb(home, 'state');

  if (chain.paginated) {
    // V9: never silently downgrade a paginated thread to legacy in-place rewriting when SQLite state is missing.
    if (!stateDbPath) {
      throw new Error('база потоков Codex (state_*.sqlite) не найдена — откат отменён');
    }
    let prevRow: { id?: unknown; rollout_path?: unknown; updated_at?: unknown; updated_at_ms?: unknown } | undefined;
    {
      const db = new DatabaseSync(stateDbPath, { readOnly: true });
      try {
        db.exec('PRAGMA busy_timeout = 5000');
        prevRow = (db.prepare('SELECT id, rollout_path, updated_at, updated_at_ms FROM threads WHERE id = ?').get(threadId) ??
          db.prepare('SELECT id, rollout_path, updated_at, updated_at_ms FROM threads WHERE id = ?').get(threadId.toLowerCase())) as typeof prevRow;
      } finally {
        db.close();
      }
    }
    if (typeof prevRow?.rollout_path !== 'string' || !prevRow.rollout_path || typeof prevRow.id !== 'string') {
      throw new Error('поток Codex не найден в базе state_*.sqlite — откат отменён');
    }
    // K7: refuse stale plans when SQLite already moved to another branch.
    if (!sameFsPath(prevRow.rollout_path, chain.activeFile)) {
      throw new Error('разговор Codex уже перешёл на другую ветку — повтори откат');
    }

    const rowId = prevRow.id;
    const prevPath = prevRow.rollout_path;
    const prevUpd = typeof prevRow.updated_at === 'number' ? prevRow.updated_at : null;
    const prevUpdMs = typeof prevRow.updated_at_ms === 'number' ? prevRow.updated_at_ms : null;

    const branchId = uuidv7(nowMs);
    const branchPath = branchRolloutPath(home, threadId, branchId, nowMs);
    const nowIso = new Date(nowMs).toISOString();
    const outLines: string[] = [];

    if (plan.toEmpty) {
      const baseMeta: Obj = { ...chain.activeMeta };
      delete baseMeta.history_base;
      outLines.push(JSON.stringify({ timestamp: nowIso, ordinal: 0, type: 'session_meta', payload: baseMeta }));
    } else {
      const cutLine = chain.lines[plan.cutIdx];
      const seg = chain.segments[cutLine.seg];
      const endOrdExcl = (cutLine.ordinal ?? plan.cutIdx) + 1;
      const baseMeta: Obj = {
        ...(Object.keys(seg.metaPayload).length ? seg.metaPayload : chain.activeMeta),
        history_base: {
          thread_id: seg.key,
          end_ordinal_exclusive: endOrdExcl,
          end_byte_offset: cutLine.endByte,
        },
      };
      outLines.push(JSON.stringify({ timestamp: nowIso, ordinal: endOrdExcl, type: 'session_meta', payload: baseMeta }));
      if (plan.needsTaskComplete && plan.turnId) {
        outLines.push(
          JSON.stringify({
            timestamp: nowIso,
            ordinal: endOrdExcl + 1,
            type: 'event_msg',
            payload: {
              type: 'task_complete',
              turn_id: plan.turnId,
              last_agent_message: plan.lastAgentMessage,
            },
          }),
        );
      }
    }

    await replaceFileAtomic(branchPath, `${outLines.join('\n')}\n`);

    const sec = Math.floor(nowMs / 1000);
    try {
      const db = new DatabaseSync(stateDbPath);
      try {
        db.exec('PRAGMA busy_timeout = 5000');
        // K7: conditional CAS update so a stale plan can never overwrite a concurrent branch change.
        const res = db
          .prepare('UPDATE threads SET rollout_path = ?, updated_at = ?, updated_at_ms = ? WHERE id = ? AND rollout_path = ?')
          .run(branchPath, sec, nowMs, rowId, prevPath);
        if (Number(res.changes) !== 1) {
          throw new Error('разговор Codex изменился в базе во время отката — повтори откат');
        }
      } finally {
        db.close();
      }
    } catch (e) {
      await fs.promises.rm(branchPath, { force: true }).catch(() => undefined);
      throw e;
    }

    return {
      branchPath,
      backupPath: null,
      async restore() {
        const db = new DatabaseSync(stateDbPath);
        let restoredRows = 0;
        try {
          db.exec('PRAGMA busy_timeout = 5000');
          // K7 + preserve NULL `updated_at_ms`: restore only if SQLite still points to our branch.
          const res = db
            .prepare('UPDATE threads SET rollout_path = ?, updated_at = ?, updated_at_ms = ? WHERE id = ? AND rollout_path = ?')
            .run(prevPath, prevUpd ?? sec, prevUpdMs, rowId, branchPath);
          restoredRows = Number(res.changes);
        } finally {
          db.close();
        }
        if (restoredRows !== 1) {
          throw new Error('разговор Codex уже изменился в базе — исходная ветка не перезаписана');
        }
        await fs.promises.rm(branchPath, { force: true });
      },
    };
  }

  // Legacy thread: streaming atomic in-place cut with backup outside `sessions/` (Ж2 — O(chunkSize) RAM).
  const backupDir = path.join(home, CODEX_REWOUND_DIR, threadId);
  await fs.promises.mkdir(backupDir, { recursive: true });
  const backupPath = path.join(backupDir, `${new Date(nowMs).toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 6)}.jsonl`);
  await fs.promises.copyFile(chain.activeFile, backupPath, fs.constants.COPYFILE_EXCL);
  if ((await fs.promises.stat(backupPath)).size !== chain.activeSize) {
    await fs.promises.rm(backupPath, { force: true }).catch(() => undefined);
    throw new Error('разговор Codex изменился на диске во время отката — повтори откат');
  }

  const tmp = `${chain.activeFile}.qed-cut-${randomUUID().slice(0, 8)}`;
  const key = rolloutKeyOf(chain.activeFile);
  let activeFileReplaced = false;
  try {
    await fs.promises.mkdir(path.dirname(chain.activeFile), { recursive: true });
    const outFd = fs.openSync(tmp, 'w');
    try {
      if (plan.toEmpty) {
        const baseMeta: Obj = { ...chain.activeMeta };
        delete baseMeta.history_base;
        fs.writeSync(outFd, `${JSON.stringify({ timestamp: new Date(nowMs).toISOString(), type: 'session_meta', payload: baseMeta })}\n`);
      } else {
        const cutLine = chain.lines[plan.cutIdx];
        for (let s = 0; s <= cutLine.seg; s++) {
          const seg = chain.segments[s];
          const maxByte = s === cutLine.seg ? cutLine.endByte : seg.limitBytes;
          const endsWithNl = appendFilePrefixSync(outFd, seg.file, maxByte, s > 0);
          if (!endsWithNl) fs.writeSync(outFd, '\n');
        }
        if (plan.needsTaskComplete && plan.turnId) {
          fs.writeSync(
            outFd,
            `${JSON.stringify({
              timestamp: new Date(nowMs).toISOString(),
              type: 'event_msg',
              payload: { type: 'task_complete', turn_id: plan.turnId, last_agent_message: plan.lastAgentMessage },
            })}\n`,
          );
        }
      }
    } finally {
      fs.closeSync(outFd);
    }
    await renameWithRetry(tmp, chain.activeFile);
    activeFileReplaced = true;
    if (key) clearThreadHistoryProjection(home, [key, threadId]);
  } catch (e) {
    await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
    if (!activeFileReplaced) {
      await fs.promises.rm(backupPath, { force: true }).catch(() => undefined);
      throw e;
    }
    // K8, КР2: keep backup intact if restoring original bytes fails, and signal `cutState: 'unknown'` so callers
    // never roll working files back while the rollout on disk stayed cut!
    try {
      await replaceFileFromCopyAtomic(chain.activeFile, backupPath);
      if (key) {
        try {
          clearThreadHistoryProjection(home, [key, threadId]);
        } catch {
          /* original file restored; projection clear failed too */
        }
      }
    } catch (restoreErr) {
      throw new RolloutCutStateError(
        `${(e as Error).message}; исходный файл не удалось вернуть (${(restoreErr as Error).message}); резервная копия сохранена: ${backupPath}`,
        'unknown',
      );
    }
    await fs.promises.rm(backupPath, { force: true }).catch(() => undefined);
    throw e;
  }

  return {
    branchPath: null,
    backupPath,
    async restore() {
      await replaceFileFromCopyAtomic(chain.activeFile, backupPath);
      try {
        if (key) clearThreadHistoryProjection(home, [key, threadId]);
      } finally {
        // Original bytes are confirmed back on disk; remove backup only after restore succeeded.
        await fs.promises.rm(backupPath, { force: true }).catch(() => undefined);
      }
    },
  };
}

function camelItemType(t: string): string {
  return t ? `${t[0].toLowerCase()}${t.slice(1)}` : '';
}

function normalizeRolloutItemForChat(raw: Obj, cwd: string): Obj {
  const type = camelItemType(str(raw.type));
  const out: Obj = { ...raw, type };
  if (type === 'agentMessage' && typeof out.text !== 'string') {
    const t = extractAgentText(raw);
    if (t !== undefined) out.text = t;
  }
  if (type === 'fileChange' && raw.changes && !Array.isArray(raw.changes) && typeof raw.changes === 'object') {
    const arr: Obj[] = [];
    for (const [filePath, entry] of Object.entries(obj(raw.changes))) {
      const co = obj(entry);
      const kindType = str(co.type);
      if (kindType !== 'add' && kindType !== 'delete' && kindType !== 'update') continue;
      arr.push({
        path: path.resolve(cwd, filePath),
        kind: { type: kindType, ...(str(co.move_path) ? { move_path: str(co.move_path) } : { move_path: null }) },
        diff: kindType === 'update' ? str(co.unified_diff || co.diff) : str(co.content || co.diff),
      });
    }
    out.changes = arr;
  }
  return out;
}

function parseLegacyCallArgs(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw ?? {};
  const trimmed = raw.trim();
  if (!trimmed) return {};
  try {
    return JSON.parse(trimmed);
  } catch {
    return trimmed;
  }
}

function legacyShellCommand(name: string, payloadType: string, raw: unknown): string | null {
  const isShell =
    payloadType === 'local_shell_call' ||
    name === 'exec' ||
    name === 'shell' ||
    name === 'shell_command' ||
    name === 'exec_command';
  if (!isShell) return null;
  const parsed = parseLegacyCallArgs(raw);
  if (typeof parsed === 'string') return parsed;
  const o = obj(parsed);
  if (typeof o.cmd === 'string') return o.cmd;
  if (typeof o.command === 'string') return o.command;
  if (Array.isArray(o.command)) return o.command.map((x) => String(x)).join(' ');
  return '';
}

interface RolloutTurnBucket {
  id: string;
  explicit: boolean;
  startIdx: number;
  lines: RolloutLine[];
  hasCompleted: boolean;
  status: string;
  startedAt: number | null;
  completedAt: number | null;
}

/**
 * Single source of truth for turn boundaries across both `rolloutToHistory()` and `turnStartIndex()` / `turnOfLine()`
 * (ВР2): supports modern `task_started` turns AND classic legacy rollouts without `task_started` (`legacy-turn-N`).
 */
function collectTurnBuckets(lines: readonly RolloutLine[]): RolloutTurnBucket[] {
  const buckets: RolloutTurnBucket[] = [];
  const byId = new Map<string, RolloutTurnBucket>();
  let cur: RolloutTurnBucket | null = null;

  const openBucket = (id: string, explicit: boolean, startIdx: number, tsMs?: number): RolloutTurnBucket => {
    let b = byId.get(id);
    if (!b) {
      b = {
        id,
        explicit,
        startIdx,
        lines: [],
        hasCompleted: false,
        status: 'completed',
        startedAt: tsMs ? Math.floor(tsMs / 1000) : null,
        completedAt: null,
      };
      byId.set(id, b);
      buckets.push(b);
    }
    return b;
  };

  for (let idx = 0; idx < lines.length; idx++) {
    const l = lines[idx];
    if (l.type === 'event_msg' && l.payloadType === 'task_started') {
      const id = l.turnId || `legacy-turn-${buckets.length + 1}`;
      cur = openBucket(id, true, idx, l.timestampMs);
      continue;
    }
    if (l.type === 'event_msg' && (l.payloadType === 'task_complete' || l.payloadType === 'turn_aborted')) {
      const tid = l.turnId || cur?.id;
      if (tid) {
        const b = openBucket(tid, true, idx, l.timestampMs);
        b.status = l.payloadType === 'turn_aborted' ? 'interrupted' : 'completed';
        if (l.timestampMs) b.completedAt = Math.floor(l.timestampMs / 1000);
        cur = b;
      }
      continue;
    }
    const isPairedRespUser =
      l.type === 'response_item' &&
      l.payloadType === 'message' &&
      l.role === 'user' &&
      !!l.legacyUserText &&
      idx + 1 < lines.length &&
      !!lines[idx + 1].legacyUser;
    if (isPairedRespUser && (!cur || (!cur.explicit && cur.lines.length > 0))) {
      cur = openBucket(l.turnId || `legacy-turn-${buckets.length + 1}`, false, idx, l.timestampMs);
    } else if (l.legacyUser && (!cur || (!cur.explicit && cur.lines.some((x) => x.legacyUser || x.legacyAssistantText || isCallOpen(x) || x.rawCompletedItem)))) {
      cur = openBucket(l.turnId || `legacy-turn-${buckets.length + 1}`, false, idx, l.timestampMs);
    } else if (!cur && (l.rawCompletedItem || l.legacyAssistantText || isCallOpen(l) || l.legacyUserText)) {
      cur = openBucket(l.turnId || `legacy-turn-${buckets.length + 1}`, false, idx, l.timestampMs);
    }
    const target = l.turnId && byId.has(l.turnId) ? byId.get(l.turnId)! : cur;
    if (!target) continue;
    target.lines.push(l);
    if (l.rawCompletedItem) target.hasCompleted = true;
  }
  return buckets;
}

/**
 * Reconstructs `CodexHistory` from a parsed `RolloutChain` (used when `thread/items/list` is unsupported on legacy
 * threads so both opening and rewinding legacy threads stay in sync, V1 + ВР2).
 * Supports both modern `item_completed` records and classic legacy `event_msg.user_message` + `response_item` records.
 */
export function rolloutToHistory(chain: RolloutChain, cwd: string): CodexHistory {
  const buckets = collectTurnBuckets(chain.lines);

  const turns: CodexHistory['turns'] = [];
  const items: CodexHistory['items'] = [];

  for (const b of buckets) {
    turns.push({ id: b.id, status: b.status, error: null, startedAt: b.startedAt, completedAt: b.completedAt });
    if (b.hasCompleted) {
      for (const l of b.lines) {
        if (!l.rawCompletedItem) continue;
        items.push({ turnId: b.id, item: normalizeRolloutItemForChat(l.rawCompletedItem, cwd) });
      }
      continue;
    }

    // Classic legacy turn (no `item_completed`): synthesize items from `user_message` + `response_item` records (ВР2).
    const outputs = new Map<string, string>();
    for (const l of b.lines) {
      if (isCallClose(l) && l.callId && l.legacyCallOutput !== undefined) outputs.set(l.callId, l.legacyCallOutput);
    }
    const hasLegacyUserEvent = b.lines.some((l) => l.legacyUser && l.legacyUserText);
    for (const l of b.lines) {
      if (l.legacyUser && l.legacyUserText) {
        items.push({
          turnId: b.id,
          item: {
            id: l.id || `legacy-u-${l.seg}-${l.lineIdx}`,
            type: 'userMessage',
            content: [{ type: 'text', text: l.legacyUserText }],
          },
        });
        continue;
      }
      if (!hasLegacyUserEvent && l.type === 'response_item' && l.payloadType === 'message' && l.role === 'user' && l.legacyUserText) {
        items.push({
          turnId: b.id,
          item: {
            id: l.id || `legacy-u-${l.seg}-${l.lineIdx}`,
            type: 'userMessage',
            content: [{ type: 'text', text: l.legacyUserText }],
          },
        });
        continue;
      }
      if (l.legacyAssistantText) {
        items.push({
          turnId: b.id,
          item: {
            id: l.id || `legacy-a-${l.seg}-${l.lineIdx}`,
            type: 'agentMessage',
            text: l.legacyAssistantText,
          },
        });
        continue;
      }
      if (isCallOpen(l)) {
        const id = l.callId || l.id || `legacy-c-${l.seg}-${l.lineIdx}`;
        const out = l.callId ? (outputs.get(l.callId) ?? '') : '';
        const cmd = legacyShellCommand(l.name, l.payloadType, l.legacyCallInput);
        if (cmd !== null) {
          items.push({
            turnId: b.id,
            item: {
              id,
              type: 'commandExecution',
              command: cmd,
              status: 'completed',
              ...(out ? { aggregatedOutput: out } : {}),
            },
          });
        } else {
          items.push({
            turnId: b.id,
            item: {
              id,
              type: 'dynamicToolCall',
              tool: l.name || 'tool',
              arguments: parseLegacyCallArgs(l.legacyCallInput),
              status: 'completed',
              ...(out ? { contentItems: [{ type: 'inputText', text: out }] } : {}),
            },
          });
        }
        continue;
      }
      if (l.type === 'compacted' || (l.type === 'event_msg' && l.payloadType === 'context_compacted')) {
        items.push({
          turnId: b.id,
          item: {
            id: `legacy-compact-${l.seg}-${l.lineIdx}`,
            type: 'contextCompaction',
          },
        });
      }
    }
  }
  return { turns, items };
}
