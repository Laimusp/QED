/** OpenAI-compatible speech-to-text. A custom address is the full endpoint, never a base guessed from a key. */
import { netRequest, type NetRequest } from '../providers/net.js';
import { isLoopbackHost } from './proxy.js';
import { CODEX_AUDIO, multipartFile } from './codex.js';

export interface OpenAiSpeech {
  url: string;
  model: string;
  key?: string;
}

export const DEFAULT_SPEECH_MODEL = 'whisper-1';

/** No URL credentials or query secrets in settings returned to the browser. Plain HTTP is for this PC only. */
export function speechUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2048 || /[\s\\?#]/.test(value.trim())) return null;
  try {
    const url = new URL(value.trim());
    if (url.username || url.password || !url.hostname || url.port === '0') return null;
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackHost(url.hostname))) return null;
    return url.href;
  } catch {
    return null;
  }
}

export function speechModel(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,199}$/.test(value);
}

export function speechKey(value: unknown): value is string {
  return typeof value === 'string' && /^[\x21-\x7e]{1,2048}$/.test(value);
}

/** Avoid an implicit cloud destination when a local configuration is absent or damaged. */
export function speechSettings(raw: Record<string, unknown>): OpenAiSpeech {
  const url = speechUrl(raw.url);
  const model = raw.model === undefined ? DEFAULT_SPEECH_MODEL : speechModel(raw.model) ? raw.model : '';
  return { url: url ?? '', model, ...(url && speechKey(raw.key) ? { key: raw.key } : {}) };
}

export class SpeechHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'SpeechHttpError';
  }
}

export async function speechRequest(
  config: OpenAiSpeech, audio: Buffer, format: string, proxy: NetRequest['proxy'], timeoutMs: number,
): Promise<{ text: string; ms: number }> {
  if (!config.url || !config.model) throw new Error('укажи адрес и модель в настройках голосового ввода');
  const target = new URL(config.url);
  if (!config.key && ['api.openai.com', 'api.groq.com'].includes(target.hostname)) throw new Error('вставь ключ сервиса в настройках голосового ввода');
  const file = CODEX_AUDIO[format];
  if (!file) throw new Error('сервису нужна запись wav, webm, ogg, mp4 или mp3');
  const { body, type } = multipartFile(audio, `voice.${file.ext}`, file.type, config.model);
  const headers: Record<string, string> = { 'content-type': type };
  if (config.key) headers.authorization = `Bearer ${config.key}`;
  const { status, json, ms } = await netRequest({ url: config.url, method: 'POST', body, headers, proxy, timeoutMs });
  // Do not echo a remote body: it may contain credentials, audio, or the transcript.
  if (status === 401 || status === 403) throw new SpeechHttpError(status, 'сервис распознавания не принял ключ → проверь ключ и адрес');
  if (status === 429) throw new SpeechHttpError(status, 'сервис распознавания ограничил запросы → повтори позже');
  if (status < 200 || status >= 300) throw new SpeechHttpError(status, `сервис распознавания ответил ${status} → проверь адрес и модель`);
  const text = (json as { text?: unknown } | null)?.text;
  if (typeof text !== 'string') throw new Error('сервис распознавания ответил без текста → проверь адрес и модель');
  return { text: text.trim(), ms };
}
