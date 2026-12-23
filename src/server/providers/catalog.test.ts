import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CatalogModel } from '../../shared/api.js';
import {
  bothubPrices,
  completeModel,
  fillFrom,
  levelsOfOptions,
  modelsDevIndex,
  modelsDevLookup,
  orderLevels,
  parseModelsList,
  readBotHub,
  readCatalog,
  readCloudRu,
  readDeepInfra,
  readDeepSeek,
  readHuggingFace,
  readOpenCode,
  readOpenRouter,
  readVercel,
  type ListedModel,
} from './catalog.js';
import { SERVICES, recognize } from './known.js';
import { NO_PRICE, type GetJson, type ServiceInfo } from './types.js';

/** Answers saved by T-133 on 31.10.2026, cut down (see `fixtures/`). */
const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const fx = (name: string): unknown => JSON.parse(fs.readFileSync(path.join(FIXTURES, name), 'utf8'));

const byId = (models: readonly CatalogModel[], id: string) => {
  const m = models.find((x) => x.id === id);
  if (!m) throw new Error(`no ${id} in ${models.map((x) => x.id).join(', ')}`);
  return m as ListedModel;
};
const service = (id: string): ServiceInfo => {
  const s = SERVICES.find((x) => x.id === id);
  if (!s) throw new Error(id);
  return s;
};

describe('levels', () => {
  it('in the order of the scale, once each, unknown words dropped', () => {
    expect(orderLevels(['max', 'low', 'off', 'low', null, 'xhigh'])).toEqual(['off', 'low', 'xhigh', 'max']);
    expect(levelsOfOptions(['max', 'none', 'instant', 'medium'])).toEqual(['off', 'medium', 'max']);
  });

  it('reasoning_options of three kinds: effort, toggle (off), budget (on; min 0 — off)', () => {
    expect(levelsOfOptions([{ type: 'toggle' }, { type: 'effort', values: ['low', 'high', 'max'] }])).toEqual(['off', 'low', 'high', 'max']);
    expect(levelsOfOptions([{ type: 'effort', values: ['none', 'low', 'high', 'max'] }])).toEqual(['off', 'low', 'high', 'max']);
    expect(levelsOfOptions([{ type: 'toggle' }])).toEqual(['off', 'high']);
    expect(levelsOfOptions([{ type: 'budget_tokens', min: 1024 }])).toEqual(['high']);
    expect(levelsOfOptions([{ type: 'budget_tokens', min: 0, max: 24576 }])).toEqual(['off', 'high']);
    expect(levelsOfOptions([{ type: 'toggle' }, { type: 'effort', values: ['low', 'medium', 'xhigh'] }, { type: 'budget_tokens', min: 0 }])).toEqual(['off', 'low', 'medium', 'xhigh']);
    expect(levelsOfOptions(null)).toEqual([]);
    expect(levelsOfOptions([])).toEqual([]);
  });
});

describe('parseModelsList — the table of common field names', () => {
  it('Anthropic shape (OpenRouter with anthropic-version): max_input_tokens is the window, max_tokens the output', () => {
    const ms = parseModelsList(fx('openrouter-models-anthropic.json'));
    expect(ms.map((m) => [m.id, m.name, m.context, m.output])).toEqual([
      ['anthropic/particle-ai/particle-1[1m]', 'Particle AI: Particle-1', 1_048_576, 131_072],
      ['anthropic/openai/gpt-6.1-terra-pro', 'OpenAI: GPT-6.1 Terra Pro', 922_000, 128_000],
    ]);
    expect(ms[0].price).toEqual(NO_PRICE);
    expect(ms[0].levels).toEqual([]);
  });

  it('Anthropic\'s own list (example of its documentation): levels from capabilities, 0 is not a size', () => {
    const [m] = parseModelsList(fx('anthropic-models.json'));
    expect(m).toMatchObject({ id: 'claude-opus-5-5', name: 'Claude Opus 5.5', context: null, output: null, levels: ['off', 'low', 'medium', 'high', 'xhigh', 'max'] });
  });

  it('xAI (example of its documentation): cents per 100M tokens → per 1M, capabilities.reasoning_effort', () => {
    const ms = parseModelsList(fx('xai-models.json'));
    expect(byId(ms, 'latest')).toMatchObject({ context: 131_072, price: { input: 1.25, output: 2.5, cache_read: 0.2, cache_write: null }, levels: [] });
    expect(byId(ms, 'grok-420-reasoning')).toMatchObject({
      context: 256_000,
      price: { input: 2, output: 8, cache_read: 0.2, cache_write: null },
      levels: ['low', 'medium', 'high', 'xhigh'],
      default_level: 'high',
    });
    expect(byId(ms, 'grok-imagine-image').price).toEqual(NO_PRICE);
  });

  it('DeepInfra\'s OpenAI list: metadata.*, max_tokens equal to the window tells no output', () => {
    const ms = parseModelsList(fx('deepinfra-openai-models.json'));
    expect(byId(ms, 'moonshotai/Kimi-K3')).toMatchObject({ context: 1_048_576, output: null, price: { input: 2.85, output: 14.25, cache_read: 0.285, cache_write: null } });
    expect(byId(ms, 'anthropic/claude-sonnet-4-6').price).toEqual({ input: 3, output: 15, cache_read: null, cache_write: null });
  });

  it('DeepSeek (example of its documentation): context_window, max_output_tokens, effort.supported_levels', () => {
    const ms = parseModelsList(fx('deepseek-models.json'));
    expect(byId(ms, 'deepseek-flash')).toMatchObject({ name: 'DeepSeek-V4.1-Flash', context: 1_048_576, output: 393_216, levels: ['low', 'high', 'max'], default_level: 'high' });
  });

  it('Gemini\'s shape by its documented schema: {models:[…]}, `models/` cut, inputTokenLimit/outputTokenLimit', () => {
    const ms = parseModelsList({ models: [{ name: 'models/gemini-3.8-flash', displayName: 'Gemini 3.8 Flash', inputTokenLimit: 1_048_576, outputTokenLimit: 65_536, thinking: true }] });
    expect(ms).toEqual([
      expect.objectContaining({ id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', context: 1_048_576, output: 65_536, levels: [] }),
    ]);
  });

  it('a bare array; numbers per 1M; strings per token; junk and repeats skipped', () => {
    const ms = parseModelsList([
      { id: 'a', context_window: '200000', max_output_tokens: 8192, pricing: { input: 1.5, output: 6 }, supported_reasoning_efforts: ['high', 'none', 'minimal'] },
      { id: 'b', max_context_length: 32768, pricing: { input: '0.0000015', output: '0.000006' } },
      { id: 'a', context_window: 1 },
      1,
      null,
      { object: 'model' },
    ]);
    expect(ms.map((m) => m.id)).toEqual(['a', 'b']);
    expect(ms[0]).toMatchObject({ context: 200_000, output: 8192, price: { input: 1.5, output: 6 }, levels: ['off', 'minimal', 'high'] });
    expect(ms[1]).toMatchObject({ context: 32_768, output: null, price: { input: 1.5, output: 6 } });
    expect(ms[0].sources).toEqual({ context: 'list', output: 'list', price: 'list', levels: 'list' });
  });

  it('not a list — nothing', () => {
    expect(parseModelsList({ error: 'bad' })).toEqual([]);
    expect(parseModelsList(null)).toEqual([]);
    expect(parseModelsList('[]')).toEqual([]);
  });
});

describe('the readers of the services\' lists (saved answers)', () => {
  it('OpenRouter: per token → per 1M, levels shallow → deep, the Anthropic address marked, the others kept', () => {
    const ms = readOpenRouter(fx('openrouter-models.json'));
    expect(ms.map((m) => m.id)).toEqual([
      'particle-ai/particle-1',
      'z-ai/glm-5.3',
      'anthropic/claude-haiku-5.5',
      'qwen/qwen3.8-omni-flash',
      'openrouter/auto-beta',
      'openai/gpt-6.1-terra-pro:batch',
    ]);
    expect(byId(ms, 'z-ai/glm-5.3')).toMatchObject({
      name: 'Z.ai: GLM 5.3',
      context: 1_048_576,
      output: 943_718,
      price: { input: 0.0699, output: 1.4, cache_read: 0.0689, cache_write: null },
      levels: ['low', 'high', 'max'],
      default_level: 'max',
      anthropic: true,
    });
    expect(byId(ms, 'particle-ai/particle-1')).toMatchObject({ levels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'], default_level: 'high' });
    expect(byId(ms, 'anthropic/claude-haiku-5.5')).toMatchObject({
      price: { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125 },
      levels: ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
      default_level: 'medium',
    });
    // reasoning without a set of efforts: no levels from the list (models.dev may tell)
    expect(byId(ms, 'qwen/qwen3.8-omni-flash').levels).toEqual([]);
    // a router: the price "-1" is not known
    expect(byId(ms, 'openrouter/auto-beta')).toMatchObject({ price: NO_PRICE, context: 2_000_000, output: 65_536 });
    // `mandatory`: no `off`; empty `endpoints` — the list does not say
    const batch = byId(ms, 'openai/gpt-6.1-terra-pro:batch');
    expect(batch.levels).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(batch.anthropic).toBeUndefined();
    expect(byId(ms, 'z-ai/glm-5.3').sources).toEqual({ name: 'list', context: 'list', output: 'list', price: 'list', levels: 'list', default_level: 'list' });
  });

  it('Vercel: the language models, max_tokens is the output, reasoning_options', () => {
    const ms = readVercel(fx('vercel-models.json'));
    expect(ms.map((m) => m.id)).toEqual(['deepseek/deepseek-v4-pro', 'anthropic/claude-opus-5.5', 'alibaba/qwen-3-14b', 'alibaba/qwen3-max-thinking', 'inception/mercury-2']);
    expect(byId(ms, 'deepseek/deepseek-v4-pro')).toMatchObject({
      context: 1_000_000,
      output: 384_000,
      price: { input: 0.66, output: 1.98, cache_read: 0.022, cache_write: null },
      levels: ['off', 'low', 'high', 'max'],
    });
    expect(byId(ms, 'anthropic/claude-opus-5.5')).toMatchObject({ price: { input: 4, output: 20, cache_read: 0.2, cache_write: 5 }, levels: ['low', 'medium', 'high', 'xhigh', 'max'] });
    expect(byId(ms, 'alibaba/qwen-3-14b').levels).toEqual(['off', 'high']);
    expect(byId(ms, 'alibaba/qwen3-max-thinking').levels).toEqual(['high']);
    expect(byId(ms, 'inception/mercury-2').levels).toEqual(['low', 'medium', 'high']);
  });

  it('Hugging Face: the least window of the providers, the prices of the fastest one with prices', () => {
    const ms = readHuggingFace(fx('hf-models.json'));
    expect(byId(ms, 'deepseek-ai/DeepSeek-V4.1-Flash-1017')).toMatchObject({ context: 1_048_576, output: null, price: { input: 0.3, output: 1.2, cache_read: null, cache_write: null }, levels: [] });
    // nscale (118.7 t/s) is faster than deepinfra ($0.9, 30 t/s): `:fastest` takes it
    expect(byId(ms, 'zai-org/GLM-5.3').price).toEqual({ input: 1.4, output: 4.4, cache_read: null, cache_write: null });
    expect(byId(ms, 'zai-org/GLM-5.3-BF16')).toMatchObject({ context: null, price: NO_PRICE });
  });

  it('DeepInfra: text models only, max_tokens is the window, cents per token → per 1M, the cache as a share', () => {
    const ms = readDeepInfra(fx('deepinfra-models-list.json'));
    expect(ms.map((m) => m.id)).toEqual(['moonshotai/Kimi-K3', 'zai-org/GLM-5.2', 'deepseek-ai/DeepSeek-V4.1-Flash-1017', 'anthropic/claude-sonnet-4-6']);
    expect(byId(ms, 'moonshotai/Kimi-K3')).toMatchObject({ context: 1_048_576, output: null, price: { input: 2.85, output: 14.25, cache_read: 0.285, cache_write: null }, anthropic: true });
    const glm = byId(ms, 'zai-org/GLM-5.2');
    expect(glm.price.input).toBe(0.75);
    expect(glm.price.cache_read).toBeCloseTo(0.14, 6);
    expect(byId(ms, 'deepseek-ai/DeepSeek-V4.1-Flash-1017').price).toEqual({ input: 0.2, output: 0.6, cache_read: 0.006, cache_write: null });
  });

  it('BotHub: the children open to the API, apiParams give the output and the levels, prices from /pricing/models', () => {
    const ms = readBotHub(fx('bothub-model-list-compact.json'));
    expect(ms.map((m) => m.id)).toEqual(['claude-opus-5.5', 'claude-haiku-5.5', 'deepseek-v4-flash', 'deepseek-v4-pro']);
    expect(byId(ms, 'claude-opus-5.5')).toMatchObject({ context: 1_000_000, output: 128_000, levels: ['low', 'medium', 'high', 'xhigh', 'max'], default_level: 'high', price: NO_PRICE });
    expect(byId(ms, 'claude-haiku-5.5')).toMatchObject({ levels: ['off', 'low', 'medium', 'high', 'xhigh', 'max'], default_level: 'medium' });
    expect(byId(ms, 'deepseek-v4-flash')).toMatchObject({ output: 393_216, levels: ['off', 'high', 'xhigh'] });

    const rub = readBotHub(fx('bothub-model-list-compact.json'));
    bothubPrices(rub, fx('bothub-pricing-models.json'), 'RUB');
    expect(byId(rub, 'claude-opus-5.5').price).toEqual({ input: 432.193393, output: 2160.966964, cache_read: 21.60967, cache_write: 540.241741 });
    expect(byId(rub, 'claude-opus-5.5').sources?.price).toBe('list');
    const usd = readBotHub(fx('bothub-model-list-compact.json'));
    bothubPrices(usd, fx('bothub-pricing-models.json'), 'USD');
    expect(byId(usd, 'deepseek-v4-pro').price).toEqual({ input: 0.726085, output: 2.178255, cache_read: 0.061263, cache_write: 0.726085 });
    const cny = readBotHub(fx('bothub-model-list-compact.json'));
    bothubPrices(cny, fx('bothub-pricing-models.json'), 'CNY');
    expect(byId(cny, 'deepseek-v4-pro').price).toEqual(NO_PRICE);
  });

  it('Cloud.ru: language models, rubles for 1M, the Anthropic address from metadata.endpoints', () => {
    const ms = readCloudRu(fx('cloudru-models.json'));
    expect(ms.map((m) => m.id)).toEqual(['anthropic/claude-opus-4.8', 'openai/gpt-oss-120b', 'deepseek-ai/DeepSeek-V4-Pro', 'MiniMaxAI/MiniMax-M3', 'ai-sage/GigaChat3.5-432B-A28B-Reasoning']);
    expect(byId(ms, 'anthropic/claude-opus-4.8')).toMatchObject({
      name: 'Claude Opus 4.8',
      context: 1_000_000,
      output: null,
      price: { input: 854, output: 4270, cache_read: 85.4, cache_write: 1067.5 },
      anthropic: true,
    });
    expect(byId(ms, 'openai/gpt-oss-120b')).toMatchObject({ anthropic: true, price: { input: 15.86, output: 61, cache_read: null, cache_write: null } });
    expect(byId(ms, 'deepseek-ai/DeepSeek-V4-Pro').anthropic).toBe(false);
  });

  it('DeepSeek: thinking can be turned off on every model', () => {
    const ms = readDeepSeek(fx('deepseek-models.json'));
    expect(byId(ms, 'deepseek-flash')).toMatchObject({ levels: ['off', 'low', 'high', 'max'], default_level: 'high', context: 1_048_576, output: 393_216 });
  });

  it('OpenCode Go / V2: cost.text.*, TTL cache.write objects, capabilities.reasoning, limit.input, chat-only non-free filtering', () => {
    const ms = readOpenCode(fx('opencode-go-models.json'));
    expect(ms.map((m) => m.id)).toEqual(['deepseek-v4.1-flash', 'deepseek-v4.1-flash-fast', 'gpt-6-luna', 'claude-haiku-5-5', 'qwen4-max', 'minimax-m3']);
    expect(byId(ms, 'deepseek-v4.1-flash')).toMatchObject({
      name: 'DeepSeek V4.1 Flash 1214',
      context: 1_000_000,
      output: 384_000,
      price: { input: 0.15, output: 0.6, cache_read: 0.003, cache_write: null },
      levels: ['low', 'high', 'max'],
      default_level: null,
      anthropic: true,
    });
    expect(byId(ms, 'deepseek-v4.1-flash-fast').levels).toEqual(['off', 'low', 'high', 'max']);
    expect(byId(ms, 'gpt-6-luna')).toMatchObject({
      context: 922_000,
      output: 128_000,
      price: { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125 },
      levels: ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
    });
    expect(byId(ms, 'claude-haiku-5-5')).toMatchObject({
      price: { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125 },
      levels: ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
      default_level: 'medium',
    });
    expect(byId(ms, 'qwen4-max')).toMatchObject({
      price: { input: 1.5, output: 4.5, cache_read: 0.075, cache_write: 1.875 },
      levels: ['off', 'low', 'high', 'xhigh'],
    });
    expect(byId(ms, 'minimax-m3').levels).toEqual(['off', 'high']);
    // generic parseModelsList also understands OpenCode V2 fields directly
    const generic = parseModelsList(fx('opencode-go-models.json'));
    expect(byId(generic, 'deepseek-v4.1-flash')).toMatchObject({
      context: 1_000_000,
      output: 384_000,
      price: { input: 0.15, output: 0.6, cache_read: 0.003, cache_write: null },
      levels: ['low', 'high', 'max'],
    });
    // m5: non-`-free` zero-price model outside Go (e.g. big-pickle) and abbreviated non-chat models are filtered;
    // abbreviated metadata-less chat model stays without claiming `anthropic: true`
    const edge = readOpenCode({
      data: [
        { id: 'big-pickle', type: 'chat', modalities: { output: ['text'] }, go: null, cost: { text: { input: { price: 0 }, output: { price: 0 } } } },
        { id: 'zero-input-only', type: 'chat', modalities: { output: ['text'] }, cost: { text: { input: { price: 0 } } } },
        { id: 'text-embedding-3-large' },
        { id: 'abbreviated-chat-model', name: 'Abbreviated Chat' },
      ],
    });
    expect(edge.map((m) => m.id)).toEqual(['abbreviated-chat-model']);
    expect(edge[0].anthropic).toBeUndefined();
    // m4: empty capabilities.reasoning does not shadow Anthropic capabilities.effort
    const fallbackCaps = parseModelsList({
      data: [
        {
          id: 'hybrid-caps',
          capabilities: {
            reasoning: {},
            effort: { low: { supported: true }, high: { supported: true } },
            thinking: { types: { disabled: { supported: true } } },
          },
        },
      ],
    });
    expect(fallbackCaps[0].levels).toEqual(['off', 'low', 'high']);
  });
});

/** A fake of the GET: answers by the address, records the calls. */
function fakeGet(routes: Record<string, { status: number; json: unknown } | Error | ((h: Record<string, string>) => { status: number; json: unknown })>) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const get: GetJson = async (url, headers = {}) => {
    calls.push({ url, headers });
    const r = routes[url];
    if (!r) return { status: 404, json: { error: 'not found' } };
    if (r instanceof Error) throw r;
    return typeof r === 'function' ? r(headers) : r;
  };
  return { get, calls };
}

describe('readCatalog', () => {
  it('a known service: its reader at its address, the key as Bearer', async () => {
    const { get, calls } = fakeGet({ 'https://openrouter.ai/api/v1/models': { status: 200, json: fx('openrouter-models.json') } });
    const r = await readCatalog(recognize('https://openrouter.ai/api'), 'https://openrouter.ai/api', 'sk-or-1', get);
    expect(r.source).toBe('список сервиса');
    expect(r.models).toHaveLength(6);
    expect(byId(r.models, 'z-ai/glm-5.3').anthropic).toBe(true);
    expect(calls).toEqual([{ url: 'https://openrouter.ai/api/v1/models', headers: { Authorization: 'Bearer sk-or-1' } }]);
  });

  it('an unknown service: {base}/v1/models with Bearer, then with x-api-key and anthropic-version', async () => {
    const { get, calls } = fakeGet({
      'https://llm.example.com/anthropic/v1/models': (h) => (h['x-api-key'] === 'k1' ? { status: 200, json: fx('openrouter-models-anthropic.json') } : { status: 401, json: {} }),
    });
    const r = await readCatalog(null, 'https://llm.example.com/anthropic', 'k1', get);
    expect(r.models.map((m) => m.id)).toEqual(['anthropic/particle-ai/particle-1[1m]', 'anthropic/openai/gpt-6.1-terra-pro']);
    expect(calls.map((c) => c.headers)).toEqual([{ Authorization: 'Bearer k1' }, { 'x-api-key': 'k1', 'anthropic-version': '2023-06-01' }]);
  });

  it('an OpenAI root: {base}/models', async () => {
    const { get, calls } = fakeGet({ 'https://llm.example.com/v1/models': { status: 200, json: { data: [{ id: 'm1' }] } } });
    const r = await readCatalog(null, 'https://llm.example.com/v1/', null, get);
    expect(r.models.map((m) => m.id)).toEqual(['m1']);
    expect(calls).toEqual([{ url: 'https://llm.example.com/v1/models', headers: {} }]);
  });

  it('the list not got — the words for the person; the most telling answer of the attempts', async () => {
    const fail = (routes: Parameters<typeof fakeGet>[0], key: string | null, base = 'https://llm.example.com') =>
      readCatalog(null, base, key, fakeGet(routes).get).then(
        () => 'got',
        (e: Error) => e.message,
      );
    expect(await fail({}, null)).toBe('список моделей не получен: сервис ответил 404 — по этому адресу списка нет');
    expect(await fail({ 'https://llm.example.com/models': { status: 401, json: {} } }, 'k')).toBe('список моделей не получен: сервис ответил 401 — ключ не подошёл');
    expect(await fail({ 'https://llm.example.com/v1/models': { status: 401, json: {} } }, null)).toBe('список моделей не получен: сервис ответил 401 — нужен ключ');
    expect(await fail({ 'https://llm.example.com/v1/models': { status: 503, json: {} } }, null)).toBe('список моделей не получен: сервис ответил 503 — сбой на стороне сервиса');
    expect(await fail({ 'https://llm.example.com/v1/models': { status: 200, json: { ok: true } } }, null)).toBe('список моделей не получен: ответ не похож на список моделей');
    expect(await fail({ 'https://llm.example.com/v1/models': new Error('ECONNRESET'), 'https://llm.example.com/models': new Error('ECONNRESET') }, null)).toBe(
      'список моделей не получен: сервис не ответил (ECONNRESET)',
    );
    // a known service with a key that did not fit
    const deepseek = await readCatalog(service('deepseek'), 'https://api.deepseek.com/anthropic', 'bad', fakeGet({ 'https://api.deepseek.com/models': { status: 401, json: {} } }).get).catch((e: Error) => e.message);
    expect(deepseek).toBe('список моделей не получен: сервис ответил 401 — ключ не подошёл');
  });

  it('a service that lists nothing: its description\'s models, no request; a copy, not the description itself', async () => {
    const { get, calls } = fakeGet({});
    const r = await readCatalog(service('alibaba'), 'https://dashscope-intl.aliyuncs.com/apps/anthropic', 'k', get);
    expect(calls).toEqual([]);
    expect(r.source).toBe('описание сервиса');
    expect(r.models.map((m) => m.id)).toContain('qwen3.8-max');
    expect(byId(r.models, 'deepseek-v4-pro').price).toEqual(NO_PRICE);
    r.models[0].levels.push('max');
    expect(service('alibaba').models?.[0].levels).not.toContain('max');
    const none = await readCatalog(service('bedrock'), 'https://bedrock-runtime.us-east-1.amazonaws.com/anthropic', 'k', get);
    expect(none).toEqual({ models: [], source: 'сервис не отдаёт список моделей' });
  });

  it('the list with the description: the description fills what the list lacks, by the same id', async () => {
    const { get } = fakeGet({ 'https://api.deepseek.com/models': { status: 200, json: fx('deepseek-models.json') } });
    const source = service('deepseek');
    const custom = { ...source, models: source.models?.map((m) => ({ ...m, price: { input: 0.15, output: 0.6, cache_read: 0.003, cache_write: null } })) };
    const r = await readCatalog(custom, 'https://api.deepseek.com/anthropic', 'k', get);
    expect(r.source).toBe('список сервиса и описание сервиса');
    const flash = byId(r.models, 'deepseek-flash');
    expect(flash).toMatchObject({ name: 'DeepSeek-V4.1-Flash', context: 1_048_576, price: { input: 0.15, output: 0.6, cache_read: 0.003, cache_write: null }, levels: ['off', 'low', 'high', 'max'] });
    expect(flash.sources).toMatchObject({ name: 'list', context: 'list', levels: 'list', price: 'service' });
  });

  it('a list of ids only (AnyModel): the description\'s context by id, a new model stays bare', async () => {
    const { get } = fakeGet({ 'https://anymodel.org/v1/models': { status: 200, json: { data: [{ id: 'CC/claude-opus-5-5', object: 'model' }, { id: 'brand/new', object: 'model' }] } } });
    const r = await readCatalog(recognize('https://anymodel.org/v1'), 'https://anymodel.org', 'k', get);
    expect(byId(r.models, 'CC/claude-opus-5-5')).toMatchObject({ name: 'Claude Opus 5.5', price: NO_PRICE, context: 1_000_000 });
    expect(byId(r.models, 'brand/new')).toMatchObject({ name: 'brand/new', price: NO_PRICE });
  });

  it('BotHub: the list, then the prices in the service\'s currency; the prices failing leave the list', async () => {
    const list = { status: 200, json: fx('bothub-model-list-compact.json') };
    const ok = fakeGet({ 'https://bothub.chat/api/v2/model/list/compact': list, 'https://bothub.chat/api/v2/pricing/models': { status: 200, json: fx('bothub-pricing-models.json') } });
    const r = await readCatalog(service('bothub'), 'https://bothub.chat/api/v2/anthropic', 'k', ok.get);
    expect(byId(r.models, 'claude-opus-5.5').price.input).toBe(432.193393);
    expect(ok.calls.map((c) => c.url)).toEqual(['https://bothub.chat/api/v2/model/list/compact', 'https://bothub.chat/api/v2/pricing/models']);
    const down = fakeGet({ 'https://bothub.chat/api/v2/model/list/compact': list, 'https://bothub.chat/api/v2/pricing/models': new Error('ETIMEDOUT') });
    const r2 = await readCatalog(service('bothub'), 'https://bothub.chat/api/v2/anthropic', null, down.get);
    expect(r2.models).toHaveLength(4);
    expect(byId(r2.models, 'claude-opus-5.5').price).toEqual(NO_PRICE);
  });

  it('a list address starting with / is on the host of the base (a region)', async () => {
    const s: ServiceInfo = { ...service('alibaba'), catalog: 'models', catalog_url: '/compatible-mode/v1/models', models: [] };
    const { get, calls } = fakeGet({ 'https://dashscope-us.aliyuncs.com/compatible-mode/v1/models': { status: 200, json: { data: [{ id: 'qwen3.8-max' }] } } });
    const r = await readCatalog(s, 'https://dashscope-us.aliyuncs.com/apps/anthropic', 'k', get);
    expect(r.models.map((m) => m.id)).toEqual(['qwen3.8-max']);
    expect(calls[0].url).toBe('https://dashscope-us.aliyuncs.com/compatible-mode/v1/models');
  });

  it('every reader of the built-in services runs on its saved answer or its description', async () => {
    const answers: Record<string, unknown> = {
      openrouter: fx('openrouter-models.json'),
      vercel: fx('vercel-models.json'),
      huggingface: fx('hf-models.json'),
      deepinfra: fx('deepinfra-models-list.json'),
      cloudru: fx('cloudru-models.json'),
      deepseek: fx('deepseek-models.json'),
      bothub: fx('bothub-model-list-compact.json'),
      opencode: fx('opencode-go-models.json'),
    };
    for (const s of SERVICES) {
      const get: GetJson = async (url) => {
        if (url.endsWith('/pricing/models')) return { status: 200, json: fx('bothub-pricing-models.json') };
        return { status: 200, json: answers[s.catalog] ?? { data: [{ id: 'some-model' }] } };
      };
      const r = await readCatalog(s, s.base_url ?? s.openai_url ?? 'https://example.com', 'k', get);
      if (s.catalog === 'none' && !s.models?.length) expect(r.models, s.id).toEqual([]);
      else expect(r.models.length, s.id).toBeGreaterThan(0);
    }
  });
});

describe('fillFrom', () => {
  const base: ListedModel = {
    id: 'x/model',
    name: 'x/model',
    context: null,
    output: 8192,
    price: { input: 1, output: null, cache_read: null, cache_write: null },
    levels: [],
  };

  it('fills the empty fields, never the known ones; the price is taken whole or not at all', () => {
    const out = fillFrom(base, { name: 'Model', context: 128_000, output: 4096, price: { input: 9, output: 9, cache_read: 9, cache_write: 9 }, levels: ['low', 'high'] }, 'models.dev');
    expect(out).toMatchObject({ name: 'Model', context: 128_000, output: 8192, price: { input: 1, output: null }, levels: ['low', 'high'] });
    expect(out.sources).toEqual({ name: 'models.dev', context: 'models.dev', levels: 'models.dev' });
    const empty = fillFrom({ ...base, price: { ...NO_PRICE } }, { price: { input: 2, output: 8, cache_read: null, cache_write: null } });
    expect(empty.price).toEqual({ input: 2, output: 8, cache_read: null, cache_write: null });
    expect(empty.sources).toBeUndefined();
  });

  it('keeps a real name, does not touch the base, null — the base as is', () => {
    const named = { ...base, name: 'Mine' };
    expect(fillFrom(named, { name: 'Theirs' }).name).toBe('Mine');
    const before = JSON.stringify(base);
    fillFrom(base, { levels: ['high'] });
    expect(JSON.stringify(base)).toBe(before);
    expect(fillFrom(base, null)).toBe(base);
  });

  it('a default level not among the levels is dropped', () => {
    expect(fillFrom({ ...base, levels: ['low', 'high'] }, { default_level: 'max' }).default_level).toBeNull();
    expect(fillFrom(base, { levels: ['low', 'high'], default_level: 'high' }).default_level).toBe('high');
  });
});

describe('models.dev', () => {
  const idx = modelsDevIndex(fx('models-dev.json'));

  it('at the given provider: exact id, its window, prices in dollars, levels', () => {
    expect(modelsDevLookup(idx, 'deepseek-flash', 'deepseek')).toEqual({
      name: 'DeepSeek V4.1 Flash 1017',
      context: 1_048_576,
      output: 393_216,
      price: { input: 0.15, output: 0.6, cache_read: 0.003, cache_write: null },
      levels: ['off', 'low', 'high', 'max'],
    });
    expect(modelsDevLookup(idx, 'qwen3.8-max', 'alibaba')?.levels).toEqual(['off', 'low', 'medium', 'xhigh']);
    expect(modelsDevLookup(idx, 'claude-sonnet-4-5-20250929', 'anthropic')?.levels).toEqual(['high']);
  });

  it('a subscription plan\'s zero prices stay at the plan itself', () => {
    expect(modelsDevLookup(idx, 'deepseek-v4-pro', 'alibaba-token-plan')?.price).toEqual({ input: 0, output: 0, cache_read: 0, cache_write: 0 });
  });

  it('across providers: the author\'s own entry first, not a reseller\'s', () => {
    // openrouter has the exact id at $1.6, deepseek's own entry is $0.66
    expect(modelsDevLookup(idx, 'deepseek/deepseek-v4-pro')?.price.input).toBe(0.66);
    expect(modelsDevLookup(idx, 'deepseek-ai/DeepSeek-V4-Pro-0813')?.price.input).toBe(0.66);
    // the date at the end, the case, `.` for `-`, Claude Code's [1m], a routing suffix
    expect(modelsDevLookup(idx, 'anthropic/claude-opus-5.5')?.price).toEqual({ input: 4, output: 20, cache_read: 0.2, cache_write: 5 });
    expect(modelsDevLookup(idx, 'claude-code/anthropic/claude-opus-5.5[1m]')?.context).toBe(1_000_000);
    expect(modelsDevLookup(idx, 'z-ai/glm-5.3:nitro')?.price).toEqual({ input: 1.4, output: 4.4, cache_read: 0.26, cache_write: 0 });
    // a provider without the model: the search goes on across all
    expect(modelsDevLookup(idx, 'glm-5.3', 'alibaba')?.price.input).toBe(1.4);
  });

  it('the window is the input limit when there is a smaller one', () => {
    expect(modelsDevLookup(idx, 'gpt-5.5', 'openai')?.context).toBe(922_000);
  });

  it('another provider\'s zero prices are not this model\'s; ties go to the provider first by name; nothing — null', () => {
    const small = modelsDevIndex({
      plan: { models: { 'only-here': { id: 'only-here', name: 'Only', limit: { context: 1000, output: 100 }, cost: { input: 0, output: 0 } } } },
      'b-prov': { models: { twin: { id: 'twin', name: 'Twin B', limit: { context: 2000, output: 100 }, cost: { input: 2, output: 2 } } } },
      'a-prov': { models: { twin: { id: 'twin', name: 'Twin A', limit: { context: 2000, output: 100 }, cost: { input: 1, output: 1 } } } },
    });
    expect(modelsDevLookup(small, 'only-here')?.price).toEqual(NO_PRICE);
    expect(modelsDevLookup(small, 'only-here', 'plan')?.price).toEqual({ input: 0, output: 0, cache_read: null, cache_write: null });
    expect(modelsDevLookup(small, 'twin')?.name).toBe('Twin A');
    expect(modelsDevLookup(small, 'nothing-like-it')).toBeNull();
    expect(modelsDevLookup(small, '  ')).toBeNull();
    expect(modelsDevIndex(null).all.exact.size).toBe(0);
  });

  it('completeModel: models.dev\'s dollars only for a provider in dollars, then the service\'s levels', () => {
    const bare: ListedModel = { id: 'deepseek/deepseek-v4-pro', name: 'deepseek/deepseek-v4-pro', context: null, output: null, price: { ...NO_PRICE }, levels: [] };
    const usd = completeModel(bare, idx, service('openrouter'));
    expect(usd).toMatchObject({ name: 'DeepSeek V4 Pro', price: { input: 1.6 }, context: 1_048_576 });
    expect(usd.sources).toMatchObject({ price: 'models.dev', context: 'models.dev' });
    const rub = completeModel(bare, idx, service('proxyapi'));
    expect(rub.price).toEqual(NO_PRICE);
    expect(rub.context).toBe(1_048_576);
    expect(completeModel(bare, idx, service('openrouter'), 'RUB').price).toEqual(NO_PRICE);
    const unknown: ListedModel = { ...bare, id: 'grok-9-secret', name: 'grok-9-secret' };
    expect(completeModel(unknown, idx, service('xai'))).toMatchObject({ levels: ['low', 'medium', 'high', 'xhigh'], sources: { levels: 'service' } });
    expect(completeModel(unknown, null, null)).toEqual(unknown);
  });

  it('models.dev v2 schema (M3) and explicit capabilities.reasoning.supported=false (m4)', () => {
    const v2 = modelsDevIndex({
      'opencode-go': {
        models: {
          'v2-model': {
            id: 'v2-model',
            name: 'V2 Model',
            limit: { context: 1_000_000, input: 900_000, output: 128_000 },
            cost: { text: { input: { price: 0.5, cache: { read: 0.05, write: { '5m': 0.625, '1h': 1 } } }, output: { price: 2 } } },
            capabilities: { reasoning: { supported: true, effort: ['low', 'high', 'max'], toggle: true } },
          },
        },
      },
    });
    expect(modelsDevLookup(v2, 'v2-model', 'opencode-go')).toEqual({
      name: 'V2 Model',
      context: 900_000,
      output: 128_000,
      price: { input: 0.5, output: 2, cache_read: 0.05, cache_write: 0.625 },
      levels: ['off', 'low', 'high', 'max'],
    });
    const bare: ListedModel = { id: 'v2-model', name: 'v2-model', context: null, output: null, price: { ...NO_PRICE }, levels: [] };
    const filled = completeModel(bare, v2, service('opencode-go'));
    expect(filled).toMatchObject({
      name: 'V2 Model',
      context: 900_000,
      output: 128_000,
      price: { input: 0.5, output: 2, cache_read: 0.05, cache_write: 0.625 },
      levels: ['off', 'low', 'high', 'max'],
    });
    // m4: explicitly non-reasoning model in list does not get levels backfilled from models.dev or service.default_levels
    const [noReason] = parseModelsList({
      data: [{ id: 'v2-model', capabilities: { reasoning: { supported: false } } }],
    });
    const completed = completeModel(noReason, v2, service('xai'));
    expect(completed.levels).toEqual([]);
    expect(completed.price.input).toBe(0.5);
  });
});
