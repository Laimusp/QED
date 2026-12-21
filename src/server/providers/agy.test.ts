/**
 * T-303: which QED providers Antigravity can reach (every sessionFormatReady provider with a key),
 * their models in Antigravity's shape, bridge URL & token derivation, and target resolution.
 */
import { describe, expect, it } from 'vitest';
import type { Provider, ProviderModel } from '../../shared/api.js';
import { AGY_BRIDGE_FAMILY, agyBridgeFamily, agyBridgeToken, agyBridgeUrl, agyEffortsOf, agyModelFromProvider, agyProviderProblem, agyProviders, agyTarget, providerAgyModels } from './agy.js';

const model = (over: Partial<ProviderModel> = {}): ProviderModel => ({
  id: 'deepseek-v4.1-flash:1017',
  name: 'DeepSeek V4.1 Flash',
  context: 1_048_576,
  output: 65_536,
  price: { input: null, output: null, cache_read: null, cache_write: null },
  levels: ['off', 'low', 'medium', 'high', 'max'],
  default_level: 'max',
  sources: {},
  edited: [],
  ...over,
});

const provider = (over: Partial<Provider> = {}): Provider => ({
  id: 'fbafe487',
  name: 'Ollama',
  base_url: 'https://ollama.com',
  service: null,
  format: 'anthropic',
  key_hint: 'ol-…1234',
  currency: 'USD',
  proxy: false,
  sticky: false,
  strict: false,
  body: {},
  headers: {},
  models: [model()],
  missing: [],
  notes: [],
  checked_at: null,
  ...over,
});

describe('QED providers for Antigravity (T-303)', () => {
  it('derives deterministic per-session bridge token distinct from host token and formats bridge URL', () => {
    const hostToken = 'a'.repeat(64);
    const t1 = agyBridgeToken(hostToken);
    const t2 = agyBridgeToken(hostToken);
    const t3 = agyBridgeToken('b'.repeat(64));
    expect(t1).toBe(t2);
    expect(t1).not.toBe(hostToken);
    expect(t1).not.toBe(t3);
    expect(t1.length).toBeGreaterThanOrEqual(32);
    expect(agyBridgeUrl('http://127.0.0.1:4311/llm/', 'sess-1')).toBe('http://127.0.0.1:4311/llm/agy/sess-1');
    expect(AGY_BRIDGE_FAMILY).toBe(agyBridgeFamily());
  });

  it('accepts Anthropic, OpenAI Chat and OpenAI Responses providers with a key; refuses missing key or unsupported format', () => {
    expect(agyProviderProblem(provider({ format: 'anthropic' }))).toBeNull();
    expect(agyProviderProblem(provider({ format: 'openai-chat' }))).toBeNull();
    expect(agyProviderProblem(provider({ format: 'openai-responses' }))).toBeNull();
    expect(agyProviderProblem(provider({ key_hint: null }))).toMatch(/ключ не задан/);
    expect(agyProviderProblem(provider({ format: null }))).toMatch(/формат/);
    expect(agyProviderProblem(provider({ service: 'gigachat', format: 'openai-chat' }))).toMatch(/формат|переходник/);
  });

  it('maps ThinkLevel[] to AgyEffort[] and exposes provider models in Antigravity shape', () => {
    expect(agyEffortsOf(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(agyEffortsOf(['off', 'minimal'])).toEqual([]);
    const list = providerAgyModels([
      provider({
        models: [
          model(),
          model({ id: 'bad id with spaces' }),
          model({ id: 'qwen3-coder', name: '', levels: ['off'], default_level: 'off' }),
        ],
      }),
      provider({ id: 'nokey000', key_hint: null }),
      provider({ id: 'chat0001', name: 'ChatSvc', format: 'openai-chat', models: [model({ id: 'gpt-x', name: 'GPT X', levels: ['low', 'high'], default_level: 'high' })] }),
    ]);
    expect(list).toEqual([
      {
        id: 'deepseek-v4.1-flash:1017',
        name: 'DeepSeek V4.1 Flash',
        efforts: ['low', 'medium', 'high', 'max'],
        default_effort: 'max',
        provider: 'fbafe487',
        provider_name: 'Ollama',
      },
      {
        id: 'qwen3-coder',
        name: 'qwen3-coder',
        efforts: [],
        provider: 'fbafe487',
        provider_name: 'Ollama',
      },
      {
        id: 'gpt-x',
        name: 'GPT X',
        efforts: ['low', 'high'],
        default_effort: 'high',
        provider: 'chat0001',
        provider_name: 'ChatSvc',
      },
    ]);
    expect(agyProviders([provider(), provider({ id: 'nokey000', key_hint: null })]).map((p) => p.id)).toEqual(['fbafe487']);
    expect(agyModelFromProvider(provider(), model({ levels: ['low'], default_level: 'high' })).default_effort).toBeUndefined();
  });

  it('resolves session target or explains refusal in words', () => {
    const ps = [provider(), provider({ id: 'nokey000', name: 'NoKey', key_hint: null })];
    expect(agyTarget('fbafe487', 'deepseek-v4.1-flash:1017', ps)).toMatchObject({
      provider: { id: 'fbafe487' },
      model: { id: 'deepseek-v4.1-flash:1017' },
    });
    expect(agyTarget('fbafe487', 'missing-model', ps)).toMatchObject({ provider: { id: 'fbafe487' }, model: null });
    expect(agyTarget('gone0000', 'x', ps)).toMatchObject({ problem: expect.stringMatching(/больше нет/) });
    expect(agyTarget('nokey000', 'deepseek-v4.1-flash:1017', ps)).toMatchObject({ problem: expect.stringMatching(/ключ не задан/) });
    expect(agyTarget('fbafe487', null, ps)).toMatchObject({ problem: expect.stringMatching(/модель не выбрана/) });
  });
});
