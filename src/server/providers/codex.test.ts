/**
 * T-231: which QED providers a session on Codex can reach (a root of the Responses format and a key), their models in
 * Codex's words, and the `-c` overrides of the session's app-server — the relay's address and the key command, never
 * the key.
 */
import { describe, expect, it } from 'vitest';
import type { Provider, ProviderModel } from '../../shared/api.js';
import { codexModelOf, codexProblem, codexProviderArgs, codexRelayUrl, codexTarget, providerCodexModels, qedProviderOf, responsesRoot, thinkLevelOf } from './codex.js';
import { SERVICES } from './known.js';
import type { ServiceInfo } from './types.js';

const model = (over: Partial<ProviderModel> = {}): ProviderModel => ({
  id: 'deepseek/deepseek-v4.1-flash-1017',
  name: 'DeepSeek V4.1 Flash',
  context: 1_048_576,
  output: 393_216,
  price: { input: null, output: null, cache_read: null, cache_write: null },
  levels: ['max'],
  default_level: 'max',
  sources: {},
  edited: [],
  ...over,
});

const provider = (over: Partial<Provider> = {}): Provider => ({
  id: 'f7a238d9',
  name: 'OpenRouter',
  base_url: 'https://openrouter.ai/api',
  service: 'openrouter',
  format: 'anthropic',
  key_hint: 'sk-or-…a1b2',
  currency: 'USD',
  proxy: true,
  sticky: true,
  strict: false,
  body: {},
  headers: {},
  models: [model()],
  missing: [],
  notes: [],
  checked_at: null,
  ...over,
});

const serviceOf = (id: string | null): ServiceInfo | null => SERVICES.find((s) => s.id === id) ?? null;

describe('the providers Codex can reach (T-231)', () => {
  it('a root of the Responses format: the format openai-responses, a known service, Ollama in the cloud and on its port', () => {
    expect(responsesRoot(provider(), serviceOf('openrouter'))).toBe('https://openrouter.ai/api/v1');
    expect(responsesRoot(provider({ service: 'opencode-go', base_url: 'https://opencode.ai/inference/go/anthropic' }), serviceOf('opencode-go'))).toBe('https://opencode.ai/inference/go/openai/v1');
    expect(responsesRoot(provider({ service: 'opencode', base_url: 'https://opencode.ai/inference/anthropic' }), serviceOf('opencode'))).toBe('https://opencode.ai/inference/openai/v1');
    expect(responsesRoot(provider({ service: 'openai', format: 'openai-responses', base_url: 'https://api.openai.com/v1/' }), serviceOf('openai'))).toBe('https://api.openai.com/v1');
    expect(responsesRoot(provider({ service: null, base_url: 'https://ollama.com' }), null)).toBe('https://ollama.com/v1');
    expect(responsesRoot(provider({ service: null, base_url: 'http://localhost:11434' }), null)).toBe('http://localhost:11434/v1');
    // a service of the Anthropic format only, a Chat one, an unknown address: none
    expect(responsesRoot(provider({ service: 'deepseek', base_url: 'https://api.deepseek.com/anthropic' }), serviceOf('deepseek'))).toBeNull();
    expect(responsesRoot(provider({ service: null, format: 'openai-chat', base_url: 'https://api.example.com/v1' }), null)).toBeNull();
    expect(responsesRoot(provider({ service: null, base_url: 'http://localhost:8080' }), null)).toBeNull();
    // GigaChat is never taken (its key is traded for a token)
    expect(responsesRoot(provider({ service: 'gigachat', format: 'openai-responses', base_url: 'https://x/v1' }), null)).toBeNull();
  });

  it('no root or no key: the words why, else none', () => {
    expect(codexProblem(provider(), serviceOf('openrouter'))).toBeNull();
    expect(codexProblem(provider({ key_hint: null }), serviceOf('openrouter'))).toMatch(/ключ не задан/);
    expect(codexProblem(provider({ service: 'deepseek', base_url: 'https://api.deepseek.com/anthropic' }), serviceOf('deepseek'))).toMatch(/нет адреса формата Responses/);
  });

  it('the models in Codex’s words: the levels (off is none), the default, the provider and its name', () => {
    const list = providerCodexModels(
      [
        provider({ models: [model(), model({ id: 'bad id with spaces' }), model({ id: 'x/low', name: '', levels: ['off', 'low', 'high'], default_level: null })] }),
        provider({ id: 'nokey000', key_hint: null }),
      ],
      serviceOf,
    );
    expect(list).toEqual([
      { value: 'deepseek/deepseek-v4.1-flash-1017', name: 'DeepSeek V4.1 Flash', description: '', efforts: ['max'], default_effort: 'max', is_default: false, provider: 'f7a238d9', provider_name: 'OpenRouter' },
      { value: 'x/low', name: 'x/low', description: '', efforts: ['none', 'low', 'high'], default_effort: null, is_default: false, provider: 'f7a238d9', provider_name: 'OpenRouter' },
    ]);
    expect(codexModelOf(provider(), model({ default_level: 'off', levels: ['off'] })).default_effort).toBe('none');
  });

  it('the overrides of the app-server: the relay, the Responses format, the key command — no key, quoted for TOML', () => {
    const args = codexProviderArgs([provider({ name: 'Open "Router"' }), provider({ id: 'nokey000', key_hint: null })], serviceOf, 'http://127.0.0.1:4311/llm', ['C:\\Program Files\\nodejs\\node.exe', 'C:\\q\\dist\\cli.js']);
    expect(args.filter((a) => a !== '-c')).toEqual([
      'model_providers.qed-f7a238d9.name="Open \\"Router\\""',
      'model_providers.qed-f7a238d9.base_url="http://127.0.0.1:4311/llm/f7a238d9/codex"',
      'model_providers.qed-f7a238d9.wire_api="responses"',
      'model_providers.qed-f7a238d9.auth.command="C:\\\\Program Files\\\\nodejs\\\\node.exe"',
      'model_providers.qed-f7a238d9.auth.args=["C:\\\\q\\\\dist\\\\cli.js", "provider-key", "f7a238d9"]',
      'model_providers.qed-f7a238d9.auth.timeout_ms=30000',
    ]);
    expect(args.filter((a) => a === '-c')).toHaveLength(6);
    expect(args.join(' ')).not.toMatch(/sk-or/);
    expect(codexProviderArgs([provider()], serviceOf, 'http://x/llm', [])).toEqual([]);
    expect(codexRelayUrl('http://127.0.0.1:4311/llm/', 'abc')).toBe('http://127.0.0.1:4311/llm/abc/codex');
    expect(codexRelayUrl('http://127.0.0.1:4311/llm/', 'abc', 'ses-123')).toBe('http://127.0.0.1:4311/llm/abc/codex/s/ses-123');
    const withSes = codexProviderArgs([provider()], serviceOf, 'http://127.0.0.1:4311/llm', ['node', 'cli.js'], 'ses-123');
    expect(withSes).toContain('model_providers.qed-f7a238d9.base_url="http://127.0.0.1:4311/llm/f7a238d9/codex/s/ses-123"');
  });

  it('the target of a session: the provider with its model, or why not', () => {
    const ps = [provider()];
    expect(codexTarget('f7a238d9', 'deepseek/deepseek-v4.1-flash-1017', ps, serviceOf)).toMatchObject({ provider: { id: 'f7a238d9' }, model: { id: 'deepseek/deepseek-v4.1-flash-1017' } });
    expect(codexTarget('f7a238d9', 'other', ps, serviceOf)).toMatchObject({ model: null });
    expect(codexTarget('gone0000', 'x', ps, serviceOf)).toMatchObject({ problem: expect.stringMatching(/больше нет/) });
    expect(codexTarget('f7a238d9', null, ps, serviceOf)).toMatchObject({ problem: expect.stringMatching(/модель не выбрана/) });
  });

  it('the ids and levels of Codex back to QED’s', () => {
    expect(qedProviderOf('qed-f7a238d9')).toBe('f7a238d9');
    expect(qedProviderOf('openai')).toBeNull();
    expect(qedProviderOf(undefined)).toBeUndefined();
    expect([thinkLevelOf('none'), thinkLevelOf('ultra'), thinkLevelOf('high'), thinkLevelOf('huge')]).toEqual(['off', 'max', 'high', null]);
  });
});
