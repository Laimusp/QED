/**
 * A board's session on a provider (T-134): the profile names the provider and the model, and the session's Claude Code
 * gets them through its variables (D-2026-10-31-T129, D-2026-10-31-T133 «Сборка переменных сессии»). The session stays
 * a real Claude Code: the chat, the hooks, the skills and CLAUDE.md work as they are; only the model changes.
 *
 * The key never rides in the environment: Claude Code takes it from `apiKeyHelper` of the session's `--settings` — the
 * command `qed provider-key <id>`, which reads the Credential Manager — so Bash, the hooks and the MCP servers of the
 * session do not see it. `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` would hide an environment key too, but Claude Code then
 * forces the permission mode to «default» (checked on 2.1.316: «Permission mode forced to default — …
 * allowed_non_write_users hardening»). A failed key command leaves the request with an
 * empty key (checked: `Authorization: Bearer` with nothing after it): the subscription token never goes to the service.
 * The address goes only with the key: `ANTHROPIC_BASE_URL` without a key of its own would send the subscription's.
 *
 * A provider of the OpenAI formats (T-139): the address is the translator of the server, `<bridge>/<provider>`
 * (`http://127.0.0.1:<port>/llm/<id>`); the key command stays the same — Claude Code sends the key there and the
 * translator passes it on. The provider's own fields of the body and the headers, «держать у одного поставщика», the
 * suppliers and the proxy are the translator's business (bridge/server.ts): they are of the OpenAI format, and the
 * server reaches the service through any proxy, SOCKS too. Only the level stays Claude Code's: `CLAUDE_CODE_EFFORT_LEVEL`
 * and the body of `off` / `minimal` reach the translator as Anthropic's fields, and it sends the service its own.
 */
import { BRIDGE_UNFIT_SERVICES, THINK_LEVELS, isThinkLevel, profileThinkLevel, type ModelProfile, type ProfileLevel, type Provider, type ProviderModel, type ThinkLevel } from '../../shared/api.js';
import { PROVIDER_BRIDGE_UNFIT, PROVIDER_FORMAT_LABEL, formatEffortCodesWithLabels, profileLevelLabel, unsupportedModelEffortError } from '../../shared/labels.js';
import type { Proxy } from '../voice/proxy.js';
import type { ProxyKind } from '../../shared/api.js';
import { selfCommandLine } from '../../shared/self.js';
import { PROXY_ENV_VARS } from '../voice/network.js';
import { proxyUrl, savedNetwork } from './net.js';
import { serviceById } from './services.js';
import { readProviders } from './store.js';
import type { LevelSend, ServiceInfo } from './types.js';

/** Variables of the server's environment a provider's session must not inherit: they would win over the key or route elsewhere. */
export const PROVIDER_UNSET = [
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_MANTLE',
  'CLAUDE_CODE_EXTRA_BODY',
  'ANTHROPIC_CUSTOM_HEADERS',
  'CLAUDE_CODE_MAX_CONTEXT_TOKENS',
  'CLAUDE_CODE_MAX_OUTPUT_TOKENS',
  'MAX_THINKING_TOKENS',
] as const;

/**
 * Every variable `providerEnv` may set, `QED_PROVIDER` — the mark of a session on a provider: a run on a Claude model
 * started from such a session (`qed agent`, `qed link`, …) drops them all. In the shared code since T-224
 * (`src/shared/callerenv.ts`): the context module's runs drop the same set.
 */
export { PROVIDER_SET } from '../../shared/callerenv.js';

/** Claude Code's own cap of the answer of a model it does not know (https://code.claude.com/docs/en/env-vars `CLAUDE_CODE_MAX_OUTPUT_TOKENS`). */
export const UNKNOWN_MODEL_OUTPUT_CAP = 128_000;

export interface ProviderLaunch {
  /** set over the server's environment */
  env: Record<string, string>;
  /** removed from it first */
  unset: readonly string[];
  /** the command Claude Code runs for the key (`apiKeyHelper` of `--settings`) */
  keyHelper: string;
}

/** A provider a profile names, ready to launch on — or why not, in words («что не так → что сделать»). */
export type ProfileTarget = { provider: Provider; model: ProviderModel | null; service: ServiceInfo | null } | { problem: string };

/**
 * The provider of profile `p` from `providers`: missing, of another format, without a key, without the model → the
 * words why the session cannot go there. `service` — the known service of the provider (levels, stickiness).
 */
export function profileTarget(p: Pick<ModelProfile, 'provider' | 'model' | 'name'>, providers: readonly Provider[], serviceOf: (id: string | null) => ServiceInfo | null): ProfileTarget | null {
  if (!p.provider) return null;
  const provider = providers.find((x) => x.id === p.provider);
  if (!provider) return { problem: `провайдера профиля «${p.name}» больше нет в настройках → выбери в профиле другую модель` };
  if (!provider.format) return { problem: `${provider.name}: формат не определён — проверь подключение в настройках` };
  if (provider.format !== 'anthropic' && provider.service && BRIDGE_UNFIT_SERVICES.includes(provider.service))
    return { problem: `${provider.name}: ${PROVIDER_FORMAT_LABEL[provider.format]} — ${PROVIDER_BRIDGE_UNFIT}` };
  if (!provider.key_hint) return { problem: `${provider.name}: ключ не задан → впиши ключ в настройках провайдера` };
  return { provider, model: provider.models.find((m) => m.id === p.model) ?? null, service: serviceOf(provider.service) };
}

/** `{session}` in a string → the session's id; deep through objects and arrays. */
export function withSession(v: unknown, session: string): unknown {
  if (typeof v === 'string') return v.split('{session}').join(session);
  if (Array.isArray(v)) return v.map((x) => withSession(x, session));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, withSession(x, session)]));
  return v;
}

/**
 * Effective session stickiness rule for a provider (T-371): when the known service mandates a session marker
 * (`sticky.required`, e.g. OpenCode Go's `x-opencode-session`), it is ALWAYS applied even if `provider.sticky` was
 * toggled off; otherwise applied when `provider.sticky` is true (defaulting to `x-session-id` for unknown services).
 */
export function effectiveSticky(
  p: Pick<Provider, 'sticky'>,
  service: Pick<ServiceInfo, 'sticky'> | null,
): NonNullable<ServiceInfo['sticky']> | null {
  if (service?.sticky?.required) return service.sticky;
  if (!p.sticky) return null;
  return service?.sticky ?? { headers: { 'x-session-id': '{session}' } };
}

/**
 * Merges HTTP header maps case-insensitively: later maps win and replace any earlier entry with the same lowercase
 * header name (preserving the winning map's casing). Always strips the internal bridge header `x-qed-session` before
 * sending headers upstream unless `keepInternal` is true (m3, T-371).
 */
export function mergeHeaders(
  maps: ReadonlyArray<Record<string, string> | undefined>,
  opts?: { keepInternal?: boolean },
): Record<string, string> {
  const byLower = new Map<string, [string, string]>();
  for (const m of maps) {
    if (!m) continue;
    for (const [k, v] of Object.entries(m)) {
      const low = k.toLowerCase();
      if (!opts?.keepInternal && low === 'x-qed-session') continue;
      byLower.set(low, [k, v]);
    }
  }
  const out: Record<string, string> = {};
  for (const [k, v] of byLower.values()) out[k] = v;
  return out;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Deep merge: objects merge key by key, anything else — the later wins. */
export function deepMerge(...parts: Array<Record<string, unknown> | undefined>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const p of parts) {
    if (!p) continue;
    for (const [k, v] of Object.entries(p)) out[k] = isObj(v) && isObj(out[k]) ? deepMerge(out[k] as Record<string, unknown>, v) : v;
  }
  return out;
}

/**
 * The body of a session or a check with the model's suppliers (T-141, `ProviderModel.route`): OpenRouter's
 * `provider.order` and `allow_fallbacks` over the provider's own `provider` field — its `only` goes (it would leave none
 * of the chosen), `ignore`, `sort` and the rest stay. No route — the body as is.
 */
export function withRoute(body: Record<string, unknown>, model: Pick<ProviderModel, 'route'> | null): Record<string, unknown> {
  const r = model?.route;
  if (!r?.order.length) return body;
  const own = isObj(body.provider) ? { ...body.provider } : {};
  delete own.only;
  return { ...body, provider: { ...own, order: [...r.order], allow_fallbacks: r.fallbacks } };
}

/**
 * How level `l` reaches the service: `low`…`max` — Claude Code's effort (the service maps `output_config.effort`
 * itself); `off` — thinking disabled in the body, no effort sent (`auto` sends none — checked on 2.1.316); `minimal` —
 * the effort field of the body (`CLAUDE_CODE_EXTRA_BODY` replaces Claude Code's `output_config` whole). The known
 * service's `levels.map` overrides any of them.
 */
export function levelSend(l: ThinkLevel, service: ServiceInfo | null): LevelSend {
  const own = service?.levels.map?.[l];
  if (own) return own;
  if (l === 'off') return { env: { CLAUDE_CODE_EFFORT_LEVEL: 'auto' }, body: { thinking: { type: 'disabled' } } };
  if (l === 'minimal') return { env: { CLAUDE_CODE_EFFORT_LEVEL: 'low' }, body: { output_config: { effort: 'minimal' } } };
  return { env: { CLAUDE_CODE_EFFORT_LEVEL: l } };
}

/** The level a session takes: the profile's, if the model has it; else the model's default; null — none set (the server's own). */
export function sessionLevel(want: ThinkLevel | undefined, model: ProviderModel | null): ThinkLevel | null {
  if (want && (!model || !model.levels.length || model.levels.includes(want))) return want;
  return model?.default_level ?? null;
}

/**
 * Strict check of an explicitly requested effort level against a QED provider model (T-402): refuses unsupported levels
 * (including `ultra`, `none`, or any level when `model.levels` is empty) without silently downgrading or falling back
 * to `default_level`.
 */
export function providerEffortProblem(
  want: ProfileLevel,
  model: Pick<ProviderModel, 'id' | 'name' | 'levels'> | null,
  providerName?: string,
  modelId?: string,
): string | null {
  if (model) {
    if (!isThinkLevel(want) || !model.levels.includes(want)) {
      return unsupportedModelEffortError(model.name || model.id, want, model.levels);
    }
    return null;
  }
  if (!isThinkLevel(want)) {
    const label = modelId ? `модели ${modelId}${providerName ? ` (${providerName})` : ''}` : `провайдера${providerName ? ` ${providerName}` : ''}`;
    return `у ${label} нет глубины «${profileLevelLabel(want)}» (${want}) → допустимы уровни провайдера: ${formatEffortCodesWithLabels(THINK_LEVELS)}`;
  }
  return null;
}

/** The translator's address for a provider (T-139): `bridge` — the server's `http://127.0.0.1:<port>/llm`. */
export const bridgeUrl = (bridge: string, providerId: string): string => `${bridge.replace(/\/+$/, '')}/${providerId}`;

/** The translator of a server on `port`: what `providerEnv` takes as `bridge`. */
export const bridgeBase = (port: number): string => `http://127.0.0.1:${port}/llm`;

/**
 * The variables of a session on `provider` with `modelId` (`model` — its settings, null — none kept: Claude Code's
 * defaults). `session` — the QED session's id (the stickiness key), `keyHelper` — the command that prints the key,
 * `proxy` — the shared network proxy selected for this provider. A SOCKS proxy → the words why not.
 * `bridge` — the server's translator (`bridgeBase`) for a provider of the OpenAI formats; null — no server to go
 * through: such a provider → the words why not.
 */
export function providerEnv(o: {
  provider: Provider;
  modelId: string;
  model: ProviderModel | null;
  service: ServiceInfo | null;
  level: ThinkLevel | null;
  session: string;
  keyHelper: string;
  proxy: (Proxy & { kind: ProxyKind }) | null;
  configuredNetwork?: boolean;
  bridge?: string | null;
}): ProviderLaunch | { problem: string } {
  const { provider: p, modelId, model, service } = o;
  const viaBridge = p.format !== 'anthropic' || !!o.bridge;
  const unset = o.configuredNetwork || o.proxy ? [...PROVIDER_UNSET, ...PROXY_ENV_VARS] : PROVIDER_UNSET;
  if (viaBridge && !o.bridge) return { problem: `${p.name}: сессии формата OpenAI идут через переходник сервера QED → запусти доску` };
  const env: Record<string, string> = {
    // the mark of a session on a provider: `qed agent` from it knows the variables below are the provider's (PROVIDER_SET)
    QED_PROVIDER: p.id,
    ANTHROPIC_BASE_URL: viaBridge ? bridgeUrl(o.bridge!, p.id) : p.base_url,
    // empty: an environment key would win over the key command, a stored one would be asked about
    ANTHROPIC_API_KEY: '',
    ANTHROPIC_DEFAULT_OPUS_MODEL: modelId,
    ANTHROPIC_DEFAULT_SONNET_MODEL: modelId,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: modelId,
    ANTHROPIC_DEFAULT_FABLE_MODEL: modelId,
    CLAUDE_CODE_SUBAGENT_MODEL: modelId,
    ANTHROPIC_CUSTOM_MODEL_OPTION: modelId,
    ANTHROPIC_CUSTOM_MODEL_OPTION_NAME: model?.name ?? modelId,
    ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION: p.name,
    // the subagents of a session behind another address lose the MCP tools with tool search on (issue #104309)
    ENABLE_TOOL_SEARCH: 'false',
  };
  if (model?.context) env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(model.context);
  if (model?.output) env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(Math.min(model.output, UNKNOWN_MODEL_OUTPUT_CAP));
  if (viaBridge) {
    if (p.format === 'anthropic' && (p.strict || service?.strict)) env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS = '1';
    if (o.level) {
      // Anthropic passthrough forwards the service's own level fields; OpenAI translation maps standard Anthropic effort
      const send = levelSend(o.level, p.format === 'anthropic' ? service : null);
      Object.assign(env, send.env ?? {});
      if (send.body) env.CLAUDE_CODE_EXTRA_BODY = JSON.stringify(send.body);
    }
    // Pass the QED session id to the local bridge when required by mandatory stickiness (T-371),
    // when routing Anthropic passthrough, or when a key pool / session rotation is configured (T-417).
    const needSessionHeader =
      !!o.session && (service?.sticky?.required || p.format === 'anthropic' || p.pool?.mode === 'session' || (p.keys?.length ?? 0) > 1);
    if (needSessionHeader) env.ANTHROPIC_CUSTOM_HEADERS = `x-qed-session: ${o.session}`;
    // a proxy of the server's environment must not take the request to the translator on this machine
    env.NO_PROXY = env.no_proxy = [o.configuredNetwork ? '' : process.env.NO_PROXY ?? process.env.no_proxy, '127.0.0.1', 'localhost'].filter(Boolean).join(',');
    return { env, unset, keyHelper: o.keyHelper };
  }
  if (p.strict || service?.strict) env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS = '1';
  let body: Record<string, unknown> = withRoute({ ...p.body }, model);
  let headers: Record<string, string> = mergeHeaders([p.headers]);
  if (o.level) {
    const send = levelSend(o.level, service);
    Object.assign(env, send.env ?? {});
    body = deepMerge(body, send.body);
  }
  const sticky = effectiveSticky(p, service);
  const stickySession = o.session || (sticky?.required ? `qed-claude-${p.id}` : '');
  if (sticky && stickySession) {
    body = deepMerge(body, withSession(sticky.body ?? {}, stickySession) as Record<string, unknown>);
    headers = mergeHeaders([headers, withSession(sticky.headers ?? {}, stickySession) as Record<string, string>]);
  }
  if (Object.keys(body).length) env.CLAUDE_CODE_EXTRA_BODY = JSON.stringify(body);
  const lines = Object.entries(headers).map(([k, v]) => `${k}: ${v}`);
  if (lines.length) env.ANTHROPIC_CUSTOM_HEADERS = lines.join('\n');
  if (p.proxy || o.proxy) {
    if (!o.proxy) return { problem: `${p.name}: включено «через прокси», но прокси не задан → впиши его в настройках, «Сервер и сеть», или выключи прокси у провайдера` };
    const url = proxyUrl(o.proxy);
    if (!url) return { problem: `${p.name}: Claude Code ходит только через прокси HTTP или HTTPS, а задан ${o.proxy.kind.toUpperCase()} → нужен другой прокси или без прокси` };
    env.NO_PROXY = '';
    env.no_proxy = '';
    env.https_proxy = url;
    env.http_proxy = url;
    env.HTTPS_PROXY = url;
    env.HTTP_PROXY = url;
  }
  return { env, unset, keyHelper: o.keyHelper };
}

/** The session's `--settings` JSON (`sessionSettings`) with the key command added. */
export function withKeyHelper(settingsJson: string, keyHelper: string): string {
  let o: Record<string, unknown> = {};
  try {
    const v = JSON.parse(settingsJson) as unknown;
    if (isObj(v)) o = v;
  } catch {
    o = {};
  }
  return JSON.stringify({ ...o, apiKeyHelper: keyHelper });
}

/**
 * The variables of a launch on profile `p` (null — the profile has no provider), or why it cannot go there: one source
 * for a board's session (`ProviderService.launchFor`) and an agent on another model (`qed agent`, T-163). `session` —
 * the key of «держать у одного поставщика»; `keyCommand` — the command Claude Code runs for the key (default
 * `qed provider-key <id>`); `bridge` — the server's translator (`bridgeBase`), for providers of the OpenAI formats.
 */
export function launchForProfile(
  p: Pick<ModelProfile, 'provider' | 'model' | 'name' | 'level'>,
  session: string,
  o: { settingsFile: string; env?: NodeJS.ProcessEnv; keyCommand?: (id: string) => string; bridge?: string | null; anthropicBridge?: boolean; strictEffort?: boolean },
): ProviderLaunch | { problem: string } | null {
  const t = profileTarget(p, readProviders(o.settingsFile), (sid) => serviceById(sid, o.env ?? process.env));
  if (!t) return null;
  if ('problem' in t) return t;
  if (o.strictEffort && p.level) {
    const why = providerEffortProblem(p.level, t.model, t.provider.name, p.model);
    if (why) return { problem: why };
  }
  let network;
  try {
    network = savedNetwork(o.settingsFile, t.provider.proxy);
  } catch (e) {
    return { problem: (e as Error).message };
  }
  const useBridge = t.provider.format !== 'anthropic' ? (o.bridge ?? null) : (o.anthropicBridge ?? true) ? (o.bridge ?? null) : null;
  const viaBridge = t.provider.format !== 'anthropic' || !!useBridge;
  const defaultKeyCmd = (id: string) => selfCommandLine([viaBridge ? 'bridge-token' : 'provider-key', id]);
  return providerEnv({
    provider: t.provider,
    modelId: p.model,
    model: t.model,
    service: t.service,
    level: sessionLevel(p.level ? profileThinkLevel(p.level) : undefined, t.model),
    session,
    keyHelper: (o.keyCommand ?? defaultKeyCmd)(t.provider.id),
    proxy: viaBridge ? null : network.proxy,
    configuredNetwork: network.configured,
    bridge: useBridge,
  });
}
