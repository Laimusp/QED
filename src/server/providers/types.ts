/**
 * Model providers (T-134, D-2026-10-31-T133): the server-side shapes of the three levels of a connection — a known
 * service recognized by its address (level 1: `known.ts`, built in; `~/.qed/services/<host>.json`, learned from the
 * documentation), the service's own model list and the models.dev catalog (level 2: `catalog.ts`), the check by
 * requests (`probe.ts`) and the documentation parsed by Claude (level 3: `docs.ts`). The board sees `Provider` of
 * src/shared/api.ts only.
 */
import type { CatalogModel, ModelPrice, PriceCurrency, ProviderFormat, ThinkLevel } from '../../shared/api.js';

/**
 * How a service lists its models with their fields (level 2): a reader of `catalog.ts` per kind.
 * - `openrouter` — `GET {root}/api/v1/models` (no key needed): `context_length`, `top_provider.max_completion_tokens`,
 *   `pricing` (per token, strings), `reasoning.supported_efforts`;
 * - `vercel` — `GET https://ai-gateway.vercel.sh/v1/models`: `context_window`, `max_tokens`, `pricing`, `reasoning_options`;
 * - `deepinfra`, `bothub`, `cloudru`, `huggingface`, `deepseek`, `opencode` — their own lists (see the T-133 / T-371 reports);
 * - `models` — the generic `GET {base}/v1/models` (OpenAI and Anthropic shape `{ data: [{ id, … }] }`), fields read by
 *   the table of common names (`context_length` / `context_window` / `max_context_length` / `max_input_tokens`…);
 * - `none` — the service lists nothing: the models come from `ServiceInfo.models` and models.dev.
 */
export type CatalogKind = 'openrouter' | 'vercel' | 'deepinfra' | 'bothub' | 'cloudru' | 'huggingface' | 'deepseek' | 'opencode' | 'models' | 'none';

/** What a level sends: variables of Claude Code and fields merged into the body (`CLAUDE_CODE_EXTRA_BODY`). */
export interface LevelSend {
  env?: Record<string, string>;
  body?: Record<string, unknown>;
}

/**
 * How a thinking level reaches the service. `effort` — `low`…`max` go as `CLAUDE_CODE_EFFORT_LEVEL` (the service maps
 * Claude Code's `output_config.effort` itself), `off` as `{"thinking":{"type":"disabled"}}` in the body, `minimal` as
 * `{"output_config":{"effort":"minimal"}}`; `map` overrides any of them (a budget of tokens, `enable_thinking`, a field of
 * its own).
 */
export interface LevelRule {
  kind: 'effort';
  map?: Partial<Record<ThinkLevel, LevelSend>>;
}

/**
 * A known service (level 1): what the person need not tell. Recognized by the address the person gave (`hosts`, then
 * `paths`); `base_url` — where Claude Code goes when the person gave the site's root, the address of another format or a
 * wrong path (`https://openrouter.ai` → `https://openrouter.ai/api`).
 */
export interface ServiceInfo {
  /** `openrouter`, `deepseek`, `alibaba` … (a learned one: its host) */
  id: string;
  /** as the service names itself: «OpenRouter», «DeepSeek», «Alibaba Cloud Model Studio» */
  name: string;
  /** hosts it is recognized by: an exact host (`openrouter.ai`) or a suffix with a dot in front (`.aliyuncs.com`) */
  hosts: string[];
  /** path prefixes that tell it apart on a shared host (`/apps/anthropic`); absent — any path */
  paths?: string[];
  /**
   * the format sessions would use: `anthropic` — it has an address of that format (`base_url`); `openai-chat` /
   * `openai-responses` — only those (sessions wait for the translator, T-139); `none` — unfit for an agent (no tool calls)
   */
  format: ProviderFormat | 'none';
  /** the address of the Anthropic format Claude Code takes (`ANTHROPIC_BASE_URL`, without `/v1/messages`) */
  base_url?: string;
  /** the root of its OpenAI-format API (`…/v1`): for the check and the translator later */
  openai_url?: string;
  /**
   * T-231: the root (`…/v1`) where it takes the Responses format (`POST {root}/responses`) whatever `format` says — the
   * one format Codex speaks (`wire_api = "responses"`): sessions on Codex reach it through the server's relay. Absent —
   * not known to; a provider of the format `openai-responses` takes it at its own address anyway
   */
  responses_url?: string;
  currency: PriceCurrency;
  catalog: CatalogKind;
  /** for `catalog: 'models'` and the like: the list's address when it is not `{base_url}/v1/models` */
  catalog_url?: string;
  /**
   * where the key alone is checked by one GET (T-141, OpenRouter `…/api/v1/key`: 401 for a wrong key, the money left for a
   * good one; T-371, OpenCode Go `…/inference/go/v1/usage`): the check of a service of a known format then sends no request to a model
   */
  key_url?: string;
  /** subscription usage limits endpoint (T-371, OpenCode Go `…/inference/go/v1/usage` — rolling 5h, weekly, monthly) */
  usage_url?: string;
  /** the suppliers of a model (T-141, `hasEndpoints`): `{model}` — its id with its `/` (OpenRouter `…/models/{model}/endpoints`) */
  endpoints_url?: string;
  /** its id in models.dev (`openrouter`, `deepseek`, `alibaba`, `volcengine`…): the fields its list lacks */
  models_dev?: string;
  levels: LevelRule;
  /** the levels of its models when neither the list nor models.dev says (`['off','low','high','max']` of DeepSeek) */
  default_levels?: ThinkLevel[];
  /**
   * «держать сессию у одного поставщика»: what goes into the body and the headers, `{session}` — the session's id;
   * `required` — the service mandates this session marker on every inference request (e.g. OpenCode Go's
   * `x-opencode-session`, HTTP 400 `MissingSessionID` without it): QED always sends it across probes and all agents;
   * absent — the service has no such key (the switch is not shown)
   */
  sticky?: { body?: Record<string, unknown>; headers?: Record<string, string>; required?: boolean };
  /** the cache: `auto` — by the prefix, nothing to mark; `marks` — `cache_control` marks Claude Code puts; `none` — no discount */
  cache: 'auto' | 'marks' | 'none';
  /** the service refuses the experimental fields of Claude Code: sessions go in the strict mode */
  strict?: boolean;
  /** facts for the person, a line each, plain Russian: «модель надо включить в консоли», «скидки за кэш нет» */
  notes: string[];
  /** models known ahead with their fields (a service that lists ids only, or nothing) */
  models?: CatalogModel[];
}

/** One GET of a JSON for the readers: through the proxy when the provider goes through it, with the key when given. */
export type GetJson = (url: string, headers?: Record<string, string>) => Promise<{ status: number; json: unknown }>;

/** The empty price: nothing known. */
export const NO_PRICE: ModelPrice = { input: null, output: null, cache_read: null, cache_write: null };
