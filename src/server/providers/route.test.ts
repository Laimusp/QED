/**
 * T-141: «Подключить» a known service by one request of its key, models.dev never holding a request long, the suppliers
 * of a model (OpenRouter's endpoints) and the choice of them in sessions and checks, a provider's model as a profile of
 * the chat's menu. A known service here is a learned description of OpenRouter on the fake's host.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PROFILE_ID_RE, providerModelProfileId, providerModelProfiles } from '../../shared/api.js';
import { fakeService, type FakeService } from './fakes-testkit.js';
import { readEndpoints } from './catalog.js';
import { freshNotes, RETIRED_NOTES, SERVICES } from './known.js';
import { fileKeyStore } from './keys.js';
import { withRoute } from './launch.js';
import { ProviderRefusal, ProvidersService } from './service.js';
import { readProviders, writeProviders } from './store.js';

const fixture = (name: string) => JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'fixtures', name), 'utf8')) as unknown;

describe('OpenRouter suppliers of a model (T-141)', () => {
  it('the endpoints answer of 31.10.2026: tags, prices per 1M, the failing one, cheapest first', () => {
    const eps = readEndpoints(fixture('openrouter-endpoints.json'));
    expect(eps.map((e) => e.tag)).toEqual(['open-inference/fp4', 'wafer/us', 'wafer/mxfp4', 'deepinfra/fp8/flex', 'decart/fp4', 'deepseek']);
    const wafer = eps.find((e) => e.tag === 'wafer/mxfp4')!;
    expect(wafer).toMatchObject({ name: 'Wafer', quantization: 'mxfp4', context: 1048576, output: 943718, uptime: 100, down: false, tools: true, reasoning: true, cache: true });
    expect(wafer.price.input).toBeCloseTo(0.066, 9);
    expect(wafer.price.output).toBeCloseTo(0.5, 9);
    expect(wafer.price.cache_read).toBeCloseTo(0.0065, 9);
    expect(eps.find((e) => e.tag === 'decart/fp4')!.down).toBe(true);
    // «unknown» quantization is not a fact
    expect(eps.find((e) => e.tag === 'deepseek')!.quantization).toBeNull();
    expect(readEndpoints({ data: { endpoints: [{ tag: 'bad tag!' }, 'x'] } })).toEqual([]);
    expect(readEndpoints(null)).toEqual([]);
  });

  it('the route over the provider\'s own body: order and fallbacks set, `only` dropped, the rest kept; no route — as is', () => {
    const body = { provider: { only: ['x'], sort: 'price', order: ['old'] }, temperature: 0.2 };
    expect(withRoute(body, { route: { order: ['wafer/mxfp4', 'deepinfra'], fallbacks: false } })).toEqual({
      provider: { sort: 'price', order: ['wafer/mxfp4', 'deepinfra'], allow_fallbacks: false },
      temperature: 0.2,
    });
    expect(withRoute(body, {})).toBe(body);
    expect(withRoute({}, { route: { order: ['wafer'], fallbacks: true } })).toEqual({ provider: { order: ['wafer'], allow_fallbacks: true } });
  });

  it("notes an older QED copied into OpenRouter give way to the service's current ones; the documentation's stay", () => {
    const or = SERVICES.find((x) => x.id === 'openrouter')!;
    const old = [or.notes[0], ...RETIRED_NOTES, 'из документации: модель надо включить'];
    const fresh = freshNotes(old, or);
    expect(fresh.slice(0, or.notes.length)).toEqual(or.notes);
    expect(fresh).toContain('из документации: модель надо включить');
    for (const n of RETIRED_NOTES) expect(fresh).not.toContain(n);
    expect(or.notes.some((n) => n.includes('«Поставщики»'))).toBe(true);
    expect(freshNotes(['своя'], null)).toEqual(['своя']);
  });

  it('a provider\'s model as a profile: a stable id of the profile shape, only for a provider a session can start on', () => {
    const id = providerModelProfileId('78f1573d', 'deepseek/deepseek-v4.1-flash-1017');
    expect(id).toMatch(/^m-78f1573d-[0-9a-f]{8}$/);
    expect(PROFILE_ID_RE.test(id)).toBe(true);
    expect(providerModelProfileId('78f1573d', 'deepseek/deepseek-v4.1-flash-1017')).toBe(id);
    expect(providerModelProfileId('78f1573d', 'deepseek/deepseek-v4.1-flash')).not.toBe(id);
    const model = { id: 'a/b', name: 'B', context: null, output: null, price: { input: null, output: null, cache_read: null, cache_write: null }, levels: [], default_level: null, sources: {}, edited: [] };
    const base = { id: 'p1', name: 'P', base_url: 'https://x', service: null, key_hint: 'k…1', currency: 'USD' as const, proxy: false, sticky: false, strict: false, body: {}, headers: {}, missing: [], notes: [], checked_at: null };
    expect(providerModelProfiles([{ ...base, format: 'anthropic', models: [model] }])).toEqual([{ id: providerModelProfileId('p1', 'a/b'), name: 'B', model: 'a/b', prompt: '', provider: 'p1' }]);
    // the OpenAI formats through the translator (T-139); GigaChat and an unknown format — no choice
    expect(providerModelProfiles([{ ...base, format: 'openai-chat', models: [model] }])).toHaveLength(1);
    expect(providerModelProfiles([{ ...base, format: 'openai-responses', service: 'gigachat', models: [model] }])).toEqual([]);
    expect(providerModelProfiles([{ ...base, format: null, models: [model] }])).toEqual([]);
    expect(providerModelProfiles([{ ...base, format: 'anthropic', key_hint: null, models: [model] }])).toEqual([]);
  });
});

describe('a known service: the key by one request, the suppliers, the route (T-141)', () => {
  let home: string;
  let file: string;
  let fake: FakeService;
  let svc: ProvidersService;
  const keys = () => fileKeyStore(path.join(home, 'provider-keys.json'));

  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-route-'));
    file = path.join(home, 'settings.json');
    fake = await fakeService('anthropic');
    fake.endpoints = fixture('openrouter-endpoints.json');
    fs.mkdirSync(path.join(home, 'services'), { recursive: true });
    fs.writeFileSync(
      path.join(home, 'services', 'openrouter.json'),
      JSON.stringify({
        id: 'openrouter',
        name: 'OpenRouter',
        hosts: ['127.0.0.1'],
        format: 'anthropic',
        base_url: fake.base,
        currency: 'USD',
        catalog: 'models',
        key_url: `${fake.base}/v1/key`,
        endpoints_url: `${fake.base}/v1/models/{model}/endpoints`,
        levels: { kind: 'effort' },
        sticky: { body: { session_id: '{session}' } },
        cache: 'marks',
        notes: [],
      }),
    );
    svc = new ProvidersService({ settingsFile: file, log: () => undefined, keys: keys(), env: { QED_HOME: home }, modelsDev: async () => null, cacheWaitMs: 1, keyCommand: (id) => `qed provider-key ${id}` });
  });

  afterAll(async () => {
    await fake?.close();
  });

  it('«Подключить»: the key checked by one GET, no model asked, the money left in the lines', async () => {
    const r = await svc.connect({ base_url: fake.base, key: fake.key });
    expect(r.provider).toMatchObject({ service: 'openrouter', format: 'anthropic', base_url: fake.base, missing: [] });
    expect(r.lines).toEqual(['узнал сервис: OpenRouter', `формат Anthropic: ${fake.base}`, 'ключ подошёл, на нём осталось $47.51 из $50.00', 'модели — кнопкой «Выбрать из списка» ниже']);
    expect(fake.sent.some((x) => x.path === '/v1/messages')).toBe(false);
    expect(await keys().get(r.provider.id)).toBe(fake.key);
    // the list came in the background: «Выбрать из списка» has it
    const c = await svc.catalog(r.provider.id);
    expect(c.models.map((m) => m.id)).toContain('deepseek-v4-flash');
  });

  it('a wrong key: the service\'s words, no provider kept, the key saved alongside taken out again', async () => {
    const before = readProviders(file).length;
    const bad = await svc.connect({ base_url: fake.base, key: 'sk-wrong-key-000000' }).catch((e: ProviderRefusal) => e);
    expect(bad).toBeInstanceOf(ProviderRefusal);
    expect((bad as ProviderRefusal).message).toMatch(/ключ не подошёл — сервис ответил 401 \(User not found\.\)/);
    expect(readProviders(file)).toHaveLength(before);
    const kept = JSON.parse(fs.readFileSync(path.join(home, 'provider-keys.json'), 'utf8')) as Record<string, string>;
    expect(Object.values(kept)).not.toContain('sk-wrong-key-000000');
  });

  it('the suppliers of a model; a model the service does not know — 404 in words', async () => {
    const id = readProviders(file)[0].id;
    const r = await svc.endpoints(id, 'deepseek-v4-flash');
    expect(r.model).toBe('deepseek-v4-flash');
    expect(r.endpoints).toHaveLength(6);
    expect(fake.sent.at(-1)!.path).toBe('/v1/models/deepseek-v4-flash/endpoints');
    fake.endpoints = null;
    await expect(svc.endpoints(id, 'nope/model', true)).rejects.toThrow(/OpenRouter не знает модели nope\/model/);
    fake.endpoints = fixture('openrouter-endpoints.json');
  });

  it('a route: the window and the output — the least of the chosen, the prices — of the first; kept by «Проверить подключение»; sent by sessions and checks; null gives the list back', async () => {
    const id = readProviders(file)[0].id;
    await svc.addModel(id, { model: 'deepseek-v4-flash' });
    let p = await svc.editModel(id, { model: 'deepseek-v4-flash', route: { order: ['wafer/mxfp4', 'deepinfra/fp8/flex'], fallbacks: false } });
    let m = p.models[0];
    expect(m.route).toEqual({ order: ['wafer/mxfp4', 'deepinfra/fp8/flex'], fallbacks: false });
    expect(m.price.input).toBeCloseTo(0.066, 9);
    expect(m.context).toBe(1048576);
    expect(m.output).toBe(131072);
    expect(m.sources.price).toBe('list');
    // «Проверить подключение» reads the list (input 0.15) and keeps the route's fields
    const c = await svc.check(id, {});
    expect(c.provider.models[0].price.input).toBeCloseTo(0.066, 9);
    // a session: the route over the provider's own body
    await svc.patch(id, { body: { provider: { only: ['x'], sort: 'price' } } });
    const launch = svc.launchFor({ provider: id, model: 'deepseek-v4-flash', name: 'x' }, 's1');
    expect(launch && 'env' in launch).toBe(true);
    const body = JSON.parse((launch as { env: Record<string, string> }).env.CLAUDE_CODE_EXTRA_BODY) as Record<string, unknown>;
    expect(body.provider).toEqual({ sort: 'price', order: ['wafer/mxfp4', 'deepinfra/fp8/flex'], allow_fallbacks: false });
    // «Проверить» on the model: every request carries the route
    const from = fake.sent.length;
    await svc.check(id, { model: 'deepseek-v4-flash' });
    const asked = fake.sent.slice(from).filter((x) => x.path === '/v1/messages');
    expect(asked.length).toBeGreaterThan(0);
    for (const a of asked) expect((a.body?.provider as { order?: string[] } | undefined)?.order).toEqual(['wafer/mxfp4', 'deepinfra/fp8/flex']);
    // the service chooses again: the list's fields come back
    p = await svc.editModel(id, { model: 'deepseek-v4-flash', route: null });
    m = p.models[0];
    expect(m.route).toBeUndefined();
    expect(m.price.input).toBeCloseTo(0.15, 9);
    expect(m.output).toBeNull();
  });

  it('a route refused: a wrong tag, too many, a provider without suppliers to choose', async () => {
    const id = readProviders(file)[0].id;
    await expect(svc.editModel(id, { model: 'deepseek-v4-flash', route: { order: ['bad tag!'] } })).rejects.toThrow(/поставщик "bad tag!" — его метка/);
    await expect(svc.editModel(id, { model: 'deepseek-v4-flash', route: { order: Array.from({ length: 21 }, (_, i) => `p${i}`) } })).rejects.toThrow(/поставщиков больше 20/);
    const list = readProviders(file);
    writeProviders(file, [...list, { ...list[0], id: 'plain001', service: null, models: list[0].models.map((x) => ({ ...x })) }]);
    await expect(svc.editModel('plain001', { model: 'deepseek-v4-flash', route: { order: ['wafer'] } })).rejects.toThrow(/нет выбора поставщиков модели/);
    await expect(svc.endpoints('plain001', 'deepseek-v4-flash')).rejects.toThrow(/нет выбора поставщиков модели/);
  });

  it('a provider\'s model is found as a profile by its id; the person\'s own profile first; unknown — null', () => {
    const id = readProviders(file)[0].id;
    const pid = providerModelProfileId(id, 'deepseek-v4-flash');
    expect(svc.findProfile(pid)).toMatchObject({ id: pid, model: 'deepseek-v4-flash', provider: id, prompt: '' });
    expect(svc.findProfile('m-nope-00000000')).toBeNull();
  });
});

describe('models.dev never holds a request long (T-141)', () => {
  let server: http.Server;
  let url: string;
  let served = 0;
  let nextResponse: { payload: unknown; gate: Promise<void>; requested: () => void } | null = null;

  beforeAll(async () => {
    server = http.createServer((_req, res) => {
      served++;
      const current = nextResponse;
      current?.requested();
      void (current?.gate ?? Promise.resolve()).then(() => {
        if (res.writableEnded) return;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(current?.payload ?? { openrouter: { models: {} } }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api.json`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });

  function holdResponse(payload: unknown) {
    const requested = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    let released = false;
    nextResponse = { payload, gate: gate.promise, requested: () => requested.resolve() };
    return {
      requested: requested.promise,
      get released() {
        return released;
      },
      release() {
        released = true;
        gate.resolve();
      },
    };
  }

  const devPayload = (output: number) => ({
    openrouter: {
      models: {
        'deepseek-v4-flash': { id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash', limit: { context: 1048576, output } },
      },
    },
  });

  it('no copy yet: the first list waits a moment, goes on without it; the copy comes later and is kept', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-dev-'));
    const fake = await fakeService('anthropic');
    const held = holdResponse(devPayload(65536));
    try {
      const svc = new ProvidersService({ settingsFile: path.join(home, 'settings.json'), log: () => undefined, keys: fileKeyStore(path.join(home, 'k.json')), env: { QED_HOME: home }, modelsDevUrl: url, modelsDevWaitMs: 50, cacheWaitMs: 1 });
      const r = await svc.connect({ base_url: fake.base, key: fake.key });
      // connect() returned while models.dev HTTP response is still held — no wall-clock assumption needed
      expect(held.released).toBe(false);
      await held.requested;
      expect(r.lines.some((l) => l.startsWith('моделей в списке: 2'))).toBe(true);
      const beforeModel = (await svc.catalog(r.provider.id)).models.find((m) => m.id === 'deepseek-v4-flash');
      expect(beforeModel?.output).toBeNull();

      held.release();
      const copy = path.join(home, 'models-dev.json');
      await expect.poll(() => fs.existsSync(copy), { timeout: 5_000 }).toBe(true);
      await expect.poll(async () => (await svc.catalog(r.provider.id, true)).models.find((m) => m.id === 'deepseek-v4-flash')?.output, { timeout: 5_000 }).toBe(65536);
    } finally {
      held.release();
      await fake.close();
    }
  });

  it('an old copy answers at once; a new one comes in the background', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-dev-'));
    const fake = await fakeService('anthropic');
    const held = holdResponse(devPayload(65536));
    try {
      const copy = path.join(home, 'models-dev.json');
      fs.writeFileSync(copy, JSON.stringify(devPayload(16384)));
      const old = (Date.now() - 3 * 24 * 3600_000) / 1000;
      fs.utimesSync(copy, old, old);
      const svc = new ProvidersService({ settingsFile: path.join(home, 'settings.json'), log: () => undefined, keys: fileKeyStore(path.join(home, 'k.json')), env: { QED_HOME: home }, modelsDevUrl: url, modelsDevWaitMs: 30_000, cacheWaitMs: 1 });
      const before = served;
      const r = await svc.connect({ base_url: fake.base, key: fake.key });
      // Even with a 30 s wait budget, connect() returns immediately from the stale file while HTTP is still held
      expect(held.released).toBe(false);
      await held.requested;
      expect(served).toBe(before + 1);
      const fromStale = await svc.addModel(r.provider.id, { model: 'deepseek-v4-flash' });
      expect(fromStale.models.find((m) => m.id === 'deepseek-v4-flash')?.output).toBe(16384);

      held.release();
      await expect.poll(() => fs.statSync(copy).mtimeMs, { timeout: 5_000 }).toBeGreaterThan(old * 1000 + 1000);
      await expect.poll(async () => (await svc.catalog(r.provider.id, true)).models.find((m) => m.id === 'deepseek-v4-flash')?.output, { timeout: 5_000 }).toBe(65536);
    } finally {
      held.release();
      await fake.close();
    }
  });
});
