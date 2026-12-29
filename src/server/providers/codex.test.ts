/**
 * T-231: which QED providers a session on Codex can reach (a root of the Responses format and a key), their models in
 * Codex's words, and the `-c` overrides of the session's app-server — the relay's address and the key command, never
 * the key.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Provider, ProviderModel } from '../../shared/api.js';
import { codexModelOf, codexProblem, codexProviderArgs, codexRelayUrl, codexTarget, providerCodexModels, qedProviderOf, responsesRoot, thinkLevelOf } from './codex.js';
import { SERVICES } from './known.js';
import { learnedServices, serviceById, serviceOfUrl } from './services.js';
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
    expect(responsesRoot(provider({ service: 'wokey', base_url: 'https://api.wokey.ai' }), serviceOf('wokey'))).toBe('https://api.wokey.ai/v1');
    // T-404: legacy Wokey providers (service: null or stale learned service without responses_url) resolve same-origin Responses root
    expect(responsesRoot(provider({ service: null, base_url: 'https://api.wokey.ai' }), null)).toBe('https://api.wokey.ai/v1');
    expect(responsesRoot(provider({ service: 'api.wokey.ai', base_url: 'https://api.wokey.ai' }), { responses_url: undefined })).toBe('https://api.wokey.ai/v1');
    // Host isolation: never redirect keys to another host/subdomain
    expect(responsesRoot(provider({ service: null, base_url: 'https://custom.wokey.ai' }), null)).toBeNull();
    expect(responsesRoot(provider({ service: null, base_url: 'https://api.wokey.ai.evil.com' }), null)).toBeNull();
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
      'model_providers.qed-f7a238d9.auth.args=["C:\\\\q\\\\dist\\\\cli.js", "bridge-token", "f7a238d9"]',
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

  it('T-404: stale learned Wokey description without responses_url is enriched on load without touching other hosts or providers', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-wokey-upgrade-'));
    const env = { QED_HOME: home };
    try {
      const dir = path.join(home, 'services');
      fs.mkdirSync(dir, { recursive: true });
      // Existing learned description written before Wokey became built-in (no responses_url, no openai_url)
      fs.writeFileSync(
        path.join(dir, 'api.wokey.ai.json'),
        JSON.stringify({
          id: 'api.wokey.ai',
          name: 'Wokey AI',
          hosts: ['api.wokey.ai'],
          format: 'anthropic',
          base_url: 'https://api.wokey.ai',
          currency: 'USD',
          catalog: 'models',
          levels: { kind: 'effort' },
          cache: 'marks',
          notes: ['Пользовательская заметка'],
          models: [{ id: 'claude-opus-5-6', name: 'Claude Opus 5.6', context: 1_000_000, output: 128_000, price: { input: 1, output: 5, cache_read: 0.1, cache_write: 1.25 }, levels: ['xhigh'] }],
        }),
      );
      // Unrelated learned service spoofing a built-in id on a different host must NEVER receive built-in Wokey URLs
      fs.writeFileSync(
        path.join(dir, 'wokey.json'),
        JSON.stringify({
          id: 'wokey',
          name: 'Custom Host',
          hosts: ['llm.example.invalid'],
          format: 'anthropic',
          base_url: 'https://llm.example.invalid',
          currency: 'USD',
          catalog: 'models',
          levels: { kind: 'effort' },
          cache: 'auto',
          notes: [],
        }),
      );
      // Regional OpenRouter learned file on eu.openrouter.ai must NEVER receive openrouter.ai responses_url
      fs.writeFileSync(
        path.join(dir, 'eu.openrouter.ai.json'),
        JSON.stringify({
          id: 'eu.openrouter.ai',
          name: 'OpenRouter EU',
          hosts: ['eu.openrouter.ai'],
          format: 'anthropic',
          base_url: 'https://eu.openrouter.ai/api',
          currency: 'USD',
          catalog: 'openrouter',
          levels: { kind: 'effort' },
          cache: 'marks',
          notes: [],
        }),
      );

      const enriched = serviceById('api.wokey.ai', env);
      expect(enriched).toMatchObject({
        id: 'api.wokey.ai',
        format: 'anthropic',
        base_url: 'https://api.wokey.ai',
        openai_url: 'https://api.wokey.ai/v1',
        responses_url: 'https://api.wokey.ai/v1',
        catalog_url: 'https://api.wokey.ai/v1/models',
        cache: 'marks',
        notes: ['Пользовательская заметка'],
      });
      expect(serviceOfUrl('https://api.wokey.ai', env)?.responses_url).toBe('https://api.wokey.ai/v1');
      expect(serviceOfUrl('https://wokey.ai/docs/responses', env)).toMatchObject({ id: 'wokey', responses_url: 'https://api.wokey.ai/v1' });

      // Existing provider appears in Codex immediately without re-entering key or re-checking
      const existingWokey = provider({
        id: 'wk000001',
        name: 'Wokey AI',
        base_url: 'https://api.wokey.ai',
        service: 'api.wokey.ai',
        format: 'anthropic',
        key_hint: 'sk-…test',
        models: [model({ id: 'claude-opus-5-6', name: 'Claude Opus 5.6', levels: ['xhigh'], default_level: 'xhigh' })],
      });
      const deepseekOnly = provider({
        id: 'ds000001',
        name: 'DeepSeek',
        base_url: 'https://api.deepseek.com/anthropic',
        service: 'deepseek',
        format: 'anthropic',
        models: [model({ id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' })],
      });
      const customHost = provider({
        id: 'cu000001',
        name: 'Custom Host',
        base_url: 'https://llm.example.invalid',
        service: 'wokey',
        format: 'anthropic',
        models: [model({ id: 'custom-1', name: 'Custom 1' })],
      });
      const euOr = provider({
        id: 'eu000001',
        name: 'OpenRouter EU',
        base_url: 'https://eu.openrouter.ai/api',
        service: 'eu.openrouter.ai',
        format: 'anthropic',
        models: [model({ id: 'or-1', name: 'OR 1' })],
      });

      const list = providerCodexModels([existingWokey, deepseekOnly, customHost, euOr], (sid) => serviceById(sid, env));
      expect(list).toEqual([
        {
          value: 'claude-opus-5-6',
          name: 'Claude Opus 5.6',
          description: '',
          efforts: ['xhigh'],
          default_effort: 'xhigh',
          is_default: false,
          provider: 'wk000001',
          provider_name: 'Wokey AI',
        },
      ]);
      // Verify the foreign learned descriptions were NOT polluted with built-in URLs
      const allLearned = learnedServices(env);
      expect(allLearned.find((s) => s.id === 'wokey')?.responses_url).toBeUndefined();
      expect(allLearned.find((s) => s.id === 'eu.openrouter.ai')?.responses_url).toBeUndefined();
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
