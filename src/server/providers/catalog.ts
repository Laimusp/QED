/**
 * Level 2 of a provider (T-134, D-2026-10-31-T133): the service's own model list read into `CatalogModel`s — one reader
 * per `CatalogKind` over one table of the field names services use — and the models.dev catalog by the model's name.
 *
 * The readers follow the answers saved by T-133 on 31.10.2026 (`fixtures/`): OpenRouter, Vercel, Hugging Face,
 * DeepInfra, BotHub, Cloud.ru — real answers; DeepSeek, Anthropic, xAI — the examples of their documentation (a key is
 * needed for a real one). Prices are for 1M tokens in the service's own currency — the list never tells it, the service's
 * description (`ServiceInfo.currency`) does; models.dev's are in dollars.
 */
import { ROUTE_TAG_RE, THINK_LEVELS, type CatalogModel, type FieldSource, type ModelField, type ModelPrice, type PriceCurrency, type ProviderEndpoint, type ThinkLevel } from '../../shared/api.js';
import { NO_PRICE, type GetJson, type ServiceInfo } from './types.js';

/**
 * A model of a list with what the list tells beyond `CatalogModel` (proposed to move into `CatalogModel`, see the
 * report of T-134): `anthropic` — the service takes it at its Anthropic address (OpenRouter `endpoints`, Cloud.ru
 * `metadata.endpoints`, DeepInfra's tag `cc-native`), absent — the list does not say; `default_level` — the level the
 * service uses when none is asked; `sources` — where each known field came from.
 */
export interface ListedModel extends CatalogModel {
  anthropic?: boolean;
  default_level?: ThinkLevel | null;
  sources?: Partial<Record<ModelField, FieldSource>>;
}

/** Non-enumerable marker set when a catalog explicitly declares reasoning unsupported (`capabilities.reasoning.supported === false`). */
const NO_REASONING = Symbol('noReasoning');

function markNoReasoning(m: ListedModel): void {
  Object.defineProperty(m, NO_REASONING, { value: true, enumerable: false, configurable: true });
}

const isNoReasoning = (m: ListedModel): boolean => (m as ListedModel & { [NO_REASONING]?: boolean })[NO_REASONING] === true;

/** Non-chat model id heuristic for abbreviated catalog entries without `type`/`modalities` metadata (m5, T-371). */
const OPENCODE_NON_CHAT_ID_RE = /(embed|whisper|tts|speech|audio|image|video|dall-e|rerank|moderation|ocr|transcri|vision-only|guard)/i;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** `at(o, 'top_provider.max_completion_tokens')` */
function at(o: unknown, path: string): unknown {
  let v = o;
  for (const k of path.split('.')) {
    if (!isObj(v)) return undefined;
    v = v[k];
  }
  return v;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** A count of tokens: a positive number or a numeric string; 0 and the rest — not known. */
function tokens(v: unknown): number | null {
  const n = typeof v === 'string' && v.trim() ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

/** Float noise off: 0.0000000699 × 1e6 is 0.0699, not 0.06989999999999999. */
const tidy = (n: number) => Number(n.toPrecision(12));

/** A price × `scale` (to 1M tokens); a negative one (OpenRouter's routers: "-1") — not known; 0 — free. */
function amount(v: unknown, scale: number): number | null {
  const n = typeof v === 'string' ? (v.trim() ? Number(v) : NaN) : v;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? tidy(n * scale) : null;
}

const emptyPrice = (p: ModelPrice) => p.input == null && p.output == null && p.cache_read == null && p.cache_write == null;

/** The array of models of a list answer: `{data:[…]}` (OpenAI, Anthropic), `{models:[…]}` (Gemini) or a bare array; null — not a list. */
function listItems(json: unknown): unknown[] | null {
  if (Array.isArray(json)) return json;
  if (!isObj(json)) return null;
  for (const k of ['data', 'models']) if (Array.isArray(json[k])) return json[k] as unknown[];
  return null;
}

// ---------- thinking levels ------------------------------------------------------------------------------------------

/** The words services use for a level; `none`/`disabled` — thinking off, `ultra` — DeepSeek's and Ark's name past `max`. */
const LEVEL_WORDS: Record<string, ThinkLevel> = {
  none: 'off',
  off: 'off',
  disabled: 'off',
  minimal: 'minimal',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'max',
  ultra: 'max',
};

export function toLevel(v: unknown): ThinkLevel | null {
  return typeof v === 'string' ? (LEVEL_WORDS[v.trim().toLowerCase()] ?? null) : null;
}

/** Shallow → deep as `THINK_LEVELS`, once each. */
export function orderLevels(levels: Iterable<ThinkLevel | null>): ThinkLevel[] {
  const set = new Set(levels);
  return THINK_LEVELS.filter((l) => set.has(l));
}

/** An array of level words → the levels; null — not an array (unknown words are dropped: `instant`, `default`). */
function levelList(v: unknown): ThinkLevel[] | null {
  return Array.isArray(v) ? orderLevels(v.map(toLevel)) : null;
}

/**
 * `reasoning_options` of Vercel and models.dev, three kinds: `effort` — its values; `toggle` — thinking can be turned
 * off (`off`); `budget_tokens` — a budget (`min: 0` turns it off). A model with no `effort` whose thinking is only
 * turned on (`toggle`, `budget_tokens`) gets `high` for «on»: Claude Code then asks the default thinking, which such a
 * model takes; its depth is not controlled.
 */
export function levelsOfOptions(v: unknown): ThinkLevel[] {
  if (!Array.isArray(v)) return [];
  if (v.every((x) => typeof x === 'string')) return levelList(v) ?? [];
  const out: ThinkLevel[] = [];
  let effort = false;
  let on = false;
  for (const o of v) {
    if (!isObj(o)) continue;
    if (o.type === 'effort') {
      const ls = levelList(o.values) ?? [];
      if (ls.some((l) => l !== 'off')) effort = true;
      out.push(...ls);
    } else if (o.type === 'toggle') {
      on = true;
      out.push('off');
    } else if (o.type === 'budget_tokens') {
      on = true;
      if (o.min === 0) out.push('off');
    }
  }
  if (on && !effort) out.push('high');
  return orderLevels(out);
}

function apiParam(o: Obj, code: string): Obj | null {
  const ps = o.apiParams;
  return Array.isArray(ps) ? ((ps.find((p) => isObj(p) && p.code === code) as Obj | undefined) ?? null) : null;
}

/** The levels a list entry names, by the forms services use; [] — none named. */
function levelsOf(o: Obj): { levels: ThinkLevel[]; default_level: ThinkLevel | null; unsupported?: true } {
  // OpenRouter: `reasoning.supported_efforts` (`mandatory` — `none` is refused)
  const r = o.reasoning;
  if (isObj(r)) {
    const ls = levelList(r.supported_efforts) ?? levelList(r.supported_levels);
    if (ls) return { levels: r.mandatory === true ? ls.filter((l) => l !== 'off') : ls, default_level: toLevel(r.default_effort ?? r.default_level) };
  }
  // flat arrays: `supported_reasoning_efforts`, xAI `capabilities.reasoning_effort`, DeepSeek `effort.supported_levels`
  const flat: [string, string][] = [
    ['supported_reasoning_efforts', 'default_reasoning_effort'],
    ['reasoning_efforts', 'default_reasoning_effort'],
    ['capabilities.reasoning_effort', 'capabilities.default_reasoning_effort'],
    ['effort.supported_levels', 'effort.default_level'],
  ];
  for (const [p, d] of flat) {
    const ls = levelList(at(o, p));
    if (ls) return { levels: ls, default_level: toLevel(at(o, d)) };
  }
  // Vercel, models.dev: `reasoning_options`
  if (Array.isArray(o.reasoning_options)) return { levels: levelsOfOptions(o.reasoning_options), default_level: null };
  // BotHub: `apiParams[{code:'reasoning_effort', enum, default}]`
  const ap = apiParam(o, 'reasoning_effort');
  if (ap) return { levels: levelList(ap.enum) ?? [], default_level: toLevel(ap.default) };
  // OpenCode V2 / models.dev v2: `capabilities.reasoning.{supported, effort, toggle, budget, default}`
  const capR = at(o, 'capabilities.reasoning');
  if (isObj(capR)) {
    if (capR.supported === false) return { levels: [], default_level: null, unsupported: true };
    const effort = levelList(capR.effort) ?? [];
    const out: ThinkLevel[] = [...effort];
    if (capR.toggle === true) out.push('off');
    if (!effort.some((l) => l !== 'off') && (capR.toggle === true || isObj(capR.budget))) {
      out.push('high');
      if (isObj(capR.budget) && capR.budget.min === 0) out.push('off');
    }
    if (out.length) {
      const defObj = isObj(capR.default) ? capR.default : null;
      const def = defObj?.type === 'effort' ? toLevel(defObj.value) : toLevel(capR.default);
      return { levels: orderLevels(out), default_level: def };
    }
  }
  // Anthropic: `capabilities.effort.<level>.supported`, `capabilities.thinking.types.disabled.supported`
  const caps = o.capabilities;
  if (isObj(caps) && (isObj(caps.effort) || isObj(caps.thinking))) {
    const effort = caps.effort;
    const ls: ThinkLevel[] = isObj(effort) ? THINK_LEVELS.filter((l) => at(effort, `${l}.supported`) === true) : [];
    if (!ls.length && at(caps, 'thinking.supported') === true) ls.push('high');
    if (ls.length && at(caps, 'thinking.types.disabled.supported') === true) ls.push('off');
    return { levels: orderLevels(ls), default_level: null };
  }
  return { levels: [], default_level: null };
}

// ---------- the table of common field names -----------------------------------------------------------------------

/** The window: the first one known wins. */
const WINDOW = [
  'context_length',
  'context_window',
  'max_context_length',
  'max_input_tokens',
  'input_token_limit',
  'inputTokenLimit',
  'max_model_len',
  'contextLength',
  'contextTokens',
  'context_size',
  'max_context_tokens',
  'top_provider.context_length',
  'limits.context',
  'limit.context',
  'metadata.context_length',
  'metadata.context_window',
];

/** The longest answer. `max_tokens` is not here: it is the output of Anthropic and Vercel and the window of DeepInfra — see `outputOf`. */
const OUTPUT = [
  'max_completion_tokens',
  'max_output_tokens',
  'output_token_limit',
  'outputTokenLimit',
  'maxOutputTokens',
  'max_output',
  'top_provider.max_completion_tokens',
  'limits.output',
  'limit.output',
  'metadata.max_output_tokens',
  'metadata.max_completion_tokens',
];

/**
 * Prices: the field, the path and how much one unit of the value is of the price for 1M tokens. `auto` — a string is
 * per token (Vercel: `"0.000004"`), a number per 1M (Hugging Face: `1.4`). The first one known wins per field.
 */
const PRICES: { f: keyof ModelPrice; p: string; scale: number | 'auto' }[] = [
  // per token, strings: OpenRouter
  { f: 'input', p: 'pricing.prompt', scale: 1e6 },
  { f: 'output', p: 'pricing.completion', scale: 1e6 },
  { f: 'cache_read', p: 'pricing.input_cache_read', scale: 1e6 },
  { f: 'cache_write', p: 'pricing.input_cache_write', scale: 1e6 },
  // `input`/`output`: Vercel (per token, strings), Hugging Face and others (per 1M, numbers)
  { f: 'input', p: 'pricing.input', scale: 'auto' },
  { f: 'output', p: 'pricing.output', scale: 'auto' },
  { f: 'cache_read', p: 'pricing.cache_read', scale: 'auto' },
  { f: 'cache_write', p: 'pricing.cache_write', scale: 'auto' },
  // per 1M, numbers: DeepInfra's OpenAI list, models.dev's `cost`, Cloud.ru's `metadata.*_cost`
  { f: 'input', p: 'pricing.input_tokens', scale: 1 },
  { f: 'output', p: 'pricing.output_tokens', scale: 1 },
  { f: 'cache_read', p: 'pricing.cache_read_tokens', scale: 1 },
  { f: 'input', p: 'metadata.pricing.input_tokens', scale: 1 },
  { f: 'output', p: 'metadata.pricing.output_tokens', scale: 1 },
  { f: 'cache_read', p: 'metadata.pricing.cache_read_tokens', scale: 1 },
  { f: 'input', p: 'cost.input', scale: 1 },
  { f: 'output', p: 'cost.output', scale: 1 },
  { f: 'cache_read', p: 'cost.cache_read', scale: 1 },
  { f: 'cache_write', p: 'cost.cache_write', scale: 1 },
  // per 1M, numbers: OpenCode V2 / models.dev v2 (`cost.text.*`)
  { f: 'input', p: 'cost.text.input.price', scale: 1 },
  { f: 'output', p: 'cost.text.output.price', scale: 1 },
  { f: 'cache_read', p: 'cost.text.input.cache.read', scale: 1 },
  { f: 'cache_write', p: 'cost.text.input.cache.write', scale: 1 },
  { f: 'input', p: 'metadata.prompt_tokens_cost', scale: 1 },
  { f: 'output', p: 'metadata.generated_tokens_cost', scale: 1 },
  { f: 'cache_read', p: 'metadata.cache_read_tokens_cost', scale: 1 },
  { f: 'cache_write', p: 'metadata.cache_write_tokens_cost', scale: 1 },
  { f: 'cache_write', p: 'metadata.cache_write_5m_tokens_cost', scale: 1 },
  // cents per token: DeepInfra's `/models/list`
  { f: 'input', p: 'pricing.cents_per_input_token', scale: 1e4 },
  { f: 'output', p: 'pricing.cents_per_output_token', scale: 1e4 },
  // cents per 100M tokens: xAI
  { f: 'input', p: 'prompt_text_token_price', scale: 1e-4 },
  { f: 'output', p: 'completion_text_token_price', scale: 1e-4 },
  { f: 'cache_read', p: 'cached_prompt_text_token_price', scale: 1e-4 },
];

function priceOf(o: Obj): ModelPrice {
  const price: ModelPrice = { ...NO_PRICE };
  for (const { f, p, scale } of PRICES) {
    if (price[f] != null) continue;
    const v = at(o, p);
    price[f] = amount(v, scale === 'auto' ? (typeof v === 'string' ? 1e6 : 1) : scale);
  }
  // OpenCode V2: `cost.text.input.cache.write` may be a TTL map (`{"5m":1.875,"1h":3}` or `{"30m":0.125,"12h":0.25}`)
  if (price.cache_write == null) {
    const cw = at(o, 'cost.text.input.cache.write');
    if (isObj(cw)) {
      const picked =
        amount(cw['5m'], 1) ??
        amount(cw['30m'], 1) ??
        Object.values(cw)
          .map((x) => amount(x, 1))
          .filter((x): x is number => x != null)
          .sort((a, b) => a - b)[0] ??
        null;
      if (picked != null) price.cache_write = picked;
    }
  }
  // DeepInfra: the cache as a share of the input
  const input = price.input;
  if (input != null) {
    const read = at(o, 'pricing.rate_per_input_token_cached');
    const write = at(o, 'pricing.rate_per_input_token_cache_write');
    if (price.cache_read == null && typeof read === 'number' && read >= 0) price.cache_read = tidy(input * read);
    if (price.cache_write == null && typeof write === 'number' && write >= 0) price.cache_write = tidy(input * write);
  }
  return price;
}

function firstTokens(o: Obj, paths: readonly string[]): number | null {
  for (const p of paths) {
    const n = tokens(at(o, p));
    if (n != null) return n;
  }
  return null;
}

/**
 * The output: the named fields, BotHub's `apiParams` `max_tokens`, then `max_tokens` — the output when it is less than the
 * window, or when the entry is of Anthropic's shape (`max_input_tokens`) and the window is not known; equal to the window
 * it is the window (DeepInfra) and tells nothing of the output.
 */
function outputOf(o: Obj, context: number | null): number | null {
  const named = firstTokens(o, OUTPUT) ?? tokens(apiParam(o, 'max_tokens')?.maximum);
  if (named != null) return named;
  const mt = tokens(o.max_tokens) ?? tokens(at(o, 'metadata.max_tokens'));
  if (mt == null) return null;
  if (context != null) return mt < context ? mt : null;
  return 'max_input_tokens' in o ? mt : null;
}

/** Marks the fields a list told as `list`. */
function fromList(m: ListedModel): ListedModel {
  const s: Partial<Record<ModelField, FieldSource>> = {};
  if (m.name !== m.id) s.name = 'list';
  if (m.context != null) s.context = 'list';
  if (m.output != null) s.output = 'list';
  if (!emptyPrice(m.price)) s.price = 'list';
  if (m.levels.length) s.levels = 'list';
  if (m.default_level) s.default_level = 'list';
  m.sources = s;
  return m;
}

/** One entry of a list by the table of common names; null — not a model (no id). */
function genericModel(o: Obj): ListedModel | null {
  const raw = str(o.id) ?? str(o.model_name) ?? str(o.key) ?? str(o.model) ?? str(o.name);
  if (!raw) return null;
  const id = raw.replace(/^models\//, '');
  const name = str(o.display_name) ?? str(o.displayName) ?? str(o.label) ?? (str(o.id) ? str(o.name) : null) ?? str(at(o, 'metadata.name')) ?? id;
  let context = firstTokens(o, WINDOW);
  const limitInput = tokens(at(o, 'limit.input'));
  if (limitInput != null && (context == null || limitInput < context)) context = limitInput;
  const { levels, default_level, unsupported } = levelsOf(o);
  const model: ListedModel = {
    id,
    name,
    context,
    output: outputOf(o, context),
    price: priceOf(o),
    levels,
    default_level: default_level && (!levels.length || levels.includes(default_level)) ? default_level : null,
  };
  if (unsupported) markNoReasoning(model);
  return model;
}

/**
 * The general reading of a model list: `{data:[…]}` of OpenAI and Anthropic shape, `{models:[…]}` or a bare array, the
 * fields by the table of common names — the window (`context_length`, `context_window`, `max_context_length`,
 * `max_input_tokens`, `input_token_limit`, `max_model_len`, `limits.context`…), the output (`max_completion_tokens`,
 * `max_output_tokens`, `output_token_limit`, `top_provider.max_completion_tokens`…), the prices (per token as strings
 * like OpenRouter's `pricing.prompt`, per 1M as numbers like `pricing.input`, xAI's cents per 100M) and the levels
 * (`reasoning.supported_efforts`, `supported_reasoning_efforts`, `reasoning_options`, Anthropic's `capabilities`…) in
 * the order of `THINK_LEVELS`, `none`/`disabled` → `off`. Not a list — [].
 */
export function parseModelsList(json: unknown): ListedModel[] {
  const out: ListedModel[] = [];
  const seen = new Set<string>();
  for (const it of listItems(json) ?? []) {
    if (!isObj(it)) continue;
    const m = genericModel(it);
    if (!m || seen.has(m.id)) continue;
    seen.add(m.id);
    out.push(fromList(m));
  }
  return out;
}

// ---------- the readers of the services' own lists ----------------------------------------------------------------

/** A reader of one service's list: its entries go through the general table, `adjust` adds what is its own (null — skip it). */
function readWith(json: unknown, adjust: (m: ListedModel, o: Obj) => ListedModel | null): ListedModel[] {
  const out: ListedModel[] = [];
  const seen = new Set<string>();
  for (const it of listItems(json) ?? []) {
    if (!isObj(it)) continue;
    const g = genericModel(it);
    const m = g && adjust(g, it);
    if (!m || seen.has(m.id)) continue;
    seen.add(m.id);
    out.push(fromList(m));
  }
  return out;
}

const textOut = (o: Obj) => {
  const outs = at(o, 'architecture.output_modalities');
  return !Array.isArray(outs) || outs.includes('text');
};

/**
 * OpenRouter `GET /api/v1/models` (no key): `context_length`, `top_provider.max_completion_tokens`, `pricing.*` per token
 * as strings, `reasoning.supported_efforts`/`default_effort`/`mandatory`; `endpoints` with `/api/v1/messages` — the model
 * goes at the Anthropic address (`anthropic: true`); the others stay in the list.
 */
export function readOpenRouter(json: unknown): ListedModel[] {
  return readWith(json, (m, o) => {
    if (!textOut(o)) return null;
    const eps = o.endpoints;
    if (Array.isArray(eps) && eps.length) m.anthropic = eps.includes('/api/v1/messages');
    return m;
  });
}

/**
 * OpenRouter `GET /api/v1/models/{model}/endpoints` (no key, T-141): a model's suppliers — `tag` (what `provider.order`
 * takes), `provider_name`, `quantization`, `context_length`, `max_completion_tokens`, `pricing.*` per token as strings,
 * `uptime_last_30m`, `status` (below 0 — failing), `supported_parameters` (`tools`, `reasoning`),
 * `supports_implicit_caching`; cheapest input first, then output. Followed the answer of 31.10.2026 (42 suppliers of
 * DeepSeek V4.1 Flash). Not that shape — [].
 */
export function readEndpoints(json: unknown): ProviderEndpoint[] {
  const data = isObj(json) && isObj(json.data) ? json.data : null;
  const list = data && Array.isArray(data.endpoints) ? data.endpoints : [];
  const out: ProviderEndpoint[] = [];
  for (const e of list) {
    if (!isObj(e)) continue;
    const tag = str(e.tag);
    if (!tag || !ROUTE_TAG_RE.test(tag) || out.some((x) => x.tag === tag)) continue;
    const params = Array.isArray(e.supported_parameters) ? e.supported_parameters.filter((x): x is string => typeof x === 'string') : [];
    const quant = str(e.quantization);
    const uptime = typeof e.uptime_last_30m === 'number' && Number.isFinite(e.uptime_last_30m) ? Math.max(0, Math.min(100, e.uptime_last_30m)) : null;
    out.push({
      tag,
      name: str(e.provider_name) ?? tag.split('/')[0],
      quantization: quant && quant !== 'unknown' ? quant : null,
      context: tokens(e.context_length),
      output: tokens(e.max_completion_tokens),
      price: {
        input: amount(at(e, 'pricing.prompt'), 1e6),
        output: amount(at(e, 'pricing.completion'), 1e6),
        cache_read: amount(at(e, 'pricing.input_cache_read'), 1e6),
        cache_write: amount(at(e, 'pricing.input_cache_write'), 1e6),
      },
      uptime,
      down: typeof e.status === 'number' && e.status < 0,
      tools: params.includes('tools'),
      reasoning: params.includes('reasoning') || params.includes('reasoning_effort'),
      cache: e.supports_implicit_caching === true || at(e, 'pricing.input_cache_read') != null,
    });
  }
  const cost = (n: number | null) => (n == null ? Infinity : n);
  return out.sort((a, b) => cost(a.price.input) - cost(b.price.input) || cost(a.price.output) - cost(b.price.output) || a.tag.localeCompare(b.tag));
}

/** Vercel `GET /v1/models` (no key): the language models; `max_tokens` is the output, `pricing.*` per token as strings, `reasoning_options`. */
export function readVercel(json: unknown): ListedModel[] {
  return readWith(json, (m, o) => {
    if (o.type != null && o.type !== 'language') return null;
    if (m.output == null) m.output = tokens(o.max_tokens);
    return m;
  });
}

/**
 * Hugging Face `GET https://router.huggingface.co/v1/models` (no key): the fields are per provider (`providers[]`). The
 * window — the least of the live providers' (a request without a suffix may go to any of them); the prices — of the
 * fastest provider with prices (`throughput`): the default `:fastest` takes it. No output, no cache prices, no levels.
 */
export function readHuggingFace(json: unknown): ListedModel[] {
  return readWith(json, (m, o) => {
    if (!textOut(o)) return null;
    const live = (Array.isArray(o.providers) ? o.providers : []).filter((p): p is Obj => isObj(p) && (p.status == null || p.status === 'live'));
    const windows = live.map((p) => tokens(p.context_length)).filter((n): n is number => n != null);
    m.context = windows.length ? Math.min(...windows) : null;
    const priced = live.filter((p) => isObj(p.pricing));
    const fastest = priced.reduce<Obj | null>((a, p) => (!a || (Number(p.throughput) || 0) > (Number(a.throughput) || 0) ? p : a), null);
    m.price = fastest ? { ...NO_PRICE, input: amount(at(fastest, 'pricing.input'), 1), output: amount(at(fastest, 'pricing.output'), 1) } : { ...NO_PRICE };
    return m;
  });
}

/**
 * DeepInfra `GET https://api.deepinfra.com/models/list` (no key): the `text-generation` models not deprecated;
 * `max_tokens` is the window there; the prices in cents per token, the cache as a share of the input
 * (`rate_per_input_token_cached`); the tag `cc-native` — the model goes at the Anthropic address [the tag's meaning is
 * not documented]. No output, no levels (only the tags `reasoning`, `can-disable-reasoning`).
 */
export function readDeepInfra(json: unknown): ListedModel[] {
  return readWith(json, (m, o) => {
    if (o.type != null && o.type !== 'text-generation') return null;
    if (o.deprecated) return null;
    m.context = tokens(o.max_tokens) ?? m.context;
    m.output = null;
    if (Array.isArray(o.tags) && o.tags.includes('cc-native')) m.anthropic = true;
    return m;
  });
}

/**
 * Cloud.ru `GET https://foundation-models.api.cloud.ru/v1/models` (no key): the language models; the prices in rubles
 * for 1M with VAT (`metadata.prompt_tokens_cost`…); `metadata.endpoints` with `/v1/messages` — the Anthropic address.
 * No output (`max_model_len` is the window), no levels (only `reasoning`, `reasoning_optional`).
 */
export function readCloudRu(json: unknown): ListedModel[] {
  return readWith(json, (m, o) => {
    const type = at(o, 'metadata.type');
    if (type != null && type !== 'llm' && type !== 'image+text-to-text') return null;
    const eps = at(o, 'metadata.endpoints');
    if (Array.isArray(eps)) m.anthropic = eps.some((e) => isObj(e) && e.path === '/v1/messages');
    return m;
  });
}

/**
 * DeepSeek `GET https://api.deepseek.com/models` (a key): `context_window`, `max_output_tokens`, `effort.supported_levels`
 * (without `none`) and `default_level`; thinking can be turned off on every model (`thinking: disabled`) — `off` added.
 * No prices. [Read by the example of the documentation: no key to get a real answer.]
 */
export function readDeepSeek(json: unknown): ListedModel[] {
  return readWith(json, (m) => {
    if (m.levels.length) m.levels = orderLevels(['off', ...m.levels]);
    return m;
  });
}

/**
 * OpenCode V2 (`GET /inference/go/v1/models` and `GET /inference/v1/models`, T-371): text chat models only
 * (`type === 'chat'`, `modalities.output` includes `'text'`), skipping free-only models (`*-free` or zero-price models
 * outside Go — OpenCode returns HTTP 403 for them outside the OpenCode app). Every text model is served through
 * OpenCode's Anthropic address (`anthropic: true`).
 */
export function readOpenCode(json: unknown): ListedModel[] {
  return readWith(json, (m, o) => {
    if (o.type != null) {
      if (o.type !== 'chat') return null;
    } else if (OPENCODE_NON_CHAT_ID_RE.test(m.id)) {
      return null;
    }
    const outs = at(o, 'modalities.output');
    if (Array.isArray(outs) && !outs.includes('text')) return null;
    const isGo = isObj(o.go);
    const zeroPrice = !emptyPrice(m.price) && (m.price.input ?? 0) === 0 && (m.price.output ?? 0) === 0;
    if (m.id.endsWith('-free') || (!isGo && (zeroPrice || o.free === true || o.tier === 'free'))) return null;
    // Mark Anthropic compatibility only when entry metadata confirms text chat (m5: abbreviated entries stay undecided)
    if (o.type === 'chat' || (Array.isArray(outs) && outs.includes('text'))) m.anthropic = true;
    return m;
  });
}

/**
 * BotHub `GET https://bothub.chat/api/v2/model/list/compact` (no key): groups of models with `children`; the text models
 * (`TEXT_TO_TEXT`) open to the API; `contextLength`, `apiParams` `max_tokens.maximum` (the output) and `reasoning_effort`
 * (`enum`, `default`). Its own `pricing` is an inner base, not the price — the prices come from `bothubPrices`.
 */
export function readBotHub(json: unknown): ListedModel[] {
  const leaves: Obj[] = [];
  for (const g of listItems(json) ?? []) {
    if (!isObj(g)) continue;
    const kids = Array.isArray(g.children) ? g.children.filter(isObj) : [];
    leaves.push(...kids);
  }
  return readWith(leaves, (m, o) => {
    const features = Array.isArray(o.features) ? o.features : [];
    if (!features.includes('TEXT_TO_TEXT') || o.disabledApi === true) return null;
    m.price = { ...NO_PRICE };
    return m;
  });
}

/**
 * BotHub `GET /api/v2/pricing/models` (no key — the dearest plan; with the key — the plan of the account): `prices[]` of
 * `per_1m_tokens` with `rub` and `usd`; the currency picks which. Fills the prices of `models` in place.
 */
export function bothubPrices(models: ListedModel[], json: unknown, currency: PriceCurrency): void {
  const col = currency === 'RUB' ? 'rub' : currency === 'USD' ? 'usd' : null;
  if (!col || !isObj(json) || !Array.isArray(json.models)) return;
  const byId = new Map<string, Obj>();
  for (const x of json.models) if (isObj(x) && typeof x.id === 'string') byId.set(x.id, x);
  const keys: Record<string, keyof ModelPrice> = { input: 'input', output: 'output', cache_read: 'cache_read', cache_write: 'cache_write' };
  for (const m of models) {
    const entry = byId.get(m.id);
    if (!entry || !Array.isArray(entry.prices)) continue;
    const price: ModelPrice = { ...NO_PRICE };
    for (const p of entry.prices) {
      if (!isObj(p) || p.unit !== 'per_1m_tokens' || typeof p.key !== 'string' || !(p.key in keys)) continue;
      price[keys[p.key]] = amount(p[col], 1);
    }
    if (emptyPrice(price)) continue;
    m.price = price;
    m.sources = { ...m.sources, price: 'list' };
  }
}

// ---------- reading a service's list ---------------------------------------------------------------------------------

const DEFAULT_URL: Partial<Record<ServiceInfo['catalog'], string>> = {
  openrouter: 'https://openrouter.ai/api/v1/models',
  vercel: 'https://ai-gateway.vercel.sh/v1/models',
  deepinfra: 'https://api.deepinfra.com/models/list',
  bothub: 'https://bothub.chat/api/v2/model/list/compact',
  cloudru: 'https://foundation-models.api.cloud.ru/v1/models',
  huggingface: 'https://router.huggingface.co/v1/models',
  deepseek: 'https://api.deepseek.com/models',
  opencode: 'https://opencode.ai/inference/v1/models',
};

const READERS: Partial<Record<ServiceInfo['catalog'], (json: unknown) => ListedModel[]>> = {
  openrouter: readOpenRouter,
  vercel: readVercel,
  deepinfra: readDeepInfra,
  bothub: readBotHub,
  cloudru: readCloudRu,
  huggingface: readHuggingFace,
  deepseek: readDeepSeek,
  opencode: readOpenCode,
  models: parseModelsList,
};

/** The general list's addresses: `{base}/models` for a root of a version (`…/v1`, `…/v1beta/openai`), else `{base}/v1/models`, then `{base}/models`. */
function listUrls(base: string): string[] {
  const b = base.trim().replace(/\/+$/, '');
  return /\/v\d+[a-z0-9]*$|\/openai$/i.test(b) ? [`${b}/models`] : [`${b}/v1/models`, `${b}/models`];
}

/** `catalog_url` absolute — as is; starting with `/` — on the host of `base` (one service on many hosts: a region). */
function resolveUrl(url: string, base: string): string {
  if (!url.startsWith('/')) return url;
  try {
    return new URL(url, base).href;
  } catch {
    return url;
  }
}

/** Why a list was not got, for the person: the most telling of the attempts. */
interface Miss {
  rank: number;
  why: string;
}

function missOfStatus(status: number, key: string | null): Miss {
  if (status === 401) return { rank: 6, why: `сервис ответил 401 — ${key ? 'ключ не подошёл' : 'нужен ключ'}` };
  if (status === 403) return { rank: 6, why: 'сервис ответил 403 — доступ запрещён: у ключа нет прав или сервис закрыт для этой страны' };
  if (status === 402) return { rank: 5, why: 'сервис ответил 402 — на счёте нет денег' };
  if (status === 429) return { rank: 4, why: 'сервис ответил 429 — слишком много запросов, повторите позже' };
  if (status >= 500) return { rank: 3, why: `сервис ответил ${status} — сбой на стороне сервиса` };
  if (status === 404) return { rank: 1, why: 'сервис ответил 404 — по этому адресу списка нет' };
  return { rank: 2, why: `сервис ответил ${status}` };
}

/**
 * GET the attempts in turn; the first answer 2xx with a list wins. None — `Error` with the words for the person:
 * «список моделей не получен: сервис ответил 401 — ключ не подошёл».
 */
async function fetchList(get: GetJson, attempts: { url: string; headers: Record<string, string> }[], key: string | null): Promise<unknown> {
  let miss: Miss | null = null;
  const note = (m: Miss) => {
    if (!miss || m.rank > miss.rank) miss = m;
  };
  for (const a of attempts) {
    let r: { status: number; json: unknown };
    try {
      r = await get(a.url, a.headers);
    } catch (e) {
      note({ rank: 0, why: `сервис не ответил (${e instanceof Error ? e.message : String(e)})` });
      continue;
    }
    if (r.status >= 200 && r.status < 300) {
      if (listItems(r.json)) return r.json;
      note({ rank: 2.5, why: 'ответ не похож на список моделей' });
      continue;
    }
    note(missOfStatus(r.status, key));
  }
  throw new Error(`список моделей не получен: ${(miss as Miss | null)?.why ?? 'адреса списка нет'}`);
}

function cloneModel(m: CatalogModel): ListedModel {
  const l = m as ListedModel;
  return { ...l, price: { ...m.price }, levels: [...m.levels], ...(l.sources ? { sources: { ...l.sources } } : {}) };
}

/**
 * The service's models for «Добавить модель»: the reader of `s.catalog` (an unknown service — the general list
 * `{base}/v1/models`, with the key as `Authorization: Bearer`, then as `x-api-key` with `anthropic-version`), the
 * models of the description (`s.models`) filling what the list lacks by the same id — or standing for the list when the
 * service lists nothing. `source` — in words for the person. The list not got (network, 4xx, 5xx, not a list) — `Error`
 * with the words for the person. BotHub's prices are a second request: it failing leaves the models without prices.
 */
export async function readCatalog(
  s: ServiceInfo | null,
  base: string,
  key: string | null,
  get: GetJson,
): Promise<{ models: ListedModel[]; source: string }> {
  const kind = s?.catalog ?? 'models';
  const auth: Record<string, string> = key ? { Authorization: `Bearer ${key}` } : {};
  let models: ListedModel[] = [];
  if (kind !== 'none') {
    const fixed = s?.catalog_url ? resolveUrl(s.catalog_url, base) : DEFAULT_URL[kind];
    const urls = fixed ? [fixed] : listUrls(base);
    const headerSets: Record<string, string>[] =
      kind === 'models' && key ? [auth, { 'x-api-key': key, 'anthropic-version': '2023-06-01' }] : [auth];
    const attempts = urls.flatMap((url) => headerSets.map((headers) => ({ url, headers })));
    const json = await fetchList(get, attempts, key);
    models = (READERS[kind] ?? parseModelsList)(json);
    if (kind === 'bothub') {
      try {
        const r = await get(new URL('/api/v2/pricing/models', attempts[0].url).href, auth);
        if (r.status >= 200 && r.status < 300) bothubPrices(models, r.json, s?.currency ?? 'RUB');
      } catch {
        // the prices stay unknown: the list itself is got
      }
    }
  }
  const known = s?.models ?? [];
  if (!models.length) {
    return known.length
      ? { models: known.map(cloneModel), source: 'описание сервиса' }
      : { models: [], source: kind === 'none' ? 'сервис не отдаёт список моделей' : 'список сервиса' };
  }
  let used = false;
  if (known.length) {
    const byId = new Map(known.map((k) => [k.id.toLowerCase(), k]));
    models = models.map((x) => {
      const k = byId.get(x.id.toLowerCase());
      if (!k) return x;
      used = true;
      return fillFrom(x, k, 'service');
    });
  }
  return { models, source: used ? 'список сервиса и описание сервиса' : 'список сервиса' };
}

// ---------- filling the gaps ---------------------------------------------------------------------------------------

/**
 * `base` with its empty fields (null, [], a price with nothing known) taken from `more`; known ones are never replaced.
 * The price is one field (one source, as `ProviderModel.sources` has it): taken whole, only when `base` knows none of
 * its four parts — a service's input price and another source's cache price never mix. The name is taken when `base`
 * has only its id for one. A default level not among the levels is dropped. `source` given — the fields taken are
 * marked with it in `sources`.
 */
export function fillFrom<T extends CatalogModel>(base: T, more: Partial<ListedModel> | null, source?: FieldSource): T {
  if (!more) return base;
  const out = { ...base, price: { ...base.price }, levels: [...base.levels] } as T & ListedModel;
  const mark = (f: ModelField) => {
    if (source) out.sources = { ...(out.sources ?? {}), [f]: source };
  };
  if ((!out.name || out.name === out.id) && more.name && more.name !== out.id) {
    out.name = more.name;
    mark('name');
  }
  if (out.context == null && more.context != null) {
    out.context = more.context;
    mark('context');
  }
  if (out.output == null && more.output != null) {
    out.output = more.output;
    mark('output');
  }
  if (emptyPrice(out.price) && more.price && !emptyPrice(more.price)) {
    out.price = { ...more.price };
    mark('price');
  }
  if (!out.levels.length && more.levels?.length) {
    out.levels = [...more.levels];
    mark('levels');
  }
  if (out.default_level == null && more.default_level) {
    out.default_level = more.default_level;
    mark('default_level');
  }
  if (out.anthropic === undefined && more.anthropic !== undefined) out.anthropic = more.anthropic;
  if (out.default_level && out.levels.length && !out.levels.includes(out.default_level)) out.default_level = null;
  return out;
}

// ---------- models.dev ----------------------------------------------------------------------------------------------

/** A model of models.dev: what `CatalogModel` takes of it. Prices in dollars for 1M. */
interface DevModel {
  provider: string;
  id: string;
  name: string | null;
  context: number | null;
  output: number | null;
  price: ModelPrice;
  levels: ThinkLevel[];
}

/** The three keys a model is found by, strict → loose: the id; the id without `author/`; that without a date at the end, in lower case, `.` and `_` as `-`. */
const KINDS = ['exact', 'bare', 'loose'] as const;
type Keys = Record<(typeof KINDS)[number], Map<string, DevModel[]>>;

export interface ModelsDevIndex {
  /** models.dev's provider id (`ServiceInfo.models_dev`) → its models by the three keys */
  providers: Map<string, Keys>;
  /** every provider's models by the three keys */
  all: Keys;
}

const keysNew = (): Keys => ({ exact: new Map(), bare: new Map(), loose: new Map() });

function put(k: Keys, kind: keyof Keys, key: string, d: DevModel): void {
  if (!key) return;
  const list = k[kind].get(key);
  if (!list) k[kind].set(key, [d]);
  else if (!list.includes(d)) list.push(d);
}

const bareId = (id: string) => id.slice(id.lastIndexOf('/') + 1);

/** The loose key: no date at the end (`-20250929`, `-2025-09-29`, Ark's `-260628`, `-0813`), lower case, `.`/`_` → `-`. */
function looseKey(id: string): string {
  return bareId(id.trim().toLowerCase())
    .replace(/[-_@](\d{8}|\d{4}-\d{2}-\d{2})$/, '')
    .replace(/-\d{6}$/, '')
    .replace(/-\d{4}$/, '')
    .replace(/[._]/g, '-');
}

/** A name asked: Claude Code's `[1m]` and the routing suffix (`:nitro`, `:cheapest`) are not part of the model. */
function queryKeys(id: string): Record<keyof Keys, string> {
  const plain = id.trim().replace(/\[1m\]$/i, '').replace(/:[^/]*$/, '');
  return { exact: id.trim().toLowerCase(), bare: bareId(plain.toLowerCase()), loose: looseKey(plain) };
}

/** The author of a model by its prefix or its name — models.dev's id of the maker, whose own entry is preferred. */
const AUTHORS: [RegExp, string][] = [
  [/^(anthropic|claude)/, 'anthropic'],
  [/^(openai|gpt|chatgpt|o\d)/, 'openai'],
  [/^(google|gemini|gemma)/, 'google'],
  [/^(x-ai|xai|grok)/, 'xai'],
  [/^deepseek/, 'deepseek'],
  [/^(qwen|qwq|qvq|alibaba)/, 'alibaba'],
  [/^(z-ai|zai|zhipu|glm)/, 'zai'],
  [/^(moonshot|kimi)/, 'moonshotai'],
  [/^(mistral|devstral|magistral|codestral|pixtral|ministral)/, 'mistral'],
  [/^minimax/, 'minimax'],
];

function authorOf(id: string): string | null {
  const parts = id.trim().toLowerCase().split('/');
  const tries = parts.length > 1 ? [parts[parts.length - 2], parts[parts.length - 1]] : [parts[0]];
  for (const t of tries) for (const [re, p] of AUTHORS) if (re.test(t)) return p;
  return null;
}

/** A models.dev entry → a model: supports both v1 (`cost.*`, `reasoning_options`) and v2 (`cost.text.*`, `capabilities.reasoning`) schemas (M3, T-371). */
function devModel(provider: string, id: string, o: Obj): DevModel {
  const context = tokens(at(o, 'limit.context'));
  const input = tokens(at(o, 'limit.input'));
  return {
    provider,
    id,
    name: str(o.name),
    context: input != null && (context == null || input < context) ? input : context,
    output: tokens(at(o, 'limit.output')),
    price: priceOf(o),
    levels: o.reasoning === false ? [] : levelsOf(o).levels,
  };
}

/**
 * The index of models.dev's `api.json` (`{ <provider>: { models: { <id>: { name, limit{context,output},
 * cost{input,output,cache_read,cache_write}, reasoning_options } } } }`): per provider and across all of them, by the
 * three keys; `canonical_model_id` adds the keys of the canonical name across all.
 */
export function modelsDevIndex(json: unknown): ModelsDevIndex {
  const idx: ModelsDevIndex = { providers: new Map(), all: keysNew() };
  if (!isObj(json)) return idx;
  for (const [pid, prov] of Object.entries(json)) {
    const models = isObj(prov) ? prov.models : null;
    if (!isObj(models)) continue;
    const mine = keysNew();
    idx.providers.set(pid, mine);
    for (const [mid, o] of Object.entries(models)) {
      if (!isObj(o)) continue;
      const id = str(o.id) ?? mid;
      const d = devModel(pid, id, o);
      const keys = { exact: id.toLowerCase(), bare: bareId(id.toLowerCase()), loose: looseKey(id) };
      for (const k of KINDS) {
        put(mine, k, keys[k], d);
        put(idx.all, k, keys[k], d);
      }
      const canon = str(o.canonical_model_id);
      if (canon) {
        put(idx.all, 'bare', bareId(canon.toLowerCase()), d);
        put(idx.all, 'loose', looseKey(canon), d);
      }
    }
  }
  return idx;
}

const allZero = (p: ModelPrice) => !emptyPrice(p) && [p.input, p.output, p.cache_read, p.cache_write].every((x) => x == null || x === 0);

/** How much a candidate knows: a price of zeros (a subscription plan, a free copy) counts for nothing. */
function filled(d: DevModel): number {
  const prices = allZero(d.price) ? 0 : [d.price.input, d.price.output, d.price.cache_read, d.price.cache_write].filter((x) => x != null).length;
  return (d.context != null ? 1 : 0) + (d.output != null ? 1 : 0) + (d.levels.length ? 1 : 0) + prices;
}

function partialOf(d: DevModel, foreign: boolean): Partial<ListedModel> {
  return {
    ...(d.name ? { name: d.name } : {}),
    context: d.context,
    output: d.output,
    // another provider's zeros are its plan or its free copy, not this model's price
    price: foreign && allZero(d.price) ? { ...NO_PRICE } : { ...d.price },
    levels: [...d.levels],
  };
}

/**
 * The fields models.dev knows of a model by its name. First at `provider` (models.dev's id of the service): the exact
 * id, then without `author/`, then the loose key (no date at the end, any case, `.` as `-`) — the first step with a hit
 * gives the entry knowing most. Else across all providers, every step at once, scored: the model's author's own entry
 * first (`deepseek/…` → `deepseek`: the maker's window and list price, not a reseller's), then the stricter key, then
 * the entry knowing most; a tie — the provider first by name, so the answer does not depend on the order of the file.
 * Ambiguity is so resolved, never left as null: the fields are marked as models.dev's and stay editable. A price of
 * zeros from another provider is dropped. Nothing found — null.
 */
export function modelsDevLookup(idx: ModelsDevIndex, modelId: string, provider?: string): Partial<CatalogModel> | null {
  if (!modelId.trim()) return null;
  const q = queryKeys(modelId);
  const own = provider ? idx.providers.get(provider) : undefined;
  if (own) {
    for (const k of KINDS) {
      const hits = own[k].get(q[k]);
      if (hits?.length) return partialOf(hits.reduce((a, d) => (filled(d) > filled(a) ? d : a)), false);
    }
  }
  const author = authorOf(modelId);
  let best: DevModel | null = null;
  let score = -1;
  for (let i = 0; i < KINDS.length; i++) {
    for (const d of idx.all[KINDS[i]].get(q[KINDS[i]]) ?? []) {
      const s = (d.provider === author ? 100 : 0) + (KINDS.length - i) * 10 + filled(d);
      if (s > score || (s === score && best !== null && d.provider < best.provider)) {
        best = d;
        score = s;
      }
    }
  }
  return best ? partialOf(best, best.provider !== provider) : null;
}

/**
 * Level 2 for one model after its list: what is still empty from models.dev (its prices are dollars — only for a
 * provider counting in dollars), then the levels of the service's description (`default_levels`) when nobody named any.
 */
export function completeModel(
  model: ListedModel,
  idx: ModelsDevIndex | null,
  s: ServiceInfo | null,
  currency: PriceCurrency = s?.currency ?? 'USD',
): ListedModel {
  let out = model;
  const noReasoning = isNoReasoning(model);
  const more = idx ? (modelsDevLookup(idx, model.id, s?.models_dev) as Partial<ListedModel> | null) : null;
  if (more) {
    const patch: Partial<ListedModel> = {
      ...(currency === 'USD' ? more : { ...more, price: undefined }),
      ...(noReasoning ? { levels: undefined, default_level: undefined } : {}),
    };
    out = fillFrom(out, patch, 'models.dev');
  }
  if (!noReasoning && !out.levels.length && s?.default_levels?.length) out = fillFrom(out, { levels: [...s.default_levels] }, 'service');
  if (noReasoning) markNoReasoning(out);
  return out;
}
