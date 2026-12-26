/**
 * Why a turn of Antigravity failed (T-250), for a person and for QED's hooks: the JSON-RPC error agy answers a
 * `session/prompt` with ({code, message, data}), a `stopReason` other than `end_turn` / `cancelled`, or a text. The
 * kinds are the second opinion's (review/answer.ts `failureKind` — the same agy, the same words of Google), so the chat
 * says what the review says: «Ошибка Antigravity: кончилась квота модели → …». `stop` is what a StopFailure hook gets
 * as `error` (Claude Code's names: `rate_limit` makes the session «кончился лимит», T-100).
 * [не проверено] the shape of a quota / 503 error inside ACP: not seen live on 22.11 — the text of any field is read.
 */
import { oneLine, shorten } from '../../shared/labels.js';
import { isObj, str } from './items.js';

export type AgyFailureKind = 'quota' | 'capacity' | 'blocked' | 'eligibility' | 'login' | 'network' | 'other';

const QUOTA_RE = /quota|rate[ _-]?limit|usage limit|resource[_ ]exhausted|resource has been exhausted|too many requests|\b429\b|limit reached|insufficient_quota/i;
const LOGIN_RE = /not logged in|please log ?in|log ?in required|login required|run \/?login|codex login|unauthori[sz]ed|\b401\b|invalid api key|reauthenticate|authentication|no credentials|sign in/i;
const NETWORK_RE = /ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|getaddrinfo|network|stream disconnected|connection (?:refused|reset|closed|error)|error sending request|dns error|tls handshake|proxy/i;
const ELIGIBILITY_RE = /eligibility check failed|not eligible for antigravity|verifying your account|finishing verifying|eligibility verdict/i;
const CAPACITY_RE = /no capacity available|UNAVAILABLE \(code 503\)|experiencing high traffic/i;
const UNSUPPORTED_LOCATION_RE = /UNSUPPORTED_LOCATION|not available in your (?:country|region)|location is not supported/i;
const NOT_FOUND_RE = /ENOENT|is not recognized as an internal or external command|не является внутренней или внешней|command not found|no such file or directory/i;

function failureKind(text: string): AgyFailureKind {
  if (NOT_FOUND_RE.test(text)) return 'other';
  if (UNSUPPORTED_LOCATION_RE.test(text)) return 'blocked';
  if (ELIGIBILITY_RE.test(text)) return 'eligibility';
  if (CAPACITY_RE.test(text)) return 'capacity';
  if (QUOTA_RE.test(text)) return 'quota';
  if (LOGIN_RE.test(text)) return 'login';
  if (NETWORK_RE.test(text)) return 'network';
  return 'other';
}

export interface AgyFailure {
  kind: AgyFailureKind;
  stop: 'rate_limit' | 'server_error' | 'authentication_failed' | 'unknown';
  /** one line for the chat and Stop's `last_assistant_message` */
  text: string;
}

/** Every text an error carries (message, data, its nested fields): the words agy took from Google. */
export function failureWords(raw: unknown, depth = 0): string {
  if (typeof raw === 'string') return raw;
  if (depth > 4 || raw === null || raw === undefined) return '';
  if (Array.isArray(raw)) return raw.map((x) => failureWords(x, depth + 1)).filter(Boolean).join(' ');
  if (!isObj(raw)) return String(raw);
  return Object.values(raw)
    .map((v) => failureWords(v, depth + 1))
    .filter(Boolean)
    .join(' ');
}

const STOP_TEXT: Record<string, string> = {
  max_tokens: 'ответ упёрся в предел длины',
  max_turn_requests: 'ход упёрся в предел шагов',
  refusal: 'модель отказалась отвечать',
};

export function agyFailure(raw: unknown): AgyFailure {
  const stopReason = isObj(raw) && typeof raw.stopReason === 'string' && raw.stopReason ? raw.stopReason : '';
  if (stopReason) return { kind: 'other', stop: 'unknown', text: `Ошибка Antigravity: ${STOP_TEXT[stopReason] ?? stopReason}` };
  const words = failureWords(raw);
  const kind: AgyFailureKind = failureKind(words);
  const message = isObj(raw) ? str(raw.message) : '';
  const detail = shorten(oneLine(message || words), 300) || 'ход оборвался';
  switch (kind) {
    case 'quota':
      return { kind, stop: 'rate_limit', text: 'Ошибка Antigravity: кончилась квота модели → подожди сброса лимита или смени модель' };
    case 'capacity':
      return { kind, stop: 'server_error', text: 'Ошибка Antigravity: у Google нет мощностей для модели (ответ 503) → повтори позже или смени модель' };
    case 'blocked':
      return { kind, stop: 'authentication_failed', text: 'Ошибка Antigravity: Google ограничил доступ → проверь доступность сервиса для аккаунта и сети' };
    case 'eligibility':
      return { kind, stop: 'authentication_failed', text: 'Ошибка Antigravity: Google ещё проверяет аккаунт → повтори через минуту или проверь вход в Google' };
    case 'login':
      return { kind, stop: 'authentication_failed', text: 'Ошибка Antigravity: не выполнен вход → запусти agy в терминале один раз и войди в Google' };
    case 'network':
      return { kind, stop: 'server_error', text: `Ошибка Antigravity: нет связи с Google → проверь интернет и прокси (${detail})` };
    default:
      return { kind, stop: 'unknown', text: `Ошибка Antigravity: ${detail}` };
  }
}
