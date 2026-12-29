/**
 * The models of QED's providers in board sessions on Codex (T-231). Codex 0.170 speaks one format to a model service —
 * Responses (`wire_api = "responses"`; it refuses `"chat"`), while the owner's providers are mostly of the Anthropic
 * format (Claude Code's). A provider Codex can reach is one that also takes Responses at a root known here
 * (`responsesRoot`: OpenRouter, Ollama, AnyModel, any provider of the format `openai-responses`); the others stay with
 * Claude Code.
 *
 * How a session gets them: its app-server starts with every such provider as `model_providers.qed-<id>` of `-c`
 * overrides (`codexProviderArgs`; nothing is written into ~/.codex/config.toml), and a thread names one of them
 * (`modelProvider`). The provider's `base_url` is the server's relay (`/llm/<id>/codex`, bridge/codex.ts): it adds what
 * Codex has no field for — the model's suppliers, «держать у одного поставщика», «Свои параметры запроса», the headers,
 * any proxy (SOCKS too), the model's own levels — and sends the request on to the service as it is.
 *
 * The key: `auth.command` of the provider — `qed provider-key <id>` (the Credential Manager, as Claude Code's
 * `apiKeyHelper`, D-2026-10-31-T134): Codex runs it itself when it first needs the provider (checked 18.11: once for a
 * thread's requests, other providers' never), keeps the token in its memory and sends it to the relay as
 * `Authorization: Bearer`. So the key is in no environment the commands of Codex inherit, in no argument and in no file.
 *
 * Codex keeps a conversation on the provider it began on: `thread/resume` with another one is refused («Cannot change
 * this thread's model provider», 0.170), and on a loaded thread it is ignored. A model of the same provider changes
 * between turns (`turn/start` `model`), another provider — only in a new conversation.
 */
import { BRIDGE_UNFIT_SERVICES, isModelValue, type CodexEffort, type CodexModel, type Provider, type ProviderModel, type ThinkLevel } from '../../shared/api.js';
import { recognize } from './known.js';
import { hostOf } from './store.js';
import type { ServiceInfo } from './types.js';

/** Codex's id of a QED provider: its own ids (`openai`, `ollama`, `oss`…) and the owner's in config.toml are left alone. */
export const CODEX_PROVIDER_PREFIX = 'qed-';
export const codexProviderId = (providerId: string): string => `${CODEX_PROVIDER_PREFIX}${providerId}`;

/** The QED provider of Codex's provider id: `qed-<id>` → `<id>`; another (Codex's own `openai`…) → null; not a word → undefined. */
export function qedProviderOf(codexId: unknown): string | null | undefined {
  if (typeof codexId !== 'string' || !codexId) return undefined;
  return codexId.startsWith(CODEX_PROVIDER_PREFIX) ? codexId.slice(CODEX_PROVIDER_PREFIX.length) || null : null;
}

/** The key command's wait: the Credential Manager through PowerShell takes up to KEY_STORE_TIMEOUT_MS (20 s) cold. */
export const CODEX_KEY_TIMEOUT_MS = 30_000;

const CODEX_SESSION_RE = /^[A-Za-z0-9._-]{1,128}$/;

/** The relay of the server for a provider: Codex posts `<this>/responses` (bridge/codex.ts). `bridge` — `bridgeBase(port)`. When `session` is set, encodes the QED session id in the path so mandatory sticky headers stay stable and isolated per conversation (M5, T-371). */
export const codexRelayUrl = (bridge: string, providerId: string, session?: string): string =>
  `${bridge.replace(/\/+$/, '')}/${providerId}/codex${session && CODEX_SESSION_RE.test(session) ? `/s/${session}` : ''}`;

const OLLAMA_PORT = '11434';

/**
 * Where provider `p` takes the Responses format: the root (`…/v1`) its `POST /responses` hangs from; null — not known
 * to (Codex cannot reach it). A provider of the format `openai-responses` — its own address; a known service with
 * `responses_url`; Ollama — its cloud (`https://ollama.com/v1`: the route answered «model "" not found» to an empty
 * body, 18.11) and a local one on its port (Ollama's documentation since 0.13).
 */
export function responsesRoot(p: Pick<Provider, 'base_url' | 'format' | 'service'>, service: Pick<ServiceInfo, 'responses_url'> | null): string | null {
  if (p.service && BRIDGE_UNFIT_SERVICES.includes(p.service)) return null;
  if (p.format === 'openai-responses') return p.base_url.replace(/\/+$/, '');
  if (service?.responses_url) return service.responses_url.replace(/\/+$/, '');
  let u: URL;
  try {
    u = new URL(p.base_url);
  } catch {
    return null;
  }
  // Legacy providers saved before a host became built-in (`service: null` or stale learned entry) still resolve
  // same-origin built-in Responses roots without touching other hosts (T-404).
  const builtin = recognize(p.base_url);
  if (builtin?.responses_url && !BRIDGE_UNFIT_SERVICES.includes(builtin.id)) {
    try {
      const b = new URL(builtin.responses_url);
      if (b.protocol === u.protocol && b.host.toLowerCase() === u.host.toLowerCase()) {
        return builtin.responses_url.replace(/\/+$/, '');
      }
    } catch {
      /* ignore */
    }
  }
  const host = hostOf(p.base_url);
  if (host === 'ollama.com') return 'https://ollama.com/v1';
  if ((host === 'localhost' || host === '127.0.0.1' || host === '[::1]') && u.port === OLLAMA_PORT) return `${u.protocol}//${u.host}/v1`;
  return null;
}

/** A level of QED → Codex's: `off` is its `none`. */
export const codexEffortOf = (l: ThinkLevel): CodexEffort => (l === 'off' ? 'none' : l);

/** A level Codex sends → QED's: `none` is `off`, `ultra` (deeper than any service's) is `max`; another word — null. */
export function thinkLevelOf(e: unknown): ThinkLevel | null {
  if (e === 'none') return 'off';
  if (e === 'ultra') return 'max';
  return e === 'minimal' || e === 'low' || e === 'medium' || e === 'high' || e === 'xhigh' || e === 'max' ? e : null;
}

/** Why a session on Codex cannot go to provider `p`, in words («что не так → что сделать»); null — it can. */
export function codexProblem(p: Provider, service: ServiceInfo | null): string | null {
  if (!responsesRoot(p, service)) return `${p.name}: у сервиса нет адреса формата Responses, а Codex говорит только им → модели этого провайдера — в сессиях Claude Code`;
  if (!p.key_hint) return `${p.name}: ключ не задан → впиши ключ в настройках провайдера`;
  return null;
}

/** The providers a session on Codex can go to: a root of the Responses format and a key. */
export function codexProviders(providers: readonly Provider[], serviceOf: (id: string | null) => ServiceInfo | null): Provider[] {
  return providers.filter((p) => !codexProblem(p, serviceOf(p.service)));
}

/** A model of a provider as an entry of Codex's list (`CodexModel.provider`): its levels in Codex's words. */
export function codexModelOf(p: Pick<Provider, 'id' | 'name'>, m: ProviderModel): CodexModel {
  return {
    value: m.id,
    name: m.name || m.id,
    description: '',
    efforts: m.levels.map(codexEffortOf),
    default_effort: m.default_level ? codexEffortOf(m.default_level) : null,
    is_default: false,
    provider: p.id,
    provider_name: p.name,
  };
}

/** The models of the providers Codex can reach, provider by provider in the settings' order (ids Codex cannot take left out). */
export function providerCodexModels(providers: readonly Provider[], serviceOf: (id: string | null) => ServiceInfo | null): CodexModel[] {
  const out: CodexModel[] = [];
  for (const p of codexProviders(providers, serviceOf)) for (const m of p.models) if (isModelValue(m.id) && !out.some((x) => x.provider === p.id && x.value === m.id)) out.push(codexModelOf(p, m));
  return out;
}

/** A value of `-c key=value`: a TOML basic string (JSON's escapes are TOML's; JSON never writes `\/`). */
const toml = (s: string): string => JSON.stringify(s);

/**
 * The `-c` overrides of a session's app-server (and its terminal): every provider Codex can reach as
 * `model_providers.qed-<id>` — its name, the relay's address, the Responses format, the key command. `keyCommand` — the
 * program and the arguments before `provider-key <id>` (`selfCommand()`); `bridge` — the server's `bridgeBase(port)`.
 * No key in them: only the command that prints it.
 */
export function codexProviderArgs(
  providers: readonly Provider[],
  serviceOf: (id: string | null) => ServiceInfo | null,
  bridge: string,
  keyCommand: readonly string[],
  session?: string,
): string[] {
  const [cmd, ...pre] = keyCommand;
  if (!cmd) return [];
  const out: string[] = [];
  for (const p of codexProviders(providers, serviceOf)) {
    const k = `model_providers.${codexProviderId(p.id)}`;
    out.push(
      '-c',
      `${k}.name=${toml(p.name)}`,
      '-c',
      `${k}.base_url=${toml(codexRelayUrl(bridge, p.id, session))}`,
      '-c',
      `${k}.wire_api="responses"`,
      '-c',
      `${k}.auth.command=${toml(cmd)}`,
      '-c',
      `${k}.auth.args=[${[...pre, 'bridge-token', p.id].map(toml).join(', ')}]`,
      '-c',
      `${k}.auth.timeout_ms=${CODEX_KEY_TIMEOUT_MS}`,
    );
  }
  return out;
}

/**
 * The provider a session on Codex names (`SessionInfo.codex_provider`) with its model: ready to go — or why not, in
 * words. `model` null — none named (Codex's default model of the provider is none: the session needs one).
 */
export function codexTarget(
  providerId: string,
  modelId: string | null | undefined,
  providers: readonly Provider[],
  serviceOf: (id: string | null) => ServiceInfo | null,
): { provider: Provider; model: ProviderModel | null } | { problem: string } {
  const p = providers.find((x) => x.id === providerId);
  if (!p) return { problem: 'провайдера модели больше нет в настройках доски → выбери в чате другую модель' };
  const why = codexProblem(p, serviceOf(p.service));
  if (why) return { problem: why };
  if (!modelId) return { problem: `${p.name}: модель не выбрана → выбери модель провайдера` };
  return { provider: p, model: p.models.find((m) => m.id === modelId) ?? null };
}
