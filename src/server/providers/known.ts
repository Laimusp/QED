/** Built-in routing and model capabilities. Prices come from the provider, models.dev or a user override. */
import { NO_PRICE, type ServiceInfo } from './types.js';
import type { ListedModel } from './catalog.js';
import type { ModelField, ThinkLevel } from '../../shared/api.js';

// ---------- a model known ahead ----------------------------------------------------------------------------------

interface Known {
  context?: number | null;
  output?: number | null;
  levels?: ThinkLevel[];
  default_level?: ThinkLevel;
}

/** A model of a service's description: every field it names comes from the description (`service`). */
function m(id: string, name: string, k: Known = {}): ListedModel {
  const model: ListedModel = {
    id,
    name,
    context: k.context ?? null,
    output: k.output ?? null,
    price: { ...NO_PRICE },
    levels: k.levels ?? [],
    default_level: k.default_level ?? null,
    sources: {},
  };
  const sources: Partial<Record<ModelField, 'service'>> = { name: 'service' };
  if (model.context != null) sources.context = 'service';
  if (model.output != null) sources.output = 'service';
  if (model.levels.length) sources.levels = 'service';
  if (model.default_level) sources.default_level = 'service';
  model.sources = sources;
  return model;
}

/** OpenRouter's documented share of the answer per level, applied to 16 384 — the output DeepInfra's guide gives Claude Code. */
const budget = (tokens: number) => ({ body: { thinking: { type: 'enabled', budget_tokens: tokens } } });

// ---------- service descriptions ---------------------------------------------------------------------------------------

/**
 * Notes an older QED copied into a provider and that no longer hold (T-141): OpenRouter's supplier was chosen in «Свои
 * параметры запроса» before the window «Поставщики» of a model.
 */
export const RETIRED_NOTES: readonly string[] = [
  'поставщика выбирают «Свои параметры запроса»: {"provider":{"order":["…"],"allow_fallbacks":false}}',
  'держать сессию у одного поставщика не работает вместе с provider.order',
  // before the translator (T-139)
  'адреса формата Anthropic нет — сессии ждут переходника',
  'адреса формата Anthropic нет — сессии ждут переходника; формат OpenAI у Gemini ещё не окончательный',
  'адрес формата Anthropic устарел и без размышлений — сессии ждут переходника',
  'адреса формата Anthropic нет, формат OpenAI — лишь частично (функции старого вида): сессии ждут переходника',
  'адрес Anthropic есть только у моделей Claude и gpt-oss-120b; остальные модели ждут переходника',
  // before the short notes (T-182): a note — one fact at a glance, without what the row already says
  'Claude Code с OpenRouter гарантированно работает только у поставщика Anthropic; у моделей других авторов — как сработает их поставщик',
  'поставщика модели выбирает кнопка «Поставщики» у модели: цены, сжатие весов и окно каждого видны там',
  'держать сессию у одного поставщика не работает вместе с выбранными поставщиками модели',
  'цена модели в списке бывает ценой самого дешёвого поставщика; списывают по цене того, кто ответил',
  'адреса для Европы и США (тарифы для компаний) — eu.openrouter.ai и us.openrouter.ai',
  'поставщика выбирают «Свои параметры запроса»: {"providerOptions":{"gateway":{"order":["…"]}}}; для агентов сервис советует виртуальные модели vmc/…',
  'запросы к Claude через Bedrock и Vertex падают на бета-полях Claude Code — тогда включите строгий режим',
  'адреса формата Anthropic нет — сессии идут через переходник сервера QED; формат OpenAI у Gemini ещё не окончательный',
  'адрес формата Anthropic устарел и без размышлений — сессии идут через переходник сервера QED',
  'на адресе Anthropic глубина размышлений задаётся бюджетом thinking: effort в его описании нет',
  'кэш автоматический по началу запроса; метки cache_control в описании адреса Anthropic нет',
  'адрес зависит от региона и тарифного плана; ключ подходит только к адресу своего плана и региона',
  'модели не Claude идут через перевод, незнакомые поля могут дать ошибку 400 — поэтому строгий режим',
  'уровень размышлений моделей не Claude сервис выводит из бюджета thinking — точное значение не задать',
  'адреса формата Anthropic нет, формат OpenAI — лишь частично (функции старого вида): переходник сервера QED его пока не берёт',
  'адрес Anthropic есть только у моделей Claude и gpt-oss-120b; для остальных подключи адрес https://foundation-models.api.cloud.ru/v1 — сессии пойдут через переходник сервера QED',
];

/** Discard historic pricing and regional notices copied from older catalogs; preserve custom notes. */
const OBSOLETE_NOTES = [
  /^адреса? для (?:Европы и )?США — (?:us\.api\.x\.ai|api\.eu\.mistral\.ai и api\.us\.mistral\.ai), на \d+% дороже$/u,
  /^с мая 2026 счёт из .+ не пополнить .+ключ работает до конца остатка$/u,
  /^пополнение счёта из .+ закрыто с мая 2026 .+ключ работает, пока есть остаток$/u,
  /^с 01\.09\.2026 новые клиенты платят через Cloud\.ru/u,
  /^в часы пика \(.+\) цены вдвое выше$/u,
  /^цен в списке моделей нет — из описания сервиса, вне часов пика$/u,
  /^цены в описании — международные, в долларах/u,
  /^у большинства моделей одна ставка на вход и выход: .+ × множитель модели$/u,
  /^нужен корневой сертификат Мин\p{L}+$/u,
  /^цены в рублях (?:с НДС — со страницы сервиса на |за 1M токенов с НДС$|по тарифу.*капс)/u,
  /^\p{L}+ не входит в список стран (?:OpenAI|Anthropic|Gemini API)$/u,
  /^\p{L}+ карты, по стороннему руководству, не проходят$/u,
  /^(?:в списке моделей только названия|список моделей (?:отдаётся |— )?только с ключом).*31\.10\.2026\)?$/u,
];

/** A provider's notes brought up to date: the retired ones gone, its known service's current ones first, the rest (the documentation's) after. */
export function freshNotes(notes: readonly string[], service: Pick<ServiceInfo, 'notes'> | null): string[] {
  return [...new Set([...(service?.notes ?? []), ...notes.filter((n) => !RETIRED_NOTES.includes(n) && !OBSOLETE_NOTES.some((pattern) => pattern.test(n)))])];
}

export const SERVICES: readonly ServiceInfo[] = [
  {
    id: 'openrouter',
    name: 'OpenRouter',
    hosts: ['openrouter.ai', '.openrouter.ai'],
    format: 'anthropic',
    base_url: 'https://openrouter.ai/api',
    openai_url: 'https://openrouter.ai/api/v1',
    // the whole body of Codex 0.170 (its `namespace` and `web_search` tools, `include`, `client_metadata`) answered 200 (18.11, T-231)
    responses_url: 'https://openrouter.ai/api/v1',
    currency: 'USD',
    catalog: 'openrouter',
    catalog_url: 'https://openrouter.ai/api/v1/models',
    key_url: 'https://openrouter.ai/api/v1/key',
    endpoints_url: 'https://openrouter.ai/api/v1/models/{model}/endpoints',
    models_dev: 'openrouter',
    levels: { kind: 'effort' },
    sticky: { body: { session_id: '{session}' } },
    cache: 'marks',
    notes: [
      'гарантия работы с Claude Code — только у поставщика Anthropic',
      'поставщика выбирает кнопка «Поставщики» у модели: там цены, сжатие и окно',
      'с выбранными поставщиками модели сессия не держится у одного',
      'списывают по цене ответившего поставщика, а не по цене в списке',
      'тарифы для компаний: адреса eu.openrouter.ai и us.openrouter.ai',
    ],
  },
  {
    id: 'opencode-go',
    name: 'OpenCode Go',
    hosts: ['opencode.ai'],
    paths: ['/inference/go', '/zen/go', '/docs/console/go', '/console/go', '/docs/go'],
    format: 'anthropic',
    base_url: 'https://opencode.ai/inference/go/anthropic',
    openai_url: 'https://opencode.ai/inference/go/openai/v1',
    responses_url: 'https://opencode.ai/inference/go/openai/v1',
    currency: 'USD',
    catalog: 'opencode',
    catalog_url: 'https://opencode.ai/inference/go/v1/models',
    key_url: 'https://opencode.ai/inference/go/v1/usage',
    usage_url: 'https://opencode.ai/inference/go/v1/usage',
    models_dev: 'opencode-go',
    levels: { kind: 'effort' },
    sticky: { headers: { 'x-opencode-session': '{session}' }, required: true },
    cache: 'auto',
    notes: [
      'для DeepSeek и LongCat включи регион Global в кабинете OpenCode (Settings → Privacy)',
      'множитель расхода лимита 2× у DeepSeek по будням в 01:00–04:00 и 06:00–10:00 UTC',
      'автоустановщик npx @opencode/console setup запускать не нужно — он перезапишет настройки агентов',
      'кэш автоматический, требует заголовок x-opencode-session (QED передаёт его во всех агентах)',
      'для нативного chat-completions через переходник QED подключи https://opencode.ai/inference/go/openai/v1/chat/completions',
    ],
  },
  {
    id: 'opencode',
    name: 'OpenCode Console',
    hosts: ['opencode.ai'],
    format: 'anthropic',
    base_url: 'https://opencode.ai/inference/anthropic',
    openai_url: 'https://opencode.ai/inference/openai/v1',
    responses_url: 'https://opencode.ai/inference/openai/v1',
    currency: 'USD',
    catalog: 'opencode',
    catalog_url: 'https://opencode.ai/inference/v1/models',
    key_url: 'https://opencode.ai/inference/v1/models',
    models_dev: 'opencode',
    levels: { kind: 'effort' },
    sticky: { headers: { 'x-opencode-session': '{session}' } },
    cache: 'auto',
    notes: [
      'оплата с баланса рабочего пространства OpenCode Console по личному ключу (oc_sk_…)',
      'бесплатные модели (*-free) работают только внутри OpenCode — снаружи сервис отвечает 403',
      'автоустановщик npx @opencode/console setup запускать не нужно — он перезапишет настройки агентов',
      'для подписки OpenCode Go укажи адрес https://opencode.ai/inference/go',
    ],
  },
  {
    id: 'anymodel',
    name: 'AnyModel',
    hosts: ['anymodel.org', '.anymodel.org'],
    format: 'anthropic',
    base_url: 'https://anymodel.org',
    openai_url: 'https://anymodel.org/v1',
    responses_url: 'https://anymodel.org/v1',
    currency: 'USD',
    catalog: 'models',
    catalog_url: 'https://anymodel.org/v1/models',
    levels: { kind: 'effort' },
    cache: 'none',
    notes: [
      'скидки за кэш нет: каждый шаг сессии оплачивается полным контекстом',
      'начало названия выбирает маршрут: cc/ — Claude, cx/ — GPT, ag/ — Gemini, glm/, kmc/, ds/, qwen/',
      'у части моделей уровень размышлений зашит в название (-high, -low)',
      'их установщик перезаписывает настройки Claude Code целиком — запускать его не нужно',
    ],
    models: [
      m('cx/gpt-6-astra', 'GPT-6 Astra', { context: 200_000, output: 64_000 }),
      m('cx/gpt-6.1-sol', 'GPT-6.1 Sol', { context: 200_000, output: 64_000 }),
      m('cc/claude-opus-5-5', 'Claude Opus 5.5', { context: 1_000_000, output: 128_000 }),
      m('cx/gpt-6-luna', 'GPT-6 Luna', { context: 200_000, output: 64_000 }),
      m('cx/gpt-6.1-terra', 'GPT-6.1 Terra', { context: 200_000, output: 64_000 }),
      m('glm/glm-5.3-flash', 'GLM-5.3-Flash', { context: 1_000_000, output: 128_000 }),
      m('cx/gpt-5.6-sol', 'GPT-5.6 Sol', { context: 400_000, output: 128_000, levels: ['low', 'medium', 'high', 'xhigh'] }),
      m('glm/glm-5.3', 'GLM-5.3', { context: 200_000, output: 128_000 }),
      m('cx/gpt-6-sol', 'GPT-6 Sol', { context: 200_000, output: 64_000 }),
      m('ag/claude-sonnet-4-6', 'Claude Sonnet 4.6', { context: 1_000_000, output: 128_000, levels: ['low', 'medium', 'high', 'xhigh'] }),
      m('cc/claude-sonnet-4-6', 'Claude Sonnet 4.6', { context: 1_000_000, output: 128_000, levels: ['low', 'medium', 'high', 'xhigh'] }),
      m('cc/claude-opus-5', 'Claude Opus 5', { context: 1_000_000, output: 128_000 }),
      m('cc/claude-opus-4-8', 'Claude Opus 4.8', { context: 1_000_000, output: 128_000 }),
      m('cc/claude-sonnet-5', 'Claude Sonnet 5', { context: 1_000_000, output: 128_000 }),
      m('cx/gpt-5.6-terra', 'GPT-5.6 Terra', { context: 400_000, output: 128_000, levels: ['low', 'medium', 'high', 'xhigh'] }),
      m('cx/gpt-5.6-luna', 'GPT-5.6 Luna', { context: 400_000, output: 128_000, levels: ['low', 'medium', 'high', 'xhigh'] }),
      m('cc/claude-haiku-4-5-20251001', 'Claude Haiku 4.5', { context: 200_000, output: 64_000 }),
      m('am/free', 'Free Models Auto Router', { context: 200_000, output: 64_000 }),
      m('am/nemotron-3-ultra-550b-a55b', 'Nemotron 3 Ultra', { context: 128_000, output: 64_000 }),
      m('ag/gemini-3.1-flash-lite-preview', 'Gemini 3.1 Flash-Lite', { context: 1_000_000, output: 65_536, levels: ['low', 'medium', 'high', 'xhigh'] }),
      m('ds/deepseek-v4-flash-vision', 'DeepSeek V4 Flash Vision', { context: 1_000_000, output: 384_000 }),
      m('am/minimax-m3', 'MiniMax M3', { context: 512_000, output: 512_000 }),
      m('cc/claude-opus-4-6', 'Claude Opus 4.6', { context: 1_000_000, output: 128_000 }),
      m('gcli/grok-4.7', 'Grok 4.7', { context: 500_000, output: 64_000, levels: ['low', 'medium', 'high', 'xhigh'] }),
      m('qwen/qwen3.7-max', 'Qwen3.7 Max', { context: 1_000_000, output: 65_536, levels: ['low', 'medium', 'high', 'xhigh'] }),
      m('xai/grok-4.20-multi-agent-0309', 'Grok 4.20 Multi-Agent Research', { context: 1_000_000, output: 128_000 }),
      m('qwen/qwen3.8-27b', 'Qwen3.8 27B', { context: 256_000, output: 65_536 }),
      m('cc/claude-opus-4-7', 'Claude Opus 4.7', { context: 1_000_000, output: 128_000 }),
      m('kmc/kimi-for-coding', 'Kimi K2.7 Code', { context: 256_000, output: 65_536 }),
      m('kmc/k3', 'Kimi K3', { context: 256_000, output: 131_072 }),
      m('kmc/k2.6', 'Kimi K2.6', { context: 256_000, output: 262_144 }),
      m('kmc/k3.1-pro', 'Kimi K3.1 Pro', { context: 256_000, output: 131_072 }),
      m('gcli/grok-4.6', 'Grok 4.6', { context: 500_000, output: 64_000, levels: ['low', 'medium', 'high', 'xhigh'] }),
      m('ag/gemini-2.5-flash', 'Gemini 2.5 Flash', { context: 1_000_000, output: 65_536, levels: ['low', 'medium', 'high', 'xhigh'] }),
      m('ag/gemini-2.5-flash-lite', 'Gemini 2.5 Flash Lite', { context: 1_000_000, output: 65_536, levels: ['low', 'medium', 'high', 'xhigh'] }),
      m('ag/gemini-3-flash', 'Gemini 3 Flash', { context: 1_000_000, output: 65_536, levels: ['low', 'medium', 'high', 'xhigh'] }),
      m('ag/gemini-3.8-flash-high', 'Gemini 3.8 Flash', { context: 1_000_000, output: 65_536, levels: ['low', 'medium', 'high', 'xhigh'] }),
      m('ag/gemini-pro-agent', 'Gemini 3.1 Pro', { context: 1_000_000, output: 64_000 }),
      m('am/gpt-oss-20b', 'GPT-OSS 20B', { context: 128_000, output: 131_072, levels: ['low', 'medium', 'high', 'xhigh'] }),
      m('am/nemotron-3-nano-omni-30b-a3b-reasoning', 'Nemotron 3 Nano Omni 30B A3B Reasoning', { context: 256_000, output: 131_072, levels: ['low', 'medium', 'high', 'xhigh'] }),
      m('am/nemotron-3.5-lightning-30b-a3b', 'Nemotron 3.5 Lightning 30B A3B', { context: 256_000, output: 131_072, levels: ['low', 'medium', 'high', 'xhigh'] }),
      m('ds/deepseek-v4-flash', 'DeepSeek V4 Flash', { context: 1_000_000, output: 384_000, levels: ['low', 'medium', 'high', 'xhigh'] }),
      m('ds/deepseek-v4-pro', 'DeepSeek-V4-Pro', { context: 1_000_000, output: 384_000, levels: ['low', 'medium', 'high', 'xhigh'] }),
      m('gcli/grok-4.5', 'Grok 4.5', { context: 500_000, output: 64_000, levels: ['low', 'medium', 'high', 'xhigh'] }),
      m('gcli/grok-4.7-build-fast', 'Grok 4.7 Build Fast', { context: 500_000, output: 64_000, levels: ['low', 'medium', 'high', 'xhigh'] }),
      m('glm/glm-4.6v', 'GLM 4.6V', { context: 128_000, output: 64_000, levels: ['low', 'medium', 'high', 'xhigh'] }),
      m('glm/glm-4.7', 'GLM 4.7', { context: 200_000, output: 128_000, levels: ['low', 'medium', 'high', 'xhigh'] }),
      m('glm/glm-5', 'GLM 5', { context: 200_000, output: 128_000, levels: ['low', 'medium', 'high', 'xhigh'] }),
      m('glm/glm-5.1', 'GLM-5.1', { context: null, output: null }),
      m('glm/glm-5.2', 'GLM-5.2', { context: null, output: null }),
      m('qwen/qwen3.7-plus', 'Qwen 3.7 Plus', { context: 1_000_000, output: 65_536, levels: ['low', 'medium', 'high', 'xhigh'] }),
      m('qwen/qwen3.8-max', 'Qwen3.8 Max', { context: 1_000_000, output: 65_536, levels: ['low', 'medium', 'high', 'xhigh'] }),
      m('xai/grok-4.20-0309-reasoning', 'Grok 4.20', { context: 1_000_000, output: 128_000, levels: ['low', 'medium', 'high', 'xhigh'] }),
      m('xai/grok-4.3', 'Grok 4.3', { context: 1_000_000, output: 64_000, levels: ['low', 'medium', 'high', 'xhigh'] }),
      m('xai/grok-build-0.1', 'Grok Build 0.1', { context: 256_000, output: 64_000, levels: ['low', 'medium', 'high', 'xhigh'] }),
    ],
  },
  {
    id: 'wokey',
    name: 'Wokey AI',
    hosts: ['wokey.ai', '.wokey.ai'],
    format: 'anthropic',
    base_url: 'https://api.wokey.ai',
    openai_url: 'https://api.wokey.ai/v1',
    responses_url: 'https://api.wokey.ai/v1',
    currency: 'USD',
    catalog: 'models',
    catalog_url: 'https://api.wokey.ai/v1/models',
    levels: { kind: 'effort' },
    cache: 'marks',
    notes: [
      'адрес Anthropic принимает модели Claude, GPT, Gemini и DeepSeek',
      'сессии Codex идут через формат Responses; у Claude на Responses глубина размышлений не задаётся',
      'выбор или исключение поставщика — полем provider в «Свои параметры запроса»',
    ],
  },
  {
    id: 'vercel',
    name: 'Vercel AI Gateway',
    hosts: ['ai-gateway.vercel.sh'],
    format: 'anthropic',
    base_url: 'https://ai-gateway.vercel.sh/claude-code',
    openai_url: 'https://ai-gateway.vercel.sh/v1',
    currency: 'USD',
    catalog: 'vercel',
    catalog_url: 'https://ai-gateway.vercel.sh/v1/models',
    models_dev: 'vercel',
    levels: { kind: 'effort' },
    sticky: { headers: { 'x-session-id': '{session}' } },
    cache: 'marks',
    notes: [
      'адрес для Claude Code — /claude-code, без /v1 на конце',
      'поставщик — в «Свои параметры запроса»: {"providerOptions":{"gateway":{"order":["…"]}}}', 'для агентов сервис советует модели vmc/…',
      'Claude через Bedrock и Vertex падает на бета-полях → включи строгий режим',
    ],
  },
  {
    id: 'huggingface',
    name: 'Hugging Face Inference Providers',
    hosts: ['huggingface.co', '.huggingface.co'],
    format: 'anthropic',
    base_url: 'https://router.huggingface.co',
    openai_url: 'https://router.huggingface.co/v1',
    currency: 'USD',
    catalog: 'huggingface',
    catalog_url: 'https://router.huggingface.co/v1/models',
    models_dev: 'huggingface',
    levels: { kind: 'effort' },
    cache: 'auto',
    notes: [
      'только открытые модели: GLM, Kimi, DeepSeek, Qwen и другие',
      'поставщика выбирает окончание названия модели: :fastest (по умолчанию), :cheapest, :<поставщик>',
      'окно в списке — наименьшее у поставщиков модели, цены — у самого быстрого',
      'оплата на организацию — заголовок X-HF-Bill-To в «Свои параметры запроса»',
      'кэш в документации не описан',
    ],
  },
  {
    id: 'newapi',
    name: 'New API',
    hosts: ['newapi.ai', '.newapi.ai'],
    format: 'anthropic',
    currency: 'USD',
    catalog: 'models',
    levels: { kind: 'effort' },
    cache: 'marks',
    notes: [
      'это программа-шлюз на вашем сервере: адрес — корень сервера New API',
      'список моделей — только с ключом, без окна и цен',
      'уровень размышлений можно задать в названии модели: @effort:high, @thinking:off',
      'подсчёт токенов (count_tokens) у шлюза выключен',
    ],
  },

  {
    id: 'openai',
    name: 'OpenAI',
    hosts: ['openai.com', '.openai.com'],
    format: 'openai-responses',
    openai_url: 'https://api.openai.com/v1',
    currency: 'USD',
    catalog: 'models',
    catalog_url: 'https://api.openai.com/v1/models',
    models_dev: 'openai',
    levels: { kind: 'effort' },
    sticky: { body: { prompt_cache_key: '{session}' } },
    cache: 'auto',
    notes: [
      'адреса формата Anthropic нет — сессии идут через переходник сервера QED',
      'GPT-6 вызывает инструменты только через формат OpenAI Responses',
      'в списке моделей только названия: окно, цены и уровни — из models.dev',
    ],
  },
  {
    id: 'anthropic',
    name: 'Anthropic',
    hosts: ['anthropic.com', '.anthropic.com'],
    format: 'anthropic',
    base_url: 'https://api.anthropic.com',
    currency: 'USD',
    catalog: 'models',
    catalog_url: 'https://api.anthropic.com/v1/models',
    models_dev: 'anthropic',
    levels: { kind: 'effort' },
    cache: 'marks',
    notes: [
      'по ключу оплата идёт по тарифу Anthropic, а не по подписке',
      'цен в списке моделей нет — из models.dev',
    ],
  },
  {
    id: 'gemini',
    name: 'Google Gemini API',
    hosts: ['generativelanguage.googleapis.com', 'ai.google.dev', 'aistudio.google.com'],
    format: 'openai-chat',
    openai_url: 'https://generativelanguage.googleapis.com/v1beta/openai',
    currency: 'USD',
    catalog: 'models',
    catalog_url: 'https://generativelanguage.googleapis.com/v1beta/openai/models',
    models_dev: 'google',
    levels: { kind: 'effort' },
    cache: 'auto',
    notes: [
      'адреса Anthropic нет — сессии идут через переходник; формат OpenAI пробный',
      'подписи размышлений при вызове инструментов надо возвращать, иначе ошибка',
      'кэш неявный, от 4096 токенов, скидка не гарантирована',
    ],
  },
  {
    id: 'xai',
    name: 'xAI',
    hosts: ['x.ai', '.x.ai'],
    format: 'openai-responses',
    openai_url: 'https://api.x.ai/v1',
    currency: 'USD',
    catalog: 'models',
    catalog_url: 'https://api.x.ai/v1/models',
    models_dev: 'xai',
    levels: { kind: 'effort' },
    default_levels: ['low', 'medium', 'high', 'xhigh'],
    sticky: { headers: { 'x-grok-conv-id': '{session}' } },
    cache: 'auto',
    notes: [
      'адрес Anthropic устарел и без размышлений — сессии идут через переходник',
      'размышления выключить нельзя',
      'адрес для США — us.api.x.ai',
    ],
  },
  {
    id: 'mistral',
    name: 'Mistral AI',
    hosts: ['mistral.ai', '.mistral.ai'],
    format: 'openai-chat',
    openai_url: 'https://api.mistral.ai/v1',
    currency: 'USD',
    catalog: 'models',
    catalog_url: 'https://api.mistral.ai/v1/models',
    models_dev: 'mistral',
    levels: { kind: 'effort' },
    sticky: { body: { prompt_cache_key: '{session}' } },
    cache: 'auto',
    notes: [
      'адреса формата Anthropic нет — сессии идут через переходник сервера QED',
      'адреса для Европы и США — api.eu.mistral.ai и api.us.mistral.ai',
      'кэш автоматический, блоками по 64 токена',
    ],
  },
  {
    id: 'deepinfra',
    name: 'DeepInfra',
    hosts: ['deepinfra.com', '.deepinfra.com'],
    format: 'anthropic',
    base_url: 'https://api.deepinfra.com/anthropic',
    openai_url: 'https://api.deepinfra.com/v1/openai',
    currency: 'USD',
    catalog: 'deepinfra',
    catalog_url: 'https://api.deepinfra.com/models/list',
    models_dev: 'deepinfra',
    // the Anthropic address takes `thinking` with a budget and has no `output_config.effort` (its schema
    // `AnthropicMessagesIn`): the depth goes as a budget — OpenRouter's documented shares (minimal 0.1, low 0.2, medium
    // 0.5, high 0.8, xhigh/max 0.95) of 16 384, the output DeepInfra's guide gives Claude Code
    levels: {
      kind: 'effort',
      map: { minimal: budget(1638), low: budget(3276), medium: budget(8192), high: budget(13107), xhigh: budget(15564), max: budget(15564) },
    },
    sticky: { body: { prompt_cache_key: '{session}' } },
    cache: 'auto',
    notes: [
      'размышления на адресе Anthropic — бюджетом thinking, без effort',
      'кэш — сам, по началу запроса, без меток cache_control',
      'выход Claude Code по их инструкции — 16384 токена',
    ],
  },

  {
    id: 'deepseek',
    name: 'DeepSeek',
    hosts: ['deepseek.com', '.deepseek.com'],
    format: 'anthropic',
    base_url: 'https://api.deepseek.com/anthropic',
    openai_url: 'https://api.deepseek.com',
    currency: 'USD',
    catalog: 'deepseek',
    catalog_url: 'https://api.deepseek.com/models',
    models_dev: 'deepseek',
    levels: { kind: 'effort' },
    default_levels: ['off', 'low', 'high', 'max'],
    cache: 'auto',
    notes: [
      'кэш автоматический: метки cache_control сервис не читает, запись в кэш бесплатна',
      'имена claude-opus… сервис подменяет на deepseek-v4-pro, остальные claude… — на deepseek-flash',
    ],
    models: [
      m('deepseek-flash', 'DeepSeek V4.1 Flash', { context: 1_048_576, output: 393_216, levels: ['off', 'low', 'high', 'max'], default_level: 'high' }),
      m('deepseek-v4-pro', 'DeepSeek V4 Pro', { context: 1_048_576, output: 393_216, levels: ['off', 'low', 'high', 'max'], default_level: 'high' }),
    ],
  },
  {
    id: 'alibaba',
    name: 'Alibaba Cloud Model Studio',
    hosts: ['.aliyuncs.com', 'modelstudio.console.alibabacloud.com', '.modelstudio.console.alibabacloud.com'],
    format: 'anthropic',
    currency: 'USD',
    catalog: 'none',
    models_dev: 'alibaba',
    levels: { kind: 'effort' },
    cache: 'marks',
    notes: [
      'адрес зависит от региона и тарифного плана, ключ — только к своему адресу',
      'оплата по мере расхода: https://dashscope-intl.aliyuncs.com/apps/anthropic (Сингапур), dashscope.aliyuncs.com (Пекин), dashscope-us.aliyuncs.com (США)',
      'подписка Token Plan — https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic, подписка Coding Plan — https://coding-intl.dashscope.aliyuncs.com/apps/anthropic, у каждой свой ключ',
      'у адреса Anthropic нет списка моделей — модели из описания сервиса',
      'кэш по меткам живёт 5 минут',
    ],
    models: [
      m('qwen3.8-max', 'Qwen3.8 Max', { levels: ['off', 'low', 'medium', 'xhigh'], default_level: 'xhigh' }),
      m('qwen3.8-flash', 'Qwen3.8 Flash', { levels: ['off', 'low', 'medium', 'xhigh'], default_level: 'xhigh' }),
      m('qwen3.7-max', 'Qwen3.7 Max', { context: 1_000_000, levels: ['off', 'high'], default_level: 'high' }),
      m('qwen3.7-plus', 'Qwen3.7 Plus', { levels: ['off', 'high'], default_level: 'high' }),
      m('qwen3.6-flash', 'Qwen3.6 Flash', { levels: ['off', 'high'], default_level: 'high' }),
      m('qwen3-coder-flash', 'Qwen3 Coder Flash'),
      m('deepseek-v4.1-flash', 'DeepSeek V4.1 Flash', { levels: ['off', 'low', 'high', 'max'], default_level: 'high' }),
      m('deepseek-v4-pro', 'DeepSeek V4 Pro', { levels: ['off', 'high', 'max'], default_level: 'high' }),
      m('kimi-k3', 'Kimi K3', { levels: ['low', 'high', 'max'], default_level: 'max' }),
      m('kimi-k2.7-code', 'Kimi K2.7 Code'),
      m('glm-5.3', 'GLM-5.3', { levels: ['low', 'high', 'max'], default_level: 'max' }),
      m('MiniMax-M2.5', 'MiniMax M2.5'),
    ],
  },
  {
    id: 'ark',
    name: 'Volcano Engine Ark',
    hosts: ['.volces.com', '.volcengineapi.com', '.bytepluses.com'],
    format: 'anthropic',
    currency: 'CNY',
    catalog: 'none',
    models_dev: 'volcengine',
    levels: { kind: 'effort' },
    cache: 'auto',
    notes: [
      'модель надо включить в консоли до первого запроса',
      'адрес зависит от тарифного плана: оплата по мере расхода — https://ark.cn-beijing.volces.com/api/compatible, Coding Plan — …/api/coding, Agent Plan — …/api/plan',
      'ключ Coding Plan на адресе /api/v3 сервис оплачивает отдельно',
      'выход модели по умолчанию 4K',
      'кэш по меткам не работает — только неявный',
      'у международного BytePlus адрес формата Anthropic не описан',
      'цены только на сайте, в юанях',
    ],
    models: [
      m('doubao-seed-2-1-pro-260628', 'Doubao Seed 2.1 Pro', { levels: ['off', 'low', 'medium', 'high'], default_level: 'high' }),
      m('doubao-seed-2-1-pro-260915', 'Doubao Seed 2.1 Pro 0915', { context: 1_024_000, output: 256_000, levels: ['off', 'low', 'medium', 'high'], default_level: 'high' }),
      m('doubao-seed-2-1-turbo-260628', 'Doubao Seed 2.1 Turbo', { context: 256_000, levels: ['off', 'low', 'medium', 'high'], default_level: 'high' }),
      m('doubao-seed-2-0-lite-260428', 'Doubao Seed 2.0 Lite', { levels: ['off', 'low', 'medium', 'high'], default_level: 'medium' }),
      m('doubao-seed-evolving', 'Doubao Seed Evolving', { levels: ['off', 'low', 'medium', 'high'], default_level: 'high' }),
      m('deepseek-v4-1-flash-261017', 'DeepSeek V4.1 Flash', { levels: ['off', 'low', 'high', 'max'], default_level: 'high' }),
      m('deepseek-v4-pro-ga-260813', 'DeepSeek V4 Pro', { levels: ['off', 'low', 'high', 'max'], default_level: 'high' }),
      m('glm-5-3-flash-260828', 'GLM-5.3 Flash', { levels: ['low', 'high', 'max'], default_level: 'max' }),
      m('kimi-k3-1-pro-261024', 'Kimi K3.1 Pro', { levels: ['low', 'high', 'max'], default_level: 'max' }),
    ],
  },
  {
    id: 'bedrock',
    name: 'Amazon Bedrock',
    hosts: ['.amazonaws.com', '.api.aws'],
    format: 'anthropic',
    currency: 'USD',
    catalog: 'none',
    models_dev: 'amazon-bedrock',
    levels: { kind: 'effort' },
    cache: 'marks',
    notes: [
      'Claude Code ходит в Bedrock особым режимом (CLAUDE_CODE_USE_BEDROCK) — QED его пока не подключает',
      'через адрес формата Anthropic доступны только модели Claude',
      'вход — подпись AWS или ключ Bedrock на срок до 12 часов, привязанный к региону',
      'цены — в открытом прайсе AWS',
    ],
  },
  {
    id: 'foundry',
    name: 'Microsoft Foundry',
    hosts: ['.ai.azure.com', '.openai.azure.com', '.cognitiveservices.azure.com'],
    format: 'anthropic',
    currency: 'USD',
    catalog: 'none',
    models_dev: 'azure',
    levels: { kind: 'effort' },
    cache: 'marks',
    notes: [
      'Claude Code ходит в Foundry особым режимом (CLAUDE_CODE_USE_FOUNDRY) — QED его пока не подключает',
      'адрес формата Anthropic — только у развёртываний Claude',
      'вместо названия модели — имя развёртывания из консоли',
      'вход — ключ ресурса или токен Entra ID, который надо обновлять',
    ],
  },
  {
    id: 'replicate',
    name: 'Replicate',
    hosts: ['replicate.com', '.replicate.com'],
    format: 'none',
    currency: 'USD',
    catalog: 'none',
    levels: { kind: 'effort' },
    cache: 'none',
    notes: [
      'нет вызова инструментов — агенту не годится',
      'адресов форматов OpenAI и Anthropic нет, только свой формат',
      'платят за время работы железа, у официальных моделей — за токены',
    ],
  },

  {
    id: 'proxyapi',
    name: 'ProxyAPI',
    hosts: ['proxyapi.ru', '.proxyapi.ru'],
    format: 'anthropic',
    base_url: 'https://api.proxyapi.ru',
    openai_url: 'https://api.proxyapi.ru/v1',
    currency: 'RUB',
    catalog: 'models',
    catalog_url: 'https://api.proxyapi.ru/v1/models',
    levels: { kind: 'effort' },
    cache: 'marks',
    strict: true,
    notes: [
      'адрес Anthropic принимает любые модели каталога; название — с автором: deepseek/deepseek-v4-pro',
      'модели не Claude идут через перевод → строгий режим, иначе ошибка 400',
      'у моделей не Claude уровень размышлений точно не задать',
      'старые адреса /anthropic/v1 и /openai/v1 отключат 01.02.2027',
    ],
    models: [
      m('anthropic/claude-opus-5-5', 'Claude Opus 5.5', { context: 1_000_000 }),
      m('anthropic/claude-sonnet-5-5', 'Claude Sonnet 5.5', { context: 1_000_000 }),
      m('anthropic/claude-haiku-5-5', 'Claude Haiku 5.5', { context: 1_000_000 }),
      m('anthropic/claude-fable-5-1', 'Claude Fable 5.1', { context: 1_000_000 }),
      m('anthropic/claude-opus-5', 'Claude Opus 5', { context: 1_000_000 }),
      m('anthropic/claude-sonnet-5', 'Claude Sonnet 5', { context: 1_000_000 }),
      m('anthropic/claude-opus-4-8', 'Claude Opus 4.8', { context: 1_000_000 }),
      m('anthropic/claude-sonnet-4-6', 'Claude Sonnet 4.6', { context: 1_000_000 }),
      m('openai/gpt-6.1-sol', 'GPT-6.1 Sol', { context: 1_050_000 }),
      m('openai/gpt-6.1-terra', 'GPT-6.1 Terra', { context: 1_050_000 }),
      m('openai/gpt-6-astra', 'GPT-6 Astra', { context: 1_050_000 }),
      m('openai/gpt-6-luna', 'GPT-6 Luna', { context: 1_050_000 }),
      m('openai/gpt-5.6-sol', 'GPT-5.6 Sol', { context: 1_050_000 }),
      m('openai/gpt-5.5', 'GPT-5.5', { context: 1_050_000 }),
      m('google/gemini-4-argon', 'Gemini 4 Argon', { context: 1_048_576 }),
      m('google/gemini-3.8-flash', 'Gemini 3.8 Flash', { context: 1_000_000 }),
      m('deepseek/deepseek-v4.1-flash', 'DeepSeek V4.1 Flash', { context: 1_048_576 }),
      m('deepseek/deepseek-v4.1-flash-1017', 'DeepSeek V4.1 Flash 1017', { context: 1_048_576 }),
      m('deepseek/deepseek-v4-pro', 'DeepSeek-V4-Pro-Preview', { context: 1_048_576 }),
      m('deepseek/deepseek-v4-pro-0813', 'DeepSeek-V4-Pro-0813', { context: 1_048_576 }),
      m('qwen/qwen3.8-max-0902', 'Qwen3.8-Max-0902', { context: 1_000_000 }),
      m('qwen/qwen3.8-flash', 'Qwen3.8-Flash', { context: 1_000_000 }),
      m('qwen/qwen3.7-max', 'Qwen3.7 Max', { context: 1_000_000 }),
      m('qwen/qwen3.7-plus', 'Qwen3.7-Plus', { context: 1_000_000 }),
      m('z-ai/glm-5.3', 'GLM-5.3', { context: 1_048_576 }),
      m('z-ai/glm-5.3-flash', 'GLM 5.3 Flash', { context: 1_048_576 }),
      m('moonshotai/kimi-k3', 'Kimi K3', { context: 1_048_576 }),
      m('moonshotai/kimi-k3.1-pro', 'Kimi K3.1 Pro', { context: 1_048_576 }),
      m('moonshotai/kimi-k2.7-code', 'Kimi K2.7 Code', { context: 262_144 }),
      m('x-ai/grok-4.7', 'Grok 4.7', { context: 500_000 }),
      m('x-ai/grok-4.3', 'Grok 4.3', { context: 1_000_000 }),
      m('minimax/minimax-m3', 'MiniMax M3', { context: 1_048_576 }),
      m('mistralai/mistral-large-4-0', 'Mistral Large 4', { context: 1_048_576 }),
    ],
  },
  {
    id: 'bothub',
    name: 'BotHub',
    hosts: ['bothub.chat', '.bothub.chat', 'bothub.ru', '.bothub.ru'],
    format: 'anthropic',
    base_url: 'https://bothub.chat/api/v2/anthropic',
    openai_url: 'https://bothub.chat/api/v2/openai/v1',
    currency: 'RUB',
    catalog: 'bothub',
    catalog_url: 'https://bothub.chat/api/v2/model/list/compact',
    models_dev: 'bothub',
    levels: { kind: 'effort' },
    cache: 'marks',
    notes: [
      'адрес Anthropic принимает любые текстовые модели сервиса, не только Claude',
      'режим ECO или PRO — свойство ключа: меняется в кабинете, а не в запросе',
      'ответ может прийти от другой версии модели, чем запрошена',
    ],
  },
  {
    id: 'mws',
    name: 'MWS GPT',
    hosts: ['.mwsapis.ru'],
    format: 'openai-chat',
    currency: 'RUB',
    catalog: 'models',
    levels: { kind: 'effort' },
    cache: 'auto',
    notes: [
      'адреса формата Anthropic нет — сессии идут через переходник сервера QED',
      'имя проекта входит в адрес: https://gpt.mwsapis.ru/projects/<проект>/openai/v1',
      'вместо названия модели — id развёртывания из консоли',
      'вызов инструментов в документации не описан',
      'скидка за кэш в тарифах не указана',
    ],
  },
  {
    id: 'gigachat',
    name: 'GigaChat',
    hosts: ['giga.chat', '.giga.chat', 'gigachat.devices.sberbank.ru', 'ngw.devices.sberbank.ru'],
    format: 'openai-chat',
    openai_url: 'https://api.giga.chat/v1',
    currency: 'RUB',
    catalog: 'none',
    levels: { kind: 'effort' },
    sticky: { headers: { 'X-Session-ID': '{session}' } },
    cache: 'auto',
    notes: [
      'адреса Anthropic нет, OpenAI — старого вида: переходник его пока не берёт',
      'ключ авторизации меняется на токен на 30 минут — QED этого пока не умеет',
      'есть переходник Сбера gpt2giga со своим адресом формата Anthropic',
      'токены из кэша не оплачиваются',
    ],
    models: [
      m('GigaChat-2-Max', 'GigaChat 2 Max', { context: 128_000 }),
      m('GigaChat-2-Pro', 'GigaChat 2 Pro'),
      m('GigaChat-2', 'GigaChat 2 Lite'),
      m('GigaChat-3-Ultra', 'GigaChat 3 Ultra'),
    ],
  },
  {
    id: 'cloudru',
    name: 'Cloud.ru Foundation Models',
    hosts: ['foundation-models.api.cloud.ru'],
    format: 'anthropic',
    base_url: 'https://foundation-models.api.cloud.ru',
    openai_url: 'https://foundation-models.api.cloud.ru/v1',
    currency: 'RUB',
    catalog: 'cloudru',
    catalog_url: 'https://foundation-models.api.cloud.ru/v1/models',
    levels: { kind: 'effort' },
    cache: 'marks',
    notes: [
      'адрес Anthropic — только у Claude и gpt-oss-120b; другим — https://foundation-models.api.cloud.ru/v1 через переходник',
      'адрес Anthropic в документации не описан, инструкции для Claude Code нет',
      'не больше 20 одновременных запросов на организацию',
      'внешние модели (Claude, GPT) передают данные за пределы Cloud.ru',
    ],
  },
];

// ---------- recognizing a service by the address ------------------------------------------------------------------

/**
 * Pages of documentation on hosts shared with other products: the address tells the service by its path. They are
 * docs, not API addresses — `anthropicBase` / `openaiBase` do not offer them.
 */
const DOCS: readonly { host: string; path: RegExp; id: string }[] = [
  { host: 'vercel.com', path: /^\/docs\/ai-gateway(\/|$)/i, id: 'vercel' },
  { host: 'platform.claude.com', path: /^\//, id: 'anthropic' },
  { host: 'developers.sber.ru', path: /^\/docs\/ru\/gigachat(\/|$)/i, id: 'gigachat' },
  { host: 'cloud.ru', path: /^\/docs\/foundation-models(\/|$)/i, id: 'cloudru' },
  { host: 'mws.ru', path: /^\/docs\/cloud-platform\/gpt(\/|$)/i, id: 'mws' },
  { host: 'volcengine.com', path: /^\/docs\/82379(\/|$)/i, id: 'ark' },
  { host: 'console.volcengine.com', path: /^\/ark(\/|$)/i, id: 'ark' },
  { host: 'docs.byteplus.com', path: /\/modelark(\/|$)/i, id: 'ark' },
  { host: 'alibabacloud.com', path: /^\/help\/[a-z-]+\/model-studio(\/|$)/i, id: 'alibaba' },
  { host: 'docs.aws.amazon.com', path: /^\/bedrock(\/|$)/i, id: 'bedrock' },
  { host: 'learn.microsoft.com', path: /\/azure\/(ai-)?foundry(\/|$)|\/azure\/ai-services\/openai(\/|$)/i, id: 'foundry' },
  { host: 'github.com', path: /^\/quantumnous\/new-api(\/|$)/i, id: 'newapi' },
];

/** The address as typed: a scheme may be missing, the case of the host and spaces around do not matter. */
function parse(url: string): URL | null {
  const t = url.trim();
  if (!t) return null;
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(t) ? t : `https://${t}`);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return u.hostname ? u : null;
  } catch {
    return null;
  }
}

/** The host to compare: lower case (the URL makes it), without `www.` and a final dot. */
function hostOf(u: URL): string {
  return u.hostname.replace(/\.$/, '').replace(/^www\./, '');
}

/** How well `s` claims the address: an exact host beats any suffix, a longer suffix a shorter one; 0 — not its. */
function claim(s: ServiceInfo, host: string, path: string): number {
  let best = 0;
  for (const h of s.hosts) {
    const x = h.toLowerCase();
    if (x.startsWith('.')) {
      if (host === x.slice(1) || host.endsWith(x)) best = Math.max(best, x.length);
    } else if (host === x) best = Math.max(best, 1000 + x.length);
  }
  if (!best || !s.paths?.length) return best;
  const p = path.toLowerCase();
  const hit = s.paths.filter((x) => {
    const q = x.toLowerCase().replace(/\/+$/, '');
    return q === '' || p === q || p.startsWith(`${q}/`);
  });
  return hit.length ? best + Math.max(...hit.map((x) => x.length)) : 0;
}

function docsOf(u: URL): string | null {
  const host = hostOf(u);
  return DOCS.find((d) => d.host === host && d.path.test(u.pathname))?.id ?? null;
}

/** A page for people, not an API: a known page of documentation, a `docs.` host or a `/docs` path. */
function isDocs(u: URL): boolean {
  return docsOf(u) != null || /^(api-)?docs\./.test(hostOf(u)) || /(^|\/)docs(\/|$)/i.test(u.pathname);
}

/**
 * The known service of an address the person typed — the site's root, an address of the OpenAI or Anthropic format, one
 * with `/v1` at the end or a page of its documentation; the host in any case, with `www.` or without. `extra` — the
 * descriptions learned from the documentation (`~/.qed/services/<host>.json`): they are asked first.
 */
export function recognize(url: string, extra: readonly ServiceInfo[] = []): ServiceInfo | null {
  const u = parse(url);
  if (!u) return null;
  const host = hostOf(u);
  for (const list of [extra, SERVICES]) {
    let best: ServiceInfo | null = null;
    let score = 0;
    for (const s of list) {
      const c = claim(s, host, u.pathname);
      if (c > score) {
        best = s;
        score = c;
      }
    }
    if (best) return best;
  }
  const id = docsOf(u);
  return id ? (SERVICES.find((s) => s.id === id) ?? null) : null;
}

// ---------- the candidates of the address ---------------------------------------------------------------------------

/** Endpoints a person may paste whole: cut off to get the root they hang on. */
const ENDPOINT_TAIL = /\/(messages\/count_tokens|messages|chat\/completions|completions|responses|models)$/i;

/** `/a/b/` → `/a/b` without an endpoint at the end: the path a person's address stands for. */
function rootPath(u: URL): string {
  return u.pathname.replace(/\/+$/, '').replace(ENDPOINT_TAIL, '').replace(/\/+$/, '');
}

const PLAN = /^\/api\/(coding|plan)(\/|$)/i;

/**
 * The addresses of the other format on the same host and plan, for the services whose address the person's region and
 * plan decide (`base_url` is not set for them): an address of the OpenAI format gives the one of Anthropic and back.
 */
const DERIVE: Record<string, { anthropic: (u: URL) => string; openai: (u: URL) => string }> = {
  alibaba: {
    anthropic: (u) => `${u.origin}/apps/anthropic`,
    openai: (u) => (/^coding/i.test(u.hostname) ? `${u.origin}/v1` : `${u.origin}/compatible-mode/v1`),
  },
  ark: {
    anthropic: (u) => `${u.origin}/api/${PLAN.exec(u.pathname)?.[1].toLowerCase() ?? 'compatible'}`,
    openai: (u) => {
      const plan = PLAN.exec(u.pathname)?.[1].toLowerCase();
      return `${u.origin}/api/${plan ? `${plan}/v3` : 'v3'}`;
    },
  },
};

/** Adds `x` without the slashes at the end, once. */
function pusher(out: string[]) {
  return (x: string | null | undefined) => {
    const v = x?.replace(/\/+$/, '');
    if (v && !out.includes(v)) out.push(v);
  };
}

/**
 * The person typed the known address's own path on another host of the service — a region (`eu.openrouter.ai/api`,
 * `us.api.x.ai/v1`): theirs goes first. A known address with no path (`https://api.anthropic.com`) never matches: any
 * page of the site would.
 */
function regional(known: string, own: string, s: ServiceInfo): boolean {
  const k = parse(known);
  const o = parse(own);
  if (!k || !o || k.origin === o.origin) return false;
  const path = k.pathname.replace(/\/+$/, '').toLowerCase();
  return path !== '' && path === o.pathname.replace(/\/+$/, '').toLowerCase() && claim(s, hostOf(o), o.pathname) > 0;
}

/**
 * The addresses Claude Code may take as `ANTHROPIC_BASE_URL`, in the order to try: the known service's `base_url` first
 * (after the person's own when they typed the same path on another host of the service — a region); then the person's
 * address as typed without the slashes, `/v1/messages` and `/v1` at the end (Claude Code adds `/v1/messages` itself);
 * for a service whose address the region and the plan decide — the Anthropic address on the person's host before it.
 * A page of the known service's documentation is no address; an unknown service also gets the site's root last.
 * Empty — the service has no address for Claude Code (`format: 'none'`) or nothing usable was typed.
 */
export function anthropicBase(url: string, s: ServiceInfo | null): string[] {
  const out: string[] = [];
  const add = pusher(out);
  if (s?.format === 'none') return out;
  const u = parse(url);
  const docs = !!u && !!s && isDocs(u);
  const own = u && !docs ? `${u.origin}${rootPath(u).replace(/\/v1$/i, '')}` : null;
  if (s?.base_url) {
    if (own && regional(s.base_url, own, s)) add(own);
    add(s.base_url);
  }
  const derive = s && u && !docs ? DERIVE[s.id] : undefined;
  if (derive && u) add(derive.anthropic(u));
  add(own);
  if (!s && u && own !== u.origin) add(u.origin);
  return out;
}

/**
 * The roots of the OpenAI format (`…/v1`, to which `/chat/completions` and `/responses` are added), in the order to try:
 * the known service's `openai_url` first (the person's own before it when they typed the same path on another host of
 * the service), then the person's address without an endpoint at the end — as is when it ends with a version (`/v1`,
 * `/v1beta/openai`, `/api/v3`), else with `/v1` added and as is; for a service whose address the region and the plan
 * decide — the OpenAI address on the person's host before it; an unknown service also gets the root's `/v1` last.
 */
export function openaiBase(url: string, s: ServiceInfo | null): string[] {
  const out: string[] = [];
  const add = pusher(out);
  if (s?.format === 'none') return out;
  const u = parse(url);
  const docs = !!u && !!s && isDocs(u);
  let own: string[] = [];
  if (u && !docs) {
    const root = `${u.origin}${rootPath(u)}`;
    own = /\/v\d+[a-z0-9]*$|\/openai$/i.test(root) ? [root] : [`${root}/v1`, root];
  }
  if (s?.openai_url) {
    if (own[0] && regional(s.openai_url, own[0], s)) add(own[0]);
    add(s.openai_url);
  }
  const derive = s && u && !docs ? DERIVE[s.id] : undefined;
  if (derive && u) add(derive.openai(u));
  for (const x of own) add(x);
  if (!s && u) add(`${u.origin}/v1`);
  return out;
}
