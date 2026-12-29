/**
 * Illustrative prices and model providers for the showcase (T-134, ui/design/providers.md): the same four the mock server starts with — OpenRouter
 * (a model by hand, one from the documentation, one whose check failed), DeepSeek (its last check failed), Mistral
 * (format OpenAI Chat), ProxyAPI (prices and levels missing, the documentation being parsed) — the profile on OpenRouter
 * and the tokens of a session on it. DeepSeek also carries what «Пояснить нейронке» set and the person has not kept yet
 * (T-143), and two runs of the network: one going, one that found nothing. OpenRouter has its service's six notes and
 * Ollama Cloud the network's six long ones of before T-182 (kept in the file as they were) — «Важно знать» shows three, the rest under «Ещё 3».
 */
import type { AiSetup, ChatUsage, DocsJob, ModelProfile, Provider, ProviderModel, ProviderPoolSnapshot, ProvidersResponse } from '@shared/api';

const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
const inMin = (min: number) => new Date(Date.now() + min * 60_000).toISOString();
const NO_PRICE = { input: null, output: null, cache_read: null, cache_write: null };

const model = (over: Partial<ProviderModel> & Pick<ProviderModel, 'id' | 'name'>): ProviderModel => ({
  context: null,
  output: null,
  price: NO_PRICE,
  levels: [],
  default_level: null,
  sources: { name: 'list', context: 'list', output: 'list', price: 'list', levels: 'list', default_level: 'list' },
  edited: [],
  ...over,
});

const provider = (over: Partial<Provider> & Pick<Provider, 'id' | 'name' | 'base_url'>): Provider => ({
  service: null,
  format: 'anthropic',
  key_hint: 'sk-…41de',
  currency: 'USD',
  proxy: false,
  sticky: false,
  strict: false,
  body: {},
  headers: {},
  models: [],
  missing: [],
  notes: [],
  checked_at: ago(120),
  ...over,
});

export const OPENROUTER: Provider = provider({
  id: 'or7k2m9q',
  name: 'OpenRouter',
  base_url: 'https://openrouter.ai/api',
  service: 'openrouter',
  key_hint: 'sk-or-v1-…a1b2',
  keys: [
    { id: 'k1a1b2', label: 'Основной', hint: 'sk-or-v1-…a1b2', enabled: true, added_at: ago(300), legacy: true },
    { id: 'k2c3d4', label: 'Рабочий', hint: 'sk-or-v1-…c3d4', enabled: true, added_at: ago(240) },
    { id: 'k3e5f6', label: 'Резерв', hint: 'sk-or-v1-…e5f6', enabled: true, added_at: ago(180) },
    { id: 'k4g7h8', label: 'Запасной', hint: 'sk-or-v1-…g7h8', enabled: false, added_at: ago(90) },
  ],
  pool: { mode: 'failover', return_to_primary: false, fallback_on_error: true },
  sticky: true,
  body: { provider: { order: ['wafer'], allow_fallbacks: false } },
  notes: [
    'гарантия работы с Claude Code — только у поставщика Anthropic',
    'поставщика выбирает кнопка «Поставщики» у модели: там цены, сжатие и окно',
    'с выбранными поставщиками модели сессия не держится у одного',
    'списывают по цене ответившего поставщика, а не по цене в списке',
    'тарифы для компаний: адреса eu.openrouter.ai и us.openrouter.ai',
    'ключи и расходы можно проверить в личном кабинете сервиса',
  ],
  models: [
    model({
      id: 'deepseek/deepseek-v4.1-flash-1017',
      name: 'DeepSeek V4.1 Flash',
      context: 1_048_576,
      output: 393_216,
      price: { input: 0.15, output: 0.6, cache_read: 0.003, cache_write: null },
      levels: ['off', 'low', 'high', 'max'],
      default_level: 'high',
      check: { at: ago(118), ok: true, levels: [{ level: 'off', ok: true }, { level: 'low', ok: true }, { level: 'max', ok: true }], cache: { read: 9850, total: 9920 } },
    }),
    model({
      id: 'qwen/qwen3.6-coder',
      name: 'Qwen3.6 Coder',
      context: 262_144,
      output: 65_536,
      price: { input: 0.22, output: 0.95, cache_read: 0.022, cache_write: null },
      levels: ['off', 'high'],
      default_level: 'off',
      sources: { name: 'list', context: 'list', output: 'list', price: 'manual', levels: 'list', default_level: 'list' },
      edited: ['price'],
      check: { at: ago(90), ok: true, levels: [{ level: 'off', ok: true }, { level: 'high', ok: true }], cache: { read: 0, total: 8800 } },
    }),
    model({
      id: 'moonshotai/kimi-k2.5',
      name: 'Kimi K2.5',
      context: 262_144,
      output: 32_768,
      price: { input: 0.6, output: 2.5, cache_read: 0.15, cache_write: null },
      levels: ['low', 'medium', 'high'],
      default_level: 'medium',
      sources: { name: 'list', context: 'list', output: 'list', price: 'list', levels: 'docs', default_level: 'docs' },
    }),
    model({
      id: 'z-ai/glm-5',
      name: 'GLM-5',
      context: 204_800,
      output: 131_072,
      price: { input: 0.5, output: 1.9, cache_read: null, cache_write: null },
      check: { at: ago(60), ok: false, error: 'сервис ответил 400: поле thinking не принято → включи «Строгий режим»', levels: [] },
    }),
  ],
});

export const PROVIDER_SAMPLES: ProvidersResponse = {
  proxy: 'HTTP 192.0.2.17:8080, с логином',
  runtime: {
    or7k2m9q: {
      provider: 'or7k2m9q',
      active_key: 'k1a1b2',
      keys: [
        { id: 'k1a1b2', status: 'active', cooldown_until: null, last_error: null, last_error_status: null, last_used_at: ago(2), requests: 48, errors: 0, in_flight: 0, remaining_usd: 14.5 },
        { id: 'k2c3d4', status: 'ready', cooldown_until: null, last_error: null, last_error_status: null, last_used_at: ago(40), requests: 12, errors: 0, in_flight: 0, remaining_usd: 8.2 },
        { id: 'k3e5f6', status: 'cooldown', cooldown_until: inMin(4), last_error: 'лимит запросов (429)', last_error_status: 429, last_used_at: ago(1), requests: 9, errors: 1, in_flight: 0 },
        { id: 'k4g7h8', status: 'disabled', cooldown_until: null, last_error: null, last_error_status: null, last_used_at: null, requests: 0, errors: 0, in_flight: 0 },
      ],
      events: [
        { at: ago(1), kind: 'switch', from_key: 'k3e5f6', to_key: 'k1a1b2', status: 429, reason: 'лимит запросов (429)' },
      ],
    } satisfies ProviderPoolSnapshot,
  },
  providers: [
    OPENROUTER,
    provider({
      id: 'ds3n8x1v',
      name: 'DeepSeek',
      base_url: 'https://api.deepseek.com/anthropic',
      service: 'deepseek',
      key_hint: 'sk-…9f3e',
      currency: 'CNY',
      notes: ['повторяющиеся части запросов сохраняются автоматически'],
      checked_at: ago(1440),
      error: 'последняя проверка: сервис не ответил за 30 с → проверь сеть или повтори позже',
      strict: true,
      pending: {
        at: ago(3),
        lines: ['поставила строгий режим: сервис отвергает незнакомые поля', 'у Pro по умолчанию максимальные размышления, как ты просил', 'формат Anthropic: https://api.deepseek.com/anthropic', 'модели: deepseek-v4-flash, deepseek-v4-pro'],
        todo: ['пополни баланс на platform.deepseek.com'],
        before: null,
      },
      models: [
        model({ id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash', context: 1_048_576, output: 393_216, price: { input: 1, output: 4, cache_read: 0.1, cache_write: null }, levels: ['off', 'high', 'max'], default_level: 'high' }),
        model({ id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', context: 1_048_576, output: 393_216, price: { input: 4, output: 16, cache_read: 0.4, cache_write: null }, levels: ['off', 'high', 'max'], default_level: 'max' }),
      ],
    }),
    provider({
      id: 'ms5b2c7d',
      name: 'Mistral',
      base_url: 'https://api.mistral.ai/v1',
      service: 'mistral',
      format: 'openai-chat',
      key_hint: 'mst-…77c1',
      notes: ['адреса формата Anthropic у сервиса нет'],
      models: [model({ id: 'mistral-large-3', name: 'Mistral Large 3', context: 131_072, output: 32_768, price: { input: 2, output: 6, cache_read: null, cache_write: null } })],
    }),
    provider({
      id: 'ol6c1d9e',
      name: 'Ollama Cloud',
      base_url: 'https://ollama.com',
      service: null,
      key_hint: '7cd…gbS0',
      notes: [
        'Ключ создаётся в настройках аккаунта на ollama.com, облако принимает его только как Authorization: Bearer, без x-api-key.',
        'В прямом API облака модель называется deepseek-v4.1-flash:1017, а суффикс :1017-cloud нужен только в приложении и CLI Ollama.',
        'Стоимость зависит от тарифа, модели и объёма текста. Проверьте условия в личном кабинете сервиса.',
        'Метки cache_control, tool_choice и подсчёт токенов не поддерживаются, кэш работает сам и списывается по сниженной цене.',
        'Число одновременных запросов зависит от тарифа. Остальные запросы ждут в очереди.',
        'Уровни рассуждений модели Ollama публикует только через /api/show, и на страницах они не указаны.',
      ],
      pending: {
        at: ago(2),
        lines: ['взяла облачную модель: локальная Ollama тут не нужна', 'формат Anthropic: https://ollama.com', 'модель glm-5.3-flash ответила', 'модели: deepseek-v4.1-flash:1017'],
        todo: ['пополни баланс или оформи подписку: облако платное'],
        before: null,
      },
      models: [model({ id: 'deepseek-v4.1-flash:1017', name: 'DeepSeek V4.1 Flash', context: 1_048_576, price: { input: 0.3, output: 1.2, cache_read: null, cache_write: null }, sources: { name: 'list', context: 'docs', price: 'docs' } })],
    }),
    provider({
      id: 'px4h6j2k',
      name: 'ProxyAPI',
      base_url: 'https://api.proxyapi.ru/anthropic',
      currency: 'RUB',
      checked_at: ago(10),
      missing: ['цены', 'уровни размышлений'],
      models: [model({ id: 'claude-sonnet-5-5', name: 'claude-sonnet-5-5', context: 200_000, sources: { name: 'list', context: 'list' } })],
    }),
  ],
};

/** «Пояснить нейронке» (T-143): a new service on its way, and one the network did not find. */
export const AI_SETUPS: AiSetup[] = [
  { id: 'ai1run00', text: 'Хочу OpenRouter, модель Kimi K2.5, поставщик Groq, без запасных', state: 'running', started: ago(1), lines: [], provider: null },
  {
    id: 'ai2fail0',
    text: 'Подключи сервис Неизвестный ИИ, модель самая умная',
    state: 'failed',
    started: ago(12),
    lines: ['нейросеть не нашла такой сервис → поясни иначе: название сервиса и его сайт'],
    provider: null,
  },
];

/** «Разобрать документацию» of ProxyAPI on its way. */
export const DOCS_RUNNING: DocsJob = { provider: 'px4h6j2k', state: 'running', started: ago(0.2), lines: ['Ищу документацию proxyapi.ru…', 'Нашёл страницу цен: proxyapi.ru/pricing'] };

export const PROVIDER_PROFILE: ModelProfile = {
  id: 'c9d0e1f2',
  name: 'DeepSeek V4.1 Flash',
  model: 'deepseek/deepseek-v4.1-flash-1017',
  provider: 'or7k2m9q',
  level: 'high',
  prompt: 'Отвечай по-русски, коротко.\nСначала читай код, потом предлагай.\nНе трогай src/shared без спроса.\nПроверки — npm test.',
};

/** The tokens of a session on the profile: $0.0071, 96 % of the input from the cache. */
export const SAMPLE_USAGE: ChatUsage = { 'deepseek/deepseek-v4.1-flash-1017': { input: 18_400, output: 5_210, cache_read: 412_300, cache_write: 0, requests: 23 } };
