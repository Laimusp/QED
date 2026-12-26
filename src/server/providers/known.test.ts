import { describe, expect, it } from 'vitest';
import { THINK_LEVELS } from '../../shared/api.js';
import { SERVICES, anthropicBase, freshNotes, openaiBase, recognize } from './known.js';
import type { ServiceInfo } from './types.js';

const IDS = [
  'openrouter',
  'opencode-go',
  'opencode',
  'anymodel',
  'wokey',
  'vercel',
  'huggingface',
  'newapi',
  'openai',
  'anthropic',
  'gemini',
  'xai',
  'mistral',
  'deepinfra',
  'deepseek',
  'alibaba',
  'ark',
  'bedrock',
  'foundry',
  'replicate',
  'proxyapi',
  'bothub',
  'mws',
  'gigachat',
  'cloudru',
];

const byId = (id: string): ServiceInfo => {
  const s = SERVICES.find((x) => x.id === id);
  if (!s) throw new Error(id);
  return s;
};

describe('SERVICES', () => {
  it('retires old catalog notices without removing similar custom notes', () => {
    const custom = 'в часы пика (вечером) скорость ограничена';
    const old = 'в часы пика (по будням) цены вдвое выше';
    const notes = freshNotes([old, custom, 'цены в рублях по тарифу отдела'], { notes: ['Правило сервиса'] });
    expect(notes).toEqual(['Правило сервиса', custom, 'цены в рублях по тарифу отдела']);
    expect(freshNotes(notes, { notes: ['Правило сервиса'] })).toEqual(notes);
  });

  it('describes all supported services, once each', () => {
    expect(SERVICES.map((s) => s.id).sort()).toEqual([...IDS].sort());
  });

  it('an Anthropic address is a root for Claude Code: https, no /v1/messages, no /v1, no slash at the end', () => {
    for (const s of SERVICES) {
      if (s.base_url) {
        expect(s.format, s.id).toBe('anthropic');
        expect(s.base_url, s.id).toMatch(/^https:\/\/[^/]+(\/[^/]+)*$/);
        expect(s.base_url, s.id).not.toMatch(/\/v1(\/messages)?$/);
      }
      if (s.openai_url) expect(s.openai_url, s.id).toMatch(/^https:\/\/[^/]+(\/[^/]+)*$/);
    }
    // the address depends on the person's server, region or plan, or Claude Code takes the service in a mode of its own
    expect(SERVICES.filter((s) => s.format === 'anthropic' && !s.base_url).map((s) => s.id).sort()).toEqual(['alibaba', 'ark', 'bedrock', 'foundry', 'newapi']);
  });

  it('the formats of the reports: 18 with an Anthropic address, the OpenAI ones wait for the translator, Replicate is unfit', () => {
    const of = (f: string) => SERVICES.filter((s) => s.format === f).map((s) => s.id).sort();
    expect(of('openai-chat')).toEqual(['gemini', 'gigachat', 'mistral', 'mws']);
    expect(of('openai-responses')).toEqual(['openai', 'xai']);
    expect(of('none')).toEqual(['replicate']);
    expect(of('anthropic')).toHaveLength(18);
    for (const id of ['openai', 'gemini', 'xai', 'mistral', 'mws', 'gigachat']) expect(byId(id).notes.join(' '), id).toMatch(/переходник/);
    expect(byId('replicate').notes.join(' ')).toMatch(/нет вызова инструментов/);
  });

  it('Bedrock and Foundry: Claude Code goes there in a mode QED does not connect yet', () => {
    for (const id of ['bedrock', 'foundry']) {
      const s = byId(id);
      expect(s.base_url).toBeUndefined();
      expect(s.notes.join(' ')).toMatch(/особым режимом \(CLAUDE_CODE_USE_(BEDROCK|FOUNDRY)\) — QED его пока не подключает/);
    }
  });

  it('the facts the task names are in the notes', () => {
    expect(byId('ark').notes).toContain('модель надо включить в консоли до первого запроса');
    expect(byId('ark').notes).toContain('выход модели по умолчанию 4K');
    expect(byId('proxyapi').notes.join(' ')).toMatch(/старые адреса \/anthropic\/v1 и \/openai\/v1 отключат 01\.02\.2027/);
    expect(byId('alibaba').notes.join(' ')).toMatch(/зависит от региона и тарифного плана/);
    expect(byId('anymodel').notes.join(' ')).toMatch(/скидки за кэш нет/);
    expect(byId('anymodel').cache).toBe('none');
    expect(byId('opencode-go').notes.join(' ')).toMatch(/Global/);
    expect(byId('opencode-go').notes.join(' ')).toMatch(/console setup/);
    expect(byId('opencode-go').sticky).toEqual({ headers: { 'x-opencode-session': '{session}' }, required: true });
    expect(byId('opencode-go').responses_url).toBe('https://opencode.ai/inference/go/openai/v1');
    expect(byId('opencode-go').key_url).toBe('https://opencode.ai/inference/go/v1/usage');
    expect(byId('opencode-go').usage_url).toBe('https://opencode.ai/inference/go/v1/usage');
    expect(byId('opencode').sticky).toEqual({ headers: { 'x-opencode-session': '{session}' } });
    expect(byId('wokey')).toMatchObject({
      format: 'anthropic',
      base_url: 'https://api.wokey.ai',
      openai_url: 'https://api.wokey.ai/v1',
      responses_url: 'https://api.wokey.ai/v1',
      catalog: 'models',
      catalog_url: 'https://api.wokey.ai/v1/models',
      cache: 'marks',
    });
  });

  it('a reader of its own has its list address; the services that list nothing are `none`', () => {
    for (const s of SERVICES) {
      if (!['models', 'none'].includes(s.catalog)) expect(s.catalog_url, s.id).toMatch(/^https:\/\//);
    }
    expect(SERVICES.filter((s) => s.catalog === 'none').map((s) => s.id).sort()).toEqual(['alibaba', 'ark', 'bedrock', 'foundry', 'gigachat', 'replicate']);
  });

  it('levels go as effort; DeepInfra alone maps them to a thinking budget below its 16 384 output', () => {
    for (const s of SERVICES) expect(s.levels.kind, s.id).toBe('effort');
    expect(SERVICES.filter((s) => s.levels.map).map((s) => s.id)).toEqual(['deepinfra']);
    for (const [level, send] of Object.entries(byId('deepinfra').levels.map ?? {})) {
      const t = (send.body as { thinking: { type: string; budget_tokens: number } }).thinking;
      expect(t.type, level).toBe('enabled');
      expect(t.budget_tokens, level).toBeGreaterThanOrEqual(1024);
      expect(t.budget_tokens, level).toBeLessThan(16_384);
    }
    expect(byId('deepinfra').levels.map?.off).toBeUndefined();
    expect(byId('deepseek').default_levels).toEqual(['off', 'low', 'high', 'max']);
  });

  it('the key of «держать сессию у одного поставщика» carries the session', () => {
    expect(byId('openrouter').sticky).toEqual({ body: { session_id: '{session}' } });
    expect(byId('vercel').sticky).toEqual({ headers: { 'x-session-id': '{session}' } });
    expect(byId('gigachat').sticky).toEqual({ headers: { 'X-Session-ID': '{session}' } });
    for (const s of SERVICES) {
      if (!s.sticky) continue;
      const values = [...Object.values(s.sticky.body ?? {}), ...Object.values(s.sticky.headers ?? {})];
      expect(values.length, s.id).toBeGreaterThan(0);
      for (const v of values) expect(v, s.id).toBe('{session}');
    }
  });

  it('the known models: levels shallow → deep, the default among them, no snapshot prices, ids unique', () => {
    for (const s of SERVICES) {
      const ids = new Set<string>();
      for (const m of s.models ?? []) {
        expect(ids.has(m.id), `${s.id} ${m.id}`).toBe(false);
        ids.add(m.id);
        expect(m.levels, m.id).toEqual(THINK_LEVELS.filter((l) => m.levels.includes(l)));
        const def = (m as { default_level?: string | null }).default_level;
        if (def) expect(m.levels, m.id).toContain(def);
        for (const v of Object.values(m.price)) expect(v, m.id).toBeNull();
        expect(m.sources?.price).toBeUndefined();
        if (m.context != null) expect(m.context, m.id).toBeGreaterThan(1000);
      }
    }
  });

  it('texts for the person: Russian, no words of closing a task, no emoji', () => {
    for (const s of SERVICES) {
      expect(s.notes.length, s.id).toBeGreaterThan(0);
      for (const n of s.notes) {
        expect(n, s.id).toMatch(/[а-яё]/i);
        expect(n, s.id).not.toMatch(/готово|сделано|заверш|\bdone\b/i);
        expect(n, s.id).not.toMatch(/\p{Extended_Pictographic}/u);
      }
    }
  });
});

describe('recognize', () => {
  const cases: [string, string][] = [
    ['https://openrouter.ai', 'openrouter'],
    ['openrouter.ai/api', 'openrouter'],
    ['https://openrouter.ai/api/v1', 'openrouter'],
    ['  HTTPS://OpenRouter.AI/API/V1/  ', 'openrouter'],
    ['https://www.openrouter.ai/', 'openrouter'],
    ['https://eu.openrouter.ai/api/v1/messages', 'openrouter'],
    ['https://openrouter.ai/docs/guides/routing/provider-selection', 'openrouter'],
    ['https://opencode.ai/inference/go', 'opencode-go'],
    ['https://opencode.ai/inference/go/anthropic', 'opencode-go'],
    ['https://opencode.ai/inference/go/openai/v1', 'opencode-go'],
    ['https://opencode.ai/zen/go', 'opencode-go'],
    ['https://opencode.ai/docs/console/go', 'opencode-go'],
    ['https://opencode.ai/console/go', 'opencode-go'],
    ['https://opencode.ai/inference', 'opencode'],
    ['https://opencode.ai/inference/anthropic', 'opencode'],
    ['https://opencode.ai/inference/openai/v1', 'opencode'],
    ['https://opencode.ai/inference/google/v1beta/models/gemini-4-argon', 'opencode'],
    ['https://opencode.ai', 'opencode'],
    ['https://anymodel.org/v1', 'anymodel'],
    ['anymodel.org', 'anymodel'],
    ['https://anymodel.org/en/use/claude-code', 'anymodel'],
    ['https://wokey.ai', 'wokey'],
    ['https://api.wokey.ai', 'wokey'],
    ['https://api.wokey.ai/v1', 'wokey'],
    ['https://wokey.ai/docs/clients', 'wokey'],
    ['https://wokey.ai/docs/responses', 'wokey'],
    ['https://wokey.ai/docs/codex', 'wokey'],
    ['https://ai-gateway.vercel.sh/claude-code', 'vercel'],
    ['https://ai-gateway.vercel.sh/v1/chat/completions', 'vercel'],
    ['https://vercel.com/docs/ai-gateway/coding-agents/claude-code', 'vercel'],
    ['https://router.huggingface.co/v1', 'huggingface'],
    ['https://huggingface.co/docs/inference-providers/integrations/claude-code', 'huggingface'],
    ['https://docs.newapi.ai/en/llms.mdx/apps/claude-code', 'newapi'],
    ['https://github.com/QuantumNous/new-api', 'newapi'],
    ['https://api.openai.com/v1', 'openai'],
    ['https://platform.openai.com/docs', 'openai'],
    ['developers.openai.com/api/docs/models/gpt-5.5', 'openai'],
    ['https://api.anthropic.com', 'anthropic'],
    ['https://api.anthropic.com/v1/messages', 'anthropic'],
    ['https://platform.claude.com/docs/en/api/overview', 'anthropic'],
    ['https://docs.anthropic.com/en/api', 'anthropic'],
    ['https://generativelanguage.googleapis.com/v1beta/openai/', 'gemini'],
    ['https://ai.google.dev/gemini-api/docs/openai', 'gemini'],
    ['https://aistudio.google.com', 'gemini'],
    ['https://api.x.ai/v1', 'xai'],
    ['https://us.api.x.ai/v1', 'xai'],
    ['https://docs.x.ai/developers/models', 'xai'],
    ['https://api.deepseek.com', 'deepseek'],
    ['https://api.deepseek.com/anthropic', 'deepseek'],
    ['https://api-docs.deepseek.com/guides/anthropic_api', 'deepseek'],
    ['https://dashscope-intl.aliyuncs.com/compatible-mode/v1', 'alibaba'],
    ['https://dashscope.aliyuncs.com/apps/anthropic', 'alibaba'],
    ['https://ws-abc123.ap-southeast-1.maas.aliyuncs.com/apps/anthropic', 'alibaba'],
    ['https://coding-intl.dashscope.aliyuncs.com/v1', 'alibaba'],
    ['https://docs.modelstudio.console.alibabacloud.com/en/model-studio/base-url', 'alibaba'],
    ['https://www.alibabacloud.com/help/en/model-studio/claude-code', 'alibaba'],
    ['https://ark.cn-beijing.volces.com/api/compatible', 'ark'],
    ['https://ark.cn-beijing.volces.com/api/v3', 'ark'],
    ['https://ark.ap-southeast.bytepluses.com/api/v3', 'ark'],
    ['https://www.volcengine.com/docs/82379/2160841', 'ark'],
    ['https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey', 'ark'],
    ['https://bedrock-runtime.us-east-1.amazonaws.com/anthropic', 'bedrock'],
    ['https://bedrock-mantle.us-east-1.api.aws/v1', 'bedrock'],
    ['https://docs.aws.amazon.com/bedrock/latest/userguide/endpoints.html', 'bedrock'],
    ['https://my-res.services.ai.azure.com/anthropic', 'foundry'],
    ['https://my-res.openai.azure.com/openai/v1/', 'foundry'],
    ['https://learn.microsoft.com/en-us/azure/foundry/foundry-models/concepts/endpoints', 'foundry'],
    ['https://api.replicate.com/v1', 'replicate'],
    ['replicate.com', 'replicate'],
    ['https://api.deepinfra.com/anthropic', 'deepinfra'],
    ['https://api.deepinfra.com/v1/openai', 'deepinfra'],
    ['https://docs.deepinfra.com/integrations/anthropic', 'deepinfra'],
    ['https://api.mistral.ai/v1', 'mistral'],
    ['https://api.eu.mistral.ai/v1', 'mistral'],
    ['docs.mistral.ai', 'mistral'],
    ['https://api.proxyapi.ru', 'proxyapi'],
    ['https://api.proxyapi.ru/anthropic/v1', 'proxyapi'],
    ['https://openai.api.proxyapi.ru/v1', 'proxyapi'],
    ['https://proxyapi.ru/docs/claude-code-proxyapi', 'proxyapi'],
    ['https://bothub.chat/api/v2/anthropic', 'bothub'],
    ['https://openai.bothub.chat/v1', 'bothub'],
    ['https://bothub.chat/api/documentation/ru/our-api/quick-start', 'bothub'],
    ['https://openai.bothub.ru/v1', 'bothub'],
    ['https://gpt.mwsapis.ru/projects/my-proj/openai/v1', 'mws'],
    ['https://mws.ru/docs/cloud-platform/gpt/general/inference.html', 'mws'],
    ['https://api.giga.chat/v1', 'gigachat'],
    ['https://gigachat.devices.sberbank.ru/api/v1', 'gigachat'],
    ['https://developers.sber.ru/docs/ru/gigachat/api/reference/rest/gigachat-api', 'gigachat'],
    ['https://foundation-models.api.cloud.ru/v1', 'cloudru'],
    ['https://foundation-models.api.cloud.ru', 'cloudru'],
    ['https://cloud.ru/docs/foundation-models/ug/topics/api-ref', 'cloudru'],
  ];

  it.each(cases)('%s → %s', (url, id) => {
    expect(recognize(url)?.id).toBe(id);
  });

  it('every one of the built-in services is recognized by some address', () => {
    expect([...new Set(cases.map((c) => c[1]))].sort()).toEqual([...IDS].sort());
  });

  it.each([
    'https://llm.example.com/v1',
    'http://localhost:3000',
    'https://openrouter.ai.evil.com/api',
    'https://evilopenrouter.ai',
    'https://api.wokey.ai.evil.com',
    'https://evilwokey.ai',
    'https://cloud.ru/',
    'https://vercel.com/',
    'https://github.com/other/repo',
    'https://developers.sber.ru/docs/ru/salutespeech',
    'ftp://openrouter.ai',
    '',
    '   ',
    'не адрес',
  ])('%j → not a known service', (url) => {
    expect(recognize(url)).toBeNull();
  });

  const learned = (id: string, hosts: string[], paths?: string[]): ServiceInfo => ({
    id,
    name: id,
    hosts,
    ...(paths ? { paths } : {}),
    format: 'anthropic',
    currency: 'USD',
    catalog: 'models',
    levels: { kind: 'effort' },
    cache: 'auto',
    notes: [],
  });

  it('the learned descriptions are asked first', () => {
    const mine = learned('my-openrouter', ['openrouter.ai']);
    expect(recognize('https://openrouter.ai/api', [mine])?.id).toBe('my-openrouter');
    expect(recognize('https://api.deepseek.com', [mine])?.id).toBe('deepseek');
  });

  it('an exact host beats a suffix; paths tell services apart on one host', () => {
    const extra = [learned('wide', ['.example.com']), learned('api', ['api.example.com']), learned('claude', ['llm.example.com'], ['/anthropic']), learned('oai', ['llm.example.com'], ['/openai'])];
    expect(recognize('https://api.example.com/v1', extra)?.id).toBe('api');
    expect(recognize('https://other.example.com', extra)?.id).toBe('wide');
    expect(recognize('https://llm.example.com/Anthropic/v1', extra)?.id).toBe('claude');
    expect(recognize('https://llm.example.com/openai/v1', extra)?.id).toBe('oai');
    // the suffix stands for the host itself too
    expect(recognize('https://example.com', extra)?.id).toBe('wide');
    expect(recognize('https://llm.example.com/v1', [extra[2], extra[3]])).toBeNull();
  });
});

describe('anthropicBase', () => {
  const base = (url: string) => anthropicBase(url, recognize(url));

  it('a known service: its address first, then the person\'s without /v1/messages and /v1', () => {
    expect(base('https://openrouter.ai')).toEqual(['https://openrouter.ai/api', 'https://openrouter.ai']);
    expect(base('https://openrouter.ai/api/v1')).toEqual(['https://openrouter.ai/api']);
    expect(base('https://opencode.ai/inference/go')).toEqual(['https://opencode.ai/inference/go/anthropic', 'https://opencode.ai/inference/go']);
    expect(base('https://opencode.ai/docs/console/go')).toEqual(['https://opencode.ai/inference/go/anthropic']);
    expect(base('https://opencode.ai/inference')).toEqual(['https://opencode.ai/inference/anthropic', 'https://opencode.ai/inference']);
    expect(base('https://api.deepseek.com/v1')).toEqual(['https://api.deepseek.com/anthropic', 'https://api.deepseek.com']);
    expect(base('https://ai-gateway.vercel.sh/v1')).toEqual(['https://ai-gateway.vercel.sh/claude-code', 'https://ai-gateway.vercel.sh']);
    expect(base('https://anymodel.org/v1')).toEqual(['https://anymodel.org']);
    expect(base('https://wokey.ai')).toEqual(['https://api.wokey.ai', 'https://wokey.ai']);
    expect(base('https://api.wokey.ai/v1')).toEqual(['https://api.wokey.ai']);
    expect(base('https://wokey.ai/docs/clients')).toEqual(['https://api.wokey.ai']);
    expect(base('https://api.proxyapi.ru/anthropic/v1/')).toEqual(['https://api.proxyapi.ru', 'https://api.proxyapi.ru/anthropic']);
    expect(base('https://foundation-models.api.cloud.ru/v1')).toEqual(['https://foundation-models.api.cloud.ru']);
  });

  it('the same path on another host of the service (a region) goes before the known one', () => {
    expect(base('https://eu.openrouter.ai/api/v1/messages')).toEqual(['https://eu.openrouter.ai/api', 'https://openrouter.ai/api']);
  });

  it('a known address with no path does not make any page of the site a region', () => {
    expect(base('https://console.anthropic.com')).toEqual(['https://api.anthropic.com', 'https://console.anthropic.com']);
    expect(base('https://proxyapi.ru')).toEqual(['https://api.proxyapi.ru', 'https://proxyapi.ru']);
    // another service's host with the same path is not a region of this one
    expect(anthropicBase('https://llm.example.com/api', recognize('https://openrouter.ai'))).toEqual(['https://openrouter.ai/api', 'https://llm.example.com/api']);
  });

  it('a page of documentation is no address', () => {
    expect(base('https://api-docs.deepseek.com/guides/anthropic_api')).toEqual(['https://api.deepseek.com/anthropic']);
    expect(base('https://openrouter.ai/docs/cookbook/coding-agents/claude-code-integration')).toEqual(['https://openrouter.ai/api']);
    expect(base('https://www.alibabacloud.com/help/en/model-studio/claude-code')).toEqual([]);
  });

  it('region and plan in the address: the Anthropic address on the person\'s host and plan, then theirs', () => {
    expect(base('https://dashscope-intl.aliyuncs.com/compatible-mode/v1')).toEqual([
      'https://dashscope-intl.aliyuncs.com/apps/anthropic',
      'https://dashscope-intl.aliyuncs.com/compatible-mode',
    ]);
    expect(base('https://dashscope.aliyuncs.com/apps/anthropic/')).toEqual(['https://dashscope.aliyuncs.com/apps/anthropic']);
    expect(base('https://coding-intl.dashscope.aliyuncs.com/v1')).toEqual(['https://coding-intl.dashscope.aliyuncs.com/apps/anthropic', 'https://coding-intl.dashscope.aliyuncs.com']);
    expect(base('https://ark.cn-beijing.volces.com/api/v3')).toEqual(['https://ark.cn-beijing.volces.com/api/compatible', 'https://ark.cn-beijing.volces.com/api/v3']);
    // a Coding Plan key never goes to the address of another plan
    expect(base('https://ark.cn-beijing.volces.com/api/coding/v3')).toEqual(['https://ark.cn-beijing.volces.com/api/coding', 'https://ark.cn-beijing.volces.com/api/coding/v3']);
    expect(base('https://ark.cn-beijing.volces.com/api/plan')).toEqual(['https://ark.cn-beijing.volces.com/api/plan']);
  });

  it('Bedrock and Foundry: the person\'s address as typed', () => {
    expect(base('https://bedrock-runtime.us-east-1.amazonaws.com/anthropic/v1/messages')).toEqual(['https://bedrock-runtime.us-east-1.amazonaws.com/anthropic']);
    expect(base('https://my-res.services.ai.azure.com/anthropic/')).toEqual(['https://my-res.services.ai.azure.com/anthropic']);
  });

  it('a service unfit for an agent has none', () => {
    expect(base('https://api.replicate.com/v1')).toEqual([]);
  });

  it('an unknown service: the address without the endpoint and /v1, then the site\'s root', () => {
    expect(base('https://llm.example.com/anthropic/v1/')).toEqual(['https://llm.example.com/anthropic', 'https://llm.example.com']);
    expect(base('llm.example.com')).toEqual(['https://llm.example.com']);
    expect(base('https://llm.example.com/v1/messages?beta=true#top')).toEqual(['https://llm.example.com']);
    expect(base('https://llm.example.com/v1/messages/count_tokens')).toEqual(['https://llm.example.com']);
    expect(base('http://127.0.0.1:8090/')).toEqual(['http://127.0.0.1:8090']);
  });

  it('nothing usable typed — none', () => {
    expect(anthropicBase('', null)).toEqual([]);
    expect(anthropicBase('не адрес', null)).toEqual([]);
  });
});

describe('openaiBase', () => {
  const base = (url: string) => openaiBase(url, recognize(url));

  it('a known service: its OpenAI root first, then the person\'s with /v1 and as is', () => {
    expect(base('https://openrouter.ai')).toEqual(['https://openrouter.ai/api/v1', 'https://openrouter.ai/v1', 'https://openrouter.ai']);
    expect(base('https://openrouter.ai/api')).toEqual(['https://openrouter.ai/api/v1', 'https://openrouter.ai/api']);
    expect(base('https://opencode.ai/inference/go')[0]).toBe('https://opencode.ai/inference/go/openai/v1');
    expect(base('https://opencode.ai/inference')[0]).toBe('https://opencode.ai/inference/openai/v1');
    expect(base('https://api.wokey.ai')).toEqual(['https://api.wokey.ai/v1', 'https://api.wokey.ai']);
    expect(base('https://api.wokey.ai/v1/responses')).toEqual(['https://api.wokey.ai/v1']);
    expect(base('https://wokey.ai/docs/responses')).toEqual(['https://api.wokey.ai/v1']);
    expect(base('https://api.deepseek.com/anthropic')).toEqual(['https://api.deepseek.com', 'https://api.deepseek.com/anthropic/v1', 'https://api.deepseek.com/anthropic']);
    expect(base('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions')).toEqual(['https://generativelanguage.googleapis.com/v1beta/openai']);
    expect(base('https://api.openai.com/v1/responses')).toEqual(['https://api.openai.com/v1']);
  });

  it('a region of the service goes before its root', () => {
    expect(base('https://us.api.x.ai/v1')).toEqual(['https://us.api.x.ai/v1', 'https://api.x.ai/v1']);
    expect(base('https://api.eu.mistral.ai/v1/')).toEqual(['https://api.eu.mistral.ai/v1', 'https://api.mistral.ai/v1']);
  });

  it('region and plan in the address: the OpenAI address on the person\'s host and plan first', () => {
    expect(base('https://dashscope-intl.aliyuncs.com/apps/anthropic')[0]).toBe('https://dashscope-intl.aliyuncs.com/compatible-mode/v1');
    expect(base('https://coding-intl.dashscope.aliyuncs.com/apps/anthropic')[0]).toBe('https://coding-intl.dashscope.aliyuncs.com/v1');
    expect(base('https://ark.cn-beijing.volces.com/api/compatible')[0]).toBe('https://ark.cn-beijing.volces.com/api/v3');
    expect(base('https://ark.cn-beijing.volces.com/api/plan')[0]).toBe('https://ark.cn-beijing.volces.com/api/plan/v3');
  });

  it('the project in the address stays as typed', () => {
    expect(base('https://gpt.mwsapis.ru/projects/p1/openai/v1/')).toEqual(['https://gpt.mwsapis.ru/projects/p1/openai/v1']);
  });

  it('an unknown service: with /v1 and as is, then the root\'s /v1', () => {
    expect(base('https://llm.example.com')).toEqual(['https://llm.example.com/v1', 'https://llm.example.com']);
    expect(base('https://llm.example.com/anthropic')).toEqual(['https://llm.example.com/anthropic/v1', 'https://llm.example.com/anthropic', 'https://llm.example.com/v1']);
    expect(base('https://llm.example.com/v1/chat/completions')).toEqual(['https://llm.example.com/v1']);
  });

  it('none for Replicate, docs pages and junk', () => {
    expect(base('https://api.replicate.com/v1')).toEqual([]);
    expect(base('https://mws.ru/docs/cloud-platform/gpt/general/inference.html')).toEqual([]);
    expect(openaiBase('', null)).toEqual([]);
  });
});
