/**
 * Settings and validation for optional chunked voice dictation (T-359, D-2026-12-23-T356).
 * Pure, browser-safe module shared by `src/server/voice` and `ui/` — no Node built-ins, no regex lookbehind (Safari 16).
 */

/** Default chunk duration proposed when chunked dictation is enabled (seconds). */
export const DEFAULT_VOICE_CHUNK_SECONDS = 10;
/** Allowed integer range of chunk duration for the first rollout (seconds). */
export const VOICE_CHUNK_MIN_SECONDS = 5;
export const VOICE_CHUNK_MAX_SECONDS = 60;
/** Maximum number of distinct chunks (and upstream Codex chunk requests) active at the same time. */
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

/** Machine-readable refusal codes for chunked transcription (`?chunk=1`). */
export type VoiceChunkErrorCode =
  | 'chunk_disabled'
  | 'chunk_engine_changed'
  | 'chunk_target_changed'
  | 'chunk_proxy_error'
  | 'chunk_rate_limited';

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
