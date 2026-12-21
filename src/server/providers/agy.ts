/**
 * The models of QED's providers in board sessions on Antigravity (T-303). Antigravity (`agy` 1.5.20) speaks one format
 * to external API-key endpoints — Google Gemini Developer API (`POST <GOOGLE_GEMINI_BASE_URL>/v1beta/models/<m>:streamGenerateContent?alt=sse`,
 * authenticated in-band via ACP `authenticate({ methodId: 'gemini-api-key', _meta: { apiKey } })`).
 *
 * Unlike Codex (which only reaches providers with a Responses endpoint), Antigravity reaches EVERY QED provider that
 * Claude Code can reach (`sessionFormatReady`: Anthropic, OpenAI Chat, OpenAI Responses — including Ollama, OpenRouter,
 * DeepSeek, xAI, Mistral, etc.) through the server's Gemini translator (`bridge/agy.ts`, `/llm/agy/<sessionId>`).
 *
 * Security (D-2026-10-31-T134): `agy` NEVER receives the real provider API key — neither in env vars nor in files nor
 * in ACP messages. Instead, `agy` authenticates with a per-session bridge token derived from the host spec's 32-byte
 * secret (`agyBridgeToken`). The QED server verifies it in constant time, reads the real provider key from the Windows
 * Credential Manager (cached in RAM, invalidated on key change/delete), and attaches it only to the outbound HTTPS call.
 */
import { readSettings } from '../../shared/settings.js';
import { createHash } from 'node:crypto';
import {
  AGY_EFFORTS,
  isAgyEffort,
  isModelValue,
  sessionFormatReady,
  type AgyEffort,
  type AgyModel,
  type Provider,
  type ProviderModel,
  type ThinkLevel,
} from '../../shared/api.js';
import { PROVIDER_BRIDGE_UNFIT } from '../../shared/labels.js';

/** The local Gemini translator URL for a session on Antigravity (`GOOGLE_GEMINI_BASE_URL`). */
export const agyBridgeUrl = (bridge: string, sessionId: string): string =>
  `${bridge.replace(/\/+$/, '')}/agy/${encodeURIComponent(sessionId)}`;

/**
 * Per-session opaque token `agy` sends as `X-Goog-Api-Key` to QED's local Gemini bridge: deterministically derived
 * from the session's 32-byte host spec token (`spec.token`, mode 0600), so it survives server restarts while staying
 * domain-separated from the host WebSocket Bearer token and never exposing any provider API key to `agy`.
 */
export const agyBridgeToken = (hostToken: string): string =>
  createHash('sha256').update(`qed-agy-bridge:${hostToken}`).digest('hex');

/** The built-in Gemini family `agy` runs locally while routed through QED's Gemini bridge (`thinkingLevel` + 1M window). */
export function agyBridgeFamily(settingsFile?: string): string {
  return readSettings(settingsFile).agy_bridge_family ?? 'gemini-4-neon';
}

/** Compatibility with callers that choose their bridge family once at startup. */
export const AGY_BRIDGE_FAMILY = agyBridgeFamily();

/** Why a session on Antigravity cannot go to provider `p`, in words («что не так → что сделать»); null — it can. */
export function agyProviderProblem(p: Provider): string | null {
  if (!p.format) return `${p.name}: формат не определён — проверь подключение в настройках`;
  if (!sessionFormatReady(p)) return `${p.name}: ${PROVIDER_BRIDGE_UNFIT}`;
  if (!p.key_hint) return `${p.name}: ключ не задан → впиши ключ в настройках провайдера`;
  return null;
}

/** The providers a session on Antigravity can go to: every session-ready provider with a key. */
export function agyProviders(providers: readonly Provider[]): Provider[] {
  return providers.filter((p) => !agyProviderProblem(p));
}

/** Provider thinking levels representable in Antigravity's effort scale (`low`…`max`). */
export function agyEffortsOf(levels: readonly ThinkLevel[]): AgyEffort[] {
  return AGY_EFFORTS.filter((e) => levels.includes(e));
}

/** A model of a provider as an entry of Antigravity's list (`AgyModel.provider`). */
export function agyModelFromProvider(p: Pick<Provider, 'id' | 'name'>, m: ProviderModel): AgyModel {
  const efforts = agyEffortsOf(m.levels);
  const def = m.default_level && isAgyEffort(m.default_level) && efforts.includes(m.default_level) ? m.default_level : undefined;
  return {
    id: m.id,
    name: m.name || m.id,
    efforts,
    ...(def ? { default_effort: def } : {}),
    provider: p.id,
    provider_name: p.name,
  };
}

/** The models of all providers Antigravity can reach, provider by provider in settings order. */
export function providerAgyModels(providers: readonly Provider[]): AgyModel[] {
  const out: AgyModel[] = [];
  for (const p of agyProviders(providers)) {
    for (const m of p.models) {
      if (isModelValue(m.id) && !out.some((x) => x.provider === p.id && x.id === m.id)) {
        out.push(agyModelFromProvider(p, m));
      }
    }
  }
  return out;
}

/**
 * The provider a session on Antigravity names (`SessionInfo.agy_provider`) with its model: ready to go — or why not,
 * in words («что не так → что сделать»).
 */
export function agyTarget(
  providerId: string,
  modelId: string | null | undefined,
  providers: readonly Provider[],
): { provider: Provider; model: ProviderModel | null } | { problem: string } {
  const p = providers.find((x) => x.id === providerId);
  if (!p) return { problem: 'провайдера модели больше нет в настройках доски → выбери в чате другую модель' };
  const why = agyProviderProblem(p);
  if (why) return { problem: why };
  if (!modelId) return { problem: `${p.name}: модель не выбрана → выбери модель провайдера` };
  return { provider: p, model: p.models.find((m) => m.id === modelId) ?? null };
}
