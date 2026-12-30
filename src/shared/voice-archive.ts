/**
 * Settings, validation and display helpers for optional voice dictation archiving (T-421).
 * Pure, browser-safe module shared by `src/server/voice` and `ui/` — no Node built-ins, no regex lookbehind (Safari 16).
 */

/** Default maximum disk size of the local voice archive (MB). */
export const DEFAULT_VOICE_ARCHIVE_MAX_MB = 500;
/** Allowed integer range of the voice archive size limit (MB). */
export const VOICE_ARCHIVE_MIN_MB = 50;
export const VOICE_ARCHIVE_MAX_MB = 10_240;

/** Allowed base dictation id for chunked archive commit requests (`POST /api/voice/archive/save?id=…`). */
export const VOICE_ARCHIVE_BASE_RE = /^[A-Za-z0-9_-]{4,64}$/;

/** How the archived recording was transcribed. */
export const VOICE_ARCHIVE_MODES = ['whole', 'chunked', 'fallback'] as const;
export type VoiceArchiveMode = (typeof VOICE_ARCHIVE_MODES)[number];

/** Stored under `voice.archive` in `~/.qed/settings.json`. */
export interface VoiceArchiveSettings {
  enabled: boolean;
  max_mb: number;
}

/** Partial update accepted by `PATCH /api/voice` (`VoiceUpdate.archive`). */
export interface VoiceArchiveUpdate {
  enabled?: boolean;
  max_mb?: number;
}

/** Returned in `GET /api/voice` (`VoiceStatus.archive`): settings plus O(1) cached counts without PC paths. */
export interface VoiceArchiveStatus extends VoiceArchiveSettings {
  count: number;
  bytes: number;
}

/** Returned by `GET /api/voice/archive` and `DELETE /api/voice/archive` (PC or device with «Настройки»). */
export interface VoiceArchiveInfo {
  count: number;
  bytes: number;
  dir: string;
}

/** Returned by `POST /api/voice/archive/save` after committing a completed chunked dictation. */
export interface VoiceArchiveSaveResponse {
  saved: boolean;
  count?: number;
  bytes?: number;
}

/** One JSONL row written to `<archiveDir>/manifest.jsonl` (NeMo / GigaAM compatible). */
export interface VoiceArchiveEntry {
  audio_filepath: string;
  text: string;
  duration: number;
  engine: string;
  model: string;
  timestamp: string;
  mode: VoiceArchiveMode;
}

export const DEFAULT_VOICE_ARCHIVE: Readonly<VoiceArchiveSettings> = {
  enabled: false,
  max_mb: DEFAULT_VOICE_ARCHIVE_MAX_MB,
};

export function isDefaultVoiceArchive(a: VoiceArchiveSettings): boolean {
  return a.enabled === false && a.max_mb === DEFAULT_VOICE_ARCHIVE_MAX_MB;
}

export function isValidVoiceArchiveMaxMb(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value >= VOICE_ARCHIVE_MIN_MB &&
    value <= VOICE_ARCHIVE_MAX_MB
  );
}

/** Strict validation for numeric MB limit (no silent rounding or clamping). */
export function validateVoiceArchiveMaxMb(
  raw: unknown,
): { ok: true; value: number } | { ok: false; error: string } {
  if (!isValidVoiceArchiveMaxMb(raw)) {
    return {
      ok: false,
      error: `ограничение объёма — целое число от ${VOICE_ARCHIVE_MIN_MB} до ${VOICE_ARCHIVE_MAX_MB} МБ`,
    };
  }
  return { ok: true, value: raw };
}

/** Strict validation for text entered in the UI limit input. */
export function parseVoiceArchiveMaxMbInput(
  text: string,
): { ok: true; value: number } | { ok: false; error: string } {
  const trimmed = text.trim();
  if (!trimmed) {
    return {
      ok: false,
      error: `введи целое число от ${VOICE_ARCHIVE_MIN_MB} до ${VOICE_ARCHIVE_MAX_MB} МБ`,
    };
  }
  if (!/^\d+$/.test(trimmed)) {
    return {
      ok: false,
      error: `нужно целое число от ${VOICE_ARCHIVE_MIN_MB} до ${VOICE_ARCHIVE_MAX_MB} МБ, без дроби и лишних знаков`,
    };
  }
  return validateVoiceArchiveMaxMb(Number(trimmed));
}

/**
 * Reads `voice.archive` defensively from `settings.json`.
 * Missing, partial or corrupted values NEVER enable recording to disk; a valid `max_mb` preference is preserved when disabled.
 */
export function normalizeVoiceArchive(raw: unknown): VoiceArchiveSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_VOICE_ARCHIVE };
  }
  const o = raw as { enabled?: unknown; max_mb?: unknown };
  const validMax = isValidVoiceArchiveMaxMb(o.max_mb);
  const max_mb = isValidVoiceArchiveMaxMb(o.max_mb) ? o.max_mb : DEFAULT_VOICE_ARCHIVE_MAX_MB;
  const enabled = o.enabled === true && validMax;
  return { enabled, max_mb };
}

/** Validates a partial `PATCH /api/voice` archive update merged onto `current`. */
export function validateVoiceArchiveUpdate(
  raw: unknown,
  current: VoiceArchiveSettings,
): { ok: true; value: VoiceArchiveSettings } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'настройки архива записей должны быть объектом' };
  }
  const o = raw as { enabled?: unknown; max_mb?: unknown };
  let enabled = current.enabled;
  let max_mb = current.max_mb;

  if (o.enabled !== undefined) {
    if (typeof o.enabled !== 'boolean') {
      return { ok: false, error: 'переключатель «Сохранять записи диктовки» должен быть вкл или выкл' };
    }
    enabled = o.enabled;
  }
  if (o.max_mb !== undefined) {
    const checked = validateVoiceArchiveMaxMb(o.max_mb);
    if (!checked.ok) return checked;
    max_mb = checked.value;
  }
  return { ok: true, value: { enabled, max_mb } };
}

/** Parses and validates `?chunks=0,2,3` (unique non-negative integers in ascending order, 1..1000 items). */
export function parseVoiceArchiveChunkList(raw: string | null | undefined): number[] | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parts = trimmed.split(',');
  if (parts.length === 0 || parts.length > 1000) return null;
  const out: number[] = [];
  let prev = -1;
  for (const part of parts) {
    if (!/^\d{1,5}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isSafeInteger(n) || n > 10_000 || n <= prev) return null;
    prev = n;
    out.push(n);
  }
  return out;
}

/** Russian pluralized counter for saved voice archive items: «1 запись», «3 записи», «12 записей». */
export function formatVoiceArchiveCount(count: number): string {
  const n = Math.max(0, Math.floor(count));
  const mod100 = n % 100;
  const mod10 = n % 10;
  if (mod10 === 1 && mod100 !== 11) return `${n} запись`;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${n} записи`;
  return `${n} записей`;
}

/** Human-readable archive size in Russian units: «0 Б», «128 КБ», «4,8 МБ», «1,25 ГБ». */
export function formatVoiceArchiveBytes(bytes: number): string {
  const safe = Math.max(0, Math.round(bytes));
  if (safe < 1024) return `${safe} Б`;
  if (safe < 1024 * 1024) {
    const kb = safe / 1024;
    return `${kb < 10 ? kb.toFixed(1).replace('.', ',') : String(Math.round(kb))} КБ`;
  }
  if (safe < 1024 * 1024 * 1024) {
    return `${(safe / (1024 * 1024)).toFixed(1).replace('.', ',')} МБ`;
  }
  return `${(safe / (1024 * 1024 * 1024)).toFixed(2).replace('.', ',')} ГБ`;
}
