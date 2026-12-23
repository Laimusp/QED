import { sampleLoginUrl } from '../../../test/helpers/urls.js';
import { describe, expect, it } from 'vitest';
import type { Provider, ProviderModel } from '../../shared/api.js';
import { argsWithKeyHelper, sessionEnv } from '../sessions.js';
import { bridgeBase, deepMerge, effectiveSticky, levelSend, mergeHeaders, PROVIDER_UNSET, profileTarget, providerEnv, sessionLevel, withKeyHelper } from './launch.js';
import type { ServiceInfo } from './types.js';

const model: ProviderModel = {
  id: 'deepseek/deepseek-v4.1-flash',
  name: 'DeepSeek V4.1 Flash',
  context: 1_048_576,
  output: 393_216,
  price: { input: 0.15, output: 0.6, cache_read: 0.003, cache_write: null },
  levels: ['off', 'low', 'high', 'max'],
  default_level: 'high',
  sources: {},
  edited: [],
};

const provider = (over: Partial<Provider> = {}): Provider => ({
  id: 'abcd1234',
  name: 'OpenRouter',
  base_url: 'https://openrouter.ai/api',
  service: 'openrouter',
  format: 'anthropic',
  key_hint: 'sk-or-v1-…a1b2',
  currency: 'USD',
  proxy: false,
  sticky: true,
  strict: false,
  body: { provider: { order: ['wafer'], allow_fallbacks: false } },
  headers: {},
  models: [model],
  missing: [],
  notes: [],
  checked_at: null,
  ...over,
});

const openrouter: ServiceInfo = {
  id: 'openrouter',
  name: 'OpenRouter',
  hosts: ['openrouter.ai'],
  format: 'anthropic',
  base_url: 'https://openrouter.ai/api',
  currency: 'USD',
  catalog: 'openrouter',
  levels: { kind: 'effort' },
  sticky: { body: { session_id: '{session}' } },
  cache: 'auto',
  notes: [],
};

const env = (o: Partial<Parameters<typeof providerEnv>[0]> = {}) =>
  providerEnv({ provider: provider(), modelId: model.id, model, service: openrouter, level: 'high', session: 'sess-1', keyHelper: 'qed provider-key abcd1234', proxy: null, ...o });

describe('provider launch (T-134)', () => {
  it('the address goes with the key command, the model fills every slot, the window and the output are the model’s', () => {
    const r = env();
    if ('problem' in r) throw new Error(r.problem);
    expect(r.keyHelper).toBe('qed provider-key abcd1234');
    expect(r.env).toMatchObject({
      ANTHROPIC_BASE_URL: 'https://openrouter.ai/api',
      ANTHROPIC_API_KEY: '',
      ANTHROPIC_DEFAULT_OPUS_MODEL: model.id,
      ANTHROPIC_DEFAULT_SONNET_MODEL: model.id,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: model.id,
      ANTHROPIC_DEFAULT_FABLE_MODEL: model.id,
      CLAUDE_CODE_SUBAGENT_MODEL: model.id,
      ANTHROPIC_CUSTOM_MODEL_OPTION: model.id,
      ANTHROPIC_CUSTOM_MODEL_OPTION_NAME: 'DeepSeek V4.1 Flash',
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: '1048576',
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: '128000',
      CLAUDE_CODE_EFFORT_LEVEL: 'high',
    });
    // no key in the environment, ever
    expect(Object.values(r.env).join('\n')).not.toMatch(/sk-or/);
    expect(r.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(r.unset).toContain('ANTHROPIC_AUTH_TOKEN');
    expect(r.unset).toContain('CLAUDE_CODE_OAUTH_TOKEN');
    // the person's body, the stickiness with the session's id: one value, merged
    expect(JSON.parse(r.env.CLAUDE_CODE_EXTRA_BODY)).toEqual({ provider: { order: ['wafer'], allow_fallbacks: false }, session_id: 'sess-1' });
  });

  it('explicit direct mode removes inherited proxy variables while an unset route preserves the environment', () => {
    const direct = env({ configuredNetwork: true });
    const inherited = env();
    if ('problem' in direct || 'problem' in inherited) throw new Error('launch refused');
    for (const key of ['HTTP_PROXY', 'https_proxy', 'ALL_PROXY', 'no_proxy']) {
      expect(direct.unset).toContain(key);
      expect(inherited.unset).not.toContain(key);
    }
  });

  it('levels: off — thinking disabled, no effort; minimal — the body field; a level of the service’s own map wins', () => {
    const off = env({ level: 'off' });
    if ('problem' in off) throw new Error(off.problem);
    expect(off.env.CLAUDE_CODE_EFFORT_LEVEL).toBe('auto');
    expect(JSON.parse(off.env.CLAUDE_CODE_EXTRA_BODY).thinking).toEqual({ type: 'disabled' });
    expect(levelSend('minimal', null)).toEqual({ env: { CLAUDE_CODE_EFFORT_LEVEL: 'low' }, body: { output_config: { effort: 'minimal' } } });
    const own: ServiceInfo = { ...openrouter, levels: { kind: 'effort', map: { off: { body: { enable_thinking: false } } } } };
    expect(levelSend('off', own)).toEqual({ body: { enable_thinking: false } });
    // no level known and none chosen: nothing set — the server's own effort stays
    const none = env({ level: null });
    if ('problem' in none) throw new Error(none.problem);
    expect(none.env.CLAUDE_CODE_EFFORT_LEVEL).toBeUndefined();
  });

  it('the stickiness of an unknown service is a header; strict mode strips the betas; the proxy must be HTTP(S)', () => {
    const r = env({ service: null, provider: provider({ body: {}, strict: true }) });
    if ('problem' in r) throw new Error(r.problem);
    expect(r.env.ANTHROPIC_CUSTOM_HEADERS).toBe('x-session-id: sess-1');
    expect(r.env.CLAUDE_CODE_EXTRA_BODY).toBeUndefined();
    expect(r.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS).toBe('1');
    const noProxy = env({ provider: provider({ proxy: true }) });
    expect('problem' in noProxy && noProxy.problem).toMatch(/прокси не задан/);
    const socks = env({ provider: provider({ proxy: true }), proxy: { kind: 'socks5', host: '1.2.3.4', port: 1080 } });
    expect('problem' in socks && socks.problem).toMatch(/только через прокси HTTP или HTTPS/);
    const http = env({ provider: provider({ proxy: true }), proxy: { kind: 'http', host: '1.2.3.4', port: 8080, user: 'u', pass: 'p@ss' } });
    if ('problem' in http) throw new Error(http.problem);
    expect(http.env.HTTPS_PROXY).toBe(sampleLoginUrl('http://1.2.3.4:8080', 'u', 'p%40ss'));
  });

  it('a profile’s provider: gone, no format, a service the translator cannot take, no key → the words why; the level only if the model has it', () => {
    const svc = () => null;
    expect(profileTarget({ provider: undefined, model: 'opus', name: 'x' }, [provider()], svc)).toBeNull();
    expect(profileTarget({ provider: 'gone0000', model: 'm', name: 'Мой' }, [provider()], svc)).toEqual({ problem: 'провайдера профиля «Мой» больше нет в настройках → выбери в профиле другую модель' });
    // the OpenAI formats go through the translator (T-139); GigaChat it cannot take
    const chat = profileTarget({ provider: 'abcd1234', model: model.id, name: 'x' }, [provider({ format: 'openai-chat', service: 'mistral' })], svc);
    expect(chat && !('problem' in chat) && chat.provider.format).toBe('openai-chat');
    const giga = profileTarget({ provider: 'abcd1234', model: 'm', name: 'x' }, [provider({ format: 'openai-chat', service: 'gigachat' })], svc);
    expect(giga && 'problem' in giga && giga.problem).toMatch(/формат OpenAI Chat — переходник его пока не берёт/);
    const none = profileTarget({ provider: 'abcd1234', model: 'm', name: 'x' }, [provider({ format: null })], svc);
    expect(none && 'problem' in none && none.problem).toMatch(/формат не определён/);
    const keyless = profileTarget({ provider: 'abcd1234', model: 'm', name: 'x' }, [provider({ key_hint: null })], svc);
    expect(keyless && 'problem' in keyless && keyless.problem).toMatch(/ключ не задан/);
    expect(sessionLevel('max', model)).toBe('max');
    expect(sessionLevel('medium', model)).toBe('high');
    expect(sessionLevel(undefined, model)).toBe('high');
    expect(sessionLevel(undefined, null)).toBeNull();
  });

  it('the key command joins the session’s own --settings; the environment drops what would win over it', () => {
    const settings = JSON.stringify({ subagentStatusLine: { type: 'command', command: 'qed hook agents' } });
    expect(JSON.parse(withKeyHelper(settings, 'qed provider-key x'))).toEqual({ subagentStatusLine: { type: 'command', command: 'qed hook agents' }, apiKeyHelper: 'qed provider-key x' });
    const args = argsWithKeyHelper(['--resume', 'id', '--settings', settings, '--model', 'm'], 'k');
    expect(JSON.parse(args[3]).apiKeyHelper).toBe('k');
    expect(argsWithKeyHelper(['--resume', 'id'], 'k').slice(0, 2)).toEqual(['--settings', '{"apiKeyHelper":"k"}']);
    const e = sessionEnv({ PATH: 'p', ANTHROPIC_AUTH_TOKEN: 'subscription?', CLAUDE_CODE_EFFORT_LEVEL: 'max', CLAUDECODE: '1' }, { QED_SESSION: 's' }, { CLAUDE_CODE_EFFORT_LEVEL: 'medium' }, { env: { CLAUDE_CODE_EFFORT_LEVEL: 'high', ANTHROPIC_BASE_URL: 'u' }, unset: PROVIDER_UNSET });
    expect(e.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(e.CLAUDECODE).toBeUndefined();
    expect(e.CLAUDE_CODE_EFFORT_LEVEL).toBe('high');
    expect(e.QED_SESSION).toBe('s');
    expect(e.PATH).toBe('p');
  });

  it('deep merge: objects key by key, anything else — the later', () => {
    expect(deepMerge({ a: { b: 1, c: [1] } }, { a: { c: [2], d: 3 } }, undefined, { e: 1 })).toEqual({ a: { b: 1, c: [2], d: 3 }, e: 1 });
  });

  it('OpenCode Go mandatory sticky session (T-371): x-opencode-session sent directly and x-qed-session sent to bridge even if sticky is off', () => {
    const opencodeGo: ServiceInfo = {
      id: 'opencode-go',
      name: 'OpenCode Go',
      hosts: ['opencode.ai'],
      format: 'anthropic',
      base_url: 'https://opencode.ai/inference/go/anthropic',
      openai_url: 'https://opencode.ai/inference/go/openai/v1',
      currency: 'USD',
      catalog: 'opencode',
      levels: { kind: 'effort' },
      sticky: { headers: { 'x-opencode-session': '{session}' }, required: true },
      cache: 'auto',
      notes: [],
    };
    expect(effectiveSticky({ sticky: false }, opencodeGo)).toEqual(opencodeGo.sticky);
    const direct = env({
      provider: provider({
        service: 'opencode-go',
        base_url: 'https://opencode.ai/inference/go/anthropic',
        sticky: false,
        body: {},
        headers: { 'X-OpenCode-Session': 'user-override', 'x-qed-session': 'must-drop', 'X-Team': 'ok' },
      }),
      service: opencodeGo,
      session: 'ses-go-1',
    });
    if ('problem' in direct) throw new Error(direct.problem);
    // Case-insensitive merge: mandatory x-opencode-session replaces X-OpenCode-Session, x-qed-session is stripped (m3)
    expect(direct.env.ANTHROPIC_CUSTOM_HEADERS).toBe('x-opencode-session: ses-go-1\nX-Team: ok');
    expect(mergeHeaders([{ 'X-OpenCode-Session': 'a', 'X-QED-Session': 'drop', 'X-Keep': '1' }, { 'x-opencode-session': 'b' }])).toEqual({
      'X-Keep': '1',
      'x-opencode-session': 'b',
    });

    const bridged = env({
      provider: provider({ service: 'opencode-go', format: 'openai-chat', base_url: 'https://opencode.ai/inference/go/openai/v1', sticky: false, body: {} }),
      service: opencodeGo,
      session: 'ses-go-2',
      bridge: bridgeBase(4242),
    });
    if ('problem' in bridged) throw new Error(bridged.problem);
    expect(bridged.env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:4242/llm/abcd1234');
    expect(bridged.env.ANTHROPIC_CUSTOM_HEADERS).toBe('x-qed-session: ses-go-2');
  });
});
