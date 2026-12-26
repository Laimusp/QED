import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DocsRunOptions, DocsRunning, DocsResult } from './docs.js';
import { fakeService, type FakeService } from './fakes-testkit.js';
import { fileKeyStore } from './keys.js';
import { missingOf, normalizeUrl, ProviderRefusal, ProvidersService } from './service.js';
import { readProviders } from './store.js';

describe('model providers: connect, models, check, documentation (T-134)', () => {
  let home: string;
  let file: string;
  let anth: FakeService;
  let oai: FakeService;
  const logs: string[] = [];
  let docsResult: DocsResult | null = null;
  const docsRuns: DocsRunOptions[] = [];
  let svc: ProvidersService;
  const keys = () => fileKeyStore(path.join(home, 'provider-keys.json'));

  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-providers-'));
    file = path.join(home, 'settings.json');
    anth = await fakeService('anthropic', { prefix: '/anthropic' });
    oai = await fakeService('openai');
    svc = new ProvidersService({
      settingsFile: file,
      log: (l) => void logs.push(l),
      keys: keys(),
      env: { QED_HOME: home },
      modelsDev: async () => null,
      cacheWaitMs: 1,
      docs: (o): DocsRunning => {
        docsRuns.push(o);
        return { done: Promise.resolve({ result: docsResult, error: docsResult ? null : 'нет ответа' }), stop: () => undefined };
      },
    });
  });

  afterAll(async () => {
    await anth?.close();
    await oai?.close();
  });

  it('the address as typed: a scheme added, a query and a slash at the end dropped; empty — the words', () => {
    expect(normalizeUrl('api.deepseek.com/anthropic/')).toBe('https://api.deepseek.com/anthropic');
    expect(normalizeUrl(' https://openrouter.ai/api?x=1 ')).toBe('https://openrouter.ai/api');
    expect(normalizeUrl('')).toEqual({ error: 'нужен адрес сервиса → вставь адрес API из его документации' });
    expect(normalizeUrl('ftp://x')).toEqual({ error: 'адрес должен начинаться с https://' });
  });

  it('«Подключить» an unknown service of the Anthropic format: the format, the list, the key in the store — never in the file', async () => {
    const r = await svc.connect({ base_url: `${anth.base}/v1`, key: anth.key });
    expect(r.provider).toMatchObject({ base_url: anth.base, format: 'anthropic', service: null, key_hint: 'sk-test-key-…6789', models: [] });
    expect(r.lines[0]).toBe('сервис незнакомый — всё взято из его ответов');
    expect(r.lines).toContain(`формат Anthropic: ${anth.base}`);
    expect(r.lines.some((l) => l.startsWith('моделей в списке: 2'))).toBe(true);
    expect(await keys().get(r.provider.id)).toBe(anth.key);
    expect(fs.readFileSync(file, 'utf8')).not.toContain(anth.key);
    // the format request went with the key both ways, as Claude Code sends it
    const msg = anth.sent.find((x) => x.path.endsWith('/v1/messages'))!;
    expect(msg.headers['x-api-key']).toBe(anth.key);
    expect(msg.headers.authorization).toBe(`Bearer ${anth.key}`);
    expect(msg.body?.model).toBe('deepseek-v4-flash');
  });

  it('refusals: a wrong key, a dead address; a service of the OpenAI format kept — its sessions through the translator', async () => {
    const bad = await svc.connect({ base_url: anth.base, key: 'sk-wrong-key-000000' }).catch((e: ProviderRefusal) => e);
    expect(bad).toBeInstanceOf(ProviderRefusal);
    expect((bad as ProviderRefusal).message).toMatch(/ключ не подошёл — сервис ответил 401/);
    const dead = await svc.connect({ base_url: 'http://127.0.0.1:9/x', key: 'sk-whatever-000000' }).catch((e: ProviderRefusal) => e);
    expect((dead as ProviderRefusal).message).toMatch(/127\.0\.0\.1:9 не отвечает/);
    const o = await svc.connect({ base_url: oai.base, key: oai.key });
    expect(o.provider.format).toBe('openai-chat');
    expect(o.lines.some((l) => l.includes('через переходник сервера QED'))).toBe(true);
    expect(readProviders(file)).toHaveLength(2);
  });

  it('a model added from the list; a field by hand stays through «Проверить подключение»; reset gives it back', async () => {
    const id = readProviders(file)[0].id;
    let p = await svc.addModel(id, { model: 'deepseek-v4-flash' });
    const m = p.models[0];
    expect(m).toMatchObject({ id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash', context: 1048576, edited: [] });
    expect(m.price.input).toBeCloseTo(0.15, 6);
    expect(m.price.output).toBeCloseTo(0.6, 6);
    expect(m.sources.price).toBe('list');
    p = await svc.editModel(id, { model: 'deepseek-v4-flash', set: { price: { input: 0.1 }, levels: ['off', 'low', 'max'], default_level: 'low' } });
    // the service gave no levels: any of the scale by hand, none kept as the service's (T-146)
    expect(p.models[0]).toMatchObject({ levels: ['off', 'low', 'max'], default_level: 'low', found_levels: [], edited: ['price', 'levels', 'default_level'] });
    expect(p.models[0].sources.price).toBe('manual');
    const r = await svc.check(id, {});
    expect(r.provider.models[0].price.input).toBe(0.1);
    expect(r.provider.models[0].levels).toEqual(['off', 'low', 'max']);
    p = await svc.editModel(id, { model: 'deepseek-v4-flash', reset: ['price'] });
    expect(p.models[0].price.input).toBeCloseTo(0.15, 6);
    expect(p.models[0].edited).toEqual(['levels', 'default_level']);
    await expect(svc.editModel(id, { model: 'deepseek-v4-flash', set: { default_level: 'medium' } })).rejects.toThrow(/уровня «средняя» нет у модели/);
  });

  it('levels by hand — only those of the service (T-146): kept beside them, a level it never gave refused, reset drops them', async () => {
    const id = readProviders(file)[0].id;
    const mid = 'deepseek-v4.1-flash';
    const entry: Record<string, unknown> = { id: mid, display_name: 'DeepSeek V4.1 Flash', reasoning: { supported_efforts: ['none', 'low', 'high', 'max'] } };
    anth.models.push(entry);
    await svc.catalog(id, true);
    const model = (p: { models: import('../../shared/api.js').ProviderModel[] }) => p.models.find((x) => x.id === mid)!;
    try {
      let p = await svc.addModel(id, { model: mid });
      expect(model(p)).toMatchObject({ levels: ['off', 'low', 'high', 'max'], default_level: 'high', edited: [] });
      expect(model(p).found_levels).toBeUndefined();
      p = await svc.editModel(id, { model: mid, set: { levels: ['max'], default_level: 'max' } });
      expect(model(p)).toMatchObject({ levels: ['max'], found_levels: ['off', 'low', 'high', 'max'] });
      expect(model(readProviders(file)[0]).found_levels).toEqual(['off', 'low', 'high', 'max']);
      // a level the service gave comes back after it was turned off; one it never gave — refused, nothing saved
      p = await svc.editModel(id, { model: mid, set: { levels: ['low', 'max'] } });
      expect(model(p).levels).toEqual(['low', 'max']);
      await expect(svc.editModel(id, { model: mid, set: { levels: ['medium', 'max'] } })).rejects.toThrow('у модели нет уровня «средняя» → отметь из уровней, что дал сервис');
      expect(model(readProviders(file)[0]).levels).toEqual(['low', 'max']);
      // «Проверить подключение»: the levels by hand stay, the service's beside them follow the list
      (entry.reasoning as { supported_efforts: string[] }).supported_efforts = ['none', 'low', 'medium', 'high', 'max'];
      const r = await svc.check(id, {});
      expect(model(r.provider)).toMatchObject({ levels: ['low', 'max'], found_levels: ['off', 'low', 'medium', 'high', 'max'] });
      // set by hand before T-146 (no service's levels kept): the next edit reads them from the list again
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { providers: Array<{ id: string; models: Array<Record<string, unknown>> }> };
      delete raw.providers.find((x) => x.id === id)!.models.find((x) => x.id === mid)!.found_levels;
      fs.writeFileSync(file, JSON.stringify(raw));
      expect(model(readProviders(file)[0]).found_levels).toBeUndefined();
      await expect(svc.editModel(id, { model: mid, set: { levels: ['minimal'] } })).rejects.toThrow(/у модели нет уровня «минимальная»/);
      p = await svc.editModel(id, { model: mid, set: { levels: ['medium', 'max'] } });
      expect(model(p)).toMatchObject({ levels: ['medium', 'max'], found_levels: ['off', 'low', 'medium', 'high', 'max'] });
      // «вернуть найденное»: the levels are the service's again, nothing kept beside them
      p = await svc.editModel(id, { model: mid, reset: ['levels'] });
      expect(model(p)).toMatchObject({ levels: ['off', 'low', 'medium', 'high', 'max'], edited: ['default_level'] });
      expect(model(p).found_levels).toBeUndefined();
    } finally {
      svc.removeModel(id, mid);
      anth.models.splice(anth.models.indexOf(entry), 1);
      await svc.catalog(id, true);
    }
  });

  it('«Проверить» on a model: the lowest and the highest level, off; the cache by two same long requests', async () => {
    const id = readProviders(file)[0].id;
    anth.refuse.add('max');
    const r = await svc.check(id, { model: 'deepseek-v4-flash' });
    const c = r.provider.models[0].check!;
    expect(c.ok).toBe(true);
    expect(c.levels.map((l) => [l.level, l.ok])).toEqual([
      ['low', true],
      ['max', false],
      ['off', true],
    ]);
    expect(c.levels[1].error).toMatch(/effort max is not supported/);
    expect(c.cache).toEqual({ read: 4490, total: 4500 });
    expect(r.lines).toContain('кэш работает: 100 % входа второго запроса из кэша');
    // the level requests are Claude Code's shape: adaptive thinking with the effort, off — disabled
    const levelBodies = anth.sent.filter((x) => x.path.endsWith('/v1/messages') && x.body?.max_tokens === 1024).map((x) => x.body);
    expect(levelBodies.at(-3)).toMatchObject({ thinking: { type: 'adaptive' }, output_config: { effort: 'low' } });
    expect(levelBodies.at(-1)).toMatchObject({ thinking: { type: 'disabled' } });
    anth.refuse.clear();
  });

  it('«Разобрать документацию» fills the empty fields only, marked; a confirmed check keeps the service as known', async () => {
    const id = readProviders(file)[0].id;
    await svc.addModel(id, { model: 'text-embedding-3' });
    docsResult = {
      found: true,
      sources: ['https://docs.example.com/models'],
      name: 'Пример',
      format: 'anthropic',
      anthropic_base_url: anth.base,
      openai_base_url: null,
      currency: 'USD',
      models: [{ id: 'deepseek-v4-flash', name: 'X', context: 5, output: 65536, price: { input: 9, output: 9, cache_read: 0.01, cache_write: null }, levels: ['low', 'high'], default_level: 'high' }],
      cache: 'auto',
      sticky_header: 'x-session-id',
      sticky_body_field: null,
      notes: ['Модель надо включить в консоли.'],
    };
    const job = svc.startDocs(id);
    expect(job.state).toBe('running');
    await new Promise((r) => setTimeout(r, 20));
    const done = svc.docsJob(id);
    expect(done.state, done.lines.join('\n')).toBe('done');
    expect(docsRuns.at(-1)!.prompt).toContain('deepseek-v4-flash');
    const p = readProviders(file).find((x) => x.id === id)!;
    const m = p.models.find((x) => x.id === 'deepseek-v4-flash')!;
    // what the list gave and what was set by hand stay; the empty output comes from the documentation
    expect(m.context).toBe(1048576);
    expect(m.levels).toEqual(['off', 'low', 'max']);
    // the levels by hand stay; the documentation's become the ones the form offers — the service gave none (T-146)
    expect(m.found_levels).toEqual(['low', 'high']);
    expect(m.output).toBe(65536);
    expect(m.sources.output).toBe('docs');
    expect(p.notes).toContain('Модель надо включить в консоли.');
    const r = await svc.check(id, { model: 'deepseek-v4-flash' });
    expect(r.provider.models.find((x) => x.id === 'deepseek-v4-flash')!.sources.output).toBe('service');
    expect(r.lines.some((l) => l.startsWith('описание сервиса сохранено'))).toBe(true);
    const learned = fs.readdirSync(path.join(home, 'services'));
    expect(learned).toEqual(['127.0.0.1.json']);
    expect(JSON.parse(fs.readFileSync(path.join(home, 'services', learned[0]), 'utf8'))).toMatchObject({ hosts: ['127.0.0.1'], format: 'anthropic', sticky: { headers: { 'x-session-id': '{session}' } } });
  });

  it('what is missing: of the added models — any lacks it; of the list — none has it', () => {
    const bare = { id: 'a', name: 'a', context: null, output: null, price: { input: null, output: null, cache_read: null, cache_write: null }, levels: [] };
    expect(missingOf([], null)).toEqual(['список моделей']);
    expect(missingOf([], [bare])).toEqual(['цены', 'уровни размышлений', 'окно']);
    expect(missingOf([], [bare, { ...bare, context: 5, price: { ...bare.price, input: 1, output: 1 } }])).toEqual(['уровни размышлений']);
  });

  it('a removed provider takes its key out of the store; a model under a profile stays', async () => {
    const [a, b] = readProviders(file);
    const r = await svc.remove(b.id);
    expect(r.providers.map((x) => x.id)).toEqual([a.id]);
    expect(await keys().get(b.id)).toBeNull();
    expect(logs.some((l) => l.includes('удалён'))).toBe(true);
  });

  it('T-404: re-checking and learning preserve Anthropic format, manual edits, and responses_url for Codex', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-providers-recheck-'));
    const tmpSettings = path.join(tmpHome, 'settings.json');
    const tmpKeys = fileKeyStore(path.join(tmpHome, 'provider-keys.json'));
    const tmpEnv = { QED_HOME: tmpHome };
    // Local fake learned service mirroring a dual-protocol Anthropic + Responses gateway
    const svcDir = path.join(tmpHome, 'services');
    fs.mkdirSync(svcDir, { recursive: true });
    const learnedPath = path.join(svcDir, '127.0.0.1.json');
    fs.writeFileSync(
      learnedPath,
      JSON.stringify({
        id: '127.0.0.1',
        name: 'Dual Gateway',
        hosts: ['127.0.0.1'],
        format: 'anthropic',
        base_url: anth.base,
        openai_url: `${anth.base}/v1`,
        responses_url: `${anth.base}/v1`,
        currency: 'USD',
        catalog: 'models',
        levels: { kind: 'effort' },
        cache: 'marks',
        notes: ['Заметка сервиса'],
      }),
    );
    let nextDraft: DocsResult | null = null;
    const localSvc = new ProvidersService({
      settingsFile: tmpSettings,
      log: () => undefined,
      keys: tmpKeys,
      env: tmpEnv,
      modelsDev: async () => null,
      cacheWaitMs: 1,
      docs: (): DocsRunning => ({ done: Promise.resolve({ result: nextDraft, error: nextDraft ? null : 'нет' }), stop: () => undefined }),
    });
    try {
      const connected = await localSvc.connect({ base_url: anth.base, key: anth.key });
      expect(connected.provider).toMatchObject({ format: 'anthropic', base_url: anth.base, service: '127.0.0.1' });
      await localSvc.addModel(connected.provider.id, { model: 'deepseek-v4-flash' });
      await localSvc.editModel(connected.provider.id, { model: 'deepseek-v4-flash', set: { levels: ['xhigh'], default_level: 'xhigh' } });
      // Re-check connection preserves format, base_url, service, and manual level edits
      const rechecked = await localSvc.check(connected.provider.id, {});
      expect(rechecked.provider).toMatchObject({ format: 'anthropic', base_url: anth.base, service: '127.0.0.1' });
      expect(rechecked.provider.models[0]).toMatchObject({ levels: ['xhigh'], default_level: 'xhigh', edited: ['levels', 'default_level'] });
      // Docs + model check triggers learn() → responses_url must stay in the saved learned file
      nextDraft = {
        found: true,
        sources: ['https://docs.example.invalid'],
        target: null,
        name: 'Dual Gateway',
        format: 'anthropic',
        anthropic_base_url: anth.base,
        openai_base_url: `${anth.base}/v1`,
        currency: 'USD',
        models: [{ id: 'deepseek-v4-flash', name: 'DeepSeek', context: 1_000_000, output: 128_000, price: null, levels: ['xhigh'], default_level: 'xhigh', route: null }],
        cache: 'marks',
        sticky_header: null,
        sticky_body_field: null,
        sticky: null,
        strict: null,
        extra_body: null,
        extra_headers: null,
        notes: [],
        summary: [],
        todo: [],
      };
      localSvc.startDocs(connected.provider.id);
      await new Promise((r) => setTimeout(r, 25));
      await localSvc.check(connected.provider.id, { model: 'deepseek-v4-flash' });
      const saved = JSON.parse(fs.readFileSync(learnedPath, 'utf8')) as { responses_url?: string; format?: string; cache?: string };
      expect(saved).toMatchObject({ format: 'anthropic', responses_url: `${anth.base}/v1`, cache: 'marks' });
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});
