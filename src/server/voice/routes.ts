/**
 * HTTP of the voice input (T-105, SPEC §«HTTP/WS API» «Голосовой ввод»): `GET|PATCH /api/voice`, `POST /api/voice/check`,
 * `GET /api/voice/models`, `POST /api/voice/transcribe`; `GET /api/voice?warm=1` also opens the way to the recognition
 * (T-195). No project needed: the key and the model belong to the person.
 * Devices may dictate. The HTTP device gate reserves changes and network checks for the PC.
 */
import {
  ROUTES,
  VOICE_ARCHIVE_BASE_RE,
  VOICE_CHUNK_TARGET_RE,
  VOICE_ID_RE,
  parseVoiceArchiveChunkList,
  type VoiceCheckRequest,
  type VoiceUpdate,
} from '../../shared/api.js';
import { HttpError } from '../app.js';
import { AsrError } from './asr-bridge.js';
import type { Upload } from './asr-install.js';
import { VoiceRefusal, type VoiceService } from './service.js';

export interface VoiceRequest {
  client?: string;
  upload?: Upload;
  method: string;
  path: string;
  /** the JSON body of PATCH / POST ({} when empty); the bytes of the recording for `transcribe` */
  body?: unknown;
  /** Content-Type of the request (the recording's kind) */
  type?: string;
  /** `?id=` of `transcribe`: the board's name of the recording (T-166) */
  id?: string | null;
  /** `GET /api/voice?warm=1`: the microphone is pressed — the way to the recognition is opened meanwhile (T-195) */
  warm?: boolean;
  /** `?chunk=1`: early chunk of a chunked dictation (T-359) */
  chunk?: boolean;
  /** `?fallback=1`: one-time automatic whole-recording fallback after an empty speech chunk (T-388) */
  fallback?: boolean;
  /** `?target=` fingerprint confirming engine, account and route match the dictation start (T-359) */
  target?: string | null;
  /** `?chunks=` comma-separated ascending chunk indices for `POST /api/voice/archive/save` (T-421) */
  chunks?: string | null;
}

/** true — one of these routes (http.ts reads the body and calls `voiceRoute`). */
export function isVoicePath(p: string): boolean {
  return p === ROUTES.voice || p.startsWith(`${ROUTES.voice}/`);
}

const asObject = (v: unknown): Record<string, unknown> => {
  if (v == null) return {};
  if (typeof v !== 'object' || Array.isArray(v)) throw new HttpError(400, { error: 'тело должно быть JSON-объектом' });
  return v as Record<string, unknown>;
};

export async function voiceRoute(voice: VoiceService, r: VoiceRequest): Promise<{ status: number; body: unknown }> {
  try {
    return await route(voice, r);
  } catch (e) {
    if (e instanceof AsrError) throw new HttpError(e.status, { error: e.message });
    if (e instanceof VoiceRefusal) throw new HttpError(e.status, { error: e.message, ...e.extra });
    if (r.path.startsWith(ROUTES.voiceLocal) && !(e instanceof HttpError)) throw new HttpError(503, { error: 'Ошибка локальной диктовки → проверь доступ к диску и повтори' });
    throw e;
  }
}

async function route(voice: VoiceService, { method, path: p, body, type, id, warm, chunk, fallback, target, chunks, client = 'pc', upload }: VoiceRequest): Promise<{ status: number; body: unknown }> {
  if (p === ROUTES.voice) {
    if (method === 'GET') {
      if (warm) void voice.warm();
      return { status: 200, body: voice.status() };
    }
    if (method === 'PATCH') return { status: 200, body: voice.update(asObject(body) as VoiceUpdate) };
    throw new HttpError(405, { error: 'только GET или PATCH' });
  }
  if (p === ROUTES.voiceCheck) {
    if (method !== 'POST') throw new HttpError(405, { error: 'только POST' });
    return { status: 200, body: await voice.check(asObject(body) as VoiceCheckRequest) };
  }
  if (p === ROUTES.voiceModels) {
    if (method !== 'GET') throw new HttpError(405, { error: 'только GET' });
    return { status: 200, body: await voice.models() };
  }
  if (p === ROUTES.voiceChunkEvent) {
    if (method !== 'POST') throw new HttpError(405, { error: 'только POST' });
    voice.logChunkEvent(asObject(body));
    return { status: 200, body: { ok: true } };
  }
  if (p === ROUTES.voiceArchive) {
    if (method === 'GET') return { status: 200, body: voice.archiveInfo() };
    if (method === 'DELETE') return { status: 200, body: voice.clearArchive() };
    throw new HttpError(405, { error: 'только GET или DELETE' });
  }
  if (p === ROUTES.voiceArchiveSave) {
    if (method !== 'POST') throw new HttpError(405, { error: 'только POST' });
    if (!Buffer.isBuffer(body)) throw new HttpError(400, { error: 'тело — сама запись' });
    if (!id || !VOICE_ARCHIVE_BASE_RE.test(id)) throw new HttpError(400, { error: 'для сохранения записи нужен корректный id' });
    if (!target || !VOICE_CHUNK_TARGET_RE.test(target)) throw new HttpError(400, { error: 'для сохранения записи не указана цель распознавания' });
    const list = parseVoiceArchiveChunkList(chunks);
    if (!list) throw new HttpError(400, { error: 'для сохранения записи нужен список номеров частей' });
    return { status: 200, body: voice.saveChunkedArchive(client, body, id, target, list) };
  }
  if (p === ROUTES.voiceLocal) {
    if (method === 'GET') return { status: 200, body: await voice.local.settings() };
    if (method !== 'POST') throw new HttpError(405, { error: 'только GET или POST' });
    return { status: 200, body: await voice.local.settings(asObject(body)) };
  }
  if (p === ROUTES.voiceImport) {
    if (client !== 'pc' || !upload || method !== 'POST') throw new HttpError(403, { error: 'Добавляй модели на ПК с QED' });
    return { status: 200, body: await voice.local.settings(undefined, upload) };
  }
  if (p === ROUTES.voiceLocalCancel) {
    const key = asObject(body).id;
    if (method !== 'POST' || typeof key !== 'string' || !VOICE_ID_RE.test(key)) throw new HttpError(400, { error: 'Нужен номер записи' });
    voice.cancelLocal(client, key);
    return { status: 200, body: { ok: true } };
  }
  if (p === ROUTES.voiceTranscribe || p === ROUTES.voiceLocalTranscribe) {
    const local = p === ROUTES.voiceLocalTranscribe;
    if (method !== 'POST') throw new HttpError(405, { error: 'только POST' });
    if (!Buffer.isBuffer(body)) throw new HttpError(400, { error: 'тело — сама запись' });
    if (id != null && !VOICE_ID_RE.test(id)) throw new HttpError(400, { error: 'id записи: 8–64 латинских букв, цифр, «-» или «_»' });
    if (chunk && fallback) throw new HttpError(400, { error: 'нельзя одновременно передать режимы части и автоотката' });
    if (chunk || fallback) {
      if (!id) throw new HttpError(400, { error: fallback ? 'для автоотката записи нужен id' : 'для части записи нужен id' });
      if (!target || !VOICE_CHUNK_TARGET_RE.test(target)) {
        throw new HttpError(400, { error: fallback ? 'для автоотката записи не указана цель распознавания' : 'для части записи не указана цель распознавания' });
      }
      return { status: 200, body: await voice.transcribe(body, type, id, { target, ...(fallback ? { fallback: true } : {}) }, { client, local }) };
    }
    return { status: 200, body: await voice.transcribe(body, type, id, undefined, { client, local, target }) };
  }
  throw new HttpError(404, { error: `маршрут ${method} ${p} не найден` });
}
