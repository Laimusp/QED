/**
 * The voice input's settings on the board's side (local on PC, OpenRouter, OpenAI-compatible services and experimental Codex): GET /api/voice
 * when a chat field or the settings window first needs them, PATCH on a change; the check (POST /api/voice/check) and the model list (GET /api/voice/models) are asked
 * by the settings rows themselves. The status lives in the store: the microphone of every chat field reads it.
 */
import type { VoiceArchiveInfo, VoiceCheckRequest, VoiceCheckResponse, VoiceStatus, VoiceUpdate } from '@shared/api';
import { ApiError, rest } from '../api';
import { getState, setState } from '../store';

let inflight: Promise<void> | null = null;
let revision = 0;

/** Reads the status once per call in flight; a server without the route (404) leaves it null — no microphone. */
export function loadVoice(): Promise<void> {
  inflight ??= fetchFreshVoiceStatus().then(() => {}).finally(() => (inflight = null));
  return inflight;
}

/** The status, read now if the board has none yet. */
export async function voiceStatus(): Promise<VoiceStatus | null> {
  if (!getState().voice) await loadVoice();
  return getState().voice;
}

/**
 * The microphone is pressed and Codex recognizes: the server opens its connection to chatgpt.com while the person speaks
 * when direct connections are enabled; the fresh status comes along. Not waited for, never throws.
 */
export function warmVoice(): void {
  void fetchFreshVoiceStatus(true);
}

/** The status read again now (the login of Codex may have come since the board read it). */
export async function freshVoiceStatus(): Promise<VoiceStatus | null> {
  await loadVoice();
  return getState().voice;
}

/**
 * Fetches fresh settings directly from the server (optionally warming Codex) without falling back to stale cache.
 * Used at recording start to confirm chunked early transmission (T-359).
 */
export async function fetchFreshVoiceStatus(warm = false): Promise<VoiceStatus | null> {
  try {
    // A delayed warm-up or settings read must never undo a newer selection.
    const request = ++revision;
    const v = await rest.voice(warm);
    if (request !== revision) return null;
    setState({ voice: v });
    return v;
  } catch {
    return null;
  }
}

/** The selected engine alone determines whether the microphone can record. An old server means OpenRouter. */
export function voiceReady(v: VoiceStatus): boolean {
  if (v.engine === 'local') return !!v.local?.model && !!v.voice_target;
  if (v.engine === 'openai') {
    if (!v.openai?.url || !v.openai.model) return false;
    try {
      const host = new URL(v.openai.url).hostname;
      return v.openai.has_key || !['api.openai.com', 'api.groq.com'].includes(host);
    } catch {
      return false;
    }
  }
  return v.engine === 'codex' ? v.codex?.login === 'ready' : (v.engine === undefined || v.engine === 'openrouter') && !!v.key;
}

/** Why the microphone may not record: «что не так → что сделать». */
export function notReadyWords(v: VoiceStatus): string {
  if (v.engine === 'local') return 'Выбери и проверь локальную модель в настройках голосового ввода';
  if (v.engine === 'openai') return 'Проверь адрес, модель и ключ сервиса в настройках голосового ввода';
  if (v.engine !== 'codex') return 'Голосовой ввод не настроен → вставь ключ OpenRouter в настройках';
  return v.codex?.login === 'api-key'
    ? 'Codex вошёл по ключу API, а распознаванию нужен вход ChatGPT → войди в Codex: Настройки → Второе мнение'
    : 'Codex не вошёл в ChatGPT → войди в Codex: Настройки → Второе мнение';
}

export async function loadVoiceModels(): Promise<void> {
  if (inflight) await inflight;
  const voice = await voiceStatus();
  if (!voice || (voice.engine && voice.engine !== 'openrouter')) return;
  try {
    setState({ voiceModels: await rest.voiceModels() });
  } catch (e) {
    setState({ voiceModels: { models: getState().voiceModels?.models ?? [], error: `Список моделей не прочитан: ${(e as Error).message}` } });
  }
}

/** Saves a change; '' — saved, otherwise why not (the server's words). */
export async function saveVoice(update: VoiceUpdate): Promise<string> {
  try {
    const voice = await rest.patchVoice(update);
    revision++;
    setState({ voice });
    return '';
  } catch (e) {
    return e instanceof ApiError && e.status === 404 ? 'Сервер старой версии не знает голосового ввода → перезапусти QED.' : (e as Error).message;
  }
}

/** The check of the way to OpenRouter (never a refusal for the network); a refusal of the form → its words as `error`. */
export async function checkVoice(req: VoiceCheckRequest): Promise<VoiceCheckResponse> {
  try {
    return await rest.checkVoice(req);
  } catch (e) {
    return { proxy: null, ok: false, latency_ms: null, error: (e as Error).message };
  }
}

/** Refreshes local voice archive disk stats and folder path, syncing store counts. */
export async function loadVoiceArchive(): Promise<VoiceArchiveInfo | null> {
  try {
    const info = await rest.voiceArchive();
    const cur = getState().voice;
    if (cur?.archive && (cur.archive.count !== info.count || cur.archive.bytes !== info.bytes)) {
      setState({ voice: { ...cur, archive: { ...cur.archive, count: info.count, bytes: info.bytes } } });
    }
    return info;
  } catch {
    return null;
  }
}

/** Clears all saved WAV files and manifest.jsonl in the local voice archive. */
export async function clearVoiceArchive(): Promise<{ ok: true; info: VoiceArchiveInfo } | { ok: false; error: string }> {
  try {
    const info = await rest.clearVoiceArchive();
    const cur = getState().voice;
    if (cur?.archive) {
      setState({ voice: { ...cur, archive: { ...cur.archive, count: info.count, bytes: info.bytes } } });
    }
    return { ok: true, info };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}
