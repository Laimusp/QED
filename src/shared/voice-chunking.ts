/**
 * Settings and validation for optional chunked voice dictation (T-359, D-2026-12-23-T356).
 * Pure, browser-safe module shared by `src/server/voice` and `ui/` — no Node built-ins, no regex lookbehind (Safari 16).
 */

/** Default chunk duration proposed when chunked dictation is enabled (seconds). */
export const DEFAULT_VOICE_CHUNK_SECONDS = 10;
/** Allowed integer range of chunk duration for the first rollout (seconds). */
export const VOICE_CHUNK_MIN_SECONDS = 5;
export const VOICE_CHUNK_MAX_SECONDS = 60;
/** Maximum number of distinct chunks (and upstream chunk requests) active at the same time. */
export const VOICE_CHUNK_MAX_INFLIGHT = 2;

/** Opaque target fingerprint passed as `?target=` on chunked transcription requests. */
export const VOICE_CHUNK_TARGET_RE = /^[a-f0-9]{16,64}$/;

/** Stored under `voice.chunking` in `~/.qed/settings.json` and returned in `VoiceStatus.chunking`. */
export interface VoiceChunking {
  enabled: boolean;
  seconds: number;
  pause_split: boolean;
}

/** Partial update accepted by `PATCH /api/voice` (`VoiceUpdate.chunking`). */
export interface VoiceChunkingUpdate {
  enabled?: boolean;
  seconds?: number;
  pause_split?: boolean;
}

/** Machine-readable refusal codes for chunked transcription (`?chunk=1` and `?fallback=1`). */
export const VOICE_CHUNK_ERROR_CODES = [
  'chunk_disabled',
  'chunk_engine_changed',
  'chunk_target_changed',
  'chunk_proxy_error',
  'chunk_rate_limited',
] as const;

export type VoiceChunkErrorCode = (typeof VOICE_CHUNK_ERROR_CODES)[number];

/** Diagnostic event kinds for chunked dictation written to server.log (T-388, T-411; no speech text or audio). */
export const VOICE_CHUNK_EVENT_KINDS = [
  'tail_skipped',
  'chunk_skipped',
  'empty_chunk',
  'auto_fallback_whole',
  'dictation_summary',
] as const;
export type VoiceChunkEventKind = (typeof VOICE_CHUNK_EVENT_KINDS)[number];

/** Why a final chunk tail was classified as non-speech and skipped (T-388). */
export const VOICE_TAIL_SKIP_REASONS = ['silence', 'noise', 'click'] as const;
export type VoiceTailSkipReason = (typeof VOICE_TAIL_SKIP_REASONS)[number];

/** Lifecycle outcome of a one-time automatic whole-recording fallback (T-388). */
export const VOICE_FALLBACK_OUTCOMES = ['started', 'ok', 'empty', 'error', 'refused', 'cancelled'] as const;
export type VoiceFallbackOutcome = (typeof VOICE_FALLBACK_OUTCOMES)[number];

/**
 * Privacy-safe chunking diagnostic payload for `POST /api/voice/chunk-event` (T-388).
 * Strictly closed enums and bounded numbers — no free-form text, speech transcript or audio bytes.
 */
export interface VoiceChunkLogEvent {
  kind: VoiceChunkEventKind;
  /** Zero-based chunk index (tail index for `tail_skipped`, triggering chunk index for `auto_fallback_whole`). */
  chunk_index: number;
  /** Duration of the chunk or skipped tail (ms). */
  duration_ms: number;
  /** Encoded WAV size of the chunk or skipped tail (bytes). */
  bytes?: number;
  /** Duration of the full recording for `auto_fallback_whole` (ms). */
  full_duration_ms?: number;
  /** Encoded WAV size of the full recording for `auto_fallback_whole` (bytes). */
  full_bytes?: number;
  /** Whether pause-based splitting was active. */
  pause_split?: boolean;
  /** Why a tail was skipped (`tail_skipped`). */
  reason?: VoiceTailSkipReason;
  /** Whether adaptive speech detection marked the empty chunk as possible speech (`empty_chunk`). */
  may_speak?: boolean;
  /** Fallback stage/result (`auto_fallback_whole`). */
  outcome?: VoiceFallbackOutcome;
  /** HTTP status returned on fallback error/refusal. */
  status?: number;
  /** Machine-readable chunk refusal code on fallback refusal. */
  code?: VoiceChunkErrorCode;
  /** Acoustic summary: total duration of 10 ms windows above speech threshold (ms). */
  active_ms?: number;
  /** Acoustic summary: longest contiguous run above speech threshold (ms). */
  max_run_ms?: number;
  /** Acoustic summary: maximum 10 ms window RMS level in the range (dBFS). */
  peak_db?: number;
  /** Acoustic summary: adaptive speech RMS threshold applied (dBFS). */
  threshold_db?: number;
  /** Summary metric (`dictation_summary`): number of chunks dispatched to upstream transcription (T-411). */
  chunks_sent?: number;
  /** Summary metric (`dictation_summary`): number of non-speech intermediate chunks skipped locally (T-411). */
  chunks_skipped?: number;
  /** Summary metric (`dictation_summary`): elapsed wait from stop press until dictation settled (ms; T-411). */
  wait_ms?: number;
  /** Summary metric (`dictation_summary`): whether the final non-speech tail was skipped locally (T-411). */
  tail_skipped?: boolean;
  /** Summary metric (`dictation_summary`): whether automatic whole-recording fallback ran (T-411). */
  fallback_used?: boolean;
}

export const DEFAULT_VOICE_CHUNKING: Readonly<VoiceChunking> = {
  enabled: false,
  seconds: DEFAULT_VOICE_CHUNK_SECONDS,
  pause_split: true,
};

export function isDefaultVoiceChunking(c: VoiceChunking): boolean {
  return c.enabled === false && c.seconds === DEFAULT_VOICE_CHUNK_SECONDS && c.pause_split === true;
}

export function isValidVoiceChunkSeconds(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value >= VOICE_CHUNK_MIN_SECONDS &&
    value <= VOICE_CHUNK_MAX_SECONDS
  );
}

/** Strict validation for numeric seconds value (no rounding, no coercion). */
export function validateVoiceChunkSeconds(
  raw: unknown,
): { ok: true; value: number } | { ok: false; error: string } {
  if (!isValidVoiceChunkSeconds(raw)) {
    return {
      ok: false,
      error: `длина части — целое число от ${VOICE_CHUNK_MIN_SECONDS} до ${VOICE_CHUNK_MAX_SECONDS} с`,
    };
  }
  return { ok: true, value: raw };
}

/** Strict validation for text entered in the UI field (no silent rounding of fractions or clamping). */
export function parseVoiceChunkSecondsInput(
  text: string,
): { ok: true; value: number } | { ok: false; error: string } {
  const trimmed = text.trim();
  if (!trimmed) {
    return {
      ok: false,
      error: `введи целое число от ${VOICE_CHUNK_MIN_SECONDS} до ${VOICE_CHUNK_MAX_SECONDS} с`,
    };
  }
  if (!/^\d+$/.test(trimmed)) {
    return {
      ok: false,
      error: `нужно целое число от ${VOICE_CHUNK_MIN_SECONDS} до ${VOICE_CHUNK_MAX_SECONDS} с, без дроби и лишних знаков`,
    };
  }
  const n = Number(trimmed);
  return validateVoiceChunkSeconds(n);
}

/**
 * Reads `voice.chunking` defensively from `settings.json`.
 * Missing, partial or corrupted values NEVER enable early transmission; valid `seconds` and `pause_split` preferences
 * are preserved even when `enabled` is false.
 */
export function normalizeVoiceChunking(raw: unknown): VoiceChunking {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_VOICE_CHUNKING };
  }
  const o = raw as { enabled?: unknown; seconds?: unknown; pause_split?: unknown };
  const validSeconds = isValidVoiceChunkSeconds(o.seconds);
  const validPause = typeof o.pause_split === 'boolean';
  const seconds = isValidVoiceChunkSeconds(o.seconds) ? o.seconds : DEFAULT_VOICE_CHUNK_SECONDS;
  const pause_split = typeof o.pause_split === 'boolean' ? o.pause_split : true;
  // Require all three valid fields on disk before early transmission is allowed (SPEC §«HTTP/WS API»).
  const enabled = o.enabled === true && validSeconds && validPause;
  return { enabled, seconds, pause_split };
}

/** Validates a partial `PATCH /api/voice` chunking update merged onto `current`. */
export function validateVoiceChunkingUpdate(
  raw: unknown,
  current: VoiceChunking,
): { ok: true; value: VoiceChunking } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'настройки распознавания по частям должны быть объектом' };
  }
  const o = raw as { enabled?: unknown; seconds?: unknown; pause_split?: unknown };
  let enabled = current.enabled;
  let seconds = current.seconds;
  let pause_split = current.pause_split;

  if (o.enabled !== undefined) {
    if (typeof o.enabled !== 'boolean') {
      return { ok: false, error: 'переключатель «Распознавать по частям» должен быть вкл или выкл' };
    }
    enabled = o.enabled;
  }
  if (o.seconds !== undefined) {
    const checked = validateVoiceChunkSeconds(o.seconds);
    if (!checked.ok) return checked;
    seconds = checked.value;
  }
  if (o.pause_split !== undefined) {
    if (typeof o.pause_split !== 'boolean') {
      return { ok: false, error: 'настройка «Разделять на паузах» должна быть вкл или выкл' };
    }
    pause_split = o.pause_split;
  }
  return { ok: true, value: { enabled, seconds, pause_split } };
}

/**
 * Derives a stable per-chunk request id matching `VOICE_ID_RE` (`[A-Za-z0-9_-]{8,64}`).
 * Every retry of chunk `index` reuses the exact same id.
 */
export function chunkIdOf(baseId: string, index: number): string {
  const safeIndex = Math.max(0, Math.floor(index));
  const suffix = `_c${String(safeIndex).padStart(3, '0')}`;
  const cleaned = baseId.replace(/[^A-Za-z0-9_-]/g, '');
  const maxBase = 64 - suffix.length;
  const trimmed = cleaned.length > maxBase ? cleaned.slice(0, maxBase) : cleaned;
  const base = trimmed.length >= 4 ? trimmed : `${trimmed}0000`.slice(0, 4);
  return `${base}${suffix}`;
}

/** Extracts zero-based chunk index from a `chunkIdOf()` id (`…_c000`), or null if absent. */
export function chunkIndexFromId(id: string | null | undefined): number | null {
  if (!id) return null;
  const m = /_c(\d{3,})$/.exec(id);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

/** Extracts the base dictation id before `_c000` from a `chunkIdOf()` id, or null if absent. */
export function chunkBaseFromId(id: string | null | undefined): string | null {
  if (!id) return null;
  const m = /^([A-Za-z0-9_-]{4,60})_c\d{3,}$/.exec(id);
  return m ? m[1] : null;
}

const MAX_DIAG_DURATION_MS = 600_000;
const MAX_DIAG_BYTES = 16 * 1024 * 1024;

function isIntIn(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

/** Validates and whitelists a `VoiceChunkLogEvent` payload, dropping any unknown fields. */
export function validateVoiceChunkLogEvent(
  raw: unknown,
): { ok: true; value: VoiceChunkLogEvent } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'событие распознавания по частям должно быть объектом' };
  }
  const o = raw as Record<string, unknown>;
  if (typeof o.kind !== 'string' || !(VOICE_CHUNK_EVENT_KINDS as readonly string[]).includes(o.kind)) {
    return { ok: false, error: 'неизвестный вид события распознавания по частям' };
  }
  if (!isIntIn(o.chunk_index, 0, 10_000)) {
    return { ok: false, error: 'номер части должен быть целым числом от 0 до 10000' };
  }
  if (!isIntIn(o.duration_ms, 0, MAX_DIAG_DURATION_MS)) {
    return { ok: false, error: 'длительность части вне допустимого диапазона' };
  }

  const out: VoiceChunkLogEvent = {
    kind: o.kind as VoiceChunkEventKind,
    chunk_index: o.chunk_index,
    duration_ms: o.duration_ms,
  };

  if (o.bytes !== undefined) {
    if (!isIntIn(o.bytes, 0, MAX_DIAG_BYTES)) return { ok: false, error: 'размер части вне допустимого диапазона' };
    out.bytes = o.bytes;
  }
  if (o.full_duration_ms !== undefined) {
    if (!isIntIn(o.full_duration_ms, 0, MAX_DIAG_DURATION_MS)) {
      return { ok: false, error: 'длительность всей записи вне допустимого диапазона' };
    }
    out.full_duration_ms = o.full_duration_ms;
  }
  if (o.full_bytes !== undefined) {
    if (!isIntIn(o.full_bytes, 0, MAX_DIAG_BYTES)) {
      return { ok: false, error: 'размер всей записи вне допустимого диапазона' };
    }
    out.full_bytes = o.full_bytes;
  }
  if (o.pause_split !== undefined) {
    if (typeof o.pause_split !== 'boolean') return { ok: false, error: 'признак пауз должен быть логическим' };
    out.pause_split = o.pause_split;
  }
  if (o.reason !== undefined) {
    if (typeof o.reason !== 'string' || !(VOICE_TAIL_SKIP_REASONS as readonly string[]).includes(o.reason)) {
      return { ok: false, error: 'неизвестная причина пропуска хвоста' };
    }
    out.reason = o.reason as VoiceTailSkipReason;
  }
  if (o.may_speak !== undefined) {
    if (typeof o.may_speak !== 'boolean') return { ok: false, error: 'признак речи должен быть логическим' };
    out.may_speak = o.may_speak;
  }
  if (o.outcome !== undefined) {
    if (typeof o.outcome !== 'string' || !(VOICE_FALLBACK_OUTCOMES as readonly string[]).includes(o.outcome)) {
      return { ok: false, error: 'неизвестный исход автоотката' };
    }
    out.outcome = o.outcome as VoiceFallbackOutcome;
  }
  if (o.status !== undefined) {
    if (!isIntIn(o.status, 0, 599)) return { ok: false, error: 'код ответа вне допустимого диапазона' };
    out.status = o.status;
  }
  if (o.code !== undefined) {
    if (typeof o.code !== 'string' || !(VOICE_CHUNK_ERROR_CODES as readonly string[]).includes(o.code)) {
      return { ok: false, error: 'неизвестный код отказа части' };
    }
    out.code = o.code as VoiceChunkErrorCode;
  }
  if (o.active_ms !== undefined) {
    if (!isIntIn(o.active_ms, 0, MAX_DIAG_DURATION_MS)) return { ok: false, error: 'активная длительность вне диапазона' };
    out.active_ms = o.active_ms;
  }
  if (o.max_run_ms !== undefined) {
    if (!isIntIn(o.max_run_ms, 0, MAX_DIAG_DURATION_MS)) return { ok: false, error: 'непрерывная длительность вне диапазона' };
    out.max_run_ms = o.max_run_ms;
  }
  if (o.peak_db !== undefined) {
    if (!isIntIn(o.peak_db, -120, 0)) return { ok: false, error: 'пиковый уровень вне диапазона' };
    out.peak_db = o.peak_db;
  }
  if (o.threshold_db !== undefined) {
    if (!isIntIn(o.threshold_db, -120, 0)) return { ok: false, error: 'пороговый уровень вне диапазона' };
    out.threshold_db = o.threshold_db;
  }
  if (o.chunks_sent !== undefined) {
    if (!isIntIn(o.chunks_sent, 0, 10_000)) return { ok: false, error: 'число отправленных частей вне диапазона' };
    out.chunks_sent = o.chunks_sent;
  }
  if (o.chunks_skipped !== undefined) {
    if (!isIntIn(o.chunks_skipped, 0, 10_000)) return { ok: false, error: 'число пропущенных частей вне диапазона' };
    out.chunks_skipped = o.chunks_skipped;
  }
  if (o.wait_ms !== undefined) {
    if (!isIntIn(o.wait_ms, 0, MAX_DIAG_DURATION_MS)) return { ok: false, error: 'время ожидания после остановки вне диапазона' };
    out.wait_ms = o.wait_ms;
  }
  if (o.tail_skipped !== undefined) {
    if (typeof o.tail_skipped !== 'boolean') return { ok: false, error: 'признак пропуска хвоста должен быть логическим' };
    out.tail_skipped = o.tail_skipped;
  }
  if (o.fallback_used !== undefined) {
    if (typeof o.fallback_used !== 'boolean') return { ok: false, error: 'признак автоотката должен быть логическим' };
    out.fallback_used = o.fallback_used;
  }

  return { ok: true, value: out };
}
